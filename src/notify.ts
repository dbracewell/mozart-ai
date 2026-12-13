// Notifications (E12): tell the human when something waits on them, without a terminal open.
// `mozart serve` feeds every new ledger event to a Notifier, which picks the ones worth a ping:
// a gate to approve, a story that needs the human, a budget stop, a finished sprint, a written report.
// Channels: a desktop notification (osascript on macOS, notify-send on Linux) and a webhook that
// POSTs JSON with a Slack/Discord-compatible `text` field. Each notification is sent once per server.
import { execFile } from "node:child_process";
import type { ProjectConfig } from "./config/project.ts";
import type { Ledger } from "./ledger/ledger.ts";
import type { MozartEvent } from "./ledger/schemas.ts";
import { gateItem } from "./workflow/needs-you.ts";

export const NOTIFY_TRIGGERS = ["gate", "needs_human", "budget", "sprint_done", "report"] as const;
export type NotifyTrigger = (typeof NOTIFY_TRIGGERS)[number];

export interface Notification {
  trigger: NotifyTrigger;
  /** Dedupe key: the same key is sent once. */
  key: string;
  title: string;
  text: string;
  story?: string;
}

export interface NotifierOptions {
  /** The dashboard URL, linked from webhook messages. */
  url?: string;
  /** Override the desktop sender (tests). */
  desktop?: (title: string, text: string) => Promise<void>;
  /** Override fetch (tests). */
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

/** What a ledger event means for the human, if anything. Pure apart from reading gate state. */
export function notificationFor(
  ev: MozartEvent,
  ledger: Ledger,
  project: ProjectConfig,
): Notification | undefined {
  const d = ev.data ?? {};
  const story = ev.story;
  const title = (s: string) => {
    if (!story) return s;
    try {
      return `${story} ${ledger.readStory(story).title}`;
    } catch {
      return story;
    }
  };
  switch (ev.type) {
    case "story.needs_human": {
      const reason = String(d.reason ?? "question");
      const text =
        reason === "permission"
          ? `needs permission to run ${(d.commands as string[] | undefined)?.join(", ") ?? "a command"}`
          : reason === "question"
            ? `asks: ${((d.questions as string[] | undefined) ?? []).join(" / ")}`
            : reason === "escalated"
              ? `is escalated: ${String(d.detail ?? "").slice(0, 200)}`
              : reason === "pr_review"
                ? `PR #${String(d.number)} waits for your review: ${String(d.url ?? "")}`
                : `needs you (${reason.replace(/_/g, " ")})`;
      return { trigger: "needs_human", key: `needs:${ev.seq}`, title: title("A story"), text, story };
    }
    case "budget.exceeded":
      return {
        trigger: "budget",
        key: `budget:${d.scope}:${story ?? ""}:${ledger.currentSprint()?.id ?? ""}`,
        title: d.scope === "sprint" ? "Sprint budget reached" : title("Story budget reached"),
        text:
          d.scope === "sprint"
            ? `$${Number(d.spent).toFixed(2)} of $${String(d.limit)}: no new runs until you raise budget.per_sprint_usd`
            : `story budget used up ($${Number(d.spent).toFixed(2)} of $${String(d.limit)}): escalated`,
        story,
      };
    case "merge.ci_failed":
      // Not the human's to fix (the engineer gets the log), but worth knowing.
      return {
        trigger: "needs_human",
        key: `ci:${ev.seq}`,
        title: title("CI failed"),
        text: `CI failed on PR #${String(d.number)} (${((d.checks as string[] | undefined) ?? []).join(", ")}): the engineer is fixing it`,
        story,
      };
    case "promote.opened":
      return {
        trigger: "sprint_done",
        key: `promote:${String(d.sprint)}`,
        title: `Promote ${String(d.sprint)}`,
        text: `Merge PR #${String(d.number)} to put the sprint on the main branch: ${String(d.url)}`,
      };
    case "sprint.done":
      return {
        trigger: "sprint_done",
        key: `sprint:${String(d.sprint)}`,
        title: `${String(d.sprint)} is done`,
        text: "Read the report, then plan the next sprint.",
      };
    case "report.written":
      return {
        trigger: "report",
        key: `report:${ev.seq}`,
        title: "Report written",
        text: `.mozart/${String(d.path)}`,
      };
    case "features.drafted":
    case "features.changed":
    case "design.drafted":
    case "plan.ready": {
      const g = gateItem(ledger, project);
      if (!g || g.kind !== "gate") return undefined;
      // one per gate and state of the thing to approve
      return { trigger: "gate", key: `gate:${g.gate}:${ev.seq}`, title: "Approval needed", text: g.text };
    }
    default:
      return undefined;
  }
}

function desktopNotify(title: string, text: string): Promise<void> {
  return new Promise((resolve) => {
    const done = () => resolve();
    if (process.platform === "darwin")
      // the strings go in as arguments, never into the script source
      execFile(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          "display notification (item 2 of argv) with title (item 1 of argv)",
          "-e",
          "end run",
          title,
          text,
        ],
        done,
      );
    else if (process.platform === "linux") execFile("notify-send", ["--app-name=Mozart", title, text], done);
    else done();
  });
}

export class Notifier {
  private readonly ledger: Ledger;
  private readonly project: ProjectConfig;
  private readonly opts: NotifierOptions;
  private readonly sent = new Set<string>();
  /** The dashboard URL, linked from webhook messages (set once the server listens). */
  url: string | undefined;

  constructor(ledger: Ledger, project: ProjectConfig, opts: NotifierOptions = {}) {
    this.ledger = ledger;
    this.project = project;
    this.opts = opts;
    this.url = opts.url;
  }

  get enabled(): boolean {
    const n = this.project.notifications;
    return n.desktop || !!n.webhook;
  }

  /** Considers one new ledger event; resolves once its notification (if any) is sent. */
  async event(ev: MozartEvent): Promise<Notification | undefined> {
    const cfg = this.project.notifications;
    if (!this.enabled) return undefined;
    const n = notificationFor(ev, this.ledger, this.project);
    if (!n || !cfg.on.includes(n.trigger) || this.sent.has(n.key)) return undefined;
    // a gate notification stands until the gate changes: one per gate text
    const gateKey = n.trigger === "gate" ? `gate-text:${n.text}` : undefined;
    if (gateKey && this.sent.has(gateKey)) return undefined;
    this.sent.add(n.key);
    if (gateKey) this.sent.add(gateKey);
    await Promise.all([
      cfg.desktop ? (this.opts.desktop ?? desktopNotify)(`Mozart · ${n.title}`, n.text) : undefined,
      cfg.webhook ? this.webhook(cfg.webhook, n) : undefined,
    ]);
    return n;
  }

  private async webhook(url: string, n: Notification): Promise<void> {
    const f = this.opts.fetch ?? fetch;
    const link = this.url ? ` <${this.url}${n.story ? `#/story/${n.story}` : ""}|open>` : "";
    try {
      const res = await f(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: `*Mozart · ${this.project.project}* — ${n.title}: ${n.text}${link}`,
          trigger: n.trigger,
          title: n.title,
          message: n.text,
          story: n.story,
          project: this.project.project,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) this.opts.log?.(`notification webhook answered ${res.status}`);
    } catch (e) {
      this.opts.log?.(`notification webhook failed: ${(e as Error).message}`);
    }
  }
}
