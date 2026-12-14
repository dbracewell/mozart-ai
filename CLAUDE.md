# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project state

Phases 0 (foundations, spikes), 1 (MVP: one human, local git, one sprint) 2 (visibility: `mozart serve`, the dashboard, PM chat, notifications, several sprints), 3 (cloud git: stories merge through forge PRs) and 4 (memory: retrieval, the `mozart-memory` MCP server, prompt notes) are built, and so is Phase 5's first round (Codex and OpenCode adapters, custom and optional roles, Docker isolation). Its second round (leaderboard and A/B experiments, stacked branches, the portfolio) is built too, and Phase 5 is closed; Gemini CLI and Aider adapters are deferred (`docs/09-roadmap-backlog.md`). The design lives in `docs/` (start with `README.md` for the index); findings are in `docs/spikes/` (`phase-0-report.md`, `phase-1-exit.md` to `phase-5-exit.md`, `phase-5-round-2-exit.md`).

## Commands

TypeScript on Node ≥ 26, run directly through Node's type stripping: there is no build step, and `tsc` only typechecks.

```sh
npm test                       # unit + integration (fake harness, temp git repos; no model calls)
npx vitest run test/unit/waves.test.ts        # one file
npx vitest run -t "resolves a conflict"       # one test by name
npm run typecheck              # tsc --noEmit
npm run lint                   # eslint + prettier --check (npm run format to fix)
npm run test:contract          # real claude/agy/codex/opencode CLIs; costs money/quota; opt-in via MOZART_CONTRACT=1
node src/cli/mozart.ts image build   # the agent image for Docker isolation (execution.isolation: docker)
npm run spike:harness          # Phase 0 reliability spike (real runs; flags --runs --harness --budget)
npm run spike:merge            # Phase 0 parallel worktree + merge spike (real runs)
node src/cli/mozart.ts --help  # init, config, chat pm, approve, plan, run, serve, answer/allow/retry/cancel, status, board, report, search, retro, prompt-notes, prompt show, leaderboard, portfolio
node bin/mozart-demo.ts <dir> [--forge]  # a fake-harness demo project for the dashboard (then `mozart serve --cwd <dir>`), with an A/B experiment and stacked branches; --forge merges through a fake GitHub
node src/cli/mozart.ts portfolio serve  # a read-only page over the projects in ~/.config/mozart/portfolio.yaml (MOZART_CONFIG_DIR overrides it)
```

A project's flow: `mozart init` → `chat pm [--brief f]` → `approve features` → `plan` → `approve sprint` → `run` (foreground; re-run to resume) → `status` / `report`. Later sprints: `chat pm` (steer: change the features) → `approve features` → `plan --next` → `approve sprint` → `run`. `mozart serve` does all of it from the dashboard.

Because of type stripping, source must use erasable TypeScript only (`erasableSyntaxOnly`): no enums, namespaces or constructor parameter properties. Relative imports carry the `.ts` extension.

## Architecture in brief (see `docs/02-architecture.md`)

