// Phase 4: the project's memory (docs/08-shared-memory.md).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { Ledger } from "../../src/ledger/ledger.ts";
import type { PromptNote } from "../../src/ledger/schemas.ts";
import { LedgerIndex } from "../../src/ledger/index.ts";
import { learningTags, overlap, similarLearning } from "../../src/memory/learnings.ts";
import { ftsQuery, sections } from "../../src/memory/search.ts";
import { Serve } from "../../src/server/serve.ts";
import { runRetro } from "../../src/workflow/retro.ts";
import { runRole } from "../../src/workflow/runner.ts";
import { aboutOf, buildRepoMap, renderRepoMap, symbolsOf } from "../../src/memory/repo-map.ts";
import { scrub } from "../../src/util/redact.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { sprintProject } from "../helpers/project.ts";
import { RESULT_DONE, story, tempRepo } from "../helpers/tmp.ts";

const eng = (id: string, extra: Partial<FakeTurn> = {}): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [
    { write: `src/${id}.js`, content: `// ${id}'s module.\nexport function run${id.slice(2)}() {}\n` },
    { commit: `${id}: implement` },
  ],
  final: RESULT_DONE({ summary: `built ${id}` }),
  ...extra,
});

describe("learnings pipeline", () => {
  it("scrubs secrets and the home path, and marks near-duplicates of accepted learnings", () => {
    expect(scrub("token=abcdef1234567890 at /home/me/x", "/home/me")).toBe("token=[REDACTED] at ~/x");
    expect(scrub("use ghp_" + "a".repeat(30))).toBe("use [REDACTED]");
    const l = new Ledger(tempRepo());
    l.ensureLayout();
    l.addLearnings(["Tests run with node --test from the repo root"], "R-1", []);
    l.setLearningStatus(["L-1"], "accepted");
    const [dup, other] = l.addLearnings(
      ["Run tests with `node --test` from the repo root", "The store writes atomically through a temp file"],
      "R-2",
      [],
    );
    expect(dup!.similar_to).toBe("L-1");
    expect(other!.similar_to).toBeUndefined();
    expect(overlap("a b c", "x y z")).toBe(0);
    expect(similarLearning("unrelated text entirely", l.learnings())).toBeUndefined();
  });

  it("tags a story run's learnings with the story, epic, areas and reviewer role; planning ones with their kind", () => {
    const s = story("S-004", { epic: "E-2", areas: ["src/store.js"] });
    expect(learningTags({ story: s, kind: "implement", role: "engineer" })).toEqual([
      "S-004",
      "E-2",
      "src/store.js",
    ]);
    expect(learningTags({ story: s, kind: "review", role: "tester" })).toEqual([
      "S-004",
      "E-2",
      "src/store.js",
      "tester",
    ]);
    expect(learningTags({ kind: "design", role: "tech_manager" })).toEqual(["design", "tech_manager"]);
  });

  it("puts accepted learnings and the repo map in the next story's prompt, records them, and the retro can retire one", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Run the retro for sprint-01",
            steps: [{ write: ".mozart/reports/sprint-01-retro.md", content: "# Retro\n" }],
            final: RESULT_DONE({
              decisions: [
                { id: "L-1", decision: "retire", reason: "the helper moved" },
                { id: "L-2", decision: "retire", reason: "not accepted: ignored" },
              ],
            }),
          },
          eng("S-001", { final: RESULT_DONE({ learnings: ["Story modules export one run function each"] }) }),
          eng("S-002"),
        ],
      },
      [
        { id: "S-001", areas: ["src/"] },
        { id: "S-002", depends_on: ["S-001"], areas: ["src/"], title: "Another story module run function" },
      ],
      { project: { workflow: { retro: true }, memory: { learnings_auto_accept: true } } },
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    const runs = p.ledger.runs().filter((r) => r.kind === "implement");
    const second = runs.find((r) => r.story === "S-002")!;
    const prompt = readFileSync(join(p.ledger.runDir(second.id), "prompt.md"), "utf8");
    expect(prompt).toContain("Story modules export one run function each");
    expect(prompt).toMatch(/## Repository map[^\n]*\n\n- src\/S-001\.js — S-001's module\. \[run001\]/);
    const ctx = JSON.parse(readFileSync(join(p.ledger.runDir(second.id), "context.json"), "utf8"));
    expect(ctx.learnings).toEqual(["L-1"]);
    expect(ctx.repo_map).toHaveLength(1);
    expect(p.ledger.learnings()[0]).toMatchObject({
      id: "L-1",
      status: "retired",
      reason: "the helper moved",
    });
    expect(p.ledger.learnings()[0]!.tags).toEqual(["S-001", "E-1", "src/"]);
    expect(p.ledger.events().find((e) => e.type === "retro.done")?.data).toMatchObject({ retired: 1 });
    const retroPrompt = readFileSync(
      join(p.ledger.runDir(p.ledger.runs().find((r) => r.kind === "retro")!.id), "prompt.md"),
      "utf8",
    );
    expect(retroPrompt).toMatch(/- L-1 \(in 1 prompts\) \[S-001, E-1, src\/\]: Story modules export/);
  });
});

