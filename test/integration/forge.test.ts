// The GitHub adapter against the fake forge: a real push, a PR, scripted checks, a real merge.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseProjectConfig } from "../../src/config/project.ts";
import { withBodyFile } from "../../src/git/providers/exec.ts";
import { GitHubProvider } from "../../src/git/providers/github.ts";
import { checkRemote, createProvider, fetchBranch, pushBranch } from "../../src/git/providers/index.ts";
import { execCli } from "../../src/git/providers/exec.ts";
import { fakeForge } from "../helpers/forge.ts";
import { tempRepo } from "../helpers/tmp.ts";

const g = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

function branchWithCommit(repo: string, branch: string, file: string) {
  g(repo, "checkout", "-q", "-b", branch, "main");
  writeFileSync(join(repo, file), `${file}\n`);
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", `add ${file}`);
  g(repo, "checkout", "-q", "main");
}

describe("GitHub provider against the fake forge", () => {
  it("pushes, opens a PR, waits for checks, reads the failure log, and squash-merges", async () => {
    const repo = tempRepo();
    const forge = fakeForge(repo, {
      checks: [
        { head: "S-001", outcomes: ["failure", "success"], pendingPolls: 1, log: "FAIL test/a.test.js" },
      ],
    });
    const gh = new GitHubProvider(repo, execCli, forge.cli);
    expect(await gh.probe()).toMatchObject({ installed: true, authenticated: true, repo: "test/repo" });

    branchWithCommit(repo, "mozart/S-001-a", "a.txt");
    await pushBranch(repo, "origin", "mozart/S-001-a");
    const cr = await withBodyFile("## S-001\nBody with `code` and $(x)", (bodyFile) =>
      gh.openChangeRequest({ head: "mozart/S-001-a", base: "main", title: "S-001: add a", bodyFile }),
    );
    expect(cr).toMatchObject({ number: 1, state: "open", rollup: "pending", mergeable: "yes" });
    expect(forge.state().prs[0]!.body).toBe("## S-001\nBody with `code` and $(x)");

    const failed = await gh.getChangeRequest(1);
    expect(failed.rollup).toBe("failure");
    expect(await gh.failedCheckLog(failed, 2000)).toContain("FAIL test/a.test.js");

    // a fix pushed to the same branch gets a new run, which passes
    g(repo, "checkout", "-q", "mozart/S-001-a");
    writeFileSync(join(repo, "a.txt"), "fixed\n");
    g(repo, "commit", "-q", "-am", "fix a");
    g(repo, "checkout", "-q", "main");
    await pushBranch(repo, "origin", "mozart/S-001-a", forge.git("rev-parse", "mozart/S-001-a"));
    expect((await gh.getChangeRequest(1)).rollup).toBe("pending");
    expect((await gh.getChangeRequest(1)).rollup).toBe("success");
    expect(await gh.findChangeRequest("mozart/S-001-a", "main")).toMatchObject({ number: 1, state: "open" });

    await gh.merge(1, "squash");
    expect((await gh.getChangeRequest(1)).state).toBe("merged");
    expect(forge.git("log", "--format=%s", "-1", "main")).toBe("S-001: add a (#1)");
    expect(forge.git("show", "main:a.txt")).toBe("fixed");
    expect(await gh.findChangeRequest("mozart/S-001-a", "main")).toMatchObject({ state: "merged" });
    const remoteMain = await fetchBranch(repo, "origin", "main");
    expect(remoteMain).toBe(forge.git("rev-parse", "main"));
  });

  it("refuses to merge a conflicting PR, and reports review decisions", async () => {
    const repo = tempRepo({ "f.txt": "base\n" });
    const forge = fakeForge(repo, { requireReview: true });
    const gh = new GitHubProvider(repo, execCli, forge.cli);
    g(repo, "checkout", "-q", "-b", "x", "main");
    writeFileSync(join(repo, "f.txt"), "x\n");
    g(repo, "commit", "-q", "-am", "x");
    g(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "f.txt"), "main\n");
    g(repo, "commit", "-q", "-am", "main moves");
    g(repo, "push", "-q", "origin", "main", "x");
    const cr = await withBodyFile("b", (f) =>
      gh.openChangeRequest({ head: "x", base: "main", title: "x", bodyFile: f }),
    );
    expect(cr).toMatchObject({ mergeable: "no", review: "required", rollup: "none" });
    forge.run("pr", "review", "1", "--request-changes", "-b", "Rename the helper");
    expect((await gh.getChangeRequest(1)).review).toBe("changes_requested");
    expect(await gh.reviewComments(1)).toEqual(["Rename the helper"]);
    forge.run("pr", "review", "1", "--approve");
    expect((await gh.getChangeRequest(1)).review).toBe("approved");
    await expect(gh.merge(1, "merge")).rejects.toThrow(/not mergeable/);
  });

  it("checks the remote and pushes the integration branch", async () => {
    const repo = tempRepo();
    g(repo, "branch", "mozart/integration", "main");
    const forge = fakeForge(repo);
    const cfg = parseProjectConfig({ project: "p", git: { provider: "github", cli: forge.cli } });
    expect(createProvider(repo, cfg)?.id).toBe("github");
    const res = await checkRemote(repo, cfg);
    expect(res.ok).toBe(true);
    expect(res.lines.join("\n")).toMatch(/pushed mozart\/integration to origin/);
    expect(forge.git("rev-parse", "mozart/integration")).toBe(g(repo, "rev-parse", "mozart/integration"));
    expect((await checkRemote(repo, cfg)).lines.join("\n")).toMatch(/is on origin and up to date/);
    expect((await checkRemote(repo, cfg)).lines.join("\n")).not.toMatch(/promote PR may conflict/);
    g(repo, "commit", "-q", "--allow-empty", "-m", "on main only");
    expect((await checkRemote(repo, cfg)).lines.join("\n")).toMatch(
      /warning: main has 1 commit\(s\) that mozart\/integration lacks, so the promote PR may conflict/,
    );

    forge.update((s) => (s.authenticated = false));
    const bad = await checkRemote(repo, cfg);
    expect(bad.ok).toBe(false);
    expect(bad.lines.join("\n")).toMatch(/not signed in/);

    const noRemote = tempRepo();
    const res2 = await checkRemote(noRemote, cfg);
    expect(res2.ok).toBe(false);
    expect(res2.lines.join("\n")).toMatch(/no git remote named origin/);
  });
});
