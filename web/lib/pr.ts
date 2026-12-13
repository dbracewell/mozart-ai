// How a story's pull request reads on a card: one short label and a tone (never colour alone).
import type { StoryPr } from "./types.ts";

export type Tone = "neutral" | "active" | "good" | "warning" | "critical";

export function prLabel(pr: StoryPr): { text: string; tone: Tone } {
  const n = `PR #${pr.number}`;
  if (pr.state === "merged") return { text: `${n} merged`, tone: "good" };
  if (pr.state === "closed") return { text: `${n} closed`, tone: "critical" };
  if (pr.waiting === "review") return { text: `${n} · your review`, tone: "warning" };
  if (pr.rollup === "failure") return { text: `${n} · CI failed`, tone: "critical" };
  if (pr.rollup === "pending") return { text: `${n} · CI running`, tone: "active" };
  if (pr.rollup === "success") return { text: `${n} · CI passed`, tone: "good" };
  return { text: `${n} · no checks yet`, tone: "neutral" };
}
