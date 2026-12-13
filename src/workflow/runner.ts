// Runs one agent for the workflow and records it in the ledger: runs/R-xxxxxx/{run.json, prompt.md,
// transcript.jsonl}, run.started / run.finished events, and learnings from the result block.
import { learningTags } from "../memory/learnings.ts";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
    budgetUsd: spec.budgetUsd ?? rt.project.budget.per_run_usd,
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
  if (spec.context) writeFileSync(join(dir, "context.json"), `${JSON.stringify(spec.context, null, 2)}\n`);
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
  const out = await runAgent(
    rt.adapterFor(spec.agent.harness),
    {
      cwd: spec.cwd,
      prompt: spec.prompt,
      systemPrompt: systemPromptFrom(spec.agent.prompt),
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
  if (ar?.learnings.length) {
    const story = spec.story ? ledger.readStory(spec.story) : undefined;
    const tags = spec.tags ?? learningTags({ story, kind: spec.kind, role: spec.agent.role });
    const added = ledger.addLearnings(ar.learnings, id, tags);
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
