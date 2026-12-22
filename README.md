# Mozart

Conducts a team of AI agents through the software development lifecycle, driving the coding CLIs you already use (Claude Code, Codex, OpenCode, GitHub Copilot, agy).

Mozart runs a team of AI agents through a software project:
- a Program Manager, a Tech Manager and a Scrum Master plan the work;
- Engineers implement stories in parallel git worktrees;
- a Tester and a Security Engineer review each change before it merges.

You approve the plan at a few gates and answer when an agent needs you. Everything else runs on its own.

This step-by-step guide takes you from installing Mozart to running several sprints. The design documents in the repository ([docs/README.md](docs/README.md)) give the reasoning behind any step.

## 1. Install

**You need:**

- **Node 26 or later.**
- **git.**
- **At least one harness CLI, signed in.** Mozart drives these; it never calls a model API itself.

  | Harness | Used by default for | Sign in |
  |---|---|---|
  | Claude Code (`claude`) | planners and engineers | `claude`, then log in with your claude.ai account |
  | agy | Tester and Security Engineer | the agy CLI's own sign-in |
  | Codex CLI (`codex`) | optional | `codex login` (ChatGPT account) |
  | OpenCode (`opencode`) | optional | `opencode auth login` |
  | GitHub Copilot CLI (`copilot`) | optional | `copilot login` |

**Install Mozart** from npm:

```sh
npm install -g mozart-ai    # installs the mozart and mozart-demo commands
```

Or run it from a clone of the repository, with no build step:

```sh
git clone <mozart repository> ~/mozart
cd ~/mozart && npm install
alias mozart="node ~/mozart/src/cli/mozart.ts"   # add this to your shell profile
```

**Check the harnesses:**

```sh
mozart probe
```

Each harness shows `ready` or says what is missing. If you don't have agy, put the reviewers on another harness (step 3).

## 2. Try it without spending anything (optional)

The demo builds a project whose whole team is the fake harness. It replays scripted turns, so it costs nothing and needs no sign-in.

```sh
mozart-demo /tmp/mozart-demo    # from a clone: node ~/mozart/bin/mozart-demo.ts
mozart serve --cwd /tmp/mozart-demo --open
```

The demo has a sprint in progress, an A/B experiment and stacked branches. Add `--forge` to the first command to merge through a fake GitHub.

## 3. Start a project

Mozart works in a git repository: a new, empty one or an existing codebase.

```sh
mkdir todo-app && cd todo-app && git init
mozart init
```

**`init` does the following:**

- creates `.mozart/` (the ledger: every plan, story, run and event, as plain files);
- creates the `mozart/integration` branch, where stories merge;
- adds Mozart's entries to `.gitignore` and commits it;
- detects your test command;
- adds the project to your portfolio (step 13).

If no test command is detected, set `commands.test` in `.mozart/project.yaml`. It is what decides whether a story's work is good enough to merge.

**Settings** live in `.mozart/project.yaml`. You can edit the file, or use `mozart config`:

```sh
mozart config                          # every setting, its value and the values it takes (* = changed)
mozart config git.provider             # one setting explained, with its default
mozart config commands.test "npm test" # change it
mozart config workflow.sprint_points 30
mozart config commands.allow "npx tsc, make"   # lists are comma-separated
mozart config budget.per_kind pm=5,design=4    # maps are name=number
mozart config git.provider --unset     # back to the default
mozart config --wizard                 # walk through the settings, section by section
mozart config --wizard --section git,commands
```

Keys are `section.name`; a short name like `provider` gets a suggestion. Every change is checked against the whole config before it is written, and the file's comments are kept. The wizard skips settings that cannot matter (the forge settings with `git.provider: local`, the Docker ones without `execution.isolation: docker`); in it, Enter keeps a value, `-` resets it and `?` explains it, and nothing is saved until you confirm. A running `mozart serve` or `mozart run` reads the settings when it starts: restart it after a change.

**Look at the team:**

```sh
mozart team
```

**The default team:**

