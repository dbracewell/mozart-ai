// Codex CLI adapter: `codex exec --json`, the prompt on stdin.
// Stream format observed with codex-cli 0.167.2 (see test/fixtures/transcripts/codex/):
//   {type:"thread.started",thread_id}
//   {type:"turn.started"}
//   {type:"item.started"|"item.completed",item:{id,type,...}} where item.type is
//      agent_message {text} | command_execution {command,aggregated_output,exit_code,status}
//      | file_change {changes:[{path,kind}],status} | mcp_tool_call {server,tool,arguments,result,error,status}
//      | error {message} (a warning: the turn goes on)
//   {type:"turn.completed",usage:{input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens}}
//   {type:"error",message} then {type:"turn.failed",error:{message}}
// A ChatGPT sign-in reports tokens but no cost.
import { readFileSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { execProbe, firstVersion, versionNote, type TestedRange } from "./probe.ts";
import { spawnRun } from "./process.ts";
import type {
  Capabilities,
  HarnessAdapter,
  HarnessEvent,
  PermissionProfile,
  RunHandle,
  RunRequest,
  StreamParser,
  Usage,
} from "./types.ts";

type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export class CodexStreamParser implements StreamParser {
  private readonly cwd: string;
  private messages: string[] = [];
  private session: string | undefined;
  private total: Usage = { inputTokens: 0, outputTokens: 0 };
  private error: string | undefined;

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  push(line: string): HarnessEvent[] {
    let rec: Rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return [];
    }
    const evs: HarnessEvent[] = [];
    switch (rec.type) {
      case "thread.started":
        if (rec.thread_id) {
          this.session = rec.thread_id;
          evs.push({ type: "session", sessionId: rec.thread_id });
        }
        break;
      case "item.started":
      case "item.completed":
        evs.push(...this.item(rec.item ?? {}, rec.type === "item.completed"));
        break;
      case "turn.completed": {
        const u = rec.usage ?? {};
        const ev = { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 };
        this.total = {
          inputTokens: this.total.inputTokens + ev.inputTokens,
          outputTokens: this.total.outputTokens + ev.outputTokens,
        };
        evs.push({ type: "usage", ...ev });
        break;
      }
      case "error":
        if (typeof rec.message === "string") evs.push({ type: "error", message: rec.message });
        break;
      case "turn.failed":
        this.error = String(rec.error?.message ?? "turn failed").split("\n")[0];
        break;
    }
    return evs;
  }

  private item(it: Rec, done: boolean): HarnessEvent[] {
    switch (it.type) {
      case "agent_message":
        if (!done || typeof it.text !== "string") return [];
        this.messages.push(it.text);
        return [{ type: "message", text: it.text }];
      case "command_execution":
        return done
          ? [{ type: "tool_result", tool: "shell", ok: it.exit_code === 0 }]
          : [{ type: "tool_call", tool: "shell", input: { command: it.command } }];
      case "mcp_tool_call": {
        const tool = `mcp__${it.server}__${it.tool}`;
        return done
          ? [{ type: "tool_result", tool, ok: !it.error && it.status === "completed" }]
          : [{ type: "tool_call", tool, input: it.arguments }];
      }
      case "web_search":
        // The query is known only once the search is done.
        return done
          ? [
              { type: "tool_call", tool: "web_search", input: { query: it.query } },
              { type: "tool_result", tool: "web_search", ok: true },
            ]
          : [];
      case "file_change": {
        if (!done) return [{ type: "tool_call", tool: "apply_patch", input: { changes: it.changes } }];
        const evs: HarnessEvent[] = [
          { type: "tool_result", tool: "apply_patch", ok: it.status === "completed" },
        ];
        if (it.status === "completed")
          for (const c of it.changes ?? [])
            if (typeof c.path === "string")
              evs.push({
                type: "file_change",
                path: isAbsolute(c.path) ? relative(this.cwd, c.path) : c.path,
              });
        return evs;
      }
      default:
        return []; // warnings (type "error" items), reasoning, plans
    }
  }

  /** The last message: earlier ones narrate ("I'll create the file..."). */
  finalText(): string {
    return this.messages.at(-1) ?? "";
  }
  sessionId(): string | undefined {
    return this.session;
  }
  usage(): Usage {
    return this.total;
  }
  reportedError(): string | undefined {
    return this.error;
  }
}

