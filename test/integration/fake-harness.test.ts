import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeAdapter } from "../../src/harness/fake.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import { runAgent } from "../../src/harness/run.ts";
import type { HarnessEvent, RunRequest } from "../../src/harness/types.ts";
import { RESULT_DONE, tempDir, writeScenario } from "../helpers/tmp.ts";

const req = (cwd: string, over: Partial<RunRequest> = {}): RunRequest => ({
  cwd,
  prompt: "do the thing",
  permissions: PROFILES.engineer,
  timeoutSec: 20,
  ...over,
});

async function collect(handle: { events: AsyncIterable<HarnessEvent> }): Promise<HarnessEvent[]> {
  const evs: HarnessEvent[] = [];
  for await (const e of handle.events) evs.push(e);
  return evs;
}

describe("fake harness supervision", () => {
  it("streams events, writes files and a transcript, parses the result", async () => {
    const d = tempDir();
    const sc = writeScenario(d, {
      turns: [
        {
          steps: [
            { emit: "text", text: "working" },
            { emit: "tool", name: "Write", input: { path: "a.txt" } },
            { write: "work/a.txt", content: "hello" },
            { emit: "usage", input: 100, output: 20, cost: 0.01 },
          ],
          final: RESULT_DONE({ files_changed: ["work/a.txt"] }),
        },
      ],
    });
    const transcriptPath = join(d, "runs/R-1/transcript.jsonl");
    const handle = new FakeAdapter(sc).start(req(d, { transcriptPath }));
    const evs = await collect(handle);
    const res = await handle.result;

    expect(evs.map((e) => e.type)).toEqual([
      "session",
      "message",
      "tool_call",
      "tool_result",
      "file_change",
      "usage",
    ]);
    expect(res.outcome).toBe("completed");
    expect(res.sessionId).toBe("fake-session-1");
    expect(res.usage).toEqual({ inputTokens: 100, outputTokens: 20, costUsd: 0.01 });
    expect(res.agentResult?.files_changed).toEqual(["work/a.txt"]);
    expect(readFileSync(join(d, "work/a.txt"), "utf8")).toBe("hello");
    expect(readFileSync(transcriptPath, "utf8").trim().split("\n")).toHaveLength(6);
  });

  it("marks non-zero exit and reported errors as failed", async () => {
    const d = tempDir();
    const a = writeScenario(d, { turns: [{ steps: [], exitCode: 3 }] }, "a.json");
    const b = writeScenario(d, { turns: [{ steps: [], error: "rate limited" }] }, "b.json");
    const ra = await new FakeAdapter(a).start(req(d)).result;
    const hb = new FakeAdapter(b).start(req(d));
    const evb = await collect(hb);
    const rb = await hb.result;
    expect(ra).toMatchObject({ outcome: "failed", exitCode: 3 });
    expect(rb.outcome).toBe("failed");
    expect(evb.at(-1)).toEqual({ type: "error", message: "rate limited" });
  });

  it("kills on hard timeout", async () => {
    const d = tempDir();
    const sc = writeScenario(d, { turns: [{ steps: [{ emit: "text", text: "x" }, { hang: true }] }] });
    const res = await new FakeAdapter(sc).start(req(d, { timeoutSec: 1, stallSec: 10 })).result;
    expect(res.outcome).toBe("timeout");
  });

  it("kills on stall", async () => {
    const d = tempDir();
    const sc = writeScenario(d, { turns: [{ steps: [{ hang: true }] }] });
    const res = await new FakeAdapter(sc).start(req(d, { timeoutSec: 20, stallSec: 1 })).result;
    expect(res.outcome).toBe("stalled");
    expect(res.durationMs).toBeLessThan(10_000);
  });

  it("stops when reported cost passes the budget", async () => {
    const d = tempDir();
    const sc = writeScenario(d, {
      turns: [
        {
          steps: [
            { emit: "usage", input: 1, output: 1, cost: 0.5 },
            { emit: "usage", input: 1, output: 1, cost: 0.6 },
            { hang: true },
          ],
        },
      ],
    });
    const res = await new FakeAdapter(sc).start(req(d, { budgetUsd: 1 })).result;
    expect(res.outcome).toBe("budget_exceeded");
  });

  it("cancels", async () => {
    const d = tempDir();
    const sc = writeScenario(d, { turns: [{ steps: [{ hang: true }] }] });
    const handle = new FakeAdapter(sc).start(req(d));
    setTimeout(() => void handle.cancel(), 300);
    expect((await handle.result).outcome).toBe("cancelled");
  });

  it("reports a missing command as failed", async () => {
    const d = tempDir();
    const { spawnRun } = await import("../../src/harness/process.ts");
    const { FakeStreamParser } = await import("../../src/harness/fake.ts");
    const res = await spawnRun(
      {
        command: "definitely-not-a-binary-xyz",
        args: [],
        envAllowPrefixes: [],
        parser: new FakeStreamParser(),
      },
      req(d),
    ).result;
    expect(res.outcome).toBe("failed");
    expect(res.stderr).toMatch(/ENOENT/);
  });
});

describe("runAgent repair turn", () => {
  it("resumes once to get a missing result block", async () => {
    const d = tempDir();
    const sc = writeScenario(d, {
      session: "s-42",
      turns: [
        {
          steps: [{ emit: "usage", input: 10, output: 5, cost: 0.1 }],
          final: "I did it but forgot the block",
        },
        { when: "did not contain a valid result block", steps: [], final: RESULT_DONE() },
      ],
    });
    const out = await runAgent(new FakeAdapter(sc), req(d));
    expect(out.repaired).toBe(true);
    expect(out.result.agentResult?.status).toBe("done");
    expect(out.result.sessionId).toBe("s-42");
    expect(out.usage.costUsd).toBeCloseTo(0.1);
  });

  it("gives up after one repair", async () => {
    const d = tempDir();
    const sc = writeScenario(d, { turns: [{ steps: [], final: "no block" }] });
    const out = await runAgent(new FakeAdapter(sc), req(d));
    expect(out.repaired).toBe(true);
    expect(out.result.agentResult).toBeUndefined();
    expect(out.result.agentResultError).toBe("no fenced JSON block found");
    expect(existsSync(join(d, "scenario.json.turn"))).toBe(true);
  });
});
