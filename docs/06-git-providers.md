# 06 - Git and Providers

## Principles

- **Local git is the foundation.** Everything works with no remote. Cloud providers are an optional layer for pushing, PRs/MRs, CI status and merges.
- **Shell out to official CLIs** (`git`, `gh`, `glab`, `tea`) and use the user's existing authentication. Mozart never stores provider tokens.
- **Mozart owns branches and merges;** agents only commit inside their worktree.

## Local workflow

| Step | Command(s) |
|------|-----------|
| Create story workspace | `git worktree add .worktrees/S-014 -b mozart/S-014-password-reset mozart/integration` |
| Agent commits | inside worktree; Mozart enforces commit message prefix `S-014:` |
| Check result | `git diff --stat mozart/integration...mozart/S-014-...` |
| Merge (queue) | `git rebase mozart/integration` in worktree → run tests → `git merge --ff-only` into integration |
| Cleanup | `git worktree remove .worktrees/S-014` (branch kept or deleted by policy) |
| Release to main | human-triggered: merge `mozart/integration` → `main` (or integration == main) |

Local "reviews" are stored as `Review` records in the ledger (verdict, findings, reviewer agent, commit SHA), so the audit trail exists without a forge.

### Branching model

- `main`: human-controlled.
- `mozart/integration`: Mozart's merge target (configurable to `main`).
- `mozart/<story-id>-<slug>`: one per story.
- Optional stacked mode (`workflow.dependency_policy: after_done`, Phase 5): a dependent story branches from its dependency's branch once that one is in review. When the dependency has merged (its PR squashed, rebased or merged), the story's own commits are replayed onto integration with `git rebase --onto`, and its PR then goes through the usual flow. See doc 04, "Dependency policy".

### Conflict handling

1. Before scheduling, `areas` overlap analysis reduces conflict likelihood.
2. At merge, auto-rebase. If conflicts, create a `conflict` sub-task for an engineer with both diffs and the story context.
3. After a merge, re-test the integration branch; a red build halts the merge queue and opens a `fix-integration` story at top priority.

## Provider abstraction

Built in Phase 3 (`src/git/providers/`). A local project has no provider: `git.provider: local` keeps the local fast-forward merge. A forge provider covers what the merge flow needs; git itself (push with a lease, fetch, delete a remote branch) stays plain `git` against `git.remote`.

```ts
interface GitProvider {
  id: "github" | "gitlab" | "gitea";
  probe(): Promise<ProbeResult>;            // installed, version, signed in, repo, default branch, verified?
  openChangeRequest(o: { head; base; title; bodyFile; draft? }): Promise<ChangeRequest>;
  updateChangeRequest(n, o: { title?; bodyFile? }): Promise<void>;
  findChangeRequest(head, base): Promise<ChangeRequest | undefined>;   // crash recovery
  getChangeRequest(n): Promise<ChangeRequest>;   // state, mergeable, review, head sha, checks + rollup
  failedCheckLog(cr, max): Promise<string>;
  reviewComments(n, since?): Promise<string[]>;  // only reviews newer than Mozart's last push
  comment(n, bodyFile): Promise<void>;
  merge(n, method: "merge" | "squash" | "rebase"): Promise<void>;
  createIssue?(o): Promise<{ number; url }>;     // issue mirroring
  updateIssue?(n, o): Promise<void>;           // o.milestone: the milestone's title
  findMilestone?(title): Promise<Milestone | undefined>;   // milestones (GitHub only so far)
  createMilestone?(o): Promise<Milestone>;
  updateMilestone?(n, o): Promise<void>;
}
```

Every CLI call goes through one injected `exec(bin, argv)`: no shell, so titles and bodies are never interpreted. Bodies go through a file where the CLI takes one. Errors are redacted of token-shaped strings, and the probe records the version and repository but not the account. Mozart never creates the hosted repository: the human does, then `mozart init --provider github` or `mozart remote check` verifies the CLI and the remote and pushes `main` and the integration branch if they are missing.

