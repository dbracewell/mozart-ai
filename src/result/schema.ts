// The result block every agent run must return (docs/02-architecture.md, "Agent contract").
import { z } from "zod";

export const AgentResultSchema = z.object({
  status: z.enum(["done", "blocked", "failed", "needs_input"]),
  summary: z.string().min(1),
  artifacts: z.array(z.string()).default([]),
  files_changed: z.array(z.string()).default([]),
  tests: z
    .object({
      /** Agents often omit this when they report counts; treat a tests object as "ran". */
      ran: z.boolean().default(true),
      passed: z.number().int().nonnegative().optional(),
      failed: z.number().int().nonnegative().optional(),
      command: z.string().optional(),
    })
    .optional(),
  questions: z.array(z.string()).default([]),
  learnings: z.array(z.string()).default([]),
  follow_ups: z.array(z.object({ title: z.string(), reason: z.string() })).default([]),
});

export type AgentResult = z.infer<typeof AgentResultSchema>;

/** Text appended to every role prompt so the agent knows how to report back. */
export const RESULT_CONTRACT = `When you finish, end your final message with a result block: a fenced code block tagged json
containing exactly one JSON object with these fields:
- "status": one of "done", "blocked", "failed", "needs_input"
- "summary": one or two sentences on what you did
- "artifacts": paths of documents you wrote (may be empty)
- "files_changed": paths of files you changed (may be empty)
- "tests": {"ran": boolean, "passed": number, "failed": number, "command": string} (omit if not applicable)
- "questions": open questions for the team (may be empty)
- "learnings": short facts about this repo worth remembering (may be empty)
- "follow_ups": [{"title": string, "reason": string}] (may be empty)
Alternatively write the same object to .mozart-result.json in the working directory.`;
