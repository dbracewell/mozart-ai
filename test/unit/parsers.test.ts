import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AGY_NO_SHELL_NOTE,
  AGY_READ_NOTE,
  AgyStreamParser,
  agyArgs,
  refusedReadsOnly,
} from "../../src/harness/agy.ts";
import { ClaudeStreamParser, apiKeyOverrideNotes, claudeArgs } from "../../src/harness/claude-code.ts";
import { CODEX_GIT_NOTE, CodexStreamParser, codexArgs } from "../../src/harness/codex.ts";
import {
  OpenCodeAdapter,
  OpenCodeStreamParser,
  openCodeModelProviders,
  openCodeArgs,
  openCodeConfig,
  openCodePermission,
  openCodeProviders,
} from "../../src/harness/opencode.ts";
import {
  CopilotAdapter,
  CopilotStreamParser,
  copilotArgs,
  copilotPermissionArgs,
  copilotShellRule,
  copilotSignedIn,
  copilotUsageFile,
} from "../../src/harness/copilot.ts";
import { isRateLimit } from "../../src/harness/process.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import type { HarnessEvent, StreamParser } from "../../src/harness/types.ts";
import { extractFromText } from "../../src/result/extract.ts";
import { tempDir } from "../helpers/tmp.ts";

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

  it("reports a usage limit from the API error, not the result's subtype", () => {
    const p = new ClaudeStreamParser("/work/repo");
    replay(p, fixture("claude-code/usage-limit.jsonl"));
    const err = p.reportedError()!;
    expect(err).toBe("usage_limit_reached, HTTP 429: You've hit your 5-hour limit · resets 9:20pm (UTC)");
    expect(isRateLimit(err)).toBe(true);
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
    expect(p.reportedError()).toBe("denied_actions: command:Bash"); // H4: refusal + empty reply = failure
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
      expect.arrayContaining([
        "--permission-mode",
        "default",
        "Edit(//r/.mozart/product/**)",
        "--resume",
        "s",
      ]),
    );
    expect(a).not.toContain("Bash");
    // Write(...) rules are never matched by Claude Code; Edit rules cover every file tool.
    expect(a.some((x) => x.startsWith("Write("))).toBe(false);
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
    expect(a[1]).toBe(`SYS\n\n${AGY_NO_SHELL_NOTE}\n\n${AGY_READ_NOTE}\n\n---\n\np`);
    expect(agyArgs({ ...base, systemPrompt: "SYS", permissions: PROFILES.engineer })[1]).toBe(
      `SYS\n\n${AGY_READ_NOTE}\n\n---\n\np`,
    );
    expect(a).toEqual(expect.arrayContaining(["--conversation", "c1"]));
  });
  it("tells refused reads apart from refused commands", () => {
    expect(refusedReadsOnly("denied_actions: read_file:ReadFile")).toBe(true);
    expect(refusedReadsOnly("denied_actions: read_file:ReadFile, read_file:ReadFile")).toBe(true);
    expect(refusedReadsOnly("denied_actions: read_file:ReadFile, command:Bash")).toBe(false);
    expect(refusedReadsOnly("denied_actions: command:Bash")).toBe(false);
    expect(refusedReadsOnly(undefined)).toBe(false);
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

describe("Claude live cost estimate (H1)", () => {
  it("estimates cost from per-message usage before the result record arrives", () => {
    const lines = fixture("claude-code/write-file.jsonl");
    const p = new ClaudeStreamParser("/work/repo");
    replay(
      p,
      lines.filter((l) => !l.includes('"type":"result"')),
    );
    const estimate = p.usage().costUsd!;
    expect(estimate).toBeGreaterThan(0);
    // The estimate is in the right range of the reported total ($0.0836).
    expect(estimate).toBeGreaterThan(0.0836 / 4);
    expect(estimate).toBeLessThan(0.0836 * 4);
    replay(
      p,
      lines.filter((l) => l.includes('"type":"result"')),
    );
    expect(p.usage().costUsd).toBeCloseTo(0.0836, 3);
  });

  it("counts a message's usage once when the CLI sends one record per content block", () => {
    // Claude Code 2.x (seen in the Phase 3 exit run): each content block of a message comes as its own
    // assistant record, repeating the message's usage. Summing per record overstated cost ~8x.
    const usage = {
      input_tokens: 2,
      cache_creation_input_tokens: 10000,
      cache_read_input_tokens: 80000,
      output_tokens: 10,
    };
    const rec = (id: string, content: unknown, out = 10) =>
      JSON.stringify({
        type: "assistant",
        message: { id, content: [content], usage: { ...usage, output_tokens: out } },
      });
    const p = new ClaudeStreamParser("/work/repo", "sonnet");
    const evs = replay(p, [
      rec("m1", { type: "text", text: "reading" }),
      rec("m1", { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }),
      rec("m1", { type: "tool_use", id: "t2", name: "Read", input: { file_path: "b" } }, 40),
      rec("m2", { type: "text", text: "done" }),
    ]);
    expect(p.usage()).toMatchObject({ inputTokens: 2 * 90002, outputTokens: 50 });
    const deltas = evs.flatMap((e) => (e.type === "usage" ? [e.inputTokens] : []));
    expect(deltas.reduce((a, b) => a + b, 0)).toBe(2 * 90002);
    const one = new ClaudeStreamParser("/work/repo", "sonnet");
    replay(one, [rec("m1", { type: "text", text: "x" }, 40), rec("m2", { type: "text", text: "y" })]);
    expect(p.usage().costUsd).toBeCloseTo(one.usage().costUsd!, 6);
  });

  it("emits running estimates on usage events", () => {
    const p = new ClaudeStreamParser("/work/repo", "sonnet");
    const evs = replay(p, fixture("claude-code/budget-error.jsonl"));
    const firstUsage = evs.find((e) => e.type === "usage" && e.inputTokens > 0);
    expect(firstUsage && firstUsage.type === "usage" && firstUsage.costUsd).toBeGreaterThan(0.001);
  });
});

describe("pricing and version pins", async () => {
  const { priceFor, estimateCost, FALLBACK_PRICE } = await import("../../src/harness/pricing.ts");
  const { versionNote } = await import("../../src/harness/probe.ts");
  it("prices aliases and full ids", () => {
    expect(priceFor("sonnet").output).toBe(10);
    expect(priceFor("claude-opus-5-5").input).toBe(4);
    expect(priceFor("claude-haiku-5-5").output).toBe(0.5);
    expect(priceFor("something-new")).toBe(FALLBACK_PRICE);
    expect(estimateCost("sonnet", { input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 })).toBeCloseTo(
      2 + 10 + 0.1 + 2.5,
    );
  });
  it("warns outside the tested range", () => {
    const r = { min: "2.1.0", below: "2.2.0" };
    expect(versionNote("2.1.346", r)).toBeUndefined();
    expect(versionNote("2.2.0", r)).toMatch(/outside the tested range/);
    expect(versionNote("1.9.9", r)).toMatch(/outside/);
    expect(versionNote(undefined, r)).toBe("version unknown");
  });
});

describe("command allow-lists", () => {
  const base = { cwd: "/w", prompt: "p", timeoutSec: 1 };
  it("limits Claude engineers to the project's commands plus git and safe tools", () => {
    const a = claudeArgs({
      ...base,
      permissions: PROFILES.engineer,
      allowedCommands: ["npm test", "npm install"],
    });
    expect(a).toContain("Bash(npm test:*)");
    expect(a).toContain("Bash(npm install:*)");
    expect(a).toContain("Bash(git commit:*)");
    expect(a).not.toContain("Bash");
  });
  it("keeps plain Bash when no commands are configured", () => {
    expect(claudeArgs({ ...base, permissions: PROFILES.engineer })).toContain("Bash");
  });
  it("gives planners no shell at all", () => {
    const a = claudeArgs({ ...base, permissions: PROFILES.planner, allowedCommands: ["npm test"] });
    expect(a.some((x) => x.startsWith("Bash"))).toBe(false);
  });
});

describe("CodexStreamParser", () => {
  it("parses a text-only run", () => {
    const p = new CodexStreamParser("/work/repo");
    const evs = replay(p, fixture("codex/01-text.jsonl"));
    expect(evs[0]).toEqual({ type: "session", sessionId: "01a27103-1649-73f2-a935-015b6ad5a482" });
    expect(p.finalText()).toBe("hello");
    expect(p.usage()).toEqual({ inputTokens: 14020, outputTokens: 5 });
    expect(p.reportedError()).toBeUndefined();
  });

  it("reports commands and patches, with paths relative to the worktree", () => {
    const shell = replay(new CodexStreamParser("/work/repo"), fixture("codex/02-edit-shell.jsonl"));
    expect(shell).toContainEqual({
      type: "tool_call",
      tool: "shell",
      input: { command: "/bin/zsh -lc 'ls notes'" },
    });
    expect(shell).toContainEqual({ type: "tool_result", tool: "shell", ok: true });
    const p = new CodexStreamParser("/work/repo");
    const evs = replay(p, fixture("codex/05-resume-patch.jsonl"));
    expect(evs).toContainEqual({ type: "file_change", path: "README.md" });
    expect(types(evs).filter((t) => t === "message")).toHaveLength(2);
    expect(p.finalText()).toBe("BANANA"); // the last message, not the narration before it
  });

  it("names MCP tool calls like Claude Code does", () => {
    const evs = replay(new CodexStreamParser("/work/repo"), fixture("codex/06-mcp.jsonl"));
    expect(evs).toContainEqual({
      type: "tool_call",
      tool: "mcp__mozart-memory__search_memory",
      input: { query: "body limit 413", limit: 2 },
    });
    expect(evs).toContainEqual({ type: "tool_result", tool: "mcp__mozart-memory__search_memory", ok: true });
  });

  it("reports a failed turn, and ignores warnings", () => {
    const p = new CodexStreamParser("/work/repo");
    const evs = replay(p, fixture("codex/07-error.jsonl"));
    expect(p.reportedError()).toBe(
      "The 'no-such-model' model is not supported when using Codex with a ChatGPT account.",
    );
    expect(evs.filter((e) => e.type === "error")).toHaveLength(1); // the metadata warning is not an error
  });
});

describe("Codex arguments", () => {
  it("maps profiles to sandboxes, the system prompt to developer instructions, and resumes", async () => {
    const { tempRepo } = await import("../helpers/tmp.ts");
    const repo = tempRepo();
    const eng = codexArgs({
      cwd: repo,
      prompt: "p",
      permissions: PROFILES.engineer,
      timeoutSec: 60,
      systemPrompt: 'Say "hi"',
    });
    expect(eng.slice(0, 4)).toEqual(["exec", "--json", "--ignore-user-config", "--skip-git-repo-check"]);
    expect(eng).toContain('sandbox_mode="workspace-write"');
    expect(eng).toContain("sandbox_workspace_write.network_access=true");
    expect(eng.find((a) => a.startsWith("developer_instructions="))).toMatch(
      /^developer_instructions="Say \\"hi\\"/,
    );
    expect(eng.at(-1)).toBe("-");
    const audit = codexArgs({
      cwd: repo,
      prompt: "p",
      permissions: PROFILES.auditor,
      timeoutSec: 60,
      resumeSessionId: "t-1",
    });
    expect(audit).toContain('sandbox_mode="read-only"');
    expect(audit.slice(-3)).toEqual(["resume", "t-1", "-"]);
    expect(audit.join(" ")).not.toContain("network_access");
  });

  it("tells writing roles that Mozart commits for them", () => {
    const eng = codexArgs({ cwd: "/w", prompt: "p", permissions: PROFILES.engineer, timeoutSec: 60 });
    expect(eng.find((a) => a.startsWith("developer_instructions="))).toContain(
      "do not run git add or git commit",
    );
    const audit = codexArgs({ cwd: "/w", prompt: "p", permissions: PROFILES.auditor, timeoutSec: 60 });
    expect(audit.some((a) => a.startsWith("developer_instructions="))).toBe(false);
    expect(CODEX_GIT_NOTE).toMatch(/Mozart commits them/);
  });

  it("turns the run's MCP config into approved servers", async () => {
    const { tempDir } = await import("../helpers/tmp.ts");
    const { writeFileSync } = await import("node:fs");
    const f = `${tempDir()}/mcp.json`;
    writeFileSync(
      f,
      JSON.stringify({
        mcpServers: {
          "mozart-memory": {
            command: "/bin/node",
            args: ["m.ts", "--repo", "/r"],
            env: { MOZART_RUN_ID: "R-000001" },
          },
        },
      }),
    );
    const a = codexArgs({
      cwd: "/w",
      prompt: "p",
      permissions: PROFILES.auditor,
      timeoutSec: 60,
      mcpConfig: f,
    });
    expect(a).toContain('mcp_servers.mozart-memory.command="/bin/node"');
    expect(a).toContain('mcp_servers.mozart-memory.args=["m.ts","--repo","/r"]');
    expect(a).toContain('mcp_servers.mozart-memory.env={"MOZART_RUN_ID"="R-000001"}');
    expect(a).toContain('mcp_servers.mozart-memory.default_tools_approval_mode="approve"');
  });
});

describe("OpenCodeStreamParser", () => {
  it("parses a text-only run with its cost", () => {
    const p = new OpenCodeStreamParser("/work/repo");
    const evs = replay(p, fixture("opencode/01-text.jsonl"));
    expect(evs[0]).toEqual({ type: "session", sessionId: "ses_d8e7c9b77ffed6x3cZL3biz2V5" });
    expect(p.finalText()).toBe("hello");
    expect(p.usage().costUsd).toBeCloseTo(0.0166621);
    expect(p.usage().inputTokens).toBeGreaterThan(4); // cache reads count as input
    expect(p.reportedError()).toBeUndefined();
  });

  it("reports writes and edits relative to the worktree, and the last step's text", () => {
    const p = new OpenCodeStreamParser("/work/repo");
    const evs = replay(p, fixture("opencode/03-edit.jsonl"));
    expect(evs).toContainEqual({ type: "file_change", path: "notes/hi.txt" });
    expect(evs).toContainEqual({ type: "tool_result", tool: "shell", ok: true });
    expect(p.finalText()).toBe("APPLE");
    const r = replay(new OpenCodeStreamParser("/work/repo"), fixture("opencode/04-resume.jsonl"));
    expect(r.filter((e) => e.type === "file_change")).toEqual([
      { type: "file_change", path: "notes/hi.txt" },
    ]);
  });

  it("reports refused commands as failed tool calls", () => {
    const evs = replay(new OpenCodeStreamParser("/work/repo"), fixture("opencode/02-denied.jsonl"));
    expect(evs.filter((e) => e.type === "tool_result" && !e.ok)).toHaveLength(2);
    expect(evs.filter((e) => e.type === "file_change")).toHaveLength(0);
  });

  it("reports an error event", () => {
    const p = new OpenCodeStreamParser("/work/repo");
    replay(p, fixture("opencode/06-error.jsonl"));
    expect(p.reportedError()).toBe("Model unavailable: github-copilot/no-such-model");
  });
});

describe("OpenCode arguments and config", () => {
  it("maps profiles to permissions", () => {
    expect(openCodePermission(PROFILES.engineer)).toEqual({ edit: "allow", bash: "allow" });
    expect(openCodePermission(PROFILES.auditor).edit).toBe("deny");
    const planner = openCodePermission(PROFILES.planner);
    expect(planner.edit).toBe("allow"); // writes are checked after the run
    expect(planner.bash["*"]).toBe("deny");
    expect(planner.bash["git status *"]).toBe("allow");
    expect(planner.bash["git commit"]).toBeUndefined();
    const limited = openCodePermission(PROFILES.engineer, ["npm test"]);
    expect(Object.keys(limited.bash)[0]).toBe("*"); // the last matching rule wins: the catch-all first
    expect(limited.bash["npm test *"]).toBe("allow");
    expect(limited.bash["git commit *"]).toBe("allow");
  });

  it("puts the system prompt in an instructions file and the MCP servers in the config", async () => {
    const { tempDir } = await import("../helpers/tmp.ts");
    const dir = tempDir();
    writeFileSync(
      `${dir}/mcp.json`,
      JSON.stringify({ mcpServers: { m: { command: "/bin/node", args: ["m.ts"], env: { X: "1" } } } }),
    );
    const cfg = openCodeConfig(
      {
        cwd: "/w",
        prompt: "p",
        permissions: PROFILES.engineer,
        timeoutSec: 60,
        systemPrompt: "Be brief.",
        mcpConfig: `${dir}/mcp.json`,
      },
      dir,
    );
    expect(readFileSync(cfg.instructions[0], "utf8")).toBe("Be brief.");
    expect(cfg.mcp).toEqual({
      m: { type: "local", command: ["/bin/node", "m.ts"], environment: { X: "1" }, enabled: true },
    });
    const args = openCodeArgs({
      cwd: "/w",
      prompt: "secret prompt",
      permissions: PROFILES.engineer,
      timeoutSec: 60,
      model: "github-copilot/x",
      resumeSessionId: "ses_1",
    });
    expect(args).toEqual([
      "run",
      "--standalone",
      "--format",
      "json",
      "--model",
      "github-copilot/x",
      "--session",
      "ses_1",
    ]);
  });

  it("reads the providers from `opencode auth list`", () => {
    expect(openCodeProviders("GitHub Copilot  GitHub Copilot              stored\n")).toEqual([
      "GitHub Copilot",
    ]);
    expect(openCodeProviders("\x1b[32m●\x1b[0m  Anthropic  api\nsome header\n")).toEqual(["Anthropic"]);
    expect(openCodeProviders("")).toEqual([]);
  });

  it("reads the providers of the models `opencode models` lists", () => {
    expect(
      openCodeModelProviders(
        "ollama/qwen3-coder:30b\nollama/llama3.3\nlmstudio/qwen/qwen3-8b\n\nsome log line\n",
      ),
    ).toEqual(["ollama", "lmstudio"]);
    expect(openCodeModelProviders("")).toEqual([]);
  });

  // A stand-in `opencode`: `auth list` prints the given credentials, `models` the given models.
  const fakeOpenCode = (auth: string, models: string): string => {
    const dir = tempDir();
    const bin = join(dir, "opencode");
    writeFileSync(
      bin,
      `#!/bin/sh\ncase "$1" in\n  --version) echo 2.5.1 ;;\n  auth) printf '${auth}' ;;\n  models) printf '${models}' ;;\nesac\n`,
      { mode: 0o755 },
    );
    return bin;
  };

  it("is ready with a signed-in provider, or with only a configured one such as a local model", async () => {
    const signedIn = await new OpenCodeAdapter(
      fakeOpenCode("GitHub Copilot  GitHub Copilot  stored\\n", ""),
    ).probe();
    expect(signedIn.authenticated).toBe(true);
    expect(signedIn.notes).toContain("providers: GitHub Copilot");

    const local = await new OpenCodeAdapter(fakeOpenCode("", "ollama/qwen3-coder:30b\\n")).probe();
    expect(local.authenticated).toBe(true);
    expect(local.notes).toContain("configured providers: ollama (no sign-in needed)");

    const none = await new OpenCodeAdapter(fakeOpenCode("", "")).probe();
    expect(none.authenticated).toBe(false);
    expect(none.notes.join(" ")).toMatch(/opencode auth login/);
  });
});

describe("CopilotStreamParser", () => {
  it("parses a text-only run: session, last message, output tokens", () => {
    const p = new CopilotStreamParser("/work/repo");
    const evs = replay(p, fixture("copilot/01-text.jsonl"));
    expect(evs[0]).toMatchObject({ type: "session" });
    expect(p.sessionId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(p.finalText()).toBe("BANANA, remembered.");
    expect(p.usage().outputTokens).toBeGreaterThan(0);
    expect(p.reportedError()).toBeUndefined();
  });

  it("reports file writes relative to the worktree and shell calls", () => {
    const p = new CopilotStreamParser("/work/repo");
    const evs = replay(p, fixture("copilot/02-edit.jsonl"));
    expect(evs).toContainEqual({ type: "file_change", path: "hello.txt" });
    expect(evs).toContainEqual({ type: "tool_result", tool: "bash", ok: true });
    expect(evs).toContainEqual({ type: "tool_result", tool: "create", ok: true });
    expect(p.finalText()).toMatch(/^I created `hello.txt`/);
  });

  it("keeps the session id of a resumed run", () => {
    const first = new CopilotStreamParser("/work/repo");
    replay(first, fixture("copilot/01-text.jsonl"));
    const resumed = new CopilotStreamParser("/work/repo");
    replay(resumed, fixture("copilot/03-resume.jsonl"));
    expect(resumed.sessionId()).toBe(first.sessionId());
    expect(resumed.finalText()).toMatch(/BANANA/);
  });

  it("reports refused commands as failed tool calls", () => {
    const evs = replay(new CopilotStreamParser("/work/repo"), fixture("copilot/04-denied.jsonl"));
    const results = evs.filter((e) => e.type === "tool_result");
    expect(results.map((e) => e.type === "tool_result" && e.ok)).toEqual([true, true, false]);
  });

  it("reports a session error", () => {
    const p = new CopilotStreamParser("/work/repo");
    replay(p, fixture("copilot/05-error.jsonl"));
    expect(p.reportedError()).toBe('Execution failed: Model "no-such-model" is not available.');
  });

  it("reads the token totals from --usage-output-file", () => {
    const path = fileURLToPath(new URL("../fixtures/transcripts/copilot/usage.json", import.meta.url));
    expect(copilotUsageFile(path)).toEqual({ inputTokens: 50464, outputTokens: 347 });
    expect(copilotUsageFile("/nonexistent")).toBeUndefined();
  });
});

describe("Copilot arguments and permissions", () => {
  const rules = (args: string[], flag: string) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));

  it("turns command prefixes into rules by name, or name and subcommand", () => {
    expect(copilotShellRule("npm test")).toBe("shell(npm test)");
    expect(copilotShellRule("node bin/todo.js")).toBe("shell(node)");
    expect(copilotShellRule("git status")).toBe("shell(git status)");
    expect(copilotShellRule("npm --version")).toBe("shell(npm)");
    expect(copilotShellRule("  ")).toBeUndefined();
  });

  it("maps profiles to write and shell rules", () => {
    const eng = copilotPermissionArgs(PROFILES.engineer, "/w");
    expect(rules(eng, "--allow-tool")).toEqual(["write", "shell", "shell(mkdir)"]);
    expect(rules(eng, "--deny-tool")).toEqual(["write(/w/.mozart/**)"]);

    const planner = copilotPermissionArgs(PROFILES.planner, "/w/");
    expect(rules(planner, "--allow-tool")).toContain("write(/w/.mozart/product/**)");
    expect(rules(planner, "--allow-tool")).not.toContain("write");
    expect(rules(planner, "--allow-tool")).toContain("shell(git status)");
    expect(rules(planner, "--allow-tool")).not.toContain("shell(git commit)");

    const auditor = copilotPermissionArgs(PROFILES.auditor, "/w");
    expect(rules(auditor, "--allow-tool")).not.toContain("shell(mkdir)");

    const limited = copilotPermissionArgs(PROFILES.engineer, "/w", ["npm test", "npx tsc"]);
    expect(rules(limited, "--allow-tool")).toEqual(
      expect.arrayContaining(["shell(npm test)", "shell(npx)", "shell(git commit)", "shell(mkdir)"]),
    );
    expect(rules(limited, "--allow-tool")).not.toContain("shell");
  });

  it("puts the system prompt before the prompt, except when resuming", () => {
    const req = { cwd: "/w", prompt: "Do it.", permissions: PROFILES.engineer, timeoutSec: 60 };
    const a = copilotArgs({ ...req, systemPrompt: "Be brief.", model: "claude-sonnet-5.5" }, "/r/u.json");
    expect(a.slice(0, 2)).toEqual(["-p", "Be brief.\n\n---\n\nDo it."]);
    expect(a).toEqual(expect.arrayContaining(["--output-format", "json", "--no-ask-user"]));
    expect(a.slice(-4)).toEqual(["--model", "claude-sonnet-5.5", "--usage-output-file", "/r/u.json"]);
    const r = copilotArgs({ ...req, systemPrompt: "Be brief.", resumeSessionId: "abc" });
    expect(r[1]).toBe("Do it.");
    expect(r).toContain("--resume=abc");
  });

  it("loads the run's MCP servers and allows their tools", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({ mcpServers: { "mozart-memory": { command: "node" } } }),
    );
    const a = copilotArgs({
      cwd: "/w",
      prompt: "p",
      permissions: PROFILES.engineer,
      timeoutSec: 60,
      mcpConfig: join(dir, "mcp.json"),
    });
    expect(a).toEqual(expect.arrayContaining(["--additional-mcp-config", `@${join(dir, "mcp.json")}`]));
    expect(rules(a, "--allow-tool")).toContain("mozart-memory");
  });

  it("tells signed in from signed out by the unknown-model probe", () => {
    expect(copilotSignedIn('{"message":"Execution failed: Model \\"x\\" is not available."}')).toBe(true);
    expect(copilotSignedIn('Execution failed: Model "x" is not available.')).toBe(true);
    expect(copilotSignedIn("Error: No authentication information found. Run copilot login.")).toBe(false);
    expect(copilotSignedIn("something else")).toBeUndefined();
  });

  it("probes the version and the sign-in", async () => {
    const fake = (out: string): string => {
      const bin = join(tempDir(), "copilot");
      writeFileSync(
        bin,
        `#!/bin/sh\ncase "$1" in\n  --version) echo "GitHub Copilot CLI 1.0.127." ;;\n  *) echo '${out}'; exit 1 ;;\nesac\n`,
        {
          mode: 0o755,
        },
      );
      return bin;
    };
    const ok = await new CopilotAdapter(fake('Model "mozart-probe-no-such-model" is not available.')).probe();
    expect(ok).toMatchObject({
      installed: true,
      version: "1.0.127",
      authenticated: true,
      costBasis: "unknown",
    });
    const out = await new CopilotAdapter(fake("Please run copilot login to authenticate.")).probe();
    expect(out.authenticated).toBe(false);
    expect(out.notes.join(" ")).toMatch(/copilot login/);
    expect((await new CopilotAdapter("/nonexistent/copilot").probe()).installed).toBe(false);
  });
});

