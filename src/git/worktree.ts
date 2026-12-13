// Story worktree lifecycle (docs/06-git-providers.md, "Local workflow").
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { git, gitTry } from "./git.ts";

export const WORKTREES_DIR = ".worktrees";

export interface StoryRef {
  id: string;
  title: string;
}

export interface StoryWorktree {
  story: StoryRef;
  path: string;
  branch: string;
}

export function slugify(title: string, max = 40): string {
  const s = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return s.slice(0, max).replace(/-+$/, "") || "story";
}

export function storyBranch(story: StoryRef, prefix = "mozart/"): string {
  return `${prefix}${story.id}-${slugify(story.title)}`;
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await gitTry(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).ok;
}

/** Creates the integration branch from `from` if it does not exist. */
export async function ensureIntegrationBranch(
  repo: string,
  integration: string,
  from = "main",
): Promise<void> {
  if (!(await branchExists(repo, integration))) await git(repo, ["branch", integration, from]);
}

/** Adds `.worktrees/<id>` on a new story branch from `base` (or reuses an existing branch). */
export async function createStoryWorktree(
  repo: string,
  story: StoryRef,
  base: string,
  opts: { suffix?: string; prefix?: string } = {},
): Promise<StoryWorktree> {
  const branch = storyBranch(story, opts.prefix);
  const path = join(repo, WORKTREES_DIR, story.id + (opts.suffix ?? ""));
  if (existsSync(path)) throw new Error(`worktree path already exists: ${path}`);
  if (await branchExists(repo, branch)) await git(repo, ["worktree", "add", "-q", path, branch]);
  else await git(repo, ["worktree", "add", "-q", "-b", branch, path, base]);
  return { story, path, branch };
}

export async function removeWorktree(
  repo: string,
  wt: StoryWorktree,
  opts: { deleteBranch?: boolean } = {},
): Promise<void> {
  const r = await gitTry(repo, ["worktree", "remove", "--force", wt.path]);
  if (!r.ok && existsSync(wt.path)) rmSync(wt.path, { recursive: true, force: true });
  await git(repo, ["worktree", "prune"]);
  if (opts.deleteBranch) await gitTry(repo, ["branch", "-D", wt.branch]);
}

export async function diffStat(repo: string, base: string, branch: string): Promise<string> {
  return git(repo, ["diff", "--stat", `${base}...${branch}`]);
}

export async function isDirty(cwd: string): Promise<boolean> {
  return (await git(cwd, ["status", "--porcelain"])).trim().length > 0;
}

/**
 * Commits whatever the agent left uncommitted, with the story id prefix Mozart enforces.
 * The result file is Mozart's, not the story's, so it is removed first.
 */
export async function commitAll(
  cwd: string,
  message: string,
  removeFiles: string[] = [".mozart-result.json"],
): Promise<boolean> {
  for (const f of removeFiles) rmSync(join(cwd, f), { force: true });
  if (!(await isDirty(cwd))) return false;
  await git(cwd, ["add", "-A"]);
  await git(cwd, ["commit", "-q", "--no-verify", "-m", message]);
  return true;
}

/** Commit subjects on `branch` since `base` that lack the `<id>:` prefix. */
export async function unprefixedCommits(
  repo: string,
  base: string,
  branch: string,
  storyId: string,
): Promise<string[]> {
  const log = await git(repo, ["log", "--format=%s", `${base}..${branch}`]);
  return log
    .split("\n")
    .filter(Boolean)
    .filter((s) => !s.startsWith(`${storyId}:`) && !s.startsWith("Merge "));
}
