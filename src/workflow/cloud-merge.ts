// The merge through a forge (docs/04 "Phase 5 - Merge", docs/06 "Cloud mode workflow"): rebase and
// test locally, push, open or update the story's PR into the integration branch, wait for CI (and a
// human approval if configured), merge it through the CLI, and fast-forward the local integration
// branch to the remote's. The engine turns the outcome into story transitions.
//
// Re-entrant: a story that comes back to `verified` with an open PR whose head is the local branch
// (an engine stop, a crash) resumes waiting on that PR instead of pushing again.
import { existsSync, readdirSync } from "node:fs";
import type { ProjectConfig } from "../config/project.ts";
import { git, gitTry } from "../git/git.ts";
import { fastForward, rebaseAndTest } from "../git/merge.ts";
import { promoteBody, promoteTitle, storyPrBody, storyPrTitle } from "../git/pr-body.ts";
import { withBodyFile } from "../git/providers/exec.ts";
import { deleteRemoteBranch, fetchBranch, pushBranch, remoteSha } from "../git/providers/index.ts";
import { isTransientForgeError, type ChangeRequest, type GitProvider } from "../git/providers/types.ts";
import type { StoryWorktree } from "../git/worktree.ts";
import { LAYOUT, type Ledger } from "../ledger/ledger.ts";
import type { Sprint, Story } from "../ledger/schemas.ts";
import type { Mutex } from "./mutex.ts";

/** Without its issue when that is on another forge than the PR, where `Closes #n` names something else. */
function closable(project: ProjectConfig, s: Story): Story {
  const other = project.tracker.provider !== "local" && project.git.provider !== project.tracker.provider;
  return other ? { ...s, issue: undefined } : s;
}

export type CloudOutcome =
  | { status: "merged"; sha: string; by: "mozart" | "human" }
  | { status: "conflict"; files: string[] }
  | { status: "tests_failed"; output: string }
  | { status: "ci_failed"; checks: string[]; log: string }
  | { status: "changes_requested"; comments: string[] }
  | { status: "escalate"; reason: string }
  | { status: "interrupted" };

export interface CloudContext {
  ledger: Ledger;
  project: ProjectConfig;
  provider: GitProvider;
  gitLock: Mutex;
  log: (line: string) => void;
  save: (s: Story) => void;
  stopping: () => boolean;
  /** Waits `ms`, or less if the engine is stopping or someone asks to check now. */
  sleep: (ms: number) => Promise<void>;
}

const MAX_ROUNDS = 3;
const LOG_CAP = 4000;

// "job<TAB>step<TAB>2026-12-13T17:26:11.4505063Z text", as `gh run view --log-failed` prints it.
const GH_PREFIX = /^([^\t\n]*)\t([^\t\n]*)\t\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
const FAILING =
  /✖|✗|\bnot ok\b|\bFAIL(ED)?\b|\bError\b|Assertion|\bexpected\b|##\[error\]|exit code [1-9]|panic|Traceback/i;

// Passing test lines name errors too ("rejects bad input with an Error"): never a reason to keep a line.
const PASSING = /^\s*(✔|✓|ok \d|ℹ|PASS\b)/;

/**
 * The part of a failed CI log an engineer needs: the failing lines with a little context, with the
 * job and step named once instead of on every line. Falls back to the tail when nothing matches.
 */
export function focusLog(log: string, max: number): string {
  const steps = new Set<string>();
  const lines = log.split("\n").map((l) => {
    const m = GH_PREFIX.exec(l);
    if (!m) return l;
    steps.add(`${m[1]} / ${m[2]}`);
    return l.slice(m[0].length);
  });
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (!FAILING.test(l) || PASSING.test(l)) return;
    for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 6); j++) keep.add(j);
  });
  const head = steps.size ? `Failed step: ${[...steps].join(", ")}\n` : "";
  let body: string;
  if (!keep.size) body = lines.join("\n");
  else {
    const out: string[] = [];
    let last = -1;
    for (const i of [...keep].sort((a, b) => a - b)) {
      if (last >= 0 && i > last + 1) out.push("…");
      out.push(lines[i]!);
      last = i;
    }
    body = out.join("\n");
  }
  return head + (body.length > max ? `…\n${body.slice(-max)}` : body);
}

