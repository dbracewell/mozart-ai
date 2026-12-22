# 04 - Workflow

## Overview

```
 Human ⇄ PM            PM → TM ⇄ SM              Scheduler → Engineers ∥ ...        Reviews            Merge         PM → Human
┌─────────────┐  ✋  ┌───────────────────┐  ✋  ┌─────────────────────────┐   ┌──────────────┐   ┌──────────┐   ┌──────────┐
│ 1. Discover │ ───► │ 2. Design & Plan  │ ───► │ 3. Execute (parallel)   │──►│ 4. Verify    │──►│ 5. Merge │──►│ 6. Report│
│ vision,     │      │ design, ADRs,     │      │ waves from DAG, one     │   │ test, sec,   │   │ dep order│   │ status,  │
│ features    │      │ epics, stories,   │      │ worktree per story      │   │ code review  │   │ conflicts│   │ demo,    │
└─────────────┘      │ deps, sprint plan │      └─────────────────────────┘   └──────────────┘   └──────────┘   │ retro    │
                     └───────────────────┘                ▲                        │ fail                     └──────────┘
                                                          └────────────────────────┘
✋ = human approval gate (configurable)
```

## Phase 1 - Discover (Human ⇄ PM)

1. `mozart init` creates `.mozart/` and detects an existing codebase (if any). The PM reads README/docs to seed context.
2. `mozart chat pm` (or dashboard chat) starts the interview. The PM uses a checklist: problem, users, core jobs, must/should/could features, constraints (stack, hosting, budget, deadlines), non-goals, success criteria.
3. The PM writes `vision.md` and `features.md` (each feature: id, description, priority, acceptance criteria, open questions).
4. **Gate G1:** human approves the feature set (or edits and re-approves). Event `features.approved`.

## Phase 2 - Design and Plan (TM ⇄ SM)

1. TM reads approved features and the codebase; writes `design/architecture.md` and ADRs for key decisions; splits features into epics.
2. **Optional gate G2:** human approves designs for high-risk features (configurable, default on for greenfield projects).
3. SM (with TM review) writes stories for each epic. Each story must have acceptance criteria, `depends_on`, `areas`, `needs`, estimate.
4. Mozart validates the backlog:
   - DAG is acyclic, references resolve.
   - Each story fits a size limit (e.g. ≤ 5 points); larger ones go back to SM to split.
   - **Conflict analysis:** stories with overlapping `areas` and no dependency between them are flagged; SM either adds an ordering dependency or accepts the risk.
5. Mozart computes **waves** (topological levels) and a sprint plan within capacity.
6. **Gate G3 (light):** human sees the plan and DAG and clicks "start sprint" (can be auto).

**Phase 2 implementation.** The plan names the **critical path** (the longest dependency chain by points), and the SM prompt asks for splits along interfaces (a client written against the API contract) so stories can run in parallel. **Later sprints:** `mozart plan --next` (or "Plan the next sprint" in the dashboard) runs when the features changed since the last plan or follow-ups are open. The TM gets the delta and updates the design; the SM writes only new stories, whose ids continue and which may depend on merged stories. Validation is as before, then `sprint-NN.yaml` takes the ready stories up to `workflow.sprint_points`, and G3 is asked again for that sprint. Stories that had started are protected: if the SM changes one, Mozart restores it.

## Phase 3 - Execute

Scheduler loop:

```
while sprint not done:
  ready = stories where status == ready and all depends_on are merged (or done, per policy)
  for story in priority_order(ready):
     agent = free agent with matching role and capacity
     if none or budget exceeded: break
     create worktree from integration branch (includes merged deps)
     launch run(agent, story)  → status in_progress
  wait for any run event
  on result: transition story (see state machine)
```

- **Dependency policy:** default is "start after dependency merged". With `workflow.dependency_policy: after_done` (Phase 5) a story may start once its one unmerged dependency is implemented with passing tests (`in_review`, `verified` or `merging`), branching from that dependency's branch tip, recorded as `stacked_on`. Its "ahead" check, changed files and review diff are measured against that tip, so reviewers see only its own work. It merges after its dependency: the merge first replays its own commits with `git rebase --onto <integration> <tip>`, which stays right when the dependency was squash-merged through a PR, and a conflict goes to the usual conflict flow. A story with two unmerged dependencies waits (a branch has one base), and so does one whose unmerged dependency's branch was cut before another of its dependencies merged (it would lack that work). A stacked story restarted after its base merged is replayed onto integration first. More parallelism, at the price of building on code a reviewer may still change: if the dependency changes after review, the stacked story is rebased onto what merged and tested again there.
- **Integration branch:** default `mozart/integration` (or `main` directly when configured). Merged work lands here; new worktrees branch from its tip.
- **Questions are triaged (Phase 2).** When an engineer is blocked with questions, the SM answers what is reversible engineering (how to verify, which file, which approach the design allows) and escalates only with `escalate: product | permission | other`, which "Needs you" shows.
- **Permission blocks (Phase 2).** An engineer whose command is denied ends `blocked` with `permission_requests`. The story waits with `escalation: permission`; `mozart allow S-x` (one click in the dashboard) adds the command to `commands.allow`, answers the story and resumes the engineer.
- **Mozart checks, not the agent (Phase 1).** When an engineer reports `done`, Mozart commits any leftovers with the story prefix, requires at least one commit, and runs the project's test command itself. Red tests count as a failed attempt; the next attempt resumes the engineer's session with the failing output.

