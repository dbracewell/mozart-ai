// `mozart config`: list, show and change the settings in .mozart/project.yaml from the command line,
// or walk through them with a wizard. The settings, their kinds and their choices come from
// ProjectConfigSchema itself, so a new option shows up here with no extra work; only its
// one-line description lives in DESCRIPTIONS below. Writes keep the file's comments and are
// validated against the whole schema before they land.
import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import type { z } from "zod";
import { atomicWrite } from "../ledger/ledger.ts";
import { parseProjectConfig, ProjectConfigSchema, projectConfigPath, type ProjectConfig } from "./project.ts";

export type SettingKind =
  | "boolean"
  | "integer"
  | "number"
  | "string"
  | "enum"
  | "list"
  | "map"
  /** A list of objects (workflow.post_sprint), set as JSON and checked by the schema. */
  | "json"
  | "fixed";

export interface Setting {
  key: string;
  path: string[];
  /** The top-level group: general, git, commands, workflow, budget, ... */
  section: string;
  kind: SettingKind;
  /** enum: the values; list: the values an element may take, if limited; fixed: the one value. */
  choices?: string[];
  optional: boolean;
  default: unknown;
  description: string;
}

export class ConfigError extends Error {}

const DESCRIPTIONS: Record<string, string> = {
  project: "The project's name, shown in the dashboard and reports.",
  team: "The team config to use (config/team.<name>.yaml), merged with .mozart/team.yaml.",
  "git.provider": "local: stories merge into the local integration branch. github/gitlab/gitea: through PRs.",
  "git.integration_branch": "Where stories merge; you promote it into main.",
  "git.main_branch": "Your main branch; Mozart never merges into it.",
  "git.branch_prefix": "Prefix of the story branches.",
  "git.delete_merged_branches": "Delete a story's branch once it is merged.",
  "git.remote": "The git remote that points at the forge's repository.",
  "git.cli": "The forge CLI to run instead of gh, glab or tea.",
  "git.merge_method": "How a story's PR is merged.",
  "git.require_ci":
    "Never merge a PR without passing checks (otherwise merge one that has none after the grace period).",
  "git.ci_grace_seconds": "How long to wait for a PR's first check before merging without one.",
  "git.ci_timeout_minutes": "How long to wait for a PR's checks to finish.",
  "git.require_human_pr_review": "Wait for your approval on the forge before merging each story's PR.",
  "git.draft_prs": "Open story PRs as drafts.",
  "git.promote_pr": "At sprint end, open a PR from the integration branch to main for you to merge.",
  "git.mirror_issues": "Keep one forge issue per story, updated as its status changes.",
  "git.mirror_milestones":
    "With mirror_issues: a milestone per sprint holding its stories' issues, closed when the sprint ends (GitHub).",
  "git.poll_seconds": "First poll interval for a PR's status (doubles up to 60 s).",
  "commands.setup": 'Run once in each fresh story worktree, e.g. "npm install".',
  "commands.test": "The test command; a story merges only when it passes.",
  "commands.build": "The build command.",
  "commands.lint": "The lint command.",
  "commands.run": "Starts the product or prints its usage, so agents can check what they wrote.",
  "commands.allow": "Extra command prefixes agents may run, e.g. npx tsc.",
  "workflow.gates.features_approval": "You always approve the features.",
  "workflow.gates.design_approval": "When the tech design needs your approval.",
  "workflow.gates.sprint_start": "Whether a sprint waits for your approval before it runs.",
  "workflow.dependency_policy":
    "after_merge: a story starts once its dependencies merged. after_done: once its one unmerged dependency is in review (stacked branches).",
  "workflow.max_story_points": "The largest story the Scrum Master may plan.",
  "workflow.sprint_points": "Points one sprint takes; the rest of the backlog waits for the next.",
  "workflow.max_retries": "Failed attempts before a story escalates to you.",
  "workflow.max_review_cycles": "Review rounds before a story escalates to you.",
  "workflow.max_backlog_repairs": "Repair rounds for an invalid backlog before `mozart plan` gives up.",
  "workflow.test_timeout_minutes": "Stop the test command after this long.",
  "workflow.retro": "Run the Scrum Master's retro at sprint end.",
  "workflow.post_sprint":
    'Tasks for an agent once every story of a sprint is finished, e.g. [{"role":"tech_writer","title":"Update the docs","task":"Make the README and docs/ match what this sprint changed."}]. Each runs and merges as a story.',
  "budget.enforce":
    "false: never stop for a budget (e.g. on subscriptions, where the reported cost is not money spent). Costs are still recorded.",
  "budget.per_run_usd": "The most one agent run may cost.",
  "budget.per_kind": "Per-run budgets for some run kinds (e.g. pm=4,design=4), overriding per_run_usd.",
  "budget.per_story_usd": "The most one story may cost.",
  "budget.per_sprint_usd": "The most one sprint may cost.",
  "budget.per_run_output_tokens":
    "For harnesses that report no cost: stop a run after this many output tokens.",
  "budget.on_exceeded": "What happens when a budget runs out.",
  "notifications.desktop": "Desktop notifications when something waits on you (sent by mozart serve).",
  "notifications.webhook": "A Slack/Discord-compatible webhook URL to POST notifications to.",
  "notifications.on": "Which events notify you.",
  "memory.commit_ledger": "Commit the ledger (.mozart) with the project.",
  "memory.brief_max_tokens": "Size cap of the project brief given to agents.",
  "memory.learnings_auto_accept": "Accept the retro's learnings without your review.",
  "memory.retrieval": "How memory is searched.",
  "memory.mcp": "Give Claude Code, Codex, OpenCode and Copilot runs the mozart-memory MCP server.",
  "execution.isolation":
    "none: agents run on the host. docker: in a container that sees only the story's worktree.",
  "execution.image": "The agent image (built with `mozart image build`).",
  "execution.harnesses": "Harnesses that run in the container; others stay on the host.",
  "execution.network": "docker run --network.",
  "execution.claude_token_env": "The env var that holds the Claude Code token (`claude setup-token`).",
  "execution.claude_token_file":
    "A file holding the Claude Code token (default: ~/.config/mozart/claude-token).",
};

