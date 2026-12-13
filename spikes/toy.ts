// Shared helpers for the Phase 0 spikes: a tiny Node project with `node --test` tests.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** Results and transcripts (gitignored). */
export const SPIKE_ROOT = join(import.meta.dirname, "../.spike-work");
/** Toy repos live outside this repo so harnesses do not pick up Mozart's own CLAUDE.md. */
export const REPO_ROOT = join(realpathSync(tmpdir()), "mozart-spike");

export function createToyRepo(dir: string, files: Record<string, string>): string {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const all: Record<string, string> = {
    "package.json":
      JSON.stringify({ name: "toy", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
    ".gitignore": ".worktrees/\n",
    ...files,
  };
  for (const [p, c] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "pipe" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "spike@example.invalid");
  g("config", "user.name", "Mozart Spike");
  g("config", "commit.gpgsign", "false");
  g("add", "-A");
  g("commit", "-q", "-m", "initial");
  return dir;
}

export function arg(name: string, fallback: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : fallback;
}

export const fmtCost = (c: number | undefined): string => (c === undefined ? "n/a" : `$${c.toFixed(3)}`);
