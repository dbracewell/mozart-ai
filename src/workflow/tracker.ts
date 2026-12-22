// The GitHub issue tracker (tracker.provider: github, docs/06 "Issue tracker"): the issues are the
// source of the epics and stories. `pull` reads them into .mozart/backlog/ before Mozart plans, changes
// or runs a sprint; `refresh` reads one story's issue again right before an engineer starts on it;
// `publish` (and the engine, through sync) writes back what Mozart's own agents planned and each
// story's status. The files are a working copy that git ignores: what an agent reads, and where Mozart
// keeps what is not in the issue (attempts, sessions, reviews).
//
// Which side changed is told by `base`, a fingerprint of the text both had when they last agreed. An
// issue that differs from it was edited on GitHub and wins; a file that differs from it was written by
// Mozart and is published.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { ProjectConfig } from "../config/project.ts";
import type { Team } from "../config/team.ts";
import { git, gitTry } from "../git/git.ts";
import { execCli, withBodyFile } from "../git/providers/exec.ts";
import { GitHubProvider } from "../git/providers/github.ts";
import type { Exec, Issue } from "../git/providers/types.ts";
import { atomicWrite, byNaturalId, LAYOUT, type Ledger } from "../ledger/ledger.ts";
import {
  EpicSchema,
  STORY_STATUSES,
  StorySchema,
  type Epic,
  type Sprint,
  type Story,
} from "../ledger/schemas.ts";
import { checkBacklog, normalizeStory } from "./backlog.ts";
import { cancelStory } from "./human.ts";
import {
  epicHash,
  epicIssueBody,
  ISSUE_FIELDS,
  issueTitle,
  parseEpicIssue,
  parseStoryIssue,
  parseTitle,
  storyHash,
  storyIssueBody,
  storyText,
  type StoryText,
} from "./issue-format.ts";
import { TERMINAL } from "./story-machine.ts";

/** The label that makes an issue Mozart's. */
export const TRACKER_LABEL = "mozart";
const MAP = "cache/tracker.json";
const IGNORE = "backlog/.gitignore";
const IGNORE_TEXT = `# Written by Mozart (tracker.provider: github): the epics and stories live in GitHub issues.
# These files are a working copy of them.
/epics/
/stories/
`;

/** An issue Mozart knows, by story or epic id. */
interface Entry {
  number: number;
  url: string;
  /** The text the issue and the file last agreed on; unset until they have. */
  base?: string;
  /** Epics: whether Mozart last closed it. */
  closed?: boolean;
}
interface TrackerMap {
  items: Record<string, Entry>;
  /** The backlog is being planned from scratch: a known issue without a file is one that plan dropped. */
  replanning?: boolean;
}

function readMap(ledger: Ledger): TrackerMap {
  try {
    const m = JSON.parse(readFileSync(ledger.path(MAP), "utf8")) as Partial<TrackerMap>;
    return { ...m, items: m.items ?? {} };
  } catch {
    return { items: {} }; // derived: the next pull finds the issues by their titles
  }
}

/** Read, change and write in one synchronous step, so concurrent tasks do not lose an entry. */
function updateMap(ledger: Ledger, fn: (m: TrackerMap) => void): void {
  const m = readMap(ledger);
  fn(m);
  atomicWrite(ledger.path(MAP), `${JSON.stringify(m, null, 2)}\n`);
}

export const usesTracker = (project: ProjectConfig): boolean => project.tracker.provider !== "local";

/** Makes git ignore the backlog files while they are a working copy, and only then. */
export function markWorkingCopy(ledger: Ledger, project: ProjectConfig): void {
  const p = ledger.path(IGNORE);
  const ours = existsSync(p) && readFileSync(p, "utf8") === IGNORE_TEXT;
  if (usesTracker(project) && !existsSync(p)) atomicWrite(p, IGNORE_TEXT);
  if (!usesTracker(project) && ours) rmSync(p);
}

