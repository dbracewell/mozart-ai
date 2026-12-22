// tracker.provider: github against the fake forge: the issues are the source of the epics and stories.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { loadContext } from "../../src/cli/runtime.ts";
import { initProject } from "../../src/init.ts";
import { LAYOUT } from "../../src/ledger/ledger.ts";
import { Serve } from "../../src/server/serve.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { planSprint } from "../../src/workflow/backlog.ts";
import { storyIssueBody } from "../../src/workflow/issue-format.ts";
import { planProject } from "../../src/workflow/planning.ts";
import { changeSprint, dropStories, ledgerTarget } from "../../src/workflow/sprint-change.ts";
import { checkTracker, publishBacklog, pullBacklog } from "../../src/workflow/tracker.ts";
import {
  approvedFeatures,
  fakeProject,
  sprintProject,
  type FakeProject,
  type StorySpec,
} from "../helpers/project.ts";
import { RESULT_DONE, story, tempDir, tempRepo } from "../helpers/tmp.ts";

const TRACKER = { tracker: { provider: "github" }, git: { promote_pr: false } };

const eng = (id: string, extra: Partial<FakeTurn> = {}): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [{ write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
  final: RESULT_DONE({ summary: `built ${id}` }),
  ...extra,
});

/** An approved sprint whose stories are on the fake GitHub. */
async function tracked(turns: FakeTurn[], stories: StorySpec[]) {
  const p = await sprintProject({ turns }, stories, { forge: {}, project: TRACKER });
  const log: string[] = [];
  const io = {
    log,
    pull: () => pullBacklog(p.ledger, p.project, p.team, (l) => log.push(l)),
    publish: () => publishBacklog(p.ledger, p.project, p.team, (l) => log.push(l)),
  };
  expect(await io.publish()).toBe(true);
  expect(log).toEqual([]);
  return Object.assign(p, io);
}

const issue = (p: FakeProject, id: string) =>
  p.forge!.state().issues.find((i) => i.title.startsWith(`${id}:`))!;

/** As a person on github.com would: through the CLI, so it does not race Mozart's own calls. */
function edit(p: FakeProject, id: string, change: (body: string) => string, title?: string): void {
  const i = issue(p, id);
  const f = join(tempDir(), "body.md");
  writeFileSync(f, change(i.body));
  p.forge!.run(
    "issue",
    "edit",
    String(i.number),
    "--body-file",
    f,
    ...(title ? ["--title", `${id}: ${title}`] : []),
  );
}
const criterion = (from: string, to: string) => (b: string) => {
  expect(b).toContain(`- ${from}\n`);
  return b.replace(`- ${from}\n`, `- ${to}\n`);
};
const promptOf = (p: FakeProject, id: string) => {
  const r = p.ledger.runs().find((x) => x.story === id)!;
  return readFileSync(join(p.ledger.runDir(r.id), "prompt.md"), "utf8");
};

