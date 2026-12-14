// The portfolio (doc 09, Phase 5): the projects one person runs with Mozart, listed in
// ~/.config/mozart/portfolio.yaml, and a read-only summary of each from its ledger.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { loadProjectConfig } from "./config/project.ts";
import { atomicWrite, Ledger } from "./ledger/ledger.ts";
import { computeMetrics, fmtCost } from "./report/metrics.ts";
import { gateItem, promoteItem, storyItems } from "./workflow/needs-you.ts";

/** Where Mozart keeps per-user files; MOZART_CONFIG_DIR overrides it (tests). */
export function configDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MOZART_CONFIG_DIR ?? join(homedir(), ".config", "mozart");
}

const file = () => join(configDir(), "portfolio.yaml");

export function listProjects(): string[] {
  if (!existsSync(file())) return [];
  try {
    const raw = parse(readFileSync(file(), "utf8")) as { projects?: unknown } | null;
    return Array.isArray(raw?.projects) ? raw.projects.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

function save(projects: string[]): void {
  mkdirSync(configDir(), { recursive: true });
  atomicWrite(
    file(),
    `# Projects shown by \`mozart portfolio\` (added by init and serve).\n${stringify({ projects })}`,
  );
}

/** Adds a project directory (absolute); true if it was not listed yet. */
export function addProject(dir: string): boolean {
  const abs = resolve(dir);
  const all = listProjects();
  if (all.includes(abs)) return false;
  save([...all, abs]);
  return true;
}

export function removeProject(dir: string): boolean {
  const abs = resolve(dir);
  const all = listProjects();
  if (!all.includes(abs)) return false;
  save(all.filter((p) => p !== abs));
  return true;
}

/** The directory as shown: under the home folder as `~/…`. */
export function displayDir(dir: string, home = homedir()): string {
  return dir === home ? "~" : dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir;
}

export interface ProjectSummary {
  dir: string;
  /** `dir` with the home folder as `~`, for the page and the commands it shows. */
  shownDir: string;
  name: string;
  /** Why the project could not be read (moved, deleted, not initialised, a broken ledger). */
  error?: string;
  sprint?: { id: string; status: string };
  storiesDone: number;
  storiesTotal: number;
  pointsDone: number;
  pointsTotal: number;
  needsYou: number;
  /** The first item that needs the human, for the row. */
  needsYouText?: string;
  sprintCostUsd: number;
  /** Project cost with its basis, as `mozart status` prints it. */
  projectCost: string;
  projectCostUsd: number;
  costBasis: "billed" | "notional" | "mixed" | "none";
  lastEventAt?: string;
  /** A `mozart serve` holds the project: its dashboard. */
  served?: { port: number; url: string };
  /** Another mozart holds it (e.g. `mozart run`). */
  heldBy?: string;
}

export function summarize(dir: string): ProjectSummary {
  const base: ProjectSummary = {
    dir,
    shownDir: displayDir(dir),
    name: dir.split(/[\\/]/).filter(Boolean).at(-1) ?? dir,
    storiesDone: 0,
    storiesTotal: 0,
    pointsDone: 0,
    pointsTotal: 0,
    needsYou: 0,
    sprintCostUsd: 0,
    projectCost: "-",
    projectCostUsd: 0,
    costBasis: "none",
  };
  try {
    const ledger = new Ledger(dir);
    if (!ledger.exists()) return { ...base, error: "not a Mozart project (no .mozart/project.yaml)" };
    const project = loadProjectConfig(dir);
    const m = computeMetrics(ledger);
    const stories = ledger.stories();
    const needs = [gateItem(ledger, project), ...storyItems(stories), promoteItem(ledger)].filter(
      (x) => x !== undefined,
    );
    const owner = ledger.lockOwner();
    return {
      ...base,
      name: project.project || base.name,
      sprint: m.sprint && { id: m.sprint.id, status: m.sprint.status },
      storiesDone: m.storiesDone,
      storiesTotal: m.storiesTotal,
      pointsDone: m.pointsDone,
      pointsTotal: m.pointsTotal,
      needsYou: needs.length,
      // The item without the CLI hint ("  →  mozart retry …"): the page links to the dashboard instead.
      needsYouText: needs[0]?.text.split(/\s+→\s+/)[0],
      sprintCostUsd: m.sprintCostUsd,
      projectCost: fmtCost(m),
      projectCostUsd: m.cost.totalUsd,
      costBasis: m.cost.basis,
      lastEventAt: ledger.events().at(-1)?.ts,
      served:
        owner?.command === "serve" && owner.port
          ? { port: owner.port, url: `http://127.0.0.1:${owner.port}/` }
          : undefined,
      heldBy: owner && owner.command !== "serve" ? `mozart ${owner.command} (pid ${owner.pid})` : undefined,
    };
  } catch (e) {
    return { ...base, error: (e as Error).message.split("\n")[0] };
  }
}

export function portfolioSummary(dirs = listProjects()): ProjectSummary[] {
  return dirs.map(summarize);
}
