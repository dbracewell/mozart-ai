// How an epic or story reads as a GitHub issue, and back (docs/06, "Issue tracker"). The description
// and the acceptance criteria are plain Markdown; the planning fields are a small YAML block. What
// Mozart keeps for itself (attempts, sessions, reviews) is not in the issue; the status is a label.
import { createHash } from "node:crypto";
import { parse, stringify } from "yaml";
import { EpicSchema, StorySchema, type Epic, type Story } from "../ledger/schemas.ts";

/** The story fields an issue holds: what the Scrum Master or the human writes. */
export const ISSUE_FIELDS = [
  "title",
  "description",
  "acceptance_criteria",
  "epic",
  "estimate",
  "depends_on",
  "roles",
  "needs",
  "areas",
  "risk",
  "accepted_risks",
  "follow_ups",
] as const;
const STORY_PLANNING = ISSUE_FIELDS.slice(3);
const EPIC_PLANNING = ["features", "risk"] as const;

export type StoryText = Pick<Story, (typeof ISSUE_FIELDS)[number]>;
export type Parsed<T> = { value: T; error?: undefined } | { value?: undefined; error: string };

const CRITERIA = /^#{2,4}[ \t]+Acceptance criteria[ \t]*$/gim;
const PLANNING = /^#{2,4}[ \t]+Planning[ \t]*\n\s*```ya?ml[ \t]*\n([\s\S]*?)^```/gim;

/** `S-004` or `E-1` at the start of an issue's title, and the rest. */
export function parseTitle(title: string): { id: string; title: string } | undefined {
  const m = /^\s*([SE]-\d+)\s*[:·-]?\s*(.*)$/.exec(title);
  return m ? { id: m[1]!, title: m[2]!.trim() } : undefined;
}

export const issueTitle = (x: { id: string; title: string }): string =>
  `${x.id}: ${x.title.replace(/\s+/g, " ").trim()}`;

function planning(fields: Record<string, unknown>): string[] {
  return ["### Planning", "", "```yaml", stringify(fields, { lineWidth: 0 }).trimEnd(), "```"];
}

/** `refs` is a line of links to related issues: for people, not read back. */
export function storyIssueBody(s: StoryText, refs = ""): string {
  const fields = Object.fromEntries(
    STORY_PLANNING.filter((k) => s[k] !== undefined).map((k) => [k, s[k]] as const),
  );
  return `${[
    ...(s.description.trim() ? [s.description.trim(), ""] : []),
    "### Acceptance criteria",
    "",
    ...s.acceptance_criteria.map((a) => `- ${a.trim().replace(/\n/g, "\n  ")}`),
    "",
    ...planning(fields),
    ...(refs ? ["", refs] : []),
  ].join("\n")}\n`;
}

export function epicIssueBody(e: Epic): string {
  return `${[
    ...(e.description.trim() ? [e.description.trim(), ""] : []),
    ...planning({ features: e.features, risk: e.risk }),
  ].join("\n")}\n`;
}

const last = (re: RegExp, text: string): RegExpExecArray | undefined => [...text.matchAll(re)].at(-1);

/** The planning block's fields and the text before it. */
function split(body: string): Parsed<{ text: string; fields: Record<string, unknown> }> {
  const text = body.replace(/\r\n?/g, "\n");
  const m = last(PLANNING, text);
  if (!m) return { error: 'it has no "### Planning" heading followed by a ```yaml block' };
  try {
    const fields: unknown = parse(m[1]!) ?? {};
    if (typeof fields !== "object" || Array.isArray(fields))
      return { error: "its Planning block is not a list of fields" };
    return { value: { text: text.slice(0, m.index), fields: fields as Record<string, unknown> } };
  } catch (e) {
    return { error: `its Planning block is not valid YAML: ${(e as Error).message.split("\n")[0]}` };
  }
}

const pickFrom = (o: Record<string, unknown>, keys: readonly string[]) =>
  Object.fromEntries(keys.filter((k) => o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));

function issues(e: { issues: { path: PropertyKey[]; message: string }[] }): string {
  return e.issues.map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`).join("; ");
}

export function parseStoryIssue(title: string, body: string): Parsed<StoryText & { id: string }> {
  const t = parseTitle(title);
  if (!t) return { error: 'its title does not start with a story id ("S-012: ...")' };
  const p = split(body);
  if (!p.value) return p;
  const m = last(CRITERIA, p.value.text);
  if (!m) return { error: 'it has no "### Acceptance criteria" heading' };
  const criteria: string[] = [];
  for (const line of p.value.text.slice(m.index + m[0].length).split("\n")) {
    const item = /^[-*][ \t]+(?:\[[ xX]\][ \t]+)?(.*)$/.exec(line);
    if (item) criteria.push(item[1]!);
    else if (criteria.length) criteria[criteria.length - 1] += `\n${line.replace(/^ {2}/, "")}`;
  }
  const r = StorySchema.safeParse({
    ...pickFrom(p.value.fields, STORY_PLANNING),
    id: t.id,
    title: t.title,
    description: p.value.text.slice(0, m.index).trim(),
    acceptance_criteria: criteria.map((c) => c.trim()).filter(Boolean),
  });
  return r.success ? { value: { ...storyText(r.data), id: r.data.id } } : { error: issues(r.error) };
}

export function parseEpicIssue(title: string, body: string): Parsed<Epic> {
  const t = parseTitle(title);
  if (!t) return { error: 'its title does not start with an epic id ("E-3: ...")' };
  const p = split(body);
  if (!p.value) return p;
  const r = EpicSchema.safeParse({
    ...pickFrom(p.value.fields, EPIC_PLANNING),
    id: t.id,
    title: t.title,
    description: p.value.text.trim(),
  });
  return r.success ? { value: r.data } : { error: issues(r.error) };
}

export function storyText(s: Story): StoryText {
  return Object.fromEntries(ISSUE_FIELDS.map((k) => [k, s[k]])) as StoryText;
}

const digest = (x: unknown): string =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 16);

/**
 * A fingerprint of what the issue says. Taken through the issue's own format, so a text that
 * Markdown cannot carry exactly (trailing spaces, say) does not look like a change.
 */
export function storyHash(s: StoryText & { id: string }): string {
  const p = parseStoryIssue(issueTitle(s), storyIssueBody(s)).value;
  return digest(ISSUE_FIELDS.map((k) => (p ?? s)[k] ?? null));
}

export function epicHash(e: Epic): string {
  const v = parseEpicIssue(issueTitle(e), epicIssueBody(e)).value ?? e;
  return digest([v.title, v.description, v.features, v.risk]);
}