describe("repo map", () => {
  it("finds exported symbols and the leading comment", () => {
    expect(
      symbolsOf(
        "a.ts",
        "export async function load() {}\nexport class Store {}\nexport const X = 1;\nfunction hidden() {}\nexport default Store;\n",
      ),
    ).toEqual(["load", "Store", "X"]);
    expect(symbolsOf("m.py", "def run():\n  pass\nclass Thing:\n  def inner(self): pass\n")).toEqual([
      "run",
      "Thing",
    ]);
    expect(symbolsOf("m.go", "func (s *S) Get() {}\nfunc helper() {}\ntype Store struct{}\n")).toEqual([
      "Get",
      "Store",
    ]);
    expect(aboutOf("#!/usr/bin/env node\n// The CLI entry point.\n")).toBe("The CLI entry point.");
    expect(aboutOf("// eslint-disable-next-line\nx")).toBeUndefined();
    expect(aboutOf('"""Parses the config."""\n')).toBe("Parses the config.");
  });

  it("maps a branch from git objects, areas first, without .mozart files, within the cap", async () => {
    const repo = tempRepo();
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".mozart"), { recursive: true });
    writeFileSync(join(repo, "src", "store.js"), "// Keeps todos on disk.\nexport class Store {}\n");
    writeFileSync(join(repo, "src", "api.js"), "export function handler() {}\n");
    writeFileSync(join(repo, ".mozart", "project.yaml"), "project: x\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "files"], { cwd: repo });
    const map = await buildRepoMap(repo, "HEAD");
    expect(map.files.map((f) => f.path)).not.toContain(".mozart/project.yaml");
    const text = renderRepoMap(map, ["src/store.js"], 4000);
    expect(text.split("\n")[0]).toBe("- src/store.js — Keeps todos on disk. [Store]");
    expect(text).toContain("- src/api.js [handler]");
    const tight = renderRepoMap(map, [], 420);
    expect(tight).toMatch(/more files\. Directories: \.\/ \(\d+\), src\/ \(2\)/);
  });
});

