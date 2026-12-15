import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { answerStory } from "../../src/workflow/human.ts";
import { sprintProject, type FakeProject, type StorySpec } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const FILES = { "README.md": "toy\n", "check.sh": "test ! -e FAIL\n", "shared.txt": "line\n" };
const OPTS = { files: FILES, testCommand: "sh check.sh" };

const block = (o: Record<string, unknown>) => "```json\n" + JSON.stringify(o) + "\n```";

/** An engineer turn for one story: writes src/<id>.txt and commits. */
const eng = (id: string, extra: Partial<FakeTurn> = {}): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [{ sleepMs: 150 }, { write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
  final: RESULT_DONE({ summary: `built ${id}` }),
  ...extra,
});
const review = (
  role: "Tester" | "Security Engineer",
  verdict: "pass" | "fail" = "pass",
  extra: Partial<FakeTurn> = {},
): FakeTurn => ({
  when: `Role: ${role}`,
  steps: [],
  final: RESULT_DONE({
    summary: `${role} ${verdict}`,
    verdict,
    findings: verdict === "fail" ? ["AC 1 is not met"] : [],
  }),
  ...extra,
});

async function run(p: FakeProject, opts: { backoff?: number } = {}) {
  const log: string[] = [];
  const engine = new Engine(p.rt, p.team, {
    log: (l) => log.push(l),
    rateLimitBackoffMs: opts.backoff ?? 50,
  });
  const res = await engine.run();
  return { res, log };
}

const statuses = (p: FakeProject) => Object.fromEntries(p.ledger.stories().map((s) => [s.id, s.status]));
const integrationLog = (p: FakeProject) =>
  execFileSync("git", ["log", "--format=%s", "--reverse", "mozart/integration"], { cwd: p.repo })
    .toString()
    .trim()
    .split("\n");
const overlap = (
  a: { started_at: string; finished_at?: string },
  b: { started_at: string; finished_at?: string },
) => a.started_at < (b.finished_at ?? "") && b.started_at < (a.finished_at ?? "");

const DAG: StorySpec[] = [
  { id: "S-001", needs: ["tester"] },
  { id: "S-002", depends_on: ["S-001"], needs: ["tester", "security"] },
  { id: "S-003", depends_on: ["S-001"], needs: ["tester"] },
  { id: "S-004", depends_on: ["S-002", "S-003"] },
];

