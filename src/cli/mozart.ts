#!/usr/bin/env node
import { NOTES_CAP, notesFor } from "../memory/prompt-notes.ts";
import { composeSystemPrompt, MCP_HARNESSES } from "../workflow/runner.ts";
import { runRetro } from "../workflow/retro.ts";
import { LedgerIndex } from "../ledger/index.ts";
import { DOC_KINDS, type DocKind } from "../memory/search.ts";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Command } from "commander";
import { runPmChat } from "../chat/pm-chat.ts";
import { readFileSync } from "node:fs";
import { loadTeam, ROLE } from "../config/team.ts";
import type { HarnessEvent } from "../harness/types.ts";
import { Ledger } from "../ledger/ledger.ts";
import type { RunRecord } from "../ledger/schemas.ts";
import { checkBacklog, renderPlan } from "../workflow/backlog.ts";
import { addProject, portfolioSummary, removeProject } from "../portfolio.ts";
import { leaderboard, renderLeaderboard } from "../report/leaderboard.ts";
import { PortfolioServer } from "../server/portfolio.ts";
import { computeMetrics } from "../report/metrics.ts";
import { facts, writeReport } from "../report/report.ts";
import { renderBoard, renderStatus, statusView } from "../report/views.ts";
import { forwardToServe, Serve } from "../server/serve.ts";
import { Engine } from "../workflow/engine.ts";
import { approve, type GateName } from "../workflow/gates.ts";
import { allowStory, answerStory, cancelStory, markDone, retryStory } from "../workflow/human.ts";
import { planProject, recheckBacklog } from "../workflow/planning.ts";
import { checkTracker, publishBacklog, pullBacklog, usesTracker } from "../workflow/tracker.ts";
import {
  changeSprint,
  dropStories,
  ledgerTarget,
  type SprintChangeResult,
} from "../workflow/sprint-change.ts";
import { describeEvent, loadContext, type CliContext } from "./runtime.ts";
import { initProject } from "../init.ts";
import { DEFAULT_IMAGE, loadProjectConfig, parseProjectConfig } from "../config/project.ts";
import {
  ConfigError,
  findSetting,
  parseSettingValue,
  renderSetting,
  renderSettings,
  runConfigWizard,
  settingRows,
  writeSettings,
} from "../config/settings.ts";
import { createInterface } from "node:readline";
import { claudeToken, defaultClaudeTokenFile, dockerStatus } from "../harness/container.ts";
import { fileURLToPath } from "node:url";
import { checkRemote } from "../git/providers/index.ts";
import { builtinProfile } from "../harness/profiles.ts";
import { getAdapter, HARNESS_IDS, probeAll } from "../harness/registry.ts";
import {
  applyRoleChanges,
  initTeamFile,
  roleSetting,
  runTeamEditor,
  teamFilePath,
  type HarnessChoice,
} from "../config/team-edit.ts";
import { runAgent } from "../harness/run.ts";
import { rolePrompt } from "../roles.ts";

const program = new Command().name("mozart").description("Conducts a team of AI agents through the SDLC");

program
  .command("init")
  .description("set up .mozart/ and the integration branch in a git repository")
  .option("--cwd <dir>", "project directory", ".")
  .option("--test-command <cmd>", "the project's test command (detected if omitted)")
  .option("--provider <id>", "where stories merge: local | github | gitlab | gitea", "")
  .option("--tracker <id>", "where epics and stories live: local | github (issues)", "")
  .action(async (o: { cwd: string; testCommand?: string; provider: string; tracker: string }) => {
    const providers = ["local", "github", "gitlab", "gitea"] as const;
    const provider = providers.find((p) => p === o.provider);
    if (o.provider && !provider) {
      console.error(`--provider must be one of ${providers.join(", ")}`);
      process.exitCode = 2;
      return;
    }
    const tracker = (["local", "github"] as const).find((t) => t === o.tracker);
    if (o.tracker && !tracker) {
      console.error("--tracker must be one of local, github");
      process.exitCode = 2;
      return;
    }
    const repo = resolve(o.cwd);
    const res = await initProject(repo, { testCommand: o.testCommand, provider, tracker });
    console.log(
      res.created ? `Initialized Mozart for ${res.config.project}.` : "Mozart is already set up here.",
    );
    for (const n of res.notes) console.log(`- ${n}`);
    if (addProject(repo)) console.log("- Added to your portfolio (`mozart portfolio`).");
    if (res.config.git.provider !== "local") {
      const check = await checkRemote(repo, res.config);
      for (const l of check.lines) console.log(`- ${l}`);
      if (!check.ok) console.log("Fix the problems above, then `mozart remote check`.");
    }
    if (res.config.tracker.provider !== "local") {
      const check = await checkTracker(new Ledger(repo), res.config);
      for (const l of check.lines) console.log(`- ${l}`);
      if (!check.ok) console.log("Fix the problems above, then `mozart tracker check`.");
    }
    if (res.created) console.log("Next: `mozart chat pm` to define the product.");
  });

program
  .command("remote")
  .description("the git hosting provider")
  .command("check")
  .description("check the forge CLI, the remote, and push the integration branch if it is missing")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (o: { cwd: string }) => {
    const repo = resolve(o.cwd);
    const check = await checkRemote(repo, loadProjectConfig(repo));
    for (const l of check.lines) console.log(l);
    if (!check.ok) process.exitCode = 1;
  });

