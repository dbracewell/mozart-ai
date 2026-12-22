#!/usr/bin/env node
// A scripted stand-in for the forge CLIs (gh; glab and tea in Phase 3 M4), so the cloud merge flow is
// tested without a network.
//
//   MOZART_FAKE_FORGE_STATE=<state.json> mozart-fake-forge <gh|glab|tea> <args...>
//
// The "remote" is a local bare repository that the project's git remote points at: pushes are real
// git pushes, and a merge really updates the base branch there (squash, merge or rebase). Pull
// requests, reviews and checks live in the state file. Checks are scripted per head branch: each new
// head commit takes the next outcome, after `pendingPolls` polls that report it as in progress.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface FakeChecksScript {
  /** Regex on the head branch; the first match wins. Omit for every branch. */
  head?: string;
  /** One outcome per pushed head commit; the last one repeats. */
  outcomes: ("success" | "failure")[];
  pendingPolls?: number;
  /** Printed by `gh run view <id> --log-failed` for a failure. */
  log?: string;
  name?: string;
}

interface FakeRun {
  id: number;
  name: string;
  outcome: "success" | "failure";
  pollsLeft: number;
  log: string;
}

export interface FakePr {
  number: number;
  head: string;
  base: string;
  title: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  reviews: { state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED"; body: string; submittedAt?: string }[];
  comments: string[];
  lineComments: { path: string; line: number; body: string; created_at?: string }[];
  runs: Record<string, FakeRun>;
}

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: "OPEN" | "CLOSED";
  /** The milestone's title (gh). */
  milestone?: string;
}

export interface FakeMilestone {
  number: number;
  title: string;
  description: string;
  state: "open" | "closed";
}

export interface FakeForgeState {
  /** Path of the bare repository used as the remote. */
  remote: string;
  repo: string;
  defaultBranch: string;
  authenticated?: boolean;
  version?: string;
  /** Without a script, pull requests have no checks at all. */
  checks?: FakeChecksScript[];
  /** Report REVIEW_REQUIRED until a review approves (a branch protection rule). */
  requireReview?: boolean;
  nextNumber?: number;
  nextRun?: number;
  used?: Record<string, number>;
  prs: FakePr[];
  issues: FakeIssue[];
  milestones?: FakeMilestone[];
  labels?: string[];
  /** Every call's argv, for assertions. */
  calls?: string[];
  /** Injected failures: the next `count` calls whose "<cli> <args>" matches `match` fail with `message`. */
  failures?: { match: string; count: number; message?: string }[];
}

const HOST = "https://forge.test";

class Exit extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}
const fail = (message: string, code = 1): never => {
  throw new Exit(code, message);
};

// --- state, under a lock (the engine polls while a test approves a review) ---

