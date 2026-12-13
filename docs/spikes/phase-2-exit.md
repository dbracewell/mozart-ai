# Phase 2 exit run: sprint 2 of the TODO app, driven from the dashboard

**Date:** 2026-12-13. **Project:** the TODO API + CLI built in the [Phase 1 exit run](phase-1-exit.md) (sprint 1: 13 stories, 34 points). **Team:** the default team (PM and TM on Claude Code/opus, SM and three engineers on Claude Code/sonnet, tester and security engineer on agy). **Mozart:** branch `phase-2`.

The goal was to take the project through a second sprint using only `mozart serve` and its dashboard: ask the PM for new features in the PM chat, approve them, plan the next sprint, approve it, watch it run, and write the report. A headless Chrome, driven over the DevTools protocol, stood in for the human. Every human action was a click or a typed message in the page, and a watcher in the same page logged when the "Needs you" count changed.

## Result

| Criterion | Target | Result |
|---|---|---|
| Sprint 2 merged and green | all stories merged, tests pass | **Met.** 11/11 stories (23 points) merged into `mozart/integration`; 222/222 tests pass |
| Every human action in the dashboard | no CLI after `serve` | **Met for the human's actions**: 2 PM chat messages, approve G1, plan (twice), approve G3, write the report. The developer restarted `serve` four times to load fixes to Mozart (below) |
| Needs-you items visible quickly | ≤ 5 s after their event | **Met:** G1 appeared in the page 0.33 s after `features.changed`, G3 0.35 s after `plan.ready`. No item came up during the sprint itself, so story questions were not measured here (they are covered by the serve tests) |
| Interventions beyond gates | ≤ 2 | **Met: 0.** No question, permission request, retry or escalation in sprint 2 |
| Screenshots | each view | In [`phase-2-exit/`](phase-2-exit/) (below) |

