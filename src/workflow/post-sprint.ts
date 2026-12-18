// Post-sprint tasks (workflow.post_sprint, docs/04-workflow.md "Post-sprint tasks"): once every story of
// a sprint is finished, each configured task becomes a story for its role (a tech writer checking the
// docs, say), told what the sprint merged. It runs, is reviewed and merges like any other story; the
// retro and the sprint's end wait for it.
import type { PostSprintTask, ProjectConfig } from "../config/project.ts";
import { agentsFor, NEEDS_ALIASES, type Team } from "../config/team.ts";
import { cap } from "../context/broker.ts";
import { storyBranch } from "../git/worktree.ts";
import type { Ledger } from "../ledger/ledger.ts";
import { StorySchema, type Sprint, type Story } from "../ledger/schemas.ts";
import { canImplement } from "../harness/profiles.ts";

export interface PostSprintPlan {
  stories: Story[];
  /** Tasks left out (no agent for the role, a role that cannot implement) and reviews dropped. */
  warnings: string[];
}

/** What the sprint merged, for the task's description. */
export function sprintChanges(stories: Story[]): string {
  return stories
    .map((s) => {
      const files = s.files_changed.length
        ? ` Files: ${s.files_changed.slice(0, 20).join(", ")}${s.files_changed.length > 20 ? ", ..." : ""}`
        : "";
      return `- ${s.id} ${s.title}: ${s.summary ?? "(merged)"}${files}`;
    })
    .join("\n");
}

function description(task: PostSprintTask, sprint: Sprint, merged: Story[]): string {
  return [
    task.task.trim(),
    `This is a post-sprint task: it runs after every story of ${sprint.id} finished, on the integration branch with all of their work merged.`,
    "If nothing needs to change, change nothing and report done: that finishes the task.",
    `## What ${sprint.id} merged\n\n${cap(sprintChanges(merged) || "Nothing.", 8000, "merged stories")}`,
  ].join("\n\n");
}

/**
 * The stories for the sprint's post-sprint tasks, numbered after the highest story id. Writes nothing.
 * None when the sprint merged nothing, except for tasks marked `always`.
 */
export function planPostSprint(
  ledger: Ledger,
  project: ProjectConfig,
  team: Team,
  sprint: Sprint,
  sprintStories: Story[],
): PostSprintPlan {
  const merged = sprintStories.filter((s) => s.status === "done" && !s.post_sprint);
  const warnings: string[] = [];
  const stories: Story[] = [];
  let next = Math.max(0, ...ledger.storyIds().map((id) => Number(id.slice(2)))) + 1;
  const roles = new Set(team.agents.map((a) => a.role));
  const at = new Date().toISOString();
  for (const task of project.workflow.post_sprint) {
    if (!merged.length && !task.always) continue;
    const agent = agentsFor(team, task.role)[0];
    if (!agent) {
      warnings.push(`"${task.title}": the team has no ${task.role} (set its count in team.yaml)`);
      continue;
    }
    if (!canImplement(agent.profile)) {
      warnings.push(
        `"${task.title}": ${task.role} cannot implement (its profile ${agent.profile.name} does not extend engineer)`,
      );
      continue;
    }
    const needs: string[] = [];
    for (const n of task.needs) {
      const role = NEEDS_ALIASES[n] ?? n;
      if (roles.has(role) && role !== task.role && !needs.includes(role)) needs.push(role);
      else if (!roles.has(role))
        warnings.push(`"${task.title}": no ${role} on the team, so that review is skipped`);
    }
    const id = `S-${String(next++).padStart(3, "0")}`;
    const story = StorySchema.parse({
      id,
      title: task.title,
      description: description(task, sprint, merged),
      acceptance_criteria: task.acceptance_criteria.length
        ? task.acceptance_criteria
        : [`${task.title}, for everything ${sprint.id} merged.`, "Nothing unrelated to the task changes."],
      estimate: 1,
      roles: [task.role],
      needs,
      areas: task.areas,
      status: "ready",
      post_sprint: sprint.id,
      history: [{ at, from: "draft", to: "ready", reason: `post-sprint task of ${sprint.id}` }],
    });
    story.branch = storyBranch(story, project.git.branch_prefix);
    stories.push(story);
  }
  return { stories, warnings };
}
