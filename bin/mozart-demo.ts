#!/usr/bin/env node
// A demo project for the dashboard: an approved sprint of eight stories played by the fake harness,
// slowly enough to watch. One story asks for a permission, one fails until it is escalated, and
// reviews leave follow-ups. Engineers are split by an A/B experiment, and dependent stories stack on
// their dependency's branch once it is in review.
//
//   node bin/mozart-demo.ts <dir> [--forge]   then   node src/cli/mozart.ts serve --cwd <dir> --open
//
// --forge merges through a fake GitHub (bin/mozart-fake-forge.ts): a bare repository and the forge's
// state in <dir>.forge/, PRs whose checks pass after two polls, and a promote PR at the end.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { extname, join, resolve } from "node:path";
import { parseDocument, stringify } from "yaml";
import { loadContext } from "../src/cli/runtime.ts";
import { initProject } from "../src/init.ts";
import { LAYOUT } from "../src/ledger/ledger.ts";
import { StorySchema } from "../src/ledger/schemas.ts";
import { approve } from "../src/workflow/gates.ts";
import { recheckBacklog } from "../src/workflow/planning.ts";
import type { FakeScenario, FakeStep, FakeTurn } from "./mozart-fake-harness.ts";

const args = process.argv.slice(2);
const withForge = args.includes("--forge");
const target = args.find((a) => !a.startsWith("--"));
const dir = resolve(target ?? "");
if (!target) {
  console.error("usage: node bin/mozart-demo.ts <new directory> [--forge]");
  process.exit(2);
}
if (existsSync(dir) && readdirSync(dir).length) {
  console.error(`${dir} is not empty`);
  process.exit(2);
}
mkdirSync(dir, { recursive: true });
const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
g("init", "-q", "-b", "main");
g("config", "user.email", "demo@example.invalid");
g("config", "user.name", "Mozart Demo");
g("config", "commit.gpgsign", "false");
writeFileSync(join(dir, "README.md"), "# todo\nA small TODO tool (Mozart demo).\n");
g("add", "-A");
g("commit", "-q", "-m", "initial");
await initProject(dir, { testCommand: "true" });

