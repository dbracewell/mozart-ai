// `mozart report`: the PM status report (docs/07, "PM status report"). Mozart computes every number;
// the Program Manager agent writes only the narrative around them.
import { existsSync } from "node:fs";
import { displayText } from "../chat/pm-chat.ts";
import { firstAgent, ROLE, type Team } from "../config/team.ts";
import { cap } from "../context/broker.ts";
import { LAYOUT, type Ledger } from "../ledger/ledger.ts";
import { needsYou } from "../workflow/needs-you.ts";
import { failureText, runRole, succeeded, type Runtime } from "../workflow/runner.ts";
import { computeMetrics, fmtCost, type Metrics } from "./metrics.ts";
import { leaderboard, renderLeaderboard } from "./leaderboard.ts";
import { renderMetricsTable } from "./views.ts";

export interface ReportResult {
  path: string;
  narrative: boolean;
  warning?: string;
}

function overall(m: Metrics, blocked: number): string {
  if (m.sprint?.status === "done") return "Sprint done";
  if (blocked) return "Needs decisions";
  return m.sprint?.status === "started" ? "In progress" : "Not started";
}

/** The facts the PM writes from: stories with their outcome, open questions, escalations. */
/**
 * One line per feature in features.md: its status from the stories of the epics that implement it,
 * and its line range, so the PM reads only the sections it needs (Phase 4: whole-file reads made
 * each steering turn cost about $2.50).
 */
export function featuresIndex(ledger: Ledger): string {
  const text = ledger.readText(LAYOUT.features);
  if (!text) return "";
  const lines = text.split("\n");
  const heads = lines.flatMap((l, i) => (/^## (F-\d+)\b/.test(l) ? [i] : []));
  const stories = ledger.stories();
  const epics = ledger.epics();
  return heads
    .map((start, k) => {
      const end = (heads[k + 1] ?? lines.length) - 1;
      const id = /^## (F-\d+)/.exec(lines[start]!)![1]!;
      const title = lines[start]!.replace(/^## F-\d+:?\s*/, "");
      const own = epics.filter((e) => e.features.includes(id)).map((e) => e.id);
      const ss = stories.filter((s) => s.epic !== undefined && own.includes(s.epic));
      const status = !ss.length
        ? "not planned"
        : ss.every((s) => s.status === "done" || s.status === "cancelled")
          ? "done"
          : `in progress (${ss.filter((s) => s.status === "done").length}/${ss.length} stories done)`;
      return `- ${id} ${title}: ${status}; lines ${start + 1}-${end + 1}`;
    })
    .join("\n");
}

export function facts(ledger: Ledger, m: Metrics): string {
  const all = ledger.stories();
  // Stories of finished earlier sprints as one line each sprint; the rest in full.
  const current = ledger.currentSprint();
  const earlier = ledger.sprints().filter((sp) => sp.id !== current?.id && sp.status === "done");
  const folded = new Set(earlier.flatMap((sp) => sp.stories));
  const stories = all.filter((s) => !folded.has(s.id) || s.status !== "done");
  const lines = stories.map((s) => {
    const extra =
      s.status === "done"
        ? `: ${s.summary ?? ""}`
        : s.questions.length
          ? `: asks ${s.questions.join(" / ")}`
          : "";
    return `- ${s.id} [${s.status}] ${s.title}${extra}`;
  });
  return [
    `Numbers (computed by Mozart; quote them, do not recompute):\n${renderMetricsTable(m)}`,
    `Features (status from their stories; read only the lines you need from features.md):\n${featuresIndex(ledger) || "- none yet"}`,
    `Stories:\n${cap(
      [
        ...earlier.map(
          (sp) =>
            `- ${sp.id}: ${sp.stories.length} stories done (${sp.stories[0]}–${sp.stories.at(-1)}); details in .mozart/backlog/stories/`,
        ),
        ...lines,
      ].join("\n"),
      12_000,
      "stories",
    )}`,
    `Open follow-ups (review findings and engineers' notes, candidates for the next sprint):\n${
      ledger
        .followUps()
        .filter((u) => u.status === "open")
        .map((u) => `- ${u.id} (${u.story}, ${u.source}): ${u.text}`)
        .join("\n") || "- none"
    }`,
    `Needs the human:\n${
      needsYou(stories)
        .map((n) => `- ${n}`)
        .join("\n") || "- nothing"
    }`,
  ].join("\n\n");
}

const REPORT_TASK = `Write the narrative of a short status report for the human, in Markdown, as your reply (not a file).
Use these sections: "## What shipped" (user-visible outcomes, one bullet per story or group of stories),
"## In progress", "## Needs your decision" (numbered, only real decisions), "## Risks", "## Next".
Plain language, no filler. Use only the facts below; do not invent numbers. Then end with the result block.`;

function followUpSection(rt: Runtime): string {
  const open = rt.ledger.followUps().filter((u) => u.status === "open");
  if (!open.length) return "";
  return [
    `## Follow-ups (${open.length} open)`,
    "Findings from passing reviews and engineers' notes. `mozart plan --next` offers them to the planners.",
    "",
    ...open.map((u) => `- **${u.id}** (${u.story}, ${u.source}): ${u.text}`),
  ].join("\n");
}

export async function writeReport(
  rt: Runtime,
  team: Team,
  opts: { agent?: boolean } = {},
): Promise<ReportResult> {
  const m = computeMetrics(rt.ledger);
  const stories = rt.ledger.stories();
  const blocked = stories.filter((s) => s.status === "blocked" || s.status === "escalated").length;
  const date = new Date().toISOString().slice(0, 10);
  let rel: string = `${LAYOUT.reports}/${date}-status.md`;
  for (let n = 2; existsSync(rt.ledger.path(rel)); n++) rel = `${LAYOUT.reports}/${date}-status-${n}.md`;

  let narrative = "";
  let warning: string | undefined;
  if (opts.agent !== false) {
    const pm = firstAgent(team, ROLE.pm);
    const res = await runRole(rt, {
      kind: "report",
      agent: pm,
      cwd: rt.ledger.repo,
      prompt: `${REPORT_TASK}\n\n${facts(rt.ledger, m)}`,
    });
    if (succeeded(res)) narrative = displayText(res.result.finalText);
    else
      warning = `the PM could not write the narrative (${failureText(res)}); the report has the numbers only`;
  }
  const title = `# Status - ${m.sprint?.id ?? "no sprint"} (${date})`;
  const headline = `**Overall:** ${overall(m, blocked)} · ${m.storiesDone}/${m.storiesTotal} stories done · ${blocked} blocked or escalated · $${m.sprintCostUsd.toFixed(2)} of the $${rt.project.budget.per_sprint_usd} sprint budget · project ${fmtCost(m)}`;
  const body = [
    title,
    headline,
    narrative,
    followUpSection(rt),
    "## Numbers\n\nComputed by Mozart from the ledger.\n\n" + renderMetricsTable(m),
    "## Leaderboard\n\nEach role on each harness and model, over the whole project.\n\n" +
      renderLeaderboard(leaderboard(rt.ledger, team.experiments)),
  ]
    .filter(Boolean)
    .join("\n\n");
  rt.ledger.writeText(rel, body + "\n");
  rt.ledger.appendEvent("report.written", { data: { path: rel, narrative: !!narrative } });
  return { path: `.mozart/${rel}`, narrative: !!narrative, warning };
}
