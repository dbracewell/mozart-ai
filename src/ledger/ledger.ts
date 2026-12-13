// The ledger: plain files under .mozart/ (docs/02-architecture.md, "Project layout on disk").
// This module is the only writer of ledger records. Writes are atomic (temp file + rename), and every
// state change is also appended to events.jsonl.
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { similarLearning } from "../memory/learnings.ts";
import { scrub } from "../util/redact.ts";
import {
  EpicSchema,
  EventSchema,
  FollowUpSchema,
  PromptNoteSchema,
  type PromptNote,
  LearningSchema,
  RunRecordSchema,
  SprintSchema,
  StorySchema,
  type Epic,
  type FollowUp,
  type Learning,
  type MozartEvent,
  type RunRecord,
  type Sprint,
  type Story,
} from "./schemas.ts";

export const MOZART_DIR = ".mozart";

export const LAYOUT = {
  project: "project.yaml",
  team: "team.yaml",
  product: "product",
  vision: "product/vision.md",
  features: "product/features.md",
  decisions: "product/decisions",
  design: "design",
  architecture: "design/architecture.md",
  epics: "backlog/epics",
  stories: "backlog/stories",
  sprints: "backlog/sprints",
  followUps: "backlog/follow-ups.yaml",
  memory: "memory",
  brief: "memory/project-brief.md",
  learnings: "memory/learnings.jsonl",
  promptNotes: "memory/prompt-notes.yaml",
  runs: "runs",
  reports: "reports",
  events: "events.jsonl",
  index: "index.sqlite",
  lock: "lock",
} as const;

/** Paths Mozart writes itself; excluded when checking what a planning agent changed. */
export const MOZART_OWNED = [
  `${MOZART_DIR}/${LAYOUT.events}`,
  `${MOZART_DIR}/${LAYOUT.index}*`,
  `${MOZART_DIR}/${LAYOUT.lock}`,
  `${MOZART_DIR}/${LAYOUT.runs}/**`,
  `${MOZART_DIR}/${LAYOUT.learnings}`,
  `${MOZART_DIR}/${LAYOUT.sprints}/**`,
  `${MOZART_DIR}/${LAYOUT.followUps}`,
  `${MOZART_DIR}/pm-chat.jsonl`,
];

export class LedgerError extends Error {}

export interface LockOwner {
  pid: number;
  command: string;
  since: string;
  port?: number;
  token?: string;
}

export function atomicWrite(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

function readYaml<S extends z.ZodType>(path: string, schema: S): z.infer<S> {
  let data: unknown;
  try {
    data = parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new LedgerError(`${path}: invalid YAML: ${(e as Error).message}`);
  }
  const r = schema.safeParse(data);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new LedgerError(`${path}: ${issues.join("; ")}`);
  }
  return r.data;
}

const now = (): string => new Date().toISOString();

export class Ledger {
  readonly repo: string;
  readonly dir: string;
  private seq: number | undefined;
  private lockHeld = false;

  constructor(repo: string) {
    this.repo = repo;
    this.dir = join(repo, MOZART_DIR);
  }

  path(rel: string): string {
    return join(this.dir, rel);
  }

  exists(): boolean {
    return existsSync(this.path(LAYOUT.project));
  }

  ensureLayout(): void {
    for (const d of [
      LAYOUT.product,
      LAYOUT.decisions,
      LAYOUT.design,
      LAYOUT.epics,
      LAYOUT.stories,
      LAYOUT.sprints,
      LAYOUT.memory,
      LAYOUT.runs,
      LAYOUT.reports,
    ])
      mkdirSync(this.path(d), { recursive: true });
  }

  // ---- lock: one writer process at a time ----

  /** Takes .mozart/lock. A lock left by a dead process is taken over. */
  acquireLock(command: string, extra: Record<string, unknown> = {}): void {
    const held = this.lockOwner();
    if (held && held.pid !== process.pid)
      throw new LedgerError(
        `another mozart (${held.command}, pid ${held.pid}) is running since ${held.since}`,
      );
    atomicWrite(
      this.path(LAYOUT.lock),
      JSON.stringify({ pid: process.pid, command, since: now(), ...extra }),
    );
    this.lockHeld = true;
  }

  /** Who holds the lock, if a live process does. A `serve` owner also records its port and token. */
  lockOwner(): LockOwner | undefined {
    const p = this.path(LAYOUT.lock);
    if (!existsSync(p)) return undefined;
    try {
      const held = JSON.parse(readFileSync(p, "utf8")) as LockOwner;
      return pidAlive(held.pid) ? held : undefined;
    } catch {
      return undefined;
    }
  }

  releaseLock(): void {
    if (this.lockHeld) rmSync(this.path(LAYOUT.lock), { force: true });
    this.lockHeld = false;
  }

  // ---- events ----

  private lastSeq(): number {
    if (this.seq !== undefined) return this.seq;
    const evs = this.events();
    this.seq = evs.length ? evs[evs.length - 1]!.seq : 0;
    return this.seq;
  }

