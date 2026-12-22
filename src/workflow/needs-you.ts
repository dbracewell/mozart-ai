// What only the human can unblock, as structured items (the dashboard's "Needs you" view renders
// buttons from them; the CLI renders them as lines).
import type { ProjectConfig } from "../config/project.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { Story } from "../ledger/schemas.ts";
import { gateStatus } from "./gates.ts";

export type NeedsYouItem =
  | { kind: "gate"; gate: "features" | "design" | "sprint"; text: string }
  | { kind: "question"; story: string; title: string; questions: string[]; escalation?: string; text: string }
  | {
      kind: "permission";
      story: string;
      title: string;
      commands: string[];
      questions: string[];
      text: string;
    }
  | { kind: "escalated"; story: string; title: string; reason: string; text: string }
  | { kind: "waiting"; story: string; title: string; on: string[]; cancelled: string[]; text: string }
  | { kind: "budget"; spent: number; limit: number; text: string }
  | { kind: "planning"; message: string; run?: string; next: boolean; text: string }
  | { kind: "pr_review"; story: string; title: string; number: number; url: string; text: string }
  | { kind: "promote"; sprint: string; number: number; url: string; text: string };

export function storyItems(stories: Story[]): NeedsYouItem[] {
  const out: NeedsYouItem[] = [];
  const byId = new Map(stories.map((s) => [s.id, s]));
  for (const s of stories) {
    if (s.status === "blocked" && s.awaiting_human && s.escalation === "permission") {
      const cmds = s.permission_requests;
      out.push({
        kind: "permission",
        story: s.id,
        title: s.title,
        commands: cmds,
        questions: s.questions,
        text: `${s.id} needs permission to run ${cmds.map((c) => `\`${c}\``).join(", ")}  →  mozart allow ${s.id}`,
      });
    } else if (s.status === "blocked" && s.awaiting_human)
      out.push({
        kind: "question",
        story: s.id,
        title: s.title,
        questions: s.questions,
        escalation: s.escalation,
        text: `${s.id} asks: ${s.questions.join(" / ")}  →  mozart answer ${s.id} "..."`,
      });
    if (s.status === "escalated") {
      const reason = [...s.history].reverse().find((h) => h.to === "escalated")?.reason ?? "escalated";
      out.push({
        kind: "escalated",
        story: s.id,
        title: s.title,
        reason,
        text: `${s.id} is escalated (${reason})  →  mozart retry ${s.id} | mozart cancel ${s.id}`,
      });
    }
    if (s.status === "merging" && s.pr?.waiting === "review")
      out.push({
        kind: "pr_review",
        story: s.id,
        title: s.title,
        number: s.pr.number,
        url: s.pr.url,
        text: `${s.id}'s PR #${s.pr.number} waits for your review: ${s.pr.url}`,
      });
    if (s.status === "ready") {
      const on = s.depends_on.filter((d) => ["cancelled", "escalated"].includes(byId.get(d)?.status ?? ""));
      const cancelled = on.filter((d) => byId.get(d)?.status === "cancelled");
      if (on.length)
        out.push({
          kind: "waiting",
          story: s.id,
          title: s.title,
          on,
          cancelled,
          text: `${s.id} waits on ${on.map((d) => `${d} (${byId.get(d)!.status})`).join(", ")}${cancelled.length ? `  →  ${cancelled.map((d) => `mozart done ${d}`).join(" | ")}, if it does not need ${cancelled.length > 1 ? "them" : "it"}` : ""}`,
        });
    }
  }
  return out;
}

/** Story items as CLI lines. */
export function needsYou(stories: Story[]): string[] {
  return storyItems(stories).map((i) => i.text);
}

/** The promote PR of the last sprint, while it is open: the human merges it on the forge. */
export function promoteItem(ledger: Ledger): NeedsYouItem | undefined {
  const sprint = ledger.currentSprint();
  const p = sprint?.status === "done" ? sprint.promote : undefined;
  if (!sprint || !p || p.state !== "open") return undefined;
  return {
    kind: "promote",
    sprint: sprint.id,
    number: p.number,
    url: p.url,
    text: `Merge PR #${p.number} to promote ${sprint.id} to the main branch: ${p.url}`,
  };
}

/** The pending gate, if the next step is the human's approval. */
export function gateItem(ledger: Ledger, project: ProjectConfig): NeedsYouItem | undefined {
  const g = gateStatus(ledger, project);
  const sprint = ledger.currentSprint();
  if (g.featuresDrafted && !g.featuresApproved)
    return {
      kind: "gate",
      gate: "features",
      text: g.featuresChangedSinceApproval
        ? "features.md changed since it was approved: review it and approve the features (G1)"
        : "Review the features and approve them (G1)",
    };
  if (g.designApprovalRequired && !g.designApproved && sprint?.status === "planned")
    return { kind: "gate", gate: "design", text: "Review the high-risk design and approve it (G2)" };
  if (g.planReady && sprint?.status === "planned" && !g.sprintApproved)
    return { kind: "gate", gate: "sprint", text: `Review the plan for ${sprint.id} and approve it (G3)` };
  return undefined;
}
