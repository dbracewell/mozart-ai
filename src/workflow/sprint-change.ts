// Changing the sprint after the Scrum Master planned it (docs/04-workflow.md, "Changing the sprint"):
// the human asks for a story to do more, for another story instead of one, for a follow-up or a
// backlog story now, or for new work, and the SM makes the change. The SM writes the stories it
// changes or adds to a staging folder; Mozart validates the backlog with them, then applies them to
// the authoritative stories: the running engine's when `mozart serve` runs the sprint, else the
// ledger's. A started story is not rewritten: its new text goes to its engineer as a note.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { firstAgent, ROLE, teamRoles, type Team } from "../config/team.ts";
import { ContextBroker } from "../context/broker.ts";
import { byNaturalId, LAYOUT, type Ledger } from "../ledger/ledger.ts";
import { StorySchema, type FollowUp, type Sprint, type Story } from "../ledger/schemas.ts";
import { analyzeGraph } from "../scheduler/waves.ts";
import { checkBacklog, normalizeStory } from "./backlog.ts";
import { pullBacklog } from "./tracker.ts";
import { failureText, runRole, succeeded, type Runtime } from "./runner.ts";
import { canTransition } from "./story-machine.ts";

export class SprintChangeError extends Error {}

export interface SprintChangeRequest {
  /** What the human wants, in their words. */
  request: string;
  /** Stories the request is about (also pulled into the sprint if they are outside it). */
  stories?: string[];
  /** Open follow-ups to do in this sprint. */
  followUps?: string[];
}

/**
 * The stories a change is applied to. The engine's version (src/workflow/engine.ts) holds the stories
 * it is running, so a change never races its writes; `ledgerTarget` is for when nothing runs.
 */
export interface ChangeTarget {
  /** The current sprint, the object to change in place. */
  sprint(): Sprint | undefined;
  story(id: string): Story | undefined;
  /** Has a run in flight: its status must not change under it. */
  busy(id: string): boolean;
  save(s: Story): void;
  setStatus(s: Story, to: Story["status"], reason: string): void;
  /** Stories that joined the sprint (new or from the backlog). */
  added(stories: Story[]): void;
  /** Stories that left the sprint. */
  removed(ids: string[]): void;
  saveSprint(sp: Sprint): void;
  /** The engine: reads its unstarted stories' issues again (tracker.provider github). */
  refresh?(): Promise<void>;
  /** True when the target updates the issue tracker itself (the engine); else the caller runs publishBacklog. */
  readonly publishes: boolean;
}

export function ledgerTarget(ledger: Ledger): ChangeTarget {
  const cache = new Map<string, Story>();
  let sprint: Sprint | undefined;
  return {
    sprint: () => (sprint ??= ledger.currentSprint()),
    story: (id) => {
      let s = cache.get(id);
      if (!s && existsSync(ledger.storyPath(id))) cache.set(id, (s = ledger.readStory(id)));
      return s;
    },
    busy: (id) => !!cache.get(id)?.active,
    save: (s) => ledger.writeStory(s),
    setStatus: (s, to, reason) => {
      const from = s.status;
      s.status = to;
      s.history.push({ at: new Date().toISOString(), from, to, reason });
      ledger.writeStory(s);
      ledger.appendEvent("story.status_changed", { story: s.id, data: { from, to, reason } });
    },
    added: () => {},
    removed: () => {},
    saveSprint: (sp) => ledger.writeSprint(sp),
    publishes: false,
  };
}

export interface SprintChangeResult {
  status: "changed" | "unchanged" | "failed";
  message: string;
  warnings: string[];
  added: string[];
  amended: string[];
  /** Started stories whose engineer gets the change as a note. */
  noted: string[];
  cancelled: string[];
  dropped: string[];
  /** The target that was changed, and whether it updated the issue tracker. */
  published: boolean;
}

