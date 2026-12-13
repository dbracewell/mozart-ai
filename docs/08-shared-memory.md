# 08 - Shared Memory

## Question

Should agents share a memory so that no context about the project is lost? If so, what kind?

## Short answer

**Yes, as a curated, structured project memory that Mozart controls, not a shared scratchpad.** Most of what agents need already lives in the ledger (vision, designs, ADRs, stories, results). Phase 4 added the missing layer: distilled knowledge (learnings, prompt notes), a repo map, and retrieval, so each agent gets the right slice of context without reading everything. This doc describes it as built; the Phase 4 exit run is in [`spikes/phase-4-exit.md`](spikes/phase-4-exit.md).

## Why context gets lost

1. Each harness run starts with an empty context window.
2. Handoffs (PM → TM → SM → Engineer) lose rationale ("why did we choose X?").
3. Engineers discover facts (where mocks live, quirks of a library) that the next engineer rediscovers.
4. Reviewer findings repeat across stories because nobody records the lesson.

## Options considered

| Option | Description | Pros | Cons |
|--------|-------------|------|------|
| **A. Ledger only** | Context broker assembles prompts from structured artifacts (brief, story, design, deps) | Simple, deterministic, auditable | No cross-story learnings; broker must guess relevance |
| **B. Ledger + curated memory files** | Add `project-brief.md`, `learnings.jsonl`, decisions; agents propose learnings in result blocks; SM curates | Plain files, diffable, cheap; captures lessons | Needs curation to avoid bloat |
| **C. B + retrieval index** | Index ledger + memory + code map in SQLite FTS5 (keyword) and optionally embeddings; broker retrieves top-k per story | Relevant context only | Embeddings add a dependency and a model call |
| **D. Shared live memory via MCP** | Expose memory as an MCP server agents can query during runs | Agents pull what they need on demand | Harder to audit; harness MCP support varies |
| **E. Third-party agent memory** (Mem0, Letta, Zep, Graphiti, ...) | External memory service | Feature rich | Extra infra, lock-in, less transparent |

**Built (D7):** B and C with FTS5 only (no embeddings), and D as a read-mostly server for Claude Code runs. E is not used. Embeddings stay behind the `SearchBackend` interface (`src/memory/search.ts`) for when keyword search stops being enough (projects past about 100 stories, or a brief that no longer fits its budget).

## Memory types

All paths are under `.mozart/`.

| Type | File | Written by | Read by | Lifetime |
|------|------|-----------|---------|----------|
| Project brief | `memory/project-brief.md` | PM + TM | Every agent, every run (capped) | Living |
| Decisions | `product/decisions/*.md`, `design/adr/*.md` | PM, TM | Retrieved; `get_decision` | Permanent (superseded, not deleted) |
| Design, features | `design/architecture.md`, `product/features.md` | TM, PM | Retrieved by section | Living |
| Learnings | `memory/learnings.jsonl` | Any agent proposes (result block or `propose_learning`); the SM's retro decides | Retrieved per story; `list_learnings` | Until retired |
| Prompt notes | `memory/prompt-notes.yaml` | The SM's retro proposes; the human approves | That role's system prompt, this project only | Until retired |
| Story history | `backlog/stories/*.yaml`, `runs/` | Mozart | Retrieved (done stories, review findings); `get_story` | Permanent |
| Follow-ups | `backlog/follow-ups.yaml` | Reviews (findings on passing reviews) | The SM's backlog; retrieved | Until closed |
| Repo map | `cache/repo-map.json` (git-ignored) | Mozart, from git objects of the integration branch | Engineers (their areas first), the TM | Rebuilt when integration moves |

### Learning record

```json
{"id":"L-42","text":"Integration tests need MAIL_SANDBOX=1 or they hit the real provider","tags":["S-012","E-3","src/email/"],"source":"R-000123","status":"accepted","created":"2026-12-18","similar_to":"L-17"}
```

Status is `pending`, `accepted`, `rejected` or `retired`. Tags are set by Mozart: for a story run, the story id, its epic and its areas (plus the role for reviewers); for a planning run, its kind and role.

### Prompt note

```yaml
- id: P-1
  role: scrum_master
  text: When a story deletes or renames tracked files, say so in its description and name the command (git rm, git mv), so that permission can be granted before the sprint starts.
  reason: S-036 was blocked waiting for approval of git rm.
  source: R-000130
  sprint: sprint-04
  status: approved   # pending | approved | rejected | retired
```

