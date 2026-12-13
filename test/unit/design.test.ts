import { describe, expect, it } from "vitest";
import { citedSections, designExcerpt, splitSections } from "../../src/context/design.ts";

const filler = (n: number) => "Lorem ipsum dolor sit amet. ".repeat(n);
const DESIGN = [
  "# Architecture: demo",
  "",
  "Intro paragraph.",
  "## 1. Stack",
  filler(20),
  "## 5. Components",
  "### 5.2 `src/store.js` (F-2)",
  "The store keeps todos in a JSON file.",
  "### 5.7 CLI: `bin/todo.js` + `src/cli/*` (F-4)",
  filler(20),
  "## 6. Testing approach",
  "Use node:test.",
  "```md",
  "# not a heading inside a fence",
  "```",
  "## 8. Sprint 2",
  "### 8.3 Validation changes, `src/validate.js` (E-5, E-6)",
  "Validate tags.",
  "### 8.5 List filters (E-6)",
  "Filters.",
  "### 8.8 Error cases",
  "Return 400.",
  "### 8.9 Risks",
  filler(200),
].join("\n");

describe("design excerpt", () => {
  it("splits sections, ignoring headings inside code fences", () => {
    const { preamble, sections } = splitSections(DESIGN);
    expect(preamble).toBe("");
    expect(sections.map((s) => s.number ?? s.heading)).toEqual([
      "Architecture: demo",
      "1",
      "5",
      "5.2",
      "5.7",
      "6",
      "8",
      "8.3",
      "8.5",
      "8.8",
      "8.9",
    ]);
    expect(sections.find((s) => s.number === "6")!.text).toContain("# not a heading inside a fence");
  });

  it("reads citations", () => {
    expect([...citedSections("see architecture §8.3 and §8.8, and section 5.2")].sort()).toEqual([
      "5.2",
      "8.3",
      "8.8",
    ]);
    expect([...citedSections("sections 8.3, 8.5 & 8.8")].sort()).toEqual(["8.3", "8.5", "8.8"]);
    expect(citedSections("version 8.3 of node").size).toBe(0);
  });

  it("sends a short design whole", () => {
    const story = { epic: "E-6", areas: [], description: "", acceptance_criteria: [] };
    expect(designExcerpt("# A\nshort", story, 1000, "/p")).toBe("# A\nshort");
  });

  it("sends the outline and the sections the story needs when the design is long", () => {
    const story = {
      epic: "E-6",
      areas: ["src/store.js", "test/filters.test.js"],
      description: "Implement the error cases (see §8.8).",
      acceptance_criteria: ["works"],
    };
    const out = designExcerpt(DESIGN, story, 2000, "/repo/.mozart/design/architecture.md");
    expect(out).toContain("/repo/.mozart/design/architecture.md");
    expect(out).toContain("- 8.9 Risks"); // the outline lists every section
    const picked = out.split("### Sections for this story")[1]!;
    expect(picked).toContain("Validate tags."); // tagged E-6
    expect(picked).toContain("Filters."); // tagged E-6
    expect(picked).toContain("Return 400."); // cited
    expect(picked).toContain("The store keeps todos"); // its file
    expect(picked).toContain("Use node:test."); // it writes tests
    expect(picked).not.toContain("Lorem"); // 1., 5.7 and 8.9 are not its sections
  });

  it("names relevant sections that did not fit", () => {
    const story = { epic: undefined, areas: [], description: "see §8.9 and §8.3", acceptance_criteria: [] };
    const out = designExcerpt(DESIGN, story, 1000, "/p");
    expect(out).toContain("Validate tags.");
    expect(out).toMatch(/Also relevant but not included \(too long\): 8\.9 Risks/);
  });
});
