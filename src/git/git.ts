// Thin wrapper over the git CLI.
import { execFile } from "node:child_process";

export class GitError extends Error {
  readonly args: string[];
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  constructor(args: string[], code: number | null, stdout: string, stderr: string) {
    super(`git ${args.join(" ")} failed (${code}): ${stderr.trim() || stdout.trim()}`);
    this.args = args;
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const code = typeof err.code === "number" ? err.code : null;
        reject(new GitError(args, code, stdout, stderr));
      } else resolve(stdout);
    });
  });
}

/** Like git(), but returns the exit status instead of throwing on a non-zero exit. */
export async function gitTry(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    return { ok: true, stdout: await git(cwd, args), stderr: "" };
  } catch (e) {
    if (e instanceof GitError) return { ok: false, stdout: e.stdout, stderr: e.stderr };
    throw e;
  }
}

/** Paths that differ from `base`: committed, staged, unstaged and untracked. Relative to the repo root. */
export async function changedPaths(cwd: string, base = "HEAD"): Promise<string[]> {
  // --no-renames: a rename shows as its delete and its add, so moving a protected file out is caught.
  const committedAndTracked = await git(cwd, ["diff", "--name-only", "--no-renames", base]);
  const untracked = await git(cwd, ["ls-files", "--others", "--exclude-standard"]);
  const all = `${committedAndTracked}\n${untracked}`
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(all)].sort();
}

export async function currentSha(cwd: string, ref = "HEAD"): Promise<string> {
  return (await git(cwd, ["rev-parse", ref])).trim();
}