  appendEvent(
    type: string,
    fields: { story?: string; run?: string; data?: Record<string, unknown> } = {},
  ): MozartEvent {
    const ev: MozartEvent = { seq: this.lastSeq() + 1, ts: now(), type, ...fields };
    const p = this.path(LAYOUT.events);
    mkdirSync(dirname(p), { recursive: true });
    const fd = openSync(p, "a");
    try {
      writeSync(fd, JSON.stringify(ev) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.seq = ev.seq;
    return ev;
  }

  /** All events; a torn last line (crash mid-write) is ignored. */
  events(): MozartEvent[] {
    const p = this.path(LAYOUT.events);
    if (!existsSync(p)) return [];
    const out: MozartEvent[] = [];
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = EventSchema.safeParse(JSON.parse(line));
        if (r.success) out.push(r.data);
      } catch {
        // torn write
      }
    }
    return out;
  }

  lastEvent(type: string): MozartEvent | undefined {
    const evs = this.events();
    for (let i = evs.length - 1; i >= 0; i--) if (evs[i]!.type === type) return evs[i];
    return undefined;
  }

  // ---- stories, epics, sprints ----

  storyPath(id: string): string {
    return this.path(`${LAYOUT.stories}/${id}.yaml`);
  }

  readStory(id: string): Story {
    return readYaml(this.storyPath(id), StorySchema);
  }

  writeStory(story: Story): void {
    const parsed = StorySchema.parse(story);
    atomicWrite(this.storyPath(story.id), stringify(parsed, { lineWidth: 0 }));
  }

  storyIds(): string[] {
    return yamlIds(this.path(LAYOUT.stories));
  }

  stories(): Story[] {
    return this.storyIds().map((id) => this.readStory(id));
  }

  epics(): Epic[] {
    return yamlIds(this.path(LAYOUT.epics)).map((id) =>
      readYaml(this.path(`${LAYOUT.epics}/${id}.yaml`), EpicSchema),
    );
  }

  sprintPath(id: string): string {
    return this.path(`${LAYOUT.sprints}/${id}.yaml`);
  }

  writeSprint(s: Sprint): void {
    atomicWrite(this.sprintPath(s.id), stringify(SprintSchema.parse(s)));
  }

  /** All sprints, oldest first. */
  sprints(): Sprint[] {
    return yamlIds(this.path(LAYOUT.sprints)).map((id) => readYaml(this.sprintPath(id), SprintSchema));
  }

  /** The latest sprint, if any. */
  currentSprint(): Sprint | undefined {
    const ids = yamlIds(this.path(LAYOUT.sprints));
    const last = ids[ids.length - 1];
    return last ? readYaml(this.sprintPath(last), SprintSchema) : undefined;
  }

  // ---- runs ----

  runDir(id: string): string {
    return this.path(`${LAYOUT.runs}/${id}`);
  }

  /** Allocates the next run id by creating its directory (atomic, so concurrent calls get distinct ids). */
  newRunId(): string {
    const base = this.path(LAYOUT.runs);
    mkdirSync(base, { recursive: true });
    let n = Math.max(0, ...this.runIds().map((id) => Number(id.slice(2))));
    for (;;) {
      n += 1;
      const id = `R-${String(n).padStart(6, "0")}`;
      try {
        mkdirSync(join(base, id));
        return id;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
  }

  runIds(): string[] {
    const base = this.path(LAYOUT.runs);
    if (!existsSync(base)) return [];
    return readdirSync(base)
      .filter((d) => /^R-\d{6}$/.test(d))
      .sort();
  }

  writeRun(r: RunRecord): void {
    atomicWrite(join(this.runDir(r.id), "run.json"), JSON.stringify(RunRecordSchema.parse(r), null, 2));
  }

  readRun(id: string): RunRecord | undefined {
    const p = join(this.runDir(id), "run.json");
    if (!existsSync(p)) return undefined;
    const r = RunRecordSchema.safeParse(JSON.parse(readFileSync(p, "utf8")));
    return r.success ? r.data : undefined;
  }

  runs(): RunRecord[] {
    return this.runIds()
      .map((id) => this.readRun(id))
      .filter((r): r is RunRecord => r !== undefined);
  }

  // ---- memory ----

  learnings(): Learning[] {
    const p = this.path(LAYOUT.learnings);
    if (!existsSync(p)) return [];
    return readFileSync(p, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          const r = LearningSchema.safeParse(JSON.parse(l));
          return r.success ? [r.data] : [];
        } catch {
          return [];
        }
      });
  }

  addLearnings(texts: string[], source: string, tags: string[]): Learning[] {
    if (!texts.length) return [];
    const existing = this.learnings();
    let n = Math.max(0, ...existing.map((l) => Number(l.id.slice(2))));
    const seen = new Set(existing.map((l) => l.text.trim().toLowerCase()));
    const added: Learning[] = [];
    for (const raw of texts) {
      const text = scrub(raw.trim());
      if (!text || seen.has(text.toLowerCase())) continue;
      seen.add(text.toLowerCase());
      const similar = similarLearning(text, existing);
      added.push({
        id: `L-${++n}`,
        text,
        tags,
        source,
        status: "pending",
        created: now(),
        ...(similar ? { similar_to: similar.id } : {}),
      });
    }
    if (added.length) {
      const p = this.path(LAYOUT.learnings);
      mkdirSync(dirname(p), { recursive: true });
      appendFileSync(p, added.map((l) => JSON.stringify(l) + "\n").join(""));
    }
    return added;
  }

