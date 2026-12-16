/**
 * `paw web` over `tailscale serve` (docs/notes/web.md "Phone (tailnet)"). Hermetic like check:web: a
 * stubbed WebDeps, a temp PAW_HOME, requests sent with the Host / Origin / Tailscale-User-Login a
 * tailscale serve proxy would forward. What it defends:
 *
 *  1. Without --tailnet-host nothing changes: the tailnet Host is refused like any other name.
 *  2. With it, only that Host + the one login get in — a missing or different login is a refusal.
 *  3. A proxied request can't pose as loopback by sending `Host: 127.0.0.1:<port>`.
 *  4. On the tailnet host every route outside the phone allowlist is 403, /api/bash with its own
 *     reason; the same routes still work on loopback.
 *  5. /m, the manifest and the icon are served; the phone model (m-model.js) computes what it shows.
 *  6. No channel data reaches the tailnet: not over http, not over /ws (posts or the status lists).
 *
 * Run: pnpm check:web-tailnet
 */
import { connect, createServer } from "node:net";
import { request } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedHost, allowedOrigin, findClientRoot, forTailnet, gate, parseArgs, startWebServer, tailnetRefusal, type WebDeps } from "../src/web.ts";

process.env.PAW_HOME = mkdtempSync(join(tmpdir(), "paw-web-tailnet-home-"));

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}
const throws = (f: () => unknown): boolean => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};

const HOST = "mini.example-tailnet.ts.net";
const LOGIN = "operator@example.com";
const TAILNET = { host: HOST, login: LOGIN };

/* ── flags ────────────────────────────────────────────────────────────────────────────────────── */

assert(parseArgs([]).tailnet === undefined, "no flag → no tailnet (loopback only, as before)");
{
  const a = parseArgs(["--tailnet-host", "Mini.Example-Tailnet.TS.net", "--tailnet-login", LOGIN]);
  assert(a.tailnet?.host === HOST && a.tailnet.login === LOGIN, "--tailnet-host (lowercased) + --tailnet-login parse together");
}
assert(throws(() => parseArgs(["--tailnet-host", HOST])), "a host without a login fails loud (it would let every tailnet device in)");
assert(throws(() => parseArgs(["--tailnet-login", LOGIN])), "a login without a host fails loud");
for (const bad of ["https://" + HOST, HOST + ":443", "", "a b", "localhost"]) {
  assert(throws(() => parseArgs(["--tailnet-host", bad, "--tailnet-login", LOGIN])), `--tailnet-host "${bad}" is refused (bare MagicDNS name only)`);
}
assert(throws(() => parseArgs(["--tailnet-host", HOST, "--tailnet-login", "a@x.com, b@x.com"])), "--tailnet-login is ONE login, not a list");

/* ── pure gate ────────────────────────────────────────────────────────────────────────────────── */

const P = 7000;
assert(!allowedHost(HOST, P) && !allowedOrigin(`https://${HOST}`, P), "without the option the tailnet host and origin are not allowed");
assert(allowedHost(HOST, P, TAILNET) && allowedOrigin(`https://${HOST}`, P, TAILNET), "with it, exactly that host and https origin are");
assert(!allowedOrigin(`http://${HOST}`, P, TAILNET) && !allowedOrigin(`https://${HOST}.evil.example`, P, TAILNET), "the http:// spelling and a suffix-extended host are not");
assert(!gate({ host: HOST, "tailscale-user-login": LOGIN }, P).ok, "gate: no option → tailnet Host refused even with a login");
assert(gate({ host: HOST, "tailscale-user-login": LOGIN }, P, TAILNET).ok, "gate: right host + right login → in");
{
  const g = gate({ host: HOST }, P, TAILNET);
  assert(!g.ok && /Tailscale-User-Login/.test(g.error), "gate: missing login → refused, saying which header");
}
assert(!gate({ host: HOST, "tailscale-user-login": "someone@else.example" }, P, TAILNET).ok, "gate: another login → refused");
assert(!gate({ host: HOST, "tailscale-user-login": [LOGIN, LOGIN] as unknown as string }, P, TAILNET).ok, "gate: a repeated login header is not the login");
assert(!gate({ host: `127.0.0.1:${P}`, "tailscale-user-login": LOGIN }, P, TAILNET).ok, "gate: a proxied request posing as loopback (Host 127.0.0.1) is refused");
assert(!gate({ host: `127.0.0.1:${P}`, "x-forwarded-for": "100.64.0.9" }, P).ok, "gate: X-Forwarded-For on a loopback Host is refused even without the option");
assert(gate({ host: `127.0.0.1:${P}` }, P, TAILNET).ok, "gate: a plain loopback request is unchanged");
assert(!gate({ host: HOST, "tailscale-user-login": LOGIN, origin: `http://127.0.0.1:${P}` }, P, TAILNET).ok, "gate: the tailnet Host takes only its own https origin, not a loopback one");
assert(forTailnet({ type: "message", entry: { from: "you", channel: "g", text: "x", ts: 1 } }) === undefined, "forTailnet: a channel post is dropped");
{
  const dm = { type: "message", entry: { from: "a", text: "x", ts: 1, dir: "in" } };
  assert(forTailnet(dm) === dm, "forTailnet: a DM frame passes unchanged");
  const st = forTailnet({ type: "status", rows: [], cursor: 3, channels: ["g"], channelMembers: { g: ["a"] } }) as Record<string, unknown>;
  assert(!("channels" in st) && !("channelMembers" in st) && st.cursor === 3, "forTailnet: a status frame loses the channel list and members, keeps the rest");
}

