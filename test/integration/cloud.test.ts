// The cloud merge flow (Phase 3) against the fake forge: PRs into the remote integration branch,
// CI, the human review gate, crash recovery, and the promote PR.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { notificationFor } from "../../src/notify.ts";
import { computeMetrics } from "../../src/report/metrics.ts";
import { renderStatus, statusView } from "../../src/report/views.ts";
import { Serve } from "../../src/server/serve.ts";
import { buildState } from "../../src/server/state.ts";
import { loadProjectConfig } from "../../src/config/project.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { cancelStory, retryStory } from "../../src/workflow/human.ts";
import { mirrorPlan } from "../../src/workflow/mirror.ts";
import { promoteItem } from "../../src/workflow/needs-you.ts";
import { sprintProject, type FakeProject } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const OPTS = { files: { "README.md": "toy\n", "check.sh": "test ! -e FAIL\n" }, testCommand: "sh check.sh" };

const eng = (id: string, extra: Partial<FakeTurn> = {}): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [{ write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
  final: RESULT_DONE({ summary: `built ${id}` }),
  ...extra,
});

function engine(p: FakeProject) {
  const log: string[] = [];
  const e = new Engine(p.rt, p.team, { log: (l) => log.push(l) });
  return { e, log };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

async function until<T>(f: () => T | undefined | false, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("cloud merge (fake GitHub)", () => {
  it("merges stories through PRs into the remote integration branch, then opens the promote PR", async () => {
    const p = await sprintProject(
      { turns: [eng("S-001"), eng("S-002")] },
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }],
      { ...OPTS, forge: { checks: [{ outcomes: ["success"], pendingPolls: 1 }] } },
    );
    const { e } = engine(p);
    expect((await e.run()).status).toBe("done");
    const forge = p.forge!;
    const prs = forge.state().prs;
    expect(prs.map((x) => [x.number, x.head, x.base, x.state])).toEqual([
      [1, "mozart/S-001-story-s-001", "mozart/integration", "MERGED"],
      [2, "mozart/S-002-story-s-002", "mozart/integration", "MERGED"],
      [3, "mozart/integration", "main", "OPEN"],
    ]);
    // squash merges on the remote, and the local integration branch follows it
    expect(forge.git("log", "--format=%s", "-2", "mozart/integration").split("\n")).toEqual([
      "S-002: Story S-002 (#2)",
      "S-001: Story S-001 (#1)",
    ]);
    expect(git(p.repo, "rev-parse", "mozart/integration")).toBe(forge.git("rev-parse", "mozart/integration"));
    // the story's PR is recorded; its remote branch is deleted after the merge
    const s1 = p.ledger.readStory("S-001");
    expect(s1.pr).toMatchObject({ number: 1, state: "merged", rollup: "success" });
    expect(s1.merged_sha).toBeTruthy();
    expect(forge.git("branch", "--list", "mozart/S-*")).toBe("");
    // the PR body comes from the ledger
    expect(prs[0]!.title).toBe("S-001: Story S-001");
    expect(prs[0]!.body).toContain("### Acceptance criteria\n- works");
    expect(prs[0]!.body).toContain("`sh check.sh` passed locally after rebasing onto `mozart/integration`.");
    // promote PR at sprint end
    expect(prs[2]!.body).toContain("- S-001 Story S-001 (#1)");
    expect(p.ledger.currentSprint()!.promote).toMatchObject({ number: 3, state: "open" });
    const types = p.ledger.events().map((x) => x.type);
    expect(types.filter((t) => t === "pr.opened")).toHaveLength(2);
    expect(types).toContain("promote.opened");
  });

  it("sends a CI failure back to the engineer with the log, and re-pushes to the same PR", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "CI failed on PR #1",
            steps: [{ write: "src/ci-fix.txt", content: "fixed\n" }, { commit: "S-001: fix CI" }],
            final: RESULT_DONE({ summary: "fixed CI" }),
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001" }],
      {
        ...OPTS,
        forge: { checks: [{ outcomes: ["failure", "success"], log: "FAIL test/only-in-ci.test.js" }] },
      },
    );
    const { e } = engine(p);
    expect((await e.run()).status).toBe("done");
    const s = p.ledger.readStory("S-001");
    expect(s.pr).toMatchObject({ number: 1, state: "merged", ci_failures: 1 });
    expect(p.forge!.state().prs).toHaveLength(2); // the story's PR and the promote PR
    const impl = p.ledger.runs().filter((r) => r.kind === "implement");
    expect(impl).toHaveLength(2);
    expect(readFileSync(join(p.ledger.runDir(impl[1]!.id), "prompt.md"), "utf8")).toContain(
      "FAIL test/only-in-ci.test.js",
    );
    expect(p.forge!.git("show", "mozart/integration:src/ci-fix.txt")).toBe("fixed");
    expect(p.ledger.events().some((x) => x.type === "merge.ci_failed")).toBe(true);
    // the red PR is marked on the forge
    const comments = p.forge!.state().prs[0]!.comments;
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("**Checks failed** on S-001");
    expect(comments[0]).toContain("sent the failing log back to the engineer");
    expect(p.ledger.events().filter((x) => x.type === "pr.commented")).toHaveLength(1);
  });

  it("comments that a human is needed when CI keeps failing", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: { checks: [{ outcomes: ["failure"], log: "FAIL always" }] },
      project: { workflow: { max_retries: 0 }, git: { promote_pr: false } },
    });
    const { e } = engine(p);
    expect((await e.run()).status).toBe("needs_you");
    expect(p.ledger.readStory("S-001").status).toBe("escalated");
    const comments = p.forge!.state().prs[0]!.comments;
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("**Needs a human.**");
    expect(comments[0]).toContain('mozart retry S-001 "<note>"');
  });

  it("waits for a human approval on the forge when required", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: { requireReview: true },
      project: { git: { require_human_pr_review: true, promote_pr: false } },
    });
    const { e } = engine(p);
    const done = e.run();
    await until(() => p.ledger.readStory("S-001").pr?.waiting === "review");
    const ask = p.ledger
      .events()
      .find((x) => x.type === "story.needs_human" && x.data?.reason === "pr_review");
    expect(ask?.data).toMatchObject({ number: 1 });
    // the dashboard and `mozart status` show it
    const st = buildState(p.ledger, p.project, p.team, { mode: "serve", engine: "running" });
    expect(st.needsYou).toContainEqual(
      expect.objectContaining({ kind: "pr_review", story: "S-001", number: 1 }),
    );
    expect(st.stories.find((x) => x.id === "S-001")!.pr).toMatchObject({ number: 1, waiting: "review" });
    const status = renderStatus(statusView(p.ledger, p.project, computeMetrics(p.ledger)));
    expect(status).toMatch(/Open PRs:\n {2}S-001 {2}#1 waits for your review/);
    expect(notificationFor(ask!, p.ledger, p.project)?.text).toMatch(/PR #1 waits for your review/);
    p.forge!.run("pr", "review", "1", "--approve");
    e.checkPrs();
    expect((await done).status).toBe("done");
    expect(p.ledger.readStory("S-001").pr).toMatchObject({ state: "merged", review: "approved" });
    expect(p.ledger.events().filter((x) => x.data?.reason === "pr_review")).toHaveLength(1);
  });

  it("shows the promote PR until the human merges it", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], { ...OPTS, forge: {} });
    expect((await engine(p).e.run()).status).toBe("done");
    expect(promoteItem(p.ledger)).toMatchObject({ kind: "promote", number: 2 });
    // planning the next sprint is still offered beside it
    const st = buildState(p.ledger, p.project, p.team, { mode: "serve", engine: "idle" });
    expect(st.next).toBeTruthy();
    p.forge!.run("pr", "merge", "2", "--merge");
    const serve = new Serve(p.rt, p.team, { port: 0, engine: false });
    await serve.start();
    try {
      expect(await serve.commands["check-promote"]!({})).toMatch(/PR #2 is merged/);
    } finally {
      await serve.close();
    }
    expect(p.ledger.currentSprint()!.promote!.state).toBe("merged");
    expect(promoteItem(p.ledger)).toBeUndefined();
  });

  it("sends a human's requested changes to the engineer", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "requested changes on PR #1",
            steps: [{ write: "src/renamed.txt", content: "r\n" }, { commit: "S-001: rename" }],
            final: RESULT_DONE({ summary: "renamed" }),
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001" }],
      {
        ...OPTS,
        forge: { requireReview: true },
        project: { git: { require_human_pr_review: true, promote_pr: false } },
      },
    );
    const { e } = engine(p);
    const done = e.run();
    await until(() => p.ledger.readStory("S-001").pr?.waiting === "review");
    p.forge!.run("pr", "review", "1", "--request-changes", "-b", "Rename the helper");
    e.checkPrs();
    await until(
      () =>
        p.ledger.runs().filter((r) => r.kind === "implement").length === 2 &&
        p.ledger.readStory("S-001").pr?.waiting === "review",
    );
    const impl = p.ledger.runs().filter((r) => r.kind === "implement");
    expect(readFileSync(join(p.ledger.runDir(impl[1]!.id), "prompt.md"), "utf8")).toContain(
      "Rename the helper",
    );
    p.forge!.run("pr", "review", "1", "--approve");
    e.checkPrs();
    expect((await done).status).toBe("done");
    expect(p.forge!.git("show", "mozart/integration:src/renamed.txt")).toBe("r");
  });

  it("resumes waiting on the same PR after a stop, without pushing again", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: { checks: [{ outcomes: ["success"], pendingPolls: 100_000 }] },
      project: { git: { promote_pr: false } },
    });
    const first = engine(p);
    const run1 = first.e.run();
    await until(() => p.ledger.readStory("S-001").pr?.waiting === "ci");
    first.e.stop();
    expect((await run1).status).toBe("stopped");
    const s = p.ledger.readStory("S-001");
    expect(s.status).toBe("verified");
    expect(s.pr).toMatchObject({ number: 1, state: "open" });
    const pushedSha = p.forge!.git("rev-parse", s.branch!);
    // CI finishes while Mozart is down
    p.forge!.update((st) => {
      for (const r of Object.values(st.prs[0]!.runs)) r.pollsLeft = 0;
    });
    const second = engine(p);
    expect((await second.e.run()).status).toBe("done");
    expect(second.log.join("\n")).toContain("S-001: waiting on PR #1 again");
    expect(p.ledger.events().filter((x) => x.type === "pr.opened")).toHaveLength(1);
    expect(p.ledger.events().some((x) => x.type === "pr.updated")).toBe(false);
    expect(p.forge!.state().prs[0]!.state).toBe("MERGED");
    expect(Object.keys(p.forge!.state().prs[0]!.runs)).toEqual([pushedSha]);
  });

  it("escalates when CI does not finish in time", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: { checks: [{ outcomes: ["success"], pendingPolls: 100_000 }] },
      project: { git: { ci_timeout_minutes: 0.005, promote_pr: false } },
    });
    const { e } = engine(p);
    expect((await e.run()).status).toBe("needs_you");
    const s = p.ledger.readStory("S-001");
    expect(s.status).toBe("escalated");
    expect(s.history.at(-1)!.reason).toMatch(/CI on PR #1 did not finish within 0.005 minutes/);
  });

  it("closes a cancelled story's PR and deletes its branch on the forge", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: { checks: [{ outcomes: ["success"], pendingPolls: 100_000 }] },
      project: { git: { ci_timeout_minutes: 0.005, promote_pr: false } },
    });
    expect((await engine(p).e.run()).status).toBe("needs_you");
    const branch = p.ledger.readStory("S-001").branch!;
    expect(p.forge!.git("branch", "--list", branch)).not.toBe("");
    const msg = await cancelStory(p.ledger, loadProjectConfig(p.repo), "S-001");
    expect(msg).toBe("S-001 cancelled. Closed PR #1.");
    const pr = p.forge!.state().prs[0]!;
    expect(pr.state).toBe("CLOSED");
    expect(pr.comments.at(-1)).toMatch(/S-001 was cancelled by the human/);
    expect(p.forge!.git("branch", "--list", branch)).toBe("");
    expect(p.ledger.readStory("S-001").pr).toMatchObject({ state: "closed" });
  });

  it("finishes a PR that a human merged on the forge", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: { checks: [{ outcomes: ["success"], pendingPolls: 100_000 }] },
      project: { git: { promote_pr: false } },
    });
    const { e } = engine(p);
    const done = e.run();
    await until(() => p.ledger.readStory("S-001").pr?.waiting === "ci");
    p.forge!.update((st) => {
      for (const r of Object.values(st.prs[0]!.runs)) r.pollsLeft = 0;
    });
    p.forge!.run("pr", "merge", "1", "--merge");
    e.checkPrs();
    expect((await done).status).toBe("done");
    expect(p.ledger.readStory("S-001").history.find((h) => h.to === "merged")!.reason).toMatch(
      /merged on the forge/,
    );
    expect(git(p.repo, "rev-parse", "mozart/integration")).toBe(
      p.forge!.git("rev-parse", "mozart/integration"),
    );
  });

  const TIMEOUT = 'Post "https://api.github.com/graphql": dial tcp: connect: operation timed out';
  const implementRuns = (p: FakeProject) => p.ledger.runs().filter((r) => r.kind === "implement").length;

  it("tries the merge again after a forge error, finding a PR merged in the meantime, without new runs", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: { checks: [{ outcomes: ["success"], pendingPolls: 100_000 }] },
      project: { git: { promote_pr: false } },
    });
    const e = new Engine(p.rt, p.team, { log: () => {}, mergeRetryMs: 20 });
    const done = e.run();
    await until(() => p.ledger.readStory("S-001").pr?.waiting === "ci");
    // The PR is merged, and then the forge stops answering for a moment.
    p.forge!.update((st) => {
      for (const r of Object.values(st.prs[0]!.runs)) r.pollsLeft = 0;
      st.failures = [{ match: "^gh pr view", count: 1, message: TIMEOUT }];
    });
    p.forge!.run("pr", "merge", "1", "--squash");
    e.checkPrs();
    expect((await done).status).toBe("done");
    const s = p.ledger.readStory("S-001");
    expect(s.history.map((h) => h.to)).toEqual(
      expect.arrayContaining(["merging", "verified", "merging", "merged", "done"]),
    );
    expect(s.history.find((h) => h.from === "merging" && h.to === "verified")!.reason).toMatch(/timed out/);
    expect(s.history.some((h) => h.to === "escalated" || h.to === "conflict")).toBe(false);
    expect(implementRuns(p)).toBe(1);
    expect(git(p.repo, "rev-parse", "mozart/integration")).toBe(
      p.forge!.git("rev-parse", "mozart/integration"),
    );
  });

  it("escalates after repeated forge errors, and a retry merges again without new runs", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: { checks: [{ outcomes: ["success"] }] },
      project: { git: { promote_pr: false } },
    });
    p.forge!.update((st) => (st.failures = [{ match: "^gh pr merge", count: 100, message: TIMEOUT }]));
    const run = () => new Engine(p.rt, p.team, { log: () => {}, mergeRetryMs: 5 }).run();
    expect((await run()).status).not.toBe("done");
    let s = p.ledger.readStory("S-001");
    expect(s.status).toBe("escalated");
    expect(s.history.at(-1)!.reason).toMatch(/the merge failed 5 times/);
    expect(s.history.filter((h) => h.from === "merging" && h.to === "verified")).toHaveLength(4);

    p.forge!.update((st) => (st.failures = []));
    expect(await retryStory(p.ledger, "S-001")).toMatch(/merged again/);
    expect(p.ledger.readStory("S-001").status).toBe("verified");
    expect((await run()).status).toBe("done");
    s = p.ledger.readStory("S-001");
    expect(s.status).toBe("done");
    expect(implementRuns(p)).toBe(1);
  });
});

