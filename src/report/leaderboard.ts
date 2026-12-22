// The leaderboard: how each role does on each harness and model, from the ledger's runs and stories
// (doc 07, "Leaderboard"; doc 09, Phase 5). Numbers only, with their sample size: a row with few
// samples says so instead of ranking.
export { armMatches } from "../config/team.ts";
import { doneByHuman } from "../workflow/story-machine.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { RunRecord, Story, StoryStatus } from "../ledger/schemas.ts";

/** Below this many samples a row is shown but marked as too few to compare. */
export const MIN_SAMPLES = 5;

export type CostBasis = "billed" | "notional" | "unknown" | "mixed" | "none";

interface RowBase {
  /** `role|harness|model` */
  key: string;
  role: string;
  harness: string;
  model: string;
  runs: number;
  /** The sample the row's rates are about (stories for implement rows, runs otherwise). */
  n: number;
  tooFew: boolean;
  meanDurationMs?: number;
  outputTokens: number;
  costUsd: number;
  costBasis: CostBasis;
}

export interface ImplementRow extends RowBase {
  /** Stories whose first implement run was this row's. */
  stories: number;
  done: number;
  pointsDone: number;
  /** Share of done stories with no failed attempt, review cycle or escalation. */
  firstPassRate?: number;
  escalations: number;
  costPerPoint?: number;
}

export interface ReviewRow extends RowBase {
  pass: number;
  fail: number;
  errors: number;
  findingsPerReview?: number;
}

export interface OtherRow extends RowBase {
  kinds: string[];
  successRate?: number;
}

export interface ExperimentArmStat {
  arm: string;
  stories: number;
  points: number;
  done: number;
  firstPassRate?: number;
  meanDurationMs?: number;
  costUsd: number;
  costBasis: CostBasis;
  outputTokens: number;
  tooFew: boolean;
}

export interface ExperimentStat {
  id: string;
  role: string;
  arms: ExperimentArmStat[];
}

export interface Leaderboard {
  implement: ImplementRow[];
  review: ReviewRow[];
  other: OtherRow[];
  experiments: ExperimentStat[];
}

/** Experiments as configured (team.yaml), so arms with no story yet still show. */
export interface ExperimentSpec {
  id: string;
  role: string;
  arms: string[];
}

const DONE: StoryStatus[] = ["done", "merged"];
const finishedByAgent = (s: Story) => DONE.includes(s.status) && !doneByHuman(s);

function keyOf(r: RunRecord): string {
  return `${r.role}|${r.harness}|${r.model ?? ""}`;
}

/** Runs stopped by the human or a stopping engine: not the agent's failure, so out of every rate. */
const counted = (r: RunRecord) => r.outcome !== "cancelled";

function succeeded(r: RunRecord): boolean {
  return r.outcome === "completed" && r.status !== "failed";
}

function basisOf(runs: RunRecord[]): CostBasis {
  // A run that reported no usage at all (crashed, refused) says nothing about the basis.
  const b = new Set(runs.filter((r) => r.usage).map((r) => r.cost_basis ?? "unknown"));
  if (b.size === 0) return "none";
  if (b.size === 1) return [...b][0] as CostBasis;
  return "mixed";
}

function mean(xs: number[]): number | undefined {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined;
}

const sum = (runs: RunRecord[], f: (r: RunRecord) => number | undefined) =>
  runs.reduce((n, r) => n + (f(r) ?? 0), 0);

/** Same rule as the sprint metrics: from the append-only status history. */
export function firstPass(s: Story): boolean {
  const entered = (to: StoryStatus) => s.history.some((h) => h.to === to);
  return !entered("failed") && !entered("changes_requested") && !entered("escalated");
}

function base(key: string, runs: RunRecord[], n: number): RowBase {
  const [role = "", harness = "", model = ""] = key.split("|");
  const finished = runs.filter((r) => r.duration_ms !== undefined);
  return {
    key,
    role,
    harness,
    model,
    runs: runs.length,
    n,
    tooFew: n < MIN_SAMPLES,
    meanDurationMs: mean(finished.map((r) => r.duration_ms!)),
    outputTokens: sum(runs, (r) => r.usage?.outputTokens),
    costUsd: sum(runs, (r) => r.usage?.costUsd),
    costBasis: basisOf(runs),
  };
}

