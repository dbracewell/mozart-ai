// The dashboard's view of a project, computed from the ledger with the same projections as the CLI
// (`mozart status`), so the two never disagree.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ProjectConfig } from "../config/project.ts";
import type { Team } from "../config/team.ts";
import { git, gitTry } from "../git/git.ts";
import { LAYOUT, MOZART_DIR, type Ledger } from "../ledger/ledger.ts";
import type { RunRecord, Story } from "../ledger/schemas.ts";
import { computeLeaderboard, type Leaderboard } from "../report/leaderboard.ts";
import { computeMetrics, type Metrics } from "../report/metrics.ts";
import { nextStep } from "../report/views.ts";
import { sprintCriticalPath } from "../workflow/backlog.ts";
import { gateStatus, type GateStatus } from "../workflow/gates.ts";
import { gateItem, promoteItem, storyItems, type NeedsYouItem } from "../workflow/needs-you.ts";

export type EngineState = "running" | "idle" | "paused" | "planning" | "stopping" | "read_only";

export interface ServeStatus {
  mode: "serve" | "read_only";
  engine: EngineState;
  /** The last engine or planning outcome, in words. */
  message?: string;
  /** Set while `plan` runs in the server. */
  planning?: boolean;
  /** Set while the Scrum Master changes the sprint (`change`). */
  changing?: boolean;
  /** The PM is writing a status report. */
  reporting?: boolean;
  /** A PM chat turn is running. */
  chatBusy?: boolean;
  /** The last `plan` in this server failed; kept until the next one starts. */
  planFailure?: { message: string; run?: string; next: boolean };
}

export interface StoryCard {
  id: string;
  epic?: string;
  title: string;
  status: Story["status"];
  estimate: number;
  depends_on: string[];
  needs: string[];
  areas: string[];
  /** The implementing role, when it is not the engineer. */
  role?: string;
  /** Its A/B experiment arm. */
  arm?: string;
  /** Stacked mode: the unmerged dependency its branch started from. */
  stackedOn?: string;
  assignee?: string;
  active?: Story["active"];
  awaiting_human: boolean;
  escalation?: string;
  sprint?: string;
  /** When it entered its current status. */
  since?: string;
  costUsd: number;
  runs: number;
  /** Its pull/merge request, with a forge provider. */
  pr?: Pick<
    NonNullable<Story["pr"]>,
    "number" | "url" | "state" | "rollup" | "review" | "waiting" | "checks"
  >;
}

export interface AgentCard {
  name: string;
  role: string;
  harness: string;
  model?: string;
  current?: { story: string; kind: string; run: string };
  runs: number;
  succeeded: number;
  costUsd: number;
  durationMs: number;
  outputTokens: number;
}

export interface DashboardState {
  project: string;
  generatedAt: string;
  serve: ServeStatus;
  gates: GateStatus;
  next?: string;
  needsYou: NeedsYouItem[];
  sprint?: {
    id: string;
    status: string;
    waves: string[][];
    points: number;
    criticalPath: string[];
    carriedOver: string[];
  };
  sprints: string[];
  stories: StoryCard[];
  team: AgentCard[];
  metrics: Metrics;
  leaderboard: Leaderboard;
  followUpsOpen: number;
  learningsPending: number;
  promptNotesPending: number;
  /** enforced false: budget.enforce is off, the limits are not applied. */
  budget: { enforced: boolean; perSprintUsd: number; perStoryUsd: number; perRunUsd: number };
  lastSeq: number;
}

const short = (h: string) => (h.startsWith("fake:") ? "fake" : h);

