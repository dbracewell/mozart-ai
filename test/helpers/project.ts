// A Mozart project in a temp repo whose whole team runs on the fake harness.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeScenario } from "../../bin/mozart-fake-harness.ts";
import { loadContext, type CliContext } from "../../src/cli/runtime.ts";
import { initProject } from "../../src/init.ts";
import { LAYOUT } from "../../src/ledger/ledger.ts";
import { approve } from "../../src/workflow/gates.ts";
import type { FakeForgeState } from "../../bin/mozart-fake-forge.ts";
import { fakeForge, type FakeForge } from "./forge.ts";
import { tempDir, tempRepo, writeScenario } from "./tmp.ts";

export interface FakeProject extends CliContext {
  repo: string;
  scenario: string;
  /** With the `forge` option: the fake GitHub the project merges through. */
  forge?: FakeForge;
}

export interface FakeProjectOptions {
  files?: Record<string, string>;
  testCommand?: string;
  /** Extra YAML merged into .mozart/team.yaml (after the fake-harness defaults). */
  team?: string;
  /** Extra YAML appended to project.yaml. */
  project?: Record<string, unknown>;
  /** Merge through a fake GitHub (bin/mozart-fake-forge.ts) with this initial state. */
  forge?: Partial<FakeForgeState>;
  /** Which forge the fake plays (default github). */
  provider?: "github" | "gitlab" | "gitea";
}

export async function fakeProject(
  scenario: FakeScenario,
  opts: FakeProjectOptions = {},
): Promise<FakeProject> {
  const repo = tempRepo(opts.files ?? { "README.md": "toy\n" });
  await initProject(repo, { testCommand: opts.testCommand ?? "true" });
  const provider = opts.provider ?? "github";
  const forge = opts.forge
    ? fakeForge(repo, opts.forge, ({ github: "gh", gitlab: "glab", gitea: "tea" } as const)[provider])
    : undefined;
  const sc = writeScenario(tempDir(), scenario);
  const h = `fake:${sc}`;
  writeFileSync(
    join(repo, ".mozart/team.yaml"),
    `defaults:\n  harness: "${h}"\n  timeout_minutes: 1\n  stall_minutes: 1\nroles:\n  tester: { count: 1, harness: "${h}", permissions: reviewer }\n  security_engineer: { count: 1, harness: "${h}", permissions: auditor }\n${opts.team ?? ""}`,
  );
  {
    // No retro unless a test asks for one (most scenarios have no Scrum Master retro turn), and no
    // desktop notifications from tests.
    const { parse, stringify } = await import("yaml");
    const { readFileSync } = await import("node:fs");
    const p = join(repo, ".mozart/project.yaml");
    const { deepMerge } = await import("../../src/config/team.ts");
    const merged = deepMerge(parse(readFileSync(p, "utf8")), {
      workflow: { retro: false },
      notifications: { desktop: false },
      ...(forge && {
        git: { provider, cli: forge.cli, poll_seconds: 0.05, ci_grace_seconds: 0 },
      }),
    });
    writeFileSync(p, stringify(opts.project ? deepMerge(merged, opts.project) : merged));
  }
  const ctx = await loadContext(repo);
  return { ...ctx, repo, scenario: sc, forge };
}

/** Writes product files and approves them (G1). */
export function approvedFeatures(p: FakeProject): void {
  p.ledger.writeText(LAYOUT.vision, "# Vision\nA TODO tool.\n");
  p.ledger.writeText(LAYOUT.features, "# Features\n## F-1 Add todos (must)\n- adds a todo\n");
  approve(p.ledger, p.project, "features");
}

export interface StorySpec {
  id: string;
  depends_on?: string[];
  needs?: string[];
  areas?: string[];
  accepted_risks?: string[];
  title?: string;
  estimate?: number;
  /** The implementing role first (default engineer). */
  roles?: string[];
}

/**
 * A project with approved features, a design, the given stories validated into an approved sprint:
 * ready for `new Engine(p.rt, p.team).run()`.
 */
export async function sprintProject(
  scenario: FakeScenario,
  stories: StorySpec[],
  opts: FakeProjectOptions = {},
): Promise<FakeProject> {
  const p = await fakeProject(scenario, opts);
  approvedFeatures(p);
  p.ledger.writeText(LAYOUT.architecture, "# Architecture\nOne file per story under src/.\n");
  p.ledger.writeText(`${LAYOUT.epics}/E-1.yaml`, "id: E-1\ntitle: Core\nrisk: low\n");
  p.ledger.appendEvent("design.drafted");
  const { story } = await import("./tmp.ts");
  for (const s of stories) p.ledger.writeStory(story(s.id, { epic: "E-1", ...s }));
  const { recheckBacklog } = await import("../../src/workflow/planning.ts");
  const res = recheckBacklog(p.rt, p.team);
  if (res.status !== "planned") throw new Error(`test backlog invalid: ${res.message}`);
  approve(p.ledger, p.project, "sprint");
  return p;
}