function withState<T>(path: string, fn: (s: FakeForgeState) => T): T {
  const lock = `${path}.lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (Date.now() > deadline) fail("fake forge: state lock timed out");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as FakeForgeState;
    const out = fn(s);
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2));
    renameSync(tmp, path);
    return out;
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// --- git on the bare remote ---

const bareGit = (s: FakeForgeState, args: string[]) =>
  execFileSync("git", ["--git-dir", s.remote, ...args], { stdio: "pipe" })
    .toString()
    .trim();

function sha(s: FakeForgeState, branch: string): string | undefined {
  try {
    return bareGit(s, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  } catch {
    return undefined;
  }
}

function mergeable(s: FakeForgeState, pr: FakePr): "MERGEABLE" | "CONFLICTING" | "UNKNOWN" {
  if (!sha(s, pr.head) || !sha(s, pr.base)) return "UNKNOWN";
  const r = spawnSync("git", [
    "--git-dir",
    s.remote,
    "merge-tree",
    "--write-tree",
    "--quiet",
    pr.base,
    pr.head,
  ]);
  return r.status === 0 ? "MERGEABLE" : r.status === 1 ? "CONFLICTING" : "UNKNOWN";
}

function mergeOnRemote(s: FakeForgeState, pr: FakePr, method: "squash" | "merge" | "rebase"): void {
  const dir = mkdtempSync(join(tmpdir(), "fake-forge-merge-"));
  const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" }).toString();
  try {
    g("clone", "-q", "--no-tags", "--branch", pr.base, s.remote, ".");
    g("config", "user.name", "Fake Forge");
    g("config", "user.email", "forge@example.invalid");
    g("config", "commit.gpgsign", "false");
    g("fetch", "-q", "origin", `refs/heads/${pr.head}`);
    try {
      if (method === "squash") {
        g("merge", "--squash", "FETCH_HEAD");
        g("commit", "-q", "--allow-empty", "-m", `${pr.title} (#${pr.number})`);
      } else if (method === "merge") {
        g("merge", "--no-ff", "-m", `Merge pull request #${pr.number} from ${pr.head}`, "FETCH_HEAD");
      } else {
        g("checkout", "-q", "-b", "fake-rebase", "FETCH_HEAD");
        g("rebase", "-q", pr.base);
        g("checkout", "-q", pr.base);
        g("merge", "-q", "--ff-only", "fake-rebase");
      }
    } catch {
      fail("Pull request is not mergeable: the merge commit cannot be cleanly created.");
    }
    g("push", "-q", "origin", `HEAD:refs/heads/${pr.base}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- checks ---

/** The run for the PR's current head commit, created from the script on first sight. */
function currentRun(s: FakeForgeState, pr: FakePr, advance: boolean): FakeRun | undefined {
  const head = sha(s, pr.head);
  if (!head || !s.checks?.length) return undefined;
  let run = pr.runs[head];
  if (!run) {
    const script = s.checks.find((c) => !c.head || new RegExp(c.head).test(pr.head));
    if (!script) return undefined;
    s.used ??= {};
    const key = `${s.checks.indexOf(script)}:${pr.head}`;
    const i = s.used[key] ?? 0;
    s.used[key] = i + 1;
    s.nextRun ??= 1000;
    run = {
      id: s.nextRun++,
      name: script.name ?? "test",
      outcome: script.outcomes[Math.min(i, script.outcomes.length - 1)] ?? "success",
      pollsLeft: script.pendingPolls ?? 0,
      log: script.log ?? "Error: a test failed",
    };
    pr.runs[head] = run;
    return run;
  }
  if (advance && run.pollsLeft > 0) run.pollsLeft--;
  return run;
}

// --- reviews ---

function reviewDecision(s: FakeForgeState, pr: FakePr): string {
  const last = [...pr.reviews].reverse().find((r) => r.state !== "COMMENTED");
  if (last) return last.state;
  return s.requireReview ? "REVIEW_REQUIRED" : "";
}

// --- shared operations ---

function createPr(
  s: FakeForgeState,
  o: { head: string; base: string; title: string; body: string; draft: boolean },
  dupMessage: (n: number) => string,
): FakePr {
  if (!sha(s, o.head)) fail(`pull request create failed: Head sha can't be blank, Head ref must be a branch`);
  const dup = s.prs.find((p) => p.head === o.head && p.base === o.base && p.state === "OPEN");
  if (dup) fail(dupMessage(dup.number));
  s.nextNumber ??= 1;
  const pr: FakePr = {
    number: s.nextNumber++,
    ...o,
    state: "OPEN",
    reviews: [],
    comments: [],
    lineComments: [],
    runs: {},
  };
  s.prs.push(pr);
  return pr;
}

function mergePr(s: FakeForgeState, pr: FakePr, method: "squash" | "merge" | "rebase"): void {
  if (pr.state !== "OPEN") fail(`Pull request #${pr.number} is not open`);
  if (pr.draft) fail(`Pull request #${pr.number} is still a draft`);
  if (s.requireReview && reviewDecision(s, pr) !== "APPROVED")
    fail(`Pull request #${pr.number} is not mergeable: the base branch policy prohibits the merge.`);
  mergeOnRemote(s, pr, method);
  pr.state = "MERGED";
}

function closePr(pr: FakePr): void {
  if (pr.state === "MERGED") fail(`Pull request #${pr.number} can't be closed because it was already merged`);
  pr.state = "CLOSED";
}

function createIssue(s: FakeForgeState, title: string, body: string, labels: string[]): FakeIssue {
  s.nextNumber ??= 1;
  const issue: FakeIssue = { number: s.nextNumber++, title, body, labels, state: "OPEN" };
  s.issues.push(issue);
  return issue;
}

function findIssue(s: FakeForgeState, n: string | undefined): FakeIssue {
  return s.issues.find((i) => String(i.number) === n) ?? fail(`issue ${n} not found`);
}

// --- gh ---

