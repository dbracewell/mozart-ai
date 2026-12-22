// OpenCode adapter: `opencode run --standalone --format json`, with a per-run config in
// OPENCODE_CONFIG_CONTENT (permissions, the system prompt as an instructions file, MCP servers).
// Stream format observed with opencode 2.5.1 (see test/fixtures/transcripts/opencode/): one record per
// part, {type, timestamp, sessionID, part}, where type is
//   step_start | text {part.text} | tool_use {part.tool, part.state:{status,input,output|error}}
//   | step_finish {part.reason, part.cost, part.tokens:{input,output,reasoning,cache:{read,write}}}
//   | error {error:{type,message}} (no part)
// Tools seen: write and edit ({path}), shell ({command}), execute (MCP tools are called from its code).
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

/** Tools whose `path` input is a file they write. */
const WRITE_TOOLS = new Set(["write", "edit", "multiedit", "patch"]);

export class OpenCodeStreamParser implements StreamParser {
  private readonly cwd: string;
  private texts: string[] = []; // the current step's text parts
  private lastText = "";
  private session: string | undefined;
  private total: Usage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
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
    if (!this.session && typeof rec.sessionID === "string") {
      this.session = rec.sessionID;
      evs.push({ type: "session", sessionId: rec.sessionID });
    }
    const p: Rec = rec.part ?? {};
    switch (rec.type) {
      case "step_start":
        this.texts = [];
        break;
      case "text":
        if (typeof p.text === "string" && p.text) {
          this.texts.push(p.text);
          this.lastText = this.texts.join("\n");
          evs.push({ type: "message", text: p.text });
        }
        break;
      case "tool_use":
        evs.push(...this.tool(p));
        break;
      case "step_finish": {
        const t = p.tokens ?? {};
        const ev = {
          inputTokens: (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0),
          outputTokens: (t.output ?? 0) + (t.reasoning ?? 0),
          costUsd: typeof p.cost === "number" ? p.cost : 0,
        };
        this.total = {
          inputTokens: this.total.inputTokens + ev.inputTokens,
          outputTokens: this.total.outputTokens + ev.outputTokens,
          costUsd: (this.total.costUsd ?? 0) + ev.costUsd,
        };
        evs.push({ type: "usage", ...ev });
        break;
      }
      case "error": {
        const message = String(rec.error?.message ?? rec.error?.type ?? "error");
        this.error = message.split("\n")[0];
        evs.push({ type: "error", message });
        break;
      }
    }
    return evs;
  }

  private tool(p: Rec): HarnessEvent[] {
    const st: Rec = p.state ?? {};
    const tool = String(p.tool ?? "tool");
    // One record per finished call: the call and its result together.
    const evs: HarnessEvent[] = [{ type: "tool_call", tool, input: st.input }];
    if (st.status !== "completed" && st.status !== "error") return evs;
    evs.push({ type: "tool_result", tool, ok: st.status === "completed" });
    const path = st.input?.path ?? st.input?.filePath;
    if (st.status === "completed" && WRITE_TOOLS.has(tool) && typeof path === "string")
      evs.push({ type: "file_change", path: isAbsolute(path) ? relative(this.cwd, path) : path });
    return evs;
  }

  /** The text of the last step that had any: earlier steps narrate between tool calls. */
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

const READ_ONLY_GIT = ["git status", "git diff", "git log", "git show"];

/**
 * Permission profile → OpenCode permissions. OpenCode cannot restrict edits by path, so writes are
 * enforced after the run (as for agy and Codex). Bash rules are glob patterns over the command line;
 * the last matching rule wins, so the catch-all deny comes first.
 */
export function openCodePermission(p: PermissionProfile, commands?: string[]): Rec {
  const edit = p.writePaths.length ? "allow" : "deny";
  if (p.shell === "none") return { edit, bash: "deny" };
  let prefixes: string[] | undefined;
  if (p.shell === "read_only") prefixes = [...READ_ONLY_GIT, ...SAFE_COMMANDS];
  else if (commands?.length) prefixes = [...commands, ...GIT_COMMANDS, ...SAFE_COMMANDS];
  if (!prefixes) return { edit, bash: "allow" };
  const bash: Record<string, string> = { "*": "deny" };
  for (const c of new Set(prefixes.map((x) => x.trim()))) {
    bash[c] = "allow";
    bash[`${c} *`] = "allow";
  }
  return { edit, bash };
}

/** The run's MCP config (the Claude Code JSON shape Mozart writes, see runner.ts) as OpenCode's `mcp`. */
export function openCodeMcp(mcpConfig: string): Rec {
  const cfg = JSON.parse(readFileSync(mcpConfig, "utf8")) as {
    mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>;
  };
  const out: Rec = {};
  for (const [name, s] of Object.entries(cfg.mcpServers ?? {}))
    out[name] = {
      type: "local",
      command: [s.command, ...(s.args ?? [])],
      ...(s.env ? { environment: s.env } : {}),
      enabled: true,
    };
  return out;
}

/**
 * The run's whole config. The user's own config files still load (OpenCode merges this one on top),
 * so everything Mozart depends on is set here. The system prompt goes in an instructions file, which
 * OpenCode appends to its own system prompt; `instructionsDir` is where that file is written.
 */