## Provider command mapping (as built)

| Operation | GitHub (`gh`), **tested for real** | GitLab (`glab`), fake only | Gitea / Forgejo (`tea api`), fake only |
|-----------|---------------|-----------------|--------------------------|
| Probe | `gh --version`, `gh auth status` (exit code only), `gh repo view --json nameWithOwner,defaultBranchRef` | `glab --version`, `glab auth status`, `glab repo view -F json` | `tea --version`, `tea api user`, `GET repos/{o}/{r}` (owner/name from the remote URL) |
| Open | `gh pr create --base --head --title --body-file [--draft]` | `glab mr create --source-branch --target-branch --title --description --yes` | `POST repos/{o}/{r}/pulls` (draft: "WIP:" title) |
| Find by branch | `gh pr list --head --base --state all --json …` | `glab api "projects/:id/merge_requests?source_branch=…&target_branch=…&state=all"` | `GET pulls?state=all`, filtered |
| Status | `gh pr view N --json state,mergeable,reviewDecision,statusCheckRollup,headRefOid,…` | `glab mr view N -F json` (`head_pipeline`, `detailed_merge_status`) + `glab api …/approvals` | `GET pulls/N`, `GET commits/{sha}/status`, `GET pulls/N/reviews` |
| Failed CI log | `gh run view <run> --log-failed` | `glab api …/pipelines/P/jobs`, `…/jobs/J/trace` | none in the API: failing statuses and their links |
| Review comments | `gh pr view N --json reviews`, `gh api repos/{owner}/{repo}/pulls/N/comments` | `glab api …/merge_requests/N/notes` | `GET pulls/N/reviews` |
| Update / comment | `gh pr edit`, `gh pr comment --body-file` | `glab mr update`, `glab mr note -m` | `PATCH pulls/N`, `POST issues/N/comments` |
| Merge | `gh pr merge N --squash\|--merge\|--rebase` (not `--delete-branch`, which touches local branches) | `glab mr merge N --yes [--squash\|--rebase]` | `POST pulls/N/merge {"Do": method}` |
| Issues | `gh issue create/view/edit/close/reopen`, labels made with `gh label create --force` | `glab issue create/view/update/close/reopen` | `POST/PATCH issues`, labels by id (`GET/POST labels`, `PUT issues/N/labels`) |

Notes:
- gh is tested from 2.40 to 2.106 (the probe warns outside that range). GitLab and Gitea were built from their CLIs' documentation and GitLab's and Gitea's REST shapes. They run only against the fake forge (`bin/mozart-fake-forge.ts`), and their probes say so. Before relying on them, run the cloud tests against a real host.
- glab has no description-file flag: bodies go as one argv value (no shell is involved). `tea api` takes `-X METHOD -d @file <endpoint>`; Mozart uses it for everything, since tea's own subcommands have no JSON output for these operations.
- Forgejo is assumed API-compatible with Gitea for these calls (not verified).

## Cloud mode workflow (as built, `src/workflow/cloud-merge.ts`)

1. The story is verified locally (implement, reviews).
2. Under the git lock: bring the local integration branch level with the remote's (fast-forward, or push if the local one is ahead). Then rebase the story and run the tests locally, so CI is never the first to see a broken rebase. Push with `--force-with-lease=<branch>:<sha Mozart last saw>`: a rebased branch replaces Mozart's own push but never someone else's.
3. Open the story's PR into `mozart/integration` (D5), or reuse it. The body (`src/git/pr-body.ts`) comes from the ledger: description, acceptance criteria, what changed, files, the local test evidence, the review verdicts and findings, the runs and their cost.
4. Wait without the git lock: poll every `poll_seconds` (10 s), doubling up to 60 s. `s.pr` records the number, URL, checks and what the merge waits for (`ci` or `review`).
   - CI failure: the failing checks' log goes to the engineer as a `test_failure` note (`changes_requested`), and the fix is pushed to the same PR. After `max_retries` failures the story escalates. Each failure also leaves a comment on the PR that names the failing checks and says who fixes them: the engineer, or, once the story escalates, the human (with the `mozart retry` to run). A comment the forge refuses is logged and changes nothing else.
   - No checks: with `require_ci: false` the PR merges after `ci_grace_seconds`; with `true` it waits for checks until the timeout.
   - Checks still pending after `ci_timeout_minutes` (30): escalated.
   - `require_human_pr_review` (D6): wait for an approval. Needs you shows "PR review" with a link and "I've reviewed it: check now". Requested changes go to the engineer. A forge keeps "changes requested" as the decision after new pushes, so only reviews submitted after Mozart's last push count. An older request means the PR waits for a re-review.
   - The PR no longer merges cleanly (the remote integration moved): rebase again, up to three times. A closed PR, or a push by someone else to its branch, escalates.