/** TOML for a -c value: JSON strings and arrays are valid TOML; objects become inline tables. */
function toml(v: unknown): string {
  if (v && typeof v === "object" && !Array.isArray(v))
    return `{${Object.entries(v)
      .map(([k, x]) => `${JSON.stringify(k)}=${toml(x)}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/**
 * A run's MCP config (the Claude Code JSON shape Mozart writes, see runner.ts) as Codex -c overrides.
 * Codex asks before every MCP tool call and `approval_policy="never"` turns that into a refusal, so
 * the servers' tools are approved up front (they are Mozart's own, read-mostly).
 */
export function codexMcpArgs(mcpConfig: string): string[] {
  const cfg = JSON.parse(readFileSync(mcpConfig, "utf8")) as {
    mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>;
  };
  const out: string[] = [];
  for (const [name, s] of Object.entries(cfg.mcpServers ?? {})) {
    // -c splits its dotted path itself: a bare key (as the capture used) where TOML allows one.
    const key = `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(name) ? name : toml(name)}`;
    out.push("-c", `${key}.command=${toml(s.command)}`);
    if (s.args?.length) out.push("-c", `${key}.args=${toml(s.args)}`);
    if (s.env && Object.keys(s.env).length) out.push("-c", `${key}.env=${toml(s.env)}`);
    out.push("-c", `${key}.default_tools_approval_mode="approve"`);
  }
  return out;
}

/**
 * Permission profile → Codex sandbox. Codex cannot restrict writes by path, so writes are enforced after
 * the run (as for agy). Roles that run builds and tests get network access, which is also what lets a
 * test listen on 127.0.0.1 (the default workspace-write sandbox refuses it with EPERM).
 */
export function codexSandboxArgs(p: PermissionProfile): string[] {
  if (!p.writePaths.length) return ["-c", 'sandbox_mode="read-only"'];
  const args = ["-c", 'sandbox_mode="workspace-write"'];
  if (p.shell === "build_test") args.push("-c", "sandbox_workspace_write.network_access=true");
  return args;
}

/**
 * Codex's workspace-write sandbox keeps every `.git` directory read-only (observed with 0.167.2: `git add`
 * fails on index.lock, even with the git directory in writable_roots), so agents cannot commit. Mozart
 * commits what an implement run leaves (engine.ts), and the agent is told so up front: otherwise it
 * reports the refused commit as a failure.
 */
export const CODEX_GIT_NOTE =
  "Your sandbox keeps the .git directory read-only, so do not run git add or git commit: leave your changes in the working tree, and Mozart commits them with your story's prefix when you finish. Read-only git commands (status, diff, log) work.";

export function codexArgs(req: RunRequest): string[] {
  // The user's config.toml is ignored (it may name a model or service tier the sign-in cannot use);
  // the sign-in itself still comes from CODEX_HOME.
  const args = ["exec", "--json", "--ignore-user-config", "--skip-git-repo-check", "-C", req.cwd];
  // In a container (Docker isolation) the container is the sandbox: Codex's own would keep .git
  // read-only and may not work under Docker's seccomp profile. Writes are still checked after the run.
  const sandbox = req.isolated
    ? ["-c", 'sandbox_mode="danger-full-access"']
    : codexSandboxArgs(req.permissions);
  // Codex searches a cached index unless told otherwise, and that misses recent releases.
  args.push("-c", 'approval_policy="never"', "-c", 'web_search="live"', ...sandbox);
  const gitNote = req.permissions.writePaths.length && !req.isolated ? CODEX_GIT_NOTE : undefined;
  const system = [req.systemPrompt, gitNote].filter(Boolean).join("\n\n");
  if (system) args.push("-c", `developer_instructions=${toml(system)}`);
  if (req.model) args.push("-m", req.model);
  if (req.mcpConfig) args.push(...codexMcpArgs(req.mcpConfig));
  if (req.resumeSessionId) args.push("resume", req.resumeSessionId);
  args.push("-"); // the prompt comes on stdin
  return args;
}

/** Versions the adapter's parser and flags were checked against (contract tests, fixtures). */
export const CODEX_TESTED: TestedRange = { min: "0.167.0", below: "0.168.0" };

export class CodexAdapter implements HarnessAdapter {
  readonly id = "codex";
  private readonly bin: string;
  constructor(bin = "codex") {
    this.bin = bin;
  }

  /** `codex debug models`: the catalog as JSON; the models shown in Codex's picker. */
  async models(): Promise<string[]> {
    const r = await execProbe(this.bin, ["debug", "models"]);
    return r.ok ? codexModels(r.stdout) : [];
  }

  async probe(): Promise<Capabilities> {
    const v = await execProbe(this.bin, ["--version"]);
    if (v.missing || !v.ok) return { id: this.id, installed: false, notes: [`${this.bin} not runnable`] };
    const caps: Capabilities = {
      id: this.id,
      installed: true,
      version: firstVersion(v.stdout),
      notes: [],
      costBasis: "unknown",
    };
    const vn = versionNote(caps.version, CODEX_TESTED);
    if (vn) caps.notes.push(vn);
    const login = await execProbe(this.bin, ["login", "status"]);
    const text = `${login.stdout}\n${login.stderr}`;
    caps.authenticated = login.ok && /logged in/i.test(text);
    const how = /logged in using (.+)/i.exec(text)?.[1]?.trim();
    if (how) caps.notes.push(`auth: ${how}`);
    if (!caps.authenticated) caps.notes.push("`codex login status` failed: run `codex login`");
    caps.notes.push("no cost reporting (tokens only)");
    return caps;
  }

  start(req: RunRequest): RunHandle {
    return spawnRun(
      {
        command: this.bin,
        args: codexArgs(req),
        stdin: req.prompt,
        envAllowPrefixes: ["OPENAI_", "CODEX_", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"],
        parser: new CodexStreamParser(req.cwd),
      },
      req,
    );
  }
}

export function codexModels(json: string): string[] {
  try {
    const d = JSON.parse(json) as { models?: { slug?: string; visibility?: string }[] };
    return (d.models ?? []).filter((m) => m.slug && m.visibility === "list").map((m) => m.slug!);
  } catch {
    return [];
  }
}
