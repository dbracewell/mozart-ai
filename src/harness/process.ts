// Spawns one harness process and supervises it: line-by-line stdout parsing, transcript tee,
// hard timeout, stall detection, budget stop and cancellation.
import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { extractResult } from "../result/extract.ts";
import type { HarnessEvent, RunHandle, RunOutcome, RunRequest, RunResult, StreamParser } from "./types.ts";

const BASE_ENV = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "TZ"];
const KILL_GRACE_MS = 2_000;

/**
 * Variables that describe a Claude Code session Mozart itself was started from (its id, pid, messaging
 * socket and token), not configuration: an agent run must never inherit them.
 */
const CALLER_SESSION =
  /^(CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_CODE_(SESSION|CHILD|MESSAGING|STARTER)_.*|CLAUDE_CODE_(ENTRYPOINT|EXECPATH|SESSION_ID|SESSION_ATTENDED))$/;

/** The child gets only base variables plus those matching the adapter's allow-list, plus req.env. */
export function filterEnv(
  source: NodeJS.ProcessEnv,
  allowPrefixes: string[],
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined || CALLER_SESSION.test(k)) continue;
    if (BASE_ENV.includes(k) || allowPrefixes.some((p) => k.startsWith(p))) out[k] = v;
  }
  return { ...out, ...extra };
}

/** Minimal unbounded async queue used as the run's event stream. */
export class EventQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

/** Rate and usage limits: retry later rather than counting a failed attempt. */
const RATE_LIMIT =
  /rate[ _-]?limit|usage[ _-]limit|too many requests|\b429\b|overloaded|quota (?:exceeded|exhausted)|resource[_ ]exhausted/i;

export function isRateLimit(text: string): boolean {
  return RATE_LIMIT.test(text);
}

export interface SpawnSpec {
  command: string;
  args: string[];
  /** Written to the child's stdin, which is then closed. */
  stdin?: string;
  envAllowPrefixes: string[];
  parser: StreamParser;
  /** Called once when Mozart stops the run (timeout, stall, budget, cancel), beside the kill. */
  onStop?: () => void;
}

export function spawnRun(spec: SpawnSpec, req: RunRequest): RunHandle {
  // Docker isolation (container.ts) rewrites the command, the env and the stop hook.
  if (req.wrap) ({ spec, req } = req.wrap(spec, { ...req, wrap: undefined }));
  const started = Date.now();
  const events = new EventQueue<HarnessEvent>();
  const { parser } = spec;

  let transcript: WriteStream | undefined;
  if (req.transcriptPath) {
    mkdirSync(dirname(req.transcriptPath), { recursive: true });
    transcript = createWriteStream(req.transcriptPath, { flags: "a" });
  }

  const child = spawn(spec.command, spec.args, {
    cwd: req.cwd,
    env: filterEnv(process.env, spec.envAllowPrefixes, req.env),
    stdio: [spec.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    // Own process group, so a kill also reaches tools the harness started.
    detached: true,
  });

  let stopReason: RunOutcome | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const stop = (reason: RunOutcome): void => {
    if (stopReason || child.exitCode !== null || child.signalCode !== null) return;
    stopReason = reason;
    spec.onStop?.();
    signalGroup("SIGTERM");
    killTimer = setTimeout(() => signalGroup("SIGKILL"), KILL_GRACE_MS);
  };
  const signalGroup = (sig: NodeJS.Signals): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      // already gone
    }
  };

  const hardTimer = setTimeout(() => stop("timeout"), req.timeoutSec * 1000);
  const stallMs = (req.stallSec ?? req.timeoutSec) * 1000;
  let stallTimer = setTimeout(() => stop("stalled"), stallMs);
  const touch = (): void => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stop("stalled"), stallMs);
  };

  if (spec.stdin !== undefined && child.stdin) {
    child.stdin.on("error", () => {}); // child may exit before reading
    child.stdin.end(spec.stdin);
  }

  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (d: string) => {
    if (stderr.length < 64_000) stderr += d;
    touch();
  });

  const lines = createInterface({ input: child.stdout! });
  lines.on("line", (line) => {
    touch();
    transcript?.write(line + "\n");
    for (const ev of parser.push(line)) {
      events.push(ev);
      if (ev.type !== "usage") continue;
      const u = parser.usage();
      if (req.budgetUsd !== undefined && (u.costUsd ?? 0) > req.budgetUsd) stop("budget_exceeded");
      if (req.budgetOutputTokens !== undefined && u.outputTokens > req.budgetOutputTokens)
        stop("budget_exceeded");
    }
  });

  let spawnError: Error | undefined;
  child.on("error", (e) => {
    spawnError = e;
  });

  const exited = new Promise<number | null>((resolve) => {
    child.on("close", (code) => resolve(code));
  });
  const linesDone = new Promise<void>((resolve) => lines.on("close", resolve));

  const result = (async (): Promise<RunResult> => {
    const exitCode = await exited;
    await linesDone;
    clearTimeout(hardTimer);
    clearTimeout(stallTimer);
    clearTimeout(killTimer);
    await new Promise<void>((r) => (transcript ? transcript.end(r) : r()));

    const reported = parser.reportedError();
    if (spawnError) events.push({ type: "error", message: spawnError.message });
    else if (reported) events.push({ type: "error", message: reported });

    let outcome: RunOutcome;
    if (stopReason) outcome = stopReason;
    else if (spawnError || exitCode !== 0 || reported) outcome = "failed";
    else outcome = "completed";
    if (outcome === "failed" && isRateLimit(`${reported ?? ""}\n${stderr}`)) outcome = "rate_limited";

    const finalText = parser.finalText();
    const res: RunResult = {
      outcome,
      exitCode,
      sessionId: parser.sessionId(),
      finalText,
      usage: parser.usage(),
      durationMs: Date.now() - started,
      stderr: spawnError ? `${spawnError.message}\n${stderr}` : stderr,
    };
    if (outcome !== "completed")
      res.reason = stopReason ?? reported ?? spawnError?.message ?? `exit ${exitCode}`;
    if (outcome === "completed") {
      const ex = await extractResult(finalText, req.cwd);
      if (ex.ok) res.agentResult = ex.result;
      else res.agentResultError = ex.error;
    }
    events.close();
    return res;
  })();

  return {
    events,
    result,
    cancel: async () => {
      stop("cancelled");
      await result;
    },
  };
}
