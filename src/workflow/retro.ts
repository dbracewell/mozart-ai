// End-of-sprint retro (docs/04-workflow.md, "Phase 6 - Report and Retro"): the Scrum Master reviews
// what happened, writes reports/<sprint>-retro.md, and decides every pending learning.
import { firstAgent, ROLE, type Team } from "../config/team.ts";
import { cap } from "../context/broker.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { LAYOUT, type Ledger } from "../ledger/ledger.ts";
import type { Sprint } from "../ledger/schemas.ts";
import { computeMetrics } from "../report/metrics.ts";
import { renderMetricsTable } from "../report/views.ts";
import { failureText, runRole, succeeded, type Runtime } from "./runner.ts";

export interface RetroResult {
  ok: boolean;
  accepted: number;
  rejected: number;
  retired: number;
  /** Prompt notes the retro proposed. */
  notes: number;
  report?: string;
  error?: string;
}

/** How many prompts each memory item was put in, from the runs' context.json. */
export function retrievalCounts(ledger: Ledger, kind = "learnings"): Map<string, number> {
  const counts = new Map<string, number>();
  for (const id of ledger.runIds()) {
    try {
      const ctx = JSON.parse(readFileSync(join(ledger.runDir(id), "context.json"), "utf8")) as Record<
        string,
        string[]
      >;
      for (const x of ctx[kind] ?? []) counts.set(x, (counts.get(x) ?? 0) + 1);
    } catch {
      // no context.json: the run took nothing from memory
    }
  }
  return counts;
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
  const all = ledger.learnings();
  const pending = all.filter((l) => l.status === "pending");
  const areas = new Set(stories.flatMap((s) => [s.id, ...(s.epic ? [s.epic] : []), ...s.areas]));
  const uses = retrievalCounts(ledger);
  const related = all.filter((l) => l.status === "accepted" && l.tags.some((t) => areas.has(t)));
  return [
    `Run the retro for ${sprint.id}. Write .mozart/${retroPath(sprint)} and decide every pending learning, as your instructions describe.`,
    `## Numbers (computed by Mozart)\n\n${renderMetricsTable(computeMetrics(ledger))}`,
    `## What went wrong\n\n${cap(trouble.join("\n") || "Nothing failed, blocked or escalated.", 8000, "history")}`,
    `## Pending learnings (${pending.length})\n\n${cap(pending.map((l) => `- ${l.id} [${l.tags.join(", ")}]${l.similar_to ? ` (like ${l.similar_to})` : ""}: ${l.text}`).join("\n") || "None.", 12000, "learnings")}`,
    `## Prompt notes approved so far\n\n${
      ledger
        .promptNotes()
        .filter((n) => n.status === "approved")
        .map(
          (n) =>
            `- ${n.id} (${n.role}, approved ${n.decided?.slice(0, 10) ?? "?"}${n.sprint ? `, from the ${n.sprint} retro` : ""}): ${n.text}`,
        )
        .join("\n") || "None."
    }`,
    `## Accepted learnings for this sprint's areas (${related.length})\n\n${cap(related.map((l) => `- ${l.id} (in ${uses.get(l.id) ?? 0} prompts) [${l.tags.join(", ")}]: ${l.text}`).join("\n") || "None.", 8000, "accepted learnings")}`,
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
    return { ok: false, accepted: 0, rejected: 0, retired: 0, notes: 0, error };
  }
  const pending = new Set(
    rt.ledger
      .learnings()
      .filter((l) => l.status === "pending")
      .map((l) => l.id),
  );
  let accepted = 0;
  let rejected = 0;
  let retired = 0;
  const acceptedIds = new Set(
    rt.ledger
      .learnings()
      .filter((l) => l.status === "accepted")
      .map((l) => l.id),
  );
  for (const d of res.result.agentResult!.decisions) {
    if (d.decision === "retire") {
      if (!acceptedIds.has(d.id)) continue;
      acceptedIds.delete(d.id);
      rt.ledger.setLearningStatus([d.id], "retired", { reason: d.reason });
      retired++;
      continue;
    }
    if (!pending.has(d.id)) continue;
    pending.delete(d.id);
    const status = d.decision === "accept" ? "accepted" : "rejected";
    rt.ledger.setLearningStatus([d.id], status, { reason: d.reason, text: d.text });
    if (status === "accepted") accepted++;
    else rejected++;
  }
  const ar = res.result.agentResult!;
  const roles = new Set(team.agents.map((a) => a.role));
  const proposed = rt.ledger.addPromptNotes(
    ar.prompt_notes.filter((n) => roles.has(n.role)).slice(0, 5),
    res.record.id,
    sprint.id,
  );
  if (proposed.length)
    rt.ledger.appendEvent("prompt_note.proposed", {
      run: res.record.id,
      data: { ids: proposed.map((n) => n.id) },
    });
  const approved = new Set(
    rt.ledger
      .promptNotes()
      .filter((n) => n.status === "approved")
      .map((n) => n.id),
  );
  for (const r of ar.retire_notes.filter((x) => approved.has(x.id))) {
    rt.ledger.setPromptNoteStatus([r.id], "retired", { note: r.reason || "retired by the retro" });
    rt.ledger.appendEvent("prompt_note.retired", {
      run: res.record.id,
      data: { id: r.id, reason: r.reason },
    });
  }
  const report = rt.ledger.readText(retroPath(sprint)) ? `.mozart/${retroPath(sprint)}` : undefined;
  rt.ledger.appendEvent("retro.done", {
    run: res.record.id,
    data: {
      sprint: sprint.id,
      accepted,
      rejected,
      retired,
      undecided: pending.size,
      report,
      notes: proposed.length,
    },
  });
  return { ok: true, accepted, rejected, retired, notes: proposed.length, report };
}