function argsOf(argv: string[]) {
  const opt = (...names: string[]) => {
    for (const n of names) {
      const i = argv.indexOf(n);
      if (i >= 0) return argv[i + 1];
    }
    return undefined;
  };
  const has = (...names: string[]) => names.some((n) => argv.includes(n));
  return { opt, has };
}

function ghPrJson(s: FakeForgeState, pr: FakePr, advance: boolean) {
  const run = currentRun(s, pr, advance);
  const repoUrl = `${HOST}/${s.repo}`;
  return {
    number: pr.number,
    url: `${repoUrl}/pull/${pr.number}`,
    state: pr.state,
    isDraft: pr.draft,
    title: pr.title,
    body: pr.body,
    headRefName: pr.head,
    baseRefName: pr.base,
    headRefOid: sha(s, pr.head) ?? "",
    mergeable: pr.state === "OPEN" ? mergeable(s, pr) : "UNKNOWN",
    reviewDecision: reviewDecision(s, pr),
    reviews: pr.reviews,
    statusCheckRollup: run
      ? [
          {
            __typename: "CheckRun",
            name: run.name,
            workflowName: "CI",
            status: run.pollsLeft > 0 ? "IN_PROGRESS" : "COMPLETED",
            conclusion: run.pollsLeft > 0 ? "" : run.outcome.toUpperCase(),
            detailsUrl: `${repoUrl}/actions/runs/${run.id}/job/1`,
          },
        ]
      : [],
  };
}

function findPr(s: FakeForgeState, n: string | undefined): FakePr {
  const pr = s.prs.find((p) => String(p.number) === n);
  return pr ?? fail(`no pull requests found for ${n}`);
}

function gh(s: FakeForgeState, argv: string[]): string {
  const { opt, has } = argsOf(argv);
  const [a, b] = argv;
  const read = (f: string | undefined) => (f ? readFileSync(f, "utf8") : "");
  if (a === "--version") return `gh version ${s.version ?? "2.106.1"} (fake)\n`;
  if (s.authenticated === false && a !== "--version")
    fail("You are not logged into any GitHub hosts. To log in, run: gh auth login", 4);
  if (a === "auth" && b === "status") return "Logged in to forge.test\n";
  if (a === "repo" && b === "view")
    return JSON.stringify({ nameWithOwner: s.repo, defaultBranchRef: { name: s.defaultBranch } });

  if (a === "pr" && b === "create") {
    const head = opt("--head", "-H") ?? fail("--head required");
    const base = opt("--base", "-B") ?? s.defaultBranch;
    const pr = createPr(
      s,
      {
        head,
        base,
        title: opt("--title", "-t") ?? head,
        body: read(opt("--body-file", "-F")),
        draft: has("--draft", "-d"),
      },
      (n) =>
        `a pull request for branch "${head}" into branch "${base}" already exists:\n${HOST}/${s.repo}/pull/${n}`,
    );
    return `${HOST}/${s.repo}/pull/${pr.number}\n`;
  }
  if (a === "pr" && b === "list") {
    const head = opt("--head", "-H");
    const base = opt("--base", "-B");
    const state = opt("--state", "-s") ?? "open";
    const prs = s.prs
      .filter((p) => (!head || p.head === head) && (!base || p.base === base))
      .filter((p) => state === "all" || p.state === state.toUpperCase())
      .sort((x, y) => y.number - x.number);
    return JSON.stringify(prs.map((p) => ghPrJson(s, p, false)));
  }
  if (a === "pr" && b === "view") {
    const pr = findPr(s, argv[2]);
    return JSON.stringify(ghPrJson(s, pr, true));
  }
  if (a === "pr" && b === "edit") {
    const pr = findPr(s, argv[2]);
    pr.title = opt("--title", "-t") ?? pr.title;
    const f = opt("--body-file", "-F");
    if (f) pr.body = read(f);
    return `${HOST}/${s.repo}/pull/${pr.number}\n`;
  }
  if (a === "pr" && b === "close") {
    closePr(findPr(s, argv[2]));
    return "";
  }
  if (a === "pr" && b === "comment") {
    findPr(s, argv[2]).comments.push(read(opt("--body-file", "-F")) || (opt("--body", "-b") ?? ""));
    return "";
  }
  if (a === "pr" && b === "review") {
    const pr = findPr(s, argv[2]);
    const body = opt("--body", "-b") ?? "";
    pr.reviews.push({
      state: has("--approve", "-a")
        ? "APPROVED"
        : has("--request-changes", "-r")
          ? "CHANGES_REQUESTED"
          : "COMMENTED",
      body,
      submittedAt: new Date().toISOString(),
    });
    return "";
  }
  if (a === "pr" && b === "merge") {
    const pr = findPr(s, argv[2]);
    const method = has("--merge", "-m")
      ? "merge"
      : has("--rebase", "-r")
        ? "rebase"
        : has("--squash", "-s")
          ? "squash"
          : fail("--merge, --rebase, or --squash required when not running interactively");
    mergePr(s, pr, method);
    return "";
  }
  if (a === "run" && b === "view") {
    const id = Number(argv[2]);
    const run =
      s.prs.flatMap((p) => Object.values(p.runs)).find((r) => r.id === id) ?? fail(`run ${id} not found`);
    return `${run.name}\tRun tests\t${run.log}\n`;
  }
  if (a === "api") {
    const m = /pulls\/(\d+)\/comments$/.exec(b ?? "");
    if (m) return JSON.stringify(findPr(s, m[1]).lineComments);
    const path = argv.slice(1).find((x) => x.startsWith("repos/"));
    if (path?.startsWith("repos/{owner}/{repo}/milestones")) return ghMilestones(s, argv, path);
    fail(`fake gh api: unsupported path ${b}`, 2);
  }
  if (a === "label" && b === "create") {
    s.labels ??= [];
    if (!s.labels.includes(argv[2]!)) s.labels.push(argv[2]!);
    return "";
  }
  if (a === "issue") return ghIssue(s, argv);
  return fail(`fake gh: unsupported command: ${argv.slice(0, 3).join(" ")}`, 2);
}

