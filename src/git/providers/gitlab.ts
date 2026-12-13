// GitLab through `glab` (Phase 3 M4). Built from glab's documentation and GitLab's REST shapes, and
// tested only against the fake forge: not verified against a real GitLab (docs/06).
//
// `glab mr view N -F json` returns GitLab's REST MergeRequest (head_pipeline included); approvals,
// notes, pipeline jobs and lookups by branch go through `glab api` with its `:id` placeholder.
import { readFileSync } from "node:fs";
import { run } from "./exec.ts";
import { parseVersion, rollup } from "./github.ts";
import type {
  ChangeRequest,
  Check,
  CheckState,
  Exec,
  GitProvider,
  IssueInput,
  MergeMethod,
  OpenChangeRequest,
  ProbeResult,
  ReviewState,
} from "./types.ts";

export interface GlMr {
  iid: number;
  web_url: string;
  state: string;
  draft?: boolean;
  source_branch: string;
  target_branch: string;
  sha?: string;
  merge_status?: string;
  detailed_merge_status?: string;
  head_pipeline?: { id: number; status: string; web_url?: string } | null;
}

export interface GlApprovals {
  approved?: boolean;
  approvals_left?: number;
}

export function glPipelineState(status: string): CheckState {
  if (status === "success") return "success";
  if (status === "failed" || status === "canceled") return "failure";
  if (status === "skipped") return "skipped";
  return "pending"; // created, waiting_for_resource, preparing, pending, running, manual, scheduled
}

const CONFLICT = new Set(["conflict", "need_rebase", "broken_status"]);
const COMPUTING = new Set(["checking", "unchecked", "preparing", "cannot_be_merged_recheck"]);

export function parseGlMr(mr: GlMr, approvals: GlApprovals = {}): ChangeRequest {
  const checks: Check[] = mr.head_pipeline
    ? [
        {
          name: `pipeline #${mr.head_pipeline.id}`,
          state: glPipelineState(mr.head_pipeline.status),
          url: mr.head_pipeline.web_url,
        },
      ]
    : [];
  const d = mr.detailed_merge_status ?? "";
  const mergeable =
    CONFLICT.has(d) || mr.merge_status === "cannot_be_merged"
      ? "no"
      : COMPUTING.has(d) || COMPUTING.has(mr.merge_status ?? "")
        ? "unknown"
        : "yes";
  const review: ReviewState =
    approvals.approved && !approvals.approvals_left
      ? "approved"
      : d === "requested_changes"
        ? "changes_requested"
        : (approvals.approvals_left ?? 0) > 0
          ? "required"
          : "none";
  return {
    number: mr.iid,
    url: mr.web_url,
    state: mr.state === "merged" ? "merged" : mr.state === "opened" ? "open" : "closed",
    mergeable,
    review,
    head: mr.source_branch,
    base: mr.target_branch,
    headSha: mr.sha,
    draft: !!mr.draft,
    checks,
    rollup: rollup(checks),
  };
}

export class GitLabProvider implements GitProvider {
  readonly id = "gitlab" as const;
  private readonly exec: Exec;
  private readonly repo: string;
  private readonly bin: string;

  constructor(repo: string, exec: Exec, bin = "glab") {
    this.repo = repo;
    this.exec = exec;
    this.bin = bin;
  }

  private glab(argv: string[]): Promise<string> {
    return run(this.exec, this.bin, argv, this.repo);
  }

  private async api<T>(path: string): Promise<T> {
    return JSON.parse(await this.glab(["api", path])) as T;
  }

  async probe(): Promise<ProbeResult> {
    const r: ProbeResult = {
      id: "gitlab",
      bin: this.bin,
      installed: false,
      authenticated: false,
      verified: false,
      problems: [],
      warnings: ["the GitLab adapter is tested against a fake glab only, not a real GitLab"],
    };
    const v = await this.exec(this.bin, ["--version"], { cwd: this.repo });
    if (v.code !== 0) {
      r.problems.push(`${this.bin} is not installed (https://gitlab.com/gitlab-org/cli)`);
      return r;
    }
    r.installed = true;
    r.version = parseVersion(v.stdout);
    r.authenticated = (await this.exec(this.bin, ["auth", "status"], { cwd: this.repo })).code === 0;
    if (!r.authenticated) {
      r.problems.push(`${this.bin} is not signed in: run \`${this.bin} auth login\``);
      return r;
    }
    const repo = await this.exec(this.bin, ["repo", "view", "-F", "json"], { cwd: this.repo });
    if (repo.code !== 0) r.problems.push(`${this.bin} cannot see this repository's GitLab remote`);
    else {
      const j = JSON.parse(repo.stdout) as { path_with_namespace?: string; default_branch?: string };
      r.repo = j.path_with_namespace;
      r.defaultBranch = j.default_branch;
    }
    return r;
  }

  async openChangeRequest(o: OpenChangeRequest): Promise<ChangeRequest> {
    // glab has no --description-file: the body goes as one argv value (no shell is involved).
    const argv = [
      "mr",
      "create",
      "--source-branch",
      o.head,
      "--target-branch",
      o.base,
      "--title",
      o.title,
      "--description",
      readFileSync(o.bodyFile, "utf8"),
      "--yes",
    ];
    if (o.draft) argv.push("--draft");
    const out = await this.glab(argv);
    const n = /\/merge_requests\/(\d+)/.exec(out)?.[1];
    if (n) return this.getChangeRequest(Number(n));
    const found = await this.findChangeRequest(o.head, o.base);
    if (!found) throw new Error(`glab mr create printed no merge request URL: ${out.slice(0, 200)}`);
    return found;
  }

