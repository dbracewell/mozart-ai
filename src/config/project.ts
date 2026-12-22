// Project configuration: .mozart/project.yaml (examples/mozart.project.yaml).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";

/** The agent image `mozart image build` builds (config/docker/Dockerfile); bump with the pinned CLIs. */
export const DEFAULT_IMAGE = "mozart-agent:1";

/** Harnesses that can run in the container (execution.harnesses). */
export const CONTAINER_HARNESSES = ["claude-code", "codex"] as const;

const Gate = z.enum(["required", "auto"]);

/** A task for an agent at the end of each sprint (workflow.post_sprint). */
export const PostSprintTaskSchema = z.object({
  /** The team role that does it; its profile must extend engineer (tech_writer, engineer, devops...). */
  role: z.string().min(1),
  title: z.string().min(1),
  /** What to do. The agent is also told what the sprint merged. */
  task: z.string().min(1),
  /** Reviews, as in a story's `needs` (tester, security, code_reviewer, or another review role). */
  needs: z.array(z.string()).default([]),
  areas: z.array(z.string()).default([]),
  acceptance_criteria: z.array(z.string()).default([]),
  /** Run it even when the sprint merged nothing. */
  always: z.boolean().default(false),
});
export type PostSprintTask = z.infer<typeof PostSprintTaskSchema>;