function group<T>(xs: T[], key: (x: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const x of xs) {
    const k = key(x);
    m.set(k, [...(m.get(k) ?? []), x]);
  }
  return m;
}

function storyStats(stories: Story[]) {
  const done = stories.filter((s) => finishedByAgent(s));
  return {
    stories: stories.length,
    done: done.length,
    pointsDone: done.reduce((n, s) => n + s.estimate, 0),
    firstPassRate: done.length ? done.filter(firstPass).length / done.length : undefined,
    escalations: stories.filter((s) => s.history.some((h) => h.to === "escalated")).length,
  };
}

export function computeLeaderboard(
  runs: RunRecord[],
  stories: Story[],
  experiments: ExperimentSpec[] = [],
): Leaderboard {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const sorted = [...runs].sort((a, b) => a.started_at.localeCompare(b.started_at));

  // Implement: a story belongs to the role/harness/model of its first implement run; fix and
  // conflict runs count in the cost and time of whoever ran them.
  const implRuns = sorted.filter((r) => r.kind === "implement" || r.kind === "conflict");
  const owner = new Map<string, string>();
  for (const r of sorted)
    if (r.kind === "implement" && r.story && !owner.has(r.story)) owner.set(r.story, keyOf(r));
  const implement: ImplementRow[] = [];
  for (const [key, rs] of group(implRuns, keyOf)) {
    const mine = [...owner].filter(([, k]) => k === key).flatMap(([id]) => byId.get(id) ?? []);
    const st = storyStats(mine);
    const b = base(key, rs, st.stories);
    implement.push({
      ...b,
      ...st,
      costPerPoint: st.pointsDone > 0 && b.costUsd > 0 ? b.costUsd / st.pointsDone : undefined,
    });
  }

  const findings = new Map<string, number>();
  for (const s of stories) for (const rv of s.reviews) findings.set(rv.run, rv.findings.length);
  const review: ReviewRow[] = [];
  for (const [key, rs] of group(
    sorted.filter((r) => r.kind === "review"),
    keyOf,
  )) {
    const real = rs.filter(counted);
    const ok = real.filter(succeeded);
    const withFindings = ok.filter((r) => findings.has(r.id));
    review.push({
      ...base(key, rs, real.length),
      pass: ok.filter((r) => r.verdict === "pass").length,
      fail: ok.filter((r) => r.verdict === "fail").length,
      errors: real.length - ok.length,
      findingsPerReview: withFindings.length
        ? withFindings.reduce((n, r) => n + findings.get(r.id)!, 0) / withFindings.length
        : undefined,
    });
  }

  const other: OtherRow[] = [];
  for (const [key, rs] of group(
    sorted.filter((r) => !["implement", "conflict", "review"].includes(r.kind)),
    keyOf,
  )) {
    const real = rs.filter(counted);
    other.push({
      ...base(key, rs, real.length),
      kinds: [...new Set(rs.map((r) => r.kind))].sort(),
      successRate: real.length ? real.filter(succeeded).length / real.length : undefined,
    });
  }

  const byRunsDesc = (a: RowBase, b: RowBase) => a.role.localeCompare(b.role) || b.n - a.n;
  return {
    implement: implement.sort(byRunsDesc),
    review: review.sort(byRunsDesc),
    other: other.sort(byRunsDesc),
    experiments: experiments.map((x) => experimentStat(x, stories, implRuns)),
  };
}

function experimentStat(x: ExperimentSpec, stories: Story[], implRuns: RunRecord[]): ExperimentStat {
  return {
    id: x.id,
    role: x.role,
    arms: x.arms.map((arm) => {
      const mine = stories.filter((s) => s.experiment?.id === x.id && s.experiment.arm === arm);
      const ids = new Set(mine.map((s) => s.id));
      const rs = implRuns.filter((r) => r.story && ids.has(r.story));
      const st = storyStats(mine);
      return {
        arm,
        stories: mine.length,
        points: mine.reduce((n, s) => n + s.estimate, 0),
        done: st.done,
        firstPassRate: st.firstPassRate,
        meanDurationMs: mean(rs.filter((r) => r.duration_ms !== undefined).map((r) => r.duration_ms!)),
        costUsd: sum(rs, (r) => r.usage?.costUsd),
        costBasis: basisOf(rs),
        outputTokens: sum(rs, (r) => r.usage?.outputTokens),
        tooFew: mine.length < MIN_SAMPLES,
      };
    }),
  };
}