const isAncestor = async (repo: string, a: string, b: string) =>
  (await gitTry(repo, ["merge-base", "--is-ancestor", a, b])).ok;

/**
 * Brings the local integration branch level with the remote's: fast-forwards it if the remote is
 * ahead, pushes it if the local branch is ahead (merges made before the switch to a forge).
 */
export async function syncIntegration(repo: string, project: ProjectConfig): Promise<string> {
  const { remote, integration_branch: integ } = project.git;
  const local = (await git(repo, ["rev-parse", `refs/heads/${integ}`])).trim();
  const theirs = await remoteSha(repo, remote, integ);
  if (!theirs) {
    await pushBranch(repo, remote, integ);
    return local;
  }
  const fetched = await fetchBranch(repo, remote, integ);
  if (fetched === local) return local;
  if (await isAncestor(repo, local, fetched)) {
    await fastForward(repo, integ, `refs/remotes/${remote}/${integ}`);
    return fetched;
  }
  if (await isAncestor(repo, fetched, local)) {
    await pushBranch(repo, remote, integ);
    return local;
  }
  throw new Error(`${integ} has diverged between this repository and ${remote}; reconcile it by hand`);
}

/**
 * A promote PR merged with squash or rebase leaves main with commits that integration never had, so
 * the next promote PR conflicts on every line that both sprints touched. When main's tree is the tree
 * of a commit integration already has, main adds nothing: record it as merged into integration with
 * integration's own tree, and push. Returns the merge commit, or undefined when there was nothing to
 * do or main has changes of its own (a human commit on main), which are left for the human.
 */
export async function absorbSquashedMain(repo: string, project: ProjectConfig): Promise<string | undefined> {
  const { remote, main_branch: main, integration_branch: integ } = project.git;
  const mainRef = `refs/remotes/${remote}/${main}`;
  const integRef = `refs/heads/${integ}`;
  if (await isAncestor(repo, mainRef, integRef)) return undefined;
  const tree = (await git(repo, ["rev-parse", `${mainRef}^{tree}`])).trim();
  const same = (await git(repo, ["log", "--format=%H %T", integRef]))
    .split("\n")
    .find((l) => l.endsWith(` ${tree}`))
    ?.split(" ")[0];
  if (!same) return undefined;
  const head = (await git(repo, ["rev-parse", integRef])).trim();
  const message = `Record ${main} as merged into ${integ} (Mozart)\n\n${main} has the same files as ${same.slice(0, 12)} on ${integ}: the promote PR was squashed or rebased. This merge keeps ${integ}'s files and lets the next promote PR merge cleanly.`;
  const commit = (
    await git(repo, ["commit-tree", `${integRef}^{tree}`, "-p", integRef, "-p", mainRef, "-m", message])
  ).trim();
  await fastForward(repo, integ, commit);
  await pushBranch(repo, remote, integ, head);
  return commit;
}

/**
 * The comment Mozart leaves on a story's PR when its checks fail, so whoever looks at the forge sees
 * that the PR is red and who is fixing it: the engineer (the fix will be pushed to this PR) or, once
 * the retries are spent, the human.
 */
export function ciFailedComment(o: {
  story: Pick<Story, "id" | "title">;
  checks: { name: string; state: string; url?: string }[];
  failures: number;
  maxFailures: number;
  escalated: boolean;
}): string {
  const failing = o.checks.filter((c) => c.state === "failure");
  const list = failing.length
    ? failing.map((c) => `- ${c.url ? `[${c.name}](${c.url})` : c.name}`).join("\n")
    : "- (the forge named no failing check)";
  const head = `**Checks failed** on ${o.story.id} (${o.story.title}), failure ${o.failures} of at most ${o.maxFailures}:\n\n${list}\n\n`;
  return o.escalated
    ? `${head}**Needs a human.** Mozart stopped trying to fix this PR. Review the failing checks, then send the story back to the engineer with a hint: \`mozart retry ${o.story.id} "<note>"\`.\n`
    : `${head}Mozart sent the failing log back to the engineer. The fix will be pushed to this PR and the checks run again.\n`;
}

