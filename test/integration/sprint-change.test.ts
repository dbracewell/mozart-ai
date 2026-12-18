import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { gateStatus } from "../../src/workflow/gates.ts";
import {
  changeSprint,
  dropStories,
  ledgerTarget,
  SprintChangeError,
} from "../../src/workflow/sprint-change.ts";
import { transition } from "../../src/workflow/story-machine.ts";
import { sprintProject, type FakeProject } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const STAGE = ".mozart/backlog/changes/C-1";
const yaml = (id: string, extra = "") =>
  `id: ${id}\nepic: E-1\ntitle: Story ${id}\ndescription: Build ${id}.\nacceptance_criteria:\n  - ${id} works\n${extra.includes("estimate:") ? "" : "estimate: 2\n"}${extra}`;

/** The Scrum Master's change turn: writes the given files into the staging folder. */
const change = (files: Record<string, string>, extra: Partial<FakeTurn> = {}): FakeTurn => ({
  when: "The human wants to change",
  steps: Object.entries(files).map(([f, content]) => ({
    write: f.includes("/") ? f : `${STAGE}/${f}`,
    content,
  })),
  final: RESULT_DONE({ summary: "changed the sprint" }),
  ...extra,
});

const TWO = [
  { id: "S-001", areas: ["src/a/"] },
  { id: "S-002", depends_on: ["S-001"], areas: ["src/b/"] },
];

const ledgerChange = (p: FakeProject, req: { request: string; stories?: string[]; followUps?: string[] }) =>
  changeSprint(p.rt, p.team, req, { target: () => ledgerTarget(p.ledger) });

