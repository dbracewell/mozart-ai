// The team: each agent's role, harness, current work and record; then the leaderboard (each role
// on each harness/model) and any A/B experiments.
import { armLabel, byRole, costLabel, harnessLabel } from "../lib/leaderboard.ts";
import { duration, pct, roleLabel, tokens, usd } from "../lib/format.ts";
import type { Leaderboard } from "../lib/types.ts";
import { useStore } from "../store.ts";
import { html, Section, StoryLink } from "../ui.ts";

const FEW = html`<span class="tag" title="Fewer than 5 samples: too few to compare">few</span>`;

function Implementers({ lb }: { lb: Leaderboard }) {
  return html`<table class="tbl">
    <thead>
      <tr>
        <th>Role</th>
        <th>Harness</th>
        <th class="num">Stories</th>
        <th class="num">Done</th>
        <th class="num">First pass</th>
        <th class="num">Escalated</th>
        <th class="num">Mean run</th>
        <th class="num">Tokens out</th>
        <th class="num">Cost / point</th>
        <th class="num">Cost</th>
      </tr>
    </thead>
    <tbody>
      ${byRole(lb.implement).flatMap((g) =>
        g.rows.map(
          (r, i) =>
            html`<tr>
              <td>${i === 0 ? roleLabel(g.role) : ""}</td>
              <td>${harnessLabel(r)} ${r.tooFew ? FEW : null}</td>
              <td class="num">${r.stories}</td>
              <td class="num">${r.done} (${r.pointsDone} pt)</td>
              <td class="num">${pct(r.firstPassRate)}</td>
              <td class="num">${r.escalations}</td>
              <td class="num">${duration(r.meanDurationMs)}</td>
              <td class="num">${tokens(r.outputTokens)}</td>
              <td class="num">${r.costBasis === "unknown" ? "–" : usd(r.costPerPoint)}</td>
              <td class="num">${costLabel(r.costUsd, r.costBasis)}</td>
            </tr>`,
        ),
      )}
    </tbody>
  </table>`;
}

function Reviewers({ lb }: { lb: Leaderboard }) {
  return html`<table class="tbl">
    <thead>
      <tr>
        <th>Role</th>
        <th>Harness</th>
        <th class="num">Reviews</th>
        <th class="num">Pass</th>
        <th class="num">Changes asked</th>
        <th class="num">Errors</th>
        <th class="num">Findings / review</th>
        <th class="num">Mean run</th>
        <th class="num">Cost</th>
      </tr>
    </thead>
    <tbody>
      ${byRole(lb.review).flatMap((g) =>
        g.rows.map(
          (r, i) =>
            html`<tr>
              <td>${i === 0 ? roleLabel(g.role) : ""}</td>
              <td>${harnessLabel(r)} ${r.tooFew ? FEW : null}</td>
              <td class="num">${r.n}</td>
              <td class="num">${r.pass}</td>
              <td class="num">${r.fail}</td>
              <td class="num">${r.errors}</td>
              <td class="num">${r.findingsPerReview === undefined ? "–" : r.findingsPerReview.toFixed(1)}</td>
              <td class="num">${duration(r.meanDurationMs)}</td>
              <td class="num">${costLabel(r.costUsd, r.costBasis)}</td>
            </tr>`,
        ),
      )}
    </tbody>
  </table>`;
}

function Experiments({ lb }: { lb: Leaderboard }) {
  return lb.experiments.map(
    (x) =>
      html`<${Section} title=${`Experiment ${x.id} · ${roleLabel(x.role)}`}>
        <table class="tbl">
          <thead>
            <tr>
              <th>Arm</th>
              <th class="num">Stories</th>
              <th class="num">Points</th>
              <th class="num">Done</th>
              <th class="num">First pass</th>
              <th class="num">Mean run</th>
              <th class="num">Tokens out</th>
              <th class="num">Cost</th>
            </tr>
          </thead>
          <tbody>
            ${x.arms.map(
              (a) =>
                html`<tr>
                  <td>${armLabel(a.arm)} ${a.tooFew ? FEW : null}</td>
                  <td class="num">${a.stories}</td>
                  <td class="num">${a.points}</td>
                  <td class="num">${a.done}</td>
                  <td class="num">${pct(a.firstPassRate)}</td>
                  <td class="num">${duration(a.meanDurationMs)}</td>
                  <td class="num">${tokens(a.outputTokens)}</td>
                  <td class="num">${costLabel(a.costUsd, a.costBasis)}</td>
                </tr>`,
            )}
          </tbody>
        </table>
        <p class="muted small">
          Stories are split between the arms by points. Compare rates only once each arm has five or more
          stories.
        </p>
      <//>`,
  );
}

export function Team() {
  const { state: st } = useStore();
  if (!st) return null;
  const lb = st.leaderboard;
  return html`<div class="page">
    <h1>Team</h1>
    <div class="agents">
      ${st.team.map(
        (a) =>
          html`<div class=${`agent card ${a.current ? "busy" : ""}`}>
            <div class="agent-head">
              <span class=${`dot ${a.current ? "on" : ""}`} aria-hidden="true"></span>
              <b>${a.name}</b>
            </div>
            <div class="muted small">
              ${[roleLabel(a.role), a.harness, a.model].filter(Boolean).join(" · ")}
            </div>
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
    <${Experiments} lb=${lb} />
    ${
      lb.implement.length
        ? html`<${Section} title="Leaderboard · implementing">
            <${Implementers} lb=${lb} />
            <p class="muted small">
              A story counts for the harness that first implemented it; fix runs count in their own harness's
              time and cost. First pass: done with no failed attempt, no changes asked and no escalation.
            </p>
          <//>`
        : null
    }
    ${
      lb.review.length
        ? html`<${Section} title="Leaderboard · reviewing"><${Reviewers} lb=${lb} /><//>`
        : null
    }
  </div>`;
}
