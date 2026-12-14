# Mozart

> An orchestrator that conducts a team of AI agents through the software development lifecycle, driving existing coding harnesses (Claude Code, Codex CLI, Gemini CLI, ...) through their command lines.

Status: **Phase 5 (breadth) closed** (December 2026). `mozart init → chat pm → plan → run → report` takes a brief to merged, tested code on a local integration branch, with Claude Code and agy agents working in parallel worktrees. `mozart serve` runs the same loop from a local dashboard: a PM chat to steer the product, approvals, live board, plan graph and activity, costs and burndown, across several sprints, with desktop and webhook notifications. With `git.provider: github`, each story merges through a pull request: CI failures go back to the engineer, and each sprint ends with a promote PR that only the human merges (GitLab and Gitea adapters exist, tested on fakes). Agents work from the project's memory: engineer prompts carry the learnings, review findings and similar stories for their areas plus a repo map, Claude Code runs can query it through the `mozart-memory` MCP server, and the retro proposes per-role prompt notes that the human approves. Teams can mix four harnesses (Claude Code, Codex CLI, OpenCode, agy), turn on optional roles (Architect, Tech Writer, DevOps) or define their own, and run each story's agents in a Docker container. See the [Phase 0 spike report](docs/spikes/phase-0-report.md) and the [Phase 1](docs/spikes/phase-1-exit.md), [Phase 2](docs/spikes/phase-2-exit.md), [Phase 3](docs/spikes/phase-3-exit.md), [Phase 4](docs/spikes/phase-4-exit.md) and Phase 5 ([first round](docs/spikes/phase-5-exit.md), [second round](docs/spikes/phase-5-round-2-exit.md)) exit reports. Its second round adds a leaderboard per role and harness with A/B experiments, stacked branches, and a portfolio page over all your projects. Phase 5 is closed; Gemini CLI and Aider adapters are deferred.

## Documents

| # | Document | What it answers |
|---|----------|-----------------|
| 01 | [Vision and PRD](docs/01-vision-prd.md) | Why Mozart exists, who it is for, goals, non-goals, requirements |
| 02 | [Architecture](docs/02-architecture.md) | Components, data model, runtime, how the pieces fit |
| 03 | [Team and roles](docs/03-team-and-roles.md) | The default team, what each role does, how teams are configured |
| 04 | [Workflow](docs/04-workflow.md) | From idea to merged code: phases, handoffs, gates, parallelism |
| 05 | [Harness adapters](docs/05-harness-adapters.md) | How Mozart drives AI harnesses through their CLIs |
| 06 | [Git and providers](docs/06-git-providers.md) | Local git, worktrees, GitHub / GitLab / Gitea via CLI |
| 07 | [Visualization and reporting](docs/07-visualization-reporting.md) | Dashboard, board, dependency graph, PM status reports |
| 08 | [Shared memory](docs/08-shared-memory.md) | Shared agent memory: the options, and what was built (retrieval, MCP, prompt notes) |
| 09 | [Roadmap and backlog](docs/09-roadmap-backlog.md) | Phased plan and initial epics/stories for building Mozart |
| 10 | [Decisions and assumptions](docs/10-decisions-assumptions.md) | Open decisions for David, assumptions made, risks |
| — | [Phase 0 spike report](docs/spikes/phase-0-report.md) | What the spikes measured, go/no-go, what Phase 1 changes |
| — | [Phase 1 exit report](docs/spikes/phase-1-exit.md) | The sample-app build: numbers, interventions, what Phase 2 changes |
| — | [Phase 2 exit report](docs/spikes/phase-2-exit.md) | Sprint 2 from the dashboard: what it showed and missed, what Phase 3 changes |
| — | [Phase 3 exit report](docs/spikes/phase-3-exit.md) | Sprint 3 through GitHub pull requests: CI fix loop, promote PR, two Mozart failures |
| — | [Phase 4 exit report](docs/spikes/phase-4-exit.md) | Sprint 4 with the project's memory: what agents used, prompt notes, two Mozart failures |
| — | [Phase 5 exit report](docs/spikes/phase-5-exit.md) | Sprint 5 with a mixed team (Codex, OpenCode, agy, a Tech Writer) in containers: four Mozart failures |
| — | [Phase 5 round 2 exit report](docs/spikes/phase-5-round-2-exit.md) | Sprint 6 with a Claude Code vs Codex experiment and stacked branches through GitHub PRs: three Mozart bugs, fixed in the run |

**Using Mozart:** [GUIDE.md](GUIDE.md) walks through it step by step, from installing to running several sprints.

Install: `npm install -g mozart-ai` (Node 26 or later).

Development: `npm install`, then `npm test` (see [CLAUDE.md](CLAUDE.md) for all commands).

Try the dashboard without spending tokens: `node bin/mozart-demo.ts /tmp/demo` builds a project whose team runs on the fake harness, then `node src/cli/mozart.ts serve --cwd /tmp/demo --open`.

Examples:

- [examples/team.default.yaml](examples/team.default.yaml) - the default team definition
- [examples/mozart.project.yaml](examples/mozart.project.yaml) - a per-project configuration

## One-paragraph summary

The human talks to a **Program Manager** agent to shape a product vision into features. The PM hands an approved feature set to the **Tech Manager**, who designs the technical approach and, with the **Scrum Master**, breaks it into user stories with acceptance criteria and explicit dependencies. Mozart turns those stories into a dependency graph and schedules every story whose dependencies are satisfied onto **Engineers** running in isolated git worktrees, each driven through a harness CLI. **Testers** and **Security Engineers** review and verify work before it merges. All state lives in a project ledger inside the repo (`.mozart/`), so the human can watch a live board and dependency graph, and the PM produces plain-language status reports. Git works fully offline and optionally syncs to GitHub, GitLab or Gitea through their official CLIs.