// GitLab (glab) and Gitea (tea) are verified only against the fake forge: the same flow, their shapes.
describe.each(["gitlab", "gitea"] as const)("cloud merge (fake %s)", (provider) => {
  it("merges through merge requests, fixes a CI failure on the same one, and opens the promote request", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "CI failed on PR #1",
            steps: [{ write: "src/ci-fix.txt", content: "fixed\n" }, { commit: "S-001: fix CI" }],
            final: RESULT_DONE({ summary: "fixed CI" }),
          },
          eng("S-001"),
          eng("S-002"),
        ],
      },
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }],
      {
        ...OPTS,
        provider,
        forge: {
          checks: [
            { head: "S-001", outcomes: ["failure", "success"], pendingPolls: 1, log: "FAIL only-in-ci" },
            { outcomes: ["success"] },
          ],
        },
      },
    );
    const { e } = engine(p);
    expect((await e.run()).status).toBe("done");
    const prs = p.forge!.state().prs;
    expect(prs.map((x) => [x.number, x.base, x.state])).toEqual([
      [1, "mozart/integration", "MERGED"],
      [2, "mozart/integration", "MERGED"],
      [3, "main", "OPEN"],
    ]);
    expect(p.ledger.readStory("S-001").pr).toMatchObject({ number: 1, state: "merged", ci_failures: 1 });
    const impl = p.ledger.runs().filter((r) => r.kind === "implement" && r.story === "S-001");
    const fixPrompt = readFileSync(join(p.ledger.runDir(impl[1]!.id), "prompt.md"), "utf8");
    // GitLab returns the job's trace; Gitea's API has no logs, so its check is named with a link
    expect(fixPrompt).toContain(
      provider === "gitlab" ? "FAIL only-in-ci" : "test: failed (https://forge.test/",
    );
    expect(git(p.repo, "rev-parse", "mozart/integration")).toBe(
      p.forge!.git("rev-parse", "mozart/integration"),
    );
    expect(p.forge!.git("show", "mozart/integration:src/ci-fix.txt")).toBe("fixed");
    expect(p.ledger.currentSprint()!.promote).toMatchObject({ number: 3 });
  });

  it("waits for an approval when required", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      ...OPTS,
      provider,
      forge: { requireReview: true },
      project: { git: { require_human_pr_review: true, promote_pr: false } },
    });
    const { e } = engine(p);
    const done = e.run();
    await until(() => p.ledger.readStory("S-001").pr?.waiting === "review");
    if (provider === "gitlab") p.forge!.run("mr", "approve", "1");
    else {
      const f = join(p.forge!.dir, "review.json");
      writeFileSync(f, JSON.stringify({ event: "APPROVED" }));
      p.forge!.run("api", "-X", "POST", "-d", `@${f}`, "repos/o/r/pulls/1/reviews");
    }
    e.checkPrs();
    expect((await done).status).toBe("done");
    expect(p.ledger.readStory("S-001").pr).toMatchObject({ state: "merged", review: "approved" });
  });
});

