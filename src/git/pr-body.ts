// Bodies of the PRs Mozart opens: one per story, and the promote PR at sprint end. Plain Markdown,
// written to a file and passed with --body-file. Built from the ledger, not by an agent.
import type { RunRecord, Sprint, Story } from "../ledger/schemas.ts";

const MAX_FILES = 40;
const MAX_FINDINGS = 8;

export interface StoryBodyInput {
  story: Story;
  runs: RunRecord[];
  sprint?: string;
  integration: string;
  testCommand?: string;
  requireReview: boolean;
}

export function storyPrTitle(s: Story): string {
  return `${s.id}: ${s.title}`;
}

export function storyPrBody(i: StoryBodyInput): string {
  const s = i.story;
  const out: string[] = [];
  if (s.description.trim()) out.push(s.description.trim(), "");
  out.push("### Acceptance criteria", ...s.acceptance_criteria.map((a) => `- ${a}`), "");
  if (s.summary) out.push("### What changed", s.summary.trim(), "");
  if (s.files_changed.length) {
    out.push(`### Files (${s.files_changed.length})`);
    out.push(...s.files_changed.slice(0, MAX_FILES).map((f) => `- \`${f}\``));
    if (s.files_changed.length > MAX_FILES) out.push(`- … and ${s.files_changed.length - MAX_FILES} more`);
    out.push("");
  }
  out.push("### Tests");
  out.push(
    i.testCommand
      ? `\`${i.testCommand}\` passed locally after rebasing onto \`${i.integration}\`.`
      : "The project has no test command; nothing ran locally.",
    "",
  );
  const reviews = s.reviews.filter((r) => r.cycle === s.review_cycles && r.verdict !== "error");
  if (reviews.length) {
    out.push("### Reviews");
    for (const r of reviews) {
      out.push(`- **${r.role}** (${r.agent}): ${r.verdict}${r.summary ? ` – ${oneLine(r.summary)}` : ""}`);
      for (const f of r.findings.slice(0, MAX_FINDINGS)) out.push(`  - ${oneLine(f)}`);
    }
    out.push("");
  }
  const mine = i.runs.filter((r) => r.story === s.id);
  if (mine.length) {
    const cost = mine.reduce((n, r) => n + (r.usage?.costUsd ?? 0), 0);
    out.push(
      "### Runs",
      `${mine.length} agent run(s)${cost ? `, $${cost.toFixed(2)}` : ""}: ${mine.map((r) => `${r.id} ${r.kind} (${r.agent})`).join(", ")}.`,
      "",
    );
  }
  // A closing keyword links the PR to the story's issue (tracker.provider). GitHub and GitLab
  // act on it only when the PR targets the default branch; into the integration branch it is a
  // cross-reference, and the issue tracker closes the issue when the story is done.
  if (s.issue) out.push(`Closes #${s.issue.number}`, "");
  out.push(
    "---",
    `${s.id}${s.epic ? ` · ${s.epic}` : ""}${i.sprint ? ` · ${i.sprint}` : ""} · ${s.estimate} pt. ${
      i.requireReview
        ? "Mozart merges this PR when the checks pass and a reviewer approves it."
        : "Mozart merges this PR when the checks pass."
    }`,
  );
  return `${out.join("\n")}\n`;
}

export interface PromoteBodyInput {
  sprint: Sprint;
  stories: Story[];
  integration: string;
  main: string;
  costUsd?: number;
  report?: string;
}

export function promoteTitle(sprint: Sprint): string {
  return `Promote ${sprint.id}`;
}

export function promoteBody(i: PromoteBodyInput): string {
  const mine = i.stories.filter((s) => i.sprint.stories.includes(s.id));
  const done = mine.filter((s) => s.status === "done");
  const notDone = mine.filter((s) => s.status !== "done");
  const out = [
    `Merges \`${i.integration}\` into \`${i.main}\` after ${i.sprint.id}: ${done.length} of ${mine.length} stories, ${done.reduce((n, s) => n + s.estimate, 0)} of ${i.sprint.points} points.`,
    "",
    "### Stories",
    ...done.map((s) => `- ${s.id} ${s.title}${s.pr && s.pr.state !== "closed" ? ` (#${s.pr.number})` : ""}`),
    "",
  ];
  if (notDone.length)
    out.push("### Not done", ...notDone.map((s) => `- ${s.id} ${s.title}: ${s.status}`), "");
  // Merging into the default branch links (and, if still open, closes) the stories' issues.
  const issues = done.flatMap((s) => (s.issue ? [`Closes #${s.issue.number}`] : []));
  if (issues.length) out.push(issues.join(", "), "");
  if (i.costUsd !== undefined) out.push(`Agent cost this sprint: $${i.costUsd.toFixed(2)}.`, "");
  if (i.report) out.push(`The PM's report is in \`${i.report}\`.`, "");
  out.push("---", "Mozart never merges into the main branch: review and merge this PR yourself.");
  return `${out.join("\n")}\n`;
}

function oneLine(s: string): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 300 ? `${t.slice(0, 297)}…` : t;
}
