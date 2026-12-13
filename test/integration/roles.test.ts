import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { sprintProject } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const OPTS = { files: { "README.md": "toy\n" }, testCommand: "true" };

describe("optional and custom roles", () => {
  it("a docs story is implemented by the tech writer and reviewed by a custom role", async () => {
    const architect: FakeTurn = {
      when: "Role: Architect",
      steps: [],
      final: RESULT_DONE({ summary: "fits the design", verdict: "pass", findings: [] }),
    };
    // The first run also touches code, which the writer profile refuses: reverted, and the story retried.
    const writerStray: FakeTurn = {
      when: "Role: Tech Writer",
      once: true,
      steps: [
        { write: "docs/guide.md", content: "# Guide\n" },
        { write: "src/app.ts", content: "x\n" },
        { commit: "S-001: guide" },
      ],
      final: RESULT_DONE({ summary: "wrote the guide" }),
    };
    const writer: FakeTurn = {
      when: "Role: Tech Writer",
      steps: [{ write: "docs/guide.md", content: "# Guide\nUse it.\n" }, { commit: "S-001: guide" }],
      final: RESULT_DONE({ summary: "wrote the guide" }),
    };
    const p = await sprintProject(
      { turns: [architect, writerStray, writer] },
      [{ id: "S-001", roles: ["tech_writer"], needs: ["design_review"] }],
      {
        ...OPTS,
        team: [
          "  tech_writer: { count: 1 }",
          // A custom review role on a custom profile, with the built-in architect prompt.
          "  design_review: { count: 1, permissions: readonly, prompt: architect, description: checks the design }",
          "permission_profiles:",
          "  readonly: { extends: auditor, shell: read_only }",
          "",
        ].join("\n"),
      },
    );
    const writerAgent = p.team.agents.find((a) => a.role === "tech_writer")!;
    expect(writerAgent.profile).toMatchObject({ name: "writer", base: "engineer" });
    expect(p.team.agents.find((a) => a.role === "design_review")!.profile).toMatchObject({
      name: "readonly",
      base: "auditor",
      writePaths: [],
      shell: "read_only",
    });

    const res = await new Engine(p.rt, p.team, { log: () => {} }).run();
    expect(res.status).toBe("done");
    const runs = p.ledger.runs();
    const impl = runs.filter((r) => r.kind === "implement");
    expect(impl.map((r) => r.role)).toEqual(["tech_writer", "tech_writer"]);
    expect(impl[0]!.outcome).not.toBe("completed"); // the stray code write
    expect(runs.filter((r) => r.kind === "review").map((r) => r.role)).toEqual(["design_review"]);
    const files = execFileSync("git", ["ls-tree", "-r", "--name-only", "mozart/integration"], { cwd: p.repo })
      .toString()
      .split("\n");
    expect(files).toContain("docs/guide.md");
    expect(files).not.toContain("src/app.ts");
  });
});