5. Merge through the CLI (`merge_method`, default squash), fast-forward the local integration branch to the remote's, delete the remote branch, and remove the worktree. A PR merged by hand on the forge is finished the same way.
6. One merge at a time, as locally. Implementing and reviewing go on while a PR waits for CI.
7. A stop or crash leaves the story `verified` with `s.pr`. The next merge sees the pushed head and the open PR, and resumes waiting without pushing again. Every attempt first looks the PR up: one already merged (on the forge, or by an attempt that failed afterwards) is finished at once, before a rebase onto its own merged work could conflict.
8. A forge CLI or network failure during the merge (`gh pr view` timing out, a `gh pr merge` that fails with a timeout, TLS or 5xx error: `isTransientForgeError`) says nothing about the code: the story goes back to `verified` (`merge.error` event) and the merge is tried again after 30 s, doubling up to 10 min. After four such failures in a row the fifth escalates, and `mozart retry` resumes at the merge (`verified`), keeping the reviews, instead of sending the story back to its engineer. The same goes for any escalation out of `merging` except failing CI, which is about the code.
9. At sprint end: one promote PR, integration → `main`, with the sprint's stories and their PRs. Mozart never merges it. Needs you shows it ("I've merged it" checks its state), and it does not hold up planning the next sprint.

## Backlog mirroring (built, `git.mirror_issues`)

One issue per story, created when the story is planned into a sprint (after `mozart plan`, from the CLI or the dashboard; `mirrorPlan` in `src/workflow/mirror.ts`) or when the engine first sees it, and updated after each status change. Labels are `mozart`, `status:<status>` and the epic. The issue closes when the story is done or cancelled. The story's PR says `Closes #<issue>`, and the promote PR says it for every done story with an issue, so merging links each PR to its issue. GitHub and GitLab act on closing keywords only in a PR into the default branch: a story PR into the integration branch only cross-references its issue, which the mirror closes when the story is done, and the promote PR's merge into `main` records the closing links. Updates run one at a time after the transition that caused them. A failure is logged as `mirror.error` without stopping the sprint. One-way: the ledger stays authoritative, and edits on the forge are not read back.

**Milestones** (`git.mirror_milestones`, default on with `mirror_issues`; GitHub only): each sprint is a milestone titled with its id (`sprint-01`), created with the sprint's first mirroring and described from the ledger (stories, points, carry-over, dates). Each story's issue is put in the milestone of the latest sprint that lists it, so a carried-over story's issue moves to the next sprint's milestone. A milestone closes when its sprint is done (at the end of `mozart run`, or when `mozart plan --next` closes an unfinished sprint). The sprint records the milestone (`sprint.milestone`) and a story's issue records the sprint it was put in (`issue.sprint`). A milestone missing from the ledger is looked up by title before one is created, so a crash does not create a duplicate. `gh` has no milestone command: the provider calls the REST API through `gh api` (`repos/{owner}/{repo}/milestones`), with the description read from a file (`-F description=@file`), and sets an issue's milestone with `gh issue create|edit --milestone <title>`. On a forge whose provider has no milestone methods (GitLab and Gitea so far), Mozart logs that once and mirrors the issues without milestones.
