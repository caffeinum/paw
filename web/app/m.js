/**
 * The phone chat at `/m` : a list of agents, then one conversation. Talks to the same
 * daemon as the desktop over the routes the tailnet allows (status, inbox, dm, read, upload, file, push)
 * and the /ws feed. docs/notes/web.md "Phone (tailnet)".
 */
import { md } from "./md.js";
import { loadRead, saveRead, messageKey, safeCursor } from "./read-state.js";
import { priorEcho, survivingPending } from "./pending.js";
import { chatWith, composeWithImages, listTime, mergeEntry, peelAttachments, plainError, runPositions, stampLabel, statusOf, threads, groupStarts } from "./m-model.js";
import { ago, agentLabel, agentOf, agentsIn, baselineSeen, beadsBadge, cardMessages, doneToday, excerpt, idPrefixOf, markSeen, pruneSeen, relTime, ringOf, rowTitle, sendError, shortId, stateWord, statusWord, stripAuthor, timeline, unseenCount, waitsFor } from "./m-model.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const STATUS_WORD = { online: "online", busy: "working", asleep: "asleep" };
const INBOX_LIMIT = 1000;
const MAX_EDGE = 2048;
const API_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 60_000;
/** A send waits longer than the server does for a sleeping agent or a slow mesh, so the server's own answer arrives. */
const SEND_TIMEOUT_MS = 45_000;
/** /ws liveness: a ping every PING_MS while visible; no pong within PONG_MS = a dead socket. */
const PING_MS = 25_000;
const PONG_MS = 10_000;
/** Hidden longer than this, the socket is presumed dead (iOS freezes the page and drops TCP silently). */
const RESUME_RECONNECT_MS = 5_000;
const PUSH_DISMISSED = "paw.m.push-dismissed";
const DRAFT = (name) => `paw.m.draft.${name}`;
const FEED_CACHE = "paw.m.beads.feed";
const SEEN = "paw.m.beads.seen";
/** bd can sit on a dolt lock for seconds; the feed waits longer than a chat call. */
const BEADS_TIMEOUT_MS = 45_000;
const FEED_EVERY_MS = 60_000;
/** Rows shown in Needs you before "Show all". */
const NEEDS_FOLDED = 5;
/** Rows shown in In progress before "Show all" (an agent filter shows all of that agent's). */
const ACTIVE_FOLDED = 5;

const state = {
  space: undefined,
  rows: [],
  messages: [],
  cursor: 0,
  read: new Set(),
  pending: [],
  staged: [],
  /** name → staged photos left behind in another chat (text drafts live in localStorage). */
  stagedBy: new Map(),
  open: undefined,
  ws: undefined,
  wsUp: false,
  retryMs: 1000,
  error: "",
  loaded: false,
  stuckToBottom: true,
  hiddenAt: 0,
  pongTimer: undefined,
  fetching: undefined,
  fetchedAt: 0,
  /** Where each list was left, for the way back from a chat or a card. */
  scroll: { chats: 0, beads: 0 },
  pushError: "",
  /** "chats" | "beads" — the list screen's segment (#/beads). */
  tab: "chats",
  /** The bead on screen (#/b/<id>). */
  bead: undefined,
  feed: readJson(FEED_CACHE),
  feedError: "",
  feedFetching: undefined,
  feedAt: 0,
  /** Seen-state for the unseen badges; undefined until the first feed sets the baseline. */
  seen: seenFrom(readJson(SEEN)),
  /** id → { data?, error? } for the bead card and the opened rows (a failed re-read keeps the last data). */
  cards: new Map(),
  /** Beads opened in place in the feed. */
  expanded: new Set(),
  needsOpen: false,
  activeOpen: false,
  doneOpen: false,
  agentFilter: "",
};

/** A stored seen-state, or undefined (→ the next feed is a new baseline) when it predates `since`. */
function seenFrom(stored) {
  if (stored === undefined) return undefined;
  if (typeof stored?.since === "string" && stored.beads && typeof stored.beads === "object") return stored;
  console.error("m: stored beads seen-state has no baseline time — starting a new baseline");
  localStorage.removeItem(SEEN);
  return undefined;
}

function readJson(key) {
  const raw = localStorage.getItem(key);
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch (e) {
    console.error(`m: dropping unreadable ${key}:`, e);
    localStorage.removeItem(key);
    return undefined;
  }
}

/* ── data ─────────────────────────────────────────────────────────────────────────────────────── */