assert(tailnetRefusal("/api/bash")?.includes("!cmd") === true, "/api/bash has its own refusal naming !cmd");
for (const p of ["/api/status", "/api/inbox", "/api/dm", "/api/read", "/api/upload", "/api/file", "/api/push/key", "/api/push/subscribe", "/api/push/unsubscribe", "/m", "/", "/m.js", "/sw.js"]) assert(tailnetRefusal(p) === undefined, `${p} is reachable from the phone`);
for (const p of ["/api/invite", "/api/tasks", "/api/companies", "/api/company/x", "/api/trace/a", "/api/office", "/api/search", "/api/dialog/a", "/api/prs", "/api/pr/a", "/api/pr-info", "/api/channel/x", "/api/village", "/api/channel-unread", "/api/new-route", "/api/push/other", "/api/pushx"]) {
  assert(tailnetRefusal(p) !== undefined, `${p} is refused on the tailnet (allowlist — new routes start off)`);
}

/* ── live servers ─────────────────────────────────────────────────────────────────────────────── */

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      if (typeof a === "string" || a === null) return reject(new Error("no port"));
      s.close(() => resolve(a.port));
    });
  });

type Res = { status: number; body: string; headers: Record<string, unknown> };
function http(port: number, method: string, path: string, headers: Record<string, string>, body?: string | Buffer): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), headers: res.headers }));
    });
    r.on("error", reject);
    r.end(body);
  });
}
function wsStatus(port: number, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(port, "127.0.0.1", () => {
      const lines = ["GET /ws HTTP/1.1", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      s.write(lines.join("\r\n") + "\r\n\r\n");
    });
    s.once("data", (d) => {
      resolve(d.toString("utf8").split("\r\n")[0]);
      s.destroy();
    });
    s.on("error", reject);
  });
}

/** Open /ws, collect the server's text frames (unmasked, ≤64KiB) for `ms`, return them parsed. */
function wsFrames(port: number, headers: Record<string, string>, ms: number, after?: () => void): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let upgraded = false;
    const out: unknown[] = [];
    const s = connect(port, "127.0.0.1", () => {
      const lines = ["GET /ws HTTP/1.1", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      s.write(lines.join("\r\n") + "\r\n\r\n");
    });
    s.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!upgraded) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        if (!buf.subarray(0, end).toString().includes("101")) return reject(new Error("ws not upgraded"));
        upgraded = true;
        buf = buf.subarray(end + 4);
        setTimeout(() => after?.(), 50);
      }
      while (buf.length >= 2) {
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        if (buf.length < off + len) return;
        if ((buf[0] & 0x0f) === 1) out.push(JSON.parse(buf.subarray(off, off + len).toString("utf8")));
        buf = buf.subarray(off + len);
      }
    });
    s.on("error", reject);
    setTimeout(() => {
      s.destroy();
      resolve(out);
    }, ms);
  });
}

