// One store for the dashboard: /api/state plus the server-sent event stream.
import { useEffect, useState } from "preact/hooks";
import type {
  ActivityLine,
  ChatInfo,
  ChatMessage,
  DashboardState,
  LedgerEvent,
  ServeStatus,
} from "./lib/types.ts";

declare global {
  interface Window {
    MOZART?: { token: string; readOnly: boolean };
  }
}

export interface Toast {
  id: number;
  kind: "ok" | "error";
  text: string;
}

export interface Store {
  state?: DashboardState;
  error?: string;
  connected: boolean;
  events: LedgerEvent[];
  activity: ActivityLine[];
  chat?: ChatInfo;
  toasts: Toast[];
  /** When a needs-you item first appeared (by its text), for "new" highlighting. */
  seenAt: Map<string, number>;
}

const MAX_EVENTS = 400;
const MAX_ACTIVITY = 800;

const store: Store = { connected: false, events: [], activity: [], toasts: [], seenAt: new Map() };
const listeners = new Set<() => void>();
let version = 0;

function changed(): void {
  version++;
  for (const l of listeners) l();
}

export function useStore(): Store {
  const [, set] = useState(0);
  useEffect(() => {
    const l = () => set(version);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
  return store;
}

export const config = { token: window.MOZART?.token ?? "", readOnly: window.MOZART?.readOnly ?? true };

export async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(path);
  const body = (await r.json()) as T & { error?: string };
  if (!r.ok) throw new Error(body.error ?? `${r.status}`);
  return body;
}

/** The PM conversation (loaded when the chat view opens, then kept current by the stream). */
export async function loadChat(): Promise<void> {
  try {
    store.chat = await getJson<ChatInfo>("/api/chat");
    changed();
  } catch (e) {
    toast("error", (e as Error).message);
  }
}

let toastId = 0;
export function toast(kind: Toast["kind"], text: string): void {
  const t = { id: ++toastId, kind, text };
  store.toasts = [...store.toasts, t].slice(-4);
  changed();
  setTimeout(
    () => {
      store.toasts = store.toasts.filter((x) => x.id !== t.id);
      changed();
    },
    kind === "error" ? 9000 : 5000,
  );
}

/** Sends a command; shows its reply as a toast and refreshes the state. */
export async function command(name: string, body: Record<string, unknown> = {}): Promise<boolean> {
  try {
    const r = await fetch(`/api/${name}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mozart-token": config.token },
      body: JSON.stringify(body),
    });
    const out = (await r.json()) as { message?: string; error?: string };
    if (!r.ok) throw new Error(out.error ?? `${r.status}`);
    toast("ok", out.message || "Done.");
    void refresh();
    return true;
  } catch (e) {
    toast("error", (e as Error).message);
    return false;
  }
}

let refreshing: Promise<void> | undefined;
let again = false;

export async function refresh(): Promise<void> {
  if (refreshing) {
    again = true;
    return refreshing;
  }
  refreshing = (async () => {
    try {
      const st = await getJson<DashboardState>("/api/state");
      // items already there when the page opened are not "new"
      const now = store.state ? Date.now() : 0;
      for (const n of st.needsYou) if (!store.seenAt.has(n.text)) store.seenAt.set(n.text, now);
      store.state = st;
      store.error = undefined;
    } catch (e) {
      store.error = (e as Error).message;
    }
    changed();
  })();
  await refreshing;
  refreshing = undefined;
  if (again) {
    again = false;
    await refresh();
  }
}

let timer: number | undefined;
function refreshSoon(): void {
  clearTimeout(timer);
  timer = window.setTimeout(() => void refresh(), 150);
}

export function connect(): void {
  void refresh();
  void getJson<LedgerEvent[]>("/api/events?limit=300").then((evs) => {
    store.events = evs.reverse();
    changed();
  });
  void getJson<ActivityLine[]>("/api/activity").then((lines) => {
    // keep anything the stream delivered meanwhile
    const seen = new Set(store.activity.map((a) => `${a.run}|${a.at}|${a.text}`));
    store.activity = [
      ...store.activity,
      ...lines.filter((a) => !seen.has(`${a.run}|${a.at}|${a.text}`)),
    ].slice(0, MAX_ACTIVITY);
    changed();
  });
  const es = new EventSource("/api/stream");
  es.onopen = () => {
    store.connected = true;
    void refresh();
  };
  es.onerror = () => {
    store.connected = false;
    changed();
  };
  es.addEventListener("ledger", (m) => {
    const ev = JSON.parse((m as MessageEvent).data as string) as LedgerEvent;
    if (store.events[0] && store.events[0].seq >= ev.seq) return;
    store.events = [ev, ...store.events].slice(0, MAX_EVENTS);
    refreshSoon();
  });
  es.addEventListener("activity", (m) => {
    const line = JSON.parse((m as MessageEvent).data as string) as ActivityLine;
    if (line.type === "usage") return;
    store.activity = [line, ...store.activity].slice(0, MAX_ACTIVITY);
    changed();
  });
  es.addEventListener("chat", (m) => {
    const msg = JSON.parse((m as MessageEvent).data as string) as ChatMessage;
    if (store.chat) store.chat = { ...store.chat, messages: [...store.chat.messages, msg] };
    void loadChat();
  });
  es.addEventListener("serve", (m) => {
    const s = JSON.parse((m as MessageEvent).data as string) as ServeStatus;
    if (store.state) store.state = { ...store.state, serve: s };
    if (store.chat && store.chat.busy !== !!s.chatBusy) store.chat = { ...store.chat, busy: !!s.chatBusy };
    if (s.message && s.engine !== "running" && s.engine !== "planning") toast("ok", s.message);
    refreshSoon();
  });
  // times shown as "3m ago" stay current
  setInterval(changed, 15_000);
}
