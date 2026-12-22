// Metrics computed from the ledger (docs/07-visualization-reporting.md, "Metrics (computed, not
// generated)"). Reports and status views show these numbers; agents only write narrative around them.
import { doneByHuman } from "../workflow/story-machine.ts";
import { LedgerIndex } from "../ledger/index.ts";
import type { Ledger } from "../ledger/ledger.ts";
import {
  STORY_STATUSES,
  type RunRecord,
  type Sprint,
  type Story,
  type StoryStatus,
} from "../ledger/schemas.ts";

export interface Aggregate {
  key: string;
  runs: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface Metrics {
  sprint?: {
    id: string;
    status: string;
    startedAt?: string;
    finishedAt?: string;
    points: number;
    stories: number;
    waves: number;
  };
  counts: Record<StoryStatus, number>;
  storiesDone: number;
  storiesTotal: number;
  pointsDone: number;
  pointsTotal: number;
  /** Median ready → done time of finished stories. */
  medianLeadTimeMs?: number;
  /** Share of finished stories that passed review first time with no failed attempt. */
  firstPassRate?: number;
  failedAttempts: number;
  escalations: number;
  reviewCycles: number;
  conflicts: number;
  byRole: Aggregate[];
  byHarness: Aggregate[];
  byStory: { id: string; costUsd: number; runs: number }[];
  cost: {
    totalUsd: number;
    basis: "billed" | "notional" | "mixed" | "none";
    runsWithoutCost: number;
    /** Harnesses whose runs reported no cost (e.g. agy on a subscription). */
    uncostedHarnesses: string[];
  };
  /** Most implement runs that overlapped in the sprint, vs. the widest wave of the plan. */
  parallelism: { achieved: number; possible: number };
  /** Human interventions for the current sprint (answers, retries, cancels, allows), counted from the previous sprint's end. */
  interventions: number;
  /** Interventions over the whole project. */
  projectInterventions: number;
  /** Approvals given for the current sprint (since the previous sprint finished). */
  approvals: number;
  /** PM, design and backlog runs that planned the current sprint (since the previous one finished). */
  planningCostUsd: number;
  elapsedMs?: number;
  /** Cost of runs since the current sprint started (what budget.per_sprint_usd limits). */
  sprintCostUsd: number;
  /** Projections across sprints (docs/07, "Metrics"). */
  projections: Projections;
}

export interface SprintStat {
  id: string;
  status: string;
  stories: number;
  points: number;
  /** Points of the sprint's stories that finished while it ran. */
  pointsDone: number;
  carriedOver: number;
  costUsd: number;
  /** PM, design and backlog runs between the previous sprint's end and this one's start. */
  planningCostUsd: number;
  interventions: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface Projections {
  sprints: SprintStat[];
  /** Mean points done per finished sprint. */
  velocity?: number;
  /** Points done per day since the first sprint started (once a day has passed). */
  throughputPerDay?: number;
  /** Project cost per point done (cost basis as in `cost`). */
  costPerPoint?: number;
  pointsDoneTotal: number;
  /** Current sprint: points remaining over time, starting at its start. */
  burndown: { at: string; remaining: number }[];
  /** Current sprint: finish time at the rate observed so far. */
  forecastFinish?: string;
}

function doneAt(s: Story): string | undefined {
  return [...s.history].reverse().find((h) => h.to === "done")?.at;
}

const PLANNING_KINDS = new Set(["pm", "design", "backlog"]);

/** The planning window of sprint `i`: after the previous sprint finished, until this one started. */
function planningWindow(sprints: Sprint[], i: number): (at: string) => boolean {
  const from = i > 0 ? (sprints[i - 1]!.finished_at ?? sprints[i - 1]!.started_at ?? "") : "";
  const to = sprints[i]!.started_at ?? "9999";
  return (at) => at > from && at <= to;
}

function planningCost(runs: RunRecord[], sprints: Sprint[], i: number): number {
  const inWindow = planningWindow(sprints, i);
  return runs
    .filter((r) => PLANNING_KINDS.has(r.kind) && inWindow(r.started_at))
    .reduce((n, r) => n + (r.usage?.costUsd ?? 0), 0);
}

function projections(ledger: Ledger, stories: Story[], totalUsd: number): Projections {
  const sprints = ledger.sprints();
  const runs = ledger.runs();
  const events = ledger.events();
  const nowIso = new Date().toISOString();
  const stats: SprintStat[] = sprints.map((sp, i) => {
    const ids = new Set(sp.stories);
    const end = sp.finished_at ?? nowIso;
    const inWindow = (at?: string) => !!at && !!sp.started_at && at >= sp.started_at && at <= end;
    const mine = stories.filter((st) => ids.has(st.id));
    return {
      id: sp.id,
      status: sp.status,
      stories: sp.stories.length,
      points: sp.points,
      pointsDone: mine.filter((st) => inWindow(doneAt(st))).reduce((n, st) => n + st.estimate, 0),
      carriedOver: sp.carried_over.length,
      // Every run in the sprint's window (stories, triage, the retro, a PM chat during the sprint): the
      // same rule as the status line's "cost this sprint". Planning before the start has its own column.
      costUsd: runs.filter((r) => inWindow(r.started_at)).reduce((n, r) => n + (r.usage?.costUsd ?? 0), 0),
      planningCostUsd: planningCost(runs, sprints, i),
      interventions: events.filter(
        (e) => e.type === "human.intervention" && planningWindowOrSprint(sprints, i, e.ts),
      ).length,
      startedAt: sp.started_at,
      finishedAt: sp.finished_at,
      durationMs: sp.started_at ? Date.parse(end) - Date.parse(sp.started_at) : undefined,
    };
  });
  const finished = stats.filter((x) => x.status === "done" && x.startedAt);
  const pointsDoneTotal = stories.filter((st) => st.status === "done").reduce((n, st) => n + st.estimate, 0);
  const firstStart = stats.find((x) => x.startedAt)?.startedAt;
  const days = firstStart ? (Date.now() - Date.parse(firstStart)) / 86_400_000 : 0;

  const cur = sprints.at(-1);
  const burndown: Projections["burndown"] = [];
  let forecastFinish: string | undefined;
  if (cur?.started_at) {
    const ids = new Set(cur.stories);
    const end = cur.finished_at ?? nowIso;
    const dones = stories
      .filter((st) => ids.has(st.id))
      .map((st) => ({ at: doneAt(st), pts: st.estimate }))
      .filter((d): d is { at: string; pts: number } => !!d.at && d.at >= cur.started_at! && d.at <= end)
      .sort((a, b) => a.at.localeCompare(b.at));
    let remaining = cur.points;
    burndown.push({ at: cur.started_at, remaining });
    for (const d of dones) burndown.push({ at: d.at, remaining: (remaining -= d.pts) });
    if (cur.status !== "done") burndown.push({ at: nowIso, remaining });
    const doneSoFar = cur.points - remaining;
    const elapsed = Date.now() - Date.parse(cur.started_at);
    if (cur.status !== "done" && doneSoFar > 0 && remaining > 0)
      forecastFinish = new Date(Date.now() + (remaining * elapsed) / doneSoFar).toISOString();
  }
  return {
    sprints: stats,
    velocity: finished.length ? finished.reduce((n, x) => n + x.pointsDone, 0) / finished.length : undefined,
    // a rate per day means little over less than a day
    throughputPerDay: days >= 1 ? pointsDoneTotal / days : undefined,
    costPerPoint: pointsDoneTotal > 0 && totalUsd > 0 ? totalUsd / pointsDoneTotal : undefined,
    pointsDoneTotal,
    burndown,
    forecastFinish,
  };
}

function median(xs: number[]): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1]! + s[m]!) / 2;
}

