// Metrics computed from the ledger (docs/07-visualization-reporting.md, "Metrics (computed, not
// generated)"). Reports and status views show these numbers; agents only write narrative around them.
import { LedgerIndex } from "../ledger/index.ts";
import type { Ledger } from "../ledger/ledger.ts";
import { STORY_STATUSES, type Story, type StoryStatus } from "../ledger/schemas.ts";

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
  /** Most agent runs that overlapped, vs. the widest wave of the plan. */
  parallelism: { achieved: number; possible: number };
  interventions: number;
  approvals: number;
  elapsedMs?: number;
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

  const runs = ledger.runs().filter((r) => r.finished_at && r.story);
  const intervals = runs.map(
    (r) => [Date.parse(r.started_at), Date.parse(r.finished_at!)] as [number, number],
  );
  const events = ledger.events();
  const leads = done.map(leadTime).filter((x): x is number => x !== undefined);
  // From the status history, which is append-only (`mozart retry` clears attempts and review cycles).
  const entered = (st: Story, to: StoryStatus) => st.history.filter((h) => h.to === to).length;
  const firstPass = done.filter(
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
    firstPassRate: done.length ? firstPass.length / done.length : undefined,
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
    parallelism: {
      achieved: maxOverlap(intervals),
      possible: Math.max(0, ...(sprint?.waves.map((w) => w.length) ?? [0])),
    },
    interventions: events.filter((e) => e.type === "human.intervention").length,
    approvals: events.filter((e) => e.type === "human.approval").length,
    elapsedMs: sprint?.started_at
      ? Date.parse(sprint.finished_at ?? new Date().toISOString()) - Date.parse(sprint.started_at)
      : undefined,
  };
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
