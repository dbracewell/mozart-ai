# 01 - Vision and Product Requirements

## Problem

AI coding harnesses (Claude Code, Codex CLI, Gemini CLI, Aider, OpenCode, ...) are good at executing a well-scoped task in a repository. They are weak at the work *around* the code: turning a fuzzy idea into a scoped product, splitting it into independent units, running those units in parallel without stepping on each other, verifying the result, and keeping a human informed. Today the human does all of that glue work by hand, one terminal at a time.

## Vision

Mozart is a **conductor** for a team of AI agents. The human acts as the customer/product owner. Mozart supplies a configurable software team that plans, builds, tests, secures and reports on software, using whichever harnesses the human already has installed, against local git or a cloud git host.

## Users

| Persona | Need |
|---------|------|
| Solo builder (primary) | Ship a product with a "virtual team", stay in control of scope and decisions without micro-managing |
| Tech lead | Offload well-defined backlog items to parallel agents while keeping review gates |
| Tinkerer / researcher | Experiment with team shapes, harnesses and models; compare cost and quality |

## Goals

1. **Human-in-the-loop product definition.** The PM agent interviews the human and produces a vision, feature list and acceptance criteria the human approves.
2. **Structured decomposition.** Features become epics and user stories with acceptance criteria, estimates and an explicit dependency graph.
3. **Safe parallelism.** Independent stories run concurrently in isolated workspaces (git worktrees) with merge ordering derived from dependencies.
4. **Harness agnostic.** Any agent role can be bound to any supported harness CLI and model. Adding a harness means writing one adapter.
5. **Git anywhere.** Full workflow on plain local git; optional GitHub, GitLab and Gitea integration through `gh`, `glab`, `tea`.
6. **Visible.** A live board, dependency graph, agent activity feed, cost meter, and PM-written status reports.
7. **No lost context.** Decisions, designs and story history are persisted and handed to every agent that needs them.
8. **Configurable team.** A sensible default team, overridable per project in YAML.

## Non-goals (v1)

- Being a harness. Mozart never calls a model API directly to edit code; harnesses do the coding. (Planning roles may call a harness in "chat/plan" mode, still via CLI.)
- Replacing CI/CD or deploying to production.
- Multi-user collaboration / hosted SaaS. v1 is single human, local machine.
- Fully autonomous operation with no human gates.

## Functional requirements

### Product definition
- FR-1 The PM agent runs an interactive interview (CLI chat and dashboard chat) and writes `vision.md`, `features.md` with priorities (MoSCoW) and acceptance criteria.
- FR-2 The human approves, edits or rejects the PM's outputs; approval is recorded in the ledger.
- FR-3 The human can add or change requirements at any time; the PM assesses impact and proposes backlog changes.

### Planning
- FR-4 The Tech Manager produces a technical design (architecture notes, ADRs, tech stack) per feature set.
- FR-5 The Tech Manager and Scrum Master produce stories with: id, title, description, acceptance criteria, estimate, required role(s), file/area hints, dependencies, risk level.
- FR-6 Mozart validates the dependency graph (no cycles, no dangling refs) and computes parallelizable "waves".
- FR-7 Sprint/iteration planning respects a configurable concurrency limit and budget.

### Execution
- FR-8 Each story runs in its own git worktree and branch.
- FR-9 The assigned agent runs through a harness adapter with a role prompt, story context, and relevant memory.
- FR-10 Agents report structured results (status, summary, files changed, tests run, open questions).
- FR-11 Stories with `needs_test` / `needs_security` flags route through Tester / Security Engineer before merge.
- FR-12 Failed or blocked stories are retried, reassigned, or escalated to the human according to policy.
- FR-13 Merges happen in dependency order; conflicts are detected and routed back to an engineer.

### Git
- FR-14 Work offline with local git only (branches, worktrees, local merge, local "review" records).
- FR-15 Optionally push branches, open PRs/MRs, read review/CI status, and merge via `gh`, `glab`, `tea`.

### Visibility
- FR-16 Live dashboard: board, dependency graph, agent activity, logs, costs.
- FR-17 PM status report on demand and at milestones (markdown, also shown in dashboard).
- FR-18 Full audit trail: every agent run, prompt, transcript, and decision is stored.

### Configuration
- FR-19 Team defined in YAML: roles, count, harness, model, prompts, permissions, concurrency.
- FR-20 Policies: approval gates, budget caps, max retries, allowed tools/commands per role.

## Non-functional requirements

- NFR-1 Runs on macOS and Linux; Windows via WSL is best effort.
- NFR-2 Crash-safe: orchestrator can restart and resume from the ledger.
- NFR-3 Secure by default: agents run with least-privilege harness permission modes; no secrets in prompts or ledger.
- NFR-4 Deterministic, inspectable state: ledger is plain files diffable in git.
- NFR-5 Cost aware: token/cost tracking per run, story, role and project; hard budget stops.
- NFR-6 Extensible: harness adapters, git providers, roles and reporters are plugins.

## Success metrics

- Time from approved feature to merged, tested code.
- % of stories completed without human intervention.
- Rework rate (stories reopened after merge).
- Cost per story point.
- Human effort: number of interventions per sprint.
