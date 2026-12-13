// Project configuration: .mozart/project.yaml (examples/mozart.project.yaml).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";

const Gate = z.enum(["required", "auto"]);

export const ProjectConfigSchema = z.object({
  version: z.literal(1).default(1),
  project: z.string(),
  team: z.string().default("default"),
  git: z
    .object({
      provider: z.literal("local").default("local"),
      integration_branch: z.string().default("mozart/integration"),
      main_branch: z.string().default("main"),
      branch_prefix: z.string().default("mozart/"),
      delete_merged_branches: z.boolean().default(true),
    })
    .prefault({}),
  /** Commands Mozart runs itself and allows engineers and reviewers to run. */
  commands: z
    .object({
      /** Run once in each fresh story worktree (e.g. "npm install"). */
      setup: z.string().optional(),
      test: z.string().default(""),
      build: z.string().optional(),
      lint: z.string().optional(),
      /** Extra command prefixes agents may run (e.g. "npx tsc"). */
      allow: z.array(z.string()).default([]),
    })
    .prefault({}),
  workflow: z
    .object({
      gates: z
        .object({
          features_approval: z.literal("required").default("required"),
          design_approval: z.enum(["always", "high_risk", "never"]).default("high_risk"),
          sprint_start: Gate.default("required"),
        })
        .prefault({}),
      dependency_policy: z.literal("after_merge").default("after_merge"),
      max_story_points: z.number().int().positive().default(5),
      /** Points one sprint takes; the rest of the backlog waits for the next. */
      sprint_points: z.number().int().positive().default(40),
      max_retries: z.number().int().nonnegative().default(2),
      max_review_cycles: z.number().int().nonnegative().default(2),
      /** Repair rounds for an invalid backlog before `mozart plan` gives up. */
      max_backlog_repairs: z.number().int().nonnegative().default(2),
      test_timeout_minutes: z.number().positive().default(10),
      /** The Scrum Master's retro at sprint end (writes reports/<sprint>-retro.md, curates learnings). */
      retro: z.boolean().default(true),
    })
    .prefault({}),
  budget: z
    .object({
      per_run_usd: z.number().positive().default(2),
      per_story_usd: z.number().positive().default(6),
      per_sprint_usd: z.number().positive().default(40),
      /** For harnesses that report no cost (agy): stop a run after this many output tokens. */
      per_run_output_tokens: z.number().int().positive().default(60_000),
      on_exceeded: z.literal("pause_and_escalate").default("pause_and_escalate"),
    })
    .prefault({}),
  /** Pings when something waits on the human (src/notify.ts); sent by `mozart serve`. */
  notifications: z
    .object({
      desktop: z.boolean().default(true),
      /** POSTs JSON with a Slack/Discord-compatible `text` field. */
      webhook: z.url().optional(),
      on: z
        .array(z.enum(["gate", "needs_human", "budget", "sprint_done", "report"]))
        .default(["gate", "needs_human", "budget", "sprint_done", "report"]),
    })
    .prefault({}),
  memory: z
    .object({
      commit_ledger: z.boolean().default(true),
      brief_max_tokens: z.number().int().positive().default(2000),
      learnings_auto_accept: z.boolean().default(false),
      retrieval: z.literal("fts").default("fts"),
    })
    .prefault({}),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export class ProjectConfigError extends Error {}

export function projectConfigPath(repo: string): string {
  return join(repo, ".mozart", "project.yaml");
}

export function parseProjectConfig(raw: unknown, source = "project.yaml"): ProjectConfig {
  const r = ProjectConfigSchema.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new ProjectConfigError(`${source}: ${issues.join("; ")}`);
  }
  // Older configs put the test command under workflow.test_command.
  const legacy = (raw as { workflow?: { test_command?: unknown } } | undefined)?.workflow?.test_command;
  if (!r.data.commands.test && typeof legacy === "string") r.data.commands.test = legacy;
  return r.data;
}

export function loadProjectConfig(repo: string): ProjectConfig {
  const p = projectConfigPath(repo);
  if (!existsSync(p)) throw new ProjectConfigError(`no ${p}: run \`mozart init\` first`);
  let raw: unknown;
  try {
    raw = parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new ProjectConfigError(`${p}: ${(e as Error).message}`);
  }
  return parseProjectConfig(raw, p);
}

export function renderProjectConfig(cfg: ProjectConfig): string {
  return `# Mozart project config (see examples/mozart.project.yaml for every option).\n${stringify(cfg)}`;
}

/** Commands agents may run: the configured ones plus the extra allow-list. */
export function allowedCommands(cfg: ProjectConfig): string[] {
  const c = cfg.commands;
  return [
    ...new Set([c.setup, c.test, c.build, c.lint, ...c.allow].filter((x): x is string => !!x && !!x.trim())),
  ];
}
