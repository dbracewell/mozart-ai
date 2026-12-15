// Team registry (docs/03-team-and-roles.md, "Team configuration"): the built-in team, merged with a
// project's .mozart/team.yaml, validated and resolved into concrete agents.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { builtinProfile, canImplement, PROFILES } from "../harness/profiles.ts";
import type { PermissionProfile } from "../harness/types.ts";

export const DEFAULT_TEAM_PATH = fileURLToPath(new URL("../../config/team.default.yaml", import.meta.url));
export const PROMPTS_DIR = fileURLToPath(new URL("../../prompts/", import.meta.url));

export const KNOWN_HARNESSES = ["claude-code", "agy", "codex", "opencode", "copilot"];

const ProfileKey = z.string().regex(/^[a-z][a-z0-9_-]*$/, "profile names are lowercase words");

const AgentOverride = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "agent names are lowercase words joined by '-'"),
  harness: z.string().optional(),
  model: z.string().optional(),
});

const RoleConfig = z.object({
  count: z.number().int().nonnegative(),
  harness: z.string().optional(),
  model: z.string().optional(),
  permissions: ProfileKey,
  prompt: z.string().optional(),
  /** One line for the Scrum Master: what this role does on a story. */
  description: z.string().optional(),
  max_concurrent: z.number().int().positive().optional(),
  agents: z.array(AgentOverride).optional(),
  talks_to_human: z.boolean().optional(),
  tools: z.array(z.string()).optional(),
});

export const TeamConfigSchema = z.object({
  version: z.literal(1),
  name: z.string(),
  defaults: z.object({
    harness: z.string(),
    model: z.string().optional(),
    timeout_minutes: z.number().positive(),
    stall_minutes: z.number().positive(),
  }),
  concurrency: z.object({ max_parallel_runs: z.number().int().positive() }),
  // Overrides of built-in profiles, or new profiles that extend one (a built-in or another defined here).
  permission_profiles: z
    .record(
      ProfileKey,
      z.object({
        extends: ProfileKey.optional(),
        write_paths: z.array(z.string()).optional(),
        deny_paths: z.array(z.string()).optional(),
        shell: z.enum(["none", "read_only", "build_test"]).optional(),
      }),
    )
    .optional(),
  roles: z.record(z.string().regex(/^[a-z][a-z_]*$/), RoleConfig),
  /** A/B experiments: a role's stories split between arms ("harness" or "harness/model"), balanced by points. */
  experiments: z
    .array(
      z.object({
        id: z.string().regex(/^[a-z0-9][a-z0-9_-]*$/),
        role: z.string(),
        arms: z.array(z.string().min(1)).min(2),
        /** Stories to assign before the experiment closes (then any agent of the role may take a story). */
        until: z.number().int().positive().optional(),
      }),
    )
    .default([]),
});
export type TeamConfig = z.infer<typeof TeamConfigSchema>;

/** Role keys Mozart's workflow drives directly. */
export const ROLE = {
  pm: "program_manager",
  tm: "tech_manager",
  sm: "scrum_master",
  engineer: "engineer",
  tester: "tester",
  security: "security_engineer",
  reviewer: "code_reviewer",
} as const;

/** Short names accepted in a story's `needs`. */
export const NEEDS_ALIASES: Record<string, string> = {
  tester: ROLE.tester,
  qa: ROLE.tester,
  security: ROLE.security,
  security_engineer: ROLE.security,
  reviewer: ROLE.reviewer,
  code_reviewer: ROLE.reviewer,
};

export interface Agent {
  name: string;
  role: string;
  harness: string;
  model?: string;
  profile: PermissionProfile;
  /** Absolute path of the role prompt. */
  prompt: string;
  timeoutSec: number;
  stallSec: number;
}

export interface Team {
  name: string;
  maxParallelRuns: number;
  agents: Agent[];
  /** Per-role concurrency limit (defaults to the role's agent count). */
  roleLimits: Record<string, number>;
  experiments: Experiment[];
  config: TeamConfig;
}

/** Does `arm` ("harness" or "harness/model") describe a run on `harness` with `model`? */
export function armMatches(arm: string, harness: string, model: string | undefined): boolean {
  if (arm === harness) return true;
  // Compared against the agent's harness rather than split at the first "/": a fake harness id is
  // a path, and an OpenCode model has slashes of its own (github-copilot/claude-sonnet-5.5).
  return arm.startsWith(`${harness}/`) && arm.slice(harness.length + 1) === (model ?? "");
}