| Role | Agents | Harness / model |
|---|---|---|
| Program Manager | 1 | Claude Code, opus |
| Tech Manager | 1 | Claude Code, opus |
| Scrum Master | 1 | Claude Code, sonnet |
| Engineer | 3 | Claude Code, sonnet |
| Tester | 1 | agy |
| Security Engineer | 1 | agy |

**To change the team,** use `mozart team` from the command line:

```sh
mozart team models                     # the harnesses, whether each is ready, and the models each offers
mozart team models copilot             # one harness
mozart team init                       # write .mozart/team.yaml with the default roles, to edit
mozart team set engineer --harness copilot --model claude-sonnet-5.5
mozart team set tester --harness claude-code --model sonnet
mozart team set devops --count 1       # turn an optional role on (--count 0 turns it off)
mozart team edit                       # walk through the roles, picking harnesses and models by number
```

Changing only the harness resets the role's model to that harness's default, since model names differ between harnesses. A change that would leave an invalid team (an unknown harness, no Program Manager) is refused and the file is left as it was. A running `mozart serve` or `mozart run` reads the team when it starts: restart it after a change.

Or edit `.mozart/team.yaml` yourself. Any role you list there overrides the default. For example, to put the reviewers on Claude Code:

```yaml
roles:
  tester: { harness: claude-code, model: sonnet }
  security_engineer: { harness: claude-code, model: sonnet }
```

Step 12 covers mixed teams, optional roles and custom roles.

## 4. Define the product with the Program Manager

**The interview:**

```sh
mozart chat pm
```

The PM asks about the product: who it is for, what it must do, and what is out of scope.
- Answer in your own words.
- Type `/done` when you want it to write up what it has.
- Type `/quit` to stop and come back later.

**If you already have a written brief,** skip the interview:

```sh
mozart chat pm --brief brief.md
```

**What it writes:** `.mozart/product/vision.md` and `.mozart/product/features.md`, where each feature (F-1, F-2, …) has acceptance criteria. Read them, edit them if you like, then approve the features. This is gate G1:

```sh
mozart approve features
```

## 5. Plan the sprint

```sh
mozart plan
```

The plan is made in two steps:

1. **The Tech Manager** writes the design in `.mozart/design/architecture.md`. It also writes `commands.yaml`, the commands for setup, test, build, lint and running the product, which Mozart adopts into `project.yaml`.
2. **The Scrum Master** breaks the features into stories in `.mozart/backlog/`. Each story has acceptance criteria, an estimate in points, dependencies and the areas of code it touches. Mozart validates the backlog and has the SM repair it if needed. It then computes the dependency waves and takes up to `sprint_points` (40 by default) into sprint 1.

**Review the plan:**

```sh
mozart plan --show
```

**If the plan isn't right:**

- Re-run one step with `mozart plan --redo design` or `mozart plan --redo backlog`.
- Or edit the files yourself and check them with `mozart plan --check`.
- Or ask the Scrum Master for a specific change (see below).

**Change the sprint** without going back to the PM, before it starts or while it runs:

```sh
mozart change "S-003 should also export CSV"          # amend a story
mozart change "instead of S-004, add a JSON importer"  # replace one
mozart change --follow-up U-7                          # do a follow-up in this sprint
mozart change --story S-012 "do this now"              # pull a backlog story in
mozart change "also add a /health endpoint"            # add work
mozart change --drop S-005                             # back to the backlog (no agent)
```

The Scrum Master makes the smallest change that does what you ask, and Mozart validates it like a plan. A story that has started is not rewritten: the change goes to its engineer, and the story goes back for changes before it can merge. A story that is verified or finished cannot change; ask for a new story instead. A change before the sprint starts needs `mozart approve sprint` again. A change of product scope (a new feature) belongs with the PM: the Scrum Master says so and changes nothing. In the dashboard, use **Change the sprint** on the Plan page, **Change this story** on a story, or **Do this sprint** on a follow-up.

**If the design has a high-risk epic,** you approve the design first (gate G2):

```sh
mozart approve design
```

**Start the sprint** (gate G3):

