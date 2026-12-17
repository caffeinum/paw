/**
 * The phone chat at `/m` — iMessage-shaped: a list of agents, then one conversation. Talks to the same
 * daemon as the desktop over the routes the tailnet allows (status, inbox, dm, read, upload, file, push)
 * and the /ws feed. docs/notes/web.md "Phone (tailnet)".
 */
import { md } from "./md.js";
import { loadRead, saveRead, messageKey, safeCursor } from "./read-state.js";
import { priorEcho, survivingPending } from "./pending.js";
import { chatWith, composeWithImages, listTime, mergeEntry, peelAttachments, plainError, runPositions, stampLabel, statusOf, threads, groupStarts } from "./m-model.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const STATUS_WORD = { online: "online", busy: "working", asleep: "asleep" };
const INBOX_LIMIT = 1000;
const MAX_EDGE = 2048;
const API_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 60_000;
/** /ws liveness: a ping every PING_MS while visible; no pong within PONG_MS = a dead socket. */
const PING_MS = 25_000;
const PONG_MS = 10_000;
/** Hidden longer than this, the socket is presumed dead (iOS freezes the page and drops TCP silently). */
const RESUME_RECONNECT_MS = 5_000;
const PUSH_DISMISSED = "paw.m.push-dismissed";
const DRAFT = (name) => `paw.m.draft.${name}`;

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
  listScroll: 0,
  pushError: "",
};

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

function avatar(t, small) {
  const glyph = t.emoji ? esc(t.emoji) : esc((t.name[0] ?? "?").toUpperCase());
  return `<span class="av${small ? " sm" : ""}">${glyph}<span class="dot ${t.status}"></span></span>`;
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
      const pv = t.status === "busy" && !t.unread ? `<span class="working">working…</span>` : t.last ? (t.last.mine ? "You: " : "") + esc(t.last.text) : esc(STATUS_WORD[t.status]);
      const draft = !t.unread && state.open !== t.name && localStorage.getItem(DRAFT(t.name));
      return `<button class="row${t.unread ? " unread" : ""}" data-open="${esc(t.name)}">
      ${avatar(t)}
      <span class="mid">
        <span class="top"><span class="nm">${esc(t.name)}</span><span class="when">${t.last ? esc(listTime(t.last.ts)) : ""}</span></span>
        <span class="pv"><span class="txt">${draft ? `<span class="draft">Draft:</span> ${esc(draft)}` : pv}</span>${t.unread ? `<span class="badge">${t.unread}</span>` : ""}</span>
      </span>
    </button>`;
    })
    .join("");
  const html =
    ask +
    (rows ||
      (!state.loaded ? `<div class="empty">${state.error ? esc(plainError(state.error)) : "Loading…"}</div>` : `<div class="empty">No agents yet.</div>`));
  // Rebuilding on every 10s status frame would eat a tap that straddles the swap.
  if (html !== listHtml) $("threads").innerHTML = listHtml = html;
  renderConn();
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

/** One message's elements. `pos` = runPositions entry (tail on the last of a run, gap on a turn). */
function bubble(m, cls, pos) {
  const { body, images } = peelAttachments(m.text, { dropImagePlaceholders: true });
  const text = body.trim();
  const extra = (pos?.last ? " tail" : "") + (pos?.turn ? " turn" : "");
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
  const who = `${avatar({ name, emoji: row?.emoji, status }, true)}<span><div class="nm">${esc(name)}</div>${sub}</span>`;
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
      bubble({ text: p.text }, `out tail ${failed ? "failed" : "pending"}`).replace('class="b ', `data-retry="${p.id}" class="b `) +
      (failed
        ? `<button class="note err" data-retry="${p.id}" title="${esc(p.error)}">Not delivered — ${esc(plainError(p.error))}. Tap to retry.</button>`
        : `<div class="note">Sending…</div>`);
    items.push({ k: `pending-${p.id}-${p.state}`, html });
  }
  if (!mine.length && list.length && list[list.length - 1].dir === "out") items.push({ k: "delivered", html: `<div class="note">Delivered</div>` });
  if (status === "busy") items.push({ k: "typing", html: `<div class="b in tail typing turn" aria-label="${esc(name)} is working"><i></i><i></i><i></i></div>` });
  if (!items.length) items.push({ k: "empty", html: `<div class="empty">${state.loaded ? `Say hi to ${esc(name)}.` : state.error ? esc(plainError(state.error)) : "Loading…"}</div>` });
  if (patchMsgs($("msgs"), items) && state.stuckToBottom) pinBottom();
}

function render() {
  const inChat = !!state.open;
  $("list").hidden = inChat;
  $("chat").hidden = !inChat;
  renderList();
  if (inChat) renderChat();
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
  const changed = next !== state.open;
  if (changed) {
    if (state.open) {
      if (state.staged.length) state.stagedBy.set(state.open, state.staged);
      else state.stagedBy.delete(state.open);
    } else state.listScroll = $("threads").scrollTop;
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
  if (changed && !next) $("threads").scrollTop = state.listScroll;
  markRead();
}

function goBack() {
  if (history.length > 1 && location.hash) history.back();
  else location.hash = "";
}

/* ── sending ──────────────────────────────────────────────────────────────────────────────────── */

let nextId = 1;

async function deliver(p) {
  p.state = "sending";
  render();
  try {
    await api("/api/dm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: p.to, text: p.text }) });
    p.state = "sent";
    state.pending = survivingPending(state.pending, state.messages, []);
  } catch (e) {
    p.state = "failed";
    p.error = e.message;
    // A failure must stay visible: if the row was retired meanwhile, it comes back.
    if (!state.pending.includes(p)) state.pending.push(p);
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
  const p = { id: nextId++, to: state.open, text, state: "sending", after: priorEcho(state.open, text, state.messages) };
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
{
  let start;
  $("chat").addEventListener("touchstart", (e) => (start = e.touches.length === 1 && e.touches[0].clientX < 24 ? e.touches[0] : undefined), { passive: true });
  $("chat").addEventListener("touchend", (e) => {
    const t = e.changedTouches[0];
    if (start && t && t.clientX - start.clientX > 80 && Math.abs(t.clientY - start.clientY) < (t.clientX - start.clientX) / 2) goBack();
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
void syncPush();