/** Planning from scratch is about to delete the epic or story files. */
export function startReplanning(ledger: Ledger, project: ProjectConfig): void {
  if (usesTracker(project)) updateMap(ledger, (m) => (m.replanning = true));
}

function trackerStore(ledger: Ledger, project: ProjectConfig, exec: Exec = execCli): GitHubProvider {
  const bin = project.tracker.cli ?? (project.git.provider === "github" ? project.git.cli : undefined);
  return new GitHubProvider(ledger.repo, exec, bin ?? "gh");
}

const FINISHED: Story["status"][] = ["done", "merged", "cancelled"];
/** The code is written and reviewed: an edit to the text would describe something else. */
const SETTLED: Story["status"][] = ["verified", "merging", "conflict"];
/** What an edit may still change once an engineer has started. */
const STARTED_FIELDS = ["title", "description", "acceptance_criteria", "estimate"] as const;
const equal = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

function importedStatus(i: Issue): Story["status"] {
  const label = i.labels.find((l) => l.startsWith("status:"))?.slice("status:".length);
  const status = STORY_STATUSES.find((s) => s === label);
  if (status === "cancelled") return "cancelled";
  if (status === "done" || status === "merged") return "done";
  if (!i.open) return i.notPlanned ? "cancelled" : "done";
  // Work in progress lives in a worktree and sessions that are not here: the story starts again.
  return status && status !== "draft" ? "ready" : "draft";
}

export function issueLabels(s: Story): string[] {
  return [TRACKER_LABEL, `status:${s.status}`, ...(s.epic ? [s.epic] : [])];
}

function milestoneBody(sp: Sprint): string {
  const lines = [
    `Sprint ${sp.id} planned by Mozart: ${sp.stories.length} stories, ${sp.points} points.`,
    sp.carried_over.length ? `Carried over from the previous sprint: ${sp.carried_over.join(", ")}.` : "",
    sp.started_at ? `Started ${sp.started_at.slice(0, 10)}.` : "",
    sp.finished_at ? `Finished ${sp.finished_at.slice(0, 10)}.` : "",
    "",
    "Written by Mozart. Changes made here are not read back.",
  ];
  return `${lines.filter((l, i, a) => l || (i > 0 && a[i - 1])).join("\n")}\n`;
}

/** The latest of `sprints` that lists the story. */
export function latestSprintOf(sprints: Sprint[], storyId: string): Sprint | undefined {
  return sprints.findLast((sp) => sp.stories.includes(storyId));
}

export interface IssueTrackerOptions {
  save: (s: Story) => void;
  log: (line: string) => void;
  /** The sprint a story is in now (the latest that lists it): the same object syncSprint is given. */
  sprintOf: (storyId: string) => Sprint | undefined;
  saveSprint: (sp: Sprint) => void;
}

/**
 * Updates queued with `sync` and `syncSprint` run one at a time, after the transition that caused them;
 * a failure is logged without stopping the sprint.
 */
export class IssueTracker {
  private queue: Promise<void> = Promise.resolve();
  private readonly ledger: Ledger;
  private readonly o: IssueTrackerOptions;
  private readonly store: GitHubProvider;
  private readonly project: ProjectConfig;
  private readonly team: Team;
  private warned = new Set<string>();

  constructor(
    ledger: Ledger,
    project: ProjectConfig,
    team: Team,
    o: IssueTrackerOptions,
    store = trackerStore(ledger, project),
  ) {
    this.ledger = ledger;
    this.o = o;
    this.store = store;
    this.project = project;
    this.team = team;
  }

  // ---- reading ----

