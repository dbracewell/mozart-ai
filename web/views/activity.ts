// Live feed: agent messages, tool calls and file changes as they happen, with ledger events.
import { useState } from "preact/hooks";
import { clock } from "../lib/format.ts";
import { activityText, describeEvent } from "../lib/events.ts";
import type { ActivityLine } from "../lib/types.ts";
import { useStore } from "../store.ts";
import { Empty, html, Markdown, StoryLink } from "../ui.ts";

const ICON: Record<string, string> = { message: "💬", tool: "›", file: "✎", error: "!" };

function Line({ a }: { a: ActivityLine }) {
  return html`<li class=${`act act-${a.type} ${a.ok === false ? "bad" : ""}`}>
    <time>${clock(a.at)}</time>
    <span class="who">${a.agent ?? ""}${a.story ? html` · <${StoryLink} id=${a.story} />` : null}</span>
    <span class="ic" aria-hidden="true">${ICON[a.type] ?? "·"}</span>
    <span class="txt"
      >${a.type === "message" ? html`<${Markdown} text=${activityText(a.type, a.text)} />` : activityText(a.type, a.text)}</span
    >
    ${a.run ? html`<a class="run-link" href=${`#/run/${a.run}`}>${a.run}</a>` : null}
  </li>`;
}

export function Activity() {
  const { activity, events } = useStore();
  const [tab, setTab] = useState<"agents" | "events">("agents");
  const [story, setStory] = useState("");
  const acts = activity.filter((a) => !story || a.story === story);
  const evs = events.filter((e) => (!story || e.story === story) && describeEvent(e));
  const stories = [
    ...new Set([...activity.map((a) => a.story), ...events.map((e) => e.story)].filter(Boolean) as string[]),
  ].sort();
  return html`<div class="page">
    <div class="page-head">
      <h1>Activity</h1>
      <div class="row">
        <div class="seg">
          <button class=${tab === "agents" ? "on" : ""} onClick=${() => setTab("agents")}>Agents</button>
          <button class=${tab === "events" ? "on" : ""} onClick=${() => setTab("events")}>Events</button>
        </div>
        <label class="filter"
          >Story
          <select value=${story} onChange=${(e: Event) => setStory((e.target as HTMLSelectElement).value)}>
            <option value="">All</option>
            ${stories.map((s) => html`<option value=${s}>${s}</option>`)}
          </select>
        </label>
      </div>
    </div>
    ${
      tab === "agents"
        ? acts.length
          ? html`<ul class="feed">
              ${acts.map((a, i) => html`<${Line} key=${i} a=${a} />`)}
            </ul>`
          : html`<${Empty}
              >Agent activity appears here while runs are in flight. Past runs are under each story.<//
            >`
        : html`<ul class="feed">
            ${evs.map(
              (e) =>
                html`<li key=${e.seq} class="act act-event">
                  <time>${clock(e.ts)}</time>
                  <span class="who">${e.story ? html`<${StoryLink} id=${e.story} />` : ""}</span>
                  <span class="ic">·</span>
                  <span class="txt">${describeEvent(e)}</span>
                  ${e.run ? html`<a class="run-link" href=${`#/run/${e.run}`}>${e.run}</a>` : null}
                </li>`,
            )}
          </ul>`
    }
  </div>`;
}
