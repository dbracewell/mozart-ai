import { describe, expect, it } from "vitest";
import { GitHubProvider, parseGhPr, versionWarning, GH_TESTED } from "../../src/git/providers/github.ts";
import { ForgeError, isTransientForgeError, redact, type Exec } from "../../src/git/providers/types.ts";

/** An Exec that records calls and answers from a table keyed by the first argv words. */
function recorder(answers: Record<string, string | { code: number; stdout?: string; stderr?: string }>) {
  const calls: string[][] = [];
  const exec: Exec = async (bin, argv) => {
    calls.push([bin, ...argv]);
    const key = Object.keys(answers)
      .sort((a, b) => b.length - a.length)
      .find((k) => argv.join(" ").startsWith(k));
    const a = key === undefined ? "" : answers[key]!;
    return typeof a === "string" ? { code: 0, stdout: a, stderr: "" } : { stdout: "", stderr: "", ...a };
  };
  return { exec, calls };
}

const pr = (extra: Record<string, unknown> = {}) => ({
  number: 7,
  url: "https://github.com/o/r/pull/7",
  state: "OPEN",
  mergeable: "MERGEABLE",
  reviewDecision: "",
  headRefName: "mozart/S-001-x",
  baseRefName: "mozart/integration",
  headRefOid: "abc",
  isDraft: false,
  statusCheckRollup: [],
  ...extra,
});

