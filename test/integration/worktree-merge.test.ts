import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FakeAdapter } from "../../src/harness/fake.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import { runAgent } from "../../src/harness/run.ts";
import { finishConflictResolution, mergeStory, prepareConflictResolution } from "../../src/git/merge.ts";
import {
  commitAll,
  createStoryWorktree,
  ensureIntegrationBranch,
  removeWorktree,
  storyBranch,
  unprefixedCommits,
} from "../../src/git/worktree.ts";
import { analyzeGraph } from "../../src/scheduler/waves.ts";
import { RESULT_DONE, tempDir, tempRepo, writeScenario } from "../helpers/tmp.ts";

const INT = "mozart/integration";
const log = (repo: string, ref: string) =>
  execFileSync("git", ["log", "--format=%s", ref], { cwd: repo }).toString().trim().split("\n");

describe("worktrees", () => {
  it("names branches and creates isolated worktrees", async () => {
    const repo = tempRepo();
    await ensureIntegrationBranch(repo, INT);
    expect(storyBranch({ id: "S-14", title: "Add password reset endpoint!" })).toBe(
      "mozart/S-14-add-password-reset-endpoint",
    );
    const wt = await createStoryWorktree(repo, { id: "S-1", title: "One" }, INT);
    expect(wt.path).toBe(join(repo, ".worktrees/S-1"));
    await expect(createStoryWorktree(repo, { id: "S-1", title: "One" }, INT)).rejects.toThrow(
      /already exists/,
    );
    await removeWorktree(repo, wt, { deleteBranch: true });
    const wt2 = await createStoryWorktree(repo, { id: "S-1", title: "One" }, INT);
    expect(wt2.branch).toBe(wt.branch);
  });

  it("commitAll enforces the story prefix and drops the result file", async () => {
    const repo = tempRepo();
    await ensureIntegrationBranch(repo, INT);
    const wt = await createStoryWorktree(repo, { id: "S-2", title: "Two" }, INT);
    execFileSync("sh", ["-c", "echo x > a.txt && echo '{}' > .mozart-result.json"], { cwd: wt.path });
    expect(await commitAll(wt.path, "S-2: two")).toBe(true);
    expect(await commitAll(wt.path, "S-2: nothing")).toBe(false);
    expect(
      execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: wt.path }).toString().trim(),
    ).toBe("a.txt");
    execFileSync("sh", ["-c", "echo y > b.txt && git add b.txt && git commit -qm 'oops no prefix'"], {
      cwd: wt.path,
    });
    expect(await unprefixedCommits(repo, INT, wt.branch, "S-2")).toEqual(["oops no prefix"]);
  });
});

