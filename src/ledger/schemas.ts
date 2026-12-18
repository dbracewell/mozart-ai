// Ledger record schemas (docs/02-architecture.md, "Core data model"). Files under .mozart/ are the
// source of truth; these schemas validate them on read and write.
import { z } from "zod";

export const STORY_STATUSES = [
  "draft",
  "ready",
  "in_progress",
  "blocked",
  "failed",
  "escalated",
  "in_review",
  "changes_requested",
  "verified",
  "merging",
  "conflict",
  "merged",
  "done",
  "cancelled",
] as const;
export type StoryStatus = (typeof STORY_STATUSES)[number];

export const StoryIdSchema = z.string().regex(/^S-\d+$/, "story ids look like S-001");
export const EpicIdSchema = z.string().regex(/^E-\d+$/, "epic ids look like E-1");

const Timestamped = { at: z.string() };

/** Context carried into the story's next run: answers, reviewer findings, failing test output. */
export const StoryNoteSchema = z.object({
  ...Timestamped,
  kind: z.enum(["answer", "findings", "test_failure", "prior_attempt", "conflict", "human", "change"]),
  text: z.string(),
  /** Set once the note has been given to a resumed session, which then already has it. */
  delivered: z.boolean().default(false),
});
export type StoryNote = z.infer<typeof StoryNoteSchema>;

export const ReviewSchema = z.object({
  ...Timestamped,
  cycle: z.number().int().nonnegative(),
  role: z.string(),
  agent: z.string(),
  run: z.string(),
  verdict: z.enum(["pass", "fail", "error"]),
  summary: z.string().default(""),
  findings: z.array(z.string()).default([]),
  commit: z.string().optional(),
});
export type Review = z.infer<typeof ReviewSchema>;

export const AttemptSchema = z.object({
  ...Timestamped,
  run: z.string(),
  kind: z.string(),
  outcome: z.string(),
  reason: z.string().optional(),
});

/** A story's pull/merge request on the forge (Phase 3, git.provider other than local). */
export const StoryPrSchema = z.object({
  number: z.number().int().positive(),
  url: z.string(),
  state: z.enum(["open", "closed", "merged"]),
  /** Checks on the pushed head: none, pending, success or failure. */
  rollup: z.enum(["none", "pending", "success", "failure"]).default("none"),
  checks: z
    .array(
      z.object({
        name: z.string(),
        state: z.enum(["pending", "success", "failure", "skipped"]),
        url: z.string().optional(),
      }),
    )
    .default([]),
  review: z.enum(["approved", "changes_requested", "required", "none"]).default("none"),
  head_sha: z.string().optional(),
  pushed_at: z.string().optional(),
  /** What the merge waits for: CI, or a human's approval on the forge. */
  waiting: z.enum(["ci", "review"]).optional(),
  ci_failures: z.number().int().nonnegative().default(0),
});
export type StoryPr = z.infer<typeof StoryPrSchema>;

export const StorySchema = z.object({
  id: StoryIdSchema,
  epic: EpicIdSchema.optional(),
  title: z.string().min(1),
  description: z.string().default(""),
  acceptance_criteria: z.array(z.string()).min(1, "at least one acceptance criterion"),
  estimate: z.number().int().positive(),
  roles: z.array(z.string()).default(["engineer"]),
  /** Review gates: team role keys (tester, security_engineer, code_reviewer). */
  needs: z.array(z.string()).default([]),
  depends_on: z.array(StoryIdSchema).default([]),
  areas: z.array(z.string()).default([]),
  risk: z.enum(["low", "medium", "high"]).default("low"),
  /** Stories this one may overlap with by `areas`, accepted by the SM without an ordering dependency. */
  accepted_risks: z.array(StoryIdSchema).default([]),
  /** Follow-up ids (U-n) this story addresses. */
  follow_ups: z.array(z.string()).default([]),
  status: z.enum(STORY_STATUSES).default("draft"),
  assignee: z.string().optional(),
  branch: z.string().optional(),
  /** Worktree path relative to the repo, while the story has one. */
  worktree: z.string().optional(),
  /** The engineer session that can be resumed for fix runs (same harness, same worktree). */
  session: z.object({ harness: z.string(), id: z.string(), cwd: z.string() }).optional(),
  /** The run in flight, so a crash can be recovered. */
  active: z.object({ run: z.string(), kind: z.string(), agent: z.string() }).optional(),
  attempts: z.array(AttemptSchema).default([]),
  review_cycles: z.number().int().nonnegative().default(0),
  reviews: z.array(ReviewSchema).default([]),
  notes: z.array(StoryNoteSchema).default([]),
  questions: z.array(z.string()).default([]),
  /** Blocked and the SM could not answer: waiting for `mozart answer`. */
  awaiting_human: z.boolean().default(false),
  /** What kind of answer the human owes: a product decision, a command to allow, or other. */
  escalation: z.enum(["product", "permission", "other"]).optional(),
  /** Commands the engineer was denied and asked for (escalation "permission"). */
  permission_requests: z.array(z.string()).default([]),
  /** Engineer summary and changed files, kept for dependent stories' context. */
  summary: z.string().optional(),
  files_changed: z.array(z.string()).default([]),
  merged_sha: z.string().optional(),
  /** The A/B experiment arm this story was assigned to (team.yaml `experiments`). */
  experiment: z.object({ id: z.string(), arm: z.string() }).optional(),
  /** A post-sprint task (workflow.post_sprint): the sprint whose end created it. */
  post_sprint: z.string().optional(),
  /** Stacked mode: the unmerged dependency this story's branch started from, and that branch's tip then. */
  stacked_on: z.object({ story: z.string(), sha: z.string() }).optional(),
  pr: StoryPrSchema.optional(),
  /** Its mirrored issue on the forge (git.mirror_issues), and the status last written to it. */
  issue: z
    .object({
      number: z.number().int().positive(),
      url: z.string(),
      status: z.string(),
      /** The sprint whose milestone the issue was last put in. */
      sprint: z.string().optional(),
    })
    .optional(),
  history: z
    .array(z.object({ ...Timestamped, from: z.string(), to: z.string(), reason: z.string().optional() }))
    .default([]),
});
export type Story = z.infer<typeof StorySchema>;

