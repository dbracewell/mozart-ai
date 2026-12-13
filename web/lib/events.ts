// Ledger events in words, for the activity feed and story timelines. Pure.
import type { LedgerEvent } from "./types.ts";

/** A line for an event, or undefined for bookkeeping events the feed leaves out. */
export function describeEvent(e: LedgerEvent): string | undefined {
  const d = e.data ?? {};
  switch (e.type) {
    case "story.status_changed":
      return `${d.from} → ${d.to}${d.reason ? ` (${String(d.reason)})` : ""}`;
    case "run.started":
      return `${String(d.agent)} started ${String(d.kind)}${d.resumed ? " (resumed)" : ""}`;
    case "run.finished":
      return `run finished: ${String(d.outcome ?? "")}${d.status ? `, ${String(d.status)}` : ""}${d.verdict ? `, ${String(d.verdict)}` : ""}`;
    case "story.needs_human":
      return `needs you (${String(d.reason ?? "question")})`;
    case "human.command":
    case "engine.started":
    case "engine.stopped":
      return undefined;
    default:
      return e.type.replace(/[._]/g, " ");
  }
}

const RESULT_BLOCK = /```json\s*\{[\s\S]*?"status"[\s\S]*?```/g;
// Anything up to and including a story worktree: `/home/x/app/.worktrees/S-015/src/a.js` → `src/a.js`.
const WORKTREE_PREFIX = /(?:[^\s'"`(]*\/)?\.worktrees\/[^/\s]+\//g;

/**
 * Activity text as the feed shows it. The result block the agent ends with is already in the run's
 * record (status, summary), so it is dropped from the message; worktree paths are shortened.
 */
export function activityText(type: string, text: string): string {
  const t = text.replace(WORKTREE_PREFIX, "");
  if (type !== "message") return t;
  return t.replace(RESULT_BLOCK, "").trim() || "(result block)";
}