const tracker = program
  .command("tracker")
  .description("where the epics and stories live (tracker.provider: local or github)");
tracker
  .command("check")
  .description("check the tracker's CLI and what it holds")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (o: { cwd: string }) => {
    const { ledger, project } = await loadContext(resolve(o.cwd));
    const check = await checkTracker(ledger, project);
    for (const l of check.lines) console.log(l);
    if (!check.ok) process.exitCode = 1;
  });
tracker
  .command("sync")
  .description("read edits made to the GitHub issues, and write what is not on GitHub yet")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (o: { cwd: string }) => {
    const ctx = await loadContext(resolve(o.cwd));
    if (!usesTracker(ctx.project))
      throw new Error(
        "tracker.provider is local: nothing to sync (`mozart config tracker.provider github` moves the backlog to GitHub issues)",
      );
    if (await served(ctx.ledger, "tracker-sync", {})) return;
    await withLock(ctx.ledger, "tracker sync", async () => {
      await pullBacklog(ctx.ledger, ctx.project, ctx.team, (l) => console.log(l));
      if (await publish(ctx)) console.log("The issues and Mozart agree.");
      else process.exitCode = 1;
    });
  });

const team = program
  .command("team")
  .description(
    "show the team (built-in default merged with .mozart/team.yaml); init, set, edit or models change it",
  )
  .option("--cwd <dir>", "project directory", ".")
  .option("--no-probe", "skip checking the harness CLIs")
  .action(async (o: { cwd: string; probe: boolean }) => {
    const team = loadTeam(resolve(o.cwd));
    const caps = o.probe ? await probeAll() : [];
    console.log(`Team ${team.name}: up to ${team.maxParallelRuns} runs in parallel`);
    for (const a of team.agents) {
      const c = caps.find((x) => x.id === a.harness);
      const state =
        !o.probe || a.harness.startsWith("fake:")
          ? ""
          : !c?.installed
            ? "  [not installed]"
            : c.authenticated
              ? ""
              : "  [not authenticated]";
      console.log(
        `  ${a.name.padEnd(20)} ${a.role.padEnd(18)} ${a.harness}${a.model ? `/${a.model}` : ""} (${a.profile.name})${state}`,
      );
    }
  });
team
  .command("init")
  .description("write .mozart/team.yaml with the default team's roles (count, harness, model) to edit")
  .option("--cwd <dir>", "project directory", ".")
  .action((o: { cwd: string }) => {
    const repo = resolve(o.cwd);
    console.log(
      initTeamFile(repo)
        ? `Wrote ${teamFilePath(repo)}: change a role with \`mozart team set\` or \`mozart team edit\`.`
        : `${teamFilePath(repo)} already exists: change it with \`mozart team set\` or \`mozart team edit\`.`,
    );
    restartNote(repo);
  });
team
  .command("set")
  .description("change a role's harness, model or agent count in .mozart/team.yaml")
  .argument("<role>", "a role key, e.g. engineer, tester, security_engineer, devops")
  .option("--harness <id>", "claude-code | agy | codex | opencode | copilot")
  .option("--model <name>", 'a model the harness offers (`mozart team models`); "" for its default')
  .option("--count <n>", "how many agents (0 turns an optional role off)")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (role: string, o: { harness?: string; model?: string; count?: string; cwd: string }) => {
    const repo = resolve(o.cwd);
    if (o.harness === undefined && o.model === undefined && o.count === undefined)
      throw new Error("give --harness, --model or --count");
    const count = o.count === undefined ? undefined : Number(o.count);
    if (count !== undefined && !Number.isInteger(count))
      throw new Error(`--count ${o.count}: not a whole number`);
    const cfg = applyRoleChanges(repo, { [role]: { harness: o.harness, model: o.model, count } });
    const r = roleSetting(cfg, role);
    console.log(`${role}: ${r.count} × ${r.harness}${r.model ? `/${r.model}` : " (default model)"}`);
    if (r.model) {
      const models = (await getAdapter(r.harness).models?.()) ?? [];
      if (models.length && !models.includes(r.model))
        console.log(
          `note: ${r.harness} does not list "${r.model}" (\`mozart team models ${r.harness}\` lists them)`,
        );
    }
    restartNote(repo);
  });
team
  .command("edit")
  .description("walk through the roles: pick each one's harness, model and agent count")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (o: { cwd: string }) => {
    const repo = resolve(o.cwd);
    const harnesses = await harnessChoices();
    const rl = createInterface({ input: process.stdin, terminal: process.stdin.isTTY });
    const lines = rl[Symbol.asyncIterator]();
    const ask = async (q: string): Promise<string> => {
      process.stdout.write(q);
      const next = await lines.next();
      if (next.done) throw new Error("input ended: nothing saved");
      return next.value;
    };
    const r = await runTeamEditor(repo, harnesses, { ask, print: (l) => console.log(l) }).finally(() =>
      rl.close(),
    );
    if (r.saved) restartNote(repo);
  });
team
  .command("models")
  .description("list the harnesses, whether each is ready, and the models it offers")
  .argument("[harness]", "only this harness")
  .option("--json", "print as JSON")
  .action(async (only: string | undefined, o: { json?: boolean }) => {
    const all = await harnessChoices(only);
    if (o.json) return console.log(JSON.stringify(all, null, 2));
    for (const h of all) {
      console.log(`${h.id}  ${h.ready ? "ready" : `not ready${h.note ? ` (${h.note})` : ""}`}`);
      console.log(h.models.length ? h.models.map((m) => `  ${m}`).join("\n") : "  (lists no models)");
    }
  });

