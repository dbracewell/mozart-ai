// Spike: real engineers on parallel worktrees, merged in dependency order, with a provoked conflict
// resolved by an engineer run in a fresh worktree.
//
//   S-1 Shout the greeting        (src/greet.js)   wave 1  ┐ same line → conflict
//   S-2 Custom greeting word      (src/greet.js)   wave 1  ┘
//   S-3 Add farewell              depends on S-1, S-2      wave 2
//
//   node spikes/parallel-merge.ts [--harness claude-code] [--budget 3]
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  finishConflictResolution,
  mergeStory,
  prepareConflictResolution,
  runShell,
  type MergeOutcome,
} from "../src/git/merge.ts";
import {
  commitAll,
  createStoryWorktree,
  ensureIntegrationBranch,
  removeWorktree,
  unprefixedCommits,
  type StoryWorktree,
} from "../src/git/worktree.ts";
import { PROFILES } from "../src/harness/profiles.ts";
import { getAdapter } from "../src/harness/registry.ts";
import { runAgent, type AgentRunOutcome } from "../src/harness/run.ts";
import { rolePrompt } from "../src/roles.ts";
import { analyzeGraph, conflictRisks } from "../src/scheduler/waves.ts";
import { arg, createToyRepo, fmtCost, REPO_ROOT, SPIKE_ROOT } from "./toy.ts";

const HARNESS = arg("harness", "claude-code");
const BUDGET = Number(arg("budget", "3"));
const MODEL = HARNESS === "claude-code" ? "claude-sonnet-5-5" : undefined;
const INT = "mozart/integration";
const TEST = "npm test --silent";

interface Story {
  id: string;
  title: string;
  depends_on: string[];
  areas: string[];
  acceptance_criteria: string[];
}

const STORIES: Story[] = [
  {
    id: "S-1",
    title: "Shout the greeting",
    depends_on: [],
    areas: ["src/greet.js"],
    acceptance_criteria: [
      'greet(name) returns the greeting in upper case: greet("Ada") === "HELLO, ADA!"',
      "Tests in test/greet.test.js are updated and npm test passes",
    ],
  },
  {
    id: "S-2",
    title: "Custom greeting word",
    depends_on: [],
    areas: ["src/greet.js"],
    acceptance_criteria: [
      'greet(name, word = "Hello") uses word instead of "Hello": greet("Ada", "Hi") === "Hi, Ada!"',
      'greet("Ada") is unchanged when no word is given',
      "Tests in test/greet.test.js are updated and npm test passes",
    ],
  },
  {
    id: "S-3",
    title: "Add farewell",
    depends_on: ["S-1", "S-2"],
    areas: ["src/farewell.js"],
    acceptance_criteria: [
      "src/farewell.js exports farewell(name) in the same style as greet in src/greet.js (same casing rules)",
      "test/farewell.test.js covers it and npm test passes",
    ],
  },
];

const TOY = {
  "src/greet.js": "export function greet(name) {\n  return `Hello, ${name}!`;\n}\n",
  "test/greet.test.js":
    "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { greet } from '../src/greet.js';\n\ntest('greet', () => assert.equal(greet('Ada'), 'Hello, Ada!'));\n",
};

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = join(SPIKE_ROOT, "results", `merge-${HARNESS}-${stamp}`);
mkdirSync(outDir, { recursive: true });
const repo = createToyRepo(join(REPO_ROOT, `merge-${HARNESS}`), TOY);
await ensureIntegrationBranch(repo, INT);

const log: Record<string, unknown>[] = [];
let spent = 0;
const t0 = Date.now();
const elapsed = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
const say = (s: string) => console.log(`[${elapsed().padStart(6)}] ${s}`);

function storyPrompt(s: Story): string {
  return `Story ${s.id}: ${s.title}\n\nAcceptance criteria:\n- ${s.acceptance_criteria.join("\n- ")}`;
}

async function engineer(s: Story, cwd: string, prompt: string, label: string): Promise<AgentRunOutcome> {
  if (spent > BUDGET) throw new Error(`budget $${BUDGET} reached`);
  say(`${s.id} ${label}: started`);
  const out = await runAgent(getAdapter(HARNESS), {
    cwd,
    prompt,
    systemPrompt: rolePrompt("engineer"),
    model: MODEL,
    permissions: PROFILES.engineer,
    timeoutSec: 600,
    stallSec: 240,
    budgetUsd: 1,
    transcriptPath: join(outDir, `${s.id}-${label}.jsonl`),
  });
  spent += out.usage.costUsd ?? 0;
  const r = out.result;
  say(
    `${s.id} ${label}: ${r.outcome}, result=${r.agentResult?.status ?? r.agentResultError}, ${(out.durationMs / 1000).toFixed(1)}s, ${fmtCost(out.usage.costUsd)}`,
  );
  log.push({
    story: s.id,
    label,
    outcome: r.outcome,
    status: r.agentResult?.status,
    repaired: out.repaired,
    durationMs: out.durationMs,
    costUsd: out.usage.costUsd,
  });
  return out;
}

