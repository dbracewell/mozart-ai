// The JSON the server sends (src/server/state.ts and the ledger schemas), as the client sees it.
// Kept here rather than imported, because web/ is typechecked against the DOM, not Node.

export type StoryStatus =
  | "draft"
  | "ready"
  | "in_progress"
  | "blocked"
  | "failed"
  | "escalated"
  | "in_review"
  | "changes_requested"
  | "verified"
  | "merging"
  | "conflict"
  | "merged"
  | "done"
  | "cancelled";

export type NeedsYouItem =
  | { kind: "gate"; gate: "features" | "design" | "sprint"; text: string }
  | { kind: "question"; story: string; title: string; questions: string[]; escalation?: string; text: string }
  | {
      kind: "permission";
      story: string;
      title: string;
      commands: string[];
      questions: string[];
      text: string;
    }
  | { kind: "escalated"; story: string; title: string; reason: string; text: string }
  | { kind: "waiting"; story: string; title: string; on: string[]; cancelled: string[]; text: string }
  | { kind: "pr_review"; story: string; title: string; number: number; url: string; text: string }
  | { kind: "promote"; sprint: string; number: number; url: string; text: string }
  | { kind: "budget"; spent: number; limit: number; text: string }
  | { kind: "planning"; message: string; run?: string; next: boolean; text: string };

export interface StoryCard {
  id: string;
  epic?: string;
  title: string;
  status: StoryStatus;
  estimate: number;
  depends_on: string[];
  needs: string[];
  areas: string[];
  /** The implementing role, when it is not the engineer. */
  role?: string;
  /** Its A/B experiment arm. */
  arm?: string;
  /** Stacked mode: the unmerged dependency its branch started from. */
  stackedOn?: string;
  assignee?: string;
  active?: { run: string; kind: string; agent: string };
  awaiting_human: boolean;
  escalation?: string;
  sprint?: string;
  since?: string;
  costUsd: number;
  runs: number;
  pr?: StoryPr;
}

export interface StoryPr {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  rollup: "none" | "pending" | "success" | "failure";
  review: "approved" | "changes_requested" | "required" | "none";
  waiting?: "ci" | "review";
  checks: { name: string; state: "pending" | "success" | "failure" | "skipped"; url?: string }[];
}

export interface AgentCard {
  name: string;
  role: string;
  harness: string;
  model?: string;
  current?: { story: string; kind: string; run: string };
  runs: number;
  succeeded: number;
  costUsd: number;
  durationMs: number;
  outputTokens: number;
}

export interface Aggregate {
  key: string;
  runs: number;
  failed: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  durationMs: number;
}

export interface SprintStat {
  id: string;
  status: string;
  stories: number;
  points: number;
  pointsDone: number;
  carriedOver: number;
  costUsd: number;
  planningCostUsd: number;
  interventions: number;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
}

export interface Metrics {
  sprint?: {
    id: string;
    status: string;
    startedAt?: string;
    finishedAt?: string;
    points: number;
    stories: number;
  };
  counts: Record<StoryStatus, number>;
  storiesDone: number;
  storiesTotal: number;
  pointsDone: number;
  pointsTotal: number;
  medianLeadTimeMs?: number;
  firstPassRate?: number;
  failedAttempts: number;
  escalations: number;
  reviewCycles: number;
  conflicts: number;
  byRole: Aggregate[];
  byHarness: Aggregate[];
  byStory: { id: string; costUsd: number; runs: number }[];
  cost: { totalUsd: number; basis: string; runsWithoutCost: number; uncostedHarnesses: string[] };
  parallelism: { achieved: number; possible: number };
  interventions: number;
  projectInterventions: number;
  approvals: number;
  elapsedMs?: number;
  sprintCostUsd: number;
  planningCostUsd: number;
  projections: {
    sprints: SprintStat[];
    velocity?: number;
    throughputPerDay?: number;
    costPerPoint?: number;
    pointsDoneTotal: number;
    burndown: { at: string; remaining: number }[];
    forecastFinish?: string;
  };
}

export interface GateStatus {
  featuresDrafted: boolean;
  featuresApproved: boolean;
  featuresChangedSinceApproval: boolean;
  designDrafted: boolean;
  designApprovalRequired: boolean;
  designApproved: boolean;
  planReady: boolean;
  sprintApproved: boolean;
  sprintDone: boolean;
}

export interface ServeStatus {
  mode: "serve" | "read_only";
  engine: "running" | "idle" | "paused" | "planning" | "stopping" | "read_only";
  message?: string;
  planning?: boolean;
  changing?: boolean;
  /** The PM is writing a status report. */
  reporting?: boolean;
  chatBusy?: boolean;
}

export interface ChatMessage {
  at: string;
  role: "human" | "pm" | "system";
  text: string;
  files?: string[];
  run?: string;
  costUsd?: number;
}

export interface ChatInfo {
  state: { mode: "discover" | "steer"; turns: number; drafted?: boolean; session?: string };
  messages: ChatMessage[];
  busy: boolean;
}