```sh
mozart approve sprint
```

## 6. Run the sprint

You have two ways to run it. Pick one.

### a. In the terminal

```sh
mozart run
```

**What happens:**

- Stories start as soon as their dependencies have merged. Each gets its own worktree (`.worktrees/S-001`) and branch.
- An engineer implements the story and the tests run. The Tester and Security Engineer review it.
- The merge queue rebases the story onto the integration branch, runs the tests again and merges.
- Failed tests and review findings go back to the engineer, up to `max_retries` and `max_review_cycles`.

`run` stops when the sprint is done or something needs you. Ctrl-C stops it cleanly; run it again to resume.

**From another terminal:**

```sh
mozart status    # where the sprint stands and what needs you
mozart board     # the sprint as a kanban board
```

### b. From the dashboard

```sh
mozart serve --open
```

This opens `http://127.0.0.1:4600/` and runs the sprint whenever there is work. Steps 4 to 6 can all be done here:

- **PM chat:** the product conversation.
- **Needs you:** approvals and answers.
- **Board, Plan, Activity, Team, Costs:** watch the sprint.
- **Docs:** the product and design.
- **Memory:** what the team has learned.

While `serve` runs, CLI commands such as `approve` and `answer` are sent to it, so you can use either. To only watch a `mozart run` in another terminal, use `mozart serve --read-only`.

## 7. When a story needs you

`mozart status` and the dashboard's **Needs you** list each case and the command to deal with it:

