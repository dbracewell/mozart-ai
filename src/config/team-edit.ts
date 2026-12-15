// `mozart team init|set|edit|models`: write .mozart/team.yaml from the command line. `init` copies
// the built-in team's roles (count, harness, model) into the file so they can be edited; `set`
// changes one role; `edit` walks the roles, offering the harnesses that are ready and the models each
// one lists. Writes keep the file's comments, and a change that leaves an invalid team is undone.
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parseDocument, stringify } from "yaml";
import { atomicWrite } from "../ledger/ledger.ts";
import type { WizardIO } from "./settings.ts";
import { KNOWN_HARNESSES, loadTeam, loadTeamConfig, TeamError, type TeamConfig } from "./team.ts";

export const teamFilePath = (repo: string): string => join(repo, ".mozart", "team.yaml");

export interface RoleChoice {
  harness?: string;
  /** "" means the harness's own default model. */
  model?: string;
  count?: number;
}

/** A role's count, harness and model as the merged config gives them (the model: "" for the harness default). */
export function roleSetting(
  cfg: TeamConfig,
  role: string,
): { count: number; harness: string; model: string } {
  const rc = cfg.roles[role];
  if (!rc) throw new TeamError(`no role ${role} (roles: ${Object.keys(cfg.roles).join(", ")})`);
  const harness = rc.harness ?? cfg.defaults.harness;
  const model = rc.model ?? (harness === cfg.defaults.harness ? cfg.defaults.model : undefined) ?? "";
  return { count: rc.count, harness, model };
}

const HEADER = `# This project's team: merged over Mozart's built-in team (config/team.default.yaml), role by role.
# Change it here or with \`mozart team set <role> --harness <h> --model <m> --count <n>\`, or
# \`mozart team edit\`; \`mozart team models\` lists the harnesses and their models.
# model: "" uses the harness's own default model.
`;

/** Writes team.yaml with every built-in role's count, harness and model. False if the file exists. */
export function initTeamFile(repo: string): boolean {
  const path = teamFilePath(repo);
  if (existsSync(path)) return false;
  const cfg = loadTeamConfig();
  const roles: Record<string, { count: number; harness: string; model: string }> = {};
  for (const role of Object.keys(cfg.roles)) roles[role] = roleSetting(cfg, role);
  atomicWrite(path, `${HEADER}\n${stringify({ roles })}`);
  return true;
}

/**
 * Applies role changes to team.yaml (created if missing). A harness change without a model resets the
 * model to the harness default, since a model name belongs to its harness. The whole team is loaded
 * afterwards; if it is invalid, the file goes back to what it was and the error is thrown.
 */
export function applyRoleChanges(repo: string, changes: Record<string, RoleChoice>): TeamConfig {
  const path = teamFilePath(repo);
  const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  const cfg = loadTeamConfig(repo);
  const doc = parseDocument(before ?? HEADER);
  for (const [role, c] of Object.entries(changes)) {
    const cur = roleSetting(cfg, role);
    if (c.harness !== undefined && !KNOWN_HARNESSES.includes(c.harness) && !c.harness.startsWith("fake:"))
      throw new TeamError(`unknown harness "${c.harness}" (known: ${KNOWN_HARNESSES.join(", ")})`);
    if (c.count !== undefined && (!Number.isInteger(c.count) || c.count < 0))
      throw new TeamError(`${role}: the count is a whole number, 0 or more`);
    const harness = c.harness ?? cur.harness;
    const model = c.model ?? (harness !== cur.harness ? "" : undefined);
    if (c.harness !== undefined) doc.setIn(["roles", role, "harness"], harness);
    if (model !== undefined) doc.setIn(["roles", role, "model"], model);
    if (c.count !== undefined) doc.setIn(["roles", role, "count"], c.count);
  }
  atomicWrite(path, doc.toString());
  try {
    loadTeam(repo);
  } catch (e) {
    if (before === undefined) unlinkSync(path);
    else atomicWrite(path, before);
    throw e instanceof TeamError ? e : new TeamError((e as Error).message);
  }
  return loadTeamConfig(repo);
}

export interface HarnessChoice {
  id: string;
  ready: boolean;
  note?: string;
  models: string[];
}

const label = (r: { harness: string; model: string; count: number }): string =>
  `${r.count} × ${r.harness}${r.model ? `/${r.model}` : " (default model)"}`;

