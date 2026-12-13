// Finds and validates the agent result block in a run's output.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentResultSchema, RESULT_CONTRACT, type AgentResult } from "./schema.ts";

export const RESULT_FILE = ".mozart-result.json";

export type ExtractOutcome =
  { ok: true; result: AgentResult; source: "text" | "file" } | { ok: false; error: string };

const FENCE = /```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```/g;

function validate(raw: string): { ok: true; result: AgentResult } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    return { ok: false, error: `invalid JSON: ${(e as Error).message}` };
  }
  const parsed = AgentResultSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    return { ok: false, error: `schema: ${issues.join("; ")}` };
  }
  return { ok: true, result: parsed.data };
}

/** Looks at fenced blocks in the text, last first, and returns the first one that validates. */
export function extractFromText(text: string): ExtractOutcome {
  const blocks = [...text.matchAll(FENCE)].map((m) => m[1] ?? "").reverse();
  let lastError = "no fenced JSON block found";
  for (const block of blocks) {
    if (!block.trimStart().startsWith("{")) continue;
    const v = validate(block);
    if (v.ok) return { ok: true, result: v.result, source: "text" };
    lastError = v.error;
  }
  return { ok: false, error: lastError };
}

/** Text first, then .mozart-result.json in cwd. */
export async function extractResult(finalText: string, cwd: string): Promise<ExtractOutcome> {
  const fromText = extractFromText(finalText);
  if (fromText.ok) return fromText;
  let raw: string;
  try {
    raw = await readFile(join(cwd, RESULT_FILE), "utf8");
  } catch {
    return fromText;
  }
  const v = validate(raw);
  return v.ok
    ? { ok: true, result: v.result, source: "file" }
    : { ok: false, error: `${RESULT_FILE}: ${v.error}` };
}

export function repairPrompt(error: string): string {
  return `Your previous reply did not contain a valid result block (${error}). Do not do any other work.

${RESULT_CONTRACT}

Reply now with only that result block, describing the work you already did.`;
}
