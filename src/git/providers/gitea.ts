// Gitea (and Forgejo, assumed API-compatible) through `tea api`, Gitea's REST API (Phase 3 M4).
// Tested only against the fake forge: not verified against a real Gitea (docs/06).
//
// `tea api [-X METHOD] [-d @file] <endpoint>` prefixes the endpoint with /api/v1/. JSON bodies go in
// a file. CI is the commit status API (what Gitea Actions and other CI report); Gitea's API has no
// job logs, so a failure gives the failing statuses and their links.
import { run, withBodyFile } from "./exec.ts";
import { parseVersion, rollup } from "./github.ts";
import { gitTry } from "../git.ts";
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
import { readFileSync } from "node:fs";

export interface GtPr {
  number: number;
  html_url: string;
  state: string;
  merged?: boolean;
  mergeable?: boolean | null;
  draft?: boolean;
  head: { ref: string; sha?: string };
  base: { ref: string };
}

export interface GtStatus {
  state?: string;
  statuses?: { context: string; status: string; target_url?: string }[] | null;
}

export interface GtReview {
  state: string;
  body?: string;
  submitted_at?: string;
  dismissed?: boolean;
  stale?: boolean;
}

export function gtStatusState(s: string): CheckState {
  if (s === "success" || s === "warning") return "success";
  if (s === "failure" || s === "error") return "failure";
  return "pending";
}

export function gtReviewState(reviews: GtReview[]): ReviewState {
  const last = [...reviews]
    .reverse()
    .find((r) => !r.dismissed && !r.stale && (r.state === "APPROVED" || r.state === "REQUEST_CHANGES"));
  return last?.state === "APPROVED"
    ? "approved"
    : last?.state === "REQUEST_CHANGES"
      ? "changes_requested"
      : "none";
}

export function parseGtPr(pr: GtPr, status: GtStatus = {}, reviews: GtReview[] = []): ChangeRequest {
  const checks: Check[] = (status.statuses ?? []).map((s) => ({
    name: s.context,
    state: gtStatusState(s.status),
    url: s.target_url || undefined,
  }));
  return {
    number: pr.number,
    url: pr.html_url,
    state: pr.merged ? "merged" : pr.state === "open" ? "open" : "closed",
    mergeable: pr.mergeable === true ? "yes" : pr.mergeable === false ? "no" : "unknown",
    review: gtReviewState(reviews),
    head: pr.head.ref,
    base: pr.base.ref,
    headSha: pr.head.sha,
    draft: !!pr.draft,
    checks,
    rollup: rollup(checks),
  };
}

/** owner/name from a remote URL (https, scp-style or ssh://); a local path gives local/<name>. */
export function repoFromUrl(url: string): string {
  const m = /[:/]([^/:]+)\/([^/]+?)(\.git)?\/?$/.exec(url.trim());
  if (m && /^(https?|ssh|git):\/\/|^[^/]+@[^:]+:/.test(url)) return `${m[1]}/${m[2]}`;
  const name = url
    .replace(/\/+$/, "")
    .split("/")
    .pop()!
    .replace(/\.git$/, "");
  return `local/${name}`;
}

export class GiteaProvider implements GitProvider {
  readonly id = "gitea" as const;
  private readonly exec: Exec;
  private readonly repo: string;
  private readonly bin: string;
  private readonly remote: string;
  private slug: string | undefined;

  constructor(repo: string, exec: Exec, bin = "tea", remote = "origin") {
    this.repo = repo;
    this.exec = exec;
    this.bin = bin;
    this.remote = remote;
  }

  private async base(): Promise<string> {
    if (!this.slug) {
      const r = await gitTry(this.repo, ["remote", "get-url", this.remote]);
      const url = r.ok ? r.stdout.trim() : "";
      if (!url) throw new Error(`no git remote named ${this.remote}`);
      this.slug = repoFromUrl(url);
    }
    return `repos/${this.slug}`;
  }