describe.each(["github", "gitlab", "gitea"] as const)("issue mirroring (fake %s)", (provider) => {
  it("keeps one issue per story in step with its status, and closes it when done", async () => {
    const p = await sprintProject(
      { turns: [eng("S-001"), eng("S-002")] },
      [{ id: "S-001" }, { id: "S-002" }],
      {
        ...OPTS,
        provider,
        forge: {},
        project: { git: { mirror_issues: true, promote_pr: false } },
      },
    );
    expect((await engine(p).e.run()).status).toBe("done");
    const issues = p.forge!.state().issues;
    expect(issues.map((i) => i.title).sort()).toEqual(["S-001: Story S-001", "S-002: Story S-002"]);
    for (const i of issues) {
      expect(i.state).toBe("CLOSED");
      expect(i.labels.sort()).toEqual(["E-1", "mozart", "status:done"]);
      expect(i.body).toContain("**Status:** done");
      expect(i.body).toMatch(/\*\*Pull request:\*\* #\d+ \(merged\)/);
    }
    const s = p.ledger.readStory("S-001");
    expect(s.issue).toMatchObject({ status: "done" });
    expect(p.ledger.events().filter((x) => x.type === "issue.created")).toHaveLength(2);
    expect(p.ledger.events().some((x) => x.type === "mirror.error")).toBe(false);
  });
});

describe("milestones (fake GitHub)", () => {
  const MIRROR = { git: { mirror_issues: true, promote_pr: false } };

  it("puts the sprint's issues in its milestone at plan time, and closes both when the sprint ends", async () => {
    const p = await sprintProject(
      { turns: [eng("S-001"), eng("S-002")] },
      [{ id: "S-001" }, { id: "S-002" }],
      { ...OPTS, forge: {}, project: MIRROR },
    );
    const lines: string[] = [];
    await mirrorPlan(p.ledger, p.project, (l) => lines.push(l));
    expect(lines).toEqual([]);
    let st = p.forge!.state();
    expect(st.milestones).toMatchObject([{ number: 1, title: "sprint-01", state: "open" }]);
    expect(st.milestones![0]!.description).toMatch(/2 stories/);
    expect(st.issues.map((i) => [i.title, i.state, i.milestone])).toEqual([
      ["S-001: Story S-001", "OPEN", "sprint-01"],
      ["S-002: Story S-002", "OPEN", "sprint-01"],
    ]);
    expect(p.ledger.currentSprint()!.milestone).toMatchObject({ number: 1, state: "open" });
    expect(p.ledger.readStory("S-001").issue).toMatchObject({ status: "ready", sprint: "sprint-01" });

    expect((await engine(p).e.run()).status).toBe("done");
    st = p.forge!.state();
    expect(st.milestones).toMatchObject([{ number: 1, title: "sprint-01", state: "closed" }]);
    expect(st.issues.every((i) => i.state === "CLOSED" && i.milestone === "sprint-01")).toBe(true);
    expect(p.ledger.currentSprint()).toMatchObject({ status: "done", milestone: { state: "closed" } });
    expect(p.ledger.events().filter((x) => x.type === "milestone.created")).toHaveLength(1);
    expect(p.ledger.events().some((x) => x.type === "mirror.error")).toBe(false);
  });

  it("moves a carried-over story's issue to the next sprint's milestone and closes the old one", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }], { ...OPTS, forge: {}, project: MIRROR });
    await mirrorPlan(p.ledger, p.project, () => {});
    const sp = p.ledger.currentSprint()!;
    p.ledger.writeSprint({ ...sp, status: "started", started_at: new Date().toISOString() });
    const { planSprint } = await import("../../src/workflow/backlog.ts");
    expect(planSprint(p.ledger, p.project)).toMatchObject({ id: "sprint-02", carried_over: ["S-001"] });
    await mirrorPlan(p.ledger, p.project, () => {});
    const st = p.forge!.state();
    expect(st.milestones!.map((m) => [m.title, m.state])).toEqual([
      ["sprint-01", "closed"],
      ["sprint-02", "open"],
    ]);
    expect(st.issues.map((i) => [i.title, i.milestone])).toEqual([["S-001: Story S-001", "sprint-02"]]);
    expect(st.milestones![1]!.description).toMatch(/Carried over from the previous sprint: S-001/);
  });

  it("can be turned off, leaving issues without milestones", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }], {
      ...OPTS,
      forge: {},
      project: { git: { ...MIRROR.git, mirror_milestones: false } },
    });
    await mirrorPlan(p.ledger, p.project, () => {});
    const st = p.forge!.state();
    expect(st.milestones ?? []).toEqual([]);
    expect(st.issues.map((i) => i.milestone)).toEqual([undefined]);
  });
});

