// GitHub Copilot CLI adapter: `copilot -p <prompt> --output-format json`, one JSON record per line
// (observed with copilot 1.0.127, see test/fixtures/transcripts/copilot/): {type, data, id, timestamp},
// where type is, among many others,
//   session.start {sessionId} | assistant.message {content, toolRequests, outputTokens}
//   | tool.execution_start {toolCallId, toolName, arguments} | tool.execution_complete {toolCallId, success, result}
//   | session.error {message} | result {sessionId, exitCode, usage:{premiumRequests, ...}} (no data)
// Deltas (assistant.*_delta) and session bookkeeping are skipped.
//
// What the CLI offers and lacks, from the Phase 5 spike:
// - No system prompt flag. Custom instructions (COPILOT_CUSTOM_INSTRUCTIONS_DIRS) and custom agents
//   were not applied reliably on the first turn, so the system prompt goes in front of the prompt, as
//   for agy. A resumed session has it already.
// - Permissions are per-run rules: `write(<path glob>)` scopes file writes (Mozart still checks after
//   the run), `shell(<name>)` allows a command by name, or by name and subcommand for npm, git and
//   similar tools: a rule cannot name arguments. In -p mode anything no rule allows is denied.
// - Its file-create tool needs the folder to exist, so roles that write may run `mkdir`.
// - Usage comes in AI credits or premium requests, not dollars: the run is budgeted by output tokens.
//   The stream carries output tokens per message; --usage-output-file gives the totals at the end.
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { GIT_COMMANDS, SAFE_COMMANDS } from "./claude-code.ts";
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

/** Tools whose `path` argument is a file they create or change. */
const WRITE_TOOLS = new Set(["create", "edit", "str_replace", "insert", "write", "apply_patch"]);

