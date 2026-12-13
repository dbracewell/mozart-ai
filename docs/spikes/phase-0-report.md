# Phase 0 spike report

Date: 2026-12-12. Machine: macOS, Node 26.14, git 2.56. Harnesses: Claude Code 2.1.346 (`claude-sonnet-5-5`), Antigravity CLI `agy` 1.5.30 (its default model).

**Verdict: go for Phase 1.** Both harnesses can be driven headless, through their CLIs, reliably enough to build on. Parallel worktrees and merges in dependency order work with real agents, including resolving a conflict. The open risks are specific, and each has a mitigation (see "What Phase 1 should change").

## What was built

| Piece | Where |
|-------|-------|
| Repo skeleton: TypeScript run by Node type stripping, vitest, eslint, prettier, GitHub Actions CI (ubuntu + macOS) | `package.json`, `.github/workflows/ci.yml` |
| Harness adapter contract and process supervision (filtered env, process-group kill, hard timeout, stall timeout, budget stop, cancel, transcript) | `src/harness/types.ts`, `src/harness/process.ts` |
| Claude Code and agy adapters, with parsers tested against recorded transcripts | `src/harness/claude-code.ts`, `src/harness/agy.ts`, `test/fixtures/transcripts/` |
| Fake harness for deterministic tests | `bin/mozart-fake-harness.ts`, `src/harness/fake.ts` |
| Result-block schema, extraction and a single repair turn | `src/result/`, `src/harness/run.ts` |
| Permission profiles and a post-run worktree diff check | `src/harness/profiles.ts` |
| Worktrees, merge queue, conflict-resolution worktree, waves and `areas` risk analysis | `src/git/`, `src/scheduler/waves.ts` |
| `mozart probe`, `mozart run`, `mozart chat pm` | `src/cli/mozart.ts`, `src/chat/pm-chat.ts`, `prompts/` |
| Spikes | `spikes/harness-reliability.ts`, `spikes/parallel-merge.ts` |

Tests: 53 unit and integration tests, all on the fake harness with no model calls, plus 6 opt-in contract tests against the real CLIs. All pass.

## Spike 1: headless harness reliability

Each run implemented one story in a fresh toy Node repo: a `slugify` helper with `node:test` tests, five acceptance criteria. Mozart then re-ran the test suite itself rather than trusting the agent's report. The repair check left the result contract out of the prompt, so the first turn had no result block and Mozart had to recover it by resuming the session.

| | Claude Code | agy |
|---|---|---|
| Runs completed | 5/5 | 5/5 |
| Valid result block on first turn | 5/5 | 5/5 |
| Status `done` and Mozart's own test run passed | 5/5 | 5/5 |
| Agent claimed done but the tests failed | 0 | 0 |
| Median duration | 7.0 s | 51.4 s |
| Average output tokens | 804 | 5,009 (includes thinking) |
| Average cost (notional, list price) | $0.091 | not reported (subscription quota) |
| Repair turn (resume with the contract) | recovered | recovered |
| Session resume keeps the id | yes | yes |

The **first version of the repair prompt failed**. It said "the required fields" without listing them, so an agent that had never seen the contract produced an invalid block. The repair prompt now repeats the whole contract, and both harnesses recover.

## Spike 2: parallel worktrees, merge order, conflict

The toy repo had three stories:
- S-1 makes `greet` shout.
- S-2 adds a custom greeting word.
- S-3, which depends on both, adds `farewell` in the same style.

S-1 and S-2 change the same line on purpose. The `areas` analysis flagged that pair before any run started. The spike accepted the risk so it could test conflict handling.

| | Claude Code engineers | agy engineers |
|---|---|---|
| Wave 1 (S-1 ∥ S-2), wall time vs. sequential | 6.2 s vs 11.8 s | 35.7 s vs 67.6 s |
| S-1 merge | merged | merged |
| S-2 merge | conflict in `src/greet.js` and `test/greet.test.js` | same |
| Resolution run in a fresh worktree | 12.0 s, both intents kept | 23.1 s, both intents kept |
| S-3 built on integration and merged | yes | yes |
| Final tests on integration | pass | pass |
| `greet("Ada")`, `greet("Ada","Hi")` after merge | `HELLO, ADA!`, `HI, ADA!` | same |
| Commits missing the `S-n:` prefix | 0 | 0 |
| Total time / cost | 27 s / $0.35 | 95 s / quota |

Resulting history on `mozart/integration`, identical in shape for both harnesses:

```
* S-3: add farewell
*   S-2: resolve conflicts with integration
|\
| * S-1: shout the greeting
* | S-2: add custom greeting word to greet
|/
* initial
```

