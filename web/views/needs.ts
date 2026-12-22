// Home: what only the human can unblock, each with its action; otherwise what happens next.
import { useState } from "preact/hooks";
import { ago, usd } from "../lib/format.ts";
import type { DashboardState, NeedsYouItem } from "../lib/types.ts";
import { command, config, useStore } from "../store.ts";
import { html, StoryLink } from "../ui.ts";

const GATE_REVIEW: Record<string, { href: string; label: string }[]> = {
  features: [
    { href: "#/docs/product/features.md", label: "Read features.md" },
    { href: "#/docs/product/vision.md", label: "Read the vision" },
  ],
  design: [{ href: "#/docs", label: "Read the design" }],
  sprint: [
    { href: "#/graph", label: "See the plan" },
    { href: "#/board", label: "See the stories" },
  ],
};

export function Busy({
  onClick,
  children,
  kind = "primary",
  disabled = false,
}: {
  onClick: () => Promise<unknown>;
  children: unknown;
  kind?: string;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  return html`<button
    class=${`btn ${kind}`}
    disabled=${busy || disabled || config.readOnly}
    onClick=${async () => {
      setBusy(true);
      try {
        await onClick();
      } finally {
        setBusy(false);
      }
    }}
  >
    ${children}
  </button>`;
}

function Answer({ story }: { story: string }) {
  const [text, setText] = useState("");
  return html`<form class="answer" onSubmit=${(e: Event) => e.preventDefault()}>
    <textarea
      rows="2"
      placeholder="Your answer"
      value=${text}
      disabled=${config.readOnly}
      onInput=${(e: Event) => setText((e.target as HTMLTextAreaElement).value)}
    ></textarea>
    <${Busy}
      disabled=${!text.trim()}
      onClick=${async () => {
        if (await command("answer", { story, answer: text })) setText("");
      }}
      >Answer<//
    >
  </form>`;
}

function Item({ item, isNew }: { item: NeedsYouItem; isNew: boolean }) {
  const cls = `need ${isNew ? "is-new" : ""}`;
  switch (item.kind) {
    case "gate":
      return html`<article class=${`${cls} need-gate`}>
        <div class="need-kind">Approval</div>
        <h3>${item.text}</h3>
        <div class="row">
          ${GATE_REVIEW[item.gate]?.map((l) => html`<a class="btn ghost" href=${l.href}>${l.label}</a>`)}
          <${Busy} onClick=${() => command("approve", { gate: item.gate })}>Approve ${item.gate}<//>
        </div>
      </article>`;
    case "question":
      return html`<article class=${cls}>
        <div class="need-kind">Question${item.escalation ? ` · ${item.escalation}` : ""}</div>
        <h3><${StoryLink} id=${item.story} /> ${item.title}</h3>
        <ul class="questions">
          ${item.questions.map((q) => html`<li>${q}</li>`)}
        </ul>
        <${Answer} story=${item.story} />
      </article>`;
    case "permission":
      return html`<article class=${cls}>
        <div class="need-kind">Permission</div>
        <h3><${StoryLink} id=${item.story} /> ${item.title}</h3>
        <p>The engineer was denied ${item.commands.length === 1 ? "this command" : "these commands"}:</p>
        <ul class="cmds">
          ${item.commands.map((c) => html`<li><code>${c}</code></li>`)}
        </ul>
        ${item.questions.length ? html`<p class="muted">${item.questions.join(" ")}</p>` : null}
        <div class="row">
          <${Busy} onClick=${() => command("allow", { story: item.story })}>Allow and resume<//>
          <${Busy} kind="ghost" onClick=${() => command("cancel", { story: item.story })}>Cancel the story<//>
        </div>
        <details>
          <summary>Answer instead</summary>
          <${Answer} story=${item.story} />
        </details>
      </article>`;
    case "escalated":
      return html`<article class=${cls}>
        <div class="need-kind critical">Escalated</div>
        <h3><${StoryLink} id=${item.story} /> ${item.title}</h3>
        <p>${item.reason}</p>
        <div class="row">
          <${Busy} onClick=${() => command("retry", { story: item.story })}>Retry<//>
          <${Busy} kind="ghost" onClick=${() => command("cancel", { story: item.story })}>Cancel<//>
          <a class="btn ghost" href=${`#/story/${item.story}`}>See what happened</a>
        </div>
      </article>`;
    case "waiting":
      return html`<article class=${cls}>
        <div class="need-kind">Waiting</div>
        <h3><${StoryLink} id=${item.story} /> ${item.title}</h3>
        <p>
          Waits on ${item.on.map((id, i) => html`${i ? ", " : ""}<${StoryLink} id=${id} />`)}, which
          ${item.on.length === 1 ? "is" : "are"}
          ${item.cancelled.length === item.on.length ? "cancelled" : item.cancelled.length ? "escalated or cancelled" : "escalated"}.
        </p>
        ${
          item.cancelled.length
            ? html`<p class="muted">
                  If you did ${item.cancelled.length === 1 ? "it" : "them"} yourself, or ${item.story} does
                  not need ${item.cancelled.length === 1 ? "it" : "them"}, mark as done to let ${item.story}
                  start.
                </p>
                <div class="row">
                  ${item.cancelled.map((id) => html`<${Busy} onClick=${() => command("done", { story: id })}>Mark ${id} done<//>`)}
                </div>`
            : null
        }
      </article>`;
    case "planning":
      return html`<article class=${cls}>
        <div class="need-kind critical">Planning failed</div>
        <h3>The next sprint could not be planned</h3>
        <p>${item.message}</p>
        <div class="row">
          <${Busy} onClick=${() => command("plan", { next: item.next })}>Plan again<//>
          ${item.run ? html`<a class="btn ghost" href=${`#/run/${item.run}`}>What the agent said</a>` : null}
        </div>
      </article>`;
    case "pr_review":
      return html`<article class=${cls}>
        <div class="need-kind">PR review</div>
        <h3><${StoryLink} id=${item.story} /> ${item.title}</h3>
        <p>
          CI passed on PR #${item.number}. Review it on the forge: Mozart merges it when you approve, and
          sends requested changes back to the engineer.
        </p>
        <div class="row">
          <a class="btn primary" href=${item.url} target="_blank" rel="noopener">Open PR #${item.number}</a>
          <${Busy} kind="ghost" onClick=${() => command("check-prs")}>I've reviewed it: check now<//>
        </div>
      </article>`;
    case "promote":
      return html`<article class=${cls}>
        <div class="need-kind">Promote</div>
        <h3>Merge ${item.sprint} into the main branch</h3>
        <p>
          The sprint's stories are merged into the integration branch. PR #${item.number} brings them to the
          main branch; Mozart never merges it, so review and merge it on the forge.
        </p>
        <div class="row">
          <a class="btn primary" href=${item.url} target="_blank" rel="noopener">Open PR #${item.number}</a>
          <${Busy} kind="ghost" onClick=${() => command("check-promote")}>I've merged it<//>
        </div>
      </article>`;
    case "budget":
      return html`<article class=${cls}>
        <div class="need-kind critical">Budget</div>
        <h3>${item.text}</h3>
        <p class="muted">
          Spent ${usd(item.spent)} of ${usd(item.limit)}. Raise <code>budget.per_sprint_usd</code> in
          <code>.mozart/project.yaml</code>, then resume.
        </p>
        <${Busy} onClick=${() => command("resume")}>Resume<//>
      </article>`;
  }
}

function Next({ st }: { st: DashboardState }) {
  const s = st.serve;
  // The promote PR can wait while the next sprint is planned.
  const waiting = st.needsYou.some((i) => i.kind !== "promote");
  // With items above, only say something when the team is busy or there is something else to do.
  if (waiting && s.engine !== "running" && s.engine !== "planning" && s.engine !== "paused") return null;
  const running = st.stories.filter((x) => x.active);
  const g = st.gates;
  const canPlan = g.featuresApproved && (!st.sprint || g.sprintDone || !g.planReady);
  return html`<div class="next card">
    ${
      s.engine === "running"
        ? html`<h3>The team is working</h3>
            <p>
              ${running.length ? html`${running.map((x, i) => html`${i ? ", " : ""}<${StoryLink} id=${x.id} /> (${x.active?.kind})`)}` : "Between runs."}
            </p>`
        : s.engine === "planning"
          ? s.changing
            ? html`<h3>Changing the sprint</h3>
                <p>The Scrum Master is working on your change. Its run appears in Activity.</p>`
            : html`<h3>Planning</h3>
                <p>The Tech Manager and Scrum Master are at work. Their runs appear in Activity.</p>`
          : s.engine === "paused"
            ? html`<h3>Paused</h3>
                <p>Running agents were stopped; resume to continue the sprint.</p>`
            : !st.gates.featuresDrafted
              ? html`<h3>Start with the product</h3>
                  <p>
                    Tell the Program Manager what you want to build: <a href="#/chat">open the PM chat</a>.
                  </p>`
              : html`<h3>Nothing needs you</h3>
                  <p>${st.next ?? ""}</p>`
    }
    <div class="row">
      ${
        canPlan && s.engine !== "planning" && s.mode === "serve"
          ? html`<${Busy} onClick=${() => command("plan", { next: !!st.sprint })}
              >${st.sprint ? "Plan the next sprint" : "Plan"}<//
            >`
          : null
      }
      ${s.mode === "serve" && s.engine === "paused" ? html`<${Busy} onClick=${() => command("resume")}>Resume<//>` : null}
      ${
        g.sprintDone && s.mode === "serve" && s.engine === "idle"
          ? html`<${Busy} kind="ghost" disabled=${!!s.reporting} onClick=${() => command("report")}
                >${s.reporting ? "The PM is writing the report…" : "Write the PM report"}<//
              >
              <a class="btn ghost" href="#/chat">Change the features</a>`
          : null
      }
    </div>
    ${s.message && !waiting && s.engine === "idle" && s.message !== st.next ? html`<pre class="message">${s.message}</pre>` : null}
  </div>`;
}

// htm drops whitespace that spans a line break, so sentences are built as strings.
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
export const reviewLine = (st: DashboardState): string => {
  const parts = [plural(st.followUpsOpen, "open follow-up"), plural(st.learningsPending, "pending learning")];
  if (st.promptNotesPending) parts.unshift(plural(st.promptNotesPending, "prompt note") + " to approve");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
};

export function NeedsYou() {
  const { state: st, seenAt } = useStore();
  if (!st) return null;
  const now = Date.now();
  return html`<div class="page needs">
    <h1>Needs you ${st.needsYou.length ? html`<span class="count">${st.needsYou.length}</span>` : null}</h1>
    ${
      st.needsYou.length
        ? html`<div class="needs-list">
            ${st.needsYou.map((n) => html`<${Item} key=${n.text} item=${n} isNew=${now - (seenAt.get(n.text) ?? 0) < 60_000} />`)}
          </div>`
        : null
    }
    <${Next} st=${st} />
    ${
      st.followUpsOpen || st.learningsPending || st.promptNotesPending
        ? html`<p class="muted">${reviewLine(st)}: <a href="#/learnings">review them</a>.</p>`
        : null
    }
    <p class="muted small">Updated ${ago(st.generatedAt)}.</p>
  </div>`;
}
