import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LedgerIndex } from "../../src/ledger/index.ts";
import { LAYOUT, Ledger, LedgerError } from "../../src/ledger/ledger.ts";
import { canTransition, transition, TransitionError } from "../../src/workflow/story-machine.ts";
import { story, tempDir } from "../helpers/tmp.ts";

function ledger(): Ledger {
  const l = new Ledger(tempDir());
  l.ensureLayout();
  return l;
}

describe("Ledger", () => {
  it("round-trips stories and lists them in natural id order", () => {
    const l = ledger();
    for (const id of ["S-10", "S-2", "S-1"])
      l.writeStory(story(id, { depends_on: id === "S-10" ? ["S-2"] : [] }));
    expect(l.storyIds()).toEqual(["S-1", "S-2", "S-10"]);
    expect(l.readStory("S-10")).toMatchObject({ id: "S-10", depends_on: ["S-2"], status: "draft" });
    expect(readdirSync(l.path(LAYOUT.stories)).some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  it("rejects invalid story files with the path and field", () => {
    const l = ledger();
    appendFileSync(l.storyPath("S-1"), "id: S-1\ntitle: x\nestimate: 2\nacceptance_criteria: []\n");
    expect(() => l.readStory("S-1")).toThrow(LedgerError);
    expect(() => l.readStory("S-1")).toThrow(/acceptance_criteria/);
  });

  it("appends events with increasing seq and survives a torn last line", () => {
    const l = ledger();
    l.appendEvent("a");
    l.appendEvent("b", { story: "S-1", data: { x: 1 } });
    appendFileSync(l.path(LAYOUT.events), '{"seq":3,"ts":"2026');
    const fresh = new Ledger(l.repo);
    expect(fresh.events().map((e) => [e.seq, e.type])).toEqual([
      [1, "a"],
      [2, "b"],
    ]);
    expect(fresh.appendEvent("c").seq).toBe(3);
  });

  it("allocates distinct run ids", () => {
    const l = ledger();
    const ids = [l.newRunId(), l.newRunId(), l.newRunId()];
    expect(ids).toEqual(["R-000001", "R-000002", "R-000003"]);
  });

  it("refuses a second live lock holder but takes over a dead one", () => {
    const l = ledger();
    appendFileSync(l.path(LAYOUT.lock), JSON.stringify({ pid: 1, command: "run", since: "x" }));
    // pid 1 is alive (and not ours), so the lock is held
    expect(() => l.acquireLock("run")).toThrow(/another mozart/);
    const l2 = ledger();
    appendFileSync(
      l2.path(LAYOUT.lock),
      JSON.stringify({ pid: 2 ** 22 + 12345, command: "run", since: "x" }),
    );
    l2.acquireLock("run");
    expect(JSON.parse(readFileSync(l2.path(LAYOUT.lock), "utf8")).pid).toBe(process.pid);
    l2.releaseLock();
    expect(existsSync(l2.path(LAYOUT.lock))).toBe(false);
  });

  it("records learnings once and changes their status", () => {
    const l = ledger();
    l.addLearnings(["Tests need FOO=1", "tests need foo=1", "Use pnpm"], "R-000001", ["src/"]);
    expect(l.learnings().map((x) => x.id)).toEqual(["L-1", "L-2"]);
    l.setLearningStatus(["L-2"], "accepted");
    expect(l.learnings().map((x) => x.status)).toEqual(["pending", "accepted"]);
  });
});

describe("story state machine", () => {
  it("allows the happy path and records history and events", () => {
    const l = ledger();
    const s = story("S-1");
    l.writeStory(s);
    for (const to of ["ready", "in_progress", "in_review", "verified", "merging", "merged", "done"] as const)
      transition(l, s, to);
    expect(l.readStory("S-1").history.map((h) => h.to)).toEqual([
      "ready",
      "in_progress",
      "in_review",
      "verified",
      "merging",
      "merged",
      "done",
    ]);
    expect(l.events().filter((e) => e.type === "story.status_changed")).toHaveLength(7);
  });

  it("rejects illegal moves without saving", () => {
    const l = ledger();
    const s = story("S-1", { status: "ready" });
    l.writeStory(s);
    expect(() => transition(l, s, "merged")).toThrow(TransitionError);
    expect(l.readStory("S-1").status).toBe("ready");
    expect(canTransition("done", "ready")).toBe(false);
    expect(canTransition("changes_requested", "in_progress")).toBe(true);
  });
});

describe("LedgerIndex", () => {
  it("is rebuilt from files and matches them", () => {
    const l = ledger();
    l.writeStory(story("S-1", { status: "ready" }));
    l.writeStory(story("S-2"));
    l.appendEvent("x");
    l.addLearnings(["The email service mock lives in test/helpers/mail.ts"], "R-000001", ["src/email/"]);
    l.setLearningStatus("all-pending", "accepted");
    const idx = LedgerIndex.open(l);
    expect(idx.query<{ id: string; status: string }>("SELECT id, status FROM stories ORDER BY id")).toEqual([
      { id: "S-1", status: "ready" },
      { id: "S-2", status: "draft" },
    ]);
    expect(idx.searchLearnings(["email mocks", "src/email/"]).map((x) => x.id)).toEqual(["L-1"]);
    expect(idx.searchLearnings(["unrelated words"])).toEqual([]);
    idx.close();

    // a change to the files makes the next open rebuild
    l.writeStory(story("S-3"));
    const again = LedgerIndex.open(l);
    expect(again.query<{ n: number }>("SELECT count(*) AS n FROM stories")[0]!.n).toBe(3);
    again.close();
    expect(existsSync(join(l.dir, "index.sqlite"))).toBe(true);
  });
});
