# Phase 4 exit run: sprint 4 of the TODO app, with the project's memory

**Date:** 2026-12-13. **Project:** the TODO API and CLI from the [Phase 1](phase-1-exit.md), [Phase 2](phase-2-exit.md) and [Phase 3](phase-3-exit.md) exit runs (three sprints, 32 stories, 73 points, 125 learnings). **Team:** the default team (PM and TM on Claude Code/opus, SM and three engineers on Claude Code/sonnet, tester and security engineer on agy). **Mozart:** branch `phase-4`. **Forge:** the same private GitHub repository (`<you>/mozart-exit-run`), `git.provider: github`.

The goal was a sprint in which agents work from the project's memory (doc 08, E18–E21): engineer prompts carry what earlier stories learned and what reviewers found, Claude Code runs can query the memory through the `mozart-memory` MCP server, and the retro's prompt notes reach the roles' prompts once the human approves them. Everything else stayed as in Phase 3: one PR per story, CI on GitHub Actions, a promote PR that only the human merges.

## Setup

1. The ledger from Phase 3 as it was. On first use, the new index added the `docs` table (learnings, findings, stories, decisions, design sections, features, follow-ups, retro changes and the repo map's files).
2. `mozart retro --sprint sprint-03` re-ran sprint 3's retro with the new contract (prompt notes, retiring learnings). It retired two duplicate learnings and proposed **no** prompt notes: both sprint-3 problems, the budget-stop bug and the deliberate CI canary, were one-offs, which is right. It called `get_story` once through the MCP server.
3. `mozart serve` on the new code. As before, the human's actions went through the dashboard's API (chat, approve, plan, allow, prompt notes, "I've merged it"), driven over HTTP with the serve token. Screenshots came from a headless Chrome.

## Result

| Criterion | Target | Result |
|---|---|---|
| Engineer prompts have a memory section with relevant items | every implement run | **Met.** All 5 fresh implement prompts had "From the project's memory" (3.4–3.8k characters: 6 learnings, 4 review findings, 3 similar stories) and the repo map; the ids are in each run's `context.json`. The resumed S-036 run has only the resume message, as designed |
| At least one Claude Code run calls a `mozart-memory` tool | ≥ 1 | **Met, narrowly.** The two retros made four `get_story` calls (`runs/R-*/mcp.jsonl`). No engineer called a tool: the memory section already gave them what they looked for. Reviewers run on agy, which gets no MCP server (D7) |
| Approved prompt notes reach the next system prompt | shown | **Met.** The sprint-4 retro proposed P-1 for the Scrum Master ("when a story deletes or renames tracked files, say so and name the command"); approved in the Memory page, it is in `mozart prompt show scrum_master` ([note](phase-4-exit/02-prompt-note.png)) |
| No review finding repeats an accepted learning or an earlier finding | none | **Not met (one low).** The only finding, U-23 (`matchesSearch` does not fail closed on a non-string `q` from a direct caller), repeats the pattern of S-018's finding on `matchesDue`, which S-030 fixed. That finding was in S-033's engineer prompt (`S-018/security_engineer/0.2` in its `context.json`); the engineer had it and still did not apply it to the new function |
| First-pass rate | ≥ sprint 3's (88%) | **Met: 100%.** No failed attempts, no review cycle asking for changes, no merge conflicts |
| Interventions beyond gates | ≤ 2 | **Met: 2.** The developer raised `budget.per_run_usd` from $2 to $3 after the PM's run hit it, and the human allowed `git rm` for S-036. The second was a Mozart gap (below) |
| Screenshots | the new views | In [`phase-4-exit/`](phase-4-exit/) |

## Timeline (local time)

| Time | Event |
|---|---|
| 13:15 | `mozart retro --sprint sprint-03`: 2 learnings retired, no prompt notes (26 s) |
| 13:16–13:17 | PM chat: search, a hardening round for the low follow-ups, remove the canary. The PM wrote F-13 to F-15 and was then stopped by the $2 run budget at $2.37 |
| 13:24 | `per_run_usd` raised to 3, `serve` restarted; the second chat turn (answers to the PM's three questions) cost $2.80 |
| 13:25–13:28 | G1 approved, `plan --next` (TM design update, then the SM: 5 stories, 12 points, 3 waves; it closed U-18 and U-21 with reasons), G3 approved |
| 13:28 | Three implement runs at once. S-036 stops in 9 s: it needs `git rm` to delete two files |
| 13:29 | The human allows the command in Needs you; the engineer's session resumes and finishes |
| 13:31–13:42 | PRs #10–#14: CI green, merged, each about 39 s from open to merge |
| 13:42 | Retro: 5 learnings accepted, 5 rejected, 3 retired; prompt note P-1 proposed. Promote PR #15 opened |
| 13:43 | P-1 approved |
| 13:44 | PR #15 is `CONFLICTING` (below). Fixed in Mozart, applied: PR #15 mergeable, CI green |
| 13:47 | The human merges PR #15 on GitHub, then "I've merged it" |

## Numbers

| | Sprint 4 | Sprint 3 |
|---|---|---|
| Stories, points | 5, 12 | 8, 16 |
| Wall time (G3 to done) | 14m 14s | 28m 38s |
| First-pass rate | 100% | 88% |
| Review cycles with changes requested | 0 | 1 |
| Follow-ups filed from reviews | 1 (low) | 8 |
| Build cost (Claude Code, notional) | $1.36 ($0.11 per point) | about $3.30 ($0.21) |
| Planning cost | $6.45: PM $5.17 (two turns), TM $1.00, SM $0.29 | $4.33 |
| Retro | $0.22 | – |

The build got cheaper and cleaner; planning did not. Two PM turns on Opus cost $5.17, more than three times the build. The PM reads all of `features.md` (470 lines after four sprints) and the brief on every turn, and the chat resumes the session, so each turn pays again for the context it has already read. This is the main cost finding for later phases.

## What worked

- **Memory in the prompt.** Every engineer got the learnings, review findings and similar stories for its areas, with the repo map's entries for its files. S-035, which fixed five low findings at once, had the two learnings about reading bodies with event listeners (L-18, L-118) and the S-004 and S-031 findings on the same lines; its fix passed review first time. The search box in the Memory page shows the same results for the human ([search](phase-4-exit/01-memory-search.png)).
- **The retro as a curator.** It merged near-duplicates ("like L-n"), retired three learnings made stale by this sprint (the canary is gone; two were replaced by better ones), and rejected learnings that only restated the code or the ADRs. Across the two retros, 5 learnings were accepted and 5 retired, so the accepted set stayed at 41 while the pending queue emptied: the memory grew in quality, not in size.
- **The prompt-notes loop.** The retro traced the sprint's only stop to its cause, a story that deletes files without saying so, and proposed a note for the role that writes stories rather than for the engineer. It also recommended allowing `git rm` and `git mv`, which Mozart now does.
- **MCP plumbing.** Per-run `--mcp-config` with `--strict-mcp-config`: the user's own MCP servers stayed out, the server read the ledger without taking its lock, and every call is in `mcp.jsonl`.

## Mozart failures

1. **Engineers could not delete or rename files (fixed, `08efc11`).** The git commands every shell-using role may run were `status`, `diff`, `log`, `show`, `add` and `commit`; a story that only deletes two files stopped to ask for `git rm`. `git rm` and `git mv` are now allowed. The write check now diffs with `--no-renames`, because a detected rename lists only the new path, so moving a file out of a protected path into an allowed one went unseen.
2. **The promote PR conflicted after a squash merge (fixed, `a311992`).** The human squash-merged sprint 3's promote PR, so `main` had a commit that `mozart/integration` never had, and sprint 4 changed lines sprint 3 had added: PR #15 was `CONFLICTING`, with the whole project in its diff (48 files). Phase 3's `.gitignore` conflict was the first sign of the same thing. Before opening a promote PR, Mozart now checks whether `main`'s tree is the tree of a commit integration already has. If so, `main` adds nothing, and Mozart records it as merged with integration's own tree (`git commit-tree`, no worktree) and pushes integration with a lease (event `integration.absorbed_main`). Applied to this repository, PR #15 showed only sprint 4 (17 files) and merged cleanly. A `main` with commits of its own is still left for the human.
3. **The run budget did not fit planning on Opus.** `per_run_usd: 2` was set for implement runs. The PM finished its work and was stopped while writing its reply, so the chat showed a failure for a turn that had succeeded. Raising the budget was the right fix for this project; a planning-run budget separate from the implement one would be better (see below).

## Not tested here

- Learnings proposed through `propose_learning` in a real run (covered by the contract test and a fake-harness test; no agent used it in the sprint).
- A prompt note's effect on a later sprint: P-1 is in the Scrum Master's prompt, but no backlog has been written with it yet.
- Retrieval quality on a much larger project, where FTS alone may not be enough (D7 keeps embeddings for later).

## Changes for later phases

- A budget per run kind (planning, implement, review), and a chat turn that the budget stops after its files are written should still show its reply.
- Cut planning cost: give the PM the features that are still open in full and the finished ones as a summary, and start a fresh session per chat turn when the old one has grown large.
- Make a known pattern harder to miss: put review findings that match the story's areas first in the memory section, under a heading that tells the engineer to check the new code against them (U-23 repeated one that was there).
- Engineers did not use the MCP tools when the prompt already had a memory section. Measure over more sprints before deciding whether the tools earn their place in engineer runs.
