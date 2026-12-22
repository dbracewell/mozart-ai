// `mozart serve`: one long-running process per project that serves the dashboard and runs the engine
// whenever there is work (docs/02-architecture.md, "Runtime model"). Human actions arrive as HTTP
// commands (from the dashboard, or forwarded by the CLI) and call the same functions as the CLI.
import { LedgerIndex } from "../ledger/index.ts";
import { DOC_KINDS } from "../memory/search.ts";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { CHAT_DIR, PmConversation, type TurnRunner } from "../chat/pm-conversation.ts";
import { firstAgent, ROLE } from "../config/team.ts";
import { Notifier, type NotifierOptions } from "../notify.ts";
import { computeMetrics } from "../report/metrics.ts";
import { facts, writeReport } from "../report/report.ts";
import { runRole, succeeded } from "../workflow/runner.ts";
import type { Team } from "../config/team.ts";
import { LedgerError, type Ledger } from "../ledger/ledger.ts";
import { createProvider } from "../git/providers/index.ts";
import { Engine } from "../workflow/engine.ts";
import { approve, GateError, type GateName } from "../workflow/gates.ts";
import {
  allowStory,
  answerStory,
  cancelStory,
  HumanCommandError,
  markDone,
  retryStory,
} from "../workflow/human.ts";
import { planProject } from "../workflow/planning.ts";
import {
  changeSprint,
  checkChangeRequest,
  dropStories,
  ledgerTarget,
  SprintChangeError,
  type ChangeTarget,
  type SprintChangeResult,
} from "../workflow/sprint-change.ts";
import { publishBacklog, pullBacklog, usesTracker } from "../workflow/tracker.ts";
import type { Runtime } from "../workflow/runner.ts";
import {
  buildState,
  listDocs,
  readDoc,
  recentActivity,
  runDetail,
  storyDetail,
  type EngineState,
  type ServeStatus,
} from "./state.ts";
import { indexHtml, staticFile } from "./static.ts";
import { StreamHub } from "./stream.ts";

export interface ServeOptions {
  port?: number;
  /** Watch a ledger another process (e.g. `mozart run`) is driving: no engine, no commands. */
  readOnly?: boolean;
  /** Run the engine loop (default true; tests may turn it off). */
  engine?: boolean;
  log?: (line: string) => void;
  pollMs?: number;
  /** Notifier overrides (tests). */
  notifier?: Partial<NotifierOptions>;
}

export class CommandError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

type Handler = (body: Record<string, unknown>) => Promise<string> | string;

const str = (v: unknown, name: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new CommandError(`${name} is required`);
  return v.trim();
};
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : [];

export class Serve {
  readonly rt: Runtime;
  readonly team: Team;
  readonly token = randomBytes(16).toString("hex");
  readonly hub: StreamHub;
  readonly notifier: Notifier;
  readonly chat: PmConversation;
  private readonly opts: ServeOptions;
  private readonly log: (line: string) => void;
  private server: Server | undefined;
  private engine: Engine | undefined;
  private paused = false;
  private closing = false;
  private planning = false;
  private changing = false;
  private reporting = false;
  private planFailure?: { message: string; run?: string; next: boolean };
  /** A command changed something since the engine last started. */
  private dirty = false;
  private loopDone: Promise<void> | undefined;
  private wakeUp: () => void = () => {};
  private state: EngineState = "idle";
  private message: string | undefined;
  port = 0;

  constructor(rt: Runtime, team: Team, opts: ServeOptions = {}) {
    this.rt = rt;
    this.team = team;
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    this.hub = new StreamHub(rt.ledger);
    this.hub.follow(join(rt.ledger.repo, CHAT_DIR, "pm.jsonl"), "chat");
    this.notifier = new Notifier(rt.ledger, rt.project, {
      url: undefined,
      log: (l) => this.log(l),
      ...opts.notifier,
    });
    this.hub.onEvent = (ev) => void this.notifier.event(ev);
    this.chat = new PmConversation(rt.ledger.repo, this.pmTurnRunner(), {
      facts: () => facts(rt.ledger, computeMetrics(rt.ledger)),
    });
    if (opts.readOnly) this.state = "read_only";
  }

