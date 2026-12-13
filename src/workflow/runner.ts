// Runs one agent for the workflow and records it in the ledger: runs/R-xxxxxx/{run.json, prompt.md,
// transcript.jsonl}, run.started / run.finished events, and learnings from the result block.
import { notesFor, type RoleNotes } from "../memory/prompt-notes.ts";
import { fileURLToPath } from "node:url";
import { MCP_SERVER_NAME, PROPOSED_LEARNINGS } from "../memory/mcp.ts";
import { learningTags } from "../memory/learnings.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ActivityLog } from "./activity.ts";
import { join, relative } from "node:path";
import type { Agent } from "../config/team.ts";
import type { ProjectConfig } from "../config/project.ts";
import { runAgent, type AgentRunOutcome } from "../harness/run.ts";
import type { HarnessAdapter, HarnessEvent } from "../harness/types.ts";
import { MOZART_OWNED, type Ledger } from "../ledger/ledger.ts";
import type { RunKind, RunRecord } from "../ledger/schemas.ts";
import { systemPromptFrom } from "../roles.ts";

export type CostBasis = "billed" | "notional" | "unknown";

/** What a workflow step needs to run agents. */
export interface Runtime {
  ledger: Ledger;
  project: ProjectConfig;
  adapterFor(harness: string): HarnessAdapter;
  /** From the harness probe: how its reported cost should be read. */
  costBasis(harness: string): CostBasis;
  /** Live harness events, e.g. for terminal progress. */
  onEvent?(run: RunRecord, ev: HarnessEvent): void;
  /** Aborted when the human stops Mozart: runs are cancelled. */
  signal?: AbortSignal;
}

export interface RoleRun {
  kind: RunKind;
  agent: Agent;
  cwd: string;
  prompt: string;
  story?: string;
  resumeSessionId?: string;
  allowedCommands?: string[];
  /** Override the per-run budget (e.g. what is left of the story budget). */
  budgetUsd?: number;
  /** What the prompt took from the project's memory (ContextBroker.context), kept as context.json. */
  context?: Record<string, string[]>;
  /** Tags for learnings recorded by this run (e.g. the story's areas). */
  tags?: string[];
  /** Called once the run is recorded, before the harness starts (to mark the story's active run). */
  onStart?: (record: RunRecord) => void;
}

export interface RoleRunResult extends AgentRunOutcome {
  record: RunRecord;
}

/** Per-run budget: dollars where the harness reports cost, output tokens where it does not. */
function budgets(rt: Runtime, spec: RoleRun): { budgetUsd?: number; budgetOutputTokens: number } {
  return {
    budgetUsd: spec.budgetUsd ?? rt.project.budget.per_kind[spec.kind] ?? rt.project.budget.per_run_usd,
    budgetOutputTokens: rt.project.budget.per_run_output_tokens,
  };
}

