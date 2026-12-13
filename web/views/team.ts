// The team: each agent's role, harness, current work and record.
import { duration, pct, roleLabel, tokens, usd } from "../lib/format.ts";
import { useStore } from "../store.ts";
import { html, StoryLink } from "../ui.ts";

export function Team() {
  const { state: st } = useStore();
  if (!st) return null;
  return html`<div class="page">
    <h1>Team</h1>
    <div class="agents">
      ${st.team.map(
        (a) =>
          html`<div class=${`agent card ${a.current ? "busy" : ""}`}>
            <div class="agent-head">
              <span class=${`dot ${a.current ? "on" : ""}`} aria-hidden="true"></span>
              <b>${a.name}</b>
              <span class="muted">${roleLabel(a.role)}</span>
            </div>
            <div class="muted small">${a.harness}${a.model ? ` · ${a.model}` : ""}</div>
            <div class="agent-now">
              ${a.current ? html`Working: <${StoryLink} id=${a.current.story} /> (${a.current.kind}) · <a href=${`#/run/${a.current.run}`}>${a.current.run}</a>` : html`<span class="muted">Idle</span>`}
            </div>
            <dl class="kv">
              <dt>Runs</dt>
              <dd>${a.runs}</dd>
              <dt>Succeeded</dt>
              <dd>${a.runs ? pct(a.succeeded / a.runs) : "–"}</dd>
              <dt>Time</dt>
              <dd>${duration(a.durationMs)}</dd>
              <dt>Tokens out</dt>
              <dd>${tokens(a.outputTokens)}</dd>
              <dt>Cost</dt>
              <dd>${usd(a.costUsd)}</dd>
            </dl>
          </div>`,
      )}
    </div>
  </div>`;
}