describe("GitHub provider", () => {
  it("maps check runs and status contexts to a rollup", () => {
    const cr = parseGhPr(
      pr({
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            name: "test",
            workflowName: "CI",
            status: "COMPLETED",
            conclusion: "SUCCESS",
          },
          { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: "" },
          { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS", targetUrl: "https://x" },
          { __typename: "CheckRun", name: "docs", status: "COMPLETED", conclusion: "SKIPPED" },
        ],
      }),
    );
    expect(cr.checks.map((c) => `${c.name}:${c.state}`)).toEqual([
      "CI / test:success",
      "lint:pending",
      "ci/legacy:success",
      "docs:skipped",
    ]);
    expect(cr.rollup).toBe("pending");
    const failed = parseGhPr(
      pr({
        statusCheckRollup: [
          { name: "t", status: "COMPLETED", conclusion: "TIMED_OUT" },
          { name: "u", status: "QUEUED" },
        ],
      }),
    );
    expect(failed.rollup).toBe("failure");
    expect(parseGhPr(pr()).rollup).toBe("none");
    expect(
      parseGhPr(pr({ state: "MERGED", reviewDecision: "APPROVED", mergeable: "UNKNOWN" })),
    ).toMatchObject({
      state: "merged",
      review: "approved",
      mergeable: "unknown",
    });
    expect(parseGhPr(pr({ reviewDecision: "CHANGES_REQUESTED", mergeable: "CONFLICTING" }))).toMatchObject({
      review: "changes_requested",
      mergeable: "no",
    });
  });

  it("passes titles and bodies as argv and body files, never through a shell", async () => {
    const { exec, calls } = recorder({
      "pr create": "https://github.com/o/r/pull/7\n",
      "pr view 7": JSON.stringify(pr()),
    });
    const gh = new GitHubProvider("/repo", exec);
    const cr = await gh.openChangeRequest({
      head: "mozart/S-001-x",
      base: "mozart/integration",
      title: 'S-001: "quotes" $(rm -rf /) `x`',
      bodyFile: "/tmp/body.md",
      draft: true,
    });
    expect(cr.number).toBe(7);
    expect(calls[0]).toEqual([
      "gh",
      "pr",
      "create",
      "--base",
      "mozart/integration",
      "--head",
      "mozart/S-001-x",
      "--title",
      'S-001: "quotes" $(rm -rf /) `x`',
      "--body-file",
      "/tmp/body.md",
      "--draft",
    ]);
    await gh.merge(7, "squash");
    expect(calls.at(-1)).toEqual(["gh", "pr", "merge", "7", "--squash"]);
  });

  it("fetches the failed runs' logs once per run, capped", async () => {
    const { exec, calls } = recorder({ "run view 55 --log-failed": "x".repeat(5000) });
    const gh = new GitHubProvider("/repo", exec);
    const cr = parseGhPr(
      pr({
        statusCheckRollup: [
          {
            name: "a",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://github.com/o/r/actions/runs/55/job/1",
          },
          {
            name: "b",
            status: "COMPLETED",
            conclusion: "FAILURE",
            detailsUrl: "https://github.com/o/r/actions/runs/55/job/2",
          },
          { context: "external", state: "ERROR", targetUrl: "https://ci.example/9" },
        ],
      }),
    );
    const log = await gh.failedCheckLog(cr, 1000);
    expect(calls.filter((c) => c[1] === "run")).toHaveLength(1);
    expect(log.length).toBeLessThanOrEqual(1003);
    expect(log).toContain("external: failed (https://ci.example/9)");
  });

  it("probes without recording the account, and warns outside the tested versions", async () => {
    const ok = recorder({
      "--version": "gh version 2.106.1 (2026-12-03)\n",
      "auth status": "Logged in to github.com account someone\n",
      "repo view": JSON.stringify({ nameWithOwner: "o/r", defaultBranchRef: { name: "main" } }),
    });
    const p = await new GitHubProvider("/repo", ok.exec).probe();
    expect(p).toMatchObject({
      installed: true,
      authenticated: true,
      repo: "o/r",
      defaultBranch: "main",
      problems: [],
      warnings: [],
    });
    expect(JSON.stringify(p)).not.toContain("someone");

    const missing = recorder({ "--version": { code: 127, stderr: "gh: not found" } });
    expect((await new GitHubProvider("/repo", missing.exec).probe()).problems[0]).toMatch(/not installed/);
    const out = recorder({ "--version": "gh version 2.106.1\n", "auth status": { code: 1 } });
    expect((await new GitHubProvider("/repo", out.exec).probe()).problems[0]).toMatch(/gh auth login/);

    expect(versionWarning("2.106.1", GH_TESTED, "gh")).toBeUndefined();
    expect(versionWarning("1.9.0", GH_TESTED, "gh")).toMatch(/outside the tested range/);
    expect(versionWarning("3.0.0", GH_TESTED, "gh")).toMatch(/outside/);
  });

  it("redacts token-shaped strings", () => {
    expect(redact("auth failed for ghp_abcdefghijklmnopqrstuvwxyz0123")).toBe("auth failed for [REDACTED]");
    expect(redact("token: s3cr3tvalue99")).toBe("token: [REDACTED]");
    expect(redact("glpat-abcdefghijklmnop1234")).toBe("[REDACTED]");
  });
});

