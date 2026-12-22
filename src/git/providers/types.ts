// Git hosting providers (docs/06-git-providers.md): what the cloud merge flow needs from a forge CLI.
// Local projects have no provider; their merge is the local fast-forward in src/git/merge.ts.
import { basename } from "node:path";
import { redact } from "../../util/redact.ts";

export type ProviderId = "local" | "github" | "gitlab" | "gitea";
export type ForgeId = Exclude<ProviderId, "local">;
export type MergeMethod = "squash" | "merge" | "rebase";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a CLI without a shell. Every forge call goes through one of these, so tests can inject a fake. */
export type Exec = (
  bin: string,
  argv: string[],
  opts: { cwd: string; timeoutMs?: number },
) => Promise<ExecResult>;

export interface ProbeResult {
  id: ForgeId;
  bin: string;
  installed: boolean;
  version?: string;
  authenticated: boolean;
  /** owner/name (GitHub, Gitea) or group/project (GitLab). */
  repo?: string;
  defaultBranch?: string;
  /** Whether this provider was tested against a real host (GitHub) or only against the fake forge. */
  verified: boolean;
  problems: string[];
  warnings: string[];
}

export type CheckState = "pending" | "success" | "failure" | "skipped";
export type ChecksRollup = "none" | "pending" | "success" | "failure";

export interface Check {
  name: string;
  state: CheckState;
  url?: string;
}

export type ReviewState = "approved" | "changes_requested" | "required" | "none";

/** A pull request (GitHub, Gitea) or merge request (GitLab). */
export interface ChangeRequest {
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  /** Whether the forge says it merges cleanly; "unknown" while it is still computing. */
  mergeable: "yes" | "no" | "unknown";
  review: ReviewState;
  head: string;
  base: string;
  /** The head commit the checks belong to. */
  headSha?: string;
  draft: boolean;
  checks: Check[];
  rollup: ChecksRollup;
}

export interface OpenChangeRequest {
  head: string;
  base: string;
  title: string;
  /** A file holding the body: bodies never go through argv or a shell. */
  bodyFile: string;
  draft?: boolean;
}

export interface IssueInput {
  title: string;
  bodyFile: string;
  labels: string[];
  /** The milestone's title; unset leaves the issue's milestone as it is. */
  milestone?: string;
}

/** Changes to an issue; what is unset stays as it is. */
export interface IssueEdit extends Partial<IssueInput> {
  closed?: boolean;
  /** Close it as "not planned" instead of "completed". */
  notPlanned?: boolean;
  /** Take it out of its milestone. */
  noMilestone?: boolean;
}

/** An issue as the forge has it (the GitHub issue tracker reads these). */
export interface Issue {
  number: number;
  url: string;
  title: string;
  body: string;
  labels: string[];
  open: boolean;
  /** Closed as "not planned". */
  notPlanned: boolean;
  /** Its author can write to the repository (owner, member or collaborator). */
  trusted: boolean;
}

/** What `tracker.provider` needs from a forge. */
export interface IssueStore {
  /** Every issue with this label, open and closed, oldest first. */
  listIssues(label: string): Promise<Issue[]>;
  getIssue(n: number): Promise<Issue>;
  createIssue(o: IssueInput): Promise<{ number: number; url: string }>;
  editIssue(n: number, o: IssueEdit): Promise<void>;
  /** The milestone with this title, open or closed (a crash may have left one without a ledger record). */
  findMilestone(title: string): Promise<Milestone | undefined>;
  createMilestone(o: MilestoneInput): Promise<Milestone>;
  updateMilestone(n: number, o: MilestoneInput): Promise<void>;
}

/** A milestone (GitHub): Mozart keeps one per sprint. */
export interface MilestoneInput {
  title: string;
  bodyFile: string;
  closed: boolean;
}

export interface Milestone {
  number: number;
  url: string;
  state: "open" | "closed";
}

export interface GitProvider {
  readonly id: ForgeId;
  probe(): Promise<ProbeResult>;
  openChangeRequest(o: OpenChangeRequest): Promise<ChangeRequest>;
  updateChangeRequest(n: number, o: { title?: string; bodyFile?: string }): Promise<void>;
  /** The open change request for `head` into `base`, else the latest merged one (crash recovery). */
  findChangeRequest(head: string, base: string): Promise<ChangeRequest | undefined>;
  getChangeRequest(n: number): Promise<ChangeRequest>;
  /** The failing checks' logs, capped at `max` characters. */
  failedCheckLog(cr: ChangeRequest, max: number): Promise<string>;
  /**
   * Comments from reviews that requested changes, and line comments, submitted after `since` (ISO
   * time). A forge keeps "changes requested" as the decision after new pushes until the reviewer
   * approves, so only reviews newer than the last push are new requests.
   */
  reviewComments(n: number, since?: string): Promise<string[]>;
  comment(n: number, bodyFile: string): Promise<void>;
  /** Takes a change request out of draft: forges do not merge drafts. */
  markReady(n: number): Promise<void>;
  merge(n: number, method: MergeMethod): Promise<void>;
  /** Closes a change request without merging it (a cancelled story). */
  close(n: number): Promise<void>;
}

export class ForgeError extends Error {
  readonly bin: string;
  readonly argv: string[];
  readonly code: number;
  readonly stderr: string;
  constructor(bin: string, argv: string[], res: ExecResult) {
    const what = redact(res.stderr.trim() || res.stdout.trim()).slice(-600);
    super(`${basename(bin)} ${argv.slice(0, 3).join(" ")} failed (${res.code}): ${what}`);
    this.bin = bin;
    this.argv = argv;
    this.code = res.code;
    this.stderr = redact(res.stderr);
  }
}

export { redact };

/**
 * True for a failure of the network or the forge's service rather than a refusal: worth trying
 * again later (timeouts, refused or reset connections, TLS, DNS, HTTP 5xx and 429).
 */
export function isTransientForgeError(e: unknown): boolean {
  const text = e instanceof Error ? e.message : String(e);
  return /timed? ?out|timeout|deadline exceeded|connection (refused|reset)|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|no such host|TLS handshake|unexpected EOF|\bEOF\b|network is unreachable|HTTP (5\d\d|429)|\b(50[0-4])\b.*(Server Error|Bad Gateway|Service Unavailable|Gateway Time)|rate limit|secondary rate/i.test(
    text,
  );
}
