// Context broker (docs/05-harness-adapters.md, "Prompt package"): assembles each run's task prompt
// from the ledger, with a size cap per section so prompts stay focused. The role instructions are sent
// separately as the system prompt (src/roles.ts).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ProjectConfig } from "../config/project.ts";
import type { RoleSummary } from "../config/team.ts";
import { LedgerIndex } from "../ledger/index.ts";
import { LAYOUT, MOZART_DIR, type Ledger } from "../ledger/ledger.ts";
import type { Epic, FollowUp, Sprint, Story, StoryNote } from "../ledger/schemas.ts";
import { cachedRepoMap, renderRepoMap } from "../memory/repo-map.ts";
import { storyQuery, type SearchHit } from "../memory/search.ts";
import { designExcerpt } from "./design.ts";

/** Characters per section (roughly 4 characters per token). */
export const CAPS = {
  brief: 8_000,
  design: 12_000,
  decisions: 4_000,
  dependencies: 4_000,
  memory: 6_000,
  repoMap: 4_000,
  repoMapPlanning: 8_000,
  notes: 10_000,
  diff: 40_000,
};

export function cap(text: string, max: number, what = "section"): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[... ${what} truncated: ${text.length - max} more characters]`;
}

/** The last `max` characters (for logs and test output, where the end matters most). */
export function capTail(text: string, max: number): string {
  return text.length <= max
    ? text
    : `[... ${text.length - max} earlier characters omitted]\n${text.slice(-max)}`;
}

function section(title: string, body: string | undefined): string {
  const b = body?.trim();
  return b ? `## ${title}\n\n${b}` : "";
}

const join2 = (parts: string[]): string => parts.filter(Boolean).join("\n\n");

/** What the broker put in a prompt from the project's memory: ids by kind, written to the run's context.json. */
export type PromptContext = Record<string, string[]>;

export class ContextBroker {
  readonly ledger: Ledger;
  readonly project: ProjectConfig;
  /** Ids noted while the current prompt is assembled. */
  private noting: PromptContext = {};
  /** Finished prompts' context, until the caller takes it. */
  private readonly contexts = new Map<string, PromptContext>();

  constructor(ledger: Ledger, project: ProjectConfig) {
    this.ledger = ledger;
    this.project = project;
  }

  brief(): string {
    return cap(
      this.ledger.readText(LAYOUT.brief) ?? "",
      Math.min(CAPS.brief, this.project.memory.brief_max_tokens * 4),
      "brief",
    );
  }

  /** The design for one story: whole if it fits, else the outline and the sections the story needs. */
  design(story: Story): string {
    const text = this.ledger.readText(LAYOUT.architecture) ?? "";
    return designExcerpt(text, story, CAPS.design, this.ledger.path(LAYOUT.architecture));
  }