/** `gh api` on repos/{owner}/{repo}/milestones[/<n>]: list, POST, PATCH with -f and -F name=@file. */
function ghMilestones(s: FakeForgeState, argv: string[], path: string): string {
  s.milestones ??= [];
  const method = argsOf(argv).opt("-X", "--method") ?? "GET";
  const fields: Record<string, string> = {};
  argv.forEach((x, i) => {
    if (x !== "-f" && x !== "-F") return;
    const [k, ...rest] = argv[i + 1]!.split("=");
    const v = rest.join("=");
    fields[k!] = x === "-F" && v.startsWith("@") ? readFileSync(v.slice(1), "utf8") : v;
  });
  const json = (m: FakeMilestone) => ({ ...m, html_url: `${HOST}/${s.repo}/milestone/${m.number}` });
  const n = /milestones\/(\d+)$/.exec(path)?.[1];
  if (method === "GET" && !n) return JSON.stringify(s.milestones.map(json));
  if (method === "POST" && !n) {
    if (s.milestones.some((m) => m.title === fields.title))
      fail("gh: Validation Failed (HTTP 422): already_exists", 1);
    const m: FakeMilestone = {
      number: s.milestones.length + 1,
      title: fields.title ?? "",
      description: fields.description ?? "",
      state: fields.state === "closed" ? "closed" : "open",
    };
    s.milestones.push(m);
    return JSON.stringify(json(m));
  }
  const m = s.milestones.find((x) => String(x.number) === n) ?? fail(`gh: Not Found (HTTP 404)`, 1);
  if (method === "PATCH") {
    if (fields.title !== undefined) m.title = fields.title;
    if (fields.description !== undefined) m.description = fields.description;
    if (fields.state === "open" || fields.state === "closed") m.state = fields.state;
  }
  return JSON.stringify(json(m));
}

function milestoneTitle(s: FakeForgeState, title: string | undefined): string | undefined {
  if (title === undefined) return undefined;
  if (!(s.milestones ?? []).some((m) => m.title === title))
    fail(`could not add to milestone '${title}': not found`);
  return title;
}

