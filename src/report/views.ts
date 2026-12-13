// Terminal views: `mozart status` and `mozart board` (docs/07, "Surfaces").
import type { ProjectConfig } from "../config/project.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { Story, StoryStatus } from "../ledger/schemas.ts";
import { needsYou, promoteItem } from "../workflow/needs-you.ts";
import { gateStatus } from "../workflow/gates.ts";
import { fmtCost, fmtDuration, fmtTokens, type Metrics } from "./metrics.ts";

/** The next step for the human, from the gates. */
/**
 * The next thing for the human to do. `ui` words it for the dashboard (its buttons and pages)
 * instead of CLI commands.
 */
export function nextStep(
  ledger: Ledger,
  project: ProjectConfig,
  opts: { ui?: boolean } = {},
): string | undefined {
  const g = gateStatus(ledger, project);
  const sprint = ledger.currentSprint();
  if (opts.ui) return nextStepUi(g, sprint);
  if (!g.featuresDrafted) return "Define the product: `mozart chat pm` (or `--brief <file>`).";
  if (!g.featuresApproved)
    return g.featuresChangedSinceApproval
      ? "features.md changed since approval: review it and `mozart approve features` (G1)."
      : "Review .mozart/product/features.md, then `mozart approve features` (G1).";
  if (sprint?.status === "started" && g.sprintApproved)
    return g.planReady
      ? "`mozart run` to work on the sprint."
      : `\`mozart run\` to finish ${sprint.id}; the changed features are planned with \`mozart plan --next\`.`;
  if (sprint?.status === "done" && g.planReady)
    return `${sprint.id} is done: \`mozart report\` for the PM's report; to go on, change the features (\`mozart chat pm\`) or \`mozart plan --next\` for the open follow-ups.`;
  if (!g.planReady)
    return sprint ? "Plan the next sprint: `mozart plan --next`." : "Plan the work: `mozart plan`.";
  if (g.designApprovalRequired && !g.designApproved)
    return "Review the high-risk design, then `mozart approve design` (G2).";
  if (!g.sprintApproved) return "Review the plan (`mozart plan --show`), then `mozart approve sprint` (G3).";
  return "`mozart run` to work on the sprint.";
}

function nextStepUi(g: ReturnType<typeof gateStatus>, sprint: ReturnType<Ledger["currentSprint"]>): string {
  if (!g.featuresDrafted) return "Tell the Program Manager what to build, in the PM chat.";
  if (!g.featuresApproved)
    return g.featuresChangedSinceApproval
      ? "The features changed since you approved them: review them, then approve."
      : "Review the features, then approve them.";
  if (sprint?.status === "started" && g.sprintApproved)
    return g.planReady
      ? `The team is on ${sprint.id}.`
      : `The team is finishing ${sprint.id}; the changed features are planned after it.`;
  if (sprint?.status === "done" && g.planReady)
    return `${sprint.id} is done. Read the PM's report, change the features in the PM chat, or plan the next sprint from the open follow-ups.`;
  if (!g.planReady) return sprint ? "Plan the next sprint." : "Plan the work.";
  if (g.designApprovalRequired && !g.designApproved) return "Review the high-risk design, then approve it.";
  if (!g.sprintApproved) return "Review the plan, then approve the sprint.";
  return `The team is on ${sprint?.id ?? "the sprint"}.`;
}

export interface StatusView {
  next?: string;
  running: { story: string; agent: string; kind: string; run: string }[];
  needsYou: string[];
  metrics: Metrics;
  followUpsOpen: number;
  /** Open story PRs, with a forge provider. */
  prs: { story: string; number: number; url: string; state: string }[];
}

export function statusView(ledger: Ledger, project: ProjectConfig, metrics: Metrics): StatusView {
  const stories = ledger.stories();
  const running = stories
    .filter((s) => s.active)
    .map((s) => ({ story: s.id, agent: s.active!.agent, kind: s.active!.kind, run: s.active!.run }));
  const lock = ledger.readText("lock");
  const engineUp = !!lock;
  const needs = needsYou(stories);
  const promote = promoteItem(ledger);
  const st = metrics;
  if (st.sprint && project.budget.per_sprint_usd && st.sprintCostUsd >= project.budget.per_sprint_usd)
    needs.push(
      `The sprint budget is used up ($${st.sprintCostUsd.toFixed(2)} of $${project.budget.per_sprint_usd}): raise budget.per_sprint_usd to continue`,
    );
  return {
    next: needs.length ? undefined : nextStep(ledger, project),
    running: engineUp ? running : [],
    needsYou: promote ? [...needs, promote.text] : needs,
    prs: stories
      .filter((s) => s.pr?.state === "open")
      .map((s) => ({
        story: s.id,
        number: s.pr!.number,
        url: s.pr!.url,
        state: s.pr!.waiting === "review" ? "waits for your review" : `CI ${s.pr!.rollup}`,
      })),
    metrics,
    followUpsOpen: ledger.followUps().filter((u) => u.status === "open").length,
  };
}

