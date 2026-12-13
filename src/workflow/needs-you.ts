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
  | { kind: "waiting"; story: string; title: string; on: string[]; text: string }
  | { kind: "budget"; spent: number; limit: number; text: string }
  | { kind: "planning"; message: string; run?: string; next: boolean; text: string };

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
    if (s.status === "ready") {
      const on = s.depends_on.filter((d) => ["cancelled", "escalated"].includes(byId.get(d)?.status ?? ""));
      if (on.length)
        out.push({
          kind: "waiting",
          story: s.id,
          title: s.title,
          on,
          text: `${s.id} waits on ${on.join(", ")} (escalated or cancelled)`,
        });
    }
  }
  return out;
}

/** Story items as CLI lines. */
export function needsYou(stories: Story[]): string[] {
  return storyItems(stories).map((i) => i.text);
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
