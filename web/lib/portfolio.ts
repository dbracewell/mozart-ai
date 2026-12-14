// The portfolio page's ordering and status labels. Pure: tested in test/unit/web.test.ts.
import type { Tone } from "./format.ts";
import type { ProjectSummary } from "./types.ts";

/** Projects that need the human first, then the most recently active; broken ones last. */
export function sortProjects(rows: ProjectSummary[]): ProjectSummary[] {
  return [...rows].sort(
    (a, b) =>
      Number(!!a.error) - Number(!!b.error) ||
      Number(b.needsYou > 0) - Number(a.needsYou > 0) ||
      (b.lastEventAt ?? "").localeCompare(a.lastEventAt ?? "") ||
      a.name.localeCompare(b.name),
  );
}

/** How to reach the project: its running dashboard, who else holds it, or how to start one. */
export function reach(p: ProjectSummary): { text: string; tone: Tone; href?: string; command?: string } {
  if (p.error) return { text: p.error, tone: "critical" };
  if (p.served) return { text: `dashboard on :${p.served.port}`, tone: "good", href: p.served.url };
  if (p.heldBy)
    return {
      text: `${p.heldBy} is running`,
      tone: "active",
      command: `mozart serve --read-only --cwd ${p.shownDir}`,
    };
  return { text: "not served", tone: "neutral", command: `mozart serve --cwd ${p.shownDir}` };
}
