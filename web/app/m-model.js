/**
 * The phone chat's pure half (`/m`, docs/notes/web.md "Phone (tailnet)"): what the list and the chat
 * show, computed from the same /api/status rows and /api/inbox entries the desktop reads. No DOM, so
 * `check:web-tailnet` can pin it without a browser.
 */
import { isUnread } from "./read-state.js";

/** A gap this long (or a new day) starts a new timestamp group — iMessage's rhythm. */
export const GROUP_GAP_MS = 10 * 60 * 1000;

const IMAGE_LINE = /^\s*📷\s*\[Image #\d+\]\s+(\/.+)$/;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;

/** online / busy / asleep, from one status row. Not live = asleep (a DM wakes it); a turn in flight
 *  (paw's inference or the agent's own "working") = busy. */
export function statusOf(row) {
  if (!row || !row.live) return "asleep";
  if (row.busy || row.mesh === "working") return "busy";
  return "online";
}

/** Who the conversation is with: the recipient of your send, the sender of anything else. */
export function peerOf(m) {
  return m.dir === "out" ? m.to : m.from;
}

/** Only the human's DMs belong in the phone chat — channel posts carry `channel` and no peer. */
export function isDm(m) {
  return !!m && !("channel" in m) && typeof peerOf(m) === "string" && peerOf(m) !== "";
}

/** paw's attachment lines → image paths; the prose keeps its `[Image #N]` placeholder. Same rule as
 *  the desktop (app.js peelAttachments): only image types Read can show are lifted. */
export function peelAttachments(text) {
  const images = [];
  const body = String(text ?? "")
    .split("\n")
    .filter((line) => {
      const m = line.match(IMAGE_LINE);
      if (m && IMAGE_EXT.test(m[1].trim())) {
        images.push(m[1].trim());
        return false;
      }
      return true;
    })
    .join("\n");
  return { body, images };
}

/** The wire text for a send with photos — src/images.ts composeMessage's convention. */
export function composeWithImages(typed, paths) {
  if (!paths.length) return typed;
  const head = typed.trim() || paths.map((_, i) => `[Image #${i + 1}]`).join(" ");
  return [head, ...paths.map((p, i) => `📷 [Image #${i + 1}] ${p}`)].join("\n");
}

/** One line for the list row: attachments become "📷 Photo", markdown punctuation is dropped. */
export function preview(text, max = 90) {
  const { body, images } = peelAttachments(text);
  let s = body
    .replace(/\[Image #\d+\]/g, "")
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/^\s*>+/gm, "")
    .replace(/[*_`#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s && images.length) s = images.length === 1 ? "📷 Photo" : `📷 ${images.length} photos`;
  return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
}

/**
 * The list screen: every agent on the roster plus anyone you have a DM with, newest conversation
 * first, agents you have never talked to after them by name.
 */
export function threads(rows, messages, cursor, read) {
  const byName = new Map();
  for (const r of rows ?? []) {
    if (!r?.name) continue;
    byName.set(r.name, { name: r.name, emoji: r.emoji, status: statusOf(r), last: undefined, unread: 0 });
  }
  for (const m of messages ?? []) {
    if (!isDm(m)) continue;
    const name = peerOf(m);
    let t = byName.get(name);
    if (!t) {
      t = { name, emoji: undefined, status: "asleep", last: undefined, unread: 0 };
      byName.set(name, t);
    }
    if (!t.last || m.ts >= t.last.ts) t.last = { ts: m.ts, text: preview(m.text), mine: m.dir === "out" };
    if (isUnread(m, cursor, read)) t.unread++;
  }
  return [...byName.values()].sort((a, b) => {
    if (a.last && b.last) return b.last.ts - a.last.ts;
    if (a.last) return -1;
    if (b.last) return 1;
    return a.name.localeCompare(b.name);
  });
}

/** One conversation, oldest first. */
export function chatWith(messages, name) {
  return (messages ?? []).filter((m) => isDm(m) && peerOf(m) === name).sort((a, b) => a.ts - b.ts);
}

const dayOf = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

/** Which messages open a new timestamp group: the first, one after a {@link GROUP_GAP_MS} gap, and
 *  the first of a new day. Returns a Set of indexes into `list`. */
export function groupStarts(list) {
  const starts = new Set();
  for (let i = 0; i < list.length; i++) {
    const prev = list[i - 1];
    if (!prev || list[i].ts - prev.ts >= GROUP_GAP_MS || dayOf(prev.ts) !== dayOf(list[i].ts)) starts.add(i);
  }
  return starts;
}

/** "14:05", "Yesterday 14:05", "Mon 14:05", or "3 Mar 14:05" — relative to `now`. */
export function stampLabel(ts, now = Date.now()) {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (dayOf(ts) === dayOf(now)) return time;
  if (dayOf(ts) === dayOf(now - 86_400_000)) return `Yesterday ${time}`;
  if (now - ts < 6 * 86_400_000) return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  return `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

/** Short list-row time: clock today, weekday this week, else a date. */
export function listTime(ts, now = Date.now()) {
  const d = new Date(ts);
  if (dayOf(ts) === dayOf(now)) return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (dayOf(ts) === dayOf(now - 86_400_000)) return "Yesterday";
  if (now - ts < 6 * 86_400_000) return d.toLocaleDateString([], { weekday: "short" });
  return d.toLocaleDateString([], { day: "numeric", month: "short" });
}

/** Append a live entry unless an identical one (same ts, sender, text) is already there. */
export function mergeEntry(messages, entry) {
  if (!isDm(entry)) return messages;
  const dupe = messages.some((m) => m.ts === entry.ts && m.from === entry.from && m.text === entry.text);
  return dupe ? messages : [...messages, entry];
}
