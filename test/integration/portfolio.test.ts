// The portfolio (src/portfolio.ts) and its read-only server (src/server/portfolio.ts).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Engine } from "../../src/workflow/engine.ts";
import {
  addProject,
  displayDir,
  listProjects,
  portfolioSummary,
  removeProject,
} from "../../src/portfolio.ts";
import { PortfolioServer } from "../../src/server/portfolio.ts";
import { sprintProject } from "../helpers/project.ts";
import { RESULT_DONE, tempDir } from "../helpers/tmp.ts";

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.MOZART_CONFIG_DIR;
  process.env.MOZART_CONFIG_DIR = join(tempDir(), "config");
});
afterEach(() => {
  if (saved === undefined) delete process.env.MOZART_CONFIG_DIR;
  else process.env.MOZART_CONFIG_DIR = saved;
});

describe("portfolio", () => {
  it("keeps a list of absolute project directories", () => {
    const a = tempDir();
    const b = tempDir();
    expect(listProjects()).toEqual([]);
    expect(addProject(a)).toBe(true);
    expect(addProject(`${a}/.`)).toBe(false);
    expect(addProject(b)).toBe(true);
    expect(listProjects()).toEqual([a, b]);
    expect(removeProject(a)).toBe(true);
    expect(removeProject(a)).toBe(false);
    expect(listProjects()).toEqual([b]);
    expect(readFileSync(join(process.env.MOZART_CONFIG_DIR!, "portfolio.yaml"), "utf8")).toContain(b);
  });

  it("summarizes each project from its ledger, and a broken one without failing the rest", async () => {
    const eng = {
      when: "# Story S-001:",
      steps: [{ write: "src/S-001.txt", content: "x\n" }, { commit: "S-001: x" }],
      final: RESULT_DONE(),
    };
    const p = await sprintProject({ turns: [eng] }, [
      { id: "S-001" },
      { id: "S-002", depends_on: ["S-001"] },
    ]);
    // S-002 escalates: the engineer has no turn for it
    await new Engine(p.rt, p.team).run();
    // a mozart serve holds it
    writeFileSync(
      join(p.repo, ".mozart/lock"),
      JSON.stringify({ pid: process.ppid, command: "serve", since: "now", port: 4611, token: "t" }),
    );
    const notMozart = tempDir();
    const gone = join(tempDir(), "moved-away");
    const broken = tempDir();
    mkdirSync(join(broken, ".mozart"));
    writeFileSync(join(broken, ".mozart/project.yaml"), "project: [unclosed\n");

    const [ok, plain, missing, bad] = portfolioSummary([p.repo, notMozart, gone, broken]);
    expect(ok).toMatchObject({
      name: p.project.project,
      sprint: { id: "sprint-01", status: "started" },
      storiesDone: 1,
      storiesTotal: 2,
      served: { port: 4611, url: "http://127.0.0.1:4611/" },
    });
    expect(ok!.needsYou).toBeGreaterThan(0);
    expect(ok!.needsYouText).toMatch(/S-002/);
    expect(ok!.needsYouText).not.toMatch(/→/);
    expect(ok!.error).toBeUndefined();
    expect(plain!.error).toMatch(/not a Mozart project/);
    expect(missing!.error).toMatch(/not a Mozart project/);
    expect(bad!.error).toBeTruthy();
  });

  it("shows directories under the home folder as ~", () => {
    expect(displayDir("/home/u/prj/a", "/home/u")).toBe("~/prj/a");
    expect(displayDir("/home/u", "/home/u")).toBe("~");
    expect(displayDir("/home/user2/a", "/home/u")).toBe("/home/user2/a");
  });

  it("serves the summary and the page, read-only", async () => {
    const dir = tempDir();
    const server = new PortfolioServer({ port: 0, dirs: () => [dir] });
    const url = await server.start();
    try {
      const rows = (await (await fetch(`${url}api/portfolio`)).json()) as { dir: string; error?: string }[];
      expect(rows).toEqual([expect.objectContaining({ dir, error: expect.stringMatching(/not a Mozart/) })]);
      const page = await (await fetch(url)).text();
      expect(page).toContain('src="/web/portfolio.ts"');
      expect(page).toContain('"readOnly":true');
      expect((await fetch(`${url}web/portfolio.ts`)).status).toBe(200);
      expect((await fetch(`${url}api/portfolio`, { method: "POST" })).status).toBe(405);
      expect((await fetch(`${url}api/state`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
