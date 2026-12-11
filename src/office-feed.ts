/**
 * The office chat feed (#179): ONE join-key viewer WebSocket per link (`/o/<office>/ws`), the same socket the
 * office page uses. agent-office broadcasts every chat message to non-watcher viewers (DMs included), and its
 * viewer sockets hibernate, so the office's Durable Object sleeps between messages instead of answering a
 * `chat_read` per agent every few seconds — that polling used up the Workers Free daily Durable Objects budget
 * and took every bridge down until 00:00 UTC.
 *
 * The feed never delivers anything itself: a chat frame addressed to a bridged agent only makes the bridge read
 * that agent's chat now ({@link OfficeBridge.noteChat}), so cursors, dedupe and labelling stay on one path.
 * The key goes in the `ao-key.<key>` subprotocol, never the URL, and is never logged.
 */
import type { OfficeLink } from "./office-link.ts";
import type { OfficeChatMsg } from "./office-bridge.ts";

const WS_PROTOCOL = "agent-office";
/** `{"type":"ping"}` is auto-answered by the office runtime without waking its Durable Object. */
export const FEED_PING_MS = 60_000;
/** No frame (pong included) for this long → the socket is dead even if it never said so. */
export const FEED_SILENT_MS = 150_000;
const RECONNECT_MIN_MS = 5_000;
const RECONNECT_MAX_MS = 5 * 60_000;

export interface FeedSocket {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
export type FeedSocketFactory = (url: string, protocols: string[]) => FeedSocket;

export interface FeedDeps {
  link: Pick<OfficeLink, "url" | "office" | "joinKey">;
  /** Every chat message the office shows (the snapshot's backlog on (re)connect, then each new one). */
  onChat: (msgs: readonly OfficeChatMsg[]) => void;
  /** Up = chat arrives as it is written; down = the bridge must poll for it. */
  onState: (up: boolean) => void;
  log: (line: string) => void;
  socket?: FeedSocketFactory;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export const feedUrl = (link: Pick<OfficeLink, "url" | "office">): string => `${link.url.replace(/^http/, "ws")}/o/${link.office}/ws`;

export const reconnectDelay = (failures: number): number => Math.min(RECONNECT_MAX_MS, RECONNECT_MIN_MS * 2 ** Math.max(0, failures - 1));

const isChatMsg = (m: unknown): m is OfficeChatMsg => {
  const c = m as OfficeChatMsg | null;
  return !!c && typeof c.id === "string" && typeof c.from === "string" && typeof c.ts === "number" && (c.to === null || typeof c.to === "string");
};

export class OfficeFeed {
  private readonly d: FeedDeps;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;
  private ws: FeedSocket | undefined;
  private up = false;
  private stopped = false;
  private failures = 0;
  private lastFrame = 0;
  private downSince = 0;
  private retry: unknown;
  private ping: unknown;
  /** Frames the feed couldn't use, by kind: logged on the 1st and every 100th (kind only, never content). */
  private unread = new Map<string, number>();

  constructor(deps: FeedDeps) {
    this.d = deps;
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms).unref());
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  isUp(): boolean {
    return this.up;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimer(this.retry);
    this.clearTimer(this.ping);
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close(1000, "bridge stopped");
    } catch {
      // already closed
    }
    this.setUp(false);
  }

  private connect(): void {
    if (this.stopped) return;
    let ws: FeedSocket;
    try {
      const make = this.d.socket ?? ((url, protocols) => new WebSocket(url, protocols) as unknown as FeedSocket);
      ws = make(feedUrl(this.d.link), [WS_PROTOCOL, `ao-key.${this.d.link.joinKey}`]);
    } catch (e) {
      this.dropped(`couldn't open (${(e as Error).message})`);
      return;
    }
    this.ws = ws;
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastFrame = this.now();
      this.frame(ev.data);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      this.dropped(`closed${ev?.code ? ` (${ev.code}${ev.reason ? ` ${ev.reason}` : ""})` : ""}`);
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      try {
        ws.close();
      } catch {
        // already closed
      }
      this.dropped("socket error");
    };
  }

  private frame(data: unknown): void {
    let f: { type?: unknown; msg?: unknown; state?: { chat?: unknown }; error?: unknown };
    try {
      f = JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
    } catch {
      this.unusable("a frame that isn't JSON");
      return;
    }
    if (f.type === "snapshot") {
      // the viewer is in: the backlog covers anything written while the feed was down
      this.failures = 0;
      this.setUp(true);
      this.schedulePing();
      const all: unknown[] = Array.isArray(f.state?.chat) ? f.state.chat : [];
      if (f.state?.chat !== undefined && !Array.isArray(f.state.chat)) this.unusable("a snapshot whose chat isn't a list");
      const chat = all.filter(isChatMsg);
      if (chat.length < all.length) this.unusable("snapshot chat entries of an unknown shape", `${all.length - chat.length} of ${all.length} in this one`);
      if (chat.length) this.d.onChat(chat);
    } else if (f.type === "chat") {
      if (isChatMsg(f.msg)) this.d.onChat([f.msg]);
      else this.unusable("a chat frame of an unknown shape");
    } else if (f.type === "error") this.d.log(`office chat feed: the office says: ${typeof f.error === "string" ? f.error : JSON.stringify(f.error)}`);
  }

  /** The office sent something the feed can't read: a changed frame shape would otherwise leave chat to the
   *  4-min heartbeat with the feed still "connected". */
  private unusable(what: string, detail?: string): void {
    const n = (this.unread.get(what) ?? 0) + 1;
    this.unread.set(what, n);
    if (n === 1 || n % 100 === 0) this.d.log(`office chat feed: the office sent ${what} (${detail ? `${detail}; ` : ""}${n} so far) — skipped; messages it carried reach their agent only at the next heartbeat read`);
  }

  private schedulePing(): void {
    this.clearTimer(this.ping);
    this.ping = this.setTimer(() => {
      const ws = this.ws;
      if (!ws || this.stopped) return;
      if (this.now() - this.lastFrame >= FEED_SILENT_MS) {
        this.ws = undefined;
        try {
          ws.close(4000, "silent");
        } catch {
          // already closed
        }
        this.dropped(`silent for ${Math.round(FEED_SILENT_MS / 1000)}s`);
        return;
      }
      try {
        ws.send('{"type":"ping"}');
      } catch {
        // onclose follows
      }
      this.schedulePing();
    }, FEED_PING_MS);
  }

  private dropped(why: string): void {
    this.clearTimer(this.ping);
    if (this.stopped) return;
    this.failures++;
    const wait = reconnectDelay(this.failures);
    if (this.up || this.failures === 1) {
      this.downSince = this.now();
      this.d.log(`office chat feed down: ${why} — office chat is polled until it's back; reconnecting in ${Math.round(wait / 1000)}s`);
    } else if (this.failures % 10 === 0) this.d.log(`office chat feed still down after ${Math.round((this.now() - this.downSince) / 60_000)}m (${why}; attempt ${this.failures}, next in ${Math.round(wait / 1000)}s)`);
    this.setUp(false);
    this.clearTimer(this.retry);
    this.retry = this.setTimer(() => this.connect(), wait);
  }

  private setUp(up: boolean): void {
    if (this.up === up) return;
    this.up = up;
    if (up) this.d.log(`office chat feed connected — chat arrives as it is written; each agent's chat is read only when a message is addressed to it, plus a slow heartbeat`);
    this.d.onState(up);
  }
}
