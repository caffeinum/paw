/**
 * END-TO-END Web Push on an ISOLATED broker of its own (refuses anything else): a real `paw web
 * --tailnet-host …` on a spare port, a phone subscribed through the tailnet routes, a fake agent seat
 * DMing "you" over the mesh, and a local HTTP server standing in for Apple's push service
 * (PAW_PUSH_TEST_ENDPOINT). Proves:
 *
 *   1. an agent's DM to you reaches the push service once, encrypted for the phone's keys, with
 *      {agent, preview, unread, url};
 *   2. your own send and a channel post push nothing;
 *   3. a phone showing that chat (/ws presence) suppresses it; another chat does not;
 *   4. the VAPID key and the subscription file are 0600 under the space dir.
 *
 *   PAW_HOME=$(mktemp -d) PAW_SPACE=pushe2e-$$ PAW_RELEASE=dev PAW_COTAL_ROOT=$(mktemp -d) node scripts/e2e-web-push.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint } from "@cotal-ai/core";
import { removeMesh } from "@cotal-ai/workspace";
import { decrypt, phoneKeys } from "./fixtures/push-phone.ts";

const space = process.env.PAW_SPACE ?? "";
if (!process.env.PAW_HOME || !space.startsWith("pushe2e-") || process.env.PAW_RELEASE !== "dev" || !process.env.PAW_COTAL_ROOT)
  throw new Error("isolated run only: PAW_HOME, PAW_SPACE=pushe2e-*, PAW_RELEASE=dev, PAW_COTAL_ROOT");
const REPO = fileURLToPath(new URL("..", import.meta.url));
const freePort = (): Promise<number> =>
  new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
const natsPort = await freePort();
if (natsPort === 4222) throw new Error("refusing the live broker's port");
process.env.PAW_SERVER = `nats://127.0.0.1:${natsPort}`;
function natsBinary(): string {
  if (process.env.NATS_SERVER) return process.env.NATS_SERVER;
  const onPath = spawnSync("sh", ["-c", "command -v nats-server"], { encoding: "utf8" }).stdout.trim();
  if (onPath) return onPath;
  const pnpm = join(REPO, "node_modules", ".pnpm");
  for (const d of readdirSync(pnpm).filter((x) => x.startsWith("@eplightning+nats-server-"))) {
    const pkg = d.replace(/^@eplightning\+/, "").replace(/@[^@]+$/, "");
    const bin = join(pnpm, d, "node_modules", "@eplightning", pkg, "bin", "nats-server");
    if (existsSync(bin)) return bin;
  }
  throw new Error("no nats-server binary — set NATS_SERVER=<path>");
}
const nats = spawn(natsBinary(), ["-js", "-p", String(natsPort), "-a", "127.0.0.1", "-sd", mkdtempSync(join(tmpdir(), "pawpushjs-"))], { stdio: "ignore" });

/* the stand-in push service */
const hits: Array<{ path: string; body: Buffer; headers: Record<string, unknown> }> = [];
const mock = httpServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on("data", (c: Buffer) => chunks.push(c));
  req.on("end", () => {
    hits.push({ path: req.url ?? "", body: Buffer.concat(chunks), headers: req.headers });
    res.writeHead(201).end();
  });
});
await new Promise<void>((r) => mock.listen(0, "127.0.0.1", r));
const ORIGIN = `http://127.0.0.1:${(mock.address() as { port: number }).port}`;

const { stop } = await import("../src/lifecycle.ts");
await import("../src/broker-guard-nats.ts"); // stop() asks the manager through paw's patched core, which needs the guard
const { spaceDir, stableHumanId } = await import("../src/addressing.ts");
const { HUMAN_PEER } = await import("../src/names.ts");
const { pawServer } = await import("../src/server.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const until = async (cond: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (cond()) return true;
  return cond();
};

const HOST = "mini.example-tailnet.ts.net";
const LOGIN = "operator@example.com";
const T = { Host: HOST, Origin: `https://${HOST}`, "Tailscale-User-Login": LOGIN };
const webPort = await freePort();
function http(method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port: webPort, method, path, headers: { ...T, "content-type": "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
    });
    r.on("error", reject);
    r.end(body);
  });
}
/** A phone's /ws, able to send a presence frame (masked, as a browser does). */
function phoneSocket(): Promise<{ presence: (chat: string | null) => void; close: () => void }> {
  return new Promise((resolve, reject) => {
    const s = connect(webPort, "127.0.0.1", () => {
      s.write(["GET /ws HTTP/1.1", "Upgrade: websocket", "Connection: Upgrade", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...Object.entries(T).map(([k, v]) => `${k}: ${v}`)].join("\r\n") + "\r\n\r\n");
    });
    s.once("data", (d) => {
      if (!d.toString().includes("101")) return reject(new Error("ws refused"));
      resolve({
        presence: (chat) => {
          const data = Buffer.from(JSON.stringify({ type: "presence", chat, visible: true }));
          const mask = Buffer.from([9, 8, 7, 6]);
          s.write(Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, Buffer.from(data.map((b, i) => b ^ mask[i % 4]))]));
        },
        close: () => s.destroy(),
      });
    });
    s.on("error", reject);
  });
}

