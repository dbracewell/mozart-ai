// Real-GitHub contract test for the gh adapter. Opt-in, and it writes to the repository you name:
//
//   MOZART_CONTRACT=1 MOZART_GH_REPO=<owner>/<throwaway-repo> npm run test:contract -- github
//
// It clones the repository, pushes a branch, opens a PR into the default branch, reads its status,
// squash-merges it, and deletes the branch. The milestone test creates a milestone and an issue in it,
// closes both, and deletes the milestone (the closed issue stays). Use a throwaway repository.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { execCli, withBodyFile } from "../../src/git/providers/exec.ts";
import { GitHubProvider } from "../../src/git/providers/github.ts";
import { deleteRemoteBranch, pushBranch } from "../../src/git/providers/index.ts";
import { tempDir } from "../helpers/tmp.ts";

const repoName = process.env.MOZART_GH_REPO;
const enabled = process.env.MOZART_CONTRACT === "1" && !!repoName;

describe.skipIf(!enabled)("github contract", () => {
  it("pushes, opens, reads and squash-merges a pull request", async () => {
    const dir = tempDir("mozart-gh-contract-");
    execFileSync("gh", ["repo", "clone", repoName!, dir, "--", "-q"], { stdio: "pipe" });
    const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString().trim();
    const gh = new GitHubProvider(dir, execCli);
    const probe = await gh.probe();
    expect(probe).toMatchObject({ installed: true, authenticated: true, repo: repoName, problems: [] });
    const base = probe.defaultBranch!;
    const branch = `mozart/contract-${Date.now()}`;
    g("checkout", "-q", "-b", branch);
    writeFileSync(join(dir, `contract-${Date.now()}.txt`), "mozart contract test\n");
    g("add", "-A");
    g(
      "-c",
      "user.name=Mozart Contract",
      "-c",
      "user.email=contract@example.invalid",
      "commit",
      "-q",
      "-m",
      "contract test",
    );
    await pushBranch(dir, "origin", branch);
    try {
      const cr = await withBodyFile(
        "Opened by Mozart's contract test; merged and deleted by it.",
        (bodyFile) => gh.openChangeRequest({ head: branch, base, title: "Mozart contract test", bodyFile }),
      );
      expect(cr).toMatchObject({ state: "open", head: branch, base });
      expect(await gh.findChangeRequest(branch, base)).toMatchObject({ number: cr.number });
      const view = await gh.getChangeRequest(cr.number);
      expect(["none", "pending", "success", "failure"]).toContain(view.rollup);
      await gh.merge(cr.number, "squash");
      expect((await gh.getChangeRequest(cr.number)).state).toBe("merged");
    } finally {
      await deleteRemoteBranch(dir, "origin", branch);
    }
  });

  it("creates, finds and closes a milestone, with an issue in it", async () => {
    const dir = tempDir("mozart-gh-contract-");
    execFileSync("gh", ["repo", "clone", repoName!, dir, "--", "-q", "--depth", "1"], { stdio: "pipe" });
    const gh = new GitHubProvider(dir, execCli);
    const title = `mozart-contract-${Date.now()}`;
    const m = await withBodyFile("Created by Mozart's contract test.", (bodyFile) =>
      gh.createMilestone({ title, bodyFile, closed: false }),
    );
    try {
      expect(m).toMatchObject({ state: "open" });
      expect(await gh.findMilestone(title)).toMatchObject({ number: m.number, state: "open" });
      const input = { title: `${title}: issue`, labels: ["mozart"], milestone: title };
      const issue = await withBodyFile("Mozart contract test issue.", (bodyFile) =>
        gh.createIssue({ ...input, bodyFile }),
      );
      await withBodyFile("Closed by the contract test.", (bodyFile) =>
        gh.updateIssue(issue.number, { ...input, bodyFile, closed: true }),
      );
      const view = JSON.parse(
        execFileSync("gh", ["issue", "view", String(issue.number), "--json", "milestone,state"], {
          cwd: dir,
        }).toString(),
      ) as { milestone?: { title: string }; state: string };
      expect(view).toMatchObject({ milestone: { title }, state: "CLOSED" });
      await withBodyFile("Closed.", (bodyFile) =>
        gh.updateMilestone(m.number, { title, bodyFile, closed: true }),
      );
      expect(await gh.findMilestone(title)).toMatchObject({ state: "closed" });
    } finally {
      execFileSync("gh", ["api", "-X", "DELETE", `repos/{owner}/{repo}/milestones/${m.number}`], {
        cwd: dir,
        stdio: "pipe",
      });
    }
  });
});
