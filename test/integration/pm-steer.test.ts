// Phase 2 M5: the PM conversation (discover → steer), PM chat through `mozart serve`, notifications.
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { PmConversation } from "../../src/chat/pm-conversation.ts";
import { harnessTurnRunner } from "../../src/chat/pm-chat.ts";
import { FakeAdapter } from "../../src/harness/fake.ts";
import { LAYOUT } from "../../src/ledger/ledger.ts";
import { Notifier, notificationFor } from "../../src/notify.ts";
import { Serve } from "../../src/server/serve.ts";
import type { DashboardState } from "../../src/server/state.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { fakeProject, sprintProject } from "../helpers/project.ts";
import { tempDir, tempRepo, writeScenario } from "../helpers/tmp.ts";

const block = (o: Record<string, unknown>) => "```json\n" + JSON.stringify(o) + "\n```";
const FEATURES = "# Features\n## F-1 Add todos (must)\n- adds a todo\n";

const interview: FakeTurn[] = [
  {
    when: "Start the product interview",
    steps: [],
    final: `What problem are we solving?\n\n${block({ status: "needs_input", summary: "asking", questions: ["What problem?"] })}`,
  },
  {
    when: "Wrap up now",
    steps: [
      { write: ".mozart/product/vision.md", content: "# Vision\nTodos.\n" },
      { write: ".mozart/product/features.md", content: FEATURES },
    ],
    final: `Written; please approve.\n\n${block({ status: "done", summary: "drafted" })}`,
  },
];
const steerStatus: FakeTurn = {
  when: "How is it going[\\s\\S]*Current facts from Mozart",
  steps: [],
  final: `Two stories are done.\n\n${block({ status: "done", summary: "answered" })}`,
};
const steerChange: FakeTurn = {
  when: "Add tags",
  steps: [
    { write: ".mozart/product/features.md", content: `${FEATURES}## F-2 Tags (should)\n- todos have tags\n` },
  ],
  final: `I added F-2 Tags. Please approve the features again.\n\n${block({ status: "done", summary: "added F-2" })}`,
};

let servers: Serve[] = [];
afterEach(async () => {
  for (const s of servers) await s.close();
  servers = [];
});

