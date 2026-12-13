import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RESULT_CONTRACT } from "./result/schema.ts";

export type RoleName = "program-manager" | "engineer";

/** Role instructions from a prompt file plus the result-block contract, used as the system prompt. */
export function systemPromptFrom(path: string): string {
  const text = readFileSync(path, "utf8");
  return `${text.trim()}\n\n## Reporting\n\n${RESULT_CONTRACT}`;
}

/** The built-in prompt for a role (prompts/<role>.md). */
export function rolePrompt(role: RoleName): string {
  return systemPromptFrom(fileURLToPath(new URL(`../prompts/${role}.md`, import.meta.url)));
}