let web: ChildProcess | undefined;
const eps: CotalEndpoint[] = [];
try {
  await sleep(500);
  web = spawn("node", [join(REPO, "bin/paw.ts"), "web", "--port", String(webPort), "--space", space, "--no-open", "--tailnet-host", HOST, "--tailnet-login", LOGIN], {
    env: { ...process.env, PAW_PUSH_TEST_ENDPOINT: ORIGIN },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  web.stdout!.on("data", (d) => (log += d));
  web.stderr!.on("data", (d) => (log += d));
  ok("paw web came up with the phone path", await until(() => /phone: https:/.test(log), 90_000), log.split("\n").slice(-5).join(" | "));

  const key = JSON.parse((await http("GET", "/api/push/key")).body) as { publicKey?: string };
  ok("GET /api/push/key over the tailnet", typeof key.publicKey === "string" && key.publicKey.length > 80);
  const phone = phoneKeys(`${ORIGIN}/apple/phone-1`);
  ok("the phone subscribes", (await http("POST", "/api/push/subscribe", JSON.stringify(phone.sub))).status === 200);
  const dir = join(spaceDir(space), "push");
  ok("vapid.json + subscriptions.json are 0600", (statSync(join(dir, "vapid.json")).mode & 0o777) === 0o600 && (statSync(join(dir, "subscriptions.json")).mode & 0o777) === 0o600);

  const dev = new CotalEndpoint({ space, servers: pawServer(space), channels: ["general"], registerPresence: true, consume: true, watchPresence: true, card: { name: "dev", kind: "agent" } });
  dev.on("error", () => {});
  await dev.start();
  eps.push(dev);
  // "you" as the mesh addresses it: the mailbox's presence beacon (the observer paw web reads with)
  ok("the mailbox's 'you' is on the roster", await until(() => dev.getRoster().some((p) => p.card.name === HUMAN_PEER), 20_000));
  const you = dev.getRoster().find((p) => p.card.name === HUMAN_PEER)!.card.id;

  await dev.unicast(you, "**Done** — the fix is pushed.");
  ok("an agent's DM to you reaches the push service", await until(() => hits.length === 1, 15_000), `${hits.length} hits; ${log.split("\n").slice(-3).join(" | ")}`);
  const payload = hits[0] ? (JSON.parse(decrypt(hits[0].body, phone.priv, phone.auth)) as Record<string, unknown>) : {};
  ok("…decrypting with the phone's keys to {agent, preview, unread, url}", payload.agent === "dev" && payload.preview === "Done — the fix is pushed." && typeof payload.unread === "number" && payload.url === "/m#/c/dev", JSON.stringify(payload));
  ok("…with the VAPID header for that origin", String(hits[0]?.headers.authorization ?? "").startsWith("vapid t=") && hits[0]?.headers.topic === "dev");

  const human = new CotalEndpoint({ space, servers: pawServer(space), channels: ["general"], registerPresence: false, consume: false, watchPresence: false, card: { name: HUMAN_PEER, kind: "endpoint", id: stableHumanId(space) } });
  human.on("error", () => {});
  await human.start();
  eps.push(human);
  await human.unicast(dev.card.id, "your own send");
  await dev.multicast("a channel post", { channel: "general" });
  await sleep(3000);
  ok("your own send and a channel post push nothing", hits.length === 1, `${hits.length} hits`);

  const ws = await phoneSocket();
  ws.presence("dev");
  await sleep(300);
  await dev.unicast(you, "while you're looking");
  await sleep(3000);
  ok("the chat on screen suppresses its push", hits.length === 1, `${hits.length} hits`);
  ws.presence("ops");
  await sleep(300);
  await dev.unicast(you, "after you left the chat");
  ok("another chat on screen does not", await until(() => hits.length === 2, 15_000), `${hits.length} hits`);
  ws.close();
  ok("no push failure was logged", !/push.*(failed|refused)/.test(log), log.split("\n").filter((l) => /push/.test(l)).join(" | "));
} finally {
  for (const ep of eps) await ep.stop().catch(() => {});
  web?.kill("SIGTERM");
  await sleep(500);
  await stop({ space }).catch((e) => console.error("stop:", (e as Error).message));
  removeMesh(space);
  nats.kill("SIGTERM");
  mock.close();
}
console.log(fails ? `${fails} FAILED` : "e2e passed");
process.exit(fails ? 1 : 0);
