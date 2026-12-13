// Memory: search over everything Mozart keeps, learnings (what agents noted for next time) and
// follow-ups (review findings kept for later).
import { useEffect, useState } from "preact/hooks";
import { ago } from "../lib/format.ts";
import type { FollowUp, Learning, SearchHit } from "../lib/types.ts";
import { command, config, getJson, useStore } from "../store.ts";
import { Empty, html, Section, StoryLink } from "../ui.ts";

const KIND_LABEL: Record<string, string> = {
  learning: "Learning",
  finding: "Review finding",
  story: "Story",
  decision: "Decision",
  design: "Design",
  feature: "Feature",
  follow_up: "Follow-up",
  retro: "Retro",
  file: "File",
};

function Search() {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[] | undefined>();
  const run = (e: Event) => {
    e.preventDefault();
    if (!q.trim()) return setHits(undefined);
    void getJson<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}&limit=20`).then(setHits);
  };
  return html`<${Section}
    title="Search"
    aside=${html`<span class="muted small">What agents get from memory: learnings, review findings, stories, decisions, design, files.</span>`}
  >
    <form class="search" onSubmit=${run}>
      <input
        type="search"
        placeholder="e.g. body limit, atomic write, CLI options"
        value=${q}
        onInput=${(e: Event) => setQ((e.target as HTMLInputElement).value)}
      />
      <button class="btn" type="submit">Search</button>
    </form>
    ${
      hits === undefined
        ? null
        : hits.length
          ? html`<table class="tbl">
              <tbody>
                ${hits.map(
                  (h) =>
                    html`<tr>
                      <td class="nowrap"><span class="tag">${KIND_LABEL[h.kind] ?? h.kind}</span></td>
                      <td class="nowrap">
                        ${/^S-\d+$/.test(h.ref) ? html`<${StoryLink} id=${h.ref} />` : html`<b>${h.ref.length > 40 ? h.title : h.ref}</b>`}
                      </td>
                      <td>
                        ${h.title && h.title !== h.ref && !h.ref.endsWith(h.title) ? html`<div>${h.title}</div>` : null}
                        <div class="muted small">
                          ${h.text.length > 260 ? `${h.text.slice(0, 260)}…` : h.text}
                        </div>
                        ${h.story && h.story !== h.ref ? html`<div class="muted small"><${StoryLink} id=${h.story} /></div>` : null}
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>`
          : html`<${Empty}>Nothing found.<//>`
    }
  <//>`;
}

export function Learnings() {
  const { state: st } = useStore();
  const [learnings, setLearnings] = useState<Learning[]>([]);
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const [showAll, setShowAll] = useState(false);
  const seq = st?.lastSeq;
  const load = () => {
    void getJson<Learning[]>("/api/learnings").then(setLearnings);
    void getJson<FollowUp[]>("/api/follow-ups").then(setFollowUps);
  };
  useEffect(load, [seq]);
  const act = async (cmd: string, body: Record<string, unknown>) => {
    if (await command(cmd, body)) load();
  };
  const ls = learnings.filter((l) => showAll || l.status === "pending");
  const us = followUps.filter((u) => showAll || u.status === "open");
  const ro = config.readOnly;
  return html`<div class="page">
    <div class="page-head">
      <h1>Memory</h1>
      <label class="filter"
        ><input type="checkbox" checked=${showAll} onChange=${() => setShowAll(!showAll)} /> Show decided
        ones</label
      >
    </div>
    <${Search} />
    <${Section}
      title="Follow-ups"
      aside=${html`<span class="muted small">Findings from passing reviews. Open ones are offered when the next sprint is planned.</span>`}
    >
      ${
        us.length
          ? html`<table class="tbl">
              <tbody>
                ${us.map(
                  (u) =>
                    html`<tr>
                      <td><b>${u.id}</b></td>
                      <td><${StoryLink} id=${u.story} /></td>
                      <td>
                        ${u.text}
                        <div class="muted small">${u.source} · ${ago(u.created)}</div>
                      </td>
                      <td>
                        ${u.status === "open" && !ro ? html`<button class="btn ghost small" onClick=${() => act("follow-ups", { dismiss: [u.id] })}>Dismiss</button>` : html`<span class="muted">${u.status}</span>`}
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>`
          : html`<${Empty}>No open follow-ups.<//>`
      }
    <//>
    <${Section}
      title="Learnings"
      aside=${html`<span class="muted small">Accepted learnings are given to agents in later runs. The retro decides most of them.</span>`}
    >
      ${
        ls.length
          ? html`<table class="tbl">
              <tbody>
                ${ls.map(
                  (l) =>
                    html`<tr>
                      <td><b>${l.id}</b></td>
                      <td>
                        ${l.text}
                        <div class="muted small">
                          ${l.source}${l.tags.length ? ` · ${l.tags.join(", ")}` : ""}${l.similar_to ? ` · like ${l.similar_to}` : ""}${l.reason ? ` · ${l.reason}` : ""}
                        </div>
                      </td>
                      <td class="nowrap">
                        ${
                          l.status === "pending" && !ro
                            ? html`<button
                                  class="btn ghost small"
                                  onClick=${() => act("learnings", { accept: [l.id] })}
                                >
                                  Accept
                                </button>
                                <button
                                  class="btn ghost small"
                                  onClick=${() => act("learnings", { reject: [l.id] })}
                                >
                                  Reject
                                </button>`
                            : html`<span class="muted">${l.status}</span>`
                        }
                      </td>
                    </tr>`,
                )}
              </tbody>
            </table>`
          : html`<${Empty}>No pending learnings.<//>`
      }
    <//>
  </div>`;
}