export async function runRole(rt: Runtime, spec: RoleRun): Promise<RoleRunResult> {
  const { ledger } = rt;
  const id = ledger.newRunId();
  const dir = ledger.runDir(id);
  const record: RunRecord = {
    id,
    kind: spec.kind,
    role: spec.agent.role,
    agent: spec.agent.name,
    harness: spec.agent.harness,
    model: spec.agent.model,
    story: spec.story,
    cwd: relative(ledger.repo, spec.cwd) || ".",
    started_at: new Date().toISOString(),
  };
  ledger.writeRun(record);
  writeFileSync(join(dir, "prompt.md"), spec.prompt);
  const notesUsed = notesFor(ledger, spec.agent.role).ids;
  const context = { ...spec.context, ...(notesUsed.length ? { prompt_notes: notesUsed } : {}) };
  if (Object.keys(context).length)
    writeFileSync(join(dir, "context.json"), `${JSON.stringify(context, null, 2)}\n`);
  ledger.appendEvent("run.started", {
    run: id,
    story: spec.story,
    data: {
      kind: spec.kind,
      agent: spec.agent.name,
      harness: spec.agent.harness,
      resumed: !!spec.resumeSessionId,
    },
  });

  spec.onStart?.(record);
  // A scratch directory per run (Phase 1 exit finding 4): temporary files stay visible and are removed.
  const tmp = join(dir, "tmp");
  mkdirSync(tmp, { recursive: true });
  const activity = new ActivityLog(join(dir, "activity.jsonl"));
  const mcpConfig = memoryServerConfig(rt, spec, dir, id);
  const notes = notesFor(ledger, spec.agent.role);
  const out = await runAgent(
    rt.adapterFor(spec.agent.harness),
    {
      cwd: spec.cwd,
      prompt: spec.prompt,
      systemPrompt: composeSystemPrompt(spec.agent.prompt, notes, !!mcpConfig),
      mcpConfig,
      model: spec.agent.model,
      permissions: spec.agent.profile,
      resumeSessionId: spec.resumeSessionId,
      timeoutSec: spec.agent.timeoutSec,
      stallSec: spec.agent.stallSec,
      ...budgets(rt, spec),
      allowedCommands: spec.allowedCommands,
      enforceWrites: { ignore: MOZART_OWNED },
      transcriptPath: join(dir, "transcript.jsonl"),
      env: { TMPDIR: tmp },
    },
    (ev) => {
      activity.push(ev);
      rt.onEvent?.(record, ev);
    },
    rt.signal,
  ).finally(() => {
    activity.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const r = out.result;
  const ar = r.agentResult;
  Object.assign(record, {
    finished_at: new Date().toISOString(),
    outcome: r.outcome,
    reason:
      r.reason ??
      (r.outcome === "completed" && !ar ? `no valid result block: ${r.agentResultError}` : undefined),
    status: ar?.status,
    verdict: ar?.verdict,
    summary: ar?.summary,
    session_id: r.sessionId,
    repaired: out.repaired,
    usage: out.usage,
    cost_basis: out.usage.costUsd === undefined ? "unknown" : rt.costBasis(spec.agent.harness),
    duration_ms: out.durationMs,
    violations: r.violations?.length ? r.violations : undefined,
  } satisfies Partial<RunRecord>);
  ledger.writeRun(record);
  ledger.appendEvent("run.finished", {
    run: id,
    story: spec.story,
    data: {
      kind: spec.kind,
      agent: spec.agent.name,
      outcome: r.outcome,
      status: ar?.status,
      verdict: ar?.verdict,
      reason: record.reason,
      cost_usd: out.usage.costUsd,
      output_tokens: out.usage.outputTokens,
    },
  });
  const proposed = readProposed(dir);
  if (ar?.learnings.length || proposed.length) {
    const story = spec.story ? ledger.readStory(spec.story) : undefined;
    const tags = spec.tags ?? learningTags({ story, kind: spec.kind, role: spec.agent.role });
    const added = [
      ...ledger.addLearnings(ar?.learnings ?? [], id, tags),
      ...proposed.flatMap((p) => ledger.addLearnings([p.text], id, [...new Set([...tags, ...p.tags])])),
    ];
    if (rt.project.memory.learnings_auto_accept && added.length)
      ledger.setLearningStatus(
        added.map((l) => l.id),
        "accepted",
      );
    if (added.length)
      ledger.appendEvent("learning.recorded", { run: id, data: { ids: added.map((l) => l.id) } });
  }
  return { ...out, record };
}

const MCP_ADVICE = `## Project memory tools

You have the ${MCP_SERVER_NAME} tools: search_memory (learnings, review findings, earlier stories, decisions, design, files), get_story, get_decision and list_learnings. Search before working in an area you have not seen, or when a test or a reviewer surprises you. propose_learning records a fact the next engineer should know; it is reviewed at the end of the sprint.`;

/** A role's system prompt: its instructions and the result contract, the project's approved notes, the memory tools. */
export function composeSystemPrompt(promptPath: string, notes: RoleNotes, mcp: boolean): string {
  return [systemPromptFrom(promptPath), notes.text, mcp ? MCP_ADVICE : ""].filter(Boolean).join("\n\n");
}

/** Harnesses that take a per-run MCP config (agy has only a global one). */
export const MCP_HARNESSES = ["claude-code", "codex", "opencode"];

/** Writes the run's MCP config for the memory server, for Claude Code runs when memory.mcp is on. */
function memoryServerConfig(rt: Runtime, spec: RoleRun, dir: string, runId: string): string | undefined {
  if (!rt.project.memory.mcp || !MCP_HARNESSES.includes(rt.adapterFor(spec.agent.harness).id))
    return undefined;
  const path = join(dir, "mcp.json");
  const server = {
    command: process.execPath,
    args: ["--no-warnings", MEMORY_SERVER_BIN, "--repo", rt.ledger.repo],
    env: { MOZART_RUN_ID: runId },
  };
  writeFileSync(path, `${JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: server } }, null, 2)}\n`);
  return path;
}

const MEMORY_SERVER_BIN = fileURLToPath(new URL("../../bin/mozart-memory-mcp.ts", import.meta.url));

/** Learnings the agent proposed through the memory server during the run. */
function readProposed(dir: string): { text: string; tags: string[] }[] {
  const p = join(dir, PROPOSED_LEARNINGS);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .flatMap((l) => {
      try {
        const v = JSON.parse(l) as { text?: unknown; tags?: unknown };
        return typeof v.text === "string" && v.text.trim()
          ? [
              {
                text: v.text,
                tags: Array.isArray(v.tags) ? v.tags.filter((t): t is string => typeof t === "string") : [],
              },
            ]
          : [];
      } catch {
        return [];
      }
    });
}

/** A run that completed with a valid result block. */
export function succeeded(r: RoleRunResult): boolean {
  return r.result.outcome === "completed" && !!r.result.agentResult;
}

/** One line describing why a run did not succeed. */
export function failureText(r: RoleRunResult): string {
  const res = r.result;
  if (res.violations?.length)
    return `it changed files its role may not write, so Mozart reverted them: ${res.violations.join(", ")}`;
  if (res.outcome !== "completed") return `${res.outcome}${res.reason ? `: ${res.reason}` : ""}`;
  if (!res.agentResult) return `no valid result block (${res.agentResultError})`;
  return `${res.agentResult.status}: ${res.agentResult.summary}`;
}