describe("GitLab provider", () => {
  const mr = (extra: Record<string, unknown> = {}) => ({
    iid: 5,
    web_url: "https://gitlab.example/g/p/-/merge_requests/5",
    state: "opened",
    source_branch: "mozart/S-001-x",
    target_branch: "mozart/integration",
    sha: "abc",
    merge_status: "can_be_merged",
    detailed_merge_status: "mergeable",
    head_pipeline: { id: 77, status: "running", web_url: "https://gitlab.example/g/p/-/pipelines/77" },
    ...extra,
  });

  it("maps merge requests, pipelines and approvals", async () => {
    const { parseGlMr } = await import("../../src/git/providers/gitlab.ts");
    expect(parseGlMr(mr())).toMatchObject({
      number: 5,
      state: "open",
      mergeable: "yes",
      rollup: "pending",
      review: "none",
    });
    expect(parseGlMr(mr({ head_pipeline: { id: 77, status: "failed" } })).rollup).toBe("failure");
    expect(parseGlMr(mr({ head_pipeline: null })).rollup).toBe("none");
    expect(parseGlMr(mr({ detailed_merge_status: "conflict" })).mergeable).toBe("no");
    expect(parseGlMr(mr({ detailed_merge_status: "checking" })).mergeable).toBe("unknown");
    expect(parseGlMr(mr({ state: "merged" }), { approved: true, approvals_left: 0 })).toMatchObject({
      state: "merged",
      review: "approved",
    });
    expect(parseGlMr(mr(), { approved: false, approvals_left: 1 }).review).toBe("required");
    expect(parseGlMr(mr({ detailed_merge_status: "requested_changes" })).review).toBe("changes_requested");
  });

  it("maps merge methods to glab flags", async () => {
    const { GitLabProvider } = await import("../../src/git/providers/gitlab.ts");
    const { exec, calls } = recorder({});
    const gl = new GitLabProvider("/repo", exec);
    await gl.merge(5, "squash");
    await gl.merge(5, "rebase");
    await gl.merge(5, "merge");
    expect(calls).toEqual([
      ["glab", "mr", "merge", "5", "--yes", "--squash"],
      ["glab", "mr", "merge", "5", "--yes", "--rebase"],
      ["glab", "mr", "merge", "5", "--yes"],
    ]);
  });
});

describe("Gitea provider", () => {
  it("maps pull requests, commit statuses and reviews", async () => {
    const { parseGtPr } = await import("../../src/git/providers/gitea.ts");
    const pr = {
      number: 3,
      html_url: "https://gitea.example/o/r/pulls/3",
      state: "open",
      merged: false,
      mergeable: true,
      head: { ref: "mozart/S-001-x", sha: "abc" },
      base: { ref: "mozart/integration" },
    };
    expect(
      parseGtPr(pr, { statuses: [{ context: "ci/test", status: "pending" }] }, [
        { state: "REQUEST_CHANGES" },
        { state: "APPROVED" },
      ]),
    ).toMatchObject({ state: "open", mergeable: "yes", rollup: "pending", review: "approved" });
    expect(
      parseGtPr({ ...pr, mergeable: null }, { statuses: [{ context: "a", status: "error" }] }),
    ).toMatchObject({
      mergeable: "unknown",
      rollup: "failure",
    });
    expect(parseGtPr({ ...pr, mergeable: false })).toMatchObject({ mergeable: "no", draft: false });
    // Gitea reports every draft as not mergeable: that is not a conflict.
    for (const d of [{ draft: true }, { title: "WIP: S-001" }, { title: "[WIP] S-001" }])
      expect(parseGtPr({ ...pr, ...d, mergeable: false })).toMatchObject({
        mergeable: "unknown",
        draft: true,
      });
    expect(parseGtPr({ ...pr, state: "closed", merged: true }).state).toBe("merged");
    expect(parseGtPr(pr, {}, [{ state: "APPROVED", dismissed: true }]).review).toBe("none");
  });

  it("finds owner/name in remote URLs", async () => {
    const { repoFromUrl } = await import("../../src/git/providers/gitea.ts");
    expect(repoFromUrl("https://gitea.example/owner/name.git")).toBe("owner/name");
    expect(repoFromUrl("git@gitea.example:owner/name.git")).toBe("owner/name");
    expect(repoFromUrl("ssh://git@gitea.example:2222/owner/name.git")).toBe("owner/name");
    expect(repoFromUrl("/tmp/x/remote.git")).toBe("local/remote");
  });

  it("sends JSON bodies through a file with tea api", async () => {
    const { GiteaProvider } = await import("../../src/git/providers/gitea.ts");
    const bodies: string[] = [];
    const calls: string[][] = [];
    const exec: Exec = async (bin, argv) => {
      calls.push([bin, ...argv]);
      const d = argv.indexOf("-d");
      if (d >= 0) bodies.push((await import("node:fs")).readFileSync(argv[d + 1]!.slice(1), "utf8"));
      return { code: 0, stdout: "", stderr: "" };
    };
    const { tempRepo } = await import("../helpers/tmp.ts");
    const { execFileSync } = await import("node:child_process");
    const repo = tempRepo();
    execFileSync("git", ["remote", "add", "origin", "https://gitea.example/o/r.git"], { cwd: repo });
    await new GiteaProvider(repo, exec).merge(3, "squash");
    expect(calls[0]!.slice(0, 4)).toEqual(["tea", "api", "-X", "POST"]);
    expect(calls[0]!.at(-1)).toBe("repos/o/r/pulls/3/merge");
    expect(JSON.parse(bodies[0]!)).toEqual({ Do: "squash" });
  });
});