function leadTime(s: Story): number | undefined {
  const ready = s.history.find((h) => h.to === "ready")?.at;
  const done = [...s.history].reverse().find((h) => h.to === "done")?.at;
  return ready && done ? Date.parse(done) - Date.parse(ready) : undefined;
}

function maxOverlap(intervals: [number, number][]): number {
  const points = intervals.flatMap(([a, b]) => [
    [a, 1],
    [b, -1],
  ]) as [number, number][];
  points.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let cur = 0;
  let best = 0;
  for (const [, d] of points) best = Math.max(best, (cur += d));
  return best;
}

export function computeMetrics(ledger: Ledger): Metrics {
  const stories = ledger.stories();
  const sprint = ledger.currentSprint();
  const inSprint = sprint ? stories.filter((s) => sprint.stories.includes(s.id)) : stories;
  const counts = Object.fromEntries(STORY_STATUSES.map((s) => [s, 0])) as Record<StoryStatus, number>;
  for (const s of inSprint) counts[s.status] += 1;
  const done = inSprint.filter((s) => s.status === "done");

  const idx = LedgerIndex.open(ledger);
  let byRole: Aggregate[];
  let byHarness: Aggregate[];
  let byStory: Metrics["byStory"];
  let costRows: { basis: string | null; n: number; cost: number | null }[];
  let uncosted: { harness: string }[];
  try {
    const agg = (col: "role" | "harness") =>
      idx.query<Aggregate>(
        `SELECT ${col} AS key, count(*) AS runs,
           sum(CASE WHEN outcome IS NOT 'completed' OR status IN ('failed') THEN 1 ELSE 0 END) AS failed,
           sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
           coalesce(sum(cost_usd), 0) AS costUsd, coalesce(sum(duration_ms), 0) AS durationMs
         FROM runs GROUP BY ${col} ORDER BY costUsd DESC, runs DESC`,
      );
    byRole = agg("role");
    // fake:<scenario path> is one harness for reporting
    byHarness = agg("harness").map((a) => (a.key.startsWith("fake:") ? { ...a, key: "fake" } : a));
    byStory = idx.query<{ id: string; costUsd: number; runs: number }>(
      "SELECT story AS id, coalesce(sum(cost_usd), 0) AS costUsd, count(*) AS runs FROM runs WHERE story IS NOT NULL GROUP BY story ORDER BY costUsd DESC",
    );
    costRows = idx.query(
      "SELECT cost_basis AS basis, count(*) AS n, sum(cost_usd) AS cost FROM runs GROUP BY cost_basis",
    );
    uncosted = idx.query(
      "SELECT DISTINCT harness FROM runs WHERE cost_basis = 'unknown' OR cost_basis IS NULL ORDER BY harness",
    );
  } finally {
    idx.close();
  }

  const totalUsd = costRows.reduce((n, r) => n + (r.cost ?? 0), 0);
  const bases = new Set(
    costRows.filter((r) => r.basis === "billed" || r.basis === "notional").map((r) => r.basis),
  );
  const basis =
    bases.size === 0 ? "none" : bases.size > 1 ? "mixed" : ([...bases][0] as "billed" | "notional");

  const allSprints = ledger.sprints();
  const si = sprint ? allSprints.findIndex((x) => x.id === sprint.id) : -1;
  const start = sprint?.started_at;
  const end = sprint?.finished_at ?? new Date().toISOString();
  const inSprintWindow = (at: string) => !!start && at >= start && at <= end;
  const runs = ledger
    .runs()
    .filter((r) => r.finished_at && r.story && r.kind === "implement" && inSprintWindow(r.started_at));
  const intervals = runs.map(
    (r) => [Date.parse(r.started_at), Date.parse(r.finished_at!)] as [number, number],
  );
  const events = ledger.events();
  // A story the human marked done says nothing about the agents.
  const byAgents = done.filter((s) => !doneByHuman(s));
  const leads = byAgents.map(leadTime).filter((x): x is number => x !== undefined);
  // From the status history, which is append-only (`mozart retry` clears attempts and review cycles).
  const entered = (st: Story, to: StoryStatus) => st.history.filter((h) => h.to === to).length;
  const firstPass = byAgents.filter(
    (st) => !entered(st, "failed") && !entered(st, "changes_requested") && !entered(st, "escalated"),
  );

  return {
    sprint: sprint && {
      id: sprint.id,
      status: sprint.status,
      startedAt: sprint.started_at,
      finishedAt: sprint.finished_at,
      points: sprint.points,
      stories: sprint.stories.length,
      waves: sprint.waves.length,
    },
    counts,
    storiesDone: done.length,
    storiesTotal: inSprint.length,
    pointsDone: done.reduce((n, s) => n + s.estimate, 0),
    pointsTotal: inSprint.reduce((n, s) => n + s.estimate, 0),
    medianLeadTimeMs: median(leads),
    firstPassRate: byAgents.length ? firstPass.length / byAgents.length : undefined,
    failedAttempts: inSprint.reduce((n, st) => n + entered(st, "failed"), 0),
    escalations: inSprint.reduce((n, st) => n + entered(st, "escalated"), 0),
    reviewCycles: inSprint.reduce((n, st) => n + entered(st, "changes_requested"), 0),
    conflicts: events.filter((e) => e.type === "merge.conflict").length,
    byRole,
    byHarness,
    byStory,
    cost: {
      totalUsd,
      basis,
      runsWithoutCost: costRows
        .filter((r) => r.basis === "unknown" || r.basis === null)
        .reduce((n, r) => n + r.n, 0),
      uncostedHarnesses: uncosted.map((u) => (u.harness.startsWith("fake:") ? "fake" : u.harness)),
    },
    sprintCostUsd: start
      ? ledger
          .runs()
          .filter((r) => inSprintWindow(r.started_at))
          .reduce((n, r) => n + (r.usage?.costUsd ?? 0), 0)
      : 0,
    planningCostUsd: si >= 0 ? planningCost(ledger.runs(), allSprints, si) : 0,
    projections: projections(ledger, stories, totalUsd),
    parallelism: {
      achieved: maxOverlap(intervals),
      possible: Math.max(0, ...(sprint?.waves.map((w) => w.length) ?? [0])),
    },
    interventions: events.filter(
      (e) => e.type === "human.intervention" && (si < 0 || planningWindowOrSprint(allSprints, si, e.ts)),
    ).length,
    projectInterventions: events.filter((e) => e.type === "human.intervention").length,
    approvals: events.filter(
      (e) => e.type === "human.approval" && (si < 0 || planningWindowOrSprint(allSprints, si, e.ts)),
    ).length,
    elapsedMs: sprint?.started_at
      ? Date.parse(sprint.finished_at ?? new Date().toISOString()) - Date.parse(sprint.started_at)
      : undefined,
  };
}

/** From the end of the previous sprint to the end of this one: planning, gates and the run. */
function planningWindowOrSprint(sprints: Sprint[], i: number, at: string): boolean {
  const from = i > 0 ? (sprints[i - 1]!.finished_at ?? "") : "";
  return at > from && at <= (sprints[i]!.finished_at ?? "9999");
}

export function fmtDuration(ms: number | undefined): string {
  if (ms === undefined) return "-";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function fmtCost(m: Metrics): string {
  if (m.cost.basis === "none") return "cost not reported";
  const label =
    m.cost.basis === "notional"
      ? " notional (subscription, list price)"
      : m.cost.basis === "mixed"
        ? " (billed + notional)"
        : "";
  const h = m.cost.uncostedHarnesses;
  const unknown = m.cost.runsWithoutCost
    ? `; excludes ${m.cost.runsWithoutCost} ${h.length ? `${h.join("/")} ` : ""}run(s), which report no cost`
    : "";
  return `$${m.cost.totalUsd.toFixed(2)}${label}${unknown}`;
}

export function fmtTokens(n: number): string {
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(0)}k` : String(n);
}
