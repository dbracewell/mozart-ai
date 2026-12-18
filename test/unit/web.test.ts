// The dashboard's pure view-model functions (web/lib).
import { describe, expect, it } from "vitest";
import { boardColumns } from "../../web/lib/board.ts";
import {
  barPath,
  burndownGeometry,
  hbarPath,
  linear,
  niceMax,
  niceTicks,
  stepPath,
} from "../../web/lib/charts.ts";
import { describeEvent } from "../../web/lib/events.ts";
import { ago, duration, roleLabel, statusTone, tokens, usd } from "../../web/lib/format.ts";
import { gapY, layoutGraph, NODE_H, NODE_W } from "../../web/lib/layout.ts";
import { armLabel, byRole, costLabel, harnessLabel } from "../../web/lib/leaderboard.ts";
import { reach, sortProjects } from "../../web/lib/portfolio.ts";
import type { StoryCard, StoryStatus } from "../../web/lib/types.ts";

const card = (id: string, status: StoryStatus, extra: Partial<StoryCard> = {}): StoryCard => ({
  id,
  title: `Story ${id}`,
  status,
  estimate: 2,
  depends_on: [],
  needs: [],
  areas: [],
  awaiting_human: false,
  costUsd: 0,
  runs: 0,
  ...extra,
});

describe("format", () => {
  it("formats money, durations, tokens and ages", () => {
    expect(usd(1.234)).toBe("$1.23");
    expect(usd(undefined)).toBe("–");
    expect(duration(45_000)).toBe("45s");
    expect(duration(125_000)).toBe("2m 05s");
    expect(duration(3 * 3600_000 + 60_000)).toBe("3h 01m");
    expect(duration(50 * 3600_000)).toBe("2d 2h");
    expect(tokens(950)).toBe("950");
    expect(tokens(2500)).toBe("2.5k");
    expect(tokens(1_500_000)).toBe("1.5M");
    const now = Date.parse("2026-01-01T12:00:00Z");
    expect(ago("2026-01-01T11:59:55Z", now)).toBe("just now");
    expect(ago("2026-01-01T11:57:00Z", now)).toBe("3m ago");
    expect(roleLabel("security_engineer")).toBe("Security Engineer");
    expect(roleLabel("data_wrangler")).toBe("Data wrangler");
  });

  it("gives every status a tone", () => {
    expect(statusTone("done")).toBe("good");
    expect(statusTone("escalated")).toBe("critical");
    expect(statusTone("blocked")).toBe("warning");
    expect(statusTone("in_review")).toBe("active");
    expect(statusTone("ready")).toBe("neutral");
  });
});

describe("board", () => {
  it("groups a sprint's stories into columns, by id order", () => {
    const stories = [
      card("S-010", "done", { sprint: "sprint-01" }),
      card("S-002", "ready", { sprint: "sprint-01" }),
      card("S-003", "escalated", { sprint: "sprint-01" }),
      card("S-004", "merging", { sprint: "sprint-01" }),
      card("S-001", "in_progress", { sprint: "sprint-01" }),
      card("S-020", "ready", { sprint: "sprint-02" }),
    ];
    const cols = boardColumns(stories, "sprint-01");
    expect(Object.fromEntries(cols.map((c) => [c.key, c.stories.map((s) => s.id)]))).toEqual({
      ready: ["S-002"],
      doing: ["S-001"],
      stuck: ["S-003"],
      review: ["S-004"],
      done: ["S-010"],
    });
    expect(
      boardColumns(stories)
        .find((c) => c.key === "ready")!
        .stories.map((s) => s.id),
    ).toEqual(["S-002", "S-020"]);
  });
});