export const EpicSchema = z.object({
  id: EpicIdSchema,
  title: z.string().min(1),
  description: z.string().default(""),
  features: z.array(z.string()).default([]),
  risk: z.enum(["low", "medium", "high"]).default("low"),
});
export type Epic = z.infer<typeof EpicSchema>;

export const SprintSchema = z.object({
  id: z.string(),
  stories: z.array(StoryIdSchema),
  waves: z.array(z.array(StoryIdSchema)),
  points: z.number().int().nonnegative(),
  status: z.enum(["planned", "started", "done"]).default("planned"),
  started_at: z.string().optional(),
  finished_at: z.string().optional(),
  /** Unfinished stories from the previous sprint that this one took over. */
  carried_over: z.array(z.string()).default([]),
  /** The stories made from workflow.post_sprint once the sprint's own stories were finished (set once). */
  post_sprint: z.array(StoryIdSchema).optional(),
  /** Its milestone on the forge (git.mirror_milestones), and the state last written to it. */
  milestone: z
    .object({ number: z.number().int().positive(), url: z.string(), state: z.enum(["open", "closed"]) })
    .optional(),
  /** The integration → main PR opened at sprint end, for the human to merge on the forge. */
  promote: z
    .object({
      number: z.number().int().positive(),
      url: z.string(),
      state: z.enum(["open", "closed", "merged"]),
    })
    .optional(),
});
export type Sprint = z.infer<typeof SprintSchema>;

export const UsageSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
});

export const RUN_KINDS = [
  "pm",
  "design",
  "backlog",
  "implement",
  "review",
  "conflict",
  "retro",
  "triage",
  "report",
] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** runs/R-000123/run.json: written at start, completed at the end. No `finished_at` = interrupted. */
export const RunRecordSchema = z.object({
  id: z.string().regex(/^R-\d{6}$/),
  kind: z.enum(RUN_KINDS),
  role: z.string(),
  agent: z.string(),
  harness: z.string(),
  model: z.string().optional(),
  story: StoryIdSchema.optional(),
  cwd: z.string(),
  started_at: z.string(),
  finished_at: z.string().optional(),
  outcome: z.string().optional(),
  reason: z.string().optional(),
  status: z.string().optional(),
  verdict: z.string().optional(),
  summary: z.string().optional(),
  session_id: z.string().optional(),
  repaired: z.boolean().optional(),
  usage: UsageSchema.optional(),
  /** "billed" for API-key auth, "notional" for list-price estimates on a subscription. */
  cost_basis: z.enum(["billed", "notional", "unknown"]).optional(),
  duration_ms: z.number().optional(),
  /** Files the run changed outside its permissions (reverted). */
  violations: z.array(z.string()).optional(),
  /** Where the run executed when not on the host (execution.isolation). */
  isolation: z.literal("docker").optional(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const EventSchema = z.object({
  seq: z.number().int().positive(),
  ts: z.string(),
  type: z.string(),
  story: z.string().optional(),
  run: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type MozartEvent = z.infer<typeof EventSchema>;

export const LearningSchema = z.object({
  id: z.string().regex(/^L-\d+$/),
  text: z.string(),
  tags: z.array(z.string()).default([]),
  source: z.string(),
  status: z.enum(["pending", "accepted", "rejected", "retired"]).default("pending"),
  created: z.string(),
  /** An accepted learning this one closely repeats, found when it was proposed: the retro merges or rejects it. */
  similar_to: z.string().optional(),
  /** Why the retro (or the human) accepted or rejected it. */
  reason: z.string().optional(),
});
export type Learning = z.infer<typeof LearningSchema>;

/**
 * A note the retro proposes for one role's prompt in this project (E21). Approved by the human, it is
 * appended to that role's system prompt; built-in prompts never change. In memory/prompt-notes.yaml.
 */
export const PromptNoteSchema = z.object({
  id: z.string().regex(/^P-\d+$/),
  role: z.string(),
  text: z.string().max(600),
  reason: z.string().default(""),
  /** The retro run that proposed it. */
  source: z.string(),
  sprint: z.string().optional(),
  status: z.enum(["pending", "approved", "rejected", "retired"]).default("pending"),
  created: z.string(),
  decided: z.string().optional(),
  /** Why it was rejected or retired. */
  note: z.string().optional(),
});
export type PromptNote = z.infer<typeof PromptNoteSchema>;

/**
 * Something worth doing later: a finding from a passing review, or an engineer's follow-up.
 * Kept in .mozart/backlog/follow-ups.yaml; open ones are candidates for the next sprint's plan.
 */
export const FollowUpSchema = z.object({
  id: z.string().regex(/^U-\d+$/),
  story: z.string(),
  source: z.string(),
  text: z.string(),
  /** done: work that merged later already covers it (the Scrum Master closes these at planning). */
  status: z.enum(["open", "planned", "done", "dismissed"]).default("open"),
  /** Why it was closed or dismissed. */
  reason: z.string().optional(),
  created: z.string(),
});
export type FollowUp = z.infer<typeof FollowUpSchema>;
