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
  markReady(n): Promise<void>;                   // out of draft (draft_prs)
  merge(n, method: "merge" | "squash" | "rebase"): Promise<void>;
}
```

GitHub also implements `IssueStore` (`listIssues`, `getIssue`, `editIssue`) for the issue tracker below. It reads through `gh api repos/{owner}/{repo}/issues`, because `gh issue list` does not report the author's association with the repository.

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
| Out of draft | `gh pr ready N` | `glab mr update N --ready` | `PATCH pulls/N` without the "WIP:" title prefix |
| Issues (tracker) | `gh issue create/view/edit/close/reopen`, `gh api …/issues`, labels made with `gh label create --force` | none yet | none yet |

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
   - `draft_prs`: the PR is opened as a draft and marked ready once its checks and the review passed, since forges refuse to merge drafts. It is then polled again before the merge, in case that started new checks.
5. Merge through the CLI (`merge_method`, default squash), fast-forward the local integration branch to the remote's, delete the remote branch, and remove the worktree. A PR merged by hand on the forge is finished the same way.
6. One merge at a time, as locally. Implementing and reviewing go on while a PR waits for CI.
7. A stop or crash leaves the story `verified` with `s.pr`. The next merge sees the pushed head and the open PR, and resumes waiting without pushing again. Every attempt first looks the PR up: one already merged (on the forge, or by an attempt that failed afterwards) is finished at once, before a rebase onto its own merged work could conflict.
8. A forge CLI or network failure during the merge (`gh pr view` timing out, a `gh pr merge` that fails with a timeout, TLS or 5xx error: `isTransientForgeError`) says nothing about the code: the story goes back to `verified` (`merge.error` event) and the merge is tried again after 30 s, doubling up to 10 min. After four such failures in a row the fifth escalates, and `mozart retry` resumes at the merge (`verified`), keeping the reviews, instead of sending the story back to its engineer. The same goes for any escalation out of `merging` except failing CI, which is about the code.
9. At sprint end: one promote PR, integration → `main`, with the sprint's stories and their PRs. Mozart never merges it. Needs you shows it ("I've merged it" checks its state), and it does not hold up planning the next sprint.

## Issue tracker (built, `tracker.provider`)

Where the epics and stories live is separate from where the stories merge: `tracker.provider` is `local` (files in `.mozart/backlog/`) or `github` (issues, through `gh`), with any `git.provider`. Code: `src/workflow/tracker.ts` (`IssueTracker`), `src/workflow/issue-format.ts`; the forge side is `IssueStore` in `src/git/providers/types.ts`, which only GitHub implements.

**What is where.** The issue holds what people and planners write: title, description, acceptance criteria and, in a YAML block under `### Planning`, epic, estimate, dependencies, roles, needs, areas, risk. Epics are issues labelled `epic`. Status is a label that Mozart writes. What only Mozart needs (attempts, sessions, worktree, reviews, notes) stays in the story's file. The file also has the issue's text, as a working copy that agents and the dashboard read; `.mozart/backlog/.gitignore` keeps epics and stories out of git, so the repository holds no second copy. Deleting the files and `.mozart/cache/` loses only that run state: the next pull restores the backlog, with unfinished stories back at `ready`. Sprints, follow-ups and events stay in the ledger.

**Reading.** `pullBacklog` runs before `mozart plan`, `plan --check`, `change` and `run`, and refuses to go on if GitHub cannot be read. During a sprint the engine reads one story's issue again right before each engineer run (`refresh`), so `gh` supplies the text in the prompt; if that read fails, the last text is used with a warning. Reviewers judge against the text the engineer had.

**Which side wins.** `.mozart/cache/tracker.json` keeps, per id, the issue number and a fingerprint of the text both sides last agreed on. An issue that differs from it was edited on GitHub and wins. A file that differs was written by Mozart (planning, `mozart change`) and is published. A status update never writes the body, so it cannot undo an edit. If both changed, a pull keeps the issue's text; an edit made while the SM is changing the same story is replaced, with a warning (GitHub keeps the edit history).

**Limits on edits.** An edit that would make the backlog invalid (`checkBacklog`) is not taken. Once a story has started only its title, description, criteria and estimate can change, and the engineer gets a `change` note. A finished story ignores edits. Closing the issue cancels a `ready` or `draft` story; for one in progress Mozart warns and names `mozart cancel`. Issue text goes into prompts, so a new issue counts only if its author is an owner, member or collaborator, and comments are not read.

**Writing.** The engine queues an update after each status change; they run one at a time. A failure is a `tracker.error` event and is retried at the next status change, run or `mozart tracker sync`. An epic closes when all its stories are finished. `plan --redo` closes the issues of dropped stories as not planned. The number of a created issue is recorded at once, and a pull finds issues by title, so a crash does not duplicate them. Issues written by the older one-way mirror are taken over.

GitLab and Gitea have no tracker yet: they need `IssueStore` (list, read, create, edit, milestones) in their providers.

**Milestones** (`tracker.milestones`, default on): each sprint is a milestone titled with its id (`sprint-01`) and described from the ledger. A story's issue is in the milestone of the latest sprint that lists it, so a carried-over story moves to the next one. A milestone closes when its sprint is done (at the end of `mozart run`, or when `mozart plan --next` closes an unfinished sprint). The sprint records it (`sprint.milestone`), and one missing from the ledger is looked up by title before it is created. `gh` has no milestone command: the provider calls the REST API through `gh api`.

**Links to PRs.** With `git.provider: github` too, a story's PR says `Closes #<issue>` and the promote PR says it for every done story. GitHub acts on the keyword only in a PR into the default branch; the tracker closes the issue itself when the story is done.

**The one-way mirror is gone** (2026-12-22): `git.mirror_issues` and `git.mirror_milestones` copied the stories to forge issues without reading them back. The tracker replaces them on GitHub; GitLab and Gitea have no issues until they get a tracker.

