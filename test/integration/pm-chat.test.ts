import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { displayText, runPmChat } from "../../src/chat/pm-chat.ts";
import { FakeAdapter } from "../../src/harness/fake.ts";
import { tempDir, tempRepo, writeScenario } from "../helpers/tmp.ts";

const block = (o: Record<string, unknown>) => "```json\n" + JSON.stringify(o) + "\n```";
const ask = (q: string): FakeTurn => ({
  steps: [{ emit: "usage", input: 100, output: 10, cost: 0.01 }],
  final: `${q}\n\n${block({ status: "needs_input", summary: "interviewing", questions: [q] })}`,
});
const writeUp: FakeTurn = {
  steps: [
    { write: ".mozart/product/vision.md", content: "# Vision\nA TODO app for one person.\n" },
    { write: ".mozart/product/features.md", content: "# Features\n## F-1 Add items (must)\n- Given...\n" },
  ],
  final: `I wrote the vision and features; please review.\n\n${block({
    status: "done",
    summary: "drafted",
    artifacts: [".mozart/product/vision.md", ".mozart/product/features.md"],
  })}`,
};

function io(answers: string[]) {
  const output = new PassThrough();
  let text = "";
  output.on("data", (d) => (text += d));
  return { input: Readable.from(answers.map((a) => a + "\n")), output, text: () => text };
}

describe("pm chat", () => {
  it("interviews, then drafts vision and features", async () => {
    const repo = tempRepo();
    const sc = writeScenario(tempDir(), {
      turns: [ask("What problem are we solving?"), ask("Who uses it?"), writeUp],
    });
    const s = io(["I keep forgetting tasks", "Just me"]);
    const res = await runPmChat({ repo, adapter: new FakeAdapter(sc), ...s });
    expect(res).toMatchObject({ status: "drafted", turns: 3, violations: [] });
    expect(res.usage.costUsd).toBeCloseTo(0.02);
    expect(readFileSync(join(repo, ".mozart/product/features.md"), "utf8")).toMatch(/F-1/);
    expect(s.text()).toMatch(/PM: What problem are we solving\?/);
    expect(s.text()).not.toMatch(/needs_input/);
    const events = readFileSync(join(repo, ".mozart/pm-chat.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.map((e) => e.type)).toEqual([
      "pm.turn",
      "human.answer",
      "pm.turn",
      "human.answer",
      "pm.turn",
      "features.drafted",
    ]);
  });

  it("passes the human's answer and wraps up on /done", async () => {
    const repo = tempRepo();
    const sc = writeScenario(tempDir(), {
      turns: [ask("What problem?"), { ...writeUp, when: "asked you to wrap up" }],
    });
    const res = await runPmChat({ repo, adapter: new FakeAdapter(sc), ...io(["/done"]) });
    expect(res).toMatchObject({ status: "drafted", turns: 2 });
  });

  it("stops on /quit and on end of input", async () => {
    const repo = tempRepo();
    const sc = writeScenario(tempDir(), { turns: [ask("What problem?")] });
    expect((await runPmChat({ repo, adapter: new FakeAdapter(sc), ...io(["/quit"]) })).status).toBe("quit");
    expect((await runPmChat({ repo, adapter: new FakeAdapter(sc), ...io([]) })).status).toBe("quit");
  });

  it("flags writes outside .mozart/product", async () => {
    const repo = tempRepo();
    const sneaky: FakeTurn = { ...writeUp, steps: [...writeUp.steps, { write: "src/app.ts", content: "x" }] };
    const sc = writeScenario(tempDir(), { turns: [sneaky] });
    const s = io([]);
    const res = await runPmChat({ repo, adapter: new FakeAdapter(sc), ...s });
    expect(res.violations).toEqual(["src/app.ts"]);
    expect(s.text()).toMatch(/warning: the PM changed files outside/);
  });

  it("fails cleanly when the PM never returns a result block", async () => {
    const repo = tempRepo();
    const sc = writeScenario(tempDir(), { turns: [{ steps: [], final: "chatty but no block" }] });
    const res = await runPmChat({ repo, adapter: new FakeAdapter(sc), ...io([]) });
    expect(res).toMatchObject({ status: "failed", error: "no fenced JSON block found" });
  });

  it("strips the result block from what the human sees", () => {
    expect(displayText(`Hi there.\n\n${block({ status: "needs_input", summary: "x" })}\n`)).toBe("Hi there.");
  });
});

describe("mozart CLI", () => {
  const cli = join(import.meta.dirname, "../../src/cli/mozart.ts");
  it("runs chat pm end to end on the fake harness", async () => {
    const repo = tempRepo();
    const sc = writeScenario(tempDir(), { turns: [writeUp] });
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [
      cli,
      "chat",
      "pm",
      "--harness",
      `fake:${sc}`,
      "--cwd",
      repo,
    ]);
    expect(stdout).toMatch(/Drafted \.mozart\/product\/vision\.md/);
    expect(stderr).toMatch(/drafted after 1 turn/);
  });

  it("runs one engineer turn and prints JSON", async () => {
    const repo = tempRepo();
    const sc = writeScenario(tempDir(), {
      turns: [{ steps: [], final: block({ status: "done", summary: "ok" }) }],
    });
    const { stdout } = await promisify(execFile)(process.execPath, [
      cli,
      "agent",
      "--harness",
      `fake:${sc}`,
      "--prompt",
      "x",
      "--cwd",
      repo,
    ]);
    expect(JSON.parse(stdout)).toMatchObject({ outcome: "completed", agentResult: { status: "done" } });
  });
});
