/**
 * Web Push for the phone chat (src/push.ts, docs/notes/web.md "Push"). Hermetic: a temp PAW_HOME and a
 * local HTTP server standing in for the push service (allowed through PAW_PUSH_TEST_ENDPOINT). Defends:
 *
 *  1. The encryption is RFC 8291's: its worked example comes out byte for byte, and a real send
 *     decrypts with the subscription's own keys into {agent, preview, unread, url}.
 *  2. The VAPID header is an ES256 JWT for the push service's origin that verifies with the public key.
 *  3. Keys and subscriptions are 0600 under spaces/<s>/push/, and a wrong mode is refused, not repaired.
 *  4. Only a known push service is accepted as an endpoint (the daemon POSTs to it).
 *  5. Only an inbound DM rings — not your sends, not channel posts, not a repeat, not the chat on screen.
 *  6. A 404/410 removes that subscription; other failures keep it and are logged.
 *  7. Over the tailnet the three push routes are open, /ws answers ping and records presence, a stale
 *     presence suppresses nothing, and /sw.js is served as JavaScript.
 *
 * Run: pnpm check:web-push
 */
import { createECDH, createPublicKey, verify } from "node:crypto";
import { decrypt, phoneKeys } from "./fixtures/push-phone.ts";
import { chmodSync, mkdtempSync, statSync } from "node:fs";
import { createServer, request, type IncomingMessage } from "node:http";
import { connect, createServer as netServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PAW_HOME = mkdtempSync(join(tmpdir(), "paw-web-push-home-"));

const P = await import("../src/push.ts");
const { findClientRoot, startWebServer } = await import("../src/web.ts");

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}
const throws = (f: () => unknown, re?: RegExp): boolean => {
  try {
    f();
    return false;
  } catch (e) {
    return re ? re.test((e as Error).message) : true;
  }
};
const mode = (p: string): number => statSync(p).mode & 0o777;

/* ── 1. RFC 8291 Appendix A ───────────────────────────────────────────────────────────────────── */
{
  const body = P.encryptPayload(Buffer.from("When I grow up, I want to be a watermelon"), "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", "BTBZMqHH6r4Tts7J_aSIgg", {
    asPrivate: Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"),
    salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"),
  });
  const want =
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
  assert(body.toString("base64url") === want, "aes128gcm: RFC 8291's worked example, byte for byte");
}

const phone = phoneKeys;

/* ── the mock push service ────────────────────────────────────────────────────────────────────── */

type Hit = { path: string; headers: IncomingMessage["headers"]; body: Buffer };
const hits: Hit[] = [];
const answer = new Map<string, number>(); // path → status (default 201)
const mock = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    hits.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
    const status = answer.get(req.url ?? "") ?? 201;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(status >= 400 ? JSON.stringify({ reason: "TestReason" }) : "");
  });
});
await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
const mockPort = (mock.address() as { port: number }).port;
const ORIGIN = `http://127.0.0.1:${mockPort}`;

/* ── 3. keys + files ──────────────────────────────────────────────────────────────────────────── */

const SPACE = "pushcheck";
const keys = P.vapidKeys(SPACE);
const dir = P.pushDir(SPACE);
assert(mode(join(dir, "vapid.json")) === 0o600, "vapid.json is created 0600");
assert(mode(dir) === 0o700, "the push dir is 0700");
assert(P.vapidKeys(SPACE).publicKey === keys.publicKey, "the keypair is made once and reused");
chmodSync(join(dir, "vapid.json"), 0o644);
assert(throws(() => P.vapidKeys(SPACE), /mode 644, must be 600/), "a vapid.json readable by others is refused loudly, not repaired");
chmodSync(join(dir, "vapid.json"), 0o600);

/* ── 4. endpoint + key validation ─────────────────────────────────────────────────────────────── */