describe("filterEnv", () => {
  it("never passes the calling Claude Code session's variables to a run", async () => {
    const { filterEnv } = await import("../../src/harness/process.ts");
    const env = filterEnv(
      {
        PATH: "/bin",
        CLAUDE_CODE_SESSION_ID: "s",
        CLAUDE_CODE_MESSAGING_TOKEN: "t",
        CLAUDE_PID: "1",
        CLAUDE_CODE_EXECPATH: "/x",
        CLAUDE_CODE_OAUTH_TOKEN: "tok",
        CLAUDE_CODE_USE_BEDROCK: "1",
      },
      ["CLAUDE_"],
    );
    expect(Object.keys(env).sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "PATH"]);
  });
});

describe("web search", () => {
  const req = { cwd: "/w", prompt: "p", timeoutSec: 60 };
  it.each(["planner", "engineer", "reviewer", "auditor"] as const)("is on for a %s", (name) => {
    const r = { ...req, permissions: PROFILES[name], allowedCommands: ["npm test"] };
    const claude = claudeArgs(r);
    expect(claude).toContain("WebSearch");
    expect(claude).not.toContain("WebFetch");
    expect(codexArgs(r)).toContain('web_search="live"');
    expect(openCodeConfig(r).permission.websearch).toBe("allow");
    const copilot = copilotArgs(r).join(" ");
    // the search tool alone, not the GitHub server's others
    expect(copilot).toContain("--add-github-mcp-tool web_search --allow-tool github-mcp-server(web_search)");
    expect(copilot).not.toMatch(/--allow-tool github-mcp-server( |$)/);
  });

  it("shows a Codex search with its query, known when it is done", () => {
    const p = new CodexStreamParser("/w");
    const item = { id: "item_1", type: "web_search" };
    expect(p.push(JSON.stringify({ type: "item.started", item: { ...item, query: "" } }))).toEqual([]);
    expect(p.push(JSON.stringify({ type: "item.completed", item: { ...item, query: "node" } }))).toEqual([
      { type: "tool_call", tool: "web_search", input: { query: "node" } },
      { type: "tool_result", tool: "web_search", ok: true },
    ]);
  });
});
