// A Mozart project in a temp repo whose whole team runs on the fake harness.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeScenario } from "../../bin/mozart-fake-harness.ts";
import { loadContext, type CliContext } from "../../src/cli/runtime.ts";
import { initProject } from "../../src/init.ts";
import { LAYOUT } from "../../src/ledger/ledger.ts";
import { approve } from "../../src/workflow/gates.ts";
import { tempDir, tempRepo, writeScenario } from "./tmp.ts";

export interface FakeProject extends CliContext {
  repo: string;
  scenario: string;
}

export interface FakeProjectOptions {
  files?: Record<string, string>;
  testCommand?: string;
  /** Extra YAML merged into .mozart/team.yaml (after the fake-harness defaults). */
  team?: string;
  /** Extra YAML appended to project.yaml. */
  project?: Record<string, unknown>;
}

export async function fakeProject(
  scenario: FakeScenario,
  opts: FakeProjectOptions = {},
): Promise<FakeProject> {
  const repo = tempRepo(opts.files ?? { "README.md": "toy\n" });
  await initProject(repo, { testCommand: opts.testCommand ?? "true" });
  const sc = writeScenario(tempDir(), scenario);
  const h = `fake:${sc}`;
  writeFileSync(
    join(repo, ".mozart/team.yaml"),
    `defaults:\n  harness: "${h}"\n  timeout_minutes: 1\n  stall_minutes: 1\nroles:\n  tester: { count: 1, harness: "${h}", permissions: reviewer }\n  security_engineer: { count: 1, harness: "${h}", permissions: reviewer }\n${opts.team ?? ""}`,
  );
  if (opts.project) {
    const { parse, stringify } = await import("yaml");
    const { readFileSync } = await import("node:fs");
    const p = join(repo, ".mozart/project.yaml");
    const { deepMerge } = await import("../../src/config/team.ts");
    writeFileSync(p, stringify(deepMerge(parse(readFileSync(p, "utf8")), opts.project)));
  }
  const ctx = await loadContext(repo);
  return { ...ctx, repo, scenario: sc };
}

/** Writes product files and approves them (G1). */
export function approvedFeatures(p: FakeProject): void {
  p.ledger.writeText(LAYOUT.vision, "# Vision\nA TODO tool.\n");
  p.ledger.writeText(LAYOUT.features, "# Features\n## F-1 Add todos (must)\n- adds a todo\n");
  approve(p.ledger, p.project, "features");
}
