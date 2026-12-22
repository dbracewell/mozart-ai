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
    expect(rb.outcome).toBe("rate_limited");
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

  it("resumes a session whose turn ended on a refused read (agy)", async () => {
    const d = tempDir();
    const sc = writeScenario(d, {
      session: "c-1",
      turns: [
        { steps: [], error: "denied_actions: read_file:ReadFile" },
        { when: "last file read was refused", steps: [], final: RESULT_DONE() },
      ],
    });
    const out = await runAgent(new FakeAdapter(sc), req(d));
    expect(out.result.outcome).toBe("completed");
    expect(out.result.agentResult?.status).toBe("done");
    expect(out.repaired).toBe(true);
  });

  it("does not resume after a refused command, and gives up on repeated refused reads", async () => {
    const d = tempDir();
    const shell = writeScenario(
      d,
      { session: "c-2", turns: [{ steps: [], error: "denied_actions: command:Bash" }] },
      "shell.json",
    );
    const reads = writeScenario(
      d,
      { session: "c-3", turns: [{ steps: [], error: "denied_actions: read_file:ReadFile" }] },
      "reads.json",
    );
    const a = await runAgent(new FakeAdapter(shell), req(d));
    expect(a).toMatchObject({ repaired: false, result: { outcome: "failed" } });
    const b = await runAgent(new FakeAdapter(reads), req(d));
    expect(b.result).toMatchObject({ outcome: "failed", reason: "denied_actions: read_file:ReadFile" });
    expect(readFileSync(join(d, "reads.json.turn"), "utf8").trim()).toBe("3");
  });
});

describe("M2 supervision", () => {
  it("stops on the output-token budget (harnesses without cost)", async () => {
    const d = tempDir();
    const sc = writeScenario(d, {
      turns: [
        {
          steps: [
            { emit: "usage", input: 10, output: 600 },
            { emit: "usage", input: 10, output: 600 },
            { hang: true },
          ],
        },
      ],
    });
    const res = await new FakeAdapter(sc).start(req(d, { budgetOutputTokens: 1000 })).result;
    expect(res).toMatchObject({ outcome: "budget_exceeded", reason: "budget_exceeded" });
  });

  it("detects rate limits", async () => {
    const { isRateLimit } = await import("../../src/harness/process.ts");
    expect(isRateLimit("API Error: 429 Too Many Requests")).toBe(true);
    expect(isRateLimit("You've hit your usage limit")).toBe(true);
    expect(isRateLimit("TypeError: x is undefined")).toBe(false);
  });
});

describe("write enforcement (H3)", () => {
  it("reverts writes outside the profile and fails the run", async () => {
    const { tempRepo } = await import("../helpers/tmp.ts");
    const repo = tempRepo({ "src/app.js": "original\n", "test/a.test.js": "t\n" });
    const d = tempDir();
    const sc = writeScenario(d, {
      turns: [
        {
          steps: [
            { write: "test/b.test.js", content: "new test\n" },
            { write: "src/app.js", content: "hacked\n" },
            { write: "src/new.js", content: "new\n" },
            { commit: "S-1: tests and more" },
          ],
          final: RESULT_DONE(),
        },
      ],
    });
    const out = await runAgent(
      new FakeAdapter(sc),
      req(repo, { permissions: PROFILES.reviewer, enforceWrites: {} }),
    );
    expect(out.result).toMatchObject({ outcome: "failed", reason: "write_violation" });
    expect(out.result.violations).toEqual(["src/app.js", "src/new.js"]);
    expect(readFileSync(join(repo, "src/app.js"), "utf8")).toBe("original\n");
    expect(existsSync(join(repo, "src/new.js"))).toBe(false);
    expect(readFileSync(join(repo, "test/b.test.js"), "utf8")).toBe("new test\n");
    // the reverts are committed on top of the run's commit: nothing is left staged or dirty
    const { execFileSync } = await import("node:child_process");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo }).toString()).toBe("");
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: repo }).toString()).toMatch(
      /^Mozart: revert writes outside the allowed paths \(src\/app.js, src\/new.js\)/,
    );
  });

  it("ignores files that were already changed and paths Mozart owns", async () => {
    const { tempRepo } = await import("../helpers/tmp.ts");
    const { writeFileSync, mkdirSync } = await import("node:fs");
    const repo = tempRepo();
    writeFileSync(join(repo, "notes.txt"), "dirty before the run\n");
    const d = tempDir();
    const sc = writeScenario(d, {
      turns: [
        {
          steps: [
            { write: ".mozart/product/features.md", content: "# F\n" },
            { write: ".mozart/events.jsonl", content: "{}\n" },
          ],
          final: RESULT_DONE(),
        },
      ],
    });
    mkdirSync(join(repo, ".mozart"), { recursive: true });
    const out = await runAgent(
      new FakeAdapter(sc),
      req(repo, { permissions: PROFILES.planner, enforceWrites: { ignore: [".mozart/events.jsonl"] } }),
    );
    expect(out.result.outcome).toBe("completed");
    expect(out.result.violations).toBeUndefined();
  });

  it("forbids engineers from writing the ledger", async () => {
    const { isAllowedWrite } = await import("../../src/harness/profiles.ts");
    expect(isAllowedWrite(PROFILES.engineer, "src/x.ts")).toBe(true);
    expect(isAllowedWrite(PROFILES.engineer, ".mozart/backlog/stories/S-1.yaml")).toBe(false);
    // `**` covers dot-files (path.matchesGlob alone does not)
    expect(isAllowedWrite(PROFILES.engineer, ".gitignore")).toBe(true);
    expect(isAllowedWrite(PROFILES.engineer, ".github/workflows/ci.yml")).toBe(true);
    expect(isAllowedWrite(PROFILES.reviewer, "test/.fixtures/a.json")).toBe(true);
    expect(isAllowedWrite(PROFILES.reviewer, ".gitignore")).toBe(false);
  });
});
