// Story state machine (docs/04-workflow.md, "Story state machine").
import type { Ledger } from "../ledger/ledger.ts";
import type { Story, StoryStatus } from "../ledger/schemas.ts";

/**
 * Legal transitions. Differences from the doc 04 diagram, kept deliberately small:
 * - `failed` is transient: the engine moves it on at once to `ready` (retry) or `escalated`.
 * - `conflict` is resolved in place by an engineer run and goes back to `verified` for a new merge
 *   attempt (or to `escalated`).
 * - An interrupted run puts the story back where it was (`in_progress` → `ready` or `changes_requested`).
 * - A post-sprint task that found nothing to change goes from `in_progress` straight to `done`.
 * - A story escalated while merging (a forge or network error, not its code) is retried from
 *   `verified`: its reviews stand.
 * - The human can mark a cancelled story done (`markDone`), so the stories that depend on it can start.
 */
export const TRANSITIONS: Record<StoryStatus, readonly StoryStatus[]> = {
  draft: ["ready", "cancelled"],
  ready: ["in_progress", "escalated", "cancelled"],
  in_progress: [
    "in_review",
    "failed",
    "blocked",
    "ready",
    "changes_requested",
    "escalated",
    "cancelled",
    "done",
  ],
  blocked: ["ready", "escalated", "cancelled"],
  failed: ["ready", "changes_requested", "escalated", "cancelled"],
  escalated: ["ready", "verified", "cancelled"],
  in_review: ["verified", "changes_requested", "escalated", "cancelled"],
  changes_requested: ["in_progress", "escalated", "cancelled"],
  verified: ["merging", "escalated", "cancelled"],
  merging: ["merged", "conflict", "changes_requested", "verified", "escalated"],
  conflict: ["verified", "escalated", "cancelled"],
  merged: ["done"],
  done: [],
  cancelled: ["done"],
};

/** Statuses a story never leaves on its own. */
export const TERMINAL: readonly StoryStatus[] = ["done", "cancelled"];

/** Marked done by the human after it was cancelled: no agent finished it, and Mozart merged nothing for it. */
export function doneByHuman(s: Story): boolean {
  return s.history.some((h) => h.from === "cancelled" && h.to === "done");
}

export class TransitionError extends Error {}

export function canTransition(from: StoryStatus, to: StoryStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

/**
 * Moves a story to `to`, recording history, saving it and appending a `story.status_changed` event.
 * Mutates and returns the story.
 */
export function transition(ledger: Ledger, story: Story, to: StoryStatus, reason?: string): Story {
  const from = story.status;
  if (!canTransition(from, to)) throw new TransitionError(`${story.id}: illegal transition ${from} → ${to}`);
  story.status = to;
  story.history.push({ at: new Date().toISOString(), from, to, ...(reason ? { reason } : {}) });
  ledger.writeStory(story);
  ledger.appendEvent("story.status_changed", {
    story: story.id,
    data: { from, to, ...(reason ? { reason } : {}) },
  });
  return story;
}
