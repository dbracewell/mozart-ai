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
| Code Reviewer | 0 (optional) | Engineers | Review verdict and comments |
| Architect | 0 (optional, Phase 5) | TM | Reviews of changes to module boundaries, interfaces and the data model |
| Tech Writer | 0 (optional, Phase 5) | PM, Engineers | Implements docs stories (user guides, READMEs); reviews user-facing docs |
| DevOps | 0 (optional, Phase 5) | TM | Implements CI, build and container stories; reviews changes to them |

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

### Optional roles (Phase 5)

Each ships with a prompt (`prompts/<role>.md`) and `count: 0`; set a count in `.mozart/team.yaml` to turn one on.

- **Architect** (`auditor`): reviews a story's change against the design: module boundaries, dependencies, data model, interfaces. It changes nothing, so it reviews beside the tester. A design that looks wrong is reported to the Tech Manager, not held against the story.
- **Tech Writer** (`writer`: `docs/**`, Markdown, READMEs): implements documentation stories from the code as it is, and reviews other stories for user-facing docs.
- **DevOps** (`devops`: CI files, Dockerfiles and compose files, `scripts/`, `Makefile`, package files, Markdown): implements CI, build and container stories and reviews changes that affect them.

**Which roles implement and review.** A story's `roles[0]` implements it (default `engineer`), and its `needs` list the reviewers.
- A role can implement a story when its profile extends `engineer`. Any other role on the team, except the planners and full-write engineers, can review.
- The Scrum Master's task lists both groups with each role's `description`. The backlog check refuses a story whose `roles[0]` cannot implement.
- An implementer writes only what its profile allows: a tech writer's stray code change is reverted and the story retried. So stories for different roles keep code and docs apart.
- The board card and the story page show an implementer other than the engineer.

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

Override rules: project `team.yaml` merges over the built-in default; roles can be disabled (`count: 0`), added (custom role with its own prompt), or mixed across harnesses (e.g. engineer-1 on Claude Code, engineer-3 on Codex) for diversity or A/B comparison.

**Permission profiles (Phase 5).**
- **Built-in profiles:** `planner`, `engineer`, `reviewer`, `auditor`, `writer` and `devops` (`src/harness/profiles.ts`).
- **Defining profiles:** `permission_profiles` in `team.yaml` overrides a built-in profile or defines a new one. A new profile `extends` a built-in one or another new one (by default `engineer` if it writes, `auditor` if it does not) and can set `write_paths`, `deny_paths` and `shell`. Unknown names and cycles are errors.
- **How adapters use them:** the adapters' flags follow the profile's built-in kind; its write paths are enforced after the run.

```yaml
permission_profiles:
  frontend: { extends: engineer, write_paths: ["web/**", "test/web/**"] }
  readonly: { extends: auditor, shell: read_only }
roles:
  engineer:
    agents:
      - { name: engineer-1 }
      - { name: engineer-2 }
      - { name: engineer-3, harness: codex }
  tech_writer: { count: 1 }
  design_review:                       # a custom role
    count: 1
    permissions: readonly
    prompt: architect                  # a built-in prompt, or a path in the project
    description: checks changes against the design
```

## A/B experiments (Phase 5)

A mixed team can compare harnesses or models on one role. `experiments` in `team.yaml` names the role and two or more arms, each a harness or `harness/model` that some of the role's agents run on:

```yaml
experiments:
  - id: codex-ab
    role: engineer
    arms: [claude-code/sonnet, codex]
    until: 20          # optional: stories to assign before the experiment closes
```

Each story of that role goes to one arm, the first time it is implemented: the arm with the fewest points assigned so far (then the fewest stories, then the first listed). Only that arm's agents implement it, fix it after review and resolve its conflicts; when none of them is free the story waits rather than move to the other arm, which would skew the comparison. The arm is recorded on the story (`experiment`) with an `experiment.assigned` event, so a restarted engine and later sprints keep the balance. One experiment per role.

The **leaderboard** (dashboard Team page, `mozart leaderboard`, the status report) shows every role on every harness and model over the whole project. For implementers: stories, done, first-pass rate, escalations, mean run time, tokens, cost per point and cost, where a story counts for the harness that first implemented it. For reviewers: verdicts, errors and findings per review. Each experiment gets a table with its arms side by side. Every row carries its sample size, and rows with fewer than five are marked too few to compare. Costs keep their basis: list prices on a subscription are marked, and harnesses that report no cost (agy, Codex on a ChatGPT sign-in) say so rather than show $0.

## Mixed-harness strategy (suggested default)

- Planning roles on the strongest reasoning model available.
- Engineers on a fast, capable coding model; allow mixing harnesses.
- Reviewers (Tester, Security, Code Reviewer) on a **different** harness/model than the engineer who wrote the code where possible, to reduce correlated blind spots.
