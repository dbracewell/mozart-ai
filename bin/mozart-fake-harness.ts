#!/usr/bin/env node
// A scripted stand-in for a harness CLI, so the orchestrator can be tested without model calls.
//
//   mozart-fake-harness --scenario <file.json> [--resume <session>] [--version]
//
// The prompt is read from stdin. The scenario is a list of turns; each invocation plays the next
// turn (a counter is kept in <scenario>.turn), or the first turn whose `when` regex matches the prompt.
// Output is JSON lines in the fake stream format parsed by src/harness/fake.ts.
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";

export type FakeStep =
  | { emit: "text"; text: string }
  | { emit: "tool"; name: string; input?: unknown; ok?: boolean }
  | { emit: "usage"; input: number; output: number; cost?: number }
  | { emit: "raw"; line: string }
  | { write: string; content: string }
  | { commit: string }
  | { stderr: string }
  | { sleepMs: number }
  | { hang: true };

export interface FakeTurn {
  /** Regex tested against the prompt. Turns with `when` are picked by match, the rest by counter. */
  when?: string;
  /**
   * With `when`: the turn is used at most once, so the next matching invocation falls through to the
   * next matching turn (scripts retries and repair rounds). Claimed atomically, so parallel runs agree.
   */
  once?: boolean;
  steps: FakeStep[];
  /** Final message. Defaults to the concatenated text steps. */
  final?: string;
  exitCode?: number;
  /** Emit a final record flagged as an error (like a harness reporting a failed turn). */
  error?: string;
}

export interface FakeScenario {
  session?: string;
  turns: FakeTurn[];
}

function out(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function claim(path: string): boolean {
  try {
    closeSync(openSync(path, "wx"));
    return true;
  } catch {
    return false;
  }
}

function pickTurn(scenarioPath: string, scenario: FakeScenario, prompt: string): FakeTurn {
  for (const [i, t] of scenario.turns.entries()) {
    if (t.when === undefined || !new RegExp(t.when).test(prompt)) continue;
    if (!t.once || claim(`${scenarioPath}.once-${i}`)) return t;
  }
  const plain = scenario.turns.filter((t) => t.when === undefined);
  const counterPath = `${scenarioPath}.turn`;
  const n = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) : 0;
  writeFileSync(counterPath, String(n + 1));
  const turn = plain[Math.min(n, plain.length - 1)];
  if (!turn) throw new Error("scenario has no turns");
  return turn;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { scenario: { type: "string" }, resume: { type: "string" }, version: { type: "boolean" } },
  });
  if (values.version) {
    console.log("mozart-fake-harness 1.0.0");
    return;
  }
  if (!values.scenario) throw new Error("--scenario is required");
  const scenario = JSON.parse(readFileSync(values.scenario, "utf8")) as FakeScenario;
  const prompt = readFileSync(0, "utf8");
  const turn = pickTurn(values.scenario, scenario, prompt);
  const session = values.resume ?? scenario.session ?? "fake-session-1";

  out({ type: "session", session_id: session });
  const texts: string[] = [];
  for (const step of turn.steps) {
    if ("emit" in step) {
      if (step.emit === "text") {
        texts.push(step.text);
        out({ type: "text", text: step.text });
      } else if (step.emit === "tool")
        out({ type: "tool", name: step.name, input: step.input ?? {}, ok: step.ok ?? true });
      else if (step.emit === "usage")
        out({ type: "usage", input: step.input, output: step.output, cost: step.cost });
      else process.stdout.write(step.line + "\n");
    } else if ("write" in step) {
      // `$VAR` in the path expands from the environment (e.g. "$TMPDIR/x"); absolute paths stay as they are.
      const w = step.write.replace(/\$(\w+)/g, (_, k: string) => process.env[k] ?? "");
      const p = isAbsolute(w) ? w : join(process.cwd(), w);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, step.content);
      out({ type: "file", path: step.write });
    } else if ("commit" in step) {
      execFileSync("git", ["add", "-A"], { stdio: "ignore" });
      execFileSync("git", ["commit", "-q", "-m", step.commit], { stdio: "ignore" });
    } else if ("stderr" in step) process.stderr.write(step.stderr + "\n");
    else if ("sleepMs" in step) await new Promise((r) => setTimeout(r, step.sleepMs));
    else if ("hang" in step) await new Promise(() => setInterval(() => {}, 1 << 30));
  }
  out({ type: "final", text: turn.final ?? texts.join("\n"), error: turn.error });
  process.exitCode = turn.exitCode ?? 0;
}

main().catch((e: unknown) => {
  process.stderr.write(`fake harness: ${(e as Error).message}\n`);
  process.exitCode = 2;
});
