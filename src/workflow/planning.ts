// `mozart plan`: Tech Manager design, then Scrum Master backlog, then validation, normalisation and the
// sprint plan (docs/04-workflow.md, "Phase 2 - Design and Plan").
import { existsSync, readFileSync, rmSync } from "node:fs";
import { parse } from "yaml";
import { z } from "zod";
import { projectConfigPath, renderProjectConfig } from "../config/project.ts";
import { firstAgent, ROLE, type Team } from "../config/team.ts";
import { ContextBroker } from "../context/broker.ts";
import { atomicWrite, LAYOUT } from "../ledger/ledger.ts";
import { checkBacklog, normalizeStories, planSprint, renderPlan, type BacklogCheck } from "./backlog.ts";
import { gateStatus } from "./gates.ts";
import { failureText, runRole, succeeded, type Runtime } from "./runner.ts";

export interface PlanOptions {
  /** Re-run a step even if it already happened: "design" redoes both, "backlog" only the SM. */
  redo?: "design" | "backlog";
  log?: (line: string) => void;
}

export interface PlanResult {
  status: "planned" | "needs_design_approval" | "failed";
  message: string;
  check?: BacklogCheck;
  warnings: string[];
}

const CommandsSchema = z.object({
  setup: z.string().optional(),
  test: z.string().optional(),
  build: z.string().optional(),
  lint: z.string().optional(),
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
  for (const k of ["setup", "test", "build", "lint"] as const) {
    if (cmds[k] && !c[k]) {
      c[k] = cmds[k];
      adopted.push(`${k}: ${cmds[k]}`);
    }
  }
  if (adopted.length) atomicWrite(projectConfigPath(rt.ledger.repo), renderProjectConfig(rt.project));
  return adopted.length ? [`project commands set from the design: ${adopted.join("; ")}`] : [];
}

function reviewRoles(team: Team): string[] {
  const names: Record<string, string> = {
    [ROLE.tester]: "tester",
    [ROLE.security]: "security",
    [ROLE.reviewer]: "reviewer",
  };
  return [...new Set(team.agents.map((a) => names[a.role]).filter((x): x is string => !!x))];
}

async function design(
  rt: Runtime,
  team: Team,
  broker: ContextBroker,
  log: (l: string) => void,
): Promise<string | undefined> {
  const tm = firstAgent(team, ROLE.tm);
  log(`Tech Manager (${tm.name}, ${tm.harness}) is writing the design...`);
  let res = await runRole(rt, {
    kind: "design",
    agent: tm,
    cwd: rt.ledger.repo,
    prompt: broker.designTask(),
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
): Promise<{ check: BacklogCheck; error?: string }> {
  const sm = firstAgent(team, ROLE.sm);
  log(`Scrum Master (${sm.name}, ${sm.harness}) is writing the backlog...`);
  let res = await runRole(rt, {
    kind: "backlog",
    agent: sm,
    cwd: rt.ledger.repo,
    prompt: broker.backlogTask(reviewRoles(team)),
  });
  let check = checkBacklog(rt.ledger, rt.project, team);
  for (let round = 1; ; round++) {
    if (!succeeded(res)) return { check, error: `Scrum Master run failed: ${failureText(res)}` };
    if (!check.errors.length) return { check };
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
    check = checkBacklog(rt.ledger, rt.project, team);
  }
  rt.ledger.appendEvent("backlog.invalid", { data: { final: true, errors: check.errors } });
  return {
    check,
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
  if (ledger.currentSprint()?.status === "started" && opts.redo)
    return {
      status: "failed",
      message: "The sprint has started: re-planning mid-sprint is not supported yet.",
      warnings,
    };

  if (!st.designDrafted || opts.redo === "design") {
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
    clearDir(ledger.path(LAYOUT.stories));
    clearDir(ledger.path(LAYOUT.sprints));
    const { check, error } = await backlog(rt, team, broker, log);
    if (error) {
      return {
        status: "failed",
        message: `${error}:\n${check.errors.map((e) => `- ${e}`).join("\n")}\nFix the files under .mozart/backlog/ and run \`mozart plan --redo backlog\`, or edit them and run \`mozart plan --check\`.`,
        check,
        warnings,
      };
    }
    warnings.push(...normalizeStories(ledger, rt.project, team, check));
    const sprint = planSprint(ledger, check);
    ledger.appendEvent("plan.ready", {
      data: {
        sprint: sprint.id,
        stories: sprint.stories.length,
        points: sprint.points,
        waves: sprint.waves.length,
      },
    });
    st = gateStatus(ledger, rt.project);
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
  return { status: "planned", message: renderPlan(ledger.stories(), ledger.currentSprint()), warnings };
}

/** `mozart plan --check`: re-validate hand-edited backlog files without running agents. */
export function recheckBacklog(rt: Runtime, team: Team): PlanResult {
  const check = checkBacklog(rt.ledger, rt.project, team);
  if (check.errors.length)
    return { status: "failed", message: check.errors.map((e) => `- ${e}`).join("\n"), check, warnings: [] };
  const warnings = normalizeStories(rt.ledger, rt.project, team, check);
  const sprint = planSprint(rt.ledger, check);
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
