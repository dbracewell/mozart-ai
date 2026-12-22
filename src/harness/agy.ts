// Antigravity CLI adapter: `agy -p <prompt> --output-format stream-json`.
// Stream format observed with agy 1.5.30 (see test/fixtures/transcripts/agy/):
//   {event:"init",conversation_id,init:{cwd,tools,permission_mode}}
//   {event:"step_update",step_update:{step_index,state:"ACTIVE"|"DONE"|"ERROR",step_type:"user_input"|"agent_response"|"tool",
//      text_delta?, tool_name?, tool_info?:{name,parameters,output?,error?}, usage?}}
//   {event:"result",result:{conversation_id,status:"SUCCESS"|"ERROR",response,error?,usage,denied_actions?}}
// agy bills against a subscription quota and reports tokens but no cost.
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

const FILE_TOOLS = new Set(["write_file", "edit_file", "replace_file_content", "multi_replace_file_content"]);

interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
}

export class AgyStreamParser implements StreamParser {
  private readonly cwd: string;
  private deltas: string[] = [];
  private final: string | undefined;
  private session: string | undefined;
  private running: Usage = { inputTokens: 0, outputTokens: 0 };
  private total: Usage | undefined;
  private error: string | undefined;
  /** Actions the harness refused (e.g. shell in accept-edits mode). Exposed for supervision. */
  readonly deniedActions: string[] = [];

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  push(line: string): HarnessEvent[] {
    let rec: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      rec = JSON.parse(line);
    } catch {
      return [];
    }
    const evs: HarnessEvent[] = [];
    if (rec.event === "init" && rec.conversation_id) {
      this.session = rec.conversation_id;
      evs.push({ type: "session", sessionId: rec.conversation_id });
    } else if (rec.event === "step_update") {
      const s = rec.step_update ?? {};
      if (s.step_type === "agent_response" && typeof s.text_delta === "string") {
        this.deltas.push(s.text_delta);
        evs.push({ type: "message", text: s.text_delta });
      }
      if (s.step_type === "tool") {
        const name = s.tool_name ?? s.tool_info?.name ?? "unknown";
        if (s.state === "ACTIVE") evs.push({ type: "tool_call", tool: name, input: s.tool_info?.parameters });
        else if (s.state === "DONE" || s.state === "ERROR") {
          evs.push({ type: "tool_result", tool: name, ok: s.state === "DONE" });
          const p = s.tool_info?.parameters?.Path ?? s.tool_info?.parameters?.TargetFile;
          if (s.state === "DONE" && FILE_TOOLS.has(name) && typeof p === "string") {
            evs.push({ type: "file_change", path: isAbsolute(p) ? relative(this.cwd, p) : p });
          }
        }
      }
      if (s.state === "DONE" && s.usage) {
        const u: AgyUsage = s.usage;
        const ev = {
          inputTokens: (u.input_tokens ?? 0) + (u.cache_read_tokens ?? 0),
          outputTokens: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0),
        };
        this.running = {
          inputTokens: this.running.inputTokens + ev.inputTokens,
          outputTokens: this.running.outputTokens + ev.outputTokens,
        };
        evs.push({ type: "usage", ...ev });
      }
    } else if (rec.event === "result") {
      const r = rec.result ?? {};
      if (r.conversation_id) this.session = r.conversation_id;
      if (typeof r.response === "string") this.final = r.response;
      if (r.usage) {
        const u: AgyUsage = r.usage;
        this.total = {
          inputTokens: (u.input_tokens ?? 0) + (u.cache_read_tokens ?? 0),
          outputTokens: (u.output_tokens ?? 0) + (u.thinking_tokens ?? 0),
        };
      }
      for (const d of r.denied_actions ?? []) this.deniedActions.push(`${d.action}:${d.display_name ?? ""}`);
      if (r.status !== "SUCCESS") this.error = String(r.error ?? r.status ?? "error").split("\n")[0];
      // A refused action ends the turn with an empty response while still reporting SUCCESS (H4).
      else if (this.deniedActions.length && !String(r.response ?? "").trim())
        this.error = `denied_actions: ${this.deniedActions.join(", ")}`;
    }
    return evs;
  }

  finalText(): string {
    return this.final ?? this.deltas.join("");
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

/**
 * Permission profile → agy flags. `accept-edits` refuses all shell commands in print mode, so roles
 * that must run builds/tests use `auto` inside agy's terminal sandbox. Writes are enforced after the run.
 */
export function agyPermissionArgs(p: PermissionProfile): string[] {
  if (p.shell === "build_test") return ["--mode", "auto", "--sandbox"];
  return ["--mode", "accept-edits", "--sandbox"];
}

/**
 * In accept-edits mode a denied shell command ends the whole turn with an empty response (observed
 * with agy 1.5.30), so agents without shell access are told up front not to try.
 */
export const AGY_NO_SHELL_NOTE =
  "Shell commands are not available in this session and any attempt ends your turn. Use only your file viewing, listing, search and file writing tools.";

/**
 * agy refuses to read some files and a refused read ends the turn (observed with agy 1.5.x): the
 * `.git` file of a worktree (a pointer to the main repository, outside the workspace) and files
 * outside the folder. Every agy run is told so up front.
 */
export const AGY_READ_NOTE =
  "Do not open `.git` (here it is a file pointing outside this folder) or any file outside this folder: such reads are refused and the refusal ends your turn. Use git commands, where you can run commands, to look at history and branches.";

/** The prompt that resumes a session whose turn ended on a refused read. */
export const AGY_REFUSED_READ_PROMPT =
  "Your last file read was refused (agy cannot read `.git` or files outside this folder), which ended your turn. Do not try that read again. Continue the task from where you were and finish with the result block.";

/** True if a run failed only because agy refused file reads (`denied_actions: read_file:…`). */
export function refusedReadsOnly(reason: string | undefined): boolean {
  const m = /^denied_actions: (.+)$/.exec(reason ?? "");
  return !!m && m[1]!.split(", ").every((a) => a.startsWith("read_file:"));
}

export function agyArgs(req: RunRequest): string[] {
  const parts = [
    req.systemPrompt,
    req.permissions.shell === "build_test" ? undefined : AGY_NO_SHELL_NOTE,
    AGY_READ_NOTE,
  ];
  const system = parts.filter(Boolean).join("\n\n");
  const prompt = system ? `${system}\n\n---\n\n${req.prompt}` : req.prompt;
  const args = ["-p", prompt, "--output-format", "stream-json", ...agyPermissionArgs(req.permissions)];
  if (req.model) args.push("--model", req.model);
  if (req.resumeSessionId) args.push("--conversation", req.resumeSessionId);
  args.push("--print-timeout", `${req.timeoutSec}s`);
  return args;
}

/** Versions the adapter's parser and flags were checked against (contract tests, fixtures). */
export const AGY_TESTED: TestedRange = { min: "1.5.0", below: "1.6.0" };

export class AgyAdapter implements HarnessAdapter {
  readonly id = "agy";
  private readonly bin: string;
  constructor(bin = "agy") {
    this.bin = bin;
  }

  /** `agy models`: one "id<TAB>display name" line per model, after a "Fetching" line. */
  async models(): Promise<string[]> {
    const r = await execProbe(this.bin, ["models"]);
    return r.ok ? agyModels(r.stdout) : [];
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
    const vn = versionNote(caps.version, AGY_TESTED);
    if (vn) caps.notes.push(vn);
    const usage = await execProbe(this.bin, ["usage"]);
    caps.authenticated = usage.ok && /Limit Remaining/.test(usage.stdout);
    caps.notes.push("no cost reporting (subscription quota)");
    if (!caps.authenticated) caps.notes.push("`agy usage` failed: run `agy login`");
    return caps;
  }

  start(req: RunRequest): RunHandle {
    // agy has no stdin prompt in text mode, so the prompt is an argument (ARG_MAX bounds its size).
    return spawnRun(
      {
        command: this.bin,
        args: agyArgs(req),
        envAllowPrefixes: [
          "GOOGLE_",
          "GEMINI_",
          "ANTIGRAVITY_",
          "AGY_",
          "HTTP_PROXY",
          "HTTPS_PROXY",
          "NO_PROXY",
        ],
        parser: new AgyStreamParser(req.cwd),
      },
      req,
    );
  }
}

export function agyModels(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.split("\t")[0]!.trim())
    .filter((id) => /^[a-z0-9][\w.-]*$/i.test(id));
}