export interface Experiment {
  id: string;
  role: string;
  arms: string[];
  until?: number;
}

export class TeamError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deep merge for plain objects; arrays and scalars in `over` replace those in `base`. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out: Obj = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

function readYamlFile(path: string): unknown {
  try {
    return parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new TeamError(`${path}: ${(e as Error).message}`);
  }
}

/** Loads the built-in team and merges `.mozart/team.yaml` (or another file) over it. */
export function loadTeamConfig(repo?: string, overridePath?: string): TeamConfig {
  let raw = readYamlFile(DEFAULT_TEAM_PATH);
  const project = overridePath ?? (repo ? join(repo, ".mozart", "team.yaml") : undefined);
  if (project && existsSync(project)) raw = deepMerge(raw, readYamlFile(project));
  const r = TeamConfigSchema.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new TeamError(`team config: ${issues.join("; ")}`);
  }
  return r.data;
}

export function resolvePrompt(prompt: string, repo?: string): string {
  if (isAbsolute(prompt)) return prompt;
  if (repo && (prompt.includes("/") || prompt.endsWith(".md"))) {
    for (const base of [repo, join(repo, ".mozart")])
      if (existsSync(join(base, prompt))) return join(base, prompt);
  }
  return join(PROMPTS_DIR, prompt.endsWith(".md") ? prompt : `${prompt}.md`);
}

function validHarness(id: string): boolean {
  return KNOWN_HARNESSES.includes(id) || id.startsWith("fake:");
}

/**
 * The built-in profiles with the team's overrides, plus the profiles the team defines. A new profile
 * extends a built-in one or another new one (default: engineer when it writes, auditor when it doesn't)
 * and takes its fields from it unless it sets them.
 */
export function resolveProfiles(cfg: TeamConfig, errors: string[] = []): Record<string, PermissionProfile> {
  const defs = cfg.permission_profiles ?? {};
  const out: Record<string, PermissionProfile> = {};
  const resolving = new Set<string>();
  const resolve = (name: string): PermissionProfile | undefined => {
    if (out[name]) return out[name];
    const d = defs[name];
    const builtin = builtinProfile(name);
    if (!d) return builtin;
    if (resolving.has(name)) {
      errors.push(`permission_profiles.${name}: extends itself through ${[...resolving].join(" → ")}`);
      return undefined;
    }
    resolving.add(name);
    const parentName = d.extends ?? (builtin ? undefined : d.write_paths?.length ? "engineer" : "auditor");
    const parent = parentName === undefined ? builtin : parentName === name ? builtin : resolve(parentName);
    resolving.delete(name);
    if (!parent) {
      errors.push(`permission_profiles.${name}: extends unknown profile "${parentName}"`);
      return undefined;
    }
    const p: PermissionProfile = {
      name,
      base: parent.base,
      writePaths: d.write_paths ?? parent.writePaths,
      denyPaths: d.deny_paths ?? parent.denyPaths,
      shell: d.shell ?? parent.shell,
    };
    out[name] = p;
    return p;
  };
  for (const name of new Set([...Object.keys(PROFILES), ...Object.keys(defs)])) {
    const p = resolve(name);
    if (p) out[name] = p;
  }
  return out;
}

