// Labels and grouping for the leaderboard on the Team page. Pure: tested in test/unit/web.test.ts.
import { usd } from "./format.ts";
import type { CostBasis, LeaderboardRowBase } from "./types.ts";

/** "claude-code · sonnet", with fake harnesses shortened. */
export function harnessLabel(r: { harness: string; model?: string }): string {
  const h = r.harness.startsWith("fake:") ? "fake" : r.harness;
  return r.model ? `${h} · ${r.model}` : h;
}

/** An experiment arm ("claude-code/sonnet") as a harness label. */
export function armLabel(arm: string): string {
  // A fake harness id is a scenario path ending in .json: its model, if any, follows that.
  const fake = /^fake:.*?\.json(?:\/(.+))?$/.exec(arm);
  if (fake) return harnessLabel({ harness: "fake", model: fake[1] });
  const i = arm.indexOf("/");
  return i < 0
    ? harnessLabel({ harness: arm })
    : harnessLabel({ harness: arm.slice(0, i), model: arm.slice(i + 1) });
}

/** A cost with its basis: list prices on a subscription are marked, unreported costs say so. */
export function costLabel(n: number | undefined, basis: CostBasis): string {
  if (basis === "none") return "–";
  if (basis === "unknown") return "not reported";
  const v = usd(n);
  if (basis === "notional") return `${v} (list)`;
  if (basis === "mixed") return `${v} (partial)`;
  return v;
}

/** Rows grouped by role, roles in first-seen order, rows with the larger sample first. */
export function byRole<T extends LeaderboardRowBase>(rows: T[]): { role: string; rows: T[] }[] {
  const out: { role: string; rows: T[] }[] = [];
  for (const r of rows) {
    let g = out.find((x) => x.role === r.role);
    if (!g) out.push((g = { role: r.role, rows: [] }));
    g.rows.push(r);
  }
  for (const g of out) g.rows.sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
  return out;
}
