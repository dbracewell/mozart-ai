// The whole Phase 1 loop on the fake harness: brief → PM → G1 → TM → SM → G3 → run → report.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { FakeStep, FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { runPmChat } from "../../src/chat/pm-chat.ts";
import { loadContext } from "../../src/cli/runtime.ts";
import { FakeAdapter } from "../../src/harness/fake.ts";
import { computeMetrics } from "../../src/report/metrics.ts";
import { writeReport } from "../../src/report/report.ts";
import { renderBoard, renderStatus, statusView } from "../../src/report/views.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { approve } from "../../src/workflow/gates.ts";
import { planProject } from "../../src/workflow/planning.ts";
import { fakeProject } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const write = (path: string, content: string): FakeStep => ({ write: path, content });

const story = (id: string, deps: string[], needs: string[]) =>
  write(
    `.mozart/backlog/stories/${id}.yaml`,
    `id: ${id}\nepic: E-1\ntitle: Build ${id}\ndescription: Adds lib/${id}.js.\nacceptance_criteria:\n  - lib/${id}.js exports ok\nestimate: 2\ndepends_on: [${deps.join(", ")}]\nareas: [lib/${id}.js]\nneeds: [${needs.join(", ")}]\n`,
  );

const engineer = (id: string): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [
    // Long enough that the three wave-2 engineers overlap even when the suite loads the machine (the
    // report asserts 3 / 3 parallel runs; 100 ms flaked under load).
    { sleepMs: 800 },
    write(`lib/${id}.js`, `export const ok = "${id}";\n`),
    write(
      `test/${id}.test.js`,
      `import { ok } from "../lib/${id}.js";\nif (ok !== "${id}") process.exit(1);\n`,
    ),
    { emit: "usage", input: 1000, output: 200, cost: 0.05 },
    { commit: `${id}: add lib/${id}.js` },
  ],
  final: RESULT_DONE({
    summary: `Added lib/${id}.js`,
    learnings: ["Tests are plain node scripts under test/"],
  }),
});

const SCENARIO: FakeTurn[] = [
  // first: the PM system prompt also matches "written brief"
  {
    when: "status report",
    steps: [],
    final: `## What shipped\n- Five modules.\n\n## Next\n- Promote to main.\n\n${"```json"}\n{"status":"done","summary":"report"}\n${"```"}`,
  },
  {
    when: "written brief",
    steps: [
      write(".mozart/product/vision.md", "# Vision\nA tiny TODO library.\n"),
      write(".mozart/product/features.md", "# Features\n## F-1 Core (must)\n- five modules\n"),
      write(".mozart/memory/project-brief.md", "# Brief\nA tiny TODO library in plain Node.\n"),
    ],
    final: RESULT_DONE({ summary: "drafted" }),
  },
  {
    when: "Role: Tech Manager",
    steps: [
      write(".mozart/design/architecture.md", "# Architecture\nOne module per story in lib/.\n"),
      write(".mozart/backlog/epics/E-1.yaml", "id: E-1\ntitle: Core\nfeatures: [F-1]\nrisk: low\n"),
      write(".mozart/design/commands.yaml", "test: sh run-tests.sh\n"),
    ],
    final: RESULT_DONE(),
  },
  {
    when: "Role: Scrum Master",
    steps: [
      story("S-001", [], ["tester"]),
      story("S-002", ["S-001"], ["tester"]),
      story("S-003", ["S-001"], ["tester", "security"]),
      story("S-004", ["S-001"], []),
      story("S-005", ["S-002", "S-003", "S-004"], ["tester"]),
    ],
    final: RESULT_DONE(),
  },
  { when: "Role: Tester", steps: [], final: RESULT_DONE({ summary: "all criteria met", verdict: "pass" }) },
  {
    when: "Role: Security Engineer",
    steps: [],
    final: RESULT_DONE({ summary: "no issues", verdict: "pass" }),
  },
  ...["S-001", "S-002", "S-003", "S-004", "S-005"].map(engineer),
];