- **Harnesses do the work, Mozart coordinates.** `src/harness/types.ts` is the `HarnessAdapter` contract. Every adapter is a `StreamParser` for its CLI's JSON lines plus argument mapping; `src/harness/process.ts` (`spawnRun`) owns the process (filtered env, process-group kill, hard timeout, stall timeout, budget stop, cancel, transcript tee). Adapters: `claude-code.ts`, `agy.ts`, `codex.ts`, `opencode.ts`, `fake.ts`. Codex and OpenCode take everything per run (Codex through `-c` overrides with `--ignore-user-config`; OpenCode through a config in `OPENCODE_CONFIG_CONTENT`), and neither restricts writes by path, so writes are enforced after the run as for agy.
- **Result contract.** Every run must end with a JSON result block (`src/result/schema.ts`), found in a fenced block or in `.mozart-result.json` (`src/result/extract.ts`). `runAgent` (`src/harness/run.ts`) does one repair turn by resuming the session, and then gives up.
- **Permission profiles** (`src/harness/profiles.ts`): a profile has a `name` and a `base` kind (`planner`/`engineer`/`reviewer`/`auditor`) that the adapters map to flags; `writer` and `devops` are built-ins that extend `engineer`, and `team.yaml` can define more with `extends` (`resolveProfiles` in `src/config/team.ts`). A role whose profile extends engineer can implement a story (`roles[0]`); `teamRoles` tells the SM who implements and who reviews. agy cannot restrict writes by path, so after every run Mozart diffs the worktree (`writeViolations`).
- **One git worktree + branch per story** (`.worktrees/<id>`, `mozart/<id>-<slug>`, `src/git/worktree.ts`). The merge queue (`src/git/merge.ts`) rebases onto `mozart/integration`, runs the tests and fast-forwards. On a conflict it prepares a fresh worktree with the conflict left in place for an engineer run. `src/scheduler/waves.ts` computes the dependency waves and the `areas` overlap risks.
- **Ledger is the source of truth** (`src/ledger/`): plain files under `.mozart/` written only through `Ledger` (atomic writes, append-only `events.jsonl`, `runs/R-*/`, a lock file), plus a derived `node:sqlite` index (`index.ts`) rebuilt when the files change. Story status changes only through `transition()` (`src/workflow/story-machine.ts`). Config: `config/team.default.yaml` deep-merged with `.mozart/team.yaml` (`src/config/team.ts`); `.mozart/project.yaml` (`src/config/project.ts`). `mozart config` (`src/config/settings.ts`) lists and sets project.yaml settings by walking `ProjectConfigSchema`, so a new option appears there by itself; add its one-line description to `DESCRIPTIONS`.
- **Workflow** (`src/workflow/`): `planning.ts` (TM design, SM backlog, validation in `backlog.ts` with repair rounds), `gates.ts` (G1–G3 derived from events), `engine.ts` (`mozart run`: next action per story from its status; serial merge queue; budgets; rate-limit backoff; crash recovery), `human.ts` (answer/retry/cancel). Every agent run goes through `runRole` (`runner.ts`), which records the run and enforces writes. Prompts are assembled by `src/context/broker.ts` (capped sections). `src/report/` computes metrics; agents only write narrative around them.
- Role prompts are in `prompts/*.md`; `src/roles.ts` appends the result contract to them.
- **Git providers** (`src/git/providers/`): `GitProvider` (`types.ts`) for a forge CLI, called through one injected `Exec` with no shell (bodies go through `--body-file` where the CLI has one). `github.ts` (gh) is tested against GitHub; `gitlab.ts` (glab) and `gitea.ts` (everything through `tea api`) only against the fake forge. `createProvider` returns undefined for `git.provider: local`, which keeps the local merge. With a forge, `merge()` in the engine runs `cloudMerge` (`src/workflow/cloud-merge.ts`): rebase and test locally, push with a lease, open/update the story's PR into the remote integration branch, poll CI (and a human review if configured), merge through the CLI, fast-forward the local integration branch. `s.pr` holds the PR state; a stopped engine resumes on the same PR. At sprint end it opens the promote PR (integration → main), which only the human merges. With `git.mirror_issues`, `src/workflow/mirror.ts` keeps one issue per story (one-way, serial queue).
- **Memory** (`src/memory/`, doc 08): `search.ts` (the documents indexed from the ledger, kind weights, FTS query building; the `docs` FTS5 table lives in `src/ledger/index.ts`), `repo-map.ts` (files and exported symbols from git objects of the integration branch, cached in `.mozart/cache/`), `learnings.ts` (tags, near-duplicates), `prompt-notes.ts` (approved notes appended to a role's system prompt by `composeSystemPrompt` in `runner.ts`), `mcp.ts` (the `mozart-memory` MCP server, hand-written JSON-RPC over stdio; `bin/mozart-memory-mcp.ts`). The broker records the memory items each prompt used; the runner writes them to `runs/R-*/context.json`. Claude Code runs get a per-run `mcp.json` (`--mcp-config --strict-mcp-config`) when `memory.mcp` is on; agy runs never do.
- **Docker isolation** (`src/harness/container.ts`, D8): with `execution.isolation: docker`, `runRole` wraps story-worktree runs of the listed harnesses (Claude Code with a setup-token, Codex with a copied auth.json) in `docker run` through `RunRequest.wrap`; mounts keep their host paths, values go to docker by env name only, per-run homes live under `~/.cache/mozart/homes`, and a run that cannot be isolated is refused. A per-run home is deleted after the run, so a later run cannot resume its session: the engine then reruns with the full prompt (`sessionGone`, `story.session_lost`). `mozart image build` builds `config/docker/Dockerfile`.
- **Leaderboard and experiments** (`src/report/leaderboard.ts`, doc 03): rows per role × harness × model from the runs and stories (a story counts for its first implementer), with sample sizes. `team.yaml` `experiments` split a role's stories between arms (`harness` or `harness/model`, matched by `armMatches` in `src/config/team.ts`) by points: the engine records `s.experiment` in `launch` and `freeAgent` takes an arm filter.
- **Stacked branches** (`workflow.dependency_policy: after_done`, doc 04): a ready story whose one unmerged dependency is in review or later, on a branch that holds its merged dependencies, starts from that branch's tip (`s.stacked_on`); diffs use `base(s)`; `merge()` first runs `git rebase --onto <integration> <tip>`, then the usual local or forge merge.
- **Server** (`src/server/`): `serve.ts` (`Serve`: HTTP API, commands, the engine loop that waits for a wake, CLI forwarding through the lock file's port and token), `state.ts` (the dashboard's projections), `stream.ts` (SSE: tails `events.jsonl`, the live runs' `activity.jsonl`, the PM chat log), `static.ts` (type-stripped `web/` and the vendor import map). The PM conversation (`src/chat/pm-conversation.ts`) is shared by `chat pm` and the dashboard; `src/notify.ts` sends desktop and webhook notifications. `portfolio.ts` is a separate read-only server over `src/portfolio.ts` (the project list and per-project summaries) and `web/portfolio.ts`.

## Web client (`web/`)

- Preact + htm, no bundler. Files are TypeScript, type-stripped by the server on request, so the same erasable-syntax rule applies; imports carry `.ts`, and `preact`, `preact/hooks`, `htm`, `marked` resolve through the import map in `static.ts`. `npm run typecheck` checks `web/` with its own `tsconfig` (DOM lib).
- Logic worth testing goes in pure functions in `web/lib/` (layout, charts, board columns, formatting), tested in `test/unit/web.test.ts`; views stay thin. `web/store.ts` holds the one store, fed by `/api/state` and SSE.
- `html` (from `web/ui.ts`) reads a line break in a template as one space, as HTML does, except between two tags; htm alone drops it, which joins words when prettier wraps a template.
- Check views visually against `bin/mozart-demo.ts` in both themes (`?theme=light|dark`).

## Testing conventions

- Orchestrator behaviour is tested with the **fake harness** (`bin/mozart-fake-harness.ts`), which plays a JSON scenario. Each call plays the next turn (the counter is kept in `<scenario>.turn`), or the first turn whose `when` regex matches the prompt. Its steps can emit events, write files, commit, sleep or hang. Put each scenario in its own `tempDir()` so the turn counters don't leak between tests.
- Parser tests replay real transcripts in `test/fixtures/transcripts/<harness>/`. When a CLI changes, capture new ones and scrub absolute paths, including paths that agy's text deltas split across chunks.
- Helpers live in `test/helpers/tmp.ts` (`tempRepo`, `tempDir`, `writeScenario`, `RESULT_DONE`, `story`) and `test/helpers/project.ts` (`fakeProject`: an initialised repo whose whole team runs on one fake scenario; `sprintProject`: the same with stories validated into an approved sprint).
- A fake scenario serves every role, so give each turn a `when` that only its role's prompt matches (e.g. `"# Story S-001:"`, `"Role: Tester"`); system prompts are matched too. `once: true` plays a turn only once.
- Use `globMatch` (`src/harness/profiles.ts`), not `path.matchesGlob`, for path rules: the latter never matches dot-files with `*`/`**`.
- Docker tests are opt-in: `MOZART_DOCKER=1` after `mozart image build`, with `MOZART_TEST_TMP` under `$HOME` (e.g. `.spike-work/tmp`) because Colima shares only `$HOME` with containers. Container contract tests also need `MOZART_CONTRACT=1` (and `CLAUDE_CODE_OAUTH_TOKEN` for Claude Code).
- Forge tests use the **fake forge** (`bin/mozart-fake-forge.ts`): a `gh`, `glab` or `tea` stand-in (`fakeForge(repo, state, "glab")`; `sprintProject(..., { provider: "gitlab" })`) over a local bare repository that is the project's `origin`, with real pushes and merges, and PRs, reviews and scripted checks in a state file. Use `fakeForge(repo, state)` (`test/helpers/forge.ts`) or `sprintProject(..., { forge: {...} })`, which sets `git.provider: github` and points `git.cli` at the wrapper. `npm test` never touches the network; `test/contract/github.test.ts` does, with `MOZART_GH_REPO`.
- Server tests (`test/integration/serve.test.ts`) start `Serve` on port 0 with a short `pollMs` and poll `/api/state` with `until()`. The lock check skips the current process's pid, so to fake another live owner write the lock with `process.ppid`. Pass `""` (not `undefined`) to test a missing token.

## Decisions and docs

- `docs/10-decisions-assumptions.md` tracks D1–D10; D1–D8 are decided. D2 is **Claude Code + agy**, with Codex and OpenCode added in Phase 5; D8 is optional Docker isolation per story worktree. When a decision changes, update its row there and every doc that depends on it.
- Docs are numbered `NN-topic.md` and refer to each other by number; the README table indexes them. Prettier skips Markdown.
- Harness CLI behaviour changes often. Doc 05's "Phase 0/1/2 notes" and the spike reports record the observed quirks; check those before changing an adapter.
