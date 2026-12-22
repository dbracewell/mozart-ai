# 10 - Decisions, Assumptions and Risks

## Open decisions for David

| ID | Decision | Options | Recommendation | Status |
|----|----------|---------|----------------|--------|
| D1 | Implementation language | TypeScript (Node), Python, Go | **TypeScript**: one language for core, CLI and dashboard; good subprocess/stream handling; shared types for events | **Decided 2026-12-13: TypeScript (Node)** |
| D2 | First harnesses | Claude Code, Codex CLI, Gemini CLI, Aider, OpenCode, Antigravity (`agy`) | **Claude Code + Codex CLI** in Phase 1 (best headless JSON + permission controls); Gemini CLI in Phase 5 or earlier if you use it | **Decided 2026-12-12: Claude Code + agy (Antigravity CLI)** in Phase 1; Codex CLI moves to Phase 5 with Gemini CLI. Both adapters exist after Phase 0 (see [spike report](spikes/phase-0-report.md)). **Phase 5 (2026-12-13): Codex CLI and OpenCode adapters added** (doc 05), **GitHub Copilot CLI added 2026-12-15**; Gemini CLI and Aider still open |
| D3 | First cloud provider | GitHub, GitLab, Gitea | **GitHub** first (most mature CLI), then Gitea if you self-host, then GitLab | **Decided 2026-12-12: GitHub first.** Phase 3: GitHub tested against github.com; GitLab and Gitea adapters exist but are tested only against the fake forge |
| D4 | Commit `.mozart/` to the repo? | Commit all / commit plan only / keep outside repo | **Commit plan and memory**, gitignore SQLite and raw transcripts | **Decided 2026-12-12: commit plan and memory**; gitignore `index.sqlite` and `runs/*/transcript.jsonl` |
| D5 | Merge target | `mozart/integration` branch vs. `main` directly | **Integration branch**; human promotes to main | **Decided 2026-12-12: `mozart/integration`**; human promotes to main |
| D6 | Autonomy level default | Gate everything / gates G1+G3 only / auto | **G1 + G3 required**, G2 for high-risk, PR review off | **Decided 2026-12-12: G1 + G3 required**, G2 for high-risk, PR review off |
| D7 | Shared memory approach | See 08 | **Curated files + FTS in v1**, embeddings and MCP later | **Decided 2026-12-13: curated files + SQLite FTS5 over the whole ledger, no embeddings** (behind a `SearchBackend` interface for later); a read-mostly `mozart-memory` MCP server for Claude Code runs (Phase 5: also Codex and OpenCode; agy has no per-run MCP config); prompt notes approved by the human per project |
| D8 | Agent isolation | Worktrees only / containers per worktree | **Worktrees + harness sandbox** in v1; containers Phase 5 | **Decided 2026-12-13: worktrees + harness sandbox by default; optional Docker container per story-worktree run** (`execution.isolation: docker`, doc 02) for Claude Code (setup-token) and Codex (auth.json copy); planning runs, agy and OpenCode stay on the host; the write check and merge queue stay on the host |
| D9 | Planning-role harness | Any harness in plan mode vs. direct model API | **Harness CLI** to honor "everything via CLI"; revisit if planning quality/cost suffers | Proposed |
| D10 | Name and license | — | Keep "Mozart"; choose license (MIT/Apache-2.0) if open-sourcing | Open |
| D11 | Source of the epics and stories | Ledger files / one-way mirror to the forge / GitHub issues | **A tracker setting separate from the git provider**, so there is one place for them | **Decided 2026-12-22: `tracker.provider: local` (default) or `github`** (doc 06, "Issue tracker"). With `github` the issues are the source, read through `gh`, and the story files are a gitignored working copy; the one-way mirror (`git.mirror_issues`) is removed; GitLab and Gitea may get trackers later. Amends D4: with `github` the epics and stories are not committed |

## Assumptions

- A1 Single human user on a single machine (macOS primary, Linux supported).
- A2 The user already has harness CLIs installed and authenticated (subscription or API key); Mozart does not manage model credentials.
- A3 Projects are mostly code repos where tests can run locally.
- A4 Harness CLIs keep supporting headless mode with JSON output; adapters absorb flag changes.
- A5 Story-sized tasks (≤ 5 points, roughly ≤ a few hundred lines changed) are the sweet spot for current harnesses.
- A6 Parallelism is bounded by cost and machine resources more than by the DAG; default concurrency 3-4.
- A7 "Program Manager" in the request means the product-owning role (often called Product Manager); kept the name Program Manager.
- A8 Forgejo behaves like Gitea for `tea` operations.

## Risks and mitigations

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Harness CLI flags/output change | Adapters break | Version pinning, capability probe, contract tests, fake harness |
| Parallel stories conflict | Merge churn, wasted runs | `areas` overlap analysis, dependency ordering, conflict sub-tasks |
| Agents claim success falsely | Bad code merged | Independent Tester on different model, tests run by Mozart itself, acceptance criteria checks |
| Cost runaway | Surprise bills | Per-run/story/project budgets, hard stops, cost dashboard |
| Context bloat | Worse output, cost | Token budgets per prompt section, curated brief, retrieval |
| Security (agents running commands) | Damage to machine/repo | Least-privilege profiles, harness sandboxes, worktree path enforcement, containers later |
| Planning quality (bad stories) | Everything downstream suffers | Human gates G1/G3, backlog validation, retro feedback loop |
| Subscription rate limits | Stalls in parallel runs | Detect rate-limit errors, back off, spread roles across harnesses |