describe("the GitHub issue tracker", () => {
  it("publishes epics and stories, and publishing again changes nothing", async () => {
    const p = await tracked([], [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }]);
    const st = p.forge!.state();
    expect(st.issues.map((i) => [i.title, i.state, i.milestone])).toEqual([
      ["E-1: Core", "OPEN", undefined],
      ["S-001: Story S-001", "OPEN", "sprint-01"],
      ["S-002: Story S-002", "OPEN", "sprint-01"],
    ]);
    expect(st.issues[0]!.labels).toEqual(["mozart", "epic"]);
    expect(st.issues[2]!.labels.sort()).toEqual(["E-1", "mozart", "status:ready"]);
    expect(st.issues[2]!.body).toMatch(/Part of #1\. Depends on #2\.\n$/);
    const calls = st.calls!.length;
    await p.publish();
    expect(p.forge!.state().calls!.length).toBe(calls);
  });

  it("keeps the working copy out of git", async () => {
    const p = await tracked([], [{ id: "S-001" }]);
    const ignored = (f: string) => {
      try {
        execFileSync("git", ["check-ignore", "-q", f], { cwd: p.repo });
        return true;
      } catch {
        return false;
      }
    };
    expect(ignored(".mozart/backlog/stories/S-001.yaml")).toBe(true);
    expect(ignored(".mozart/backlog/epics/E-1.yaml")).toBe(true);
    expect(ignored(".mozart/cache/tracker.json")).toBe(true);
    expect(ignored(".mozart/backlog/sprints/sprint-01.yaml")).toBe(false);
    p.forge!.run("--version");
    expect((await checkTracker(p.ledger, p.project)).lines.join("\n")).toMatch(/1 epic\(s\) and 1 stories/);
    // Back to local: the files are the backlog again, so git sees them.
    const cfg = join(p.repo, ".mozart/project.yaml");
    writeFileSync(
      cfg,
      readFileSync(cfg, "utf8").replace(/tracker:\n {2}provider: github/, "tracker:\n  provider: local"),
    );
    await loadContext(p.repo);
    expect(ignored(".mozart/backlog/stories/S-001.yaml")).toBe(false);
  });

  it("gives each engineer the issue as it is when they start, and never overwrites the edit", async () => {
    const p = await tracked(
      [eng("S-001"), eng("S-002")],
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }],
    );
    edit(p, "S-001", criterion("works", "works offline"));
    const log: string[] = [];
    const e = new Engine(p.rt, p.team, {
      log: (l) => {
        log.push(l);
        if (l.startsWith("S-001 → in_progress"))
          edit(p, "S-002", criterion("works", "exports CSV"), "CSV export");
      },
    });
    expect((await e.run()).status).toBe("done");
    expect(promptOf(p, "S-001")).toContain("- works offline");
    expect(promptOf(p, "S-002")).toMatch(/# Story S-002: CSV export\n[^]*GitHub issue #3\.[^]*- exports CSV/);
    for (const [id, text] of [
      ["S-001", "works offline"],
      ["S-002", "exports CSV"],
    ] as const) {
      expect(issue(p, id)).toMatchObject({ state: "CLOSED", milestone: "sprint-01" });
      expect(issue(p, id).labels).toContain("status:done");
      expect(issue(p, id).body).toContain(`- ${text}\n`);
      expect(p.ledger.readStory(id).acceptance_criteria).toEqual([text]);
    }
    expect(issue(p, "E-1").state).toBe("CLOSED");
    expect(p.forge!.state().milestones).toMatchObject([{ title: "sprint-01", state: "closed" }]);
    expect(p.ledger.events().filter((x) => x.type === "tracker.error")).toEqual([]);
    expect(p.forge!.state().prs[0]!.body).toMatch(/^Closes #2$/m);
  });

  it("works with a local git provider", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }], {
      forge: {},
      project: TRACKER,
    });
    p.project.git.provider = "local";
    p.project.tracker.cli = p.forge!.cli;
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    expect(issue(p, "S-001").state).toBe("CLOSED");
    expect(p.forge!.state().prs).toEqual([]);
  });

  it("restores the backlog from the issues in a fresh clone", async () => {
    const p = await tracked(
      [],
      [
        { id: "S-001", areas: ["src/a/"] },
        { id: "S-002", depends_on: ["S-001"] },
      ],
    );
    const before = p.ledger.stories();
    for (const d of [LAYOUT.stories, LAYOUT.epics, "cache"])
      rmSync(p.ledger.path(d), { recursive: true, force: true });
    await p.pull();
    expect(p.log).toEqual([]);
    expect(p.ledger.epics()).toMatchObject([{ id: "E-1", title: "Core" }]);
    const after = p.ledger.stories();
    expect(after.map((s) => ({ ...s, history: [], issue: undefined }))).toEqual(
      before.map((s) => ({ ...s, history: [], issue: undefined })),
    );
    await p.publish();
    expect(p.forge!.state().issues).toHaveLength(3);
  });

  it("takes a new issue a person wrote, but not a stranger's or a broken one", async () => {
    const p = await tracked([], [{ id: "S-001" }]);
    p.forge!.update((s) => {
      const add = (title: string, body: string, association?: string) =>
        s.issues.push({
          number: s.nextNumber!++,
          title,
          body,
          labels: ["mozart"],
          state: "OPEN",
          association,
        });
      add("S-002: Mine", storyIssueBody(story("S-002", { epic: "E-1" })));
      add("S-003: Injected", storyIssueBody(story("S-003", { epic: "E-1" })), "NONE");
      add("S-004: No such epic", storyIssueBody(story("S-004", { epic: "E-9" })));
      add("S-005: No criteria", "please");
      add("An idea", "please");
    });
    await p.pull();
    expect(p.ledger.storyIds()).toEqual(["S-001", "S-002"]);
    const log = p.log.join("\n");
    expect(log).toMatch(/\(S-003\) was opened by someone without write access/);
    expect(log).toMatch(/\(S-004\) was not taken into the backlog: .*epic E-9 does not exist/);
    expect(log).toMatch(/\(S-005\): it has no "### Planning" heading/);
    expect(log).toMatch(/its title has no story id/);
    // The rest of the backlog is still valid, so a sprint can still be planned or changed.
    await p.publish();
    expect(issue(p, "S-002").labels).toContain("status:draft");
  });

  it("takes a story dropped from the sprint out of its milestone", async () => {
    const p = await tracked([], [{ id: "S-001" }, { id: "S-002" }]);
    dropStories(p.ledger, ledgerTarget(p.ledger), ["S-002"]);
    await p.publish();
    expect(issue(p, "S-001").milestone).toBe("sprint-01");
    expect(issue(p, "S-002")).toMatchObject({ state: "OPEN" });
    expect(issue(p, "S-002").milestone).toBeUndefined();
  });

  it("does not undo what happened to a story while it was being published", async () => {
    const p = await tracked([], [{ id: "S-001" }]);
    p.ledger.writeStory({ ...p.ledger.readStory("S-001"), estimate: 3 });
    const publishing = p.publish(); // reads the story, then waits for gh
    await new Promise((r) => setTimeout(r, 30));
    p.ledger.writeStory({ ...p.ledger.readStory("S-001"), assignee: "engineer-1" });
    expect(await publishing).toBe(true);
    expect(p.ledger.readStory("S-001")).toMatchObject({ estimate: 3, assignee: "engineer-1" });
  });

  it("refuses an edit that breaks the backlog, and leaves the issue for the human to fix", async () => {
    const p = await tracked([], [{ id: "S-001" }, { id: "S-002" }]);
    edit(p, "S-002", (b) => b.replace("depends_on: []", "depends_on:\n  - S-099"));
    await p.pull();
    expect(p.log.join("\n")).toMatch(/edit was not taken: depends_on S-099, which does not exist/);
    expect(p.ledger.readStory("S-002").depends_on).toEqual([]);
    await p.publish();
    expect(issue(p, "S-002").body).toContain("S-099");
    edit(p, "S-002", (b) => b.replace("S-099", "S-001"));
    await p.pull();
    expect(p.ledger.readStory("S-002").depends_on).toEqual(["S-001"]);
  });

  it("cancels a story whose issue was closed, and reopens a deleted issue as a new one", async () => {
    const p = await tracked([], [{ id: "S-001" }, { id: "S-002" }]);
    p.forge!.run("issue", "close", String(issue(p, "S-001").number));
    p.forge!.update((s) => (s.issues = s.issues.filter((i) => !i.title.startsWith("S-002"))));
    await p.pull();
    expect(p.ledger.readStory("S-001").status).toBe("cancelled");
    expect(p.log.join("\n")).toMatch(/#3 \(S-002\) was deleted/);
    await p.publish();
    expect(issue(p, "S-001")).toMatchObject({ state: "CLOSED" });
    expect(issue(p, "S-001").labels).toContain("status:cancelled");
    expect(issue(p, "S-002")).toMatchObject({ number: 4, state: "OPEN" });
  });

  it("tells the engineer of a started story what changed", async () => {
    const p = await tracked([], [{ id: "S-001" }]);
    const s = p.ledger.readStory("S-001");
    p.ledger.writeStory({ ...s, status: "changes_requested", worktree: ".worktrees/S-001" });
    edit(
      p,
      "S-001",
      (b) => criterion("works", "works twice")(b).replace("risk: low", "risk: high"),
      "Another title",
    );
    await p.pull();
    const now = p.ledger.readStory("S-001");
    expect(now).toMatchObject({ title: "Another title", risk: "low", branch: s.branch });
    expect(now.notes).toMatchObject([{ kind: "change", delivered: false }]);
    expect(now.notes[0]!.text).toContain("- works twice");
    expect(p.log.join("\n")).toMatch(/has started, so its risk did not change/);
  });

  it("goes on with the last text when one read fails, and will not start when none can be made", async () => {
    const p = await tracked([eng("S-001")], [{ id: "S-001" }]);
    p.forge!.update((s) => (s.failures = [{ match: "issues\\?labels", count: 1, message: "HTTP 503" }]));
    await expect(new Engine(p.rt, p.team).run()).rejects.toThrow(/could not read the stories from GitHub/);
    expect(p.ledger.readStory("S-001").status).toBe("ready");
    p.forge!.update(
      (s) => (s.failures = [{ match: "api repos/.*/issues/\\d+$", count: 1, message: "HTTP 503" }]),
    );
    const log: string[] = [];
    expect((await new Engine(p.rt, p.team, { log: (l) => log.push(l) }).run()).status).toBe("done");
    expect(log.join("\n")).toMatch(/could not read issue #2 .*going on with the text read last/);
  });

  it("finishes a publish that failed halfway without opening an issue twice", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }, { id: "S-002" }], {
      forge: { failures: [{ match: "issue create --title S-002", count: 1, message: "HTTP 502" }] },
      project: TRACKER,
    });
    const log: string[] = [];
    const publish = () => publishBacklog(p.ledger, p.project, p.team, (l) => log.push(l));
    expect(await publish()).toBe(false);
    expect(log.join("\n")).toMatch(/Not everything is on GitHub yet/);
    expect(await publish()).toBe(true);
    expect(p.forge!.state().issues.map((i) => i.title.slice(0, 5))).toEqual(["E-1: ", "S-001", "S-002"]);
  });

  it("takes over the issues of the one-way mirror Mozart once had", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }], { forge: {}, project: TRACKER });
    const f = join(tempDir(), "body.md");
    writeFileSync(f, "Mirrored from Mozart's ledger (S-001). Changes made here are not read back.\n");
    p.forge!.run("label", "create", "mozart");
    p.forge!.run("issue", "create", "--title", "S-001: Story S-001", "--body-file", f, "--label", "mozart");
    const { number } = issue(p, "S-001");
    p.ledger.writeStory({
      ...p.ledger.readStory("S-001"),
      issue: { number, url: `https://forge.test/issues/${number}`, status: "ready" },
    });
    const log: string[] = [];
    await pullBacklog(p.ledger, p.project, p.team, (l) => log.push(l));
    expect(await publishBacklog(p.ledger, p.project, p.team, (l) => log.push(l))).toBe(true);
    expect(log).toEqual([]);
    expect(p.forge!.state().issues.map((i) => i.title)).toEqual(["S-001: Story S-001", "E-1: Core"]);
    expect(issue(p, "S-001").body).toMatch(/### Planning/);
    expect(issue(p, "S-001").body).not.toMatch(/Mirrored/);
  });

  it("moves a carried-over story to the next sprint's milestone and closes the old one", async () => {
    const p = await tracked([], [{ id: "S-001" }]);
    const sp = p.ledger.currentSprint()!;
    p.ledger.writeSprint({ ...sp, status: "started", started_at: new Date().toISOString() });
    expect(planSprint(p.ledger, p.project)).toMatchObject({ id: "sprint-02", carried_over: ["S-001"] });
    expect(await p.publish()).toBe(true);
    const st = p.forge!.state();
    expect(st.milestones!.map((m) => [m.title, m.state])).toEqual([
      ["sprint-01", "closed"],
      ["sprint-02", "open"],
    ]);
    expect(issue(p, "S-001").milestone).toBe("sprint-02");
    expect(st.milestones![1]!.description).toMatch(/Carried over from the previous sprint: S-001/);
    expect(p.ledger.events().filter((x) => x.type === "milestone.created")).toHaveLength(2);
  });

  it("keeps no milestones with tracker.milestones off", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }], {
      forge: {},
      project: { ...TRACKER, tracker: { provider: "github", milestones: false } },
    });
    expect(await publishBacklog(p.ledger, p.project, p.team, () => {})).toBe(true);
    expect(p.forge!.state().milestones ?? []).toEqual([]);
    expect(issue(p, "S-001").milestone).toBeUndefined();
  });
});