/** Settings the wizard skips when they cannot matter, judged on the settings chosen so far. */
const RELEVANT: Record<string, (c: ProjectConfig) => boolean> = {
  "git.remote": (c) => c.git.provider !== "local",
  "git.cli": (c) => c.git.provider !== "local",
  "git.merge_method": (c) => c.git.provider !== "local",
  "git.require_ci": (c) => c.git.provider !== "local",
  "git.ci_grace_seconds": (c) => c.git.provider !== "local" && !c.git.require_ci,
  "git.ci_timeout_minutes": (c) => c.git.provider !== "local",
  "git.require_human_pr_review": (c) => c.git.provider !== "local",
  "git.draft_prs": (c) => c.git.provider !== "local",
  "git.promote_pr": (c) => c.git.provider !== "local",
  "git.mirror_issues": (c) => c.git.provider !== "local",
  "git.mirror_milestones": (c) => c.git.provider === "github" && c.git.mirror_issues,
  "git.poll_seconds": (c) => c.git.provider !== "local",
  "execution.image": (c) => c.execution.isolation === "docker",
  "execution.harnesses": (c) => c.execution.isolation === "docker",
  "execution.network": (c) => c.execution.isolation === "docker",
  "execution.claude_token_env": (c) => c.execution.isolation === "docker",
  "execution.claude_token_file": (c) => c.execution.isolation === "docker",
  "budget.per_run_usd": (c) => c.budget.enforce,
  "budget.per_kind": (c) => c.budget.enforce,
  "budget.per_story_usd": (c) => c.budget.enforce,
  "budget.per_sprint_usd": (c) => c.budget.enforce,
  "budget.per_run_output_tokens": (c) => c.budget.enforce,
  "notifications.on": (c) => c.notifications.desktop || !!c.notifications.webhook,
};

/** Zod v4 schema internals, as far as this file reads them. */
interface Def {
  type: string;
  innerType?: z.ZodType;
  element?: z.ZodType;
  values?: unknown[];
}
const defOf = (s: z.ZodType): Def => (s as unknown as { def: Def }).def;
const shapeOf = (s: z.ZodType): Record<string, z.ZodType> =>
  (s as unknown as { shape: Record<string, z.ZodType> }).shape;

