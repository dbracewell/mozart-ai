# Phase 5 round 2 exit run: sprint 6 of the TODO app, with an A/B experiment and stacked branches

**Date:** 2026-12-13.

**Project:** the TODO API and CLI from the earlier exit runs (five sprints, 42 stories, 97 points).

**Team:** as in round 1 ([Phase 5 exit report](phase-5-exit.md)):

- engineer-1 and engineer-2 on Claude Code / sonnet, engineer-3 on Codex, all in Docker;
- the Tester on OpenCode;
- the Security engineer on agy;
- a Tech Writer.

**Mozart:** branch `phase-5-round-2`.

**Forge:** the private GitHub repository (`<you>/mozart-exit-run`), squash merges.

The sprint used the second round of Phase 5:

- **an A/B experiment** between Claude Code and Codex engineers (doc 03):

  ```yaml
  experiments:
    - { id: claude-vs-codex, role: engineer, arms: [claude-code/sonnet, codex] }
  ```

- **stacked branches**, `workflow.dependency_policy: after_done` (doc 04);
- **the leaderboard and the portfolio**, read while and after it ran.

## The sprint

1. **Steering.** The PM chat was steered toward two things:
   - a hardening round for the export/import review's follow-ups;
   - todo statistics built in layers (a pure module, then `GET /stats`, then `todo stats`), so that stories depend on each other in chains.

   The PM wrote F-19 and F-20, the TM updated the design, and the SM planned six stories (15 points) in four waves:

   | Story | Points | Depends on | Implemented by |
   |---|---|---|---|
   | S-043 hardening: import parsing, owner-only temp files | 3 | | engineer-2 (Claude Code) |
   | S-044 hardening: unsafe files, non-array responses | 3 | S-043 | engineer-3 (Codex) |
   | S-045 `computeStats` module | 2 | | engineer-3 (Codex) |
   | S-046 `GET /stats` | 2 | S-045 | engineer-1 (Claude Code) |
   | S-047 `todo stats` | 3 | S-044, S-046 | engineer-2 (Claude Code) |
   | S-048 docs | 2 | S-047 | tech-writer |

2. **Result.** All six merged through PRs #22–#27 with green CI, in 18 minutes. Promote PR #28 is open for the human. The sprint cost $1.84 at list price for the Claude Code runs; Codex, OpenCode and agy report no cost.

## Criteria

| Criterion | Met? | Evidence |
|---|---|---|
| A stacked story merges through its PR after its dependency was squash-merged, with green CI | **Yes** | Four stories stacked. S-044 started on S-043's branch 38 s after S-043 went to review, and S-046 on S-045's. After each base's squash merge, `rebase --onto` replayed only the story's own commits (`story.unstacked ok: true` every time). PRs #24 and #25 passed CI, and each story is one commit on integration. |
| The experiment assigns stories to both arms, balanced by points within one story | **Yes** | Claude Code got S-043, S-046 and S-047 (8 points); Codex got S-045 and S-044 (5 points). Each pick went to the arm with fewer points, with ties going to the first listed. |
| The leaderboard shows both arms | **Yes** | `mozart leaderboard --role engineer` and the Team page show both arms, each with its sample size and marked too few to compare. |
| The portfolio shows the project while it runs | **Yes** | `mozart portfolio` listed `mozart-exit-run` as served, with its dashboard address, and showed the promote PR as needing you. |

**The experiment's numbers, after this sprint:**

| Arm | Stories | Points | First pass | Mean run | Tokens out | Cost |
|---|---|---|---|---|---|---|
| claude-code/sonnet | 3 | 8 | 67% | 15 s | 15,229 | $0.75 (list) |
| codex | 2 | 5 | 100% | 80 s | 6,456 | not reported |

Five stories are far too few to conclude anything, and the leaderboard says so. Claude Code's one miss was S-047, which failed for a Mozart bug (finding 2), not for its engineer's work.

## Findings: three Mozart bugs, all fixed during the run

1. **A usage limit was reported as "failed: success"** (`c6c04a9`).
   - **What happened:** the PM's first turn hit the account's 5-hour limit. Claude Code ended with `is_error: true`, `subtype: "success"` and the reason in `api_error` (`usage_limit_reached`, HTTP 429), so the chat said "The PM run failed: success", and the engine would not have backed off as for a rate limit.
   - **Fix:** the parser now reports `usage_limit_reached, HTTP 429: You've hit your 5-hour limit …`, which the rate-limit check matches. Tested against a fixture made from the real result line.
2. **A story stacked on a branch without one of its merged dependencies** (`98d9dad`).
   - **What happened:** S-047 depends on S-044 and S-046. Once S-046 merged, S-044 was the only unmerged dependency, so S-047 stacked on S-044's branch. That branch was cut before S-046 merged, so the engineer had no `/stats` endpoint and asked to run `git merge mozart/integration` (blocked as a permission request). An integration test had asserted exactly this behaviour.
   - **Fix:** a story now stacks only when every merged dependency's merge commit is in the base branch's history. A stacked story restarted after its base merged (a retry, a fix) is first replayed onto integration. S-047 was retried, replayed onto integration and merged.
3. **Resuming a session failed under Docker isolation** (`a993a09`).
   - **What happened:** each container run gets a fresh home that is deleted afterwards, and Claude Code keeps its sessions there. A follow-up run (a retry note, review findings) resumed the story's session, got "No conversation found", and S-047 used up its three attempts in two seconds. None of sprint 5's runs failed this way.
   - **Fix:** a resumed run that fails this way is run again at once with the full implement prompt, which carries every note. It is recorded as `story.session_lost` and does not count as a failed attempt. It happened twice more in this sprint (S-047's retry, S-048's second run), and both went on normally.

**Not a bug:** the Tech Writer's first run of S-048 edited `test/readme.test.js`, which the `writer` profile may not write. Mozart reverted the file and failed the run, and the second run finished without it.

## Not done

- **Screenshots** of this project's dashboard. The fake-harness demo screenshots in `phase-5-round-2/` show the same views.
- **Promote PR #28** waits for the human, as always.
- **Gemini CLI and Aider** remain open in doc 09.
