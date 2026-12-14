import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allowedCommands, parseProjectConfig } from "../../src/config/project.ts";
import {
  deepMerge,
  loadTeam,
  loadTeamConfig,
  resolveTeam,
  teamRoles,
  TeamError,
} from "../../src/config/team.ts";
import { tempDir } from "../helpers/tmp.ts";

function withTeam(yaml: string): string {
  const repo = tempDir();
  mkdirSync(join(repo, ".mozart"));
  writeFileSync(join(repo, ".mozart/team.yaml"), yaml);
  return repo;
}

describe("team config", () => {
  it("resolves the built-in team: planners and engineers on Claude Code, reviewers on agy", () => {
    const team = loadTeam();
    const by = Object.fromEntries(team.agents.map((a) => [a.name, a]));
    expect(Object.keys(by)).toEqual([
      "program-manager",
      "tech-manager",
      "scrum-master",
      "engineer-1",
      "engineer-2",
      "engineer-3",
      "tester",
      "security-engineer",
    ]);
    expect(by["tech-manager"]).toMatchObject({ harness: "claude-code", model: "opus", role: "tech_manager" });
    expect(by["engineer-2"]).toMatchObject({ harness: "claude-code", model: "sonnet" });
    expect(by["tester"]).toMatchObject({ harness: "agy", model: undefined, role: "tester" });
    expect(by["tester"]!.profile.name).toBe("reviewer");
    expect(by["engineer-1"]!.prompt).toMatch(/prompts\/engineer\.md$/);
    expect(team.roleLimits).toMatchObject({ engineer: 3, tester: 1 });
    expect(team.maxParallelRuns).toBe(4);
  });

  it("merges a project override: per-agent harness, disabled roles, profile paths", () => {
    const repo = withTeam(`
roles:
  engineer:
    count: 2
    agents:
      - { name: eng-a }
      - { name: eng-b, harness: agy }
  security_engineer: { count: 0 }
permission_profiles:
  reviewer: { write_paths: ["spec/**"] }
`);
    const team = loadTeam(repo);
    const eng = team.agents.filter((a) => a.role === "engineer");
    expect(eng.map((a) => [a.name, a.harness, a.model])).toEqual([
      ["eng-a", "claude-code", "sonnet"],
      ["eng-b", "agy", undefined],
    ]);
    expect(team.agents.some((a) => a.role === "security_engineer")).toBe(false);
    expect(team.agents.find((a) => a.role === "tester")!.profile.writePaths).toEqual(["spec/**"]);
  });

  it("reports every validation problem at once", () => {
    const repo = withTeam(`
roles:
  engineer: { count: 1, harness: aider }
  tech_manager: { count: 0 }
  tester: { count: 1, prompt: missing-role }
`);
    let err: Error | undefined;
    try {
      loadTeam(repo);
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(TeamError);
    expect(err!.message).toMatch(/unknown harness "aider"/);
    expect(err!.message).toMatch(/tech_manager needs at least one agent/);
    expect(err!.message).toMatch(/prompt not found/);
  });

  it("rejects schema errors with the field path", () => {
    const repo = withTeam("roles:\n  engineer: { count: -1 }\n");
    expect(() => loadTeamConfig(repo)).toThrow(/roles.engineer.count/);
  });

  it("accepts fake harnesses for tests", () => {
    const cfg = loadTeamConfig();
    cfg.defaults.harness = "fake:/tmp/x.json";
    for (const r of Object.values(cfg.roles)) delete r.harness;
    expect(resolveTeam(cfg).agents.every((a) => a.harness === "fake:/tmp/x.json")).toBe(true);
  });

  it("deepMerge replaces arrays and scalars, merges objects", () => {
    expect(deepMerge({ a: { b: 1, c: [1] }, d: 1 }, { a: { c: [2] } })).toEqual({
      a: { b: 1, c: [2] },
      d: 1,
    });
  });
});

describe("project config", () => {
  it("fills defaults and reads the legacy test_command", () => {
    const cfg = parseProjectConfig({ project: "x", workflow: { test_command: "npm test" } });
    expect(cfg.git.integration_branch).toBe("mozart/integration");
    expect(cfg.workflow.gates.sprint_start).toBe("required");
    expect(cfg.commands.test).toBe("npm test");
    expect(cfg.budget.per_sprint_usd).toBe(40);
  });

  it("parses the example project file", async () => {
    const { parse } = await import("yaml");
    const { readFileSync } = await import("node:fs");
    const raw = parse(readFileSync(new URL("../../examples/mozart.project.yaml", import.meta.url), "utf8"));
    const cfg = parseProjectConfig(raw);
    expect(cfg.project).toBe("todo-api");
    expect(allowedCommands(cfg)).toEqual(["npm test"]);
  });

  it("lets agents run the product's run command", () => {
    const cfg = parseProjectConfig({
      project: "p",
      commands: { test: "npm test", run: "node bin/todo.js", allow: ["npx tsc", "npm test"] },
    });
    expect(allowedCommands(cfg)).toEqual(["npm test", "node bin/todo.js", "npx tsc"]);
  });
});

describe("budgets per run kind", () => {
  it("gives planning runs more by default, and a project can override any kind", () => {
    expect(parseProjectConfig({ version: 1, project: "p" }).budget.per_kind).toEqual({ pm: 4, design: 4 });
    const c = parseProjectConfig({
      version: 1,
      project: "p",
      budget: { per_run_usd: 1, per_kind: { review: 0.5 } },
    });
    expect(c.budget.per_kind).toEqual({ review: 0.5 });
    expect(c.budget.per_run_usd).toBe(1);
  });
});

describe("permission profiles and optional roles", () => {
  it("defines profiles that extend built-in or other new ones", () => {
    const team = loadTeam(
      withTeam(`
permission_profiles:
  frontend: { extends: engineer, write_paths: ["web/**"] }
  frontend_ro: { extends: frontend, shell: read_only }
  notes: { write_paths: ["notes/**"] }
  reviewer: { write_paths: ["spec/**"] }
roles:
  engineer: { count: 1, permissions: frontend }
  architect: { count: 1, permissions: frontend_ro }
  tester: { count: 1, permissions: reviewer }
`),
    );
    const profile = (role: string) => team.agents.find((a) => a.role === role)!.profile;
    expect(profile("engineer")).toEqual({
      name: "frontend",
      base: "engineer",
      writePaths: ["web/**"],
      denyPaths: [".mozart/**"],
      shell: "build_test",
    });
    expect(profile("architect")).toMatchObject({ name: "frontend_ro", base: "engineer", shell: "read_only" });
    expect(profile("tester")).toMatchObject({ name: "reviewer", base: "reviewer", writePaths: ["spec/**"] });
  });

  it("reports unknown profiles and cycles", () => {
    const repo = withTeam(`
permission_profiles:
  a: { extends: b }
  b: { extends: a }
  c: { extends: nothing }
roles:
  tester: { count: 1, permissions: a }
  architect: { count: 1, permissions: missing }
`);
    expect(() => loadTeam(repo)).toThrow(/extends itself/);
    expect(() => loadTeam(repo)).toThrow(/extends unknown profile "nothing"/);
    expect(() => loadTeam(repo)).toThrow(/roles.architect: unknown permission profile "missing"/);
  });

  it("ships optional roles off, with prompts, and tells the SM who implements and who reviews", () => {
    const off = loadTeam(tempDir());
    expect(off.agents.some((a) => ["architect", "tech_writer", "devops"].includes(a.role))).toBe(false);
    const on = loadTeam(
      withTeam(`
roles:
  architect: { count: 1 }
  tech_writer: { count: 1 }
  devops: { count: 1 }
`),
    );
    const roles = teamRoles(on);
    expect(roles.implement.map((r) => r.name)).toEqual(["engineer", "tech_writer", "devops"]);
    expect(roles.review.map((r) => r.name)).toEqual([
      "tester",
      "security",
      "architect",
      "tech_writer",
      "devops",
    ]);
    expect(roles.implement.find((r) => r.name === "tech_writer")!.description).toMatch(
      /documentation stories/,
    );
    expect(on.agents.find((a) => a.role === "devops")!.profile.writePaths).toContain(".github/**");
  });
});

describe("A/B experiments", () => {
  const team = `
roles:
  engineer:
    count: 3
    agents:
      - { name: engineer-1, harness: claude-code, model: sonnet }
      - { name: engineer-2, harness: claude-code, model: sonnet }
      - { name: engineer-3, harness: codex }
`;
  it("splits a role between arms that name a harness or harness/model", () => {
    const t = loadTeam(
      withTeam(
        `${team}experiments:\n  - { id: codex-ab, role: engineer, arms: [claude-code/sonnet, codex], until: 10 }\n`,
      ),
    );
    expect(t.experiments).toEqual([
      { id: "codex-ab", role: "engineer", arms: ["claude-code/sonnet", "codex"], until: 10 },
    ]);
    expect(loadTeam(withTeam(team)).experiments).toEqual([]);
  });

  it("refuses arms no agent of the role runs on, unknown roles and two experiments on one role", () => {
    const repo = withTeam(`${team}experiments:
  - { id: a, role: engineer, arms: [claude-code/opus, codex] }
  - { id: b, role: engineer, arms: [codex, claude-code] }
  - { id: c, role: devops, arms: [codex, agy] }
`);
    expect(() => loadTeam(repo)).toThrow(/experiments.a: no engineer agent runs on "claude-code\/opus"/);
    expect(() => loadTeam(repo)).toThrow(/experiments.c: role "devops" has no agents/);
    expect(() => loadTeam(repo)).toThrow(/one experiment per role/);
  });
});
