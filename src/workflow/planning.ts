// `mozart plan`: Tech Manager design, then Scrum Master backlog, then validation, normalisation and the
// sprint plan (docs/04-workflow.md, "Phase 2 - Design and Plan").
import { repoMap } from "../memory/repo-map.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { projectConfigPath, renderProjectConfig } from "../config/project.ts";
import { firstAgent, ROLE, teamRoles, type Team } from "../config/team.ts";
import { ContextBroker } from "../context/broker.ts";
import { atomicWrite, LAYOUT } from "../ledger/ledger.ts";
import type { Story } from "../ledger/schemas.ts";
import { checkBacklog, normalizeStories, planSprint, renderPlan, type BacklogCheck } from "./backlog.ts";
import { gateStatus } from "./gates.ts";
import { pullBacklog, startReplanning } from "./tracker.ts";
import { failureText, runRole, succeeded, type RoleRunResult, type Runtime } from "./runner.ts";

export interface PlanOptions {
  /** Re-run a step even if it already happened: "design" redoes both, "backlog" only the SM. */
  redo?: "design" | "backlog";
  /** After a sprint has started: plan the next sprint even if the features did not change. */
  next?: boolean;
  log?: (line: string) => void;
}

export interface PlanResult {
  status: "planned" | "needs_design_approval" | "nothing_to_plan" | "failed";
  message: string;
  check?: BacklogCheck;
  warnings: string[];
}

const CommandsSchema = z.object({
  setup: z.string().optional(),
  test: z.string().optional(),
  build: z.string().optional(),
  lint: z.string().optional(),
  run: z.string().optional(),
});

/** Fills project commands the human left empty from the TM's design/commands.yaml. */
export function adoptDesignCommands(rt: Runtime): string[] {
  const p = rt.ledger.path("design/commands.yaml");
  if (!existsSync(p)) return [];
  let cmds: z.infer<typeof CommandsSchema>;
  try {
    cmds = CommandsSchema.parse(parse(readFileSync(p, "utf8")) ?? {});
  } catch {
    return ["design/commands.yaml is not valid: commands left unchanged"];
  }
  const c = rt.project.commands;
  const adopted: string[] = [];
  for (const k of ["setup", "test", "build", "lint", "run"] as const) {
    if (cmds[k] && !c[k]) {
      c[k] = cmds[k];
      adopted.push(`${k}: ${cmds[k]}`);
    }
  }
  if (adopted.length) atomicWrite(projectConfigPath(rt.ledger.repo), renderProjectConfig(rt.project));
  return adopted.length ? [`project commands set from the design: ${adopted.join("; ")}`] : [];
}

async function design(
  rt: Runtime,
  team: Team,
  broker: ContextBroker,
  log: (l: string) => void,
  update = false,
): Promise<string | undefined> {
  const tm = firstAgent(team, ROLE.tm);
  log(`Tech Manager (${tm.name}, ${tm.harness}) is ${update ? "updating" : "writing"} the design...`);
  if (update) await repoMap(rt.ledger, rt.project.git.integration_branch).catch(() => undefined);
  const prompt = broker.designTask(update);
  let res = await runRole(rt, {
    kind: "design",
    agent: tm,
    cwd: rt.ledger.repo,
    prompt,
    context: broker.context(prompt),
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!succeeded(res) || res.result.agentResult!.status !== "done")
      return `Tech Manager run failed: ${failureText(res)}`;
    const missing: string[] = [];
    if (!existsSync(rt.ledger.path(LAYOUT.architecture)))
      missing.push(".mozart/design/architecture.md is missing");
    try {
      if (!rt.ledger.epics().length) missing.push("no epics in .mozart/backlog/epics/");
    } catch (e) {
      missing.push((e as Error).message);
    }
    if (!missing.length) return undefined;
    if (attempt === 1 || !res.result.sessionId) return `the design is incomplete: ${missing.join("; ")}`;
    log(`Design incomplete (${missing.join("; ")}): asking the Tech Manager to fix it...`);
    res = await runRole(rt, {
      kind: "design",
      agent: tm,
      cwd: rt.ledger.repo,
      prompt: `Mozart checked your output: ${missing.join("; ")}. Fix this, then reply with a new result block.`,
      resumeSessionId: res.result.sessionId,
    });
  }
  return undefined;
}

