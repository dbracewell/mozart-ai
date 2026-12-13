// Retrieval over the project's memory (docs/08-shared-memory.md, E19): the ledger's documents, split
// into searchable pieces, ranked with SQLite FTS5's bm25 and a weight per kind. The index is derived
// (src/ledger/index.ts rebuilds it from the files); SearchBackend is where an embeddings backend
// would plug in.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { LAYOUT, type Ledger } from "../ledger/ledger.ts";
import type { Story } from "../ledger/schemas.ts";
import { words } from "./learnings.ts";
import { cachedRepoMap } from "./repo-map.ts";

export const DOC_KINDS = [
  "learning",
  "finding",
  "story",
  "decision",
  "design",
  "feature",
  "follow_up",
  "retro",
  "file",
] as const;
export type DocKind = (typeof DOC_KINDS)[number];

/** One searchable piece of memory. `ref` is what a reader can open: L-3, S-012, ADR-0002, a path. */
export interface MemoryDoc {
  kind: DocKind;
  ref: string;
  title: string;
  text: string;
  tags: string[];
  /** The story it belongs to (a finding, a story): excluded when searching for that story. */
  story?: string;
}

export interface SearchHit extends MemoryDoc {
  score: number;
}

export interface SearchOptions {
  kinds?: DocKind[];
  limit?: number;
  /** Story ids whose own documents to leave out. */
  exclude?: string[];
}

export interface SearchBackend {
  search(query: string, opts?: SearchOptions): SearchHit[];
}

/** How much a match of each kind counts: lessons and findings first, raw files last. */
export const KIND_WEIGHT: Record<DocKind, number> = {
  learning: 2,
  finding: 1.6,
  story: 1.3,
  decision: 1.3,
  design: 1.1,
  feature: 1,
  follow_up: 0.9,
  retro: 0.9,
  file: 0.7,
};

const MAX_TEXT = 4000;
const clip = (t: string) => (t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t);

/** Markdown split at `##`/`###` headings: [heading, body] pairs (the preamble under the title too). */
export function sections(md: string): [string, string][] {
  const out: [string, string][] = [];
  let title = /^#\s+(.+)$/m.exec(md)?.[1]?.trim() ?? "";
  let body: string[] = [];
  const flush = () => {
    const b = body.join("\n").trim();
    if (b) out.push([title, b]);
  };
  for (const line of md.split("\n")) {
    const h = /^#{2,3}\s+(.+?)\s*#*$/.exec(line);
    if (h) {
      flush();
      title = h[1]!;
      body = [];
    } else if (!/^#\s/.test(line)) body.push(line);
  }
  flush();
  return out;
}

const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const mdFiles = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith(".md"))
        .sort()
    : [];

/** Every document the memory index holds, from the ledger files and the cached repo map. */
export function collectDocs(ledger: Ledger): MemoryDoc[] {
  const docs: MemoryDoc[] = [];
  for (const l of ledger.learnings())
    if (l.status === "accepted")
      docs.push({ kind: "learning", ref: l.id, title: "", text: l.text, tags: l.tags });

  for (const s of ledger.stories()) {
    const tags = [s.id, ...(s.epic ? [s.epic] : []), ...s.areas];
    if (s.status === "done")
      docs.push({
        kind: "story",
        ref: s.id,
        title: s.title,
        text: clip([s.description, ...s.acceptance_criteria, s.summary ?? ""].join("\n")),
        tags,
        story: s.id,
      });
    s.reviews.forEach((r) =>
      r.findings.forEach((f, i) =>
        docs.push({
          kind: "finding",
          ref: `${s.id}/${r.role}/${r.cycle}.${i + 1}`,
          title: `${r.role.replaceAll("_", " ")} on ${s.id} (${r.verdict})`,
          text: clip(f),
          tags,
          story: s.id,
        }),
      ),
    );
  }

  for (const dir of [LAYOUT.decisions, `${LAYOUT.design}/adr`])
    for (const f of mdFiles(ledger.path(dir))) {
      const text = read(join(ledger.path(dir), f));
      const ref = /^(ADR-\d+)/.exec(f)?.[1] ?? basename(f, ".md");
      docs.push({
        kind: "decision",
        ref,
        title: /^#\s+(.+)$/m.exec(text)?.[1] ?? ref,
        text: clip(text),
        tags: [],
      });
    }
  for (const [title, text] of sections(read(ledger.path(LAYOUT.architecture))))
    docs.push({ kind: "design", ref: `architecture.md#${title}`, title, text: clip(text), tags: [] });
  for (const [title, text] of sections(read(ledger.path(LAYOUT.features))))
    docs.push({
      kind: "feature",
      ref: /^(F-\d+)/.exec(title)?.[1] ?? title,
      title,
      text: clip(text),
      tags: [],
    });
  for (const u of ledger.followUps())
    if (u.status === "open")
      docs.push({ kind: "follow_up", ref: u.id, title: "", text: clip(u.text), tags: [u.story, u.source] });
  for (const f of readdirSafe(ledger.path(LAYOUT.reports)).filter((f) => f.endsWith("-retro.md")))
    for (const [title, text] of sections(read(join(ledger.path(LAYOUT.reports), f))))
      if (/change|wrong|fail/i.test(title))
        docs.push({ kind: "retro", ref: `reports/${f}#${title}`, title, text: clip(text), tags: [] });
  for (const f of cachedRepoMap(ledger)?.files ?? [])
    if (f.about || f.symbols.length)
      docs.push({
        kind: "file",
        ref: f.path,
        title: f.path,
        text: [f.about ?? "", ...f.symbols].join(" "),
        tags: [],
      });
  return docs;
}

function readdirSafe(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** Files whose change makes the memory index stale (besides those the ledger index already watches). */
export function memorySources(ledger: Ledger): string[] {
  return [
    ledger.path(LAYOUT.architecture),
    ledger.path(LAYOUT.features),
    ledger.path(LAYOUT.followUps),
    ledger.path("cache/repo-map.json"),
    ...mdFiles(ledger.path(LAYOUT.decisions)).map((f) => join(ledger.path(LAYOUT.decisions), f)),
    ...mdFiles(ledger.path(`${LAYOUT.design}/adr`)).map((f) => join(ledger.path(`${LAYOUT.design}/adr`), f)),
    ...readdirSafe(ledger.path(LAYOUT.reports)).map((f) => join(ledger.path(LAYOUT.reports), f)),
  ];
}

const MAX_TERMS = 40;

/** An FTS5 query from free text: its content words, quoted, OR-ed; at most MAX_TERMS. */
export function ftsQuery(text: string): string {
  const ws = [...words(text)].filter((w) => /[a-z0-9]/.test(w) && w.length > 2).slice(0, MAX_TERMS);
  return ws.map((w) => `"${w.replaceAll('"', '""')}"`).join(" OR ");
}

/** The text to search with for a story: what it is about, where it works. */
export function storyQuery(s: Story): string {
  return [s.title, s.description, ...s.acceptance_criteria, ...s.areas].join(" ");
}