| The story is | Because | You run |
|---|---|---|
| blocked, with questions | the engineer needs a decision | `mozart answer S-004 "Store dates as ISO strings"` |
| blocked, asking for commands | it wants to run something not allowed yet | `mozart allow S-004` (allows what it asked for) or `mozart allow S-004 chmod` |
| escalated | it failed its retries or review cycles | `mozart retry S-004 --note "The parser must accept empty files"` |
| not worth doing | | `mozart cancel S-004` (its dependents won't start) |
| cancelled, and holding up others | they depend on it | `mozart done S-004 --note "I added the parser by hand in src/parse.ts"` |

The Scrum Master answers questions it can settle from the design before you see them. Budget stops appear in the same list.

`mozart done` is for a cancelled story you did yourself or that is not needed after all: it counts as done, and the stories that depend on it can start. Their engineers see your note. If they do need its work, change them instead (`mozart change`).

After `answer`, `allow`, `retry` or `done`, run `mozart run` again. `serve` resumes by itself.

## 8. See the results

```sh
mozart status
mozart report             # the PM's report, written to .mozart/reports/
mozart report --no-agent  # numbers only
```

**The merged code** is on `mozart/integration`. Mozart never merges to `main`: you merge integration into main when you're happy with it, or merge the promote PR when you use a forge (step 10).

**At the end of each sprint, the Scrum Master runs a retro** (`.mozart/reports/sprint-NN-retro.md`). The retro proposes:

- **learnings** for future prompts: `mozart learnings`, then `--accept` or `--reject`;
- **prompt notes** that change a role's instructions: `mozart prompt-notes`, then `--approve`, `--reject` or `--retire`.

Nothing the retro proposes reaches an agent until you accept it.

**Give an agent a task for the end of every sprint**, such as checking that the docs match what was built. List it under `workflow.post_sprint` in `.mozart/project.yaml`:

```yaml
workflow:
  post_sprint:
    - role: tech_writer
      title: Update the documentation
      task: Make the README and docs/ match what this sprint changed.
```

The role must be on the team and able to implement (turn on `tech_writer` with `tech_writer: { count: 1 }` in `team.yaml`, or use `engineer`). Once every story of the sprint is finished, each task becomes a story of that sprint, told what the sprint merged. It is reviewed (add `needs`, as in a story) and merged like any other story, and the retro waits for it. If the agent finds nothing to change, the task just ends. Set `always: true` to run a task even when the sprint merged nothing. From the command line: `mozart config workflow.post_sprint '[{"role":"tech_writer","title":"Update the docs","task":"..."}]'`.

## 9. The next sprint

Unfinished stories carry over, and review findings become follow-ups (`mozart follow-ups`).

1. **Steer the product** (optional). This re-opens gate G1:

   ```sh
   mozart chat pm --continue
   ```

   Ask how things stand, or describe changes; the PM edits `features.md`.

2. **Approve the features** again if you changed them:

   ```sh
   mozart approve features
   ```

3. **Plan the next sprint:**

   ```sh
   mozart plan --next
   ```

   It takes new features, open follow-ups and unfinished stories.

4. **Approve and run:**

   ```sh
   mozart approve sprint
   mozart run
   ```

## 10. Merge through GitHub, GitLab or Gitea

With a forge, each story merges through a pull request: CI must pass and, if you want, a human reviews it. Each sprint ends with a promote PR from integration to main.

**Steps:**

1. **Create the repository** on the forge and add it as the `origin` remote.
2. **Sign in to the forge's CLI:** `gh auth login`, `glab auth login`, or `tea` for Gitea.
3. **Initialise with the provider:**
   - new project: `mozart init --provider github`;
   - existing project: `mozart config git.provider github`.
4. **Check the setup:** `mozart remote check` verifies the CLI and the remote, and pushes the integration branch if it is missing.

**How a story merges:**

1. Mozart rebases the story and tests it locally.
2. It pushes the branch and opens the PR.
3. It waits for CI.
4. It merges the PR and fast-forwards the local integration branch.

A CI failure goes back to the engineer like a failed test.

**Useful settings under `git:`:**

| Setting | What it does |
|---|---|
| `merge_method` | `squash`, `merge` or `rebase` |
| `require_ci: true` | never merge without passing checks |
| `require_human_pr_review: true` | wait for your approval on each PR |
| `draft_prs: true` | open PRs as drafts; Mozart marks each ready once its checks and review passed, then merges it |

To see the sprint on GitHub too, keep the stories in GitHub issues:

### Keep the epics and stories in GitHub issues

Where stories *merge* (`git.provider`) and where they are *tracked* (`tracker.provider`) are separate settings. The tracker is `local` (files in `.mozart/backlog/`, the default) or `github`:

```sh
mozart init --tracker github            # new project (add --provider github to merge through PRs too)
mozart config tracker.provider github   # existing project
mozart tracker check                    # gh works, and what the issues hold
mozart tracker sync                     # publishes an existing backlog; later, reads your edits at once
                                        # (in a fresh clone, it brings the backlog back)
```

With `github`, the issues are the source of the epics and stories:

- **One issue per epic and per story,** labelled `mozart`. The description and acceptance criteria are plain Markdown; a small YAML block under `### Planning` holds the estimate, dependencies, areas and so on. The status is a `status:` label, and each sprint is a milestone (`tracker.milestones`).
- **Edit the issue to change the story.** Mozart reads the issues through `gh` before it plans, changes or runs a sprint, and reads a story's issue again right before an engineer starts on it, so the agent's prompt has the current text. An edit to a story that has started reaches its engineer as a note.
- **Close an issue to cancel a story** that has not started.
- **Issues follow the work.** An issue closes when its story is done or cancelled, and a milestone when its sprint ends; a story carried over moves to the next milestone. When the stories also merge on GitHub, their PRs and the promote PR say `Closes #<issue>` (GitHub acts on that only in a PR into the default branch, so a story PR shows as a reference until the promote PR is merged).
- **Write a story yourself:** open an issue titled `S-012: ...` in the same format, with the `mozart` label. The next `mozart plan` picks it up. Issues opened by people without write access are ignored, because their text would go into an agent's prompt.
- **An edit Mozart cannot use** (an unknown dependency, say) is reported and not taken; the issue is left for you to fix.

The files in `.mozart/backlog/stories/` and `epics/` are then only a working copy, which git ignores. They also hold what is not in the issues: attempts, sessions and review results. If git tracked these files before, `mozart tracker check` prints the command that untracks them. Sprints, follow-ups and the event log stay in `.mozart/`. Comments on the issues are not read.

**The promote PR:** at the end of a sprint, Mozart opens it. Merge it yourself on the forge, then click **I've merged it** under Needs you on the dashboard.

## 11. Budgets and notifications

**Budgets** live in `.mozart/project.yaml` under `budget:`:

| Setting | Default | What it limits |
|---|---|---|
| `per_run_usd` | $2 | one agent run |
| `per_story_usd` | $6 | one story |
| `per_sprint_usd` | $40 | one sprint |
| `per_run_output_tokens` | 60,000 | one run, for harnesses that report no cost (agy, Codex on a ChatGPT sign-in) |

When a budget is reached, Mozart pauses and asks you. On a subscription sign-in, costs are list-price equivalents and are labelled that way.

**On a subscription**, the reported cost is not money you spend, and the limits only get in the way. Turn them all off:

```sh
mozart config budget.enforce false
```

Mozart then never stops a run, a story or the sprint for a budget; costs are still recorded and shown. Timeouts and stall detection still stop a run that hangs. Restart a running `mozart serve` after the change, and retry any story a budget escalated (`mozart retry <story>`).

**Notifications** are sent by `serve`, under `notifications:`:
- `desktop: true` (the default) shows a desktop notification;
- `webhook: <url>` posts to a Slack- or Discord-compatible webhook;
- either fires when a gate is pending, a story needs you, a budget stops the sprint, the sprint ends or a report is written.

## 12. Shape the team

All of this goes in `.mozart/team.yaml` (doc [03](docs/03-team-and-roles.md)).

**Web search:** every agent can search the web with its harness's own search tool (Claude Code, Codex, OpenCode, Copilot and agy all have one). There is nothing to set up.

**Mix harnesses** within a role. Reviewers on a different harness than the engineers catch different mistakes.

```yaml
roles:
  engineer:
    agents:
      - { name: engineer-1 }
      - { name: engineer-2 }
      - { name: engineer-3, harness: codex }
```

**Turn on an optional role** by giving it a count:

| Role | What it does |
|---|---|
| `code_reviewer` | reviews code quality and tests |
| `architect` | reviews changes against the design |
| `tech_writer` | writes documentation stories |
| `devops` | implements CI and build stories |

```yaml
roles:
  tech_writer: { count: 1 }
```

**Define your own roles and permission profiles:**

```yaml
permission_profiles:
  frontend: { extends: engineer, write_paths: ["web/**", "test/web/**"] }
roles:
  design_review:
    count: 1
    permissions: auditor
    prompt: architect
    description: checks changes against the design
```

**Compare harnesses or models with an A/B experiment.** Each story goes to one arm, balancing points between the arms:

```yaml
experiments:
  - { id: claude-vs-codex, role: engineer, arms: [claude-code/sonnet, codex] }
```

See the result with `mozart leaderboard`, or on the dashboard's Team page. Rows with fewer than five stories are marked too few to compare.

**Use GitHub Copilot.** Put a role on the Copilot CLI, with any model your Copilot plan offers:

```yaml
roles:
  engineer: { count: 3, harness: copilot, model: claude-sonnet-5.5 }
```

Copilot bills in AI credits or premium requests, not dollars, so its runs are limited by output tokens (`budget.per_run_output_tokens`), or not at all with `budget.enforce: false`. Command allow-lists are coarser than on Claude Code: Copilot allows a command by name (`node`), or by name and subcommand for npm, git and similar tools (`npm test`). Copilot runs stay on your machine under Docker isolation. You can also reach Copilot's models through OpenCode (`harness: opencode, model: github-copilot/claude-sonnet-5.5`).

**Use a local model through OpenCode.**

1. **Define the provider in OpenCode's own config,** `~/.config/opencode/opencode.json`. For Ollama:

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "provider": {
       "ollama": {
         "npm": "@ai-sdk/openai-compatible",
         "name": "Ollama",
         "options": { "baseURL": "http://localhost:11434/v1" },
         "models": { "qwen3-coder:30b": { "name": "Qwen3 Coder 30B" } }
       }
     }
   }
   ```

   For LM Studio or llama.cpp, change `baseURL` to that server's address.

2. **Check it:**
   - `opencode models` should list `ollama/qwen3-coder:30b`;
   - `mozart probe` should show OpenCode as ready, with the provider marked as configured.

3. **Give it to a role:**

   ```yaml
   roles:
     tester: { harness: opencode, model: ollama/qwen3-coder:30b }
   ```

**Notes on local models:**
- **Address.** OpenCode always runs on your machine, even with Docker isolation, so `localhost` is the right address; you don't need `host.docker.internal`.
- **Reliability.** Each run must use tools reliably and end with Mozart's JSON result block, and small models often can't. Start a local model on one role and check the leaderboard before giving it more.

**Stacked branches** give more parallelism. In `project.yaml`:

```yaml
workflow:
  dependency_policy: after_done
