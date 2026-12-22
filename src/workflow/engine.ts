import { execFileSync } from "node:child_process";
// `mozart run`: the sprint loop (docs/04-workflow.md, "Phase 3 - Execute" to "Phase 5 - Merge").
// Each story's next step follows from its status, so the loop can stop at any point (Ctrl-C, crash,
// budget, nothing left to do) and resume from the ledger.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { allowedCommands } from "../config/project.ts";
import { agentsFor, armMatches, ROLE, type Agent, type Experiment, type Team } from "../config/team.ts";
import { capTail, ContextBroker } from "../context/broker.ts";
import { git, gitTry } from "../git/git.ts";
import {
  conflictedFiles,
  finishConflictResolution,
  mergeStory,
  prepareConflictResolution,
  runShell,
} from "../git/merge.ts";
import { commitAll, createStoryWorktree, removeWorktree, type StoryWorktree } from "../git/worktree.ts";
import { byNaturalId } from "../ledger/ledger.ts";
import type { Sprint, Story, StoryNote } from "../ledger/schemas.ts";
import { createProvider } from "../git/providers/index.ts";
import type { GitProvider } from "../git/providers/types.ts";
import { ciFailedComment, cloudMerge, openPromotePr, type CloudContext } from "./cloud-merge.ts";
import { withBodyFile } from "../git/providers/exec.ts";
import { IssueTracker, latestSprintOf, pullBacklog, usesTracker } from "./tracker.ts";
import { repoMap } from "../memory/repo-map.ts";
import { gateStatus } from "./gates.ts";
import { Mutex } from "./mutex.ts";
import { failureText, runRole, succeeded, type RoleRunResult, type Runtime } from "./runner.ts";
import { needsYou } from "./needs-you.ts";
import { planPostSprint } from "./post-sprint.ts";
import { runRetro } from "./retro.ts";
import type { ChangeTarget } from "./sprint-change.ts";
import { TERMINAL, transition } from "./story-machine.ts";

export interface EngineOptions {
  log?: (line: string) => void;
  /** Base delay before retrying a harness that reported a rate limit. */
  rateLimitBackoffMs?: number;
  /** First pause before a merge that failed on a forge or network error is tried again (doubles). */
  mergeRetryMs?: number;
}

export type EngineStatus = "done" | "needs_you" | "budget" | "stopped" | "not_ready";

export interface EngineSummary {
  status: EngineStatus;
  message: string;
  needsYou: string[];
}

type Action =
  | { kind: "implement"; agent: Agent; assign?: { id: string; arm: string } }
  | { kind: "review"; agent: Agent; role: string }
  | { kind: "triage"; agent: Agent }
  | { kind: "conflict"; agent: Agent }
  | { kind: "merge" };

const now = (): string => new Date().toISOString();
/** A dependency in one of these has its work implemented and tested: stacked mode may build on it. */
const STACKABLE: Story["status"][] = ["in_review", "verified", "merging"];
/** Forge or network failures of one merge in a row that put the story back to `verified`, before it escalates. */
const MERGE_ERROR_RETRIES = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Did a resumed run fail because its session is gone (Claude Code: "No conversation found")? */
export function sessionGone(res: RoleRunResult): boolean {
  const r = res.result;
  return (
    r.outcome === "failed" &&
    /no conversation found|(?:session|thread|conversation)[^\n]{0,40}not found|no (?:session|thread) (?:found|with)/i.test(
      r.reason ?? "",
    )
  );
}

export class Engine {
  private readonly rt: Runtime;
  private readonly team: Team;
  private readonly log: (line: string) => void;
  private readonly broker: ContextBroker;
  private readonly controller = new AbortController();
  private readonly gitLock = new Mutex();
  private readonly backoffMs: number;
  private readonly mergeRetryMs: number;
  /** Forge or network failures of a story's merge in a row, and when it may be tried again. */
  private readonly mergeErrors = new Map<string, number>();
  private readonly mergeRetryAt = new Map<string, number>();

  private stories = new Map<string, Story>();
  private order: string[] = [];
  /** Work in flight, keyed by story id, or `<id>:<role>` for a review (a story's reviews run in parallel). */
  private tasks = new Map<string, Promise<void>>();
  private busy = new Set<string>();
  /** When each agent last started a run: work goes to the agent idle longest, so every agent gets some. */
  private lastStarted = new Map<string, number>();
  private running = new Map<string, number>();
  /** A/B experiments: points and stories assigned to each arm so far (`<experiment>|<arm>`). */
  private armLoad = new Map<string, { points: number; stories: number }>();
  private merging = false;
  private stopping = false;
  private budgetHit = false;
  private pausedUntil = new Map<string, number>();
  private rateLimitHits = new Map<string, number>();
  private storyCost = new Map<string, number>();
  /** The sprint being run (one object, so the issue tracker and the engine write the same record). */
  private sprint: Sprint | undefined;
  private sprintCost = 0;
  /** The forge stories merge through; undefined for a local project. */
  private readonly provider: GitProvider | undefined;
  /** The GitHub issue tracker (tracker.provider); undefined for a local one. */
  private readonly tracker: IssueTracker | undefined;
  /** Sleeping PR polls, woken by checkPrs() or a stop. */
  private wakers = new Set<() => void>();
  /** Stories a sprint change is about: they do not start until it is applied (hold()). */
  private held = new Map<string, number>();
  /** Sprint changes being planned: the sprint does not finish before they are applied. */
  private holds = new Set<Promise<unknown>>();

  constructor(rt: Runtime, team: Team, opts: EngineOptions = {}) {
    this.rt = { ...rt, signal: this.controller.signal };
    this.team = team;
    this.log = opts.log ?? (() => {});
    this.broker = new ContextBroker(rt.ledger, rt.project);
    this.backoffMs = opts.rateLimitBackoffMs ?? 60_000;
    this.mergeRetryMs = opts.mergeRetryMs ?? 30_000;
    this.provider = createProvider(rt.ledger.repo, rt.project);
    const issues = {
      save: (s: Story) => this.save(s),
      log: this.log,
      // A story outside the running sprint (a dependency from an earlier one) keeps its milestone.
      sprintOf: (id: string) =>
        this.sprint?.stories.includes(id) ? this.sprint : latestSprintOf(rt.ledger.sprints(), id),
      saveSprint: (sp: Sprint) => rt.ledger.writeSprint(sp),
    };
    this.tracker = usesTracker(rt.project)
      ? new IssueTracker(rt.ledger, rt.project, team, issues)
      : undefined;
    // Earlier runs count, so a resumed engine keeps spreading work instead of starting over at agent 1.
    for (const r of rt.ledger.runs()) {
      const t = Date.parse(r.started_at);
      if (t > (this.lastStarted.get(r.agent) ?? -1)) this.lastStarted.set(r.agent, t);
    }
    // Earlier assignments count too, across sprints, so the arms stay balanced over the experiment.
    for (const s of rt.ledger.stories())
      if (s.experiment) this.addLoad(s.experiment.id, s.experiment.arm, s.estimate);
  }

  private addLoad(id: string, arm: string, points: number): void {
    const k = `${id}|${arm}`;
    const l = this.armLoad.get(k) ?? { points: 0, stories: 0 };
    this.armLoad.set(k, { points: l.points + points, stories: l.stories + 1 });
  }

  /**
   * The experiment arm a story's implementer must come from, if its role has an open experiment:
   * the story's own arm once assigned, else the arm with the fewest points so far (then the fewest
   * stories, then the first listed). `assign` says the story has no arm yet.
   */
  private armFor(s: Story, role: string): { x: Experiment; arm: string; assign: boolean } | undefined {
    const x = this.team.experiments.find((e) => e.role === role);
    if (!x) return undefined;
    if (s.experiment)
      return s.experiment.id === x.id ? { x, arm: s.experiment.arm, assign: false } : undefined;
    const load = (arm: string) => this.armLoad.get(`${x.id}|${arm}`) ?? { points: 0, stories: 0 };
    const assigned = x.arms.reduce((n, arm) => n + load(arm).stories, 0);
    if (x.until !== undefined && assigned >= x.until) return undefined; // closed
    const arm = [...x.arms].sort(
      (a, b) => load(a).points - load(b).points || load(a).stories - load(b).stories,
    )[0]!;
    return { x, arm, assign: true };
  }

