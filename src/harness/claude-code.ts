// Claude Code adapter: `claude -p --output-format stream-json --verbose`, prompt on stdin.
// Stream format observed with claude 2.1.346 (see test/fixtures/transcripts/claude-code/):
//   {type:"system",subtype:"init",session_id,...}
//   {type:"assistant",message:{content:[{type:"text"|"tool_use",...}],usage}}
//   {type:"user",message:{content:[{type:"tool_result",tool_use_id,is_error}]}}
//   {type:"rate_limit_event",...}
//   {type:"result",subtype:"success"|"error_*",is_error,result,session_id,total_cost_usd,usage,errors?}
import { MCP_SERVER_NAME } from "../memory/mcp.ts";
import { isAbsolute, posix, relative } from "node:path";
import { estimateCost, type TokenCounts } from "./pricing.ts";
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

const FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

const inputTokens = (u: ClaudeUsage): number =>
  (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);

export class ClaudeStreamParser implements StreamParser {
  private readonly cwd: string;
  private toolNames = new Map<string, string>();
  private texts: string[] = [];
  private final: string | undefined;
  private session: string | undefined;
  private running: Usage = { inputTokens: 0, outputTokens: 0 };
  private tokens: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  private readonly perMessage = new Map<string, ClaudeUsage>();
  private model: string | undefined;
  private total: Usage | undefined;
  private error: string | undefined;

  constructor(cwd: string, model?: string) {
    this.cwd = cwd;
    this.model = model;
  }

  push(line: string): HarnessEvent[] {
    let rec: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      rec = JSON.parse(line);
    } catch {
      return [];
    }
    const evs: HarnessEvent[] = [];
    if (rec.type === "system" && rec.subtype === "init" && rec.session_id) {
      this.session = rec.session_id;
      if (typeof rec.model === "string") this.model = rec.model;
      evs.push({ type: "session", sessionId: rec.session_id });
    } else if (rec.type === "assistant") {
      for (const c of rec.message?.content ?? []) {
        if (c.type === "text" && c.text) {
          this.texts.push(c.text);
          evs.push({ type: "message", text: c.text });
        } else if (c.type === "tool_use") {
          this.toolNames.set(c.id, c.name);
          evs.push({ type: "tool_call", tool: c.name, input: c.input });
          const p = c.input?.file_path ?? c.input?.notebook_path;
          if (FILE_TOOLS.has(c.name) && typeof p === "string") {
            evs.push({ type: "file_change", path: isAbsolute(p) ? relative(this.cwd, p) : p });
          }
        }
      }
      const u: ClaudeUsage | undefined = rec.message?.usage;
      if (u) {
        // The CLI sends one assistant record per content block, each repeating its message's usage:
        // count a message once (by id), keeping its latest usage.
        const key = rec.message?.id ?? `#${this.perMessage.size}`;
        const before = this.running;
        this.perMessage.set(key, u);
        this.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        let inTok = 0;
        for (const m of this.perMessage.values()) {
          this.tokens.input += m.input_tokens ?? 0;
          this.tokens.output += m.output_tokens ?? 0;
          this.tokens.cacheRead += m.cache_read_input_tokens ?? 0;
          this.tokens.cacheWrite += m.cache_creation_input_tokens ?? 0;
          inTok += inputTokens(m);
        }
        // Live estimate from list prices, so the budget stop works mid-run (H1).
        const estimate = estimateCost(this.model, this.tokens);
        this.running = { inputTokens: inTok, outputTokens: this.tokens.output, costUsd: estimate };
        evs.push({
          type: "usage",
          inputTokens: inTok - before.inputTokens,
          outputTokens: this.tokens.output - before.outputTokens,
          costUsd: estimate,
        });
      }
    } else if (rec.type === "user") {
      for (const c of rec.message?.content ?? []) {
        if (c.type === "tool_result") {
          evs.push({
            type: "tool_result",
            tool: this.toolNames.get(c.tool_use_id) ?? "unknown",
            ok: c.is_error !== true,
          });
        }
      }
    } else if (rec.type === "result") {
      if (rec.session_id) this.session = rec.session_id;
      if (typeof rec.result === "string") this.final = rec.result;
      const u: ClaudeUsage = rec.usage ?? {};
      this.total = {
        inputTokens: inputTokens(u),
        outputTokens: u.output_tokens ?? 0,
        costUsd: typeof rec.total_cost_usd === "number" ? rec.total_cost_usd : undefined,
      };
      evs.push({ type: "usage", inputTokens: 0, outputTokens: 0, costUsd: this.total.costUsd });
      if (rec.is_error) {
        const errs: unknown[] = Array.isArray(rec.errors) ? rec.errors : [];
        // An API failure (a usage limit, say) comes with subtype "success": its reason is in
        // api_error/api_error_status and the result text, which is what the human needs to see.
        const api = [
          typeof rec.api_error === "string" ? rec.api_error : "",
          typeof rec.api_error_status === "number" ? `HTTP ${rec.api_error_status}` : "",
        ]
          .filter(Boolean)
          .join(", ");
        const text = typeof rec.result === "string" ? rec.result.trim() : "";
        this.error = errs.length
          ? errs.join("; ")
          : api
            ? `${api}${text ? `: ${text}` : ""}`
            : rec.subtype && rec.subtype !== "success"
              ? String(rec.subtype)
              : text || "error";
      }
    }
    return evs;
  }

  finalText(): string {
    return this.final ?? this.texts.join("\n");
  }
  sessionId(): string | undefined {
    return this.session;
  }
  usage(): Usage {
    return this.total ?? this.running;
  }
  reportedError(): string | undefined {
    return this.error;
  }
}

