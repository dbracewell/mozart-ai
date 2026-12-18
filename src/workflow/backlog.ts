// Backlog validation and normalisation (docs/04-workflow.md, "Design and Plan" step 4-5).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import type { z } from "zod";
import type { ProjectConfig } from "../config/project.ts";
import { NEEDS_ALIASES, teamRoles, type Team } from "../config/team.ts";
import { storyBranch } from "../git/worktree.ts";
import { byNaturalId, LAYOUT, type Ledger } from "../ledger/ledger.ts";
import {
  EpicSchema,
  SprintSchema,
  StorySchema,
  type Epic,
  type Sprint,
  type Story,
} from "../ledger/schemas.ts";
import { analyzeGraph, conflictRisks } from "../scheduler/waves.ts";

export interface BacklogCheck {
  stories: Story[];
  epics: Epic[];
  errors: string[];
  /** Overlapping areas without a dependency that the SM accepted. */
  acceptedRisks: { a: string; b: string; areas: string[] }[];
  waves: string[][];
}

function readDir<S extends z.ZodType>(
  dir: string,
  schema: S,
  errors: string[],
  rel: string,
): { file: string; value: z.infer<S> }[] {
  if (!existsSync(dir)) return [];
  const out: { file: string; value: z.infer<S> }[] = [];
  for (const f of readdirSync(dir).sort(byNaturalId)) {
    if (!/\.ya?ml$/.test(f)) {
      errors.push(`${rel}/${f}: not a .yaml file`);
      continue;
    }
    let raw: unknown;
    try {
      raw = parse(readFileSync(join(dir, f), "utf8"));
    } catch (e) {
      errors.push(`${rel}/${f}: invalid YAML: ${(e as Error).message.split("\n")[0]}`);
      continue;
    }
    const r = schema.safeParse(raw);
    if (!r.success) {
      for (const i of r.error.issues)
        errors.push(`${rel}/${f}: ${i.path.map(String).join(".") || "(root)"}: ${i.message}`);
      continue;
    }
    out.push({ file: f, value: r.data });
  }
  return out;
}

/**
 * Validates the epics and stories the planning roles wrote. Pure check: writes nothing. With an
 * `overlay` (a sprint change's staging folder), its story files replace or add to the backlog's.
 */