const harness = `fake:${join(dir, ".mozart", "demo-scenario.json")}`;
writeFileSync(
  join(dir, ".mozart/team.yaml"),
  stringify({
    defaults: { harness, timeout_minutes: 5, stall_minutes: 2 },
    roles: {
      // Two engineers on one "model" and one on another, compared by an A/B experiment.
      engineer: {
        count: 3,
        agents: [
          { name: "engineer-1", model: "sonnet" },
          { name: "engineer-2", model: "sonnet" },
          { name: "engineer-3", model: "gpt-5" },
        ],
      },
      tester: { count: 1, harness, permissions: "reviewer" },
      security_engineer: { count: 1, harness, permissions: "reviewer" },
    },
    experiments: [{ id: "engineers", role: "engineer", arms: [`${harness}/sonnet`, `${harness}/gpt-5`] }],
  }),
);
{
  const p = join(dir, ".mozart/project.yaml");
  const doc = parseDocument(readFileSync(p, "utf8"));
  doc.setIn(["workflow", "retro"], false);
  doc.setIn(["workflow", "max_retries"], 1);
  doc.setIn(["workflow", "dependency_policy"], "after_done");
  doc.setIn(["notifications", "desktop"], false);
  if (withForge) {
    const forge = `${dir}.forge`;
    mkdirSync(forge, { recursive: true });
    const bare = join(forge, "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    g("remote", "add", "origin", bare);
    g("push", "-q", "origin", "main", "mozart/integration");
    const state = join(forge, "state.json");
    writeFileSync(
      state,
      JSON.stringify({
        remote: bare,
        repo: "demo/todo",
        defaultBranch: "main",
        prs: [],
        issues: [],
        checks: [{ outcomes: ["success"], pendingPolls: 2 }],
      }),
    );
    const bin = fileURLToPath(new URL(`./mozart-fake-forge${extname(import.meta.url)}`, import.meta.url));
    const cli = join(forge, "gh");
    writeFileSync(
      cli,
      `#!/bin/sh\nMOZART_FAKE_FORGE_STATE='${state}' exec '${process.execPath}' --no-warnings '${bin}' gh "$@"\n`,
    );
    chmodSync(cli, 0o755);
    doc.setIn(["git", "provider"], "github");
    doc.setIn(["git", "cli"], cli);
    doc.setIn(["git", "poll_seconds"], 2);
    doc.setIn(["git", "ci_grace_seconds"], 5);
  }
  writeFileSync(p, doc.toString());
}

const block = (o: Record<string, unknown>) => "```json\n" + JSON.stringify(o) + "\n```";
const done = (summary: string) => `Done.\n\n${block({ status: "done", summary })}`;
const think = (ms: number, words: string, cmd: string, cost: number): FakeStep[] => [
  { emit: "text", text: words },
  { sleepMs: ms / 2 },
  { emit: "tool", name: "Bash", input: { command: cmd } },
  { emit: "usage", input: 4000, output: 900, cost },
  { sleepMs: ms / 2 },
];
const STORIES: { id: string; title: string; deps: string[]; est: number; needs?: string[] }[] = [
  { id: "S-001", title: "Todo store on disk", deps: [], est: 3, needs: ["tester"] },
  { id: "S-002", title: "CLI argument parsing", deps: [], est: 2 },
  { id: "S-003", title: "Add command", deps: ["S-001", "S-002"], est: 2, needs: ["tester"] },
  { id: "S-004", title: "List command", deps: ["S-001", "S-002"], est: 2 },
  {
    id: "S-005",
    title: "Complete and delete",
    deps: ["S-003"],
    est: 3,
    needs: ["tester", "security_engineer"],
  },
  { id: "S-006", title: "Import from CSV", deps: ["S-001"], est: 5 },
  { id: "S-007", title: "Colour output", deps: ["S-004"], est: 1 },
  { id: "S-008", title: "README and help text", deps: ["S-005", "S-007"], est: 1 },
];
const eng = (id: string, ms: number): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [
    ...think(ms, `Reading the design and the code ${id} builds on.`, "ls -R src", 0.04),
    { write: `src/${id}.txt`, content: `${id}\n` },
    { commit: `${id}: implement` },
    { emit: "text", text: "Implemented and committed; tests pass." },
  ],
  final: done(`built ${id}`),
});
const turns: FakeTurn[] = [
  {
    when: "The human says",
    steps: [
      ...think(2000, "Reading the facts.", "cat .mozart/product/features.md", 0.03),
      {
        write: ".mozart/product/features.md",
        content:
          "# Features\n\n## F-1 Add, list and complete todos (must)\n- todos persist in a file\n\n## F-2 Import (should)\n- import todos from CSV\n\n## F-3 Tags (should)\n- a todo can have tags; list filters by tag\n",
      },
    ],
    final: `The sprint is going well: **5 of 8 stories** are done. I added **F-3 Tags** to the features as a *should*; please review and approve the features again so the next sprint can plan it.\n\n${block({ status: "done", summary: "status and F-3" })}`,
  },
  // reviewer and triage prompts include the story heading too, so their turns come first
  {
    when: "Role: Tester",
    steps: think(3000, "Running the acceptance checks.", "npm test", 0.02),
    final: block({
      status: "done",
      verdict: "pass",
      summary: "acceptance criteria met",
      findings: ["no test for an empty store"],
    }),
  },
  {
    when: "Role: Security",
    steps: think(2500, "Checking file handling.", "grep -rn writeFile src", 0.02),
    final: block({
      status: "done",
      verdict: "pass",
      summary: "no issues",
      findings: ["paths are not validated against traversal"],
    }),
  },
  {
    when: "Role: Scrum Master",
    steps: think(1500, "Triage: this needs a decision.", "cat .mozart/backlog/stories/S-006.yaml", 0.01),
    final: block({
      status: "blocked",
      summary: "cannot decide",
      escalate: "product",
      questions: ["Should CSV import skip malformed rows or stop?"],
    }),
  },
  {
    when: "# Story S-004:",
    once: true,
    steps: think(
      3000,
      "I need to make bin/todo executable to run the smoke test.",
      "chmod +x bin/todo",
      0.03,
    ),
    final: block({
      status: "blocked",
      summary: "needs chmod",
      questions: ["The smoke test runs bin/todo directly, so it must be executable."],
      permission_requests: ["chmod +x bin/todo"],
    }),
  },
  { ...eng("S-004", 4000), when: "# Story S-004:|needs more work" },
  {
    when: "# Story S-006:",
    steps: [
      ...think(4000, "Parsing CSV with quoted fields.", "node --test", 0.05),
      { emit: "text", text: "The tests fail." },
    ],
    final: "I could not make the CSV tests pass.",
  },
  ...STORIES.filter((s) => !["S-004", "S-006"].includes(s.id)).map((s, i) =>
    eng(s.id, 5000 + (i % 3) * 2500),
  ),
];
writeFileSync(join(dir, ".mozart/demo-scenario.json"), JSON.stringify({ turns } satisfies FakeScenario));

const ctx = await loadContext(dir);
ctx.ledger.writeText(LAYOUT.vision, "# Vision\nA small, fast TODO tool for the terminal.\n");
ctx.ledger.writeText(
  LAYOUT.features,
  "# Features\n\n## F-1 Add, list and complete todos (must)\n- todos persist in a file\n\n## F-2 Import (should)\n- import todos from CSV\n",
);
approve(ctx.ledger, ctx.project, "features");
ctx.ledger.writeText(
  LAYOUT.architecture,
  "# Architecture\n\nOne module per command under `src/`, a JSON store.\n",
);
ctx.ledger.writeText(`${LAYOUT.epics}/E-1.yaml`, "id: E-1\ntitle: Core\nrisk: low\n");
ctx.ledger.appendEvent("design.drafted");
for (const s of STORIES)
  ctx.ledger.writeStory(
    StorySchema.parse({
      id: s.id,
      epic: "E-1",
      title: s.title,
      description: `${s.title} for the todo tool.`,
      acceptance_criteria: [`${s.title.toLowerCase()} works`],
      estimate: s.est,
      depends_on: s.deps,
      needs: s.needs ?? [],
      areas: [`src/${s.id}.txt`],
    }),
  );
const res = recheckBacklog(ctx.rt, ctx.team);
if (res.status !== "planned") throw new Error(res.message);
console.log(
  `Demo project in ${dir}: ${STORIES.length} stories planned; approve the sprint in the dashboard.`,
);
console.log(`  node src/cli/mozart.ts serve --cwd ${dir} --open`);