describe("planning with the GitHub issue tracker", () => {
  const w = (path: string, content: string) => ({ write: path, content });
  const yaml = (id: string, title = id) =>
    `id: ${id}\nepic: E-1\ntitle: ${title}\nacceptance_criteria: [works]\nestimate: 2\n`;
  const tm: FakeTurn = {
    when: "Role: Tech(nical)? Manager",
    steps: [
      w(".mozart/design/architecture.md", "# Architecture\n"),
      w(".mozart/backlog/epics/E-1.yaml", "id: E-1\ntitle: Core\nrisk: low\n"),
    ],
    final: RESULT_DONE(),
  };
  const sm = (files: Record<string, string>, extra: Partial<FakeTurn> = {}): FakeTurn => ({
    when: "Role: Scrum Master",
    steps: Object.entries(files).map(([id, text]) => w(`.mozart/backlog/stories/${id}.yaml`, text)),
    final: RESULT_DONE(),
    ...extra,
  });

  it("planning again from scratch closes the issues of the stories it dropped", async () => {
    const p = await fakeProject(
      {
        turns: [
          tm,
          sm({ "S-001": yaml("S-001"), "S-002": yaml("S-002") }, { once: true }),
          sm({ "S-001": yaml("S-001", "Rewritten") }),
        ],
      },
      { forge: {}, project: TRACKER },
    );
    approvedFeatures(p);
    const publish = () => publishBacklog(p.ledger, p.project, p.team, () => {});
    const first = await planProject(p.rt, p.team);
    expect(first.status, first.message).toBe("planned");
    await publish();
    expect((await planProject(p.rt, p.team, { redo: "backlog" })).status).toBe("planned");
    // Before it is published, a pull must not bring the dropped story back.
    await pullBacklog(p.ledger, p.project, p.team, () => {});
    expect(p.ledger.storyIds()).toEqual(["S-001"]);
    await publish();
    expect(p.forge!.state().issues.map((i) => [i.title, i.state, !!i.notPlanned])).toEqual([
      ["E-1: Core", "OPEN", false],
      ["S-001: Rewritten", "OPEN", false],
      ["S-002: S-002", "CLOSED", true],
    ]);
  });

  it("a sprint change starts from the edited issue and is published", async () => {
    const p = await tracked(
      [
        {
          when: "The human wants to change",
          steps: [
            w(
              ".mozart/backlog/changes/C-1/S-001.yaml",
              yaml("S-001", "Story S-001").replace("[works]", "[works offline, exports CSV]"),
            ),
          ],
          final: RESULT_DONE({ summary: "added CSV" }),
        },
      ],
      [{ id: "S-001" }],
    );
    edit(p, "S-001", criterion("works", "works offline"));
    const res = await changeSprint(
      p.rt,
      p.team,
      { request: "also export CSV", stories: ["S-001"] },
      { target: () => ledgerTarget(p.ledger), log: (l) => p.log.push(l) },
    );
    expect(res).toMatchObject({ status: "changed", amended: ["S-001"] });
    const run = p.ledger.runs().at(-1)!;
    expect(readFileSync(join(p.ledger.runDir(run.id), "prompt.md"), "utf8")).toContain("works offline");
    await p.publish();
    expect(issue(p, "S-001").body).toContain("- works offline\n- exports CSV\n");
    expect(p.log.filter((l) => l.startsWith("warning"))).toEqual([]);
  });

  it("does not plan while GitHub cannot be read", async () => {
    const p = await fakeProject(
      { turns: [tm] },
      { forge: { failures: [{ match: "issues", count: 9, message: "HTTP 503" }] }, project: TRACKER },
    );
    approvedFeatures(p);
    const res = await planProject(p.rt, p.team);
    expect(res).toMatchObject({ status: "failed" });
    expect(res.message).toMatch(/Cannot plan: could not read the stories from GitHub/);
    expect(p.ledger.runs()).toEqual([]);
  });
});

it("serve syncs on request", async () => {
  const p = await tracked([], [{ id: "S-001" }]);
  const serve = new Serve(p.rt, p.team, { engine: false });
  await serve.start();
  try {
    edit(p, "S-001", criterion("works", "works offline"));
    expect(await serve.commands["tracker-sync"]!({})).toBe("The issues and Mozart agree.");
    expect(p.ledger.readStory("S-001").acceptance_criteria).toEqual(["works offline"]);
  } finally {
    await serve.close();
  }
});

it("init sets the tracker", async () => {
  const repo = tempRepo();
  await initProject(repo, {});
  expect((await initProject(repo, { tracker: "github" })).notes.join("\n")).toMatch(
    /tracker.provider to github/,
  );
  await loadContext(repo);
  expect(existsSync(join(repo, ".mozart/backlog/.gitignore"))).toBe(true);
});