export function openCodeConfig(req: RunRequest, instructionsDir?: string): Rec {
  const cfg: Rec = {
    $schema: "https://opencode.ai/config.json",
    // OpenCode allows searches by default; said here so the user's own config cannot turn it into a question.
    permission: { ...openCodePermission(req.permissions, req.allowedCommands), websearch: "allow" },
    autoupdate: false,
    share: "disabled",
  };
  if (req.systemPrompt) {
    const dir = instructionsDir ?? mkdtempSync(join(tmpdir(), "mozart-opencode-"));
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "system-prompt.md");
    writeFileSync(file, req.systemPrompt);
    cfg.instructions = [file];
  }
  if (req.mcpConfig) cfg.mcp = openCodeMcp(req.mcpConfig);
  return cfg;
}

export function openCodeArgs(req: RunRequest): string[] {
  // --standalone: no shared background server, so parallel runs do not share state.
  const args = ["run", "--standalone", "--format", "json"];
  if (req.model) args.push("--model", req.model);
  if (req.resumeSessionId) args.push("--session", req.resumeSessionId);
  return args; // the prompt comes on stdin
}

/** Versions the adapter's parser and flags were checked against (contract tests, fixtures). */
export const OPENCODE_TESTED: TestedRange = { min: "2.5.0", below: "2.6.0" };

/** Providers signed in through a subscription: their reported cost is a list price, not a bill. */
const SUBSCRIPTIONS = /copilot/i;

export class OpenCodeAdapter implements HarnessAdapter {
  readonly id = "opencode";
  private readonly bin: string;
  constructor(bin = "opencode") {
    this.bin = bin;
  }

  /** `opencode models`: provider/model ids, signed-in and configured providers alike. */
  async models(): Promise<string[]> {
    const r = await execProbe(this.bin, ["models", "--standalone"]);
    if (!r.ok) return [];
    return r.stdout
      .replace(/\x1b\[[0-9;]*m/g, "") // eslint-disable-line no-control-regex
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /^[\w.-]+\/\S+$/.test(l));
  }

  async probe(): Promise<Capabilities> {
    const v = await execProbe(this.bin, ["--version"]);
    if (v.missing || !v.ok) return { id: this.id, installed: false, notes: [`${this.bin} not runnable`] };
    const caps: Capabilities = { id: this.id, installed: true, version: firstVersion(v.stdout), notes: [] };
    const vn = versionNote(caps.version, OPENCODE_TESTED);
    if (vn) caps.notes.push(vn);
    const auth = await execProbe(this.bin, ["auth", "list"]);
    const providers = auth.ok ? openCodeProviders(`${auth.stdout}\n${auth.stderr}`) : [];
    if (providers.length) {
      caps.authenticated = true;
      caps.notes.push(`providers: ${providers.join(", ")}`);
    } else {
      // No stored sign-in. A provider defined in OpenCode's config, such as a local model server
      // (Ollama, LM Studio), needs none: OpenCode lists its models all the same.
      const models = await execProbe(this.bin, ["models", "--standalone"]);
      const configured = models.ok ? openCodeModelProviders(models.stdout) : [];
      caps.authenticated = configured.length > 0;
      caps.notes.push(
        configured.length
          ? `configured providers: ${configured.join(", ")} (no sign-in needed)`
          : "no provider signed in or configured: run `opencode auth login`, or define one in opencode.json",
      );
    }
    // Every provider reports a list-price cost; a subscription (GitHub Copilot) is not billed by it.
    caps.costBasis =
      providers.length && providers.every((p) => SUBSCRIPTIONS.test(p)) ? "notional" : "billed";
    return caps;
  }

  start(req: RunRequest): RunHandle {
    const dir = req.transcriptPath ? dirname(req.transcriptPath) : undefined;
    const config = JSON.stringify(openCodeConfig(req, dir));
    return spawnRun(
      {
        command: this.bin,
        args: openCodeArgs(req),
        stdin: req.prompt,
        envAllowPrefixes: [
          "OPENCODE_",
          "XDG_",
          "ANTHROPIC_",
          "OPENAI_",
          "HTTP_PROXY",
          "HTTPS_PROXY",
          "NO_PROXY",
        ],
        parser: new OpenCodeStreamParser(req.cwd),
      },
      { ...req, env: { ...req.env, OPENCODE_CONFIG_CONTENT: config } },
    );
  }
}

/** The providers of the models `opencode models` lists, one `provider/model` per line. */
export function openCodeModelProviders(text: string): string[] {
  const ids = text
    .replace(/\x1b\[[0-9;]*m/g, "") // eslint-disable-line no-control-regex
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^[\w.-]+\/\S+$/.test(l));
  return [...new Set(ids.map((l) => l.slice(0, l.indexOf("/"))))];
}

/**
 * The provider names in `opencode auth list` output: one line per stored credential, such as
 * "GitHub Copilot  GitHub Copilot              stored" (2.5.1), possibly with ANSI colours or a bullet.
 */
export function openCodeProviders(text: string): string[] {
  return text
    .replace(/\x1b\[[0-9;]*m/g, "") // eslint-disable-line no-control-regex
    .split("\n")
    .map((l) => l.replace(/^[\s●•○]+/, ""))
    .filter((l) => /\s(stored|oauth|api|env|wellknown)\s*$/i.test(l))
    .map((l) => l.split(/\s{2,}/)[0]!.trim());
}
