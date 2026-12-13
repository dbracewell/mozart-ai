// Named permission profiles (examples/team.default.yaml) and after-the-fact write enforcement.
import { rmSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { changedPaths, git, gitTry } from "../git/git.ts";
import type { PermissionProfile } from "./types.ts";

export const PROFILES = {
  planner: {
    name: "planner",
    base: "planner",
    writePaths: [
      ".mozart/product/**",
      ".mozart/design/**",
      ".mozart/backlog/**",
      ".mozart/reports/**",
      ".mozart/memory/project-brief.md",
    ],
    shell: "read_only",
  },
  engineer: {
    name: "engineer",
    base: "engineer",
    writePaths: ["**"],
    denyPaths: [".mozart/**"],
    shell: "build_test",
  },
  reviewer: {
    name: "reviewer",
    base: "reviewer",
    writePaths: ["test/**", "tests/**", "**/*.test.*", "**/*_test.*", "**/test_*.py", "spec/**"],
    denyPaths: [".mozart/**"],
    shell: "build_test",
  },
  /** A reviewer that changes nothing (security). Mozart runs it in its own detached worktree. */
  auditor: { name: "auditor", base: "auditor", writePaths: [], shell: "build_test" },
  /** Documentation (the Tech Writer): docs and Markdown anywhere outside the ledger. */
  writer: {
    name: "writer",
    base: "engineer",
    writePaths: ["docs/**", "**/*.md", "**/*.mdx", "README*", "CHANGELOG*", "LICENSE*"],
    denyPaths: [".mozart/**"],
    shell: "build_test",
  },
  /** CI, build and container files (DevOps). */
  devops: {
    name: "devops",
    base: "engineer",
    writePaths: [
      ".github/**",
      ".gitlab-ci.yml",
      ".gitea/**",
      "**/Dockerfile*",
      "**/.dockerignore",
      "**/docker-compose*.y*ml",
      "**/compose*.y*ml",
      "scripts/**",
      "Makefile",
      "package.json",
      "package-lock.json",
      "**/*.md",
    ],
    denyPaths: [".mozart/**"],
    shell: "build_test",
  },
} satisfies Record<string, PermissionProfile>;

/** A built-in profile by name. */
export function builtinProfile(name: string): PermissionProfile | undefined {
  return Object.hasOwn(PROFILES, name) ? (PROFILES as Record<string, PermissionProfile>)[name] : undefined;
}

/** Can agents with this profile implement a story (write code outside the ledger)? */
export function canImplement(p: PermissionProfile): boolean {
  return p.base === "engineer" && p.writePaths.length > 0;
}

// path.matchesGlob never lets `*` or `**` match a segment that starts with a dot, so `**` would
// not cover `.gitignore`. Mark leading dots in both the path and the glob so they match like any
// other character, while an explicit `.mozart/**` still matches only `.mozart/`.
const DOT = "\u2063";
const undot = (s: string) => s.replace(/(^|\/)\./g, `$1${DOT}`);

/** Glob match where wildcards also match dot-files and dot-directories. */
export function globMatch(path: string, glob: string): boolean {
  return matchesGlob(undot(path), undot(glob));
}

/** Files Mozart itself may leave in a worktree regardless of profile. */
const ALWAYS_ALLOWED = [".mozart-result.json"];

export function isAllowedWrite(profile: PermissionProfile, path: string): boolean {
  if (ALWAYS_ALLOWED.includes(path)) return true;
  if (profile.denyPaths?.some((g) => globMatch(path, g))) return false;
  return profile.writePaths.some((g) => globMatch(path, g));
}

/**
 * Paths changed in the worktree (vs. `base`, committed or not) that the profile does not allow.
 * Used for harnesses that cannot restrict writes precisely (docs/05, "Permission profiles").
 */
export async function writeViolations(
  cwd: string,
  profile: PermissionProfile,
  base = "HEAD",
): Promise<string[]> {
  const paths = await changedPaths(cwd, base);
  return paths.filter((p) => !isAllowedWrite(profile, p));
}

/**
 * Restores `paths` to their content at `base` (deleting those that did not exist there). If the
 * run committed them, the restore is committed too, so the worktree is clean afterwards.
 */
export async function revertPaths(cwd: string, base: string, paths: string[]): Promise<void> {
  await restorePaths(cwd, base, paths);
  const head = await gitTry(cwd, ["rev-parse", "HEAD"]);
  const staged = await gitTry(cwd, ["diff", "--cached", "--quiet"]);
  if (head.ok && head.stdout.trim() !== base && !staged.ok)
    await git(cwd, [
      "commit",
      "-q",
      "--no-verify",
      "-m",
      `Mozart: revert writes outside the allowed paths (${paths.join(", ")})`,
    ]);
}

async function restorePaths(cwd: string, base: string, paths: string[]): Promise<void> {
  for (const p of paths) {
    const existed = await gitTry(cwd, ["cat-file", "-e", `${base}:${p}`]);
    if (existed.ok) await git(cwd, ["checkout", base, "--", p]);
    else {
      await gitTry(cwd, ["rm", "-q", "--cached", "--ignore-unmatch", "--", p]);
      rmSync(join(cwd, p), { force: true });
    }
  }
}

/** Writes a run made, compared with a snapshot taken before it. */
export interface WriteSnapshot {
  base: string;
  before: Set<string>;
}

export async function takeWriteSnapshot(cwd: string): Promise<WriteSnapshot | undefined> {
  const head = await gitTry(cwd, ["rev-parse", "HEAD"]);
  if (!head.ok) return undefined; // not a git repo (or no commits): nothing to enforce against
  const base = head.stdout.trim();
  return { base, before: new Set(await changedPaths(cwd, base)) };
}

/** Paths changed since the snapshot that the profile does not allow (minus Mozart's own files). */
export async function newViolations(
  cwd: string,
  profile: PermissionProfile,
  snap: WriteSnapshot,
  ignore: string[] = [],
): Promise<string[]> {
  const now = await changedPaths(cwd, snap.base);
  return now.filter(
    (p) => !snap.before.has(p) && !isAllowedWrite(profile, p) && !ignore.some((g) => globMatch(p, g)),
  );
}
