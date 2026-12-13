// Phase 1 exit-run findings, fixed in Phase 2 M1 (docs/spikes/phase-1-exit.md).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { loadProjectConfig } from "../../src/config/project.ts";
import { writeReport } from "../../src/report/report.ts";
import { analyzeGraph } from "../../src/scheduler/waves.ts";
import { renderPlan } from "../../src/workflow/backlog.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { allowStory } from "../../src/workflow/human.ts";
import { sprintProject } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const block = (o: Record<string, unknown>) => "```json\n" + JSON.stringify(o) + "\n```";
const eng = (id: string, extra: Partial<FakeTurn> = {}): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [{ write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
  final: RESULT_DONE({ summary: `built ${id}` }),
  ...extra,
});

describe("Phase 1 findings", () => {
  it("sends a permission request straight to the human, and `allow` resumes the story", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "# Story S-001:",
            once: true,
            steps: [],
            final: block({
              status: "blocked",
              summary: "needs chmod",
              questions: ["bin/todo.js must be executable"],
              permission_requests: ["chmod +x bin/todo.js"],
            }),
          },
          { ...eng("S-001"), when: "needs more work" },
        ],
      },
      [{ id: "S-001" }],
    );
    const projectFile = join(p.repo, ".mozart/project.yaml");
    const original = readFileSync(projectFile, "utf8");
    const first = await new Engine(p.rt, p.team).run();
    expect(first.status).toBe("needs_you");
    expect(first.needsYou[0]).toMatch(
      /S-001 needs permission to run `chmod \+x bin\/todo\.js` {2}→ {2}mozart allow S-001/,
    );
    expect(p.ledger.runs().map((r) => r.kind)).toEqual(["implement"]); // no triage
    expect(p.ledger.readStory("S-001")).toMatchObject({ escalation: "permission", awaiting_human: true });

    expect(allowStory(p.ledger, p.project, "S-001")).toMatch(/Allowed chmod \+x bin\/todo\.js/);
    expect(p.project.commands.allow).toEqual(["chmod +x bin/todo.js"]);
    expect(loadProjectConfig(p.repo).commands.allow).toEqual(["chmod +x bin/todo.js"]);
    // the rest of the file, comments included, is kept
    expect(readFileSync(projectFile, "utf8")).toContain(original.split("\n")[0]);
    const s = p.ledger.readStory("S-001");
    expect(s).toMatchObject({ status: "ready", permission_requests: [] });
    expect(s.escalation).toBeUndefined();
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    const events = p.ledger.events().filter((e) => e.type === "human.intervention");
    expect(events.map((e) => e.data?.kind)).toEqual(["allow"]);
  });

  it("records the kind of escalation the Scrum Master chose", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Role: Scrum Master",
            steps: [],
            final: block({
              status: "needs_input",
              summary: "product",
              questions: ["Sync?"],
              escalate: "product",
            }),
          },
          {
            when: "# Story S-001:",
            steps: [],
            final: block({ status: "blocked", summary: "q", questions: ["Sync?"] }),
          },
        ],
      },
      [{ id: "S-001" }],
    );
    await new Engine(p.rt, p.team).run();
    expect(p.ledger.readStory("S-001")).toMatchObject({ status: "blocked", escalation: "product" });
    const ev = p.ledger.events().find((e) => e.type === "story.needs_human");
    expect(ev?.data).toMatchObject({ reason: "question", escalation: "product" });
  });

  it("keeps findings from passing reviews and engineers' follow-ups, and reports them", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Role: Tester",
            steps: [],
            final: RESULT_DONE({ verdict: "pass", findings: ["No test for an empty title"] }),
          },
          eng("S-001", {
            final: RESULT_DONE({ follow_ups: [{ title: "Add an index", reason: "list is O(n)" }] }),
          }),
        ],
      },
      [{ id: "S-001", needs: ["tester"] }],
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    expect(p.ledger.followUps().map((u) => [u.id, u.story, u.source, u.text, u.status])).toEqual([
      ["U-1", "S-001", "engineer-1", "Add an index: list is O(n)", "open"],
      ["U-2", "S-001", "tester", "No test for an empty title", "open"],
    ]);
    const rep = await writeReport(p.rt, p.team, { agent: false });
    expect(readFileSync(join(p.repo, rep.path), "utf8")).toMatch(
      /## Follow-ups \(2 open\)[\s\S]*\*\*U-2\*\* \(S-001, tester\): No test for an empty title/,
    );
  });

  it("gives each run a scratch TMPDIR outside the worktree and removes it", async () => {
    const p = await sprintProject(
      {
        turns: [
          eng("S-001", {
            steps: [
              { write: "$TMPDIR/verify.sh", content: "echo hi\n" },
              { write: "src/a.txt", content: "a" },
              { commit: "S-001: a" },
            ],
          }),
        ],
      },
      [{ id: "S-001" }],
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    const run = p.ledger.runs()[0]!;
    expect(run.outcome).toBe("completed");
    expect(run.violations).toBeUndefined();
    expect(existsSync(join(p.ledger.runDir(run.id), "tmp"))).toBe(false);
  });

  it("runs the Scrum Master's retro at sprint end and applies its learning decisions", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Run the retro for sprint-01",
            steps: [{ write: ".mozart/reports/sprint-01-retro.md", content: "# Retro\nWent well.\n" }],
            final: RESULT_DONE({
              decisions: [
                { id: "L-1", decision: "accept", text: "Helpers live in test/helpers.js", reason: "useful" },
                { id: "L-2", decision: "reject", reason: "one-off" },
              ],
            }),
          },
          eng("S-001", {
            final: RESULT_DONE({ learnings: ["helpers are in test/helpers.js", "S-001 took a while"] }),
          }),
        ],
      },
      [{ id: "S-001" }],
      { project: { workflow: { retro: true } } },
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    expect(p.ledger.learnings().map((l) => [l.id, l.status, l.text, l.reason])).toEqual([
      ["L-1", "accepted", "Helpers live in test/helpers.js", "useful"],
      ["L-2", "rejected", "S-001 took a while", "one-off"],
    ]);
    expect(p.ledger.events().find((e) => e.type === "retro.done")?.data).toMatchObject({
      sprint: "sprint-01",
      accepted: 1,
      rejected: 1,
      report: ".mozart/reports/sprint-01-retro.md",
    });
    // the retro ran before the sprint was marked done
    const types = p.ledger.events().map((e) => e.type);
    expect(types.indexOf("retro.done")).toBeLessThan(types.indexOf("sprint.done"));
  });
});

describe("critical path", () => {
  it("is the longest dependency chain by points", () => {
    const g = analyzeGraph([
      { id: "S-1", estimate: 2 },
      { id: "S-2", estimate: 5, depends_on: ["S-1"] },
      { id: "S-3", estimate: 1, depends_on: ["S-1"] },
      { id: "S-4", estimate: 1, depends_on: ["S-2", "S-3"] },
      { id: "S-5", estimate: 3 },
    ]);
    expect(g.criticalPath).toEqual(["S-1", "S-2", "S-4"]);
    expect(g.criticalPoints).toBe(8);
  });

  it("shows in the plan, with a hint when one chain dominates", async () => {
    const p = await sprintProject({ turns: [] }, [
      { id: "S-001" },
      { id: "S-002", depends_on: ["S-001"] },
      { id: "S-003", depends_on: ["S-002"] },
    ]);
    const text = renderPlan(p.ledger.stories(), p.ledger.currentSprint());
    expect(text).toMatch(/Critical path \(6 of 6 points\): S-001 → S-002 → S-003/);
    expect(text).toMatch(/splitting along interfaces/);
  });
});
