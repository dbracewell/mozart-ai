// GitHub through `gh` (tested against a real host in the Phase 3 exit run; see docs/06).
import { run } from "./exec.ts";
import type {
  ChangeRequest,
  Check,
  CheckState,
  ChecksRollup,
  Exec,
  GitProvider,
  Issue,
  IssueEdit,
  IssueInput,
  IssueStore,
  MergeMethod,
  Milestone,
  MilestoneInput,
  OpenChangeRequest,
  ProbeResult,
  ReviewState,
} from "./types.ts";

/** gh versions this adapter was tested with; others get a warning, not a refusal. */
export const GH_TESTED = { min: [2, 40], max: [2, 106] } as const;

const PR_FIELDS =
  "number,url,state,mergeable,reviewDecision,statusCheckRollup,headRefName,baseRefName,headRefOid,isDraft";

interface GhCheck {
  __typename?: string;
  // CheckRun
  name?: string;
  status?: string;
  conclusion?: string;
  detailsUrl?: string;
  workflowName?: string;
  // StatusContext
  context?: string;
  state?: string;
  targetUrl?: string;
}

interface GhPr {
  number: number;
  url: string;
  state: string;
  mergeable?: string;
  reviewDecision?: string;
  statusCheckRollup?: GhCheck[];
  headRefName: string;
  baseRefName: string;
  headRefOid?: string;
  isDraft?: boolean;
}

export function ghCheckState(c: GhCheck): CheckState {
  if (c.__typename === "StatusContext" || (c.context && !c.name)) {
    const s = (c.state ?? "").toUpperCase();
    if (s === "SUCCESS") return "success";
    if (s === "FAILURE" || s === "ERROR") return "failure";
    return "pending";
  }
  if ((c.status ?? "").toUpperCase() !== "COMPLETED") return "pending";
  const k = (c.conclusion ?? "").toUpperCase();
  if (k === "SUCCESS" || k === "NEUTRAL") return "success";
  if (k === "SKIPPED") return "skipped";
  return "failure"; // FAILURE, CANCELLED, TIMED_OUT, ACTION_REQUIRED, STARTUP_FAILURE, STALE
}

export function rollup(checks: Check[]): ChecksRollup {
  if (!checks.length) return "none";
  if (checks.some((c) => c.state === "failure")) return "failure";
  if (checks.some((c) => c.state === "pending")) return "pending";
  return "success";
}

export function parseGhPr(pr: GhPr): ChangeRequest {
  const checks: Check[] = (pr.statusCheckRollup ?? []).map((c) => ({
    name: c.name ? (c.workflowName ? `${c.workflowName} / ${c.name}` : c.name) : (c.context ?? "check"),
    state: ghCheckState(c),
    url: c.detailsUrl || c.targetUrl || undefined,
  }));
  const review: ReviewState =
    pr.reviewDecision === "APPROVED"
      ? "approved"
      : pr.reviewDecision === "CHANGES_REQUESTED"
        ? "changes_requested"
        : pr.reviewDecision === "REVIEW_REQUIRED"
          ? "required"
          : "none";
  const state = pr.state.toUpperCase();
  return {
    number: pr.number,
    url: pr.url,
    state: state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open",
    mergeable: pr.mergeable === "MERGEABLE" ? "yes" : pr.mergeable === "CONFLICTING" ? "no" : "unknown",
    review,
    head: pr.headRefName,
    base: pr.baseRefName,
    headSha: pr.headRefOid,
    draft: !!pr.isDraft,
    checks,
    rollup: rollup(checks),
  };
}

export function parseVersion(text: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(text)?.[1];
}

export function versionWarning(
  version: string | undefined,
  tested: { min: readonly number[]; max: readonly number[] },
  bin: string,
): string | undefined {
  if (!version) return `could not read the ${bin} version`;
  const [maj = 0, min = 0] = version.split(".").map(Number);
  const cmp = (a: readonly number[]) => maj - a[0]! || min - a[1]!;
  if (cmp(tested.min) < 0 || cmp(tested.max) > 0)
    return `${bin} ${version} is outside the tested range ${tested.min.join(".")}–${tested.max.join(".")}.x`;
  return undefined;
}

