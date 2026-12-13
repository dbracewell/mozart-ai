// The design as an engineer sees it. A design that fits the cap is sent whole. A longer one is sent
// as its outline plus, in full, the sections the story needs: the ones it cites ("§8.3"), the ones
// tagged with its epic ("(E-5)"), and the ones about its files. Phase 2 exit finding: a plain cap
// cut off the very sections three stories were written against.

export interface DesignSection {
  level: number;
  heading: string;
  /** "8.3" when the heading is numbered. */
  number?: string;
  /** The heading line and the text up to the next heading of any level. */
  text: string;
}

export interface StoryForDesign {
  epic?: string;
  areas: string[];
  description: string;
  acceptance_criteria: string[];
}

export function splitSections(markdown: string): { preamble: string; sections: DesignSection[] } {
  const lines = markdown.split("\n");
  const sections: DesignSection[] = [];
  const pre: string[] = [];
  let cur: DesignSection | undefined;
  let fence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = fence ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      cur = { level: m[1]!.length, heading: m[2]!.trim(), text: line };
      const num = /^(\d+(?:\.\d+)*)\.?\s/.exec(cur.heading)?.[1];
      if (num) cur.number = num;
      sections.push(cur);
    } else if (cur) cur.text += `\n${line}`;
    else pre.push(line);
  }
  return { preamble: pre.join("\n"), sections };
}

/** Section numbers a story's text cites: "§8.3", "section 8.3", "sections 8.3 and 8.8". */
export function citedSections(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(
    /(?:§\s*|\bsections?\s+)(\d+(?:\.\d+)*)((?:\s*(?:,|and|&)\s*§?\s*\d+(?:\.\d+)*)*)/gi,
  )) {
    out.add(m[1]!);
    for (const more of (m[2] ?? "").matchAll(/\d+(?:\.\d+)*/g)) out.add(more[0]);
  }
  return out;
}

/** Plain names an area glob stands for: "src/cli/**" → "src/cli", "src/store.js" → also "store.js". */
function areaNames(areas: string[]): string[] {
  const out = new Set<string>();
  for (const a of areas) {
    const plain = a.replace(/\/?\*.*$/, "").replace(/\/$/, "");
    if (plain.length < 3) continue;
    out.add(plain);
    const base = plain.split("/").at(-1)!;
    if (base.includes(".") && base.length >= 4) out.add(base);
  }
  return [...out];
}

function relevant(s: DesignSection, story: StoryForDesign, cited: Set<string>): boolean {
  if (s.number && [...cited].some((c) => s.number === c || s.number!.startsWith(`${c}.`))) return true;
  if (story.epic && new RegExp(`\\b${story.epic}\\b`).test(s.heading)) return true;
  if (areaNames(story.areas).some((n) => s.heading.includes(n))) return true;
  // A story that writes tests needs the testing approach, which is rarely tagged with an epic.
  return (
    story.areas.some((a) => /(^|\/)(tests?|spec)\/|\.test\.|_test\./.test(a)) && /\btest/i.test(s.heading)
  );
}

/**
 * The design for one story, at most about `max` characters plus the outline. `fullPath` is where the
 * agent can read the rest.
 */
export function designExcerpt(
  markdown: string,
  story: StoryForDesign,
  max: number,
  fullPath: string,
): string {
  if (markdown.length <= max) return markdown;
  const { preamble, sections } = splitSections(markdown);
  const cited = citedSections([story.description, ...story.acceptance_criteria].join("\n"));
  const picked: DesignSection[] = [];
  let size = 0;
  for (const s of sections) {
    if (!relevant(s, story, cited)) continue;
    if (size + s.text.length > max) continue; // keep going: a later, smaller match may still fit
    picked.push(s);
    size += s.text.length;
  }
  const outline = sections.map((s) => `${"  ".repeat(Math.max(0, s.level - 2))}- ${s.heading}`).join("\n");
  const skipped = sections.filter((s) => relevant(s, story, cited) && !picked.includes(s));
  return [
    `This is an excerpt: the design is ${markdown.length} characters. The full text is at \`${fullPath}\`; read any section you need from it (with the Read tool) before relying on what is not shown here.`,
    preamble.trim() ? preamble.trim().slice(0, 1500) : "",
    `### Outline\n\n${outline}`,
    picked.length
      ? `### Sections for this story\n\n${picked.map((s) => s.text.trim()).join("\n\n")}`
      : "No section matched this story's epic, files or citations: read the ones you need from the outline.",
    skipped.length
      ? `Also relevant but not included (too long): ${skipped.map((s) => s.heading).join("; ")}.`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