function record(
  ctx: CloudContext,
  s: Story,
  cr: ChangeRequest,
  extra: Partial<NonNullable<Story["pr"]>> = {},
): void {
  s.pr = {
    ci_failures: s.pr?.ci_failures ?? 0,
    pushed_at: s.pr?.pushed_at,
    head_sha: s.pr?.head_sha,
    waiting: s.pr?.waiting,
    ...extra,
    number: cr.number,
    url: cr.url,
    state: cr.state,
    rollup: cr.rollup,
    checks: cr.checks,
    review: cr.review,
  };
  ctx.save(s);
}

export async function cloudMerge(ctx: CloudContext, s: Story, wt: StoryWorktree): Promise<CloudOutcome> {
  const { ledger, project, provider } = ctx;
  const g = project.git;
  const repo = ledger.repo;
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (ctx.stopping()) return { status: "interrupted" };
    // 0. The story's PR, or one left by a crash. Already merged (on the forge, or by an attempt that
    // failed afterwards, e.g. on the network): finish, before a rebase onto the merged work conflicts.
    const known = s.pr
      ? await provider.getChangeRequest(s.pr.number)
      : await provider.findChangeRequest(wt.branch, g.integration_branch);
    if (known?.state === "merged") return finish(ctx, s, known, "human");
    // 1. Rebase, test and push (only git work holds the lock).
    const prep = await ctx.gitLock.run(async () => {
      await syncIntegration(repo, project);
      const head = (await git(repo, ["rev-parse", `refs/heads/${wt.branch}`])).trim();
      const pushed = await remoteSha(repo, g.remote, wt.branch);
      if (s.pr?.state === "open" && pushed === head && (await isAncestor(repo, g.integration_branch, head)))
        return { status: "ok" as const, sha: head, resumed: true };
      const r = await rebaseAndTest(wt, {
        integration: g.integration_branch,
        testCommand: project.commands.test || undefined,
        testTimeoutSec: project.workflow.test_timeout_minutes * 60,
      });
      if (r.status !== "ok") return r;
      await pushBranch(repo, g.remote, wt.branch, pushed ?? "");
      return { ...r, resumed: false };
    });
    if (prep.status !== "ok") return prep;

    // 2. The PR: reuse the one found above, else open one.
    let cr = known;
    const body = storyPrBody({
      story: closable(project, s),
      runs: ledger.runs(),
      sprint: ledger.currentSprint()?.id,
      integration: g.integration_branch,
      testCommand: project.commands.test || undefined,
      requireReview: g.require_human_pr_review,
    });
    if (!cr || cr.state === "closed") {
      cr = await withBodyFile(body, (bodyFile) =>
        provider.openChangeRequest({
          head: wt.branch,
          base: g.integration_branch,
          title: storyPrTitle(s),
          bodyFile,
          draft: g.draft_prs,
        }),
      );
      ledger.appendEvent("pr.opened", { story: s.id, data: { number: cr.number, url: cr.url } });
      ctx.log(`${s.id}: opened PR #${cr.number} ${cr.url}`);
    } else if (!prep.resumed) {
      const n = cr.number;
      await withBodyFile(body, (bodyFile) => provider.updateChangeRequest(n, { bodyFile }));
      ledger.appendEvent("pr.updated", { story: s.id, data: { number: n, sha: prep.sha } });
      ctx.log(`${s.id}: pushed ${prep.sha.slice(0, 10)} to PR #${n}`);
    } else ctx.log(`${s.id}: waiting on PR #${cr.number} again`);
    record(ctx, s, cr, prep.resumed ? {} : { head_sha: prep.sha, pushed_at: new Date().toISOString() });

    // 3. Wait for CI and, if configured, a human approval.
    const w = await waitForPr(ctx, s, cr.number, prep.sha);
    if (w.status === "remote_conflict") {
      ctx.log(`${s.id}: PR #${cr.number} no longer merges cleanly: rebasing again`);
      continue;
    }
    if (w.status !== "mergeable") return w;

    // 4. Merge through the forge.
    try {
      await provider.merge(cr.number, g.merge_method);
    } catch (e) {
      const again = await provider.getChangeRequest(cr.number);
      if (again.state === "merged") return finish(ctx, s, again, "mozart");
      if (again.mergeable === "no") continue;
      // The network or the forge failed, not the PR: the engine tries the merge again later.
      if (isTransientForgeError(e)) throw e;
      return {
        status: "escalate",
        reason: `the forge refused to merge PR #${cr.number}: ${(e as Error).message}`,
      };
    }
    return finish(ctx, s, await provider.getChangeRequest(cr.number), "mozart");
  }
  return {
    status: "escalate",
    reason: `${g.integration_branch} kept moving on the remote; the PR could not be merged`,
  };
}

