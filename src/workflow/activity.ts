// A run's activity log (runs/<id>/activity.jsonl): harness events normalised for people, so the
// dashboard (and `mozart serve --read-only` beside a `mozart run`) can show what agents are doing.
// Text deltas are joined into messages; tool calls are summarised; usage is throttled.
import { appendFileSync } from "node:fs";
import type { HarnessEvent } from "../harness/types.ts";

export interface ActivityLine {
  at: string;
  type: "message" | "tool" | "file" | "error" | "usage";
  text: string;
  /** tool: whether it succeeded, once known. */
  ok?: boolean;
  /** usage: running totals. */
  outputTokens?: number;
  costUsd?: number;
}

const MAX_TEXT = 4000;
const USAGE_EVERY_MS = 5000;

/** One line describing a tool call's input: the command, path or pattern, not the whole object. */
export function summarizeToolInput(tool: string, input: unknown): string {
  if (input && typeof input === "object") {
    const o = input as Record<string, unknown>;
    // Claude Code names (command, file_path…), then agy's (CommandLine, Path, TargetFile).
    for (const k of [
      "command",
      "file_path",
      "path",
      "pattern",
      "url",
      "query",
      "description",
      "CommandLine",
      "Path",
      "TargetFile",
    ]) {
      if (typeof o[k] === "string") return `${tool}: ${(o[k] as string).split("\n")[0]!.slice(0, 200)}`;
    }
  }
  return tool;
}

export class ActivityLog {
  private readonly path: string;
  private text = "";
  private textAt = "";
  private lastUsage = 0;
  private pendingUsage: ActivityLine | undefined;

  constructor(path: string) {
    this.path = path;
  }

  private write(line: ActivityLine): void {
    try {
      appendFileSync(this.path, JSON.stringify(line) + "\n");
    } catch {
      // the run directory may be gone (tests clean up); activity is best effort
    }
  }

  private flushText(): void {
    if (!this.text.trim()) {
      this.text = "";
      return;
    }
    const t = this.text.trim();
    this.write({
      at: this.textAt,
      type: "message",
      text: t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t,
    });
    this.text = "";
  }

  push(ev: HarnessEvent): void {
    const at = new Date().toISOString();
    if (ev.type === "message") {
      if (!this.text) this.textAt = at;
      this.text += ev.text;
      // Streamed text (agy sends deltas): show it every few seconds, at a sentence boundary.
      if (Date.now() - Date.parse(this.textAt) > 3000 && /[\n.!?:]\s*$/.test(this.text)) this.flushText();
      return;
    }
    if (ev.type === "session") return;
    this.flushText();
    if (ev.type === "tool_call")
      this.write({ at, type: "tool", text: summarizeToolInput(ev.tool, ev.input) });
    else if (ev.type === "tool_result") {
      if (!ev.ok) this.write({ at, type: "tool", text: `${ev.tool} failed`, ok: false });
    } else if (ev.type === "file_change") this.write({ at, type: "file", text: ev.path });
    else if (ev.type === "error") this.write({ at, type: "error", text: ev.message.slice(0, MAX_TEXT) });
    else if (ev.type === "usage") {
      const line: ActivityLine = {
        at,
        type: "usage",
        text: `${ev.outputTokens} output tokens${ev.costUsd !== undefined ? `, $${ev.costUsd.toFixed(2)}` : ""}`,
        outputTokens: ev.outputTokens,
        costUsd: ev.costUsd,
      };
      if (Date.now() - this.lastUsage >= USAGE_EVERY_MS) {
        this.lastUsage = Date.now();
        this.pendingUsage = undefined;
        this.write(line);
      } else this.pendingUsage = line;
    }
  }

  close(): void {
    this.flushText();
    if (this.pendingUsage) this.write(this.pendingUsage);
    this.pendingUsage = undefined;
  }
}