export function checkBacklog(
  ledger: Ledger,
  project: ProjectConfig,
  team: Team,
  overlay?: { dir: string; rel: string },
): BacklogCheck {
  const errors: string[] = [];
  const epicFiles = readDir(ledger.path(LAYOUT.epics), EpicSchema, errors, "backlog/epics");
  let storyFiles = readDir(ledger.path(LAYOUT.stories), StorySchema, errors, "backlog/stories").map((f) => ({
    ...f,
    rel: "backlog/stories",
  }));
  if (overlay) {
    const staged = readDir(overlay.dir, StorySchema, errors, overlay.rel).map((f) => ({
      ...f,
      rel: overlay.rel,
    }));
    const ids = new Set(staged.map((f) => f.value.id));
    storyFiles = [...storyFiles.filter((f) => !ids.has(f.value.id)), ...staged];
  }
  const epics = epicFiles.map((e) => e.value);
  const stories = storyFiles.map((s) => s.value);

  if (!epics.length) errors.push("backlog/epics: no epics");
  if (!stories.length && !errors.some((e) => e.startsWith("backlog/stories")))
    errors.push("backlog/stories: no stories");

  for (const { file, value: e } of epicFiles)
    if (file.replace(/\.ya?ml$/, "") !== e.id)
      errors.push(`backlog/epics/${file}: file name must be ${e.id}.yaml`);

  const epicIds = new Set(epics.map((e) => e.id));
  const roles = new Set(team.agents.map((a) => a.role));
  const implementers = new Set(teamRoles(team).implement.map((r) => r.name));
  const max = project.workflow.max_story_points;
  for (const { file, value: s, rel } of storyFiles) {
    const where = `${rel}/${file}`;
    if (file.replace(/\.ya?ml$/, "") !== s.id) errors.push(`${where}: file name must be ${s.id}.yaml`);
    if (s.estimate > max)
      errors.push(`${where}: estimate ${s.estimate} is over the limit of ${max} points: split the story`);
    if (s.epic && !epicIds.has(s.epic)) errors.push(`${where}: epic ${s.epic} does not exist`);
    if (s.depends_on.includes(s.id)) errors.push(`${where}: depends on itself`);
    for (const n of s.needs) {
      const role = NEEDS_ALIASES[n] ?? n;
      if (!roles.has(role) && !NEEDS_ALIASES[n]) errors.push(`${where}: needs "${n}" is not a review role`);
    }
    if (!s.roles.every((r) => roles.has(r)))
      errors.push(`${where}: roles ${s.roles.join(", ")} are not on the team`);
    else if (s.roles[0] && !implementers.has(s.roles[0]))
      errors.push(
        `${where}: roles[0] is ${s.roles[0]}, which cannot implement a story: use one of ${[...implementers].join(", ")}`,
      );
  }

  const graph = analyzeGraph(stories);
  for (const d of graph.duplicates) errors.push(`story id ${d} is used more than once`);
  for (const d of graph.dangling)
    errors.push(`backlog/stories/${d.story}.yaml: depends_on ${d.missing}, which does not exist`);
  if (graph.cycle.length)
    errors.push(`dependency cycle among ${graph.cycle.join(", ")}: remove a dependency`);

  const acceptedRisks: BacklogCheck["acceptedRisks"] = [];
  const byId = new Map(stories.map((s) => [s.id, s]));
  // Finished stories are merged: overlapping with them cannot conflict any more.
  for (const r of conflictRisks(stories.filter((x) => !["done", "merged", "cancelled"].includes(x.status)))) {
    const accepted =
      byId.get(r.a)?.accepted_risks.includes(r.b) || byId.get(r.b)?.accepted_risks.includes(r.a);
    if (accepted) acceptedRisks.push(r);
    else
      errors.push(
        `${r.a} and ${r.b} both touch ${r.areas.join(", ")} with no dependency between them: add one to depends_on, or list each in the other's accepted_risks`,
      );
  }
  return { stories, epics, errors, acceptedRisks, waves: graph.waves };
}

/**
 * Prepares validated stories for execution: draft → ready, branch names, review roles resolved to team
 * role keys (reviews for roles the team has no agent for are dropped with a warning).
 */
export function normalizeStories(
  ledger: Ledger,
  project: ProjectConfig,
  team: Team,
  check: BacklogCheck,
): string[] {
  const warnings: string[] = [];
  for (const s of check.stories) {
    warnings.push(...normalizeStory(s, project, team));
    ledger.writeStory(s);
  }
  return warnings;
}

/** normalizeStories for one story, without writing it: returns the warnings. */
export function normalizeStory(s: Story, project: ProjectConfig, team: Team): string[] {
  const warnings: string[] = [];
  const roles = new Set(team.agents.map((a) => a.role));
  const needs: string[] = [];
  for (const n of s.needs) {
    const role = NEEDS_ALIASES[n] ?? n;
    if (roles.has(role)) {
      if (!needs.includes(role)) needs.push(role);
    } else warnings.push(`${s.id}: no ${role} on the team, so that review is skipped`);
  }
  s.needs = needs;
  s.branch = storyBranch(s, project.git.branch_prefix);
  if (s.status === "draft") {
    s.history.push({ at: new Date().toISOString(), from: "draft", to: "ready", reason: "backlog validated" });
    s.status = "ready";
  }
  return warnings;
}

const FINISHED: Story["status"][] = ["done", "merged", "cancelled"];

function nextSprintId(prev: Sprint | undefined): string {
  if (!prev) return "sprint-01";
  if (prev.status === "planned") return prev.id; // re-planned before it started
  const n = Number(prev.id.match(/(\d+)$/)?.[1] ?? 0) + 1;
  return `sprint-${String(n).padStart(2, "0")}`;
}

/**
 * Writes the next sprint: the unfinished stories, by wave, up to `workflow.sprint_points` (a story
 * comes in only with its unfinished dependencies). The previous sprint, if it started, is closed and
 * its unfinished stories are carried over.
 */