export interface DashboardState {
  project: string;
  generatedAt: string;
  serve: ServeStatus;
  gates: GateStatus;
  next?: string;
  needsYou: NeedsYouItem[];
  sprint?: {
    id: string;
    status: string;
    waves: string[][];
    points: number;
    criticalPath: string[];
    carriedOver: string[];
  };
  sprints: string[];
  stories: StoryCard[];
  team: AgentCard[];
  metrics: Metrics;
  leaderboard: Leaderboard;
  followUpsOpen: number;
  learningsPending: number;
  promptNotesPending: number;
  budget: { enforced: boolean; perSprintUsd: number; perStoryUsd: number; perRunUsd: number };
  lastSeq: number;
}

export interface LedgerEvent {
  seq: number;
  ts: string;
  type: string;
  story?: string;
  run?: string;
  data?: Record<string, unknown>;
}

export interface ActivityLine {
  at: string;
  type: "message" | "tool" | "file" | "error" | "usage";
  text: string;
  ok?: boolean;
  run?: string;
  story?: string;
  agent?: string;
  kind?: string;
}

export interface RunRecord {
  id: string;
  kind: string;
  role: string;
  agent: string;
  harness: string;
  model?: string;
  story?: string;
  started_at: string;
  finished_at?: string;
  outcome?: string;
  reason?: string;
  status?: string;
  verdict?: string;
  summary?: string;
  usage?: { inputTokens: number; outputTokens: number; costUsd?: number };
  cost_basis?: string;
  duration_ms?: number;
  violations?: string[];
}

export interface Story extends Omit<StoryCard, "costUsd" | "runs" | "since" | "sprint"> {
  /** Its GitHub issue (tracker.provider). */
  issue?: { number: number; url: string };
  description: string;
  acceptance_criteria: string[];
  risk: string;
  branch?: string;
  summary?: string;
  files_changed: string[];
  merged_sha?: string;
  questions: string[];
  permission_requests: string[];
  attempts: { at: string; run: string; kind: string; outcome: string; reason?: string }[];
  reviews: {
    at: string;
    cycle: number;
    role: string;
    agent: string;
    run: string;
    verdict: "pass" | "fail" | "error";
    summary: string;
    findings: string[];
  }[];
  notes: { at: string; kind: string; text: string }[];
  history: { at: string; from: string; to: string; reason?: string }[];
}

export interface FollowUp {
  id: string;
  story: string;
  source: string;
  text: string;
  status: "open" | "planned" | "done" | "dismissed";
  reason?: string;
  created: string;
}

export interface Learning {
  id: string;
  text: string;
  tags: string[];
  source: string;
  status: "pending" | "accepted" | "rejected" | "retired";
  similar_to?: string;
  created: string;
  reason?: string;
}

/** A search result from /api/search (src/memory/search.ts). */
export interface SearchHit {
  kind: string;
  ref: string;
  title: string;
  text: string;
  tags: string[];
  story?: string;
  score: number;
}

export interface PromptNote {
  id: string;
  role: string;
  text: string;
  reason: string;
  source: string;
  sprint?: string;
  status: "pending" | "approved" | "rejected" | "retired";
  created: string;
  decided?: string;
  note?: string;
}

// src/report/leaderboard.ts
export type CostBasis = "billed" | "notional" | "unknown" | "mixed" | "none";

export interface LeaderboardRowBase {
  key: string;
  role: string;
  harness: string;
  model: string;
  runs: number;
  n: number;
  tooFew: boolean;
  meanDurationMs?: number;
  outputTokens: number;
  costUsd: number;
  costBasis: CostBasis;
}

export interface ImplementRow extends LeaderboardRowBase {
  stories: number;
  done: number;
  pointsDone: number;
  firstPassRate?: number;
  escalations: number;
  costPerPoint?: number;
}

export interface ReviewRow extends LeaderboardRowBase {
  pass: number;
  fail: number;
  errors: number;
  findingsPerReview?: number;
}

export interface OtherRow extends LeaderboardRowBase {
  kinds: string[];
  successRate?: number;
}

export interface ExperimentArmStat {
  arm: string;
  stories: number;
  points: number;
  done: number;
  firstPassRate?: number;
  meanDurationMs?: number;
  costUsd: number;
  costBasis: CostBasis;
  outputTokens: number;
  tooFew: boolean;
}

export interface Leaderboard {
  implement: ImplementRow[];
  review: ReviewRow[];
  other: OtherRow[];
  experiments: { id: string; role: string; arms: ExperimentArmStat[] }[];
}

// src/portfolio.ts
export interface ProjectSummary {
  dir: string;
  shownDir: string;
  name: string;
  error?: string;
  sprint?: { id: string; status: string };
  storiesDone: number;
  storiesTotal: number;
  pointsDone: number;
  pointsTotal: number;
  needsYou: number;
  needsYouText?: string;
  sprintCostUsd: number;
  projectCost: string;
  projectCostUsd: number;
  costBasis: "billed" | "notional" | "mixed" | "none";
  lastEventAt?: string;
  served?: { port: number; url: string };
  heldBy?: string;
}
