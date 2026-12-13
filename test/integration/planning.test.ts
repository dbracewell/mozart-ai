import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeStep, FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { loadProjectConfig } from "../../src/config/project.ts";
import { ContextBroker } from "../../src/context/broker.ts";
import { approve, gateStatus, GateError } from "../../src/workflow/gates.ts";
import { planProject } from "../../src/workflow/planning.ts";
import { approvedFeatures, fakeProject } from "../helpers/project.ts";
import { RESULT_DONE, story } from "../helpers/tmp.ts";

const storyYaml = (id: string, extra = "") =>
  `id: ${id}\nepic: E-1\ntitle: Story ${id}\ndescription: Build ${id}.\nacceptance_criteria:\n  - ${id} works\nestimate: 2\n${extra.includes("needs:") ? "" : "needs: [tester]\n"}${extra}`;

const write = (path: string, content: string): FakeStep => ({ write: path, content });

export const TM_TURN: FakeTurn = {
  when: "Role: Tech Manager",
  steps: [
    write(".mozart/design/architecture.md", "# Architecture\nNode, no dependencies. src/ and test/.\n"),
    write(
      ".mozart/product/decisions/ADR-0001-node.md",
      "# ADR-0001 Use Node\n## Decision\nPlain Node with node:test.\n",
    ),
    write(".mozart/backlog/epics/E-1.yaml", "id: E-1\ntitle: Core\nfeatures: [F-1]\nrisk: low\n"),
    write(".mozart/design/commands.yaml", "test: node --test\nsetup: npm install\nrun: node bin/app.js\n"),
  ],
  final: RESULT_DONE({ artifacts: [".mozart/design/architecture.md"] }),
};

export const SM_TURN: FakeTurn = {
  when: "Role: Scrum Master",
  steps: [
    write(".mozart/backlog/stories/S-001.yaml", storyYaml("S-001", "areas: [src/]\n")),
    write(".mozart/backlog/stories/S-002.yaml", storyYaml("S-002", "depends_on: [S-001]\nareas: [src/a/]\n")),
    write(
      ".mozart/backlog/stories/S-003.yaml",
      storyYaml("S-003", "depends_on: [S-001]\nareas: [src/b/]\nneeds: [tester, security]\n"),
    ),
  ],
  final: RESULT_DONE(),
};