## Phase 4 - Verify

For a story marked `needs: [tester, security, reviewer]` Mozart spawns those review runs (in parallel where independent) against the story branch.

- Tester: verifies each acceptance criterion, adds tests, runs suite.
- Security: reviews diff, runs scanners.
- Reviewer: reviews code quality.
- Any `fail` → story returns to `changes_requested` with findings attached; the same engineer (with prior context) gets a fix run. After `max_review_cycles` (default 2) → escalate to SM, then human.
- Phase 2: findings from a *passing* review are kept. When the story merges they go to `.mozart/backlog/follow-ups.yaml` (story, role, finding, `open`), appear in `status`, the report and the dashboard, and are candidates for the next sprint's plan.
- Phase 3: a story's reviews run in parallel. The one reviewer that may write (the tester) works in the story's worktree. Reviewers on the read-only `auditor` profile (the security engineer, by default) each get a detached worktree at the story's head (`.worktrees/<id>--<role>`), so the write check sees only their own changes; it is removed after the run, and on recovery. Passing findings that another story in the sprint covers should not become follow-ups: the implement prompt lists the sprint's other stories, and in `plan --next` the SM closes follow-ups that merged work addressed (`follow_ups_closed`, status `done` with the reason).
- Phase 1: reviews of one story run one after another (reviews of different stories run in parallel). Mozart commits the tests a reviewer adds and re-runs the suite before accepting a `pass`. A review run that errors twice escalates the story. After `max_review_cycles` the story goes straight to the human.

## Phase 5 - Merge

- Merge queue processes verified stories in dependency order.
- Local mode: rebase/merge onto integration branch, run the test suite on the result, fast-forward if green.
- Cloud mode: open PR/MR, wait for CI and (optionally) human review, then merge via provider CLI.
  - Phase 3 (`git.provider: github`, also `gitlab`/`gitea` tested on fakes): the story is still rebased and tested locally, then pushed with a lease. Its PR into the remote integration branch is opened or reused, and its body is built from the ledger. CI is polled; a CI failure is a `changes_requested` note with the failing log, and the fix goes to the same PR. An approval on the forge is required with `require_human_pr_review`. The PR is merged through the CLI, and the local integration branch follows the remote's. At sprint end a promote PR (integration → main) is opened for the human to merge. Details in doc 06, "Cloud mode workflow".
- Conflicts: attempt automatic rebase; if it fails, an engineer run resolves conflicts in a fresh worktree.
- After merge: dependents become `ready`; worktree removed.

## Post-sprint tasks

`workflow.post_sprint` in project.yaml lists tasks for an agent to do once every story of a sprint is finished: bring the documentation up to date with what merged, refresh a changelog, tidy the examples. When the sprint's stories are all `done` or `cancelled`, the engine (`src/workflow/post-sprint.ts`) turns each task into a story of the sprint, once (the sprint's `post_sprint` records the ids, and a `sprint.post_sprint` event the warnings):

- `roles: [<role>]`, which must be a role on the team that can implement (its profile extends engineer); a task for a role with no agents, or one that cannot implement, is skipped with a warning. `needs` are its reviews, as in a story.
- The description is the task, followed by the merged stories of the sprint with their summaries and changed files. The story's `post_sprint` field names the sprint. Estimate 1; its points are added to the sprint's.
- Nothing is created when the sprint merged nothing, except for tasks with `always: true`.

The stories then run like any other: a worktree from integration (which holds the whole sprint), the implement run, the reviews, the merge queue (or a PR). A post-sprint story whose agent reports `done` without changing anything goes from `in_progress` straight to `done`, with no review or merge. The retro, the promote PR and `sprint.done` wait until the post-sprint stories are finished; one that escalates holds the sprint open like any other story.

## Phase 6 - Report and Retro