const good = phone("https://web.push.apple.com/QGuQyavXutnMH0Pu3iFfm");
assert(!throws(() => P.parseSubscription(good.sub, "ua")), "an Apple endpoint with valid keys is accepted");
for (const ep of ["https://evil.example/push", "http://web.push.apple.com/x", "https://web.push.apple.com.evil.example/x", "https://web.push.apple.com:8443/x", "https://u:p@web.push.apple.com/x", `${ORIGIN}/x`, "not a url"]) {
  assert(throws(() => P.parseSubscription({ ...good.sub, endpoint: ep }, "ua"), /endpoint/), `endpoint refused: ${ep}`);
}
assert(!throws(() => P.parseSubscription({ ...good.sub, endpoint: "https://fcm.googleapis.com/fcm/send/abc" }, "ua")), "an FCM endpoint is accepted");
assert(throws(() => P.parseSubscription({ ...good.sub, keys: { p256dh: "AAAA", auth: good.sub.keys.auth } }, "ua"), /p256dh/), "a short p256dh is refused");
assert(throws(() => P.parseSubscription({ ...good.sub, keys: { p256dh: good.sub.keys.p256dh, auth: "AAAA" } }, "ua"), /auth/), "a short auth secret is refused");
assert(P.topicFor("dev.agent/éx") === "dev-agent--x" && P.topicFor("a".repeat(40)).length === 32, "topic: base64url alphabet, ≤32 chars");
assert(P.payloadFor({ from: "dev", text: "x".repeat(500), ts: 1, dir: "in" }, 3).preview.length <= 120, "payload preview ≤120 chars");
assert(P.payloadFor({ from: "dev", text: "📷 [Image #1] /tmp/a.png", ts: 1, dir: "in" }, 1).preview === "📷 Photo", "payload: a photo reads as 📷 Photo");

process.env.PAW_PUSH_TEST_ENDPOINT = ORIGIN;

/* ── 5/6. the sender ──────────────────────────────────────────────────────────────────────────── */

const logs: string[] = [];
let onScreen: string | undefined;
const pusher = new P.Pusher({ space: SPACE, subject: "https://mini.example-tailnet.ts.net", viewing: (a) => a === onScreen, unread: () => 4, log: (l) => logs.push(l) });
const a = phone(`${ORIGIN}/sub-a`);
const b = phone(`${ORIGIN}/sub-b`);
pusher.subscribe(a.sub, "iPhone");
pusher.subscribe(b.sub, "iPhone");
pusher.subscribe(a.sub, "iPhone again");
assert(pusher.store.list().length === 2, "re-subscribing the same endpoint replaces it, never doubles it");
assert(mode(join(dir, "subscriptions.json")) === 0o600, "subscriptions.json is written 0600");

