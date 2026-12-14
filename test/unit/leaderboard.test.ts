import { describe, expect, it } from "vitest";
import type { RunRecord, StoryStatus } from "../../src/ledger/schemas.ts";
import { armMatches, computeLeaderboard } from "../../src/report/leaderboard.ts";
import { story } from "../helpers/tmp.ts";

let seq = 0;
function run(p: Partial<RunRecord> & Pick<RunRecord, "kind" | "role" | "harness">): RunRecord {
  seq++;
  return {
    id: `R-${String(seq).padStart(6, "0")}`,
    agent: `${p.role}-1`,
    cwd: ".",
    started_at: `2026-12-13T10:${String(seq).padStart(2, "0")}:00Z`,
    outcome: "completed",
    status: "done",
    duration_ms: 1000,
    ...p,
  };
}

const hist = (...to: StoryStatus[]) =>
  to.map((t, i) => ({ at: `2026-12-13T1${i}:00Z`, from: "ready", to: t }));

describe("leaderboard", () => {
  it("credits a story to its first implement run and computes first pass per harness", () => {
    const stories = [
      story("S-001", { status: "done", estimate: 3, history: hist("in_progress", "in_review", "done") }),
      story("S-002", {
        status: "done",
        estimate: 1,
        history: hist("in_progress", "changes_requested", "in_progress", "done"),
      }),
      story("S-003", { status: "escalated", history: hist("in_progress", "failed", "escalated") }),
    ];
    const cc = { role: "engineer", harness: "claude-code", model: "sonnet" } as const;
    const runs = [
      run({
        ...cc,
        kind: "implement",
        story: "S-001",
        usage: { inputTokens: 1, outputTokens: 10, costUsd: 0.3 },
        cost_basis: "notional",
      }),
      run({
        role: "engineer",
        harness: "codex",
        kind: "implement",
        story: "S-002",
        usage: { inputTokens: 1, outputTokens: 20 },
        cost_basis: "unknown",
        duration_ms: 3000,
      }),
      // the fix run by another engineer does not move the story
      run({
        ...cc,
        kind: "implement",
        story: "S-002",
        usage: { inputTokens: 1, outputTokens: 5, costUsd: 0.1 },
        cost_basis: "notional",
      }),
      run({ ...cc, kind: "implement", story: "S-003", outcome: "failed" }),
      run({ role: "tester", harness: "opencode", kind: "review", story: "S-001", verdict: "pass" }),
      run({ role: "tester", harness: "opencode", kind: "review", story: "S-002", verdict: "fail" }),
      run({ role: "tester", harness: "opencode", kind: "review", story: "S-002", outcome: "failed" }),
      run({ role: "tester", harness: "opencode", kind: "review", story: "S-002", outcome: "cancelled" }),
      run({ role: "scrum_master", harness: "claude-code", kind: "backlog" }),
      run({ role: "scrum_master", harness: "claude-code", kind: "retro", outcome: "failed" }),
    ];
    stories[1]!.reviews = [
      {
        at: "x",
        cycle: 0,
        role: "tester",
        agent: "tester-1",
        run: runs[5]!.id,
        verdict: "fail",
        summary: "",
        findings: ["a", "b"],
      },
    ];
    const lb = computeLeaderboard(runs, stories);

    const ccRow = lb.implement.find((r) => r.harness === "claude-code")!;
    expect(ccRow).toMatchObject({
      model: "sonnet",
      stories: 2,
      done: 1,
      pointsDone: 3,
      firstPassRate: 1,
      escalations: 1,
      runs: 3,
      n: 2,
      tooFew: true,
      costBasis: "notional",
    });
    expect(ccRow.costUsd).toBeCloseTo(0.4);
    expect(ccRow.costPerPoint).toBeCloseTo(0.4 / 3);
    const codex = lb.implement.find((r) => r.harness === "codex")!;
    expect(codex).toMatchObject({
      stories: 1,
      done: 1,
      firstPassRate: 0,
      costBasis: "unknown",
      outputTokens: 20,
      meanDurationMs: 3000,
    });
    expect(codex.costPerPoint).toBeUndefined();

    expect(lb.review).toEqual([
      expect.objectContaining({
        role: "tester",
        harness: "opencode",
        n: 3,
        pass: 1,
        fail: 1,
        errors: 1,
        findingsPerReview: 2,
      }),
    ]);
    expect(lb.other).toEqual([
      expect.objectContaining({ role: "scrum_master", kinds: ["backlog", "retro"], successRate: 0.5 }),
    ]);
  });

  it("compares experiment arms, including arms with no story yet", () => {
    const stories = [
      story("S-001", {
        status: "done",
        estimate: 2,
        experiment: { id: "x", arm: "codex" },
        history: hist("done"),
      }),
      story("S-002", { status: "in_progress", estimate: 3, experiment: { id: "x", arm: "codex" } }),
    ];
    const runs = [
      run({ role: "engineer", harness: "codex", kind: "implement", story: "S-001", duration_ms: 500 }),
    ];
    const [x] = computeLeaderboard(runs, stories, [
      { id: "x", role: "engineer", arms: ["claude-code/sonnet", "codex"] },
    ]).experiments;
    expect(x!.arms).toEqual([
      expect.objectContaining({
        arm: "claude-code/sonnet",
        stories: 0,
        points: 0,
        tooFew: true,
        costBasis: "none",
      }),
      expect.objectContaining({
        arm: "codex",
        stories: 2,
        points: 5,
        done: 1,
        firstPassRate: 1,
        meanDurationMs: 500,
      }),
    ]);
  });

  it("matches arms by harness or harness/model", () => {
    expect(armMatches("codex", "codex", "gpt-5")).toBe(true);
    expect(armMatches("claude-code/sonnet", "claude-code", "sonnet")).toBe(true);
    expect(armMatches("claude-code/sonnet", "claude-code", "opus")).toBe(false);
    expect(armMatches("claude-code/sonnet", "claude-code", undefined)).toBe(false);
    expect(
      armMatches("opencode/github-copilot/claude-sonnet-5.5", "opencode", "github-copilot/claude-sonnet-5.5"),
    ).toBe(true);
    expect(armMatches("fake:/tmp/s.json/a", "fake:/tmp/s.json", "a")).toBe(true);
  });
});