/** Each harness (or one), whether it is ready, and the models it lists. */
async function harnessChoices(only?: string): Promise<HarnessChoice[]> {
  const ids = only ? [only] : [...HARNESS_IDS];
  return Promise.all(
    ids.map(async (id) => {
      const a = getAdapter(id);
      const [caps, models] = await Promise.all([a.probe(), a.models?.() ?? Promise.resolve([])]);
      const ready = caps.installed && caps.authenticated !== false;
      const note = !caps.installed
        ? "not installed"
        : caps.authenticated === false
          ? "not signed in"
          : undefined;
      return { id, ready, note, models: caps.installed ? models : [] };
    }),
  );
}

function restartNote(repo: string): void {
  const held = new Ledger(repo).lockOwner();
  if (held)
    console.log(`mozart ${held.command} (pid ${held.pid}) is running: restart it to use the new team.`);
}

program
  .command("probe")
  .description("check which harness CLIs are installed and authenticated")
  .option("--json", "print JSON")
  .option("--cwd <dir>", "project directory (for the Docker isolation check)", ".")
  .action(async (opts: { json?: boolean; cwd: string }) => {
    const caps = await probeAll();
    const docker = await dockerProbe(resolve(opts.cwd));
    if (opts.json) return console.log(JSON.stringify({ harnesses: caps, docker }, null, 2));
    for (const c of caps) {
      const state = !c.installed ? "not installed" : c.authenticated ? "ready" : "not authenticated";
      console.log(`${c.id.padEnd(12)} ${state.padEnd(18)} ${c.version ?? ""}  ${c.notes.join("; ")}`);
    }
    console.log(
      `${"docker".padEnd(12)} ${(docker.ok ? "ready" : "not ready").padEnd(18)} ${docker.notes.join("; ")}`,
    );
  });

/** Docker isolation readiness: daemon, image, Claude token (presence only, never its value). */
async function dockerProbe(repo: string): Promise<{ ok: boolean; isolation: string; notes: string[] }> {
  let ex = parseProjectConfig({ project: "x" }).execution;
  try {
    ex = loadProjectConfig(repo).execution;
  } catch {
    // not a Mozart project: defaults
  }
  const st = await dockerStatus(ex.image);
  const notes = [`isolation: ${ex.isolation}`, st.ok ? `daemon ${st.server}, image ${ex.image}` : st.reason!];
  const tokenNeeded = ex.harnesses.includes("claude-code");
  if (tokenNeeded)
    notes.push(
      claudeToken(ex)
        ? "Claude token found"
        : `no Claude token ($${ex.claude_token_env} or ${ex.claude_token_file ?? defaultClaudeTokenFile().replace(homedir(), "~")}): run \`claude setup-token\` and save it there`,
    );
  return { ok: st.ok && (!tokenNeeded || !!claudeToken(ex)), isolation: ex.isolation, notes };
}

program
  .command("image")
  .description("the agent image for Docker isolation")
  .command("build")
  .description("build the agent image (config/docker/Dockerfile) with the pinned harness CLIs")
  .option("--cwd <dir>", "project directory (its execution.image is the tag)", ".")
  .option("--tag <image>", "image tag (default: execution.image)")
  .action(async (o: { cwd: string; tag?: string }) => {
    let tag = o.tag;
    if (!tag)
      try {
        tag = loadProjectConfig(resolve(o.cwd)).execution.image;
      } catch {
        tag = DEFAULT_IMAGE;
      }
    const dir = fileURLToPath(new URL("../../config/docker/", import.meta.url));
    console.log(`Building ${tag} from ${dir}Dockerfile ...`);
    const code = await new Promise<number | null>((done) =>
      spawn("docker", ["build", "-t", tag, dir], { stdio: "inherit" }).on("close", done),
    );
    if (code !== 0) {
      console.error(`docker build failed (exit ${code})`);
      process.exitCode = 1;
    }
  });

