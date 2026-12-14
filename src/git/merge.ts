// Local merge queue (docs/04-workflow.md "Phase 5 - Merge", docs/06 "Conflict handling").
// Each verified story is rebased onto the integration branch, tested, then fast-forwarded in.
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { currentSha, git, GitError, gitTry } from "./git.ts";
import { createStoryWorktree, removeWorktree, type StoryRef, type StoryWorktree } from "./worktree.ts";

export type MergeOutcome =
  | { status: "merged"; sha: string }
  | { status: "conflict"; files: string[] }
  | { status: "tests_failed"; output: string };

export interface MergeOptions {
  integration: string;
  /** Run in the rebased worktree before merging; non-zero exit blocks the merge. */
  testCommand?: string;
  testTimeoutSec?: number;
}

export interface CommandResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

export function runShell(cwd: string, command: string, timeoutSec = 600): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const add = (d: Buffer) => {
      if (output.length < 200_000) output += d.toString();
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    let timedOut = false;
    const t = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        // gone
      }
    }, timeoutSec * 1000);
    child.on("close", (code) => {
      clearTimeout(t);
      resolve({ code, output, timedOut });
    });
  });
}

export async function conflictedFiles(cwd: string): Promise<string[]> {
  const out = await git(cwd, ["diff", "--name-only", "--diff-filter=U"]);
  return out.split("\n").filter(Boolean).sort();
}

async function checkedOutBranch(repo: string): Promise<string | undefined> {
  const r = await gitTry(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  return r.ok ? r.stdout.trim() : undefined;
}

/** Fast-forwards `target` to `source`, whether or not `target` is checked out in `repo`. */
export async function fastForward(repo: string, target: string, source: string): Promise<void> {
  if ((await checkedOutBranch(repo)) === target) await git(repo, ["merge", "--ff-only", "-q", source]);
  else await git(repo, ["fetch", "-q", ".", `${source}:${target}`]); // refuses non-fast-forward updates
}

/**
 * Rebase the story onto integration (skipped if it already contains integration, e.g. after a
 * conflict-resolution merge), run tests, fast-forward integration. Leaves the worktree clean on failure.
 */
export async function mergeStory(repo: string, wt: StoryWorktree, opts: MergeOptions): Promise<MergeOutcome> {
  const r = await rebaseAndTest(wt, opts);
  if (r.status !== "ok") return r;
  await fastForward(repo, opts.integration, wt.branch);
  return { status: "merged", sha: await currentSha(repo, opts.integration) };
}

/** The first half of a merge: the story rebased onto integration, with the tests passing there. */
export async function rebaseAndTest(
  wt: StoryWorktree,
  opts: MergeOptions,
): Promise<{ status: "ok"; sha: string } | Exclude<MergeOutcome, { status: "merged" }>> {
  const contains = await gitTry(wt.path, ["merge-base", "--is-ancestor", opts.integration, "HEAD"]);
  if (!contains.ok) {
    const rebase = await gitTry(wt.path, ["rebase", "-q", opts.integration]);
    if (!rebase.ok) {
      const files = await conflictedFiles(wt.path);
      await gitTry(wt.path, ["rebase", "--abort"]);
      return { status: "conflict", files };
    }
  }
  if (opts.testCommand) {
    const t = await runShell(wt.path, opts.testCommand, opts.testTimeoutSec);
    if (t.code !== 0)
      return { status: "tests_failed", output: t.timedOut ? `timed out\n${t.output}` : t.output };
  }
  return { status: "ok", sha: await currentSha(wt.path) };
}

export interface ConflictTask {
  worktree: StoryWorktree;
  files: string[];
  prompt: string;
}

/**
 * Creates a fresh worktree on the story branch with integration merged in and the conflicts left in
 * place, plus the prompt for the engineer run that resolves them.
 */
export async function prepareConflictResolution(
  repo: string,
  story: StoryRef & { acceptance_criteria?: string[] },
  stale: StoryWorktree,
  integration: string,
): Promise<ConflictTask> {
  await removeWorktree(repo, stale);
  const wt = await createStoryWorktree(repo, story, integration, { suffix: "-conflict" });
  const m = await gitTry(wt.path, ["merge", "--no-commit", "--no-ff", integration]);
  const files = m.ok ? [] : await conflictedFiles(wt.path);
  const diffs: string[] = [];
  for (const f of files) diffs.push(`--- ${f} ---\n${await readFile(join(wt.path, f), "utf8")}`);
  const prompt = [
    `Story ${story.id}: ${story.title}`,
    story.acceptance_criteria?.length
      ? `Acceptance criteria:\n- ${story.acceptance_criteria.join("\n- ")}`
      : "",
    `This branch conflicts with ${integration}, which has new work merged from other stories.`,
    `A merge is in progress. Resolve the conflict markers in: ${files.join(", ")}.`,
    "Keep the intent of both sides: this story's change and the work already on the integration branch.",
    "Do not commit; Mozart commits the resolution. Run the tests if there are any.",
    `Current contents with markers:\n\n${diffs.join("\n\n")}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  return { worktree: wt, files, prompt };
}

/** Staged files that still contain conflict markers. */
export async function filesWithMarkers(cwd: string): Promise<string[]> {
  try {
    const out = await git(cwd, ["grep", "--cached", "-l", "-E", "-e", "^(<<<<<<<|>>>>>>>)( |$)"]);
    return out.split("\n").filter(Boolean);
  } catch (e) {
    if (e instanceof GitError && e.code === 1) return []; // exit 1 = no match
    throw e;
  }
}

/** Checks no markers remain, then commits the merge. Returns the files that still have markers. */
export async function finishConflictResolution(wt: StoryWorktree): Promise<string[]> {
  await git(wt.path, ["add", "-A"]);
  const remaining = await filesWithMarkers(wt.path);
  if (remaining.length) return remaining;
  await git(wt.path, [
    "commit",
    "-q",
    "--no-verify",
    "-m",
    `${wt.story.id}: resolve conflicts with integration`,
  ]);
  return [];
}
