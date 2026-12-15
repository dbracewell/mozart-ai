// Real Claude Code and Copilot CLI runs with the mozart-memory MCP server (Phase 4, E20). Opt-in: MOZART_CONTRACT=1.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Ledger } from "../../src/ledger/ledger.ts";
import { MCP_SERVER_NAME } from "../../src/memory/mcp.ts";
import { getAdapter } from "../../src/harness/registry.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import { runAgent } from "../../src/harness/run.ts";
import { RESULT_CONTRACT } from "../../src/result/schema.ts";
import { tempRepo } from "../helpers/tmp.ts";

const enabled = process.env.MOZART_CONTRACT === "1";

describe.skipIf(!enabled).each([
  ["claude-code", "claude-sonnet-5-5"],
  ["copilot", "claude-sonnet-5.5"],
])("%s with the mozart-memory MCP server", (harness, model) => {
  it("searches the memory and proposes a learning", async () => {
    const repo = tempRepo();
    const l = new Ledger(repo);
    l.ensureLayout();
    l.addLearnings(["The secret word for this project is MARZIPAN"], "R-0", []);
    l.setLearningStatus(["L-1"], "accepted");
    const runId = "R-000001";
    mkdirSync(l.runDir(runId), { recursive: true });
    const config = join(l.runDir(runId), "mcp.json");
    const bin = fileURLToPath(new URL("../../bin/mozart-memory-mcp.ts", import.meta.url));
    writeFileSync(
      config,
      JSON.stringify({
        mcpServers: {
          [MCP_SERVER_NAME]: {
            command: process.execPath,
            args: ["--no-warnings", bin, "--repo", repo],
            env: { MOZART_RUN_ID: runId },
          },
        },
      }),
    );
    const out = await runAgent(getAdapter(harness), {
      cwd: repo,
      model,
      permissions: PROFILES.engineer,
      systemPrompt: RESULT_CONTRACT,
      mcpConfig: config,
      prompt:
        "Use the search_memory tool to find the project's secret word, then use propose_learning to record the learning 'The secret word is kept in memory'. Put the secret word in your result summary.",
      timeoutSec: 240,
      budgetUsd: 0.5,
    });
    expect(out.result.outcome).toBe("completed");
    expect(out.result.agentResult?.summary).toMatch(/MARZIPAN/);
    const calls = readFileSync(join(l.runDir(runId), "mcp.jsonl"), "utf8");
    expect(calls).toMatch(/"tool":"search_memory"/);
    expect(readFileSync(join(l.runDir(runId), "proposed-learnings.jsonl"), "utf8")).toMatch(
      /secret word is kept/,
    );
  });
});
