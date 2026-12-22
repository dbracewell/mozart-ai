// A story: what it is, where it stands, its runs, reviews, notes, history and diff.
import { useEffect, useState } from "preact/hooks";
import { ago, clock, duration, roleLabel, STATUS_LABEL, usd } from "../lib/format.ts";
import type { FollowUp, RunRecord, Story } from "../lib/types.ts";
import { command, config, getJson, useStore } from "../store.ts";
import { Empty, html, PrPill, Section, StatusPill, StoryLink } from "../ui.ts";
import { ChangeSprint } from "./change.ts";

interface Detail {
  story: Story;
  runs: RunRecord[];
  diff?: string;
  stat?: string;
  followUps: FollowUp[];
}

export function Diff({ text }: { text: string }) {
  return html`<pre class="diff">
${text.split("\n").map((l) => {
      const c =
        l.startsWith("+++") || l.startsWith("---")
          ? "meta"
          : l.startsWith("+")
            ? "add"
            : l.startsWith("-")
              ? "del"
              : l.startsWith("@@")
                ? "hunk"
                : l.startsWith("diff ")
                  ? "file"
                  : "";
      return html`<span class=${c}>${l} </span>`;
    })}</pre>`;
}

export function RunsTable({ runs }: { runs: RunRecord[] }) {
  if (!runs.length) return html`<${Empty}>No runs yet.<//>`;
  return html`<table class="tbl">
    <thead>
      <tr>
        <th>Run</th>
        <th>Kind</th>
        <th>Agent</th>
        <th>Result</th>
        <th class="num">Time</th>
        <th class="num">Tokens out</th>
        <th class="num">Cost</th>
        <th>Started</th>
      </tr>
    </thead>
    <tbody>
      ${runs.map(
        (r) =>
          html`<tr>
            <td><a href=${`#/run/${r.id}`}>${r.id}</a></td>
            <td>${r.kind}</td>
            <td>
              ${r.agent}
              <span class="muted small">${r.harness.startsWith("fake:") ? "fake" : r.harness}</span>
            </td>
            <td>
              ${r.finished_at ? [r.outcome, r.status, r.verdict].filter(Boolean).join(" · ") : html`<b>running</b>`}${r.violations?.length ? html` <span class="tag warn" title=${r.violations.join(", ")}>wrote outside its paths</span>` : null}
            </td>
            <td class="num">${duration(r.duration_ms)}</td>
            <td class="num">${r.usage?.outputTokens ?? "–"}</td>
            <td class="num">${usd(r.usage?.costUsd)}</td>
            <td>${clock(r.started_at)}</td>
          </tr>`,
      )}
    </tbody>
  </table>`;
}

