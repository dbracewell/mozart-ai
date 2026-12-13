// `mozart chat pm`: the human interviews with the Program Manager agent, which ends by writing
// .mozart/product/vision.md and features.md (docs/04-workflow.md, "Phase 1 - Discover").
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { changedPaths } from "../git/git.ts";
import { isAllowedWrite, PROFILES } from "../harness/profiles.ts";
import { runAgent } from "../harness/run.ts";
import type { HarnessAdapter, Usage } from "../harness/types.ts";
import { Ledger } from "../ledger/ledger.ts";
import { rolePrompt } from "../roles.ts";

export const PRODUCT_DIR = ".mozart/product";
export const PM_FILES = [`${PRODUCT_DIR}/vision.md`, `${PRODUCT_DIR}/features.md`];

export interface PmChatOptions {
  repo: string;
  adapter: HarnessAdapter;
  input: Readable;
  output: Writable;
  model?: string;
  timeoutSec?: number;
  /** Safety stop on the number of PM turns. */
  maxTurns?: number;
  /** A written brief: the PM drafts from it without interviewing (non-interactive). */
  brief?: string;
}

export interface PmChatResult {
  status: "drafted" | "quit" | "failed";
  turns: number;
  usage: Usage;
  /** Files the PM changed outside what the planner profile allows. */
  violations: string[];
  error?: string;
}

const FENCED_JSON = /```json[\s\S]*?```\s*$/;

/** The PM's reply without its trailing result block. */
export function displayText(finalText: string): string {
  return finalText.replace(FENCED_JSON, "").trim();
}

const OPENING =
  "Start the product interview. Read the working directory first if it has anything in it, then greet the human briefly and ask your first questions.";
const WRAP_UP =
  "Wrap up now. Write vision.md, features.md and the project brief from what you know, marking anything unconfirmed as an open question.";

async function snapshot(repo: string): Promise<Set<string>> {
  try {
    return new Set(await changedPaths(repo));
  } catch {
    return new Set(); // not a git repo: enforcement is skipped
  }
}

export async function runPmChat(o: PmChatOptions): Promise<PmChatResult> {
  mkdirSync(join(o.repo, PRODUCT_DIR), { recursive: true });
  const rl = createInterface({ input: o.input, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  const say = (s: string) => o.output.write(s + "\n");
  const usage: Usage = { inputTokens: 0, outputTokens: 0 };
  const violations = new Set<string>();
  const log = join(o.repo, ".mozart/pm-chat.jsonl");
  const record = (ev: Record<string, unknown>) =>
    appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), ...ev }) + "\n");

  if (o.brief === undefined)
    say("Mozart PM chat. Answer the PM's questions. Type /done to have it write up now, /quit to stop.\n");
  let prompt =
    o.brief === undefined
      ? OPENING
      : `Draft the product from this written brief; do not ask questions.\n\n---\n\n${o.brief.trim()}\n\n---\n\n${WRAP_UP}`;
  let session: string | undefined;
  const maxTurns = o.maxTurns ?? 30;

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      const before = await snapshot(o.repo);
      const out = await runAgent(o.adapter, {
        cwd: o.repo,
        prompt,
        systemPrompt: rolePrompt("program-manager"),
        model: o.model,
        permissions: PROFILES.planner,
        resumeSessionId: session,
        timeoutSec: o.timeoutSec ?? 600,
        stallSec: 300,
        transcriptPath: join(o.repo, ".mozart/runs", `pm-chat-${process.pid}`, "transcript.jsonl"),
      });
      usage.inputTokens += out.usage.inputTokens;
      usage.outputTokens += out.usage.outputTokens;
      if (out.usage.costUsd !== undefined) usage.costUsd = (usage.costUsd ?? 0) + out.usage.costUsd;
      session = out.result.sessionId ?? session;

      for (const p of await snapshot(o.repo)) {
        if (
          !before.has(p) &&
          !isAllowedWrite(PROFILES.planner, p) &&
          !p.startsWith(".mozart/runs/") &&
          p !== ".mozart/pm-chat.jsonl"
        )
          violations.add(p);
      }
      if (violations.size)
        say(`\n[mozart] warning: the PM changed files outside ${PRODUCT_DIR}: ${[...violations].join(", ")}`);

      const r = out.result;
      record({ type: "pm.turn", turn, outcome: r.outcome, status: r.agentResult?.status, session });
      if (r.outcome !== "completed" || !r.agentResult) {
        const error =
          r.outcome !== "completed"
            ? `PM run ${r.outcome}: ${r.stderr.trim().slice(0, 500)}`
            : r.agentResultError;
        say(`\n[mozart] ${error}`);
        return { status: "failed", turns: turn, usage, violations: [...violations], error };
      }

      say(`\nPM: ${displayText(r.finalText)}\n`);

      if (r.agentResult.status === "done") {
        const missing = PM_FILES.filter((f) => !existsSync(join(o.repo, f)));
        if (!missing.length) {
          record({ type: "features.drafted", files: PM_FILES });
          const ledger = new Ledger(o.repo);
          if (ledger.exists())
            ledger.appendEvent("features.drafted", { data: { turns: turn, brief: o.brief !== undefined } });
          say(`[mozart] Drafted ${PM_FILES.join(" and ")}. Review and edit them, then approve (gate G1).`);
          return { status: "drafted", turns: turn, usage, violations: [...violations] };
        }
        prompt = `You reported done, but these files do not exist: ${missing.join(", ")}. Write them now.`;
        continue;
      }

      if (o.brief !== undefined) {
        // Non-interactive: the PM asked questions instead of writing. Tell it to wrap up once.
        if (prompt.startsWith(WRAP_UP)) {
          const error = "the PM kept asking questions instead of drafting from the brief";
          return { status: "failed", turns: turn, usage, violations: [...violations], error };
        }
        prompt = `${WRAP_UP} Do not ask questions: list them as open questions in features.md.`;
        continue;
      }
      o.output.write("> ");
      const next = await lines.next();
      const answer = next.done ? "/quit" : next.value.trim();
      record({ type: "human.answer", turn, chars: answer.length });
      if (answer === "/quit") {
        say("[mozart] Stopped. Run `mozart chat pm` again to start a new interview.");
        return { status: "quit", turns: turn, usage, violations: [...violations] };
      }
      prompt = answer === "/done" ? WRAP_UP : `The human answered:\n\n${answer}`;
    }
    return {
      status: "failed",
      turns: maxTurns,
      usage,
      violations: [...violations],
      error: "turn limit reached",
    };
  } finally {
    rl.close();
  }
}
