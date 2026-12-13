import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach } from "vitest";
import type { FakeScenario } from "../../bin/mozart-fake-harness.ts";
import { StorySchema, type Story } from "../../src/ledger/schemas.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A temp directory, removed after the tests. MOZART_TEST_TMP moves them (the Docker tests need a path
 * the Docker VM shares, e.g. under $HOME with Colima: MOZART_TEST_TMP=.spike-work/tmp).
 */
export function tempDir(prefix = "mozart-test-"): string {
  const base = process.env.MOZART_TEST_TMP ? resolve(process.env.MOZART_TEST_TMP) : tmpdir();
  mkdirSync(base, { recursive: true });
  const d = mkdtempSync(join(base, prefix));
  dirs.push(d);
  return d;
}

export function writeScenario(dir: string, scenario: FakeScenario, name = "scenario.json"): string {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(scenario));
  return p;
}

/** A git repo with one commit on `main` and a local identity. */
export function tempRepo(files: Record<string, string> = { "README.md": "toy\n" }): string {
  const d = tempDir("mozart-repo-");
  const g = (...args: string[]) => execFileSync("git", args, { cwd: d, stdio: "pipe" }).toString();
  g("init", "-q", "-b", "main");
  g("config", "user.email", "test@example.invalid");
  g("config", "user.name", "Mozart Test");
  g("config", "commit.gpgsign", "false");
  for (const [p, c] of Object.entries(files)) {
    execFileSync("mkdir", ["-p", join(d, p, "..")]);
    writeFileSync(join(d, p), c);
  }
  g("add", "-A");
  g("commit", "-q", "-m", "initial");
  return d;
}

export const RESULT_DONE = (extra: Record<string, unknown> = {}) =>
  "Done.\n\n```json\n" + JSON.stringify({ status: "done", summary: "did it", ...extra }) + "\n```";

/** A valid story with defaults, for ledger and engine tests. */
export function story(id: string, extra: Partial<Story> = {}): Story {
  return StorySchema.parse({
    id,
    title: `Story ${id}`,
    acceptance_criteria: ["works"],
    estimate: 2,
    ...extra,
  });
}
