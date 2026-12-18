// "Change the sprint": a request for the Scrum Master (the `change` command), from the plan or a story.
import { useState } from "preact/hooks";
import { changeBlocked, changeBody } from "../lib/change.ts";
import { command, useStore } from "../store.ts";
import { html } from "../ui.ts";
import { Busy } from "./needs.ts";

export function ChangeSprint({ story, onDone }: { story?: string; onDone?: () => void }) {
  const { state: st } = useStore();
  const [text, setText] = useState("");
  if (!st) return null;
  const blocked = changeBlocked(st.serve, st.sprint);
  if (blocked === "read-only") return null;
  const body = changeBody(text, story ? [story] : []);
  return html`<form class="answer change" onSubmit=${(e: Event) => e.preventDefault()}>
    <textarea
      rows="3"
      placeholder=${
        story
          ? `What should change about ${story}? ("also export CSV", "do this instead: ...")`
          : 'What should change? ("S-003 should also export CSV", "instead of S-004, ...", "do U-7 now")'
      }
      value=${text}
      disabled=${!!blocked}
      onInput=${(e: Event) => setText((e.target as HTMLTextAreaElement).value)}
    ></textarea>
    <div class="row">
      <${Busy}
        disabled=${!!blocked || !body.request}
        onClick=${async () => {
          if (await command("change", { ...body })) {
            setText("");
            onDone?.();
          }
        }}
        >Ask the Scrum Master<//
      >
      <span class="muted small"
        >${
          blocked ??
          ([...body.stories, ...body.followUps].length
            ? `About ${[...body.stories, ...body.followUps].join(", ")}.`
            : "Mention stories (S-003) or follow-ups (U-7) to point at them.")
        }</span
      >
    </div>
  </form>`;
}
