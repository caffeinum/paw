/**
 * The phone chat at `/m` — iMessage-shaped: a list of agents, then one conversation. Talks to the same
 * daemon as the desktop over the routes the tailnet allows (status, inbox, dm, read, upload, file) and
 * the /ws feed. docs/notes/web.md "Phone (tailnet)".
 */
import { md } from "./md.js";
import { loadRead, saveRead, messageKey, safeCursor } from "./read-state.js";
import { priorEcho, survivingPending } from "./pending.js";
import { chatWith, composeWithImages, groupStarts, listTime, mergeEntry, peelAttachments, stampLabel, statusOf, threads } from "./m-model.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const STATUS_WORD = { online: "online", busy: "working", asleep: "asleep" };
const INBOX_LIMIT = 1000;
const MAX_EDGE = 2048;

const state = {
  space: undefined,
  rows: [],
  messages: [],
  cursor: 0,
  read: new Set(),
  pending: [],
  staged: [],
  open: undefined,
  ws: undefined,
  wsUp: false,
  retryMs: 1000,
  error: "",
  stuckToBottom: true,
};

/* ── data ─────────────────────────────────────────────────────────────────────────────────────── */

async function api(path, init) {
  const res = await fetch(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `${path}: HTTP ${res.status}`);
  return body;
}

async function refetch() {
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
  } catch (e) {
    state.error = e.message;
  }
  render();
  markRead();
}

function connect() {
  if (state.ws && state.ws.readyState <= 1) return;
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  state.ws = ws;
  ws.onopen = () => {
    state.wsUp = true;
    state.retryMs = 1000;
    renderConn();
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
    renderConn();
    if (document.visibilityState === "visible") setTimeout(connect, state.retryMs);
    state.retryMs = Math.min(state.retryMs * 2, 30_000);
  };
}

/** Back in front (unlocked phone, app switched back): the socket was likely killed while hidden, and
 *  messages may have arrived meanwhile — reconnect and re-read the inbox rather than trust the feed. */
function wake() {
  if (document.visibilityState !== "visible") return;
  state.retryMs = 1000;
  connect();
  void refetch();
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

/* ── render ───────────────────────────────────────────────────────────────────────────────────── */

function avatar(t, small) {
  const glyph = t.emoji ? esc(t.emoji) : esc((t.name[0] ?? "?").toUpperCase());
  return `<span class="av${small ? " sm" : ""}">${glyph}<span class="dot ${t.status}"></span></span>`;
}

function renderConn() {
  const el = $("conn");
  el.textContent = state.error ? "offline" : state.wsUp ? "" : "connecting…";
  el.className = "conn" + (state.error ? " bad" : "");
  el.title = state.error;
}

function renderList() {
  const list = threads(state.rows, state.messages, state.cursor, state.read);
  $("threads").innerHTML = list.length
    ? list
        .map(
          (t) => `<button class="row" data-open="${esc(t.name)}">
      ${avatar(t)}
      <span class="mid">
        <span class="top"><span class="nm">${esc(t.name)}</span><span class="when">${t.last ? esc(listTime(t.last.ts)) : ""}</span></span>
        <span class="pv"><span class="txt">${t.last ? (t.last.mine ? "You: " : "") + esc(t.last.text) : esc(STATUS_WORD[t.status])}</span>${t.unread ? `<span class="badge">${t.unread}</span>` : ""}</span>
      </span>
    </button>`,
        )
        .join("")
    : `<div class="empty">${state.error ? esc(state.error) : "No agents yet."}</div>`;
  renderConn();
}

function bubble(m, cls) {
  const { body, images } = peelAttachments(m.text);
  const text = body.replace(/\[Image #\d+\]/g, "").trim();
  const pics = images.map((p) => `<img class="pic ${cls}" loading="lazy" alt="" src="/api/file?path=${encodeURIComponent(p)}">`).join("");
  return (text ? `<div class="b ${cls}">${md(text)}</div>` : "") + pics;
}

function renderChat() {
  const name = state.open;
  const row = state.rows.find((r) => r.name === name);
  const status = statusOf(row);
  $("who").innerHTML = `${avatar({ name, emoji: row?.emoji, status }, true)}<span><div class="nm">${esc(name)}</div><div class="st">${esc(STATUS_WORD[status])}</div></span>`;

  const list = chatWith(state.messages, name);
  const starts = groupStarts(list);
  const now = Date.now();
  let html = list.map((m, i) => (starts.has(i) ? `<div class="stamp">${esc(stampLabel(m.ts, now))}</div>` : "") + bubble(m, m.dir === "out" ? "out" : "in")).join("");
  for (const p of state.pending.filter((p) => p.to === name)) {
    html += bubble({ text: p.text }, `out ${p.state === "failed" ? "failed" : "pending"}`).replace('class="b ', `data-retry="${p.id}" class="b `);
    html += p.state === "failed" ? `<div class="note err" data-retry="${p.id}">Not delivered — ${esc(p.error)}. Tap to retry.</div>` : `<div class="note">Sending…</div>`;
  }
  if (!html) html = `<div class="empty">Say hi to ${esc(name)}.</div>`;
  const sc = $("scroller");
  const msgs = $("msgs");
  if (msgs.innerHTML !== html) {
    msgs.innerHTML = html;
    if (state.stuckToBottom) sc.scrollTop = sc.scrollHeight;
    for (const img of msgs.querySelectorAll("img")) img.addEventListener("load", () => state.stuckToBottom && (sc.scrollTop = sc.scrollHeight), { once: true });
  }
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
  if (next !== state.open) {
    state.open = next;
    state.stuckToBottom = true;
    state.staged = [];
    renderChips();
    $("input").value = "";
    syncSend();
  }
  render();
  markRead();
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

async function send() {
  const input = $("input");
  const ready = state.staged.filter((s) => s.path);
  const text = composeWithImages(input.value, ready.map((s) => s.path));
  if (!text.trim() || !state.open) return;
  const p = { id: nextId++, to: state.open, text, state: "sending", after: priorEcho(state.open, text, state.messages) };
  state.pending.push(p);
  input.value = "";
  state.staged = [];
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
    .map((s, i) => `<span class="chip${s.path ? "" : " up"}"><img src="${s.url}" alt=""><button type="button" data-unstage="${i}" aria-label="Remove">✕</button></span>`)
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
      const r = await api("/api/upload", { method: "POST", headers: { "content-type": blob.type || "image/jpeg" }, body: blob });
      s.path = r.path;
    } catch (e) {
      s.error = e.message;
      state.staged = state.staged.filter((x) => x !== s);
      alert(`Photo not uploaded: ${e.message}`);
    }
    renderChips();
    syncSend();
  }
}

/* ── wiring ───────────────────────────────────────────────────────────────────────────────────── */

$("threads").addEventListener("click", (e) => {
  const row = e.target.closest("[data-open]");
  if (row) location.hash = `#/c/${encodeURIComponent(row.dataset.open)}`;
});
$("back").addEventListener("click", () => (history.length > 1 && location.hash ? history.back() : (location.hash = "")));
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  void send();
});
$("input").addEventListener("input", syncSend);
$("input").addEventListener("keydown", (e) => {
  // A hardware keyboard sends on Enter; the on-screen keyboard's return is a newline, as in Messages.
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(pointer: fine)").matches) {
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
window.addEventListener("hashchange", route);
document.addEventListener("visibilitychange", wake);
window.addEventListener("focus", () => (wake(), markRead()));
window.addEventListener("pageshow", wake);

route();
connect();
void refetch();