## Retrieval

- **Index.** The derived SQLite index (`src/ledger/index.ts`) has an FTS5 table `docs (kind, ref, title, text, tags)` with the porter tokenizer, rebuilt when any source file changes. Kinds: `learning` (accepted), `finding`, `story` (done), `decision`, `design` (sections), `feature`, `follow_up` (open), `retro` (the reports' changes), `file` (repo map entries).
- **Ranking.** bm25 with column weights (title 2, text 1, tags 2), multiplied by a kind weight (learning 2, finding 1.6, story and decision 1.3, design 1.1, feature 1, follow-up and retro 0.9, file 0.7). Queries are the story's title, description, criteria and areas, minus stop words, each term quoted, ORed.
- **In the prompt.** The engineer's prompt has a section "From the project's memory" (capped at 6k characters): learnings (up to 6), what reviewers found on related stories (4), similar finished stories (3). The story itself is excluded. It also has "Repository map": the files under the story's areas first, with their exported symbols, then the rest, capped at 4k. `plan --next` gives the SM the same memory section, and the TM the whole map (8k).
- **What was used.** The broker records the ids it put in each prompt, and the runner writes them to `runs/R-*/context.json` (with the prompt notes' ids). The retro sees how many prompts each accepted learning reached.
- **For the human.** `mozart search <query> [--kind] [--limit]`, `GET /api/search`, and the search box on the dashboard's Memory page.

## The `mozart-memory` MCP server

`bin/mozart-memory-mcp.ts` (`src/memory/mcp.ts`): MCP over stdio, newline-delimited JSON-RPC, no dependency.

| Tool | Does |
|---|---|
| `search_memory(query, kinds?, limit?)` | The search above, with refs |
| `get_story(id)` | The story, its criteria, the engineer's summary, every review's findings, its history |
| `get_decision(ref)` | An ADR or decision (`ADR-0003`), a feature (`F-4`) or a section (`architecture.md#<heading>`) |
| `list_learnings(tags?)` | Accepted learnings |
| `propose_learning(text, tags?)` | Appends to `runs/<run>/proposed-learnings.jsonl`; after the run Mozart adds it to the pending queue with the run's tags |

It reads the ledger without taking its lock and keeps its own in-memory index. Calls are logged to `runs/<run>/mcp.jsonl`. With `memory.mcp: true` (the default), Claude Code runs get a per-run `runs/<run>/mcp.json` through `--mcp-config ... --strict-mcp-config` (the user's own MCP servers stay out), `mcp__mozart-memory` in the allowed tools, and a short section in the system prompt. agy has only a global MCP config, so agy runs keep the assembled context.

## The retro

At sprint end the SM's retro (`src/workflow/retro.ts`) gets the sprint's numbers next to earlier sprints', what went wrong, the pending learnings (each with its near-duplicate, "like L-n"), the accepted learnings for the sprint's areas with how many prompts they reached, and the prompt notes approved so far. It accepts or rejects each pending learning (an accepted one can be reworded, or merge near-duplicates into one text), retires stale accepted ones, proposes at most a few prompt notes (one or two sentences for one role, for a problem the sprint showed), and can retire approved notes that did not help. `mozart retro --sprint <id>` runs it again.

Prompt notes wait for the human: Needs you shows how many, and the Memory page lists them to edit, approve, reject or retire (`mozart prompt-notes` in the CLI). An approved note is appended to that role's system prompt as "## Notes for this project" (2k characters per role; past that, the oldest notes are left out); `mozart prompt show <role>` prints the result. The built-in prompts in `prompts/` never change.

## Guardrails

- Every prompt section has a character cap; the brief is hard-capped.
- Learnings need a source run and a retro decision (`learnings_auto_accept` can skip it). Exact duplicates are dropped; a near-duplicate of an accepted learning (word overlap ≥ 0.6) is marked `similar_to` for the retro.
- Secrets are scrubbed before anything is written (`src/util/redact.ts`: tokens, keys, `secret=`-style pairs), and the user's home directory becomes `~`.
- Prompt notes change only this project's prompts, only after the human approves, and can be retired.
- Everything is plain text in the ledger, so memory is auditable and reversible; the index and the repo map are derived and can be deleted.
