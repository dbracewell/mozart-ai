// One-way issue mirroring (E17, git.mirror_issues): an issue per story on the forge, created when the
// story is planned into a sprint and updated when its status changes. With git.mirror_milestones
// (GitHub), each sprint is a milestone holding its stories' issues, closed when the sprint ends; a
// carried-over story's issue moves to the new sprint's milestone. The ledger stays the source of
// truth; edits on the forge are not read back. Calls run one at a time, after the transition that
// caused them, and a failure is logged without stopping the sprint.
import type { ProjectConfig } from "../config/project.ts";
import { withBodyFile } from "../git/providers/exec.ts";
import { createProvider } from "../git/providers/index.ts";
import type { GitProvider } from "../git/providers/types.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { Sprint, Story } from "../ledger/schemas.ts";

const CLOSED = new Set(["done", "cancelled"]);

export function issueBody(s: Story, sprint?: Sprint): string {
  const lines = [
    s.description.trim(),
    "",
    "### Acceptance criteria",
    ...s.acceptance_criteria.map((a) => `- ${a}`),
    "",
    `**Status:** ${s.status.replace(/_/g, " ")} · ${s.estimate} pt${s.depends_on.length ? ` · after ${s.depends_on.join(", ")}` : ""}${sprint ? ` · ${sprint.id}` : ""}`,
  ];
  if (s.pr) lines.push(`**Pull request:** #${s.pr.number} (${s.pr.state})`);
  lines.push("", "---", `Mirrored from Mozart's ledger (${s.id}). Changes made here are not read back.`);
  return `${lines.filter((l, i) => i > 0 || l).join("\n")}\n`;
}

export function issueLabels(s: Story): string[] {
  return ["mozart", `status:${s.status}`, ...(s.epic ? [s.epic] : [])];
}

export function milestoneBody(sp: Sprint): string {
  const lines = [
    `Sprint ${sp.id} planned by Mozart: ${sp.stories.length} stories, ${sp.points} points.`,
    sp.carried_over.length ? `Carried over from the previous sprint: ${sp.carried_over.join(", ")}.` : "",
    sp.started_at ? `Started ${sp.started_at.slice(0, 10)}.` : "",
    sp.finished_at ? `Finished ${sp.finished_at.slice(0, 10)}.` : "",
    "",
    "Mirrored from Mozart's ledger. Changes made here are not read back.",
  ];
  return `${lines.filter((l, i, a) => l || (i > 0 && a[i - 1])).join("\n")}\n`;
}

export interface IssueMirrorOptions {
  save: (s: Story) => void;
  log: (line: string) => void;
  /** git.mirror_milestones: one milestone per sprint. */
  milestones: boolean;
  /** The sprint a story is in now (the latest that lists it): the same object syncSprint is given. */
  sprintOf: (storyId: string) => Sprint | undefined;
  saveSprint: (sp: Sprint) => void;
}

export class IssueMirror {
  private queue: Promise<void> = Promise.resolve();
  private failed = false;
  private noMilestones = false;
  private readonly ledger: Ledger;
  private readonly provider: GitProvider;
  private readonly o: IssueMirrorOptions;

  constructor(ledger: Ledger, provider: GitProvider, o: IssueMirrorOptions) {
    this.ledger = ledger;
    this.provider = provider;
    this.o = o;
  }

  private get milestones(): boolean {
    if (!this.o.milestones || this.noMilestones) return false;
    if (this.provider.createMilestone && this.provider.updateMilestone && this.provider.findMilestone)
      return true;
    this.noMilestones = true;
    this.o.log(`Milestones are not supported on ${this.provider.id}: issues are mirrored without them.`);
    return false;
  }

  /** The sprint whose milestone `s`'s issue belongs in, if milestones are on. */
  private sprintFor(s: Story): Sprint | undefined {
    return this.milestones ? this.o.sprintOf(s.id) : undefined;
  }

  private current(s: Story): boolean {
    return s.issue?.status === s.status && s.issue.sprint === this.sprintFor(s)?.id;
  }

  /** Queues an update for `s` if its issue is missing, shows another status or is in another milestone. */
  sync(s: Story): void {
    if (this.current(s)) return;
    this.enqueue(() => this.write(s), s.id);
  }