program
  .command("agent")
  .description("run one agent turn headless and print the normalized result (debugging)")
  .requiredOption("--harness <id>", "claude-code | agy | fake:<scenario.json>")
  .requiredOption("--prompt <text>", "task prompt")
  .option("--cwd <dir>", "working directory", ".")
  .option("--profile <name>", "planner | engineer | reviewer | auditor | writer | devops", "engineer")
  .option("--model <model>")
  .option("--timeout <sec>", "hard timeout", "600")
  .option("--budget <usd>", "budget stop (harnesses that report cost)")
  .option("--transcript <file>", "append raw harness output here")
  .action(async (o) => {
    const profile = builtinProfile(o.profile);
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
  .description(
    "talk with the Program Manager: a product interview first (writes .mozart/product/), then status and changes",
  )
  .option(
    "--harness <id>",
    "claude-code | agy | codex | opencode | copilot | fake:<scenario.json>",
    "claude-code",
  )
  .option("--model <model>")
  .option("--cwd <dir>", "project directory", ".")
  .option("--brief <file>", "draft from a written brief instead of interviewing")
  .option("--continue", "carry on the last conversation (also the dashboard's) instead of starting a new one")
  .action(async (o) => {
    const repo = resolve(o.cwd);
    // Use the team's PM settings when the project is set up and no harness/model was given.
    let harness: string = o.harness;
    let model: string | undefined = o.model;
    if (new Ledger(repo).exists() && o.harness === "claude-code" && !o.model) {
      const pm = loadTeam(repo).agents.find((a) => a.role === ROLE.pm);
      if (pm) ({ harness, model } = pm);
    }
    const adapter = getAdapter(harness);
    const res = await runPmChat({
      repo,
      adapter,
      model,
      input: process.stdin,
      output: process.stdout,
      brief: o.brief === undefined ? undefined : readFileSync(resolve(o.brief), "utf8"),
      continue: !!o.continue,
      facts: new Ledger(repo).exists()
        ? () => {
            const ledger = new Ledger(repo);
            return facts(ledger, computeMetrics(ledger));
          }
        : undefined,
    });
    const basis = res.usage.costUsd === undefined ? undefined : (await adapter.probe()).costBasis;
    const cost =
      res.usage.costUsd === undefined
        ? "cost not reported"
        : `$${res.usage.costUsd.toFixed(2)}${basis === "notional" ? " notional (subscription, list price)" : ""}`;
    console.error(
      `[mozart] ${res.status} after ${res.turns} turn(s), ${res.usage.outputTokens} output tokens, ${cost}`,
    );
    if (res.status === "failed") process.exitCode = 1;
  });

program
  .command("approve")
  .description("approve a gate: features (G1), design (G2), sprint (G3)")
  .argument("<gate>", "features | design | sprint")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (gate: string, o: { cwd: string }) => {
    if (!["features", "design", "sprint"].includes(gate)) throw new Error(`unknown gate "${gate}"`);
    const { ledger, project } = await loadContext(resolve(o.cwd));
    if (await served(ledger, "approve", { gate })) return;
    console.log(approve(ledger, project, gate as GateName));
  });

program
  .command("plan")
  .description("design (Tech Manager) and backlog (Scrum Master) for the approved features")
  .option("--cwd <dir>", "project directory", ".")
  .option("--redo <step>", "re-run a step: design | backlog")
  .option("--next", "plan the next sprint (new features, open follow-ups, unfinished stories)")
  .option("--check", "re-validate hand-edited backlog files without running agents")
  .option("--show", "print the current plan")
  .action(async (o: { cwd: string; redo?: string; next?: boolean; check?: boolean; show?: boolean }) => {
    const repo = resolve(o.cwd);
    if (o.redo && o.redo !== "design" && o.redo !== "backlog")
      throw new Error(`--redo takes design or backlog`);
    if (!o.show && !o.check && !o.redo) {
      const fwd = await forwardToServe(new Ledger(repo), "plan", { next: !!o.next });
      if (fwd !== undefined) return console.log(fwd);
    }
    const ctx = await loadContext(repo, { probe: !o.show && !o.check, onEvent: progress });
    if (o.show) {
      const sprint = ctx.ledger.currentSprint();
      const check = checkBacklog(ctx.ledger, ctx.project, ctx.team);
      console.log(
        renderPlan(ctx.ledger.stories(), sprint, check.acceptedRisks) || "No plan yet: run `mozart plan`.",
      );
      return;
    }
    ctx.ledger.acquireLock("plan");
    try {
      if (o.check) await pullBacklog(ctx.ledger, ctx.project, ctx.team, (l) => console.log(l));
      const res = o.check
        ? recheckBacklog(ctx.rt, ctx.team)
        : await planProject(ctx.rt, ctx.team, {
            redo: o.redo as "design" | "backlog" | undefined,
            next: o.next,
            log: (l) => console.log(l),
          });
      for (const w of res.warnings) console.log(`warning: ${w}`);
      console.log(res.message);
      if (res.status === "failed") process.exitCode = 1;
      else await publish(ctx);
    } finally {
      ctx.ledger.releaseLock();
    }
  });

const ids = (v?: string): string[] =>
  (v ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

program
  .command("change")
  .description(
    "change the current sprint: the Scrum Master amends, replaces or adds stories, or pulls in follow-ups",
  )
  .argument("[request...]", 'what to change, e.g. "S-003 should also export CSV"')
  .option("--cwd <dir>", "project directory", ".")
  .option(
    "--story <ids>",
    "comma-separated stories the request is about (pulled into the sprint if outside it)",
  )
  .option("--follow-up <ids>", "comma-separated open follow-ups to do in this sprint")
  .option("--drop <ids>", "comma-separated stories that have not started: back to the backlog (no agent)")
  .action(async (words: string[], o: { cwd: string; story?: string; followUp?: string; drop?: string }) => {
    const repo = resolve(o.cwd);
    const body = {
      request: words.join(" ").trim(),
      stories: ids(o.story),
      followUps: ids(o.followUp),
      drop: ids(o.drop),
    };
    if (!body.request && !body.followUps.length && !body.drop.length)
      throw new Error('say what to change (mozart change "..."), or use --follow-up or --drop');
    const fwd = await forwardToServe(new Ledger(repo), "change", body);
    if (fwd !== undefined) return console.log(fwd);
    const wantsAgent = !!body.request || body.followUps.length > 0;
    const ctx = await loadContext(repo, { probe: wantsAgent, onEvent: progress });
    ctx.ledger.acquireLock("change");
    const show = (res: SprintChangeResult) => {
      for (const w of res.warnings) console.log(`warning: ${w}`);
      console.log(res.status === "unchanged" ? `The sprint did not change: ${res.message}` : res.message);
      if (res.status === "failed") process.exitCode = 1;
    };
    try {
      let changed = false;
      if (body.drop.length) {
        show(dropStories(ctx.ledger, ledgerTarget(ctx.ledger), body.drop));
        changed = true;
      }
      if (wantsAgent) {
        const res = await changeSprint(ctx.rt, ctx.team, body, {
          target: () => ledgerTarget(ctx.ledger),
          log: (l) => console.log(l),
        });
        show(res);
        changed ||= res.status === "changed";
      }
      if (changed) await publish(ctx);
    } finally {
      ctx.ledger.releaseLock();
    }
  });

program
  .command("run")
  .description(
    "run the approved sprint until it is done or needs you (Ctrl-C stops cleanly; run again to resume)",
  )
  .option("--cwd <dir>", "project directory", ".")
  .action(async (o: { cwd: string }) => {
    const repo = resolve(o.cwd);
    const ctx = await loadContext(repo, { probe: true, onEvent: progress });
    ctx.ledger.acquireLock("run");
    const engine = new Engine(ctx.rt, ctx.team, {
      log: (l) => console.log(`[${new Date().toLocaleTimeString()}] ${l}`),
    });
    let interrupts = 0;
    const onSigint = () => {
      interrupts += 1;
      if (interrupts > 1) process.exit(130);
      console.log("\nStopping after cancelling running agents (Ctrl-C again to force)...");
      engine.stop();
    };
    process.on("SIGINT", onSigint);
    try {
      const res = await engine.run();
      console.log(`\n${res.message}`);
      if (res.needsYou.length) console.log(`\nNeeds you:\n${res.needsYou.map((n) => `- ${n}`).join("\n")}`);
      if (res.status === "not_ready") process.exitCode = 1;
    } finally {
      process.off("SIGINT", onSigint);
      ctx.ledger.releaseLock();
    }
  });

program
  .command("answer")
  .description("answer a blocked story's questions")
  .argument("<story>", "story id, e.g. S-004")
  .argument("<answer>", "your answer")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (id: string, answer: string, o: { cwd: string }) => {
    const ctx = await loadContext(resolve(o.cwd));
    if (await served(ctx.ledger, "answer", { story: id, answer })) return;
    await withLock(ctx.ledger, "answer", async () => {
      console.log(answerStory(ctx.ledger, id, answer));
      await publishStatus(ctx);
    });
  });

program
  .command("retry")
  .description("send an escalated or blocked story back to ready, with fresh retries")
  .argument("<story>", "story id")
  .option("--note <text>", "guidance for the next attempt")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (id: string, o: { cwd: string; note?: string }) => {
    const ctx = await loadContext(resolve(o.cwd));
    if (await served(ctx.ledger, "retry", { story: id, note: o.note })) return;
    await withLock(ctx.ledger, "retry", async () => {
      console.log(await retryStory(ctx.ledger, id, o.note));
      await publishStatus(ctx);
    });
  });

