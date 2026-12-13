# Phase 1 exit run (2026-12-13)

**Result: the exit criterion is met.** Mozart built the sample app from a written brief: a TODO REST API and CLI client in Node, file-backed, 13 stories. All 13 stories were merged. The integration branch's 123 tests pass, and a manual smoke test of the server and CLI works.

The human was needed **3 times beyond the gates**, which is the limit. Two of those were caused by gaps in Mozart, both fixed during the run (see below). With those fixes the run would have needed 1 intervention.

## Setup

- **Repository:** a scratch repo outside this one, holding a one-page brief (`brief.md`) and a `package.json` with `"test": "node --test"`. Nothing else.
- **Team:** the default (D2).
  - Claude Code runs the PM and TM (opus) and the SM and 3 engineers (sonnet).
  - agy runs the tester and the security engineer.
- **Project config:** the defaults.
  - Budgets: $2 per run, $6 per story, $40 per sprint (notional), 60k output tokens per run.
  - `max_retries` 2, `max_review_cycles` 2.
- **My role:** I played the human, running the commands a user would:

  ```
  mozart init
  mozart chat pm --brief brief.md
  mozart approve features
  mozart plan
  mozart approve sprint
  mozart run
  ```

  At each gate I approved what the agents proposed without edits. For example, I accepted the PM's proposed defaults for every open question in `features.md`.
- **Versions:** Claude Code 2.1.346 (claude.ai login, so cost is notional) and agy 1.5.30.

## Timeline

Times are wall clock.

| Step | Time |
|---|---|
| `init` → features drafted by the PM (brief mode, 1 turn) | 54 s |
| G1 approval → plan ready (TM design + SM backlog, no repair round needed) | 3 m 39 s |
| G3 → sprint done (4 `mozart run` invocations) | 42 m 39 s |
| …of which waiting for the human (me) | about 1 m 45 s |
| **Total, idea to merged sprint** | **47 m 23 s** |

The plan had 13 stories (34 points) in 9 waves. The widest wave had 3 stories, and the dependency graph was mostly a chain: storage → API → client → CLI → README.

## Numbers

These come from `mozart status --json`, after the metrics fix below.

| Metric | Value |
|---|---|
| Stories merged | 13 / 13 (34 / 34 points) |
| Median lead time, ready → done | 21 m |
| First-pass rate | 92% (12 / 13: S-001 failed once, on the write-guard bug) |
| Failed implement attempts | 1 |
| Escalations | 0 |
| Review cycles with changes requested | 0 |
| Merge conflicts | 0 |
| Parallel runs, achieved / widest wave | 3 / 3 |
| Agent runs | 46: 17 implement, 23 review, 3 triage, plus design, backlog and report; the PM chat is not a ledger run |
| Review runs that errored, retried and then passed | 2 (agy tester, `denied_actions: read_file`) |
| Output tokens | Claude Code 145k; agy 519k |
| Cost | **$6.54 notional** for the Claude Code runs (list price; nothing billed). Add $0.32 for the PM chat. agy reports no cost (23 runs). |
| Result | 30 files, +3,107 lines (code, tests, README) |
| Learnings recorded (pending review) | 59 |

The agy reviewers used 3.6× the output tokens of all the Claude Code roles together, and 43 of the 59 agent-minutes. They are the slowest part of the loop: a review took 2–4 minutes, against about 1 minute for an implementation run.

## Interventions beyond the gates

1. **`retry S-001`: Mozart bug.** The engineer added `data/` to `.gitignore`, as its acceptance criteria asked, and the write guard rejected the run. The cause is that Node's `path.matchesGlob` never lets `*` or `**` match dot-files, so the engineer profile's `**` did not cover `.gitignore`.

   Three things then went wrong after the guard fired:
   - The revert of a file the run had already committed was left staged.
   - The engine's "work in progress" commit after the next, blocked attempt committed that revert.
   - The engineer could not tell what had happened, because the failure message named no file.

   The SM's triage run could not answer the engineer's question, so the story waited for the human. After fixing Mozart I retried the story with a note, and the engineer restored `data/` itself.