  /** Queues the sprint's milestone: created if missing, closed once the sprint is done. */
  syncSprint(sp: Sprint): void {
    if (!this.milestones) return;
    const want = sp.status === "done" ? "closed" : "open";
    if (sp.milestone?.state === want) return;
    this.enqueue(() => this.writeMilestone(sp), undefined);
  }

  flush(): Promise<void> {
    return this.queue;
  }

  private enqueue(fn: () => Promise<void>, story: string | undefined): void {
    this.queue = this.queue.then(fn).catch((e: unknown) => this.error(story, e));
  }

  private async writeMilestone(sp: Sprint): Promise<void> {
    const p = this.provider;
    const closed = sp.status === "done";
    const state = closed ? "closed" : "open";
    if (sp.milestone?.state === state) return;
    await withBodyFile(milestoneBody(sp), async (bodyFile) => {
      const input = { title: sp.id, bodyFile, closed };
      // Found by title when the ledger has no record of it (a crash after creating it, say).
      const m = sp.milestone ?? (await p.findMilestone!(sp.id));
      if (m) {
        if (m.state !== state) await p.updateMilestone!(m.number, input);
        sp.milestone = { number: m.number, url: m.url, state };
      } else {
        const created = await p.createMilestone!(input);
        sp.milestone = { number: created.number, url: created.url, state };
        this.ledger.appendEvent("milestone.created", {
          data: { sprint: sp.id, number: created.number, url: created.url },
        });
      }
    });
    this.o.saveSprint(sp);
  }

  private async write(s: Story): Promise<void> {
    if (this.current(s) || !this.provider.createIssue || !this.provider.updateIssue) return;
    const status = s.status;
    const sprint = this.sprintFor(s);
    // A story's issue goes in its sprint's milestone, so that milestone must exist first.
    if (sprint && !sprint.milestone) await this.writeMilestone(sprint);
    const input = {
      title: `${s.id}: ${s.title}`,
      labels: issueLabels(s),
      closed: CLOSED.has(status),
      milestone: sprint?.milestone ? sprint.id : undefined,
    };
    await withBodyFile(issueBody(s, sprint), async (bodyFile) => {
      if (s.issue) {
        await this.provider.updateIssue!(s.issue.number, { ...input, bodyFile });
        s.issue = { ...s.issue, status, sprint: sprint?.id };
      } else {
        const i = await this.provider.createIssue!({ ...input, bodyFile });
        s.issue = { number: i.number, url: i.url, status, sprint: sprint?.id };
        this.ledger.appendEvent("issue.created", { story: s.id, data: { number: i.number, url: i.url } });
      }
    });
    this.o.save(s);
  }

  private error(story: string | undefined, e: unknown): void {
    const msg = (e as Error).message;
    this.ledger.appendEvent("mirror.error", { story, data: { error: msg.slice(0, 500) } });
    if (!this.failed) this.o.log(`Issue mirroring failed (${msg}); the sprint goes on without it.`);
    this.failed = true;
  }
}

/** The latest of `sprints` that lists the story. */
export function latestSprintOf(sprints: Sprint[], storyId: string): Sprint | undefined {
  return sprints.findLast((sp) => sp.stories.includes(storyId));
}

/**
 * After planning: milestones for the sprints (a sprint `plan --next` closed gets its milestone closed)
 * and issues for the current sprint's stories, so the forge shows the plan before `mozart run`.
 * Does nothing without a forge or git.mirror_issues; never throws.
 */
export async function mirrorPlan(
  ledger: Ledger,
  project: ProjectConfig,
  log: (line: string) => void,
): Promise<void> {
  if (!project.git.mirror_issues) return;
  try {
    const provider = createProvider(ledger.repo, project);
    if (!provider) return;
    const sprints = ledger.sprints();
    const mirror = new IssueMirror(ledger, provider, {
      save: (s) => ledger.writeStory(s),
      log,
      milestones: project.git.mirror_milestones,
      sprintOf: (id) => latestSprintOf(sprints, id),
      saveSprint: (sp) => ledger.writeSprint(sp),
    });
    for (const sp of sprints) if (sp.milestone) mirror.syncSprint(sp);
    const current = sprints.at(-1);
    if (current) {
      mirror.syncSprint(current);
      for (const id of current.stories) mirror.sync(ledger.readStory(id));
    }
    await mirror.flush();
  } catch (e) {
    log(`Issue mirroring failed (${(e as Error).message}).`);
  }
}