describe("engine", () => {
  it("runs a DAG in parallel waves, reviews, and merges in dependency order", async () => {
    const p = await sprintProject(
      { turns: [review("Tester"), review("Security Engineer"), ...DAG.map((s) => eng(s.id))] },
      DAG,
      OPTS,
    );
    const { res } = await run(p);
    expect(res.status).toBe("done");
    expect(statuses(p)).toEqual({ "S-001": "done", "S-002": "done", "S-003": "done", "S-004": "done" });
    const merged = integrationLog(p).filter((s) => /^S-\d+: implement/.test(s));
    expect(merged[0]).toBe("S-001: implement");
    expect(merged[3]).toBe("S-004: implement");
    const runs = p.ledger.runs();
    const impl = (id: string) => runs.find((r) => r.kind === "implement" && r.story === id)!;
    expect(overlap(impl("S-002"), impl("S-003"))).toBe(true);
    expect(runs.filter((r) => r.kind === "review").map((r) => [r.story, r.role])).toEqual(
      expect.arrayContaining([
        ["S-002", "tester"],
        ["S-002", "security_engineer"],
      ]),
    );
    expect(runs.some((r) => r.kind === "review" && r.story === "S-004")).toBe(false);
    expect(existsSync(join(p.repo, ".worktrees/S-001"))).toBe(false);
    expect(p.ledger.currentSprint()!.status).toBe("done");
    expect(p.ledger.readStory("S-002").summary).toBe("built S-002");
    expect(p.ledger.readStory("S-004").files_changed).toEqual(["src/S-004.txt"]);
    // the dependent's prompt carries what its dependencies merged
    const prompt4 = readFileSync(join(p.ledger.runDir(impl("S-004").id), "prompt.md"), "utf8");
    expect(prompt4).toContain("S-002 Story S-002: built S-002 Files: src/S-002.txt");
  });

  it("runs a story's reviews in parallel; the auditor works in its own copy and may not write", async () => {
    const stories: StorySpec[] = [{ id: "S-001", needs: ["tester", "security"] }];
    const p = await sprintProject(
      {
        turns: [
          review("Tester", "pass", {
            steps: [{ sleepMs: 400 }, { write: "test/S-001.test.txt", content: "t\n" }],
          }),
          // The first security run tries to write: refused, reverted, retried.
          review("Security Engineer", "pass", {
            once: true,
            steps: [{ sleepMs: 400 }, { write: "notes.txt", content: "x\n" }],
          }),
          review("Security Engineer", "pass", { steps: [{ sleepMs: 100 }] }),
          eng("S-001"),
        ],
      },
      stories,
      OPTS,
    );
    const { res } = await run(p);
    expect(res.status).toBe("done");
    const reviews = p.ledger.runs().filter((r) => r.kind === "review");
    const tester = reviews.find((r) => r.role === "tester")!;
    const sec = reviews.filter((r) => r.role === "security_engineer");
    expect(overlap(tester, sec[0]!)).toBe(true);
    expect(sec.map((r) => r.cwd)).toEqual([
      ".worktrees/S-001--security-engineer",
      ".worktrees/S-001--security-engineer",
    ]);
    expect(sec[0]!.outcome).not.toBe("completed");
    const s = p.ledger.readStory("S-001");
    expect(s.reviews.map((r) => [r.role, r.verdict])).toEqual(
      expect.arrayContaining([
        ["tester", "pass"],
        ["security_engineer", "error"],
        ["security_engineer", "pass"],
      ]),
    );
    // the tester's test merged; the auditor's write did not
    const files = execFileSync("git", ["ls-tree", "-r", "--name-only", "mozart/integration"], {
      cwd: p.repo,
    }).toString();
    expect(files).toContain("test/S-001.test.txt");
    expect(files).not.toContain("notes.txt");
    expect(existsSync(join(p.repo, ".worktrees/S-001--security-engineer"))).toBe(false);
  });

  it("gives work to the engineer idle longest, so a chain of stories spreads over the team", async () => {
    const chain: StorySpec[] = [
      { id: "S-001" },
      { id: "S-002", depends_on: ["S-001"] },
      { id: "S-003", depends_on: ["S-002"] },
    ];
    const p = await sprintProject({ turns: [eng("S-001"), eng("S-002"), eng("S-003")] }, chain, OPTS);
    const { res } = await run(p);
    expect(res.status).toBe("done");
    const agents = p.ledger
      .runs()
      .filter((r) => r.kind === "implement")
      .map((r) => r.agent);
    expect(agents).toEqual(["engineer-1", "engineer-2", "engineer-3"]);
  });

  it("keeps spreading work after a restart, from the runs in the ledger", async () => {
    const p = await sprintProject(
      { turns: [eng("S-001"), eng("S-002")] },
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }],
      OPTS,
    );
    // An earlier engine had engineer-1 and engineer-2 work; engineer-3 has not yet.
    for (const [i, agent] of ["engineer-1", "engineer-2"].entries())
      p.ledger.writeRun({
        id: `R-00009${i}`,
        kind: "implement",
        role: "engineer",
        agent,
        harness: "fake",
        cwd: ".",
        started_at: new Date(Date.now() - 60_000 + i).toISOString(),
      });
    await run(p);
    const agents = p.ledger
      .runs()
      .filter((r) => r.kind === "implement" && r.story)
      .map((r) => r.agent);
    expect(agents).toEqual(["engineer-3", "engineer-1"]);
  });

  describe("A/B experiments", () => {
    // engineer-1 and engineer-2 on model "a", engineer-3 on model "b"
    const TEAM = `  engineer:
    count: 3
    agents: [{ name: engineer-1, model: a }, { name: engineer-2, model: a }, { name: engineer-3, model: b }]
`;
    const arms = (p: FakeProject) => {
      const h = p.team.agents[0]!.harness;
      p.team.experiments = [{ id: "ab", role: "engineer", arms: [`${h}/a`, `${h}/b`] }];
      return h;
    };

    it("splits stories between the arms by points and only lets an arm's agents implement them", async () => {
      const stories: StorySpec[] = [
        { id: "S-001", estimate: 3 },
        { id: "S-002", estimate: 1 },
        { id: "S-003", estimate: 1 },
        { id: "S-004", estimate: 2 },
      ];
      const p = await sprintProject({ turns: stories.map((s) => eng(s.id)) }, stories, {
        ...OPTS,
        team: TEAM,
      });
      const h = arms(p);
      const { res } = await run(p);
      expect(res.status).toBe("done");
      const arm = Object.fromEntries(
        p.ledger.stories().map((s) => [s.id, s.experiment?.arm.slice(h.length + 1)]),
      );
      // Arm loads in points: S-001 → a (tie, first arm: a 3); S-002 → b (b 1); S-003 waits for
      // engineer-3 rather than take arm a, then → b (b 2); S-004 → b (2 < 3).
      expect(arm).toEqual({ "S-001": "a", "S-002": "b", "S-003": "b", "S-004": "b" });
      for (const r of p.ledger.runs().filter((r) => r.kind === "implement"))
        expect(r.agent === "engineer-3").toBe(arm[r.story!] === "b");
      expect(p.ledger.events().filter((e) => e.type === "experiment.assigned")).toHaveLength(4);
    });

    it("counts earlier assignments after a restart, and stops assigning once closed", async () => {
      const stories: StorySpec[] = [
        { id: "S-001", estimate: 2 },
        { id: "S-002", estimate: 2 },
        { id: "S-003" },
      ];
      const p = await sprintProject({ turns: stories.map((s) => eng(s.id)) }, stories, {
        ...OPTS,
        team: TEAM,
      });
      const h = arms(p);
      // An earlier engine gave a 5-point story to arm a.
      const old = p.ledger.readStory("S-003");
      old.experiment = { id: "ab", arm: `${h}/a` };
      old.estimate = 5;
      p.ledger.writeStory(old);
      p.team.experiments[0]!.until = 2;
      await run(p);
      const arm = (id: string) => p.ledger.readStory(id).experiment?.arm.slice(h.length + 1);
      // S-001 → b (0 < 5); then 2 stories are assigned: closed, S-002 goes to anyone.
      expect([arm("S-001"), arm("S-002"), arm("S-003")]).toEqual(["b", undefined, "a"]);
    });
  });

  it("respects max_parallel_runs", async () => {
    const stories = [{ id: "S-001" }, { id: "S-002" }, { id: "S-003" }];
    const p = await sprintProject({ turns: stories.map((s) => eng(s.id)) }, stories, {
      ...OPTS,
      team: "concurrency: { max_parallel_runs: 1 }\n",
    });
    expect((await run(p)).res.status).toBe("done");
    const runs = p.ledger.runs();
    for (const a of runs) for (const b of runs) if (a !== b) expect(overlap(a, b)).toBe(false);
  });

  it("retries a failing story with the test output, then escalates", async () => {
    const failing = eng("S-001", {
      steps: [
        { write: "FAIL", content: "x" },
        { write: "src/a.txt", content: "a" },
        { commit: "S-001: try" },
      ],
    });
    const p = await sprintProject(
      { turns: [failing] },
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }],
      {
        ...OPTS,
        project: { workflow: { max_retries: 1 } },
      },
    );
    const { res } = await run(p);
    expect(res.status).toBe("needs_you");
    expect(statuses(p)).toEqual({ "S-001": "escalated", "S-002": "ready" });
    expect(res.needsYou.join("\n")).toMatch(/S-001 is escalated \(2 failed implement attempt/);
    expect(res.needsYou.join("\n")).toMatch(/S-002 waits on S-001/);
    const runs = p.ledger.runs().filter((r) => r.story === "S-001");
    expect(runs).toHaveLength(2);
    // the second attempt resumes the session with the failing test output
    expect(readFileSync(join(p.ledger.runDir(runs[1]!.id), "prompt.md"), "utf8")).toMatch(
      /Failing test output[\s\S]*exited 1/,
    );
  });

  it("sends review findings back for a fix, then passes", async () => {
    const p = await sprintProject(
      {
        turns: [
          review("Tester", "fail", { once: true }),
          review("Tester", "pass"),
          {
            when: "needs more work",
            steps: [{ write: "src/fix.txt", content: "fixed" }, { commit: "S-001: fix review findings" }],
            final: RESULT_DONE({ summary: "fixed" }),
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001", needs: ["tester"] }],
      OPTS,
    );
    expect((await run(p)).res.status).toBe("done");
    const s = p.ledger.readStory("S-001");
    expect(s.review_cycles).toBe(1);
    expect(s.reviews.map((r) => [r.cycle, r.verdict])).toEqual([
      [0, "fail"],
      [1, "pass"],
    ]);
    const started = p.ledger.events().filter((e) => e.type === "run.started" && e.data?.kind === "implement");
    expect(started.map((e) => e.data?.resumed)).toEqual([false, true]);
    expect(integrationLog(p)).toContain("S-001: fix review findings");
  });

  it("escalates after max_review_cycles", async () => {
    const p = await sprintProject(
      {
        turns: [
          review("Tester", "fail"),
          {
            when: "needs more work",
            steps: [{ write: "src/x.txt", content: String(Math.random()) }, { commit: "S-001: fix" }],
            final: RESULT_DONE(),
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001", needs: ["tester"] }],
      { ...OPTS, project: { workflow: { max_review_cycles: 1 } } },
    );
    const { res } = await run(p);
    expect(statuses(p)).toEqual({ "S-001": "escalated" });
    expect(res.needsYou[0]).toMatch(/still failing review after 2 cycle/);
  });

  it("resolves a merge conflict with an engineer run and merges", async () => {
    const edit = (id: string, line: string): FakeTurn =>
      eng(id, { steps: [{ write: "shared.txt", content: `${line}\n` }, { commit: `${id}: edit shared` }] });
    const p = await sprintProject(
      {
        turns: [
          {
            when: "conflicts with mozart/integration",
            steps: [{ write: "shared.txt", content: "from S-001\nfrom S-002\n" }],
            final: RESULT_DONE({ summary: "kept both" }),
          },
          edit("S-001", "from S-001"),
          { ...edit("S-002", "from S-002"), steps: [{ sleepMs: 600 }, ...edit("S-002", "from S-002").steps] },
        ],
      },
      [
        { id: "S-001", areas: ["shared.txt"], accepted_risks: ["S-002"] },
        { id: "S-002", areas: ["shared.txt"], accepted_risks: ["S-001"] },
      ],
      OPTS,
    );
    expect((await run(p)).res.status).toBe("done");
    const s2 = p.ledger.readStory("S-002");
    expect(s2.history.map((h) => h.to)).toContain("conflict");
    const content = execFileSync("git", ["show", "mozart/integration:shared.txt"], {
      cwd: p.repo,
    }).toString();
    expect(content).toBe("from S-001\nfrom S-002\n");
    expect(p.ledger.events().filter((e) => e.type === "merge.conflict")).toHaveLength(1);
  });

  it("gets a blocked story answered by the Scrum Master", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Role: Scrum Master",
            steps: [],
            final: RESULT_DONE({ summary: "answered", answer: "Use JSON files under data/." }),
          },
          {
            when: "# Story S-001:",
            once: true,
            steps: [],
            final: `Which storage?\n\n${block({ status: "needs_input", summary: "question", questions: ["Which storage should I use?"] })}`,
          },
          { ...eng("S-001"), when: "needs more work" },
        ],
      },
      [{ id: "S-001" }],
      OPTS,
    );
    expect((await run(p)).res.status).toBe("done");
    const s = p.ledger.readStory("S-001");
    expect(s.notes.find((n) => n.kind === "answer")?.text).toMatch(/Use JSON files under data\//);
    expect(p.ledger.runs().map((r) => r.kind)).toEqual(["implement", "triage", "implement"]);
  });

  it("starts afresh when the session to resume is gone (a container run's deleted home)", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Role: Scrum Master",
            steps: [],
            final: RESULT_DONE({ summary: "answered", answer: "Use JSON files under data/." }),
          },
          {
            when: "# Story S-001:",
            once: true,
            steps: [],
            final: `Which storage?\n\n${block({ status: "needs_input", summary: "question", questions: ["Which storage should I use?"] })}`,
          },
          {
            when: "needs more work",
            steps: [],
            error: "No conversation found with session ID: fake-session-1",
            exitCode: 1,
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001" }],
      OPTS,
    );
    expect((await run(p)).res.status).toBe("done");
    const s = p.ledger.readStory("S-001");
    expect(s.attempts.filter((a) => a.outcome === "failed")).toEqual([]);
    expect(p.ledger.runs().map((r) => [r.kind, r.outcome])).toEqual([
      ["implement", "completed"],
      ["triage", "completed"],
      ["implement", "failed"],
      ["implement", "completed"],
    ]);
    expect(p.ledger.events().filter((e) => e.type === "story.session_lost")).toHaveLength(1);
    // The fresh run's prompt carries the answer.
    const last = p.ledger.runs().at(-1)!;
    expect(readFileSync(join(p.ledger.runDir(last.id), "prompt.md"), "utf8")).toMatch(
      /Use JSON files under data\//,
    );
  });

  it("waits for the human when the Scrum Master cannot answer, then resumes", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Role: Scrum Master",
            steps: [],
            final: block({
              status: "needs_input",
              summary: "product decision",
              questions: ["Should todos sync?"],
            }),
          },
          {
            when: "# Story S-001:",
            once: true,
            steps: [],
            final: block({ status: "blocked", summary: "q", questions: ["Should todos sync?"] }),
          },
          { ...eng("S-001"), when: "needs more work" },
        ],
      },
      [{ id: "S-001" }],
      OPTS,
    );
    const first = await run(p);
    expect(first.res.status).toBe("needs_you");
    expect(first.res.needsYou[0]).toMatch(/S-001 asks: Should todos sync\?/);
    answerStory(p.ledger, "S-001", "No sync in v1.");
    expect((await run(p)).res.status).toBe("done");
    expect(
      p.ledger
        .events()
        .filter((e) => e.type === "human.intervention")
        .map((e) => e.data?.kind),
    ).toEqual(["answer"]);
  });

  it("pauses at the sprint budget", async () => {
    const costly = (id: string) =>
      eng(id, { steps: [{ emit: "usage", input: 10, output: 10, cost: 0.3 }, ...eng(id).steps] });
    const p = await sprintProject(
      { turns: [costly("S-001"), costly("S-002")] },
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }],
      { ...OPTS, project: { budget: { per_sprint_usd: 0.5 } } },
    );
    const { res } = await run(p);
    expect(res.status).toBe("budget");
    expect(statuses(p)).toEqual({ "S-001": "done", "S-002": "ready" });
    // S-002's run was capped at what was left of the sprint budget ($0.20) and stopped mid-run
    expect(p.ledger.runs().map((r) => [r.story, r.outcome])).toEqual([
      ["S-001", "completed"],
      ["S-002", "budget_exceeded"],
    ]);
    expect(p.ledger.events().some((e) => e.type === "budget.exceeded" && e.data?.scope === "sprint")).toBe(
      true,
    );
  });

  it("ignores every budget with budget.enforce off (subscriptions)", async () => {
    const costly = (id: string) =>
      eng(id, { steps: [{ emit: "usage", input: 10, output: 100, cost: 0.3 }, ...eng(id).steps] });
    const p = await sprintProject(
      { turns: [costly("S-001"), costly("S-002")] },
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }],
      {
        ...OPTS,
        project: {
          budget: {
            enforce: false,
            per_run_usd: 0.1,
            per_story_usd: 0.2,
            per_sprint_usd: 0.5,
            per_run_output_tokens: 50,
          },
        },
      },
    );
    const { res } = await run(p);
    expect(res.status).toBe("done");
    expect(p.ledger.runs().map((r) => [r.story, r.outcome])).toEqual([
      ["S-001", "completed"],
      ["S-002", "completed"],
    ]);
    expect(p.ledger.events().some((e) => e.type === "budget.exceeded")).toBe(false);
  });

  it("stops cleanly on request and resumes on the next run", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "# Story S-001:",
            once: true,
            steps: [{ write: "src/partial.txt", content: "half" }, { hang: true }],
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001" }],
      OPTS,
    );
    const engine = new Engine(p.rt, p.team);
    setTimeout(() => engine.stop(), 700);
    const res = await engine.run();
    expect(res.status).toBe("stopped");
    const s = p.ledger.readStory("S-001");
    expect(s.status).toBe("ready");
    expect(s.attempts).toEqual([]);
    expect(existsSync(join(p.repo, ".worktrees/S-001/src/partial.txt"))).toBe(false);
    expect(p.ledger.runs()[0]!.outcome).toBe("cancelled");
    expect((await run(p)).res.status).toBe("done");
  });

  it("recovers stories and runs left behind by a crash", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], OPTS);
    // simulate a crash mid-run: story in progress with an unfinished run record
    const { transition } = await import("../../src/workflow/story-machine.ts");
    const s = p.ledger.readStory("S-001");
    transition(p.ledger, s, "in_progress");
    const id = p.ledger.newRunId();
    p.ledger.writeRun({
      id,
      kind: "implement",
      role: "engineer",
      agent: "engineer-1",
      harness: "fake",
      cwd: ".",
      started_at: new Date().toISOString(),
    });
    s.active = { run: id, kind: "implement", agent: "engineer-1" };
    p.ledger.writeStory(s);

    expect((await run(p)).res.status).toBe("done");
    expect(p.ledger.readRun(id)!.outcome).toBe("interrupted");
    expect(p.ledger.readStory("S-001").attempts.map((a) => a.outcome)).toEqual(["interrupted"]);
  });

  it("backs off on a rate limit without counting an attempt", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "# Story S-001:",
            once: true,
            steps: [{ stderr: "API Error: 429 rate limit exceeded" }],
            exitCode: 1,
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001" }],
      OPTS,
    );
    const { res, log } = await run(p);
    expect(res.status).toBe("done");
    expect(p.ledger.readStory("S-001").attempts).toEqual([]);
    expect(log.join("\n")).toMatch(/rate limited: pausing it/);
    expect(p.ledger.runs().map((r) => r.outcome)).toEqual(["rate_limited", "completed"]);
  });

  it("refuses to run before the sprint is approved", async () => {
    const { fakeProject } = await import("../helpers/project.ts");
    const p = await fakeProject({ turns: [] });
    const { res } = await run(p);
    expect(res).toMatchObject({ status: "not_ready" });
  });
});
