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

/** The fence src/paste.ts composePastes writes around each pasted payload (src/compose-view.ts FENCE). */
const PASTE_FENCE = /--- (\[Pasted text #\d+\]) \((\d+) lines?\) ---\n([\s\S]*?)\n--- end \1 ---/g;
const PLACEHOLDER = /\[Pasted text #\d+\]/g;

/** The typed text (fences cut out) and each payload by its placeholder. */
function splitPastes(text) {
  const pastes = new Map();
  const typed = String(text ?? "").replace(PASTE_FENCE, (_all, placeholder, _lines, payload) => {
    pastes.set(placeholder, payload);
    return "";
  });
  return { typed, pastes };
}

/** Each payload at its placeholder in the TYPED text only (one pass, so a placeholder inside a payload is
 *  left alone); a payload with no placeholder goes at the end. */
function placePastes(typed, pastes, render) {
  const used = new Set();
  const out = typed.replace(PLACEHOLDER, (ph) => {
    if (!pastes.has(ph) || used.has(ph)) return ph;
    used.add(ph);
    return render(pastes.get(ph));
  });
  const rest = [...pastes].filter(([ph]) => !used.has(ph)).map(([, payload]) => render(payload));
  return rest.length ? `${out.trimEnd()}\n${rest.join("\n")}` : out;
}

/** A code block a payload can't close early: its fence is longer than any backtick run inside. */
function codeBlock(payload) {
  let longest = 2;
  for (const run of payload.match(/`+/g) ?? []) if (run.length > longest) longest = run.length;
  const ticks = "`".repeat(longest + 1);
  return `\n${ticks}\n${payload}\n${ticks}\n`;
}

/** A `paw chat` paste reads as its content: each payload as a code block where its `[Pasted text #N]` sits. */
export function inlinePastes(text) {
  const { typed, pastes } = splitPastes(text);
  return placePastes(typed, pastes, codeBlock);
}

/** paw's attachment lines → image paths; the prose keeps its `[Image #N]` placeholder. Same rule as
 *  the desktop (app.js imports this one): only image types Read can show are lifted — from the typed
 *  text only, never from inside a paste. Pastes are inlined as code blocks. */
export function peelAttachments(text, { dropImagePlaceholders = false } = {}) {
  const { typed, pastes } = splitPastes(text);
  const images = [];
  const kept = typed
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
  // The phone shows the photos under the text, so their `[Image #N]` markers go — in the typed text only.
  const prose = dropImagePlaceholders ? kept.replace(/\[Image #\d+\]/g, "") : kept;
  return { body: placePastes(prose, pastes, codeBlock), images };
}

/** The wire text for a send with photos — src/images.ts composeMessage's convention. */
export function composeWithImages(typed, paths) {
  if (!paths.length) return typed;
  const head = typed.trim() || paths.map((_, i) => `[Image #${i + 1}]`).join(" ");
  return [head, ...paths.map((p, i) => `📷 [Image #${i + 1}] ${p}`)].join("\n");
}

/** One line for the list row: attachments become "📷 Photo", markdown punctuation is dropped. */
export function preview(text, max = 90) {
  const { typed, pastes } = splitPastes(text);
  const { body, images } = peelAttachments(placePastes(typed, pastes, (payload) => ` ${payload} `));
  let s = body
    .replace(/\[Image #\d+\]|\[Pasted text #\d+\]/g, "")
    .replace(/```[\s\S]*?```/g, " [code] ")
    .replace(/^[ \t]*>+/gm, "")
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

/**
 * Where each message sits in its run of same-direction bubbles (iMessage draws the tail only on the
 * last one, and a wider gap where the speaker changes). A timestamp group start also starts a run.
 * Returns `{ first, last, turn }` per index; `turn` = the run starts on a change of speaker.
 * @param {Array<{ dir?: string, ts: number }>} list
 * @returns {Array<{ first: boolean, last: boolean, turn: boolean }>}
 */
export function runPositions(list) {
  const starts = groupStarts(list);
  const breaks = (i) => i === 0 || starts.has(i) || list[i].dir !== list[i - 1].dir;
  return list.map((m, i) => ({
    first: breaks(i),
    last: i === list.length - 1 || breaks(i + 1),
    turn: i > 0 && !starts.has(i) && list[i].dir !== list[i - 1].dir,
  }));
}

/** A server or network error in words a phone user can act on; the raw text stays for a tooltip. */
export function plainError(raw) {
  const m = String(raw ?? "").replace(/^paw:\s*/, "");
  if (/not registered/.test(m)) {
    const who = /agent "([^"]+)"/.exec(m);
    return who ? `${who[1]} isn't on this space` : "That agent isn't on this space";
  }
  if (/Failed to fetch|Load failed|NetworkError|timed out|TimeoutError|signal timed out|aborted/i.test(m)) return "No connection";
  if (/HTTP 403|not available over the tailnet|not the one allowed|Tailscale-User-Login/i.test(m)) return "Not allowed from this device";
  return m;
}

/** "14:05", "Yesterday 14:05", "Mon 14:05", or "3 Mar 14:05" — relative to `now`. */
export function stampLabel(ts, now = Date.now()) {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (dayOf(ts) === dayOf(now)) return time;
  if (dayOf(ts) === dayOf(now - 86_400_000)) return `Yesterday ${time}`;
  if (now - ts < 6 * 86_400_000) return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  return `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

/** Short list-row time: clock today, weekday this week, else a date. */
export function listTime(ts, now = Date.now()) {
  const d = new Date(ts);
  if (dayOf(ts) === dayOf(now)) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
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