describe("ciFailedComment", () => {
  it("names the failing checks and who fixes them", async () => {
    const { ciFailedComment } = await import("../../src/workflow/cloud-merge.ts");
    const checks = [
      { name: "test", state: "failure", url: "https://ci/1" },
      { name: "lint", state: "failure" },
      { name: "build", state: "success" },
    ];
    const story = { id: "S-001", title: "Login" };
    const fixing = ciFailedComment({ story, checks, failures: 1, maxFailures: 3, escalated: false });
    expect(fixing).toContain("failure 1 of at most 3");
    expect(fixing).toContain("- [test](https://ci/1)\n- lint\n\n");
    expect(fixing).not.toContain("build");
    expect(fixing).toContain("sent the failing log back to the engineer");
    const human = ciFailedComment({ story, checks: [], failures: 3, maxFailures: 3, escalated: true });
    expect(human).toContain("(the forge named no failing check)");
    expect(human).toContain("**Needs a human.**");
  });
});

describe("focusLog", () => {
  it("keeps the failing test and its error from a gh --log-failed log, not the passing tests", async () => {
    const { focusLog } = await import("../../src/workflow/cloud-merge.ts");
    const { readFileSync } = await import("node:fs");
    const log = readFileSync(new URL("../fixtures/ci/gh-log-failed.txt", import.meta.url), "utf8");
    const out = focusLog(log, 4000);
    expect(out.startsWith("Failed step: test / Run npm test\n")).toBe(true);
    expect(out).toContain("✖ CI canary");
    expect(out).toContain("AssertionError [ERR_ASSERTION]: CI canary");
    expect(out).toContain("##[error]Process completed with exit code 1.");
    expect(out).not.toMatch(/\d{4}-\d\d-\d\dT[\d:.]+Z/);
    expect(out).not.toContain("readJsonBody rejects bodies over 1 MiB");
    expect(out.length).toBeLessThan(log.length / 5);
  });

  it("falls back to the tail when no line looks like a failure", async () => {
    const { focusLog } = await import("../../src/workflow/cloud-merge.ts");
    const log = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const out = focusLog(log, 100);
    expect(out).toMatch(/line 499$/);
    expect(out.length).toBeLessThan(110);
  });
});

describe("forge errors", () => {
  const err = (stderr: string) =>
    new ForgeError("/tmp/x/gh", ["pr", "view", "81", "--json", "state"], { code: 1, stdout: "", stderr });
  it("names the CLI by its base name", () => {
    expect(err("boom").message).toBe("gh pr view 81 failed (1): boom");
  });
  it("tells network and service failures from refusals", () => {
    for (const t of [
      'Post "https://api.github.com/graphql": dial tcp 140.82.114.6:443: connect: operation timed out',
      'Post "https://api.github.com/graphql": net/http: TLS handshake timeout',
      "read: connection reset by peer",
      "HTTP 502: Bad Gateway (https://api.github.com/graphql)",
      "dial tcp: lookup api.github.com: no such host",
    ])
      expect(isTransientForgeError(err(t)), t).toBe(true);
    for (const t of [
      "Pull request #1 is not mergeable: the base branch policy prohibits the merge.",
      "GraphQL: Resource not accessible by integration (mergePullRequest)",
    ])
      expect(isTransientForgeError(err(t)), t).toBe(false);
  });
});
