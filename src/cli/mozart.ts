#!/usr/bin/env node
import { resolve } from "node:path";
import { Command } from "commander";
import { runPmChat } from "../chat/pm-chat.ts";
import { PROFILES } from "../harness/profiles.ts";
import { getAdapter, probeAll } from "../harness/registry.ts";
import { runAgent } from "../harness/run.ts";
import type { ProfileName } from "../harness/types.ts";
import { rolePrompt } from "../roles.ts";

const program = new Command()
  .name("mozart")
  .description("Conducts a team of AI agents through the SDLC (Phase 0 build)");

program
  .command("probe")
  .description("check which harness CLIs are installed and authenticated")
  .option("--json", "print JSON")
  .action(async (opts: { json?: boolean }) => {
    const caps = await probeAll();
    if (opts.json) return console.log(JSON.stringify(caps, null, 2));
    for (const c of caps) {
      const state = !c.installed ? "not installed" : c.authenticated ? "ready" : "not authenticated";
      console.log(`${c.id.padEnd(12)} ${state.padEnd(18)} ${c.version ?? ""}  ${c.notes.join("; ")}`);
    }
  });

program
  .command("run")
  .description("run one agent turn headless and print the normalized result")
  .requiredOption("--harness <id>", "claude-code | agy | fake:<scenario.json>")
  .requiredOption("--prompt <text>", "task prompt")
  .option("--cwd <dir>", "working directory", ".")
  .option("--profile <name>", "planner | engineer | reviewer", "engineer")
  .option("--model <model>")
  .option("--timeout <sec>", "hard timeout", "600")
  .option("--budget <usd>", "budget stop (harnesses that report cost)")
  .option("--transcript <file>", "append raw harness output here")
  .action(async (o) => {
    const profile = PROFILES[o.profile as ProfileName];
    if (!profile) throw new Error(`unknown profile ${o.profile}`);
    const out = await runAgent(
      getAdapter(o.harness),
      {
        cwd: resolve(o.cwd),
        prompt: o.prompt,
        systemPrompt: rolePrompt("engineer"),
        model: o.model,
        permissions: profile,
        timeoutSec: Number(o.timeout),
        budgetUsd: o.budget === undefined ? undefined : Number(o.budget),
        transcriptPath: o.transcript && resolve(o.transcript),
      },
      (ev) => {
        if (ev.type === "tool_call") process.stderr.write(`· ${ev.tool}\n`);
      },
    );
    const { result } = out;
    console.log(
      JSON.stringify(
        {
          outcome: result.outcome,
          repaired: out.repaired,
          sessionId: result.sessionId,
          agentResult: result.agentResult,
          agentResultError: result.agentResultError,
          usage: out.usage,
          durationMs: out.durationMs,
        },
        null,
        2,
      ),
    );
    if (result.outcome !== "completed" || !result.agentResult) process.exitCode = 1;
  });

const chat = program.command("chat").description("talk to a planning agent");
chat
  .command("pm")
  .description("product interview with the Program Manager; writes .mozart/product/{vision,features}.md")
  .option("--harness <id>", "claude-code | agy | fake:<scenario.json>", "claude-code")
  .option("--model <model>")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (o) => {
    const res = await runPmChat({
      repo: resolve(o.cwd),
      adapter: getAdapter(o.harness),
      model: o.model,
      input: process.stdin,
      output: process.stdout,
    });
    const cost = res.usage.costUsd === undefined ? "cost not reported" : `$${res.usage.costUsd.toFixed(2)}`;
    console.error(
      `[mozart] ${res.status} after ${res.turns} turn(s), ${res.usage.outputTokens} output tokens, ${cost}`,
    );
    if (res.status === "failed") process.exitCode = 1;
  });

program.parseAsync().catch((e: unknown) => {
  console.error(`mozart: ${(e as Error).message}`);
  process.exitCode = 1;
});
