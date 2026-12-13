// Derived SQLite index over the ledger files (docs/02, "The ledger is the source of truth"). It holds
// nothing the files don't: it is rebuilt from them whenever it is missing or out of date, and it can be
// deleted at any time.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LAYOUT, type Ledger } from "./ledger.ts";
import {
  collectDocs,
  DOC_KINDS,
  ftsQuery,
  KIND_WEIGHT,
  memorySources,
  type DocKind,
  type SearchHit,
  type SearchOptions,
} from "../memory/search.ts";
import type { Learning } from "./schemas.ts";

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE stories (id TEXT PRIMARY KEY, epic TEXT, title TEXT, status TEXT, estimate INTEGER, risk TEXT,
  attempts INTEGER, review_cycles INTEGER, assignee TEXT);
CREATE TABLE runs (id TEXT PRIMARY KEY, kind TEXT, role TEXT, agent TEXT, harness TEXT, model TEXT, story TEXT,
  started_at TEXT, finished_at TEXT, outcome TEXT, reason TEXT, status TEXT, verdict TEXT,
  input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL, cost_basis TEXT, duration_ms INTEGER);
CREATE TABLE events (seq INTEGER PRIMARY KEY, ts TEXT, type TEXT, story TEXT, run TEXT, data TEXT);
CREATE VIRTUAL TABLE learnings USING fts5(id UNINDEXED, text, tags, status UNINDEXED, source UNINDEXED,
  created UNINDEXED);
CREATE VIRTUAL TABLE docs USING fts5(kind UNINDEXED, ref UNINDEXED, title, text, tags, story UNINDEXED,
  tokenize = 'porter unicode61');