export const ProjectConfigSchema = z.object({
  version: z.literal(1).default(1),
  project: z.string(),
  git: z
    .object({
      /** local: merge into the local integration branch. Others: through pull/merge requests (docs/06). */
      provider: z.enum(["local", "github", "gitlab", "gitea"]).default("local"),
      integration_branch: z.string().default("mozart/integration"),
      main_branch: z.string().default("main"),
      branch_prefix: z.string().default("mozart/"),
      delete_merged_branches: z.boolean().default(true),
      /** The git remote that points at the forge's repository. */
      remote: z.string().default("origin"),
      /** The forge CLI to run (default gh, glab or tea); tests point it at the fake forge. */
      cli: z.string().optional(),
      merge_method: z.enum(["squash", "merge", "rebase"]).default("squash"),
      /**
       * true: never merge a PR without passing checks. false: wait for checks the PR has, and merge a PR
       * that still has none after ci_grace_seconds.
       */
      require_ci: z.boolean().default(false),
      ci_grace_seconds: z.number().nonnegative().default(90),
      ci_timeout_minutes: z.number().positive().default(30),
      /** D6: wait for a human's approval on the forge before merging a story's PR. */
      require_human_pr_review: z.boolean().default(false),
      /** Open story PRs as drafts; Mozart marks one ready once its checks and review passed, then merges it. */
      draft_prs: z.boolean().default(false),
      /** At sprint end, open a PR from the integration branch to main for the human to merge. */
      promote_pr: z.boolean().default(true),
      /** First poll interval for PR status; doubles up to 60 s. */
      poll_seconds: z.number().positive().default(10),
    })
    .prefault({}),
  /** Where the epics and stories live (docs/06, "Issue tracker"); independent of git.provider. */
  tracker: z
    .object({
      /**
       * local: files under .mozart/backlog/. github: GitHub issues, read and written through gh; the
       * files are then a working copy that git ignores.
       */
      provider: z.enum(["local", "github"]).default("local"),
      /** The CLI to run (default: git.cli with git.provider github, else gh). */
      cli: z.string().optional(),
      /** A milestone per sprint, holding its stories' issues, closed when the sprint ends. */
      milestones: z.boolean().default(true),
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
      /** Starts the product or prints its usage (e.g. "node bin/todo.js"), so agents can check what they wrote. */
      run: z.string().optional(),
      /** Extra command prefixes agents may run (e.g. "npx tsc"). */
      allow: z.array(z.string()).default([]),
    })
    .prefault({}),
  workflow: z
    .object({
      gates: z
        .object({
          design_approval: z.enum(["always", "high_risk", "never"]).default("high_risk"),
          sprint_start: Gate.default("required"),
        })
        .prefault({}),
      /**
       * When a dependent story may start (docs/04, "Dependency policy"): after its dependencies merged,
       * or `after_done`: once its one unmerged dependency is implemented and in review, branching from
       * that dependency's branch (stacked branches).
       */
      dependency_policy: z.enum(["after_merge", "after_done"]).default("after_merge"),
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
      /**
       * Tasks run when every story of a sprint is finished, before the retro: each becomes a story for
       * `role` (one that can implement, e.g. tech_writer) and merges like any other.
       */
      post_sprint: z.array(PostSprintTaskSchema).default([]),
    })
    .prefault({}),
  budget: z
    .object({
      /**
       * false: no budget stops at all (no dollar or output-token caps on runs, stories or the sprint),
       * e.g. on subscriptions where the reported cost is not money spent. Costs are still recorded.
       */
      enforce: z.boolean().default(true),
      per_run_usd: z.number().positive().default(2),
      /**
       * Per-run budgets for some run kinds, overriding per_run_usd: planning runs on a large model read
       * the whole product and design, and cost more than an implement run (Phase 4 exit run).
       */
      per_kind: z.record(z.string(), z.number().positive()).default({ pm: 4, design: 4 }),
      per_story_usd: z.number().positive().default(6),
      per_sprint_usd: z.number().positive().default(40),
      /** For harnesses that report no cost (agy): stop a run after this many output tokens. */
      per_run_output_tokens: z.number().int().positive().default(60_000),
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
      brief_max_tokens: z.number().int().positive().default(2000),
      learnings_auto_accept: z.boolean().default(false),
      /** Give Claude Code, Codex, OpenCode and Copilot runs the mozart-memory MCP server (docs/08). */
      mcp: z.boolean().default(true),
    })
    .prefault({}),
  /** Where agent runs execute (D8): on the host, or in a container that sees only the story's worktree. */
  execution: z
    .object({
      isolation: z.enum(["none", "docker"]).default("none"),
      /** Built with `mozart image build`. */
      image: z.string().default(DEFAULT_IMAGE),
      /** Harnesses that run in the container; others stay on the host (agy has no Linux CLI; OpenCode 2.x keeps
       * its sign-in in a database Mozart cannot hand to a container). */
      harnesses: z.array(z.enum(CONTAINER_HARNESSES)).default(["claude-code", "codex"]),
      /** docker run --network. */
      network: z.string().default("bridge"),
      /** Where the Claude Code token (`claude setup-token`) comes from: an env var, or a file (default: `claude-token` in Mozart's config folder, ~/.config/mozart). */
      claude_token_env: z.string().default("CLAUDE_CODE_OAUTH_TOKEN"),
      claude_token_file: z.string().optional(),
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

/**
 * Settings that no longer exist, and what to tell a project that relied on one. `mozart init` writes
 * every setting, so files hold them at their defaults: those are dropped without a word.
 */
const REMOVED: Record<string, (v: unknown) => string | undefined> = {
  team: (v) => (v === "default" ? undefined : "never had an effect: the team is set in .mozart/team.yaml"),
  "git.mirror_issues": (v) =>
    v === true
      ? "was removed: `mozart config tracker.provider github` keeps the stories in GitHub issues"
      : undefined,
  "git.mirror_milestones": () => undefined,
  "workflow.gates.features_approval": () => undefined,
  // read by parseProjectConfig
  "workflow.test_command": () => undefined,
  "budget.on_exceeded": () => undefined,
  "memory.commit_ledger": (v) =>
    v === false ? "never had an effect: use .gitignore to keep .mozart/ out of git" : undefined,
  "memory.retrieval": () => undefined,
};

/** What `raw` says that has no effect: unknown names (typos), and removed settings that were in use. */
export function configWarnings(raw: unknown, cfg: ProjectConfig): string[] {
  const out: string[] = [];
  // Zod drops what the schema does not have, so a key missing from the parsed config is unknown.
  const walk = (a: unknown, b: unknown, path: string[]): void => {
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return;
    for (const [k, v] of Object.entries(a)) {
      const key = [...path, k].join(".");
      if (Object.hasOwn(b, k)) walk(v, (b as Record<string, unknown>)[k], [...path, k]);
      else if (!Object.hasOwn(REMOVED, key)) out.push(`unknown setting ${key} (ignored)`);
      else {
        const why = REMOVED[key]!(v);
        if (why) out.push(`${key} ${why}`);
      }
    }
  };
  walk(raw, cfg, []);
  return out;
}

/** `warn` is told about settings in the file that have no effect. */
export function loadProjectConfig(repo: string, warn?: (line: string) => void): ProjectConfig {
  const p = projectConfigPath(repo);
  if (!existsSync(p)) throw new ProjectConfigError(`no ${p}: run \`mozart init\` first`);
  let raw: unknown;
  try {
    raw = parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new ProjectConfigError(`${p}: ${(e as Error).message}`);
  }
  const cfg = parseProjectConfig(raw, p);
  if (warn) for (const w of configWarnings(raw, cfg)) warn(`.mozart/project.yaml: ${w}`);
  return cfg;
}

export function renderProjectConfig(cfg: ProjectConfig): string {
  return `# Mozart project config (see examples/mozart.project.yaml for every option).\n${stringify(cfg)}`;
}

/** Commands agents may run: the configured ones plus the extra allow-list. */
export function allowedCommands(cfg: ProjectConfig): string[] {
  const c = cfg.commands;
  return [
    ...new Set(
      [c.setup, c.test, c.build, c.lint, c.run, ...c.allow].filter((x): x is string => !!x && !!x.trim()),
    ),
  ];
}