export class CopilotStreamParser implements StreamParser {
  private readonly cwd: string;
  private lastText = "";
  private session: string | undefined;
  private total: Usage = { inputTokens: 0, outputTokens: 0 };
  private error: string | undefined;
  private readonly tools = new Map<string, { name: string; args: Rec }>();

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
    const d: Rec = rec.data ?? {};
    const evs: HarnessEvent[] = [];
    const sessionId =
      rec.type === "session.start" ? d.sessionId : rec.type === "result" ? rec.sessionId : undefined;
    if (!this.session && typeof sessionId === "string") {
      this.session = sessionId;
      evs.push({ type: "session", sessionId });
    }
    switch (rec.type) {
      case "assistant.message": {
        const text = typeof d.content === "string" ? d.content.trim() : "";
        if (text) {
          this.lastText = text;
          evs.push({ type: "message", text });
        }
        if (typeof d.outputTokens === "number") {
          this.total = { ...this.total, outputTokens: this.total.outputTokens + d.outputTokens };
          evs.push({ type: "usage", inputTokens: 0, outputTokens: d.outputTokens });
        }
        break;
      }
      case "tool.execution_start": {
        const name = String(d.toolName ?? "tool");
        const args: Rec = d.arguments ?? {};
        if (typeof d.toolCallId === "string") this.tools.set(d.toolCallId, { name, args });
        evs.push({ type: "tool_call", tool: name, input: args });
        break;
      }
      case "tool.execution_complete": {
        const call = this.tools.get(String(d.toolCallId));
        const tool = call?.name ?? "tool";
        const ok = d.success === true;
        evs.push({ type: "tool_result", tool, ok });
        const path = call?.args.path;
        if (ok && WRITE_TOOLS.has(tool) && typeof path === "string")
          evs.push({ type: "file_change", path: isAbsolute(path) ? relative(this.cwd, path) : path });
        break;
      }
      case "session.error": {
        const message = String(d.message ?? d.errorType ?? "error");
        this.error = message.split("\n")[0];
        evs.push({ type: "error", message });
        break;
      }
      case "result":
        if (typeof rec.exitCode === "number" && rec.exitCode !== 0 && !this.error) {
          this.error = `copilot exited ${rec.exitCode}`;
          evs.push({ type: "error", message: this.error });
        }
        break;
    }
    return evs;
  }

  /** The last assistant message with text: earlier ones narrate between tool calls. */
  finalText(): string {
    return this.lastText;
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

/** Tools Copilot matches by name and first subcommand (`copilot help permissions`). */
const SUBCOMMAND_TOOLS = new Set([
  "git",
  "gh",
  "npm",
  "pnpm",
  "yarn",
  "cargo",
  "go",
  "pip",
  "pip3",
  "mvn",
  "gradle",
  "dotnet",
]);

/**
 * A command prefix as a Copilot shell rule. Rules cannot name arguments: `npm test` stays `npm test`
 * (npm is matched with its subcommand) but `node bin/todo.js` becomes `node`, any node command.
 */
export function copilotShellRule(command: string): string | undefined {
  const words = command.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  const [name, sub] = words as [string, string | undefined];
  return `shell(${SUBCOMMAND_TOOLS.has(name) && sub && !sub.startsWith("-") ? `${name} ${sub}` : name})`;
}

const READ_ONLY_GIT = ["git status", "git diff", "git log", "git show"];

/**
 * Permission profile → Copilot rules. Writes are scoped to the profile's globs under `cwd` (absolute,
 * so a rule cannot match a same-named folder elsewhere) and still checked after the run; denied
 * globs win over every allow. Shell follows the profile: none, read-only tools, or build and test
 * commands (the allow-list when there is one, else every command).
 */
export function copilotPermissionArgs(p: PermissionProfile, cwd: string, commands?: string[]): string[] {
  const allow: string[] = [];
  const deny: string[] = [];
  // Copilot checks a write against the file's real path (macOS: /private/var/... for /var/...).
  let root = cwd.replace(/\/$/, "");
  try {
    root = realpathSync(root);
  } catch {
    // a folder that does not exist yet (tests): keep the path as given
  }
  const abs = (glob: string) => `${root}/${glob}`;
  if (p.writePaths.includes("**")) allow.push("write");
  else allow.push(...p.writePaths.map((g) => `write(${abs(g)})`));
  deny.push(...(p.denyPaths ?? []).map((g) => `write(${abs(g)})`));

  if (p.shell === "none") deny.push("shell");
  else {
    let prefixes: string[] | undefined;
    if (p.shell === "read_only") prefixes = [...READ_ONLY_GIT, ...SAFE_COMMANDS];
    else if (commands?.length) prefixes = [...commands, ...GIT_COMMANDS, ...SAFE_COMMANDS];
    if (prefixes) allow.push(...prefixes.map(copilotShellRule).filter((r): r is string => !!r));
    else allow.push("shell");
    // The file-create tool needs an existing folder.
    if (p.writePaths.length) allow.push("shell(mkdir)");
  }
  return [...new Set(allow)]
    .flatMap((r) => ["--allow-tool", r])
    .concat(deny.flatMap((r) => ["--deny-tool", r]));
}

/** The MCP server names in Mozart's per-run config (the Claude Code `mcpServers` shape Copilot also reads). */
function mcpServerNames(mcpConfig: string): string[] {
  try {
    const cfg = JSON.parse(readFileSync(mcpConfig, "utf8")) as { mcpServers?: Record<string, unknown> };
    return Object.keys(cfg.mcpServers ?? {});
  } catch {
    return [];
  }
}

export function copilotPrompt(req: RunRequest): string {
  // A resumed session already holds the system prompt.
  return req.systemPrompt && !req.resumeSessionId
    ? `${req.systemPrompt}\n\n---\n\n${req.prompt}`
    : req.prompt;
}

export function copilotArgs(req: RunRequest, usageFile?: string): string[] {
  const args = [
    "-p",
    copilotPrompt(req),
    "--output-format",
    "json",
    "--no-auto-update",
    "--no-ask-user",
    // Web search is a tool of the built-in GitHub MCP server. Only that tool is loaded: the others would
    // let an agent act on the forge, which Mozart does itself.
    "--add-github-mcp-tool",
    "web_search",
    "--allow-tool",
    "github-mcp-server(web_search)",
    "--disable-mcp-server",
    "githubiq",
    ...copilotPermissionArgs(req.permissions, req.cwd, req.allowedCommands),
  ];
  if (req.model) args.push("--model", req.model);
  if (req.resumeSessionId) args.push(`--resume=${req.resumeSessionId}`);
  if (req.mcpConfig) {
    args.push("--additional-mcp-config", `@${req.mcpConfig}`);
    for (const name of mcpServerNames(req.mcpConfig)) args.push("--allow-tool", name);
  }
  if (usageFile) args.push("--usage-output-file", usageFile);
  return args;
}

/** Totals from --usage-output-file: input counts the cache reads and writes, output the reasoning. */
export function copilotUsageFile(path: string): Usage | undefined {
  try {
    const u = JSON.parse(readFileSync(path, "utf8")) as {
      modelMetrics?: Record<string, { usage?: Record<string, number> }>;
    };
    const models = Object.values(u.modelMetrics ?? {});
    if (!models.length) return undefined;
    const sum = (k: string) => models.reduce((n, m) => n + (m.usage?.[k] ?? 0), 0);
    return { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens") };
  } catch {
    return undefined;
  }
}

/**
 * Sign-in from a run that cannot reach a model: an unknown model fails right after the CLI has
 * signed in and fetched the model list, at no cost. A signed-out CLI fails earlier, on the sign-in.
 */
export function copilotSignedIn(out: string): boolean | undefined {
  // The message comes in a JSON record, so its quotes may be escaped.
  if (/model \\?"[^"\\]*\\?" is not available/i.test(out)) return true;
  if (/log ?in|authenticat|not signed|unauthori[sz]ed|\b401\b/i.test(out)) return false;
  return undefined;
}

/** Versions the adapter's parser and flags were checked against (contract tests, fixtures). */
export const COPILOT_TESTED: TestedRange = { min: "1.0.120", below: "1.1.0" };

const PROBE_MODEL = "mozart-probe-no-such-model";

export class CopilotAdapter implements HarnessAdapter {
  readonly id = "copilot";
  private readonly bin: string;
  constructor(bin = "copilot") {
    this.bin = bin;
  }

  /** Copilot has no model list command; `copilot help config` lists the values of its `model` setting. */
  async models(): Promise<string[]> {
    const r = await execProbe(this.bin, ["help", "config"]);
    return r.ok ? copilotModels(r.stdout) : [];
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
    const vn = versionNote(caps.version, COPILOT_TESTED);
    if (vn) caps.notes.push(vn);
    const run = await execProbe(this.bin, [
      "-p",
      "ping",
      "--model",
      PROBE_MODEL,
      "--output-format",
      "json",
      "--no-auto-update",
      "--disable-builtin-mcps",
    ]);
    caps.authenticated = copilotSignedIn(`${run.stdout}\n${run.stderr}`);
    if (caps.authenticated === false) caps.notes.push("not signed in: run `copilot login`");
    else if (caps.authenticated === undefined)
      caps.notes.push("sign-in unknown: run `copilot` once to check");
    caps.notes.push("billed in AI credits or premium requests: budgeted by output tokens");
    return caps;
  }

  start(req: RunRequest): RunHandle {
    const usageFile = req.transcriptPath
      ? join(dirname(req.transcriptPath), "copilot-usage.json")
      : undefined;
    const handle = spawnRun(
      {
        command: this.bin,
        args: copilotArgs(req, usageFile),
        // Not GH_TOKEN or GITHUB_TOKEN: either would replace the Copilot sign-in, and a gh token may
        // lack the Copilot scope. COPILOT_GITHUB_TOKEN is the one meant for this.
        envAllowPrefixes: ["COPILOT_", "XDG_", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"],
        parser: new CopilotStreamParser(req.cwd),
      },
      // --resume would otherwise switch to the directory the session was recorded in.
      { ...req, env: { ...req.env, COPILOT_DISABLE_RESUME_AUTO_CD: "1" } },
    );
    if (!usageFile) return handle;
    return {
      ...handle,
      result: handle.result.then((r) => ({ ...r, usage: copilotUsageFile(usageFile) ?? r.usage })),
    };
  }
}

/** The quoted values listed under the `model` setting in `copilot help config`. */
export function copilotModels(text: string): string[] {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^\s*`model`:/.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    const m = /^\s*- "([^"]+)"\s*$/.exec(l);
    if (!m) break;
    out.push(m[1]!);
  }
  return out;
}