describe("search over the project's memory", () => {
  it("splits markdown into sections and builds safe FTS queries", () => {
    expect(sections("# Title\nintro\n## A\na text\n### B\nb text\n")).toEqual([
      ["Title", "intro"],
      ["A", "a text"],
      ["B", "b text"],
    ]);
    expect(ftsQuery('the "quoted" body-limit AND or NEAR(x)')).toBe('"quoted" OR "body-limit" OR "near"');
    expect(ftsQuery("a an of")).toBe("");
  });

  it("indexes the ledger, weights kinds and leaves out the story's own documents", () => {
    const l = new Ledger(tempRepo());
    l.ensureLayout();
    l.writeStory(
      story("S-001", {
        status: "done",
        title: "Body limit for uploads",
        summary: "Added a 1 MiB body limit",
        reviews: [
          {
            at: "2026-12-13T00:00:00Z",
            cycle: 0,
            role: "security_engineer",
            agent: "s",
            run: "R-1",
            verdict: "pass",
            summary: "",
            findings: ["the body limit is not tested with chunked uploads"],
          },
        ],
      }),
    );
    l.addLearnings(["The body limit lives in src/http-util.js"], "R-2", ["S-001"]);
    l.setLearningStatus(["L-1"], "accepted");
    l.addLearnings(["A rejected body limit note"], "R-2", []);
    l.writeText(
      "product/decisions/ADR-0001-limits.md",
      "# ADR-0001: Request limits\nBodies are capped at 1 MiB.\n",
    );
    l.writeText(
      "design/architecture.md",
      "# Arch\n## Limits\nThe body limit is 1 MiB.\n## Storage\nFiles.\n",
    );
    const idx = LedgerIndex.open(l, { memory: true });
    const hits = idx.search("body limit");
    expect(hits.map((h) => `${h.kind}:${h.ref}`).sort()).toEqual([
      "decision:ADR-0001",
      "design:architecture.md#Limits",
      "finding:S-001/security_engineer/0.1",
      "learning:L-1",
      "story:S-001",
    ]);
    const rank = (k: string) => hits.findIndex((h) => h.kind === k);
    expect(rank("learning")).toBeLessThan(rank("design"));
    expect(
      idx
        .search("body limit", { exclude: ["S-001"] })
        .map((h) => h.kind)
        .sort(),
    ).toEqual(["decision", "design", "learning"]);
    expect(idx.search("body limit", { kinds: ["decision"] })[0]!.title).toBe("ADR-0001: Request limits");
    idx.close();
  });

  it("gives the next story the findings reviewers made on a related one, and serves /api/search", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Role: Security Engineer",
            steps: [],
            final: RESULT_DONE({ verdict: "pass", findings: ["[low] the parser trusts header sizes"] }),
          },
          { when: "Role: Tester", steps: [], final: RESULT_DONE({ verdict: "pass" }) },
          eng("S-001"),
          eng("S-002"),
        ],
      },
      [
        { id: "S-001", needs: ["security_engineer"], title: "Parse request headers" },
        { id: "S-002", depends_on: ["S-001"], title: "Limit request header sizes in the parser" },
      ],
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    const second = p.ledger.runs().find((r) => r.kind === "implement" && r.story === "S-002")!;
    const prompt = readFileSync(join(p.ledger.runDir(second.id), "prompt.md"), "utf8");
    expect(prompt).toContain("### What reviewers found on related stories");
    expect(prompt).toContain("- S-001 (security engineer): [low] the parser trusts header sizes");
    expect(prompt).toContain("### Similar finished stories\n\n- S-001 Parse request headers");
    const ctx = JSON.parse(readFileSync(join(p.ledger.runDir(second.id), "context.json"), "utf8"));
    expect(ctx.findings).toEqual(["S-001/security_engineer/0.1"]);

    const serve = new Serve(p.rt, p.team, { port: 0, engine: false });
    await serve.start();
    try {
      const res = await fetch(new URL("/api/search?q=header+sizes&kind=finding", serve.url));
      const hits = (await res.json()) as { ref: string }[];
      expect(hits.map((h) => h.ref)).toEqual(["S-001/security_engineer/0.1"]);
    } finally {
      await serve.close();
    }
  });
});