async function finish(
  ctx: CloudContext,
  s: Story,
  cr: ChangeRequest,
  by: "mozart" | "human",
): Promise<CloudOutcome> {
  const g = ctx.project.git;
  record(ctx, s, cr, { waiting: undefined });
  const sha = await ctx.gitLock.run(() => syncIntegration(ctx.ledger.repo, ctx.project));
  if (g.delete_merged_branches) await deleteRemoteBranch(ctx.ledger.repo, g.remote, cr.head);
  ctx.ledger.appendEvent("pr.merged", { story: s.id, data: { number: cr.number, url: cr.url, sha, by } });
  return { status: "merged", sha, by };
}

type WaitOutcome =
  | Exclude<CloudOutcome, { status: "merged" | "conflict" | "tests_failed" }>
  | { status: "mergeable" }
  | { status: "remote_conflict" };

async function waitForPr(
  ctx: CloudContext,
  s: Story,
  n: number,
  sha: string,
): Promise<WaitOutcome | CloudOutcome> {
  const g = ctx.project.git;
  const started = Date.parse(s.pr?.pushed_at ?? "") || Date.now();
  let delay = g.poll_seconds * 1000;
  let announced = false;
  let readied = false;
  for (;;) {
    if (ctx.stopping()) return { status: "interrupted" };
    const cr = await ctx.provider.getChangeRequest(n);
    const elapsed = Date.now() - started;
    if (cr.state === "merged") return finish(ctx, s, cr, "human");
    if (cr.state === "closed") {
      record(ctx, s, cr, { waiting: undefined });
      return { status: "escalate", reason: `PR #${n} was closed on the forge` };
    }
    if (cr.headSha && cr.headSha !== sha) {
      record(ctx, s, cr, { waiting: undefined });
      return { status: "escalate", reason: `PR #${n}'s branch changed on the forge (someone pushed to it)` };
    }
    if (cr.rollup === "failure") {
      const failures = (s.pr?.ci_failures ?? 0) + 1;
      record(ctx, s, cr, { waiting: undefined, ci_failures: failures });
      const log = focusLog(await ctx.provider.failedCheckLog(cr, LOG_CAP * 4), LOG_CAP);
      return {
        status: "ci_failed",
        checks: cr.checks.filter((c) => c.state === "failure").map((c) => c.name),
        log,
      };
    }
    const ciDone =
      cr.rollup === "success" ||
      (cr.rollup === "none" && !g.require_ci && elapsed >= g.ci_grace_seconds * 1000);
    if (!ciDone && elapsed > g.ci_timeout_minutes * 60_000) {
      record(ctx, s, cr, { waiting: undefined });
      return {
        status: "escalate",
        reason: `CI on PR #${n} did not finish within ${g.ci_timeout_minutes} minutes`,
      };
    }
    if (ciDone) {
      if (cr.mergeable === "no") {
        record(ctx, s, cr, { waiting: undefined });
        return { status: "remote_conflict" };
      }
      if (g.require_human_pr_review && cr.review === "changes_requested") {
        const comments = await ctx.provider.reviewComments(n, s.pr?.pushed_at);
        if (comments.length) {
          record(ctx, s, cr, { waiting: undefined });
          return { status: "changes_requested", comments };
        }
        // an older request, from before Mozart's last push: waiting for the reviewer to look again
      }
      if (g.require_human_pr_review && cr.review !== "approved") {
        const already = s.pr?.waiting === "review";
        record(ctx, s, cr, { waiting: "review" });
        if (!announced && !already) {
          announced = true;
          ctx.ledger.appendEvent("story.needs_human", {
            story: s.id,
            data: { reason: "pr_review", number: n, url: cr.url },
          });
          ctx.log(`${s.id}: PR #${n} waits for your review: ${cr.url}`);
        }
      } else {
        record(ctx, s, cr, { waiting: undefined });
        if (cr.draft && g.draft_prs && !readied) {
          // Looked at again after this: the forge may start checks, or only now tell of a conflict.
          readied = true;
          await ctx.provider.markReady(n);
          ctx.log(`${s.id}: marked PR #${n} ready to merge`);
          delay = g.poll_seconds * 1000;
        }
        // A draft that is not Mozart's to mark: the forge refuses the merge, and its reason goes to the human.
        else if (cr.mergeable === "yes" || cr.draft) return { status: "mergeable" };
      }
    } else record(ctx, s, cr, { waiting: "ci" });
    await ctx.sleep(delay);
    delay = Math.min(delay * 2, 60_000);
  }
}