describe("a squashed promote PR", () => {
  it("is recorded as merged into integration, so the next promote merges cleanly", async () => {
    const { absorbSquashedMain } = await import("../../src/workflow/cloud-merge.ts");
    const { tempDir, tempRepo } = await import("../helpers/tmp.ts");
    const repo = tempRepo();
    const bare = tempDir();
    const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", bare);
    const main = git(repo, "branch", "--show-current");
    git(repo, "push", "-q", "origin", main);
    git(repo, "branch", "mozart/integration");
    // Sprint 1 on integration: a file, then a change to it.
    git(repo, "checkout", "-q", "mozart/integration");
    writeFileSync(join(repo, "app.js"), "one\ntwo\nthree\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "S-1");
    git(repo, "push", "-q", "origin", "mozart/integration");
    // The human squash-merges the promote PR: main gets one new commit with integration's files.
    const squash = git(
      repo,
      "commit-tree",
      "HEAD^{tree}",
      "-p",
      `origin/${main}`,
      "-m",
      "Promote sprint-01 (#1)",
    );
    git(repo, "push", "-q", "origin", `${squash}:refs/heads/${main}`);
    git(repo, "fetch", "-q", "origin");
    // Sprint 2 changes the same lines.
    writeFileSync(join(repo, "app.js"), "one\nTWO\nthree\n");
    git(repo, "commit", "-qam", "S-2");
    git(repo, "push", "-q", "origin", "mozart/integration");
    git(repo, "checkout", "-q", main);
    const project = {
      git: { remote: "origin", main_branch: main, integration_branch: "mozart/integration" },
    };
    const conflicts = () =>
      execFileSync("git", ["merge-tree", "--write-tree", `origin/${main}`, "mozart/integration"], {
        cwd: repo,
        stdio: "pipe",
      });
    expect(conflicts).toThrow(); // the squash makes the next promote conflict

    const commit = await absorbSquashedMain(repo, project as never);
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(repo, "rev-parse", "mozart/integration")).toBe(commit);
    expect(git(bare, "rev-parse", "mozart/integration")).toBe(commit);
    expect(git(repo, "show", "mozart/integration:app.js")).toBe("one\nTWO\nthree");
    expect(conflicts).not.toThrow();
    // Nothing more to do the second time.
    expect(await absorbSquashedMain(repo, project as never)).toBeUndefined();
  });

  it("leaves a main with changes of its own alone", async () => {
    const { absorbSquashedMain } = await import("../../src/workflow/cloud-merge.ts");
    const { tempDir, tempRepo } = await import("../helpers/tmp.ts");
    const repo = tempRepo();
    const bare = tempDir();
    const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", bare);
    const main = git(repo, "branch", "--show-current");
    git(repo, "branch", "mozart/integration");
    writeFileSync(join(repo, "hotfix.txt"), "a human commit on main\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "hotfix");
    git(repo, "push", "-q", "origin", main, "mozart/integration");
    git(repo, "fetch", "-q", "origin");
    const before = git(repo, "rev-parse", "mozart/integration");
    const project = {
      git: { remote: "origin", main_branch: main, integration_branch: "mozart/integration" },
    };
    expect(await absorbSquashedMain(repo, project as never)).toBeUndefined();
    expect(git(repo, "rev-parse", "mozart/integration")).toBe(before);
  });
});