const dm = { from: "dev", text: "**done** — PR is up", ts: 1000, dir: "in" as const };
{
  const r = await pusher.notify(dm);
  assert(r.sent === 2 && hits.length === 2, `an inbound DM pushes once to each phone (sent ${r.sent}, hits ${hits.length})`);
  const h = hits.find((x) => x.path === "/sub-a")!;
  assert(h.headers["content-encoding"] === "aes128gcm" && h.headers["content-type"] === "application/octet-stream", "headers: aes128gcm, octet-stream");
  assert(h.headers.ttl === "86400" && h.headers.urgency === "high" && h.headers.topic === "dev", "headers: TTL, Urgency high, Topic = agent");
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(String(h.headers.authorization));
  assert(!!m && m[4] === keys.publicKey, "Authorization: vapid t=<jwt>, k=<the public key>");
  if (m) {
    const claims = JSON.parse(Buffer.from(m[2], "base64url").toString()) as { aud: string; exp: number; sub: string };
    assert(claims.aud === ORIGIN && claims.sub === "https://mini.example-tailnet.ts.net" && claims.exp > Date.now() / 1000, "JWT: aud = push origin, sub = https host, exp ahead");
    const pub = Buffer.from(keys.publicKey, "base64url");
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") }, format: "jwk" });
    assert(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3], "base64url")), "JWT: the ES256 signature verifies with the VAPID public key");
  }
  const payload = JSON.parse(decrypt(h.body, a.priv, a.auth)) as Record<string, unknown>;
  assert(payload.agent === "dev" && payload.preview === "done — PR is up" && payload.unread === 4 && payload.url === "/m#/c/dev", `the body decrypts with the phone's keys into {agent, preview, unread, url} (${JSON.stringify(payload)})`);
  const hb = hits.find((x) => x.path === "/sub-b")!;
  assert(throws(() => decrypt(hb.body, a.priv, a.auth)), "a body for phone B does not decrypt with phone A's keys");
}
hits.length = 0;
assert((await pusher.notify(dm)).skipped === "duplicate" && hits.length === 0, "the same message twice (tap redelivery) pushes once");
assert((await pusher.notify({ from: "you", to: "dev", text: "mine", ts: 1001, dir: "out" })).sent === 0 && hits.length === 0, "your own send never pushes");
assert((await pusher.notify({ from: "dev", channel: "general", text: "chan", ts: 1002 } as never)).sent === 0 && hits.length === 0, "a channel post never pushes");
onScreen = "dev";
assert((await pusher.notify({ ...dm, ts: 1003 })).skipped === "chat on screen" && hits.length === 0, "a DM from the chat on screen is not pushed");
assert((await pusher.notify({ ...dm, from: "ops", ts: 1004 })).sent === 2, "…but another agent's DM still is");
onScreen = undefined;

hits.length = 0;
answer.set("/sub-b", 410);
await pusher.notify({ ...dm, ts: 1005 });
assert(pusher.store.list().map((s) => s.endpoint).join() === a.sub.endpoint, "a 410 removes that subscription and keeps the other");
assert(logs.some((l) => /gone \(410\)/.test(l)) && !logs.some((l) => l.includes("/sub-b")), "the removal is logged — without the endpoint");
answer.set("/sub-a", 500);
logs.length = 0;
await pusher.notify({ ...dm, ts: 1006 });
assert(pusher.store.list().length === 1 && logs.some((l) => /HTTP 500.*TestReason/.test(l)), "a 500 keeps the subscription and logs status + reason loudly");
answer.set("/sub-a", 404);
await pusher.notify({ ...dm, ts: 1007 });
assert(pusher.store.list().length === 0, "a 404 removes it too");
answer.clear();

/* ── 7. the routes, /ws presence and ping ─────────────────────────────────────────────────────── */

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = netServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
const HOST = "mini.example-tailnet.ts.net";
const T = { Host: HOST, Origin: `https://${HOST}`, "Tailscale-User-Login": "operator@example.com" };
function http(port: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<{ status: number; body: string; type: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), type: String(res.headers["content-type"]) }));
    });
    r.on("error", reject);
    r.end(body);
  });
}
/** A masked client text frame, as a browser sends it. */
function clientText(text: string): Buffer {
  const data = Buffer.from(text);
  const mask = Buffer.from([1, 2, 3, 4]);
  const masked = Buffer.from(data.map((b, i) => b ^ mask[i % 4]));
  return Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, masked]);
}
function openWs(port: number): Promise<{ s: Socket; frames: unknown[] }> {
  return new Promise((resolve, reject) => {
    const frames: unknown[] = [];
    let buf = Buffer.alloc(0);
    let up = false;
    const s = connect(port, "127.0.0.1", () => {
      s.write(["GET /ws HTTP/1.1", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...Object.entries(T).map(([k, v]) => `${k}: ${v}`)].join("\r\n") + "\r\n\r\n");
    });
    s.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (!up) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        up = true;
        buf = buf.subarray(end + 4);
        resolve({ s, frames });
      }
      while (buf.length >= 2 && buf.length >= 2 + (buf[1] & 0x7f)) {
        const len = buf[1] & 0x7f;
        if ((buf[0] & 0x0f) === 1) frames.push(JSON.parse(buf.subarray(2, 2 + len).toString()));
        buf = buf.subarray(2 + len);
      }
    });
    s.on("error", reject);
  });
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

