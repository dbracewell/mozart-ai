// Keeps secrets and personal paths out of what Mozart stores or shows: forge errors, learnings.
import { homedir } from "node:os";

/** Replaces token-shaped strings (forge tokens, key=value secrets) with [REDACTED]. */
export function redact(text: string): string {
  return text
    .replace(
      /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
      "[REDACTED]",
    )
    .replace(
      /(token|password|secret|api[_-]?key|authorization)(["':=\s]+)([^\s"',]{8,})/gi,
      "$1$2[REDACTED]",
    );
}

/** redact(), and the user's home directory shown as ~. */
export function scrub(text: string, home = homedir()): string {
  const out = redact(text);
  return home && home !== "/" ? out.split(home).join("~") : out;
}
