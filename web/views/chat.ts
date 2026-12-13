// Talk with the Program Manager: shape the product before the first sprint, then ask about progress
// or change the product (which sends the features back for approval).
import { useEffect, useRef, useState } from "preact/hooks";
import { clock, usd } from "../lib/format.ts";
import type { ChatMessage } from "../lib/types.ts";
import { command, config, loadChat, useStore } from "../store.ts";
import { html, Markdown } from "../ui.ts";

function Message({ m }: { m: ChatMessage }) {
  if (m.role === "system") return html`<div class="chat-sys">${m.text}</div>`;
  return html`<div class=${`chat-msg ${m.role}`}>
    <div class="chat-meta">
      ${m.role === "pm" ? "Program Manager" : "You"} ·
      ${clock(m.at)}${m.costUsd !== undefined ? ` · ${usd(m.costUsd)}` : ""}${m.run ? html` · <a href=${`#/run/${m.run}`}>${m.run}</a>` : null}
    </div>
    ${m.role === "pm" ? html`<${Markdown} text=${m.text} />` : html`<div class="pre">${m.text}</div>`}
    ${
      m.files?.length
        ? html`<div class="chat-files">
            Changed
            ${m.files.map((f, i) => html`${i ? ", " : ""}<a href=${`#/docs/${f.replace(/^\.mozart\//, "")}`}>${f.replace(/^\.mozart\//, "")}</a>`)}
          </div>`
        : null
    }
  </div>`;
}

export function Chat() {
  const { chat, state: st } = useStore();
  const [text, setText] = useState("");
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => void loadChat(), []);
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [chat?.messages.length, chat?.busy]);
  if (!chat) return html`<div class="page"><h1>PM chat</h1></div>`;
  const discover = chat.state.mode === "discover";
  // Only the current conversation: from the last "New ..." marker on.
  const lastReset = chat.messages
    .map((m) => m.role === "system" && m.text.startsWith("New "))
    .lastIndexOf(true);
  const shown = chat.messages.slice(Math.max(0, lastReset));
  const send = async (body: Record<string, unknown>) => {
    if (await command("chat", body)) setText("");
  };
  const canSend = !config.readOnly && !chat.busy;
  return html`<div class="page chat">
    <div class="page-head">
      <h1>PM chat</h1>
      <div class="row">
        <span class="muted small"
          >${discover ? "Product interview: the PM writes the vision and features." : "Ask about progress, or change the product."}</span
        >
        ${!config.readOnly ? html`<button class="btn ghost small" disabled=${chat.busy} onClick=${() => command("chat-reset").then(loadChat)}>New conversation</button>` : null}
      </div>
    </div>
    <div class="chat-log card">
      ${shown.filter((m) => !(m.role === "system" && m.text.startsWith("New "))).map((m, i) => html`<${Message} key=${i} m=${m} />`)}
      ${
        !shown.some((m) => m.role !== "system") && !chat.busy
          ? html`<p class="muted">
              ${
                discover
                  ? "Describe your idea, or press Start and the PM will interview you."
                  : 'For example: "How is the sprint going?" or "Add tags to todos, and due dates as a must."'
              }
            </p>`
          : null
      }
      ${
        chat.busy
          ? html`<div class="chat-msg pm thinking">
              <div class="chat-meta">Program Manager</div>
              <span class="dots">Thinking</span>
            </div>`
          : null
      }
      <div ref=${end}></div>
    </div>
    ${
      st && st.gates.featuresChangedSinceApproval
        ? html`<p class="notice">
            The features changed since you approved them.
            <a href="#/docs/product/features.md">Review them</a>, then approve on <a href="#/">Needs you</a>.
          </p>`
        : null
    }
    <form
      class="chat-input"
      onSubmit=${(e: Event) => {
        e.preventDefault();
        if (text.trim()) void send({ text });
      }}
    >
      <textarea
        rows="3"
        placeholder=${discover ? "Your idea or answer" : "Ask or ask for a change"}
        value=${text}
        disabled=${!canSend}
        onInput=${(e: Event) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown=${(e: KeyboardEvent) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && text.trim()) {
            e.preventDefault();
            void send({ text });
          }
        }}
      ></textarea>
      <div class="col-btns">
        <button class="btn primary" type="submit" disabled=${!canSend || !text.trim()}>Send</button>
        ${
          discover && !shown.some((m) => m.role === "pm")
            ? html`<button class="btn ghost" type="button" disabled=${!canSend} onClick=${() => send({})}>
                Start
              </button>`
            : null
        }
        ${
          discover && shown.some((m) => m.role === "pm")
            ? html`<button
                class="btn ghost"
                type="button"
                disabled=${!canSend}
                title="The PM writes the product files from what it knows"
                onClick=${() => send({ wrapUp: true, text: text.trim() || undefined })}
              >
                Wrap up
              </button>`
            : null
        }
      </div>
    </form>
    <p class="muted small">⌘/Ctrl + Enter sends.</p>
  </div>`;
}
