// Kanban columns for the board view. Pure.
import type { StoryCard, StoryStatus } from "./types.ts";

export interface Column {
  key: string;
  title: string;
  statuses: StoryStatus[];
  stories: StoryCard[];
}

const COLUMNS: Omit<Column, "stories">[] = [
  { key: "ready", title: "Ready", statuses: ["draft", "ready"] },
  { key: "doing", title: "In progress", statuses: ["in_progress", "changes_requested"] },
  { key: "stuck", title: "Needs attention", statuses: ["blocked", "failed", "escalated", "conflict"] },
  { key: "review", title: "Review", statuses: ["in_review", "verified", "merging", "merged"] },
  { key: "done", title: "Done", statuses: ["done", "cancelled"] },
];

/** Stories of one sprint (or all, when `sprint` is undefined) grouped into columns, ordered by id. */
export function boardColumns(stories: StoryCard[], sprint?: string): Column[] {
  const shown = stories
    .filter((s) => sprint === undefined || s.sprint === sprint)
    .sort((a, b) => idNum(a.id) - idNum(b.id));
  return COLUMNS.map((c) => ({ ...c, stories: shown.filter((s) => c.statuses.includes(s.status)) }));
}

export function idNum(id: string): number {
  return Number(id.replace(/\D/g, "")) || 0;
}