const sent: Array<{ to: string; text: string; byName?: boolean }> = [];
let bashRan = 0;
const deps: Omit<WebDeps, "port"> = {
  space: "tailnetcheck",
  convo: { entries: () => [{ from: "dev", text: "hi", ts: 100, dir: "in" as const }] },
  status: async () => ({ rows: [{ name: "dev", live: true }], errors: [] }),
  trace: () => [],
  dm: async (to, text, opts) => {
    sent.push({ to, text, byName: opts?.byName });
    return { name: to };
  },
  post: async () => {},
  bash: async (_agent, command) => {
    bashRan++;
    return { command, cwd: "/", output: "ok", code: 0, timedOut: false };
  },
  channels: () => ["general"],
  channelMembers: () => ({ general: ["dev"] }),
  clientRoot: findClientRoot(),
};

// 1. No option: the tailnet Host is refused.
{
  const port = await freePort();
  const srv = await startWebServer({ ...deps, port });
  const r = await http(port, "GET", "/api/status", { Host: HOST, Origin: `https://${HOST}`, "Tailscale-User-Login": LOGIN });
  assert(r.status === 403 && /loopback only/.test(r.body), "no option: a tailnet Host is 403 'loopback only'");
  assert((await wsStatus(port, { Host: HOST, Origin: `https://${HOST}`, "Tailscale-User-Login": LOGIN })).includes("403"), "no option: /ws refuses the tailnet Host");
  assert((await http(port, "GET", "/api/status", { Host: `127.0.0.1:${port}` })).status === 200, "no option: loopback works as before");
  await srv.close();
}

// 2. Option set.
const port = await freePort();
const srv = await startWebServer({ ...deps, port, tailnet: TAILNET });
const L = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` };
const T = { Host: HOST, Origin: `https://${HOST}`, "Tailscale-User-Login": LOGIN };
const json = { "content-type": "application/json" };

assert((await http(port, "GET", "/api/status", T)).status === 200, "tailnet: right Host + right login → /api/status 200");
assert((await http(port, "GET", "/api/inbox?sent=1", T)).status === 200, "tailnet: /api/inbox 200");
{
  const { "Tailscale-User-Login": _, ...noLogin } = T;
  const r = await http(port, "GET", "/api/status", noLogin);
  assert(r.status === 403 && /Tailscale-User-Login/.test(r.body), "tailnet: missing login → 403 naming the header");
}
assert((await http(port, "GET", "/api/status", { ...T, "Tailscale-User-Login": "intruder@example.com" })).status === 403, "tailnet: wrong login → 403");
assert((await http(port, "GET", "/api/status", { ...T, Host: "other.example-tailnet.ts.net" })).status === 403, "tailnet: wrong Host → 403");
assert((await http(port, "GET", "/api/status", { ...T, Origin: "https://evil.example" })).status === 403, "tailnet: foreign Origin → 403");
assert((await http(port, "GET", "/api/status", { Host: `127.0.0.1:${port}`, "Tailscale-User-Login": LOGIN, "X-Forwarded-For": "100.64.0.9" })).status === 403, "a proxied request with a loopback Host → 403");

assert((await wsStatus(port, T)).includes("101"), "tailnet: /ws upgrades with the right Host, Origin and login");
assert((await wsStatus(port, { ...T, Origin: "https://evil.example" })).includes("403"), "tailnet: /ws refuses a foreign Origin");
assert((await wsStatus(port, { ...T, Origin: `http://${HOST}` })).includes("403"), "tailnet: /ws refuses the http:// origin");
{
  const { "Tailscale-User-Login": _, ...noLogin } = T;
  assert((await wsStatus(port, noLogin)).includes("403"), "tailnet: /ws refuses a missing login");
}
assert((await wsStatus(port, L)).includes("101"), "loopback: /ws still upgrades");

{
  const before = bashRan;
  const r = await http(port, "POST", "/api/bash", { ...T, ...json }, JSON.stringify({ agent: "dev", command: "echo hi" }));
  assert(r.status === 403 && /!cmd/.test(r.body) && bashRan === before, "tailnet: /api/bash → 403 with the !cmd reason, nothing run");
  const l = await http(port, "POST", "/api/bash", { ...L, ...json }, JSON.stringify({ agent: "dev", command: "echo hi" }));
  assert(l.status === 200 && bashRan === before + 1, "loopback: /api/bash still runs");
}
for (const [method, path, body] of [
  ["POST", "/api/invite", { channel: "x", names: ["dev"] }],
  ["GET", "/api/village", undefined],
  ["POST", "/api/channel/general", { text: "hi" }],
  ["GET", "/api/trace/dev", undefined],
  ["GET", "/api/office", undefined],
  ["GET", "/api/companies", undefined],
] as const) {
  const r = await http(port, method, path, { ...T, ...json }, body ? JSON.stringify(body) : undefined);
  assert(r.status === 403 && /not available over the tailnet/.test(r.body), `tailnet: ${method} ${path} → 403`);
  const l = await http(port, method, path, { ...L, ...json }, body ? JSON.stringify(body) : undefined);
  assert(l.status !== 403, `loopback: ${method} ${path} is not refused (${l.status})`);
}