export const CLAUDE_MODELS = [
  "opus",
  "sonnet",
  "haiku",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
];

/** Git commands every shell-using role may run: inspecting and committing its own worktree (deleting and renaming files included; writes are checked after the run). */
export const GIT_COMMANDS = [
  "git status",
  "git diff",
  "git log",
  "git show",
  "git add",
  "git rm",
  "git mv",
  "git commit",
];

/** Shell builtins and read-only tools that are safe in any worktree. */
export const SAFE_COMMANDS = [
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "find",
  "mkdir",
  "test",
  "chmod",
];

/**
 * Permission profile → Claude Code flags. Write paths are also enforced after the run. With
 * `commands`, Bash is limited to those command prefixes plus git and safe read-only tools; without,
 * Bash is unrestricted (Phase 0 behaviour).
 */
export function claudePermissionArgs(
  p: PermissionProfile,
  commands?: string[],
  cwd?: string,
  extraTools: string[] = [],
): string[] {
  if (p.base === "planner") {
    // Edit rules cover every file tool (Write rules are ignored). A relative rule is resolved against
    // the session's current directory, which moves when the agent runs `cd` in Bash, so anchor each
    // glob at the run's cwd: `//abs/path/**` is Claude Code's syntax for an absolute path.
    const writes = p.writePaths.map(
      (g) => `Edit(${cwd ? `/${posix.join(cwd.replaceAll("\\", "/"), g)}` : g})`,
    );
    // In print mode, tools not allowed here are denied rather than prompted.
    return [
      "--permission-mode",
      "default",
      "--allowedTools",
      "Read",
      "Grep",
      "Glob",
      ...writes,
      ...extraTools,
    ];
  }
  // An auditor may run commands but edits nothing.
  const tools = p.writePaths.length
    ? ["Read", "Grep", "Glob", "Write", "Edit", "MultiEdit"]
    : ["Read", "Grep", "Glob"];
  if (p.shell !== "none") {
    if (commands?.length) {
      const prefixes = [...new Set([...commands, ...GIT_COMMANDS, ...SAFE_COMMANDS])];
      tools.push(...prefixes.map((c) => `Bash(${c.trim()}:*)`));
    } else tools.push("Bash");
  }
  // acceptEdits auto-approves edits; Bash outside the allow-list is denied in print mode.
  return [
    "--permission-mode",
    p.writePaths.length ? "acceptEdits" : "default",
    "--allowedTools",
    ...tools,
    ...extraTools,
  ];
}

