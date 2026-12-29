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
 *  7. `paw web phone` (src/web-phone.ts): the per-space file turns the gate on, flags win over it, a bad
 *     mode or a malformed file is refused, `off` removes it, status masks the login, the launchd job's
 *     args stay flag-free.
 *
 * Run: pnpm check:web-tailnet
 */
import { connect, createServer } from "node:net";
import { request } from "node:http";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedHost, allowedOrigin, findClientRoot, forTailnet, gate, parseArgs, startWebServer, tailnetRefusal, type WebDeps } from "../src/web.ts";
import { maskLogin, readWebPhone, resolveTailnet, tailnetFromStatus, webPhone, webPhonePath, writeWebPhone } from "../src/web-phone.ts";
import { webJob } from "../src/commands/launchd.ts";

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
for (const p of ["/api/status", "/api/inbox", "/api/dm", "/api/read", "/api/upload", "/api/file", "/api/push/key", "/api/push/subscribe", "/api/push/unsubscribe", "/api/beads", "/api/beads/beads-55ibv.2", "/m", "/", "/m.js", "/sw.js"]) assert(tailnetRefusal(p) === undefined, `${p} is reachable from the phone`);
for (const p of ["/api/invite", "/api/tasks", "/api/companies", "/api/company/x", "/api/trace/a", "/api/office", "/api/search", "/api/dialog/a", "/api/prs", "/api/pr/a", "/api/pr-info", "/api/channel/x", "/api/village", "/api/channel-unread", "/api/new-route", "/api/push/other", "/api/pushx", "/api/beadsx", "/api/beads/", "/api/beads/a/b", "/api/tasks/x"]) {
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
    // node sends no length for a DELETE body: the server then reads the body as a second, broken request.
    const length = body === undefined ? {} : { "content-length": String(Buffer.byteLength(body)) };
    const r = request({ host: "127.0.0.1", port, method, path, headers: { ...length, ...headers } }, (res) => {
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

{
  const before = sent.length;
  const send = (body: object) => http(port, "POST", "/api/dm", { ...T, ...json }, JSON.stringify(body));
  const twice = await Promise.all([send({ to: "dev", text: "once", id: "a-1" }), send({ to: "dev", text: "once", id: "a-1" })]);
  const later = await send({ to: "dev", text: "once", id: "a-1" });
  assert([...twice, later].every((r) => r.status === 200) && sent.length === before + 1, "dm: one send id is one message, retried while running or after it landed");
  await send({ to: "dev", text: "once", id: "a-2" });
  await send({ to: "dev", text: "once" });
  assert(sent.length === before + 3, "dm: another id, or none, is another message");
  assert((await send({ to: "dev", text: "x", id: "no spaces" })).status === 400 && sent.length === before + 3, "dm: a malformed id is 400, nothing sent");
  sent.length = before;
}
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
  // The beads feed over the tailnet: GET only, through a stub `bd` that logs every argv it is given.
  const bdBin = mkdtempSync(join(tmpdir(), "paw-web-tailnet-bd-"));
  const argvLog = join(bdBin, "argv.log");
  const failFlag = join(bdBin, "fail");
  const now = new Date().toISOString();
  const list = JSON.stringify([
    { id: "beads-ask1", title: "Approve: 3 runs", status: "open", priority: 2, issue_type: "task", assignee: "aleks", created_by: "qa", created_at: now, updated_at: now, comment_count: 1 },
    { id: "beads-work", title: "Build it", status: "in_progress", priority: 2, issue_type: "task", assignee: "ux", created_by: "ux", created_at: now, updated_at: now, dependency_count: 1, dependencies: [{ issue_id: "beads-work", depends_on_id: "beads-ask1", type: "related" }] },
  ]);
  const exportLine = JSON.stringify({ id: "beads-ask1", comments: [{ author: "qa", text: "please", created_at: now }] });
  const show = JSON.stringify([{ id: "beads-ask1", title: "Approve: 3 runs", status: "open", priority: 2, issue_type: "task", assignee: "aleks", created_by: "qa", created_at: now, updated_at: now, description: "d" }]);
  const comments = JSON.stringify([{ author: "qa", text: "please", created_at: now }]);
  writeFileSync(join(bdBin, "list.json"), list);
  writeFileSync(join(bdBin, "export.jsonl"), exportLine + "\n");
  writeFileSync(join(bdBin, "show.json"), show);
  writeFileSync(join(bdBin, "comments.json"), comments);
  writeFileSync(
    join(bdBin, "bd"),
    `#!/bin/sh\nd="$(dirname "$0")"\necho "$*" >> "$d/argv.log"\nif [ -e "$d/fail" ]; then echo "database is locked (dolt)" >&2; exit 1; fi\ncase "$*" in *closed-after*) if [ -e "$d/failclosed" ]; then echo "database is locked (dolt)" >&2; exit 1; fi; if [ -e "$d/oldbd" ]; then echo "Error: unknown flag: --closed-after" >&2; exit 1; fi;; esac\ncase "$1" in\n  list) case "$*" in *closed*) echo '[]';; *) cat "$d/list.json";; esac;;\n  export) cat "$d/export.jsonl";;\n  show) cat "$d/show.json";;\n  comments) cat "$d/comments.json";;\n  *) echo "stub bd: unexpected $1" >&2; exit 2;;\nesac\n`,
    { mode: 0o755 },
  );
  writeFileSync(failFlag, "");
  const realPath = process.env.PATH;
  const realBeads = process.env.PAW_BEADS_DIR;
  const realOperator = process.env.PAW_OPERATOR;
  process.env.PATH = `${bdBin}:${realPath}`;
  process.env.PAW_BEADS_DIR = bdBin;
  process.env.PAW_OPERATOR = "aleks";
  try {
    const failed = await http(port, "GET", "/api/beads", T);
    const fb = JSON.parse(failed.body) as { error?: string; needsYou?: unknown };
    assert(failed.status >= 500 && /locked/.test(fb.error ?? "") && fb.needsYou === undefined, `tailnet: bd exits 1 → ${failed.status} with bd's words, never an empty feed`);
    const failedCard = await http(port, "GET", "/api/beads/beads-ask1", T);
    assert(failedCard.status >= 500 && /locked/.test(failedCard.body), `tailnet: bd failing on the card → ${failedCard.status} with an error`);
    rmSync(failFlag);
    // Only the CLOSED read failing (a dolt lock mid-feed) is still a failure — never a 200 with an empty Done.
    writeFileSync(join(bdBin, "failclosed"), "");
    const lockedClosed = await http(port, "GET", "/api/beads", T);
    assert(lockedClosed.status >= 500 && /locked/.test(lockedClosed.body) && !/doneTotal/.test(lockedClosed.body), `tailnet: the closed-beads read failing → ${lockedClosed.status} with bd's words, not "Done today 0"`);
    rmSync(join(bdBin, "failclosed"));
    // …while a bd too old for --closed-after is the one case where "no closed list" is the honest answer.
    writeFileSync(join(bdBin, "oldbd"), "");
    const old = await http(port, "GET", "/api/beads", T);
    assert(old.status === 200 && (JSON.parse(old.body) as { doneTotal?: number }).doneTotal === 0, `tailnet: a bd without --closed-after → 200, Done empty (${old.status})`);
    rmSync(join(bdBin, "oldbd"));

    const r = await http(port, "GET", "/api/beads", T);
    const feed = JSON.parse(r.body) as { needsYou?: Array<{ id: string; verb?: string; latest?: { text: string } }>; active?: Array<{ id: string }>; workspace?: string };
    assert(r.status === 200 && feed.needsYou?.[0]?.id === "beads-ask1" && feed.needsYou[0].verb === "Approve" && feed.needsYou[0].latest?.text === "please", "tailnet: GET /api/beads → 200, the ask with its verb and newest comment");
    assert(feed.active?.[0]?.id === "beads-work" && feed.workspace === bdBin, "tailnet: active work + the workspace ride along");
    const c = await http(port, "GET", "/api/beads/beads-ask1", T);
    const card = JSON.parse(c.body) as { id?: string; comments?: unknown[] };
    assert(c.status === 200 && card.id === "beads-ask1" && card.comments?.length === 1, "tailnet: GET /api/beads/<id> → 200, the bead + its comments");
    for (const bad of ["--help", "a%2Fb", "x/y"]) {
      const b = await http(port, "GET", `/api/beads/${bad}`, T);
      assert(b.status === 400 || b.status === 403, `tailnet: /api/beads/${bad} is refused (${b.status}) — never handed to bd`);
    }
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) {
      for (const p of ["/api/beads", "/api/beads/beads-ask1"]) {
        const w = await http(port, method, p, { ...T, ...json }, JSON.stringify({ op: "close", id: "beads-ask1", title: "x", text: "y" }));
        assert(w.status === 403 || w.status === 405, `tailnet: ${method} ${p} → ${w.status} (read-only)`);
      }
    }
    assert((await http(port, "GET", "/api/tasks", T)).status === 403, "tailnet: GET /api/tasks stays loopback-only");
    assert((await http(port, "POST", "/api/tasks", { ...T, ...json }, JSON.stringify({ op: "close", id: "beads-ask1" }))).status === 403, "tailnet: POST /api/tasks stays loopback-only");
    const argv = readFileSync(argvLog, "utf8").trim().split("\n");
    assert(argv.filter((a) => a.startsWith("show ")).every((a) => a.startsWith("show beads-ask1 ")), `the feed runs no per-bead bd show (only the card does): ${argv.filter((a) => a.startsWith("show ")).join(" | ")}`);
    const writes = argv.filter((a) => /^(create|update|close|comment|delete|reopen|dep|label|edit)\b/.test(a));
    assert(argv.length > 0 && writes.length === 0, `the stub bd saw only reads (${[...new Set(argv.map((a) => a.split(" ")[0]))].join(", ")})${writes.length ? ` — WRITES: ${writes.join(" | ")}` : ""}`);
  } finally {
    process.env.PATH = realPath;
    if (realBeads === undefined) delete process.env.PAW_BEADS_DIR;
    else process.env.PAW_BEADS_DIR = realBeads;
    if (realOperator === undefined) delete process.env.PAW_OPERATOR;
    else process.env.PAW_OPERATOR = realOperator;
  }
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
const MD = (await import("../web/app/md.js")) as { md: (text: string) => string };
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
  const fenced = (n: number, payload: string) => `--- [Pasted text #${n}] (${payload.split("\n").length} lines) ---\n${payload}\n--- end [Pasted text #${n}] ---`;
  assert(M.inlinePastes(`[Pasted text #1]\n${fenced(1, "a\nb")}`).trim() === "```\na\nb\n```", "inlinePastes: a paste-only message reads as its content in a code block, no wire fences");
  assert(M.inlinePastes(`see [Pasted text #1] then [Pasted text #2]\n\n${fenced(1, "x ```y```")}\n\n${fenced(2, "z")}`).trim() === "see \n````\nx ```y```\n````\n then \n```\nz\n```", "inlinePastes: each paste lands at its own placeholder; a longer fence wraps inner backticks");
  assert(M.inlinePastes("plain $& [Pasted text #9] text") === "plain $& [Pasted text #9] text", "inlinePastes: text with no fence (or a placeholder with no payload) is untouched");
  assert(M.preview(`[Pasted text #1]\n${fenced(1, "yes create\nthe peer")}`) === "yes create the peer", "preview: a paste shows its content, not [code] or the fences");
  assert(!M.peelAttachments(`hi [Pasted text #1]\n${fenced(1, "q")}`).body.includes("--- end"), "peelAttachments: the bubble body carries no paste fences");
  const readme = M.peelAttachments(`[Pasted text #1]\n${fenced(1, "```js\n**x** [h](https://e)\n```")}`);
  assert(MD.md(readme.body) === "<pre><code>```js\n**x** [h](https://e)\n```</code></pre>", "md: a pasted code fence stays inside the paste's longer fence (CommonMark close rule)");
  assert(!MD.md(readme.body).includes("<a ") && !MD.md(readme.body).includes("<strong>"), "md: nothing in a paste renders as markdown");
  const many = M.inlinePastes(`[Pasted text #1]\n${fenced(1, "` ".repeat(200_000))}`);
  assert(many.includes("``\n") && many.length > 400_000, "inlinePastes: 200k backtick runs (no argument-spread blow-up)");
  const nested = M.inlinePastes(`[Pasted text #1] [Pasted text #2]\n\n${fenced(1, "see [Pasted text #2] here")}\n\n${fenced(2, "P2")}`);
  assert(nested.includes("see [Pasted text #2] here") && nested.indexOf("P2") > nested.indexOf("here"), "inlinePastes: a placeholder inside a payload stays text; the typed one gets the paste");
  const img = M.peelAttachments(`[Pasted text #1]\n${fenced(1, "log:\n📷 [Image #1] /x/a.png")}`);
  assert(img.images.length === 0 && img.body.includes("/x/a.png"), "peelAttachments: an image line inside a paste is pasted text, not an attachment");
  const shown = M.peelAttachments(`see [Image #1]\n📷 [Image #1] /x/a.png\n[Pasted text #1]\n${fenced(1, "📷 [Image #1] /etc/p.png")}`, { dropImagePlaceholders: true });
  assert(!shown.body.startsWith("see [Image") && shown.body.includes("📷 [Image #1] /etc/p.png") && shown.images.length === 1, "peelAttachments: the phone drops [Image #N] markers from the typed text, never from inside a paste");
  const t0 = Date.now();
  M.preview("\n".repeat(40_000) + "x");
  M.peelAttachments("\n".repeat(40_000) + "x");
  assert(Date.now() - t0 < 200, `peelAttachments/preview: 40k blank lines stay linear (${Date.now() - t0} ms)`);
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
  const failed = { ...p, state: "failed" };
  assert(survivingPending([failed], [old], []).length === 1, "pending: a failed resend is not retired by the earlier 'ok'");
  assert(survivingPending([failed], [old, { ...old, ts: 11 }], []).length === 0, "pending: a failed send whose own echo arrived did land — no red copy beside it");
  const first = { to: "a", text: "it's a no", state: "failed", after: priorEcho("a", "it's a no", [old]) };
  assert(survivingPending([first], [{ ...old, text: "it's a no" }], []).length === 0, "pending: the same for a text never sent before (after: undefined)");
  assert(M.sendError("/api/dm: timed out").startsWith("No answer yet") && M.sendError("paw: nope") === "Not delivered — nope.", "sendError: a timeout never claims 'not delivered'");
}
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../web/app/m.js", import.meta.url), "utf8");
  const onopen = src.slice(src.indexOf("ws.onopen"), src.indexOf("ws.onmessage"));
  assert(/refetch\(\)/.test(onopen), "m.js: every /ws open re-reads the inbox (the tail does not replay a gap)");
  const shell = readFileSync(new URL("../web/app/m.html", import.meta.url), "utf8");
  assert(/<meta name="viewport" content="[^"]*maximum-scale=1, user-scalable=no/.test(shell) && /touch-action:\s*pan-x pan-y/.test(shell), "m.html: the phone chat does not zoom (viewport + no double-tap)");
  assert(/"gesturestart"[\s\S]{0,120}preventDefault/.test(src), "m.js: pinch zoom is blocked (iOS ignores user-scalable=no)");
  assert(/textarea \{[^}]*font: (1[6-9]|[2-9]\d)px/.test(shell), "m.html: the composer text is 16px+, so focusing it does not zoom");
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

/* ── the per-space phone setting (paw web phone) ──────────────────────────────────────────────── */
{
  const S = `phone-${process.pid}`;
  const quiet = <T>(f: () => T): T => {
    const log = console.log;
    console.log = () => {};
    try {
      return f();
    } finally {
      console.log = log;
    }
  };
  const phone = (argv: string[]) => quiet(() => webPhone(argv, { space: () => S, port: 7788, isKnownSpace: (s) => s === S }));
  const spaceDirOf = (s: string) => join(process.env.PAW_HOME!, "spaces", s);
  const errorOf = (f: () => unknown): string => {
    try {
      f();
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };

  // A stub `tailscale` that WOULD autodetect fine: a flag with no value must fail before it is ever asked.
  const stubBin = mkdtempSync(join(tmpdir(), "paw-web-tailnet-stub-"));
  writeFileSync(join(stubBin, "tailscale"), `#!/bin/sh\necho '${JSON.stringify({ BackendState: "Running", Self: { DNSName: `${HOST}.`, UserID: 1 }, User: { "1": { LoginName: LOGIN } } })}'\n`, { mode: 0o755 });
  const realPath = process.env.PATH;
  process.env.PATH = `${stubBin}:${realPath}`;
  try {
    assert(/--host needs a value/.test(errorOf(() => phone(["on", "--host"]))) && !existsSync(webPhonePath(S)), "`on --host` with no value fails loud, no tailscale fallback, nothing written");
    assert(/--host needs a value/.test(errorOf(() => phone(["on", "--host", "--login", LOGIN]))) && !existsSync(webPhonePath(S)), "`on --host --login l` does not take --login as the host");
    assert(/--login needs a value/.test(errorOf(() => phone(["on", "--login"]))) && !existsSync(webPhonePath(S)), "`on --login` with no value fails loud");
    assert(/--space needs a value/.test(errorOf(() => phone(["on", "--host", HOST, "--login", LOGIN, "--space"]))) && !existsSync(webPhonePath(S)), "`--space` with no value fails loud, not the default space");
    assert(/--space needs a value/.test(errorOf(() => phone(["--space", "--port", "1"]))), "`--space --port` does not take --port as the space");
  } finally {
    process.env.PATH = realPath;
  }
  assert(/unknown space "typo"/.test(errorOf(() => phone(["--space", "typo"]))) && !existsSync(spaceDirOf("typo")), "`paw web phone --space typo` fails loud and creates no spaces/typo/");
  assert(throws(() => phone(["on", "--host", HOST, "--login", LOGIN, "--space", "typo"])) && !existsSync(spaceDirOf("typo")), "`on` for an unknown space writes nothing");
  assert(readWebPhone("never-made") === undefined && !existsSync(spaceDirOf("never-made")), "reading a space's setting does not create its dir");

  assert(resolveTailnet(undefined, S).source === "none" && resolveTailnet(undefined, S).tailnet === undefined, "no flags, no file → loopback only, as before");
  const off = phone([]);
  assert(off.length === 1 && /phone path off/.test(off[0]!), "`paw web phone` with no file says off");

  const on = phone(["on", "--host", "Mini.Example-Tailnet.TS.net", "--login", LOGIN]);
  assert((statSync(webPhonePath(S)).mode & 0o777) === 0o600, "`on` writes web-phone.json 0600");
  assert(on.some((l) => l === "expose it (once): tailscale serve --bg --https=443 http://127.0.0.1:7788"), "`on` names the exact tailscale serve command for the port");
  assert(!on.join("\n").includes(LOGIN) && on.join("\n").includes(maskLogin(LOGIN)), "`on` output masks the login");
  assert(maskLogin(LOGIN) === "o***@e***" && maskLogin("someone") === "s***", "maskLogin keeps one letter of each half");
  {
    const r = resolveTailnet(undefined, S);
    assert(r.source === "file" && r.tailnet?.host === HOST && r.tailnet.login === LOGIN, "file read → the tailnet setting (host lowercased)");
    assert(gate({ host: HOST, "tailscale-user-login": LOGIN }, P, r.tailnet).ok && !gate({ host: HOST, "tailscale-user-login": "x@y.example" }, P, r.tailnet).ok, "file read → the tailnet gate is active for exactly that login");
  }
  const status = phone([]);
  assert(status.length === 1 && /phone path ON/.test(status[0]!) && !status[0]!.includes(LOGIN) && status[0]!.includes("o***@e***"), "status shows ON with the login masked");
  {
    const flags = parseArgs(["--tailnet-host", "other.example-tailnet.ts.net", "--tailnet-login", "other@example.com"]).tailnet;
    const r = resolveTailnet(flags, S);
    assert(r.source === "flags" && r.overridden && r.tailnet?.host === "other.example-tailnet.ts.net", "flags win over the file, and say they override it");
  }
  chmodSync(webPhonePath(S), 0o644);
  assert(throws(() => readWebPhone(S)) && throws(() => resolveTailnet(undefined, S)), "a 0644 web-phone.json is refused, not read or skipped");
  assert(!throws(() => resolveTailnet({ host: HOST, login: LOGIN }, S)), "flags still start with a bad file beside them (the file is not read)");
  {
    writeFileSync(webPhonePath(S), `{"host": "${HOST}", "login": "${LOGIN}" oops}`, { mode: 0o600 });
    chmodSync(webPhonePath(S), 0o600);
    const msg = errorOf(() => readWebPhone(S));
    assert(/not valid JSON/.test(msg) && !msg.includes("operator") && !msg.includes(LOGIN), "the not-JSON error never quotes the file (no login in logs)");
  }
  {
    const target = join(spaceDirOf(S), "elsewhere.json");
    writeFileSync(target, JSON.stringify({ host: HOST, login: LOGIN }), { mode: 0o600 });
    chmodSync(target, 0o600);
    phone(["off"]);
    symlinkSync(target, webPhonePath(S));
    assert(/symlink/.test(errorOf(() => readWebPhone(S))), "a symlinked web-phone.json is refused, not followed");
  }
  for (const [what, body] of [
    ["not JSON", "{host:"],
    ["no login", JSON.stringify({ host: HOST })],
    ["a URL as host", JSON.stringify({ host: `https://${HOST}`, login: LOGIN })],
    ["a list of logins", JSON.stringify({ host: HOST, login: "a@x.com, b@x.com" })],
    ["null", "null"],
  ] as const) {
    writeFileSync(webPhonePath(S), body, { mode: 0o600 });
    chmodSync(webPhonePath(S), 0o600);
    assert(throws(() => readWebPhone(S)), `a malformed web-phone.json (${what}) is refused`);
  }
  assert(phone(["off"])[0]!.includes("OFF") && !existsSync(webPhonePath(S)), "`off` removes the file (a broken one too)");
  assert(/already off/.test(phone(["off"])[0]!) && resolveTailnet(undefined, S).source === "none", "`off` again is a no-op; back to loopback only");
  assert(throws(() => phone(["off", "--host", HOST])), "--host/--login only go with `on`");
  assert(throws(() => phone(["on", "off"])) && throws(() => phone(["sideways"])), "one mode; unknown words fail loud");
  assert(throws(() => phone(["on", "--host", "https://x.example.ts.net", "--login", LOGIN])) && !existsSync(webPhonePath(S)), "`on` with a bad host writes nothing");
  writeWebPhone(S, { host: HOST, login: LOGIN });
  assert(readWebPhone(S)?.login === LOGIN, "writeWebPhone → readWebPhone round-trips");
  {
    const tmp = `${webPhonePath(S)}.${process.pid}.tmp`;
    writeFileSync(tmp, "stale", { mode: 0o644 });
    chmodSync(tmp, 0o644);
    writeWebPhone(S, { host: HOST, login: LOGIN });
    assert((statSync(webPhonePath(S)).mode & 0o777) === 0o600 && readWebPhone(S)?.host === HOST && !existsSync(tmp), "a leftover 0644 tmp does not make the setting 0644");
    const victim = join(spaceDirOf(S), "victim.txt");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, tmp);
    writeWebPhone(S, { host: HOST, login: LOGIN });
    assert(readFileSync(victim, "utf8") === "untouched" && !lstatSync(webPhonePath(S)).isSymbolicLink() && readWebPhone(S)?.login === LOGIN, "a symlink at the tmp path is not followed");
  }

  const ts = (o: unknown) => JSON.stringify(o);
  const self = { DNSName: `${HOST}.`, UserID: 42 };
  const users = { "42": { LoginName: LOGIN } };
  {
    const t = tailnetFromStatus(ts({ BackendState: "Running", Self: self, User: users }));
    assert(t.host === HOST && t.login === LOGIN, "tailscale status: Self.DNSName (trailing dot dropped) + Self's user's login");
  }
  assert(throws(() => tailnetFromStatus(ts({ BackendState: "NeedsLogin", Self: self, User: users }))), "tailscale status: not Running → refused");
  assert(throws(() => tailnetFromStatus(ts({ BackendState: "Running", Self: { ...self, DNSName: "" }, User: users }))), "tailscale status: no DNSName → refused");
  assert(throws(() => tailnetFromStatus(ts({ BackendState: "Running", Self: { ...self, Tags: ["tag:server"] }, User: users }))), "tailscale status: a tagged device has no login → refused");
  assert(throws(() => tailnetFromStatus(ts({ BackendState: "Running", Self: self, User: {} }))), "tailscale status: no login for Self's user → refused");
  assert(throws(() => tailnetFromStatus("not json")), "tailscale status: not JSON → refused");

  const job = webJob(S, 7788, { cli: ["paw"], env: {}, log: "/tmp/x.log", cwd: "/tmp" });
  assert(JSON.stringify(job.args) === JSON.stringify(["paw", "web", "--no-open", "--port", "7788", "--space", S]), "launchd web job args are unchanged — no tailnet flags needed");
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall tailnet checks passed");
