// Costs and progress: budget, burndown, velocity, cost by role and harness, the forecast.
import { useState } from "preact/hooks";
import { barPath, burndownGeometry, hbarPath, linear, niceMax } from "../lib/charts.ts";
import { clock, duration, pct, roleLabel, timeLabels, tokens, usd } from "../lib/format.ts";
import type { Aggregate, DashboardState } from "../lib/types.ts";
import { useStore } from "../store.ts";
import { Empty, html, Section } from "../ui.ts";

interface Tip {
  x: number;
  y: number;
  lines: string[];
  /** Chart-space x of the hovered point (for a crosshair). */
  cx?: number;
}

function Tooltip({ tip }: { tip?: Tip }) {
  if (!tip) return null;
  return html`<div class="tip" style=${`left:${tip.x}px;top:${tip.y}px`} role="status">
    ${tip.lines.map((l, i) => (i ? html`<div>${l}</div>` : html`<b>${l}</b>`))}
  </div>`;
}

function Burndown({ st }: { st: DashboardState }) {
  const p = st.metrics.projections;
  const [tip, setTip] = useState<Tip>();
  const W = 560;
  const H = 220;
  if (p.burndown.length < 1) return html`<${Empty}>The burndown starts when the sprint does.<//>`;
  const g = burndownGeometry(p.burndown, p.forecastFinish, W, H);
  const xt = g.x.ticks(4);
  const onMove = (e: MouseEvent) => {
    const svg = e.currentTarget as SVGSVGElement;
    const box = svg.getBoundingClientRect();
    const mx = ((e.clientX - box.left) / box.width) * W;
    let best = g.points[0]!;
    for (const pt of g.points) if (pt.x <= mx) best = pt;
    setTip({
      x: (best.x / W) * box.width,
      y: (best.y / H) * box.height,
      lines: [clock(best.at), `${best.remaining} points left`],
      cx: best.x,
    });
  };
  return html`<div class="chart-box">
    <svg
      viewBox=${`0 0 ${W} ${H}`}
      class="chart"
      role="img"
      aria-label="Sprint burndown: points remaining over time"
      onMouseMove=${onMove}
      onMouseLeave=${() => setTip(undefined)}
    >
      ${g.y.ticks(4).map((t) => html`<g class="grid"><line x1=${g.x.range[0]} x2=${g.x.range[1]} y1=${g.y(t)} y2=${g.y(t)} /><text x=${g.x.range[0] - 6} y=${g.y(t) + 4} text-anchor="end">${t}</text></g>`)}
      ${xt.length > 2 ? timeLabels(xt.slice(1, -1)).map((label, i) => html`<text class="axis" x=${g.x(xt[i + 1]!)} y=${H - 6} text-anchor="middle">${label}</text>`) : null}
      ${g.forecast ? html`<path class="forecast" d=${g.forecast} />` : null}
      <path class="series s1 line" d=${g.line} />
      ${g.points.map((pt) => html`<circle class="series s1 dot" cx=${pt.x} cy=${pt.y} r="3" />`)}
      ${tip?.cx !== undefined ? html`<line class="crosshair" x1=${tip.cx} x2=${tip.cx} y1=${g.y.range[1]} y2=${g.y.range[0]} />` : null}
    </svg>
    <${Tooltip} tip=${tip} />
    <p class="muted small">
      ${
        p.burndown.at(-1)?.remaining === 0
          ? `All points done at ${clock(p.burndown.at(-1)!.at).slice(0, 5)}.`
          : p.forecastFinish
            ? `At this pace the sprint finishes around ${clock(p.forecastFinish).slice(0, 5)}. Dashed: forecast.`
            : "No forecast yet: nothing finished."
      }
    </p>
  </div>`;
}

