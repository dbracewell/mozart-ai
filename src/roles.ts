import { readFileSync } from "node:fs";
import { RESULT_CONTRACT } from "./result/schema.ts";

export type RoleName = "program-manager" | "engineer";

/** Role instructions plus the result-block contract, used as the system prompt. */
export function rolePrompt(role: RoleName): string {
  const text = readFileSync(new URL(`../prompts/${role}.md`, import.meta.url), "utf8");
  return `${text.trim()}\n\n## Reporting\n\n${RESULT_CONTRACT}`;
}
