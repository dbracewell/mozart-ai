# Phase 5 exit run: sprint 5 of the TODO app, with a mixed team in containers

**Date:** 2026-12-13.

**Project:** the TODO API and CLI from the earlier exit runs (four sprints, 37 stories, 85 points).

**Team:**

| Role | Harness | Isolation |
|---|---|---|
| PM, TM | Claude Code / opus | host |
| SM | Claude Code / sonnet | host |
| engineer-1, engineer-2 | Claude Code / sonnet | Docker |
| engineer-3 | **Codex CLI** 0.167.2 | Docker |
| Tester | **OpenCode** 2.5.1 with `github-copilot/claude-sonnet-5.5` | host |
| Security engineer | agy | host |
| **Tech Writer** | Claude Code / sonnet, `writer` profile | Docker |

**Mozart:** branch `phase-5`.

**Forge:** the private GitHub repository (`<you>/mozart-exit-run`), `git.provider: github`.

The goal was a sprint using the first round of Phase 5:

- two more harnesses (Codex and OpenCode, doc 05);
- optional and custom roles (doc 03);
- each story-worktree run in its own container (D8, doc 02).

Everything else stayed as in Phase 4:

- one PR per story;
- CI on GitHub Actions;
- a promote PR that only the human merges.

## Setup

1. **Image.** `mozart image build` built `mozart-agent:1`: Node 26, Claude Code 2.1.346, Codex 0.167.2. The Docker engine is Colima, which shares only `$HOME` with containers (below).
2. **Token.** The human ran `claude setup-token` and saved the token in `~/.config/mozart/claude-token`.
   - Mozart reads it through `execution.claude_token_file`.
   - The file was readable by others (mode 644), so it was set to 600.
   - Its value was never printed or logged.
3. **Configuration.** `.mozart/team.yaml` and `.mozart/project.yaml` were set as in the table above. `mozart probe` reported all four harnesses ready, and `docker ready … Claude token found`.
4. **Contract tests.** Before the sprint, every adapter's contract tests passed against the real CLIs, and Claude Code and Codex passed in the image. Each in-container test edits a file, starts a server on loopback and commits.
5. **Steering.** One PM chat turn steered the product: export and import, the U-23 fix, and a user guide for the Tech Writer. The PM wrote F-16 to F-18. Its open choices (file format, what counts as a duplicate) were left at its defaults.
6. **Gates.** G1, `plan --next` and G3 followed. The plan was 5 stories, 12 points, 4 waves.

## Result

| Criterion | Target | Result |
|---|---|---|
| A story implemented on Codex | ≥ 1, merged with green CI | **Met.** S-039 (`todo export`) was implemented by engineer-3 on Codex in a container in 73 s. Codex committed by itself and called `search_memory` once through the memory server. PR #18 had green CI |
| Stories reviewed on OpenCode | ≥ 1 | **Met: all 5.** The tester ran on OpenCode/Copilot for each story, about 20–25 s per review, all pass |
| The Tech Writer implements a story | ≥ 1 | **Met.** The SM routed S-042 (user guide, README) to `tech_writer` unprompted. It was implemented in a container, merged as PR #20, and has the "Tech Writer" tag on the board ([board](phase-5-exit/board-light.png)) |
| Engineer runs in Docker, no write violations | every implement run | **Met.** All 5 implement runs have `isolation: docker` in `run.json` and no violations. Planning, review and retro runs stayed on the host, as designed |
| First-pass rate | ≥ 80% | **Met: 100%.** No failed attempts, no review cycles asking for changes, no merge conflicts |
| Interventions beyond gates | ≤ 2 | **Met: 1.** The developer stopped the engine once (SIGINT) and resumed it to pick up a Mozart fix (below). The human did nothing beyond the gates and the promote merge |
| No secret in any transcript or ledger file | none | **Met.** `grep -F -f <token file>` found nothing in `.mozart/`, the worktrees or `git log --all -p`, and nothing matched `sk-ant-(oat\|api)…` in `.mozart/`. The in-container contract test asserts the same for its transcript. No per-run homes or `mozart-*` containers were left behind |
| Screenshots | team view with four harnesses | [Team, light](phase-5-exit/team-light.png), [team, dark](phase-5-exit/team-dark.png), [board](phase-5-exit/board-light.png) |

Sprint numbers (`mozart report`):

- 5/5 stories, 12/12 points, in 16 minutes.
- Cost: $1.35 for the sprint and $1.39 to plan it, notional (subscription list price). That excludes the Codex and agy runs, which report no cost.
- PRs #16–#20 all had green CI. Promote PR #21 is open and green, for the human to merge.

## Timeline (local time)