export class GitHubProvider implements GitProvider, IssueStore {
  readonly id = "github" as const;
  private readonly exec: Exec;
  private readonly repo: string;
  private readonly bin: string;

  constructor(repo: string, exec: Exec, bin = "gh") {
    this.repo = repo;
    this.exec = exec;
    this.bin = bin;
  }

  private gh(argv: string[]): Promise<string> {
    return run(this.exec, this.bin, argv, this.repo);
  }

  async probe(): Promise<ProbeResult> {
    const r: ProbeResult = {
      id: "github",
      bin: this.bin,
      installed: false,
      authenticated: false,
      verified: true,
      problems: [],
      warnings: [],
    };
    const v = await this.exec(this.bin, ["--version"], { cwd: this.repo });
    if (v.code !== 0) {
      r.problems.push(`${this.bin} is not installed (https://cli.github.com)`);
      return r;
    }
    r.installed = true;
    r.version = parseVersion(v.stdout);
    const w = versionWarning(r.version, GH_TESTED, this.bin);
    if (w) r.warnings.push(w);
    // Only the exit status: the output names the account, which Mozart does not record.
    r.authenticated = (await this.exec(this.bin, ["auth", "status"], { cwd: this.repo })).code === 0;
    if (!r.authenticated) {
      r.problems.push(`${this.bin} is not signed in: run \`${this.bin} auth login\``);
      return r;
    }
    const repo = await this.exec(this.bin, ["repo", "view", "--json", "nameWithOwner,defaultBranchRef"], {
      cwd: this.repo,
    });
    if (repo.code !== 0) r.problems.push(`${this.bin} cannot see this repository's GitHub remote`);
    else {
      const j = JSON.parse(repo.stdout) as { nameWithOwner?: string; defaultBranchRef?: { name?: string } };
      r.repo = j.nameWithOwner;
      r.defaultBranch = j.defaultBranchRef?.name;
    }
    return r;
  }

  async openChangeRequest(o: OpenChangeRequest): Promise<ChangeRequest> {
    const argv = [
      "pr",
      "create",
      "--base",
      o.base,
      "--head",
      o.head,
      "--title",
      o.title,
      "--body-file",
      o.bodyFile,
    ];
    if (o.draft) argv.push("--draft");
    const out = await this.gh(argv);
    const n = /\/pull\/(\d+)/.exec(out)?.[1];
    if (n) return this.getChangeRequest(Number(n));
    const found = await this.findChangeRequest(o.head, o.base);
    if (!found) throw new Error(`gh pr create printed no pull request URL: ${out.slice(0, 200)}`);
    return found;
  }

  async updateChangeRequest(n: number, o: { title?: string; bodyFile?: string }): Promise<void> {
    const argv = ["pr", "edit", String(n)];
    if (o.title) argv.push("--title", o.title);
    if (o.bodyFile) argv.push("--body-file", o.bodyFile);
    if (argv.length > 3) await this.gh(argv);
  }

  async findChangeRequest(head: string, base: string): Promise<ChangeRequest | undefined> {
    const out = await this.gh([
      "pr",
      "list",
      "--head",
      head,
      "--base",
      base,
      "--state",
      "all",
      "--json",
      PR_FIELDS,
    ]);
    const prs = (JSON.parse(out) as GhPr[]).map(parseGhPr);
    return (
      prs.find((p) => p.state === "open") ??
      prs.filter((p) => p.state === "merged").sort((a, b) => b.number - a.number)[0]
    );
  }

  async getChangeRequest(n: number): Promise<ChangeRequest> {
    return parseGhPr(JSON.parse(await this.gh(["pr", "view", String(n), "--json", PR_FIELDS])) as GhPr);
  }