{
  const port = await freePort();
  const srv = await startWebServer({
    port,
    space: SPACE,
    convo: { entries: () => [] },
    status: async () => ({ rows: [], errors: [] }),
    trace: () => [],
    dm: async (to) => ({ name: to }),
    bash: async () => ({ command: "", cwd: "/", output: "", code: 0, timedOut: false }),
    tailnet: { host: HOST, login: "operator@example.com" },
    push: pusher,
    clientRoot: findClientRoot(),
  });
  const k = await http(port, "GET", "/api/push/key", T);
  assert(k.status === 200 && (JSON.parse(k.body) as { publicKey: string }).publicKey === keys.publicKey && !k.body.includes(keys.privateKey), "tailnet: GET /api/push/key → the public key only");
  const sub = await http(port, "POST", "/api/push/subscribe", { ...T, "content-type": "application/json", "user-agent": "iPhone" }, JSON.stringify(a.sub));
  assert(sub.status === 200 && pusher.store.list().length === 1, "tailnet: POST /api/push/subscribe stores the phone");
  const evil = await http(port, "POST", "/api/push/subscribe", { ...T, "content-type": "application/json" }, JSON.stringify({ ...a.sub, endpoint: "https://evil.example/x" }));
  assert(evil.status === 400 && /push service/.test(evil.body), "tailnet: a subscription to a non-push host → 400");
  const un = await http(port, "POST", "/api/push/unsubscribe", { ...T, "content-type": "application/json" }, JSON.stringify({ endpoint: a.sub.endpoint }));
  assert(un.status === 200 && pusher.store.list().length === 0, "tailnet: POST /api/push/unsubscribe removes it");
  assert((await http(port, "POST", "/api/bash", { ...T, "content-type": "application/json" }, "{}")).status === 403, "tailnet: /api/bash is still 403");
  const sw = await http(port, "GET", "/sw.js", T);
  assert(sw.status === 200 && sw.type.startsWith("text/javascript") && /addEventListener\("push"/.test(sw.body), "/sw.js is served as JavaScript with a push handler");

  const { s, frames } = await openWs(port);
  s.write(clientText(JSON.stringify({ type: "ping" })));
  await sleep(100);
  assert(frames.some((f) => (f as { type: string }).type === "pong"), "/ws answers a {type:ping} text frame with {type:pong}");
  assert(!srv.viewing("dev"), "no presence → nobody is viewing");
  s.write(clientText(JSON.stringify({ type: "presence", chat: "dev", visible: true })));
  await sleep(100);
  assert(srv.viewing("dev") && !srv.viewing("ops"), "presence {chat:dev, visible} → viewing dev, not ops");
  const realNow = Date.now;
  Date.now = () => realNow() + 41_000;
  assert(!srv.viewing("dev"), "a presence older than 40s suppresses nothing (a zombie socket must not mute the phone)");
  Date.now = realNow;
  s.write(clientText(JSON.stringify({ type: "presence", chat: "dev", visible: false })));
  await sleep(100);
  assert(!srv.viewing("dev"), "a hidden page is not viewing");
  s.write(clientText(JSON.stringify({ type: "presence", chat: "dev", visible: true })));
  await sleep(100);
  s.destroy();
  await sleep(100);
  assert(!srv.viewing("dev"), "a closed socket is not viewing");
  await srv.close();

  const port2 = await freePort();
  const off = await startWebServer({ port: port2, space: SPACE, convo: { entries: () => [] }, status: async () => ({ rows: [], errors: [] }), trace: () => [], dm: async (to) => ({ name: to }) });
  assert((await http(port2, "GET", "/api/push/key", { Host: `127.0.0.1:${port2}` })).status === 501, "without the push sender (no --tailnet-host) the routes answer 501");
  await off.close();
}

mock.close();
if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall push checks passed");