/** Reads a numbered choice or a typed value; Enter keeps `current`. */
async function choose(io: WizardIO, question: string, options: string[], current: string): Promise<string> {
  for (;;) {
    const a = (await io.ask(question)).trim();
    if (!a) return current;
    if (/^\d+$/.test(a)) {
      const picked = options[Number(a) - 1];
      if (picked !== undefined) return picked;
      io.print(`    pick 1 to ${options.length}, or type a name`);
      continue;
    }
    return a;
  }
}

function numbered(io: WizardIO, items: string[], note?: (s: string) => string): void {
  const width = String(items.length).length;
  items.forEach((s, i) => io.print(`    ${String(i + 1).padStart(width)}. ${s}${note ? note(s) : ""}`));
}

/**
 * `mozart team edit`: for each role, asks whether to change it, then its harness (numbered, ready ones
 * marked), its model (the harness's list, or a typed name; `-` for the harness default) and its count.
 * Nothing is written until the summary is confirmed.
 */
export async function runTeamEditor(
  repo: string,
  harnesses: HarnessChoice[],
  io: WizardIO,
): Promise<{ saved: boolean; changes: Record<string, RoleChoice> }> {
  const cfg = loadTeamConfig(repo);
  const changes: Record<string, RoleChoice> = {};
  const ids = harnesses.map((h) => h.id);
  io.print("Harnesses:");
  for (const h of harnesses)
    io.print(`  ${h.id.padEnd(12)} ${h.ready ? "ready" : `not ready${h.note ? ` (${h.note})` : ""}`}`);
  for (const role of Object.keys(cfg.roles)) {
    const cur = roleSetting(cfg, role);
    if (
      !["y", "yes"].includes(
        (await io.ask(`\n${role}: ${label(cur)}. Change it? [y/N] `)).trim().toLowerCase(),
      )
    )
      continue;
    io.print("  Harness:");
    numbered(io, ids, (id) => (harnesses.find((h) => h.id === id)?.ready ? "" : " (not ready)"));
    let harness = "";
    for (;;) {
      harness = await choose(io, `  harness [${cur.harness}]: `, ids, cur.harness);
      if (KNOWN_HARNESSES.includes(harness) || harness.startsWith("fake:")) break;
      io.print(`    unknown harness "${harness}"`);
    }
    const models = harnesses.find((h) => h.id === harness)?.models ?? [];
    const keep = harness === cur.harness ? cur.model : "";
    if (models.length) {
      io.print(`  Models for ${harness}:`);
      numbered(io, models);
    } else io.print(`  ${harness} lists no models: type a name, or Enter for its default.`);
    const picked = await choose(
      io,
      `  model (- for the harness default) [${keep || "default"}]: `,
      models,
      keep,
    );
    const model = picked === "-" ? "" : picked;
    if (model && models.length && !models.includes(model))
      io.print(`    note: ${harness} does not list "${model}"; keeping it as typed`);
    let count = cur.count;
    for (;;) {
      const a = (await io.ask(`  agents [${cur.count}]: `)).trim();
      if (!a) break;
      if (/^\d+$/.test(a)) {
        count = Number(a);
        break;
      }
      io.print("    a whole number, 0 or more");
    }
    const c: RoleChoice = {};
    if (harness !== cur.harness) c.harness = harness;
    if (model !== cur.model) c.model = model;
    if (count !== cur.count) c.count = count;
    if (Object.keys(c).length) changes[role] = c;
  }
  const roles = Object.keys(changes);
  if (!roles.length) {
    io.print("\nNo changes.");
    return { saved: false, changes };
  }
  io.print("\nChanges:");
  for (const role of roles) {
    const cur = roleSetting(cfg, role);
    const c = changes[role]!;
    const harness = c.harness ?? cur.harness;
    const next = {
      harness,
      model: c.model ?? (harness !== cur.harness ? "" : cur.model),
      count: c.count ?? cur.count,
    };
    io.print(`  ${role}: ${label(cur)} -> ${label(next)}`);
  }
  const ok = (await io.ask("Save them to .mozart/team.yaml? [Y/n] ")).trim().toLowerCase();
  if (ok && !["y", "yes"].includes(ok)) {
    io.print("Not saved.");
    return { saved: false, changes };
  }
  applyRoleChanges(repo, changes);
  io.print("Saved.");
  return { saved: true, changes };
}
