// The sprint-change form: what the `change` command gets, and when the form is offered.
import type { ServeStatus } from "./types.ts";

export interface ChangeBody {
  request: string;
  stories: string[];
  followUps: string[];
}

/**
 * The command body for a request typed in the form: the stories and follow-ups it mentions
 * (`S-003`, `U-7`) are named for the Scrum Master, along with any the form started with.
 */
export function changeBody(text: string, preset: string[] = []): ChangeBody {
  const request = text.trim();
  const ids = (re: RegExp) => [...request.matchAll(re)].map((m) => m[0].toUpperCase());
  const uniq = (xs: string[]) => [...new Set(xs)];
  const mentioned = uniq([...preset, ...ids(/\b[sSuU]-\d+\b/g)]);
  return {
    request,
    stories: mentioned.filter((x) => x.startsWith("S-")),
    followUps: mentioned.filter((x) => x.startsWith("U-")),
  };
}

/** Why the sprint cannot be changed now, or undefined when it can. */
export function changeBlocked(
  serve: ServeStatus,
  sprint: { status: string } | undefined,
): string | undefined {
  if (serve.mode !== "serve") return "read-only";
  if (!sprint) return "no sprint is planned";
  if (sprint.status === "done") return "the sprint is done: plan the next one";
  if (serve.changing) return "the Scrum Master is changing the sprint";
  if (serve.planning || serve.engine === "planning") return "planning is running";
  return undefined;
}