export function buildState(
  ledger: Ledger,
  project: ProjectConfig,
  team: Team,
  serve: ServeStatus,
): DashboardState {
  const stories = ledger.stories();
  const byId = new Map(stories.map((s) => [s.id, s]));
  const sprints = ledger.sprints();
  const sprint = sprints.at(-1);
  const runs = ledger.runs();
  const metrics = computeMetrics(ledger);
  const inSprint = new Map<string, string>();
  for (const sp of sprints) for (const id of sp.stories) inSprint.set(id, sp.id);

  const byStory = new Map<string, { cost: number; runs: number }>();
  for (const r of runs) {
    if (!r.story) continue;
    const b = byStory.get(r.story) ?? { cost: 0, runs: 0 };
    b.cost += r.usage?.costUsd ?? 0;
    b.runs += 1;
    byStory.set(r.story, b);
  }

  const needs: NeedsYouItem[] = [];
  if (serve.planFailure)
    needs.push({
      kind: "planning",
      ...serve.planFailure,
      text: `Planning failed: ${serve.planFailure.message}`,
    });
  const gate = gateItem(ledger, project);
  if (gate) needs.push(gate);
  needs.push(...storyItems(stories));
  const promote = promoteItem(ledger);
  if (promote) needs.push(promote);
  if (
    project.budget.enforce &&
    sprint?.status === "started" &&
    metrics.sprintCostUsd >= project.budget.per_sprint_usd
  )
    needs.push({
      kind: "budget",
      spent: metrics.sprintCostUsd,
      limit: project.budget.per_sprint_usd,
      text: `The sprint budget is used up ($${metrics.sprintCostUsd.toFixed(2)} of $${project.budget.per_sprint_usd}): raise budget.per_sprint_usd to continue`,
    });

  const agentRuns = new Map<string, RunRecord[]>();
  for (const r of runs) agentRuns.set(r.agent, [...(agentRuns.get(r.agent) ?? []), r]);
  // What each agent is doing now. Implement runs are on the story (`active`); review, triage and
  // merge runs are not, so read every run that has not finished (as the live stream does).
  const live = runs.filter((r) => !r.finished_at && r.story);
  const liveByAgent = new Map<string, { story: string; kind: string; run: string }>(
    live.map((r) => [r.agent, { story: r.story!, kind: r.kind, run: r.id }]),
  );
  for (const s of stories)
    if (s.active) liveByAgent.set(s.active.agent, { story: s.id, kind: s.active.kind, run: s.active.run });

  return {
    project: project.project,
    generatedAt: new Date().toISOString(),
    serve,
    gates: gateStatus(ledger, project),
    // The promote PR does not hold up planning the next sprint.
    next: needs.some((i) => i.kind !== "promote") ? undefined : nextStep(ledger, project, { ui: true }),
    needsYou: needs,
    sprint: sprint && {
      id: sprint.id,
      status: sprint.status,
      waves: sprint.waves,
      points: sprint.points,
      criticalPath: sprintCriticalPath(stories, sprint).path,
      carriedOver: sprint.carried_over,
    },
    sprints: sprints.map((s) => s.id),
    stories: stories.map((s) => ({
      id: s.id,
      epic: s.epic,
      title: s.title,
      status: s.status,
      estimate: s.estimate,
      depends_on: s.depends_on,
      needs: s.needs,
      areas: s.areas,
      role: s.roles[0] && s.roles[0] !== "engineer" ? s.roles[0] : undefined,
      arm: s.experiment?.arm,
      // Only while the base is unmerged: after that the story merges like any other.
      stackedOn:
        s.stacked_on && !["done", "merged"].includes(byId.get(s.stacked_on.story)?.status ?? "")
          ? s.stacked_on.story
          : undefined,
      assignee: s.assignee,
      active:
        s.active ??
        live
          .filter((r) => r.story === s.id)
          .map((r) => ({ run: r.id, kind: r.kind, agent: r.agent }))
          .at(-1),
      awaiting_human: s.awaiting_human,
      escalation: s.escalation,
      sprint: inSprint.get(s.id),
      since: s.history.at(-1)?.at,
      costUsd: byStory.get(s.id)?.cost ?? 0,
      runs: byStory.get(s.id)?.runs ?? 0,
      pr: s.pr && {
        number: s.pr.number,
        url: s.pr.url,
        state: s.pr.state,
        rollup: s.pr.rollup,
        review: s.pr.review,
        waiting: s.pr.waiting,
        checks: s.pr.checks,
      },
    })),
    team: team.agents.map((a) => {
      const rs = agentRuns.get(a.name) ?? [];
      return {
        name: a.name,
        role: a.role,
        harness: short(a.harness),
        model: a.model,
        current: liveByAgent.get(a.name),
        runs: rs.length,
        succeeded: rs.filter((r) => r.outcome === "completed" && r.status !== "failed").length,
        costUsd: rs.reduce((n, r) => n + (r.usage?.costUsd ?? 0), 0),
        durationMs: rs.reduce((n, r) => n + (r.duration_ms ?? 0), 0),
        outputTokens: rs.reduce((n, r) => n + (r.usage?.outputTokens ?? 0), 0),
      };
    }),
    metrics,
    leaderboard: computeLeaderboard(runs, stories, team.experiments),
    followUpsOpen: ledger.followUps().filter((u) => u.status === "open").length,
    learningsPending: ledger.learnings().filter((l) => l.status === "pending").length,
    promptNotesPending: ledger.promptNotes().filter((n) => n.status === "pending").length,
    budget: {
      enforced: project.budget.enforce,
      perSprintUsd: project.budget.per_sprint_usd,
      perStoryUsd: project.budget.per_story_usd,
      perRunUsd: project.budget.per_run_usd,
    },
    lastSeq: ledger.events().at(-1)?.seq ?? 0,
  };
}