function unwrap(s: z.ZodType): { schema: z.ZodType; optional: boolean } {
  let optional = false;
  let cur = s;
  for (;;) {
    const d = defOf(cur);
    if (d.type === "optional") optional = true;
    if (["default", "prefault", "optional", "nullable"].includes(d.type) && d.innerType) cur = d.innerType;
    else return { schema: cur, optional };
  }
}

function leaf(s: z.ZodType): Pick<Setting, "kind" | "choices"> {
  const d = defOf(s);
  switch (d.type) {
    case "boolean":
      return { kind: "boolean" };
    case "number":
      return { kind: (s as unknown as { isInt?: boolean }).isInt ? "integer" : "number" };
    case "enum":
      return { kind: "enum", choices: (s as unknown as { options: string[] }).options };
    case "literal":
      return { kind: "fixed", choices: (d.values ?? []).map(String) };
    case "array": {
      const el = unwrap(d.element!).schema;
      if (defOf(el).type === "object") return { kind: "json" };
      return defOf(el).type === "enum"
        ? { kind: "list", choices: (el as unknown as { options: string[] }).options }
        : { kind: "list" };
    }
    case "record":
      return { kind: "map" };
    default:
      return { kind: "string" };
  }
}

function getIn(obj: unknown, path: string[]): unknown {
  let cur = obj;
  for (const p of path)
    cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[p] : undefined;
  return cur;
}

let cached: Setting[] | undefined;

/** Every setting of project.yaml, in the schema's order (`version` left out). */
export function projectSettings(): Setting[] {
  if (cached) return cached;
  const defaults = ProjectConfigSchema.parse({ project: "" });
  const out: Setting[] = [];
  const walk = (s: z.ZodType, path: string[]): void => {
    const { schema, optional } = unwrap(s);
    if (defOf(schema).type === "object") {
      for (const [k, v] of Object.entries(shapeOf(schema))) walk(v, [...path, k]);
      return;
    }
    const key = path.join(".");
    if (key === "version") return;
    out.push({
      key,
      path,
      section: path.length > 1 ? path[0]! : "general",
      ...leaf(schema),
      optional,
      default: key === "project" ? undefined : getIn(defaults, path),
      description: DESCRIPTIONS[key] ?? "",
    });
  };
  walk(ProjectConfigSchema, []);
  cached = out;
  return out;
}

export function findSetting(key: string): Setting {
  const all = projectSettings();
  const s = all.find((x) => x.key === key);
  if (s) return s;
  const near = all.filter((x) => x.key.endsWith(`.${key}`) || x.key.startsWith(`${key}.`)).map((x) => x.key);
  throw new ConfigError(
    `no setting ${key}${near.length ? `: did you mean ${near.slice(0, 6).join(", ")}?` : ""} (\`mozart config\` lists them)`,
  );
}

const TRUE = ["true", "yes", "y", "on", "1"];
const FALSE = ["false", "no", "n", "off", "0"];

/** Turns what the human typed into the setting's value; throws ConfigError when it does not fit. */
export function parseSettingValue(s: Setting, raw: string): unknown {
  const v = raw.trim();
  const bad = (why: string): never => {
    throw new ConfigError(`${s.key}: ${why}`);
  };
  switch (s.kind) {
    case "fixed":
      return bad(`is always ${s.choices?.join(" | ")}`);
    case "boolean":
      if (TRUE.includes(v.toLowerCase())) return true;
      if (FALSE.includes(v.toLowerCase())) return false;
      return bad(`"${raw}" is not true or false`);
    case "integer":
    case "number": {
      const n = Number(v.replace(/_/g, ""));
      if (v === "" || !Number.isFinite(n)) return bad(`"${raw}" is not a number`);
      if (s.kind === "integer" && !Number.isInteger(n)) return bad(`"${raw}" is not a whole number`);
      return n;
    }
    case "enum":
      if (!s.choices?.includes(v)) return bad(`"${raw}" is not one of ${s.choices?.join(", ")}`);
      return v;
    case "list": {
      let items: unknown;
      if (v.startsWith("[")) {
        try {
          items = JSON.parse(v);
        } catch {
          return bad(`"${raw}" is not a JSON list`);
        }
        if (!Array.isArray(items)) return bad(`"${raw}" is not a list`);
      } else
        items = v
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean);
      const list = (items as unknown[]).map(String);
      const wrong = s.choices ? list.filter((x) => !s.choices!.includes(x)) : [];
      if (wrong.length) return bad(`${wrong.join(", ")}: not among ${s.choices!.join(", ")}`);
      return list;
    }
    case "json": {
      try {
        const items = JSON.parse(v) as unknown;
        if (!Array.isArray(items)) return bad(`"${raw}" is not a JSON list`);
        return items;
      } catch {
        return bad(`"${raw}" is not JSON (a list of objects)`);
      }
    }
    case "map": {
      if (v.startsWith("{")) {
        try {
          return JSON.parse(v) as unknown;
        } catch {
          return bad(`"${raw}" is not a JSON object`);
        }
      }
      const out: Record<string, number> = {};
      for (const pair of v
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean)) {
        const m = /^([^=]+)=(.+)$/.exec(pair);
        const n = m ? Number(m[2]!.trim()) : NaN;
        if (!m || !Number.isFinite(n)) return bad(`"${pair}" is not name=number`);
        out[m[1]!.trim()] = n;
      }
      return out;
    }
    default:
      return raw;
  }
}

