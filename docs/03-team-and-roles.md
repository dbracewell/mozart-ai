# 03 - Team and Roles

## Concepts

- **Role**: a job definition (responsibilities, inputs, outputs, permissions, prompt template).
- **Agent**: an instance of a role bound to a harness and model, e.g. `engineer-2 = Engineer on codex/gpt-5`.
- **Team**: a set of agents plus concurrency limits. Mozart ships a default team; projects can override any part.

## Default team

| Role | Default count | Works with | Primary outputs |
|------|---------------|-----------|-----------------|
| Program Manager (PM) | 1 | Human, Tech Manager | Vision, features, priorities, acceptance criteria, status reports, change requests |
| Tech Manager (TM) | 1 | PM, Scrum Master, Architect | Technical design, ADRs, stack choice, feature to epic breakdown, technical risk |
| Scrum Master (SM) | 1 | TM, all delivery roles | Stories, dependencies, estimates, sprint plan, blocker handling, retros |
| Software Engineer | 3 | SM, Tester, Security | Code + tests on a branch, result report |
| Tester (QA) | 1 | Engineers | Test plans, additional tests, verification verdict |
| Security Engineer | 1 | Engineers, TM | Threat model notes, diff security review verdict |
| Code Reviewer | 1 (optional) | Engineers | Review verdict and comments |
| Architect | 0 (optional) | TM | Deeper designs for large systems |
| Technical Writer | 0 (optional) | PM, Engineers | README, user and API docs |
| DevOps / Release | 0 (optional) | TM | CI config, build scripts, release notes |

Planning roles (PM, TM, SM) are singletons; delivery roles scale horizontally.

## Role definitions

### Program Manager
- **Mission:** Represent the human's intent. Own *what* and *why*.
- **Inputs:** Human conversation, existing repo/docs, status events.
- **Does:** Interviews the human; writes vision and feature list with priorities and acceptance criteria; asks clarifying questions; assesses change requests; reports progress, risks and decisions needed in plain language.
- **Outputs:** `product/vision.md`, `product/features.md`, product decisions, `reports/*.md`.
- **Permissions:** Read repo; write only `.mozart/product/` and `.mozart/reports/`. No code edits, no shell beyond read-only.
- **Gate:** Human approves feature set before handoff to TM.

### Tech Manager
- **Mission:** Own *how*. Translate features into a buildable technical plan.
- **Does:** Reads codebase; chooses or confirms stack; writes design docs and ADRs; splits features into epics; identifies technical dependencies and risks; flags features needing security review; works with SM on story breakdown; reviews escalated technical blockers.
- **Outputs:** `design/*.md`, `product/decisions/ADR-*.md`, epics.
- **Permissions:** Read repo; write `.mozart/design/` and decisions. May run read-only commands.
- **Gate (configurable):** Human approves design for features above a risk threshold.

### Scrum Master
- **Mission:** Own *flow*. Turn epics into a schedulable backlog and keep work moving.
- **Does:** Writes stories (INVEST), acceptance criteria, estimates, `depends_on`, `areas`, `needs`; plans sprints within capacity; monitors blocked/failed stories and decides retry, split, reassign or escalate; runs a retro at sprint end and records learnings.
- **Outputs:** `backlog/**`, sprint plans, retro notes into memory.
- **Permissions:** Write `.mozart/backlog/` only.
- **Note:** Much of the SM's "scheduling" is deterministic code in Mozart's scheduler. The SM agent handles judgment calls (splitting stories, ordering, triaging failures).

### Software Engineer
- **Mission:** Implement one story to its acceptance criteria.
- **Does:** Works in its own worktree; writes code and unit tests; runs the test suite; commits with story id; writes result block; records learnings.
- **Permissions:** Full edit inside its worktree; run build/test commands; network limited to package registries; no push (Mozart pushes).

### Tester
- **Mission:** Independently verify a story.
- **Does:** Reads story and diff; writes or extends tests (integration/e2e); runs full suite; checks each acceptance criterion; returns pass / fail with evidence.
- **Permissions:** Edit tests in the story worktree; run commands.

### Security Engineer
- **Mission:** Catch security issues before merge.
- **Does:** Threat-models security-relevant features (with TM); reviews diffs for injection, authz, secrets, dependency risk; can run scanners (semgrep, npm audit, trivy, gitleaks) if installed; returns pass / fail with findings and severity.
- **Permissions:** Read worktree; run scanners; write findings only.

### Code Reviewer (optional)
- Reviews diffs for correctness, maintainability and convention adherence; pass / request changes.

## Team configuration

See [examples/team.default.yaml](../examples/team.default.yaml). Key fields:

```yaml
roles:
  engineer:
    count: 3
    harness: claude-code
    model: claude-sonnet-5-5
    prompt: prompts/engineer.md      # overridable template
    permissions: engineer             # named permission profile
    max_concurrent: 3
```

Override rules: project `team.yaml` merges over the built-in default; roles can be disabled (`count: 0`), added (custom role with its own prompt), or mixed across harnesses (e.g. engineer-1 on Claude Code, engineer-2 on Codex) for diversity or A/B comparison.

## Mixed-harness strategy (suggested default)

- Planning roles on the strongest reasoning model available.
- Engineers on a fast, capable coding model; allow mixing harnesses.
- Reviewers (Tester, Security, Code Reviewer) on a **different** harness/model than the engineer who wrote the code where possible, to reduce correlated blind spots.
