// The mozart-memory MCP server (docs/08-shared-memory.md, E20): read-mostly access to the project's
// memory for Claude Code runs. It speaks MCP over stdio (newline-delimited JSON-RPC 2.0), reads the
// ledger without taking its lock, and keeps its own in-memory index. The one write, propose_learning,
// goes to the run's directory; the runner moves it to the pending queue after the run, so the retro
// still decides every learning.
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { LedgerIndex } from "../ledger/index.ts";
import { LAYOUT, type Ledger } from "../ledger/ledger.ts";
import { DOC_KINDS, sections, type DocKind } from "./search.ts";

export const MCP_SERVER_NAME = "mozart-memory";
export const PROPOSED_LEARNINGS = "proposed-learnings.jsonl";
export const MCP_LOG = "mcp.jsonl";
const SERVER_VERSION = "0.4.0";
/** Used when a client does not say which protocol version it wants. */
const DEFAULT_PROTOCOL = "2025-06-18";

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS: Tool[] = [
  {
    name: "search_memory",
    description:
      "Search the project's memory: accepted learnings, review findings, finished stories, decisions (ADRs), design and feature sections, open follow-ups, retro notes and source files. Use it before changing an area you have not seen, and when a test or reviewer surprises you.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Words to search for (e.g. 'body limit 413', 'atomic write').",
        },
        kinds: {
          type: "array",
          items: { type: "string", enum: [...DOC_KINDS] },
          description: "Only these kinds.",
        },
        limit: { type: "integer", minimum: 1, maximum: 30, description: "Results to return (default 8)." },
      },
      required: ["query"],
    },
  },
  {
    name: "get_story",
    description:
      "A story by id (e.g. S-012): its description, acceptance criteria, status history, the engineer's summary and every review's findings.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
  },
  {
    name: "get_decision",
    description:
      "The full text of a decision or design piece: an ADR (e.g. ADR-0003), a feature (F-4), or an architecture section (architecture.md#<heading>, as search_memory returns it).",
    inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
  },
  {
    name: "list_learnings",
    description:
      "Accepted learnings, optionally only those with any of the given tags (story ids, epics, paths).",
    inputSchema: { type: "object", properties: { tags: { type: "array", items: { type: "string" } } } },
  },
  {
    name: "propose_learning",
    description:
      "Propose a short fact about this repository worth remembering (a convention, a gotcha, where something lives). It is reviewed at the end of the sprint before other agents see it. Do not propose one-off details of your story.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", maxLength: 600 },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["text"],
    },
  },
];