/** How a value reads in a list or a prompt. */
export function formatSettingValue(v: unknown): string {
  if (v === undefined) return "(not set)";
  if (v === "") return '""';
  if (Array.isArray(v))
    return v.length
      ? v.map((x) => (x && typeof x === "object" ? JSON.stringify(x) : String(x))).join(", ")
      : "(none)";
  if (v && typeof v === "object")
    return (
      Object.entries(v)
        .map(([k, x]) => `${k}=${String(x)}`)
        .join(", ") || "(none)"
    );
  return String(v);
}

export function describeChoices(s: Setting): string {
  switch (s.kind) {
    case "enum":
      return s.choices!.join(" | ");
    case "fixed":
      return `always ${s.choices!.join("")}`;
    case "boolean":
      return "true | false";
    case "list":
      return s.choices ? `list of ${s.choices.join(", ")}` : "list, comma-separated";
    case "map":
      return "name=number, ...";
    case "json":
      return "JSON list of objects";
    default:
      return s.kind;
  }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export interface SettingRow {
  setting: Setting;
  value: unknown;
  isDefault: boolean;
}

export function settingRows(cfg: ProjectConfig): SettingRow[] {
  return projectSettings().map((s) => {
    const value = getIn(cfg, s.path);
    return { setting: s, value, isDefault: s.key === "project" || same(value, s.default) };
  });
}

/** The list `mozart config` prints, grouped by section; a `*` marks a value changed from its default. */
export function renderSettings(cfg: ProjectConfig): string {
  const rows = settingRows(cfg);
  const nameOf = (s: Setting): string => (s.path.length > 1 ? s.path.slice(1).join(".") : s.key);
  const width = Math.max(...rows.map((r) => nameOf(r.setting).length));
  const valueWidth = Math.min(28, Math.max(...rows.map((r) => formatSettingValue(r.value).length)));
  const lines: string[] = [];
  let section = "";
  for (const r of rows) {
    const s = r.setting;
    if (s.section !== section) {
      section = s.section;
      lines.push("", section);
    }
    const name = nameOf(s);
    const value = formatSettingValue(r.value);
    lines.push(
      `  ${r.isDefault ? " " : "*"} ${name.padEnd(width)}  ${value.padEnd(valueWidth)}  ${describeChoices(s)}`,
    );
  }
  lines.push(
    "",
    "* changed from the default.",
    "`mozart config <key>` explains a setting (keys are section.name, e.g. git.provider);",
    "`mozart config <key> <value>` changes it, `--unset` resets it; `mozart config --wizard` walks through them.",
  );
  return lines.slice(1).join("\n");
}

/** `mozart config <key>`: one setting in full. */
export function renderSetting(cfg: ProjectConfig, key: string): string {
  const s = findSetting(key);
  const value = getIn(cfg, s.path);
  return [
    `${s.key} = ${formatSettingValue(value)}`,
    s.description && `  ${s.description}`,
    `  values:  ${describeChoices(s)}${s.optional ? " (optional)" : ""}`,
    s.key !== "project" ? `  default: ${formatSettingValue(s.default)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Applies changes to project.yaml: a value sets the key, undefined removes it (its default applies).
 * Keeps the file's comments; validates the whole config before writing and throws ConfigError
 * without writing when it does not hold. Returns the new config.
 */
export function writeSettings(repo: string, changes: Array<{ key: string; value: unknown }>): ProjectConfig {
  const path = projectConfigPath(repo);
  const doc = parseDocument(readFileSync(path, "utf8"));
  for (const c of changes) {
    const s = findSetting(c.key);
    if (c.value === undefined) {
      if (doc.hasIn(s.path)) doc.deleteIn(s.path);
    } else doc.setIn(s.path, c.value);
  }
  let cfg: ProjectConfig;
  try {
    cfg = parseProjectConfig(doc.toJS(), "project.yaml");
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  atomicWrite(path, doc.toString());
  return cfg;
}

export interface WizardIO {
  ask(question: string): Promise<string>;
  print(line: string): void;
}

const SECTION_TITLES: Record<string, string> = {
  general: "General",
  git: "Git and merging",
  commands: "Commands",
  workflow: "Workflow and gates",
  budget: "Budgets",
  notifications: "Notifications",
  memory: "Memory",
  execution: "Execution (Docker isolation)",
};

const yes = (a: string, dflt: boolean): boolean => (a.trim() ? TRUE.includes(a.trim().toLowerCase()) : dflt);

/**
 * `mozart config --wizard`: section by section, asks whether to go through it, then each setting
 * that matters given the answers so far. Enter keeps a value, `-` resets it to the default, `?`
 * explains it. Nothing is written until the human confirms the summary. `sections` limits it.
 */
export async function runConfigWizard(
  repo: string,
  cfg: ProjectConfig,
  io: WizardIO,
  sections?: string[],
): Promise<{ saved: boolean; changes: Array<{ key: string; value: unknown }> }> {
  const changes = new Map<string, unknown>();
  let pending = structuredClone(cfg);
  const groups = [...new Set(projectSettings().map((s) => s.section))].filter(
    (g) => !sections || sections.includes(g),
  );
  io.print("Enter keeps a value, - resets it to its default, ? explains the setting.");
  for (const g of groups) {
    const settings = projectSettings().filter((s) => s.section === g && s.kind !== "fixed");
    if (
      !sections &&
      !yes(
        await io.ask(`\n${SECTION_TITLES[g] ?? g} (${settings.length} settings): go through them? [y/N] `),
        false,
      )
    )
      continue;
    for (const s of settings) {
      if (RELEVANT[s.key] && !RELEVANT[s.key]!(pending)) continue;
      const current = getIn(pending, s.path);
      for (;;) {
        const a = (
          await io.ask(`  ${s.key} (${describeChoices(s)}) [${formatSettingValue(current)}]: `)
        ).trim();
        if (a === "?") {
          io.print(
            `    ${s.description || "(no description)"}\n    default: ${formatSettingValue(s.default)}`,
          );
          continue;
        }
        if (!a) break;
        try {
          const value = a === "-" ? undefined : parseSettingValue(s, a);
          const next = structuredClone(pending) as Record<string, unknown>;
          const parent = getIn(next, s.path.slice(0, -1)) as Record<string, unknown>;
          parent[s.path.at(-1)!] = value === undefined ? s.default : value;
          pending = parseProjectConfig(next);
          if (same(value === undefined ? s.default : value, getIn(cfg, s.path))) changes.delete(s.key);
          else changes.set(s.key, value);
          break;
        } catch (e) {
          io.print(`    ${(e as Error).message}`);
        }
      }
    }
  }
  const list = [...changes].map(([key, value]) => ({ key, value }));
  if (!list.length) {
    io.print("\nNo changes.");
    return { saved: false, changes: [] };
  }
  io.print("\nChanges:");
  for (const c of list)
    io.print(
      `  ${c.key}: ${formatSettingValue(getIn(cfg, findSetting(c.key).path))} -> ${c.value === undefined ? `default (${formatSettingValue(findSetting(c.key).default)})` : formatSettingValue(c.value)}`,
    );
  if (!yes(await io.ask("Save them to .mozart/project.yaml? [Y/n] "), true)) {
    io.print("Not saved.");
    return { saved: false, changes: list };
  }
  writeSettings(repo, list);
  io.print("Saved.");
  return { saved: true, changes: list };
}
