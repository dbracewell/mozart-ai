// A fake forge for a test repo: a bare repository as `origin`, the state file, and a `gh` wrapper
// script that runs bin/mozart-fake-forge.ts (point git.cli at `cli`).
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FakeForgeState } from "../../bin/mozart-fake-forge.ts";
import { tempDir } from "./tmp.ts";

export const FORGE_BIN = fileURLToPath(new URL("../../bin/mozart-fake-forge.ts", import.meta.url));

export interface FakeForge {
  dir: string;
  bare: string;
  statePath: string;
  /** The wrapper script for one personality (gh by default). */
  cli: string;
  cliFor(personality: "gh" | "glab" | "tea"): string;
  state(): FakeForgeState;
  update(fn: (s: FakeForgeState) => void): void;
  /** Runs the fake CLI as the test (e.g. to approve a review). */
  run(...argv: string[]): string;
  /** git in the bare remote. */
  git(...args: string[]): string;
}

export function fakeForge(
  repo: string,
  opts: Partial<FakeForgeState> = {},
  personality: "gh" | "glab" | "tea" = "gh",
): FakeForge {
  const dir = tempDir("mozart-forge-");
  const bare = join(dir, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["remote", "add", "origin", bare], { cwd: repo });
  execFileSync("git", ["push", "-q", "origin", "main"], { cwd: repo });
  const statePath = join(dir, "state.json");
  const state: FakeForgeState = {
    remote: bare,
    repo: "test/repo",
    defaultBranch: "main",
    prs: [],
    issues: [],
    ...opts,
  };
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  const cliFor = (p: string) => {
    const path = join(dir, p);
    writeFileSync(
      path,
      `#!/bin/sh\nMOZART_FAKE_FORGE_STATE='${statePath}' exec '${process.execPath}' --no-warnings '${FORGE_BIN}' ${p} "$@"\n`,
    );
    chmodSync(path, 0o755);
    return path;
  };
  const cli = cliFor(personality);
  const read = () => JSON.parse(readFileSync(statePath, "utf8")) as FakeForgeState;
  return {
    dir,
    bare,
    statePath,
    cli,
    cliFor,
    state: read,
    update(fn) {
      const s = read();
      fn(s);
      writeFileSync(statePath, JSON.stringify(s, null, 2));
    },
    run: (...argv) => execFileSync(cli, argv, { stdio: "pipe" }).toString(),
    git: (...args) =>
      execFileSync("git", ["--git-dir", bare, ...args], { stdio: "pipe" })
        .toString()
        .trim(),
  };
}
