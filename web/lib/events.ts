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
