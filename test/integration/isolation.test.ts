import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { firstAgent, ROLE } from "../../src/config/team.ts";
import { containerize, hostUser, prepareHome, removeHome } from "../../src/harness/container.ts";
import { FAKE_HARNESS_BIN, FakeStreamParser } from "../../src/harness/fake.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import { spawnRun } from "../../src/harness/process.ts";
import { runRole } from "../../src/workflow/runner.ts";
import { fakeProject, type FakeProject } from "../helpers/project.ts";
import { RESULT_DONE, tempRepo } from "../helpers/tmp.ts";

const IMAGE = process.env.MOZART_IMAGE ?? "mozart-agent:1";

describe("docker isolation", () => {
  // The config takes only the real harnesses that work in a container.
  const isolateFake = (p: FakeProject) => (p.project.execution.harnesses = ["fake"] as never);

  it("refuses a run that should be isolated when it cannot be, instead of running it on the host", async () => {
    const p = await fakeProject(
      { turns: [{ steps: [{ write: "ran-on-host.txt", content: "x\n" }], final: RESULT_DONE() }] },
      {
        project: { execution: { isolation: "docker", image: "mozart-no-such-image:0" } },
      },
    );
    isolateFake(p);
    const wt = join(p.repo, ".worktrees/S-001");
    execFileSync("git", ["worktree", "add", "-q", "-b", "mozart/S-001-x", wt], { cwd: p.repo });
    const out = await runRole(p.rt, {
      kind: "implement",
      agent: firstAgent(p.team, ROLE.engineer),
      cwd: wt,
      prompt: "# Story S-001: x",
    });
    expect(out.result.outcome).toBe("failed");
    expect(out.record).toMatchObject({ isolation: "docker", outcome: "failed" });
    expect(out.record.reason).toMatch(
      /^docker isolation: (image mozart-no-such-image:0 not found|docker is not installed|the Docker daemon)/,
    );
    expect(existsSync(join(wt, "ran-on-host.txt"))).toBe(false);
  });

  it("keeps runs in the main repository (planning, triage) on the host", async () => {
    const p = await fakeProject(
      { turns: [{ steps: [], final: RESULT_DONE() }] },
      {
        project: { execution: { isolation: "docker", image: "mozart-no-such-image:0" } },
      },
    );
    isolateFake(p);
    const out = await runRole(p.rt, {
      kind: "backlog",
      agent: firstAgent(p.team, ROLE.sm),
      cwd: p.repo,
      prompt: "x",
    });
    expect(out.result.outcome).toBe("completed");
    expect(out.record.isolation).toBeUndefined();
  });

  it("runs on the host for harnesses not listed", async () => {
    const p = await fakeProject(
      { turns: [{ steps: [], final: RESULT_DONE() }] },
      {
        project: {
          execution: { isolation: "docker", harnesses: ["claude-code"], image: "mozart-no-such-image:0" },
        },
      },
    );
    const out = await runRole(p.rt, {
      kind: "implement",
      agent: firstAgent(p.team, ROLE.engineer),
      cwd: p.repo,
      prompt: "x",
    });
    expect(out.result.outcome).toBe("completed");
    expect(out.record.isolation).toBeUndefined();
  });
});

// Real containers: opt in with MOZART_DOCKER=1 after `mozart image build`.
describe.skipIf(process.env.MOZART_DOCKER !== "1")("docker isolation (real containers)", () => {
  function setup(steps: unknown[]) {
    const repo = tempRepo();
    const wt = `${repo}/.worktrees/S-001`;
    execFileSync("git", ["worktree", "add", "-q", "-b", "mozart/S-001-x", wt], { cwd: repo });
    const run = join(repo, ".mozart/runs/R-000001");
    mkdirSync(join(run, "tmp"), { recursive: true });
    // The scenario lives in the run directory: the fake harness writes its turn counter next to it.
    const scenario = join(run, "scenario.json");
    writeFileSync(
      scenario,
      JSON.stringify({ turns: [{ steps, final: RESULT_DONE({ summary: "in a container" }) }] }),
    );
    const home = prepareHome("fake");
    const name = `test-${process.pid}-${Date.now()}`;
    const req = {
      cwd: wt,
      prompt: "go",
      permissions: PROFILES.engineer,
      timeoutSec: 120,
      isolated: true,
      transcriptPath: join(run, "transcript.jsonl"),
      env: { TMPDIR: join(run, "tmp") },
      wrap: (s: Parameters<typeof containerize>[0], r: Parameters<typeof containerize>[1]) =>
        containerize(s, r, { image: IMAGE, network: "none", name, repo, home, user: hostUser() }),
    };
    const spec = {
      command: "node",
      args: [FAKE_HARNESS_BIN, "--scenario", scenario],
      stdin: "go",
      envAllowPrefixes: ["GIT_"],
      parser: new FakeStreamParser(),
    };
    return { repo, wt, req, spec, home, name };
  }

  it("writes and commits in the worktree from inside the container, as the host user", async () => {
    const { repo, wt, req, spec, home } = setup([
      { write: "hello.txt", content: "hi\n" },
      { commit: "S-001: hello" },
    ]);
    const res = await spawnRun(spec, req).result;
    removeHome(home);
    expect(res.outcome, res.stderr).toBe("completed");
    expect(readFileSync(join(wt, "hello.txt"), "utf8")).toBe("hi\n");
    expect(statSync(join(wt, "hello.txt")).uid).toBe(process.getuid!());
    expect(
      execFileSync("git", ["log", "-1", "--format=%s", "mozart/S-001-x"], {
        cwd: repo,
        encoding: "utf8",
      }).trim(),
    ).toBe("S-001: hello");
  }, 120_000);

  it("removes the container when the run is cancelled", async () => {
    const { req, spec, home, name } = setup([{ hang: true }]);
    const h = spawnRun(spec, req);
    await new Promise((r) => setTimeout(r, 3000));
    await h.cancel();
    removeHome(home);
    await new Promise((r) => setTimeout(r, 1500));
    const left = execFileSync(
      "docker",
      ["ps", "-a", "--filter", `name=mozart-${name}`, "--format", "{{.Names}}"],
      {
        encoding: "utf8",
      },
    );
    expect(left.trim()).toBe("");
  }, 120_000);
});
