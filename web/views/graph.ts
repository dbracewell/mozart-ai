// Dependency graph of the sprint: one column per wave, critical path highlighted.
import { layoutGraph } from "../lib/layout.ts";
import { STATUS_LABEL, statusTone } from "../lib/format.ts";
import { useStore } from "../store.ts";
import { Empty, html, Section } from "../ui.ts";
import { ChangeSprint } from "./change.ts";

export function Graph() {
  const { state: st } = useStore();
  if (!st) return null;
  if (!st.sprint)
    return html`<div class="page">
      <h1>Plan</h1>
      <${Empty}>No sprint is planned yet.<//>
    </div>`;
  const sp = st.sprint;
  const g = layoutGraph(sp.waves, st.stories, sp.criticalPath);
  const byId = new Map(st.stories.map((s) => [s.id, s]));
  const critPts = sp.criticalPath.reduce((n, id) => n + (byId.get(id)?.estimate ?? 0), 0);
  return html`<div class="page">
    <div class="page-head">
      <h1>Plan · ${sp.id}</h1>
      <p class="muted">
        ${sp.waves.length} waves, ${sp.points}
        points${sp.carriedOver.length ? `, ${sp.carriedOver.length} carried over` : ""}. Critical path:
        ${critPts} of ${sp.points} points (${sp.criticalPath.join(" → ") || "none"}).
      </p>
    </div>
    ${
      sp.status !== "done"
        ? html`<${Section}
            title="Change the sprint"
            aside=${html`<span class="muted small"
              >The Scrum Master amends, replaces or adds stories. Before the sprint starts, approve it again
              afterwards.</span
            >`}
          >
            <${ChangeSprint} />
          <//>`
        : null
    }
    <div class="legend">
      ${(["neutral", "active", "warning", "critical", "good"] as const).map((t) => html`<span class=${`lg tone-${t}`}><i></i>${{ neutral: "Ready", active: "Working", warning: "Blocked or failed", critical: "Escalated", good: "Done" }[t]}</span>`)}
      <span class="lg crit-key"><i></i>Critical path</span>
    </div>
    <div class="graph-wrap">
      <svg
        class="graph"
        width=${g.width}
        height=${g.height}
        viewBox=${`0 0 ${g.width} ${g.height}`}
        role="img"
        aria-label="Story dependency graph by wave"
      >
        ${g.waves.map((w) => html`<text class="wave-label" x=${w.x} y="24">${w.label}</text>`)}
        ${g.edges.map((e) => html`<path class=${`edge ${e.critical ? "crit" : ""}`} d=${e.path} />`)}
        ${g.nodes.map((n) => {
          const s = byId.get(n.id)!;
          return html`<a
            href=${`#/story/${n.id}`}
            class=${`node tone-${statusTone(s.status)} ${n.critical ? "crit" : ""}`}
          >
            <title>
              ${n.id} ${s.title}: ${STATUS_LABEL[s.status]}, ${s.estimate}
              points${s.depends_on.length ? `, after ${s.depends_on.join(", ")}` : ""}
            </title>
            <rect x=${n.x} y=${n.y} width=${n.w} height=${n.h} rx="6" />
            <rect class="bar" x=${n.x} y=${n.y} width="4" height=${n.h} rx="2" />
            <text x=${n.x + 14} y=${n.y + 22} class="n-id"
              >${n.id} <tspan class="n-pts">· ${s.estimate} pt · ${STATUS_LABEL[s.status]}</tspan></text
            >
            <text x=${n.x + 14} y=${n.y + 42} class="n-title"
              >${s.title.length > 24 ? `${s.title.slice(0, 23)}…` : s.title}</text
            >
          </a>`;
        })}
      </svg>
    </div>
  </div>`;
}
