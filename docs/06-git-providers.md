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
- Optional stacked mode: dependent story branches from its dependency's branch before that one merges.

### Conflict handling

1. Before scheduling, `areas` overlap analysis reduces conflict likelihood.
2. At merge, auto-rebase. If conflicts, create a `conflict` sub-task for an engineer with both diffs and the story context.
3. After a merge, re-test the integration branch; a red build halts the merge queue and opens a `fix-integration` story at top priority.

## Provider abstraction

```ts
interface GitProvider {
  id: "local" | "github" | "gitlab" | "gitea";
  probe(): Promise<{ installed: boolean; authenticated: boolean; repo?: string }>;
  push(branch: string): Promise<void>;
  openChangeRequest(o: { branch; base; title; body; draft?: boolean; labels? }): Promise<ChangeRequestRef>;
  getChangeRequest(ref): Promise<{ state; mergeable; reviews; checks }>;
  comment(ref, body: string): Promise<void>;
  merge(ref, method: "merge" | "squash" | "rebase"): Promise<void>;
  createIssue?(o): Promise<IssueRef>;     // optional backlog mirroring
  updateIssue?(ref, o): Promise<void>;
}
```

## Provider command mapping

| Operation | GitHub (`gh`) | GitLab (`glab`) | Gitea / Forgejo (`tea`) |
|-----------|---------------|-----------------|--------------------------|
| Auth check | `gh auth status` | `glab auth status` | `tea login list` |
| Open PR/MR | `gh pr create --base B --head H --title T --body-file F` | `glab mr create -s H -b B -t T -d D` | `tea pr create --base B --head H --title T --description D` |
| Status / checks | `gh pr view N --json state,mergeable,reviews,statusCheckRollup`; `gh pr checks N` | `glab mr view N -F json`; `glab ci status` | `tea pr N` / `tea api` (CI via Gitea Actions API) |
| Comment | `gh pr comment N --body-file F` | `glab mr note N -m M` | `tea comment N "M"` |
| Merge | `gh pr merge N --squash` | `glab mr merge N --squash` | `tea pr merge N --style squash` |
| Issues | `gh issue create/edit` | `glab issue create/update` | `tea issue create` |
| Raw API fallback | `gh api` | `glab api` | `tea api` |

Notes:
- Command flags differ by CLI version; each provider adapter probes the version and uses the raw API fallback for anything unsupported.
- `tea` is the least feature-complete; expect to lean on `tea api` (Gitea REST) for CI status.
- Forgejo is API-compatible with Gitea for these operations (assumption to verify).

## Cloud mode workflow

1. Story verified locally (tests, security, review runs).
2. Mozart pushes the branch and opens a PR/MR with a generated body: story, acceptance criteria, test evidence, review verdicts, run links.
3. Wait for CI (poll provider status with backoff). CI failure → story back to `changes_requested` with log excerpt.
4. Optional human review gate (`require_human_pr_review: true`).
5. Merge via CLI in dependency order; pull integration branch locally.

## Backlog mirroring (optional, later phase)

Mirror epics/stories to GitHub Issues / GitLab Issues / Gitea Issues so humans can follow along in the forge UI. The ledger stays authoritative; mirroring is one-way at first.