export function renderStatus(v: StatusView): string {
  const m = v.metrics;
  const lines: string[] = [];
  if (m.sprint) {
    lines.push(
      `${m.sprint.id} (${m.sprint.status}): ${m.storiesDone}/${m.storiesTotal} stories done, ${m.pointsDone}/${m.pointsTotal} points` +
        (m.elapsedMs !== undefined ? `, ${fmtDuration(m.elapsedMs)} elapsed` : ""),
    );
    const active = (Object.entries(m.counts) as [StoryStatus, number][])
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k} ${n}`);
    lines.push(`Stories: ${active.join(", ")}`);
    lines.push(`Cost: $${m.sprintCostUsd.toFixed(2)} this sprint; project ${fmtCost(m)}`);
    const p = m.projections;
    if (p.forecastFinish)
      lines.push(`Forecast: done around ${new Date(p.forecastFinish).toLocaleString()} at the current rate`);
    if (p.velocity !== undefined) lines.push(`Velocity: ${p.velocity.toFixed(1)} points per sprint`);
  } else lines.push("No sprint yet.");
  if (v.running.length) {
    lines.push("\nRunning now:");
    for (const r of v.running) lines.push(`  ${r.story}  ${r.kind} by ${r.agent} (${r.run})`);
  }
  if (v.prs.length) {
    lines.push("\nOpen PRs:");
    for (const p of v.prs) lines.push(`  ${p.story}  #${p.number} ${p.state}  ${p.url}`);
  }
  if (v.needsYou.length) {
    lines.push("\nNeeds you:");
    for (const n of v.needsYou) lines.push(`  - ${n}`);
  }
  if (v.followUpsOpen) lines.push(`\nFollow-ups: ${v.followUpsOpen} open (\`mozart follow-ups\`)`);
  if (v.next) lines.push(`\nNext: ${v.next}`);
  return lines.join("\n");
}

const COLUMNS: { title: string; statuses: StoryStatus[] }[] = [
  { title: "Ready", statuses: ["draft", "ready"] },
  { title: "In progress", statuses: ["in_progress", "changes_requested", "failed"] },
  { title: "In review", statuses: ["in_review"] },
  { title: "Verified", statuses: ["verified", "merging", "conflict"] },
  { title: "Done", statuses: ["merged", "done"] },
  { title: "Blocked", statuses: ["blocked", "escalated", "cancelled"] },
];

const MARK: Partial<Record<StoryStatus, string>> = {
  changes_requested: " (fix)",
  failed: " (retry)",
  conflict: " (conflict)",
  merging: " (merging)",
  escalated: " (!)",
  cancelled: " (x)",
};

/** A kanban board in columns, each card `S-003 title` trimmed to the column width. */
export function renderBoard(stories: Story[], width = 120): string {
  const colW = Math.max(14, Math.floor(width / COLUMNS.length) - 1);
  const cols = COLUMNS.map((c) =>
    stories
      .filter((s) => c.statuses.includes(s.status))
      .map((s) => `${s.id}${MARK[s.status] ?? ""} ${s.title}`.slice(0, colW)),
  );
  const pad = (s: string) => s.padEnd(colW).slice(0, colW);
  const header = COLUMNS.map((c, i) => pad(`${c.title} (${cols[i]!.length})`))
    .join(" ")
    .trimEnd();
  const rule = COLUMNS.map(() => "-".repeat(colW)).join(" ");
  const rows = Math.max(0, ...cols.map((c) => c.length));
  const body = Array.from({ length: rows }, (_, r) =>
    cols
      .map((c) => pad(c[r] ?? ""))
      .join(" ")
      .trimEnd(),
  );
  return [header, rule, ...body].join("\n");
}

export function renderMetricsTable(m: Metrics): string {
  const rows: [string, string][] = [
    ["Stories done", `${m.storiesDone} of ${m.storiesTotal} (${m.pointsDone} of ${m.pointsTotal} points)`],
    ["Elapsed", fmtDuration(m.elapsedMs)],
    ["Median lead time (ready → done)", fmtDuration(m.medianLeadTimeMs)],
    ["First-pass rate", m.firstPassRate === undefined ? "-" : `${Math.round(m.firstPassRate * 100)}%`],
    ["Failed attempts / escalations", `${m.failedAttempts} / ${m.escalations}`],
    ["Review cycles with changes requested", String(m.reviewCycles)],
    ["Merge conflicts", String(m.conflicts)],
    [
      "Parallel implement runs (achieved / widest wave)",
      `${m.parallelism.achieved} / ${m.parallelism.possible}`,
    ],
    [
      "Human interventions beyond gates",
      `${m.interventions} this sprint${m.projectInterventions !== m.interventions ? ` (${m.projectInterventions} in the project)` : ""}`,
    ],
    ["Cost this sprint", `$${m.sprintCostUsd.toFixed(2)}, plus $${m.planningCostUsd.toFixed(2)} to plan it`],
    ["Cost, project", fmtCost(m)],
    [
      "Cost per point",
      m.projections.costPerPoint === undefined ? "-" : `$${m.projections.costPerPoint.toFixed(2)}`,
    ],
    [
      "Velocity (points per finished sprint)",
      m.projections.velocity === undefined ? "-" : m.projections.velocity.toFixed(1),
    ],
  ];
  const table = ["| Metric | Value |", "|---|---|", ...rows.map(([k, v]) => `| ${k} | ${v} |`)];
  const agg = (title: string, xs: Metrics["byRole"]) =>
    xs.length
      ? [
          "",
          `| ${title} | Runs | Failed | Output tokens | Cost | Time |`,
          "|---|---|---|---|---|---|",
          ...xs.map(
            (a) =>
              `| ${a.key} | ${a.runs} | ${a.failed} | ${fmtTokens(a.outputTokens)} | $${a.costUsd.toFixed(2)} | ${fmtDuration(a.durationMs)} |`,
          ),
        ]
      : [];
  const sprints =
    m.projections.sprints.length > 1
      ? [
          "",
          "| Sprint | Status | Points done / planned | Carried over | Cost | Time |",
          "|---|---|---|---|---|---|",
          ...m.projections.sprints.map(
            (x) =>
              `| ${x.id} | ${x.status} | ${x.pointsDone} / ${x.points} | ${x.carriedOver} | $${x.costUsd.toFixed(2)} | ${fmtDuration(x.durationMs)} |`,
          ),
        ]
      : [];
  return [...table, ...sprints, ...agg("Role", m.byRole), ...agg("Harness", m.byHarness)].join("\n");
}