| Time | Event |
|---|---|
| 17:21 | PM chat turn: F-16 to F-18 ($0.42) |
| 17:22–17:27 | G1, `plan --next` (TM design update, then the SM), G3 |
| 17:28 | S-038 (engineer-1) and S-041 (engineer-2) start in containers |
| 17:30 | S-041 merged (PR #16). The developer sees engineer-1 will take every story of the chain and stops the engine. Fix, test, commit, resume (below) |
| 17:34 | S-038 merged (PR #17). S-039 goes to **engineer-3 on Codex** |
| 17:38 | S-039 merged (PR #18). S-040 goes to engineer-1 |
| 17:41 | S-040 merged (PR #19). S-042 goes to the **tech writer** |
| 17:43 | S-042 merged (PR #20). Retro: 4 learnings accepted, 8 rejected |
| 17:44 | Promote PR #21 opened |

## Mozart failures found and fixed

1. **Mixed teams: the last agents never got work.**
   - **Problem.** `freeAgent` took the first free agent in team order. In a dependency chain, engineer-1 finished each story before the next was ready, so it would have done all of them, and engineer-3 on Codex none.
   - **Fix.** The engine now gives work to the agent that has gone longest without a run: never-used agents first, then by last start. The last starts are seeded from the ledger, so a resumed engine keeps the order. A resumed session still prefers its own harness.
   - **Tests.** A chain of three stories goes to three engineers; after a restart, the agent that has not worked goes first.
   - **Commits:** `d61290d`, `b6dbe7b`.
2. **Planning runs would have been isolated too.**
   - **Problem.** `execution.harnesses` selects by harness, and the PM, TM and SM are Claude Code. Their container would mount `.mozart` read-only, so they could not write the plan.
   - **Fix.** Isolation now applies only to runs in story worktrees, which is what D8 means: runs in the main repository stay on the host.
   - **Commit:** `7c6c41d`.
3. **Agent runs inherited the caller's Claude Code session.**
   - **Problem.** Running Mozart from inside a Claude Code session passed the session's variables to every Claude Code run, on the host too. These were `CLAUDE_CODE_SESSION_ID`, `CLAUDE_PID`, `CLAUDE_CODE_EXECPATH`, and a messaging socket and its token. In a container the host's `TMPDIR` also went through, and Claude Code failed creating `/var/folders`.
   - **Fix.** `filterEnv` now drops these variables. A container gets the run's own scratch `TMPDIR`, or `/tmp`.
   - **Commit:** `8fd3f15`.
4. **Colima shares only `$HOME`.**
   - **Problem.** Per-run homes were created under the OS temp directory (`/var/folders` on macOS), which the Colima VM does not see. The container got an empty home, and Codex failed with no sign-in.
   - **Fix.** Homes now live under `~/.cache/mozart/homes`, with mode 0700, and are deleted after the run. The opt-in Docker tests take `MOZART_TEST_TMP` (e.g. `.spike-work/tmp`) for the same reason.
   - **Commit:** `5de995f`, as part of M5.

## Observations

- **Codex.** On the host the sandbox keeps `.git` read-only, so Codex agents are told not to commit and Mozart commits for them. In a container Codex runs with `danger-full-access` and commits itself, which is what happened in S-039. Codex reports tokens but no cost: S-039 used 295k input and 3.3k output tokens.
- **OpenCode.** The fastest reviewer on this team (about 20 s per review). Its Copilot cost is a list price ($0.04–0.07 a review), reported as notional.
  - OpenCode keeps its sign-in in a database, so it stays on the host under isolation.
  - It merges the user's own `~/.opencode/opencode.json` (default model, global `AGENTS.md`) under Mozart's per-run config. Mozart overrides only what it needs to.
- **The Tech Writer could not run the product.** It was refused `node bin/todo.js help` and `npm start`, so it wrote the guide's examples from the code and said so (follow-up U-32). The project's allowed commands are its test command plus an explicit list, and nothing lets a role run the app. **Fixed after the run:** `commands.run` says how to start the product. The TM proposes it in `design/commands.yaml`, every agent may run it, and prompts list it with the extra allowed commands.
- **Cost display.** The status line says $1.35 this sprint, but the sprint table says $1.10. The difference is the retro run ($0.24), counted in one and not the other. **Fixed after the run:** both now count every run in the sprint's window.
- **Security findings.** The security engineer filed 8 low findings on the export/import code (U-24–U-31): file permissions, empty file names, non-array API responses, unbounded reads. All passed review as low; the report suggests a hardening round.

## What's left in Phase 5

Gemini CLI and Aider adapters; mixed-harness A/B comparisons per role; stacked-branch parallelism; a multi-project view; Both findings from this run are fixed.