export function planSprint(ledger: Ledger, project: ProjectConfig): Sprint {
  const prev = ledger.currentSprint();
  const all = ledger.stories();
  const pool = all.filter((s) => !FINISHED.includes(s.status));
  const inPool = new Set(pool.map((s) => s.id));
  const graph = analyzeGraph(
    pool.map((s) => ({
      id: s.id,
      estimate: s.estimate,
      depends_on: s.depends_on.filter((d) => inPool.has(d)),
    })),
  );
  const byId = new Map(pool.map((s) => [s.id, s]));
  const cap = project.workflow.sprint_points;
  const chosen = new Set<string>();
  let points = 0;
  for (const id of graph.waves.flat()) {
    const st = byId.get(id)!;
    const depsIn = st.depends_on.filter((d) => inPool.has(d)).every((d) => chosen.has(d));
    if (!depsIn || (chosen.size && points + st.estimate > cap)) continue;
    chosen.add(id);
    points += st.estimate;
  }
  const waves = graph.waves.map((w) => w.filter((id) => chosen.has(id))).filter((w) => w.length);
  const id = nextSprintId(prev);
  const carried = prev && prev.id !== id ? prev.stories.filter((x) => chosen.has(x)) : [];
  if (prev && prev.id !== id && prev.status !== "done") {
    prev.status = "done";
    prev.finished_at = new Date().toISOString();
    ledger.writeSprint(prev);
    ledger.appendEvent("sprint.closed", { data: { sprint: prev.id, carried_over: carried } });
  }
  const sprint = SprintSchema.parse({
    id,
    stories: [...chosen].sort(byNaturalId),
    waves,
    points,
    status: "planned",
    carried_over: carried,
  });
  ledger.writeSprint(sprint);
  return sprint;
}

/** The sprint's critical path; dependencies outside the sprint (already merged) are ignored. */
export function sprintCriticalPath(stories: Story[], sprint: Sprint): { path: string[]; points: number } {
  const inSprint = new Set(sprint.stories);
  const g = analyzeGraph(
    stories
      .filter((s) => inSprint.has(s.id))
      .map((s) => ({
        id: s.id,
        estimate: s.estimate,
        depends_on: s.depends_on.filter((d) => inSprint.has(d)),
      })),
  );
  return { path: g.criticalPath, points: g.criticalPoints };
}

/** A text view of the plan: waves, dependencies, accepted overlap risks. */
export function renderPlan(
  stories: Story[],
  sprint: Sprint | undefined,
  acceptedRisks: BacklogCheck["acceptedRisks"] = [],
): string {
  const byId = new Map(stories.map((s) => [s.id, s]));
  const lines: string[] = [];
  if (sprint)
    lines.push(
      `${sprint.id}: ${sprint.stories.length} stories, ${sprint.points} points, ${sprint.waves.length} waves`,
    );
  (sprint?.waves ?? []).forEach((wave, i) => {
    lines.push(`\nWave ${i + 1}${wave.length > 1 ? ` (${wave.length} in parallel)` : ""}`);
    for (const id of wave) {
      const s = byId.get(id);
      if (!s) continue;
      const deps = s.depends_on.length ? `  ← ${s.depends_on.join(", ")}` : "";
      const needs = s.needs.length ? `  [${s.needs.join(", ")}]` : "";
      lines.push(`  ${s.id} (${s.estimate}p, ${s.status}) ${s.title}${deps}${needs}`);
    }
  });
  if (sprint?.stories.length) {
    const cp = sprintCriticalPath(stories, sprint);
    if (cp.path.length)
      lines.push(
        `\nCritical path (${cp.points} of ${sprint.points} points): ${cp.path.join(" → ")}` +
          (cp.points / Math.max(1, sprint.points) > 0.6
            ? "\n  Most of the sprint is one chain: splitting along interfaces would let more run in parallel."
            : ""),
      );
  }
  if (acceptedRisks.length) {
    lines.push("\nAccepted overlap risks (no dependency):");
    for (const r of acceptedRisks) lines.push(`  ${r.a} ~ ${r.b}: ${r.areas.join(", ")}`);
  }
  return lines.join("\n");
}
