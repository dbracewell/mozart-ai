import { AgyAdapter } from "./agy.ts";
import { ClaudeCodeAdapter } from "./claude-code.ts";
import { CodexAdapter } from "./codex.ts";
import { OpenCodeAdapter } from "./opencode.ts";
import { CopilotAdapter } from "./copilot.ts";
import { FakeAdapter } from "./fake.ts";
import type { Capabilities, HarnessAdapter } from "./types.ts";

export const HARNESS_IDS = ["claude-code", "agy", "codex", "opencode", "copilot"] as const;

/** `fake:<scenario.json>` selects the fake harness. */
export function getAdapter(id: string): HarnessAdapter {
  if (id === "claude-code") return new ClaudeCodeAdapter();
  if (id === "agy") return new AgyAdapter();
  if (id === "codex") return new CodexAdapter();
  if (id === "opencode") return new OpenCodeAdapter();
  if (id === "copilot") return new CopilotAdapter();
  if (id.startsWith("fake:")) return new FakeAdapter(id.slice(5));
  throw new Error(`unknown harness "${id}" (known: ${HARNESS_IDS.join(", ")}, fake:<scenario>)`);
}

export function probeAll(): Promise<Capabilities[]> {
  return Promise.all(HARNESS_IDS.map((id) => getAdapter(id).probe()));
}
