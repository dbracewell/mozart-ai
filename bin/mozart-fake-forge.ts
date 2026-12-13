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
  labels?: string[];
  /** Every call's argv, for assertions. */
  calls?: string[];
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
    if (!sha(s, head)) fail(`pull request create failed: Head sha can't be blank, Head ref must be a branch`);
    const dup = s.prs.find((p) => p.head === head && p.base === base && p.state === "OPEN");
    if (dup)
      fail(
        `a pull request for branch "${head}" into branch "${base}" already exists:\n${HOST}/${s.repo}/pull/${dup.number}`,
      );
    s.nextNumber ??= 1;
    const pr: FakePr = {
      number: s.nextNumber++,
      head,
      base,
      title: opt("--title", "-t") ?? head,
      body: read(opt("--body-file", "-F")),
      state: "OPEN",
      draft: has("--draft", "-d"),
      reviews: [],
      comments: [],
      lineComments: [],
      runs: {},
    };
    s.prs.push(pr);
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
    if (pr.state !== "OPEN") fail(`Pull request #${pr.number} is not open`);
    if (pr.draft) fail(`Pull request #${pr.number} is still a draft`);
    if (s.requireReview && reviewDecision(s, pr) !== "APPROVED")
      fail(`Pull request #${pr.number} is not mergeable: the base branch policy prohibits the merge.`);
    const method = has("--merge", "-m")
      ? "merge"
      : has("--rebase", "-r")
        ? "rebase"
        : has("--squash", "-s")
          ? "squash"
          : fail("--merge, --rebase, or --squash required when not running interactively");
    mergeOnRemote(s, pr, method);
    pr.state = "MERGED";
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
    return `${url(i.number)}\n`;
  }
  if (b === "close") return (void (find(argv[2]).state = "CLOSED"), "");
  if (b === "reopen") return (void (find(argv[2]).state = "OPEN"), "");
  return fail(`fake gh issue: unsupported ${b}`, 2);
}

// --- main ---

export function fakeForgeMain(
  personality: string,
  argv: string[],
  statePath: string,
): { code: number; out: string; err: string } {
  try {
    const out = withState(statePath, (s) => {
      (s.calls ??= []).push(`${personality} ${argv.join(" ")}`);
      if (personality === "gh") return gh(s, argv);
      return fail(`fake forge: unknown personality ${personality}`, 2);
    });
    return { code: 0, out, err: "" };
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