describe("graph layout", () => {
  it("places waves in columns and draws edges, marking the critical path", () => {
    const stories = [
      card("S-001", "done"),
      card("S-002", "ready"),
      card("S-003", "ready", { depends_on: ["S-001", "S-002"] }),
      card("S-004", "ready", { depends_on: ["S-003", "S-099"] }), // S-099: an earlier sprint
    ];
    const g = layoutGraph([["S-001", "S-002"], ["S-003"], ["S-004"]], stories, ["S-001", "S-003", "S-004"]);
    const at = Object.fromEntries(g.nodes.map((n) => [n.id, n]));
    expect(at["S-001"]!.x).toBe(at["S-002"]!.x);
    expect(at["S-002"]!.y).toBeGreaterThan(at["S-001"]!.y + NODE_H - 1);
    expect(at["S-003"]!.x).toBeGreaterThan(at["S-001"]!.x + NODE_W);
    expect(g.edges.map((e) => `${e.from}>${e.to}:${e.critical}`)).toEqual([
      "S-001>S-003:true",
      "S-002>S-003:false",
      "S-003>S-004:true",
    ]);
    expect(at["S-002"]!.critical).toBe(false);
    expect(g.width).toBeGreaterThanOrEqual(at["S-004"]!.x + NODE_W);
    expect(g.height).toBeGreaterThanOrEqual(at["S-002"]!.y + NODE_H);
    expect(g.waves.map((w) => w.label)).toEqual(["Wave 1", "Wave 2", "Wave 3"]);
  });

  it("routes an edge that skips a wave along a row gap, not behind the cards in between", () => {
    const stories = [
      card("S-001", "ready"),
      card("S-002", "ready", { depends_on: ["S-001"] }),
      card("S-005", "ready", { depends_on: ["S-001"] }),
      card("S-003", "ready", { depends_on: ["S-002"] }),
      card("S-004", "ready", { depends_on: ["S-001", "S-003"] }),
    ];
    const g = layoutGraph([["S-001"], ["S-002", "S-005"], ["S-003"], ["S-004"]], stories, []);
    const long = g.edges.find((e) => e.from === "S-001" && e.to === "S-004")!;
    const lane = /L([\d.]+),([\d.]+)/.exec(long.path)!;
    const laneY = Number(lane[2]);
    expect([0, 1, 2].map(gapY)).toContain(laneY);
    // no card in waves 2 and 3 spans the lane's height
    for (const n of g.nodes.filter((x) => x.wave === 1 || x.wave === 2))
      expect(laneY > n.y && laneY < n.y + n.h).toBe(false);
    // adjacent waves keep the plain curve
    expect(g.edges.find((e) => e.from === "S-001" && e.to === "S-002")!.path).not.toContain(" L");
  });
});

describe("charts", () => {
  it("scales and picks round ticks", () => {
    const s = linear([0, 10], [100, 0]);
    expect(s(0)).toBe(100);
    expect(s(5)).toBe(50);
    expect(niceTicks(0, 20, 4)).toEqual([0, 5, 10, 15, 20]);
    expect(niceTicks(0, 7, 4)).toEqual([0, 2, 4, 6]);
    expect(niceMax(19)).toBe(20);
    expect(niceMax(0.3)).toBe(0.5);
    expect(niceMax(0)).toBe(1);
  });

  it("draws step lines and bars with a rounded data end only", () => {
    expect(
      stepPath([
        { x: 0, y: 10 },
        { x: 5, y: 4 },
      ]),
    ).toBe("M0,10 H5 V4");
    const bar = barPath(10, 20, 30, 50);
    expect(bar.startsWith("M10,70 V24")).toBe(true); // square at the baseline (y=70)
    expect(barPath(0, 0, 10, 0)).toBe("");
    expect(hbarPath(0, 0, 2, 10)).toContain("H0");
  });

  it("lays out a burndown with a forecast to zero", () => {
    const t0 = Date.now() - 60 * 60_000;
    const iso = (m: number) => new Date(t0 + m * 60_000).toISOString();
    const g = burndownGeometry(
      [
        { at: iso(0), remaining: 10 },
        { at: iso(30), remaining: 6 },
      ],
      new Date(Date.now() + 60 * 60_000).toISOString(),
      400,
      200,
    );
    expect(g.points).toHaveLength(2);
    expect(g.points[1]!.y).toBe(g.y(6));
    expect(g.points[1]!.y).toBeGreaterThan(g.points[0]!.y); // fewer points left sit lower
    expect(g.forecast).toMatch(/^M[\d.]+,[\d.]+ L[\d.]+,[\d.]+$/);
    expect(g.forecast!.endsWith(`${g.x.range[1]},${g.y(0)}`)).toBe(true);
    expect(burndownGeometry([{ at: iso(0), remaining: 0 }], undefined, 400, 200).forecast).toBeUndefined();
  });
});