2. **`answer S-010`: allow-list gap.** The CLI story needed `chmod +x bin/todo.js`, and `chmod` was not on the engineer's allow-list. I added it to the commands every engineer and reviewer run may use, then answered the question.
3. **`answer S-013`: a judgment call.** The README engineer wanted to start the server to check the README's examples, and asked me to run a script it had written to `/tmp`. I told it the README only had to match the code and tests. This is a question the SM could have answered.

The SM's triage answered **0 of 3** blocked stories. Each time it handed the question straight to the human.

## What Mozart got right

- **Recovery.** Three of the four `mozart run` invocations ended with "needs you", and each later run resumed exactly where the previous one stopped, with no manual ledger edits.
- **Reviewer errors.** Two agy review runs failed on a denied file read, and each was retried automatically and passed on the retry.
- **Merge queue.** It merged every story in dependency order, with no conflicts. The `areas` overlap check and serial merging kept parallel stories apart.
- **Mozart runs the tests itself.** The integration branch was green after every merge.
- **Report.** The PM's report caught a real Mozart bug: it noticed that "0 failed attempts / 100% first pass" disagreed with the per-role table, which showed a failed engineer run.

## Fixed during the exit run

These fixes are committed with this report. Each has a regression test.

- **`globMatch`** (`src/harness/profiles.ts`) lets wildcards match dot-files. The write guard now uses it.
- **`revertPaths` commits its revert** when the run had committed the file, so the worktree is left clean.
- **Write-violation failures name the files.** The engineer's next prompt says which file was reverted and why.
- **`mozart retry` resets the story's worktree** to its last commit.
- **`mozart init` commits its `.gitignore` entries** in a repo that already has commits. Before, the integration branch and the worktrees did not ignore `.mozart-result.json` and similar files.
- **`chmod` is allowed** for engineers and reviewers.
- **Metrics count failed attempts, escalations and first-pass from the status history.** `retry` clears `attempts`, so counting from that list undercounted them.

## Findings to act on in Phase 2

1. **SM triage is too timid.** It answered nothing, even a question it could have answered from the brief and design ("verify the README by running the server?"). Its prompt should tell it to decide reversible, low-stakes engineering questions itself, and to send the human only product decisions and permission requests.
2. **Permission requests are a separate kind of block.** Two of the three blocks were "may I run X?". Mozart could check X against a per-project list of extra commands and answer on its own, or at least show the human a one-line `mozart allow <cmd>`.
3. **Pass-with-findings is lost.** The security engineer passed 8 stories while reporting 19 findings, such as hardening suggestions. These reach no one. They should go to the report and become backlog candidates.
4. **The write guard only sees the worktree.** An engineer wrote a script to `/tmp`. For Claude Code this is bounded by its permission mode. Phase 2 should run agents with a per-run `TMPDIR` inside a Mozart-owned scratch directory, so their temporary files are at least visible and cleaned up.
5. **agy cost is invisible.** The agy reviewers did the most work, but the cost total leaves them out. For subscription harnesses, the report should show tokens and time per harness next to the cost (the per-harness table already has them), and the headline should say what the cost excludes.
6. **Too many learnings.** 59 pending learnings from 46 runs is too many to review. Some of them are excellent: L-2 says to bind to `127.0.0.1`, not `localhost`, and L-5 found the write-violation logging bug. The planned Phase 4 curation by the SM retro should be brought forward to Phase 2, as a review step at the end of the sprint.
7. **The plan was mostly a chain** (9 waves for 13 stories), which caps parallelism at 3. That is fine for a small app. For larger ones, the SM prompt should prefer splitting along interfaces so stories can run in parallel (stub the client against the API contract), and the plan view should show the critical path.
8. **`mozart chat pm` prints its cost as plain dollars.** Like the reports, it should label the cost notional when the harness is on a subscription.