  setLearningStatus(
    ids: string[] | "all-pending",
    status: Learning["status"],
    extra: { reason?: string; text?: string } = {},
  ): Learning[] {
    const all = this.learnings();
    const changed: Learning[] = [];
    for (const l of all) {
      if (ids === "all-pending" ? l.status === "pending" : ids.includes(l.id)) {
        l.status = status;
        if (extra.reason) l.reason = extra.reason;
        if (extra.text) l.text = extra.text;
        changed.push(l);
      }
    }
    atomicWrite(this.path(LAYOUT.learnings), all.map((l) => JSON.stringify(l) + "\n").join(""));
    return changed;
  }

  // ---- follow-ups ----

  // ---- prompt notes ----

  promptNotes(): PromptNote[] {
    const p = this.path(LAYOUT.promptNotes);
    if (!existsSync(p)) return [];
    return z.array(PromptNoteSchema).parse(parse(readFileSync(p, "utf8")) ?? []);
  }

  addPromptNotes(
    items: { role: string; text: string; reason?: string }[],
    source: string,
    sprint?: string,
  ): PromptNote[] {
    if (!items.length) return [];
    const all = this.promptNotes();
    let n = Math.max(0, ...all.map((x) => Number(x.id.slice(2))));
    const seen = new Set(
      all.filter((x) => x.status !== "rejected").map((x) => `${x.role}\n${x.text.trim().toLowerCase()}`),
    );
    const added: PromptNote[] = [];
    for (const it of items) {
      const text = scrub(it.text.trim()).slice(0, 600);
      const key = `${it.role}\n${text.toLowerCase()}`;
      if (!text || seen.has(key)) continue;
      seen.add(key);
      added.push({
        id: `P-${++n}`,
        role: it.role,
        text,
        reason: it.reason?.trim() ?? "",
        source,
        ...(sprint ? { sprint } : {}),
        status: "pending",
        created: now(),
      });
    }
    if (added.length) atomicWrite(this.path(LAYOUT.promptNotes), stringify([...all, ...added]));
    return added;
  }

  setPromptNoteStatus(
    ids: string[],
    status: PromptNote["status"],
    extra: { text?: string; note?: string } = {},
  ): PromptNote[] {
    const all = this.promptNotes();
    const changed = all.filter((x) => ids.includes(x.id));
    for (const x of changed) {
      x.status = status;
      x.decided = now();
      if (extra.text?.trim()) x.text = scrub(extra.text.trim()).slice(0, 600);
      if (extra.note) x.note = extra.note;
    }
    if (changed.length) atomicWrite(this.path(LAYOUT.promptNotes), stringify(all));
    return changed;
  }

  followUps(): FollowUp[] {
    const p = this.path(LAYOUT.followUps);
    if (!existsSync(p)) return [];
    return z.array(FollowUpSchema).parse(parse(readFileSync(p, "utf8")) ?? []);
  }

  /** Adds follow-ups for a story, skipping texts it already has. */
  addFollowUps(story: string, items: { source: string; text: string }[]): FollowUp[] {
    if (!items.length) return [];
    const all = this.followUps();
    let n = Math.max(0, ...all.map((u) => Number(u.id.slice(2))));
    const seen = new Set(all.filter((u) => u.story === story).map((u) => u.text.trim().toLowerCase()));
    const added: FollowUp[] = [];
    for (const it of items) {
      const key = it.text.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      added.push({
        id: `U-${++n}`,
        story,
        source: it.source,
        text: it.text.trim(),
        status: "open",
        created: now(),
      });
    }
    if (added.length) atomicWrite(this.path(LAYOUT.followUps), stringify([...all, ...added]));
    return added;
  }

  setFollowUpStatus(
    ids: string[],
    status: FollowUp["status"],
    reasons: Record<string, string> = {},
  ): FollowUp[] {
    const all = this.followUps();
    const changed = all.filter((u) => ids.includes(u.id));
    for (const u of changed) {
      u.status = status;
      if (reasons[u.id]) u.reason = reasons[u.id];
    }
    if (changed.length) atomicWrite(this.path(LAYOUT.followUps), stringify(all));
    return changed;
  }

  readText(rel: string): string | undefined {
    const p = this.path(rel);
    return existsSync(p) ? readFileSync(p, "utf8") : undefined;
  }

  writeText(rel: string, content: string): void {
    atomicWrite(this.path(rel), content);
  }
}

function yamlIds(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .map((f) => f.slice(0, -".yaml".length))
    .sort(byNaturalId);
}

/** S-2 before S-10. */
export function byNaturalId(a: string, b: string): number {
  return a.localeCompare(b, "en", { numeric: true });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function writeIfMissing(path: string, content: string): void {
  if (!existsSync(path)) atomicWrite(path, content);
}
