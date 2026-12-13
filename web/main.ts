// The Mozart dashboard: an app shell with hash routes over one store (store.ts).
import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { command, config, connect, useStore } from "./store.ts";
import { html } from "./ui.ts";
import { Activity } from "./views/activity.ts";
import { Board } from "./views/board.ts";
import { Chat } from "./views/chat.ts";
import { Costs } from "./views/costs.ts";
import { Docs } from "./views/docs.ts";
import { Graph } from "./views/graph.ts";
import { Learnings } from "./views/learnings.ts";
import { NeedsYou } from "./views/needs.ts";
import { RunView } from "./views/run.ts";
import { StoryView } from "./views/story.ts";
import { Team } from "./views/team.ts";

function useRoute(): string[] {
  const read = () => location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  const [route, setRoute] = useState(read());
  useEffect(() => {
    const on = () => {
      setRoute(read());
      window.scrollTo(0, 0);
    };
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  return route;
}

type Theme = "light" | "dark" | "auto";

function applyTheme(t: Theme): void {
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
}

function ThemeToggle() {
  const fromUrl = new URLSearchParams(location.search).get("theme") as Theme | null;
  const [t, setT] = useState<Theme>(
    fromUrl ?? (localStorage.getItem("mozart-theme") as Theme | null) ?? "auto",
  );
  useEffect(() => {
    applyTheme(t);
    localStorage.setItem("mozart-theme", t);
  }, [t]);
  const next: Record<Theme, Theme> = { auto: "light", light: "dark", dark: "auto" };
  return html`<button class="btn ghost small" title="Theme" onClick=${() => setT(next[t])}>
    ${{ auto: "◐ Auto", light: "☀ Light", dark: "☾ Dark" }[t]}
  </button>`;
}

const ENGINE_LABEL: Record<string, string> = {
  running: "Running",
  idle: "Idle",
  paused: "Paused",
  planning: "Planning",
  stopping: "Stopping",
  read_only: "Watching",
};

function Header() {
  const { state: st, connected } = useStore();
  const s = st?.serve;
  return html`<header class="top">
    <a class="brand" href="#/">Mozart</a>
    <span class="project"
      >${st?.project ?? ""}${st?.sprint ? html` · <span class="muted">${st.sprint.id} (${st.sprint.status})</span>` : null}</span
    >
    <span class="spacer"></span>
    ${
      s
        ? html`<span class=${`engine e-${s.engine}`} title=${s.message ?? ""}
            ><i aria-hidden="true"></i>${
              s.engine === "idle" && st?.needsYou.length
                ? "Waiting for you"
                : (ENGINE_LABEL[s.engine] ?? s.engine)
            }</span
          >`
        : null
    }
    ${!config.readOnly && s?.engine === "running" ? html`<button class="btn ghost small" onClick=${() => command("pause")}>Pause</button>` : null}
    ${!config.readOnly && s?.engine === "paused" ? html`<button class="btn ghost small" onClick=${() => command("resume")}>Resume</button>` : null}
    ${config.readOnly ? html`<span class="tag" title="Another mozart drives this project; this dashboard only watches">read-only</span>` : null}
    ${!connected ? html`<span class="tag warn">reconnecting…</span>` : null}
    <${ThemeToggle} />
  </header>`;
}

const NAV: { key: string; label: string }[] = [
  { key: "", label: "Needs you" },
  { key: "chat", label: "PM chat" },
  { key: "board", label: "Board" },
  { key: "graph", label: "Plan" },
  { key: "activity", label: "Activity" },
  { key: "team", label: "Team" },
  { key: "costs", label: "Costs" },
  { key: "docs", label: "Docs" },
  { key: "learnings", label: "Memory" },
];

function Nav({ at }: { at: string }) {
  const { state: st } = useStore();
  const badge = (k: string) =>
    k === ""
      ? st?.needsYou.length
      : k === "learnings"
        ? st
          ? st.followUpsOpen + st.learningsPending + st.promptNotesPending
          : 0
        : 0;
  return html`<nav class="side">
    ${NAV.map((n) => {
      const b = badge(n.key);
      return html`<a class=${at === n.key ? "on" : ""} href=${`#/${n.key}`}
        >${n.label}${b ? html`<span class=${`badge ${n.key === "" ? "hot" : ""}`}>${b}</span>` : null}</a
      >`;
    })}
  </nav>`;
}

function Toasts() {
  const { toasts } = useStore();
  return html`<div class="toasts" aria-live="polite">
    ${toasts.map((t) => html`<div key=${t.id} class=${`toast ${t.kind}`}>${t.text}</div>`)}
  </div>`;
}

function Page({ route }: { route: string[] }) {
  const [head, ...rest] = route;
  switch (head) {
    case undefined:
    case "needs":
      return html`<${NeedsYou} />`;
    case "chat":
      return html`<${Chat} />`;
    case "board":
      return html`<${Board} />`;
    case "graph":
      return html`<${Graph} />`;
    case "activity":
      return html`<${Activity} />`;
    case "team":
      return html`<${Team} />`;
    case "costs":
      return html`<${Costs} />`;
    case "docs":
      return html`<${Docs} path=${rest.length ? rest.join("/") : undefined} />`;
    case "learnings":
      return html`<${Learnings} />`;
    case "story":
      return html`<${StoryView} id=${rest[0] ?? ""} />`;
    case "run":
      return html`<${RunView} id=${rest[0] ?? ""} />`;
    default:
      return html`<div class="page"><h1>Not found</h1></div>`;
  }
}

function App() {
  const route = useRoute();
  const { state: st, error } = useStore();
  useEffect(() => {
    const n = st?.needsYou.length ?? 0;
    document.title = `${n ? `(${n}) ` : ""}Mozart${st ? ` · ${st.project}` : ""}`;
  }, [st?.needsYou.length, st?.project]);
  const at = ["story", "run"].includes(route[0] ?? "") ? "" : (route[0] ?? "");
  return html`<div class="app">
    <${Header} />
    <${Nav} at=${route[0] === "needs" ? "" : at} />
    <main>
      ${error && !st ? html`<p class="error">Cannot reach the Mozart server: ${error}</p>` : null}
      ${st ? html`<${Page} route=${route} />` : !error ? html`<p class="muted">Loading…</p>` : null}
    </main>
    <${Toasts} />
  </div>`;
}

connect();
render(html`<${App} />`, document.getElementById("app")!);