  get ledger(): Ledger {
    return this.rt.ledger;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/`;
  }

  status(): ServeStatus {
    return {
      mode: this.opts.readOnly ? "read_only" : "serve",
      engine: this.state,
      message: this.message,
      planning: this.planning,
      changing: this.changing,
      reporting: this.reporting,
      planFailure: this.planFailure,
      chatBusy: this.chat?.isBusy ?? false,
    };
  }

  private setState(state: EngineState, message?: string): void {
    this.state = state;
    if (message !== undefined) this.message = message;
    this.hub.sendServe(this.status());
  }

  async start(): Promise<string> {
    if (!this.opts.readOnly) {
      const owner = this.ledger.lockOwner();
      if (owner && owner.pid !== process.pid)
        throw new LedgerError(
          `another mozart (${owner.command}, pid ${owner.pid}) holds this project: stop it, or use \`mozart serve --read-only\` to watch it`,
        );
    }
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(this.opts.port ?? 0, "127.0.0.1", () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    this.notifier.url = this.url;
    if (!this.opts.readOnly) this.ledger.acquireLock("serve", { port: this.port, token: this.token });
    this.hub.start(this.opts.pollMs);
    if (!this.opts.readOnly && this.opts.engine !== false) this.loopDone = this.loop();
    return this.url;
  }

  /** Stops the engine (running agents are cancelled and their stories put back), then the server. */
  async close(): Promise<void> {
    this.closing = true;
    this.engine?.stop();
    this.wakeUp();
    await this.loopDone;
    this.hub.stop();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server?.closeAllConnections();
    if (!this.opts.readOnly) this.ledger.releaseLock();
  }

  /** Waits for a reason to run the engine again: a command, a resume, or closing. */
  private wake(): Promise<void> {
    return new Promise((r) => (this.wakeUp = r));
  }

  private async loop(): Promise<void> {
    while (!this.closing) {
      if (this.paused || this.planning) {
        await this.wake();
        continue;
      }
      this.dirty = false;
      const engine = new Engine(this.rt, this.team, { log: (l) => this.log(l) });
      this.engine = engine;
      this.setState("running");
      let message: string;
      try {
        const res = await engine.run();
        // "Not ready" messages name CLI commands; the dashboard's next step says the same in its words.
        message = res.status === "not_ready" ? "" : res.message;
      } catch (e) {
        message = `The engine stopped on an error: ${(e as Error).message}`;
        this.log(message);
      }
      this.engine = undefined;
      if (this.closing) break;
      if (this.dirty && !this.paused) continue; // a command arrived while the engine was finishing
      const waiting = this.wake();
      this.setState(this.paused ? "paused" : "idle", message);
      await waiting;
    }
  }

  /** After a human command: let a running engine pick it up now, or start it. */
  private changed(stories: string[] = []): void {
    this.dirty = true;
    if (this.engine) this.engine.refresh(stories);
    else this.wakeUp();
  }

  /** The stories a sprint change applies to: the running engine's, else the ledger's. */
  private changeTarget(): ChangeTarget {
    return this.engine?.changeTarget() ?? ledgerTarget(this.ledger);
  }

  private guard<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof SprintChangeError) throw new CommandError(e.message, 409);
      throw e;
    }
  }

  private changeMessage(res: SprintChangeResult): string {
    const head =
      res.status === "failed"
        ? `Changing the sprint failed: ${res.message}`
        : res.status === "unchanged"
          ? `The sprint did not change: ${res.message}`
          : res.message;
    return [head, ...res.warnings.map((w) => `warning: ${w}`)].join("\n");
  }

  /** PM turns from the dashboard run through runRole: recorded, enforced and costed like any run. */
  private pmTurnRunner(): TurnRunner {
    return async (prompt, session) => {
      const agent = firstAgent(this.team, ROLE.pm);
      const out = await runRole(this.rt, {
        kind: "pm",
        agent,
        cwd: this.ledger.repo,
        prompt,
        resumeSessionId: session,
      });
      const r = out.result;
      return {
        ok: succeeded(out),
        finalText: r.finalText,
        agentResult: r.agentResult,
        error: out.record.reason ?? (r.outcome !== "completed" ? r.outcome : undefined),
        sessionId: r.sessionId,
        usage: out.usage,
        violations: r.violations ?? [],
        run: out.record.id,
        budgetStopped: r.outcome === "budget_exceeded",
      };
    };
  }

  /** Runs a PM turn in the background; its messages reach the dashboard over the stream. */
  private chatTurn(text: string | undefined, o: { wrapUp?: boolean } = {}): string {
    if (this.chat.isBusy) throw new CommandError("the PM is still answering", 409);
    void this.chat.send(text, o).then(
      (t) => {
        if (t.status === "drafted")
          this.ledger.appendEvent("features.drafted", { data: { source: "dashboard" } });
        if (t.status === "changed") this.ledger.appendEvent("features.changed", { data: { files: t.files } });
        this.hub.sendServe(this.status());
      },
      (e: unknown) => this.log(`PM chat failed: ${(e as Error).message}`),
    );
    this.hub.sendServe(this.status());
    return "The PM is thinking...";
  }

  /** Writes the backlog to the issue tracker (nothing to do for a local one). */
  private publish(): Promise<boolean> {
    return publishBacklog(this.ledger, this.rt.project, this.team, (l) => this.log(l));
  }

  // ---- commands ----

  readonly commands: Record<string, Handler> = {
    approve: (b) => {
      const gate = str(b.gate, "gate");
      if (!["features", "design", "sprint"].includes(gate)) throw new CommandError(`unknown gate ${gate}`);
      const msg = approve(this.ledger, this.rt.project, gate as GateName);
      this.changed();
      // serve runs the sprint itself
      return msg.replace(/Next: `mozart run`\.?/, "The team starts now.");
    },
    answer: (b) => {
      const id = str(b.story, "story");
      const msg = answerStory(this.ledger, id, str(b.answer, "answer"));
      this.changed([id]);
      return msg;
    },
    allow: (b) => {
      const id = str(b.story, "story");
      const msg = allowStory(this.ledger, this.rt.project, id, strs(b.commands));
      this.changed([id]);
      return msg;
    },
    retry: async (b) => {
      const id = str(b.story, "story");
      const msg = await retryStory(this.ledger, id, typeof b.note === "string" ? b.note : undefined);
      this.changed([id]);
      return msg;
    },
    cancel: async (b) => {
      const id = str(b.story, "story");
      const msg = await cancelStory(this.ledger, this.rt.project, id);
      this.changed([id]);
      return msg;
    },
    done: (b) => {
      const id = str(b.story, "story");
      const msg = markDone(this.ledger, id, typeof b.note === "string" ? b.note : undefined);
      this.changed([id]);
      return msg;
    },
    "tracker-sync": async () => {
      if (!usesTracker(this.rt.project)) throw new CommandError("tracker.provider is local", 409);
      if (this.planning || this.changing)
        throw new CommandError("the backlog is being planned or changed: sync when that is done", 409);
      if (this.engine) {
        await this.engine.refreshIssues();
        this.changed();
        return "Read the issues of the stories that are waiting to start.";
      }
      const lines: string[] = [];
      // Like planning: the engine stays stopped while the files change under it.
      this.planning = true;
      let ok: boolean;
      try {
        await pullBacklog(this.ledger, this.rt.project, this.team, (l) => lines.push(l));
        ok = await publishBacklog(this.ledger, this.rt.project, this.team, (l) => lines.push(l));
      } finally {
        this.planning = false;
        this.wakeUp();
      }
      return [...lines, ok ? "The issues and Mozart agree." : ""].filter(Boolean).join("\n");
    },
    "check-prs": () => {
      if (!this.engine) throw new CommandError("the sprint is not running", 409);
      this.engine.checkPrs();
      return "Checking the PRs now.";
    },
    "check-promote": async () => {
      const sprint = this.ledger.currentSprint();
      const provider = createProvider(this.ledger.repo, this.rt.project);
      if (!sprint?.promote || !provider) throw new CommandError("there is no promote PR to check", 409);
      const cr = await provider.getChangeRequest(sprint.promote.number);
      sprint.promote = { ...sprint.promote, state: cr.state };
      this.ledger.writeSprint(sprint);
      this.ledger.appendEvent("promote.checked", { data: { sprint: sprint.id, state: cr.state } });
      this.changed();
      return cr.state === "merged"
        ? `PR #${cr.number} is merged: ${sprint.id} is on ${this.rt.project.git.main_branch}.`
        : `PR #${cr.number} is still ${cr.state}.`;
    },
    pause: () => {
      this.paused = true;
      if (this.engine) {
        this.setState("stopping");
        this.engine.stop();
        return "Pausing: running agents are cancelled and their stories go back to where they were.";
      }
      this.setState("paused");
      return "Paused.";
    },
    resume: () => {
      this.paused = false;
      this.wakeUp();
      return "Resumed.";
    },
    plan: (b) => {
      if (this.engine) throw new CommandError("the sprint is running: pause it before planning", 409);
      if (this.planning) throw new CommandError("planning is already running", 409);
      if (this.changing) throw new CommandError("the sprint is being changed", 409);
      this.planning = true;
      this.planFailure = undefined;
      this.setState("planning", "Planning...");
      const firstRun = this.ledger.runs().length;
      const failed = (message: string) => {
        // The run that stopped planning, so the dashboard can link to what the agent said.
        const run = this.ledger
          .runs()
          .slice(firstRun)
          .findLast((r) => r.kind === "design" || r.kind === "backlog");
        this.planFailure = { message, run: run?.id, next: b.next === true };
        return `Planning failed: ${message}`;
      };
      void planProject(this.rt, this.team, { next: b.next === true, log: (l) => this.log(l) })
        .then(async (res) => {
          if (res.status !== "failed") await this.publish();
          return res;
        })
        .then(
          (res) =>
            [
              res.status === "failed" ? failed(res.message) : res.message,
              ...res.warnings.map((w) => `warning: ${w}`),
            ].join("\n"),
          (e: unknown) => failed((e as Error).message),
        )
        .then((message) => {
          this.planning = false;
          this.setState(this.paused ? "paused" : "idle", message);
          // The failure stays in Needs you; a gate that planning opened shows there too.
          this.changed();
          this.wakeUp();
        });
      return "Planning started: the Tech Manager and Scrum Master are at work (see the dashboard).";
    },
    change: (b) => {
      if (this.planning || this.changing)
        throw new CommandError(
          this.changing ? "the sprint is already being changed" : "planning is running",
          409,
        );
      const request = typeof b.request === "string" ? b.request.trim() : "";
      const stories = strs(b.stories);
      const followUps = strs(b.followUps);
      const drop = strs(b.drop);
      const lines: string[] = [];
      if (drop.length) {
        const res = this.guard(() => dropStories(this.ledger, this.changeTarget(), drop));
        lines.push(this.changeMessage(res));
        if (!res.published) void this.publish();
        this.changed();
      }
      if (!request && !followUps.length) {
        if (!drop.length) throw new CommandError("say what to change, or name a follow-up to do now");
        return lines.join("\n");
      }
      const req = { request, stories, followUps };
      this.guard(() => checkChangeRequest(this.ledger, req));
      this.changing = true;
      // With the engine stopped, keep it stopped until the change is applied (as for planning).
      const idle = !this.engine;
      if (idle) this.planning = true;
      this.setState(idle ? "planning" : this.state, "The Scrum Master is changing the sprint...");
      const work = changeSprint(this.rt, this.team, req, {
        target: () => this.changeTarget(),
        log: (l) => this.log(l),
      });
      this.engine?.hold(stories, work);
      void work
        .then(async (res) => {
          if (res.status === "changed" && !res.published) await this.publish();
          return this.changeMessage(res);
        })
        .catch((e: unknown) => `Changing the sprint failed: ${(e as Error).message}`)
        .then((message) => {
          this.changing = false;
          if (idle) this.planning = false;
          this.setState(this.engine ? this.state : this.paused ? "paused" : "idle", message);
          this.changed();
          this.wakeUp();
        });
      return [...lines, "The Scrum Master is changing the sprint (see the dashboard)."].join("\n");
    },
    report: () => {
      if (this.engine) throw new CommandError("the sprint is running: the report waits until it stops", 409);
      if (this.reporting) throw new CommandError("the PM is already writing a report", 409);
      this.reporting = true;
      this.setState(this.state, "The PM is writing the status report...");
      void writeReport(this.rt, this.team)
        .then(
          (res) =>
            [res.warning ? `warning: ${res.warning}` : "", `Wrote ${res.path}.`].filter(Boolean).join("\n"),
          (e: unknown) => `The report failed: ${(e as Error).message}`,
        )
        .then((message) => {
          this.reporting = false;
          // Not this.changed(): nothing for the engine to do, and its loop would replace the message.
          this.setState(this.state, message);
        });
      return "The PM is writing the status report (it appears under Docs).";
    },
    learnings: (b) => {
      const acc = strs(b.accept);
      const rej = strs(b.reject);
      if (acc.length) this.ledger.setLearningStatus(acc, "accepted", { reason: "accepted by the human" });
      if (rej.length) this.ledger.setLearningStatus(rej, "rejected", { reason: "rejected by the human" });
      return `Accepted ${acc.length}, rejected ${rej.length}.`;
    },
    "prompt-notes": (b) => {
      const text = (b.text && typeof b.text === "object" ? b.text : {}) as Record<string, unknown>;
      const pending = new Set(
        this.ledger
          .promptNotes()
          .filter((n) => n.status === "pending")
          .map((n) => n.id),
      );
      const approved = new Set(
        this.ledger
          .promptNotes()
          .filter((n) => n.status === "approved")
          .map((n) => n.id),
      );
      const acc = strs(b.approve).filter((id) => pending.has(id));
      const rej = strs(b.reject).filter((id) => pending.has(id));
      const ret = strs(b.retire).filter((id) => approved.has(id));
      for (const id of acc) {
        const t = typeof text[id] === "string" ? (text[id] as string) : undefined;
        this.ledger.setPromptNoteStatus([id], "approved", { text: t });
        this.ledger.appendEvent("prompt_note.approved", { data: { id, edited: !!t } });
      }
      if (rej.length) {
        this.ledger.setPromptNoteStatus(rej, "rejected", { note: "rejected by the human" });
        this.ledger.appendEvent("prompt_note.rejected", { data: { ids: rej } });
      }
      if (ret.length) {
        this.ledger.setPromptNoteStatus(ret, "retired", { note: "retired by the human" });
        this.ledger.appendEvent("prompt_note.retired", { data: { ids: ret } });
      }
      return `Approved ${acc.length}, rejected ${rej.length}, retired ${ret.length}.`;
    },
    chat: (b) => {
      const text = typeof b.text === "string" && b.text.trim() ? b.text.trim() : undefined;
      if (!text && b.wrapUp !== true && this.chat.state()?.turns) throw new CommandError("text is required");
      return this.chatTurn(text, { wrapUp: b.wrapUp === true });
    },
    "chat-reset": () => {
      if (this.chat.isBusy) throw new CommandError("the PM is still answering", 409);
      const s = this.chat.reset();
      return s.mode === "discover" ? "New product interview." : "New conversation with the PM.";
    },
    "follow-ups": (b) => {
      const ids = strs(b.dismiss);
      return `Dismissed ${this.ledger.setFollowUpStatus(ids, "dismissed").length}.`;
    },
  };

  // ---- HTTP ----

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      // Only this machine, and only under our own host name (guards against DNS rebinding).
      const host = req.headers.host ?? "";
      if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) return send(res, 403, { error: "bad host" });
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = url.pathname;
      if (req.method === "POST") return await this.post(req, res, path);
      if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });

      if (path === "/" || path === "/index.html") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return void res.end(indexHtml(this.opts.readOnly ? "" : this.token, !!this.opts.readOnly));
      }
      if (path === "/api/stream") return this.hub.add(res);
      if (path === "/api/state")
        return send(res, 200, buildState(this.ledger, this.rt.project, this.team, this.status()));
      let m = path.match(/^\/api\/stories\/(S-\d+)$/);
      if (m) return send(res, 200, await storyDetail(this.ledger, this.rt.project, m[1]!));
      m = path.match(/^\/api\/runs\/(R-\d{6})$/);
      if (m) {
        const d = runDetail(this.ledger, m[1]!);
        return d ? send(res, 200, d) : send(res, 404, { error: "no such run" });
      }
      if (path === "/api/activity") return send(res, 200, recentActivity(this.ledger));
      if (path === "/api/runs") return send(res, 200, this.ledger.runs().slice(-200));
      if (path === "/api/events") {
        const since = Number(url.searchParams.get("since") ?? 0);
        const limit = Math.min(1000, Number(url.searchParams.get("limit") ?? 300));
        return send(
          res,
          200,
          this.ledger
            .events()
            .filter((e) => e.seq > since)
            .slice(-limit),
        );
      }
      if (path === "/api/docs") return send(res, 200, listDocs(this.ledger));
      if (path.startsWith("/api/docs/")) {
        const text = readDoc(this.ledger, decodeURIComponent(path.slice("/api/docs/".length)));
        return text === undefined ? send(res, 404, { error: "no such document" }) : send(res, 200, { text });
      }
      if (path === "/api/chat")
        return send(res, 200, {
          state: this.chat.state() ?? { mode: this.chat.defaultMode(), turns: 0 },
          messages: this.chat.messages().slice(-300),
          busy: this.chat.isBusy,
        });
      if (path === "/api/learnings") return send(res, 200, this.ledger.learnings());
      if (path === "/api/search") {
        const q = url.searchParams.get("q") ?? "";
        const kind = url.searchParams.get("kind");
        const kinds = DOC_KINDS.filter((k) => k === kind);
        const idx = LedgerIndex.open(this.ledger);
        try {
          const limit = Math.min(50, Number(url.searchParams.get("limit") ?? 20) || 20);
          return send(res, 200, idx.search(q, { kinds, limit }));
        } finally {
          idx.close();
        }
      }
      if (path === "/api/follow-ups") return send(res, 200, this.ledger.followUps());
      if (path === "/api/prompt-notes") return send(res, 200, this.ledger.promptNotes());
      const file = staticFile(path);
      if (file) {
        res.writeHead(200, { "content-type": file.type, "cache-control": "no-cache" });
        return void res.end(file.body);
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      const err = e as Error & { status?: number };
      const known =
        e instanceof CommandError ||
        e instanceof HumanCommandError ||
        e instanceof GateError ||
        e instanceof LedgerError;
      if (!known) this.log(`server error: ${err.stack ?? err.message}`);
      if (!res.headersSent) send(res, err.status ?? (known ? 400 : 500), { error: err.message });
      else res.end();
    }
  }

  private async post(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (this.opts.readOnly)
      return send(res, 403, { error: "read-only: this dashboard is watching another mozart" });
    if (req.headers["x-mozart-token"] !== this.token)
      return send(res, 403, { error: "bad or missing token" });
    const m = path.match(/^\/api\/([a-z-]+)$/);
    const handler = m ? this.commands[m[1]!] : undefined;
    if (!handler) return send(res, 404, { error: "unknown command" });
    const body = await readJson(req);
    const message = await handler(body);
    this.ledger.appendEvent("human.command", {
      data: { command: m![1], source: req.headers["x-mozart-source"] ?? "dashboard" },
    });
    send(res, 200, { message });
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new CommandError("request too large", 413);
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    throw new CommandError("invalid JSON");
  }
}

/**
 * CLI side: if a `mozart serve` holds this project, send the command to it and return its reply;
 * otherwise undefined (the CLI then acts on the ledger itself).
 */
export async function forwardToServe(
  ledger: Ledger,
  command: string,
  body: Record<string, unknown>,
): Promise<string | undefined> {
  const owner = ledger.lockOwner();
  if (owner?.command !== "serve" || !owner.port || !owner.token || owner.pid === process.pid)
    return undefined;
  const res = await fetch(`http://127.0.0.1:${owner.port}/api/${command}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mozart-token": owner.token, "x-mozart-source": "cli" },
    body: JSON.stringify(body),
  });
  const out = (await res.json()) as { message?: string; error?: string };
  if (!res.ok) throw new CommandError(out.error ?? `mozart serve answered ${res.status}`, res.status);
  return out.message ?? "";
}