describe("end to end (fake harness)", () => {
  it("goes from a brief to merged code and a report", async () => {
    const p = await fakeProject(
      { turns: SCENARIO },
      {
        files: {
          "README.md": "toy\n",
          "run-tests.sh": 'for f in test/*.test.js; do [ -e "$f" ] || continue; node "$f" || exit 1; done\n',
        },
        testCommand: "",
      },
    );

    // 1. Discover: the PM drafts from a brief; the human approves (G1)
    const pm = await runPmChat({
      repo: p.repo,
      adapter: new FakeAdapter(p.scenario),
      input: Readable.from([]),
      output: new PassThrough(),
      brief: "A tiny TODO library.",
    });
    expect(pm.status).toBe("drafted");
    approve(p.ledger, p.project, "features");

    // 2. Design and plan; the human approves the sprint (G3)
    const ctx = await loadContext(p.repo); // reload: the TM's commands.yaml sets the test command
    const plan = await planProject(ctx.rt, ctx.team);
    expect(plan.status).toBe("planned");
    expect(ctx.project.commands.test).toBe("sh run-tests.sh");
    approve(ctx.ledger, ctx.project, "sprint");

    // 3-5. Execute, verify, merge
    const res = await new Engine(ctx.rt, ctx.team).run();
    expect(res.status).toBe("done");
    expect(res.needsYou).toEqual([]);

    // The integration branch has every story, in dependency order, and its tests pass
    const log = execFileSync("git", ["log", "--format=%s", "--reverse", "mozart/integration"], {
      cwd: p.repo,
    })
      .toString()
      .split("\n")
      .filter((s) => /^S-\d+: add/.test(s));
    expect(log[0]).toBe("S-001: add lib/S-001.js");
    expect(log.at(-1)).toBe("S-005: add lib/S-005.js");
    const wt = join(p.repo, ".check");
    execFileSync("git", ["worktree", "add", "-q", wt, "mozart/integration"], { cwd: p.repo });
    execFileSync("sh", ["run-tests.sh"], { cwd: wt });

    // Metrics and views
    const m = computeMetrics(ctx.ledger);
    expect(m).toMatchObject({
      storiesDone: 5,
      storiesTotal: 5,
      pointsDone: 10,
      failedAttempts: 0,
      escalations: 0,
      interventions: 0,
      approvals: 2,
      firstPassRate: 1,
    });
    expect(m.parallelism).toEqual({ achieved: 3, possible: 3 });
    expect(m.cost.totalUsd).toBeCloseTo(0.25);
    expect(m.cost.basis).toBe("notional");
    expect(m.byRole.map((a) => a.key)).toEqual(
      expect.arrayContaining(["engineer", "tester", "security_engineer"]),
    );
    const status = renderStatus(statusView(ctx.ledger, ctx.project, m));
    expect(status).toMatch(/sprint-01 \(done\): 5\/5 stories done, 10\/10 points/);
    expect(status).toMatch(/Cost: \$0\.25 this sprint; project \$0\.25 notional/);
    expect(status).toMatch(/Next: sprint-01 is done/);
    expect(renderBoard(ctx.ledger.stories())).toMatch(/Done \(5\)/);

    // Learnings were captured as pending
    expect(ctx.ledger.learnings()).toHaveLength(1);

    // 6. Report: numbers from Mozart, narrative from the PM
    const rep = await writeReport(ctx.rt, ctx.team);
    expect(rep.narrative).toBe(true);
    const text = readFileSync(join(p.repo, rep.path), "utf8");
    expect(text).toMatch(/^# Status - sprint-01/);
    expect(text).toMatch(/\*\*Overall:\*\* Sprint done · 5\/5 stories done/);
    expect(text).toMatch(/## What shipped\n- Five modules\./);
    expect(text).toMatch(/\| Parallel implement runs \(achieved \/ widest wave\) \| 3 \/ 3 \|/);
    expect(text).not.toMatch(/```json/);
  });
});
