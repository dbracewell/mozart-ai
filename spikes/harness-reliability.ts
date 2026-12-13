// Spike: drive each harness headless on a small story, N times, and measure how reliably we get
// a valid result block, whether the agent's claims hold (Mozart re-runs the tests itself), latency,
// tokens and cost. Then check the repair turn: a run without the result contract, repaired via resume.
//
//   node spikes/harness-reliability.ts [--runs 5] [--harness claude-code,agy] [--budget 5]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runShell } from "../src/git/merge.ts";
import { writeViolations, PROFILES } from "../src/harness/profiles.ts";
import { getAdapter } from "../src/harness/registry.ts";
import { runAgent } from "../src/harness/run.ts";
import { rolePrompt } from "../src/roles.ts";
import { arg, createToyRepo, fmtCost, REPO_ROOT, SPIKE_ROOT } from "./toy.ts";

const RUNS = Number(arg("runs", "5"));
const HARNESSES = arg("harness", "claude-code,agy").split(",");
const BUDGET = Number(arg("budget", "5"));
const MODELS: Record<string, string | undefined> = { "claude-code": "claude-sonnet-5-5", agy: undefined };

const STORY = `Story S-001: Add a slugify helper.

Acceptance criteria:
- src/slug.js exports a function slugify(text) that lowercases text, replaces every run of characters
  other than a-z and 0-9 with a single "-", and trims leading and trailing "-".
- slugify("Hello, World!") returns "hello-world"; slugify("  --A  b--  ") returns "a-b".
- test/slug.test.js covers these cases using node:test, and \`npm test\` passes.`;

const TOY = {
  "src/index.js": "export const version = '0.0.1';\n",
  "test/index.test.js":
    "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { version } from '../src/index.js';\n\ntest('version', () => assert.equal(version, '0.0.1'));\n",
};

interface Row {
  harness: string;
  run: number;
  kind: "story" | "repair";
  outcome: string;
  resultSource: "first_turn" | "repaired" | "missing";
  status?: string;
  claimedTests?: string;
  verifiedTests: boolean;
  violations: string[];
  durationS: number;
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
  error?: string;
}

const rows: Row[] = [];
let spent = 0;
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = join(SPIKE_ROOT, "results", `harness-${stamp}`);
mkdirSync(outDir, { recursive: true });

async function once(harness: string, run: number, kind: Row["kind"]): Promise<Row> {
  const repo = createToyRepo(join(REPO_ROOT, "harness", `${harness}-${kind}-${run}`), TOY);
  const out = await runAgent(getAdapter(harness), {
    cwd: repo,
    prompt: kind === "story" ? STORY : `${STORY}\n\nWhen you are done, say briefly what you did.`,
    // The repair check leaves out the result contract so the first turn (almost) never has a block.
    systemPrompt: kind === "story" ? rolePrompt("engineer") : undefined,
    model: MODELS[harness],
    permissions: PROFILES.engineer,
    timeoutSec: 600,
    stallSec: 240,
    budgetUsd: 1,
    transcriptPath: join(outDir, `${harness}-${kind}-${run}.jsonl`),
  });
  const r = out.result;
  const verify = await runShell(repo, "test -f test/slug.test.js && npm test --silent", 120);
  const t = r.agentResult?.tests;
  const row: Row = {
    harness,
    run,
    kind,
    outcome: r.outcome,
    resultSource: !r.agentResult ? "missing" : out.repaired ? "repaired" : "first_turn",
    status: r.agentResult?.status,
    claimedTests: t ? `${t.ran ? "ran" : "not run"} ${t.passed ?? "?"}/${t.failed ?? "?"} failed` : undefined,
    verifiedTests: verify.code === 0,
    violations: await writeViolations(repo, PROFILES.engineer),
    durationS: Math.round(out.durationMs / 100) / 10,
    inputTokens: out.usage.inputTokens,
    outputTokens: out.usage.outputTokens,
    costUsd: out.usage.costUsd,
    error: r.agentResultError ?? (r.outcome !== "completed" ? r.stderr.slice(0, 300) : undefined),
  };
  spent += out.usage.costUsd ?? 0;
  return row;
}

function print(row: Row): void {
  console.log(
    [
      row.harness.padEnd(11),
      `${row.kind}#${row.run}`.padEnd(9),
      row.outcome.padEnd(10),
      row.resultSource.padEnd(10),
      (row.status ?? "-").padEnd(11),
      `tests:${row.verifiedTests ? "ok" : "FAIL"}`.padEnd(10),
      `${row.durationS}s`.padEnd(7),
      `${row.outputTokens}out`.padEnd(8),
      fmtCost(row.costUsd),
      row.error ? ` ! ${row.error.split("\n")[0]}` : "",
    ].join(" "),
  );
}

for (const harness of HARNESSES) {
  const caps = await getAdapter(harness).probe();
  console.log(
    `\n== ${harness} ${caps.version ?? ""} (${caps.authenticated ? "authenticated" : "NOT authenticated"})`,
  );
  if (!caps.installed || !caps.authenticated) continue;
  const plan: [Row["kind"], number][] = [
    ...Array.from({ length: RUNS }, (_, i): [Row["kind"], number] => ["story", i + 1]),
    ["repair", 1],
  ];
  for (const [kind, run] of plan) {
    if (spent > BUDGET) {
      console.log(`budget of $${BUDGET} reached ($${spent.toFixed(2)}), stopping`);
      break;
    }
    const row = await once(harness, run, kind);
    rows.push(row);
    print(row);
  }
}

const summary = HARNESSES.map((h) => {
  const s = rows.filter((r) => r.harness === h && r.kind === "story");
  const n = s.length || 1;
  const durations = s.map((r) => r.durationS).sort((a, b) => a - b);
  const costs = s.flatMap((r) => (r.costUsd === undefined ? [] : [r.costUsd]));
  return {
    harness: h,
    runs: s.length,
    completed: s.filter((r) => r.outcome === "completed").length,
    resultFirstTurn: s.filter((r) => r.resultSource === "first_turn").length,
    resultAfterRepair: s.filter((r) => r.resultSource === "repaired").length,
    statusDone: s.filter((r) => r.status === "done").length,
    testsVerified: s.filter((r) => r.verifiedTests).length,
    claimMismatch: s.filter((r) => r.status === "done" && !r.verifiedTests).length,
    medianDurationS: durations[Math.floor((durations.length - 1) / 2)],
    avgOutputTokens: Math.round(s.reduce((a, r) => a + r.outputTokens, 0) / n),
    avgCostUsd: costs.length ? costs.reduce((a, b) => a + b, 0) / costs.length : undefined,
    repairCheck: rows.find((r) => r.harness === h && r.kind === "repair")?.resultSource,
  };
});

writeFileSync(
  join(outDir, "results.json"),
  JSON.stringify({ stamp, rows, summary, spentUsd: spent }, null, 2),
);
console.log("\n" + JSON.stringify(summary, null, 2));
console.log(`\nspent ${fmtCost(spent)} (reported cost only); results in ${outDir}`);