  private async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const call = (extra: string[]) =>
      run(this.exec, this.bin, ["api", "-X", method, ...extra, path], this.repo);
    const out =
      body === undefined
        ? await call([])
        : await withBodyFile(JSON.stringify(body), (f) => call(["-d", `@${f}`]));
    return (out.trim() ? JSON.parse(out) : undefined) as T;
  }

  async probe(): Promise<ProbeResult> {
    const r: ProbeResult = {
      id: "gitea",
      bin: this.bin,
      installed: false,
      authenticated: false,
      verified: false,
      problems: [],
      warnings: ["the Gitea adapter is tested against a fake tea only, not a real Gitea or Forgejo"],
    };
    const v = await this.exec(this.bin, ["--version"], { cwd: this.repo });
    if (v.code !== 0) {
      r.problems.push(`${this.bin} is not installed (https://gitea.com/gitea/tea)`);
      return r;
    }
    r.installed = true;
    r.version = parseVersion(v.stdout);
    r.authenticated = (await this.exec(this.bin, ["api", "user"], { cwd: this.repo })).code === 0;
    if (!r.authenticated) {
      r.problems.push(`${this.bin} has no working login: run \`${this.bin} login add\``);
      return r;
    }
    try {
      const j = await this.api<{ full_name?: string; default_branch?: string }>("GET", await this.base());
      r.repo = j.full_name;
      r.defaultBranch = j.default_branch;
    } catch {
      r.problems.push(`${this.bin} cannot see this repository on the Gitea host`);
    }
    return r;
  }

  async openChangeRequest(o: OpenChangeRequest): Promise<ChangeRequest> {
    // Gitea marks drafts with a "WIP:" title prefix.
    const title = o.draft ? `WIP: ${o.title}` : o.title;
    const pr = await this.api<GtPr>("POST", `${await this.base()}/pulls`, {
      head: o.head,
      base: o.base,
      title,
      body: readFileSync(o.bodyFile, "utf8"),
    });
    return this.getChangeRequest(pr.number);
  }

  async updateChangeRequest(n: number, o: { title?: string; bodyFile?: string }): Promise<void> {
    const body: Record<string, string> = {};
    if (o.title) body.title = o.title;
    if (o.bodyFile) body.body = readFileSync(o.bodyFile, "utf8");
    if (Object.keys(body).length) await this.api("PATCH", `${await this.base()}/pulls/${n}`, body);
  }

  async findChangeRequest(head: string, base: string): Promise<ChangeRequest | undefined> {
    const prs = await this.api<GtPr[]>("GET", `${await this.base()}/pulls?state=all&limit=50`);
    const mine = prs.filter((p) => p.head.ref === head && p.base.ref === base);
    const pick =
      mine.find((p) => p.state === "open") ??
      mine.filter((p) => p.merged).sort((a, b) => b.number - a.number)[0];
    return pick && this.getChangeRequest(pick.number);
  }

  async getChangeRequest(n: number): Promise<ChangeRequest> {
    const b = await this.base();
    const pr = await this.api<GtPr>("GET", `${b}/pulls/${n}`);
    const status = pr.head.sha ? await this.api<GtStatus>("GET", `${b}/commits/${pr.head.sha}/status`) : {};
    const reviews = (await this.api<GtReview[] | undefined>("GET", `${b}/pulls/${n}/reviews`)) ?? [];
    return parseGtPr(pr, status, reviews);
  }

  async failedCheckLog(cr: ChangeRequest, max: number): Promise<string> {
    const lines = cr.checks
      .filter((c) => c.state === "failure")
      .map((c) => `--- ${c.name}: failed${c.url ? ` (${c.url})` : ""} ---`);
    if (lines.length) lines.push("Gitea's API has no job logs: open the links above for the output.");
    const text = lines.join("\n");
    return text.length <= max ? text : text.slice(-max);
  }

  async reviewComments(n: number, since?: string): Promise<string[]> {
    const reviews =
      (await this.api<GtReview[] | undefined>("GET", `${await this.base()}/pulls/${n}/reviews`)) ?? [];
    const requested = reviews.filter(
      (r) =>
        r.state === "REQUEST_CHANGES" &&
        !r.dismissed &&
        (!since || !r.submitted_at || Date.parse(r.submitted_at) > Date.parse(since)),
    );
    if (!requested.length) return [];
    const out = requested.filter((r) => r.body?.trim()).map((r) => r.body!.trim());
    return out.length ? out : ["(the reviewer requested changes without a summary comment)"];
  }

  async comment(n: number, bodyFile: string): Promise<void> {
    await this.api("POST", `${await this.base()}/issues/${n}/comments`, {
      body: readFileSync(bodyFile, "utf8"),
    });
  }

  async close(n: number): Promise<void> {
    await this.api("PATCH", `${await this.base()}/pulls/${n}`, { state: "closed" });
  }

  async merge(n: number, method: MergeMethod): Promise<void> {
    await this.api("POST", `${await this.base()}/pulls/${n}/merge`, { Do: method });
  }

  private async labelIds(names: string[]): Promise<number[]> {
    const b = await this.base();
    const have = (await this.api<{ id: number; name: string }[]>("GET", `${b}/labels?limit=100`)) ?? [];
    const ids: number[] = [];
    for (const name of names) {
      let l = have.find((x) => x.name === name);
      if (!l) {
        l = await this.api<{ id: number; name: string }>("POST", `${b}/labels`, { name, color: "#8a8a8a" });
        have.push(l);
      }
      ids.push(l.id);
    }
    return ids;
  }

  async createIssue(o: IssueInput): Promise<{ number: number; url: string }> {
    const i = await this.api<{ number: number; html_url: string }>("POST", `${await this.base()}/issues`, {
      title: o.title,
      body: readFileSync(o.bodyFile, "utf8"),
      labels: await this.labelIds(o.labels),
    });
    if (o.closed) await this.api("PATCH", `${await this.base()}/issues/${i.number}`, { state: "closed" });
    return { number: i.number, url: i.html_url };
  }

  async updateIssue(n: number, o: IssueInput): Promise<void> {
    const b = await this.base();
    await this.api("PATCH", `${b}/issues/${n}`, {
      title: o.title,
      body: readFileSync(o.bodyFile, "utf8"),
      state: o.closed ? "closed" : "open",
    });
    await this.api("PUT", `${b}/issues/${n}/labels`, { labels: await this.labelIds(o.labels) });
  }
}