function SprintBars({ st }: { st: DashboardState }) {
  const sprints = st.metrics.projections.sprints;
  const [tip, setTip] = useState<Tip>();
  if (!sprints.length) return html`<${Empty}>No sprints yet.<//>`;
  const W = 560;
  const H = 200;
  const pad = { l: 36, r: 8, t: 12, b: 24 };
  const y = linear([0, niceMax(Math.max(1, ...sprints.map((s) => s.points)))], [H - pad.b, pad.t]);
  const band = (W - pad.l - pad.r) / sprints.length;
  const bw = Math.min(56, band * 0.6);
  return html`<div class="chart-box">
    <svg
      viewBox=${`0 0 ${W} ${H}`}
      class="chart"
      role="img"
      aria-label="Points done per sprint, against points planned"
      onMouseLeave=${() => setTip(undefined)}
    >
      ${y.ticks(4).map((t) => html`<g class="grid"><line x1=${pad.l} x2=${W - pad.r} y1=${y(t)} y2=${y(t)} /><text x=${pad.l - 6} y=${y(t) + 4} text-anchor="end">${t}</text></g>`)}
      ${sprints.map((s, i) => {
        const x = pad.l + i * band + (band - bw) / 2;
        const show = (e: MouseEvent) => {
          const box = (e.currentTarget as SVGElement).ownerSVGElement!.getBoundingClientRect();
          setTip({
            x: ((x + bw / 2) / W) * box.width,
            y: (y(s.points) / H) * box.height,
            lines: [
              s.id,
              `${s.pointsDone} of ${s.points} points done`,
              `${s.carriedOver} carried over`,
              `${usd(s.costUsd)}${s.durationMs ? ` · ${duration(s.durationMs)}` : ""}`,
            ],
          });
        };
        return html`<g onMouseEnter=${show}>
          <rect class="hit" x=${pad.l + i * band} y=${pad.t} width=${band} height=${H - pad.t - pad.b} />
          <path class="planned" d=${barPath(x, y(s.points), bw, y(0) - y(s.points))} />
          <path class="series s1 fill" d=${barPath(x, y(s.pointsDone), bw, y(0) - y(s.pointsDone))} />
          <text class="label" x=${x + bw / 2} y=${y(s.points) - 4} text-anchor="middle"
            >${s.pointsDone}/${s.points}</text
          >
          <text class="axis" x=${x + bw / 2} y=${H - 6} text-anchor="middle"
            >${s.id.replace("sprint-", "S")}</text
          >
        </g>`;
      })}
    </svg>
    <${Tooltip} tip=${tip} />
    <div class="legend small">
      <span class="lg s1"><i></i>Points done</span><span class="lg planned"><i></i>Planned</span>
    </div>
  </div>`;
}

function CostBars({ rows, label }: { rows: Aggregate[]; label: (k: string) => string }) {
  const [tip, setTip] = useState<Tip>();
  const shown = rows.filter((r) => r.runs);
  if (!shown.length) return html`<${Empty}>No runs yet.<//>`;
  const W = 560;
  const row = 26;
  const H = shown.length * row + 8;
  const left = 150;
  const max = Math.max(...shown.map((r) => r.costUsd), 0.0001);
  const x = linear([0, max], [left, W - 70]);
  return html`<div class="chart-box">
    <svg
      viewBox=${`0 0 ${W} ${H}`}
      class="chart"
      role="img"
      aria-label=${"Cost by " + label("")}
      onMouseLeave=${() => setTip(undefined)}
    >
      ${shown.map((r, i) => {
        const yy = 4 + i * row;
        const show = (e: MouseEvent) => {
          const box = (e.currentTarget as SVGElement).ownerSVGElement!.getBoundingClientRect();
          setTip({
            x: (x(r.costUsd) / W) * box.width,
            y: (yy / H) * box.height,
            lines: [
              label(r.key),
              `${usd(r.costUsd)} · ${r.runs} runs (${r.failed} failed)`,
              `${tokens(r.outputTokens)} tokens out · ${duration(r.durationMs)}`,
            ],
          });
        };
        return html`<g onMouseEnter=${show}>
          <rect class="hit" x="0" y=${yy} width=${W} height=${row} />
          <text class="label" x=${left - 8} y=${yy + 16} text-anchor="end">${label(r.key)}</text>
          <path
            class="series s1 fill"
            d=${hbarPath(left, yy + 4, Math.max(0, x(r.costUsd) - left), row - 10)}
          />
          <text class="label" x=${Math.max(left, x(r.costUsd)) + 6} y=${yy + 16}>${usd(r.costUsd)}</text>
        </g>`;
      })}
    </svg>
    <${Tooltip} tip=${tip} />
  </div>`;
}