  /** Reads every issue into the working copy. Returns warnings; throws if GitHub cannot be read. */
  async pull(): Promise<string[]> {
    const warnings: string[] = [];
    markWorkingCopy(this.ledger, this.project);
    const map = readMap(this.ledger);
    const known = new Set([
      ...Object.values(map.items).map((e) => e.number),
      ...this.readable().flatMap((s) => (s.issue ? [s.issue.number] : [])),
    ]);
    const byId = new Map<string, Issue>();
    for (const i of await this.store.listIssues(TRACKER_LABEL)) {
      const id = parseTitle(i.title)?.id;
      if (!id) {
        if (i.open)
          warnings.push(
            `issue #${i.number} is labelled ${TRACKER_LABEL} but its title has no story id ("S-012: ..."): ignored`,
          );
        continue;
      }
      // Issue text goes into agents' prompts, so a stranger's issue does not count.
      if (!known.has(i.number) && !i.trusted) {
        warnings.push(`issue #${i.number} (${id}) was opened by someone without write access: ignored`);
        continue;
      }
      const other = byId.get(id);
      const mine = map.items[id]?.number ?? this.safeStory(id)?.issue?.number;
      if (other && i.number !== mine) {
        if (i.open) warnings.push(`issue #${i.number} repeats ${id} (#${other.number}): ignored`);
        continue;
      }
      byId.set(id, i);
    }

    for (const [id, e] of Object.entries(map.items)) if (!byId.has(id)) await this.missing(id, e, warnings);

    const ids = [...byId.keys()].sort(byNaturalId);
    for (const id of ids.filter((x) => x.startsWith("E-"))) this.pullEpic(id, byId.get(id)!, map, warnings);
    const imported: string[] = [];
    for (const id of ids.filter((x) => x.startsWith("S-")))
      if (await this.pullStory(id, byId.get(id)!, map, warnings)) imported.push(id);
    this.dropInvalid(imported, warnings);
    this.ledger.appendEvent("tracker.pulled", { data: { issues: byId.size, imported } });
    return warnings;
  }

  /** An issue Mozart knows that the list did not have: deleted, or without its label. */
  private async missing(id: string, e: Entry, warnings: string[]): Promise<void> {
    let found = true;
    try {
      await this.store.getIssue(e.number);
    } catch (err) {
      if (!/HTTP (404|410)|not found/i.test((err as Error).message)) throw err;
      found = false;
    }
    if (found) {
      warnings.push(
        `issue #${e.number} (${id}) has lost its ${TRACKER_LABEL} label or its id: edits to it are not read`,
      );
      return;
    }
    warnings.push(`issue #${e.number} (${id}) was deleted: Mozart opens a new one if ${id} is still planned`);
    updateMap(this.ledger, (m) => delete m.items[id]);
    const s = this.safeStory(id);
    if (s) this.ledger.writeStory({ ...s, issue: undefined });
  }

  private pullEpic(id: string, i: Issue, map: TrackerMap, warnings: string[]): void {
    const path = this.ledger.path(`${LAYOUT.epics}/${id}.yaml`);
    const old = map.items[id];
    const file = existsSync(path);
    if (!file && old && map.replanning) return;
    const entry: Entry = { ...old, number: i.number, url: i.url };
    const p = parseEpicIssue(i.title, i.body);
    const cur = file ? this.safeEpic(id) : undefined;
    if (!p.value) warnings.push(`issue #${i.number} (${id}): ${p.error}: its text was not read`);
    else {
      const h = epicHash(p.value);
      // An unreadable file is a planner's draft that validation reports: leave it.
      if (!file || (cur && old?.base !== h)) {
        this.ledger.writeText(`${LAYOUT.epics}/${id}.yaml`, stringify(p.value, { lineWidth: 0 }));
        entry.base = h;
      }
    }
    updateMap(this.ledger, (m) => (m.items[id] = entry));
  }

