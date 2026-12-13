// One agent run: its record, what it did, and the prompt it got.
import { useEffect, useState } from "preact/hooks";
import { activityText } from "../lib/events.ts";
import { clock, duration, roleLabel, usd } from "../lib/format.ts";
import type { ActivityLine, RunRecord } from "../lib/types.ts";
import { getJson, useStore } from "../store.ts";
import { Empty, html, Section, StoryLink } from "../ui.ts";

interface RunDetail {
  record: RunRecord;
  prompt?: string;
  activity: ActivityLine[];
}

export function RunView({ id }: { id: string }) {
  const { activity: live } = useStore();
  const [d, setD] = useState<RunDetail | undefined>();
  const [err, setErr] = useState<string>();
  const liveCount = live.filter((a) => a.run === id).length;
  useEffect(() => {
    getJson<RunDetail>(`/api/runs/${id}`).then(setD, (e: Error) => setErr(e.message));
  }, [id, liveCount]);
  if (err)
    return html`<div class="page">
      <h1>${id}</h1>
      <p class="error">${err}</p>
    </div>`;
  if (!d) return html`<div class="page"><h1>${id}</h1></div>`;
  const r = d.record;
  return html`<div class="page">
    <div class="page-head">
      <h1>${r.id} · ${r.kind}</h1>
      <p class="muted">
        ${roleLabel(r.role)} ${r.agent} on
        ${r.harness.startsWith("fake:") ? "fake" : r.harness}${r.model ? ` (${r.model})` : ""}
        ${r.story ? html` · <${StoryLink} id=${r.story} />` : null} · started ${clock(r.started_at)}
      </p>
    </div>
    <div class="tiles">
      <div class="tile">
        <span>Result</span
        ><b>${r.finished_at ? [r.outcome, r.status, r.verdict].filter(Boolean).join(" · ") : "running"}</b>
      </div>
      <div class="tile"><span>Time</span><b>${duration(r.duration_ms)}</b></div>
      <div class="tile"><span>Tokens out</span><b>${r.usage?.outputTokens ?? "–"}</b></div>
      <div class="tile"><span>Cost</span><b>${usd(r.usage?.costUsd)}</b></div>
    </div>
    ${r.reason ? html`<p class="error">${r.reason}</p>` : null}
    ${r.summary ? html`<${Section} title="Summary"><p>${r.summary}</p><//>` : null}
    <${Section} title="Activity">
      ${
        d.activity.length
          ? html`<ul class="feed">
              ${d.activity.filter((a) => a.type !== "usage").map((a, i) => html`<li key=${i} class=${`act act-${a.type}`}><time>${clock(a.at)}</time><span class="txt">${activityText(a.type, a.text)}</span></li>`)}
            </ul>`
          : html`<${Empty}>No activity recorded (runs before Phase 2 have only a transcript).<//>`
      }
    <//>
    ${
      d.prompt
        ? html`<${Section} title="Prompt"
            ><details>
              <summary>Show the prompt (${d.prompt.length} characters)</summary>
              <pre class="prompt">${d.prompt}</pre>
            </details><//
          >`
        : null
    }
  </div>`;
}