function ghIssue(s: FakeForgeState, argv: string[]): string {
  const { opt } = argsOf(argv);
  const b = argv[1];
  const all = (flag: string) => argv.flatMap((x, i) => (x === flag ? [argv[i + 1]!] : []));
  const url = (n: number) => `${HOST}/${s.repo}/issues/${n}`;
  const find = (n: string | undefined) =>
    s.issues.find((i) => String(i.number) === n) ?? fail(`issue ${n} not found`);
  const read = (f: string | undefined) => (f ? readFileSync(f, "utf8") : "");
  if (b === "create") {
    const labels = all("--label");
    const missing = labels.filter((l) => !(s.labels ?? []).includes(l));
    if (missing.length) fail(`could not add label: '${missing[0]}' not found`);
    s.nextNumber ??= 1;
    const issue: FakeIssue = {
      number: s.nextNumber++,
      title: opt("--title") ?? "",
      body: read(opt("--body-file")),
      labels,
      state: "OPEN",
      milestone: milestoneTitle(s, opt("--milestone")),
    };
    s.issues.push(issue);
    return `${url(issue.number)}\n`;
  }
  if (b === "view") {
    const i = find(argv[2]);
    return JSON.stringify({
      number: i.number,
      state: i.state,
      title: i.title,
      labels: i.labels.map((name) => ({ name })),
    });
  }
  if (b === "edit") {
    const i = find(argv[2]);
    i.title = opt("--title") ?? i.title;
    const f = opt("--body-file");
    if (f) i.body = read(f);
    for (const l of all("--add-label")) {
      if (!(s.labels ?? []).includes(l)) fail(`'${l}' not found`);
      if (!i.labels.includes(l)) i.labels.push(l);
    }
    const rm = all("--remove-label");
    i.labels = i.labels.filter((l) => !rm.includes(l));
    i.milestone = milestoneTitle(s, opt("--milestone")) ?? i.milestone;
    return `${url(i.number)}\n`;
  }
  if (b === "close") return (void (find(argv[2]).state = "CLOSED"), "");
  if (b === "reopen") return (void (find(argv[2]).state = "OPEN"), "");
  return fail(`fake gh issue: unsupported ${b}`, 2);
}

// --- glab (GitLab's REST shapes; :id is the current project) ---

function glMr(s: FakeForgeState, pr: FakePr, advance: boolean) {
  const run = currentRun(s, pr, advance);
  const conflict = pr.state === "OPEN" && mergeable(s, pr) === "CONFLICTING";
  const d = reviewDecision(s, pr);
  return {
    iid: pr.number,
    web_url: `${HOST}/${s.repo}/-/merge_requests/${pr.number}`,
    title: pr.title,
    description: pr.body,
    state: pr.state === "OPEN" ? "opened" : pr.state === "MERGED" ? "merged" : "closed",
    draft: pr.draft,
    source_branch: pr.head,
    target_branch: pr.base,
    sha: sha(s, pr.head) ?? "",
    merge_status: conflict ? "cannot_be_merged" : "can_be_merged",
    detailed_merge_status: conflict
      ? "conflict"
      : d === "CHANGES_REQUESTED"
        ? "requested_changes"
        : "mergeable",
    head_pipeline: run
      ? {
          id: run.id,
          status: run.pollsLeft > 0 ? "running" : run.outcome === "success" ? "success" : "failed",
          web_url: `${HOST}/${s.repo}/-/pipelines/${run.id}`,
        }
      : null,
  };
}

