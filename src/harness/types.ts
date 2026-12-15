// Harness adapter contract (docs/05-harness-adapters.md).
import type { AgentResult } from "../result/schema.ts";
import type { SpawnSpec } from "./process.ts";

/** The four kinds of profile adapters map to harness flags; every profile extends one of them. */
export type ProfileName = "planner" | "engineer" | "reviewer" | "auditor";

export interface PermissionProfile {
  /** The profile's name: a built-in one or one defined in team.yaml. */
  name: string;
  /** The built-in kind it extends (itself for the four kinds): what the adapters' flags follow. */
  base: ProfileName;
  /** Globs (relative to cwd) the agent may write. Enforced after the run by diffing the worktree. */
  writePaths: string[];
  /** Globs never writable even if writePaths match (e.g. the ledger, for engineers). */
  denyPaths?: string[];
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
  /** How to read reported cost: billed (API key), notional (subscription, list price), unknown (none). */
  costBasis?: "billed" | "notional" | "unknown";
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
  /** Kill the run once reported (or estimated) cost passes this. */
  budgetUsd?: number;
  /** Kill the run once output tokens pass this: the budget for harnesses that report no cost. */
  budgetOutputTokens?: number;
  /** Shell command prefixes the agent may run, where the harness can restrict them. */
  allowedCommands?: string[];
  /**
   * Check after the run that only paths the profile allows changed; revert the rest and fail the run.
   * `ignore` lists globs Mozart itself writes (ledger files) that are never violations.
   */
  enforceWrites?: { ignore?: string[] };
  /** Extra environment for the child. The base environment is filtered (see process.ts). */
  env?: Record<string, string>;
  /** An MCP config file to load (only these servers; Claude Code: --mcp-config --strict-mcp-config). */
  mcpConfig?: string;
  /** If set, every raw stdout line is appended here. */
  transcriptPath?: string;
  /** Set when the run executes in a container (Docker isolation): the adapter may relax its own sandbox. */
  isolated?: boolean;
  /** Rewrites the spawn (Docker isolation); applied by spawnRun before it starts the process. */
  wrap?: (spec: SpawnSpec, req: RunRequest) => { spec: SpawnSpec; req: RunRequest };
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

export type RunOutcome =
  "completed" | "failed" | "timeout" | "stalled" | "budget_exceeded" | "cancelled" | "rate_limited";

export interface RunResult {
  outcome: RunOutcome;
  exitCode: number | null;
  sessionId?: string;
  finalText: string;
  agentResult?: AgentResult;
  /** Why agentResult is missing, if it is. */
  agentResultError?: string;
  /** Machine-readable cause of a failure: write_violation, denied_actions, harness error text, ... */
  reason?: string;
  /** Paths the run changed outside its profile (already reverted). */
  violations?: string[];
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
  /** The models the CLI offers, when it can list them (for `mozart team models` and the team editor). */
  models?(): Promise<string[]>;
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
