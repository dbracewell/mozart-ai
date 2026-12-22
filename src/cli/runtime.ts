// Builds the Runtime a CLI command needs: ledger, project config, team and harness adapters.
import { loadProjectConfig, type ProjectConfig } from "../config/project.ts";
import { loadTeam, type Team } from "../config/team.ts";
import { getAdapter } from "../harness/registry.ts";
import type { HarnessAdapter, HarnessEvent } from "../harness/types.ts";
import { Ledger } from "../ledger/ledger.ts";
import type { RunRecord } from "../ledger/schemas.ts";
import type { CostBasis, Runtime } from "../workflow/runner.ts";
import { markWorkingCopy } from "../workflow/tracker.ts";

export interface CliContext {
  rt: Runtime;
  team: Team;
  project: ProjectConfig;
  ledger: Ledger;
}

export interface RuntimeOptions {
  /** Probe the harnesses the team uses and fail early if one is missing. */
  probe?: boolean;
  onEvent?: (run: RunRecord, ev: HarnessEvent) => void;
  signal?: AbortSignal;
}

export async function loadContext(repo: string, opts: RuntimeOptions = {}): Promise<CliContext> {
  const ledger = new Ledger(repo);
  const project = loadProjectConfig(repo, (w) => console.error(`warning: ${w}`));
  const team = loadTeam(repo);
  markWorkingCopy(ledger, project);
  const adapters = new Map<string, HarnessAdapter>();
  const adapterFor = (h: string): HarnessAdapter => {
    let a = adapters.get(h);
    if (!a) adapters.set(h, (a = getAdapter(h)));
    return a;
  };
  const bases = new Map<string, CostBasis>();
  if (opts.probe) {
    const used = [...new Set(team.agents.map((a) => a.harness))];
    const problems: string[] = [];
    for (const h of used) {
      const caps = await adapterFor(h).probe();
      if (!caps.installed) problems.push(`${h} is not installed`);
      else if (caps.authenticated === false) problems.push(`${h} is not authenticated`);
      bases.set(h, caps.costBasis ?? (h.startsWith("fake:") ? "notional" : "unknown"));
    }
    if (problems.length)
      throw new Error(`harness check failed: ${problems.join("; ")} (see \`mozart team\`)`);
  }
  const rt: Runtime = {
    ledger,
    project,
    adapterFor,
    costBasis: (h) =>
      bases.get(h) ?? (h.startsWith("fake:") ? "notional" : h === "claude-code" ? "billed" : "unknown"),
    onEvent: opts.onEvent,
    signal: opts.signal,
  };
  return { rt, team, project, ledger };
}

/** One-line progress for terminal output. */
export function describeEvent(run: RunRecord, ev: HarnessEvent): string | undefined {
  const who = `${run.agent}${run.story ? ` ${run.story}` : ""}`;
  if (ev.type === "tool_call") return `  · ${who}: ${ev.tool}`;
  if (ev.type === "error") return `  ! ${who}: ${ev.message}`;
  return undefined;
}