function glab(s: FakeForgeState, argv: string[]): string {
  const { opt, has } = argsOf(argv);
  const [a, b] = argv;
  const url = (n: number) => `${HOST}/${s.repo}/-/merge_requests/${n}`;
  if (a === "--version") return `glab ${s.version ?? "1.53.0"} (fake)\n`;
  if (s.authenticated === false) fail("No token provided: run glab auth login", 1);
  if (a === "auth" && b === "status") return "";
  if (a === "repo" && b === "view")
    return JSON.stringify({ path_with_namespace: s.repo, default_branch: s.defaultBranch });
  if (a === "mr" && b === "create") {
    const head = opt("--source-branch", "-s") ?? fail("--source-branch required");
    const base = opt("--target-branch", "-b") ?? s.defaultBranch;
    const pr = createPr(
      s,
      {
        head,
        base,
        title: opt("--title", "-t") ?? head,
        body: opt("--description", "-d") ?? "",
        draft: has("--draft"),
      },
      (n) => `Another open merge request already exists for this source branch: !${n}`,
    );
    return `Creating merge request for ${head} into ${base}\n!${pr.number} ${pr.title}\n ${url(pr.number)}\n`;
  }
  if (a === "mr" && b === "view") return JSON.stringify(glMr(s, findPr(s, argv[2]), true));
  if (a === "mr" && b === "update") {
    const pr = findPr(s, argv[2]);
    pr.title = opt("--title", "-t") ?? pr.title;
    pr.body = opt("--description", "-d") ?? pr.body;
    return `${url(pr.number)}\n`;
  }
  if (a === "mr" && b === "close") {
    closePr(findPr(s, argv[2]));
    return "";
  }
  if (a === "mr" && b === "note") {
    findPr(s, argv[2]).comments.push(opt("--message", "-m") ?? "");
    return "";
  }
  if (a === "mr" && b === "approve") {
    findPr(s, argv[2]).reviews.push({ state: "APPROVED", body: "", submittedAt: new Date().toISOString() });
    return "";
  }
  if (a === "mr" && b === "merge") {
    mergePr(
      s,
      findPr(s, argv[2]),
      has("--squash", "-s") ? "squash" : has("--rebase", "-r") ? "rebase" : "merge",
    );
    return "";
  }
  if (a === "api") return glabApi(s, b ?? "");
  if (a === "issue" && b === "create") {
    const labels = (opt("--label", "-l") ?? "").split(",").filter(Boolean);
    const i = createIssue(s, opt("--title", "-t") ?? "", opt("--description", "-d") ?? "", labels);
    return `${HOST}/${s.repo}/-/issues/${i.number}\n`;
  }
  if (a === "issue" && b === "view") {
    const i = findIssue(s, argv[2]);
    return JSON.stringify({
      iid: i.number,
      title: i.title,
      labels: i.labels,
      state: i.state === "OPEN" ? "opened" : "closed",
    });
  }
  if (a === "issue" && b === "update") {
    const i = findIssue(s, argv[2]);
    i.title = opt("--title", "-t") ?? i.title;
    i.body = opt("--description", "-d") ?? i.body;
    for (const l of (opt("--label", "-l") ?? "").split(",").filter(Boolean))
      if (!i.labels.includes(l)) i.labels.push(l);
    const rm = (opt("--unlabel", "-u") ?? "").split(",").filter(Boolean);
    i.labels = i.labels.filter((l) => !rm.includes(l));
    return "";
  }
  if (a === "issue" && (b === "close" || b === "reopen")) {
    findIssue(s, argv[2]).state = b === "close" ? "CLOSED" : "OPEN";
    return "";
  }
  return fail(`fake glab: unsupported command: ${argv.slice(0, 3).join(" ")}`, 2);
}

function glabApi(s: FakeForgeState, path: string): string {
  const [route, query = ""] = path.split("?");
  const q = new URLSearchParams(query);
  let m: RegExpExecArray | null;
  if (route === "projects/:id/merge_requests") {
    const want = q.get("state") ?? "opened";
    const prs = s.prs
      .filter(
        (p) =>
          (!q.get("source_branch") || p.head === q.get("source_branch")) &&
          (!q.get("target_branch") || p.base === q.get("target_branch")),
      )
      .map((p) => glMr(s, p, false))
      .filter((p) => want === "all" || p.state === want);
    return JSON.stringify(prs);
  }
  if ((m = /^projects\/:id\/merge_requests\/(\d+)\/approvals$/.exec(route!))) {
    const pr = findPr(s, m[1]);
    const approved = reviewDecision(s, pr) === "APPROVED";
    return JSON.stringify({ approved, approvals_left: s.requireReview && !approved ? 1 : 0 });
  }
  if ((m = /^projects\/:id\/merge_requests\/(\d+)\/notes$/.exec(route!))) {
    const pr = findPr(s, m[1]);
    return JSON.stringify([
      ...pr.reviews
        .filter((r) => r.body)
        .map((r) => ({ body: r.body, system: false, created_at: r.submittedAt })),
      ...pr.lineComments.map((c) => ({
        body: c.body,
        system: false,
        created_at: c.created_at,
        position: { new_path: c.path, new_line: c.line },
      })),
    ]);
  }
  if ((m = /^projects\/:id\/pipelines\/(\d+)\/jobs$/.exec(route!))) {
    const run =
      s.prs.flatMap((p) => Object.values(p.runs)).find((r) => r.id === Number(m![1])) ??
      fail("404 Not found");
    return JSON.stringify([
      {
        id: run.id * 10,
        name: run.name,
        status: run.pollsLeft > 0 ? "running" : run.outcome === "success" ? "success" : "failed",
      },
    ]);
  }
  if ((m = /^projects\/:id\/jobs\/(\d+)\/trace$/.exec(route!))) {
    const run =
      s.prs.flatMap((p) => Object.values(p.runs)).find((r) => r.id * 10 === Number(m![1])) ??
      fail("404 Not found");
    return `${run.log}\n`;
  }
  return fail(`fake glab api: unsupported path ${path}`, 2);
}

