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

/** Why a send shows red. A timeout proves nothing either way, so it never says "not delivered". */
export function sendError(raw) {
  return /timed out|TimeoutError/i.test(String(raw ?? "")) ? "No answer yet, it may have been sent." : `Not delivered — ${plainError(raw)}.`;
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

/* ── beads (the Beads tab, GET /api/beads — src/beads-feed.ts builds the feed) ─────────────────── */

const STATUS_WORDS = { in_progress: "In progress", blocked: "Blocked", open: "Open", deferred: "Deferred", closed: "Done" };

/** bd's status in words; a status bd grows later reads as itself, capitalised. */
export function statusWord(status) {
  return STATUS_WORDS[status] ?? String(status).replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
}

/** "now", "5m", "3h", "2d", "6w" — how long ago `iso` was. */
export function relTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) throw new Error(`relTime: not a time: ${iso}`);
  const m = Math.floor((now - t) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  if (m < 14 * 1440) return `${Math.floor(m / 1440)}d`;
  return `${Math.floor(m / (7 * 1440))}w`;
}

/** A bead id without its workspace prefix: beads-55ibv.2 → 55ibv.2. */
export function shortId(id) {
  const i = id.indexOf("-");
  return i > 0 ? id.slice(i + 1) : id;
}

/** An agent hired for a bead is named after it (beads-ptzn5): show it as the short id. */
export function agentLabel(name, idPrefix) {
  return idPrefix && name.startsWith(idPrefix) && name.length > idPrefix.length ? name.slice(idPrefix.length) : name;
}

/** The workspace's id prefix ("beads-"), read off the feed's own ids. */
export function idPrefixOf(feed) {
  const id = feed?.needsYou?.[0]?.id ?? feed?.active?.[0]?.id ?? feed?.done?.[0]?.id;
  const i = id ? id.indexOf("-") : -1;
  return i > 0 ? id.slice(0, i + 1) : "";
}

/** Who a row is about: on an ask, whoever asks (the creator when it is assigned to you); else the assignee. */
export function agentOf(row, me) {
  if (row.verb) return row.assignee && row.assignee !== me ? row.assignee : row.createdBy;
  return row.assignee ?? row.createdBy;
}