export function leaderboard(ledger: Ledger, experiments: ExperimentSpec[] = []): Leaderboard {
  return computeLeaderboard(ledger.runs(), ledger.stories(), experiments);
}

const pctOf = (x: number | undefined) => (x === undefined ? "-" : `${Math.round(x * 100)}%`);
const secs = (ms: number | undefined) => (ms === undefined ? "-" : `${Math.round(ms / 1000)}s`);
const harnessOf = (h: string, model?: string) => {
  const s = h.startsWith("fake:") ? "fake" : h;
  return model ? `${s}/${model}` : s;
};
function costOf(n: number, basis: CostBasis): string {
  if (basis === "none") return "-";
  if (basis === "unknown") return "not reported";
  return `$${n.toFixed(2)}${basis === "notional" ? " (list)" : basis === "mixed" ? " (partial)" : ""}`;
}
const few = (r: { tooFew: boolean }) => (r.tooFew ? " *" : "");

/** The leaderboard as Markdown tables (`mozart leaderboard`, the status report). */
export function renderLeaderboard(lb: Leaderboard, role?: string): string {
  const keep = <T extends { role: string }>(rows: T[]) => (role ? rows.filter((r) => r.role === role) : rows);
  const out: string[] = [];
  for (const x of lb.experiments.filter((e) => !role || e.role === role)) {
    out.push(
      `Experiment ${x.id} (${x.role}):\n\n| Arm | Stories | Points | Done | First pass | Mean run | Tokens out | Cost |\n|---|---|---|---|---|---|---|---|\n` +
        x.arms
          .map(
            (a) =>
              `| ${a.arm}${few(a)} | ${a.stories} | ${a.points} | ${a.done} | ${pctOf(a.firstPassRate)} | ${secs(a.meanDurationMs)} | ${a.outputTokens} | ${costOf(a.costUsd, a.costBasis)} |`,
          )
          .join("\n"),
    );
  }
  const impl = keep(lb.implement);
  if (impl.length)
    out.push(
      "Implementing (a story counts for the harness that first implemented it):\n\n| Role | Harness | Stories | Done (points) | First pass | Escalated | Mean run | Tokens out | Cost |\n|---|---|---|---|---|---|---|---|---|\n" +
        impl
          .map(
            (r) =>
              `| ${r.role} | ${harnessOf(r.harness, r.model)}${few(r)} | ${r.stories} | ${r.done} (${r.pointsDone}) | ${pctOf(r.firstPassRate)} | ${r.escalations} | ${secs(r.meanDurationMs)} | ${r.outputTokens} | ${costOf(r.costUsd, r.costBasis)} |`,
          )
          .join("\n"),
    );
  const rev = keep(lb.review);
  if (rev.length)
    out.push(
      "Reviewing:\n\n| Role | Harness | Reviews | Pass | Changes asked | Errors | Findings / review | Mean run | Cost |\n|---|---|---|---|---|---|---|---|---|\n" +
        rev
          .map(
            (r) =>
              `| ${r.role} | ${harnessOf(r.harness, r.model)}${few(r)} | ${r.n} | ${r.pass} | ${r.fail} | ${r.errors} | ${r.findingsPerReview === undefined ? "-" : r.findingsPerReview.toFixed(1)} | ${secs(r.meanDurationMs)} | ${costOf(r.costUsd, r.costBasis)} |`,
          )
          .join("\n"),
    );
  const oth = keep(lb.other);
  if (oth.length)
    out.push(
      "Other runs:\n\n| Role | Harness | Kinds | Runs | Succeeded | Mean run | Cost |\n|---|---|---|---|---|---|---|\n" +
        oth
          .map(
            (r) =>
              `| ${r.role} | ${harnessOf(r.harness, r.model)}${few(r)} | ${r.kinds.join(", ")} | ${r.n} | ${pctOf(r.successRate)} | ${secs(r.meanDurationMs)} | ${costOf(r.costUsd, r.costBasis)} |`,
          )
          .join("\n"),
    );
  if (!out.length) return "No runs yet.";
  out.push(`\\* fewer than ${MIN_SAMPLES} samples: too few to compare.`);
  return out.join("\n\n");
}
