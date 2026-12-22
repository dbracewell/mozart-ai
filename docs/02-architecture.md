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
| **CLI** (`mozart`) | `init`, `team`, `plan`, `run`, `serve`, `status`, `report`, `approve`, `chat pm` |
| **Web dashboard** | Local web app (localhost) showing board, DAG, activity, reports, approvals, PM chat |
| **Workflow engine** | Drives project and story state machines (see 04-workflow) |
| **Scheduler** | Computes ready stories from the DAG, assigns to free agents, enforces concurrency and budget |
| **Context broker** | Builds each agent's prompt package: role instructions, story, linked design/ADRs, relevant memory, prior attempts, repo map. A design over its cap is sent as an outline plus the story's sections in full (`src/context/design.ts`: cited `§N.N`, its epic, its areas, testing), with the full file's path |
| **Team registry** | Loads team YAML, resolves role to harness + model + permissions |
| **Policy and gates** | Approval gates, retry limits, budget stops, allowed commands per role |
| **Reporter** | Metrics projections, PM report generation, notifications |
| **Harness adapters** | Uniform interface over each harness CLI (see 05) |
| **Workspace manager** | Worktree lifecycle, branch naming, merge queue, conflict detection |
| **Issue tracker** | `local` (files in `.mozart/backlog/`) or `github` (issues through `gh`, the files a working copy); `src/workflow/tracker.ts`, see 06 |
| **Git providers** | `local`, `github` (gh), `gitlab` (glab), `gitea` (tea) (see 06). Phase 3: `src/git/providers/` (one `exec` with no shell; GitHub tested for real, GitLab and Gitea against the fake forge); the cloud merge in `src/workflow/cloud-merge.ts` |
| **Ledger and memory** | Persisted state, artifacts, event log, search index (see 08). Phase 4: retrieval over the whole ledger (`src/memory/search.ts`, the `docs` FTS5 table in `src/ledger/index.ts`), the repo map (`src/memory/repo-map.ts`), prompt notes (`src/memory/prompt-notes.ts`), and the `mozart-memory` MCP server for Claude Code runs (`src/memory/mcp.ts`, `bin/mozart-memory-mcp.ts`) |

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
      learnings.jsonl       # facts/lessons agents recorded; the retro decides them
      prompt-notes.yaml     # (Phase 4) per-role notes the human approved
    cache/
      repo-map.json         # (Phase 4) derived, gitignored; keyed by the integration head
    runs/
      R-000123/             # one dir per agent run
        prompt.md
        transcript.jsonl    # raw harness stream
        result.json         # normalized result
        context.json        # (Phase 4) memory items and prompt notes this prompt used
        mcp.json, mcp.jsonl # (Phase 4) the run's MCP config and the memory server's call log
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

**Phase 1 implementation.** `mozart run` runs in the foreground: it drives the sprint until it is done, needs the human, or hits the sprint budget, then exits. Every step follows from the story's status in the ledger, so Ctrl-C (which cancels running agents and puts their stories back) or a crash is safe, and running `mozart run` again resumes. A `.mozart/lock` file (pid, taken over when the pid is dead) stops two commands from writing at once. The CLI:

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
| `mozart allow S-x [cmd]` | (Phase 2) add a denied command to `commands.allow`, answer the story and resume it |
| `mozart plan --next` | (Phase 2) the next sprint: the TM updates the design for new features and open follow-ups, the SM adds stories (ids continue), `sprint-NN.yaml` |
| `mozart chat pm --continue` | (Phase 2) with a product, a steering conversation: progress questions answered from Mozart's facts, product changes written to `features.md` (re-arms G1) |
| `mozart serve [--port 4600] [--open] [--read-only]` | (Phase 2) the dashboard and the engine in one process |
| `mozart init --provider github\|gitlab\|gitea` | (Phase 3) merge through a forge: sets `git.provider` and runs the remote check |
| `mozart remote check` | (Phase 3) the forge CLI is installed and signed in, the remote exists; pushes `main` and the integration branch if missing |
| `mozart search <query> [--kind k] [--limit n]` | (Phase 4) search the project's memory: learnings, findings, stories, decisions, design, files |
| `mozart retro [--sprint id]` | (Phase 4) run a finished sprint's retro again |
| `mozart prompt-notes [--approve\|--reject\|--retire ids]` | (Phase 4) the retro's prompt notes; forwarded to `serve` when it runs |
| `mozart prompt show <role>` | (Phase 4) a role's assembled system prompt, with this project's approved notes |
| `mozart leaderboard [--role r] [--json]` | (Phase 5) each role on each harness and model: first pass, time, tokens, cost, with the sample size; and A/B experiments |
| `mozart portfolio [add\|remove <dir>]` | (Phase 5) the projects in `~/.config/mozart/portfolio.yaml` (`init` and `serve` add theirs): sprint, stories, needs-you, cost, dashboard |
| `mozart portfolio serve [--port 4599] [--open]` | (Phase 5) a read-only page over every project, each linking to its own dashboard |

**Phase 2: `mozart serve`.** One long-running process per project serves the dashboard on `127.0.0.1` and runs the engine whenever there is work. When the engine stops (done, needs the human, budget), the loop waits for a wake: a dashboard command, or a change under `.mozart/backlog`. Pause and resume map to `engine.stop()` and the next wake.

