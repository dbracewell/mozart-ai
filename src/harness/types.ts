// Harness adapter contract (docs/05-harness-adapters.md).
import type { AgentResult } from "../result/schema.ts";

export type ProfileName = "planner" | "engineer" | "reviewer";

export interface PermissionProfile {
  name: ProfileName;
  /** Globs (relative to cwd) the agent may write. Enforced after the run by diffing the worktree. */
  writePaths: string[];
  /** May the agent run shell commands at all? Fine-grained command lists are a Phase 1 concern. */
  shell: "none" | "read_only" | "build_test";
}

export interface Capabilities {
  id: string;
  installed: boolean;
  version?: string;
  authenticated?: boolean;
  /** Free-form notes from the probe (missing features, auth hints). */
  notes: string[];
}

export interface RunRequest {
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  model?: string;
  permissions: PermissionProfile;
  resumeSessionId?: string;
  /** Hard timeout: the process is killed after this. */
  timeoutSec: number;
  /** Kill the run if no output arrives for this long. Defaults to timeoutSec. */
  stallSec?: number;
  /** Kill the run once reported cost passes this. Only works for harnesses that report cost. */
  budgetUsd?: number;
  /** Extra environment for the child. The base environment is filtered (see process.ts). */
  env?: Record<string, string>;
  /** If set, every raw stdout line is appended here. */
  transcriptPath?: string;
}

export type HarnessEvent =
  | { type: "session"; sessionId: string }
  | { type: "message"; text: string }
  | { type: "tool_call"; tool: string; input: unknown }
  | { type: "tool_result"; tool: string; ok: boolean }
  | { type: "file_change"; path: string }
  | { type: "usage"; inputTokens: number; outputTokens: number; costUsd?: number }
  | { type: "error"; message: string };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Undefined when the harness does not report cost (e.g. subscription billing). */
  costUsd?: number;
}

export type RunOutcome = "completed" | "failed" | "timeout" | "stalled" | "budget_exceeded" | "cancelled";

export interface RunResult {
  outcome: RunOutcome;
  exitCode: number | null;
  sessionId?: string;
  finalText: string;
  agentResult?: AgentResult;
  /** Why agentResult is missing, if it is. */
  agentResultError?: string;
  usage: Usage;
  durationMs: number;
  stderr: string;
}

export interface RunHandle {
  events: AsyncIterable<HarnessEvent>;
  result: Promise<RunResult>;
  cancel(): Promise<void>;
}

export interface HarnessAdapter {
  id: string;
  probe(): Promise<Capabilities>;
  start(req: RunRequest): RunHandle;
}

/**
 * Turns raw stdout lines of one harness into normalized events.
 * One parser instance per run; it accumulates the final text, session id and usage.
 */
export interface StreamParser {
  /** Parse one stdout line. Unknown lines produce no events. */
  push(line: string): HarnessEvent[];
  finalText(): string;
  sessionId(): string | undefined;
  usage(): Usage;
  /** True if the stream itself reported the turn as an error. */
  reportedError(): string | undefined;
}