  /** True if the story was new here. */
  private async pullStory(id: string, i: Issue, map: TrackerMap, warnings: string[]): Promise<boolean> {
    const old = map.items[id];
    if (!existsSync(this.ledger.storyPath(id))) {
      if (old && map.replanning) return false;
      const p = parseStoryIssue(i.title, i.body);
      if (!p.value) {
        warnings.push(`issue #${i.number} (${id}): ${p.error}: ignored`);
        return false;
      }
      const s = StorySchema.parse({ ...p.value, status: importedStatus(i) });
      const base = storyHash(s);
      if (s.status !== "draft") normalizeStory(s, this.project, this.team);
      // What the issue shows now, so publishing knows whether its label or state must change.
      const shown = i.labels.includes(`status:${s.status}`) && i.open !== TERMINAL.includes(s.status);
      s.issue = { number: i.number, url: i.url, status: shown ? s.status : "" };
      this.ledger.writeStory(s);
      updateMap(this.ledger, (m) => (m.items[id] = { number: i.number, url: i.url, base }));
      return true;
    }
    const s = this.safeStory(id);
    if (!s) {
      // A draft the Scrum Master left invalid: only remember its issue.
      updateMap(this.ledger, (m) => (m.items[id] = { ...old, number: i.number, url: i.url }));
      return false;
    }
    const took = this.take(s, i);
    warnings.push(...took.warnings);
    if (took.changed) this.ledger.writeStory(s);
    if (i.open || TERMINAL.includes(s.status)) return false;
    if (s.status !== "ready" && s.status !== "draft") {
      warnings.push(
        `issue #${i.number} is closed, but ${id} is ${s.status}: \`mozart cancel ${id}\` stops it`,
      );
      return false;
    }
    try {
      warnings.push(
        `issue #${i.number} was closed on GitHub: ${await cancelStory(this.ledger, this.project, id)}`,
      );
    } catch (e) {
      warnings.push(`issue #${i.number} was closed on GitHub, but ${(e as Error).message}`);
    }
    return false;
  }

  /** Takes the issue's text into `s` (not saved) if it was edited since they last agreed. */
  private take(s: Story, i: Issue): { changed: boolean; warnings: string[] } {
    const warnings: string[] = [];
    const old = readMap(this.ledger).items[s.id];
    const set = (base: string | undefined) =>
      updateMap(this.ledger, (m) => (m.items[s.id] = { number: i.number, url: i.url, base }));
    const where = `issue #${i.number} (${s.id})`;
    if (old?.number !== i.number) set(undefined);
    const base = old?.number === i.number ? old.base : undefined;
    const p = parseStoryIssue(i.title, i.body);
    if (!p.value) {
      // Without a base it is an issue the older one-way mirror wrote: publishing rewrites it.
      if (base) warnings.push(`${where}: ${p.error}: ${s.id} keeps its last readable text`);
      return { changed: false, warnings };
    }
    const theirs = storyHash(p.value);
    if (theirs === base) return { changed: false, warnings };
    const ours = storyHash(s);
    if (theirs === ours) {
      set(theirs);
      return { changed: false, warnings };
    }
    if (FINISHED.includes(s.status)) return { changed: false, warnings };
    if (SETTLED.includes(s.status)) {
      warnings.push(`${where} was edited, but ${s.id} is ${s.status}: the edit was not taken`);
      return { changed: false, warnings };
    }
    const started = !["draft", "ready"].includes(s.status) || !!s.session || !!s.worktree;
    const text: StoryText = storyText(p.value as Story);
    const next = structuredClone(s);
    Object.assign(next, started ? Object.fromEntries(STARTED_FIELDS.map((k) => [k, text[k]])) : text);
    const branch = s.branch;
    if (next.status !== "draft") warnings.push(...normalizeStory(next, this.project, this.team));
    if (started) next.branch = branch; // the worktree and the PR are on it
    const errors = this.newErrors(next);
    if (errors.length) {
      warnings.push(`${where} was edited, but the edit was not taken: ${errors.join("; ")}`);
      return { changed: false, warnings };
    }
    if (started) {
      const ignored = ISSUE_FIELDS.filter(
        (k) => !(STARTED_FIELDS as readonly string[]).includes(k) && !equal(text[k], s[k]),
      );
      if (ignored.length)
        warnings.push(`${where}: ${s.id} has started, so its ${ignored.join(", ")} did not change`);
      next.notes.push({
        at: new Date().toISOString(),
        kind: "change",
        text: [
          `The human edited this story's issue (#${i.number}) after work on it started. It now reads:`,
          `${next.title}\n\n${next.description.trim()}`,
          `Acceptance criteria:\n${next.acceptance_criteria.map((a) => `- ${a}`).join("\n")}`,
          "Make the work meet the new version.",
        ].join("\n\n"),
        delivered: false,
      });
    }
    if (base && ours !== base)
      warnings.push(`${where} was edited while Mozart changed ${s.id} too: the issue's text was kept`);
    Object.assign(s, next);
    set(theirs);
    this.ledger.appendEvent("story.edited", { story: s.id, data: { issue: i.number } });
    return { changed: true, warnings };
  }