  /** Polls waiting PRs now instead of at their next interval (the human approved one, say). */
  checkPrs(): void {
    for (const w of [...this.wakers]) w();
  }

  private sleepOrWake(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.wakers.delete(done);
        this.controller.signal.removeEventListener("abort", done);
        resolve();
      };
      const t = setTimeout(done, ms);
      this.wakers.add(done);
      this.controller.signal.addEventListener("abort", done, { once: true });
    });
  }

  private cloudContext(): CloudContext {
    return {
      ledger: this.ledger,
      project: this.project,
      provider: this.provider!,
      gitLock: this.gitLock,
      log: this.log,
      save: (s) => this.save(s),
      stopping: () => this.stopping,
      sleep: (ms) => this.sleepOrWake(ms),
    };
  }

  private get ledger() {
    return this.rt.ledger;
  }
  private get project() {
    return this.rt.project;
  }
  private get integration() {
    return this.project.git.integration_branch;
  }

  /** Graceful stop: cancels running agents; their stories go back to where they were. */
  private poke: () => void = () => {};

  /**
   * Re-reads stories a human command changed (answer, retry, cancel, allow) while the engine runs,
   * and schedules again. Stories with a task in flight are left alone (commands refuse those).
   */
  refresh(ids: string[]): void {
    for (const id of ids) {
      if (!this.stories.has(id) || this.storyBusy(id)) continue;
      const s = this.ledger.readStory(id);
      this.stories.set(id, s);
      this.tracker?.sync(s);
    }
    this.poke();
  }

  /**
   * While a sprint change is being planned (until `until` settles): the stories it names do not
   * start, and the sprint does not finish, so the change has a sprint to go into.
   */
  hold(ids: string[], until: Promise<unknown>): void {
    for (const id of ids) this.held.set(id, (this.held.get(id) ?? 0) + 1);
    const p = until.then(
      () => undefined,
      () => undefined,
    );
    this.holds.add(p);
    void p.then(() => {
      this.holds.delete(p);
      for (const id of ids) {
        const n = (this.held.get(id) ?? 1) - 1;
        if (n > 0) this.held.set(id, n);
        else this.held.delete(id);
      }
      this.poke();
    });
  }

  /**
   * The engine's stories, for a sprint change made while it runs (src/workflow/sprint-change.ts).
   * Undefined until the sprint is loaded.
   */
  changeTarget(): ChangeTarget | undefined {
    const sprint = this.sprint;
    if (!sprint) return undefined;
    // Stories outside the sprint, read once, so a change edits one object per story.
    const outside = new Map<string, Story | undefined>();
    const read = (id: string) => {
      if (!outside.has(id)) outside.set(id, this.safeRead(id));
      return outside.get(id);
    };
    return {
      sprint: () => sprint,
      story: (id) => this.stories.get(id) ?? read(id),
      busy: (id) => this.storyBusy(id),
      save: (s) => {
        this.save(s);
        this.tracker?.sync(s);
      },
      setStatus: (s, to, reason) => this.to(s, to, reason),
      refresh: () => this.refreshIssues(),
      added: (list) => {
        for (const s of list) {
          this.stories.set(s.id, s);
          if (!this.order.includes(s.id)) this.order.push(s.id);
          this.tracker?.sync(s);
        }
        this.tracker?.syncSprint(sprint);
        this.poke();
      },
      removed: (ids) => {
        for (const id of ids) {
          const s = this.stories.get(id);
          if (s) this.tracker?.sync(s); // out of the sprint's milestone
          this.stories.delete(id);
        }
        this.order = this.order.filter((id) => !ids.includes(id));
        this.poke();
      },
      saveSprint: (sp) => this.ledger.writeSprint(sp),
      publishes: true,
    };
  }

  /** Reads the issues of the stories no agent is working on (before a sprint change, or when asked). */
  async refreshIssues(): Promise<void> {
    if (!this.tracker) return;
    for (const s of this.all())
      if (["ready", "changes_requested"].includes(s.status) && !this.storyBusy(s.id))
        await this.refreshIssue(s);
  }

  /** The story's text as its issue has it now. False if the human closed the issue: it is cancelled. */
  private async refreshIssue(s: Story): Promise<boolean> {
    if (!this.tracker) return true;
    const state = await this.tracker.refresh(s);
    if (state === "open" || s.status !== "ready") return true;
    this.to(s, "cancelled", "its issue was closed on GitHub");
    return false;
  }

  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.log("Stopping: cancelling running agents...");
    this.controller.abort();
  }

  async run(): Promise<EngineSummary> {
    const gates = gateStatus(this.ledger, this.project);
    const sprint = this.ledger.currentSprint();
    if (!sprint) return this.summary("not_ready", "There is no sprint plan: run `mozart plan`.");
    if (sprint.status === "done")
      return this.summary(
        "not_ready",
        `${sprint.id} is done: plan the next sprint (\`mozart plan --next\`).`,
      );
    if (sprint.status === "planned" && gates.designApprovalRequired && !gates.designApproved)
      return this.summary("not_ready", "The design needs approval: `mozart approve design` (G2).");
    if (!gates.sprintApproved)
      return this.summary("not_ready", "The sprint is not approved: `mozart approve sprint` (G3).");

    await pullBacklog(this.ledger, this.project, this.team, this.log);
    this.sprint = sprint;
    this.load(sprint.stories, sprint.waves);
    await this.recover();
    if (sprint.status === "planned") {
      sprint.status = "started";
      sprint.started_at = now();
      this.ledger.writeSprint(sprint);
      this.ledger.appendEvent("sprint.started", { data: { sprint: sprint.id } });
    }
    this.ledger.appendEvent("engine.started", { data: { pid: process.pid } });
    await this.refreshRepoMap();
    this.tracker?.syncSprint(sprint);
    for (const s of this.stories.values()) this.tracker?.sync(s);

    await this.drain();
    let done = this.allFinished();
    if (done && !this.stopping && this.addPostSprint(sprint)) {
      await this.drain();
      done = this.allFinished();
    }
    if (done && !this.stopping && this.project.workflow.retro) {
      this.log(`Sprint ${sprint.id} is done: the Scrum Master is running the retro...`);
      const r = await runRetro(this.rt, this.team, sprint);
      this.log(
        r.ok
          ? `Retro: ${r.accepted} learning(s) accepted, ${r.rejected} rejected${r.report ? `; see ${r.report}` : ""}.`
          : `The retro failed (${r.error}); learnings stay pending.`,
      );
    }
    await this.tracker?.flush();
    if (done && !this.stopping && this.provider && this.project.git.promote_pr) {
      try {
        const promote = await openPromotePr(this.cloudContext(), sprint, this.sprintCost);
        if (promote) {
          sprint.promote = promote;
          this.log(
            `Opened ${promote.url} to promote ${sprint.id} to ${this.project.git.main_branch}: merge it on the forge.`,
          );
        }
      } catch (e) {
        this.log(`Could not open the promote PR: ${(e as Error).message}`);
        this.ledger.appendEvent("engine.error", { data: { error: `promote PR: ${(e as Error).message}` } });
      }
    }
    if (done) {
      sprint.status = "done";
      sprint.finished_at = now();
      this.ledger.writeSprint(sprint);
      this.ledger.appendEvent("sprint.done", { data: { sprint: sprint.id } });
      this.tracker?.syncSprint(sprint);
      await this.tracker?.flush();
    }
    this.ledger.appendEvent("engine.stopped", { data: { stopping: this.stopping, budget: this.budgetHit } });
    if (this.stopping) return this.summary("stopped", "Stopped. Run `mozart run` to continue.");
    if (done) return this.summary("done", `Sprint ${sprint.id} is done.`);
    if (this.budgetHit)
      return this.summary("budget", "The sprint budget is used up (budget.per_sprint_usd).");
    return this.summary("needs_you", "Nothing more can run without you.");
  }

  /** Schedules work until nothing more can run (all finished, waiting on the human, budget, stop). */
  private async drain(): Promise<void> {
    for (;;) {
      if (!this.stopping && !this.budgetHit) this.schedule();
      if (this.tasks.size === 0) {
        if (this.holds.size && !this.stopping) {
          this.log("Waiting for the sprint change...");
          await Promise.race([
            ...this.holds,
            new Promise((r) => this.controller.signal.addEventListener("abort", r)),
          ]);
          continue;
        }
        const wait = this.nextWake();
        if (wait !== undefined && !this.stopping) {
          this.log(`Waiting ${Math.ceil(wait / 1000)}s before retrying (rate limit or merge error)...`);
          await Promise.race([
            sleep(wait),
            new Promise((r) => this.controller.signal.addEventListener("abort", r)),
          ]);
          continue;
        }
        break;
      }
      await Promise.race([...this.tasks.values(), new Promise<void>((r) => (this.poke = r))]);
    }
  }

  private allFinished(): boolean {
    return this.all().every((s) => TERMINAL.includes(s.status));
  }

  /**
   * Once per sprint, when its stories are finished: turns workflow.post_sprint into stories of the
   * sprint (src/workflow/post-sprint.ts). True if it added any.
   */
  private addPostSprint(sprint: Sprint): boolean {
    if (sprint.post_sprint || !this.project.workflow.post_sprint.length) return false;
    const plan = planPostSprint(this.ledger, this.project, this.team, sprint, this.all());
    for (const w of plan.warnings) this.log(`Post-sprint: ${w}`);
    const ids = plan.stories.map((s) => s.id);
    sprint.post_sprint = ids;
    if (ids.length) {
      for (const s of plan.stories) {
        this.ledger.writeStory(s);
        this.stories.set(s.id, s);
        this.order.push(s.id);
        this.tracker?.sync(s);
      }
      sprint.stories.push(...ids);
      sprint.waves.push(ids);
      sprint.points += plan.stories.reduce((n, s) => n + s.estimate, 0);
    }
    this.ledger.writeSprint(sprint);
    this.ledger.appendEvent("sprint.post_sprint", {
      data: { sprint: sprint.id, stories: ids, warnings: plan.warnings },
    });
    if (ids.length)
      this.log(
        `Sprint ${sprint.id}'s stories are finished: post-sprint task(s) ${plan.stories.map((s) => `${s.id} (${s.title}, ${s.roles[0]})`).join(", ")}.`,
      );
    return ids.length > 0;
  }

  // ---- state ----

  private load(ids: string[], waves: string[][]): void {
    const wave = new Map<string, number>();
    waves.forEach((w, i) => w.forEach((id) => wave.set(id, i)));
    for (const id of ids) this.stories.set(id, this.ledger.readStory(id));
    this.order = [...ids].sort((a, b) => (wave.get(a) ?? 99) - (wave.get(b) ?? 99) || byNaturalId(a, b));
    const sprintStart = this.ledger.currentSprint()?.started_at ?? "";
    for (const r of this.ledger.runs()) {
      const c = r.usage?.costUsd ?? 0;
      if (r.story) this.storyCost.set(r.story, (this.storyCost.get(r.story) ?? 0) + c);
      if (!sprintStart || r.started_at >= sprintStart) this.sprintCost += c;
    }
  }

  private save(s: Story): void {
    this.ledger.writeStory(s);
  }

  private to(s: Story, status: Story["status"], reason?: string): void {
    transition(this.ledger, s, status, reason);
    this.log(`${s.id} → ${status}${reason ? ` (${reason})` : ""}`);
    this.tracker?.sync(s);
  }

  private note(s: Story, kind: StoryNote["kind"], text: string): void {
    s.notes.push({ at: now(), kind, text, delivered: false });
  }

  /** Puts stories and runs back in a consistent state after a crash. */
  private async recover(): Promise<void> {
    // Audit worktrees (`<id>--<role>`) are scratch copies: a crash can leave them behind.
    const wtDir = join(this.ledger.repo, ".worktrees");
    if (existsSync(wtDir))
      for (const d of readdirSync(wtDir))
        if (/^S-\d+--/.test(d)) await this.removeAuditWorktree(join(wtDir, d));
    for (const r of this.ledger.runs()) {
      if (r.finished_at) continue;
      this.ledger.writeRun({ ...r, finished_at: now(), outcome: "interrupted" });
      this.ledger.appendEvent("run.interrupted", { run: r.id, story: r.story });
    }
    for (const s of this.stories.values()) {
      const active = s.active;
      s.active = undefined;
      if (s.status === "in_progress") {
        const from = [...s.history].reverse().find((h) => h.to === "in_progress")?.from;
        s.attempts.push({
          at: now(),
          run: active?.run ?? "unknown",
          kind: "implement",
          outcome: "interrupted",
        });
        await this.resetWorktree(s);
        this.to(s, from === "changes_requested" ? "changes_requested" : "ready", "interrupted");
      } else if (s.status === "merging") {
        const wt = this.worktreeOf(s);
        if (wt) {
          await gitTry(wt.path, ["rebase", "--abort"]);
          await this.resetWorktree(s);
        }
        this.to(s, "verified", "interrupted merge");
      } else if (active) this.save(s);
    }
  }

  // ---- scheduling ----

  private depsMerged(s: Story): boolean {
    return s.depends_on.every((d) => {
      const dep = this.stories.get(d) ?? this.safeRead(d);
      return dep?.status === "done" || dep?.status === "merged";
    });
  }

  /**
   * Stacked mode: the one unmerged dependency a ready story may start on, once that dependency is
   * implemented with its tests passing (in review or later). Two unmerged dependencies: none, since
   * a branch has one base.
   */
  private stackOn(s: Story): Story | undefined {
    if (this.project.workflow.dependency_policy !== "after_done") return undefined;
    const open = s.depends_on
      .map((d) => this.stories.get(d) ?? this.safeRead(d))
      .filter((dep) => dep?.status !== "done" && dep?.status !== "merged");
    if (open.length !== 1) return undefined;
    const dep = open[0];
    if (!dep || !dep.branch || !STACKABLE.includes(dep.status)) return undefined;
    // The base must already hold the merged dependencies: a dependency branch cut before one of them
    // merged lacks its work (sprint 6: S-047 stacked on S-044 without S-046's endpoint). A squash
    // merge's commit is on integration, so ask whether that commit is in the base's history.
    const merged = s.depends_on
      .map((d) => this.stories.get(d) ?? this.safeRead(d))
      .filter((m) => m && m.id !== dep.id);
    return merged.every((m) => m?.merged_sha && this.contains(dep.branch!, m.merged_sha)) ? dep : undefined;
  }

  private containsCache = new Map<string, boolean>();

  /** Is `sha` in `branch`'s history? Synchronous (scheduling is), cached per branch tip. */
  private contains(branch: string, sha: string): boolean {
    let tip: string;
    try {
      tip = execFileSync("git", ["rev-parse", `refs/heads/${branch}`], {
        cwd: this.ledger.repo,
        stdio: "pipe",
      })
        .toString()
        .trim();
    } catch {
      return false;
    }
    const key = `${sha}|${tip}`;
    let hit = this.containsCache.get(key);
    if (hit === undefined) {
      try {
        execFileSync("git", ["merge-base", "--is-ancestor", sha, tip], {
          cwd: this.ledger.repo,
          stdio: "pipe",
        });
        hit = true;
      } catch {
        hit = false;
      }
      this.containsCache.set(key, hit);
    }
    return hit;
  }

  /** May the story start (or restart)? Its dependencies merged, or stacked mode lets it. */
  private depsReady(s: Story): boolean {
    if (this.depsMerged(s)) return true;
    // Already stacked (a retry, say): its worktree has its base, whatever the dependency does now.
    if (s.stacked_on && this.worktreeOf(s)) return true;
    return !!this.stackOn(s);
  }

  /** What the story's own work is measured against: its stack base while stacked, else integration. */
  private base(s: Story): string {
    return s.stacked_on?.sha ?? this.integration;
  }

  private safeRead(id: string): Story | undefined {
    try {
      return this.ledger.readStory(id);
    } catch {
      return undefined;
    }
  }

  private runningTotal(): number {
    return [...this.running.values()].reduce((a, b) => a + b, 0);
  }

  private freeAgent(role: string, preferHarness?: string, arm?: string): Agent | undefined {
    if (this.runningTotal() >= this.team.maxParallelRuns) return undefined;
    if ((this.running.get(role) ?? 0) >= (this.team.roleLimits[role] ?? 1)) return undefined;
    const t = Date.now();
    const free = agentsFor(this.team, role).filter(
      (a) =>
        !this.busy.has(a.name) &&
        (this.pausedUntil.get(a.harness) ?? 0) <= t &&
        (!arm || armMatches(arm, a.harness, a.model)),
    );
    // Never-used agents first (in team order), then the one idle longest: a fixed order would leave
    // the last agents of a mixed team (say engineer-3 on another harness) without work.
    free.sort((a, b) => (this.lastStarted.get(a.name) ?? -1) - (this.lastStarted.get(b.name) ?? -1));
    return free.find((a) => a.harness === preferHarness) ?? free[0];
  }

  private reviewErrors(s: Story, role: string): number {
    return s.reviews.filter((r) => r.cycle === s.review_cycles && r.role === role && r.verdict === "error")
      .length;
  }

  private pendingReviews(s: Story): string[] {
    const cur = s.reviews.filter((r) => r.cycle === s.review_cycles && r.verdict !== "error");
    return s.needs.filter((role) => !cur.some((r) => r.role === role));
  }

  private nextAction(s: Story): Action | undefined {
    switch (s.status) {
      case "ready":
        if (this.held.has(s.id) || !this.depsReady(s)) return undefined;
      // falls through
      case "changes_requested": {
        const role = s.roles[0] ?? ROLE.engineer;
        // In an experiment the story waits for an agent of its arm rather than skew the comparison.
        const ab = this.armFor(s, role);
        const a = this.freeAgent(role, s.session?.harness, ab?.arm);
        return (
          a && { kind: "implement", agent: a, assign: ab?.assign ? { id: ab.x.id, arm: ab.arm } : undefined }
        );
      }
      case "blocked": {
        if (s.awaiting_human) return undefined;
        const a = this.freeAgent(ROLE.sm);
        return a && { kind: "triage", agent: a };
      }
      case "conflict": {
        const role = s.roles[0] ?? ROLE.engineer;
        const a = this.freeAgent(role, undefined, this.armFor(s, role)?.arm);
        return a && { kind: "conflict", agent: a };
      }
      case "verified":
        // A stacked story merges after its base, so integration gets them in dependency order.
        if ((this.mergeRetryAt.get(s.id) ?? 0) > Date.now()) return undefined;
        return this.merging || !this.depsMerged(s) ? undefined : { kind: "merge" };
      default:
        return undefined;
    }
  }

  private storyBusy(id: string): boolean {
    for (const k of this.tasks.keys()) if (k === id || k.startsWith(`${id}:`)) return true;
    return false;
  }

  private schedule(): void {
    for (const id of this.order) {
      if (this.stopping || this.budgetHit) break;
      const s = this.stories.get(id)!;
      if (s.status === "in_review") {
        for (const action of this.nextReviews(s)) if (this.withinBudget(s)) this.launch(s, action);
        continue;
      }
      if (this.storyBusy(id)) continue;
      const action = this.nextAction(s);
      if (!action) continue;
      if (action.kind !== "merge" && !this.withinBudget(s)) continue;
      this.launch(s, action);
    }
  }

  /**
   * The reviews to start now. Reviewers that change nothing (auditors) run beside the others in their
   * own worktree; reviewers that write (the tester's tests) take the story worktree one at a time.
   */
  private nextReviews(s: Story): Action[] {
    const out: Action[] = [];
    let writer = [...this.tasks.keys()].some((k) => {
      if (!k.startsWith(`${s.id}:`)) return false;
      const role = k.slice(s.id.length + 1);
      return agentsFor(this.team, role).some((a) => a.profile.writePaths.length > 0);
    });
    for (const role of this.pendingReviews(s)) {
      if (this.tasks.has(`${s.id}:${role}`)) continue;
      const a = this.freeAgent(role);
      if (!a) continue;
      const writes = a.profile.writePaths.length > 0;
      if (writes && writer) continue;
      if (writes) writer = true;
      out.push({ kind: "review", agent: a, role });
    }
    return out;
  }

  private launch(s: Story, action: Action): void {
    const key = action.kind === "review" ? `${s.id}:${action.role}` : s.id;
    const agent = action.kind === "merge" ? undefined : action.agent;
    if (action.kind === "implement" && action.assign) {
      // Recorded before anything awaits, so the next story scheduled in this pass sees the new balance.
      s.experiment = action.assign;
      this.addLoad(action.assign.id, action.assign.arm, s.estimate);
      this.ledger.appendEvent("experiment.assigned", {
        story: s.id,
        data: {
          experiment: action.assign.id,
          arm: action.assign.arm,
          agent: action.agent.name,
          points: s.estimate,
        },
      });
      this.save(s);
    }
    if (agent) {
      this.busy.add(agent.name);
      this.lastStarted.set(agent.name, Date.now());
      this.running.set(agent.role, (this.running.get(agent.role) ?? 0) + 1);
    } else this.merging = true;
    const work = (async () => {
      switch (action.kind) {
        case "implement":
          return this.implement(s, action.agent);
        case "review":
          return this.review(s, action.agent, action.role);
        case "triage":
          return this.triage(s, action.agent);
        case "conflict":
          return this.resolveConflict(s, action.agent);
        case "merge":
          return this.merge(s);
      }
    })();
    const task = work
      .catch((e: unknown) => this.crashed(s, e))
      .finally(() => {
        if (agent) {
          this.busy.delete(agent.name);
          this.running.set(agent.role, (this.running.get(agent.role) ?? 1) - 1);
        } else this.merging = false;
        this.tasks.delete(key);
      });
    this.tasks.set(key, task);
  }

  /** An unexpected error in Mozart itself (not an agent failure): escalate the story so others go on. */
  private crashed(s: Story, e: unknown): void {
    const msg = (e as Error).stack ?? String(e);
    this.log(`${s.id}: internal error: ${(e as Error).message}`);
    this.ledger.appendEvent("engine.error", { story: s.id, data: { error: msg.slice(0, 2000) } });
    s.active = undefined;
    this.note(s, "prior_attempt", `Mozart hit an internal error: ${(e as Error).message}`);
    try {
      if (s.status === "in_progress") this.to(s, "failed", "internal error");
      if (s.status === "merging") this.to(s, "escalated", "internal error during merge");
      else if (!TERMINAL.includes(s.status) && s.status !== "escalated")
        this.to(s, "escalated", "internal error");
    } catch {
      this.save(s);
    }
  }

  // ---- budgets and rate limits ----

  private withinBudget(s: Story): boolean {
    const b = this.project.budget;
    if (!b.enforce) return true;
    if (this.sprintCost >= b.per_sprint_usd) {
      if (!this.budgetHit) {
        this.budgetHit = true;
        this.ledger.appendEvent("budget.exceeded", {
          data: { scope: "sprint", spent: this.sprintCost, limit: b.per_sprint_usd },
        });
        this.log(
          `Sprint budget reached ($${this.sprintCost.toFixed(2)} of $${b.per_sprint_usd}): no new runs.`,
        );
      }
      return false;
    }
    const spent = this.storyCost.get(s.id) ?? 0;
    if (spent >= b.per_story_usd) {
      this.ledger.appendEvent("budget.exceeded", {
        story: s.id,
        data: { scope: "story", spent, limit: b.per_story_usd },
      });
      this.to(s, "escalated", `story budget used up ($${spent.toFixed(2)} of $${b.per_story_usd})`);
      return false;
    }
    return true;
  }

  private runBudget(s: Story, kind: string): number | undefined {
    const b = this.project.budget;
    if (!b.enforce) return undefined;
    const left = Math.min(
      b.per_story_usd - (this.storyCost.get(s.id) ?? 0),
      b.per_sprint_usd - this.sprintCost,
    );
    return Math.max(0.01, Math.min(b.per_kind[kind] ?? b.per_run_usd, left));
  }

  private account(s: Story, res: RoleRunResult): void {
    const c = res.usage.costUsd ?? 0;
    this.storyCost.set(s.id, (this.storyCost.get(s.id) ?? 0) + c);
    this.sprintCost += c;
  }

  /** True if the run hit a rate limit (the harness is paused and the story left as it was). */
  private rateLimited(res: RoleRunResult, agent: Agent): boolean {
    if (res.result.outcome !== "rate_limited") {
      this.rateLimitHits.delete(agent.harness);
      return false;
    }
    const n = (this.rateLimitHits.get(agent.harness) ?? 0) + 1;
    this.rateLimitHits.set(agent.harness, n);
    const wait = Math.min(this.backoffMs * 2 ** (n - 1), 15 * 60_000);
    this.pausedUntil.set(agent.harness, Date.now() + wait);
    this.ledger.appendEvent("harness.rate_limited", {
      run: res.record.id,
      data: { harness: agent.harness, wait_ms: wait },
    });
    this.log(`${agent.harness} is rate limited: pausing it for ${Math.round(wait / 1000)}s`);
    return true;
  }

  private nextWake(): number | undefined {
    const t = Date.now();
    const merges = [...this.mergeRetryAt]
      .filter(([id, u]) => u > t && this.stories.get(id)?.status === "verified")
      .map(([, u]) => u - t);
    const waits = [...this.pausedUntil.values()].filter((u) => u > t).map((u) => u - t);
    if (merges.length) return Math.min(...merges, ...waits) + 50;
    if (!waits.length) return undefined;
    // Only worth waiting if some story could use a paused harness.
    const blocked = [...this.stories.values()].some((s) =>
      ["ready", "changes_requested", "in_review", "blocked", "conflict"].includes(s.status),
    );
    return blocked ? Math.min(...waits) + 50 : undefined;
  }

  // ---- worktrees ----

  private worktreeOf(s: Story): StoryWorktree | undefined {
    if (!s.worktree || !s.branch) return undefined;
    const path = join(this.ledger.repo, s.worktree);
    return existsSync(path) ? { story: s, path, branch: s.branch } : undefined;
  }

  private async resetWorktree(s: Story): Promise<void> {
    const wt = this.worktreeOf(s);
    if (!wt) return;
    await gitTry(wt.path, ["reset", "-q", "--hard"]);
    await gitTry(wt.path, ["clean", "-qfd"]);
  }

  /** The story's worktree, created from integration (with setup run) if it has none. */
  private async ensureWorktree(s: Story): Promise<{ wt: StoryWorktree; setupError?: string }> {
    const existing = this.worktreeOf(s);
    if (existing) return { wt: existing };
    const dep = this.depsMerged(s) ? undefined : this.stackOn(s);
    const wt = await this.gitLock.run(async () => {
      const path = join(this.ledger.repo, ".worktrees", s.id);
      if (existsSync(path)) {
        await gitTry(this.ledger.repo, ["worktree", "remove", "--force", path]);
        rmSync(path, { recursive: true, force: true });
        await git(this.ledger.repo, ["worktree", "prune"]);
      }
      let base = this.integration;
      if (dep) {
        base = (await git(this.ledger.repo, ["rev-parse", `refs/heads/${dep.branch!}`])).trim();
        s.stacked_on = { story: dep.id, sha: base };
      } else s.stacked_on = undefined;
      return createStoryWorktree(this.ledger.repo, s, base, { prefix: this.project.git.branch_prefix });
    });
    if (s.stacked_on)
      this.ledger.appendEvent("story.stacked", {
        story: s.id,
        data: { on: s.stacked_on.story, sha: s.stacked_on.sha },
      });
    s.branch = wt.branch;
    s.worktree = relative(this.ledger.repo, wt.path);
    this.save(s);
    return { wt, setupError: await this.setup(wt.path) };
  }

  private async setup(path: string): Promise<string | undefined> {
    const cmd = this.project.commands.setup;
    if (!cmd) return undefined;
    const r = await runShell(path, cmd, this.project.workflow.test_timeout_minutes * 60);
    return r.code === 0 ? undefined : `setup command \`${cmd}\` failed:\n${capTail(r.output, 4000)}`;
  }

  private async runTests(path: string): Promise<string | undefined> {
    const cmd = this.project.commands.test;
    if (!cmd) return undefined;
    const r = await runShell(path, cmd, this.project.workflow.test_timeout_minutes * 60);
    if (r.code === 0) return undefined;
    return `\`${cmd}\` ${r.timedOut ? "timed out" : `exited ${r.code}`}:\n${capTail(r.output, 6000)}`;
  }

  // ---- steps ----

  private all(): Story[] {
    return [...this.stories.values()];
  }

  private cancelledByUser(res: RoleRunResult): boolean {
    return res.result.outcome === "cancelled" && this.stopping;
  }

  private async implement(s: Story, agent: Agent): Promise<void> {
    // Not while a sprint change is planned: it compares the stories' text before and after the SM's run.
    if (!this.holds.size && !(await this.refreshIssue(s))) return;
    const fix = s.status === "changes_requested";
    this.to(s, "in_progress", fix ? `fix by ${agent.name}` : `${agent.name}`);
    s.assignee = agent.name;
    const { wt, setupError } = await this.ensureWorktree(s);
    if (setupError) return this.fail(s, undefined, "setup", setupError);
    if (s.stacked_on && this.depsMerged(s)) {
      // Restarted after its base merged (a retry, a fix): work on integration, with everything merged
      // since, rather than on the old base. On a conflict it stays stacked and merge() deals with it.
      if (!(await this.unstack(s, wt)).length) {
        s.stacked_on = undefined;
        this.save(s);
      }
    }

    const pending = s.notes.filter((n) => !n.delivered);
    let resume =
      s.session && s.session.harness === agent.harness && s.session.cwd === wt.path && pending.length > 0
        ? s.session.id
        : undefined;
    const attempt = () => {
      const prompt = resume ? this.broker.followUp(s, pending) : this.broker.implement(s, this.all());
      return runRole(this.rt, {
        kind: "implement",
        agent,
        cwd: wt.path,
        prompt,
        context: this.broker.context(prompt),
        story: s.id,
        resumeSessionId: resume,
        allowedCommands: allowedCommands(this.project),
        budgetUsd: this.runBudget(s, "implement"),
        onStart: (r) => {
          s.active = { run: r.id, kind: "implement", agent: agent.name };
          this.save(s);
        },
      });
    };
    let res = await attempt();
    if (resume && sessionGone(res)) {
      // The session to resume no longer exists: a container run's home is deleted after it, and a
      // harness may prune old sessions. Start afresh; the full prompt carries every note.
      this.account(s, res);
      this.ledger.appendEvent("story.session_lost", { story: s.id, data: { run: res.record.id } });
      s.session = undefined;
      resume = undefined;
      res = await attempt();
    }
    s.active = undefined;
    this.account(s, res);
    if (this.cancelledByUser(res) || this.rateLimited(res, agent)) {
      await this.resetWorktree(s);
      return this.to(
        s,
        fix ? "changes_requested" : "ready",
        res.result.outcome === "cancelled" ? "interrupted" : "rate limited",
      );
    }
    // Only the notes this run was given: one added meanwhile (a sprint change) waits for the next.
    for (const n of pending) n.delivered = true;
    if (res.result.sessionId) s.session = { harness: agent.harness, id: res.result.sessionId, cwd: wt.path };

    if (!succeeded(res) || res.result.agentResult!.status === "failed")
      return this.fail(s, res, "implement", failureText(res));
    const ar = res.result.agentResult!;
    if (ar.follow_ups.length)
      this.ledger.addFollowUps(
        s.id,
        ar.follow_ups.map((f) => ({ source: agent.name, text: `${f.title}: ${f.reason}` })),
      );
    if (ar.status === "blocked" || ar.status === "needs_input") {
      s.questions = ar.questions.length ? ar.questions : [ar.summary];
      await commitAll(wt.path, `${s.id}: work in progress`);
      if (ar.permission_requests.length) {
        // Only the human can widen permissions: skip triage (Phase 1 exit finding 2).
        s.permission_requests = ar.permission_requests;
        s.awaiting_human = true;
        s.escalation = "permission";
        this.to(s, "blocked", `${agent.name} needs ${ar.permission_requests.join(", ")}`);
        this.ledger.appendEvent("story.needs_human", {
          story: s.id,
          data: { reason: "permission", commands: ar.permission_requests, questions: s.questions },
        });
        return;
      }
      s.awaiting_human = false;
      return this.to(s, "blocked", `${agent.name} asked ${s.questions.length} question(s)`);
    }

    await commitAll(wt.path, `${s.id}: ${s.title}`);
    const ahead = await git(wt.path, ["rev-list", "--count", `${this.base(s)}..HEAD`]);
    if (Number(ahead.trim()) === 0) {
      if (s.post_sprint) return this.finishUnchanged(s, wt, ar.summary);
      return this.fail(s, res, "implement", "the engineer reported done but committed no changes");
    }
    const testError = await this.runTests(wt.path);
    if (testError) {
      this.note(s, "test_failure", testError);
      return this.fail(s, res, "implement", "tests fail");
    }
    s.summary = ar.summary;
    s.files_changed = (await git(wt.path, ["diff", "--name-only", `${this.base(s)}...HEAD`]))
      .split("\n")
      .filter(Boolean);
    // The human changed the story while this run worked on it: straight back, with the change.
    if (s.notes.some((n) => n.kind === "change" && !n.delivered))
      return this.to(s, "changes_requested", "the story changed while it was implemented");
    this.to(s, "in_review", ar.summary.slice(0, 200));
    this.evaluateReviews(s);
  }

  /** A post-sprint task that found nothing to change: done, with nothing to review or merge. */
  private async finishUnchanged(s: Story, wt: StoryWorktree, summary: string): Promise<void> {
    s.summary = summary;
    s.files_changed = [];
    await this.gitLock.run(() => removeWorktree(this.ledger.repo, wt, { deleteBranch: true }));
    s.worktree = undefined;
    this.to(s, "done", `nothing to change: ${summary.slice(0, 160)}`);
  }

  /** A failed attempt: retry while attempts remain, else escalate. */
  private fail(s: Story, res: RoleRunResult | undefined, kind: string, reason: string): void {
    s.active = undefined;
    s.attempts.push({
      at: now(),
      run: res?.record.id ?? "none",
      kind,
      outcome: res?.result.outcome ?? "failed",
      reason: reason.slice(0, 500),
    });
    const summary = res?.result.agentResult?.summary;
    this.note(
      s,
      "prior_attempt",
      `Attempt ${s.attempts.length} failed: ${reason}${summary ? `\nThe engineer's summary: ${summary}` : ""}`,
    );
    const failures = s.attempts.filter((a) => a.kind === kind && a.outcome !== "interrupted").length;
    if (s.status === "in_progress") this.to(s, "failed", reason.split("\n")[0]!.slice(0, 200));
    if (failures > this.project.workflow.max_retries) {
      this.to(s, "escalated", `${failures} failed ${kind} attempt(s)`);
      this.ledger.appendEvent("story.needs_human", {
        story: s.id,
        data: { reason: "escalated", detail: reason.slice(0, 500) },
      });
    } else if (s.status === "failed") this.to(s, "ready", "retry");
    else this.save(s);
  }

  private async review(s: Story, agent: Agent, role: string): Promise<void> {
    const wt = this.worktreeOf(s);
    if (!wt) return this.crashed(s, new Error("story in review has no worktree"));
    const diff = await git(wt.path, ["diff", `${this.base(s)}...HEAD`]);
    const stat = await git(wt.path, ["diff", "--stat", `${this.base(s)}...HEAD`]);
    // An auditor changes nothing, so it reviews a detached copy and the tester keeps the worktree.
    const audit = agent.profile.writePaths.length === 0;
    const auditPath = audit ? await this.auditWorktree(s, wt, role) : undefined;
    try {
      await this.reviewIn(s, agent, role, wt, auditPath ?? wt.path, diff, stat);
    } finally {
      if (auditPath) await this.removeAuditWorktree(auditPath);
    }
  }

  /** `.worktrees/<id>--<role>`, detached at the story's head, with the setup command run. */
  private async auditWorktree(s: Story, wt: StoryWorktree, role: string): Promise<string> {
    const path = join(this.ledger.repo, ".worktrees", `${s.id}--${role.replaceAll("_", "-")}`);
    await this.gitLock.run(async () => {
      if (existsSync(path)) await this.removeAuditWorktree(path);
      const head = (await git(wt.path, ["rev-parse", "HEAD"])).trim();
      await git(this.ledger.repo, ["worktree", "add", "-q", "--detach", path, head]);
    });
    const setupError = await this.setup(path);
    if (setupError) this.log(`${s.id}: setup failed in the ${role} worktree: ${setupError.split("\n")[0]}`);
    return path;
  }

  private async removeAuditWorktree(path: string): Promise<void> {
    await this.gitLock.run(async () => {
      const r = await gitTry(this.ledger.repo, ["worktree", "remove", "--force", path]);
      if (!r.ok && existsSync(path)) rmSync(path, { recursive: true, force: true });
      await gitTry(this.ledger.repo, ["worktree", "prune"]);
    });
  }

  private async reviewIn(
    s: Story,
    agent: Agent,
    role: string,
    wt: StoryWorktree,
    cwd: string,
    diff: string,
    stat: string,
  ): Promise<void> {
    const audit = cwd !== wt.path;
    const res = await runRole(this.rt, {
      kind: "review",
      agent,
      cwd,
      prompt: this.broker.review(s, role, diff, stat),
      story: s.id,
      allowedCommands: allowedCommands(this.project),
      budgetUsd: this.runBudget(s, "review"),
    });
    this.account(s, res);
    if (this.cancelledByUser(res) || this.rateLimited(res, agent)) {
      if (!audit) await this.resetWorktree(s);
      return;
    }
    const committed = !audit && (await commitAll(wt.path, `${s.id}: tests from ${agent.name}`));
    const ar = res.result.agentResult;
    let verdict: "pass" | "fail" | "error" =
      !succeeded(res) || ar!.status === "failed"
        ? "error"
        : (ar!.verdict ?? (ar!.status === "done" ? "pass" : "fail"));
    const findings = [...(ar?.findings ?? [])];
    if (verdict === "error") findings.push(failureText(res));
    if (verdict === "pass" && !audit) {
      const testError = await this.runTests(wt.path);
      if (testError) {
        verdict = "fail";
        findings.push(`Tests fail after the ${role.replaceAll("_", " ")}'s review:\n${testError}`);
      }
    }
    s.reviews.push({
      at: now(),
      cycle: s.review_cycles,
      role,
      agent: agent.name,
      run: res.record.id,
      verdict,
      summary: ar?.summary ?? "",
      findings,
      commit: committed ? (await git(wt.path, ["rev-parse", "HEAD"])).trim() : undefined,
    });
    this.ledger.appendEvent("review.recorded", {
      story: s.id,
      run: res.record.id,
      data: { role, verdict, findings: findings.length },
    });
    this.log(`${s.id}: ${role} ${verdict}${findings.length ? ` (${findings.length} finding(s))` : ""}`);
    this.evaluateReviews(s);
  }

  /** Decides the story once every needed review of the current cycle is in. */
  private evaluateReviews(s: Story): void {
    // Reviews run side by side: one that finishes after another escalated the story changes nothing.
    if (s.status !== "in_review") return this.save(s);
    for (const role of s.needs) {
      if (this.reviewErrors(s, role) >= 2) {
        this.to(s, "escalated", `the ${role} review failed twice`);
        this.ledger.appendEvent("story.needs_human", { story: s.id, data: { reason: "review_error", role } });
        return;
      }
    }
    if (this.pendingReviews(s).length) return this.save(s);
    const cur = s.reviews.filter((r) => r.cycle === s.review_cycles && r.verdict !== "error");
    const failed = cur.filter((r) => r.verdict === "fail");
    // The human changed the story after its engineer finished: back to them before it can merge.
    const change = s.notes.some((n) => n.kind === "change" && !n.delivered);
    if (!failed.length && change) {
      s.review_cycles += 1;
      return this.to(s, "changes_requested", "the story changed after it was implemented");
    }
    if (!failed.length)
      return this.to(s, "verified", s.needs.length ? `${s.needs.join(", ")} passed` : "no reviews needed");
    this.note(
      s,
      "findings",
      failed
        .map(
          (r) =>
            `From the ${r.role.replaceAll("_", " ")} (${r.agent}): ${r.summary}\n${r.findings.map((f) => `- ${f}`).join("\n")}`,
        )
        .join("\n\n"),
    );
    s.review_cycles += 1;
    if (s.review_cycles > this.project.workflow.max_review_cycles) {
      this.to(s, "escalated", `still failing review after ${s.review_cycles} cycle(s)`);
      this.ledger.appendEvent("story.needs_human", { story: s.id, data: { reason: "review_cycles" } });
    } else this.to(s, "changes_requested", `${failed.map((r) => r.role).join(", ")} failed`);
  }

  private async triage(s: Story, agent: Agent): Promise<void> {
    const res = await runRole(this.rt, {
      kind: "triage",
      agent,
      cwd: this.ledger.repo,
      prompt: this.broker.triage(s),
      story: s.id,
      budgetUsd: this.runBudget(s, "triage"),
    });
    this.account(s, res);
    if (this.cancelledByUser(res) || this.rateLimited(res, agent)) return;
    const ar = res.result.agentResult;
    if (succeeded(res) && ar!.status === "done" && ar!.answer?.trim()) {
      this.note(s, "answer", `Q: ${s.questions.join("\nQ: ")}\nA (Scrum Master): ${ar!.answer}`);
      s.questions = [];
      return this.to(s, "ready", "answered by the Scrum Master");
    }
    s.awaiting_human = true;
    s.escalation = ar?.escalate ?? "product";
    if (ar?.questions.length) s.questions = ar.questions;
    this.save(s);
    this.ledger.appendEvent("story.needs_human", {
      story: s.id,
      data: { reason: "question", escalation: s.escalation, questions: s.questions },
    });
    this.log(`${s.id}: needs your answer: ${s.questions.join(" / ")}`);
  }

  private async merge(s: Story): Promise<void> {
    this.to(s, "merging");
    const wt = this.worktreeOf(s);
    if (!wt) throw new Error("verified story has no worktree");
    if (s.stacked_on) {
      const files = await this.unstack(s, wt);
      s.stacked_on = undefined;
      this.save(s);
      if (files.length) return this.conflicted(s, files);
    }
    if (this.provider) return this.mergeThroughForge(s, wt);
    const out = await this.gitLock.run(() =>
      mergeStory(this.ledger.repo, wt, {
        integration: this.integration,
        testCommand: this.project.commands.test || undefined,
        testTimeoutSec: this.project.workflow.test_timeout_minutes * 60,
      }),
    );
    if (out.status === "merged") return this.merged(s, wt, out.sha);
    if (out.status === "conflict") return this.conflicted(s, out.files);
    this.testsFailedOnIntegration(s, out.output);
  }

  /**
   * A stacked story whose base has merged (perhaps squashed): replays only its own commits onto
   * integration. Returns the conflicting files ([] on success, the rebase aborted otherwise).
   */
  private async unstack(s: Story, wt: StoryWorktree): Promise<string[]> {
    const upstream = s.stacked_on!.sha;
    const files = await this.gitLock.run(async () => {
      // Already replayed (an engine stopped before saving): the old base is no longer in the branch.
      if (!(await gitTry(wt.path, ["merge-base", "--is-ancestor", upstream, "HEAD"])).ok) return [];
      const r = await gitTry(wt.path, ["rebase", "-q", "--onto", this.integration, upstream]);
      if (r.ok) return [];
      const conflicted = await conflictedFiles(wt.path);
      await gitTry(wt.path, ["rebase", "--abort"]);
      return conflicted.length ? conflicted : ["(rebase failed)"];
    });
    this.ledger.appendEvent("story.unstacked", {
      story: s.id,
      data: { from: s.stacked_on!.story, ok: !files.length },
    });
    return files;
  }

  private async merged(s: Story, wt: StoryWorktree, sha: string, how?: string): Promise<void> {
    s.merged_sha = sha;
    this.to(s, "merged", how ?? sha.slice(0, 10));
    this.ledger.appendEvent("merge.merged", { story: s.id, data: { sha, pr: s.pr?.number } });
    await this.refreshRepoMap();
    // Findings from passing reviews would otherwise reach no one (Phase 1 exit finding 3).
    const notes = s.reviews
      .filter((r) => r.cycle === s.review_cycles && r.verdict === "pass")
      .flatMap((r) => r.findings.map((text) => ({ source: r.role, text })));
    const added = this.ledger.addFollowUps(s.id, notes);
    if (added.length)
      this.ledger.appendEvent("followup.recorded", { story: s.id, data: { ids: added.map((u) => u.id) } });
    await this.gitLock.run(() =>
      removeWorktree(this.ledger.repo, wt, { deleteBranch: this.project.git.delete_merged_branches }),
    );
    s.worktree = undefined;
    this.to(s, "done");
  }

  /** Rebuilds the cached repo map when the integration branch moved; never fails the sprint. */
  private async refreshRepoMap(): Promise<void> {
    try {
      await repoMap(this.ledger, this.integration);
    } catch (e) {
      this.log(`Could not build the repo map: ${(e as Error).message}`);
    }
  }

  private conflicted(s: Story, files: string[]): void {
    this.note(s, "conflict", `Merging into ${this.integration} conflicted in: ${files.join(", ")}`);
    this.ledger.appendEvent("merge.conflict", { story: s.id, data: { files } });
    this.to(s, "conflict", files.join(", "));
  }

  private async mergeThroughForge(s: Story, wt: StoryWorktree): Promise<void> {
    let out: Awaited<ReturnType<typeof cloudMerge>>;
    try {
      out = await cloudMerge(this.cloudContext(), s, wt);
      this.mergeErrors.delete(s.id);
    } catch (e) {
      return this.forgeError(s, wt, e as Error);
    }
    const pr = s.pr ? `PR #${s.pr.number}` : "the PR";
    switch (out.status) {
      case "merged":
        return this.merged(s, wt, out.sha, `${pr}${out.by === "human" ? ", merged on the forge" : ""}`);
      case "conflict":
        return this.conflicted(s, out.files);
      case "tests_failed":
        return this.testsFailedOnIntegration(s, out.output);
      case "ci_failed": {
        this.note(
          s,
          "test_failure",
          `CI failed on ${pr} (${out.checks.join(", ") || "checks"}), although the tests passed locally. Make the change pass in CI too. The failing checks' log:\n${capTail(out.log, 6000)}`,
        );
        this.ledger.appendEvent("merge.ci_failed", {
          story: s.id,
          data: { number: s.pr?.number, url: s.pr?.url, checks: out.checks },
        });
        const n = s.pr?.ci_failures ?? 1;
        await this.commentCiFailed(s, n, n > this.project.workflow.max_retries);
        if (n > this.project.workflow.max_retries) {
          this.to(s, "escalated", `CI failed ${n} times on ${pr}`);
          this.ledger.appendEvent("story.needs_human", {
            story: s.id,
            data: { reason: "escalated", detail: `CI failed ${n} times on ${pr}` },
          });
          return;
        }
        return this.to(s, "changes_requested", `CI failed on ${pr}`);
      }
      case "changes_requested":
        this.note(
          s,
          "findings",
          `A reviewer requested changes on ${pr}:\n${out.comments.map((c) => `- ${c}`).join("\n") || "- (no comments)"}`,
        );
        this.ledger.appendEvent("pr.changes_requested", { story: s.id, data: { number: s.pr?.number } });
        return this.to(s, "changes_requested", `changes requested on ${pr}`);
      case "escalate":
        this.to(s, "escalated", out.reason);
        this.ledger.appendEvent("story.needs_human", {
          story: s.id,
          data: { reason: "escalated", detail: out.reason },
        });
        return;
      case "interrupted":
        return this.to(s, "verified", `stopped while waiting on ${pr}`);
    }
  }

  /**
   * Marks a red PR on the forge with a comment naming the failing checks and who fixes them. A
   * comment that cannot be posted is logged: it must not change what happens to the story.
   */
  private async commentCiFailed(s: Story, failures: number, escalated: boolean): Promise<void> {
    if (!this.provider || !s.pr) return;
    const body = ciFailedComment({
      story: s,
      checks: s.pr.checks ?? [],
      failures,
      maxFailures: this.project.workflow.max_retries + 1,
      escalated,
    });
    try {
      await withBodyFile(body, (f) => this.provider!.comment(s.pr!.number, f));
      this.ledger.appendEvent("pr.commented", {
        story: s.id,
        data: { number: s.pr.number, reason: "ci_failed", escalated },
      });
    } catch (e) {
      this.log(`${s.id}: could not comment on PR #${s.pr.number}: ${(e as Error).message}`);
    }
  }

  /**
   * A forge CLI or network failure while merging (`gh pr view` timing out, say) says nothing about
   * the story's code: it goes back to `verified` and the merge is tried again after a pause, which
   * finds its PR (merged or not) again. Only repeated failures escalate, and a retry by the human
   * resumes at the merge (`retryStory`).
   */
  private async forgeError(s: Story, wt: StoryWorktree, e: Error): Promise<void> {
    const n = (this.mergeErrors.get(s.id) ?? 0) + 1;
    this.mergeErrors.set(s.id, n);
    this.ledger.appendEvent("merge.error", {
      story: s.id,
      data: { error: e.message.slice(0, 2000), attempt: n },
    });
    this.log(`${s.id}: merge failed: ${e.message}`);
    await this.gitLock.run(async () => {
      await gitTry(wt.path, ["rebase", "--abort"]);
      await this.resetWorktree(s);
    });
    if (n > MERGE_ERROR_RETRIES) {
      this.mergeErrors.delete(s.id);
      const reason = `the merge failed ${n} times: ${e.message.split("\n")[0]!}`;
      this.to(s, "escalated", reason);
      this.ledger.appendEvent("story.needs_human", {
        story: s.id,
        data: { reason: "escalated", detail: reason },
      });
      return;
    }
    const wait = Math.min(this.mergeRetryMs * 2 ** (n - 1), 10 * 60_000);
    this.mergeRetryAt.set(s.id, Date.now() + wait);
    // Other stories' runs may keep the engine busy past the pause: wake it to try the merge then.
    setTimeout(() => this.poke(), wait + 50).unref();
    const why = e.message.split("\n")[0]!.slice(0, 300);
    this.to(s, "verified", `merge failed, trying again in ${Math.ceil(wait / 1000)}s: ${why}`);
  }

  private testsFailedOnIntegration(s: Story, output: string): void {
    this.note(
      s,
      "test_failure",
      `After rebasing onto ${this.integration} (which has newer merged work), the tests fail:\n${capTail(output, 6000)}`,
    );
    this.ledger.appendEvent("merge.tests_failed", { story: s.id });
    this.to(s, "changes_requested", "tests fail on the integration branch");
  }

  private async resolveConflict(s: Story, agent: Agent): Promise<void> {
    const stale = this.worktreeOf(s);
    if (!stale) throw new Error("conflicted story has no worktree");
    const task = await this.gitLock.run(() =>
      prepareConflictResolution(this.ledger.repo, s, stale, this.integration),
    );
    s.worktree = relative(this.ledger.repo, task.worktree.path);
    this.save(s);
    const setupError = await this.setup(task.worktree.path);
    if (setupError) return this.failConflict(s, undefined, setupError);
    const res = await runRole(this.rt, {
      kind: "conflict",
      agent,
      cwd: task.worktree.path,
      prompt: this.broker.conflict(s, task.prompt),
      story: s.id,
      allowedCommands: allowedCommands(this.project),
      budgetUsd: this.runBudget(s, "conflict"),
      onStart: (r) => {
        s.active = { run: r.id, kind: "conflict", agent: agent.name };
        this.save(s);
      },
    });
    s.active = undefined;
    this.account(s, res);
    if (this.cancelledByUser(res) || this.rateLimited(res, agent)) return this.save(s);
    if (!succeeded(res) || res.result.agentResult!.status !== "done")
      return this.failConflict(s, res, failureText(res));
    rmSync(join(task.worktree.path, ".mozart-result.json"), { force: true });
    const remaining = await finishConflictResolution(task.worktree);
    if (remaining.length)
      return this.failConflict(s, res, `conflict markers remain in ${remaining.join(", ")}`);
    s.notes.filter((n) => n.kind === "conflict").forEach((n) => (n.delivered = true));
    this.to(s, "verified", `conflict resolved by ${agent.name}`);
  }

  private failConflict(s: Story, res: RoleRunResult | undefined, reason: string): void {
    s.attempts.push({
      at: now(),
      run: res?.record.id ?? "none",
      kind: "conflict",
      outcome: res?.result.outcome ?? "failed",
      reason,
    });
    const n = s.attempts.filter((a) => a.kind === "conflict").length;
    if (n > this.project.workflow.max_retries) {
      this.to(s, "escalated", `could not resolve the merge conflict (${n} attempts)`);
      this.ledger.appendEvent("story.needs_human", { story: s.id, data: { reason: "conflict" } });
    } else this.save(s);
  }

  // ---- summary ----

  private summary(status: EngineStatus, message: string): EngineSummary {
    return { status, message, needsYou: needsYou(this.all().length ? this.all() : safeStories(this.rt)) };
  }
}

function safeStories(rt: Runtime): Story[] {
  try {
    return rt.ledger.stories();
  } catch {
    return [];
  }
}

export { needsYou } from "./needs-you.ts";
