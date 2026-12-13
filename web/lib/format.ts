// Formatting shared by the dashboard views. Pure: unit-tested in test/unit/web.test.ts.
import type { StoryStatus } from "./types.ts";

export function usd(n: number | undefined, digits = 2): string {
  if (n === undefined || !Number.isFinite(n)) return "–";
  return `$${n.toFixed(digits)}`;
}

export function duration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "–";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "3m ago", "just now"; `now` is injectable for tests. */
export function ago(iso: string | undefined, now = Date.now()): string {
  if (!iso) return "";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  if (ms < 10_000) return "just now";
  return `${duration(ms).split(" ")[0]} ago`;
}

export function tokens(n: number | undefined): string {
  if (n === undefined) return "–";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function pct(x: number | undefined): string {
  return x === undefined ? "–" : `${Math.round(x * 100)}%`;
}

export function clock(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

/** Time-axis labels: HH:MM, or HH:MM:SS when minutes would repeat (a short sprint). */
export function timeLabels(ticks: number[]): string[] {
  const full = ticks.map((t) => clock(new Date(t).toISOString()));
  const short = full.map((l) => l.slice(0, 5));
  return new Set(short).size === short.length ? short : full;
}

export const STATUS_LABEL: Record<StoryStatus, string> = {
  draft: "Draft",
  ready: "Ready",
  in_progress: "In progress",
  blocked: "Blocked",
  failed: "Failed",
  escalated: "Escalated",
  in_review: "In review",
  changes_requested: "Changes requested",
  verified: "Verified",
  merging: "Merging",
  conflict: "Conflict",
  merged: "Merged",
  done: "Done",
  cancelled: "Cancelled",
};

/** How a status reads at a glance: the status palette's roles, plus neutral/active. */
export type Tone = "neutral" | "active" | "good" | "warning" | "critical" | "muted";

export function statusTone(s: StoryStatus): Tone {
  switch (s) {
    case "done":
    case "merged":
      return "good";
    case "blocked":
    case "changes_requested":
    case "conflict":
    case "failed":
      return "warning";
    case "escalated":
      return "critical";
    case "in_progress":
    case "in_review":
    case "verified":
    case "merging":
      return "active";
    case "cancelled":
      return "muted";
    default:
      return "neutral";
  }
}

export const ROLE_LABEL: Record<string, string> = {
  product_manager: "Product Manager",
  program_manager: "Program Manager",
  tech_manager: "Tech Manager",
  scrum_master: "Scrum Master",
  engineer: "Engineer",
  tester: "Tester",
  security_engineer: "Security Engineer",
  code_reviewer: "Code Reviewer",
  tech_writer: "Tech Writer",
  devops: "DevOps",
  architect: "Architect",
};

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}
