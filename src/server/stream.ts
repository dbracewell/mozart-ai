// Server-sent events for the dashboard: new ledger events and live run activity. It tails the files
// rather than hooking into the engine, so it works the same in `serve` and in read-only mode next to
// a `mozart run` in another terminal.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ServerResponse } from "node:http";
import { LAYOUT, type Ledger } from "../ledger/ledger.ts";
import type { MozartEvent } from "../ledger/schemas.ts";

/** Reads complete new lines appended to files since the last read. */
export class Tail {
  private offsets = new Map<string, number>();
  private partial = new Map<string, string>();

  /** Starts `path` at its current end (only lines written from now on are returned). */
  skipToEnd(path: string): void {
    this.offsets.set(path, existsSync(path) ? statSync(path).size : 0);
  }

  forget(path: string): void {
    this.offsets.delete(path);
    this.partial.delete(path);
  }

  lines(path: string): string[] {
    if (!existsSync(path)) return [];
    const size = statSync(path).size;
    let from = this.offsets.get(path) ?? 0;
    if (size < from) from = 0; // truncated or rewritten
    if (size === from) return [];
    const buf = Buffer.alloc(size - from);
    const fd = openSync(path, "r");
    try {
      readSync(fd, buf, 0, buf.length, from);
    } finally {
      closeSync(fd);
    }
    this.offsets.set(path, size);
    const text = (this.partial.get(path) ?? "") + buf.toString("utf8");
    const parts = text.split("\n");
    this.partial.set(path, parts.pop() ?? "");
    return parts.filter((l) => l.trim());
  }
}

interface LiveRun {
  id: string;
  story?: string;
  agent?: string;
  kind?: string;
  /** Set when run.finished was seen: read once more, then drop. */
  finishing?: boolean;
}

export class StreamHub {
  private readonly ledger: Ledger;
  private readonly clients = new Set<ServerResponse>();
  private readonly tail = new Tail();
  private readonly live = new Map<string, LiveRun>();
  private timer: NodeJS.Timeout | undefined;
  private heartbeat: NodeJS.Timeout | undefined;
  /** Other JSON-lines files to stream: each new line is sent as `event`. */
  private readonly extra: { path: string; event: string }[] = [];
  /** Called for every new ledger event (the server uses it for notifications and engine wakes). */
  onEvent?: (ev: MozartEvent) => void;

  constructor(ledger: Ledger) {
    this.ledger = ledger;
  }

  private get eventsPath(): string {
    return this.ledger.path(LAYOUT.events);
  }

  private activityPath(run: string): string {
    return join(this.ledger.runDir(run), "activity.jsonl");
  }

  /** Streams new lines of a JSON-lines file as `event` (call before start). */
  follow(path: string, event: string): void {
    this.extra.push({ path, event });
  }

  start(intervalMs = 400): void {
    this.tail.skipToEnd(this.eventsPath);
    for (const x of this.extra) this.tail.skipToEnd(x.path);
    for (const r of this.ledger.runs())
      if (!r.finished_at) {
        this.live.set(r.id, { id: r.id, story: r.story, agent: r.agent, kind: r.kind });
        this.tail.skipToEnd(this.activityPath(r.id));
      }
    this.timer = setInterval(() => this.poll(), intervalMs);
    this.heartbeat = setInterval(() => this.broadcastRaw(": keep-alive\n\n"), 15_000);
  }

  stop(): void {
    clearInterval(this.timer);
    clearInterval(this.heartbeat);
    for (const c of this.clients) c.end();
    this.clients.clear();
  }

  /** Reads what is new and sends it. Public so tests can drive it without timers. */
  poll(): void {
    for (const line of this.tail.lines(this.eventsPath)) {
      let ev: MozartEvent;
      try {
        ev = JSON.parse(line) as MozartEvent;
      } catch {
        continue;
      }
      if (ev.type === "run.started" && ev.run) {
        const d = ev.data ?? {};
        this.live.set(ev.run, {
          id: ev.run,
          story: ev.story,
          agent: d.agent as string | undefined,
          kind: d.kind as string | undefined,
        });
        this.tail.forget(this.activityPath(ev.run));
      }
      if ((ev.type === "run.finished" || ev.type === "run.interrupted") && ev.run) {
        const r = this.live.get(ev.run);
        if (r) r.finishing = true;
      }
      this.send("ledger", ev);
      this.onEvent?.(ev);
    }
    for (const x of this.extra)
      for (const line of this.tail.lines(x.path)) {
        try {
          this.send(x.event, JSON.parse(line));
        } catch {
          // ignore a malformed line
        }
      }
    for (const r of [...this.live.values()]) {
      for (const line of this.tail.lines(this.activityPath(r.id))) {
        try {
          this.send("activity", {
            run: r.id,
            story: r.story,
            agent: r.agent,
            kind: r.kind,
            ...JSON.parse(line),
          });
        } catch {
          // ignore a malformed line
        }
      }
      if (r.finishing) {
        this.live.delete(r.id);
        this.tail.forget(this.activityPath(r.id));
      }
    }
  }

  /** Engine and planning state changes that are not ledger events. */
  sendServe(status: unknown): void {
    this.send("serve", status);
  }

  add(res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write("retry: 2000\n\n");
    this.clients.add(res);
    res.on("close", () => this.clients.delete(res));
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private send(event: string, data: unknown): void {
    this.broadcastRaw(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  private broadcastRaw(chunk: string): void {
    for (const c of this.clients) c.write(chunk);
  }
}
