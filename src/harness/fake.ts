// Adapter for bin/mozart-fake-harness.ts, used by tests and dry-run spikes.
import { execFile } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { spawnRun } from "./process.ts";
import type { Capabilities, HarnessAdapter, HarnessEvent, RunRequest, StreamParser, Usage } from "./types.ts";

export const FAKE_HARNESS_BIN = fileURLToPath(
  new URL(`../../bin/mozart-fake-harness${extname(import.meta.url)}`, import.meta.url),
);

export class FakeStreamParser implements StreamParser {
  private final = "";
  private texts: string[] = [];
  private session: string | undefined;
  private use: Usage = { inputTokens: 0, outputTokens: 0 };
  private error: string | undefined;

  push(line: string): HarnessEvent[] {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return [];
    }
    switch (rec.type) {
      case "session":
        this.session = String(rec.session_id);
        return [{ type: "session", sessionId: this.session }];
      case "text":
        this.texts.push(String(rec.text));
        return [{ type: "message", text: String(rec.text) }];
      case "tool":
        return [
          { type: "tool_call", tool: String(rec.name), input: rec.input },
          { type: "tool_result", tool: String(rec.name), ok: rec.ok !== false },
        ];
      case "file":
        return [{ type: "file_change", path: String(rec.path) }];
      case "usage": {
        this.use = {
          inputTokens: this.use.inputTokens + Number(rec.input),
          outputTokens: this.use.outputTokens + Number(rec.output),
          costUsd: rec.cost === undefined ? this.use.costUsd : (this.use.costUsd ?? 0) + Number(rec.cost),
        };
        return [
          {
            type: "usage",
            inputTokens: Number(rec.input),
            outputTokens: Number(rec.output),
            costUsd: rec.cost as number,
          },
        ];
      }
      case "final":
        this.final = String(rec.text);
        if (rec.error) this.error = String(rec.error);
        return [];
      default:
        return [];
    }
  }
  finalText(): string {
    return this.final || this.texts.join("\n");
  }
  sessionId(): string | undefined {
    return this.session;
  }
  usage(): Usage {
    return this.use;
  }
  reportedError(): string | undefined {
    return this.error;
  }
}

export class FakeAdapter implements HarnessAdapter {
  readonly id = "fake";
  private readonly scenarioPath: string;
  constructor(scenarioPath: string) {
    this.scenarioPath = scenarioPath;
  }

  async probe(): Promise<Capabilities> {
    const { stdout } = await promisify(execFile)(process.execPath, [FAKE_HARNESS_BIN, "--version"]);
    return { id: this.id, installed: true, authenticated: true, version: stdout.trim(), notes: [] };
  }

  start(req: RunRequest) {
    const args = [FAKE_HARNESS_BIN, "--scenario", this.scenarioPath];
    if (req.resumeSessionId) args.push("--resume", req.resumeSessionId);
    const prompt = req.systemPrompt ? `${req.systemPrompt}\n\n${req.prompt}` : req.prompt;
    return spawnRun(
      {
        command: req.isolated ? "node" : process.execPath,
        args,
        stdin: prompt,
        envAllowPrefixes: ["GIT_"],
        parser: new FakeStreamParser(),
      },
      req,
    );
  }
}