describe("mozart-memory MCP server", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- JSON-RPC replies, checked field by field
  async function session(repo: string, runId: string, messages: object[]): Promise<Record<number, any>> {
    const { spawn } = await import("node:child_process");
    const bin = new URL("../../bin/mozart-memory-mcp.ts", import.meta.url).pathname;
    const child = spawn(process.execPath, ["--no-warnings", bin, "--repo", repo], {
      env: { ...process.env, MOZART_RUN_ID: runId },
      stdio: ["pipe", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stdin.end(messages.map((m) => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n");
    await new Promise((r) => child.on("close", r));
    return Object.fromEntries(
      out
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l))
        .map((m) => [m.id, m]),
    );
  }

  it("speaks MCP over stdio: tools, search, stories, decisions, and proposals into the run", async () => {
    const l = new Ledger(tempRepo());
    l.ensureLayout();
    l.writeStory(
      story("S-001", {
        status: "done",
        title: "Store todos atomically",
        summary: "Atomic writes via rename",
      }),
    );
    l.addLearnings(["Writes go through a temp file and rename"], "R-0", ["S-001"]);
    l.setLearningStatus(["L-1"], "accepted");
    l.writeText("product/decisions/ADR-0002-storage.md", "# ADR-0002: Storage\nOne JSON file.\n");
    const runId = "R-000007";
    mkdirSync(l.runDir(runId), { recursive: true });
    const call = (id: number, name: string, args: object) => ({
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const r = await session(l.repo, runId, [
      {
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      call(3, "search_memory", { query: "temp file rename", limit: 3 }),
      call(4, "get_story", { id: "S-001" }),
      call(5, "get_decision", { ref: "ADR-0002" }),
      call(6, "propose_learning", {
        text: "Tests inject fs failures through the fs option",
        tags: ["testing"],
      }),
      call(7, "get_story", { id: "S-999" }),
      { id: 8, method: "no/such" },
    ]);
    expect(r[1].result).toMatchObject({
      protocolVersion: "2025-11-25",
      serverInfo: { name: "mozart-memory" },
    });
    expect(r[2].result.tools.map((t: { name: string }) => t.name)).toEqual([
      "search_memory",
      "get_story",
      "get_decision",
      "list_learnings",
      "propose_learning",
    ]);
    const text = (id: number) => r[id].result.content[0].text as string;
    expect(text(3)).toContain("[learning] L-1\nWrites go through a temp file and rename");
    expect(text(4)).toMatch(/^S-001: Store todos atomically \[done\]/);
    expect(text(4)).toContain("Engineer's summary: Atomic writes via rename");
    expect(text(5)).toBe("# ADR-0002: Storage\nOne JSON file.\n");
    expect(text(6)).toMatch(/^Recorded\./);
    expect(r[7].result).toMatchObject({ isError: true, content: [{ text: "no story S-999" }] });
    expect(r[8].error.code).toBe(-32601);
    const proposed = readFileSync(join(l.runDir(runId), "proposed-learnings.jsonl"), "utf8");
    expect(JSON.parse(proposed)).toEqual({
      text: "Tests inject fs failures through the fs option",
      tags: ["testing"],
    });
    const log = readFileSync(join(l.runDir(runId), "mcp.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    expect(log.map((e) => [e.tool, e.ok])).toEqual([
      ["search_memory", true],
      ["get_story", true],
      ["get_decision", true],
      ["propose_learning", true],
      ["get_story", false],
    ]);
  });

  it("is passed to Claude Code alone, with its tools allowed", async () => {
    const { claudeArgs } = await import("../../src/harness/claude-code.ts");
    const { PROFILES } = await import("../../src/harness/profiles.ts");
    for (const permissions of [PROFILES.engineer, PROFILES.planner]) {
      const a = claudeArgs({ cwd: "/w", prompt: "p", permissions, timeoutSec: 60, mcpConfig: "/r/mcp.json" });
      expect(a.join(" ")).toContain("--mcp-config /r/mcp.json --strict-mcp-config");
      const tools = a.slice(a.indexOf("--allowedTools") + 1, a.indexOf("--mcp-config"));
      expect(tools).toContain("mcp__mozart-memory");
    }
    expect(
      claudeArgs({ cwd: "/w", prompt: "p", permissions: PROFILES.engineer, timeoutSec: 60 }),
    ).not.toContain("--mcp-config");
  });

  it("moves learnings proposed during a run into the pending queue with the run's tags", async () => {
    const p = await sprintProject(
      {
        turns: [
          eng("S-001", {
            steps: [
              { write: "src/S-001.js", content: "x\n" },
              {
                write: "../../.mozart/runs/R-000001/proposed-learnings.jsonl",
                content: '{"text":"Proposed via MCP","tags":["mcp"]}\n',
              },
              { commit: "S-001: implement" },
            ],
          }),
        ],
      },
      [{ id: "S-001", areas: ["src/"] }],
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    const run = p.ledger.runs().find((r) => r.kind === "implement")!;
    expect(run.id).toBe("R-000001");
    expect(p.ledger.learnings()).toMatchObject([
      {
        text: "Proposed via MCP",
        status: "pending",
        source: "R-000001",
        tags: ["S-001", "E-1", "src/", "mcp"],
      },
    ]);
  });
});

describe("prompt notes", () => {
  it("keeps the newest approved notes for a role within the cap", async () => {
    const { roleNotes } = await import("../../src/memory/prompt-notes.ts");
    const note = (
      id: string,
      role: string,
      text: string,
      status: PromptNote["status"] = "approved",
    ): PromptNote => ({
      id,
      role,
      text,
      reason: "",
      source: "R-1",
      status,
      created: "",
    });
    const r = roleNotes(
      [
        note("P-1", "engineer", "a".repeat(60)),
        note("P-2", "tester", "for the tester"),
        note("P-3", "engineer", "b".repeat(60)),
        note("P-4", "engineer", "pending one", "pending"),
        note("P-5", "engineer", "c".repeat(60)),
      ],
      "engineer",
      130,
    );
    expect(r.ids).toEqual(["P-3", "P-5"]);
    expect(r.dropped).toEqual(["P-1"]);
    expect(r.text).toMatch(/^## Notes for this project\n\n.*\n- b{60}\n- c{60}$/);
    expect(roleNotes([], "engineer")).toEqual({ text: "", ids: [], dropped: [] });
  });

  it("goes from the retro, through the human's approval, into the role's next system prompt; a later retro retires it", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Run the retro for sprint-01",
            once: true,
            steps: [{ write: ".mozart/reports/sprint-01-retro.md", content: "# Retro\n" }],
            final: RESULT_DONE({
              prompt_notes: [
                { role: "engineer", text: "Run the linter before finishing.", reason: "lint failed twice" },
                { role: "astronaut", text: "Not a role here.", reason: "" },
              ],
            }),
          },
          {
            when: "Run the retro for sprint-01",
            steps: [],
            final: RESULT_DONE({ retire_notes: [{ id: "P-1", reason: "lint is in the test command now" }] }),
          },
          // Plays only if the approved note reached the system prompt.
          {
            when: "Always run npm run lint before you finish",
            steps: [],
            final: RESULT_DONE({ summary: "saw the note" }),
          },
          eng("S-001"),
        ],
      },
      [{ id: "S-001" }],
      { project: { workflow: { retro: true } } },
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    expect(p.ledger.promptNotes()).toMatchObject([
      { id: "P-1", role: "engineer", status: "pending", reason: "lint failed twice", sprint: "sprint-01" },
    ]);

    const serve = new Serve(p.rt, p.team, { port: 0, engine: false });
    await serve.start();
    try {
      const st = (await (await fetch(new URL("/api/state", serve.url))).json()) as {
        promptNotesPending: number;
      };
      expect(st.promptNotesPending).toBe(1);
      const res = await fetch(new URL("/api/prompt-notes", serve.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-mozart-token": serve.token },
        body: JSON.stringify({
          approve: ["P-1"],
          text: { "P-1": "Always run npm run lint before you finish." },
        }),
      });
      expect(((await res.json()) as { message: string }).message).toBe("Approved 1, rejected 0, retired 0.");
    } finally {
      await serve.close();
    }
    expect(p.ledger.promptNotes()[0]).toMatchObject({
      status: "approved",
      text: "Always run npm run lint before you finish.",
    });

    const engineer = p.team.agents.find((a) => a.role === "engineer")!;
    const run = await runRole(p.rt, { kind: "implement", agent: engineer, cwd: p.repo, prompt: "Anything." });
    expect(run.result.agentResult?.summary).toBe("saw the note");
    expect(JSON.parse(readFileSync(join(p.ledger.runDir(run.record.id), "context.json"), "utf8"))).toEqual({
      prompt_notes: ["P-1"],
    });

    await runRetro(p.rt, p.team, p.ledger.currentSprint()!);
    expect(p.ledger.promptNotes()[0]).toMatchObject({
      status: "retired",
      note: "lint is in the test command now",
    });
  });
});