export function resolveTeam(cfg: TeamConfig, repo?: string): Team {
  const errors: string[] = [];
  const agents: Agent[] = [];
  const roleLimits: Record<string, number> = {};
  const profiles = resolveProfiles(cfg, errors);

  for (const [role, rc] of Object.entries(cfg.roles)) {
    if (rc.count === 0) continue;
    if (!profiles[rc.permissions])
      errors.push(`roles.${role}: unknown permission profile "${rc.permissions}"`);
    const prompt = resolvePrompt(rc.prompt ?? role.replaceAll("_", "-"), repo);
    if (!existsSync(prompt)) errors.push(`roles.${role}: prompt not found: ${prompt}`);
    const listed = rc.agents ?? [];
    const base = role.replaceAll("_", "-");
    for (let i = 0; i < rc.count; i++) {
      const o = listed[i];
      const name = o?.name ?? (rc.count === 1 ? base : `${base}-${i + 1}`);
      const roleHarness = rc.harness ?? cfg.defaults.harness;
      const harness = o?.harness ?? roleHarness;
      if (!validHarness(harness)) errors.push(`roles.${role}: unknown harness "${harness}" for ${name}`);
      // A model name only makes sense for the harness it was given with.
      const roleModel = rc.model ?? (roleHarness === cfg.defaults.harness ? cfg.defaults.model : undefined);
      agents.push({
        name,
        role,
        harness,
        // "" in team.yaml means the harness's own default model.
        model: (o?.model ?? (harness === roleHarness ? roleModel : undefined)) || undefined,
        profile: profiles[rc.permissions] ?? PROFILES.auditor,
        prompt,
        timeoutSec: cfg.defaults.timeout_minutes * 60,
        stallSec: cfg.defaults.stall_minutes * 60,
      });
    }
    roleLimits[role] = Math.min(rc.max_concurrent ?? rc.count, rc.count);
  }
  const names = agents.map((a) => a.name);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  if (dup.length) errors.push(`duplicate agent names: ${[...new Set(dup)].join(", ")}`);
  for (const required of [ROLE.pm, ROLE.tm, ROLE.sm, ROLE.engineer])
    if (!agents.some((a) => a.role === required)) errors.push(`role ${required} needs at least one agent`);
  const ids = cfg.experiments.map((x) => x.id);
  for (const x of cfg.experiments) {
    const where = `experiments.${x.id}`;
    if (ids.indexOf(x.id) !== ids.lastIndexOf(x.id)) errors.push(`${where}: duplicate id`);
    const mine = agents.filter((a) => a.role === x.role);
    if (!mine.length) errors.push(`${where}: role "${x.role}" has no agents`);
    else if (new Set(x.arms).size !== x.arms.length) errors.push(`${where}: an arm is listed twice`);
    else
      for (const arm of x.arms)
        if (!mine.some((a) => armMatches(arm, a.harness, a.model)))
          errors.push(`${where}: no ${x.role} agent runs on "${arm}" (harness, or harness/model)`);
  }
  if (new Set(cfg.experiments.map((x) => x.role)).size !== cfg.experiments.length)
    errors.push("experiments: one experiment per role");
  if (errors.length) throw new TeamError(errors.join("\n"));
  return {
    name: cfg.name,
    maxParallelRuns: cfg.concurrency.max_parallel_runs,
    agents,
    roleLimits,
    experiments: cfg.experiments.map((x) => ({ id: x.id, role: x.role, arms: x.arms, until: x.until })),
    config: cfg,
  };
}

/** The planning roles: they never implement or review a story. */
const PLANNERS: string[] = [ROLE.pm, ROLE.tm, ROLE.sm];

export interface RoleSummary {
  /** The name a story uses: the role key for `roles`, the short name (tester, security) for `needs`. */
  name: string;
  description: string;
}

/**
 * What the Scrum Master may put in a story: the roles that can implement it (their profile extends
 * engineer) and the roles that can review it (any other role on the team except full-write engineers).
 */
export function teamRoles(team: Team): { implement: RoleSummary[]; review: RoleSummary[] } {
  const shortName = Object.fromEntries(
    Object.entries(NEEDS_ALIASES)
      .filter(([k, v]) => k !== v && !["qa", "security_engineer"].includes(k))
      .map(([k, v]) => [v, k]),
  );
  const implement: RoleSummary[] = [];
  const review: RoleSummary[] = [];
  for (const role of new Set(team.agents.map((a) => a.role))) {
    if (PLANNERS.includes(role)) continue;
    const profile = team.agents.find((a) => a.role === role)!.profile;
    const description = team.config.roles[role]?.description ?? role.replaceAll("_", " ");
    if (canImplement(profile)) implement.push({ name: role, description });
    if (!profile.writePaths.includes("**")) review.push({ name: shortName[role] ?? role, description });
  }
  return { implement, review };
}

export function loadTeam(repo?: string): Team {
  return resolveTeam(loadTeamConfig(repo), repo);
}

export function agentsFor(team: Team, role: string): Agent[] {
  return team.agents.filter((a) => a.role === role);
}

export function firstAgent(team: Team, role: string): Agent {
  const a = agentsFor(team, role)[0];
  if (!a) throw new TeamError(`no agent for role ${role}`);
  return a;
}
