import { describe, expect, it } from "vitest";
import { GitHubProvider, parseGhPr, versionWarning, GH_TESTED } from "../../src/git/providers/github.ts";
import { redact, type Exec } from "../../src/git/providers/types.ts";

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
