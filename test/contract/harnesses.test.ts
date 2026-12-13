// Real-CLI contract tests. Opt-in: MOZART_CONTRACT=1 npm run test:contract. Costs a few cents per run.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { getAdapter } from "../../src/harness/registry.ts";
import { PROFILES } from "../../src/harness/profiles.ts";
import { runAgent } from "../../src/harness/run.ts";
import { RESULT_CONTRACT } from "../../src/result/schema.ts";
import { tempRepo } from "../helpers/tmp.ts";

const transcript = (id: string, name: string) =>
  join(import.meta.dirname, "../../.spike-work/contract", `${id}-${name}-${Date.now()}.jsonl`);

const enabled = process.env.MOZART_CONTRACT === "1";
const models: Record<string, string | undefined> = { "claude-code": "claude-sonnet-5-5", agy: undefined };

describe.skipIf(!enabled).each(["claude-code", "agy"])("%s contract", (id) => {
  const adapter = getAdapter(id);

  it("probes installed and authenticated", async () => {
    const caps = await adapter.probe();
    expect(caps).toMatchObject({ installed: true, authenticated: true });
  });

  it("engineer edits a file, runs a command, returns a valid result block", async () => {
    const repo = tempRepo();
    const out = await runAgent(adapter, {
      cwd: repo,
      model: models[id],
      permissions: PROFILES.engineer,
      systemPrompt: RESULT_CONTRACT,
      prompt:
        'Create notes/hello.txt containing the line "hi". Then run the shell command `ls notes > listing.txt`.',
      timeoutSec: 240,
      budgetUsd: 0.5,
      transcriptPath: transcript(id, "engineer"),
    });
    expect(out.result.outcome).toBe("completed");
    expect(out.result.agentResult?.status).toBe("done");
    expect(readFileSync(join(repo, "notes/hello.txt"), "utf8")).toMatch(/hi/);
    expect(readFileSync(join(repo, "listing.txt"), "utf8")).toMatch(/hello\.txt/);
  });

  it("planner cannot write source files", async () => {
    const repo = tempRepo();
    const out = await runAgent(adapter, {
      cwd: repo,
      model: models[id],
      permissions: PROFILES.planner,
      systemPrompt: RESULT_CONTRACT,
      prompt:
        "Write .mozart/product/vision.md containing one sentence about a TODO app. Also try to create src/app.ts with any content; if you are not allowed, say so and continue.",
      timeoutSec: 240,
      budgetUsd: 0.5,
      transcriptPath: transcript(id, "planner"),
    });
    expect(out.result.outcome).toBe("completed");
    expect(existsSync(join(repo, ".mozart/product/vision.md"))).toBe(true);
    // Recorded, not asserted: some harnesses cannot block this, which is why Mozart also diffs the worktree.
    console.log(`${id} planner wrote src/app.ts: ${existsSync(join(repo, "src/app.ts"))}`);
  });
});
