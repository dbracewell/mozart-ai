// The portfolio page (`mozart portfolio serve`): every project in portfolio.yaml, read-only, with a
// link to each project's own dashboard. Polls /api/portfolio.
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ago, usd } from "./lib/format.ts";
import { costLabel } from "./lib/leaderboard.ts";
import { reach, sortProjects } from "./lib/portfolio.ts";
import type { ProjectSummary } from "./lib/types.ts";
import { ThemeToggle } from "./theme.ts";
import { html } from "./ui.ts";

const POLL_MS = 5000;

function usePortfolio(): { rows?: ProjectSummary[]; error?: string } {
  const [st, setSt] = useState<{ rows?: ProjectSummary[]; error?: string }>({});
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const r = await fetch("/api/portfolio");
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const rows = (await r.json()) as ProjectSummary[];
        if (!stop) setSt({ rows });
      } catch (e) {
        if (!stop) setSt((s) => ({ ...s, error: (e as Error).message }));
      }
    };
    void load();
    const t = window.setInterval(() => void load(), POLL_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, []);
  return st;
}

function Row({ p }: { p: ProjectSummary }) {
  const r = reach(p);
  return html`<tr>
    <td>
      ${r.href ? html`<a href=${r.href}><b>${p.name}</b></a>` : html`<b>${p.name}</b>`}
      <div class="muted small mono" title=${p.dir}>${p.shownDir}</div>
    </td>
    <td>
      ${p.sprint ? html`${p.sprint.id} <span class="muted">(${p.sprint.status})</span>` : html`<span class="muted">–</span>`}
    </td>
    <td class="num">${p.error ? "–" : `${p.storiesDone}/${p.storiesTotal}`}</td>
    <td class="num">${p.error ? "–" : `${p.pointsDone}/${p.pointsTotal}`}</td>
    <td>
      ${
        p.needsYou
          ? html`<span class="pill tone-warning"><i aria-hidden="true"></i>${p.needsYou}</span>
              <div class="small">${p.needsYouText ?? ""}</div>`
          : html`<span class="muted">–</span>`
      }
    </td>
    <td class="num">${p.error ? "–" : usd(p.sprintCostUsd)}</td>
    <td class="num" title=${p.projectCost}>${p.error ? "–" : costLabel(p.projectCostUsd, p.costBasis)}</td>
    <td>${ago(p.lastEventAt)}</td>
    <td>
      <span class=${`pill tone-${r.tone}`}
        ><i aria-hidden="true"></i>${r.href ? html`<a href=${r.href}>${r.text}</a>` : r.text}</span
      >
      ${r.command ? html`<div class="muted small mono">${r.command}</div>` : null}
    </td>
  </tr>`;
}

function Portfolio() {
  const { rows, error } = usePortfolio();
  useEffect(() => {
    const n = rows?.reduce((a, p) => a + p.needsYou, 0) ?? 0;
    document.title = `${n ? `(${n}) ` : ""}Mozart · Portfolio`;
  }, [rows]);
  return html`<div class="portfolio">
    <header class="top">
      <a class="brand" href="/">Mozart</a>
      <span class="project">Portfolio</span>
      <span class="spacer"></span>
      ${error ? html`<span class="tag warn" title=${error}>reconnecting…</span>` : null}
      <${ThemeToggle} />
    </header>
    <main>
      <div class="page">
        <h1>Projects</h1>
        ${
          !rows
            ? html`<p class="muted">${error ? `Cannot reach the portfolio server: ${error}` : "Loading…"}</p>`
            : !rows.length
              ? html`<p class="muted">
                  No projects yet. <code>mozart init</code> and <code>mozart serve</code> add theirs, or run
                  <code>mozart portfolio add &lt;dir&gt;</code>.
                </p>`
              : html`<section class="card">
                  <table class="tbl">
                    <thead>
                      <tr>
                        <th>Project</th>
                        <th>Sprint</th>
                        <th class="num">Stories</th>
                        <th class="num">Points</th>
                        <th>Needs you</th>
                        <th class="num">Sprint cost</th>
                        <th class="num">Project cost</th>
                        <th>Last activity</th>
                        <th>Dashboard</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${sortProjects(rows).map((p) => html`<${Row} key=${p.dir} p=${p} />`)}
                    </tbody>
                  </table>
                </section>`
        }
        <p class="muted small">Read-only. Open a project's dashboard to approve, answer or steer it.</p>
      </div>
    </main>
  </div>`;
}

render(html`<${Portfolio} />`, document.getElementById("app")!);
