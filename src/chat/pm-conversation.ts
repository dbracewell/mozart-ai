// A conversation with the Program Manager, one turn at a time, kept in .mozart/chat/ so it survives
// restarts and both the CLI (`mozart chat pm`) and the dashboard can carry it on.
//
//   discover: no product yet. The PM interviews the human and writes vision.md and features.md.
//   steer:    the product exists. The PM answers questions about progress from Mozart's facts, and
//             edits features.md when the human changes the product (which re-arms G1).
//
// How a turn runs is injected: the CLI runs the PM harness directly (it may run before `mozart init`),
// `mozart serve` runs it through runRole so the turn is recorded like any other run.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Usage } from "../harness/types.ts";
import type { AgentResult } from "../result/schema.ts";

export const PRODUCT_DIR = ".mozart/product";
export const PM_FILES = [`${PRODUCT_DIR}/vision.md`, `${PRODUCT_DIR}/features.md`];
/** Files a steering turn may change, watched to tell the human what changed. */
const WATCHED = [...PM_FILES, ".mozart/memory/project-brief.md"];
export const CHAT_DIR = ".mozart/chat";
const STATE_FILE = `${CHAT_DIR}/pm.json`;
const LOG_FILE = `${CHAT_DIR}/pm.jsonl`;

export type PmMode = "discover" | "steer";

export interface ChatMessage {
  at: string;
  role: "human" | "pm" | "system";
  text: string;
  /** pm: product files this turn changed. */
  files?: string[];
  /** pm: the run that produced it (dashboard turns). */
  run?: string;
  costUsd?: number;
}

export interface ChatState {
  mode: PmMode;
  session?: string;
  turns: number;
  /** discover: the product files were written. */
  drafted?: boolean;
  started: string;
}

/** What a turn runner returns: the harness outcome, normalised. */
export interface TurnOutput {
  ok: boolean;
  finalText: string;
  agentResult?: AgentResult;
  error?: string;
  sessionId?: string;
  usage: Usage;
  /** Files written outside what the PM may write. */
  violations: string[];
  run?: string;
}

export type TurnRunner = (prompt: string, session: string | undefined) => Promise<TurnOutput>;

export interface PmTurn {
  status: "asked" | "replied" | "drafted" | "changed" | "failed";
  reply: string;
  files: string[];
  usage: Usage;
  violations: string[];
  error?: string;
}

const FENCED_JSON = /```json[\s\S]*?```\s*$/;

/** The PM's reply without its trailing result block. */
export function displayText(finalText: string): string {
  return finalText.replace(FENCED_JSON, "").trim();
}

export const OPENING =
  "Start the product interview. Read the working directory first if it has anything in it, then greet the human briefly and ask your first questions.";
export const WRAP_UP =
  "Wrap up now. Write vision.md, features.md and the project brief from what you know, marking anything unconfirmed as an open question.";
const STEER_OPENING =
  'This is a steering session: the product files exist (read .mozart/product/ first). Answer the human\'s question or make the change they ask for, following the section "Steering an existing product" of your instructions.';

export interface PmConversationOptions {
  /** Current facts for steering turns (numbers, stories, follow-ups, needs-you). */
  facts?: () => string;
  /** Called after each message is stored (the server streams them). */
  onMessage?: (m: ChatMessage) => void;
}

export class PmConversation {
  readonly repo: string;
  private readonly runTurn: TurnRunner;
  private readonly opts: PmConversationOptions;
  private busy = false;

  constructor(repo: string, runTurn: TurnRunner, opts: PmConversationOptions = {}) {
    this.repo = repo;
    this.runTurn = runTurn;
    this.opts = opts;
  }

  private p(rel: string): string {
    return join(this.repo, rel);
  }

  get isBusy(): boolean {
    return this.busy;
  }

  /** The mode a new conversation starts in. */
  defaultMode(): PmMode {
    return existsSync(this.p(`${PRODUCT_DIR}/features.md`)) ? "steer" : "discover";
  }

  state(): ChatState | undefined {
    const f = this.p(STATE_FILE);
    if (!existsSync(f)) return undefined;
    try {
      return JSON.parse(readFileSync(f, "utf8")) as ChatState;
    } catch {
      return undefined;
    }
  }

  private save(s: ChatState): void {
    mkdirSync(this.p(CHAT_DIR), { recursive: true });
    writeFileSync(this.p(STATE_FILE), JSON.stringify(s, null, 2));
  }

