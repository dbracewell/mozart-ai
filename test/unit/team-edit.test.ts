import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyRoleChanges,
  initTeamFile,
  roleSetting,
  runTeamEditor,
  teamFilePath,
} from "../../src/config/team-edit.ts";
import { loadTeam, loadTeamConfig } from "../../src/config/team.ts";
import { agyModels } from "../../src/harness/agy.ts";
import { codexModels } from "../../src/harness/codex.ts";
import { copilotModels } from "../../src/harness/copilot.ts";
import { tempDir } from "../helpers/tmp.ts";

function project(teamYaml?: string): string {
  const repo = tempDir();
  mkdirSync(join(repo, ".mozart"));
  if (teamYaml !== undefined) writeFileSync(teamFilePath(repo), teamYaml);
  return repo;
}

function scripted(answers: string[]) {
  const out: string[] = [];
  return {
    out,
    ask: async (q: string) => {
      out.push(q);
      if (!answers.length) throw new Error(`no answer left for ${q}`);
      return answers.shift()!;
    },
    print: (l: string) => out.push(l),
  };
}

describe("team.yaml editing", () => {
  it("init copies every built-in role's count, harness and model, and the team is unchanged", () => {
    const repo = project();
    const before = loadTeam(repo).agents.map((a) => [a.name, a.harness, a.model]);
    expect(initTeamFile(repo)).toBe(true);
    const cfg = loadTeamConfig(repo);
    expect(readFileSync(teamFilePath(repo), "utf8")).toMatch(
      /engineer:\n {4}count: 3\n {4}harness: claude-code\n {4}model: sonnet/,
    );
    expect(roleSetting(cfg, "tester")).toEqual({ count: 1, harness: "agy", model: "" });
    expect(loadTeam(repo).agents.map((a) => [a.name, a.harness, a.model])).toEqual(before);
    expect(initTeamFile(repo)).toBe(false);
  });

  it("set changes a role, resets the model when only the harness changes, and keeps comments", () => {
    const repo = project("# mine\nroles:\n  engineer: { count: 2 } # two\n");
    applyRoleChanges(repo, { engineer: { harness: "copilot" } });
    let a = loadTeam(repo).agents.filter((x) => x.role === "engineer");
    expect(a.map((x) => [x.harness, x.model])).toEqual([
      ["copilot", undefined],
      ["copilot", undefined],
    ]);
    applyRoleChanges(repo, { engineer: { model: "claude-sonnet-5.5", count: 1 }, devops: { count: 1 } });
    a = loadTeam(repo).agents;
    expect(a.find((x) => x.role === "engineer")).toMatchObject({
      harness: "copilot",
      model: "claude-sonnet-5.5",
    });
    expect(a.some((x) => x.role === "devops")).toBe(true);
    expect(readFileSync(teamFilePath(repo), "utf8")).toContain("# mine");
  });

  it("undoes a change that leaves an invalid team", () => {
    const repo = project("roles:\n  engineer: { count: 2 }\n");
    const before = readFileSync(teamFilePath(repo), "utf8");
    expect(() => applyRoleChanges(repo, { program_manager: { count: 0 } })).toThrow(
      /needs at least one agent/,
    );
    expect(() => applyRoleChanges(repo, { engineer: { harness: "nope" } })).toThrow(/unknown harness/);
    expect(() => applyRoleChanges(repo, { nobody: { count: 1 } })).toThrow(/no role nobody/);
    expect(readFileSync(teamFilePath(repo), "utf8")).toBe(before);
  });

  it("the editor offers harnesses and their models by number, and saves on confirmation", async () => {
    const repo = project();
    const harnesses = [
      { id: "claude-code", ready: true, models: ["opus", "sonnet"] },
      { id: "agy", ready: false, note: "not signed in", models: [] },
      { id: "codex", ready: true, models: [] },
      { id: "opencode", ready: true, models: [] },
      { id: "copilot", ready: true, models: ["claude-sonnet-5.5", "gpt-6-sol"] },
    ];
    const roles = Object.keys(loadTeamConfig(repo).roles);
    const answers: string[] = [];
    for (const role of roles) {
      if (role === "engineer") answers.push("y", "5", "2", "2");
      else if (role === "tester") answers.push("y", "", "-", "");
      else answers.push("n");
    }
    answers.push("");
    const io = scripted(answers);
    const r = await runTeamEditor(repo, harnesses, io);
    expect(r.saved).toBe(true);
    expect(r.changes).toEqual({ engineer: { harness: "copilot", model: "gpt-6-sol", count: 2 } });
    expect(io.out.join("\n")).toContain("agy (not ready)");
    const eng = loadTeam(repo).agents.filter((a) => a.role === "engineer");
    expect(eng.map((a) => `${a.harness}/${a.model}`)).toEqual(["copilot/gpt-6-sol", "copilot/gpt-6-sol"]);
  });
});

describe("model lists", () => {
  it("reads agy, Codex and Copilot output", () => {
    expect(
      agyModels(
        "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-low\tClaude\n",
      ),
    ).toEqual(["gemini-4-neon-high", "claude-opus-5-5-low"]);
    expect(
      codexModels(
        JSON.stringify({
          models: [
            { slug: "gpt-6-luna", visibility: "list" },
            { slug: "x", visibility: "hide" },
          ],
        }),
      ),
    ).toEqual(["gpt-6-luna"]);
    expect(codexModels("not json")).toEqual([]);
    expect(
      copilotModels(
        '  `mouse`: x\n  `model`: AI model to use.\n    - "claude-sonnet-5.5"\n    - "gpt-6-sol"\n\n  `next`: y\n',
      ),
    ).toEqual(["claude-sonnet-5.5", "gpt-6-sol"]);
    expect(copilotModels("nothing")).toEqual([]);
  });
});