export function Costs() {
  const { state: st } = useStore();
  if (!st) return null;
  const m = st.metrics;
  const p = m.projections;
  const used = st.budget.enforced && st.budget.perSprintUsd ? m.sprintCostUsd / st.budget.perSprintUsd : 0;
  return html`<div class="page">
    <h1>Costs and progress</h1>
    <div class="tiles">
      <div class="tile">
        <span>Done this sprint</span><b>${m.pointsDone}/${m.pointsTotal} pt</b
        ><small>${m.storiesDone} of ${m.storiesTotal} stories</small>
      </div>
      <div class="tile">
        <span>Sprint cost</span><b>${usd(m.sprintCostUsd)}</b>
        <div
          class="meter"
          role="meter"
          aria-valuenow=${m.sprintCostUsd}
          aria-valuemax=${st.budget.perSprintUsd}
        >
          <i class=${used > 0.9 ? "hot" : ""} style=${`width:${Math.min(100, used * 100)}%`}></i>
        </div>
        <small
          >${st.budget.enforced ? `of ${usd(st.budget.perSprintUsd, 0)} budget` : "budget not enforced"};
          planning ${usd(m.planningCostUsd)}</small
        >
      </div>
      <div class="tile">
        <span>Project cost</span><b>${usd(m.cost.totalUsd)}</b
        ><small
          >${m.cost.basis}${m.cost.uncostedHarnesses.length ? `; ${m.cost.uncostedHarnesses.join(", ")} report no cost` : ""}</small
        >
      </div>
      <div class="tile"><span>Cost per point</span><b>${usd(p.costPerPoint)}</b></div>
      <div class="tile">
        <span>Velocity</span><b>${p.velocity !== undefined ? `${p.velocity.toFixed(1)} pt` : "–"}</b
        ><small
          >per
          sprint${p.throughputPerDay !== undefined ? `; ${p.throughputPerDay.toFixed(1)} pt/day` : ""}</small
        >
      </div>
      <div class="tile">
        <span>First pass</span><b>${pct(m.firstPassRate)}</b
        ><small>${m.failedAttempts} failed attempts · ${m.escalations} escalations</small>
      </div>
    </div>
    <div class="grid2">
      <${Section} title=${`Burndown${m.sprint ? ` · ${m.sprint.id}` : ""}`}><${Burndown} st=${st} /><//>
      <${Section} title="Sprints"><${SprintBars} st=${st} /><//>
      <${Section} title="Cost by role"
        ><${CostBars} rows=${m.byRole} label=${(k: string) => (k ? roleLabel(k) : "role")}
      /><//>
      <${Section} title="Cost by harness"
        ><${CostBars}
          rows=${m.byHarness}
          label=${(k: string) => (k ? (k.startsWith("fake:") ? "fake" : k) : "harness")}
      /><//>
    </div>
    <${Section} title="Sprints (table)">
      <table class="tbl">
        <thead>
          <tr>
            <th>Sprint</th>
            <th>Status</th>
            <th class="num">Stories</th>
            <th class="num">Points done</th>
            <th class="num">Carried over</th>
            <th class="num">Interventions</th>
            <th class="num">Time</th>
            <th class="num">Planning cost</th>
            <th class="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          ${p.sprints.map(
            (s) =>
              html`<tr>
                <td>${s.id}</td>
                <td>${s.status}</td>
                <td class="num">${s.stories}</td>
                <td class="num">${s.pointsDone}/${s.points}</td>
                <td class="num">${s.carriedOver}</td>
                <td class="num">${s.interventions}</td>
                <td class="num">${duration(s.durationMs)}</td>
                <td class="num">${usd(s.planningCostUsd)}</td>
                <td class="num">${usd(s.costUsd)}</td>
              </tr>`,
          )}
        </tbody>
      </table>
    <//>
    <${Section} title=${`Most expensive stories · ${st.sprint?.id ?? "project"}`}>
      <table class="tbl">
        <thead>
          <tr>
            <th>Story</th>
            <th class="num">Runs</th>
            <th class="num">Cost</th>
          </tr>
        </thead>
        <tbody>
          ${m.byStory
            .filter((s) => !st.sprint || st.stories.find((x) => x.id === s.id)?.sprint === st.sprint.id)
            .sort((a, b) => b.costUsd - a.costUsd)
            .slice(0, 10)
            .map(
              (s) =>
                html`<tr>
                  <td>
                    <a href=${`#/story/${s.id}`}>${s.id}</a>
                    ${st.stories.find((x) => x.id === s.id)?.title ?? ""}
                  </td>
                  <td class="num">${s.runs}</td>
                  <td class="num">${usd(s.costUsd)}</td>
                </tr>`,
            )}
        </tbody>
      </table>
    <//>
  </div>`;
}