const FINISHED: Story["status"][] = ["done", "merged", "cancelled"];
/** Started stories whose text may still change: the change reaches the engineer as a note. */
const IN_FLIGHT: Story["status"][] = [
  "in_progress",
  "in_review",
  "changes_requested",
  "blocked",
  "escalated",
  "failed",
];
/** Fields the SM may change in a ready story. */
const EDITABLE = [
  "title",
  "description",
  "acceptance_criteria",
  "estimate",
  "epic",
  "depends_on",
  "areas",
  "needs",
  "roles",
  "risk",
  "accepted_risks",
  "follow_ups",
] as const;
/** Fields the SM may change in a started story. */
const TEXT = ["title", "description", "acceptance_criteria", "estimate"] as const;

const canon = (x: unknown): string =>
  JSON.stringify(x, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
const same = (a: unknown, b: unknown) => canon(a) === canon(b);
const clip = (t: string, n = 500) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

function result(
  status: SprintChangeResult["status"],
  message: string,
  extra: Partial<SprintChangeResult> = {},
): SprintChangeResult {
  return {
    status,
    message,
    warnings: [],
    added: [],
    amended: [],
    noted: [],
    cancelled: [],
    dropped: [],
    published: false,
    ...extra,
  };
}

/** Checks a request before any agent runs; throws SprintChangeError with what is wrong. */
export function checkChangeRequest(
  ledger: Ledger,
  req: SprintChangeRequest,
): { sprint: Sprint; followUps: FollowUp[] } {
  const sprint = ledger.currentSprint();
  if (!sprint) throw new SprintChangeError("there is no sprint to change: plan one first (`mozart plan`)");
  if (sprint.status === "done")
    throw new SprintChangeError(`${sprint.id} is done: plan the next sprint (\`mozart plan --next\`)`);
  if (!req.request.trim() && !req.followUps?.length)
    throw new SprintChangeError("say what to change, or name a follow-up to do now");
  const ids = new Set(ledger.storyIds());
  const missing = (req.stories ?? []).filter((id) => !ids.has(id));
  if (missing.length) throw new SprintChangeError(`no story ${missing.join(", ")}`);
  const all = new Map(ledger.followUps().map((u) => [u.id, u]));
  const followUps: FollowUp[] = [];
  for (const id of req.followUps ?? []) {
    const u = all.get(id);
    if (!u) throw new SprintChangeError(`no follow-up ${id}`);
    if (u.status !== "open") throw new SprintChangeError(`${id} is ${u.status}, not open`);
    followUps.push(u);
  }
  return { sprint, followUps };
}

/**
 * Runs the Scrum Master on the request and applies its stories. `target` is called when the change
 * is applied (after the SM's runs), so it names whatever holds the stories at that moment.
 */
export async function changeSprint(
  rt: Runtime,
  team: Team,
  req: SprintChangeRequest,
  opts: { target: () => ChangeTarget; log?: (line: string) => void },
): Promise<SprintChangeResult> {
  const { ledger, project } = rt;
  const log = opts.log ?? (() => {});
  try {
    // The issues are the source: change what they say now. A running engine has the stories in memory.
    const t = opts.target();
    if (t.refresh) await t.refresh();
    else await pullBacklog(ledger, project, team, log);
  } catch (e) {
    return result("failed", (e as Error).message);
  }
  let pre: ReturnType<typeof checkChangeRequest>;
  try {
    pre = checkChangeRequest(ledger, req);
  } catch (e) {
    return result("failed", (e as Error).message);
  }
  const request = req.request.trim() || `Do ${req.followUps!.join(", ")} in this sprint.`;
  const named = [...new Set(req.stories ?? [])];

  const changes = ledger.path("backlog/changes");
  const n = existsSync(changes)
    ? Math.max(0, ...readdirSync(changes).map((d) => Number(d.match(/^C-(\d+)$/)?.[1] ?? 0)))
    : 0;
  const rel = `backlog/changes/C-${n + 1}`;
  const stage = ledger.path(rel);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const stageRel = `.mozart/${rel}`;

  try {
    const stories = ledger.stories();
    const nextN = Math.max(0, ...stories.map((s) => Number(s.id.slice(2)))) + 1;
    const nextId = `S-${String(nextN).padStart(3, "0")}`;
    const broker = new ContextBroker(ledger, project);
    const prompt = broker.sprintChange(teamRoles(team), {
      request,
      sprint: pre.sprint,
      stories,
      named,
      followUps: pre.followUps,
      nextId,
      stageDir: stageRel,
    });
    const sm = firstAgent(team, ROLE.sm);
    log(`Scrum Master (${sm.name}, ${sm.harness}) is changing ${pre.sprint.id}...`);
    const warnings: string[] = [];
    // The SM's fields of every story before the run. Only the SM changes these (the engine never
    // does), so a story file whose fields differ afterwards is one the SM wrote in the backlog itself
    // instead of the staging folder: it moves there, and the backlog's story gets its fields back.
    const t0 = opts.target();
    const before = new Map(
      ledger.storyIds().flatMap((id) => {
        const s = t0.story(id);
        return s ? [[id, structuredClone(s)] as const] : [];
      }),
    );
    const salvage = () => {
      const target = opts.target();
      const dir = ledger.path(LAYOUT.stories);
      for (const f of readdirSync(dir).filter((x) => /^S-\d+\.ya?ml$/.test(x))) {
        const id = f.replace(/\.ya?ml$/, "");
        const was = before.get(id);
        let disk: Story | undefined;
        try {
          disk = StorySchema.parse(parse(readFileSync(join(dir, f), "utf8")));
        } catch {
          disk = undefined;
        }
        if (was && disk && same(pick(disk, EDITABLE), pick(was, EDITABLE))) continue;
        // Read before the file moves: the ledger's target reads it from disk.
        let auth: Story | undefined;
        try {
          auth = was && target.story(id);
        } catch {
          auth = was; // the SM broke the file: put back the story as it was
        }
        const staged = join(stage, `${id}.yaml`);
        if (!existsSync(staged) && disk) renameSync(join(dir, f), staged);
        if (auth && was) {
          Object.assign(auth, pick(was, EDITABLE));
          target.save(auth);
        } else rmSync(join(dir, f), { force: true });
        warnings.push(`the Scrum Master wrote ${id} in the backlog instead of the staging folder: moved it`);
      }
    };
    let res = await runRole(rt, {
      kind: "backlog",
      agent: sm,
      cwd: ledger.repo,
      prompt,
      context: broker.context(prompt),
    });
    salvage();
    const fail = (message: string) => result("failed", message, { warnings });
    for (let round = 1; ; round++) {
      if (!succeeded(res)) return fail(`Scrum Master run failed: ${failureText(res)}`);
      const ar = res.result.agentResult!;
      if (ar.status !== "done")
        return result("unchanged", [ar.summary, ...ar.questions].join("\n"), { warnings });
      const errors = [
        ...checkBacklog(ledger, project, team, { dir: stage, rel }).errors,
        ...stagedErrors(opts.target(), stage, rel),
      ];
      if (!errors.length) break;
      if (round > project.workflow.max_backlog_repairs || !res.result.sessionId) {
        ledger.appendEvent("backlog.invalid", { data: { final: true, change: rel, errors } });
        return fail(
          `the change is still invalid after ${project.workflow.max_backlog_repairs} repair round(s):\n${errors.map((e) => `- ${e}`).join("\n")}`,
        );
      }
      log(`The change has ${errors.length} problem(s); repair round ${round}...`);
      ledger.appendEvent("backlog.invalid", { data: { round, change: rel, errors } });
      res = await runRole(rt, {
        kind: "backlog",
        agent: sm,
        cwd: ledger.repo,
        prompt: broker.backlogRepair(errors),
        resumeSessionId: res.result.sessionId,
      });
      salvage();
    }
    const staged = readStaged(stage);
    const outside = named.some((id) => !pre.sprint.stories.includes(id));
    if (!staged.length && !outside && !pre.followUps.length)
      return result("unchanged", `The Scrum Master changed nothing: ${res.result.agentResult!.summary}`, {
        warnings,
      });
    const out = apply(rt, team, opts.target(), {
      request,
      staged,
      named,
      followUps: pre.followUps.map((u) => u.id),
      summary: res.result.agentResult!.summary,
    });
    out.warnings.unshift(...warnings);
    return out;
  } finally {
    rmSync(stage, { recursive: true, force: true });
    if (existsSync(ledger.path("backlog/changes")) && !readdirSync(ledger.path("backlog/changes")).length)
      rmSync(ledger.path("backlog/changes"), { recursive: true, force: true });
  }
}

function readStaged(stage: string): Story[] {
  return readdirSync(stage)
    .filter((f) => /\.ya?ml$/.test(f))
    .sort(byNaturalId)
    .map((f) => StorySchema.parse(parse(readFileSync(join(stage, f), "utf8"))));
}

/** Change-specific problems with the staged stories, for the SM to fix. */
function stagedErrors(target: ChangeTarget, stage: string, rel: string): string[] {
  const errors: string[] = [];
  let staged: Story[];
  try {
    staged = readStaged(stage);
  } catch {
    return []; // checkBacklog reports unreadable files
  }
  for (const st of staged) {
    const cur = target.story(st.id);
    const where = `${rel}/${st.id}.yaml`;
    if (!cur) {
      if (st.status !== "draft" && st.status !== "ready")
        errors.push(`${where}: a new story's status must be draft`);
      continue;
    }
    if (FINISHED.includes(cur.status) || ["verified", "merging", "conflict"].includes(cur.status)) {
      if (!same(pick(st, TEXT), pick(cur, TEXT)) || st.status !== cur.status)
        errors.push(`${where}: ${st.id} is ${cur.status} and cannot change: write a new story instead`);
      continue;
    }
    if (st.status === "cancelled" && cur.status !== "ready" && cur.status !== "draft")
      errors.push(`${where}: ${st.id} has started (${cur.status}): only a ready story can be cancelled here`);
  }
  return errors;
}

function pick<K extends keyof Story>(s: Story, keys: readonly K[]): Pick<Story, K> {
  return Object.fromEntries(keys.map((k) => [k, s[k]])) as Pick<Story, K>;
}

function noteText(request: string, st: Story): string {
  return [
    `The human changed this story while it was under way: "${clip(request)}".`,
    `It now reads:\n\n${st.title}\n\n${st.description.trim()}`,
    `Acceptance criteria:\n${st.acceptance_criteria.map((a) => `- ${a}`).join("\n")}`,
    "Make the work meet the new version.",
  ].join("\n\n");
}

/** Applies the staged stories to the target and the sprint. Synchronous, so nothing runs in between. */
function apply(
  rt: Runtime,
  team: Team,
  target: ChangeTarget,
  c: { request: string; staged: Story[]; named: string[]; followUps: string[]; summary: string },
): SprintChangeResult {
  const { ledger, project } = rt;
  const out = result("changed", "", { published: target.publishes });
  const sprint = target.sprint();
  if (!sprint || sprint.status === "done")
    return result(
      "failed",
      "The sprint finished while the Scrum Master was changing it: nothing was applied.",
    );
  const joined: Story[] = [];
  const now = new Date().toISOString();
  for (const st of c.staged) {
    const cur = target.story(st.id);
    if (!cur) {
      const s = StorySchema.parse({ id: st.id, ...pick(st, EDITABLE) });
      if (existsSync(ledger.storyPath(s.id))) {
        out.warnings.push(`${s.id} was created meanwhile: the Scrum Master's ${s.id} was not added`);
        continue;
      }
      out.warnings.push(...normalizeStory(s, project, team));
      ledger.writeStory(s);
      ledger.appendEvent("story.created", { story: s.id, data: { change: true } });
      out.added.push(s.id);
      joined.push(s);
      continue;
    }
    if (st.status === "cancelled") {
      if (cur.status === "cancelled") continue;
      if (
        target.busy(cur.id) ||
        !canTransition(cur.status, "cancelled") ||
        !["draft", "ready"].includes(cur.status)
      ) {
        out.warnings.push(
          `${cur.id} started meanwhile, so it was not cancelled: cancel it yourself if it is no longer needed`,
        );
        continue;
      }
      target.setStatus(cur, "cancelled", `replaced: ${clip(c.summary, 200)}`);
      out.cancelled.push(cur.id);
      continue;
    }
    const busy = target.busy(cur.id);
    if ((cur.status === "ready" || cur.status === "draft") && !busy) {
      if (same(pick(st, EDITABLE), pick(cur, EDITABLE)) && sprint.stories.includes(cur.id)) continue;
      Object.assign(cur, pick(st, EDITABLE));
      out.warnings.push(...normalizeStory(cur, project, team));
      cur.history.push({ at: now, from: cur.status, to: cur.status, reason: "changed by the human" });
      target.save(cur);
      out.amended.push(cur.id);
    } else if (IN_FLIGHT.includes(cur.status) || cur.status === "ready") {
      const changed = TEXT.filter((k) => !same(st[k], cur[k]));
      const ignored = EDITABLE.filter(
        (k) => !(TEXT as readonly string[]).includes(k) && !same(st[k], cur[k]),
      );
      if (ignored.length)
        out.warnings.push(`${cur.id} has started: its ${ignored.join(", ")} did not change`);
      if (!changed.length) continue;
      Object.assign(cur, pick(st, TEXT));
      cur.notes.push({ at: now, kind: "change", text: noteText(c.request, cur), delivered: false });
      target.save(cur);
      out.noted.push(cur.id);
    } else {
      out.warnings.push(`${cur.id} is ${cur.status} now: the change to it was not applied`);
      continue;
    }
    if (!sprint.stories.includes(cur.id) && !FINISHED.includes(cur.status)) joined.push(cur);
  }
  const joining = (id: string) => joined.some((s) => s.id === id);
  for (const id of c.named) {
    const s = target.story(id);
    if (s && !sprint.stories.includes(id) && !FINISHED.includes(s.status) && !joining(id)) joined.push(s);
  }
  // A story joins with its unfinished dependencies from outside the sprint.
  for (let i = 0; i < joined.length; i++)
    for (const d of joined[i]!.depends_on) {
      const dep = target.story(d);
      if (dep && !FINISHED.includes(dep.status) && !sprint.stories.includes(d) && !joining(d)) {
        joined.push(dep);
        out.warnings.push(`${d} joins the sprint too: ${joined[i]!.id} depends on it`);
      }
    }
  sprint.stories.push(...joined.map((s) => s.id));
  sprint.stories.sort(byNaturalId);
  rewave(target, sprint);
  target.saveSprint(sprint);
  target.added(joined);

  // Follow-ups: the ones asked for and the ones the new or changed stories took.
  const open = new Set(
    ledger
      .followUps()
      .filter((u) => u.status === "open")
      .map((u) => u.id),
  );
  const took = new Set(
    [...out.added, ...out.amended, ...out.noted].flatMap((id) => target.story(id)?.follow_ups ?? []),
  );
  const planned = [...open].filter((id) => took.has(id) || c.followUps.includes(id));
  if (planned.length) ledger.setFollowUpStatus(planned, "planned");

  const pulled = joined.map((s) => s.id).filter((id) => !out.added.includes(id));
  record(ledger, sprint, { request: c.request, ...out, pulled, follow_ups: planned });
  if (project.workflow.sprint_points && sprint.points > project.workflow.sprint_points)
    out.warnings.push(
      `${sprint.id} now has ${sprint.points} points, over workflow.sprint_points (${project.workflow.sprint_points})`,
    );
  const parts = [
    out.added.length ? `added ${out.added.join(", ")}` : "",
    pulled.length ? `pulled in ${pulled.join(", ")}` : "",
    out.amended.length ? `changed ${out.amended.join(", ")}` : "",
    out.noted.length
      ? `sent the change to the engineer${out.noted.length > 1 ? "s" : ""} of ${out.noted.join(", ")}`
      : "",
    out.cancelled.length ? `cancelled ${out.cancelled.join(", ")}` : "",
  ].filter(Boolean);
  if (!parts.length) return { ...out, status: "unchanged", message: `Nothing changed: ${c.summary}` };
  out.message = `${sprint.id}: ${parts.join("; ")}.\n${c.summary}${
    sprint.status === "planned" ? "\nReview the plan, then approve the sprint again (G3)." : ""
  }`;
  return out;
}

/** Waves and points for the sprint's stories, after a change. */
function rewave(target: ChangeTarget, sprint: Sprint): void {
  const members = sprint.stories.map((id) => target.story(id)).filter((s): s is Story => !!s);
  const inSprint = new Set(members.map((s) => s.id));
  const g = analyzeGraph(
    members.map((s) => ({
      id: s.id,
      estimate: s.estimate,
      depends_on: s.depends_on.filter((d) => inSprint.has(d)),
    })),
  );
  sprint.waves = g.waves;
  sprint.points = members.filter((s) => s.status !== "cancelled").reduce((n, s) => n + s.estimate, 0);
}

function record(ledger: Ledger, sprint: Sprint, data: Record<string, unknown> & { request: string }): void {
  const { request, added, amended, noted, cancelled, dropped, pulled, follow_ups } = data;
  ledger.appendEvent("sprint.changed", {
    data: {
      sprint: sprint.id,
      request: clip(request),
      added,
      amended,
      noted,
      cancelled,
      dropped,
      pulled,
      follow_ups,
    },
  });
  ledger.appendEvent("human.intervention", { data: { kind: "change", sprint: sprint.id } });
  // Before the sprint starts, a change is a new plan: G3 is asked again.
  if (sprint.status === "planned")
    ledger.appendEvent("plan.ready", {
      data: {
        sprint: sprint.id,
        stories: sprint.stories.length,
        points: sprint.points,
        waves: sprint.waves.length,
        changed: true,
      },
    });
}

/**
 * Takes stories out of the sprint, back to the backlog (no agent). Only stories that have not
 * started, and not one that another story staying in the sprint depends on.
 */
export function dropStories(ledger: Ledger, target: ChangeTarget, ids: string[]): SprintChangeResult {
  const sprint = target.sprint();
  if (!sprint) throw new SprintChangeError("there is no sprint to change");
  if (sprint.status === "done") throw new SprintChangeError(`${sprint.id} is done`);
  const drop = [...new Set(ids)];
  for (const id of drop) {
    const s = target.story(id);
    if (!s) throw new SprintChangeError(`no story ${id}`);
    if (!sprint.stories.includes(id)) throw new SprintChangeError(`${id} is not in ${sprint.id}`);
    if (!["draft", "ready"].includes(s.status) || target.busy(id))
      throw new SprintChangeError(
        `${id} is ${s.status}: only a story that has not started can leave the sprint (cancel it instead)`,
      );
  }
  const staying = sprint.stories.filter((id) => !drop.includes(id));
  const dependents = staying.filter((id) => {
    const s = target.story(id);
    return s && !FINISHED.includes(s.status) && s.depends_on.some((d) => drop.includes(d));
  });
  if (dependents.length)
    throw new SprintChangeError(
      `${dependents.join(", ")} depend${dependents.length > 1 ? "" : "s"} on it: drop ${dependents.length > 1 ? "them" : "it"} too`,
    );
  sprint.stories = staying;
  rewave(target, sprint);
  target.saveSprint(sprint);
  target.removed(drop);
  const out = result("changed", `${sprint.id}: ${drop.join(", ")} back to the backlog.`, {
    dropped: drop,
    published: target.publishes,
  });
  record(ledger, sprint, { request: `drop ${drop.join(", ")}`, ...out, pulled: [], follow_ups: [] });
  if (sprint.status === "planned") out.message += "\nReview the plan, then approve the sprint again (G3).";
  return out;
}
