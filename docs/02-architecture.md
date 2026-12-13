# 02 - Architecture

## Design principles

1. **Harnesses do the work, Mozart does the coordination.** Mozart is a scheduler, state machine and context broker. It shells out to harness CLIs.
2. **The ledger is the source of truth.** All project state is plain files under `.mozart/` (YAML/Markdown/JSONL) plus a SQLite index for fast queries. Anything in SQLite can be rebuilt from files.
3. **Isolation by worktree.** Every unit of coding work gets its own git worktree and branch. Agents never share a working directory.
4. **Structured handoffs.** Agents communicate through typed artifacts (story, design, result, review), never through free-form chat with each other.
5. **Event-sourced.** Every state change is an event appended to `events.jsonl`; the dashboard and reports are projections of that log.
6. **Human gates are first-class.** Approval points are explicit states, not afterthoughts.

## Component view

```
                 ┌──────────────────────────────────────────────────────────┐
  Human ───────► │  Interfaces: mozart CLI  |  Web dashboard  |  (chat TUI)  │
                 └───────────────┬──────────────────────────┬───────────────┘
                                 │ commands                 │ events (SSE/WebSocket)
                 ┌───────────────▼──────────────────────────┴───────────────┐
                 │                    Orchestrator core                      │
                 │  ┌────────────┐ ┌─────────────┐ ┌──────────────────────┐  │
                 │  │ Workflow   │ │ Scheduler   │ │ Context broker       │  │
                 │  │ engine     │ │ (DAG, waves,│ │ (assembles prompts:  │  │
                 │  │ (state     │ │ concurrency,│ │ role + story + memory│  │
                 │  │ machines)  │ │ budgets)    │ │ + repo map)          │  │
                 │  └────────────┘ └─────────────┘ └──────────────────────┘  │
                 │  ┌────────────┐ ┌─────────────┐ ┌──────────────────────┐  │
                 │  │ Team       │ │ Policy &    │ │ Reporter             │  │
                 │  │ registry   │ │ gates       │ │ (PM reports, metrics)│  │
                 │  └────────────┘ └─────────────┘ └──────────────────────┘  │
                 └──────┬──────────────────┬───────────────────┬────────────┘
                        │                  │                   │
          ┌─────────────▼─────┐  ┌─────────▼────────┐  ┌───────▼──────────┐
          │ Harness adapters  │  │ Workspace / Git  │  │ Ledger + Memory  │
          │ claude | codex |  │  │ worktrees, merge │  │ .mozart/ files,  │
          │ gemini | aider |  │  │ queue, providers │  │ events.jsonl,    │
          │ opencode | ...    │  │ local|gh|glab|tea│  │ SQLite index     │
          └─────────┬─────────┘  └─────────┬────────┘  └──────────────────┘
                    │ subprocess (CLI)     │ subprocess (git/gh/glab/tea)
                    ▼                      ▼
              Harness processes        Git repo + remote host
```

### Components

| Component | Responsibility |
|-----------|----------------|
| **CLI** (`mozart`) | `init`, `team`, `plan`, `run`, `status`, `report`, `approve`, `chat pm`, `dashboard` |
| **Web dashboard** | Local web app (localhost) showing board, DAG, activity, reports, approvals, PM chat |
| **Workflow engine** | Drives project and story state machines (see 04-workflow) |
| **Scheduler** | Computes ready stories from the DAG, assigns to free agents, enforces concurrency and budget |
| **Context broker** | Builds each agent's prompt package: role instructions, story, linked design/ADRs, relevant memory, prior attempts, repo map |
| **Team registry** | Loads team YAML, resolves role to harness + model + permissions |
| **Policy and gates** | Approval gates, retry limits, budget stops, allowed commands per role |
| **Reporter** | Metrics projections, PM report generation, notifications |
| **Harness adapters** | Uniform interface over each harness CLI (see 05) |
| **Workspace manager** | Worktree lifecycle, branch naming, merge queue, conflict detection |
| **Git providers** | `local`, `github` (gh), `gitlab` (glab), `gitea` (tea) (see 06) |
| **Ledger and memory** | Persisted state, artifacts, event log, search index (see 08) |

## Project layout on disk