describe("events", () => {
  it("describes the events the feed shows and hides bookkeeping", () => {
    expect(
      describeEvent({
        seq: 1,
        ts: "",
        type: "story.status_changed",
        data: { from: "ready", to: "in_progress", reason: "engineer-1" },
      }),
    ).toBe("ready → in_progress (engineer-1)");
    expect(describeEvent({ seq: 2, ts: "", type: "engine.started" })).toBeUndefined();
    expect(describeEvent({ seq: 3, ts: "", type: "followup.recorded" })).toBe("followup recorded");
  });
});

describe("html templates", () => {
  it("keeps a space where a formatter wrapped text, and drops breaks between tags", async () => {
    const { normalizeTemplate } = await import("../../web/lib/template.ts");
    expect(normalizeTemplate(["<p>\n  Changed\n  ", "\n  </p>"])).toEqual(["<p> Changed ", " </p>"]); // as HTML: block layout collapses the leading space;
    expect(normalizeTemplate(["<div>\n  <h3>A</h3>\n  <p>", " ·\n  ", "</p>\n</div>"])).toEqual([
      "<div><h3>A</h3><p>",
      " · ",
      "</p></div>",
    ]);
    expect(normalizeTemplate(["them.\n   <a>x</a>"])).toEqual(["them. <a>x</a>"]);
  });
});

describe("activity text", () => {
  it("drops the result block and shortens worktree paths", async () => {
    const { activityText } = await import("../../web/lib/events.ts");
    expect(
      activityText("message", 'Done, tests pass.\n\n```json\n{ "status": "done", "summary": "x" }\n```'),
    ).toBe("Done, tests pass.");
    expect(activityText("message", '```json\n{"status":"done"}\n```')).toBe("(result block)");
    expect(activityText("message", "Here is data:\n```json\n[1, 2]\n```")).toContain("[1, 2]");
    expect(activityText("tool", "Read: /home/u/app/.worktrees/S-015/src/store.js")).toBe(
      "Read: src/store.js",
    );
    expect(activityText("tool", "Bash: cat '/a/b/.worktrees/S-1/x' && ls")).toBe("Bash: cat 'x' && ls");
  });
});

describe("tool summaries", () => {
  it("reads Claude Code and agy argument names", async () => {
    const { summarizeToolInput } = await import("../../src/workflow/activity.ts");
    expect(summarizeToolInput("Bash", { command: "npm test" })).toBe("Bash: npm test");
    expect(summarizeToolInput("run_command", { CommandLine: "npm test" })).toBe("run_command: npm test");
    expect(summarizeToolInput("read_file", { Path: "/r/src/a.js" })).toBe("read_file: /r/src/a.js");
  });
});

describe("time labels", () => {
  it("uses minutes, or seconds when minutes would repeat", async () => {
    const { timeLabels } = await import("../../web/lib/format.ts");
    const t0 = new Date(2026, 11, 13, 10, 40, 0).getTime();
    expect(timeLabels([t0, t0 + 120_000])).toEqual(["10:40", "10:42"]);
    expect(timeLabels([t0 + 10_000, t0 + 20_000])).toEqual(["10:40:10", "10:40:20"]);
  });
});

describe("PR labels", () => {
  it("names the state that matters to the human", async () => {
    const { prLabel } = await import("../../web/lib/pr.ts");
    const pr = {
      number: 4,
      url: "u",
      state: "open" as const,
      rollup: "pending" as const,
      review: "none" as const,
      checks: [],
    };
    expect(prLabel(pr)).toEqual({ text: "PR #4 · CI running", tone: "active" });
    expect(prLabel({ ...pr, rollup: "failure" }).tone).toBe("critical");
    expect(prLabel({ ...pr, rollup: "success", waiting: "review" }).text).toBe("PR #4 · your review");
    expect(prLabel({ ...pr, state: "merged" })).toEqual({ text: "PR #4 merged", tone: "good" });
    expect(prLabel({ ...pr, rollup: "none" }).text).toBe("PR #4 · no checks yet");
  });
});