const MAX_DIFF = 200_000;

/** A story with its runs, reviews and diff against integration (while its branch exists). */
export async function storyDetail(ledger: Ledger, project: ProjectConfig, id: string) {
  const story = ledger.readStory(id);
  const runs = ledger.runs().filter((r) => r.story === id);
  let diff: string | undefined;
  let stat: string | undefined;
  const integration = project.git.integration_branch;
  if (story.branch && (await gitTry(ledger.repo, ["rev-parse", "--verify", "--quiet", story.branch])).ok) {
    diff = await git(ledger.repo, ["diff", `${integration}...${story.branch}`]);
    stat = await git(ledger.repo, ["diff", "--stat", `${integration}...${story.branch}`]);
  } else if (story.merged_sha) {
    stat = await gitTry(ledger.repo, ["show", "--stat", "--format=%h %s", story.merged_sha]).then((r) =>
      r.ok ? r.stdout : undefined,
    );
  }
  if (diff && diff.length > MAX_DIFF) diff = `${diff.slice(0, MAX_DIFF)}\n… (diff truncated)`;
  return {
    story,
    runs,
    diff,
    stat,
    followUps: ledger.followUps().filter((u) => u.story === id),
  };
}

/** A run: its record, prompt, activity lines and (capped) transcript tail. */
export function runDetail(ledger: Ledger, id: string) {
  const record = ledger.readRun(id);
  if (!record) return undefined;
  const dir = ledger.runDir(id);
  const read = (f: string, max: number) => {
    const p = join(dir, f);
    if (!existsSync(p)) return undefined;
    const t = readFileSync(p, "utf8");
    return t.length > max ? `… (${t.length - max} earlier characters omitted)\n${t.slice(-max)}` : t;
  };
  return {
    record,
    prompt: read("prompt.md", 100_000),
    activity: parseActivity(read("activity.jsonl", 500_000) ?? ""),
  };
}

export function parseActivity(text: string): Record<string, unknown>[] {
  return text
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as Record<string, unknown>];
      } catch {
        return []; // a line being written
      }
    });
}

/** Markdown documents a human reads: product, design, ADRs, reports, the brief. */
export function listDocs(ledger: Ledger): { path: string; title: string; group: string }[] {
  const out: { path: string; title: string; group: string }[] = [];
  const add = (rel: string, group: string) => {
    const p = ledger.path(rel);
    if (!existsSync(p)) return;
    if (statSync(p).isDirectory()) {
      for (const f of readdirSync(p).sort()) if (f.endsWith(".md")) add(`${rel}/${f}`, group);
      return;
    }
    const first = readFileSync(p, "utf8")
      .split("\n")
      .find((l) => l.startsWith("# "));
    out.push({ path: rel, title: first?.slice(2).trim() ?? rel, group });
  };
  add(LAYOUT.vision, "Product");
  add(LAYOUT.features, "Product");
  add(LAYOUT.decisions, "Decisions");
  add(LAYOUT.design, "Design");
  add(LAYOUT.brief, "Memory");
  add(LAYOUT.reports, "Reports");
  return out;
}

/** A document by its path under .mozart/, if it is one listDocs offers. */
export function readDoc(ledger: Ledger, rel: string): string | undefined {
  if (!listDocs(ledger).some((d) => d.path === rel)) return undefined;
  const p = ledger.path(rel);
  // listDocs only offers files inside .mozart/; this double-checks against traversal
  if (relative(join(ledger.repo, MOZART_DIR), p).startsWith("..")) return undefined;
  return readFileSync(p, "utf8");
}

/** The latest activity across the most recent runs, newest first (seeds the dashboard's feed). */
export function recentActivity(ledger: Ledger, limit = 300, runs = 20): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const r of ledger.runs().slice(-runs)) {
    const p = join(ledger.runDir(r.id), "activity.jsonl");
    if (!existsSync(p)) continue;
    for (const a of parseActivity(readFileSync(p, "utf8")))
      if (a.type !== "usage") out.push({ ...a, run: r.id, story: r.story, agent: r.agent, kind: r.kind });
  }
  return out.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit);
}