  async failedCheckLog(cr: ChangeRequest, max: number): Promise<string> {
    const failed = cr.checks.filter((c) => c.state === "failure");
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const c of failed) {
      const id = /\/actions\/runs\/(\d+)/.exec(c.url ?? "")?.[1];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const res = await this.exec(this.bin, ["run", "view", id, "--log-failed"], { cwd: this.repo });
      if (res.code === 0) parts.push(`--- ${c.name} ---\n${tail(res.stdout, max)}`);
    }
    for (const c of failed.filter((c) => !/\/actions\/runs\/\d+/.test(c.url ?? "")))
      parts.push(`--- ${c.name}: failed${c.url ? ` (${c.url})` : ""} ---`);
    return tail(parts.join("\n"), max);
  }

  async reviewComments(n: number, since?: string): Promise<string[]> {
    const pr = JSON.parse(await this.gh(["pr", "view", String(n), "--json", "reviews"])) as {
      reviews?: { state?: string; body?: string; submittedAt?: string }[];
    };
    const after = (at?: string) => !since || !at || Date.parse(at) > Date.parse(since);
    const requested = (pr.reviews ?? []).filter(
      (r) => r.state === "CHANGES_REQUESTED" && after(r.submittedAt),
    );
    if (since && !requested.length) return [];
    const out = requested.filter((r) => r.body?.trim()).map((r) => r.body!.trim());
    if (!out.length) out.push("(the reviewer requested changes without a summary comment)");
    const lines = await this.exec(this.bin, ["api", `repos/{owner}/{repo}/pulls/${n}/comments`], {
      cwd: this.repo,
    });
    if (lines.code === 0)
      for (const c of JSON.parse(lines.stdout) as {
        path?: string;
        line?: number;
        body?: string;
        created_at?: string;
      }[])
        if (c.body?.trim() && after(c.created_at))
          out.push(`${c.path ?? ""}${c.line ? `:${c.line}` : ""}: ${c.body.trim()}`);
    return out;
  }

  async comment(n: number, bodyFile: string): Promise<void> {
    await this.gh(["pr", "comment", String(n), "--body-file", bodyFile]);
  }

  async close(n: number): Promise<void> {
    await this.gh(["pr", "close", String(n)]);
  }

  async markReady(n: number): Promise<void> {
    await this.gh(["pr", "ready", String(n)]);
  }

  async merge(n: number, method: MergeMethod): Promise<void> {
    // Not --delete-branch: gh would also delete and switch local branches, which the worktrees use.
    await this.gh(["pr", "merge", String(n), `--${method}`]);
  }

  private labels = new Set<string>();

  /** gh refuses labels the repository does not have; --force creates or updates them. */
  private async ensureLabels(names: string[]): Promise<void> {
    for (const l of names.filter((x) => !this.labels.has(x))) {
      await this.gh(["label", "create", l, "--force", "--color", "8a8a8a"]);
      this.labels.add(l);
    }
  }

  async createIssue(o: IssueInput): Promise<{ number: number; url: string }> {
    await this.ensureLabels(o.labels);
    const argv = ["issue", "create", "--title", o.title, "--body-file", o.bodyFile];
    for (const l of o.labels) argv.push("--label", l);
    if (o.milestone) argv.push("--milestone", o.milestone);
    const url = (await this.gh(argv)).trim();
    return { number: Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? 0), url };
  }

  // Read through the REST API: `gh issue list` leaves out the author's association with the repository.
  async listIssues(label: string): Promise<Issue[]> {
    const out: Issue[] = [];
    for (let page = 1; ; page++) {
      const batch = JSON.parse(
        await this.gh([
          "api",
          `repos/{owner}/{repo}/issues?labels=${encodeURIComponent(label)}&state=all&sort=created&direction=asc&per_page=100&page=${page}`,
        ]),
      ) as GhIssue[];
      out.push(...batch.filter((i) => !i.pull_request).map(toIssue));
      if (batch.length < 100) return out;
    }
  }

  async getIssue(n: number): Promise<Issue> {
    return toIssue(JSON.parse(await this.gh(["api", `repos/{owner}/{repo}/issues/${n}`])) as GhIssue);
  }

  async editIssue(n: number, o: IssueEdit): Promise<void> {
    const view = JSON.parse(await this.gh(["issue", "view", String(n), "--json", "labels,state"])) as {
      labels?: { name: string }[];
      state?: string;
    };
    const argv = ["issue", "edit", String(n)];
    if (o.title !== undefined) argv.push("--title", o.title);
    if (o.bodyFile) argv.push("--body-file", o.bodyFile);
    if (o.labels) {
      const labels = o.labels;
      await this.ensureLabels(labels);
      const have = new Set((view.labels ?? []).map((l) => l.name));
      for (const l of labels.filter((l) => !have.has(l))) argv.push("--add-label", l);
      // Only Mozart's own labels go: a status or an epic the story no longer has.
      for (const l of [...have].filter((l) => !labels.includes(l) && /^(status:|E-\d+$)/.test(l)))
        argv.push("--remove-label", l);
    }
    if (o.milestone) argv.push("--milestone", o.milestone);
    else if (o.noMilestone) argv.push("--remove-milestone");
    if (argv.length > 3) await this.gh(argv);
    const open = view.state !== "CLOSED";
    if (o.closed && open)
      await this.gh(["issue", "close", String(n), ...(o.notPlanned ? ["--reason", "not planned"] : [])]);
    if (o.closed === false && !open) await this.gh(["issue", "reopen", String(n)]);
  }

  // Milestones have no gh subcommand: the REST API through `gh api`, the description read from a file.
  async findMilestone(title: string): Promise<Milestone | undefined> {
    const all = JSON.parse(
      await this.gh(["api", "repos/{owner}/{repo}/milestones?state=all&per_page=100"]),
    ) as GhMilestone[];
    const m = all.find((x) => x.title === title);
    return m && toMilestone(m);
  }

  async createMilestone(o: MilestoneInput): Promise<Milestone> {
    const argv = ["api", "-X", "POST", "repos/{owner}/{repo}/milestones", "-f", `title=${o.title}`];
    argv.push("-F", `description=@${o.bodyFile}`, "-f", `state=${o.closed ? "closed" : "open"}`);
    return toMilestone(JSON.parse(await this.gh(argv)) as GhMilestone);
  }

  async updateMilestone(n: number, o: MilestoneInput): Promise<void> {
    const argv = ["api", "-X", "PATCH", `repos/{owner}/{repo}/milestones/${n}`, "-f", `title=${o.title}`];
    argv.push("-F", `description=@${o.bodyFile}`, "-f", `state=${o.closed ? "closed" : "open"}`);
    await this.gh(argv);
  }
}

interface GhIssue {
  number: number;
  html_url: string;
  title: string;
  body: string | null;
  state: string;
  state_reason?: string | null;
  labels: (string | { name: string })[];
  author_association?: string;
  pull_request?: unknown;
}

const toIssue = (i: GhIssue): Issue => ({
  number: i.number,
  url: i.html_url,
  title: i.title,
  body: i.body ?? "",
  labels: i.labels.map((l) => (typeof l === "string" ? l : l.name)),
  open: i.state !== "closed",
  notPlanned: i.state_reason === "not_planned",
  trusted: ["OWNER", "MEMBER", "COLLABORATOR"].includes(i.author_association ?? ""),
});

interface GhMilestone {
  number: number;
  title: string;
  html_url: string;
  state: string;
}

const toMilestone = (m: GhMilestone): Milestone => ({
  number: m.number,
  url: m.html_url,
  state: m.state === "closed" ? "closed" : "open",
});

function tail(text: string, max: number): string {
  return text.length <= max ? text : `…\n${text.slice(-max)}`;
}