/** "qa 12-17: text" / "qa: text" → "text" — agents sign their comments, the row already names them. */
export function stripAuthor(author, text) {
  const a = String(author ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return a ? text.replace(new RegExp(`^${a}(\\s+\\d\\d-\\d\\d(\\s[\\d:]+Z?)?\\s*:?|\\s*:)\\s*`), "") : text;
}

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/** Which status ring a bead wears. `verb` is only on needs-you rows; blocked stays red even there. */
export function ringOf(b) {
  if (b.status === "closed") return "done";
  if (b.status === "blocked") return "block";
  if (b.verb) return "need";
  return b.status === "in_progress" ? "prog" : "open";
}

/** The word beside a bead's ring — from the same rule, so the two never disagree. */
export function stateWord(b) {
  return ringOf(b) === "need" ? "Needs you" : statusWord(b.status);
}

/** The title as shown: a decision whose title doesn't say so gets "Decide: "; "Asks" is never written. */
export function rowTitle(r) {
  return r.verb && r.verb !== "Asks" && !new RegExp(`^${r.verb}\\b`).test(r.title) ? `${r.verb}: ${r.title}` : r.title;
}

/**
 * `text` as one readable paragraph of at most ~`max` characters, cut at a sentence end when there is one
 * in the second half, else between words. Headings, lists and bold are flattened, never what is inside inline
 * code (a glob's `**` stays). The result is still markdown (inline code, links); the full card has the original.
 */
export function excerpt(text, max = 180) {
  const flat = String(text ?? "").replace(/^\s*```.*$/gm, "").replace(/^[ \t]*(?:#{1,6}|>+|[-*+])[ \t]+/gm, "");
  const s = oneLine(flat.replace(/`[^`]*`|\*\*(?=\S)((?:[^`*]|`[^`]*`|\*(?!\*))+)\*\*/g, (all, bold) => bold ?? all));
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  const sentence = Math.max(head.lastIndexOf(". "), head.lastIndexOf("? "), head.lastIndexOf("! "));
  const word = head.lastIndexOf(" ");
  const end = sentence >= max / 2 ? sentence + 1 : word > 0 ? word : max;
  const cut = s.slice(0, end).replace(/[\s,;:]+$/, "");
  const openCode = (cut.match(/`/g) ?? []).length % 2 === 1;
  return `${cut}${openCode ? "`" : ""}\u00a0…`; // no-break: never a lone … on the last line
}

/** The opened row's timeline: the newest `n` comments (and the close reason), oldest of them first, and how
 *  many came before. */
export function timeline(card, n = 3) {
  const all = cardMessages({ ...card, description: undefined });
  const items = all.slice(-n);
  return { items, earlier: all.length - items.length };
}

/** The open beads a row waits on: from the card once loaded (with titles), else the feed's ids. `yours` =
 *  it is the operator's own ask. */
export function waitsFor(row, card) {
  const mine = new Set(row.waitsOnYou ?? []);
  const deps = card
    ? card.deps.filter((d) => d.status !== "closed" && (d.kind === undefined || d.kind === "blocks"))
    : (row.waitsOn ?? []).map((id) => ({ id }));
  return deps.map((d) => ({ id: d.id, title: d.title, yours: mine.has(d.id) }));
}

/** "just now" / "5m ago" — {@link relTime} in a sentence. */
export function ago(iso, now = Date.now()) {
  const r = relTime(iso, now);
  return r === "now" ? "just now" : `${r} ago`;
}

/**
 * Seen-state (localStorage on the phone): `{ since, beads: { [id]: { at: activityAt, n: commentCount } } }`.
 * `since` is the first feed's time — a bead with no entry counts as seen up to it. The feed sends only
 * the newest 200 needs-you rows of maybe 500, so the rest have no entry; without `since`, each one that
 * slid into the 200 when a newer bead closed would read as new.
 */
export function isUnseen(row, seen) {
  const at = seen?.beads?.[row.id]?.at ?? seen?.since;
  return !at || Date.parse(row.activityAt) > Date.parse(at);
}

/** What an unseen row's dot stands for: comments since you last opened it (a new bead with none = 1). */
export function unseenCount(row, seen) {
  if (!isUnseen(row, seen)) return 0;
  const before = seen?.beads?.[row.id]?.n ?? 0;
  return Math.max(1, row.commentCount - before);
}

/** The Beads segment's badge: unseen NEEDS-YOU rows only — the active and done lists never count. */
export function beadsBadge(feed, seen) {
  return (feed?.needsYou ?? []).filter((r) => isUnseen(r, seen)).length;
}

/** Opening a bead marks what it showed as seen (`row` = a feed row or the card: id, activityAt,
 *  commentCount). Never moves an entry back in time. Returns a new object. */
export function markSeen(seen, row) {
  const had = seen?.beads?.[row.id];
  if (had && Date.parse(had.at) >= Date.parse(row.activityAt) && had.n >= row.commentCount) return seen;
  const at = had && Date.parse(had.at) > Date.parse(row.activityAt) ? had.at : row.activityAt;
  return { ...seen, beads: { ...seen?.beads, [row.id]: { at, n: Math.max(row.commentCount, had?.n ?? 0) } } };
}

/** The first feed this phone ever loads is the baseline: everything on it — and everything older than
 *  it that it left out — counts as seen, so the badge starts at what is NEW, not at every ask ever filed. */
export function baselineSeen(feed) {
  let seen = { since: feed.updatedAt, beads: {} };
  for (const r of [...(feed?.needsYou ?? []), ...(feed?.active ?? [])]) seen = markSeen(seen, r);
  return seen;
}

/** Entries kept for beads the feed no longer carries (closed, or past the 200 cut). */
export const SEEN_KEEP = 1000;

/**
 * Seen-state without dead weight: an entry for a bead the feed doesn't carry goes once `since` already
 * says the same (its time ≤ since); past {@link SEEN_KEEP} such entries, the oldest go. Entries for
 * beads on the feed always stay. Returns `seen` itself when nothing changed.
 */
export function pruneSeen(seen, feed) {
  const on = new Set([...(feed?.needsYou ?? []), ...(feed?.active ?? []), ...(feed?.done ?? [])].map((r) => r.id));
  const since = Date.parse(seen.since);
  const off = Object.entries(seen.beads ?? {}).filter(([id]) => !on.has(id));
  const keep = off.filter(([, s]) => !(Date.parse(s.at) <= since)).sort((a, b) => Date.parse(b[1].at) - Date.parse(a[1].at)).slice(0, SEEN_KEEP);
  if (keep.length === off.length) return seen;
  const drop = new Set(off.map(([id]) => id));
  for (const [id] of keep) drop.delete(id);
  return { ...seen, beads: Object.fromEntries(Object.entries(seen.beads).filter(([id]) => !drop.has(id))) };
}

/** Beads closed today (local day of `now`). */
export function doneToday(feed, now = Date.now()) {
  return (feed?.done ?? []).filter((r) => r.closedAt && dayOf(Date.parse(r.closedAt)) === dayOf(now));
}

/** Agents with a row in `rows`, by name, for the "All agents" filter. */
export function agentsIn(rows, me) {
  return [...new Set(rows.map((r) => agentOf(r, me)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

/**
 * The bead card's messages: the description as the first (from whoever filed it), then EVERY comment
 * in time order. `card` is GET /api/beads/<id>.
 */
export function cardMessages(card) {
  const out = [];
  if (card.description) out.push({ author: card.createdBy, sub: "filed the bead", at: card.createdAt, text: card.description });
  for (const c of card.comments) out.push({ author: c.by, sub: "commented", at: c.at, text: stripAuthor(c.by, c.text) });
  if (card.closeReason) out.push({ author: card.assignee ?? card.createdBy, sub: "closed it", at: card.closedAt, text: card.closeReason });
  return out;
}
