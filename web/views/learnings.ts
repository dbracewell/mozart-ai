// Memory: search over everything Mozart keeps, learnings (what agents noted for next time) and
// follow-ups (review findings kept for later).
import { useEffect, useState } from "preact/hooks";
import { ago } from "../lib/format.ts";
import type { FollowUp, Learning, PromptNote, SearchHit } from "../lib/types.ts";
import { changeBlocked } from "../lib/change.ts";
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

function PromptNotes({
  notes,
  showAll,
  act,
}: {
  notes: PromptNote[];
  showAll: boolean;
  act: (cmd: string, body: Record<string, unknown>) => Promise<void>;
}) {
  const [edits, setEdits] = useState<Record<string, string>>({});
  const ro = config.readOnly;
  const shown = notes.filter((n) => showAll || n.status === "pending" || n.status === "approved");
  const role = (r: string) => r.replaceAll("_", " ");
  return html`<${Section}
    title="Prompt notes"
    aside=${html`<span class="muted small">The retro proposes them; approved ones are added to that role's prompt in this project.</span>`}
  >
    ${
      shown.length
        ? html`<table class="tbl">
            <tbody>
              ${shown.map(
                (n) =>
                  html`<tr>
                    <td class="nowrap">
                      <b>${n.id}</b>
                      <div class="muted small">${role(n.role)}</div>
                    </td>
                    <td>
                      ${
                        n.status === "pending" && !ro
                          ? html`<textarea
                              rows="2"
                              value=${edits[n.id] ?? n.text}
                              onInput=${(e: Event) => setEdits({ ...edits, [n.id]: (e.target as HTMLTextAreaElement).value })}
                            ></textarea>`
                          : html`<div>${n.text}</div>`
                      }
                      <div class="muted small">
                        ${n.reason ? `Why: ${n.reason}` : ""}${n.sprint ? ` · ${n.sprint} retro` : ""}${n.note ? ` · ${n.note}` : ""}
                      </div>
                    </td>
                    <td class="nowrap">
                      ${
                        ro
                          ? html`<span class="muted">${n.status}</span>`
                          : n.status === "pending"
                            ? html`<button
                                  class="btn small"
                                  onClick=${() =>
                                    act("prompt-notes", {
                                      approve: [n.id],
                                      ...(edits[n.id] !== undefined && edits[n.id] !== n.text
                                        ? { text: { [n.id]: edits[n.id] } }
                                        : {}),
                                    })}
                                >
                                  Approve
                                </button>
                                <button
                                  class="btn ghost small"
                                  onClick=${() => act("prompt-notes", { reject: [n.id] })}
                                >
                                  Reject
                                </button>`
                            : n.status === "approved"
                              ? html`<span class="muted">approved</span>
                                  <button
                                    class="btn ghost small"
                                    onClick=${() => act("prompt-notes", { retire: [n.id] })}
                                  >
                                    Retire
                                  </button>`
                              : html`<span class="muted">${n.status}</span>`
                      }
                    </td>
                  </tr>`,
              )}
            </tbody>
          </table>`
        : html`<${Empty}>No prompt notes yet. The retro proposes them at the end of a sprint.<//>`
    }
  <//>`;
}

export function Learnings() {
  const { state: st } = useStore();
  const [learnings, setLearnings] = useState<Learning[]>([]);
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const [notes, setNotes] = useState<PromptNote[]>([]);
  const [showAll, setShowAll] = useState(false);
  const seq = st?.lastSeq;
  const load = () => {
    void getJson<Learning[]>("/api/learnings").then(setLearnings);
    void getJson<FollowUp[]>("/api/follow-ups").then(setFollowUps);
    void getJson<PromptNote[]>("/api/prompt-notes").then(setNotes);
  };
  useEffect(load, [seq]);
  const act = async (cmd: string, body: Record<string, unknown>) => {
    if (await command(cmd, body)) load();
  };
  const ls = learnings.filter((l) => showAll || l.status === "pending");
  const us = followUps.filter((u) => showAll || u.status === "open");
  const ro = config.readOnly;
  const canDoNow = !!st && !changeBlocked(st.serve, st.sprint);
  return html`<div class="page">
    <div class="page-head">
      <h1>Memory</h1>
      <label class="filter"
        ><input type="checkbox" checked=${showAll} onChange=${() => setShowAll(!showAll)} /> Show decided
        ones</label
      >
    </div>
    <${Search} />
    <${PromptNotes} notes=${notes} showAll=${showAll} act=${act} />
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
                        ${u.status === "open" && !ro ? html`<button class="btn ghost small" disabled=${!canDoNow} title=${canDoNow ? "The Scrum Master adds it to the current sprint" : "No sprint to add it to"} onClick=${() => act("change", { request: "", followUps: [u.id] })}>Do this sprint</button> <button class="btn ghost small" onClick=${() => act("follow-ups", { dismiss: [u.id] })}>Dismiss</button>` : html`<span class="muted">${u.status}</span>`}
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