async function until<T>(f: () => Promise<T> | T, ok: (v: T) => boolean, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out; last value: ${JSON.stringify(v).slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("PM conversation", () => {
  it("interviews, drafts, then steers: answers from the facts and changes the features", async () => {
    const repo = tempRepo();
    const sc = writeScenario(tempDir(), { turns: [...interview, steerStatus, steerChange] });
    const conv = new PmConversation(repo, harnessTurnRunner({ repo, adapter: new FakeAdapter(sc) }), {
      facts: () => "Numbers: 2 stories done",
    });
    expect(conv.defaultMode()).toBe("discover");
    expect(await conv.send(undefined)).toMatchObject({
      status: "asked",
      reply: "What problem are we solving?",
    });
    expect(await conv.send("Forgetting tasks", { wrapUp: true })).toMatchObject({ status: "drafted" });
    expect(conv.state()).toMatchObject({ mode: "steer", drafted: true, turns: 2 });

    expect(await conv.send("How is it going?")).toMatchObject({ status: "replied", files: [] });
    const changed = await conv.send("Add tags to todos");
    expect(changed).toMatchObject({ status: "changed", files: [".mozart/product/features.md"] });
    expect(readFileSync(join(repo, ".mozart/product/features.md"), "utf8")).toMatch(/F-2 Tags/);

    // stored, and readable by another process (the dashboard)
    const again = new PmConversation(repo, async () => ({
      ok: false,
      finalText: "",
      usage: { inputTokens: 0, outputTokens: 0 },
      violations: [],
    }));
    const msgs = again.messages();
    expect(msgs.map((m) => m.role)).toEqual(["system", "pm", "human", "pm", "human", "pm", "human", "pm"]);
    expect(msgs.at(-1)).toMatchObject({ role: "pm", files: [".mozart/product/features.md"] });
    expect(msgs.at(-1)!.text).not.toMatch(/```json/);
    expect(again.state()!.session).toBeTruthy();
  });

  it("reports a failed turn without losing the conversation", async () => {
    const repo = tempRepo();
    const sc = writeScenario(tempDir(), { turns: [{ steps: [], final: "no result block" }] });
    const conv = new PmConversation(repo, harnessTurnRunner({ repo, adapter: new FakeAdapter(sc) }));
    const t = await conv.send("hello");
    expect(t.status).toBe("failed");
    expect(conv.messages().at(-1)).toMatchObject({ role: "system" });
    expect(conv.messages().at(-1)!.text).toMatch(/The PM run failed/);
  });
});

describe("PM chat in mozart serve", () => {
  it("runs a dashboard turn as a recorded PM run, and a feature change re-arms G1", async () => {
    const p = await sprintProject({ turns: [steerChange] }, [{ id: "S-001" }]);
    const s = new Serve(p.rt, p.team, { port: 0, pollMs: 50, engine: false });
    servers.push(s);
    await s.start();
    const post = (cmd: string, body: unknown) =>
      fetch(new URL(`/api/${cmd}`, s.url), {
        method: "POST",
        headers: { "content-type": "application/json", "x-mozart-token": s.token },
        body: JSON.stringify(body),
      });
    const before = await (await fetch(new URL("/api/chat", s.url))).json();
    expect(before).toMatchObject({ state: { mode: "steer", turns: 0 }, messages: [], busy: false });

    const r = await post("chat", { text: "Add tags to todos" });
    expect(await r.json()).toMatchObject({ message: "The PM is thinking..." });
    const chat = await until(
      async () =>
        (await (await fetch(new URL("/api/chat", s.url))).json()) as {
          busy: boolean;
          messages: { role: string; run?: string }[];
        },
      (c) => !c.busy && c.messages.some((m) => m.role === "pm"),
    );
    const pm = chat.messages.find((m) => m.role === "pm")!;
    expect(p.ledger.readRun(pm.run!)).toMatchObject({ kind: "pm", role: "program_manager", status: "done" });
    expect(p.ledger.events().some((e) => e.type === "features.changed")).toBe(true);
    const st = (await (await fetch(new URL("/api/state", s.url))).json()) as DashboardState;
    expect(st.needsYou[0]).toMatchObject({ kind: "gate", gate: "features" });
    expect(st.gates.featuresChangedSinceApproval).toBe(true);
    // the running sprint is not stalled by the change
    expect(st.gates.sprintApproved).toBe(true);
    expect((await post("chat", {})).status).toBe(400);
  });
});

describe("notifications", () => {
  it("maps events to notifications", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }]);
    const ev = (type: string, data: Record<string, unknown> = {}, story?: string) => ({
      seq: 99,
      ts: "",
      type,
      story,
      data,
    });
    expect(
      notificationFor(
        ev("story.needs_human", { reason: "permission", commands: ["chmod +x a"] }, "S-001"),
        p.ledger,
        p.project,
      ),
    ).toMatchObject({
      trigger: "needs_human",
      title: "S-001 Story S-001",
      text: "needs permission to run chmod +x a",
    });
    expect(
      notificationFor(
        ev("story.needs_human", { reason: "question", questions: ["Which?"] }, "S-001"),
        p.ledger,
        p.project,
      )!.text,
    ).toBe("asks: Which?");
    expect(notificationFor(ev("sprint.done", { sprint: "sprint-01" }), p.ledger, p.project)).toMatchObject({
      trigger: "sprint_done",
      title: "sprint-01 is done",
    });
    expect(
      notificationFor(ev("budget.exceeded", { scope: "sprint", spent: 41, limit: 40 }), p.ledger, p.project)!
        .title,
    ).toBe("Sprint budget reached");
    expect(notificationFor(ev("run.finished"), p.ledger, p.project)).toBeUndefined();
    // G1 pending after the features change
    p.ledger.writeText(LAYOUT.features, `${FEATURES}## F-2 More\n`);
    expect(notificationFor(ev("features.changed"), p.ledger, p.project)).toMatchObject({ trigger: "gate" });
  });

  it("sends each one once, to the desktop and a webhook, filtered by `on`", async () => {
    const got: { body: Record<string, unknown> }[] = [];
    const hook = createServer((req: IncomingMessage, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        got.push({ body: JSON.parse(b) as Record<string, unknown> });
        res.end("ok");
      });
    });
    await new Promise<void>((r) => hook.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
    try {
      const p = await fakeProject(
        { turns: [] },
        { project: { notifications: { desktop: true, webhook: url, on: ["needs_human", "sprint_done"] } } },
      );
      const desk: string[] = [];
      const n = new Notifier(p.ledger, p.project, {
        url: "http://127.0.0.1:4600/",
        desktop: async (t, x) => void desk.push(`${t}: ${x}`),
      });
      const ev = { seq: 5, ts: "", type: "sprint.done", data: { sprint: "sprint-01" } };
      expect(await n.event(ev)).toBeDefined();
      expect(await n.event({ ...ev, seq: 6 })).toBeUndefined(); // same sprint: once
      expect(
        await n.event({ seq: 7, ts: "", type: "report.written", data: { path: "reports/x.md" } }),
      ).toBeUndefined(); // not in `on`
      expect(desk).toEqual(["Mozart · sprint-01 is done: Read the report, then plan the next sprint."]);
      expect(got).toHaveLength(1);
      expect(got[0]!.body).toMatchObject({ trigger: "sprint_done", project: p.project.project });
      expect(String(got[0]!.body.text)).toMatch(
        /sprint-01 is done: Read the report.* <http:\/\/127\.0\.0\.1:4600\/\|open>/,
      );
    } finally {
      hook.close();
    }
  });

  it("notifies from mozart serve when a story needs the human", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "# Story S-001:",
            steps: [],
            final: block({
              status: "blocked",
              summary: "x",
              questions: ["q"],
              permission_requests: ["make deploy"],
            }),
          },
        ],
      },
      [{ id: "S-001" }],
      { project: { notifications: { desktop: true } } },
    );
    const desk: string[] = [];
    const s = new Serve(p.rt, p.team, {
      port: 0,
      pollMs: 50,
      engine: false,
      notifier: { desktop: async (t, x) => void desk.push(`${t}: ${x}`) },
    });
    servers.push(s);
    await s.start();
    await new Engine(p.rt, p.team).run();
    await until(
      () => desk,
      (d) => d.length > 0,
    );
    expect(desk[0]).toBe("Mozart · S-001 Story S-001: needs permission to run make deploy");
    expect(existsSync(join(p.repo, ".mozart/chat"))).toBe(false); // no chat started
  });
});