async function api(path, init = {}, timeoutMs = API_TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(path, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(e.name === "TimeoutError" ? `${path}: timed out` : e.message);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${path}: HTTP ${res.status}`);
  return body;
}

/** One re-read at a time: a resume fires visibilitychange, focus and pageshow together. */
function refetch() {
  state.fetching ??= (async () => {
    try {
      const [status, inbox] = await Promise.all([api("/api/status"), api(`/api/inbox?sent=1&limit=${INBOX_LIMIT}`)]);
      state.rows = status.rows ?? [];
      if (state.space !== inbox.space) {
        state.space = inbox.space;
        state.read = loadRead(state.space);
      }
      state.messages = (inbox.messages ?? []).filter((m) => !("channel" in m));
      state.cursor = inbox.cursor ?? 0;
      state.pending = survivingPending(state.pending, state.messages, []);
      state.error = "";
      state.loaded = true;
    } catch (e) {
      state.error = e.message;
    } finally {
      state.fetching = undefined;
      state.fetchedAt = Date.now();
    }
    render();
    markRead();
  })();
  return state.fetching;
}

/** The beads feed: one read at a time. A failure is kept on screen beside the last good feed (marked
 *  with its age), never turned into an empty list. */
function fetchFeed() {
  state.feedFetching ??= (async () => {
    try {
      const feed = await api("/api/beads", {}, BEADS_TIMEOUT_MS);
      state.feed = feed;
      state.feedError = "";
      localStorage.setItem(FEED_CACHE, JSON.stringify(feed));
      if (!state.seen) saveSeen(baselineSeen(feed));
      else if (pruneSeen(state.seen, feed) !== state.seen) saveSeen(pruneSeen(state.seen, feed));
      refreshExpanded();
    } catch (e) {
      state.feedError = e.message;
    } finally {
      state.feedFetching = undefined;
      state.feedAt = Date.now();
    }
    render();
  })();
  return state.feedFetching;
}

function saveSeen(seen) {
  state.seen = seen;
  localStorage.setItem(SEEN, JSON.stringify(seen));
}

function sendFrame(frame) {
  if (state.ws?.readyState === 1) state.ws.send(JSON.stringify(frame));
}

/** Which chat is on screen, for the daemon's push suppression (src/push.ts PRESENCE_FRESH_MS). */
function sendPresence() {
  sendFrame({ type: "presence", chat: state.open ?? null, visible: document.visibilityState === "visible" });
}

function ping() {
  if (state.ws?.readyState !== 1 || document.visibilityState !== "visible") return;
  sendFrame({ type: "ping" });
  sendPresence();
  clearTimeout(state.pongTimer);
  state.pongTimer = setTimeout(reconnect, PONG_MS);
}

function connect() {
  if (state.ws && state.ws.readyState <= 1) return;
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  state.ws = ws;
  ws.onopen = () => {
    state.wsUp = true;
    state.retryMs = 1000;
    sendPresence();
    render();
    // The /ws tail is ephemeral: anything published while the socket was down (wifi→cell, a daemon
    // restart with the app in front) is never replayed. Re-read on EVERY open, as app.js does.
    void refetch();
  };
  ws.onmessage = (ev) => {
    let f;
    try {
      f = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (f.type === "pong") return void clearTimeout(state.pongTimer);
    if (f.type === "status") {
      state.rows = f.rows ?? state.rows;
      if (typeof f.cursor === "number") state.cursor = Math.max(state.cursor, f.cursor);
    } else if (f.type === "message" && f.entry) {
      state.messages = mergeEntry(state.messages, f.entry);
      state.pending = survivingPending(state.pending, state.messages, []);
    } else return;
    render();
    markRead();
  };
  ws.onclose = () => {
    if (state.ws !== ws) return;
    state.wsUp = false;
    clearTimeout(state.pongTimer);
    render();
    if (document.visibilityState === "visible") setTimeout(connect, state.retryMs);
    state.retryMs = Math.min(state.retryMs * 2, 30_000);
  };
}

/** Drop a socket that may be a zombie (open on paper, dead underneath) and dial again. */
function reconnect() {
  const old = state.ws;
  state.ws = undefined;
  state.wsUp = false;
  clearTimeout(state.pongTimer);
  old?.close();
  connect();
}

/** Back in front (unlocked phone, app switched back): the socket was likely killed while hidden, and
 *  messages may have arrived meanwhile — reconnect and re-read the inbox rather than trust the feed. */
function wake() {
  if (document.visibilityState !== "visible") {
    state.hiddenAt ||= Date.now();
    sendPresence();
    return;
  }
  const away = state.hiddenAt ? Date.now() - state.hiddenAt : 0;
  state.hiddenAt = 0;
  state.retryMs = 1000;
  if (away > RESUME_RECONNECT_MS) return reconnect(); // its onopen re-reads
  connect();
  sendPresence();
  if (!state.fetching && Date.now() - state.fetchedAt > 1000) void refetch();
  if (Date.now() - state.feedAt > 15_000) void fetchFeed();
}

/** Opening a chat reads its inbound messages; the shared cursor only moves as far as is safe for
 *  every OTHER conversation (read-state.js). */
function markRead() {
  if (!state.open || document.visibilityState !== "visible" || !document.hasFocus()) return;
  let changed = false;
  for (const m of chatWith(state.messages, state.open)) {
    if (m.dir === "out" || !(m.ts > state.cursor)) continue;
    const k = messageKey(m);
    if (!state.read.has(k)) (state.read.add(k), (changed = true));
  }
  if (!changed) return;
  saveRead(state.space, state.read);
  const ts = safeCursor(state.messages, state.cursor, state.read);
  if (ts !== undefined) {
    void api("/api/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ts }) })
      .then((r) => (state.cursor = Math.max(state.cursor, r.cursor ?? 0)))
      .catch(() => {});
  }
  renderList();
}

/* ── push ─────────────────────────────────────────────────────────────────────────────────────── */

const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushCapable = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
/** iOS offers push only to the Home Screen app, and the permission prompt only from a tap. */
const offerPush = () => standalone() && pushCapable() && Notification.permission === "default" && !localStorage.getItem(PUSH_DISMISSED);

const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const toB64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Subscribe (or re-subscribe after a key change / an expired subscription) and tell the daemon.
 *  Run on every launch with permission granted: Safari does not fire pushsubscriptionchange. */
async function syncPush() {
  if (!standalone() || !pushCapable() || Notification.permission !== "granted") return;
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await api("/api/push/key");
    let sub = await reg.pushManager.getSubscription();
    if (sub && sub.options.applicationServerKey && toB64u(sub.options.applicationServerKey) !== publicKey) {
      await sub.unsubscribe();
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64u(publicKey) });
    await api("/api/push/subscribe", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(sub.toJSON()) });
    state.pushError = "";
  } catch (e) {
    state.pushError = `Notifications: ${plainError(e.message)}`;
    console.error("push:", e);
  }
  renderList();
}

async function enablePush() {
  await Notification.requestPermission();
  renderList();
  await syncPush();
}

function syncBadge(unread) {
  if (!navigator.setAppBadge) return;
  // Without notification permission iOS rejects the call; nothing to show then, so nothing else to do.
  (unread > 0 ? navigator.setAppBadge(unread) : navigator.clearAppBadge()).catch((e) => {
    if (e?.name !== "NotAllowedError") console.error("badge:", e);
  });
}

/* ── render ───────────────────────────────────────────────────────────────────────────────────── */

function avatar(t) {
  return `<span class="av${t.emoji ? " e" : ""}">${esc(t.emoji)}<span class="dot ${t.status}"></span></span>`;
}

/** What the connection looks like right now, in one word ("" = fine). */
function connWord() {
  return state.error ? "offline" : state.wsUp ? "" : "connecting…";
}

function renderConn() {
  const el = $("conn");
  el.textContent = connWord();
  el.className = "conn" + (state.error ? " bad" : "");
  const banner = state.error && state.loaded ? `Can't reach paw — ${esc(plainError(state.error))}. Retrying…` : state.pushError ? esc(state.pushError) : "";
  $("banner").innerHTML = banner;
  $("banner").title = state.error;
}

let listHtml = "";
function renderList() {
  const list = threads(state.rows, state.messages, state.cursor, state.read);
  syncBadge(list.reduce((n, t) => n + t.unread, 0));
  const ask = offerPush()
    ? `<div class="ask"><button class="ask-on" data-push="on">Turn on notifications</button><button class="ask-off" data-push="off" aria-label="Not now">Not now</button></div>`
    : "";
  const rows = list
    .map((t) => {
      const pv = t.status === "busy" && !t.unread ? "working…" : t.last ? (t.last.mine ? "You: " : "") + esc(t.last.text) : esc(STATUS_WORD[t.status]);
      const draft = !t.unread && state.open !== t.name && localStorage.getItem(DRAFT(t.name));
      return `<button class="row${t.unread ? " unread" : ""}" data-open="${esc(t.name)}">
      ${avatar(t)}
      <span class="nm">${esc(t.name)}</span>
      <span class="txt">${draft ? `<span class="draft">Draft:</span> ${esc(draft)}` : pv}</span>
      ${t.unread ? `<span class="badge">${t.unread}</span>` : ""}
      <span class="when">${t.last ? esc(listTime(t.last.ts)) : ""}</span>
    </button>`;
    })
    .join("");
  const html =
    ask +
    (rows ||
      (!state.loaded ? `<div class="empty">${state.error ? esc(plainError(state.error)) : "Loading…"}</div>` : `<div class="empty">No agents yet.</div>`));
  // Rebuilding on every 10s status frame would eat a tap that straddles the swap.
  if (html !== listHtml) $("threads").innerHTML = listHtml = html;
  const beads = state.tab === "beads";
  $("threads").hidden = beads;
  $("beads").hidden = !beads;
  $("tabChats").classList.toggle("on", !beads);
  $("tabBeads").classList.toggle("on", beads);
  $("tabChats").setAttribute("aria-selected", String(!beads));
  $("tabBeads").setAttribute("aria-selected", String(beads));
  const badge = state.feed && state.seen ? beadsBadge(state.feed, state.seen) : 0;
  $("beadsBadge").textContent = badge ? String(badge) : "";
  if (beads) renderBeads();
  renderConn();
}

/* ── beads ────────────────────────────────────────────────────────────────────────────────────── */

const CARET = '<svg class="car" viewBox="0 0 10 10" aria-hidden="true"><path d="m3.5 1.5 3.5 3.5-3.5 3.5"/></svg>';
const ring = (kind) => `<i class="ring ${kind}" aria-hidden="true"></i>`;

function presenceOf(name) {
  const st = statusOf(state.rows.find((r) => r.name === name));
  return `<span class="pr ${st}"><i aria-hidden="true"></i>${STATUS_WORD[st]}</span>`;
}

/** Whoever "Message …" writes to: the bead's agent, unless that is you. */
function messageable(b) {
  const agent = agentOf(b, state.feed?.me);
  return agent && agent !== state.feed?.me ? agent : undefined;
}

/** The https link of a bead's external ref (a PR), or the ref as text; "" when it has none. */
function refHtml(ref) {
  if (!ref) return "";
  if (!/^https:\/\//.test(ref)) return esc(ref);
  return `<a href="${esc(ref)}" target="_blank" rel="noopener">${esc(ref.replace(/^https:\/\/(www\.)?github\.com\//, ""))}</a>`;
}

function beadRow(r, now, prefix) {
  const agent = agentOf(r, state.feed.me);
  const fresh = r.verb ? unseenCount(r, state.seen) : 0;
  const open = state.expanded.has(r.id);
  return `<li data-k="${esc(r.id)}" data-at="${esc(r.activityAt)}"><button type="button" class="r" data-bead="${esc(r.id)}" aria-expanded="${open}"${open ? ` aria-controls="x-${esc(r.id)}"` : ""}>
    <span>${fresh ? '<i class="new" aria-hidden="true"></i>' : ""}${ring(ringOf(r))}<span class="vh">${esc(stateWord(r))}${fresh ? `, ${fresh} new` : ""}, </span></span>
    <span class="t">${esc(rowTitle(r))}</span>
    ${agent ? `<span class="pill"><span class="vh">, </span>${esc(agentLabel(agent, prefix))}</span>` : ""}
    <span class="when"><span class="vh">, </span>${esc(relTime(r.closedAt ?? r.activityAt, now))}</span></button>${open ? rowBody(r, now, prefix) : ""}</li>`;
}

/** A row opened in place. The feed's own data shows at once; the card (GET /api/beads/<id>) fills in the rest. */
function rowBody(r, now, prefix) {
  const got = state.cards.get(r.id);
  const card = got?.data;
  const agent = agentOf(r, state.feed.me);
  const to = messageable(r);
  const id = esc(r.id);
  const description = card ? card.description : r.description;
  const { items, earlier } = card ? timeline(card) : { items: r.latest ? [{ author: r.latest.by, at: r.latest.at, text: stripAuthor(r.latest.by, r.latest.text) }] : [], earlier: 0 };
  const waits = waitsFor(r, card)
    .map((w) => `${w.yours ? "your " : ""}${esc(shortId(w.id))}${w.title ? ` ${esc(w.title)}` : ""}`)
    .join(", ");
  const link = /^https:\/\//.test(card?.externalRef ?? "") ? refHtml(card.externalRef) : "";
  const entry = (m) =>
    `<li><span>${m.at ? `${esc(listTime(Date.parse(m.at), now))} ` : ""}${m.author ? `<b>${esc(agentLabel(m.author, prefix))}</b> ` : ""}${mdOnce(excerpt(m.text, 120))}</span></li>`;
  // Every block is keyed and nothing sits between them: the card's arrival must not replace a button being pressed.
  const blocks = [
    description ? `<div class="prose" data-k="text">${mdOnce(excerpt(description))}</div>` : "",
    items.length ? `<ol class="tl" data-k="tl">${earlier ? `<li><span>${earlier} earlier</span></li>` : ""}${items.map(entry).join("")}</ol>` : "",
    got ? "" : `<p class="fact" data-k="loading" role="status">Loading…</p>`,
    got?.error ? `<p class="fact bad" data-k="error" title="${esc(got.error)}">Couldn't load the rest — ${esc(plainError(got.error))}</p>` : "",
    waits ? `<p class="fact" data-k="waits">Waits on ${waits}</p>` : "",
    link ? `<p class="fact" data-k="link">${link}</p>` : "",
    `<div class="acts" data-k="acts"><button type="button" data-card="${id}">Open</button>` +
      (to ? `<button type="button" data-msg="${esc(to)}">Message ${esc(agentLabel(to, prefix))}</button>` : "") +
      `<div class="meta">${to ? presenceOf(to) : agent ? `<span class="who-name">${esc(agentLabel(agent, prefix))}</span>` : ""}<span>${esc(shortId(r.id))}</span></div></div>`,
  ];
  return `<div class="x" id="x-${id}">${blocks.join("")}</div>`;
}

/** What the Beads tab shows, section by section, as folded/filtered right now. */
function shownSections(f, now) {
  const all = f.active.filter((r) => !state.agentFilter || agentOf(r, f.me) === state.agentFilter);
  return {
    needs: state.needsOpen ? f.needsYou : f.needsYou.slice(0, NEEDS_FOLDED),
    active: state.activeOpen || state.agentFilter ? all : all.slice(0, ACTIVE_FOLDED),
    today: doneToday(f, now),
  };
}

/** The beads on screen, in screen order — the card's up/down arrows walk exactly these. */
function visibleBeads() {
  const f = state.feed;
  if (!f) return [];
  const { needs, active, today } = shownSections(f, Date.now());
  return [...needs, ...active, ...(state.doneOpen ? today : [])];
}

const group = (key, kind, title, count, side, body) =>
  `<section data-k="${key}"><div class="g"><h2>${ring(kind)}${title} <em>${count}</em></h2>${side}</div>${body}</section>`;
const rowsHtml = (rows, now, prefix, empty) =>
  rows.length ? `<ul class="rows">${rows.map((r) => beadRow(r, now, prefix)).join("")}</ul>` : `<div class="note-row">${empty}</div>`;

function renderBeads() {
  const f = state.feed;
  const now = Date.now();
  const err = state.feedError
    ? `<div class="gerr" data-k="err" role="status" title="${esc(state.feedError)}">Couldn't load beads — ${esc(plainError(state.feedError))}${f ? `. Showing the list from ${esc(ago(f.updatedAt, now))}.` : ""}</div>`
    : "";
  if (!f) return patchBeads(err || `<div class="empty" data-k="loading">Loading beads…</div>`);
  const prefix = idPrefixOf(f);
  const unseen = beadsBadge(f, state.seen);
  const agents = agentsIn(f.active, f.me);
  if (state.agentFilter && !agents.includes(state.agentFilter)) state.agentFilter = "";
  const { needs, active, today } = shownSections(f, now);
  const filter = agents.length
    ? `<span class="filter" data-k="filter"><span>${state.agentFilter ? esc(agentLabel(state.agentFilter, prefix)) : "All agents"}</span>${CARET}<select data-agent aria-label="Filter in progress by agent"><option value="">All agents</option>${agents.map((a) => `<option value="${esc(a)}">${esc(agentLabel(a, prefix))}</option>`).join("")}</select></span>`
    : "";
  const fold = (attr, open, total) => `<button type="button" class="fold" data-k="fold" ${attr} aria-expanded="${open}">${open ? "Show less" : `Show all ${total}`}</button>`;
  const needsFold = f.needsYou.length > NEEDS_FOLDED ? fold("data-needs", state.needsOpen, f.needsYouTotal) : "";
  const activeFold = !state.agentFilter && f.active.length > ACTIVE_FOLDED ? fold("data-active", state.activeOpen, f.active.length) : "";
  const capped = state.needsOpen && f.needsYouTotal > f.needsYou.length ? `<div class="note-row">The newest ${f.needsYou.length} of ${f.needsYouTotal}.</div>` : "";
  const doneHead = `${ring("done")}Done <em>${today.length} today</em>`;
  patchBeads(
    err +
      group("needs", "need", "Needs you", `${f.needsYouTotal}${unseen ? ` · ${unseen} new` : ""}`, needsFold, rowsHtml(needs, now, prefix, "Nothing needs you.") + capped) +
      group("active", "prog", "In progress", state.agentFilter ? active.length : f.activeTotal, activeFold + filter, rowsHtml(active, now, prefix, "Nothing in progress in the last 72 hours.")) +
      `<section data-k="done"><div class="g"><h2>${today.length ? `<button type="button" data-done aria-expanded="${state.doneOpen}">${doneHead}${CARET}</button>` : doneHead}</h2></div>${state.doneOpen && today.length ? rowsHtml(today, now, prefix, "") : ""}</section>` +
      `<div class="foot" data-k="foot">${esc(f.workspace)} · ${f.total} beads · updated ${esc(listTime(Date.parse(f.updatedAt), now))}</div>`,
  );
  const sel = $("beads").querySelector("[data-agent]");
  if (sel) sel.value = state.agentFilter;
}

let beadsHtml = "";
/** Bring #beads to `html` in place: elements stay the same objects, so a poll keeps focus, an open picker, a
 *  text selection and a tap in flight; what is on screen stays where it was when rows above it change. */
function patchBeads(html) {
  if (html === beadsHtml) return;
  beadsHtml = html;
  const box = $("beads");
  const want = document.createElement("template");
  want.innerHTML = html;
  const focused = box.contains(document.activeElement) ? document.activeElement : undefined;
  const focusedRow = focused?.closest("li[data-k]")?.dataset.k;
  const top = box.getBoundingClientRect().top + (box.querySelector(".g")?.offsetHeight ?? 0);
  const before = box.scrollTop > 0 ? [...box.querySelectorAll("li[data-k]")].map((el) => ({ el, at: el.dataset.at, y: el.getBoundingClientRect() })).filter((r) => r.y.bottom > top) : [];
  morphKids(box, want.content);
  // The feed sorts by activity: a row with new activity is on its way to the top, so hold on to one without.
  const anchor = before.find((r) => r.el.isConnected && r.el.dataset.at === r.at);
  if (anchor) box.scrollTop += anchor.el.getBoundingClientRect().top - anchor.y.top;
  if (!focused || document.activeElement === focused) return;
  // Moved by a re-sort (same element), or its bead changed section (a new one).
  const to = focused.isConnected ? focused : focusedRow && box.querySelector(`[data-bead="${CSS.escape(focusedRow)}"]`);
  if (to) to.focus({ preventScroll: true });
}

/** Make `from`'s children read like `to`'s, reusing them by `data-k`, else by position and tag. */
function morphKids(from, to) {
  const keyOf = (n) => n.dataset?.k;
  const keys = new Set([...to.children].map(keyOf).filter(Boolean));
  const keyed = new Map();
  for (const n of [...from.children]) if (keyOf(n)) keys.has(keyOf(n)) ? keyed.set(keyOf(n), n) : n.remove();
  let at = from.firstChild;
  for (const want of [...to.childNodes]) {
    const key = keyOf(want);
    const have = key ? keyed.get(key) : at && !keyOf(at) && at.nodeName === want.nodeName ? at : undefined;
    if (!have) from.insertBefore(want, at);
    else {
      if (have === at) at = at.nextSibling;
      else from.insertBefore(have, at);
      morph(have, want);
    }
  }
  while (at) {
    const next = at.nextSibling;
    at.remove();
    at = next;
  }
}

function morph(have, want) {
  if (have.isEqualNode(want)) return;
  if (have.nodeType !== Node.ELEMENT_NODE) return void (have.nodeValue = want.nodeValue);
  for (const { name } of [...have.attributes]) if (!want.hasAttribute(name)) have.removeAttribute(name);
  for (const { name, value } of want.attributes) if (have.getAttribute(name) !== value) have.setAttribute(name, value);
  morphKids(have, want);
}

/** Open or close a row in place. Either way you have seen what the feed says about it. */
function toggleRow(id) {
  if (!state.expanded.delete(id)) {
    state.expanded.add(id);
    void loadCard(id);
  }
  const row = feedRow(id);
  if (row && state.seen) saveSeen(markSeen(state.seen, row));
  renderList();
}

/** After a feed read: drop opened rows that left the feed, re-read those with newer activity. That does not
 *  mark them seen — the row may be scrolled away — so its dot shows until the next tap. */
function refreshExpanded() {
  for (const id of state.expanded) {
    const row = feedRow(id);
    const got = state.cards.get(id);
    if (!row) state.expanded.delete(id);
    else if (got && (got.error || Date.parse(row.activityAt) > Date.parse(got.data.activityAt))) void loadCard(id, { seen: false });
  }
}

/** The full card, over the feed (its Back returns there). */
function openCard(id) {
  location.hash = `#/b/${encodeURIComponent(id)}`;
  history.replaceState({ fromBeads: true }, "");
}

function feedRow(id) {
  const f = state.feed;
  return f && [...f.needsYou, ...f.active, ...f.done].find((r) => r.id === id);
}

async function loadCard(id, { seen = true } = {}) {
  try {
    const data = await api(`/api/beads/${encodeURIComponent(id)}`, {}, BEADS_TIMEOUT_MS);
    state.cards.set(id, { data });
    // What the card showed is newer than the feed row it was opened from (up to a poll old).
    if (seen && state.seen && (state.bead === id || state.expanded.has(id))) saveSeen(markSeen(state.seen, { id, activityAt: data.activityAt, commentCount: data.comments.length }));
  } catch (e) {
    state.cards.set(id, { data: state.cards.get(id)?.data, error: e.message });
  }
  if (state.expanded.has(id)) renderList();
  if (state.bead === id) renderBead();
}

function renderBead() {
  const id = state.bead;
  const row = feedRow(id);
  const got = state.cards.get(id);
  const b = got?.data ?? row;
  const now = Date.now();
  const me = state.feed?.me;
  const prefix = state.feed ? idPrefixOf(state.feed) : id.slice(0, id.indexOf("-") + 1);
  let html = "";
  if (b) {
    const shown = { ...b, verb: row?.verb };
    const agent = agentOf(shown, me);
    const count = got?.data ? got.data.comments.length : row.commentCount;
    const d = got?.data;
    const facts = d
      ? [
          d.deps.length ? `Waits on ${d.deps.map((x) => esc(shortId(x.id)) + (x.status && x.status !== "open" ? ` (${esc(statusWord(x.status))})` : "")).join(", ")}` : "",
          refHtml(d.externalRef),
          d.labels.map(esc).join(", "),
        ].filter(Boolean)
      : [];
    html =
      `<div class="subj"><h2>${esc(rowTitle(shown))}</h2>` +
      `<div class="meta"><span>${ring(ringOf(shown))}${esc(stateWord(shown))}</span>${agent ? `<span>${esc(agentLabel(agent, prefix))}</span>${presenceOf(agent)}` : ""}<span>${esc(ago(b.activityAt, now))}</span>` +
      `<span>${esc(shortId(b.id))}</span>${b.priority !== undefined ? `<span>P${esc(b.priority)}</span>` : ""}${b.type && b.type !== "task" ? `<span>${esc(b.type)}</span>` : ""}<span>${count} comment${count === 1 ? "" : "s"}</span></div>` +
      `${facts.map((l) => `<p class="fact">${l}</p>`).join("")}</div>`;
    if (d)
      html += cardMessages(d)
        .map(
          (m) =>
            `<div class="msg"><div class="hd"><b>${esc(m.author ? agentLabel(m.author, prefix) : "?")}</b><span>${esc(m.sub)}</span>${m.at ? `<span class="when">${esc(stampLabel(Date.parse(m.at), now))}</span>` : ""}</div><div class="prose">${mdOnce(m.text)}</div></div>`,
        )
        .join("") || `<div class="msg note">No description or comments yet.</div>`;
  }
  if (got?.error) html += `<div class="msg err" title="${esc(got.error)}">Couldn't load this bead — ${esc(plainError(got.error))}</div>`;
  else if (!got) html += `<div class="msg note">Loading…</div>`;
  if ($("beadScroll").innerHTML !== html) $("beadScroll").innerHTML = html;
  const to = b && messageable({ ...b, verb: row?.verb });
  $("beadBar").hidden = !to;
  if (to) {
    $("beadMsg").textContent = `Message ${agentLabel(to, prefix)}`;
    $("beadMsg").dataset.agent = to;
  }
  const ids = visibleBeads().map((r) => r.id);
  const at = ids.indexOf(id);
  $("beadPrev").disabled = at <= 0;
  $("beadNext").disabled = at < 0 || at >= ids.length - 1;
}

const mdCache = new Map();
function mdOnce(text) {
  let h = mdCache.get(text);
  if (h === undefined) {
    h = md(text);
    if (mdCache.size > 500) mdCache.delete(mdCache.keys().next().value);
    mdCache.set(text, h);
  }
  return h;
}

/** One message's elements. `pos` = runPositions entry (a wider gap where the speaker changes). */
function bubble(m, cls, pos) {
  const { body, images } = peelAttachments(m.text, { dropImagePlaceholders: true });
  const text = body.trim();
  const extra = pos?.turn ? " turn" : "";
  const when = m.ts ? ` title="${esc(new Date(m.ts).toLocaleString())}"` : "";
  const pics = images
    .map((p, i) => {
      const src = `/api/file?path=${encodeURIComponent(p)}`;
      return `<a class="pic ${cls}${!text && i === 0 && pos?.turn ? " turn" : ""}" href="${src}" target="_blank"><img loading="lazy" alt="Photo" src="${src}"></a>`;
    })
    .join("");
  return (text ? `<div class="b ${cls}${extra}"${when}>${mdOnce(text)}</div>` : "") + pics;
}

/** Patch #msgs item by item (keyed), so a new message doesn't re-create — and re-download — every
 *  image above it, or move the scroll position of someone reading back. */
function patchMsgs(box, items) {
  let changed = false;
  const have = new Map([...box.children].map((el) => [el.dataset.k, el]));
  let prev = null;
  for (const { k, html } of items) {
    let el = have.get(k);
    if (el && el._html === html) have.delete(k);
    else {
      changed = true;
      el = document.createElement("div");
      el.className = "it";
      el.dataset.k = k;
      el.innerHTML = html;
      el._html = html;
      for (const img of el.querySelectorAll("img")) img.addEventListener("load", () => state.stuckToBottom && pinBottom(), { once: true });
    }
    const want = prev ? prev.nextSibling : box.firstChild;
    if (want !== el) (box.insertBefore(el, want), (changed = true));
    prev = el;
  }
  for (const el of have.values()) (el.remove(), (changed = true));
  return changed;
}

function pinBottom() {
  const sc = $("scroller");
  sc.scrollTop = sc.scrollHeight;
}

function renderChat() {
  const name = state.open;
  const row = state.rows.find((r) => r.name === name);
  const status = statusOf(row);
  const conn = connWord();
  const sub = conn ? `<div class="st${state.error ? " bad" : ""}">${conn}</div>` : `<div class="st">${status === "asleep" ? "asleep — your message wakes it" : esc(STATUS_WORD[status])}</div>`;
  const who = `${avatar({ name, emoji: row?.emoji, status })}<span><div class="nm">${esc(name)}</div>${sub}</span>`;
  if ($("who").innerHTML !== who) $("who").innerHTML = who;

  const list = chatWith(state.messages, name);
  const starts = groupStarts(list);
  const pos = runPositions(list);
  const now = Date.now();
  const items = list.map((m, i) => ({
    k: messageKey(m),
    html: (starts.has(i) ? `<div class="stamp">${esc(stampLabel(m.ts, now))}</div>` : "") + bubble(m, m.dir === "out" ? "out" : "in", pos[i]),
  }));
  const mine = state.pending.filter((p) => p.to === name);
  for (const p of mine) {
    const failed = p.state === "failed";
    const html =
      bubble({ text: p.text }, `out ${failed ? "failed" : "pending"}`).replace('class="b ', `data-retry="${p.id}" class="b `) +
      (failed
        ? `<button class="note err" data-retry="${p.id}" title="${esc(p.error)}">${esc(sendError(p.error))} Tap to retry.</button>`
        : `<div class="note">Sending…</div>`);
    items.push({ k: `pending-${p.id}-${p.state}`, html });
  }
  if (!mine.length && list.length && list[list.length - 1].dir === "out") items.push({ k: "delivered", html: `<div class="note">Delivered</div>` });
  if (status === "busy") items.push({ k: "typing", html: `<div class="b in typing turn" aria-label="${esc(name)} is working"><i></i><i></i><i></i></div>` });
  if (!items.length) items.push({ k: "empty", html: `<div class="empty">${state.loaded ? `Say hi to ${esc(name)}.` : state.error ? esc(plainError(state.error)) : "Loading…"}</div>` });
  if (patchMsgs($("msgs"), items) && state.stuckToBottom) pinBottom();
}

function render() {
  const inChat = !!state.open;
  const inBead = !inChat && !!state.bead;
  $("list").hidden = inChat || inBead;
  $("chat").hidden = !inChat;
  $("bead").hidden = !inBead;
  renderList();
  if (inChat) renderChat();
  if (inBead) renderBead();
}

/* ── navigation ───────────────────────────────────────────────────────────────────────────────── */

/** A malformed hash (#/c/%E0) is the list screen, not a blank page. */
function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

function route() {
  const m = location.hash.match(/^#\/c\/(.+)$/);
  const next = m ? safeDecode(m[1]) : undefined;
  const bm = location.hash.match(/^#\/b\/(.+)$/);
  const bead = bm ? safeDecode(bm[1]) : undefined;
  const wasList = !state.bead && !state.open;
  if (wasList) state.scroll[state.tab] = $(state.tab === "beads" ? "beads" : "threads").scrollTop;
  if (bead !== state.bead) {
    state.bead = bead;
    if (bead) {
      state.tab = "beads";
      const row = feedRow(bead);
      if (row && state.seen) saveSeen(markSeen(state.seen, row));
      void loadCard(bead);
      requestAnimationFrame(() => ($("beadScroll").scrollTop = 0));
    }
  }
  if (!bead && !next) state.tab = location.hash === "#/beads" ? "beads" : "chats";
  const changed = next !== state.open;
  if (changed) {
    if (state.open) {
      if (state.staged.length) state.stagedBy.set(state.open, state.staged);
      else state.stagedBy.delete(state.open);
    }
    state.open = next;
    state.stuckToBottom = true;
    state.staged = (next && state.stagedBy.get(next)) || [];
    renderChips();
    $("input").value = (next && localStorage.getItem(DRAFT(next))) || "";
    syncSend();
    sendPresence();
  }
  render();
  if (changed && next) requestAnimationFrame(pinBottom); // a reopened chat lands on its newest message
  if (!wasList && !bead && !next) $(state.tab === "beads" ? "beads" : "threads").scrollTop = state.scroll[state.tab];
  markRead();
}

function goBack() {
  if (history.length > 1 && location.hash) history.back();
  else location.hash = "";
}

/** Back from a bead lands on the Beads tab even when the card was opened straight from a link. */
function beadBack() {
  if (history.length > 1 && history.state?.fromBeads) history.back();
  else location.replace("#/beads");
}

/* ── sending ──────────────────────────────────────────────────────────────────────────────────── */

async function deliver(p) {
  p.state = "sending";
  render();
  try {
    await api("/api/dm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: p.to, text: p.text, id: p.id }) }, SEND_TIMEOUT_MS);
    p.state = "sent";
    state.pending = survivingPending(state.pending, state.messages, []);
  } catch (e) {
    p.state = "failed";
    p.error = e.message;
    // A failure must stay visible: if the row was retired meanwhile, it comes back — unless its own echo shows it landed.
    if (!state.pending.includes(p)) state.pending.push(p);
    state.pending = survivingPending(state.pending, state.messages, []);
  }
  render();
}

function syncSend() {
  const input = $("input");
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
  $("send").disabled = !(input.value.trim() || state.staged.some((s) => s.path)) || state.staged.some((s) => !s.path && !s.error);
}

function saveDraft() {
  if (!state.open) return;
  const text = $("input").value;
  if (text.trim()) localStorage.setItem(DRAFT(state.open), text);
  else localStorage.removeItem(DRAFT(state.open));
}

async function send() {
  const input = $("input");
  const ready = state.staged.filter((s) => s.path);
  const text = composeWithImages(input.value, ready.map((s) => s.path));
  if (!text.trim() || !state.open) return;
  const p = { id: crypto.randomUUID(), to: state.open, text, state: "sending", after: priorEcho(state.open, text, state.messages) };
  state.pending.push(p);
  input.value = "";
  localStorage.removeItem(DRAFT(state.open));
  state.staged = [];
  state.stagedBy.delete(state.open);
  renderChips();
  syncSend();
  state.stuckToBottom = true;
  await deliver(p);
}

/* ── photos ───────────────────────────────────────────────────────────────────────────────────── */

/** A phone photo is 4–12MB; the agent only needs to see it. Re-encode to a JPEG no wider than
 *  MAX_EDGE — and send the original when the browser cannot decode it. */
async function shrink(file) {
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_EDGE / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 1.5e6 && /^image\/(jpeg|png)$/.test(file.type)) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.85));
    return blob ?? file;
  } catch {
    return file;
  }
}

function renderChips() {
  $("chips").innerHTML = state.staged
    .map(
      (s, i) =>
        `<span class="chip${s.path ? "" : s.error ? " err" : " up"}"${s.error ? ` title="${esc(s.error)}"` : ""}><img src="${s.url}" alt="">${s.error ? `<span class="why">${esc(plainError(s.error))}</span>` : ""}<button type="button" data-unstage="${i}" aria-label="Remove">✕</button></span>`,
    )
    .join("");
}

async function stage(files) {
  for (const file of files) {
    const s = { url: URL.createObjectURL(file), path: undefined, error: undefined };
    state.staged.push(s);
    renderChips();
    syncSend();
    try {
      const blob = await shrink(file);
      const r = await api("/api/upload", { method: "POST", headers: { "content-type": blob.type || "image/jpeg" }, body: blob }, UPLOAD_TIMEOUT_MS);
      s.path = r.path;
    } catch (e) {
      // Stays on screen with the reason; ✕ removes it. Never sent (only uploaded photos are).
      s.error = /larger than/.test(e.message) ? "Photo too large" : e.message;
    }
    renderChips();
    syncSend();
  }
}

/* ── the iOS keyboard ─────────────────────────────────────────────────────────────────────────── */

/**
 * iOS ignores `interactive-widget=resizes-content`: the keyboard shrinks only the VISUAL viewport and
 * WebKit scrolls the page to show the textarea, pushing the header away. Size the screens to the
 * visual viewport instead, keep the page itself at 0, and keep the newest message in view.
 */
function syncViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  root.style.setProperty("--vvh", `${vv.height}px`);
  root.style.setProperty("--vvtop", `${vv.offsetTop}px`);
  root.classList.toggle("kb", window.innerHeight - vv.height > 120);
  const typing = document.activeElement === $("input");
  if (!typing && (window.scrollY || vv.offsetTop)) window.scrollTo(0, 0);
  if (state.open && state.stuckToBottom) pinBottom();
}

