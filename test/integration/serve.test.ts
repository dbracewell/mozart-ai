// Phase 2 M3: `mozart serve` — API, commands waking the engine, SSE, read-only, CSRF, CLI forwarding.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { LAYOUT } from "../../src/ledger/ledger.ts";
import { Serve, forwardToServe } from "../../src/server/serve.ts";
import { buildState, type DashboardState } from "../../src/server/state.ts";
import { WEB_DIR, stripped } from "../../src/server/static.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { fakeProject, sprintProject, type FakeProject } from "../helpers/project.ts";
import { RESULT_DONE, tempDir } from "../helpers/tmp.ts";

const block = (o: Record<string, unknown>) => "```json\n" + JSON.stringify(o) + "\n```";
const eng = (id: string): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [{ write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
  final: RESULT_DONE({ summary: `built ${id}` }),
});
const permissionTurn: FakeTurn = {
  when: "# Story S-001:",
  once: true,
  steps: [],
  final: block({
    status: "blocked",
    summary: "needs chmod",
    questions: ["bin/todo.js must be executable"],
    permission_requests: ["chmod +x bin/todo.js"],
  }),
};

let servers: Serve[] = [];
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
});

async function start(p: FakeProject, opts: ConstructorParameters<typeof Serve>[2] = {}): Promise<Serve> {
  const s = new Serve(p.rt, p.team, { port: 0, pollMs: 50, ...opts });
  servers.push(s);
  await s.start();
  return s;
}

