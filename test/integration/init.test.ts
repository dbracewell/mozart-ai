import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadProjectConfig } from "../../src/config/project.ts";
import { branchExists } from "../../src/git/worktree.ts";
import { detectTestCommand, initProject } from "../../src/init.ts";
import { Ledger } from "../../src/ledger/ledger.ts";
import { tempDir, tempRepo } from "../helpers/tmp.ts";

describe("mozart init", () => {
  it("creates the ledger, gitignore entries and integration branch in an existing repo", async () => {
    const repo = tempRepo({ "package.json": JSON.stringify({ scripts: { test: "node --test" } }) });
    const res = await initProject(repo);
    expect(res.created).toBe(true);
    const cfg = loadProjectConfig(repo);
    expect(cfg.commands.test).toBe("npm test");
    expect(cfg.git.main_branch).toBe("main");
    expect(await branchExists(repo, "mozart/integration")).toBe(true);
    expect(readFileSync(join(repo, ".gitignore"), "utf8")).toMatch(
      /\.worktrees\/\n\.mozart\/index\.sqlite\*/,
    );
    expect(new Ledger(repo).events().map((e) => e.type)).toEqual(["project.initialized"]);
    // committed before the integration branch was cut, so story worktrees ignore them too
    const { execFileSync } = await import("node:child_process");
    const show = (ref: string) => execFileSync("git", ["show", ref], { cwd: repo }).toString();
    expect(show("mozart/integration:.gitignore")).toMatch(/\.mozart-result\.json/);
    expect(execFileSync("git", ["status", "--porcelain", ".gitignore"], { cwd: repo }).toString()).toBe("");

    const again = await initProject(repo);
    expect(again.created).toBe(false);
    expect(again.notes.join()).toMatch(/already exists/);
    expect(new Ledger(repo).events()).toHaveLength(1);
  });

  it("makes an initial commit in an empty repo", async () => {
    const repo = tempDir();
    const g = (...a: string[]) => execFileSync("git", a, { cwd: repo }).toString();
    g("init", "-q", "-b", "trunk");
    g("config", "user.email", "t@example.invalid");
    g("config", "user.name", "T");
    const res = await initProject(repo);
    expect(res.notes.join()).toMatch(/no commits/);
    expect(res.config.git.main_branch).toBe("trunk");
    expect(g("log", "--format=%s", "mozart/integration").trim()).toBe("Initial commit (mozart init)");
  });

  it("brings its .gitignore commit on main into an existing integration branch", async () => {
    const repo = tempRepo();
    const g = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" }).trim();
    await initProject(repo, { testCommand: "true" });
    // A later Mozart adds an ignore entry: init commits it on main, where the integration branch lacks it.
    writeFileSync(
      join(repo, ".gitignore"),
      readFileSync(join(repo, ".gitignore"), "utf8").replace(".mozart/lock\n", ""),
    );
    g("commit", "-qam", "drop an entry");
    g("branch", "-f", "mozart/integration", "main");
    const res = await initProject(repo, { provider: "github" });
    expect(res.notes.join("\n")).toMatch(/merged main into mozart\/integration/);
    expect(
      execFileSync("git", ["merge-base", "--is-ancestor", "main", "mozart/integration"], { cwd: repo })
        .length,
    ).toBe(0);
    expect(g("show", "mozart/integration:.gitignore")).toContain(".mozart/lock");
    expect(g("worktree", "list")).not.toMatch(/mozart-init-/);
  });

  it("refuses a directory that is not a git repo", async () => {
    await expect(initProject(tempDir())).rejects.toThrow(/not a git repository/);
  });

  it("detects common test commands", () => {
    const d = tempDir();
    expect(detectTestCommand(d)).toBe("");
    writeFileSync(join(d, "Makefile"), "build:\n\ttrue\ntest:\n\ttrue\n");
    expect(detectTestCommand(d)).toBe("make test");
    writeFileSync(
      join(d, "package.json"),
      JSON.stringify({ scripts: { test: 'echo "Error: no test specified"' } }),
    );
    expect(detectTestCommand(d)).toBe("make test");
  });
});