{
  // Tailnet side only: on loopback /api/tasks would call the machine's real `bd`.
  const r = await http(port, "POST", "/api/tasks", { ...T, ...json }, JSON.stringify({ title: "x" }));
  assert(r.status === 403, "tailnet: POST /api/tasks → 403");
}
{
  sent.length = 0;
  const r = await http(port, "POST", "/api/dm", { ...T, ...json }, JSON.stringify({ to: "dev", text: "from the phone" }));
  assert(r.status === 200 && sent[0]?.byName === true, "tailnet: /api/dm sends BY NAME (a folder path can't spawn an agent)");
  await http(port, "POST", "/api/dm", { ...L, ...json }, JSON.stringify({ to: "dev", text: "from the desk" }));
  assert(sent[1]?.byName === undefined, "loopback: /api/dm resolves targets as before");
}
{
  const png = Buffer.from("89504e470d0a1a0a", "hex");
  const up = await http(port, "POST", "/api/upload", { ...T, "content-type": "image/png" }, png);
  const path = (JSON.parse(up.body) as { path?: string }).path ?? "";
  assert(up.status === 200 && path.endsWith(".png"), "tailnet: /api/upload accepts a photo");
  assert((await http(port, "GET", `/api/file?path=${encodeURIComponent(path)}`, T)).status === 200, "tailnet: /api/file serves the upload");
  assert((await http(port, "GET", `/api/file?path=${encodeURIComponent("/etc/hosts")}`, T)).status === 403, "tailnet: /api/file still refuses a path not in the conversation");
}

{
  const st = JSON.parse((await http(port, "GET", "/api/status", T)).body) as Record<string, unknown>;
  assert(!("channels" in st) && !("channelMembers" in st), "tailnet: /api/status carries no channel list or members");
  const ls = JSON.parse((await http(port, "GET", "/api/status", L)).body) as Record<string, unknown>;
  assert("channels" in ls && "channelMembers" in ls, "loopback: /api/status still carries the channels");
  const push = (): void => {
    srv.broadcast({ type: "status", rows: [] });
    srv.broadcast({ type: "message", entry: { from: "you", channel: "general", text: "chan", ts: 50 } });
    srv.broadcast({ type: "message", entry: { from: "dev", text: "dm", ts: 51, dir: "in" } });
  };
  const [tf, lf] = await Promise.all([wsFrames(port, T, 400, push), wsFrames(port, L, 400)]);
  const kinds = (fs: unknown[]): string => fs.map((f) => { const x = f as { type: string; entry?: { channel?: string }; channels?: unknown }; return x.type === "status" ? ("channels" in x ? "status+ch" : "status") : x.entry?.channel ? "chan" : "dm"; }).join(",");
  assert(kinds(tf) === "status,dm", `tailnet /ws: no channel post, status without channels (got ${kinds(tf)})`);
  assert(kinds(lf) === "status+ch,chan,dm", `loopback /ws: everything as before (got ${kinds(lf)})`);
}
assert((await http(port, "GET", "/api/status", { ...T, Origin: `http://127.0.0.1:${port}` })).status === 403, "tailnet: a loopback Origin on the tailnet Host → 403");
{
  const root = await http(port, "GET", "/", T);
  assert(root.status === 302 && root.headers.location === "/m", "tailnet: / redirects to /m");
  const loopRoot = await http(port, "GET", "/", L);
  assert(loopRoot.status === 200 && /<title>paw<\/title>/.test(loopRoot.body) && !/m\.js/.test(loopRoot.body), "loopback: / is still the desktop app");
  for (const p of ["/m", "/m/"]) {
    const r = await http(port, "GET", p, T);
    assert(r.status === 200 && /src="\/m\.js"/.test(r.body) && /viewport-fit=cover/.test(r.body), `tailnet: ${p} serves the phone chat`);
  }
  const m = await http(port, "GET", "/manifest.webmanifest", T);
  const man = JSON.parse(m.body) as { start_url?: string; display?: string; name?: string };
  assert(m.status === 200 && String(m.headers["content-type"]).startsWith("application/manifest+json"), "manifest served as application/manifest+json");
  assert(man.start_url === "/m" && man.display === "standalone" && man.name === "paw", "manifest: start_url /m, standalone, name paw");
  assert((man as { id?: string }).id === "/m", "manifest: id /m (a reinstall keeps its identity)");
  const icon = await http(port, "GET", "/apple-touch-icon.png", T);
  assert(icon.status === 200 && icon.headers["content-type"] === "image/png", "apple-touch-icon.png served");
  assert((await http(port, "GET", "/m.js", T)).status === 200 && (await http(port, "GET", "/m-model.js", T)).status === 200, "the phone modules are served");
}
await srv.close();

