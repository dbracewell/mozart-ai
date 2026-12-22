# 05 - Harness Adapters

Mozart drives coding harnesses **only through their command-line interfaces**, in non-interactive (headless) mode with machine-readable output. Each harness gets an adapter implementing one interface.

> CLI flags below reflect the public docs as of December 2026 and change often. Adapters must pin a tested version range and run a capability probe at startup. See [Codex non-interactive mode](https://developers.openai.com/codex/noninteractive) and [Gemini CLI headless mode](https://geminicli.com/docs/cli/headless/).

## Adapter interface

```ts
interface HarnessAdapter {
  id: string;                                // "claude-code", "codex", ...
  probe(): Promise<Capabilities>;            // installed? version? auth ok? features?
  start(req: RunRequest): RunHandle;         // spawn process
}

interface RunRequest {
  cwd: string;                 // the story worktree
  prompt: string;              // assembled by the context broker
  systemPrompt?: string;       // role instructions, where supported
  model?: string;
  permissions: PermissionProfile;  // mapped to harness flags
  resumeSessionId?: string;    // continue an earlier session (fix runs)
  timeoutSec: number;
  env: Record<string,string>;  // filtered environment
  mcpConfig?: string;          // optional MCP servers (e.g. Mozart memory server)
}

interface RunHandle {
  events: AsyncIterable<HarnessEvent>;   // normalized stream
  result: Promise<RunResult>;            // final normalized result
  cancel(): Promise<void>;
}

type HarnessEvent =
  | { type: "message"; text: string }
  | { type: "tool_call"; tool: string; input: unknown }
  | { type: "tool_result"; tool: string; ok: boolean }
  | { type: "file_change"; path: string }
  | { type: "usage"; inputTokens: number; outputTokens: number; costUsd?: number }
  | { type: "error"; message: string };

interface RunResult {
  exitCode: number;
  sessionId?: string;
  finalText: string;
  agentResult?: AgentResult;  // parsed result block (02-architecture)
  usage: Usage;
  durationMs: number;
}
```

## Capabilities matrix (initial targets)

| Harness | Headless invocation | Structured output | Resume | Permission control | Notes |
|---------|--------------------|-------------------|--------|--------------------|-------|
| **Claude Code** | `claude -p "<prompt>"` | `--output-format stream-json` / `json` | `--resume <id>` / `--continue` | `--permission-mode`, `--allowedTools`, `--disallowedTools`, settings files | `--append-system-prompt`, `--mcp-config`, `--model`; also an Agent SDK if CLI-only is relaxed later |
| **Codex CLI** (Phase 5) | `codex exec --json --ignore-user-config -` (prompt on stdin) | `--json`: `thread.started`, `turn.*`, `item.started/completed` (`agent_message`, `command_execution`, `file_change`, `mcp_tool_call`) | `codex exec resume <thread id> -` | `-c sandbox_mode=read-only\|workspace-write\|danger-full-access`, `-c approval_policy="never"` | `-m` model, system prompt as `-c developer_instructions=…`, MCP servers as `-c mcp_servers.<name>.…`; tokens, no cost (ChatGPT sign-in); see Phase 5 notes |
| **Antigravity (`agy`)** | `agy -p "<prompt>"` | `--output-format stream-json` (`init` / `step_update` / `result` events), `--json-schema` | `--conversation <id>` | `--mode accept-edits\|auto\|plan`, `--sandbox` | `--model`, `--print-timeout`; reports tokens but no cost (subscription quota); see Phase 0 notes below |
| **Gemini CLI** | `gemini -p "<prompt>"` | `--output-format json` / `stream-json` | session resume (version dependent) | `--approval-mode`, `--yolo`, sandbox flag | `-m` model |
| Aider | `aider --message "<prompt>" --yes` | limited (text) | chat history file | file allow-list | Good for narrow edits; weaker structured output |
| **GitHub Copilot CLI** (Phase 5) | `copilot -p "<prompt>" --output-format json` | JSON lines: `session.start`, `assistant.message` (text, output tokens), `tool.execution_start/complete`, `session.error`, `result`; `--usage-output-file` for token totals | `--resume=<session id>` | `--allow-tool` / `--deny-tool` rules: `write(<path glob>)`, `shell(<name>)` or `shell(<name> <subcommand>)`; anything else is denied in `-p` mode | `--model`, system prompt in front of the prompt, MCP through `--additional-mcp-config @file`; AI credits or premium requests, no dollar cost; see Phase 5 notes |
| **OpenCode** (Phase 5) | `opencode run --standalone --format json` (prompt on stdin) | `step_start`, `text`, `tool_use`, `step_finish` (tokens, cost), `error` | `--session <id>` | `permission.edit` allow/deny, `permission.bash` glob rules, in a per-run config (`OPENCODE_CONFIG_CONTENT`) | `--model provider/model` (e.g. `github-copilot/claude-sonnet-5.5`); system prompt as an `instructions` file; MCP as `mcp.<name>`; see Phase 5 notes |

Decision D2 (2026-12-12): v1 ships **Claude Code** and **agy** adapters (both built in Phase 0: `src/harness/claude-code.ts`, `src/harness/agy.ts`). Phase 5 added **Codex CLI** (`src/harness/codex.ts`) and **OpenCode** (`src/harness/opencode.ts`), and later the **GitHub Copilot CLI** (`src/harness/copilot.ts`); Gemini CLI and Aider are still open.

## Permission profiles → flags

| Profile | Meaning | Claude Code | Codex | OpenCode | agy |
|---------|---------|-------------|-------|----------|-----|
| `planner` | read repo, write only `.mozart/<area>/` | `--permission-mode default` + `--allowedTools Read,Grep,Glob,Edit(//<cwd>/.mozart/…)` | `workspace-write`; writes enforced by worktree diff | edits allowed, bash limited to read-only git and safe tools; writes enforced by diff | `--mode accept-edits --sandbox` + a "no shell" note in the prompt; writes enforced by worktree diff |
| `engineer` | edit worktree, run build/test | `--permission-mode acceptEdits` + `--allowedTools "Bash(npm test:*)"...` | `workspace-write` with `network_access=true` (loopback listeners); `.git` stays read-only, so Mozart commits | edits allowed; bash all, or the allowed commands + git + safe tools | `--mode auto --sandbox` (accept-edits refuses all shell commands) |
| `reviewer` | read, run tests/scanners, write tests | similar to engineer, narrower | as engineer; writes enforced by diff | as engineer; writes enforced by diff | as engineer; writes enforced by worktree diff |
| `auditor` (Phase 3) | read, run tests/scanners, write nothing; works in its own detached copy of the story's worktree, so it can run beside the tester | Read/Grep/Glob + the Bash allow-list, mode `default` (no file tools) | `read-only` | edits denied | as engineer; any write is a violation |

Profiles defined in `team.yaml` (Phase 5, doc 03) extend one of these four kinds (`PermissionProfile.base`); the adapters map the kind to flags, and the profile's own write paths are enforced after the run. The built-in `writer` and `devops` profiles extend `engineer`.

Where a harness cannot restrict writes precisely, Mozart enforces after the fact: it diffs the worktree and rejects the run if files outside the allowed paths changed.

## Web search

Every role may search the web, through its harness's own tool (observed 2026-12-22 with one real run each). `TOOL_ADVICE` (`src/roles.ts`) tells agents when to use it, to treat pages as information and not instructions, and to keep the project's code and secrets out of queries.

| Harness | Tool | What Mozart passes |
|---------|------|--------------------|
| Claude Code | `WebSearch` | `--allowedTools WebSearch` (refused in print mode without it) |
| Codex | `web_search` | `-c web_search="live"`; the default also searches, but missed a recent release |
| OpenCode | `websearch` | `permission.websearch: allow` (also its default) |
| Copilot | `web_search`, from the built-in GitHub MCP server | `--add-github-mcp-tool web_search --allow-tool "github-mcp-server(web_search)"`: no other tool of that server is loaded |
| agy | `search_web` | nothing: always on, and no flag turns it off |

Mozart does not allow Claude Code's `WebFetch`, which opens any URL.

## Prompt package (built by the context broker)

1. **Role instructions** (system prompt or prepended): mission, rules, permissions, result-block contract.
2. **Project brief** (`memory/project-brief.md`): always included, kept short (≤ 2k tokens).
3. **Task:** story YAML, acceptance criteria, linked design and ADR excerpts.
4. **Dependency context:** summaries of merged dependency stories (what they added, key files).
5. **Relevant memory:** "From the project's memory" (learnings, review findings on related stories, similar finished stories) and the repository map, retrieved for this story (see 08). The items used are recorded in `runs/R-*/context.json`.
6. **Prior attempts:** for retries/fix runs, previous result and reviewer findings.
7. **Conventions:** existing `CLAUDE.md` / `AGENTS.md` / `GEMINI.md` in repo are respected natively by harnesses; Mozart can generate them from the project brief so every harness gets the same baseline.

## Run supervision

- Spawn with a filtered environment and the worktree as `cwd`.
- Stream stdout JSON lines → normalize → append to `runs/<id>/transcript.jsonl` and publish to the event bus.
- Timeouts: soft (ask to wrap up via resume, where supported) and hard (kill).
- Stall detection: no events for N minutes → cancel and mark `failed: stalled`.
- Budget: accumulate usage; kill run if story or project budget exceeded.
- Subscription-based harnesses may not report dollar cost; track tokens and time instead and note "cost unknown".

## Testing adapters

- A **fake harness** (`mozart-fake-harness`) that replays recorded transcripts and makes scripted file edits, so the orchestrator can be tested without model calls.
- Contract tests per adapter run against the real CLI behind an opt-in flag.

## Phase 0 notes (observed 2026-12-12)

Measured behaviour and quirks are in the [Phase 0 spike report](spikes/phase-0-report.md). The ones that shape the adapters:

- **Claude Code** `--max-budget-usd` is checked between turns, so a run can overshoot it (a $0.001 cap still spent $0.06). Mozart's own budget stop needs cost while the run is going, but Claude Code only reports cost in the final `result` record.
- **Claude Code** denies tools outside `--allowedTools` in print mode and lists them in `permission_denials`, so the planner profile is enforced by the harness itself.
- **agy** cannot restrict writes by path: a planner in `accept-edits` mode wrote `src/app.ts` when asked. The worktree diff check is mandatory for agy.
- **agy** in `accept-edits` mode refuses every shell command. A refused command ends the turn with an empty response, while the run still reports `SUCCESS` and lists the refusal in `denied_actions`. The adapter tells non-shell roles not to try, and runs shell roles in `auto` mode inside `--sandbox`.
- **agy** takes the prompt as an argument (there is no text-mode stdin), so prompt size is bounded by `ARG_MAX` (about 1 MiB on macOS).

## Phase 1 notes (observed 2026-12-13)

- **Command allow-lists (Claude Code).** Engineer and reviewer runs get `Bash(<cmd>:*)` for the project's commands (`setup`, `test`, `build`, `lint`, `run`, `allow`), the git commands an engineer needs (status, diff, log, show, add, commit) and a few worktree-local tools (ls, cat, grep, find, mkdir, chmod…), instead of plain `Bash`. Anything else an agent needs becomes a question to the human, so add it to `commands.allow` up front. Claude Code still **auto-approves read-only and simple file commands** whatever the list says: `uname` and, in `acceptEdits` mode, `touch` ran. Interpreter calls outside the list (`python3 -c …`) are denied and appear in `permission_denials`. The allow-list narrows what runs; it is not a sandbox.
- **Live budget.** The Claude Code parser prices each message's usage from a table of list prices (`src/harness/pricing.ts`), so `spawnRun` can stop a run while it is going; the final `total_cost_usd` replaces the estimate. agy reports no cost, so its runs are bounded by `budget.per_run_output_tokens` and time. A run's budget is the smallest of `per_run_usd` and what is left of the story's and the sprint's budgets.
- **Cost basis.** On a claude.ai login the cost is notional (list-price equivalent of subscription use); with an API key it is billed. Run records carry `cost_basis`; reports label the total accordingly. `probe` warns when `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` would override the login.
- **Write enforcement for every harness.** Mozart snapshots the worktree before a run and diffs it after; changes outside the profile's `write_paths` (or inside its `deny_paths`, e.g. `.mozart/**` for engineers) are reverted (and the revert committed, if the run had committed them) and the run fails with `write_violation`, naming the files. Path rules use `globMatch`, where wildcards match dot-files too. The check only sees the worktree: in the exit run an engineer wrote a script to `/tmp`.
- **agy refusals fail the run.** A `SUCCESS` result with denied actions and an empty response is reported as a failure (`denied_actions: …`), so the scheduler retries instead of accepting an empty review.
- **Rate limits** are recognised from the error text and reported as `rate_limited`: the scheduler pauses that harness (60 s, doubling, at most 15 min) and does not count an attempt.
- **agy** sometimes refuses a `ReadFile` (the refusal carries no path); the review run fails and the scheduler's retry passes (2 of 23 agy runs in the exit run). Later runs showed the cause in the activity log: the read before the refusal is the worktree's `.git` file (a pointer to the main repository, outside the workspace), or a file outside the folder. A tester that kept reading `.git` failed every attempt and escalated. Every agy run is now told not to read those (`AGY_READ_NOTE`), and a run that fails only on refused reads is resumed in the same conversation (up to twice, `AGY_REFUSED_READ_PROMPT` in `runAgent`) instead of failing.
- **Tested versions.** Claude Code 2.1.x and agy 1.5.x; `probe` notes when the installed version is outside the range.

## Phase 3 notes (observed 2026-12-13)

- **Claude Code sends one assistant record per content block** (seen in the Phase 3 exit run, December 2026), each repeating the whole message's usage. Summing usage per record overstated the live cost about 8x: an engineer run was stopped by the $2 budget at a real $0.23. The parser now keys usage by `message.id` and keeps the latest per message. The `result` record's `total_cost_usd` was never affected.

- **agy's sandbox cannot allow loopback sockets.** In `auto --sandbox` mode, `node` listening on 127.0.0.1 fails with `EPERM` (reproduced with a one-line probe). `--settings` accepts only known `settings.json` keys. The only sandbox ones are `enableTerminalSandbox` and `sandboxProxy` (an HTTP proxy for outbound requests), and neither permits a local listener. The binary has an internal `sandbox_allow_network` user setting, but `--settings` rejects it. Running without `--sandbox` would leave `auto` mode with no command checks, so Mozart keeps the sandbox. Tests that start a local server must run in a role on Claude Code (the tester, by default) or be marked as unrunnable in the review. Security reviews on agy read the code and run the other tests.
- **Tool advice for every role.** Every system prompt now says to write files with Write/Edit (not heredocs, `echo >`, `sed -i`), to read with the read tools, and not to `cd` (`TOOL_ADVICE` in `src/roles.ts`). These are the forms both harnesses' checks refused in the Phase 2 exit run.

## Phase 4 notes (observed 2026-12-13)

- **MCP for Claude Code runs.** Claude Code 2.1.346 takes `--mcp-config <file>` and `--strict-mcp-config` in print mode; with the second, only the servers in that file load, so the user's own MCP servers stay out of agent runs. Tools are named `mcp__<server>__<tool>`, and `--allowedTools mcp__mozart-memory` allows all of a server's tools. Mozart writes `runs/<id>/mcp.json` per run (the server gets `MOZART_RUN_ID` in its env) and sets `RunRequest.mcpConfig`. The server answers the protocol version the client sends.
- **agy has only a global MCP config** (`agy mcp`), with no per-run flag, so agy runs get no MCP server and keep the assembled context.
- **Engineers' git commands** now include `git rm` and `git mv` (`GIT_COMMANDS`). Without them a story that only deletes files stopped to ask for permission. The write check diffs with `--no-renames`, so a rename is seen as its delete and its add.

## Phase 5 notes (observed 2026-12-13)

- **Codex CLI 0.167.2** (`codex exec --json`, ChatGPT sign-in). Transcripts: `test/fixtures/transcripts/codex/`.
  - **`--ignore-user-config` is needed.** The user's `~/.codex/config.toml` can name a model or service tier the sign-in cannot use, which fails every run ("not supported when using Codex with a ChatGPT account"). The sign-in itself still comes from `CODEX_HOME`.
  - **`resume` rejects `-s`**, so the sandbox always goes in `-c sandbox_mode="…"`.
  - **The `workspace-write` sandbox refuses loopback listeners** (`EPERM`) unless `-c sandbox_workspace_write.network_access=true`. Mozart sets it for profiles with `build_test` shell, so tests that start a local server run on Codex (unlike agy).
  - **The sandbox keeps every `.git` directory read-only**, even with the repository's git directory in `writable_roots`: `git add` fails on `index.lock`. Codex agents are told not to commit (`CODEX_GIT_NOTE`), and the engine commits what an implement run leaves, as it always has. In a container (Docker isolation) Codex runs with `danger-full-access` and commits itself.
  - **MCP tool calls need approval**, and `approval_policy="never"` turns that into a refusal ("MCP tool call requires approval"). `-c mcp_servers.<name>.default_tools_approval_mode="approve"` approves a server's tools; Mozart sets it for its own memory server.
  - `developer_instructions` works as the system prompt; the warning item ("Model metadata … not found") is an `item` of type `error` and is not a failure; a failed turn is `error` + `turn.failed`.
- **OpenCode 2.5.1** (GitHub Copilot sign-in). Transcripts: `test/fixtures/transcripts/opencode/`.
  - **Per-run config through `OPENCODE_CONFIG_CONTENT`**, merged over the user's own config (`~/.opencode/opencode.json` in 2.x, which may set a default model and a global `AGENTS.md`; `--model` overrides the model). Permissions, the instructions file and MCP servers all go there.
  - **`--standalone`** runs without the shared background service, so parallel runs do not share state. The prompt is read from stdin.
  - **Bash permissions are glob rules where the last match wins**, so the catch-all `"*": "deny"` comes first. Refused calls come back as failed `tool_use` parts ("Permission denied: shell").
  - **There are no path rules for edits**, so writes are enforced after the run. In the contract test the planner wrote `src/app.ts` and Mozart reverted it.
  - **The system prompt goes in an `instructions` file** (written next to the run's transcript), which OpenCode appends to its own. The test instruction was followed.
  - **MCP tools are reached through OpenCode's `execute` code tool**, not as tools of their own. The memory server works.
  - **Cost is reported per step.** With Copilot it is a list price, not a bill, so the probe reports the cost basis as notional when the only providers are subscriptions.
  - **OpenCode keeps its sign-ins in a database** (`~/.local/share/opencode/opencode.db`) or the keychain, not in a file Mozart could copy into a container. So OpenCode runs stay on the host under Docker isolation.
  - **Local models.** A provider defined in the user's `opencode.json` (Ollama, LM Studio, any OpenAI-compatible server) works unchanged: OpenCode merges Mozart's per-run config on top of the user's, and since OpenCode runs on the host it reaches the server at `localhost`. Such a provider has no stored sign-in, so `probe` counts OpenCode as ready when `opencode auth list` shows a credential or, failing that, when `opencode models` lists any model.
- **GitHub Copilot CLI 1.0.127** (observed 2026-12-15, Copilot sign-in). Transcripts: `test/fixtures/transcripts/copilot/`.
  - **No system prompt flag that works on the first turn.** Custom instruction files (`COPILOT_CUSTOM_INSTRUCTIONS_DIRS`, `*.instructions.md` with `applyTo`) and a per-run custom agent (`--agent` with `--add-dir`) were loaded but not followed on the first turn. The system prompt goes in front of the prompt, as for agy; a resumed session already holds it.
  - **Resume works with `-p`:** `--resume=<id>` continues the session (the contract test recalls a word from the first run). `COPILOT_DISABLE_RESUME_AUTO_CD=1` stops it from switching to the session's recorded folder.
  - **Write rules take path globs**, checked against the file's real path: on macOS a rule for `/var/...` does not match `/private/var/...`, so Mozart resolves the worktree first. Mozart still checks writes after the run. Deny rules win over every allow.
  - **Shell rules name a command, not its arguments:** `shell(node --version:*)` matched nothing, `shell(node)` allows every node command, and npm, git and similar tools are matched with their subcommand (`shell(npm test)` allows `npm test` and not `npm install`). So an allow-list entry like `node bin/todo.js` allows any `node` command.
  - **The file-create tool needs an existing folder,** so roles that write may run `mkdir`.
  - **A refused call** comes back as a failed `tool.execution_complete` ("Permission denied because no interactive user response was available").
  - **Usage is in AI credits or premium requests,** not dollars, so the cost basis is unknown and runs are budgeted by output tokens. Each `assistant.message` carries its output tokens; `--usage-output-file` gives the run's input and output totals.
  - **No sign-in status command.** The probe runs `-p` with an unknown model: signed in, it fails with "Model … is not available" after fetching the model list, at no cost.
  - **Of its built-in GitHub MCP server only `web_search` is loaded** (`--add-github-mcp-tool web_search`, see "Web search"): Mozart does forge work itself. `GH_TOKEN` and `GITHUB_TOKEN` are not passed to runs, since either would replace the Copilot sign-in; `COPILOT_GITHUB_TOKEN` is.
  - **Runs stay on the host** under Docker isolation: the sign-in is in the system keychain.

## Phase 2 notes (observed 2026-12-13)

- **Claude Code resolves relative allow rules against the session's current directory**, which moves when the agent runs `cd` in Bash. In the Phase 2 exit run the Scrum Master ran `cd .mozart` and then every write to `.mozart/backlog/stories/` was refused, although `Edit(.mozart/backlog/**)` was allowed. Planner rules are now absolute: `Edit(//<run cwd>/<glob>)` (`//` marks an absolute path in Claude Code's rule syntax). `Write(...)` rules are not matched at all (the CLI warns); `Edit(...)` rules cover every file tool.
- **Planners' shell is read-only, and compound commands are refused.** Claude Code asks for approval (which print mode turns into a denial) for commands with `${…}` expansions, `cd` before a git command, or several operations where one is not allowed. Planner runs recover with Read/Glob/Grep, at the cost of a few wasted turns.
- **Per-run scratch directory.** `runRole` sets `TMPDIR` to `.mozart/runs/<id>/tmp` (gitignored) through `RunRequest.env` and deletes it after the run; the prompt tells agents to keep temporary files there.
- **Activity log.** Besides the raw transcript, `runRole` writes `runs/<id>/activity.jsonl`: messages joined from text deltas (flushed at a sentence boundary every few seconds), one line per tool call (`summarizeToolInput`: Claude Code's `command`/`file_path`/…, agy's `CommandLine`/`Path`/`TargetFile`), file changes, errors, and usage at most every 5 s. The dashboard's Activity view and the SSE stream read it.