```
<repo>/
  .mozart/
    project.yaml            # project config (team ref, provider, policies)
    team.yaml               # optional project-specific team override
    product/
      vision.md
      features.md
      decisions/            # ADRs and product decisions (ADR-0001-*.md)
    design/
      architecture.md
      feature-<id>.md
    backlog/
      epics/E-001.yaml
      stories/S-001.yaml    # one file per story (status, deps, history)
      sprints/sprint-01.yaml
    memory/
      project-brief.md      # always-loaded summary, kept current by PM/TM
      glossary.md
      learnings.jsonl       # facts/lessons agents recorded
    runs/
      R-000123/             # one dir per agent run
        prompt.md
        transcript.jsonl    # raw harness stream
        result.json         # normalized result
    reports/
      2026-12-20-status.md
    events.jsonl            # append-only event log
    index.sqlite            # derived; gitignored
  .worktrees/               # gitignored; one worktree per active story
```

Recommendation: commit `.mozart/` (minus `index.sqlite` and `runs/*/transcript.jsonl` if large) so the plan and history travel with the code. Make this configurable.

## Core data model

```yaml
# Story (backlog/stories/S-014.yaml)
id: S-014
epic: E-003
title: Add password reset endpoint
description: ...
acceptance_criteria:
  - POST /auth/reset sends email with single-use token
  - Token expires after 30 minutes
estimate: 3            # story points
roles: [engineer]       # primary role
needs: [tester, security]   # review gates
depends_on: [S-010, S-012]
areas: [src/auth/, src/email/]   # hint for conflict avoidance
risk: medium
status: ready           # see state machine
assignee: engineer-2
branch: mozart/S-014-password-reset
attempts: []
history: []             # status transitions with timestamps
```

Other entities: `Project`, `Feature`, `Epic`, `Sprint`, `Agent` (an instance of a role), `Run` (one harness invocation), `Review`, `Decision`, `Report`, `Event`.

## Runtime model

- Single long-running **daemon** per project (`mozart run`), or one-shot commands that operate on the ledger. The dashboard connects to the daemon.
- Agent runs are **subprocesses** managed with timeouts, output streaming, cancellation and cost capture.
- Concurrency limit is global (e.g. 4) and per role (e.g. engineers 3, testers 1).
- On restart, the daemon replays `events.jsonl`, marks orphaned runs as `interrupted`, and reschedules.

**Phase 1 implementation.** There is no daemon yet (Phase 2). `mozart run` runs in the foreground: it drives the sprint until it is done, needs the human, or hits the sprint budget, then exits. Every step follows from the story's status in the ledger, so Ctrl-C (which cancels running agents and puts their stories back) or a crash is safe, and running `mozart run` again resumes. A `.mozart/lock` file (pid, taken over when the pid is dead) stops two commands from writing at once. The CLI:

| Command | What it does |
|---|---|
| `mozart init` | `.mozart/` layout, `project.yaml` (test command guessed), gitignore entries, `mozart/integration` |
| `mozart team` | the resolved team, with each harness's probe |
| `mozart chat pm [--brief <file>]` | the PM interview, or a draft from a written brief |
| `mozart approve features\|design\|sprint` | gates G1, G2, G3 |
| `mozart plan [--redo design\|backlog] [--check] [--show]` | TM design, SM backlog, validation with repair rounds, waves, `sprints/sprint-01.yaml` |
| `mozart run` | the sprint loop |
| `mozart answer S-x "…"`, `retry S-x [--note]`, `cancel S-x` | human interventions (counted as `human.intervention` events) |
| `mozart status [--json]`, `board`, `report [--no-agent]` | where things stand; the PM report with computed numbers |
| `mozart learnings [--accept ids\|all] [--reject ids]` | review learnings agents recorded |
| `mozart probe`, `mozart agent` | harness checks and one-shot runs, for debugging |

## Agent contract (all roles)

Every agent run receives a prompt package and must return a **result block** (Mozart asks for JSON in a fenced block or a file `.mozart-result.json` in the worktree):

```json
{
  "status": "done | blocked | failed | needs_input",
  "summary": "what was done",
  "artifacts": ["path/to/file.md"],
  "files_changed": ["src/auth/reset.ts"],
  "tests": {"ran": true, "passed": 42, "failed": 0, "command": "npm test"},
  "questions": ["..."],
  "learnings": ["Email service mock lives in test/helpers/mail.ts"],
  "follow_ups": [{"title": "...", "reason": "..."}]
}
```

Mozart validates this against a schema; if missing or invalid it runs one repair turn, then marks the run failed.

## Security model

- Each role has a harness permission profile (e.g. engineers may edit files and run tests in their worktree; PM may only write under `.mozart/product/`).
- Use harness-native sandboxing where available (Codex sandbox modes, Claude Code permission modes / allowed tools).
- Network access for agents off by default except package registries (configurable).
- Secrets come from the environment of the orchestrator, never written into prompts or ledger; transcripts are scrubbed for known secret patterns.
- Security Engineer role reviews diffs for vulnerabilities, but is a gate, not a guarantee.