async function backlog(
  rt: Runtime,
  team: Team,
  broker: ContextBroker,
  log: (l: string) => void,
  prompt: string,
  /** Called after every SM run (e.g. to restore stories it must not change). */
  afterRun: () => void = () => {},
): Promise<{ check: BacklogCheck; error?: string; closed: { id: string; reason: string }[] }> {
  const sm = firstAgent(team, ROLE.sm);
  const closed: { id: string; reason: string }[] = [];
  const collect = (r: RoleRunResult) => closed.push(...(r.result.agentResult?.follow_ups_closed ?? []));
  log(`Scrum Master (${sm.name}, ${sm.harness}) is writing the backlog...`);
  let res = await runRole(rt, { kind: "backlog", agent: sm, cwd: rt.ledger.repo, prompt });
  collect(res);
  afterRun();
  let check = checkBacklog(rt.ledger, rt.project, team);
  for (let round = 1; ; round++) {
    if (!succeeded(res)) return { check, error: `Scrum Master run failed: ${failureText(res)}`, closed };
    if (!check.errors.length) return { check, closed };
    if (round > rt.project.workflow.max_backlog_repairs || !res.result.sessionId) break;
    log(`Backlog has ${check.errors.length} problem(s); repair round ${round}...`);
    rt.ledger.appendEvent("backlog.invalid", { data: { round, errors: check.errors } });
    res = await runRole(rt, {
      kind: "backlog",
      agent: sm,
      cwd: rt.ledger.repo,
      prompt: broker.backlogRepair(check.errors),
      resumeSessionId: res.result.sessionId,
    });
    collect(res);
    afterRun();
    check = checkBacklog(rt.ledger, rt.project, team);
  }
  rt.ledger.appendEvent("backlog.invalid", { data: { final: true, errors: check.errors } });
  return {
    check,
    closed,
    error: `the backlog is still invalid after ${rt.project.workflow.max_backlog_repairs} repair round(s)`,
  };
}

function clearDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export async function planProject(rt: Runtime, team: Team, opts: PlanOptions = {}): Promise<PlanResult> {
  const log = opts.log ?? (() => {});
  const { ledger } = rt;
  const warnings: string[] = [];
  const broker = new ContextBroker(ledger, rt.project);
  let st = gateStatus(ledger, rt.project);
  if (!st.featuresApproved) {
    const why = st.featuresChangedSinceApproval
      ? "features.md changed since it was approved"
      : st.featuresDrafted
        ? "the features are not approved yet"
        : "there are no features yet (run `mozart chat pm`)";
    return {
      status: "failed",
      message: `Cannot plan: ${why}. Approve with \`mozart approve features\` (G1).`,
      warnings,
    };
  }
  try {
    await pullBacklog(ledger, rt.project, team, log);
  } catch (e) {
    return { status: "failed", message: `Cannot plan: ${(e as Error).message}`, warnings };
  }
  const current = ledger.currentSprint();
  if (current && current.status !== "planned") {
    if (opts.redo)
      return {
        status: "failed",
        message: `${current.id} has started: re-planning it is not supported. Plan the next sprint with \`mozart plan --next\`.`,
        warnings,
      };
    return planNext(rt, team, broker, opts, log);
  }

  if (!st.designDrafted || opts.redo === "design") {
    startReplanning(ledger, rt.project);
    clearDir(ledger.path(LAYOUT.epics));
    const err = await design(rt, team, broker, log);
    if (err) return { status: "failed", message: `Design failed: ${err}`, warnings };
    warnings.push(...adoptDesignCommands(rt));
    ledger.appendEvent("design.drafted", { data: { epics: ledger.epics().map((e) => e.id) } });
    st = gateStatus(ledger, rt.project);
  }
  if (!rt.project.commands.test)
    warnings.push("no test command: Mozart cannot check stories' tests (set commands.test)");

  if (!st.planReady || opts.redo) {
    startReplanning(ledger, rt.project);
    clearDir(ledger.path(LAYOUT.stories));
    clearDir(ledger.path(LAYOUT.sprints));
    const { check, error } = await backlog(rt, team, broker, log, broker.backlogTask(teamRoles(team)));
    if (error) return invalidBacklog(error, check, warnings);
    return finishPlan(rt, team, check, warnings);
  }
  return { status: "planned", message: renderPlan(ledger.stories(), ledger.currentSprint()), warnings };
}

function invalidBacklog(error: string, check: BacklogCheck, warnings: string[]): PlanResult {
  return {
    status: "failed",
    message: `${error}:\n${check.errors.map((e) => `- ${e}`).join("\n")}\nFix the files under .mozart/backlog/ and run \`mozart plan --check\`, or run \`mozart plan\` again.`,
    check,
    warnings,
  };
}

/** Normalise the stories, write the sprint, and say what the human approves next. */
function finishPlan(rt: Runtime, team: Team, check: BacklogCheck, warnings: string[]): PlanResult {
  const { ledger } = rt;
  warnings.push(...normalizeStories(ledger, rt.project, team, check));
  const sprint = planSprint(ledger, rt.project);
  ledger.appendEvent("plan.ready", {
    data: {
      sprint: sprint.id,
      stories: sprint.stories.length,
      points: sprint.points,
      waves: sprint.waves.length,
      carried_over: sprint.carried_over,
    },
  });
  const st = gateStatus(ledger, rt.project);
  const view = renderPlan(ledger.stories(), sprint, check.acceptedRisks);
  if (st.designApprovalRequired && !st.designApproved)
    return {
      status: "needs_design_approval",
      message: `${view}\n\nSome epics are high-risk: review .mozart/design/ and run \`mozart approve design\` (G2), then \`mozart approve sprint\` (G3).`,
      check,
      warnings,
    };
  return {
    status: "planned",
    message: `${view}\n\nReview the plan, then \`mozart approve sprint\` (G3) and \`mozart run\`.`,
    check,
    warnings,
  };
}