program
  .command("cancel")
  .description("cancel a story (its dependents will not start, unless you mark it done)")
  .argument("<story>", "story id")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (id: string, o: { cwd: string }) => {
    const ctx = await loadContext(resolve(o.cwd));
    if (await served(ctx.ledger, "cancel", { story: id })) return;
    await withLock(ctx.ledger, "cancel", async () => {
      console.log(await cancelStory(ctx.ledger, ctx.project, id));
      await publishStatus(ctx);
    });
  });

program
  .command("done")
  .description("mark a cancelled story done, so the stories that depend on it can start")
  .argument("<story>", "story id")
  .option("--note <text>", "what the engineers of those stories should know, e.g. where you did it")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (id: string, o: { cwd: string; note?: string }) => {
    const ctx = await loadContext(resolve(o.cwd));
    if (await served(ctx.ledger, "done", { story: id, note: o.note })) return;
    await withLock(ctx.ledger, "done", async () => {
      console.log(markDone(ctx.ledger, id, o.note));
      await publishStatus(ctx);
    });
  });

program
  .command("status")
  .description("where the sprint stands and what needs you")
  .option("--cwd <dir>", "project directory", ".")
  .option("--json", "print JSON")
  .action(async (o: { cwd: string; json?: boolean }) => {
    const { ledger, project } = await loadContext(resolve(o.cwd));
    const view = statusView(ledger, project, computeMetrics(ledger));
    console.log(o.json ? JSON.stringify(view, null, 2) : renderStatus(view));
  });

program
  .command("board")
  .description("the sprint as a kanban board")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (o: { cwd: string }) => {
    const { ledger } = await loadContext(resolve(o.cwd));
    console.log(renderBoard(ledger.stories(), process.stdout.columns || 120));
  });

program
  .command("report")
  .description("write the PM status report to .mozart/reports/")
  .option("--cwd <dir>", "project directory", ".")
  .option("--no-agent", "numbers only, without the PM's narrative")
  .action(async (o: { cwd: string; agent: boolean }) => {
    const ctx = await loadContext(resolve(o.cwd), { probe: o.agent });
    const res = await writeReport(ctx.rt, ctx.team, { agent: o.agent });
    if (res.warning) console.log(`warning: ${res.warning}`);
    console.log(`Wrote ${res.path}`);
  });