type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export class MemoryServer {
  private readonly ledger: Ledger;
  private readonly runDir: string | undefined;
  private index: LedgerIndex | undefined;

  constructor(ledger: Ledger, runId?: string) {
    this.ledger = ledger;
    this.runDir = runId && /^R-\d+$/.test(runId) ? ledger.runDir(runId) : undefined;
  }

  private idx(): LedgerIndex {
    // In memory: never touches the engine's index file, which it may be rebuilding.
    this.index ??= LedgerIndex.open(this.ledger, { memory: true });
    return this.index;
  }

  /** Answers one JSON-RPC message; undefined for notifications. */
  handle(msg: { id?: number | string | null; method?: string; params?: Args }): object | undefined {
    const { id, method, params = {} } = msg;
    const reply = (result: object) => ({ jsonrpc: "2.0", id, result });
    const error = (code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (id === undefined || id === null) return undefined; // notifications (initialized, cancelled)
    switch (method) {
      case "initialize":
        return reply({
          protocolVersion: str(params.protocolVersion) || DEFAULT_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: MCP_SERVER_NAME, version: SERVER_VERSION },
          instructions:
            "The project's memory as Mozart keeps it. Search it before working in an unfamiliar area; propose learnings for what the next engineer should know.",
        });
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: TOOLS });
      case "tools/call": {
        const name = str(params.name);
        const args = (params.arguments ?? {}) as Args;
        let text: string;
        let isError = false;
        try {
          text = this.call(name, args);
        } catch (e) {
          text = (e as Error).message;
          isError = true;
        }
        this.log(name, args, !isError, text.length);
        return reply({ content: [{ type: "text", text }], ...(isError ? { isError } : {}) });
      }
      default:
        return error(-32601, `method not found: ${method}`);
    }
  }

  call(name: string, a: Args): string {
    switch (name) {
      case "search_memory": {
        const kinds = strs(a.kinds).filter((k): k is DocKind => (DOC_KINDS as readonly string[]).includes(k));
        const limit = Math.min(30, Math.max(1, Number(a.limit) || 8));
        const hits = this.idx().search(str(a.query), { kinds, limit });
        if (!hits.length) return "Nothing found.";
        return hits
          .map((h) => {
            const head = `[${h.kind}] ${h.ref}${h.title && !h.ref.endsWith(h.title) ? ` — ${h.title}` : ""}`;
            const body = h.text.length > 700 ? `${h.text.slice(0, 700)}…` : h.text;
            return `${head}\n${body}`;
          })
          .join("\n\n");
      }
      case "get_story": {
        const id = str(a.id).toUpperCase();
        if (!/^S-\d+$/.test(id) || !this.ledger.storyIds().includes(id)) throw new Error(`no story ${a.id}`);
        const s = this.ledger.readStory(id);
        return [
          `${s.id}: ${s.title} [${s.status}]${s.epic ? ` (${s.epic})` : ""}`,
          s.description,
          `Acceptance criteria:\n${s.acceptance_criteria.map((c) => `- ${c}`).join("\n")}`,
          s.areas.length ? `Areas: ${s.areas.join(", ")}` : "",
          s.depends_on.length ? `Depends on: ${s.depends_on.join(", ")}` : "",
          s.summary ? `Engineer's summary: ${s.summary}` : "",
          ...s.reviews.map(
            (r) =>
              `Review by ${r.role} (cycle ${r.cycle}, ${r.verdict}): ${r.summary}${r.findings.length ? `\n${r.findings.map((f) => `- ${f}`).join("\n")}` : ""}`,
          ),
          `History: ${s.history.map((h) => `${h.to}${h.reason ? ` (${h.reason.slice(0, 80)})` : ""}`).join(" → ")}`,
        ]
          .filter(Boolean)
          .join("\n\n");
      }
      case "get_decision":
        return this.decision(str(a.ref).trim());
      case "list_learnings": {
        const tags = strs(a.tags);
        const ls = this.ledger
          .learnings()
          .filter((l) => l.status === "accepted" && (!tags.length || l.tags.some((t) => tags.includes(t))));
        return ls.length ? ls.map((l) => `${l.id} [${l.tags.join(", ")}]: ${l.text}`).join("\n") : "None.";
      }
      case "propose_learning": {
        const text = str(a.text).trim().slice(0, 600);
        if (!text) throw new Error("text is required");
        if (!this.runDir) throw new Error("this server was started without a run: nothing can be proposed");
        appendFileSync(
          join(this.runDir, PROPOSED_LEARNINGS),
          `${JSON.stringify({ text, tags: strs(a.tags) })}\n`,
        );
        return "Recorded. The Scrum Master decides on it at the end of the sprint.";
      }
      default:
        throw new Error(`unknown tool: ${name}`);
    }
  }

  private decision(ref: string): string {
    if (!ref) throw new Error("ref is required");
    const [file, heading] = ref.split("#", 2) as [string, string | undefined];
    if (heading !== undefined) {
      const path = file === "features.md" ? LAYOUT.features : LAYOUT.architecture;
      const found = sections(this.ledger.readText(path) ?? "").find(([t]) => t === heading);
      if (!found) throw new Error(`no section "${heading}" in ${file}`);
      return `## ${found[0]}\n\n${found[1]}`;
    }
    if (/^F-\d+$/i.test(ref)) {
      const found = sections(this.ledger.readText(LAYOUT.features) ?? "").find(([t]) =>
        t.toUpperCase().startsWith(`${ref.toUpperCase()}:`),
      );
      if (found) return `## ${found[0]}\n\n${found[1]}`;
    }
    for (const dir of [LAYOUT.decisions, `${LAYOUT.design}/adr`]) {
      const abs = this.ledger.path(dir);
      if (!existsSync(abs)) continue;
      const f = readdirSync(abs).find(
        (x) => x.endsWith(".md") && x.toUpperCase().startsWith(ref.toUpperCase()),
      );
      if (f) return readFileSync(join(abs, f), "utf8");
    }
    throw new Error(`no decision ${ref}`);
  }

  private log(tool: string, args: Args, ok: boolean, chars: number): void {
    if (!this.runDir) return;
    const a = JSON.stringify(args);
    const entry = {
      at: new Date().toISOString(),
      tool,
      args: a.length > 300 ? `${a.slice(0, 300)}…` : a,
      ok,
      chars,
    };
    try {
      appendFileSync(join(this.runDir, MCP_LOG), `${JSON.stringify(entry)}\n`);
    } catch {
      // the run directory went away: nothing to log to
    }
  }

  close(): void {
    this.index?.close();
  }
}

/** Serves MCP on stdin/stdout until stdin closes. */
export async function serveStdio(server: MemoryServer): Promise<void> {
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: { id?: number | string | null; method?: string; params?: Args };
    try {
      msg = JSON.parse(line) as typeof msg;
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } })}\n`,
      );
      continue;
    }
    const out = server.handle(msg);
    if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  }
  server.close();
}
