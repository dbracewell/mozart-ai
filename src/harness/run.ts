// Runs an agent to completion with the result-block contract: one repair turn if the result block
// is missing or invalid, then give up (docs/02-architecture.md, "Agent contract").
import { repairPrompt } from "../result/extract.ts";
import { newViolations, revertPaths, takeWriteSnapshot } from "./profiles.ts";
import type { HarnessAdapter, HarnessEvent, RunRequest, RunResult, Usage } from "./types.ts";

export interface AgentRunOutcome {
  /** The last run (the repair run, if there was one). */
  result: RunResult;
  repaired: boolean;
  /** Usage summed over all turns. */
  usage: Usage;
  durationMs: number;
}

function addUsage(a: Usage, b: Usage): Usage {
  const cost =
    a.costUsd === undefined && b.costUsd === undefined ? undefined : (a.costUsd ?? 0) + (b.costUsd ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: cost,
  };
}

export async function runAgent(
  adapter: HarnessAdapter,
  req: RunRequest,
  onEvent?: (ev: HarnessEvent) => void,
  signal?: AbortSignal,
): Promise<AgentRunOutcome> {
  const once = async (r: RunRequest): Promise<RunResult> => {
    const handle = adapter.start(r);
    const cancel = () => void handle.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    try {
      for await (const ev of handle.events) onEvent?.(ev);
      return await handle.result;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };

  const snap = req.enforceWrites ? await takeWriteSnapshot(req.cwd) : undefined;
  const out = await withRepair(once, req);
  if (snap) {
    const violations = await newViolations(req.cwd, req.permissions, snap, req.enforceWrites?.ignore);
    if (violations.length) {
      // Docs 05: where a harness cannot restrict writes, Mozart rejects the run after the fact (H3).
      await revertPaths(req.cwd, snap.base, violations);
      out.result = {
        ...out.result,
        outcome: "failed",
        reason: "write_violation",
        violations,
        agentResult: undefined,
        agentResultError: `changed files outside its permissions (reverted): ${violations.join(", ")}`,
      };
    }
  }
  return out;
}

async function withRepair(
  once: (r: RunRequest) => Promise<RunResult>,
  req: RunRequest,
): Promise<AgentRunOutcome> {
  const first = await once(req);
  if (first.outcome !== "completed" || first.agentResult || !first.sessionId) {
    return { result: first, repaired: false, usage: first.usage, durationMs: first.durationMs };
  }
  const second = await once({
    ...req,
    prompt: repairPrompt(first.agentResultError ?? "missing"),
    resumeSessionId: first.sessionId,
  });
  return {
    result: second,
    repaired: true,
    usage: addUsage(first.usage, second.usage),
    durationMs: first.durationMs + second.durationMs,
  };
}
