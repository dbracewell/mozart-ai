// Human interventions outside the gates: answer a blocked story, retry or cancel an escalated one.
// Each is recorded as a `human.intervention` event (the Phase 1 exit criterion counts them).
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ProjectConfig } from "../config/project.ts";
import { gitTry } from "../git/git.ts";
import { removeWorktree } from "../git/worktree.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { Story } from "../ledger/schemas.ts";
import { TERMINAL, transition } from "./story-machine.ts";

export class HumanCommandError extends Error {}

const now = (): string => new Date().toISOString();

function load(ledger: Ledger, id: string): Story {
  try {
    return ledger.readStory(id);
  } catch {
    throw new HumanCommandError(`no story ${id}`);
  }
}

function record(ledger: Ledger, kind: string, story: string, data: Record<string, unknown> = {}): void {
  ledger.appendEvent("human.intervention", { story, data: { kind, ...data } });
}

export function answerStory(ledger: Ledger, id: string, answer: string): string {
  const s = load(ledger, id);
  if (s.status !== "blocked") throw new HumanCommandError(`${id} is ${s.status}, not blocked`);
  s.notes.push({
    at: now(),
    kind: "answer",
    text: `Q: ${s.questions.join("\nQ: ")}\nA (human): ${answer}`,
    delivered: false,
  });
  s.questions = [];
  s.awaiting_human = false;
  transition(ledger, s, "ready", "answered by the human");
  record(ledger, "answer", id);
  return `${id} is ready again with your answer. Run \`mozart run\` to continue.`;
}

/**
 * Escalated or blocked story back to ready with a fresh retry and review allowance. Uncommitted
 * leftovers in its worktree are discarded: the retry starts from the story's last commit.
 */
export async function retryStory(ledger: Ledger, id: string, note?: string): Promise<string> {
  const s = load(ledger, id);
  if (s.status !== "escalated" && s.status !== "blocked")
    throw new HumanCommandError(`${id} is ${s.status}: only escalated or blocked stories can be retried`);
  if (s.worktree && existsSync(join(ledger.repo, s.worktree))) {
    const wt = join(ledger.repo, s.worktree);
    await gitTry(wt, ["reset", "-q", "--hard"]);
    await gitTry(wt, ["clean", "-qfd"]);
  }
  s.attempts = [];
  s.review_cycles = 0;
  s.reviews = [];
  s.awaiting_human = false;
  if (note) s.notes.push({ at: now(), kind: "human", text: note, delivered: false });
  transition(ledger, s, "ready", "retry requested by the human");
  record(ledger, "retry", id, { note: !!note });
  return `${id} will be retried. Run \`mozart run\` to continue.`;
}

export async function cancelStory(ledger: Ledger, project: ProjectConfig, id: string): Promise<string> {
  const s = load(ledger, id);
  if (TERMINAL.includes(s.status)) throw new HumanCommandError(`${id} is already ${s.status}`);
  if (s.active) throw new HumanCommandError(`${id} has a run in progress: stop \`mozart run\` first`);
  if (s.worktree && s.branch && existsSync(join(ledger.repo, s.worktree)))
    await removeWorktree(
      ledger.repo,
      { story: s, path: join(ledger.repo, s.worktree), branch: s.branch },
      {
        deleteBranch: project.git.delete_merged_branches,
      },
    );
  s.worktree = undefined;
  transition(ledger, s, "cancelled", "cancelled by the human");
  record(ledger, "cancel", id);
  const dependents = ledger
    .stories()
    .filter((x) => x.depends_on.includes(id) && !TERMINAL.includes(x.status));
  return dependents.length
    ? `${id} cancelled. These depend on it and cannot start: ${dependents.map((d) => d.id).join(", ")}.`
    : `${id} cancelled.`;
}