Two design points the spike confirmed:
- Resolve conflicts by **merging** integration into the story branch in a fresh worktree, not by rebasing. The merge queue then skips its rebase when the branch already contains integration, so it doesn't replay the conflict.
- A bug was found and fixed during the spike. The check for leftover conflict markers passed its arguments to `git grep` in the wrong order, and an error was being read as "no markers". It now treats every exit other than 1 (no match) as an error, so an unresolved file can't be committed.

## Spike 3: PM interview

`mozart chat pm` is built and tested with a scripted human on the fake harness. The tests cover a multi-turn interview, `/done`, `/quit`, a missing result block and writes outside `.mozart/product/`. **The real interview is still pending.** It needs you at the keyboard:

```sh
mkdir -p /tmp/todo && cd /tmp/todo && git init -q
node ~/prj/mozart/src/cli/mozart.ts chat pm               # or --harness agy
```

The go/no-go for this spike is your judgement: would you accept the `features.md` it writes?

## Harness findings that shape Phase 1

| # | Finding | Consequence |
|---|---------|-------------|
| H1 | Claude Code's `--max-budget-usd` is checked only between turns: a $0.001 cap still spent $0.06. It reports cost only in the final `result` record. | Mozart can't stop a Claude run on cost while it is running. Phase 1 should estimate cost from per-message token usage (with list prices) and stop on that. Keep the CLI flag as a backstop. |
| H2 | Claude Code enforces `--allowedTools` path rules in print mode. The planner's write to `src/app.ts` was denied 4/4 times and listed in `permission_denials`. | The planner profile is enforced by the harness itself. Keep the diff check anyway. |
| H3 | agy can't restrict writes by path: a planner wrote `src/app.ts` 3/3 times when asked. | The diff check is mandatory for agy. Phase 1 must also *revert or reject* a run that breaks it, not just warn. |
| H4 | agy `--mode accept-edits` refuses every shell command. The refusal ends the turn with an empty response, while the run still reports `SUCCESS` (it is listed in `denied_actions`). | Roles without shell get a "no shell" note in their prompt; with it, the planner passed 3/3 after first failing. Roles that need shell use `--mode auto --sandbox`. Mozart should treat `denied_actions` together with an empty response as a failure. |
| H5 | agy is about 7× slower and uses about 6× the output tokens on the same story, but its quality on this task matched Claude Code. agy reports no cost. | Mixing harnesses works. Scheduling should expect agy runs to be long, and budgets for agy must count tokens and time rather than dollars. |
| H6 | agy takes the prompt as an argument (no stdin in text mode), so prompt size is bounded by `ARG_MAX`, about 1 MiB on macOS. | Fine for Phase 1. If context packages grow, switch agy to `--input-format stream-json`. |
| H7 | Claude Code loads `CLAUDE.md` from parent directories. | Story worktrees inherit the project's `CLAUDE.md`, which is the intended convention-sharing path (doc 05, item 7). The spikes put their toy repos outside this repo for that reason. |
| H8 | Claude Code on claude.ai login reports `total_cost_usd` at list price (`costBasis: "list"`), even on a subscription. | Show this cost as "notional" in reports when the auth method is a subscription. |

## Decisions

D1–D6 are recorded as decided in [doc 10](../10-decisions-assumptions.md). The one change from the original recommendations is D2: **Claude Code + agy** in Phase 1, with Codex CLI moving to Phase 5.

## What Phase 1 should change (in addition to the doc 09 plan)

1. Add a live cost estimate for Claude Code (H1), and budgets in tokens and time for harnesses that don't report cost (H5).
2. Turn write violations from warnings into run rejection, with the worktree reset (H3).
3. Treat agy's `denied_actions` plus an empty response as a failed run with a clear reason (H4).
4. Replace the coarse `Bash` allowance for engineers with per-project command allow-lists built from `test_command` and the build commands in `project.yaml`.
5. Keep recording fixtures: re-capture transcripts whenever a pinned CLI version changes, and run `npm run test:contract` before raising the pinned version.

## Cost of Phase 0

Nothing was billed: both harnesses ran on subscription logins (claude.ai and agy), so the runs used plan quota. Claude Code reported a notional list-price cost of about $2.40 across about 25 real runs (transcript captures, contract tests, both spikes); that is what the same runs would have cost on the API (H8). Dollar figures elsewhere in this report are on the same notional basis.

Raw results and transcripts are in `.spike-work/results/` (gitignored). Rerun with `npm run spike:harness` and `npm run spike:merge -- --harness agy`.
