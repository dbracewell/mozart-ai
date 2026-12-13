// htm bound to Preact, Markdown rendering, and small shared components.
import { prLabel } from "./lib/pr.ts";
import type { StoryPr } from "./lib/types.ts";
import { h, type ComponentChildren } from "preact";
import htm from "htm";
import { marked } from "marked";
import { STATUS_LABEL, statusTone } from "./lib/format.ts";
import { normalizeTemplate } from "./lib/template.ts";
import type { StoryStatus } from "./lib/types.ts";

const raw = htm.bind(h);
const normalized = new WeakMap<TemplateStringsArray, TemplateStringsArray>();

export const html = ((strings: TemplateStringsArray, ...values: unknown[]) => {
  let s = normalized.get(strings);
  if (!s) {
    const out = normalizeTemplate(strings);
    s = Object.assign(out, { raw: out }) as unknown as TemplateStringsArray;
    normalized.set(strings, s);
  }
  return raw(s, ...values);
}) as typeof raw;

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Documents are written by agents: raw HTML in them is shown as text, and only http(s), mailto,
// relative and in-page links are kept.
marked.use({
  renderer: {
    html: ({ text }: { text: string }) => escapeHtml(text),
    link: ({ href, text }: { href: string; text: string }) =>
      /^(https?:|mailto:|#|\/|\.{0,2}\/?[\w-])/i.test(href) && !/^(javascript|data|vbscript):/i.test(href)
        ? `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${text}</a>`
        : text,
    image: ({ text }: { text: string }) => escapeHtml(text),
  },
});

export function Markdown({ text }: { text: string }) {
  return html`<div
    class="md"
    dangerouslySetInnerHTML=${{ __html: marked.parse(text, { async: false }) as string }}
  ></div>`;
}

export function StatusPill({ status }: { status: StoryStatus }) {
  return html`<span class=${`pill tone-${statusTone(status)}`}
    ><i aria-hidden="true"></i>${STATUS_LABEL[status]}</span
  >`;
}

export function PrPill({ pr }: { pr: StoryPr }) {
  const l = prLabel(pr);
  return html`<span class=${`pill tone-${l.tone}`}><i aria-hidden="true"></i>${l.text}</span>`;
}

export function StoryLink({ id, children }: { id: string; children?: ComponentChildren }) {
  return html`<a class="story-link" href=${`#/story/${id}`}>${children ?? id}</a>`;
}

export function Empty({ children }: { children: ComponentChildren }) {
  return html`<p class="empty">${children}</p>`;
}

export function Section({
  title,
  aside,
  children,
}: {
  title: string;
  aside?: ComponentChildren;
  children: ComponentChildren;
}) {
  return html`<section class="card">
    <header class="card-head">
      <h2>${title}</h2>
      ${aside ? html`<div class="card-aside">${aside}</div>` : null}
    </header>
    ${children}
  </section>`;
}