describe("planning", () => {
  it("runs TM then SM, validates, normalises and plans the sprint", async () => {
    const p = await fakeProject({ turns: [TM_TURN, SM_TURN] }, { testCommand: "" });
    approvedFeatures(p);
    const res = await planProject(p.rt, p.team);
    expect(res.status).toBe("planned");
    expect(res.message).toMatch(/Wave 2 \(2 in parallel\)/);
    // TM's commands fill the empty project commands
    expect(loadProjectConfig(p.repo).commands).toMatchObject({
      test: "node --test",
      setup: "npm install",
      run: "node bin/app.js",
    });
    const s3 = p.ledger.readStory("S-003");
    expect(s3).toMatchObject({
      status: "ready",
      needs: ["tester", "security_engineer"],
      branch: "mozart/S-003-story-s-003",
    });
    expect(p.ledger.currentSprint()).toMatchObject({
      id: "sprint-01",
      waves: [["S-001"], ["S-002", "S-003"]],
      points: 6,
    });
    const types = p.ledger.events().map((e) => e.type);
    expect(types).toContain("design.drafted");
    expect(types).toContain("plan.ready");
    expect(p.ledger.runs().map((r) => [r.kind, r.agent, r.outcome])).toEqual([
      ["design", "tech-manager", "completed"],
      ["backlog", "scrum-master", "completed"],
    ]);
    expect(gateStatus(p.ledger, p.project)).toMatchObject({
      planReady: true,
      sprintApproved: false,
      designApprovalRequired: false,
    });
    approve(p.ledger, p.project, "sprint");
    expect(gateStatus(p.ledger, p.project).sprintApproved).toBe(true);
  });

  it("sends validation errors back to the SM and accepts the repaired backlog", async () => {
    const bad: FakeTurn = {
      when: "Role: Scrum Master",
      once: true,
      steps: [
        write(".mozart/backlog/stories/S-001.yaml", storyYaml("S-001").replace("estimate: 2", "estimate: 8")),
        write(".mozart/backlog/stories/S-002.yaml", storyYaml("S-002", "depends_on: [S-009]\n")),
      ],
      final: RESULT_DONE(),
    };
    const fixed: FakeTurn = {
      when: "found these problems",
      steps: [
        write(".mozart/backlog/stories/S-001.yaml", storyYaml("S-001")),
        write(".mozart/backlog/stories/S-002.yaml", storyYaml("S-002", "depends_on: [S-001]\n")),
      ],
      final: RESULT_DONE(),
    };
    const p = await fakeProject({ turns: [TM_TURN, fixed, bad, SM_TURN] });
    approvedFeatures(p);
    const res = await planProject(p.rt, p.team);
    expect(res.status).toBe("planned");
    const invalid = p.ledger.events().filter((e) => e.type === "backlog.invalid");
    expect(invalid).toHaveLength(1);
    expect(JSON.stringify(invalid[0]!.data)).toMatch(/over the limit of 5 points/);
    expect(JSON.stringify(invalid[0]!.data)).toMatch(/S-009, which does not exist/);
    expect(p.ledger.storyIds()).toEqual(["S-001", "S-002"]);
  });

  it("tells the SM which roles implement and review, and refuses a story for a role that cannot write", async () => {
    const bad: FakeTurn = {
      when: "Role: Scrum Master",
      once: true,
      steps: [
        write(".mozart/backlog/stories/S-001.yaml", storyYaml("S-001", "roles: [tester]\n")),
        write(
          ".mozart/backlog/stories/S-002.yaml",
          storyYaml("S-002", "roles: [tech_writer]\nneeds: [architect]\n"),
        ),
      ],
      final: RESULT_DONE(),
    };
    const fixed: FakeTurn = {
      when: "found these problems",
      steps: [write(".mozart/backlog/stories/S-001.yaml", storyYaml("S-001"))],
      final: RESULT_DONE(),
    };
    const p = await fakeProject(
      { turns: [TM_TURN, fixed, bad] },
      { team: "  tech_writer: { count: 1 }\n  architect: { count: 1 }\n" },
    );
    approvedFeatures(p);
    const res = await planProject(p.rt, p.team);
    expect(res.status).toBe("planned");
    const invalid = JSON.stringify(p.ledger.events().find((e) => e.type === "backlog.invalid")!.data);
    expect(invalid).toMatch(
      /roles\[0\] is tester, which cannot implement a story: use one of engineer, tech_writer/,
    );
    expect(p.ledger.readStory("S-002")).toMatchObject({ roles: ["tech_writer"], needs: ["architect"] });
    const sm = p.ledger.runs().find((r) => r.kind === "backlog")!;
    const prompt = readFileSync(join(p.ledger.path(`runs/${sm.id}`), "prompt.md"), "utf8");
    expect(prompt).toMatch(
      /Roles that can implement a story[^\n]*\n {2}- engineer: implements code stories\n {2}- tech_writer: implements documentation stories/,
    );
    expect(prompt).toMatch(
      /Review roles available for `needs`:[^]*- architect: reviews changes to module boundaries/,
    );
  });

  it("gives up after the repair rounds and flags unaccepted overlaps", async () => {
    const overlapping: FakeTurn = {
      when: "Role: Scrum Master|found these problems",
      steps: [
        write(".mozart/backlog/stories/S-001.yaml", storyYaml("S-001", "areas: [src/]\n")),
        write(".mozart/backlog/stories/S-002.yaml", storyYaml("S-002", "areas: [src/x.js]\n")),
      ],
      final: RESULT_DONE(),
    };
    const p = await fakeProject(
      { turns: [TM_TURN, overlapping] },
      { project: { workflow: { max_backlog_repairs: 1 } } },
    );
    approvedFeatures(p);
    const res = await planProject(p.rt, p.team);
    expect(res.status).toBe("failed");
    expect(res.message).toMatch(/still invalid after 1 repair/);
    expect(res.message).toMatch(/S-001 and S-002 both touch src\//);
    expect(p.ledger.runs().filter((r) => r.kind === "backlog")).toHaveLength(2);
  });

  it("needs G1 first, and G2 for high-risk epics", async () => {
    const risky = {
      ...TM_TURN,
      steps: TM_TURN.steps.map((s) =>
        "write" in s && s.write.includes("E-1") ? { ...s, content: "id: E-1\ntitle: Auth\nrisk: high\n" } : s,
      ),
    };
    const p = await fakeProject({ turns: [risky, SM_TURN] });
    expect((await planProject(p.rt, p.team)).message).toMatch(/no features yet/);
    approvedFeatures(p);
    // editing features after approval invalidates G1
    p.ledger.writeText("product/features.md", "# changed\n");
    expect((await planProject(p.rt, p.team)).message).toMatch(/changed since it was approved/);
    approve(p.ledger, p.project, "features");
    const res = await planProject(p.rt, p.team);
    expect(res.status).toBe("needs_design_approval");
    expect(() => approve(p.ledger, p.project, "sprint")).toThrow(GateError);
    approve(p.ledger, p.project, "design");
    approve(p.ledger, p.project, "sprint");
    expect(gateStatus(p.ledger, p.project).sprintApproved).toBe(true);
  });
});

describe("context broker", () => {
  it("assembles the engineer prompt from story, brief, design, dependencies and notes", async () => {
    const p = await fakeProject({ turns: [TM_TURN, SM_TURN] });
    approvedFeatures(p);
    await planProject(p.rt, p.team);
    p.ledger.writeText("memory/project-brief.md", "# Brief\nTODO tool for one person.\n");
    const s1 = p.ledger.readStory("S-001");
    Object.assign(s1, { status: "done", summary: "Added the store", files_changed: ["src/store.js"] });
    const s2 = story("S-002", {
      depends_on: ["S-001"],
      branch: "mozart/S-002-x",
      notes: [
        {
          at: "2026-12-13T00:00",
          kind: "findings",
          text: "AC 1 fails: empty title accepted",
          delivered: false,
        },
      ],
    });
    const broker = new ContextBroker(p.ledger, loadProjectConfig(p.repo));
    const prompt = broker.implement(s2, [s1, s2]);
    for (const part of [
      "# Story S-002",
      "## Acceptance criteria",
      "TODO tool for one person",
      "# Architecture",
      "ADR-0001 Use Node: Plain Node with node:test.",
      "S-001 Story S-001: Added the store Files: src/store.js",
      "Reviewer findings to fix",
      "Test command: `true`",
      "Setup (already run in this worktree): `npm install`",
      "Run the product: `node bin/app.js`",
    ])
      expect(prompt).toContain(part);
    expect(broker.followUp(s2, s2.notes)).not.toContain("# Architecture");
  });

  it("caps long sections", async () => {
    const { cap } = await import("../../src/context/broker.ts");
    expect(cap("x".repeat(50), 10)).toMatch(/^x{10}\n\n\[\.\.\. section truncated: 40 more characters\]$/);
  });
});

describe("pm brief mode", () => {
  it("drafts from a written brief without input and records features.drafted", async () => {
    const { runPmChat } = await import("../../src/chat/pm-chat.ts");
    const { FakeAdapter } = await import("../../src/harness/fake.ts");
    const { PassThrough, Readable } = await import("node:stream");
    const p = await fakeProject({
      turns: [
        {
          when: "written brief",
          steps: [
            write(".mozart/product/vision.md", "# V\n"),
            write(".mozart/product/features.md", "# F\n"),
            write(".mozart/memory/project-brief.md", "# Brief\n"),
          ],
          final: RESULT_DONE(),
        },
      ],
    });
    const res = await runPmChat({
      repo: p.repo,
      adapter: new FakeAdapter(p.scenario),
      input: Readable.from([]),
      output: new PassThrough(),
      brief: "A TODO CLI.",
    });
    expect(res.status).toBe("drafted");
    expect(p.ledger.events().map((e) => e.type)).toContain("features.drafted");
    expect(readFileSync(join(p.repo, ".mozart/memory/project-brief.md"), "utf8")).toBe("# Brief\n");
  });
});