async function finish(wt: StoryWorktree): Promise<void> {
  await commitAll(wt.path, `${wt.story.id}: ${wt.story.title}`);
  const bad = await unprefixedCommits(repo, INT, wt.branch, wt.story.id);
  if (bad.length) say(`${wt.story.id}: commits without the story prefix: ${JSON.stringify(bad)}`);
  log.push({ story: wt.story.id, unprefixedCommits: bad });
}

async function merge(wt: StoryWorktree): Promise<MergeOutcome> {
  const r = await mergeStory(repo, wt, { integration: INT, testCommand: TEST });
  say(`${wt.story.id} merge: ${r.status}${r.status === "conflict" ? ` in ${r.files.join(", ")}` : ""}`);
  log.push({ story: wt.story.id, merge: r.status, ...(r.status === "conflict" ? { files: r.files } : {}) });
  return r;
}

// Plan checks.
const graph = analyzeGraph(STORIES);
const risks = conflictRisks(STORIES);
say(
  `waves: ${JSON.stringify(graph.waves)}; conflict risks: ${JSON.stringify(risks)} (accepted for this spike)`,
);

let conflictSeen = false;
for (const [w, wave] of graph.waves.entries()) {
  const stories = wave.map((id) => STORIES.find((s) => s.id === id)!);
  const wts = await Promise.all(stories.map((s) => createStoryWorktree(repo, s, INT)));
  const waveStart = Date.now();
  const runs = await Promise.all(
    wts.map((wt, i) => engineer(stories[i]!, wt.path, storyPrompt(stories[i]!), "build")),
  );
  const wall = Date.now() - waveStart;
  const sum = runs.reduce((a, r) => a + r.durationMs, 0);
  say(`wave ${w + 1}: wall ${(wall / 1000).toFixed(1)}s vs ${(sum / 1000).toFixed(1)}s sequential`);
  log.push({ wave: w + 1, stories: wave, wallMs: wall, sumMs: sum });

  for (const wt of wts) await finish(wt);
  for (const [i, wt] of wts.entries()) {
    let r = await merge(wt);
    if (r.status === "conflict") {
      conflictSeen = true;
      const task = await prepareConflictResolution(repo, stories[i]!, wt, INT);
      await engineer(stories[i]!, task.worktree.path, task.prompt, "resolve");
      const left = await finishConflictResolution(task.worktree);
      if (left.length) throw new Error(`markers left in ${left.join(", ")}`);
      r = await merge(task.worktree);
      await removeWorktree(repo, task.worktree);
    } else await removeWorktree(repo, wt);
    if (r.status !== "merged")
      throw new Error(`${wt.story.id} did not merge: ${JSON.stringify(r).slice(0, 500)}`);
  }
}

// Final check: integration as a whole passes its tests and has every story's behaviour.
const check = join(REPO_ROOT, `merge-${HARNESS}-check`);
execFileSync("git", ["worktree", "add", "-q", "--detach", check, INT], { cwd: repo });
const tests = await runShell(check, TEST);
const behaviour = await runShell(
  check,
  `node -e "import('./src/greet.js').then(m=>console.log(JSON.stringify([m.greet('Ada'), m.greet('Ada','Hi')])))"`,
);
execFileSync("git", ["worktree", "remove", "--force", check], { cwd: repo });
const graphLog = execFileSync("git", ["log", "--graph", "--format=%s", INT], { cwd: repo }).toString();

say(`integration tests: ${tests.code === 0 ? "pass" : "FAIL"}; greet: ${behaviour.output.trim()}`);
console.log(`\n${graphLog}`);
const summary = {
  harness: HARNESS,
  conflictSeen,
  integrationTestsPass: tests.code === 0,
  greet: behaviour.output.trim(),
  totalS: (Date.now() - t0) / 1000,
  spentUsd: spent,
  log,
  graphLog,
};
writeFileSync(join(outDir, "results.json"), JSON.stringify(summary, null, 2));
console.log(`spent ${fmtCost(spent)}; repo ${repo}; results in ${outDir}`);
