import { describe, expect, it } from "vitest";
import { promoteBody, storyPrBody } from "../../src/git/pr-body.ts";
import { SprintSchema } from "../../src/ledger/schemas.ts";
import { story } from "../helpers/tmp.ts";

const issue = (number: number) => ({ number, url: `https://x/issues/${number}`, status: "done" });

describe("PR bodies", () => {
  it("a story PR closes the story's mirrored issue", () => {
    const input = { runs: [], integration: "mozart/integration", requireReview: false };
    expect(storyPrBody({ ...input, story: story("S-001", { issue: issue(7) }) })).toMatch(/^Closes #7$/m);
    expect(storyPrBody({ ...input, story: story("S-001") })).not.toMatch(/Closes/);
  });

  it("the promote PR closes the done stories' issues", () => {
    const sprint = SprintSchema.parse({
      id: "sprint-01",
      stories: ["S-001", "S-002", "S-003"],
      waves: [],
      points: 6,
    });
    const body = promoteBody({
      sprint,
      stories: [
        story("S-001", { status: "done", issue: issue(3) }),
        story("S-002", { status: "done", issue: issue(4) }),
        story("S-003", { status: "in_progress", issue: issue(5) }),
      ],
      integration: "mozart/integration",
      main: "main",
    });
    expect(body).toMatch(/^Closes #3, Closes #4$/m);
    expect(body).not.toMatch(/#5/);
  });
});
