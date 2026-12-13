# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project state

Phase 0 (foundations and spikes, `docs/09-roadmap-backlog.md`) is built; Phase 1 (MVP) is next. The design lives in `docs/` (start with `README.md` for the index), Phase 0 findings in `docs/spikes/phase-0-report.md`.

## Commands

TypeScript on Node ≥ 26, run directly through Node's type stripping: there is no build step, and `tsc` only typechecks.

```sh
npm test                       # unit + integration (fake harness, temp git repos; no model calls)
npx vitest run test/unit/waves.test.ts        # one file
npx vitest run -t "resolves a conflict"       # one test by name
npm run typecheck              # tsc --noEmit
npm run lint                   # eslint + prettier --check (npm run format to fix)
npm run test:contract          # real claude/agy CLIs; costs money/quota; opt-in via MOZART_CONTRACT=1
npm run spike:harness          # Phase 0 reliability spike (real runs; flags --runs --harness --budget)
npm run spike:merge            # Phase 0 parallel worktree + merge spike (real runs)
node src/cli/mozart.ts probe   # CLI: probe | run | chat pm
```

Because of type stripping, source must use erasable TypeScript only (`erasableSyntaxOnly`): no enums, namespaces or constructor parameter properties. Relative imports carry the `.ts` extension.

## Architecture in brief (see `docs/02-architecture.md`)

- **Harnesses do the work, Mozart coordinates.** `src/harness/types.ts` is the `HarnessAdapter` contract. Every adapter is a `StreamParser` for its CLI's JSON lines plus argument mapping; `src/harness/process.ts` (`spawnRun`) owns the process (filtered env, process-group kill, hard timeout, stall timeout, budget stop, cancel, transcript tee). Adapters: `claude-code.ts`, `agy.ts`, `fake.ts`.
- **Result contract.** Every run must end with a JSON result block (`src/result/schema.ts`), found in a fenced block or in `.mozart-result.json` (`src/result/extract.ts`). `runAgent` (`src/harness/run.ts`) does one repair turn by resuming the session, and then gives up.
- **Permission profiles** (`planner`/`engineer`/`reviewer`, `src/harness/profiles.ts`) map to harness flags. agy cannot restrict writes by path, so after every run Mozart diffs the worktree (`writeViolations`).
- **One git worktree + branch per story** (`.worktrees/<id>`, `mozart/<id>-<slug>`, `src/git/worktree.ts`). The merge queue (`src/git/merge.ts`) rebases onto `mozart/integration`, runs the tests and fast-forwards. On a conflict it prepares a fresh worktree with the conflict left in place for an engineer run. `src/scheduler/waves.ts` computes the dependency waves and the `areas` overlap risks.
- **Ledger is the source of truth** (planned for Phase 1): plain files under `.mozart/`, with the append-only `events.jsonl` and a derived SQLite index that can be rebuilt from the files.
- Role prompts are in `prompts/*.md`; `src/roles.ts` appends the result contract to them.

## Testing conventions

- Orchestrator behaviour is tested with the **fake harness** (`bin/mozart-fake-harness.ts`), which plays a JSON scenario. Each call plays the next turn (the counter is kept in `<scenario>.turn`), or the first turn whose `when` regex matches the prompt. Its steps can emit events, write files, commit, sleep or hang. Put each scenario in its own `tempDir()` so the turn counters don't leak between tests.
- Parser tests replay real transcripts in `test/fixtures/transcripts/<harness>/`. When a CLI changes, capture new ones and scrub absolute paths, including paths that agy's text deltas split across chunks.
- Helpers live in `test/helpers/tmp.ts` (`tempRepo`, `tempDir`, `writeScenario`, `RESULT_DONE`).

## Decisions and docs

- `docs/10-decisions-assumptions.md` tracks D1–D10; D1–D6 are decided. D2 is **Claude Code + agy** (Codex moved to Phase 5). When a decision changes, update its row there and every doc that depends on it.
- Docs are numbered `NN-topic.md` and refer to each other by number; the README table indexes them. Prettier skips Markdown.
- Harness CLI behaviour changes often. Doc 05's "Phase 0 notes" and the spike report record the observed quirks; check those before changing an adapter.