const get = async <T = unknown>(s: Serve, path: string): Promise<T> => {
  const r = await fetch(new URL(path, s.url));
  if (!r.ok) throw new Error(`${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
};

const post = (s: Serve, cmd: string, body: unknown, token = s.token) =>
  fetch(new URL(`/api/${cmd}`, s.url), {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { "x-mozart-token": token } : {}) },
    body: JSON.stringify(body),
  });

async function until<T>(f: () => Promise<T> | T, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out; last value: ${JSON.stringify(v).slice(0, 500)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("mozart serve", () => {
  it("changes a running sprint: the Scrum Master pulls in a story and the engine builds it", async () => {
    const slow: FakeTurn = { ...eng("S-001"), steps: [{ sleepMs: 1200 }, ...eng("S-001").steps!] };
    const smChange: FakeTurn = {
      when: "The human wants to change",
      steps: [],
      final: RESULT_DONE({ summary: "pulled in S-002" }),
    };
    const p = await sprintProject(
      { turns: [slow, eng("S-002"), smChange] },
      [
        { id: "S-001", areas: ["src/a/"] },
        { id: "S-002", areas: ["src/b/"] },
      ],
      { project: { workflow: { sprint_points: 2 } } },
    );
    expect(p.ledger.currentSprint()!.stories).toEqual(["S-001"]);
    const s = await start(p);
    await until(
      () => get<DashboardState>(s, "/api/state"),
      (st) => st.serve.engine === "running",
    );
    expect((await post(s, "change", {})).status).toBe(400);
    expect((await post(s, "change", { request: "do S-002 now", stories: ["S-002"] })).status).toBe(200);
    expect((await post(s, "change", { request: "again" })).status).toBe(409);
    const st = await until(
      () => get<DashboardState>(s, "/api/state"),
      (x) => x.stories.find((c) => c.id === "S-002")?.status === "done" && !x.serve.changing,
    );
    expect(st.serve.message ?? "").not.toMatch(/failed/);
    expect(p.ledger.sprints()[0]!.stories).toEqual(["S-001", "S-002"]);
  });

  it("writes the PM report from the dashboard", async () => {
    const p = await fakeProject({
      turns: [
        {
          when: "status report",
          steps: [],
          final: "## Summary\nAll merged.\n\n" + RESULT_DONE({ summary: "report" }),
        },
      ],
    });
    const s = await start(p);
    expect((await post(s, "report", {})).status).toBe(200);
    expect((await post(s, "report", {})).status).toBe(409);
    const st = await until(
      () => get<DashboardState>(s, "/api/state"),
      (v) => !v.serve.reporting && /Wrote/.test(v.serve.message ?? ""),
    );
    const path = /Wrote (\S+?)\.?$/m.exec(st.serve.message!)![1]!;
    expect(readFileSync(join(p.ledger.repo, ".mozart", path.replace(/^\.mozart\//, "")), "utf8")).toMatch(
      /Status/,
    );
  });

  it("shows review runs as current work (they are not the story's active run)", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }]);
    const id = p.ledger.newRunId();
    p.ledger.writeRun({
      id,
      kind: "review",
      role: "tester",
      agent: "tester",
      harness: "agy",
      story: "S-001",
      cwd: ".worktrees/S-001",
      started_at: new Date().toISOString(),
    } as Parameters<typeof p.ledger.writeRun>[0]);
    const st = buildState(p.ledger, p.project, p.team, { mode: "serve", engine: "running" });
    expect(st.team.find((a) => a.name === "tester")?.current).toEqual({
      story: "S-001",
      kind: "review",
      run: id,
    });
    expect(st.stories.find((s) => s.id === "S-001")?.active).toEqual({
      run: id,
      kind: "review",
      agent: "tester",
    });
  });

  it("keeps a failed plan in Needs you until the next attempt", async () => {
    const p = await fakeProject({ turns: [] });
    const s = await start(p);
    expect((await post(s, "plan", {})).status).toBe(200);
    // The engine loop runs again after planning; the failure must not be replaced by its message.
    const st = await until(
      () => get<DashboardState>(s, "/api/state"),
      (v) => !v.serve.planning && v.needsYou.some((n) => n.kind === "planning"),
    );
    const item = st.needsYou.find((n) => n.kind === "planning");
    expect(item).toMatchObject({
      kind: "planning",
      next: false,
      message: expect.stringMatching(/no features yet/),
    });
    await new Promise((r) => setTimeout(r, 200));
    expect((await get<DashboardState>(s, "/api/state")).needsYou.map((n) => n.kind)).toContain("planning");
    expect((await post(s, "plan", {})).status).toBe(200);
    const again = await until(
      () => get<DashboardState>(s, "/api/state"),
      (v) => !v.serve.planning,
    );
    expect(again.needsYou.filter((n) => n.kind === "planning")).toHaveLength(1);
  });

  it("runs the sprint, shows what needs the human, and resumes on a dashboard command", async () => {
    const p = await sprintProject(
      { turns: [permissionTurn, { ...eng("S-001"), when: "needs more work" }, eng("S-002")] },
      [{ id: "S-001" }, { id: "S-002" }],
    );
    const s = await start(p);
    expect(p.ledger.lockOwner()).toMatchObject({ command: "serve", port: s.port, token: s.token });

    const blocked = await until(
      () => get<DashboardState>(s, "/api/state"),
      (st) => st.needsYou.length > 0 && st.serve.engine === "idle",
    );
    expect(blocked.needsYou[0]).toMatchObject({
      kind: "permission",
      story: "S-001",
      commands: ["chmod +x bin/todo.js"],
    });
    expect(blocked.stories.find((x) => x.id === "S-002")).toMatchObject({
      status: "done",
      sprint: "sprint-01",
    });
    expect(blocked.team.some((a) => a.runs > 0)).toBe(true);

    // activity was recorded for the runs
    const run = p.ledger.runs().find((r) => r.story === "S-002")!;
    const detail = await get<{ activity: { type: string }[] }>(s, `/api/runs/${run.id}`);
    expect(Array.isArray(detail.activity)).toBe(true);

    const res = await post(s, "allow", { story: "S-001" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { message: string }).message).toMatch(/Allowed chmod/);
    const done = await until(
      () => get<DashboardState>(s, "/api/state"),
      (st) => st.stories.every((x) => x.status === "done"),
    );
    expect(done.needsYou).toEqual([]);
    expect(p.ledger.events().some((e) => e.type === "human.command" && e.data?.command === "allow")).toBe(
      true,
    );

    const story = await get<{ story: { id: string }; runs: unknown[]; stat?: string }>(
      s,
      "/api/stories/S-001",
    );
    expect(story.story.id).toBe("S-001");
    expect(story.runs.length).toBe(2);
  });

  it("streams ledger events and run activity over SSE", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            ...eng("S-001"),
            steps: [
              { sleepMs: 300 },
              { emit: "text", text: "Writing the file." },
              { emit: "tool", name: "Bash", input: { command: "ls -la" } },
              ...eng("S-001").steps,
            ],
          },
        ],
      },
      [{ id: "S-001" }],
    );
    const s = await start(p, { engine: false });
    const ctrl = new AbortController();
    const res = await fetch(new URL("/api/stream", s.url), { signal: ctrl.signal });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    let text = "";
    const reading = (async () => {
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
        if (done) return;
        text += new TextDecoder().decode(value);
      }
    })();
    await until(
      () => s.hub.clientCount,
      (n) => n === 1,
    );
    await new Engine(p.rt, p.team).run();
    await until(
      () => text,
      (t) => t.includes('"to":"done"') && t.includes("event: activity"),
    );
    expect(text).toContain("event: ledger");
    await until(
      () => text,
      (t) => t.includes('"text":"Bash: ls -la"') && t.includes('"text":"Writing the file."'),
    );
    ctrl.abort();
    await reading;
  });

  it("refuses commands without the token, from other hosts, and in read-only mode", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }]);
    const s = await start(p, { engine: false });
    expect((await post(s, "pause", {}, "")).status).toBe(403);
    expect((await post(s, "pause", {}, "wrong")).status).toBe(403);
    expect((await post(s, "nonsense", {})).status).toBe(404);
    const bad = await post(s, "answer", { story: "S-001" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toMatch(/answer is required/);
    const html = await (await fetch(s.url)).text();
    expect(html).toContain(s.token);
    expect(html).toContain('"preact":"/vendor/preact.js"');
    // DNS rebinding: a request naming another host is refused
    const { request } = await import("node:http");
    const status = await new Promise<number>((resolve) => {
      request(
        { host: "127.0.0.1", port: s.port, path: "/api/state", headers: { host: "evil.example" } },
        (r) => resolve(r.statusCode ?? 0),
      ).end();
    });
    expect(status).toBe(403);
    await s.close();
    servers = [];

    // read-only next to a `mozart run` holding the lock
    const lockFile = p.ledger.path(LAYOUT.lock);
    writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, command: "run", since: "now" }));
    await expect(start(p)).rejects.toThrow(/use `mozart serve --read-only`/);
    const ro = await start(p, { readOnly: true });
    const html2 = await (await fetch(ro.url)).text();
    expect(html2).not.toContain(s.token);
    expect((await post(ro, "pause", {}, "")).status).toBe(403);
    expect((await get<DashboardState>(ro, "/api/state")).serve.mode).toBe("read_only");
    rmSync(lockFile);
  });

  it("forwards CLI commands to a running serve", async () => {
    const p = await sprintProject({ turns: [eng("S-001")] }, [{ id: "S-001" }]);
    expect(await forwardToServe(p.ledger, "pause", {})).toBeUndefined(); // no serve: the CLI acts itself
    const s = await start(p, { engine: false });
    // a second Ledger, as another process would have
    const { Ledger } = await import("../../src/ledger/ledger.ts");
    const other = new Ledger(p.repo);
    // the owner check skips our own pid; pretend to be another process
    const owner = other.lockOwner()!;
    expect(owner.port).toBe(s.port);
    const fwd = await fetch(new URL("/api/pause", s.url), {
      method: "POST",
      headers: { "x-mozart-token": owner.token!, "x-mozart-source": "cli" },
    });
    expect(fwd.status).toBe(200);
    expect((await get<DashboardState>(s, "/api/state")).serve.engine).toBe("paused");
    const again = await post(s, "approve", { gate: "sprint" });
    expect(again.status).toBe(200);
  });

  it("serves docs, learnings and follow-ups, and only known documents", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }]);
    const s = await start(p, { engine: false });
    const docs = await get<{ path: string; group: string }[]>(s, "/api/docs");
    expect(docs.map((d) => d.path)).toEqual(expect.arrayContaining(["product/features.md"]));
    const features = docs.find((d) => d.path.endsWith("features.md"))!;
    expect((await get<{ text: string }>(s, `/api/docs/${features.path}`)).text).toMatch(/F-1/);
    expect((await fetch(new URL("/api/docs/project.yaml", s.url))).status).toBe(404);
    expect((await fetch(new URL("/api/docs/..%2F..%2Fpackage.json", s.url))).status).toBe(404);
    expect(await get(s, "/api/learnings")).toEqual([]);
    expect(await get(s, "/api/follow-ups")).toEqual([]);
    expect((await fetch(new URL("/web/../package.json", s.url))).status).toBe(404);
    expect((await fetch(new URL("/vendor/nope.js", s.url))).status).toBe(404);
    const js = await fetch(new URL("/vendor/htm.js", s.url));
    expect(js.headers.get("content-type")).toMatch(/javascript/);
  });

  it("serves every web/*.ts as valid JavaScript", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : [],
      );
    const all = files(WEB_DIR);
    expect(all.length).toBeGreaterThan(0);
    const tmp = tempDir();
    for (const f of all) {
      const js = stripped(f);
      expect(js.length).toBe(readFileSync(f, "utf8").length); // strip mode keeps positions
      const out = join(tmp, `${all.indexOf(f)}.mjs`);
      writeFileSync(out, js);
      const r = spawnSync(process.execPath, ["--check", out], { encoding: "utf8" });
      expect(r.status, `${f}: ${r.stderr}`).toBe(0);
    }
  });
});