const UNFINISHED = (s: Story) => !["done", "merged", "cancelled"].includes(s.status);

/**
 * Planning after a sprint has started: the TM updates the design if the features changed, the SM
 * adds stories (for new features and open follow-ups), and the next sprint takes the unfinished
 * stories. Existing stories past `ready` are protected from the SM.
 */
async function planNext(
  rt: Runtime,
  team: Team,
  broker: ContextBroker,
  opts: PlanOptions,
  log: (l: string) => void,
): Promise<PlanResult> {
  const { ledger } = rt;
  const warnings: string[] = [];
  const st = gateStatus(ledger, rt.project);
  const current = ledger.currentSprint()!;
  if (st.designDrafted && !opts.next) {
    const hint = st.sprintDone
      ? `${current.id} is done. To plan more, change the features (\`mozart chat pm\`, then \`mozart approve features\`) or run \`mozart plan --next\` for the open follow-ups.`
      : `${current.id} is under way. \`mozart plan --next\` closes it and plans the next sprint.`;
    return { status: "planned", message: `${renderPlan(ledger.stories(), current)}\n\n${hint}`, warnings };
  }
  if (!st.designDrafted) {
    const err = await design(rt, team, broker, log, true);
    if (err) return { status: "failed", message: `Design update failed: ${err}`, warnings };
    warnings.push(...adoptDesignCommands(rt));
    ledger.appendEvent("design.drafted", { data: { epics: ledger.epics().map((e) => e.id), update: true } });
  }

  const before = ledger.storyIds();
  const protectedFiles = new Map(
    ledger
      .stories()
      .filter((s) => !["draft", "ready"].includes(s.status))
      .map((s) => [s.id, readFileSync(ledger.storyPath(s.id), "utf8")] as const),
  );
  const restore = () => {
    for (const [id, text] of protectedFiles) {
      const p = ledger.storyPath(id);
      if (!existsSync(p) || readFileSync(p, "utf8") !== text) {
        atomicWrite(p, text);
        warnings.push(`the Scrum Master changed ${id}, which had started: restored it`);
      }
    }
  };
  const followUps = ledger.followUps().filter((u) => u.status === "open");
  const n = Math.max(0, ...before.map((id) => Number(id.slice(2)))) + 1;
  const prompt = broker.backlogTask(teamRoles(team), {
    nextId: `S-${String(n).padStart(3, "0")}`,
    followUps,
  });
  const { check, error, closed } = await backlog(rt, team, broker, log, prompt, restore);
  // Closed even when the backlog fails: the SM's judgement about what merged work covers still holds.
  const open = new Map(followUps.map((u) => [u.id, u]));
  const done = closed.filter((c) => open.has(c.id));
  if (done.length) {
    ledger.setFollowUpStatus(
      done.map((c) => c.id),
      "done",
      Object.fromEntries(done.map((c) => [c.id, c.reason])),
    );
    ledger.appendEvent("followup.closed", { data: { ids: done.map((c) => c.id) } });
  }
  if (error) return invalidBacklog(error, check, warnings);

  const added = ledger.stories().filter((s) => !before.includes(s.id));
  if (!added.length && !ledger.stories().some(UNFINISHED))
    return {
      status: "nothing_to_plan",
      message: "The Scrum Master found nothing new to plan, and every story is finished.",
      warnings,
    };
  const planned = [...new Set(added.flatMap((s) => s.follow_ups))].filter((id) =>
    followUps.some((u) => u.id === id),
  );
  if (planned.length) ledger.setFollowUpStatus(planned, "planned");
  return finishPlan(rt, team, check, warnings);
}

/** `mozart plan --check`: re-validate hand-edited backlog files without running agents. */
export function recheckBacklog(rt: Runtime, team: Team): PlanResult {
  const check = checkBacklog(rt.ledger, rt.project, team);
  if (check.errors.length)
    return { status: "failed", message: check.errors.map((e) => `- ${e}`).join("\n"), check, warnings: [] };
  const warnings = normalizeStories(rt.ledger, rt.project, team, check);
  const sprint = planSprint(rt.ledger, rt.project);
  rt.ledger.appendEvent("plan.ready", {
    data: { sprint: sprint.id, stories: sprint.stories.length, manual: true },
  });
  return {
    status: "planned",
    message: renderPlan(rt.ledger.stories(), sprint, check.acceptedRisks),
    check,
    warnings,
  };
}