describe("parallel stories through the merge queue", () => {
  it("runs a wave in parallel, merges in order, resolves a conflict, then runs the dependent", async () => {
    const repo = tempRepo({ "README.md": "toy\n", "greeting.txt": "hello\n" });
    await ensureIntegrationBranch(repo, INT);
    const stories = [
      { id: "S-1", title: "Shout greeting", depends_on: [] as string[] },
      { id: "S-2", title: "Translate greeting", depends_on: [] as string[] },
      { id: "S-3", title: "Add farewell", depends_on: ["S-1", "S-2"] },
    ];
    const g = analyzeGraph(stories);
    expect(g.waves).toEqual([["S-1", "S-2"], ["S-3"]]);

    const d = tempDir();
    const adapter = (name: string, content: string, file = "greeting.txt") =>
      new FakeAdapter(
        writeScenario(
          d,
          { turns: [{ steps: [{ sleepMs: 200 }, { write: file, content }], final: RESULT_DONE() }] },
          `${name}.json`,
        ),
      );
    const engineers: Record<string, FakeAdapter> = {
      "S-1": adapter("s1", "HELLO\n"),
      "S-2": adapter("s2", "bonjour\n"),
      "S-3": adapter("s3", "goodbye\n", "farewell.txt"),
    };

    // Wave 1: both stories run at the same time, each in its own worktree.
    const wave1 = await Promise.all(
      ["S-1", "S-2"].map((id) =>
        createStoryWorktree(
          repo,
          stories.find((s) => s.id === id)!,
          INT,
        ),
      ),
    );
    const started = Date.now();
    const runs = await Promise.all(
      wave1.map((wt) =>
        runAgent(engineers[wt.story.id]!, {
          cwd: wt.path,
          prompt: wt.story.title,
          permissions: PROFILES.engineer,
          timeoutSec: 20,
        }),
      ),
    );
    expect(Date.now() - started).toBeLessThan(2 * runs[0]!.durationMs + 1000);
    expect(runs.every((r) => r.result.agentResult?.status === "done")).toBe(true);
    for (const wt of wave1) await commitAll(wt.path, `${wt.story.id}: ${wt.story.title}`);

    // Merge in order: S-1 merges, S-2 conflicts on the same line.
    const opts = { integration: INT, testCommand: "test -f greeting.txt" };
    expect(await mergeStory(repo, wave1[0]!, opts)).toMatchObject({ status: "merged" });
    expect(await mergeStory(repo, wave1[1]!, opts)).toEqual({ status: "conflict", files: ["greeting.txt"] });

    // Resolution run in a fresh worktree.
    const task = await prepareConflictResolution(repo, stories[1]!, wave1[1]!, INT);
    expect(task.files).toEqual(["greeting.txt"]);
    expect(task.prompt).toMatch(/<<<<<<< HEAD/);
    expect(await finishConflictResolution(task.worktree)).toEqual(["greeting.txt"]); // markers still there
    const resolver = adapter("resolve", "HELLO / bonjour\n");
    const fix = await runAgent(resolver, {
      cwd: task.worktree.path,
      prompt: task.prompt,
      permissions: PROFILES.engineer,
      timeoutSec: 20,
    });
    expect(fix.result.agentResult?.status).toBe("done");
    expect(await finishConflictResolution(task.worktree)).toEqual([]);
    expect(await mergeStory(repo, task.worktree, opts)).toMatchObject({ status: "merged" });

    // Wave 2 branches from integration, which now holds both dependencies.
    const wt3 = await createStoryWorktree(repo, stories[2]!, INT);
    expect(readFileSync(join(wt3.path, "greeting.txt"), "utf8")).toBe("HELLO / bonjour\n");
    await runAgent(engineers["S-3"]!, {
      cwd: wt3.path,
      prompt: "farewell",
      permissions: PROFILES.engineer,
      timeoutSec: 20,
    });
    await commitAll(wt3.path, "S-3: Add farewell");
    expect(await mergeStory(repo, wt3, opts)).toMatchObject({ status: "merged" });

    expect(log(repo, INT)).toEqual([
      "S-3: Add farewell",
      "S-2: resolve conflicts with integration",
      "S-2: Translate greeting",
      "S-1: Shout greeting",
      "initial",
    ]);
    expect(log(repo, "main")).toEqual(["initial"]);
  });

  it("blocks the merge when tests fail and leaves integration alone", async () => {
    const repo = tempRepo();
    await ensureIntegrationBranch(repo, INT);
    const before = execFileSync("git", ["rev-parse", INT], { cwd: repo }).toString();
    const wt = await createStoryWorktree(repo, { id: "S-9", title: "Broken" }, INT);
    execFileSync("sh", ["-c", "echo bad > x.txt"], { cwd: wt.path });
    await commitAll(wt.path, "S-9: broken");
    const r = await mergeStory(repo, wt, { integration: INT, testCommand: "echo failing >&2; exit 1" });
    expect(r).toEqual({ status: "tests_failed", output: "failing\n" });
    expect(execFileSync("git", ["rev-parse", INT], { cwd: repo }).toString()).toBe(before);
  });

  it("fast-forwards integration when it is checked out in the main repo", async () => {
    const repo = tempRepo();
    await ensureIntegrationBranch(repo, INT);
    execFileSync("git", ["checkout", "-q", INT], { cwd: repo });
    const wt = await createStoryWorktree(repo, { id: "S-5", title: "Five" }, INT);
    execFileSync("sh", ["-c", "echo 5 > five.txt"], { cwd: wt.path });
    await commitAll(wt.path, "S-5: five");
    expect(await mergeStory(repo, wt, { integration: INT })).toMatchObject({ status: "merged" });
    expect(readFileSync(join(repo, "five.txt"), "utf8")).toBe("5\n");
  });
});
