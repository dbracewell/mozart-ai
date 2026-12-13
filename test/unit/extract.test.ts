import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extractFromText, extractResult, RESULT_FILE } from "../../src/result/extract.ts";
import { tempDir } from "../helpers/tmp.ts";

const block = (o: unknown) => "```json\n" + JSON.stringify(o) + "\n```";

describe("extractFromText", () => {
  it("parses a valid block and fills defaults", () => {
    const r = extractFromText(`Work done.\n\n${block({ status: "done", summary: "ok" })}`);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result).toMatchObject({ status: "done", files_changed: [], learnings: [] });
  });

  it("prefers the last valid block", () => {
    const text = `${block({ status: "failed", summary: "first" })}\nmore\n${block({ status: "done", summary: "last" })}`;
    const r = extractFromText(text);
    expect(r.ok && r.result.summary).toBe("last");
  });

  it("skips non-object and invalid blocks", () => {
    const text = `${block({ status: "done", summary: "good" })}\n\`\`\`json\n[1,2]\n\`\`\`\n\`\`\`json\n{"status":"meh"}\n\`\`\``;
    const r = extractFromText(text);
    expect(r.ok && r.result.summary).toBe("good");
  });

  it("reports schema errors", () => {
    const r = extractFromText(block({ status: "nope", summary: "x" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/schema: status/);
  });

  it("reports a missing block", () => {
    expect(extractFromText("just prose")).toEqual({ ok: false, error: "no fenced JSON block found" });
  });

  it("accepts untagged fences and CRLF", () => {
    const r = extractFromText('```\r\n{"status":"blocked","summary":"waiting"}\r\n```');
    expect(r.ok && r.result.status).toBe("blocked");
  });
});

describe("extractResult", () => {
  it("falls back to the result file", async () => {
    const d = tempDir();
    writeFileSync(join(d, RESULT_FILE), JSON.stringify({ status: "done", summary: "from file" }));
    const r = await extractResult("no block", d);
    expect(r).toMatchObject({ ok: true, source: "file" });
  });

  it("reports an invalid result file", async () => {
    const d = tempDir();
    writeFileSync(join(d, RESULT_FILE), "{");
    const r = await extractResult("no block", d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/\.mozart-result\.json: invalid JSON/);
  });
});

describe("repairPrompt", () => {
  it("restates the full contract", async () => {
    const { repairPrompt } = await import("../../src/result/extract.ts");
    const p = repairPrompt("schema: status: bad");
    expect(p).toMatch(/schema: status: bad/);
    expect(p).toMatch(/"follow_ups"/);
  });

  it("treats a tests object without ran as ran", () => {
    const r = extractFromText(block({ status: "done", summary: "x", tests: { passed: 3, failed: 0 } }));
    expect(r.ok && r.result.tests?.ran).toBe(true);
  });
});