// --- tea api (Gitea's REST shapes) ---

function gtPr(s: FakeForgeState, pr: FakePr) {
  const m = pr.state === "OPEN" ? mergeable(s, pr) : "UNKNOWN";
  return {
    number: pr.number,
    html_url: `${HOST}/${s.repo}/pulls/${pr.number}`,
    title: pr.title,
    body: pr.body,
    state: pr.state === "OPEN" ? "open" : "closed",
    merged: pr.state === "MERGED",
    mergeable: m === "UNKNOWN" ? null : m === "MERGEABLE",
    head: { ref: pr.head, sha: sha(s, pr.head) ?? "" },
    base: { ref: pr.base },
  };
}

function tea(s: FakeForgeState, argv: string[]): string {
  if (argv[0] === "--version") return `Version: ${s.version ?? "0.10.1"}\tgolang: go1.24 (fake)\n`;
  if (argv[0] !== "api") return fail(`fake tea: unsupported command ${argv[0]}`, 2);
  if (s.authenticated === false) fail("Error: no login found", 1);
  const { opt } = argsOf(argv);
  const method = (opt("-X", "--method") ?? "GET").toUpperCase();
  const data = opt("-d", "--data");
  const body = (
    data ? JSON.parse(data.startsWith("@") ? readFileSync(data.slice(1), "utf8") : data) : {}
  ) as Record<string, unknown>;
  const path = argv[argv.length - 1]!.replace(/^\/?api\/v1\//, "");
  const [route, query = ""] = path.split("?");
  const q = new URLSearchParams(query);
  const r = route!.replace(/^repos\/[^/]+\/[^/]+/, "repos/R");
  const html = (kind: string, n: number) => `${HOST}/${s.repo}/${kind}/${n}`;
  let m: RegExpExecArray | null;
  if (r === "user") return JSON.stringify({ login: "fake" });
  if (r === "repos/R") return JSON.stringify({ full_name: s.repo, default_branch: s.defaultBranch });
  if (r === "repos/R/pulls" && method === "POST") {
    const pr = createPr(
      s,
      {
        head: String(body.head),
        base: String(body.base),
        title: String(body.title ?? ""),
        body: String(body.body ?? ""),
        draft: /^WIP:/.test(String(body.title)),
      },
      (n) => `pull request already exists for these targets [id: ${n}]`,
    );
    return JSON.stringify(gtPr(s, pr));
  }
  if (r === "repos/R/pulls") {
    const state = q.get("state") ?? "open";
    return JSON.stringify(
      s.prs
        .filter((p) => state === "all" || (state === "open") === (p.state === "OPEN"))
        .map((p) => gtPr(s, p)),
    );
  }
  if ((m = /^repos\/R\/pulls\/(\d+)$/.exec(r))) {
    const pr = findPr(s, m[1]);
    if (method === "PATCH") {
      if (typeof body.title === "string") pr.title = body.title;
      if (typeof body.body === "string") pr.body = body.body;
      if (body.state === "closed") closePr(pr);
    }
    return JSON.stringify(gtPr(s, pr));
  }
  if ((m = /^repos\/R\/pulls\/(\d+)\/merge$/.exec(r))) {
    const how = String(body.Do ?? "merge");
    mergePr(s, findPr(s, m[1]), how === "squash" ? "squash" : how === "rebase" ? "rebase" : "merge");
    return "";
  }
  if ((m = /^repos\/R\/pulls\/(\d+)\/reviews$/.exec(r))) {
    const pr = findPr(s, m[1]);
    if (method === "POST") {
      const ev = String(body.event ?? "COMMENT");
      pr.reviews.push({
        state: ev === "APPROVED" ? "APPROVED" : ev === "REQUEST_CHANGES" ? "CHANGES_REQUESTED" : "COMMENTED",
        body: String(body.body ?? ""),
        submittedAt: new Date().toISOString(),
      });
      return "{}";
    }
    return JSON.stringify(
      pr.reviews.map((x) => ({
        state:
          x.state === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : x.state === "COMMENTED" ? "COMMENT" : x.state,
        body: x.body,
        submitted_at: x.submittedAt,
      })),
    );
  }
  if ((m = /^repos\/R\/commits\/([0-9a-f]+)\/status$/.exec(r))) {
    const pr = s.prs.find((p) => sha(s, p.head) === m![1]);
    const run = pr && currentRun(s, pr, true);
    if (!run) return JSON.stringify({ state: "", statuses: [] });
    const st = run.pollsLeft > 0 ? "pending" : run.outcome;
    return JSON.stringify({
      state: st,
      statuses: [{ context: run.name, status: st, target_url: `${HOST}/${s.repo}/actions/runs/${run.id}` }],
    });
  }
  if ((m = /^repos\/R\/issues\/(\d+)\/comments$/.exec(r))) {
    const n = m[1];
    const pr = s.prs.find((p) => String(p.number) === n);
    if (pr) pr.comments.push(String(body.body ?? ""));
    return "{}";
  }
  if (r === "repos/R/labels") {
    s.labels ??= [];
    if (method === "POST") {
      s.labels.push(String(body.name));
      return JSON.stringify({ id: s.labels.length, name: body.name });
    }
    return JSON.stringify(s.labels.map((name, i) => ({ id: i + 1, name })));
  }
  const labelNames = (ids: unknown) =>
    ((ids as number[] | undefined) ?? []).map(
      (id) => (s.labels ?? [])[id - 1] ?? fail(`label ${id} not found`),
    );
  if (r === "repos/R/issues" && method === "POST") {
    const i = createIssue(s, String(body.title ?? ""), String(body.body ?? ""), labelNames(body.labels));
    return JSON.stringify({ number: i.number, html_url: html("issues", i.number) });
  }
  if ((m = /^repos\/R\/issues\/(\d+)$/.exec(r))) {
    const i = findIssue(s, m[1]);
    if (method === "PATCH") {
      if (typeof body.title === "string") i.title = body.title;
      if (typeof body.body === "string") i.body = body.body;
      if (body.state === "closed" || body.state === "open")
        i.state = body.state === "closed" ? "CLOSED" : "OPEN";
    }
    return JSON.stringify({
      number: i.number,
      html_url: html("issues", i.number),
      state: i.state.toLowerCase(),
    });
  }
  if ((m = /^repos\/R\/issues\/(\d+)\/labels$/.exec(r)) && method === "PUT") {
    findIssue(s, m[1]).labels = labelNames(body.labels);
    return "[]";
  }
  return fail(`fake tea api: unsupported ${method} ${path}`, 2);
}

// --- main ---

export function fakeForgeMain(
  personality: string,
  argv: string[],
  statePath: string,
): { code: number; out: string; err: string } {
  try {
    const out = withState(statePath, (s): { out: string } | { injected: string } => {
      const call = `${personality} ${argv.join(" ")}`;
      (s.calls ??= []).push(call);
      // Returned rather than thrown, so the spent count is saved with the state.
      const f = s.failures?.find((x) => x.count > 0 && new RegExp(x.match).test(call));
      if (f) {
        f.count -= 1;
        return { injected: f.message ?? "fake forge: injected failure" };
      }
      if (personality === "gh") return { out: gh(s, argv) };
      if (personality === "glab") return { out: glab(s, argv) };
      if (personality === "tea") return { out: tea(s, argv) };
      return fail(`fake forge: unknown personality ${personality}`, 2);
    });
    if ("injected" in out) return { code: 1, out: "", err: `${out.injected}\n` };
    return { code: 0, out: out.out, err: "" };
  } catch (e) {
    if (e instanceof Exit) return { code: e.code, out: "", err: `${e.message}\n` };
    return { code: 1, out: "", err: `fake forge: ${(e as Error).message}\n` };
  }
}

if (import.meta.main) {
  const statePath = process.env.MOZART_FAKE_FORGE_STATE;
  const [personality, ...argv] = process.argv.slice(2);
  if (!statePath || !personality) {
    process.stderr.write(
      "usage: MOZART_FAKE_FORGE_STATE=<state.json> mozart-fake-forge <gh|glab|tea> <args...>\n",
    );
    process.exit(2);
  }
  const r = fakeForgeMain(personality, argv, statePath);
  process.stdout.write(r.out);
  process.stderr.write(r.err);
  process.exit(r.code);
}
