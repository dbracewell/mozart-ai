// Prompt notes (docs/08-shared-memory.md, E21): what the retro learned about how a role should work in
// this project, approved by the human and appended to that role's system prompt. Built-in prompts
// never change; a note can be retired later.
import type { Ledger } from "../ledger/ledger.ts";
import type { PromptNote } from "../ledger/schemas.ts";

/** At most this much of a role's system prompt is project notes; the oldest are left out first. */
export const NOTES_CAP = 2000;

export interface RoleNotes {
  text: string;
  /** The notes included, oldest first. */
  ids: string[];
  /** Approved notes left out because of the cap. */
  dropped: string[];
}

export function roleNotes(notes: PromptNote[], role: string, cap = NOTES_CAP): RoleNotes {
  const approved = notes.filter((n) => n.status === "approved" && n.role === role);
  const kept: PromptNote[] = [];
  let used = 0;
  for (const n of [...approved].reverse()) {
    const len = n.text.length + 3;
    if (used + len > cap) continue;
    kept.unshift(n);
    used += len;
  }
  return {
    text: kept.length
      ? `## Notes for this project\n\nThe team agreed on these for your role here, after earlier sprints:\n${kept.map((n) => `- ${n.text}`).join("\n")}`
      : "",
    ids: kept.map((n) => n.id),
    dropped: approved.filter((n) => !kept.includes(n)).map((n) => n.id),
  };
}

export function notesFor(ledger: Ledger, role: string): RoleNotes {
  return roleNotes(ledger.promptNotes(), role);
}
