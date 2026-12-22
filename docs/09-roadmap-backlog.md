# 09 - Roadmap and Backlog

Phases are ordered so that each one is usable on its own and de-risks the next. Sizes are rough (S ≈ days, M ≈ 1-2 weeks, L ≈ 2-4 weeks of focused work, possibly done by Mozart itself from Phase 2 on).

## Phase 0 - Foundations and spikes (S-M)

Goal: prove the riskiest assumptions before building the system.

- Spike: drive Claude Code and Codex headless in a worktree; capture streaming JSON; parse a result block; measure reliability.
- Spike: two engineers in parallel worktrees on a toy repo, merge in dependency order, provoke and resolve a conflict.
- Spike: PM interview producing `features.md` the human accepts.
- Decide D1-D6 (see 10-decisions-assumptions).
- Repo skeleton, CI, lint, test harness, fake-harness for tests.

Exit: a written spike report with go/no-go and adapter notes. **Done 2026-12-12:** see [spike report](spikes/phase-0-report.md).

## Phase 1 - MVP: one human, local git, one sprint (L)

Goal: idea → plan → parallel execution → merged code, locally, in the terminal.

| Epic | Stories (summary) |
|------|-------------------|
| E1 Ledger | `.mozart/` layout; story/epic/sprint schemas; events.jsonl; SQLite index rebuild; resume after crash |
| E2 Team config | Default team YAML; project override merge; permission profiles; validation |
| E3 Harness adapters | Harden the Phase 0 adapters (Claude Code, agy) and fake harness: live budget stop, per-role command allow-lists, version pinning, usage capture into the ledger |
| E4 Planning flow | `mozart chat pm`; vision/features writing; G1 approval; TM design + ADRs; SM story generation; backlog validation (DAG, size, areas overlap) |
| E5 Scheduler & execution | Waves; concurrency limits; worktree lifecycle; run supervision (timeouts, stalls, budgets); state machine; retries |
| E6 Verification | Tester run; Security run; review loop with max cycles |
| E7 Local git | Integration branch; merge queue; post-merge test; conflict sub-task |
| E8 CLI status | `mozart status`, `mozart board` (terminal), `mozart report` (PM markdown report) |

Exit: Mozart builds a small sample app (e.g. a TODO API + CLI, ~10-15 stories) end to end with ≤ 3 human interventions beyond gates.

**Done 2026-12-13:** a TODO API + CLI (13 stories, 34 points) built from a written brief in 47 minutes, $6.54 notional, 3 interventions (two caused by Mozart gaps fixed during the run). See the [Phase 1 exit report](spikes/phase-1-exit.md); its "Findings to act on in Phase 2" feed the Phase 2 backlog.

## Phase 2 - Visibility (M)

- E9 Dashboard: Needs-you, Board, DAG, Activity, Story detail, Costs.
- E10 PM chat in dashboard; PM answers status questions from ledger.
- E11 Metrics projections (throughput, lead time, first-pass rate, cost per point).
- E12 Notifications (desktop; webhook).

Also in Phase 2: the Phase 1 exit findings (SM triage, permission requests, follow-ups from passing reviews, per-run `TMPDIR`, the SM retro, the critical path) and several sprints (`plan --next`, carry-over, G3 per sprint).

**Done 2026-12-13:** `mozart serve` (dashboard + engine, HTTP API, live stream), the dashboard (Needs you, Board, Plan graph, Activity, Story, Run, Team, Costs with burndown and forecast, Docs, Learnings; no Gantt), PM chat in the dashboard, desktop and webhook notifications. Exit run: sprint 2 of the TODO app (11 stories, 23 points) driven only from the dashboard, in 32 minutes, $3.30 notional, 0 interventions beyond gates, needs-you items shown within 0.4 s. See the [Phase 2 exit report](spikes/phase-2-exit.md); its "Changes for Phase 3" feed the next phase.

## Phase 3 - Cloud git (M)

- E13 Provider abstraction + GitHub (`gh`).
- E14 GitLab (`glab`).
- E15 Gitea/Forgejo (`tea` + API fallback).
- E16 PR/MR body generation, CI polling, optional human PR review gate, merge via CLI.
- E17 Optional issue mirroring.

**Done 2026-12-13:** the provider abstraction and GitHub through `gh` (E13), tested against GitHub; GitLab through `glab` (E14) and Gitea/Forgejo through `tea api` (E15), built from their documentation and tested only against the fake forge; PR bodies from the ledger, CI polling with the failing log sent back to the engineer, the optional human review gate, the merge through the CLI and the promote PR (E16); one-way issue mirroring (E17; later with a milestone per sprint on GitHub, `git.mirror_milestones`; replaced in December 2026 by the GitHub issue tracker, `tracker.provider`). The Phase 2 findings were done first (full design sections for engineers, stale follow-ups closed, parallel reviews, per-sprint metrics). Exit run: sprint 3 of the TODO app on a private GitHub repository, 8 stories through PRs #1–#8 with green CI, a deliberate CI failure fixed on the same PR, the promote PR merged by the human; two Mozart failures found and fixed. See the [Phase 3 exit report](spikes/phase-3-exit.md).