describe("leaderboard labels", () => {
  it("labels harnesses, arms and costs with their basis", () => {
    expect(harnessLabel({ harness: "claude-code", model: "sonnet" })).toBe("claude-code · sonnet");
    expect(harnessLabel({ harness: "fake:/x/scenario.json", model: "" })).toBe("fake");
    expect(armLabel("claude-code/sonnet")).toBe("claude-code · sonnet");
    expect(armLabel("codex")).toBe("codex");
    expect(armLabel("fake:/tmp/d/.mozart/demo-scenario.json/gpt-5")).toBe("fake · gpt-5");
    expect(armLabel("opencode/github-copilot/claude-sonnet-5.5")).toBe(
      "opencode · github-copilot/claude-sonnet-5.5",
    );
    expect(costLabel(0.4, "notional")).toBe("$0.40 (list)");
    expect(costLabel(0.4, "billed")).toBe("$0.40");
    expect(costLabel(0.4, "mixed")).toBe("$0.40 (partial)");
    expect(costLabel(0, "unknown")).toBe("not reported");
    expect(costLabel(0, "none")).toBe("–");
  });

  it("groups rows by role, larger samples first", () => {
    const row = (role: string, harness: string, n: number) => ({
      key: `${role}|${harness}|`,
      role,
      harness,
      model: "",
      runs: n,
      n,
      tooFew: n < 5,
      outputTokens: 0,
      costUsd: 0,
      costBasis: "none" as const,
    });
    const g = byRole([
      row("engineer", "codex", 2),
      row("tester", "agy", 4),
      row("engineer", "claude-code", 7),
    ]);
    expect(g.map((x) => [x.role, x.rows.map((r) => r.harness)])).toEqual([
      ["engineer", ["claude-code", "codex"]],
      ["tester", ["agy"]],
    ]);
  });
});

describe("portfolio", () => {
  const p = (name: string, extra: Record<string, unknown> = {}) => ({
    dir: `/w/${name}`,
    shownDir: `/w/${name}`,
    name,
    storiesDone: 0,
    storiesTotal: 0,
    pointsDone: 0,
    pointsTotal: 0,
    needsYou: 0,
    sprintCostUsd: 0,
    projectCost: "-",
    projectCostUsd: 0,
    costBasis: "none" as const,
    ...extra,
  });

  it("puts projects that need you first, then the most recently active, broken ones last", () => {
    const rows = [
      p("broken", { error: "gone" }),
      p("quiet", { lastEventAt: "2026-12-13T09:00:00Z" }),
      p("waiting", { needsYou: 2, lastEventAt: "2026-12-13T08:00:00Z" }),
      p("busy", { lastEventAt: "2026-12-13T10:00:00Z" }),
    ];
    expect(sortProjects(rows).map((r) => r.name)).toEqual(["waiting", "busy", "quiet", "broken"]);
  });

  it("says how to reach each project", () => {
    expect(reach(p("a", { served: { port: 4600, url: "http://127.0.0.1:4600/" } }))).toMatchObject({
      tone: "good",
      href: "http://127.0.0.1:4600/",
    });
    expect(reach(p("b", { heldBy: "mozart run (pid 7)" }))).toMatchObject({
      text: "mozart run (pid 7) is running",
      command: "mozart serve --read-only --cwd /w/b",
    });
    expect(reach(p("c")).command).toBe("mozart serve --cwd /w/c");
    expect(reach(p("d", { error: "gone" }))).toMatchObject({ tone: "critical", text: "gone" });
  });
});

describe("sprint change form", () => {
  it("names the stories and follow-ups a request mentions", async () => {
    const { changeBody } = await import("../../web/lib/change.ts");
    expect(changeBody("  S-003 should also do u-7 and S-003 again ", ["S-001"])).toEqual({
      request: "S-003 should also do u-7 and S-003 again",
      stories: ["S-001", "S-003"],
      followUps: ["U-7"],
    });
    expect(changeBody("")).toEqual({ request: "", stories: [], followUps: [] });
  });

  it("is offered only when the sprint can change", async () => {
    const { changeBlocked } = await import("../../web/lib/change.ts");
    const serve = { mode: "serve", engine: "running" } as const;
    expect(changeBlocked(serve, { status: "started" })).toBeUndefined();
    expect(changeBlocked({ ...serve, mode: "read_only" }, { status: "started" })).toBe("read-only");
    expect(changeBlocked(serve, undefined)).toMatch(/no sprint/);
    expect(changeBlocked(serve, { status: "done" })).toMatch(/done/);
    expect(changeBlocked({ ...serve, changing: true }, { status: "planned" })).toMatch(/changing/);
  });
});