`;

/** A cheap fingerprint of the ledger files the index is built from. */
function signature(ledger: Ledger): string {
  const parts: string[] = [];
  const stat = (p: string) => (existsSync(p) ? `${statSync(p).size}@${statSync(p).mtimeMs}` : "-");
  parts.push(stat(ledger.path(LAYOUT.events)), stat(ledger.path(LAYOUT.learnings)));
  const stories = ledger.path(LAYOUT.stories);
  if (existsSync(stories))
    for (const f of readdirSync(stories).sort()) parts.push(`${f}:${stat(join(stories, f))}`);
  for (const id of ledger.runIds()) parts.push(`${id}:${stat(join(ledger.runDir(id), "run.json"))}`);
  for (const p of memorySources(ledger)) parts.push(stat(p));
  return parts.join("|");
}

export class LedgerIndex {
  readonly db: DatabaseSync;
  private readonly ledger: Ledger;

  private constructor(ledger: Ledger, db: DatabaseSync) {
    this.ledger = ledger;
    this.db = db;
  }

  /** Opens the index, rebuilding it from the files if it is missing or stale. */
  static open(ledger: Ledger, opts: { memory?: boolean } = {}): LedgerIndex {
    const path = ledger.path(LAYOUT.index);
    let db = new DatabaseSync(opts.memory ? ":memory:" : path);
    let current: string | undefined;
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'signature'").get() as
        { value: string } | undefined;
      current = row?.value;
    } catch {
      current = undefined; // no schema yet, or a corrupt file
    }
    const idx = new LedgerIndex(ledger, db);
    if (current !== signature(ledger)) {
      if (!opts.memory) {
        db.close();
        rmSync(path, { force: true });
        db = new DatabaseSync(path);
      }
      const fresh = new LedgerIndex(ledger, db);
      fresh.rebuild();
      return fresh;
    }
    return idx;
  }

  rebuild(): void {
    const db = this.db;
    db.exec("DROP TABLE IF EXISTS meta; DROP TABLE IF EXISTS stories; DROP TABLE IF EXISTS runs;");
    db.exec("DROP TABLE IF EXISTS events; DROP TABLE IF EXISTS learnings; DROP TABLE IF EXISTS docs;");
    db.exec(SCHEMA);
    db.exec("BEGIN");
    try {
      const st = db.prepare("INSERT INTO stories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const s of this.ledger.stories())
        st.run(
          s.id,
          s.epic ?? null,
          s.title,
          s.status,
          s.estimate,
          s.risk,
          s.attempts.length,
          s.review_cycles,
          s.assignee ?? null,
        );
      const rn = db.prepare("INSERT INTO runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const r of this.ledger.runs())
        rn.run(
          r.id,
          r.kind,
          r.role,
          r.agent,
          r.harness,
          r.model ?? null,
          r.story ?? null,
          r.started_at,
          r.finished_at ?? null,
          r.outcome ?? null,
          r.reason ?? null,
          r.status ?? null,
          r.verdict ?? null,
          r.usage?.inputTokens ?? 0,
          r.usage?.outputTokens ?? 0,
          r.usage?.costUsd ?? null,
          r.cost_basis ?? null,
          r.duration_ms ?? null,
        );
      const ev = db.prepare("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)");
      for (const e of this.ledger.events())
        ev.run(e.seq, e.ts, e.type, e.story ?? null, e.run ?? null, e.data ? JSON.stringify(e.data) : null);
      const ln = db.prepare("INSERT INTO learnings VALUES (?, ?, ?, ?, ?, ?)");
      for (const l of this.ledger.learnings())
        ln.run(l.id, l.text, l.tags.join(" "), l.status, l.source, l.created);
      const dc = db.prepare("INSERT INTO docs VALUES (?, ?, ?, ?, ?, ?)");
      for (const d of collectDocs(this.ledger))
        dc.run(d.kind, d.ref, d.title, d.text, d.tags.join(" "), d.story ?? null);
      db.prepare("INSERT INTO meta VALUES ('signature', ?)").run(signature(this.ledger));
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  /** Full-text search over learnings; terms are OR-ed. */
  searchLearnings(
    terms: string[],
    opts: { limit?: number; statuses?: Learning["status"][] } = {},
  ): Learning[] {
    const words = [...new Set(terms.flatMap((t) => t.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []))];
    if (!words.length) return [];
    const statuses = opts.statuses ?? ["accepted"];
    const q = words.map((w) => `"${w}"`).join(" OR ");
    const rows = this.db
      .prepare(
        `SELECT id, text, tags, status, source, created FROM learnings WHERE learnings MATCH ?
         AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY rank LIMIT ?`,
      )
      .all(q, ...statuses, opts.limit ?? 5) as {
      id: string;
      text: string;
      tags: string;
      status: Learning["status"];
      source: string;
      created: string;
    }[];
    return rows.map((r) => ({ ...r, tags: r.tags ? r.tags.split(" ") : [] }));
  }

  /** Full-text search over the project's memory, ranked by bm25 times the kind's weight. */
  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    const q = ftsQuery(query);
    if (!q) return [];
    const kinds = opts.kinds?.length ? opts.kinds : [...DOC_KINDS];
    const exclude = opts.exclude ?? [];
    // bm25 is negative (lower is better); title and tags count more than body text.
    const rows = this.db
      .prepare(
        `SELECT kind, ref, title, text, tags, story, bm25(docs, 0, 0, 2.0, 1.0, 2.0, 0) AS bm FROM docs
         WHERE docs MATCH ? AND kind IN (${kinds.map(() => "?").join(",")})
         ${exclude.length ? `AND (story IS NULL OR story NOT IN (${exclude.map(() => "?").join(",")}))` : ""}
         ORDER BY bm LIMIT 200`,
      )
      .all(q, ...kinds, ...exclude) as {
      kind: DocKind;
      ref: string;
      title: string;
      text: string;
      tags: string;
      story: string | null;
      bm: number;
    }[];
    return rows
      .map((r) => ({
        kind: r.kind,
        ref: r.ref,
        title: r.title,
        text: r.text,
        tags: r.tags ? r.tags.split(" ") : [],
        ...(r.story ? { story: r.story } : {}),
        score: -r.bm * KIND_WEIGHT[r.kind],
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, opts.limit ?? 10);
  }

  query<T>(sql: string, ...params: (string | number | null)[]): T[] {
    return this.db.prepare(sql).all(...params) as T[];
  }

  close(): void {
    this.db.close();
  }
}