/* ── the phone model ──────────────────────────────────────────────────────────────────────────── */

const M = (await import("../web/app/m-model.js")) as typeof import("../web/app/m-model.js");
assert(M.statusOf(undefined) === "asleep" && M.statusOf({ live: false }) === "asleep", "status: not live → asleep");
assert(M.statusOf({ live: true, busy: true }) === "busy" && M.statusOf({ live: true, mesh: "working" }) === "busy", "status: a turn in flight → busy");
assert(M.statusOf({ live: true, mesh: "idle" }) === "online", "status: live and idle → online");
{
  const msgs = [
    { from: "you", to: "a", dir: "out" as const, text: "hello", ts: 10 },
    { from: "a", dir: "in" as const, text: "**hi** back", ts: 20 },
    { from: "b", dir: "in" as const, text: "x\n📷 [Image #1] /tmp/p.png", ts: 30 },
    { from: "you", channel: "general", text: "chan", ts: 40 },
  ];
  const t = M.threads([{ name: "a", live: true, emoji: "🦊" }, { name: "c", live: false }], msgs, 15, new Set());
  assert(t.map((x) => x.name).join(",") === "b,a,c", "threads: newest conversation first, never-talked-to last; channels excluded");
  assert(t[1].last?.text === "hi back" && t[1].unread === 1 && t[1].emoji === "🦊" && t[1].status === "online", "threads: preview strips markdown; unread counts past the cursor");
  assert(t[0].last?.text === "x", "threads: an attachment line is not in the preview");
  assert(M.preview("📷 [Image #1] /tmp/p.png") === "📷 Photo", "preview: photo-only reads as '📷 Photo'");
  assert(M.chatWith(msgs, "a").length === 2, "chatWith: both directions of one conversation");
  assert(M.composeWithImages("", ["/x/a.jpg"]) === "[Image #1]\n📷 [Image #1] /x/a.jpg", "a photo-only send uses paw's 📷 [Image #N] <path> convention");
  assert(M.composeWithImages("look", ["/x/a.jpg", "/x/b.png"]) === "look\n📷 [Image #1] /x/a.jpg\n📷 [Image #2] /x/b.png", "text + photos keep the text first");
  const { body, images } = M.peelAttachments("see\n📷 [Image #1] /x/a.jpg\n📎 [File #1] /x/a.pdf");
  assert(images.join() === "/x/a.jpg" && body.includes("📎"), "peel: images lifted, other attachments stay text");
  const day = new Date(2026, 0, 5, 9, 0).getTime();
  const g = M.groupStarts([{ ts: day }, { ts: day + 60_000 }, { ts: day + 20 * 60_000 }, { ts: day + 86_400_000 }]);
  assert([...g].join() === "0,2,3", "groupStarts: a new stamp after a 10-minute gap or a new day");
  assert(M.mergeEntry([{ from: "a", text: "x", ts: 1, dir: "in" }], { from: "a", text: "x", ts: 1, dir: "in" }).length === 1, "mergeEntry: a live echo of a fetched message is not doubled");
  assert(M.mergeEntry([], { from: "a", channel: "g", text: "x", ts: 1 } as never).length === 0, "mergeEntry: channel frames stay out of the phone chat");
  assert(M.preview("<b>raw</b> a > b") === "<b>raw</b> a > b", "preview: angle brackets inside text survive");
  assert(M.preview("> quoted\n>> deeper") === "quoted deeper", "preview: blockquote markers at line start are dropped");
  const run = M.runPositions([
    { dir: "out", ts: day }, { dir: "in", ts: day + 1000 }, { dir: "in", ts: day + 2000 }, { dir: "in", ts: day + 20 * 60_000 }, { dir: "out", ts: day + 20 * 60_000 + 1 },
  ]);
  assert(run.map((r) => (r.last ? "L" : "-")).join("") === "L-LLL", `runPositions: the tail goes on the last of each same-direction run, and a new stamp group ends a run (${run.map((r) => (r.last ? "L" : "-")).join("")})`);
  assert(run.map((r) => (r.turn ? "T" : "-")).join("") === "-T--T", "runPositions: a wider gap where the speaker changes, not after a stamp");
  assert(M.plainError('paw: agent "dev" is not registered (byName)') === "dev isn't on this space", "plainError: an unknown agent in words");
  assert(M.plainError("Load failed") === "No connection" && M.plainError("/api/dm: timed out") === "No connection", "plainError: network failures and timeouts read 'No connection'");
  assert(M.plainError("paw: /api/x is not available over the tailnet — …") === "Not allowed from this device", "plainError: a tailnet refusal");
  assert(M.plainError("paw: something else") === "something else", "plainError: anything else keeps its text, minus the paw: prefix");
  assert(!/^0\d/.test(M.stampLabel(new Date(2026, 0, 5, 8, 27).getTime(), new Date(2026, 0, 5, 9, 0).getTime())), "stampLabel: no zero-padded hour (8:27, not 08:27)");
}
{
  const { isEchoed, priorEcho, survivingPending } = await import("../web/app/pending.js");
  const old = { dir: "out", to: "a", text: "ok", ts: 10 };
  const after = priorEcho("a", "ok", [old, { dir: "out", to: "b", text: "ok", ts: 20 }]);
  assert(after === 10, "priorEcho: the newest identical send to the same agent");
  const p = { to: "a", text: "ok", state: "sending", after };
  assert(!isEchoed(p, [old], []) && survivingPending([p], [old], []).length === 1, "pending: resending 'ok' is not retired by the EARLIER 'ok'");
  assert(isEchoed(p, [old, { ...old, ts: 11 }], []), "pending: the new echo retires it");
  assert(isEchoed({ to: "a", text: "ok", state: "sending" }, [old], []), "pending: without `after` the desktop rule is unchanged");
}
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/app/m.js", import.meta.url), "utf8");
  const onopen = src.slice(src.indexOf("ws.onopen"), src.indexOf("ws.onmessage"));
  assert(/refetch\(\)/.test(onopen), "m.js: every /ws open re-reads the inbox (the tail does not replay a gap)");
  assert(!/decodeURIComponent\(m\[1\]\)/.test(src) && /function safeDecode/.test(src), "m.js: a malformed #/c/ hash cannot throw at startup");
  assert(/if \(!state\.pending\.includes\(p\)\) state\.pending\.push\(p\)/.test(src), "m.js: a failed send comes back even if its row was retired");
  assert(/type: "ping"/.test(src) && /f\.type === "pong"/.test(src) && /setTimeout\(reconnect, PONG_MS\)/.test(src), "m.js: a ping every 25s, reconnect when no pong (a zombie socket after iOS resume)");
  assert(/away > RESUME_RECONNECT_MS\) return reconnect\(\)/.test(src), "m.js: a long background drops the old socket on resume");
  assert(/type: "presence"/.test(src), "m.js: reports the open chat for push suppression");
  assert(/AbortSignal\.timeout/.test(src), "m.js: requests time out instead of hanging on 'Sending…'");
  assert(!/\balert\(/.test(src), "m.js: no blocking alert()");
  assert(/requestPermission/.test(src.slice(src.indexOf("async function enablePush"), src.indexOf("function syncBadge"))) && !/requestPermission/.test(src.slice(0, src.indexOf("async function enablePush"))), "m.js: the permission prompt runs only from the tap handler");
  const sw = readFileSync(new URL("../web/app/sw.js", import.meta.url), "utf8");
  assert(/showNotification/.test(sw) && /notificationclick/.test(sw) && /setAppBadge/.test(sw), "sw.js: shows every push, opens the chat on tap, sets the badge");
  assert(!/\/api\//.test(sw.slice(sw.indexOf("SHELL_PATHS"), sw.indexOf("self.addEventListener"))), "sw.js: never caches an API route");
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall tailnet checks passed");
