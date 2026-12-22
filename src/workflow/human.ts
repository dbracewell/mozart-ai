// Human interventions outside the gates: answer a blocked story, retry or cancel an escalated one.
// Each is recorded as a `human.intervention` event (the Phase 1 exit criterion counts them).
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { projectConfigPath, type ProjectConfig } from "../config/project.ts";
import { gitTry } from "../git/git.ts";
import { withBodyFile } from "../git/providers/exec.ts";
import { createProvider, deleteRemoteBranch } from "../git/providers/index.ts";
import { removeWorktree } from "../git/worktree.ts";
import { atomicWrite, type Ledger } from "../ledger/ledger.ts";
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

function clearEscalation(s: Story): void {
  s.questions = [];
  s.awaiting_human = false;
  s.escalation = undefined;
  s.permission_requests = [];
}

/**
 * Allows commands a blocked engineer asked for: adds them to `commands.allow` in project.yaml
 * (keeping the file's comments) and in `project`, so a running `mozart serve` uses them, then
 * sends the story back to ready. `commands` defaults to what the engineer requested.
 */
export function allowStory(ledger: Ledger, project: ProjectConfig, id: string, commands?: string[]): string {
  const s = load(ledger, id);
  if (s.status !== "blocked") throw new HumanCommandError(`${id} is ${s.status}, not blocked`);
  const cmds = (commands?.length ? commands : s.permission_requests).map((c) => c.trim()).filter(Boolean);
  if (!cmds.length)
    throw new HumanCommandError(`${id} asked for no commands: name them, e.g. mozart allow ${id} chmod`);
  const added = cmds.filter((c) => !project.commands.allow.includes(c));
  project.commands.allow.push(...added);
  const path = projectConfigPath(ledger.repo);
  const doc = parseDocument(readFileSync(path, "utf8"));
  doc.setIn(["commands", "allow"], [...project.commands.allow]);
  atomicWrite(path, doc.toString());
  s.notes.push({
    at: now(),
    kind: "answer",
    text: `The human allowed ${cmds.map((c) => `\`${c}\``).join(", ")}: you may run ${cmds.length > 1 ? "them" : "it"} now.`,
    delivered: false,
  });
  clearEscalation(s);
  transition(ledger, s, "ready", `allowed ${cmds.join(", ")}`);
  record(ledger, "allow", id, { commands: cmds });
  return `Allowed ${cmds.join(", ")} for this project (commands.allow); ${id} is ready again.`;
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
  clearEscalation(s);
  transition(ledger, s, "ready", "answered by the human");
  record(ledger, "answer", id);
  return `${id} is ready again with your answer. Run \`mozart run\` to continue.`;
}

/**
 * True if the story was escalated while merging for a reason that is not its code (the forge or the
 * network failed, a PR was closed, CI timed out): its reviews still stand, so a retry merges again.
 * Failing CI is about the code and goes back to the engineer.
 */
export function escalatedInMerge(s: Story): boolean {
  const last = [...s.history].reverse().find((h) => h.to === "escalated");
  return last?.from === "merging" && !last.reason?.startsWith("CI failed");
}

/**
 * Escalated or blocked story back to ready with a fresh retry and review allowance, or back to
 * verified when it was escalated while merging (`escalatedInMerge`). Uncommitted leftovers in its
 * worktree are discarded: the retry starts from the story's last commit.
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
  clearEscalation(s);
  if (note) s.notes.push({ at: now(), kind: "human", text: note, delivered: false });
  const worktree = !!s.worktree && existsSync(join(ledger.repo, s.worktree));
  if (s.status === "escalated" && worktree && escalatedInMerge(s)) {
    transition(ledger, s, "verified", "merge retry requested by the human");
    record(ledger, "retry", id, { note: !!note, merge: true });
    return `${id} will be merged again. Run \`mozart run\` to continue.`;
  }
  s.review_cycles = 0;
  s.reviews = [];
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
  const closed = await closeStoryPr(ledger, project, s);
  transition(ledger, s, "cancelled", "cancelled by the human");
  record(ledger, "cancel", id);
  const dependents = ledger
    .stories()
    .filter((x) => x.depends_on.includes(id) && !TERMINAL.includes(x.status));
  const done = `${id} cancelled.${closed ? ` ${closed}` : ""}`;
  return dependents.length
    ? `${done} These depend on it and cannot start: ${dependents.map((d) => d.id).join(", ")}. If they do not need it, or you did it yourself: mozart done ${id}`
    : done;
}

/**
 * Marks a cancelled story done, so the stories that depend on it can start: the human did the work
 * elsewhere, or it is not needed after all. Their engineers read `note` in place of its summary.
 */
export function markDone(ledger: Ledger, id: string, note?: string): string {
  const s = load(ledger, id);
  if (s.status !== "cancelled")
    throw new HumanCommandError(
      `${id} is ${s.status}: only a cancelled story can be marked done${TERMINAL.includes(s.status) ? "" : ` (mozart cancel ${id} first)`}`,
    );
  const why = note?.trim();
  // Whatever an engineer did before the story was cancelled was not merged.
  s.files_changed = [];
  s.summary = `Marked done by the human; Mozart merged no code for it.${why ? ` ${why}` : " Check what is there before you build on it."}`;
  transition(ledger, s, "done", `marked done by the human${why ? `: ${why}` : ""}`);
  record(ledger, "done", id, { note: !!why });
  const freed = ledger.stories().filter((x) => x.depends_on.includes(id) && !TERMINAL.includes(x.status));
  return `${id} is done.${freed.length ? ` No longer held up by it: ${freed.map((d) => d.id).join(", ")}.` : ""}`;
}

/** Closes a cancelled story's open PR on the forge and deletes its branch there; a failure is reported, not thrown. */
async function closeStoryPr(ledger: Ledger, project: ProjectConfig, s: Story): Promise<string | undefined> {
  const provider = s.pr?.state === "open" ? createProvider(ledger.repo, project) : undefined;
  if (!s.pr || !provider) return undefined;
  const n = s.pr.number;
  try {
    await withBodyFile(`Closed by Mozart: ${s.id} was cancelled by the human.\n`, (f) =>
      provider.comment(n, f),
    );
    await provider.close(n);
    if (s.branch) await deleteRemoteBranch(ledger.repo, project.git.remote, s.branch);
    s.pr = { ...s.pr, state: "closed", waiting: undefined };
    ledger.appendEvent("pr.closed", { story: s.id, data: { number: n, url: s.pr.url } });
    return `Closed PR #${n}.`;
  } catch (e) {
    return `PR #${n} is still open: ${(e as Error).message}`;
  }
}
