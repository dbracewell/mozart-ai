import { describe, expect, it } from "vitest";
import { computeMetrics, fmtDuration } from "../../src/report/metrics.ts";
import { writeReport } from "../../src/report/report.ts";
import { nextStep, renderBoard, renderStatus, statusView } from "../../src/report/views.ts";
import { transition } from "../../src/workflow/story-machine.ts";
import { fakeProject, sprintProject } from "../helpers/project.ts";
import { story } from "../helpers/tmp.ts";

describe("status, board and report", () => {
  it("tells the human the next gate", async () => {
    const p = await fakeProject({ turns: [] });
    expect(nextStep(p.ledger, p.project)).toMatch(/mozart chat pm/);
  });

  it("lists what needs the human and draws the board", async () => {
    const p = await sprintProject({ turns: [] }, [
      { id: "S-001" },
      { id: "S-002" },
      { id: "S-003", depends_on: ["S-001"] },
    ]);
    const s1 = p.ledger.readStory("S-001");
    transition(p.ledger, s1, "escalated", "3 failed implement attempt(s)");
    const s2 = p.ledger.readStory("S-002");
    transition(p.ledger, s2, "in_progress");
    s2.questions = ["SQLite or JSON?"];
    s2.awaiting_human = true;
    transition(p.ledger, s2, "blocked");

    const m = computeMetrics(p.ledger);
    expect(m.counts).toMatchObject({ escalated: 1, blocked: 1, ready: 1 });
    expect(m.escalations).toBe(1);
    const out = renderStatus(statusView(p.ledger, p.project, m));
    expect(out).toMatch(/sprint-01 \(planned\): 0\/3 stories done/);
    expect(out).toMatch(/S-001 is escalated \(3 failed implement attempt\(s\)\) {2}→ {2}mozart retry S-001/);
    expect(out).toMatch(/S-002 asks: SQLite or JSON\?/);
    expect(out).toMatch(/S-003 waits on S-001/);
    expect(out).not.toMatch(/Next:/);

    const board = renderBoard(p.ledger.stories(), 150).split("\n");
    expect(board[0]).toMatch(/^Ready \(1\)\s+In progress \(0\).*Blocked \(2\)$/);
    expect(board[2]).toMatch(/S-003 Story S-003\s+S-001 \(!\) Story/);
    expect(board[3]).toMatch(/S-002 Story/);
  });

  it("writes a numbers-only report without the agent", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }]);
    const res = await writeReport(p.rt, p.team, { agent: false });
    expect(res).toMatchObject({ narrative: false });
    const text = p.ledger.readText(res.path.replace(/^\.mozart\//, ""));
    expect(text).toMatch(/\*\*Overall:\*\* Not started · 0\/1 stories done/);
    expect(text).toMatch(/cost not reported/);
    // a second report the same day gets its own file
    expect((await writeReport(p.rt, p.team, { agent: false })).path).toMatch(/-status-2\.md$/);
  });

  it("formats durations", () => {
    expect([
      fmtDuration(undefined),
      fmtDuration(4_000),
      fmtDuration(300_000),
      fmtDuration(7_500_000),
    ]).toEqual(["-", "4s", "5m", "2h05m"]);
  });

  it("ignores stories outside the sprint", async () => {
    const p = await sprintProject({ turns: [] }, [{ id: "S-001" }]);
    p.ledger.writeStory(story("S-009", { epic: "E-1" }));
    expect(computeMetrics(p.ledger).storiesTotal).toBe(1);
  });
});
