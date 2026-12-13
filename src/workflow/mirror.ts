// One-way issue mirroring (E17, git.mirror_issues): an issue per story on the forge, created when the
// story is first seen and updated when its status changes. The ledger stays the source of truth;
// edits on the forge are not read back. Calls run one at a time, after the transition that caused
// them, and a failure is logged without stopping the sprint.
import { withBodyFile } from "../git/providers/exec.ts";
import type { GitProvider } from "../git/providers/types.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { Story } from "../ledger/schemas.ts";

const CLOSED = new Set(["done", "cancelled"]);

export function issueBody(s: Story): string {
  const lines = [
    s.description.trim(),
    "",
    "### Acceptance criteria",
    ...s.acceptance_criteria.map((a) => `- ${a}`),
    "",
    `**Status:** ${s.status.replace(/_/g, " ")} · ${s.estimate} pt${s.depends_on.length ? ` · after ${s.depends_on.join(", ")}` : ""}`,
  ];
  if (s.pr) lines.push(`**Pull request:** #${s.pr.number} (${s.pr.state})`);
  lines.push("", "---", `Mirrored from Mozart's ledger (${s.id}). Changes made here are not read back.`);
  return `${lines.filter((l, i) => i > 0 || l).join("\n")}\n`;
}

export function issueLabels(s: Story): string[] {
  return ["mozart", `status:${s.status}`, ...(s.epic ? [s.epic] : [])];
}

export class IssueMirror {
  private queue: Promise<void> = Promise.resolve();
  private failed = false;
  private readonly ledger: Ledger;
  private readonly provider: GitProvider;
  private readonly save: (s: Story) => void;
  private readonly log: (line: string) => void;

  constructor(ledger: Ledger, provider: GitProvider, save: (s: Story) => void, log: (line: string) => void) {
    this.ledger = ledger;
    this.provider = provider;
    this.save = save;
    this.log = log;
  }

  /** Queues an update for `s` if its issue is missing or shows another status. */
  sync(s: Story): void {
    if (s.issue?.status === s.status) return;
    this.queue = this.queue.then(() => this.write(s)).catch((e: unknown) => this.error(s, e));
  }

  flush(): Promise<void> {
    return this.queue;
  }

  private async write(s: Story): Promise<void> {
    if (s.issue?.status === s.status || !this.provider.createIssue || !this.provider.updateIssue) return;
    const status = s.status;
    const input = { title: `${s.id}: ${s.title}`, labels: issueLabels(s), closed: CLOSED.has(status) };
    await withBodyFile(issueBody(s), async (bodyFile) => {
      if (s.issue) {
        await this.provider.updateIssue!(s.issue.number, { ...input, bodyFile });
        s.issue = { ...s.issue, status };
      } else {
        const i = await this.provider.createIssue!({ ...input, bodyFile });
        s.issue = { number: i.number, url: i.url, status };
        this.ledger.appendEvent("issue.created", { story: s.id, data: { number: i.number, url: i.url } });
      }
    });
    this.save(s);
  }

  private error(s: Story, e: unknown): void {
    const msg = (e as Error).message;
    this.ledger.appendEvent("mirror.error", { story: s.id, data: { error: msg.slice(0, 500) } });
    if (!this.failed) this.log(`Issue mirroring failed (${msg}); the sprint goes on without it.`);
    this.failed = true;
  }
}