/**
 * At sprint end: the integration → main PR, for the human to merge. Reuses an open one. Returns
 * undefined when integration has nothing main lacks.
 */
export async function openPromotePr(
  ctx: Pick<CloudContext, "ledger" | "project" | "provider" | "gitLock">,
  sprint: Sprint,
  costUsd?: number,
): Promise<NonNullable<Sprint["promote"]> | undefined> {
  const { ledger, project, provider } = ctx;
  const g = project.git;
  const repo = ledger.repo;
  await ctx.gitLock.run(() => syncIntegration(repo, project));
  const main = await remoteSha(repo, g.remote, g.main_branch);
  if (main) {
    await fetchBranch(repo, g.remote, g.main_branch);
    if (
      await isAncestor(
        repo,
        `refs/heads/${g.integration_branch}`,
        `refs/remotes/${g.remote}/${g.main_branch}`,
      )
    )
      return undefined;
    const absorbed = await ctx.gitLock.run(() => absorbSquashedMain(repo, project));
    if (absorbed)
      ledger.appendEvent("integration.absorbed_main", {
        data: { sprint: sprint.id, commit: absorbed, main: g.main_branch },
      });
  }
  const existing = await provider.findChangeRequest(g.integration_branch, g.main_branch);
  const dir = ledger.path(LAYOUT.reports);
  const reports = existsSync(dir) ? readdirSync(dir).map((f) => `.mozart/${LAYOUT.reports}/${f}`) : [];
  const body = promoteBody({
    sprint,
    stories: ledger.stories().map((s) => closable(project, s)),
    integration: g.integration_branch,
    main: g.main_branch,
    costUsd,
    report: reports.find((r) => r.includes(sprint.id)),
  });
  let cr: ChangeRequest;
  if (existing?.state === "open") {
    cr = existing;
    await withBodyFile(body, (bodyFile) =>
      provider.updateChangeRequest(cr.number, { title: promoteTitle(sprint), bodyFile }),
    );
  } else
    cr = await withBodyFile(body, (bodyFile) =>
      provider.openChangeRequest({
        head: g.integration_branch,
        base: g.main_branch,
        title: promoteTitle(sprint),
        bodyFile,
      }),
    );
  ledger.appendEvent("promote.opened", { data: { sprint: sprint.id, number: cr.number, url: cr.url } });
  return { number: cr.number, url: cr.url, state: cr.state };
}