  messages(): ChatMessage[] {
    const f = this.p(LOG_FILE);
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as ChatMessage];
        } catch {
          return [];
        }
      });
  }

  private add(m: Omit<ChatMessage, "at">): ChatMessage {
    const msg = { at: new Date().toISOString(), ...m };
    mkdirSync(dirname(this.p(LOG_FILE)), { recursive: true });
    appendFileSync(this.p(LOG_FILE), JSON.stringify(msg) + "\n");
    this.opts.onMessage?.(msg);
    return msg;
  }

  /** Starts over: a new session (the message log keeps the old conversation, marked). */
  reset(mode = this.defaultMode()): ChatState {
    const s: ChatState = { mode, turns: 0, started: new Date().toISOString() };
    this.save(s);
    this.add({ role: "system", text: mode === "discover" ? "New product interview." : "New conversation." });
    return s;
  }

  private hashes(): Map<string, string> {
    const m = new Map<string, string>();
    for (const f of WATCHED) {
      const p = this.p(f);
      if (existsSync(p)) m.set(f, createHash("sha256").update(readFileSync(p)).digest("hex"));
    }
    return m;
  }

  /**
   * One turn. `text` is the human's message; undefined opens the conversation (the PM speaks first).
   * `wrapUp` asks the PM to write the product files now (discover). `brief` drafts from a written brief.
   */
  async send(text: string | undefined, o: { wrapUp?: boolean; brief?: string } = {}): Promise<PmTurn> {
    if (this.busy) throw new Error("the PM is still answering");
    this.busy = true;
    try {
      return await this.turn(text, o);
    } finally {
      this.busy = false;
    }
  }

  private async turn(text: string | undefined, o: { wrapUp?: boolean; brief?: string }): Promise<PmTurn> {
    const state = this.state() ?? this.reset();
    let prompt: string;
    if (o.brief !== undefined)
      prompt = `Draft the product from this written brief; do not ask questions.\n\n---\n\n${o.brief.trim()}\n\n---\n\n${WRAP_UP}`;
    else if (state.mode === "discover") {
      if (o.wrapUp) prompt = text ? `${text}\n\n${WRAP_UP}` : WRAP_UP;
      else if (text === undefined) prompt = OPENING;
      else
        prompt =
          state.turns === 0
            ? `${OPENING}\n\nThe human starts with:\n\n${text}`
            : `The human answered:\n\n${text}`;
    } else {
      const facts = this.opts.facts?.() ?? "";
      const said = text ?? "Give me a short status update.";
      prompt = `${state.turns === 0 ? `${STEER_OPENING}\n\n` : ""}The human says:\n\n${said}${
        facts ? `\n\n---\n\nCurrent facts from Mozart (as of now):\n\n${facts}` : ""
      }`;
    }
    if (text !== undefined) this.add({ role: "human", text });
    else if (o.wrapUp) this.add({ role: "human", text: "(wrap up and write the product files)" });

    const before = this.hashes();
    let out = await this.runTurn(prompt, state.session);
    state.turns++;
    state.session = out.sessionId ?? state.session;
    let repairs = 0;
    // discover: the PM said done without writing the files; ask once more
    while (
      out.ok &&
      state.mode === "discover" &&
      out.agentResult?.status === "done" &&
      PM_FILES.some((f) => !existsSync(this.p(f))) &&
      repairs++ < 1
    ) {
      const missing = PM_FILES.filter((f) => !existsSync(this.p(f)));
      out = await this.runTurn(
        `You reported done, but these files do not exist: ${missing.join(", ")}. Write them now.`,
        state.session,
      );
      state.turns++;
      state.session = out.sessionId ?? state.session;
    }
    const after = this.hashes();
    const files = [...after.keys()].filter((f) => after.get(f) !== before.get(f));
    const usage = out.usage;

    if (!out.ok || !out.agentResult) {
      this.save(state);
      const error = out.error ?? "the PM returned no result";
      this.add({ role: "system", text: `The PM run failed: ${error}`, run: out.run });
      return { status: "failed", reply: "", files, usage, violations: out.violations, error };
    }
    const reply = displayText(out.finalText);
    let status: PmTurn["status"] = out.agentResult.status === "needs_input" ? "asked" : "replied";
    if (
      state.mode === "discover" &&
      out.agentResult.status === "done" &&
      PM_FILES.every((f) => existsSync(this.p(f)))
    ) {
      status = "drafted";
      state.drafted = true;
      // From here on the product exists: further messages steer it.
      state.mode = "steer";
    } else if (state.mode === "steer" && files.length) status = "changed";
    this.save(state);
    this.add({
      role: "pm",
      text: reply,
      files: files.length ? files : undefined,
      run: out.run,
      costUsd: usage.costUsd,
    });
    if (out.violations.length)
      this.add({ role: "system", text: `The PM changed files it may not: ${out.violations.join(", ")}` });
    return { status, reply, files, usage, violations: out.violations };
  }
}
