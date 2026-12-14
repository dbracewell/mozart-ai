import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTAINER_HOME,
  claudeToken,
  defaultClaudeTokenFile,
  containerize,
  MOZART_DIR,
  prepareHome,
  removeHome,
  worktreeGitDir,
} from "../../src/harness/container.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import type { SpawnSpec } from "../../src/harness/process.ts";
import type { RunRequest } from "../../src/harness/types.ts";
import { tempDir, tempRepo } from "../helpers/tmp.ts";

const parser = {
  push: () => [],
  finalText: () => "",
  sessionId: () => undefined,
  usage: () => ({ inputTokens: 0, outputTokens: 0 }),
  reportedError: () => undefined,
};

function setup() {
  const repo = tempRepo();
  mkdirSync(join(repo, ".mozart/runs/R-000007"), { recursive: true });
  const wt = `${repo}/.worktrees/S-001`;
  execFileSync("git", ["worktree", "add", "-q", "-b", "mozart/S-001-x", wt], { cwd: repo });
  const run = join(repo, ".mozart/runs/R-000007");
  const spec: SpawnSpec = {
    command: "claude",
    args: ["-p", "--output-format", "stream-json"],
    stdin: "prompt",
    envAllowPrefixes: ["ANTHROPIC_", "CLAUDE_"],
    parser,
  };
  const req: RunRequest = {
    cwd: wt,
    prompt: "prompt",
    permissions: PROFILES.engineer,
    timeoutSec: 60,
    transcriptPath: join(run, "transcript.jsonl"),
    env: { TMPDIR: join(run, "tmp") },
  };
  return { repo, wt, run, spec, req };
}

describe("containerize", () => {
  it("runs the adapter's command in docker with the worktree, .git, run dir, ledger and Mozart mounted at their paths", () => {
    const { repo, wt, run, spec, req } = setup();
    const home = tempDir();
    const out = containerize(spec, req, {
      image: "mozart-agent:1",
      network: "bridge",
      name: "r-000007-abc",
      repo,
      home,
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-SECRET" },
      user: "501:20",
    });
    const a = out.spec.args;
    expect(out.spec.command).toBe("docker");
    expect(a.slice(0, 6)).toEqual(["run", "--rm", "-i", "--init", "--name", "mozart-r-000007-abc"]);
    expect(a).toEqual(expect.arrayContaining(["--network", "bridge", "--user", "501:20", "-w", wt]));
    const vols = a.flatMap((x, i) => (a[i - 1] === "-v" ? [x] : []));
    expect(vols).toEqual(
      expect.arrayContaining([
        `${wt}:${wt}:rw`,
        `${worktreeGitDir(wt)}:${worktreeGitDir(wt)}:rw`,
        `${repo}/.mozart:${repo}/.mozart:ro`,
        `${run}:${run}:rw`,
        `${MOZART_DIR.replace(/\/$/, "")}:${MOZART_DIR.replace(/\/$/, "")}:ro`,
        `${home}:${CONTAINER_HOME}:rw`,
      ]),
    );
    // The image, then the adapter's own command line.
    expect(a.slice(-4)).toEqual(
      ["mozart-agent:1", "claude", "-p", "--output-format", "stream-json"].slice(-4),
    );
    expect(a.at(-5)).toBe("mozart-agent:1");
    // Secrets go by name only; their values reach docker through its env.
    expect(a.join(" ")).not.toContain("SECRET");
    expect(a).toEqual(
      expect.arrayContaining([
        "-e",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "-e",
        "TMPDIR",
        "-e",
        `HOME=${CONTAINER_HOME}`,
      ]),
    );
    expect(out.req.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-SECRET");
    expect(out.spec.envAllowPrefixes).toContain("DOCKER_");
    expect(out.spec.stdin).toBe("prompt");
    expect(out.spec.onStop).toBeTypeOf("function");
  });

  it("does not pass host-only variables into the container", () => {
    const { repo, spec, req } = setup();
    const out = containerize({ ...spec, envAllowPrefixes: ["XDG_", "CLAUDE_"] }, req, {
      image: "i",
      network: "none",
      name: "n",
      repo,
      home: tempDir(),
    });
    const names = out.spec.args.flatMap((x, i) => (out.spec.args[i - 1] === "-e" ? [x] : []));
    for (const n of names) expect(n).not.toMatch(/^(PATH|SHELL|USER|XDG_|DOCKER_)/);
    // The run's scratch TMPDIR is passed; without one the container uses its own /tmp.
    expect(names).toContain("TMPDIR");
    const noTmp = containerize(
      spec,
      { ...req, env: {} },
      { image: "i", network: "none", name: "n", repo, home: tempDir() },
    );
    expect(noTmp.spec.args).toContain("TMPDIR=/tmp");
    expect(out.spec.args).not.toContain("--user");
  });

  it("finds a worktree's git directory", () => {
    const { repo, wt } = setup();
    expect(realpathSync(worktreeGitDir(wt)!)).toBe(realpathSync(`${repo}/.git`));
    expect(worktreeGitDir(repo)).toBeUndefined();
  });
});

describe("container sign-in", () => {
  it("reads the Claude token from an env var or a file", () => {
    const f = join(tempDir(), "token");
    writeFileSync(f, "sk-from-file\n");
    expect(claudeToken({ claude_token_env: "MY_TOKEN" }, { MY_TOKEN: " sk-env " })).toBe("sk-env");
    expect(claudeToken({ claude_token_env: "MY_TOKEN", claude_token_file: f }, {})).toBe("sk-from-file");
    // With no file named, Mozart's config folder (MOZART_CONFIG_DIR here, never the real one).
    const cfgDir = tempDir();
    expect(claudeToken({ claude_token_env: "MY_TOKEN" }, { MOZART_CONFIG_DIR: cfgDir })).toBeUndefined();
    writeFileSync(join(cfgDir, "claude-token"), "sk-default\n");
    expect(claudeToken({ claude_token_env: "MY_TOKEN" }, { MOZART_CONFIG_DIR: cfgDir })).toBe("sk-default");
    expect(defaultClaudeTokenFile({ MOZART_CONFIG_DIR: cfgDir })).toBe(join(cfgDir, "claude-token"));
  });

  it("gives a Codex run a home with a copy of its auth.json, and removes it", () => {
    const codexHome = tempDir();
    writeFileSync(join(codexHome, "auth.json"), '{"tokens":{}}');
    const home = prepareHome("codex", { CODEX_HOME: codexHome, MOZART_HOMES: tempDir() });
    expect(readFileSync(join(home, ".codex/auth.json"), "utf8")).toBe('{"tokens":{}}');
    removeHome(home);
    expect(existsSync(home)).toBe(false);
    const empty = prepareHome("claude-code", { MOZART_HOMES: tempDir() });
    expect(existsSync(join(empty, ".codex"))).toBe(false);
    removeHome(empty);
  });
});
