# Phase 3 exit run: sprint 3 of the TODO app, merged through GitHub pull requests

**Date:** 2026-12-13. **Project:** the TODO API and CLI from the [Phase 1](phase-1-exit.md) and [Phase 2](phase-2-exit.md) exit runs (two sprints, 24 stories, 57 points). **Team:** the default team (PM and TM on Claude Code/opus, SM and three engineers on Claude Code/sonnet, tester and security engineer on agy). **Mozart:** branch `phase-3`. **Forge:** a new private GitHub repository (`<you>/mozart-exit-run`) created from the project with `gh repo create --private`, with `git.provider: github`.

The goal was to run a sprint whose stories merge through GitHub pull requests: one PR per story into `mozart/integration`, CI from GitHub Actions, the merge through `gh`, and a promote PR (integration → `main`) at the end that only the human merges. As in Phase 2, the human's actions were clicks and typed messages in the dashboard, made through a headless Chrome over the DevTools protocol.

## Setup

1. `gh repo create mozart-exit-run --private --source .`, then push `main` and `mozart/integration`. The `.mozart/` ledger is in the repository (D4), but its transcripts, index and lock are ignored.
2. A CI workflow (`.github/workflows/test.yml`, Node 26, `npm test` on PRs into `mozart/integration` and `main`).
3. **A deliberate CI-only failure:** `test/ci-canary.test.js` passes locally but fails under `GITHUB_ACTIONS` until the repository has a `.ci-ok` file containing "acknowledged". Its assertion message says so. Nothing in the story or the prompts mentions it, so the first PR had to fail in CI and come back to the engineer.
4. `mozart init --provider github`: gh 2.106.1 signed in, the remote found, `mozart/integration` up to date.

## Result

| Criterion | Target | Result |
|---|---|---|
| Every story merged through a GitHub PR with green CI | all | **Met.** 8/8 stories (16 points), PRs #1–#8, squash-merged by `gh pr merge`; every PR's last CI run green |
| A CI failure handled by the fix loop | the canary | **Met.** PR #1 failed in CI (17:25:52 UTC). Mozart sent the failing log to the engineer as a `test_failure` note, the engineer added `.ci-ok` (16 s run), Mozart pushed to the same PR, CI passed and PR #1 merged (17:27). |
| Promote PR opened | at sprint end | **Met.** PR #9 opened by Mozart 48 s after the last merge, after the retro |
| `main` on GitHub equals integration after promotion | same tree | **Met** after a fix (below): the human merged PR #9 on GitHub; `main` and `mozart/integration` have the same tree |
| Every human action in the dashboard | plus the forge's merge button | **Met for the human's actions:** 2 PM chat messages, approve G1, plan, approve G3, "I've merged it". The developer paused and restarted `serve` once to load a fix, and merged `main` into integration once (below) |
| Interventions beyond gates | ≤ 2 | **Met: 0** from the dashboard; 2 by the developer (the pause for the cost bug, the promote conflict), counted as Mozart failures |
| Screenshots | each new view | In [`phase-3-exit/`](phase-3-exit/) |

## Timeline (local time)

| Time | Event |
|---|---|
| 11:14 | Repository created and pushed; CI's first run (the push of the CI commit) fails on the canary, as expected |
| 11:15–11:16 | PM chat: priorities and a hardening feature, then three answers to the PM's questions ([chat](phase-3-exit/02-chat-reply.png)) |
| 11:16–11:20 | G1 approved, `plan --next` (TM + SM, 8 stories, 4 waves; the SM closed 7 stale follow-ups), G3 approved ([plan](phase-3-exit/04-plan-graph.png)) |
| 11:21 | S-025's first implement run stopped by the $2 run budget after 52 s: **a Mozart bug** (below) |
| 11:22–11:23 | Engine paused, parser fixed, `serve` restarted; the engine resumed by itself |
| 11:25–11:27 | PR #1: CI fails on the canary, the engineer fixes it, CI passes, merged |
| 11:30–11:48 | PRs #2–#8: opened, CI green, merged, each about 39 s from open to merge |
| 11:49 | Retro (13 learnings accepted, 14 rejected), then promote PR #9 ([needs you](phase-3-exit/06-needs-promote.png)) |
| 11:51 | PR #9 not mergeable: conflict in `.gitignore` (below); `main` merged into integration, PR #9 mergeable |
| 11:55 | The human merges PR #9 on GitHub, clicks "I've merged it"; Needs you is empty |

## Numbers

| | Sprint 3 (PRs) | Sprint 2 (local merge) |
|---|---|---|
| Stories, points | 8, 16 | 11, 23 |
| Wall time (G3 to done) | 28m 38s | 31m 58s |
| PR open → merged | 39 s each (CI ~35 s); 98 s for PR #1 including the CI fix | – |
| Cost (Claude Code, notional) | $5.09 build + $4.33 planning | $3.30 + $3.24 |
| First-pass rate | 88% (the budget stop) | 100% |
| Runs | 31: 28 completed, 1 budget stop, 2 cancelled by the pause | – |

The build cost includes the $2.02 estimate recorded for the run the cost bug stopped; its real cost was about $0.23, so sprint 3 cost about $3.30 to build, $0.21 per point. agy runs (tester, security) report no cost.

## What worked

- **The PR flow on a real forge.** Push with a lease, `gh pr create` with a body from the ledger (story, criteria, changes, local test evidence, review verdicts), poll, `gh pr merge --squash`, fast-forward the local integration branch, delete the remote branch. No PR needed a rebase; the merge queue kept one merge at a time while other stories were implemented and reviewed.
- **The CI fix loop.** The engineer got the failing step's log and fixed the cause in one 16 s run, without being told what the canary was. It filed U-15 ("remove the canary after the exit run"), and the retro explained the failure correctly.
- **Dashboard.** PR pills on the board, a Pull request section on the story with the checks, the CI failure as a note with its log, the promote card with "Open PR #9" and "I've merged it" ([board](phase-3-exit/07-board-done.png), [story](phase-3-exit/08-story-pr.png)).
- **Stale follow-ups (M1).** The SM closed 7 follow-ups that earlier stories had covered; the new follow-ups (U-15 to U-22) are review findings, not duplicates.

## Mozart failures

1. **Live cost counted ~8x too high (fixed, `12ccf21`).** Claude Code now streams one assistant record per content block, each repeating the message's usage; the parser summed every record. The budget stop fired at an estimated $2.02 for a run that had used $0.23. Usage is now kept per message id. This would have hit any Claude Code run with a budget, local or cloud.
2. **The promote PR conflicted (warned now).** `mozart init --provider github` committed its `.gitignore` entries on `main`, after `mozart/integration` already existed; the CI commit had changed `.gitignore` on integration. PR #9 was `CONFLICTING`. Fixed by merging `main` into integration (integration's version) and pushing integration. `mozart remote check` now warns when `main` has commits that integration lacks.
3. **Small:** the burndown said "No forecast yet: nothing finished" for a finished sprint (fixed); the CI log in the note is the whole failed step (about 100 lines of passing tests before the failure), where the failing lines would do.

## Not tested here

- `require_human_pr_review` on GitHub (tested against the fake forge only), issue mirroring on GitHub, and GitLab and Gitea on any real host.
- A story PR that conflicts on the remote, and a crash during CI polling (both covered by the fake-forge tests).

## Changes for Phase 4

- Trim CI logs to the failing tests and the error, with the step name, before they go into a note.
- Count a run cancelled by a pause separately from failures in the first-pass rate.
- Close a cancelled story's PR on the forge (today it stays open).
- `mozart init --provider` on a project with an integration branch should commit its changes there, or merge `main` into it.
