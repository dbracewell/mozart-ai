import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isAllowedWrite, PROFILES, writeViolations } from "../../src/harness/profiles.ts";
import { filterEnv } from "../../src/harness/process.ts";
import { tempRepo } from "../helpers/tmp.ts";

describe("permission profiles", () => {
  it("planner may only write planning areas", () => {
    expect(isAllowedWrite(PROFILES.planner, ".mozart/product/features.md")).toBe(true);
    expect(isAllowedWrite(PROFILES.planner, "src/index.ts")).toBe(false);
    expect(isAllowedWrite(PROFILES.planner, ".mozart-result.json")).toBe(true);
  });

  it("reviewer may write tests only", () => {
    expect(isAllowedWrite(PROFILES.reviewer, "test/a.ts")).toBe(true);
    expect(isAllowedWrite(PROFILES.reviewer, "src/a.test.ts")).toBe(true);
    expect(isAllowedWrite(PROFILES.reviewer, "src/a.ts")).toBe(false);
  });

  it("detects violations including untracked and committed files", async () => {
    const repo = tempRepo();
    mkdirSync(join(repo, ".mozart/product"), { recursive: true });
    writeFileSync(join(repo, ".mozart/product/vision.md"), "v");
    writeFileSync(join(repo, "README.md"), "changed");
    writeFileSync(join(repo, "new.ts"), "x");
    expect(await writeViolations(repo, PROFILES.planner)).toEqual(["README.md", "new.ts"]);
  });
});

describe("filterEnv", () => {
  it("keeps base vars and allowed prefixes only", () => {
    const env = filterEnv(
      { PATH: "/bin", SECRET_TOKEN: "x", ANTHROPIC_API_KEY: "k", HOME: "/h" },
      ["ANTHROPIC_"],
      {
        EXTRA: "1",
      },
    );
    expect(env).toEqual({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "k", EXTRA: "1" });
  });
});
