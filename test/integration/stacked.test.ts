// Stacked branches (workflow.dependency_policy: after_done, docs/04 "Dependency policy"): a story starts on its
// dependency's branch once that one is implemented, and merges after it with only its own commits.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { FakeTurn } from "../../bin/mozart-fake-harness.ts";
import { Engine } from "../../src/workflow/engine.ts";
import { sprintProject, type FakeProject, type StorySpec } from "../helpers/project.ts";
import { RESULT_DONE } from "../helpers/tmp.ts";

const OPTS = { files: { "README.md": "toy\n", "check.sh": "test ! -e FAIL\n" }, testCommand: "sh check.sh" };
const STACKED = { ...OPTS, project: { workflow: { dependency_policy: "after_done" } } };

const eng = (id: string): FakeTurn => ({
  when: `# Story ${id}:`,
  steps: [{ write: `src/${id}.txt`, content: `${id}\n` }, { commit: `${id}: implement` }],
  final: RESULT_DONE({ summary: `built ${id}` }),
});
/** A slow tester, so a dependency stays in review while its dependent could start. */
const TESTER: FakeTurn = {
  when: "Role: Tester",
  steps: [{ sleepMs: 1500 }],
  final: RESULT_DONE({ summary: "ok", verdict: "pass", findings: [] }),
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

/** When the story's first implement run started, and when the story merged. */
function times(p: FakeProject, id: string): { started: number; merged: number } {
  const run = p.ledger.runs().find((r) => r.kind === "implement" && r.story === id)!;
  const merged = p.ledger.events().find((e) => e.type === "merge.merged" && e.story === id)!;
  return { started: Date.parse(run.started_at), merged: Date.parse(merged.ts) };
}

const CHAIN: StorySpec[] = [
  { id: "S-001", needs: ["tester"] },
  { id: "S-002", depends_on: ["S-001"], needs: ["tester"] },
];

describe("stacked branches", () => {
  it("starts a story on its dependency's branch while that one is in review, and merges it after", async () => {
    const p = await sprintProject({ turns: [TESTER, eng("S-001"), eng("S-002")] }, CHAIN, STACKED);
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    expect(times(p, "S-002").started).toBeLessThan(times(p, "S-001").merged);
    expect(times(p, "S-002").merged).toBeGreaterThan(times(p, "S-001").merged);

    const s2 = p.ledger.readStory("S-002");
    // its own work only, though its branch held S-001's too
    expect(s2.files_changed).toEqual(["src/S-002.txt"]);
    expect(s2.stacked_on).toBeUndefined();
    const ev = p.ledger.events().filter((e) => e.story === "S-002");
    expect(ev.find((e) => e.type === "story.stacked")?.data).toMatchObject({ on: "S-001" });
    expect(ev.find((e) => e.type === "story.unstacked")?.data).toMatchObject({ ok: true });
    // the review saw only S-002's change
    const review = p.ledger.runs().find((r) => r.kind === "review" && r.story === "S-002")!;
    const prompt = readFileSync(join(p.ledger.runDir(review.id), "prompt.md"), "utf8");
    expect(prompt).toContain("src/S-002.txt");
    expect(prompt).not.toContain("src/S-001.txt");
    expect(git(p.repo, "log", "--format=%s", "mozart/integration").split("\n").slice(0, 2)).toEqual([
      "S-002: implement",
      "S-001: implement",
    ]);
  });

  it("replays only the story's own commits after its dependency was squash-merged through a PR", async () => {
    const p = await sprintProject({ turns: [TESTER, eng("S-001"), eng("S-002")] }, CHAIN, {
      ...STACKED,
      forge: { checks: [{ outcomes: ["success"] }] },
    });
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    expect(times(p, "S-002").started).toBeLessThan(times(p, "S-001").merged);
    const forge = p.forge!;
    expect(
      forge
        .state()
        .prs.slice(0, 2)
        .map((x) => x.state),
    ).toEqual(["MERGED", "MERGED"]);
    expect(forge.git("log", "--format=%s", "-2", "mozart/integration").split("\n")).toEqual([
      "S-002: Story S-002 (#2)",
      "S-001: Story S-001 (#1)",
    ]);
    // S-002's squash commit carries its file only: S-001's commits were not replayed
    expect(forge.git("show", "--name-only", "--format=", "mozart/integration")).toBe("src/S-002.txt");
  });

  it("does not stack on two unmerged dependencies, nor on a branch without a merged one, and waits for merges when the option is off", async () => {
    const two: StorySpec[] = [
      { id: "S-001", needs: ["tester"] },
      { id: "S-002", needs: ["tester"] },
      { id: "S-003", depends_on: ["S-001", "S-002"] },
    ];
    const p = await sprintProject(
      { turns: [TESTER, eng("S-001"), eng("S-002"), eng("S-003")] },
      two,
      STACKED,
    );
    expect((await new Engine(p.rt, p.team).run()).status).toBe("done");
    // Not while both are unmerged. Nor once the first merges: the other's branch was cut before that
    // merge, so it lacks the first one's work (the round 2 exit run: S-047 on S-044 without S-046).
    const last = Math.max(times(p, "S-001").merged, times(p, "S-002").merged);
    expect(times(p, "S-003").started).toBeGreaterThan(last);
    expect(p.ledger.events().filter((e) => e.type === "story.stacked")).toEqual([]);

    const off = await sprintProject({ turns: [TESTER, eng("S-001"), eng("S-002")] }, CHAIN, OPTS);
    expect((await new Engine(off.rt, off.team).run()).status).toBe("done");
    expect(times(off, "S-002").started).toBeGreaterThan(times(off, "S-001").merged);
  });
});