program
  .command("leaderboard")
  .description("each role on each harness and model: first pass, time, tokens, cost; and A/B experiments")
  .option("--cwd <dir>", "project directory", ".")
  .option("--role <role>", "one role only")
  .option("--json", "print JSON")
  .action(async (o: { cwd: string; role?: string; json?: boolean }) => {
    const ctx = await loadContext(resolve(o.cwd), { probe: false });
    const lb = leaderboard(ctx.ledger, ctx.team.experiments);
    console.log(o.json ? JSON.stringify(lb, null, 2) : renderLeaderboard(lb, o.role));
  });

program
  .command("prompt-notes")
  .description("list the retro's prompt notes; approve, reject or retire them")
  .option("--cwd <dir>", "project directory", ".")
  .option("--approve <ids>", "comma-separated ids of pending notes")
  .option("--reject <ids>", "comma-separated ids of pending notes")
  .option("--retire <ids>", "comma-separated ids of approved notes")
  .action(async (o: { cwd: string; approve?: string; reject?: string; retire?: string }) => {
    const ledger = new Ledger(resolve(o.cwd));
    const ids = (v?: string) => (v ? v.split(",").map((x) => x.trim()) : []);
    const body = { approve: ids(o.approve), reject: ids(o.reject), retire: ids(o.retire) };
    const changing = body.approve.length + body.reject.length + body.retire.length > 0;
    if (changing && !(await served(ledger, "prompt-notes", body)))
      withLock(ledger, "prompt-notes", () => {
        const notes = ledger.promptNotes();
        const has = (id: string, st: string) => notes.some((n) => n.id === id && n.status === st);
        const acc = body.approve.filter((id) => has(id, "pending"));
        const rej = body.reject.filter((id) => has(id, "pending"));
        const ret = body.retire.filter((id) => has(id, "approved"));
        ledger.setPromptNoteStatus(acc, "approved");
        ledger.setPromptNoteStatus(rej, "rejected", { note: "rejected by the human" });
        ledger.setPromptNoteStatus(ret, "retired", { note: "retired by the human" });
        for (const id of acc) ledger.appendEvent("prompt_note.approved", { data: { id } });
        console.log(`Approved ${acc.length}, rejected ${rej.length}, retired ${ret.length}.`);
      });
    for (const n of ledger.promptNotes())
      console.log(
        `${n.id.padEnd(5)} ${n.status.padEnd(9)} ${n.role.padEnd(18)} ${n.text}${n.reason ? `  (${n.reason})` : ""}`,
      );
  });

program
  .command("prompt")
  .description("print a role's assembled system prompt, with this project's approved notes")
  .argument("<action>", "show")
  .argument("<role>", "a role from the team, e.g. engineer")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (action: string, role: string, o: { cwd: string }) => {
    const { rt, team } = await loadContext(resolve(o.cwd));
    const agent = team.agents.find((a) => a.role === role);
    if (action !== "show" || !agent) {
      console.error(
        action !== "show"
          ? "usage: mozart prompt show <role>"
          : `no role ${role}; the team has ${[...new Set(team.agents.map((a) => a.role))].join(", ")}`,
      );
      process.exit(2);
    }
    const mcp = rt.project.memory.mcp && MCP_HARNESSES.includes(rt.adapterFor(agent.harness).id);
    const notes = notesFor(rt.ledger, role);
    console.log(composeSystemPrompt(agent.prompt, notes, mcp));
    if (notes.dropped.length)
      console.error(
        `\n(${notes.dropped.join(", ")} left out: the notes are over ${NOTES_CAP} characters; retire some)`,
      );
  });

program
  .command("retro")
  .description("run the Scrum Master's retro for a finished sprint again (learnings, prompt notes)")
  .option("--cwd <dir>", "project directory", ".")
  .option("--sprint <id>", "the sprint (default: the current one)")
  .action(async (o: { cwd: string; sprint?: string }) => {
    const ctx = await loadContext(resolve(o.cwd), { probe: true });
    const sprint = o.sprint
      ? ctx.ledger.sprints().find((s) => s.id === o.sprint)
      : ctx.ledger.currentSprint();
    if (!sprint) {
      console.error(o.sprint ? `no sprint ${o.sprint}` : "no sprint yet");
      process.exit(2);
    }
    ctx.ledger.acquireLock("retro");
    try {
      const res = await runRetro(ctx.rt, ctx.team, sprint);
      if (!res.ok) {
        console.error(`The retro failed: ${res.error}`);
        process.exitCode = 1;
        return;
      }
      const notes = ctx.ledger.promptNotes().filter((n) => n.status === "pending").length;
      console.log(
        `Retro: ${res.accepted} learning(s) accepted, ${res.rejected} rejected, ${res.retired} retired; ${notes} prompt note(s) to approve (\`mozart prompt-notes\`).${res.report ? ` Report: ${res.report}` : ""}`,
      );
    } finally {
      ctx.ledger.releaseLock();
    }
  });