  /** Backlog errors that `s` would add to the ones there are. */
  private newErrors(s: Story): string[] {
    const before = new Set(checkBacklog(this.ledger, this.project, this.team).errors);
    const dir = mkdtempSync(join(tmpdir(), "mozart-issue-"));
    try {
      atomicWrite(join(dir, `${s.id}.yaml`), stringify(s, { lineWidth: 0 }));
      const after = checkBacklog(this.ledger, this.project, this.team, { dir, rel: "backlog/stories" });
      return after.errors.filter((e) => !before.has(e)).map((e) => e.replace(/^backlog\/stories\/\S+: /, ""));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A new issue that breaks the backlog (an unknown epic, say) stays out until it is fixed. */
  private dropInvalid(imported: string[], warnings: string[]): void {
    let left = imported;
    while (left.length) {
      const { errors } = checkBacklog(this.ledger, this.project, this.team);
      const bad = left.filter((id) => errors.some((e) => new RegExp(`\\b${id}\\b`).test(e)));
      if (!bad.length) return;
      for (const id of bad) {
        const e = readMap(this.ledger).items[id];
        const why = errors.filter((x) => new RegExp(`\\b${id}\\b`).test(x)).join("; ");
        warnings.push(`issue #${e?.number} (${id}) was not taken into the backlog: ${why}`);
        rmSync(this.ledger.storyPath(id), { force: true });
        updateMap(this.ledger, (m) => delete m.items[id]);
      }
      left = left.filter((id) => !bad.includes(id));
    }
  }

  /**
   * Before an engineer starts on `s`: its issue as it is now. Changes `s` in place. If GitHub cannot be
   * reached the last text stands, with a warning. Returns "closed" if the human closed the issue.
   */
  async refresh(s: Story): Promise<"open" | "closed"> {
    const n = readMap(this.ledger).items[s.id]?.number;
    if (!n) return "open"; // not published yet: sync does that
    let i: Issue;
    try {
      i = await this.store.getIssue(n);
    } catch (e) {
      const msg = (e as Error).message;
      this.ledger.appendEvent("tracker.error", { story: s.id, data: { error: msg.slice(0, 500) } });
      this.o.log(`${s.id}: could not read issue #${n} (${msg}): going on with the text read last.`);
      return "open";
    }
    const took = this.take(s, i);
    for (const w of took.warnings) if (!this.warned.has(w)) this.o.log(`warning: ${w}`);
    for (const w of took.warnings) this.warned.add(w);
    if (took.changed) {
      this.o.save(s);
      this.o.log(`${s.id}: took the edit made to issue #${n}.`);
    }
    if (!i.open && s.status !== "ready" && !this.warned.has(`closed ${s.id}`)) {
      this.o.log(
        `warning: issue #${n} is closed, but ${s.id} is ${s.status}: \`mozart cancel ${s.id}\` stops it`,
      );
      this.warned.add(`closed ${s.id}`);
    }
    return i.open ? "open" : "closed";
  }

  // ---- writing ----

  /** Queues an update for `s` if its issue is missing, shows something else or is in another milestone. */
  sync(s: Story): void {
    if (this.current(s)) return;
    this.enqueue(() => this.write(s), s.id);
  }

  flush(): Promise<void> {
    return this.queue;
  }

  private enqueue(fn: () => Promise<void>, story: string | undefined): void {
    this.queue = this.queue.then(fn).catch((e: unknown) => this.error(story, e));
  }

  private get milestones(): boolean {
    return this.project.tracker.milestones;
  }

  /** The sprint whose milestone `s`'s issue belongs in, if milestones are on. */
  private sprintFor(s: Story): Sprint | undefined {
    return this.milestones ? this.o.sprintOf(s.id) : undefined;
  }

  private current(s: Story): boolean {
    const e = readMap(this.ledger).items[s.id];
    return (
      !!e &&
      s.issue?.number === e.number &&
      s.issue.status === s.status &&
      s.issue.sprint === this.sprintFor(s)?.id &&
      e.base === storyHash(s)
    );
  }

  private async write(s: Story): Promise<void> {
    if (this.current(s)) return;
    const status = s.status;
    const sprint = this.sprintFor(s);
    if (sprint && !sprint.milestone) await this.writeMilestone(sprint);
    const known = readMap(this.ledger).items;
    const e = known[s.id];
    const base = storyHash(s);
    const closed = TERMINAL.includes(status);
    const notPlanned = status === "cancelled";
    const rest = {
      labels: issueLabels(s),
      milestone: sprint?.milestone ? sprint.id : undefined,
      // Dropped from its sprint, back to the backlog.
      noMilestone: this.milestones && !sprint && !!s.issue?.sprint,
    };
    const text = { title: issueTitle(s), body: storyIssueBody(s, refs(s, known)) };
    let ref: { number: number; url: string };
    if (!e) {
      const made = await withBodyFile(text.body, (bodyFile) =>
        this.store.createIssue({ title: text.title, bodyFile, ...rest }),
      );
      ref = made;
      // Remembered before anything else can fail, so a retry does not open a second issue.
      updateMap(this.ledger, (m) => (m.items[s.id] = { ...made, base }));
      this.ledger.appendEvent("issue.created", { story: s.id, data: { number: made.number, url: made.url } });
      if (closed) await this.store.editIssue(made.number, { closed, notPlanned });
    } else {
      ref = e;
      // The text is written only when Mozart changed it, so a status update never undoes an edit.
      if (e.base === base) await this.store.editIssue(e.number, { ...rest, closed, notPlanned });
      else {
        if (e.base) await this.warnOverwrite(s.id, e);
        await withBodyFile(text.body, (bodyFile) =>
          this.store.editIssue(e.number, { title: text.title, bodyFile, ...rest, closed, notPlanned }),
        );
        updateMap(this.ledger, (m) => (m.items[s.id] = { number: e.number, url: e.url, base }));
      }
    }
    s.issue = { number: ref.number, url: ref.url, status, sprint: sprint?.id };
    this.o.save(s);
  }

  /** Someone edited the issue while Mozart was changing the same story: say so (GitHub keeps both). */
  private async warnOverwrite(id: string, e: Entry): Promise<void> {
    const i = await this.store.getIssue(e.number);
    const p = parseStoryIssue(i.title, i.body);
    if (p.value && storyHash(p.value) === e.base) return;
    this.o.log(
      `warning: issue #${e.number} (${id}) was edited on GitHub while Mozart changed ${id}: Mozart's text replaces it (the issue's edit history has the other)`,
    );
  }

  private async writeEpic(epic: Epic): Promise<void> {
    const e = readMap(this.ledger).items[epic.id];
    const base = epicHash(epic);
    const stories = this.readable().filter((s) => s.epic === epic.id);
    const closed = stories.length > 0 && stories.every((s) => TERMINAL.includes(s.status));
    if (e && e.base === base && !!e.closed === closed) return;
    const labels = [TRACKER_LABEL, "epic"];
    const entry: Entry = await withBodyFile(epicIssueBody(epic), async (bodyFile) => {
      const text = { title: issueTitle(epic), bodyFile, labels };
      if (!e) return { ...(await this.store.createIssue(text)), base };
      await this.store.editIssue(e.number, e.base === base ? { closed } : { ...text, closed });
      return { ...e, base, closed };
    });
    updateMap(this.ledger, (m) => (m.items[epic.id] = entry));
    if (!e) {
      this.ledger.appendEvent("issue.created", {
        data: { epic: epic.id, number: entry.number, url: entry.url },
      });
      if (closed) await this.writeEpic(epic);
    }
  }

  private async writeMilestone(sp: Sprint): Promise<void> {
    const closed = sp.status === "done";
    const state = closed ? "closed" : "open";
    if (sp.milestone?.state === state) return;
    await withBodyFile(milestoneBody(sp), async (bodyFile) => {
      const input = { title: sp.id, bodyFile, closed };
      // Found by title when the ledger has no record of it (a crash after creating it, say).
      const m = sp.milestone ?? (await this.store.findMilestone(sp.id));
      if (m) {
        if (m.state !== state) await this.store.updateMilestone(m.number, input);
        sp.milestone = { number: m.number, url: m.url, state };
      } else {
        const created = await this.store.createMilestone(input);
        sp.milestone = { number: created.number, url: created.url, state };
        this.ledger.appendEvent("milestone.created", {
          data: { sprint: sp.id, number: created.number, url: created.url },
        });
      }
    });
    this.o.saveSprint(sp);
  }

  /**
   * Queues the sprint's milestone (created if missing, closed once the sprint is done), and at its end
   * the epics whose stories are all finished.
   */
  syncSprint(sp: Sprint): void {
    if (this.milestones && sp.milestone?.state !== (sp.status === "done" ? "closed" : "open"))
      this.enqueue(() => this.writeMilestone(sp), undefined);
    if (sp.status === "done")
      for (const e of this.ledger.epics()) this.enqueue(() => this.writeEpic(e), undefined);
  }

  /** Writes everything that differs. Throws at the first failure: what is left goes next time. */
  async publish(sprints: Sprint[]): Promise<void> {
    markWorkingCopy(this.ledger, this.project);
    for (const e of this.ledger.epics()) await this.writeEpic(e);
    if (this.milestones)
      for (const sp of sprints) if (sp.milestone || sp === sprints.at(-1)) await this.writeMilestone(sp);
    // Read one by one: each write takes a while, and the engine may start meanwhile.
    for (const id of this.ledger.storyIds()) await this.write(this.ledger.readStory(id));
    const map = readMap(this.ledger);
    if (!map.replanning) return;
    const files = new Set([...this.ledger.storyIds(), ...this.ledger.epics().map((e) => e.id)]);
    for (const [id, e] of Object.entries(map.items)) {
      if (files.has(id)) continue;
      await this.store.editIssue(e.number, { closed: true, notPlanned: true });
      updateMap(this.ledger, (m) => delete m.items[id]);
    }
    updateMap(this.ledger, (m) => delete m.replanning);
  }

  private error(story: string | undefined, e: unknown): void {
    const msg = (e as Error).message;
    this.ledger.appendEvent("tracker.error", { story, data: { error: msg.slice(0, 500) } });
    if (!this.warned.has("write"))
      this.o.log(`Updating the GitHub issues failed (${msg}); the sprint goes on, and Mozart tries again.`);
    this.warned.add("write");
  }

  // ---- files ----

  private safeStory(id: string): Story | undefined {
    try {
      return this.ledger.readStory(id);
    } catch {
      return undefined;
    }
  }

  private safeEpic(id: string): Epic | undefined {
    try {
      const text = readFileSync(this.ledger.path(`${LAYOUT.epics}/${id}.yaml`), "utf8");
      return EpicSchema.safeParse(parse(text)).data;
    } catch {
      return undefined;
    }
  }

  private readable(): Story[] {
    return this.ledger.storyIds().flatMap((id) => this.safeStory(id) ?? []);
  }
}

/** Links to the epic's and the dependencies' issues, so GitHub shows the relations. */
function refs(s: Story, known: Record<string, Entry>): string {
  const epic = s.epic && known[s.epic];
  const deps = s.depends_on.flatMap((d) => (known[d] ? [`#${known[d].number}`] : []));
  return [epic ? `Part of #${epic.number}.` : "", deps.length ? `Depends on ${deps.join(", ")}.` : ""]
    .filter(Boolean)
    .join(" ");
}

type Log = (line: string) => void;

function trackerFor(ledger: Ledger, project: ProjectConfig, team: Team, log: Log, sprints: Sprint[] = []) {
  return new IssueTracker(ledger, project, team, {
    // Only the issue: the story may have moved on while GitHub answered.
    save: (s) => ledger.writeStory({ ...ledger.readStory(s.id), issue: s.issue }),
    log,
    sprintOf: (id) => latestSprintOf(sprints, id),
    saveSprint: (sp) => ledger.writeSprint(sp),
  });
}

/** Reads the epics and stories from the tracker (nothing to do for a local one). Throws if it cannot. */
export async function pullBacklog(
  ledger: Ledger,
  project: ProjectConfig,
  team: Team,
  log: Log,
): Promise<void> {
  if (!usesTracker(project)) return;
  let warnings: string[];
  try {
    warnings = await trackerFor(ledger, project, team, log).pull();
  } catch (e) {
    throw new Error(`could not read the stories from GitHub: ${(e as Error).message}`, { cause: e });
  }
  for (const w of warnings) log(`warning: ${w}`);
}

/**
 * After planning or a command: writes the stories to the tracker (nothing to do for a local one).
 * Returns false, having said why, if GitHub is not up to date.
 */
export async function publishBacklog(
  ledger: Ledger,
  project: ProjectConfig,
  team: Team,
  log: Log,
): Promise<boolean> {
  if (!usesTracker(project)) return true;
  try {
    const sprints = ledger.sprints();
    await trackerFor(ledger, project, team, log, sprints).publish(sprints);
    return true;
  } catch (e) {
    const msg = (e as Error).message;
    ledger.appendEvent("tracker.error", { data: { error: msg.slice(0, 500) } });
    log(`Not everything is on GitHub yet (${msg}). \`mozart tracker sync\` or the next run finishes it.`);
    return false;
  }
}

/** `mozart tracker check`: gh works here, and what the tracker holds. */
export async function checkTracker(
  ledger: Ledger,
  project: ProjectConfig,
): Promise<{ ok: boolean; lines: string[] }> {
  if (!usesTracker(project))
    return {
      ok: true,
      lines: ["tracker.provider is local: epics and stories are files in .mozart/backlog/."],
    };
  const store = trackerStore(ledger, project);
  const p = await store.probe();
  const lines = [
    `${p.bin}: ${p.installed ? `installed${p.version ? ` (${p.version})` : ""}` : "not installed"}, ${p.authenticated ? "signed in" : "not signed in"}`,
    ...p.warnings.map((w) => `warning: ${w}`),
    ...p.problems.map((x) => `problem: ${x}`),
  ];
  if (p.problems.length) return { ok: false, lines };
  try {
    const ids = (await store.listIssues(TRACKER_LABEL)).map((i) => parseTitle(i.title)?.id ?? "");
    const count = (k: string) => ids.filter((x) => x.startsWith(k)).length;
    lines.push(
      `${p.repo}: ${count("E-")} epic(s) and ${count("S-")} stories in issues labelled ${TRACKER_LABEL}`,
    );
  } catch (e) {
    return { ok: false, lines: [...lines, `problem: cannot read the issues: ${(e as Error).message}`] };
  }
  const paths = [`.mozart/${LAYOUT.epics}`, `.mozart/${LAYOUT.stories}`];
  if ((await gitTry(ledger.repo, ["rev-parse", "--git-dir"])).ok) {
    const tracked = (await git(ledger.repo, ["ls-files", "--", ...paths])).trim();
    if (tracked)
      lines.push(
        `note: git still tracks the backlog files from before: \`git rm -r -q --cached ${paths.join(" ")}\` and commit, so the issues are the only copy`,
      );
  }
  return { ok: true, lines };
}
