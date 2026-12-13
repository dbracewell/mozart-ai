# 08 - Shared Memory Evaluation

## Question

Should agents share a memory so that no context about the project is lost? If so, what kind?

## Short answer (recommendation)

**Yes, but as a curated, structured project memory that Mozart controls, not as a free-for-all shared scratchpad.** Most of what agents need already lives in the ledger (vision, designs, ADRs, stories, results). The missing piece is a small layer of *distilled knowledge* plus *retrieval*, so each agent gets the right slice of context without everyone reading everything.

## Why context gets lost today

1. Each harness run starts with an empty context window.
2. Handoffs (PM → TM → SM → Engineer) lose rationale ("why did we choose X?").
3. Engineers discover facts (where mocks live, quirks of a library) that the next engineer rediscovers.
4. Reviewer findings repeat across stories because nobody records the lesson.

## Options considered

| Option | Description | Pros | Cons |
|--------|-------------|------|------|
| **A. Ledger only** | Context broker assembles prompts from structured artifacts (brief, story, design, deps) | Simple, deterministic, auditable | No cross-story learnings; broker must guess relevance |
| **B. Ledger + curated memory files** | Add `project-brief.md`, `glossary.md`, `learnings.jsonl`, decisions; agents propose learnings in result blocks; SM/TM curate | Plain files, diffable, cheap; captures lessons | Needs curation to avoid bloat |
| **C. B + retrieval index** | Index ledger + memory + code map in SQLite FTS5 (keyword) and optionally embeddings (sqlite-vec / LanceDB); broker retrieves top-k per story | Scales to large projects; relevant context only | Embeddings add a dependency and a model call |
| **D. Shared live memory via MCP** | Expose memory as an MCP server agents can query and write during runs | Agents can pull what they need on demand | Harder to audit; concurrent writes; harness MCP support varies |
| **E. Third-party agent memory** (Mem0, Letta, Zep, Graphiti, ...) | External memory service | Feature rich, graphs, decay | Extra infra, lock-in, less transparent, overkill for v1 |

## Recommendation, phased

- **v1: Option B** (plus SQLite FTS keyword search). Memory is files in `.mozart/memory/`, written via result-block `learnings` and curated by SM at retro and TM on design changes. The context broker always includes the project brief and pulls learnings tagged with the story's `areas`/epic.
- **v2: Option C** with embeddings when projects exceed ~100 stories or the brief cannot stay under its token budget.
- **v2/v3: Option D** as a *read-mostly* MCP server (`mozart-memory`): tools `search_memory`, `get_story`, `get_decision`, and `propose_learning` (writes go to a pending queue, not straight into memory). Only for harnesses with MCP support; others keep getting pre-assembled context.
- **Not recommended for now: Option E.** Revisit if the in-house approach proves insufficient.

## Memory types and owners

| Type | File | Written by | Read by | Lifetime |
|------|------|-----------|---------|----------|
| Project brief | `memory/project-brief.md` | PM + TM (regenerated on change) | Every agent, every run | Living |
| Decisions | `product/decisions/*.md` | PM, TM | Planning roles; relevant ones to delivery | Permanent (superseded, not deleted) |
| Glossary | `memory/glossary.md` | PM | All | Living |
| Learnings | `memory/learnings.jsonl` | Any agent proposes; SM curates | Retrieved per story | Until stale/contradicted |
| Story history | `backlog/stories/*.yaml`, `runs/` | Mozart | Fix runs, reviewers, reports | Permanent |
| Repo map | generated (ctags/tree-sitter summary) | Mozart | Engineers, TM | Regenerated per merge |

### Learning record

```json
{"id":"L-0042","text":"Integration tests need MAIL_SANDBOX=1 or they hit the real provider","tags":["src/email/","testing"],"source":"R-000123","status":"accepted","created":"2026-12-18"}
```

## Guardrails

- Token budget per section of the prompt package; the brief is hard-capped.
- Learnings need a source run and are reviewed (auto-accept for low-risk tags is configurable).
- Contradiction handling: new learning that conflicts with an existing one is flagged for SM.
- Nothing secret goes into memory; scrub before write.
- Everything is plain text and versioned with the repo, so memory is auditable and reversible.