  async updateChangeRequest(n: number, o: { title?: string; bodyFile?: string }): Promise<void> {
    const argv = ["mr", "update", String(n)];
    if (o.title) argv.push("--title", o.title);
    if (o.bodyFile) argv.push("--description", readFileSync(o.bodyFile, "utf8"));
    if (argv.length > 3) await this.glab(argv);
  }

  async findChangeRequest(head: string, base: string): Promise<ChangeRequest | undefined> {
    const q = new URLSearchParams({ source_branch: head, target_branch: base, state: "all" });
    const mrs = await this.api<GlMr[]>(`projects/:id/merge_requests?${q}`);
    const pick =
      mrs.find((m) => m.state === "opened") ??
      mrs.filter((m) => m.state === "merged").sort((a, b) => b.iid - a.iid)[0];
    return pick && this.getChangeRequest(pick.iid);
  }

  async getChangeRequest(n: number): Promise<ChangeRequest> {
    const mr = JSON.parse(await this.glab(["mr", "view", String(n), "-F", "json"])) as GlMr;
    const approvals = await this.exec(this.bin, ["api", `projects/:id/merge_requests/${n}/approvals`], {
      cwd: this.repo,
    });
    return parseGlMr(mr, approvals.code === 0 ? (JSON.parse(approvals.stdout) as GlApprovals) : {});
  }

  async failedCheckLog(cr: ChangeRequest, max: number): Promise<string> {
    const parts: string[] = [];
    for (const c of cr.checks.filter((x) => x.state === "failure")) {
      const pid = /\/pipelines\/(\d+)/.exec(c.url ?? "")?.[1] ?? /#(\d+)/.exec(c.name)?.[1];
      if (!pid) continue;
      const jobs = await this.api<{ id: number; name: string; status: string }[]>(
        `projects/:id/pipelines/${pid}/jobs`,
      );
      for (const j of jobs.filter((x) => x.status === "failed")) {
        const trace = await this.exec(this.bin, ["api", `projects/:id/jobs/${j.id}/trace`], {
          cwd: this.repo,
        });
        parts.push(`--- ${j.name} ---\n${trace.code === 0 ? tail(trace.stdout, max) : "(no log)"}`);
      }
    }
    return tail(parts.join("\n"), max);
  }

  async reviewComments(n: number, since?: string): Promise<string[]> {
    const notes = await this.api<
      {
        body?: string;
        system?: boolean;
        created_at?: string;
        position?: { new_path?: string; new_line?: number };
      }[]
    >(`projects/:id/merge_requests/${n}/notes`);
    return notes
      .filter(
        (x) =>
          !x.system &&
          x.body?.trim() &&
          (!since || !x.created_at || Date.parse(x.created_at) > Date.parse(since)),
      )
      .map((x) =>
        x.position?.new_path
          ? `${x.position.new_path}${x.position.new_line ? `:${x.position.new_line}` : ""}: ${x.body!.trim()}`
          : x.body!.trim(),
      );
  }

  async comment(n: number, bodyFile: string): Promise<void> {
    await this.glab(["mr", "note", String(n), "-m", readFileSync(bodyFile, "utf8")]);
  }

  async close(n: number): Promise<void> {
    await this.glab(["mr", "close", String(n)]);
  }

  async merge(n: number, method: MergeMethod): Promise<void> {
    const argv = ["mr", "merge", String(n), "--yes"];
    if (method === "squash") argv.push("--squash");
    if (method === "rebase") argv.push("--rebase");
    await this.glab(argv);
  }

  async createIssue(o: IssueInput): Promise<{ number: number; url: string }> {
    const argv = [
      "issue",
      "create",
      "--title",
      o.title,
      "--description",
      readFileSync(o.bodyFile, "utf8"),
      "--yes",
    ];
    if (o.labels.length) argv.push("--label", o.labels.join(","));
    const url =
      (await this.glab(argv))
        .trim()
        .split(/\s+/)
        .find((w) => /\/issues\/\d+/.test(w)) ?? "";
    return { number: Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? 0), url };
  }

  async updateIssue(n: number, o: IssueInput): Promise<void> {
    const view = JSON.parse(await this.glab(["issue", "view", String(n), "-F", "json"])) as {
      labels?: string[];
      state?: string;
    };
    const have = view.labels ?? [];
    const argv = [
      "issue",
      "update",
      String(n),
      "--title",
      o.title,
      "--description",
      readFileSync(o.bodyFile, "utf8"),
    ];
    const add = o.labels.filter((l) => !have.includes(l));
    const remove = have.filter((l) => !o.labels.includes(l) && l.startsWith("status:"));
    if (add.length) argv.push("--label", add.join(","));
    if (remove.length) argv.push("--unlabel", remove.join(","));
    await this.glab(argv);
    const open = view.state === "opened";
    if (o.closed && open) await this.glab(["issue", "close", String(n)]);
    if (!o.closed && !open) await this.glab(["issue", "reopen", String(n)]);
  }
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : `…\n${text.slice(-max)}`;
}