describe("changing the sprint", () => {
  it("amends a ready story and adds one; the plan needs approval again", async () => {
    const p = await sprintProject(
      {
        turns: [
          change({
            "S-002.yaml": yaml(
              "S-002",
              "depends_on: [S-001]\nareas: [src/b/]\nacceptance_criteria:\n  - S-002 works\n  - exports CSV\n",
            ).replace("acceptance_criteria:\n  - S-002 works\n", ""),
            "S-003.yaml": yaml("S-003", "depends_on: [S-002]\nareas: [src/c/]\n"),
          }),
        ],
      },
      TWO,
    );
    expect(gateStatus(p.ledger, p.project).sprintApproved).toBe(true);
    const res = await ledgerChange(p, {
      request: "S-002 should also export CSV, and add S-003",
      stories: ["S-002"],
    });
    expect(res.status).toBe("changed");
    expect(res).toMatchObject({ added: ["S-003"], amended: ["S-002"] });
    expect(p.ledger.readStory("S-002").acceptance_criteria).toEqual(["S-002 works", "exports CSV"]);
    expect(p.ledger.readStory("S-003")).toMatchObject({
      status: "ready",
      branch: "mozart/S-003-story-s-003",
    });
    expect(p.ledger.currentSprint()).toMatchObject({
      stories: ["S-001", "S-002", "S-003"],
      waves: [["S-001"], ["S-002"], ["S-003"]],
      points: 6,
    });
    expect(gateStatus(p.ledger, p.project).sprintApproved).toBe(false);
    expect(res.message).toMatch(/approve the sprint again/);
    expect(existsSync(join(p.repo, ".mozart/backlog/changes"))).toBe(false);
    const ev = p.ledger.events().find((e) => e.type === "sprint.changed")!;
    expect(ev.data).toMatchObject({ sprint: "sprint-01", added: ["S-003"], amended: ["S-002"] });
    // The prompt named the story and the staging folder
    const run = p.ledger.runs().at(-1)!;
    expect(run.kind).toBe("backlog");
  });

  it("replaces a ready story", async () => {
    const p = await sprintProject(
      {
        turns: [
          change({
            "S-002.yaml": yaml("S-002", "depends_on: [S-001]\nareas: [src/b/]\nstatus: cancelled\n"),
            "S-003.yaml": yaml("S-003", "depends_on: [S-001]\nareas: [src/c/]\nestimate: 3\n"),
          }),
        ],
      },
      TWO,
    );
    const res = await ledgerChange(p, { request: "instead of S-002, do a CLI", stories: ["S-002"] });
    expect(res).toMatchObject({ status: "changed", cancelled: ["S-002"], added: ["S-003"] });
    expect(p.ledger.readStory("S-002").status).toBe("cancelled");
    expect(p.ledger.currentSprint()).toMatchObject({ stories: ["S-001", "S-002", "S-003"], points: 5 });
  });

  it("does a follow-up now and marks it planned", async () => {
    const p = await sprintProject(
      {
        turns: [
          change(
            { "S-003.yaml": yaml("S-003", "areas: [src/c/]\nfollow_ups: [U-1]\n") },
            { when: "U-1 \\(S-001" },
          ),
        ],
      },
      TWO,
    );
    p.ledger.addFollowUps("S-001", [{ source: "tester", text: "validate the input" }]);
    const res = await ledgerChange(p, { request: "", followUps: ["U-1"] });
    expect(res).toMatchObject({ status: "changed", added: ["S-003"] });
    expect(p.ledger.followUps()[0]!.status).toBe("planned");
    expect(p.ledger.currentSprint()!.stories).toContain("S-003");
  });

  it("pulls a backlog story into the sprint with its unfinished dependency", async () => {
    const p = await sprintProject({ turns: [change({})] }, TWO, {
      project: { workflow: { sprint_points: 2 } },
    });
    // sprint_points 2 left S-002 out of the sprint
    expect(p.ledger.currentSprint()!.stories).toEqual(["S-001"]);
    const res = await ledgerChange(p, { request: "do S-002 now", stories: ["S-002"] });
    expect(res.status).toBe("changed");
    expect(res.message).toMatch(/pulled in S-002/);
    expect(res.warnings.join("\n")).toMatch(/over workflow.sprint_points/);
    expect(p.ledger.currentSprint()!.stories).toEqual(["S-001", "S-002"]);
  });

  it("sends a change to a started story's engineer as a note", async () => {
    const p = await sprintProject(
      {
        turns: [
          change({
            "S-001.yaml": yaml(
              "S-001",
              "areas: [src/z/]\nacceptance_criteria:\n  - S-001 works\n  - logs errors\n",
            ).replace("acceptance_criteria:\n  - S-001 works\n", ""),
          }),
        ],
      },
      TWO,
    );
    transition(p.ledger, p.ledger.readStory("S-001"), "in_progress");
    const res = await ledgerChange(p, { request: "S-001 should log errors", stories: ["S-001"] });
    expect(res).toMatchObject({ status: "changed", noted: ["S-001"] });
    expect(res.warnings.join("\n")).toMatch(/S-001 has started: its areas did not change/);
    const s = p.ledger.readStory("S-001");
    expect(s.status).toBe("in_progress");
    expect(s.areas).toEqual(["src/a/"]);
    expect(s.acceptance_criteria).toEqual(["S-001 works", "logs errors"]);
    expect(s.notes.at(-1)).toMatchObject({ kind: "change", delivered: false });
    expect(s.notes.at(-1)!.text).toMatch(/S-001 should log errors/);
  });

  it("moves a story the SM wrote in the backlog itself to the change, and restores the backlog", async () => {
    const p = await sprintProject(
      {
        turns: [
          change({
            ".mozart/backlog/stories/S-002.yaml": yaml(
              "S-002",
              "depends_on: [S-001]\nareas: [src/b/]\ntitle: Renamed\n",
            ).replace("title: Story S-002\n", ""),
          }),
        ],
      },
      TWO,
    );
    const res = await ledgerChange(p, { request: "rename S-002", stories: ["S-002"] });
    expect(res).toMatchObject({ status: "changed", amended: ["S-002"] });
    expect(res.warnings.join("\n")).toMatch(/wrote S-002 in the backlog instead of the staging folder/);
    expect(p.ledger.readStory("S-002")).toMatchObject({ title: "Renamed", status: "ready" });
  });

  it("asks the SM to repair an invalid change", async () => {
    const p = await sprintProject(
      {
        turns: [
          change({ "S-003.yaml": yaml("S-003", "areas: [src/c/]\nestimate: 99\n") }),
          {
            when: "Mozart validated the backlog",
            steps: [{ write: `${STAGE}/S-003.yaml`, content: yaml("S-003", "areas: [src/c/]\n") }],
            final: RESULT_DONE(),
          },
        ],
      },
      TWO,
    );
    const res = await ledgerChange(p, { request: "add S-003" });
    expect(res).toMatchObject({ status: "changed", added: ["S-003"] });
    expect(p.ledger.readStory("S-003").estimate).toBe(2);
    expect(p.ledger.runs().filter((r) => r.kind === "backlog")).toHaveLength(2);
  });

  it("changes nothing when the SM says the request is for the PM", async () => {
    const p = await sprintProject(
      {
        turns: [
          change(
            { "S-003.yaml": yaml("S-003") },
            {
              final: RESULT_DONE({
                status: "needs_input",
                escalate: "product",
                summary: "This is a new feature: take it to the Program Manager.",
              }),
            },
          ),
        ],
      },
      TWO,
    );
    const res = await ledgerChange(p, { request: "add billing" });
    expect(res.status).toBe("unchanged");
    expect(res.message).toMatch(/Program Manager/);
    expect(existsSync(p.ledger.storyPath("S-003"))).toBe(false);
    expect(gateStatus(p.ledger, p.project).sprintApproved).toBe(true);
  });

  it("drops a story that has not started, but not one another story needs", async () => {
    const p = await sprintProject({ turns: [] }, TWO);
    expect(() => dropStories(p.ledger, ledgerTarget(p.ledger), ["S-001"])).toThrow(SprintChangeError);
    const res = dropStories(p.ledger, ledgerTarget(p.ledger), ["S-002"]);
    expect(res.dropped).toEqual(["S-002"]);
    expect(p.ledger.currentSprint()).toMatchObject({ stories: ["S-001"], points: 2 });
    expect(p.ledger.readStory("S-002").status).toBe("ready");
    expect(p.ledger.runs()).toHaveLength(0);
  });

  it("adds a story to a running sprint, which the engine then builds", async () => {
    const eng = (id: string, sleepMs = 0): FakeTurn => ({
      when: `# Story ${id}:`,
      steps: [{ sleepMs }, { write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
      final: RESULT_DONE({ summary: `built ${id}` }),
    });
    const p = await sprintProject(
      {
        turns: [
          eng("S-001", 1500),
          eng("S-002"),
          change({ "S-002.yaml": yaml("S-002", "areas: [src/b/]\n") }),
        ],
      },
      [{ id: "S-001", areas: ["src/a/"] }],
      { project: { workflow: { sprint_points: 2 } } },
    );
    // S-002 is in the backlog (it did not fit); the change pulls it in while S-001 runs.
    p.ledger.writeStory({
      ...p.ledger.readStory("S-001"),
      id: "S-002",
      title: "Story S-002",
      areas: ["src/b/"],
      branch: "mozart/S-002-story-s-002",
      history: [],
    });
    const engine = new Engine(p.rt, p.team);
    const running = engine.run();
    await new Promise((r) => setTimeout(r, 300));
    const target = engine.changeTarget()!;
    expect(target).toBeDefined();
    const work = changeSprint(
      p.rt,
      p.team,
      { request: "do S-002 now", stories: ["S-002"] },
      { target: () => engine.changeTarget()! },
    );
    engine.hold(["S-002"], work);
    const res = await work;
    expect(res.status).toBe("changed");
    const out = await running;
    expect(out.status).toBe("done");
    expect(p.ledger.readStory("S-002").status).toBe("done");
    expect(p.ledger.sprints()[0]!.stories).toEqual(["S-001", "S-002"]);
    expect(readFileSync(join(p.repo, ".mozart/events.jsonl"), "utf8")).toMatch(/sprint\.changed/);
  });
});
