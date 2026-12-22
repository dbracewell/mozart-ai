import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadProjectConfig, projectConfigPath } from "../../src/config/project.ts";
import {
  ConfigError,
  findSetting,
  parseSettingValue,
  projectSettings,
  renderSettings,
  runConfigWizard,
  writeSettings,
} from "../../src/config/settings.ts";
import { tempDir } from "../helpers/tmp.ts";

function project(yaml = "# my notes\nversion: 1\nproject: toy\ngit:\n  provider: local # keep me\n"): string {
  const repo = tempDir();
  mkdirSync(join(repo, ".mozart"));
  writeFileSync(projectConfigPath(repo), yaml);
  return repo;
}

function scripted(answers: string[]): {
  ask: (q: string) => Promise<string>;
  print: (l: string) => void;
  out: string[];
} {
  const out: string[] = [];
  return {
    out,
    ask: async (q) => {
      out.push(q);
      if (!answers.length) throw new Error(`no answer left for ${q}`);
      return answers.shift()!;
    },
    print: (l) => out.push(l),
  };
}

describe("project settings", () => {
  it("come from the schema, with kinds, choices and defaults", () => {
    const keys = projectSettings().map((s) => s.key);
    expect(keys).toContain("git.provider");
    expect(keys).toContain("workflow.gates.sprint_start");
    expect(keys).not.toContain("version");
    expect(findSetting("git.provider")).toMatchObject({
      kind: "enum",
      choices: ["local", "github", "gitlab", "gitea"],
      default: "local",
      section: "git",
    });
    expect(findSetting("workflow.sprint_points")).toMatchObject({ kind: "integer", default: 40 });
    expect(findSetting("notifications.on")).toMatchObject({ kind: "list" });
    expect(findSetting("budget.per_kind")).toMatchObject({ kind: "map", default: { pm: 4, design: 4 } });
    expect(findSetting("commands.setup")).toMatchObject({ kind: "string", optional: true });
    expect(projectSettings().every((s) => s.description)).toBe(true);
  });

  it("suggest the full key for a short one", () => {
    expect(() => findSetting("provider")).toThrow(/did you mean git\.provider/);
  });

  it("parse typed values and refuse what does not fit", () => {
    expect(parseSettingValue(findSetting("git.require_ci"), "yes")).toBe(true);
    expect(parseSettingValue(findSetting("git.require_ci"), "off")).toBe(false);
    expect(parseSettingValue(findSetting("workflow.sprint_points"), "30")).toBe(30);
    expect(parseSettingValue(findSetting("commands.allow"), "npx tsc, make")).toEqual(["npx tsc", "make"]);
    expect(parseSettingValue(findSetting("budget.per_kind"), "pm=5,design=3")).toEqual({ pm: 5, design: 3 });
    expect(() => parseSettingValue(findSetting("git.provider"), "forge")).toThrow(ConfigError);
    expect(() => parseSettingValue(findSetting("workflow.sprint_points"), "2.5")).toThrow(/whole number/);
    expect(() => parseSettingValue(findSetting("notifications.on"), "gate,lunch")).toThrow(/lunch/);
    expect(() => parseSettingValue(findSetting("execution.harnesses"), "claude-code,agy")).toThrow(/agy/);
  });

  it("set a list of objects (workflow.post_sprint) as JSON, checked by the schema", () => {
    const s = findSetting("workflow.post_sprint");
    expect(s).toMatchObject({ kind: "json", default: [] });
    const task = { role: "tech_writer", title: "Docs", task: "Update the docs." };
    expect(parseSettingValue(s, JSON.stringify([task]))).toEqual([task]);
    expect(() => parseSettingValue(s, "tech_writer")).toThrow(/not JSON/);
    const repo = project();
    const cfg = writeSettings(repo, [{ key: "workflow.post_sprint", value: [task] }]);
    expect(cfg.workflow.post_sprint).toEqual([
      { ...task, needs: [], areas: [], acceptance_criteria: [], always: false },
    ]);
    expect(renderSettings(cfg)).toMatch(/post_sprint.*"role":"tech_writer"/);
    expect(() => writeSettings(repo, [{ key: "workflow.post_sprint", value: [{ role: "x" }] }])).toThrow(
      ConfigError,
    );
  });

  it("are written keeping the file's comments, and validated first", () => {
    const repo = project();
    writeSettings(repo, [
      { key: "git.provider", value: "github" },
      { key: "workflow.sprint_points", value: 20 },
    ]);
    const text = readFileSync(projectConfigPath(repo), "utf8");
    expect(text).toContain("# my notes");
    expect(text).toContain("# keep me");
    expect(loadProjectConfig(repo).git.provider).toBe("github");
    expect(loadProjectConfig(repo).workflow.sprint_points).toBe(20);

    expect(() => writeSettings(repo, [{ key: "notifications.webhook", value: "nope" }])).toThrow(ConfigError);
    expect(loadProjectConfig(repo).notifications.webhook).toBeUndefined();

    writeSettings(repo, [{ key: "git.provider", value: undefined }]);
    expect(loadProjectConfig(repo).git.provider).toBe("local");
  });

  it("list grouped by section, marking changed values", () => {
    const repo = project();
    writeSettings(repo, [{ key: "workflow.dependency_policy", value: "after_done" }]);
    const text = renderSettings(loadProjectConfig(repo));
    expect(text).toMatch(/^workflow$/m);
    expect(text).toMatch(/\* dependency_policy\s+after_done\s+after_merge \| after_done/);
    expect(text).toMatch(/^ {4}provider\s+local/m);
  });
});