export function claudeArgs(req: RunRequest): string[] {
  const args = [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    ...claudePermissionArgs(
      req.permissions,
      req.allowedCommands,
      req.cwd,
      // Searches only: WebFetch, which could send data to any URL, stays denied.
      ["WebSearch", ...(req.mcpConfig ? [`mcp__${MCP_SERVER_NAME}`] : [])],
    ),
  ];
  // Only Mozart's server: the user's own MCP servers stay out of agent runs.
  if (req.mcpConfig) args.push("--mcp-config", req.mcpConfig, "--strict-mcp-config");
  if (req.model) args.push("--model", req.model);
  if (req.systemPrompt) args.push("--append-system-prompt", req.systemPrompt);
  if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
  // Checked between turns only: a run can overshoot it (see docs/spikes/phase-0-report.md).
  if (req.budgetUsd !== undefined) args.push("--max-budget-usd", String(req.budgetUsd));
  return args;
}

/** Env vars that make Claude Code bill per token instead of using a claude.ai subscription login. */
const API_BILLING_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"];

/** Probe notes warning that a run would bill the API even though a subscription login exists. */
export function apiKeyOverrideNotes(env: NodeJS.ProcessEnv, authMethod: string | undefined): string[] {
  const set = API_BILLING_VARS.filter((k) => env[k]);
  if (set.length === 0) return [];
  const note = `${set.join(", ")} set: runs bill the API per token`;
  return [authMethod === "claude.ai" ? `${note}, not your claude.ai subscription; unset to use it` : note];
}

/** Versions the adapter's parser and flags were checked against (contract tests, fixtures). */
export const CLAUDE_TESTED: TestedRange = { min: "2.1.0", below: "2.2.0" };

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = "claude-code";
  private readonly bin: string;
  constructor(bin = "claude") {
    this.bin = bin;
  }

  /** Claude Code lists no models: its aliases, then the current full IDs (any ID it accepts works). */
  models(): Promise<string[]> {
    return Promise.resolve(CLAUDE_MODELS);
  }

  async probe(): Promise<Capabilities> {
    const v = await execProbe(this.bin, ["--version"]);
    if (v.missing || !v.ok) return { id: this.id, installed: false, notes: [`${this.bin} not runnable`] };
    const caps: Capabilities = { id: this.id, installed: true, version: firstVersion(v.stdout), notes: [] };
    const vn = versionNote(caps.version, CLAUDE_TESTED);
    if (vn) caps.notes.push(vn);
    const auth = await execProbe(this.bin, ["auth", "status"]);
    try {
      const j = JSON.parse(auth.stdout) as { loggedIn?: boolean; authMethod?: string };
      caps.authenticated = j.loggedIn === true;
      if (j.authMethod) caps.notes.push(`auth: ${j.authMethod}`);
      // Subscription logins report list-price cost that is never billed (H8).
      caps.costBasis = j.authMethod === "claude.ai" ? "notional" : "billed";
      caps.notes.push(...apiKeyOverrideNotes(process.env, j.authMethod));
    } catch {
      caps.notes.push("could not read `claude auth status`");
    }
    return caps;
  }

  start(req: RunRequest): RunHandle {
    return spawnRun(
      {
        command: this.bin,
        args: claudeArgs(req),
        stdin: req.prompt,
        envAllowPrefixes: [
          "ANTHROPIC_",
          "CLAUDE_",
          "AWS_",
          "GOOGLE_",
          "CLOUD_ML_",
          "HTTP_PROXY",
          "HTTPS_PROXY",
          "NO_PROXY",
        ],
        parser: new ClaudeStreamParser(req.cwd, req.model),
      },
      req,
    );
  }
}