  /** ADR titles and their Decision paragraph, newest last. */
  decisions(): string {
    const dir = this.ledger.path(LAYOUT.decisions);
    if (!existsSync(dir)) return "";
    const out: string[] = [];
    for (const f of readdirSync(dir)
      .filter((x) => x.endsWith(".md"))
      .sort()) {
      const text = readFileSync(join(dir, f), "utf8");
      const title = text.match(/^#\s+(.+)$/m)?.[1] ?? f;
      const decision = text.match(/^#+\s*Decision\s*\n+([\s\S]*?)(?=\n#+\s|$)/im)?.[1]?.trim();
      out.push(`- ${title}${decision ? `: ${decision.replace(/\s+/g, " ").slice(0, 400)}` : ""}`);
    }
    return cap(out.join("\n"), CAPS.decisions, "decisions");
  }

  private epic(id: string | undefined): Epic | undefined {
    if (!id) return undefined;
    try {
      return this.ledger.epics().find((e) => e.id === id);
    } catch {
      return undefined;
    }
  }

  dependencies(story: Story, all: Story[]): string {
    const lines = story.depends_on.map((id) => {
      const d = all.find((s) => s.id === id);
      if (!d) return `- ${id}`;
      const files = d.files_changed.length ? ` Files: ${d.files_changed.slice(0, 15).join(", ")}` : "";
      return `- ${d.id} ${d.title}: ${d.summary ?? "(merged)"}${files}`;
    });
    return cap(lines.join("\n"), CAPS.dependencies, "dependencies");
  }

  /** The rest of the sprint, so an engineer leaves their work to them and files no follow-ups for it. */
  sprintmates(story: Story, all: Story[]): string {
    const sprint = this.ledger.sprints().find((sp) => sp.stories.includes(story.id));
    const others = (sprint?.stories ?? [])
      .filter((id) => id !== story.id)
      .map((id) => all.find((s) => s.id === id))
      .filter((s): s is Story => !!s);
    if (!others.length) return "";
    return cap(
      [
        "Other stories build these; leave their work to them, and don't record follow-ups for what they cover.",
        ...others.map(
          (s) => `- ${s.id} [${s.status}] ${s.title}${s.areas.length ? ` (${s.areas.join(", ")})` : ""}`,
        ),
      ].join("\n"),
      CAPS.dependencies,
      "sprint stories",
    );
  }

  /** Notes ids of memory items put in the prompt being assembled. */
  private note(kind: string, ids: string[]): void {
    if (ids.length) this.noting[kind] = [...(this.noting[kind] ?? []), ...ids];
  }

  /** Ends a prompt: keeps what it used from memory for context(). */
  private done(prompt: string): string {
    if (Object.keys(this.noting).length) this.contexts.set(prompt, this.noting);
    this.noting = {};
    return prompt;
  }

  /** What a prompt built by this broker took from memory (once; then forgotten). */
  context(prompt: string): PromptContext | undefined {
    const c = this.contexts.get(prompt);
    this.contexts.delete(prompt);
    return c;
  }

  /** The repo map of the integration branch: entries under the story's areas first. */
  repoMap(story: Story | undefined, max: number): string {
    const map = cachedRepoMap(this.ledger);
    if (!map) return "";
    this.note("repo_map", [map.head.slice(0, 12)]);
    return renderRepoMap(map, story?.areas ?? [], max);
  }

  /**
   * "From the project's memory": what earlier work left that this story should know. Accepted learnings,
   * review findings on related stories (pitfalls reviewers caught before), and similar finished
   * stories (the decisions are their own section), found by full-text search on the story (src/memory/search.ts).
   */
  memory(query: string, exclude: string[] = [], areas: string[] = []): string {
    const idx = LedgerIndex.open(this.ledger);
    let hits: SearchHit[];
    try {
      hits = idx.search(query, { kinds: ["learning", "finding", "story"], exclude, limit: 60 });
    } finally {
      idx.close();
    }
    const top = (kind: string, n: number) => hits.filter((h) => h.kind === kind).slice(0, n);
    // Findings that name one of the story's files or directories first: they are the pitfalls most
    // likely to recur (Phase 4: U-23 repeated a finding the engineer had been given).
    const touches = (h: SearchHit) =>
      areas.some((a) => a.length > 2 && h.text.includes(a.replace(/\/$/, "")));
    const findings = [
      ...hits.filter((h) => h.kind === "finding" && touches(h)),
      ...hits.filter((h) => h.kind === "finding" && !touches(h)),
    ].slice(0, 5);
    const groups: [string, string, SearchHit[], (h: SearchHit) => string][] = [
      [
        "findings",
        "Known pitfalls in these areas (reviewers found these on earlier stories: check your new code against each before you finish)",
        findings,
        (h) => `- ${h.story} (${h.title.split(" on ")[0]}): ${cap(h.text, 400, "finding")}`,
      ],
      ["learnings", "Learnings", top("learning", 6), (h) => `- ${h.ref}: ${h.text}`],
      [
        "stories",
        "Similar finished stories",
        top("story", 3),
        (h) => `- ${h.ref} ${h.title}: ${cap(h.text.split("\n").at(-1) ?? "", 300, "summary")}`,
      ],
    ];
    const out: string[] = [];
    for (const [kind, title, items, line] of groups) {
      if (!items.length) continue;
      this.note(
        kind,
        items.map((h) => h.ref),
      );
      out.push(`### ${title}\n\n${items.map(line).join("\n")}`);
    }
    return cap(out.join("\n\n"), CAPS.memory, "memory");
  }

  static renderNotes(notes: StoryNote[]): string {
    const label: Record<StoryNote["kind"], string> = {
      answer: "Answer to your question",
      findings: "Reviewer findings to fix",
      test_failure: "Failing test output",
      prior_attempt: "Previous attempt",
      conflict: "Merge conflict",
      human: "Note from the human",
      change: "The human changed this story",
    };
    return cap(
      notes.map((n) => `### ${label[n.kind]} (${n.at.slice(0, 16)})\n\n${n.text.trim()}`).join("\n\n"),
      CAPS.notes,
      "notes",
    );
  }

  storyCard(story: Story): string {
    const epic = this.epic(story.epic);
    return join2([
      `# Story ${story.id}: ${story.title}`,
      this.project.tracker.provider === "github" && story.issue
        ? `GitHub issue #${story.issue.number}. Its current text is below.`
        : "",
      epic ? `Epic ${epic.id}: ${epic.title}` : "",
      section("Description", story.description),
      section("Acceptance criteria", story.acceptance_criteria.map((a) => `- ${a}`).join("\n")),
      story.areas.length ? `Expected areas: ${story.areas.join(", ")}` : "",
    ]);
  }

  private commandsLine(): string {
    const c = this.project.commands;
    return [
      c.setup ? `- Setup (already run in this worktree): \`${c.setup}\`` : "",
      c.test
        ? `- Test command: \`${c.test}\`. Mozart runs it after you finish; the story fails if it does not pass.`
        : "",
      c.build ? `- Build: \`${c.build}\`` : "",
      c.lint ? `- Lint: \`${c.lint}\`` : "",
      c.run
        ? `- Run the product: \`${c.run}\` (with arguments; stop anything you start before you finish)`
        : "",
      c.allow.length ? `- Also allowed: ${c.allow.map((a) => `\`${a}\``).join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  /** Full prompt for an engineer starting (or restarting without a session) on a story. */
  implement(story: Story, all: Story[]): string {
    return this.done(
      join2([
        this.storyCard(story),
        section(
          "Working agreement",
          [
            `- You are in a git worktree on branch \`${story.branch ?? ""}\`, created from the integration branch with all dependencies merged.`,
            `- Commit messages start with \`${story.id}:\`.`,
            this.commandsLine(),
          ]
            .filter(Boolean)
            .join("\n"),
        ),
        section("Project brief", this.brief()),
        section("Design (from .mozart/design/architecture.md)", this.design(story)),
        section("Decisions", this.decisions()),
        section("Already merged dependencies", this.dependencies(story, all)),
        section("Other stories in this sprint", this.sprintmates(story, all)),
        section("From the project's memory", this.memory(storyQuery(story), [story.id], story.areas)),
        section(
          "Repository map (integration branch; your story's areas first)",
          this.repoMap(story, CAPS.repoMap),
        ),
        section("Notes from earlier attempts", ContextBroker.renderNotes(story.notes)),
        "Implement the story now. Finish with the result block.",
      ]),
    );
  }

  /** Prompt for a resumed engineer session: it already has the story, so only what is new. */
  followUp(story: Story, notes: StoryNote[]): string {
    return this.done(
      join2([
        `Story ${story.id} needs more work. Address the following, commit with the \`${story.id}:\` prefix, and finish with a new result block.`,
        ContextBroker.renderNotes(notes),
        this.project.commands.test
          ? `Mozart will run \`${this.project.commands.test}\` again afterwards.`
          : "",
      ]),
    );
  }

  review(story: Story, role: string, diff: string, stat: string): string {
    return this.done(
      join2([
        this.storyCard(story),
        section("Engineer's summary", story.summary),
        section("Commands", this.commandsLine()),
        section("Project brief", this.brief()),
        section(
          "Change (diff against the integration branch)",
          `${stat.trim()}\n\n\`\`\`diff\n${cap(diff, CAPS.diff, "diff")}\n\`\`\``,
        ),
        `Review this story as the ${role.replaceAll("_", " ")}. Finish with the result block including "verdict" and "findings".`,
      ]),
    );
  }

  triage(story: Story): string {
    return this.done(
      join2([
        `An engineer working on story ${story.id} is blocked and asked:`,
        story.questions.map((q) => `- ${q}`).join("\n"),
        this.storyCard(story),
        section(
          "Where to look",
          `The planning files are in ${MOZART_DIR}/product/ (features, decisions) and ${MOZART_DIR}/design/. The code is in this repository.`,
        ),
        'Answer in the result block\'s "answer" field with status "done", or reply with status "needs_input" if only the human can decide.',
      ]),
    );
  }

  conflict(story: Story, basePrompt: string): string {
    return this.done(
      join2([
        basePrompt,
        section("Project brief", this.brief()),
        `Commit nothing; Mozart commits the resolution as \`${story.id}: resolve conflicts\`.`,
      ]),
    );
  }

  designTask(update = false): string {
    const c = this.project.commands;
    return this.done(
      join2([
        `Project: ${this.project.project}.`,
        update
          ? "The human changed and re-approved .mozart/product/features.md after the current design was written, and part of the product is already built (see the merged stories below). Update the design for what is new or changed: edit architecture.md, add ADRs for new decisions, and add new epics (continue the E- numbering; leave existing epics as they are unless a feature changed them). Do not redesign what is built unless a feature requires it."
          : "The human approved the features in .mozart/product/features.md. Write the technical design, ADRs, epics and .mozart/design/commands.yaml as your instructions describe.",
        update ? section("Already built", this.builtSummary()) : "",
        update
          ? section("Repository map (integration branch)", this.repoMap(undefined, CAPS.repoMapPlanning))
          : "",
        c.test
          ? `The project's configured test command is \`${c.test}\`; keep it unless the design needs a different one.`
          : "No test command is configured yet: choose one in commands.yaml.",
      ]),
    );
  }

  /** One line per finished story: what exists in the code already. */
  private builtSummary(): string {
    const done = this.ledger.stories().filter((s) => s.status === "done");
    return cap(
      done.map((s) => `- ${s.id} ${s.title}${s.summary ? `: ${s.summary}` : ""}`).join("\n") ||
        "Nothing yet.",
      CAPS.dependencies,
      "built stories",
    );
  }

  backlogTask(
    roles: { implement: RoleSummary[]; review: RoleSummary[] },
    next?: { nextId: string; followUps: FollowUp[] },
  ): string {
    const list = (rs: RoleSummary[]) => rs.map((r) => `\n  - ${r.name}: ${r.description}`).join("");
    const rules = [
      `- Story estimates must be at most ${this.project.workflow.max_story_points} points.`,
      `- Roles that can implement a story (\`roles\`, first entry; default engineer):${list(roles.implement)}`,
      roles.review.length
        ? `- Review roles available for \`needs\`:${list(roles.review)}`
        : "- Review roles available for `needs`: none (leave needs empty).",
    ];
    if (!next)
      return join2([
        `Project: ${this.project.project}. Write the backlog for all epics in .mozart/backlog/epics/.`,
        [
          ...rules,
          `- Number stories S-001, S-002, ... and write one file per story in .mozart/backlog/stories/.`,
        ].join("\n"),
      ]);
    const stories = this.ledger.stories();
    const open = stories.filter((s) => !["done", "merged", "cancelled"].includes(s.status));
    return this.done(
      join2([
        `Project: ${this.project.project}. Plan the next sprint: add stories for what the epics and features need that no existing story covers.`,
        section("Already built", this.builtSummary()),
        open.length
          ? section(
              "Unfinished stories (they stay in the backlog; do not rewrite them)",
              open.map((s) => `- ${s.id} [${s.status}] ${s.title}`).join("\n"),
            )
          : "",
        section(
          "From the project's memory",
          this.memory(
            [...next.followUps.map((u) => u.text), this.ledger.readText(LAYOUT.features) ?? ""].join(" "),
          ),
        ),
        next.followUps.length
          ? section(
              "Open follow-ups (review findings and engineers' notes)",
              `Turn the ones worth doing into stories (list their ids in the story's \`follow_ups\` field). Close the ones that finished stories already addressed (check the code): list them in the result block as \`"follow_ups_closed": [{"id": "U-3", "reason": "S-015 persists tags"}]\`. Leave the rest open.\n${next.followUps.map((u) => `- ${u.id} (${u.story}, ${u.source}): ${u.text}`).join("\n")}`,
            )
          : "",
        [
          ...rules,
          `- Write only new story files, numbered from ${next.nextId}. Do not edit or delete existing story files.`,
          "- New stories may depend on existing ones; finished stories count as already merged.",
          "- If nothing needs doing, write no stories and say so in the summary.",
        ].join("\n"),
      ]),
    );
  }

  /**
   * A sprint change (src/workflow/sprint-change.ts): the human's request, the sprint, the stories and
   * follow-ups it names. The SM writes changed and new story files to `stageDir` only.
   */
  sprintChange(
    roles: { implement: RoleSummary[]; review: RoleSummary[] },
    c: {
      request: string;
      sprint: Sprint;
      stories: Story[];
      named: string[];
      followUps: FollowUp[];
      nextId: string;
      stageDir: string;
    },
  ): string {
    const list = (rs: RoleSummary[]) => rs.map((r) => `\n  - ${r.name}: ${r.description}`).join("");
    const byId = new Map(c.stories.map((s) => [s.id, s]));
    const line = (s: Story) =>
      `- ${s.id} [${s.status}] (${s.estimate}p) ${s.title}${s.depends_on.length ? ` ← ${s.depends_on.join(", ")}` : ""}`;
    const inSprint = c.sprint.stories.map((id) => byId.get(id)).filter((s): s is Story => !!s);
    const backlog = c.stories.filter(
      (s) => !c.sprint.stories.includes(s.id) && !["done", "merged", "cancelled"].includes(s.status),
    );
    const named = c.named.map((id) => byId.get(id)).filter((s): s is Story => !!s);
    return this.done(
      join2([
        `Project: ${this.project.project}. The human wants to change ${c.sprint.id} (${c.sprint.status}). Make the smallest change to the backlog that does what they ask.`,
        section("The human's request", c.request),
        named.length
          ? section(
              "Stories the request is about",
              named
                .map(
                  (s) =>
                    `### ${s.id} [${s.status}]: ${s.title}\n\nFile: .mozart/backlog/stories/${s.id}.yaml\n\n${s.description.trim()}\n\nAcceptance criteria:\n${s.acceptance_criteria.map((a) => `- ${a}`).join("\n")}`,
                )
                .join("\n\n"),
            )
          : "",
        c.followUps.length
          ? section(
              "Follow-ups to do in this sprint",
              `Turn each into a story (or fold it into a story you change), and list its id in that story's \`follow_ups\` field.\n${c.followUps.map((u) => `- ${u.id} (${u.story}, ${u.source}): ${u.text}`).join("\n")}`,
            )
          : "",
        section(`Stories in ${c.sprint.id}`, inSprint.map(line).join("\n")),
        backlog.length ? section("Unfinished stories outside the sprint", backlog.map(line).join("\n")) : "",
        section(
          "How to make the change",
          [
            `- Do not edit \`.mozart/backlog/stories/\`. Write every story you change or add, as a whole story file in the usual format, to \`${c.stageDir}/<id>.yaml\`: Mozart applies them when they validate.`,
            "- To change a story, copy its file there and edit it. A `ready` story can change in any field. A story that has started (in progress, in review, changes requested, blocked, escalated) can only have its title, description, acceptance criteria and estimate changed: Mozart passes the change to its engineer. A story that is verified, merging or finished cannot change: add a new story instead.",
            "- To replace a story, write its file with `status: cancelled`, plus the new story. Only a `ready` story can be cancelled this way.",
            `- New stories are numbered from ${c.nextId}. They join the sprint, as does any story outside the sprint that you change. They may depend on any story; finished ones count as merged.`,
            `- Story estimates must be at most ${this.project.workflow.max_story_points} points.`,
            `- Roles that can implement a story (\`roles\`, first entry; default engineer):${list(roles.implement)}`,
            roles.review.length
              ? `- Review roles available for \`needs\`:${list(roles.review)}`
              : "- Review roles available for `needs`: none (leave needs empty).",
            '- If the request is a product change that the features do not cover (a new feature, a change of scope), write nothing: reply with status `needs_input` and `"escalate": "product"`, and say in the summary that the human should take it to the Program Manager.',
            "- In the summary, say what you changed, story by story.",
          ].join("\n"),
        ),
      ]),
    );
  }

  backlogRepair(errors: string[]): string {
    return this.done(
      join2([
        "Mozart validated the backlog and found these problems. Fix exactly these (edit or rewrite the story files), then reply with a new result block:",
        errors.map((e) => `- ${e}`).join("\n"),
      ]),
    );
  }
}
