// End-of-sprint retro (docs/04-workflow.md, "Phase 6 - Report and Retro"): the Scrum Master reviews
// what happened, writes reports/<sprint>-retro.md, and decides every pending learning.
import { firstAgent, ROLE, type Team } from "../config/team.ts";
import { cap } from "../context/broker.ts";
import { LAYOUT } from "../ledger/ledger.ts";
import type { Sprint } from "../ledger/schemas.ts";
import { computeMetrics } from "../report/metrics.ts";
import { renderMetricsTable } from "../report/views.ts";
import { failureText, runRole, succeeded, type Runtime } from "./runner.ts";

export interface RetroResult {
  ok: boolean;
  accepted: number;
  rejected: number;
  report?: string;
  error?: string;
}

export function retroPath(sprint: Sprint): string {
  return `${LAYOUT.reports}/${sprint.id}-retro.md`;
}

function retroPrompt(rt: Runtime, sprint: Sprint): string {
  const { ledger } = rt;
  const stories = ledger.stories().filter((s) => sprint.stories.includes(s.id));
  const trouble = stories.flatMap((s) => {
    const lines = s.history
      .filter((h) => ["failed", "blocked", "escalated", "changes_requested", "conflict"].includes(h.to))
      .map((h) => `  - ${h.to}: ${h.reason ?? ""}`);
    return lines.length ? [`- ${s.id} ${s.title}`, ...lines] : [];
  });
  const pending = ledger.learnings().filter((l) => l.status === "pending");
  return [
    `Run the retro for ${sprint.id}. Write .mozart/${retroPath(sprint)} and decide every pending learning, as your instructions describe.`,
    `## Numbers (computed by Mozart)\n\n${renderMetricsTable(computeMetrics(ledger))}`,
    `## What went wrong\n\n${cap(trouble.join("\n") || "Nothing failed, blocked or escalated.", 8000, "history")}`,
    `## Pending learnings (${pending.length})\n\n${cap(pending.map((l) => `- ${l.id} [${l.tags.join(", ")}]: ${l.text}`).join("\n") || "None.", 12000, "learnings")}`,
  ].join("\n\n");
}

/** Runs the retro and applies the learning decisions. Never throws for an agent failure. */
export async function runRetro(rt: Runtime, team: Team, sprint: Sprint): Promise<RetroResult> {
  const res = await runRole(rt, {
    kind: "retro",
    agent: firstAgent(team, ROLE.sm),
    cwd: rt.ledger.repo,
    prompt: retroPrompt(rt, sprint),
  });
  if (!succeeded(res)) {
    const error = failureText(res);
    rt.ledger.appendEvent("retro.failed", { run: res.record.id, data: { sprint: sprint.id, error } });
    return { ok: false, accepted: 0, rejected: 0, error };
  }
  const pending = new Set(
    rt.ledger
      .learnings()
      .filter((l) => l.status === "pending")
      .map((l) => l.id),
  );
  let accepted = 0;
  let rejected = 0;
  for (const d of res.result.agentResult!.decisions) {
    if (!pending.has(d.id)) continue;
    pending.delete(d.id);
    const status = d.decision === "accept" ? "accepted" : "rejected";
    rt.ledger.setLearningStatus([d.id], status, { reason: d.reason, text: d.text });
    if (status === "accepted") accepted++;
    else rejected++;
  }
  const report = rt.ledger.readText(retroPath(sprint)) ? `.mozart/${retroPath(sprint)}` : undefined;
  rt.ledger.appendEvent("retro.done", {
    run: res.record.id,
    data: { sprint: sprint.id, accepted, rejected, undecided: pending.size, report },
  });
  return { ok: true, accepted, rejected, report };
}