One Mozart bug stopped the first planning attempt (the Scrum Master's writes were refused); it was fixed and planning was clicked again. It is counted below as a Mozart failure, not a human intervention.

## Timeline

| Time (UTC) | What happened | Who |
|---|---|---|
| 14:58:59 | PM chat: "For the next sprint I want tags on todos, an optional due date, and filtering by tag and due date…" | human |
| 15:00:00 | PM adds F-8 Tags, F-9 Due date, F-10 Filters, updates the vision and brief, proposes answers to 4 open questions. G1 shows in Needs you 0.33 s later | PM ($0.47) |
| 15:00:08 | PM chat: "Your proposals are fine… record them as decided." | human |
| 15:00:33 | PM records the decisions as acceptance criteria | PM ($0.65) |
| 15:00:39 | Approve features (G1), then "Plan the next sprint" | human |
| 15:03:37 | TM updates the design: epics E-5 to E-8, ADR-0005 to ADR-0007 | TM ($0.97) |
| 15:04:50 | SM drafts S-014 to S-022, but all nine writes are refused; the run ends `blocked`. The dashboard said "Nothing needs you" | SM ($0.76) |
| | Fix 1 (planner rules) and fix 2 (failed plan in Needs you), `serve` restarted | developer |
| 15:11:15 | "Plan the next sprint" again; the design is already updated, so only the SM runs | human |
| 15:12:43 | 11 stories, 23 points, 6 waves, critical path S-015 → S-017 → S-022 → S-023 → S-024 (12 points). G3 shows 0.35 s later | SM ($0.39) |
| 15:13:00 | Approve sprint (G3) | human |
| 15:13–15:44 | 11 implement runs, 15 review runs, 11 merges; 3 engineers in parallel in wave 1 | team |
| 15:44:58 | Retro: 28 learnings accepted, 70 rejected or merged, `sprint-02-retro.md`. Sprint done | SM ($0.35) |
| | Fix 3 ("Write the PM report" button), `serve` restarted | developer |
| 15:47 | "Write the PM report" | human, PM ($0.20) |

## Numbers

| | Sprint 1 (Phase 1, CLI) | Sprint 2 (Phase 2, dashboard) |
|---|---|---|
| Stories / points | 13 / 34 | 11 / 23 |
| Sprint wall time | 43 min | 32 min |
| First-pass rate | 92% (12 / 13) | 100% (11 / 11) |
| Review cycles with changes requested | 0 | 0 |
| Review runs that errored and were retried | 2 | 0 |
| Merge conflicts | 0 | 0 |
| Interventions beyond gates | 3 | 0 |
| Sprint cost (Claude Code, notional) | $5.35 | $3.30 ($0.14 per point) |
| Planning cost (PM, TM, SM) | — (from a brief) | $3.24, including the refused SM run ($0.76) |
| agy runs (no cost reported) | 23 | 15 |
| Median lead time, ready → done | 21 min | 14 min |

The project total is $13.63 notional over 79 runs. agy's 38 review runs report no cost: they took 76 minutes of agent time against 34 for all Claude Code runs. As in Phase 1, reviews are the slowest part of a story.

## What the dashboard showed and what it missed

**Worked as intended:**
- **PM chat.** The PM answered from Mozart's facts, edited `features.md` with new ids, listed the files it changed (with links), and said G1 had to be approved again; the page showed the "features changed since you approved them" notice. Each reply links to its recorded run and cost. ([screenshot](phase-2-exit/03-chat-reply.png))
- **Needs you.** Both gates appeared within a second, with links to review the features or the plan before approving. ([G3](phase-2-exit/05-needs-g3.png))
- **Plan graph.** Waves as columns, the critical path highlighted and named in the summary line. ([plan](phase-2-exit/06-plan-graph.png))
- **Board, Activity, Costs.** Live during the run. The burndown's forecast (10:02 local after the first stories) was close to the actual finish. ([board](phase-2-exit/07-board-start.png), [activity](phase-2-exit/08-activity.png), [costs](phase-2-exit/13-costs-done.png))
- **Docs** listed the new ADRs, the retro and the PM report as they were written.

**Missed, fixed during the run** (each fix has tests):
1. **A failed plan was invisible.** The SM run ended `blocked` and the page said "Nothing needs you": the engine loop that runs after planning replaced the failure message. A failed plan is now a Needs-you item ("Plan again", a link to what the agent said) until the next attempt.
2. **Reviewers looked idle.** Only implement runs set a story's `active`, so the Team view showed the tester and the security engineer as idle while they reviewed. Current work now comes from every unfinished run. ([team](phase-2-exit/09-team.png))
3. **Activity was noisy.** Agent messages ended with their whole result JSON block and showed raw Markdown, and tool lines carried absolute worktree paths. agy's tool calls showed no arguments (`run_command`, not `run_command: npm test`). All four are fixed.
4. **The way on after the sprint was CLI text** (`mozart report`). The Next card now offers "Write the PM report" and "Change the features". ([screenshot](phase-2-exit/15-needs-report.png))
5. Team cards changed shape when an agent's name was long. The role now sits on the harness line.

**Not fixed (for Phase 3):**
- The "next step" text still names CLI commands next to the dashboard's buttons.
- `interventions` and the "3 interventions" in the report are project totals. The retro had to explain that sprint 2 had none. Per-sprint counts would say so directly.
- The sprint cost leaves out planning ($3.24 here), and the "most expensive stories" table spans all sprints without saying so.
- In the plan graph, an edge can pass behind a card of the same wave (S-015 → S-017 behind S-020). Wave 6 needs a horizontal scroll at 1440 px.
- `parallelism.achieved` (4) can exceed `possible` (3), because reviews run beside implementation. The metric should count engineers only, or name what it counts.

## The Mozart bug: relative permission rules

Claude Code resolves a relative allow rule like `Edit(.mozart/backlog/**)` against the session's **current** directory, and that moves when the agent runs `cd` in Bash. The SM started with `cd .mozart; cat …` (allowed as read-only), and from then on every story write fell outside the rule. Phase 1 never hit this because no planner happened to `cd` first. I reproduced it in a scratch repo: the same write succeeds without the `cd`, is refused after it, and succeeds again with an absolute rule. Planner rules are now `Edit(//<cwd>/<glob>)`. The CLI also warned that `Write(...)` rules are never matched (`Edit(...)` rules cover every file tool), so those are dropped. See doc 05, "Phase 2 notes".

## What the agents reported (retro and PM report)

- **Truncated design excerpts.** S-016, S-017 and S-020 said the design section in their task was cut off by the context broker's caps, and S-017 derived its error cases from code instead of architecture §8.3/§8.8 (follow-up U-10).
- **Noisy follow-ups.** Six of the 14 open follow-ups (U-1 to U-4, U-9, U-12) asked for wiring that a later story in the same sprint delivered. Engineers don't know what later stories cover.
- **Seven low-severity security findings** (U-5 to U-8, U-11, U-13, U-14) passed review as notes. The retro and the PM both propose one small hardening story.
- **Shell friction.** Engineers had Bash heredocs containing code refused by Claude Code's checks and switched to Write/Edit. agy security reviews could not open loopback sockets in the sandbox (EPERM on 127.0.0.1), so they could not run the API tests.
- **Six waves for 23 points.** Fine-grained stories along files kept the critical path at 12 points, but each wave pays a review cycle. The retro suggests merging small stories that change the same files in sequence.

## Changes for Phase 3

1. **Context broker:** pass the design sections a story cites in full (or the file and section to read), not a capped excerpt.
2. **Follow-ups:** tell engineers which later stories in the sprint cover what they leave out; drop or auto-close follow-ups a merged story addresses (ask the SM at planning).
3. **Metrics:** interventions, cost and parallelism per sprint, with planning cost shown beside the sprint cost.
4. **Dashboard:** next-step text written for the dashboard (no CLI commands); edge routing in the graph that avoids cards.
5. **Reviews:** they remain the slowest step (agy: 76 min of agent time for 38 runs). Consider two testers, or reviews on Claude Code for small stories, and allow loopback sockets for security reviews.
6. **Planner prompts:** tell planners to read files with Read/Glob/Grep and not to `cd`. The absolute rules make it harmless now, but the refused compound commands still cost turns.
