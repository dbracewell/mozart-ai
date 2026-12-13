// Product, design, decisions and reports, rendered.
import { useEffect, useState } from "preact/hooks";
import { getJson, useStore } from "../store.ts";
import { Empty, html, Markdown } from "../ui.ts";

interface Doc {
  path: string;
  title: string;
  group: string;
}

export function Docs({ path }: { path?: string }) {
  const { state: st } = useStore();
  const [docs, setDocs] = useState<Doc[]>([]);
  const [text, setText] = useState<string>();
  const [err, setErr] = useState<string>();
  const seq = st?.lastSeq;
  useEffect(() => {
    void getJson<Doc[]>("/api/docs").then(setDocs);
  }, [seq]);
  const current = path ?? docs[0]?.path;
  useEffect(() => {
    if (!current) return;
    setErr(undefined);
    getJson<{ text: string }>(`/api/docs/${current}`).then(
      (d) => setText(d.text),
      (e: Error) => setErr(e.message),
    );
  }, [current, seq]);
  const groups = [...new Set(docs.map((d) => d.group))];
  return html`<div class="page docs">
    <nav class="doc-nav">
      ${groups.map(
        (g) =>
          html`<div class="doc-group">
            <h3>${g}</h3>
            ${docs.filter((d) => d.group === g).map((d) => html`<a class=${d.path === current ? "on" : ""} href=${`#/docs/${d.path}`}>${d.title}</a>`)}
          </div>`,
      )}
      ${!docs.length ? html`<${Empty}>No documents yet.<//>` : null}
    </nav>
    <article class="doc card">
      ${
        err
          ? html`<p class="error">${err}</p>`
          : text !== undefined
            ? html`<div class="muted small doc-path">.mozart/${current}</div>
                <${Markdown} text=${text} />`
            : null
      }
    </article>
  </div>`;
}