- PM produces a status report at sprint end, at milestones, on request, or on escalation. It covers progress vs. plan, demos/what changed, risks, decisions needed, cost.
- SM runs a retro: what failed, why, what to change (prompts, story size, dependencies). Learnings go to memory.
  - Phase 2: when a sprint is done the engine runs the SM retro (run kind `retro`, `workflow.retro`, default on). The SM accepts, merges or rejects each pending learning with a reason, writes `.mozart/reports/<sprint>-retro.md`, and proposes prompt changes as text only (never applied). The human can still accept or reject learnings (`mozart learnings`, or the dashboard).
  - Phase 4: the retro also sees each pending learning's near-duplicate, the accepted learnings for the sprint's areas with how many prompts they reached, and the prompt notes approved so far next to every sprint's numbers. It retires stale learnings, proposes **prompt notes** (one or two sentences for one role) and retires notes that did not help. Notes wait for the human in the Memory page and Needs you; an approved one is appended to that role's system prompt for this project (see 08). `mozart retro --sprint <id>` runs a retro again.
- The PM proposes the next sprint scope to the human; loop to Phase 2 (or Phase 1 for new features).

## Story state machine

```
draft ──► ready ──► in_progress ──► in_review ──► verified ──► merging ──► merged ──► done
            ▲            │  │             │                       │
            │            │  └► blocked ───┤(SM triage)            └► conflict ─► in_progress
            │            └► failed ──► (retry ≤ N) ──► ready
            │                          (else) ──► escalated ──► (human) ──► ready | cancelled
            └──────────── changes_requested ◄──┘
```

A cancelled story holds up the stories that depend on it. `mozart done <story> [--note]` (`markDone`, also on the dashboard) moves it from `cancelled` to `done`: the human did it elsewhere, or it is not needed. Its summary, which dependents' engineers read, says that Mozart merged no code for it, and it stays out of the first-pass and lead-time numbers and the leaderboard (`doneByHuman`).

A post-sprint task that changes nothing goes from `in_progress` straight to `done`. A merge that fails on the forge or the network goes back to `verified` and is tried again later; a story escalated while merging (other than for failing CI) is retried from `verified`, with its reviews kept (doc 06, "Cloud mode workflow").

## Escalation ladder

1. Agent asks a question in its result → SM answers if it can (from design/memory).
2. SM cannot → TM (technical) or PM (product).
3. PM cannot → human, via dashboard notification and `mozart status`. The story stays `blocked`; other work continues.

Phase 1 implements steps 1 and 3: a blocked story gets one SM triage run (repo root, planner profile) that answers from the design, ADRs and brief, or hands the question to the human (`mozart answer`). Routing to the TM or PM comes later. Escalated stories (retries or review cycles used up, story budget spent, merge conflict not resolved) wait for `mozart retry` or `mozart cancel`.

## Changing the sprint (built: `mozart change`)

A change to the plan goes to the Scrum Master, not the PM: "S-003 should also export CSV", "instead of S-004, do Y", "do U-7 now", "also add a health endpoint". `mozart change "<request>" [--story ids] [--follow-up ids] [--drop ids]`, or the dashboard (Change the sprint on the Plan page, Change this story on a story, Do this sprint on a follow-up; the dashboard names the `S-`/`U-` ids a request mentions). Product changes still go through the PM and G1. `src/workflow/sprint-change.ts`:

1. The SM runs once (run kind `backlog`) with the request, the stories and follow-ups it names, the sprint and the unfinished backlog. It writes each story it changes or adds, whole, to a staging folder (`.mozart/backlog/changes/C-n/`), never to `backlog/stories/`; a story it writes there anyway is moved to the staging folder and the backlog's copy is restored. Amend keeps the id; replace is the old story with `status: cancelled` plus a new one; new ids continue the numbering. A product-scope request comes back as `needs_input` with `escalate: product`, and nothing changes.
2. Validation is the backlog's (`checkBacklog` with the staged files over the backlog), plus: a verified, merging or finished story cannot change, and only a ready story can be cancelled. Repair rounds as for planning.
3. The change is applied to the authoritative stories: the running engine's (`Engine.changeTarget()`) when `mozart serve` runs the sprint, else the ledger's. A ready story takes every field. A started story (in progress, in review, changes requested, blocked, escalated) takes only title, description, acceptance criteria and estimate, plus a `change` note for its engineer; the engine sends it back to `changes_requested` when its implement run or its reviews finish with the note undelivered. New stories, changed stories from outside the sprint, named ones and their unfinished dependencies join the sprint; waves and points are recomputed (going over `sprint_points` is a warning). Follow-ups the change took are `planned`.
4. Events: `sprint.changed` and `human.intervention`. Before the sprint starts the change also writes `plan.ready`, so G3 is asked again; a started sprint keeps running.

While the SM works on a change, the engine does not start the stories it names and does not finish the sprint (`Engine.hold`). `--drop` takes stories that have not started out of the sprint, back to the backlog, with no agent; one that a staying story depends on cannot leave alone.

## Human touchpoints summary

| Moment | Default | Can be |
|--------|---------|--------|
| Approve features (G1) | required | — |
| Approve design (G2) | high-risk only | always / never |
| Start sprint (G3) | required | auto |
| Review PR before merge | off | on (cloud mode) |
| Escalations | as needed | — |
| Sprint review report | each sprint | — |