program
  .command("search")
  .description("search the project's memory: learnings, review findings, stories, decisions, design, files")
  .argument("<query...>", "words to search for")
  .option("--cwd <dir>", "project directory", ".")
  .option("--kind <kind>", `only one kind: ${DOC_KINDS.join(", ")}`)
  .option("--limit <n>", "how many results", "10")
  .action(async (query: string[], o: { cwd: string; kind?: string; limit: string }) => {
    const { ledger } = await loadContext(resolve(o.cwd));
    if (o.kind && !DOC_KINDS.includes(o.kind as DocKind)) {
      console.error(`--kind must be one of: ${DOC_KINDS.join(", ")}`);
      process.exit(2);
    }
    const idx = LedgerIndex.open(ledger);
    try {
      const hits = idx.search(query.join(" "), {
        kinds: o.kind ? [o.kind as DocKind] : [],
        limit: Number(o.limit) || 10,
      });
      if (!hits.length) console.log("Nothing found.");
      for (const h of hits) {
        const head = `${h.kind.padEnd(9)} ${h.ref}${h.title && h.title !== h.ref ? `  ${h.title}` : ""}`;
        console.log(`${head}\n          ${h.text.replace(/\s+/g, " ").slice(0, 200)}`);
      }
    } finally {
      idx.close();
    }
  });

program
  .command("learnings")
  .description("list learnings agents recorded; accept or reject them for future prompts")
  .option("--cwd <dir>", "project directory", ".")
  .option("--accept <ids>", "comma-separated ids, or 'all' for every pending one")
  .option("--reject <ids>", "comma-separated ids")
  .action(async (o: { cwd: string; accept?: string; reject?: string }) => {
    const { ledger } = await loadContext(resolve(o.cwd));
    const ids = (v: string) => (v === "all" ? ("all-pending" as const) : v.split(",").map((x) => x.trim()));
    if (o.accept) console.log(`Accepted ${ledger.setLearningStatus(ids(o.accept), "accepted").length}.`);
    if (o.reject) console.log(`Rejected ${ledger.setLearningStatus(ids(o.reject), "rejected").length}.`);
    for (const l of ledger.learnings())
      console.log(`${l.id.padEnd(6)} ${l.status.padEnd(9)} ${l.text}${l.reason ? `  (${l.reason})` : ""}`);
  });

program
  .command("config")
  .description(
    "list the project's settings (.mozart/project.yaml), show one (`config <key>`), change one (`config <key> <value>`) or walk through them (`--wizard`)",
  )
  .argument("[key]", "a setting, as section.name (e.g. git.provider)")
  .argument("[value]", "its new value; lists comma-separated, maps as name=number,...")
  .option("--unset", "reset the setting to its default")
  .option("-w, --wizard", "walk through the settings section by section")
  .option("--section <names>", "with --wizard: only these sections, comma-separated (e.g. git,commands)")
  .option("--json", "print the settings as JSON")
  .option("--cwd <dir>", "project directory", ".")
  .action(
    async (
      key: string | undefined,
      value: string | undefined,
      o: { unset?: boolean; wizard?: boolean; section?: string; json?: boolean; cwd: string },
    ) => {
      const repo = resolve(o.cwd);
      const cfg = loadProjectConfig(repo, (w) => console.error(`warning: ${w}`));
      const restartNote = (): void => {
        const held = new Ledger(repo).lockOwner();
        if (held)
          console.log(
            `mozart ${held.command} (pid ${held.pid}) is running: restart it to use the new settings.`,
          );
      };
      try {
        if (o.wizard) {
          // Lines through the iterator, not rl.question: question() loses lines piped in ahead of it.
          const rl = createInterface({ input: process.stdin, terminal: process.stdin.isTTY });
          const lines = rl[Symbol.asyncIterator]();
          const ask = async (q: string): Promise<string> => {
            process.stdout.write(q);
            const next = await lines.next();
            if (next.done) throw new ConfigError("\nInput ended: nothing saved.");
            return next.value;
          };
          const sections = o.section
            ?.split(",")
            .map((x) => x.trim())
            .filter(Boolean);
          const r = await runConfigWizard(repo, cfg, { ask, print: (l) => console.log(l) }, sections).finally(
            () => rl.close(),
          );
          if (r.saved) restartNote();
          return;
        }
        if (!key) {
          console.log(
            o.json
              ? JSON.stringify(
                  settingRows(cfg).map((r) => ({
                    key: r.setting.key,
                    value: r.value,
                    default: r.setting.default,
                    kind: r.setting.kind,
                    choices: r.setting.choices,
                    description: r.setting.description,
                  })),
                  null,
                  2,
                )
              : renderSettings(cfg),
          );
          return;
        }
        if (o.unset || value !== undefined) {
          const s = findSetting(key);
          const next = writeSettings(repo, [
            { key, value: o.unset ? undefined : parseSettingValue(s, value ?? "") },
          ]);
          console.log(renderSetting(next, key));
          restartNote();
          return;
        }
        console.log(renderSetting(cfg, key));
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e;
        console.error(e.message);
        process.exitCode = 1;
      }
    },
  );

program
  .command("allow")
  .description("let a story's engineer run the commands it asked for (adds them to commands.allow)")
  .argument("<story>", "story id")
  .argument("[commands...]", "commands to allow instead of what the engineer asked for")
  .option("--cwd <dir>", "project directory", ".")
  .action(async (id: string, commands: string[], o: { cwd: string }) => {
    const { ledger, project } = await loadContext(resolve(o.cwd));
    if (await served(ledger, "allow", { story: id, commands })) return;
    withLock(ledger, "allow", () => console.log(allowStory(ledger, project, id, commands)));
  });