describe("the config wizard", () => {
  it("walks the chosen sections, skips what cannot matter, and saves on confirmation", async () => {
    const repo = project();
    const io = scripted([
      "n", // general
      "y", // git
      "forge", // provider: refused, asked again
      "?", // explained, asked again
      "github",
      "", // integration_branch
      "", // main_branch
      "", // branch_prefix
      "", // delete_merged_branches
      "", // remote
      "", // cli
      "rebase", // merge_method
      "true", // require_ci (so ci_grace_seconds is skipped)
      "", // ci_timeout_minutes
      "", // require_human_pr_review
      "", // draft_prs
      "", // promote_pr
      "", // poll_seconds
      "n", // tracker
      "n", // commands
      "n", // workflow
      "n", // budget
      "n", // notifications
      "n", // memory
      "y", // execution
      "", // isolation stays none: the docker settings are skipped
      "", // save
    ]);
    const r = await runConfigWizard(repo, loadProjectConfig(repo), io);
    expect(r.saved).toBe(true);
    expect(r.changes).toEqual([
      { key: "git.provider", value: "github" },
      { key: "git.merge_method", value: "rebase" },
      { key: "git.require_ci", value: true },
    ]);
    const asked = io.out.join("\n");
    expect(asked).toContain('"forge" is not one of');
    expect(asked).toContain("through PRs");
    expect(asked).not.toContain("git.ci_grace_seconds");
    expect(asked).not.toContain("execution.image");
    const cfg = loadProjectConfig(repo);
    expect(cfg.git).toMatchObject({ provider: "github", merge_method: "rebase", require_ci: true });
  });

  it("with a local provider skips the forge settings; writes nothing when declined", async () => {
    const repo = project();
    const before = readFileSync(projectConfigPath(repo), "utf8");
    const io = scripted(["", "", "", "", "", "n"]);
    const r = await runConfigWizard(repo, loadProjectConfig(repo), io, ["git"]);
    expect(io.out.join("\n")).not.toContain("git.merge_method");
    expect(r).toEqual({ saved: false, changes: [] });

    const io2 = scripted(["gitlab", ...Array<string>(14).fill(""), "n"]);
    const r2 = await runConfigWizard(repo, loadProjectConfig(repo), io2, ["git"]);
    expect(io2.out.join("\n")).toContain("git.merge_method");
    expect(r2).toEqual({ saved: false, changes: [{ key: "git.provider", value: "gitlab" }] });
    expect(readFileSync(projectConfigPath(repo), "utf8")).toBe(before);
  });
});
