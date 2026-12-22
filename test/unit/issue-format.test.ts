import { describe, expect, it } from "vitest";
import { EpicSchema } from "../../src/ledger/schemas.ts";
import {
  epicHash,
  epicIssueBody,
  ISSUE_FIELDS,
  issueTitle,
  parseEpicIssue,
  parseStoryIssue,
  storyHash,
  storyIssueBody,
} from "../../src/workflow/issue-format.ts";
import { story } from "../helpers/tmp.ts";

const full = story("S-004", {
  title: "Export: CSV",
  description: "Adds export.\n\n### Acceptance criteria\n\nquoted from the brief\n\n```yaml\na: 1\n```",
  acceptance_criteria: ["one line", "two lines\n- with a nested item\n\n  and a gap", "uses `--csv`"],
  epic: "E-2",
  estimate: 3,
  depends_on: ["S-001"],
  areas: ["src/**"],
  needs: ["tester"],
  risk: "medium",
  follow_ups: ["U-1"],
});

describe("a story as an issue", () => {
  it("reads back what it wrote, whatever the text holds", () => {
    const body = storyIssueBody(full, "Part of #1. Depends on #2.");
    const p = parseStoryIssue(issueTitle(full), body);
    expect(p.error).toBeUndefined();
    for (const k of ISSUE_FIELDS) expect(p.value![k], k).toEqual(full[k]);
    expect(p.value!.id).toBe("S-004");
    expect(storyHash(p.value!)).toBe(storyHash(full));
  });

  it("does not take status, line endings or the links for a change of text", () => {
    const h = storyHash(full);
    expect(storyHash({ ...full, status: "done", review_cycles: 2 } as typeof full)).toBe(h);
    const web = storyIssueBody(full, "Depends on #9.").replace(/\n/g, "\r\n");
    expect(storyHash(parseStoryIssue(issueTitle(full), web).value!)).toBe(h);
    expect(storyHash({ ...full, estimate: 5 })).not.toBe(h);
  });

  it("takes what people write: task lists, star bullets, defaults for missing fields", () => {
    const p = parseStoryIssue(
      "S-010 Dark mode",
      "Please.\n\n## Acceptance criteria\n- [ ] toggles\n* [x] persists\n\n### Planning\n```yaml\nestimate: 2\n```\nthanks!",
    );
    expect(p.value).toMatchObject({
      id: "S-010",
      title: "Dark mode",
      description: "Please.",
      acceptance_criteria: ["toggles", "persists"],
      roles: ["engineer"],
      depends_on: [],
    });
  });

  it("says what is wrong with one it cannot read", () => {
    const body = storyIssueBody(full);
    expect(parseStoryIssue("Export", body).error).toMatch(/title does not start with a story id/);
    expect(parseStoryIssue("S-004: x", "just text").error).toMatch(/Planning/);
    expect(parseStoryIssue("S-004: x", "### Planning\n```yaml\nestimate: 1\n```").error).toMatch(/criteria/);
    expect(parseStoryIssue("S-004: x", body.replace("estimate: 3", "estimate: lots")).error).toMatch(
      /estimate/,
    );
    expect(parseStoryIssue("S-004: x", body.replace("estimate: 3", "estimate: [")).error).toMatch(/YAML/);
  });
});

it("an epic reads back too", () => {
  const e = EpicSchema.parse({ id: "E-1", title: "Core", description: "All of it.", features: ["F-1"] });
  const p = parseEpicIssue(issueTitle(e), epicIssueBody(e));
  expect(p.value).toEqual(e);
  expect(epicHash(p.value!)).toBe(epicHash(e));
});
