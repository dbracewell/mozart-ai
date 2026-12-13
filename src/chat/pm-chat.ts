// `mozart chat pm`: the human talks with the Program Manager in the terminal. Before there is a
// product, the PM interviews and writes .mozart/product/{vision,features}.md (docs/04-workflow.md,
// "Phase 1 - Discover"); afterwards the same command steers it (status questions, feature changes).
// The conversation itself is src/chat/pm-conversation.ts, shared with the dashboard.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { changedPaths } from "../git/git.ts";
import { isAllowedWrite, PROFILES } from "../harness/profiles.ts";
import { runAgent } from "../harness/run.ts";
import type { HarnessAdapter, Usage } from "../harness/types.ts";
import { Ledger } from "../ledger/ledger.ts";
import { rolePrompt } from "../roles.ts";
import { PM_FILES, PRODUCT_DIR, PmConversation, type PmMode, type TurnRunner } from "./pm-conversation.ts";

export { displayText, PM_FILES, PRODUCT_DIR } from "./pm-conversation.ts";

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
  /** Current facts for a steering session (the CLI passes the report's facts). */
  facts?: () => string;
  /** Continue the stored conversation instead of starting a new one. */
  continue?: boolean;
}

export interface PmChatResult {
  status: "drafted" | "changed" | "quit" | "failed";
  turns: number;
  usage: Usage;
  /** Files the PM changed outside what the planner profile allows. */
  violations: string[];
  error?: string;
}

async function snapshot(repo: string): Promise<Set<string>> {
  try {
    return new Set(await changedPaths(repo));
  } catch {
    return new Set(); // not a git repo: enforcement is skipped
  }
}

/** Runs PM turns straight on a harness (works before `mozart init`); flags writes outside the profile. */
export function harnessTurnRunner(o: {
  repo: string;
  adapter: HarnessAdapter;
  model?: string;
  timeoutSec?: number;
}): TurnRunner {
  return async (prompt, session) => {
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
    const violations: string[] = [];
    for (const p of await snapshot(o.repo))
      if (
        !before.has(p) &&
        !isAllowedWrite(PROFILES.planner, p) &&
        !p.startsWith(".mozart/runs/") &&
        !p.startsWith(".mozart/chat/") &&
        p !== ".mozart/pm-chat.jsonl"
      )
        violations.push(p);
    const r = out.result;
    return {
      ok: r.outcome === "completed" && !!r.agentResult,
      finalText: r.finalText,
      agentResult: r.agentResult,
      error:
        r.outcome !== "completed"
          ? `PM run ${r.outcome}: ${r.stderr.trim().slice(0, 500)}`
          : r.agentResultError,
      sessionId: r.sessionId,
      usage: out.usage,
      violations,
      budgetStopped: r.outcome === "budget_exceeded",
    };
  };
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
  const conv = new PmConversation(o.repo, harnessTurnRunner(o), { facts: o.facts });
  const mode: PmMode = o.brief !== undefined ? "discover" : conv.defaultMode();
  if (!o.continue || !conv.state()) conv.reset(mode);
  const steering = conv.state()!.mode === "steer";

  if (o.brief === undefined)
    say(
      steering
        ? "Mozart PM chat (steering). Ask about progress or change the product. /quit to stop.\n"
        : "Mozart PM chat. Answer the PM's questions. Type /done to have it write up now, /quit to stop.\n",
    );
  const maxTurns = o.maxTurns ?? 30;
  let message: string | undefined = undefined;
  let wrapUp = false;
  let wrapUpSent = false;
  // In a steering session the human speaks first; in an interview the PM does.
  let waitForHuman = steering && o.brief === undefined;

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      if (!waitForHuman) {
        const res =
          turn === 1 && o.brief !== undefined
            ? await conv.send(undefined, { brief: o.brief })
            : await conv.send(message, { wrapUp });
        usage.inputTokens += res.usage.inputTokens;
        usage.outputTokens += res.usage.outputTokens;
        if (res.usage.costUsd !== undefined) usage.costUsd = (usage.costUsd ?? 0) + res.usage.costUsd;
        for (const v of res.violations) violations.add(v);
        if (res.violations.length)
          say(
            `\n[mozart] warning: the PM changed files outside ${PRODUCT_DIR}: ${[...violations].join(", ")}`,
          );
        record({ type: "pm.turn", turn, status: res.status, session: conv.state()?.session });
        if (res.status === "failed") {
          say(`\n[mozart] ${res.error}`);
          return { status: "failed", turns: turn, usage, violations: [...violations], error: res.error };
        }
        say(`\nPM: ${res.reply}\n`);
        if (res.status === "drafted") {
          record({ type: "features.drafted", files: PM_FILES });
          const ledger = new Ledger(o.repo);
          if (ledger.exists())
            ledger.appendEvent("features.drafted", { data: { turns: turn, brief: o.brief !== undefined } });
          say(`[mozart] Drafted ${PM_FILES.join(" and ")}. Review and edit them, then approve (gate G1).`);
          return { status: "drafted", turns: turn, usage, violations: [...violations] };
        }
        if (res.status === "changed") {
          const ledger = new Ledger(o.repo);
          if (ledger.exists()) ledger.appendEvent("features.changed", { data: { files: res.files } });
          say(
            `[mozart] The PM changed ${res.files.join(", ")}. Review, then \`mozart approve features\` (G1).`,
          );
        }
        if (o.brief !== undefined) {
          // Non-interactive: the PM asked questions instead of writing. Tell it to wrap up once.
          if (wrapUpSent) {
            const error = "the PM kept asking questions instead of drafting from the brief";
            return { status: "failed", turns: turn, usage, violations: [...violations], error };
          }
          message = "Do not ask questions: list them as open questions in features.md.";
          wrapUp = wrapUpSent = true;
          continue;
        }
      }
      waitForHuman = false;
      o.output.write("> ");
      const next = await lines.next();
      const answer = next.done ? "/quit" : next.value.trim();
      record({ type: "human.answer", turn, chars: answer.length });
      if (answer === "/quit") {
        say(
          steering
            ? "[mozart] Stopped."
            : "[mozart] Stopped. Run `mozart chat pm` again to start a new interview.",
        );
        return { status: "quit", turns: turn, usage, violations: [...violations] };
      }
      wrapUp = answer === "/done" && !steering;
      message = wrapUp ? undefined : answer;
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