export function StoryView({ id }: { id: string }) {
  const { state: st } = useStore();
  const [d, setD] = useState<Detail | undefined>();
  const [err, setErr] = useState<string | undefined>();
  const seq = st?.lastSeq;
  useEffect(() => {
    getJson<Detail>(`/api/stories/${id}`).then(setD, (e: Error) => setErr(e.message));
  }, [id, seq]);
  if (err)
    return html`<div class="page">
      <h1>${id}</h1>
      <p class="error">${err}</p>
    </div>`;
  if (!d) return html`<div class="page"><h1>${id}</h1></div>`;
  const s = d.story;
  const card = st?.stories.find((x) => x.id === id);
  const stuck = ["escalated", "failed", "blocked"].includes(s.status);
  return html`<div class="page story">
    <div class="page-head">
      <h1><span class="sid">${s.id}</span> ${s.title}</h1>
      <div class="row">
        <${StatusPill} status=${s.status} />
        <span class="muted"
          >${s.estimate} pt · ${s.risk}
          risk${s.epic ? ` · ${s.epic}` : ""}${card?.sprint ? ` · ${card.sprint}` : ""} ·
          ${s.issue ? html`<a href=${s.issue.url} target="_blank" rel="noreferrer">issue #${s.issue.number}</a> · ` : null}
          ${usd(card?.costUsd ?? 0)}</span
        >
      </div>
    </div>
    ${
      stuck && !config.readOnly
        ? html`<div class="row actions">
            ${s.status === "escalated" ? html`<button class="btn primary" onClick=${() => command("retry", { story: id })}>Retry</button>` : null}
            <button
              class="btn ghost"
              onClick=${() => {
                if (confirm(`Cancel ${id}?`)) void command("cancel", { story: id });
              }}
            >
              Cancel the story
            </button>
          </div>`
        : null
    }
    ${
      s.status === "cancelled" && !config.readOnly
        ? html`<div class="row actions">
            <button
              class="btn ghost"
              title="For work you did yourself, or that is not needed: the stories that depend on it can start"
              onClick=${() => {
                const note = prompt(
                  `Mark ${id} done? The stories that depend on it can then start. A note for their engineers (optional):`,
                );
                if (note !== null) void command("done", { story: id, note });
              }}
            >
              Mark as done
            </button>
          </div>`
        : null
    }
    ${
      !config.readOnly && !["done", "merged", "cancelled", "verified", "merging"].includes(s.status)
        ? html`<details class="change-story">
            <summary>Change this story</summary>
            <${ChangeSprint} story=${s.id} />
          </details>`
        : null
    }
    <div class="grid2">
      <${Section} title="Story">
        <p>${s.description || html`<span class="muted">No description.</span>`}</p>
        <h3>Acceptance criteria</h3>
        <ul>
          ${s.acceptance_criteria.map((c) => html`<li>${c}</li>`)}
        </ul>
        ${s.depends_on.length ? html`<p>After ${s.depends_on.map((x, i) => html`${i ? ", " : ""}<${StoryLink} id=${x} />`)}</p>` : null}
        ${card?.role ? html`<p>Implemented by the ${roleLabel(card.role)}</p>` : null}
        ${s.needs.length ? html`<p>Reviews: ${s.needs.map(roleLabel).join(", ")}</p>` : null}
        ${s.areas.length ? html`<p class="muted small">Areas: ${s.areas.join(", ")}</p>` : null}
      <//>
      ${
        card?.pr
          ? html`<${Section} title="Pull request">
              <div class="row">
                <${PrPill} pr=${card.pr} />
                <a class="btn ghost" href=${card.pr.url} target="_blank" rel="noopener"
                  >Open PR #${card.pr.number}</a
                >
              </div>
              ${
                card.pr.checks.length
                  ? html`<ul class="checks">
                      ${card.pr.checks.map(
                        (c) =>
                          html`<li>
                            ${c.url ? html`<a href=${c.url} target="_blank" rel="noopener">${c.name}</a>` : c.name}:
                            ${c.state}
                          </li>`,
                      )}
                    </ul>`
                  : html`<p class="muted small">No checks reported.</p>`
              }
            <//>`
          : null
      }
      <${Section} title="History">
        <ol class="timeline">
          ${[...s.history].reverse().map(
            (h) =>
              html`<li>
                <time title=${h.at}>${ago(h.at)}</time>
                <span>${STATUS_LABEL[h.to as keyof typeof STATUS_LABEL] ?? h.to}</span>
                ${h.reason ? html`<span class="muted">${h.reason}</span>` : null}
              </li>`,
          )}
        </ol>
      <//>
    </div>
    ${
      s.questions.length
        ? html`<${Section} title="Open questions"
            ><ul>
              ${s.questions.map((q) => html`<li>${q}</li>`)}
            </ul><//
          >`
        : null
    }
    ${
      s.summary
        ? html`<${Section} title="Engineer's summary"
            ><p>${s.summary}</p>
            ${s.files_changed.length ? html`<p class="muted small">${s.files_changed.join(", ")}</p>` : null}<//
          >`
        : null
    }
    <${Section} title="Runs"><${RunsTable} runs=${d.runs} /><//>
    ${
      s.reviews.length
        ? html`<${Section} title="Reviews"
            >${s.reviews.map(
              (r) =>
                html`<div class=${`review v-${r.verdict}`}>
                  <div>
                    <b>${roleLabel(r.role)}</b> · cycle ${r.cycle + 1} ·
                    <span class="verdict">${r.verdict}</span> · <a href=${`#/run/${r.run}`}>${r.run}</a>
                  </div>
                  ${r.summary ? html`<p>${r.summary}</p>` : null}
                  ${
                    r.findings.length
                      ? html`<ul>
                          ${r.findings.map((f) => html`<li>${f}</li>`)}
                        </ul>`
                      : null
                  }
                </div>`,
            )}<//
          >`
        : null
    }
    ${
      d.followUps.length
        ? html`<${Section} title="Follow-ups"
            ><ul>
              ${d.followUps.map((u) => html`<li><b>${u.id}</b> ${u.text} <span class="muted">(${u.status})</span></li>`)}
            </ul><//
          >`
        : null
    }
    ${
      s.notes.length
        ? html`<${Section} title="Notes"
            ><ul class="notes">
              ${s.notes.map((n) => html`<li><span class="tag">${n.kind.replace("_", " ")}</span> <span class="pre">${n.text}</span></li>`)}
            </ul><//
          >`
        : null
    }
    ${
      d.diff
        ? html`<${Section}
            title="Changes"
            aside=${html`<span class="muted small">${s.branch} vs integration</span>`}
            ><${Diff} text=${d.diff}
          /><//>`
        : d.stat
          ? html`<${Section} title="Changes"><pre class="stat">${d.stat}</pre><//>`
          : null
    }
  </div>`;
}