## Phase 4 - Memory and quality (M)

- E18 Learnings pipeline (propose → curate → retrieve); repo map.
- E19 Retrieval index (FTS, then embeddings).
- E20 `mozart-memory` MCP server (read-mostly).
- E21 Retro automation and prompt tuning loop.

**Done 2026-12-13:** learnings tagged by story, epic and areas, scrubbed and checked for near-duplicates, retired by the retro when stale; a repo map from git objects (E18); FTS5 retrieval over the whole ledger, with a "From the project's memory" section in engineer and backlog prompts, `mozart search` and a search box in the dashboard's Memory page; embeddings deferred (E19, D7); the `mozart-memory` MCP server for Claude Code runs (E20); prompt notes proposed by the retro, approved by the human, appended to the role's system prompt for this project (E21). The Phase 3 findings were done first (focused CI logs, cancelled stories' PRs closed, `init` merging into integration). Exit run: sprint 4 of the TODO app on GitHub, 5 stories at 100% first pass with one low finding, a prompt note approved; two Mozart failures found and fixed (engineers could not delete files; a squash-merged promote made the next promote PR conflict). See the [Phase 4 exit report](spikes/phase-4-exit.md).

## Phase 5 - Breadth (closed 2026-12-14)

- More harnesses (Codex CLI, Gemini CLI, Aider, OpenCode, ...).
- Optional roles (Architect, Tech Writer, DevOps) and custom roles.
- Mixed-harness A/B experiments and leaderboard per role.
- Stacked-branch parallelism mode.
- Remote/containerized agent execution (Docker/devcontainer per worktree) for stronger isolation.
- Multi-project portfolio view.

**First round done 2026-12-13:** Codex CLI and OpenCode adapters (doc 05); named permission profiles with `extends`, the optional Architect, Tech Writer and DevOps roles, and custom roles, with the SM told who implements and who reviews (doc 03); optional Docker isolation per story-worktree run for Claude Code and Codex (D8, doc 02). Exit run: sprint 5 of the TODO app on GitHub with a mixed team (an engineer on Codex, the tester on OpenCode, the security engineer on agy, a Tech Writer), engineers in containers, 100% first pass; four Mozart failures found and fixed (agents of a mixed team never got work; planning runs would have been isolated; agent runs inherited the caller's Claude Code session; Colima shares only `$HOME`). See the [Phase 5 exit report](spikes/phase-5-exit.md). Since fixed: `commands.run` (how to start the product, proposed by the TM, allowed for every agent) and one sprint-cost rule. Still open: Gemini CLI and Aider, A/B comparisons, stacked branches, the portfolio view.

**Second round built 2026-12-13** (branch `phase-5-round-2`): the leaderboard per role × harness × model, with sample sizes, on the Team page, in `mozart leaderboard` and in the report; A/B `experiments` in `team.yaml`, splitting a role's stories between arms by points (doc 03); stacked branches (`workflow.dependency_policy: after_done`, doc 04), replayed with `rebase --onto` at merge so a squash-merged dependency is fine; the portfolio (`mozart portfolio`, `mozart portfolio serve`, doc 02). Exit run: sprint 6 of the TODO app on GitHub with a Claude Code vs Codex experiment and stacked branches; every criterion met, and three Mozart bugs found and fixed during the run ([report](spikes/phase-5-round-2-exit.md)).

**Phase 5 closed 2026-12-14** with both rounds merged to `main`. Deferred: the Gemini CLI and Aider adapters. Neither was installed, and an adapter is built from the real CLI's transcripts and contract tests; Aider also needs a per-token API key rather than a subscription sign-in. Adding one follows the Codex and OpenCode pattern (doc 05): a `StreamParser`, argument mapping, transcript fixtures and a contract test.

## First sprint proposal (after decisions)

1. Repo skeleton, tooling, CI (S)
2. Ledger schemas + event log (M)
3. Harness adapter interface + fake harness (S)
4. Claude Code adapter spike → production adapter (M) (the spike version was built in Phase 0)
5. agy adapter (M) (a first version was built in Phase 0)
6. Worktree manager (S)
7. Minimal scheduler running two fake stories in parallel (M)

Dependencies: 2 → 7; 3 → 4, 5, 7; 6 → 7. Items 1, 2, 3, 6 can start in parallel.
