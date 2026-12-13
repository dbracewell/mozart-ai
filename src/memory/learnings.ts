// The learnings pipeline (docs/08-shared-memory.md, E18): agents propose, the retro curates, the broker
// retrieves. This file holds the pure parts: near-duplicate detection and tags.
import type { Learning, Story } from "../ledger/schemas.ts";

const STOP = new Set(
  "a an the and or but of to in on at for with by from as is are was were be been it its this that these those not no use uses used when then than so do does".split(
    " ",
  ),
);

/** The content words of a text, lowercased, for overlap comparisons. */
export function words(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9_./-]+/)
      .map((w) => w.replace(/^[./-]+|[./-]+$/g, ""))
      .filter((w) => w.length > 1 && !STOP.has(w)),
  );
}

/** Jaccard overlap of two texts' content words. */
export function overlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

export const SIMILAR = 0.6;

/** The accepted learning most like `text`, if one is at least SIMILAR. */
export function similarLearning(text: string, learnings: Learning[]): Learning | undefined {
  let best: Learning | undefined;
  let score = SIMILAR;
  for (const l of learnings) {
    if (l.status !== "accepted") continue;
    const o = overlap(text, l.text);
    if (o >= score) {
      best = l;
      score = o;
    }
  }
  return best;
}

/** Tags for the learnings of a run: the story's id, epic and areas, or the planning kind; plus the role. */
export function learningTags(o: { story?: Story; kind: string; role?: string }): string[] {
  const tags = o.story ? [o.story.id, ...(o.story.epic ? [o.story.epic] : []), ...o.story.areas] : [o.kind];
  if (o.role && !["engineer"].includes(o.role)) tags.push(o.role);
  return [...new Set(tags)];
}