```

A story can then start on its dependency's branch once that dependency is in review, instead of waiting for it to merge. It merges after its dependency, with its own commits replayed onto integration.

## 13. Watch all your projects

```sh
mozart portfolio                  # a table: sprint, stories, what needs you, cost, dashboard
mozart portfolio serve --open     # the same as a read-only page, linking to each dashboard
```

`init` and `serve` add projects to the portfolio automatically. Use `mozart portfolio add <dir>` and `mozart portfolio remove <dir>` to manage it by hand.

## 14. Run agents in containers (optional)

With Docker isolation, each engineer run on Claude Code or Codex happens in a container that sees only its story's worktree.

1. **Build the agent image:**

   ```sh
   mozart image build
   ```

2. **Create a Claude Code token** and keep it in a file only you can read:

   ```sh
   claude setup-token
   ```

   Save it as `~/.config/mozart/claude-token` with mode 600 (`chmod 600 ~/.config/mozart/claude-token`). Mozart looks there by default; to keep it elsewhere, set `execution.claude_token_file`, or set `$CLAUDE_CODE_OAUTH_TOKEN`. Codex uses your existing sign-in.

3. **Turn it on** in `project.yaml`:

   ```yaml
   execution:
     isolation: docker
   ```

4. **Check** with `mozart probe`: the `docker` line should say ready.

With Colima, keep projects under your home folder, because Colima shares only `$HOME` with containers.

## 15. The project's memory

Agents' prompts carry what the project has learned so far:
- accepted learnings;
- past review findings in the same areas;
- similar stories;
- a map of the repository.

Claude Code, Codex, OpenCode and Copilot runs can also query that memory while they work.

**Search it yourself:**

```sh
mozart search "date parsing"
mozart search token --kind finding
```

**See exactly what a role is told:**

```sh
mozart prompt show engineer
```

## Where things live

| Path | What |
|---|---|
| `.mozart/project.yaml`, `.mozart/team.yaml` | your settings |
| `.mozart/product/` | vision, features, decisions |
| `.mozart/design/` | architecture, commands |
| `.mozart/backlog/` | epics, stories, sprints, follow-ups (with `tracker.provider: github`, the epics and stories are in GitHub issues and these files are a working copy) |
| `.mozart/runs/R-*/` | each agent run: prompt, activity, result |
| `.mozart/events.jsonl` | the event log, append-only |
| `.mozart/reports/` | PM reports and retros |
| `.worktrees/` | one worktree per story in progress (not committed) |

The ledger is committed with the project, so the history of how it was built travels with the code.

## When something goes wrong

- **A harness is not ready:** run `mozart probe` and sign in again.
- **Another `mozart` holds the project:** only one `run` or `serve` drives a project at a time. Stop the other one, or watch it with `serve --read-only`.
- **A run hit a usage or rate limit:** Mozart backs off and tries again later. Your claude.ai plan's limit shows up as a rate limit.
- **A story keeps failing:** read its runs on the dashboard (story → runs → activity) and retry it with a `--note` that says what to change.
- **To see what one agent does with a prompt,** run a single turn by hand:

  ```sh
  mozart agent --harness claude-code --prompt "…"
  ```
