import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AGY_NO_SHELL_NOTE, AgyStreamParser, agyArgs } from "../../src/harness/agy.ts";
import { ClaudeStreamParser, apiKeyOverrideNotes, claudeArgs } from "../../src/harness/claude-code.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import type { HarnessEvent, StreamParser } from "../../src/harness/types.ts";
import { extractFromText } from "../../src/result/extract.ts";

const fixture = (p: string) =>
  readFileSync(fileURLToPath(new URL(`../fixtures/transcripts/${p}`, import.meta.url)), "utf8")
    .trim()
    .split("\n");

function replay(parser: StreamParser, lines: string[]): HarnessEvent[] {
  return lines.flatMap((l) => parser.push(l));
}
const types = (evs: HarnessEvent[]) => evs.map((e) => e.type);

describe("ClaudeStreamParser", () => {
  it("parses a successful run", () => {
    const p = new ClaudeStreamParser("/work/repo");
    const evs = replay(p, fixture("claude-code/write-file.jsonl"));
    expect(evs[0]).toEqual({ type: "session", sessionId: "ca9dbc06-b7e6-4c25-8860-cc036eb671ac" });
    expect(evs).toContainEqual({ type: "file_change", path: "hello.txt" });
    expect(evs).toContainEqual({ type: "tool_result", tool: "Write", ok: true });
    expect(types(evs)).toContain("message");
    expect(p.reportedError()).toBeUndefined();
    expect(p.usage().costUsd).toBeCloseTo(0.0836, 3);
    expect(p.usage().outputTokens).toBe(288);
    const r = extractFromText(p.finalText());
    expect(r.ok && r.result.files_changed).toEqual(["hello.txt"]);
  });

  it("keeps the session on resume", () => {
    const p = new ClaudeStreamParser("/work/repo");
    replay(p, fixture("claude-code/resume.jsonl"));
    expect(p.sessionId()).toBe("ca9dbc06-b7e6-4c25-8860-cc036eb671ac");
    expect(extractFromText(p.finalText()).ok).toBe(true);
  });

  it("reports a budget error", () => {
    const p = new ClaudeStreamParser("/work/repo");
    replay(p, fixture("claude-code/budget-error.jsonl"));
    expect(p.reportedError()).toBe("Reached maximum budget ($0.001)");
    expect(p.usage().costUsd).toBeGreaterThan(0.001);
  });

  it("ignores garbage lines", () => {
    expect(new ClaudeStreamParser("/").push("not json")).toEqual([]);
  });
});

describe("AgyStreamParser", () => {
  it("parses a successful run", () => {
    const p = new AgyStreamParser("/work/repo");
    const evs = replay(p, fixture("agy/write-file.jsonl"));
    expect(evs[0]).toEqual({ type: "session", sessionId: "685bce88-54bf-473c-af68-ab050d46568f" });
    expect(evs).toContainEqual({
      type: "tool_call",
      tool: "write_file",
      input: { Path: "/work/repo/hello.txt" },
    });
    expect(evs).toContainEqual({ type: "file_change", path: "hello.txt" });
    expect(p.usage()).toEqual({ inputTokens: 12066 + 7401, outputTokens: 262 + 149 });
    expect(p.usage().costUsd).toBeUndefined();
    const r = extractFromText(p.finalText());
    expect(r.ok && r.result.status).toBe("done");
  });

  it("joins text deltas into the same text as the final response", () => {
    const p = new AgyStreamParser("/work/repo");
    const evs = replay(p, fixture("agy/write-file.jsonl"));
    const joined = evs.flatMap((e) => (e.type === "message" ? [e.text] : [])).join("");
    expect(joined).toBe(p.finalText());
  });

  it("records denied shell actions and the failed tool", () => {
    const p = new AgyStreamParser("/work/repo");
    const evs = replay(p, fixture("agy/shell-denied.jsonl"));
    expect(evs).toContainEqual({ type: "tool_result", tool: "run_command", ok: false });
    expect(p.deniedActions).toEqual(["command:Bash"]);
    expect(p.reportedError()).toBeUndefined();
    expect(extractFromText(p.finalText()).ok).toBe(false);
  });

  it("reports an error result", () => {
    const p = new AgyStreamParser("/work/repo");
    replay(p, fixture("agy/bad-model.jsonl"));
    expect(p.reportedError()).toMatch(/^invalid model selection/);
  });
});

describe("argument mapping", () => {
  const base = { cwd: "/r", prompt: "p", timeoutSec: 60 };
  it("claude planner restricts tools", () => {
    const a = claudeArgs({ ...base, permissions: PROFILES.planner, resumeSessionId: "s", budgetUsd: 0.5 });
    expect(a).toEqual(
      expect.arrayContaining(["--permission-mode", "default", "Write(.mozart/product/**)", "--resume", "s"]),
    );
    expect(a).not.toContain("Bash");
    expect(a.slice(-2)).toEqual(["--max-budget-usd", "0.5"]);
  });
  it("claude engineer gets edits and Bash", () => {
    const a = claudeArgs({ ...base, permissions: PROFILES.engineer, model: "m" });
    expect(a).toEqual(expect.arrayContaining(["acceptEdits", "Bash", "--model", "m"]));
  });
  it("agy engineer runs in auto mode inside the sandbox; planner in accept-edits", () => {
    expect(agyArgs({ ...base, permissions: PROFILES.engineer })).toEqual(
      expect.arrayContaining(["--mode", "auto", "--sandbox", "--print-timeout", "60s"]),
    );
    expect(agyArgs({ ...base, permissions: PROFILES.planner })).toEqual(
      expect.arrayContaining(["accept-edits"]),
    );
  });
  it("agy folds the system prompt into the prompt and resumes by conversation", () => {
    const a = agyArgs({ ...base, systemPrompt: "SYS", permissions: PROFILES.planner, resumeSessionId: "c1" });
    expect(a[1]).toBe(`SYS\n\n${AGY_NO_SHELL_NOTE}\n\n---\n\np`);
    expect(agyArgs({ ...base, systemPrompt: "SYS", permissions: PROFILES.engineer })[1]).toBe(
      "SYS\n\n---\n\np",
    );
    expect(a).toEqual(expect.arrayContaining(["--conversation", "c1"]));
  });
});

describe("apiKeyOverrideNotes", () => {
  it("is silent when no API key is set", () => {
    expect(apiKeyOverrideNotes({}, "claude.ai")).toEqual([]);
  });
  it("warns that an API key overrides the subscription login", () => {
    const [note] = apiKeyOverrideNotes({ ANTHROPIC_API_KEY: "x" }, "claude.ai");
    expect(note).toMatch(
      /ANTHROPIC_API_KEY set: runs bill the API per token, not your claude.ai subscription/,
    );
  });
  it("still notes API billing for other auth methods", () => {
    expect(apiKeyOverrideNotes({ ANTHROPIC_AUTH_TOKEN: "x" }, "api_key")).toEqual([
      "ANTHROPIC_AUTH_TOKEN set: runs bill the API per token",
    ]);
  });
});
