// Kanban board for a sprint.
import { useState } from "preact/hooks";
import { boardColumns } from "../lib/board.ts";
import { ago, roleLabel, usd } from "../lib/format.ts";
import { armLabel } from "../lib/leaderboard.ts";
import type { StoryCard } from "../lib/types.ts";
import { useStore } from "../store.ts";
import { html, PrPill, StatusPill } from "../ui.ts";

function Card({ s, critical }: { s: StoryCard; critical: boolean }) {
  return html`<a class=${`story-card ${s.awaiting_human ? "attn" : ""}`} href=${`#/story/${s.id}`}>
    <div class="sc-top">
      <span class="sid">${s.id}</span><span class="pts" title="estimate">${s.estimate} pt</span>
    </div>
    <div class="sc-title">${s.title}</div>
    <div class="sc-meta">
      <${StatusPill} status=${s.status} />
      ${critical ? html`<span class="tag crit" title="on the critical path">critical</span>` : null}
      ${s.pr ? html`<${PrPill} pr=${s.pr} />` : null}
      ${s.role ? html`<span class="tag" title="implemented by">${roleLabel(s.role)}</span>` : null}
      ${
        s.stackedOn
          ? html`<span class="tag" title=${`branched from ${s.stackedOn} before it merged; merges after it`}
              >on ${s.stackedOn}</span
            >`
          : null
      }
      ${s.arm ? html`<span class="tag" title="A/B experiment arm">${armLabel(s.arm)}</span>` : null}
    </div>
    <div class="sc-foot">
      <span>${s.active ? html`<b>${s.active.agent}</b> · ${s.active.kind}` : (s.assignee ?? "")}</span>
      <span title="time in this status">${ago(s.since)}</span>
      ${s.costUsd ? html`<span>${usd(s.costUsd)}</span>` : null}
    </div>
  </a>`;
}

export function Board() {
  const { state: st } = useStore();
  const [sprint, setSprint] = useState<string | undefined>(undefined);
  if (!st) return null;
  const shown = sprint ?? st.sprint?.id;
  const cols = boardColumns(st.stories, shown === "all" ? undefined : shown);
  const crit = new Set(st.sprint && st.sprint.id === shown ? st.sprint.criticalPath : []);
  return html`<div class="page">
    <div class="page-head">
      <h1>Board</h1>
      <label class="filter"
        >Sprint
        <select value=${shown} onChange=${(e: Event) => setSprint((e.target as HTMLSelectElement).value)}>
          ${[...st.sprints].reverse().map((id) => html`<option value=${id}>${id}</option>`)}
          <option value="all">All stories</option>
        </select>
      </label>
    </div>
    <div class="board">
      ${cols.map(
        (c) =>
          html`<div class="col">
            <h2>${c.title} <span class="count">${c.stories.length}</span></h2>
            ${c.stories.map((s) => html`<${Card} key=${s.id} s=${s} critical=${crit.has(s.id)} />`)}
          </div>`,
      )}
    </div>
  </div>`;
}
