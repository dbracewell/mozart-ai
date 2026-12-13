// Team registry (docs/03-team-and-roles.md, "Team configuration"): the built-in team, merged with a
// project's .mozart/team.yaml, validated and resolved into concrete agents.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { z } from "zod";
import { PROFILES } from "../harness/profiles.ts";
import type { PermissionProfile, ProfileName } from "../harness/types.ts";

export const DEFAULT_TEAM_PATH = fileURLToPath(new URL("../../config/team.default.yaml", import.meta.url));
export const PROMPTS_DIR = fileURLToPath(new URL("../../prompts/", import.meta.url));

export const KNOWN_HARNESSES = ["claude-code", "agy", "codex", "opencode"];

const ProfileName = z.enum(["planner", "engineer", "reviewer", "auditor"]);

const AgentOverride = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "agent names are lowercase words joined by '-'"),
  harness: z.string().optional(),
  model: z.string().optional(),
});

const RoleConfig = z.object({
  count: z.number().int().nonnegative(),
  harness: z.string().optional(),
  model: z.string().optional(),
  permissions: ProfileName,
  prompt: z.string().optional(),
  max_concurrent: z.number().int().positive().optional(),
  agents: z.array(AgentOverride).optional(),
  talks_to_human: z.boolean().optional(),
  tools: z.array(z.string()).optional(),
});

export const TeamConfigSchema = z.object({
  version: z.literal(1),
  name: z.string(),
  defaults: z.object({
    harness: z.string(),
    model: z.string().optional(),
    timeout_minutes: z.number().positive(),
    stall_minutes: z.number().positive(),
  }),
  concurrency: z.object({ max_parallel_runs: z.number().int().positive() }),
  permission_profiles: z
    .partialRecord(
      ProfileName,
      z.object({
        write_paths: z.array(z.string()).optional(),
        shell: z.enum(["none", "read_only", "build_test"]).optional(),
      }),
    )
    .optional(),
  roles: z.record(z.string().regex(/^[a-z][a-z_]*$/), RoleConfig),
});
export type TeamConfig = z.infer<typeof TeamConfigSchema>;

/** Role keys Mozart's workflow drives directly. */
export const ROLE = {
  pm: "program_manager",
  tm: "tech_manager",
  sm: "scrum_master",
  engineer: "engineer",
  tester: "tester",
  security: "security_engineer",
  reviewer: "code_reviewer",
} as const;

/** Short names accepted in a story's `needs`. */
export const NEEDS_ALIASES: Record<string, string> = {
  tester: ROLE.tester,
  qa: ROLE.tester,
  security: ROLE.security,
  security_engineer: ROLE.security,
  reviewer: ROLE.reviewer,
  code_reviewer: ROLE.reviewer,
};

export interface Agent {
  name: string;
  role: string;
  harness: string;
  model?: string;
  profile: PermissionProfile;
  /** Absolute path of the role prompt. */
  prompt: string;
  timeoutSec: number;
  stallSec: number;
}

export interface Team {
  name: string;
  maxParallelRuns: number;
  agents: Agent[];
  /** Per-role concurrency limit (defaults to the role's agent count). */
  roleLimits: Record<string, number>;
  config: TeamConfig;
}

export class TeamError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deep merge for plain objects; arrays and scalars in `over` replace those in `base`. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out: Obj = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

function readYamlFile(path: string): unknown {
  try {
    return parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new TeamError(`${path}: ${(e as Error).message}`);
  }
}

/** Loads the built-in team and merges `.mozart/team.yaml` (or another file) over it. */
export function loadTeamConfig(repo?: string, overridePath?: string): TeamConfig {
  let raw = readYamlFile(DEFAULT_TEAM_PATH);
  const project = overridePath ?? (repo ? join(repo, ".mozart", "team.yaml") : undefined);
  if (project && existsSync(project)) raw = deepMerge(raw, readYamlFile(project));
  const r = TeamConfigSchema.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new TeamError(`team config: ${issues.join("; ")}`);
  }
  return r.data;
}

export function resolvePrompt(prompt: string, repo?: string): string {
  if (isAbsolute(prompt)) return prompt;
  if (repo && (prompt.includes("/") || prompt.endsWith(".md"))) {
    for (const base of [repo, join(repo, ".mozart")])
      if (existsSync(join(base, prompt))) return join(base, prompt);
  }
  return join(PROMPTS_DIR, prompt.endsWith(".md") ? prompt : `${prompt}.md`);
}

function validHarness(id: string): boolean {
  return KNOWN_HARNESSES.includes(id) || id.startsWith("fake:");
}

export function resolveTeam(cfg: TeamConfig, repo?: string): Team {
  const errors: string[] = [];
  const agents: Agent[] = [];
  const roleLimits: Record<string, number> = {};
  const profileFor = (name: ProfileName): PermissionProfile => {
    const o = cfg.permission_profiles?.[name];
    const base = PROFILES[name];
    return { ...base, writePaths: o?.write_paths ?? base.writePaths, shell: o?.shell ?? base.shell };
  };

  for (const [role, rc] of Object.entries(cfg.roles)) {
    if (rc.count === 0) continue;
    const prompt = resolvePrompt(rc.prompt ?? role.replaceAll("_", "-"), repo);
    if (!existsSync(prompt)) errors.push(`roles.${role}: prompt not found: ${prompt}`);
    const listed = rc.agents ?? [];
    const base = role.replaceAll("_", "-");
    for (let i = 0; i < rc.count; i++) {
      const o = listed[i];
      const name = o?.name ?? (rc.count === 1 ? base : `${base}-${i + 1}`);
      const roleHarness = rc.harness ?? cfg.defaults.harness;
      const harness = o?.harness ?? roleHarness;
      if (!validHarness(harness)) errors.push(`roles.${role}: unknown harness "${harness}" for ${name}`);
      // A model name only makes sense for the harness it was given with.
      const roleModel = rc.model ?? (roleHarness === cfg.defaults.harness ? cfg.defaults.model : undefined);
      agents.push({
        name,
        role,
        harness,
        model: o?.model ?? (harness === roleHarness ? roleModel : undefined),
        profile: profileFor(rc.permissions),
        prompt,
        timeoutSec: cfg.defaults.timeout_minutes * 60,
        stallSec: cfg.defaults.stall_minutes * 60,
      });
    }
    roleLimits[role] = Math.min(rc.max_concurrent ?? rc.count, rc.count);
  }
  const names = agents.map((a) => a.name);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  if (dup.length) errors.push(`duplicate agent names: ${[...new Set(dup)].join(", ")}`);
  for (const required of [ROLE.pm, ROLE.tm, ROLE.sm, ROLE.engineer])
    if (!agents.some((a) => a.role === required)) errors.push(`role ${required} needs at least one agent`);
  if (errors.length) throw new TeamError(errors.join("\n"));
  return {
    name: cfg.name,
    maxParallelRuns: cfg.concurrency.max_parallel_runs,
    agents,
    roleLimits,
    config: cfg,
  };
}

export function loadTeam(repo?: string): Team {
  return resolveTeam(loadTeamConfig(repo), repo);
}

export function agentsFor(team: Team, role: string): Agent[] {
  return team.agents.filter((a) => a.role === role);
}

export function firstAgent(team: Team, role: string): Agent {
  const a = agentsFor(team, role)[0];
  if (!a) throw new TeamError(`no agent for role ${role}`);
  return a;
}