/* ── wiring ───────────────────────────────────────────────────────────────────────────────────── */

$("threads").addEventListener("click", (e) => {
  const push = e.target.closest("[data-push]");
  if (push) {
    if (push.dataset.push === "on") void enablePush();
    else (localStorage.setItem(PUSH_DISMISSED, "1"), renderList());
    return;
  }
  const row = e.target.closest("[data-open]");
  if (row) location.hash = `#/c/${encodeURIComponent(row.dataset.open)}`;
});
$("back").addEventListener("click", goBack);
for (const tab of ["chats", "beads"]) {
  $(tab === "chats" ? "tabChats" : "tabBeads").addEventListener("click", () => {
    if (state.tab === tab) return;
    location.replace(tab === "beads" ? "#/beads" : "#");
    if (tab === "beads" && Date.now() - state.feedAt > 15_000) void fetchFeed();
  });
}
$("beads").addEventListener("click", (e) => {
  if (e.target.closest("[data-needs]")) return ((state.needsOpen = !state.needsOpen), renderBeads());
  if (e.target.closest("[data-active]")) return ((state.activeOpen = !state.activeOpen), renderBeads());
  if (e.target.closest("[data-done]")) return ((state.doneOpen = !state.doneOpen), renderBeads());
  const msg = e.target.closest("[data-msg]");
  if (msg) return void (location.hash = `#/c/${encodeURIComponent(msg.dataset.msg)}`);
  const card = e.target.closest("[data-card]");
  if (card) return openCard(card.dataset.card);
  const row = e.target.closest("[data-bead]");
  if (row) toggleRow(row.dataset.bead);
});
$("beads").addEventListener("change", (e) => {
  const sel = e.target.closest("[data-agent]");
  if (sel) ((state.agentFilter = sel.value), renderBeads());
});
$("beadBack").addEventListener("click", beadBack);
for (const [btn, step] of [["beadPrev", -1], ["beadNext", 1]]) {
  $(btn).addEventListener("click", () => {
    const ids = visibleBeads().map((r) => r.id);
    const to = ids[ids.indexOf(state.bead) + step];
    if (!to) return;
    location.replace(`#/b/${encodeURIComponent(to)}`);
    history.replaceState({ fromBeads: true }, "");
  });
}
$("beadMsg").addEventListener("click", () => {
  const agent = $("beadMsg").dataset.agent;
  if (agent) location.hash = `#/c/${encodeURIComponent(agent)}`;
});
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  void send();
});
// Keep the keyboard up after Send, as Messages does: the tap must not move focus off the textarea.
for (const ev of ["pointerdown", "mousedown"]) $("send").addEventListener(ev, (e) => e.preventDefault());
$("input").addEventListener("input", () => (syncSend(), saveDraft()));
$("input").addEventListener("focus", () => requestAnimationFrame(syncViewport));
$("input").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  // A hardware keyboard sends on Enter (⌘/Ctrl+Enter anywhere); the on-screen return is a newline, as in Messages.
  if (e.metaKey || e.ctrlKey || matchMedia("(pointer: fine)").matches) {
    e.preventDefault();
    void send();
  }
});
$("photo").addEventListener("click", () => $("file").click());
$("file").addEventListener("change", (e) => {
  const files = [...e.target.files];
  e.target.value = "";
  void stage(files);
});
$("chips").addEventListener("click", (e) => {
  const b = e.target.closest("[data-unstage]");
  if (!b) return;
  state.staged.splice(Number(b.dataset.unstage), 1);
  renderChips();
  syncSend();
});
$("msgs").addEventListener("click", (e) => {
  const r = e.target.closest("[data-retry]");
  const p = r && state.pending.find((x) => String(x.id) === r.dataset.retry && x.state === "failed");
  if (p) void deliver(p);
});
$("scroller").addEventListener("scroll", () => {
  const sc = $("scroller");
  state.stuckToBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 60;
});
// A standalone app has no browser back gesture: a swipe from the left edge goes back, as in Messages.
for (const [screen, back] of [["chat", goBack], ["bead", beadBack]]) {
  let start;
  $(screen).addEventListener("touchstart", (e) => (start = e.touches.length === 1 && e.touches[0].clientX < 24 ? e.touches[0] : undefined), { passive: true });
  $(screen).addEventListener("touchend", (e) => {
    const t = e.changedTouches[0];
    if (start && t && t.clientX - start.clientX > 80 && Math.abs(t.clientY - start.clientY) < (t.clientX - start.clientX) / 2) back();
    start = undefined;
  });
}
window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", wake);
window.addEventListener("focus", () => (wake(), markRead()));
window.addEventListener("pageshow", wake);
window.visualViewport?.addEventListener("resize", syncViewport);
window.visualViewport?.addEventListener("scroll", syncViewport);
setInterval(ping, PING_MS);
setInterval(() => document.visibilityState === "visible" && Date.now() - state.feedAt >= FEED_EVERY_MS && void fetchFeed(), 5_000);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch((e) => console.error("service worker:", e));
  // A tapped notification while the app is open: the service worker names the chat.
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (typeof e.data?.open === "string") location.hash = `#/c/${encodeURIComponent(e.data.open)}`;
  });
}

// iOS Safari ignores user-scalable=no, so pinch zoom is stopped at its gesture events.
for (const t of ["gesturestart", "gesturechange", "gestureend"]) document.addEventListener(t, (e) => e.preventDefault(), { passive: false });

syncViewport();
route();
connect();
void refetch();
void fetchFeed();
void syncPush();
