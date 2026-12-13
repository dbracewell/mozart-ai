import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Engine } from "../../src/workflow/engine.ts";
import { answerStory, cancelStory, HumanCommandError, retryStory } from "../../src/workflow/human.ts";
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
});
