// workflow.post_sprint: tasks that run as stories once a sprint's own stories are finished.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { git } from "../../src/git/git.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { sprintProject } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const eng = (id: string): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [{ write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
  final: RESULT_DONE({ summary: `built ${id}` }),
});

const DOCS_TASK = {
  role: "tech_writer",
  title: "Update the documentation",
  task: "Make the README match what this sprint changed.",
};
const TEAM = "  tech_writer: { count: 1 }\n";

describe("post-sprint tasks", () => {
  it("runs a task after the sprint's stories, merges its change, then ends the sprint", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "# Story S-003: Update the documentation",
            steps: [{ write: "README.md", content: "toy\n\nNow with S-001 and S-002.\n" }],
            final: RESULT_DONE({ summary: "documented S-001 and S-002" }),
          },
          eng("S-001"),
          eng("S-002"),
        ],
      },
      [{ id: "S-001" }, { id: "S-002" }],
      { team: TEAM, project: { workflow: { post_sprint: [DOCS_TASK] } } },
    );
    const out = await new Engine(p.rt, p.team).run();
    expect(out.status).toBe("done");

    const s3 = p.ledger.readStory("S-003");
    expect(s3).toMatchObject({ status: "done", roles: ["tech_writer"], post_sprint: "sprint-01" });
    expect(s3.description).toMatch(/S-001 Story S-001: built S-001 Files: src\/S-001\.txt/);
    expect(await git(p.repo, ["show", "mozart/integration:README.md"])).toMatch(/Now with S-001/);

    const sprint = p.ledger.currentSprint()!;
    expect(sprint).toMatchObject({ status: "done", post_sprint: ["S-003"] });
    expect(sprint.stories).toContain("S-003");
    // The task ran after both stories merged: its prompt was built from the finished sprint.
    const run = p.ledger.runs().find((r) => r.story === "S-003")!;
    const prompt = readFileSync(join(p.ledger.runDir(run.id), "prompt.md"), "utf8");
    expect(prompt).toMatch(/post-sprint task/);
    const evs = p.ledger.events().map((e) => e.type);
    expect(evs.indexOf("sprint.post_sprint")).toBeLessThan(evs.indexOf("sprint.done"));
    expect(evs.filter((t) => t === "sprint.post_sprint")).toHaveLength(1);
  });

  it("finishes a task that finds nothing to change without a merge", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "# Story S-002: Update the documentation",
            steps: [],
            final: RESULT_DONE({ summary: "the docs are already right" }),
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001" }],
      { team: TEAM, project: { workflow: { post_sprint: [DOCS_TASK] } } },
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    const s2 = p.ledger.readStory("S-002");
    expect(s2.status).toBe("done");
    expect(s2.history.at(-1)?.reason).toMatch(/nothing to change/);
    expect(s2.worktree).toBeUndefined();
    expect(await git(p.repo, ["branch", "--list", "mozart/S-002*"])).toBe("");
  });

  it("skips a task whose role is not on the team, and does not add tasks twice", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      project: { workflow: { post_sprint: [DOCS_TASK] } },
    });
    const lines: string[] = [];
    expect((await new Engine(p.rt, p.team, { log: (l) => lines.push(l) }).run()).status).toBe("done");
    expect(lines.join("\n")).toMatch(/Post-sprint: "Update the documentation": the team has no tech_writer/);
    expect(p.ledger.currentSprint()).toMatchObject({ status: "done", post_sprint: [] });
    expect(p.ledger.storyIds()).toEqual(["S-001"]);
  });
});