program
  .command("follow-ups")
  .description("findings from passing reviews and engineers' notes; candidates for the next sprint")
  .option("--cwd <dir>", "project directory", ".")
  .option("--dismiss <ids>", "comma-separated ids to dismiss")
  .option("--all", "include planned and dismissed ones")
  .action(async (o: { cwd: string; dismiss?: string; all?: boolean }) => {
    const { ledger } = await loadContext(resolve(o.cwd));
    if (o.dismiss)
      withLock(ledger, "follow-ups", () => {
        const n = ledger.setFollowUpStatus(
          o.dismiss!.split(",").map((x) => x.trim()),
          "dismissed",
        ).length;
        console.log(`Dismissed ${n}.`);
      });
    for (const u of ledger.followUps())
      if (o.all || u.status === "open")
        console.log(`${u.id.padEnd(6)} ${u.status.padEnd(9)} ${u.story} ${u.source}: ${u.text}`);
  });

program
  .command("serve")
  .description("serve the dashboard and run the sprint whenever there is work (Ctrl-C stops)")
  .option("--cwd <dir>", "project directory", ".")
  .option("--port <n>", "port on 127.0.0.1 (0 picks a free one)", "4600")
  .option("--open", "open the dashboard in the browser")
  .option("--read-only", "watch a project another mozart (e.g. `mozart run`) is driving")
  .action(async (o: { cwd: string; port: string; open?: boolean; readOnly?: boolean }) => {
    const ctx = await loadContext(resolve(o.cwd), { probe: !o.readOnly, onEvent: progress });
    const stamp = () => new Date().toLocaleTimeString();
    const serve = new Serve(ctx.rt, ctx.team, {
      port: Number(o.port),
      readOnly: o.readOnly,
      log: (l) => console.log(`[${stamp()}] ${l}`),
    });
    const url = await serve.start();
    console.log(`Mozart dashboard: ${url}${o.readOnly ? " (read-only)" : ""}`);
    try {
      addProject(ctx.ledger.repo);
    } catch {
      // the portfolio is a convenience: an unwritable config dir does not stop the dashboard
    }
    if (o.open) openInBrowser(url);
    let stopping = false;
    process.on("SIGINT", () => {
      if (stopping) process.exit(130);
      stopping = true;
      console.log("\nStopping (Ctrl-C again to force)...");
      void serve.close().then(() => process.exit(0));
    });
  });

const portfolio = program
  .command("portfolio")
  .description("the projects you run with Mozart: list them, add or remove one, or serve a page over all")
  .action(() => {
    const rows = portfolioSummary();
    if (!rows.length)
      return console.log("No projects yet: `mozart portfolio add <dir>` (init and serve add theirs).");
    for (const p of rows) {
      if (p.error) {
        console.log(`${p.name.padEnd(24)} ${p.error}  (${p.dir})`);
        continue;
      }
      const sprint = p.sprint ? `${p.sprint.id} ${p.sprint.status}` : "no sprint";
      const where = p.served ? p.served.url : (p.heldBy ?? "not served");
      console.log(
        `${p.name.padEnd(24)} ${sprint.padEnd(18)} ${`${p.storiesDone}/${p.storiesTotal} stories`.padEnd(14)} ${`needs you: ${p.needsYou}`.padEnd(14)} ${p.projectCost.padEnd(18)} ${where}`,
      );
    }
  });
portfolio
  .command("add <dir>")
  .description("add a project directory")
  .action((dir: string) => console.log(addProject(dir) ? `Added ${resolve(dir)}.` : "Already listed."));
portfolio
  .command("remove <dir>")
  .description("remove a project directory (its files stay)")
  .action((dir: string) => console.log(removeProject(dir) ? `Removed ${resolve(dir)}.` : "Not listed."));
portfolio
  .command("serve")
  .description("a read-only page over every project, linking to each one's dashboard (Ctrl-C stops)")
  .option("--port <n>", "port on 127.0.0.1 (0 picks a free one)", "4599")
  .option("--open", "open the page in the browser")
  .action(async (o: { port: string; open?: boolean }) => {
    const server = new PortfolioServer({ port: Number(o.port) });
    const url = await server.start();
    console.log(`Mozart portfolio: ${url}`);
    if (o.open) openInBrowser(url);
    process.on("SIGINT", () => void server.close().then(() => process.exit(0)));
  });

function openInBrowser(url: string): void {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(cmd, [url], { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

/** If a `mozart serve` holds the project, send it the command and print its reply. */
async function served(ledger: Ledger, command: string, body: Record<string, unknown>): Promise<boolean> {
  const fwd = await forwardToServe(ledger, command, body);
  if (fwd === undefined) return false;
  console.log(fwd);
  return true;
}

/** Writes the backlog to the issue tracker (nothing to do for a local one). */
function publish(ctx: CliContext): Promise<boolean> {
  return publishBacklog(ctx.ledger, ctx.project, ctx.team, (l) => console.log(l));
}

/** After a command changed a story's status: the tracker shows it. */
async function publishStatus(ctx: CliContext): Promise<void> {
  if (usesTracker(ctx.project)) await publish(ctx);
}

async function withLock(ledger: Ledger, command: string, fn: () => void | Promise<void>): Promise<void> {
  ledger.acquireLock(command);
  try {
    await fn();
  } finally {
    ledger.releaseLock();
  }
}

function progress(run: RunRecord, ev: HarnessEvent): void {
  const line = describeEvent(run, ev);
  if (line && process.env.MOZART_VERBOSE) console.error(line);
}

program.parseAsync().catch((e: unknown) => {
  console.error(`mozart: ${(e as Error).message}`);
  process.exitCode = 1;
});
