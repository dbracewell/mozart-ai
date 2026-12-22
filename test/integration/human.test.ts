import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "../../src/workflow/engine.ts";
import {
  answerStory,
  cancelStory,
  HumanCommandError,
  markDone,
  retryStory,
} from "../../src/workflow/human.ts";
import { sprintProject } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

describe("human commands", () => {
  it("retries an escalated story with fresh attempts and a note, and cancels with dependents named", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "Look in lib/",
            steps: [{ write: "src/a.txt", content: "a" }, { commit: "S-001: done right" }],
            final: RESULT_DONE(),
          },
          { when: "# Story S-001:", steps: [], final: "no result block" },
        ],
      },
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }, { id: "S-003", depends_on: ["S-002"] }],
      { project: { workflow: { max_retries: 0 } } },
    );
    await new Engine(p.rt, p.team).run();
    expect(p.ledger.readStory("S-001").status).toBe("escalated");
    expect(() => answerStory(p.ledger, "S-001", "x")).toThrow(HumanCommandError);

    await retryStory(p.ledger, "S-001", "Look in lib/ for the helper.");
    const s = p.ledger.readStory("S-001");
    expect(s).toMatchObject({ status: "ready", attempts: [] });
    await new Engine(p.rt, p.team).run();
    expect(p.ledger.readStory("S-001").status).toBe("done");
    // retry clears attempts, but the metrics count from the status history (S-001 before the
    // retry, and S-002, which no turn serves)
    const { computeMetrics } = await import("../../src/report/metrics.ts");
    expect(computeMetrics(p.ledger)).toMatchObject({ failedAttempts: 2, escalations: 2 });

    const msg = await cancelStory(p.ledger, p.project, "S-002");
    expect(msg).toMatch(/S-003/);
    expect(p.ledger.readStory("S-002").status).toBe("cancelled");
    expect(existsSync(join(p.repo, ".worktrees/S-002"))).toBe(false);
    expect(
      p.ledger
        .events()
        .filter((e) => e.type === "human.intervention")
        .map((e) => e.data?.kind),
    ).toEqual(["retry", "cancel"]);
  });

  it("marks a cancelled story done, so the stories that depend on it start and know why", async () => {
    const p = await sprintProject(
      {
        turns: [
          {
            when: "# Story S-002:",
            steps: [{ write: "src/b.txt", content: "b" }, { commit: "S-002: b" }],
            final: RESULT_DONE(),
          },
        ],
      },
      [{ id: "S-001" }, { id: "S-002", depends_on: ["S-001"] }],
    );
    expect(() => markDone(p.ledger, "S-001")).toThrow(/is ready: .*mozart cancel S-001 first/);
    expect(await cancelStory(p.ledger, p.project, "S-001")).toMatch(/mozart done S-001/);
    const stuck = await new Engine(p.rt, p.team).run();
    expect(stuck.status).toBe("needs_you");
    expect(stuck.needsYou.join()).toMatch(/S-002 waits on S-001 \(cancelled\) .*mozart done S-001/);

    expect(markDone(p.ledger, "S-001", "It is in lib/a.ts.")).toBe(
      "S-001 is done. No longer held up by it: S-002.",
    );
    expect(() => markDone(p.ledger, "S-001")).toThrow(/is done/);
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    expect(p.ledger.readStory("S-002").status).toBe("done");
    const run = p.ledger.runs().find((r) => r.story === "S-002")!;
    const prompt = readFileSync(join(p.ledger.runDir(run.id), "prompt.md"), "utf8");
    expect(prompt).toContain("Mozart merged no code for it. It is in lib/a.ts.");

    const { computeMetrics } = await import("../../src/report/metrics.ts");
    expect(computeMetrics(p.ledger)).toMatchObject({ storiesDone: 2, storiesTotal: 2, firstPassRate: 1 });
  });
});
