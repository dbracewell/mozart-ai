// Phase 2 M2: several sprints, the delta plan, carry-over and projections.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { LAYOUT } from "../../src/ledger/ledger.ts";
import { computeMetrics } from "../../src/report/metrics.ts";
import { nextStep } from "../../src/report/views.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { approve, gateStatus } from "../../src/workflow/gates.ts";
import { retryStory } from "../../src/workflow/human.ts";
import { planProject } from "../../src/workflow/planning.ts";
import { sprintProject } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const eng = (id: string, extra: Partial<FakeTurn> = {}): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [{ write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
  final: RESULT_DONE({ summary: `built ${id}` }),
  ...extra,
});

const S003 = `id: S-003
epic: E-2
title: Add tags
description: Tags on todos.
acceptance_criteria: [todos have tags]
estimate: 3
depends_on: [S-001]
areas: [src/S-003.txt]
follow_ups: [U-1]
`;

describe("sprints", () => {
  it("closes follow-ups that finished work covers, and shows engineers their sprint-mates", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Update the design",
            steps: [
              { write: ".mozart/backlog/epics/E-2.yaml", content: "id: E-2\ntitle: Tags\nrisk: low\n" },
            ],
            final: RESULT_DONE(),
          },
          {
            when: "Plan the next sprint",
            steps: [{ write: ".mozart/backlog/stories/S-003.yaml", content: S003 }],
            final: RESULT_DONE({ follow_ups_closed: [{ id: "U-2", reason: "S-002 already did it" }] }),
          },
          {
            when: "Role: Tester",
            steps: [],
            final: RESULT_DONE({ verdict: "pass", findings: ["no tags yet", "README lacks examples"] }),
          },
          eng("S-001"),
          eng("S-002"),
          eng("S-003"),
        ],
      },
      [{ id: "S-001", needs: ["tester"] }, { id: "S-002" }],
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    expect(p.ledger.followUps().map((u) => [u.id, u.status])).toEqual([
      ["U-1", "open"],
      ["U-2", "open"],
    ]);
    // S-001's engineer saw S-002 as a sprint-mate
    const prompts = p.ledger
      .runs()
      .filter((r) => r.kind === "implement" && r.story === "S-001")
      .map((r) => readFileSync(join(p.ledger.path(`runs/${r.id}`), "prompt.md"), "utf8"));
    expect(prompts[0]).toMatch(/## Other stories in this sprint[\s\S]*- S-002 \[\w+\] Story S-002/);

    p.ledger.writeText(LAYOUT.features, "# Features\n## F-1 Core\n## F-2 Tags\n");
    approve(p.ledger, p.project, "features");
    expect((await planProject(p.rt, p.team, { next: true })).status).toBe("planned");
    expect(p.ledger.followUps().map((u) => [u.id, u.status, u.reason])).toEqual([
      ["U-1", "planned", undefined],
      ["U-2", "done", "S-002 already did it"],
    ]);
    expect(p.ledger.events().some((e) => e.type === "followup.closed")).toBe(true);
  });

  it("plans the next sprint from changed features and follow-ups, carrying unfinished work over", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Update the design",
            steps: [
              { write: ".mozart/backlog/epics/E-2.yaml", content: "id: E-2\ntitle: Tags\nrisk: low\n" },
            ],
            final: RESULT_DONE(),
          },
          {
            when: "Plan the next sprint",
            once: true,
            steps: [
              { write: ".mozart/backlog/stories/S-003.yaml", content: S003 },
              // tampering with a finished story is undone
              { write: ".mozart/backlog/stories/S-001.yaml", content: "id: S-001\ntitle: rewritten\n" },
            ],
            final: RESULT_DONE(),
          },
          { when: "Plan the next sprint", steps: [], final: RESULT_DONE({ summary: "nothing new" }) },
          {
            when: "Role: Tester",
            steps: [],
            final: RESULT_DONE({ verdict: "pass", findings: ["no tags yet"] }),
          },
          { ...eng("S-002"), once: true, steps: [], final: "no result" },
          eng("S-001"),
          eng("S-002"),
          eng("S-003"),
        ],
      },
      [{ id: "S-001", needs: ["tester"] }, { id: "S-002" }],
      { project: { workflow: { max_retries: 0 } } },
    );

    // Sprint 1: S-001 merges (with a finding), S-002 escalates
    expect((await new Engine(p.rt, p.team).run()).status).toBe("needs_you");
    expect(p.ledger.followUps().map((u) => u.id)).toEqual(["U-1"]);

    // The human changes the features mid-way; the running sprint stays approved
    p.ledger.writeText(LAYOUT.features, "# Features\n## F-1 Core\n## F-2 Tags\n");
    approve(p.ledger, p.project, "features");
    expect(gateStatus(p.ledger, p.project)).toMatchObject({ sprintApproved: true, planReady: false });
    expect(nextStep(p.ledger, p.project)).toMatch(
      /finish sprint-01; the changed features are planned with `mozart plan --next`/,
    );

    const plan = await planProject(p.rt, p.team);
    expect(plan.status).toBe("planned");
    expect(plan.warnings.join()).toMatch(/changed S-001, which had started: restored it/);
    expect(p.ledger.readStory("S-001").title).not.toBe("rewritten");
    expect(plan.message).toMatch(/sprint-02: 2 stories, 5 points/);

    const [s1, s2] = p.ledger.sprints();
    expect(s1).toMatchObject({ id: "sprint-01", status: "done" });
    expect(s2).toMatchObject({
      id: "sprint-02",
      status: "planned",
      stories: ["S-002", "S-003"],
      carried_over: ["S-002"],
    });
    expect(p.ledger.followUps()[0]!.status).toBe("planned");
    expect(p.ledger.events().find((e) => e.type === "sprint.closed")?.data).toMatchObject({
      carried_over: ["S-002"],
    });

    // G3 again for the new sprint
    expect(gateStatus(p.ledger, p.project).sprintApproved).toBe(false);
    expect((await new Engine(p.rt, p.team).run()).status).toBe("not_ready");
    approve(p.ledger, p.project, "sprint");
    await retryStory(p.ledger, "S-002");
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");

    // A run with no story inside sprint-02 (like its retro) counts in both of the sprint's cost figures.
    const s2done = p.ledger.sprints()[1]!;
    const mid = new Date(
      (Date.parse(s2done.started_at!) + Date.parse(s2done.finished_at!)) / 2,
    ).toISOString();
    p.ledger.writeRun({
      id: "R-000900",
      kind: "retro",
      role: "scrum_master",
      agent: "scrum-master",
      harness: "fake",
      cwd: ".",
      started_at: mid,
      usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.25 },
    });
    const m = computeMetrics(p.ledger);
    expect(m.projections.sprints.at(-1)!.costUsd).toBeCloseTo(m.sprintCostUsd);
    expect(m.sprintCostUsd).toBeGreaterThanOrEqual(0.25);
    expect(m.projections.sprints.map((x) => [x.id, x.pointsDone, x.points, x.carriedOver])).toEqual([
      ["sprint-01", 2, 4, 0],
      ["sprint-02", 5, 5, 1],
    ]);
    expect(m.projections.velocity).toBe(3.5);
    // Per sprint: the retry of the carried-over S-002 belongs to sprint-02; parallelism counts implement runs
    expect(m.projections.sprints.map((x) => x.interventions)).toEqual([0, 1]);
    expect([m.interventions, m.projectInterventions]).toEqual([1, 1]);
    expect(m.parallelism.achieved).toBeLessThanOrEqual(m.parallelism.possible);
    expect(m.planningCostUsd).toBeGreaterThanOrEqual(0);
    expect(m.projections.burndown.at(0)).toMatchObject({ remaining: 5 });
    expect(m.projections.burndown.at(-1)).toMatchObject({ remaining: 0 });
    expect(m.projections.pointsDoneTotal).toBe(7);
    expect(m.storiesTotal).toBe(2); // the current sprint

    // Nothing left: --next finds nothing to plan; a plain `plan` explains what to do
    expect((await planProject(p.rt, p.team)).message).toMatch(/sprint-02 is done\. To plan more/);
    const none = await planProject(p.rt, p.team, { next: true });
    expect(none.status).toBe("nothing_to_plan");
    expect(readFileSync(p.ledger.storyPath("S-003"), "utf8")).toContain("follow_ups");
  });

  it("caps a sprint at sprint_points, keeping dependencies together", async () => {
    const p = await sprintProject(
      { turns: [] },
      [
        { id: "S-001" },
        { id: "S-002", depends_on: ["S-001"] },
        { id: "S-003" },
        { id: "S-004", depends_on: ["S-003"] },
      ],
      { project: { workflow: { sprint_points: 5 } } },
    );
    const sp = p.ledger.currentSprint()!;
    // waves: [S-001, S-003] then [S-002, S-004]; 2 points each, 5 points fit two and nothing more
    expect(sp).toMatchObject({ stories: ["S-001", "S-003"], points: 4 });
  });
});