- **Lock and forwarding.** `serve` writes `{pid, command: "serve", port, token}` into `.mozart/lock`. While it holds the lock, `approve`, `answer`, `allow`, `retry`, `cancel` and `plan` in a terminal POST to its API instead of failing. `serve --read-only` attaches to a ledger that a `mozart run` in another terminal drives.
- **HTTP API** (`src/server/serve.ts`). `GET /api/state` (gates, sprint, stories, needs-you, metrics, the engine's state: the same projections as the CLI), `/api/stories/S-x` (history, runs, reviews, diff against integration), `/api/runs[/R-x]` (record and activity), `/api/events`, `/api/activity`, `/api/docs/*` (whitelisted, no traversal), `/api/learnings`, `/api/follow-ups`, `/api/prompt-notes`, `/api/search?q=&kind=&limit=`, `/api/chat`. Commands are `POST /api/<command>`: approve, answer, allow, retry, cancel, pause, resume, plan, learnings, prompt-notes, follow-ups, chat, chat-reset. Each records a `human.command` event. They need the per-server token in `x-mozart-token` (CSRF), and every request's `Host` must be the loopback address (DNS rebinding). Read-only mode refuses them.
- **Live stream.** `GET /api/stream` is server-sent events: new `events.jsonl` lines, the live runs' `activity.jsonl`, PM chat messages and the engine's state, tailed by offset with a short poll, so serve and read-only mode work the same.
- **Static client.** `web/` is TypeScript (Preact + htm, no bundler). The server strips types per file with `module.stripTypeScriptTypes` (cached by mtime) and maps `/vendor/*` to `node_modules` through an import map.
- **Notifications** (`src/notify.ts`, `notifications:` in `project.yaml`): desktop (osascript / notify-send) and a Slack/Discord-compatible webhook, for pending gates, stories that need the human, budget stops, finished sprints and reports, once each.
- **Portfolio (Phase 5).** `mozart portfolio serve` (`src/server/portfolio.ts`) is a separate, smaller server: `GET /api/portfolio` summarizes each listed project from its ledger (`src/portfolio.ts`: sprint, stories and points, needs-you count, cost, last event, and the port from the lock when a `serve` holds it), and `/` serves `web/portfolio.ts`. GET only, loopback only, no token, no commands: each row links to that project's dashboard, or shows the `mozart serve` command to start one. A moved or broken project is an error row.
- **Several sprints.** Sprint ids increment; `sprint.approved` and `plan.ready` carry the sprint id, so G3 is per sprint; unfinished stories carry over; stories may depend on merged stories from earlier sprints.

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

The SM's retro adds `decisions` on learnings (accept, reject, retire), `prompt_notes` and `retire_notes` (see 08).

Mozart validates this against a schema; if missing or invalid it runs one repair turn, then marks the run failed.

## Security model

- Each role has a harness permission profile (e.g. engineers may edit files and run tests in their worktree; PM may only write under `.mozart/product/`).
- Use harness-native sandboxing where available (Codex sandbox modes, Claude Code permission modes / allowed tools, OpenCode permissions), and optionally a container per run (Execution, below).
- Agents may search the web through their harness (doc 05, "Web search"). Mozart does not otherwise restrict the network by host.
- Secrets come from the environment of the orchestrator, never written into prompts or ledger; transcripts are scrubbed for known secret patterns.
- Security Engineer role reviews diffs for vulnerabilities, but is a gate, not a guarantee.

## Execution: Docker isolation (Phase 5, D8)

By default agent runs execute on the host, confined by each harness's own permissions and the write check after the run. With `execution.isolation: docker` in `project.yaml`, runs of the harnesses in `execution.harnesses` (default Claude Code and Codex) execute in a container per run (`src/harness/container.ts`):

- **Image.** `mozart image build` builds `execution.image` (default `mozart-agent:1`) from `config/docker/Dockerfile`: Node 26, git, ripgrep and the harness CLIs pinned to the versions the adapters were tested with. Nothing secret is in it.
- **What the container sees.** `docker run --rm -i --init --name mozart-<run>`, as the host user, with these mounts at their host paths, so every path in prompts, MCP configs and transcripts means the same inside and out:
  - the story's worktree;
  - the repository's `.git`, where a worktree's commits land;
  - the run directory (transcript, MCP config, scratch `TMPDIR`);
  - `.mozart/` read-only, for the memory MCP server;
  - Mozart's own directory read-only;
  - a per-run home at `/home/mozart`.
- **Sign-in.**
  - **Claude Code:** a long-lived token from `claude setup-token`, read at run time from `$CLAUDE_CODE_OAUTH_TOKEN` (`execution.claude_token_env`) or `execution.claude_token_file`. It is passed as an environment variable by name (`-e NAME`; the value goes only into the docker client's environment) and is never written to the ledger, the image or argv.
  - **Codex:** a copy of `~/.codex/auth.json` in the per-run home (`~/.cache/mozart/homes/run-*`, mode 0700), which lives outside the ledger and is deleted after the run. It is under `$HOME` because Docker VMs such as Colima share only `$HOME` with containers.
  - **Elsewhere:** the host's git identity is passed to the container.
- **Harness sandboxes.** Codex runs with `danger-full-access` in a container: the container is the sandbox, and Codex's own would keep `.git` read-only.
- **What stays on the host.** Runs in the main repository (PM, TM, SM, triage) stay on the host: they write the ledger, and isolation is per story worktree. agy has no Linux CLI, and OpenCode 2.x keeps its sign-in in a database, so both stay on the host. The write check, the tests Mozart runs and the merge queue also run on the host.
- **Stopping.** Stopping a run (timeout, stall, budget, cancel) also runs `docker rm -f mozart-<run>`, because killing the docker client does not stop the container.
- **Failures.** A run that should be isolated but cannot be (no daemon, no image, no token) is refused with the reason (`docker isolation: …`) and never moved to the host. The run record has `isolation: docker`.
- **Checking readiness.** `mozart probe` shows whether Docker is ready: the daemon, the image and the token (presence only).
