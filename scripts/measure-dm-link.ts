/**
 * MEASUREMENT (not a check): how `paw dm`'s answer time grows with the link's delay — the quantities chaos B1's slow-link
 * allowances are derived from (docs/notes/testing.md, "B1's link allowances"). On an ISOLATED broker reached through an
 * in-process TCP proxy that holds everything the broker sends for L ms (toxiproxy's downstream latency, as the chaos
 * stack applies it; no jitter), for each L:
 *
 *   - `paw dm <never-seen name>` (B1 rule 4-unknown-slow): its time, so the slope over L is the round trips the answer
 *     costs;
 *   - `paw dm <known name that stays away> --wait-for 25` (B1 rule 4-budget): how far past its 25s budget it ends;
 *   - `paw dm <live agent>`: its time (the lockless send).
 *
 * The seats are cotal endpoints in this process dialing the broker directly (their own links undelayed), as a seat on
 * the far side of the broker is. Isolation: own nats-server on a free port behind the proxy (PAW_SERVER = the proxy, never
 * 4222), PAW_HOME / COTAL_HOME / HOME / CLAUDE_CONFIG_DIR / PAW_COTAL_ROOT temp dirs under /tmp, PAW_SPACE=test-ml-<pid>,
 * PAW_RELEASE=dev; torn down after (MEASURE_KEEP=1 keeps the dirs).
 *
 *   node scripts/measure-dm-link.ts [L1,L2,…]      (default 0,500,1000,1500; NATS_SERVER=<path> picks the broker binary)
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const LINKS = (process.argv[2] ?? "0,500,1000,1500").split(",").map(Number);
if (!LINKS.every((l) => Number.isInteger(l) && l >= 0)) throw new Error(`bad link delays: ${process.argv[2]}`);

function natsBinary(): string {
  if (process.env.NATS_SERVER) return process.env.NATS_SERVER;
  const pnpm = join(REPO, "node_modules", ".pnpm");
  for (const d of readdirSync(pnpm).filter((x) => x.startsWith("@eplightning+nats-server-"))) {
    const pkg = d.replace(/^@eplightning\+/, "").replace(/@[^@]+$/, "");
    const bin = join(pnpm, d, "node_modules", "@eplightning", pkg, "bin", "nats-server");
    if (existsSync(bin)) return bin;
  }
  throw new Error("no nats-server binary — set NATS_SERVER=<path>");
}
const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });

const work = realpathSync(mkdtempSync("/tmp/paw-ml-"));
const dir = (...p: string[]) => {
  const d = join(work, ...p);
  mkdirSync(d, { recursive: true });
  return d;
};
const brokerPort = await freePort();
const proxyPort = await freePort();
if (brokerPort === 4222 || proxyPort === 4222) throw new Error("refusing the live broker's port");

/** Everything the broker sends is held `delayMs` before it reaches the client (order kept); the client's side is not delayed. */
let delayMs = 0;
const proxy: Server = createServer((client) => {
  const upstream = createConnection({ host: "127.0.0.1", port: brokerPort });
  client.on("data", (d) => upstream.write(d));
  let chain = Promise.resolve();
  upstream.on("data", (d) => {
    const due = Date.now() + delayMs;
    chain = chain.then(() => new Promise<void>((r) => setTimeout(() => (client.destroyed || client.write(d), r()), Math.max(0, due - Date.now()))));
  });
  const close = () => (client.destroy(), upstream.destroy());
  client.on("error", close).on("close", close);
  upstream.on("error", close).on("close", close);
});
await new Promise<void>((r) => proxy.listen(proxyPort, "127.0.0.1", () => r()));

const space = `test-ml-${process.pid}`;
const env: NodeJS.ProcessEnv = {
  PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
  LANG: process.env.LANG ?? "en_US.UTF-8",
  HOME: dir("home"),
  PAW_HOME: dir("paw"),
  PAW_SPACE: space,
  PAW_SERVER: `nats://127.0.0.1:${proxyPort}`,
  PAW_COTAL_ROOT: dir("cotal-root"),
  PAW_RELEASE: "dev",
  PAW_RUNTIME: "pty",
  COTAL_HOME: dir("cotal-home"),
  XDG_CONFIG_HOME: dir("xdg"),
  CLAUDE_CONFIG_DIR: dir("claude"),
  COTAL_TELEMETRY_DISABLED: "1",
  COTAL_NO_PROMPT: "1",
};
const broker: ChildProcess = spawn(natsBinary(), ["-js", "-p", String(brokerPort), "-a", "127.0.0.1", "-sd", dir("nats-store")], { stdio: "ignore" });

// The seats live in this process: the CLIs are waited for asynchronously (the proxy runs on this event loop).
const pawAsync = (...args: string[]): Promise<{ code: number | null; out: string; ms: number }> => {
  const t0 = Date.now();
  const p = spawn(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], { env, cwd: work });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return new Promise((r) => p.on("exit", (code) => r({ code, out, ms: Date.now() - t0 })));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

process.env.PAW_HOME = env.PAW_HOME;
process.env.PAW_SPACE = space;
await import("../src/broker-guard-nats.ts");
const { CotalEndpoint } = await import("@cotal-ai/core");
const direct = `nats://127.0.0.1:${brokerPort}`;
const seat = async (name: string) => {
  const ep = new CotalEndpoint({ space, servers: direct, channels: [], registerPresence: true, consume: true, watchPresence: false, card: { name, kind: "agent" } });
  ep.on("error", () => {});
  ep.on("warning", () => {});
  await ep.start();
  return ep;
};

const rows: Array<{ L: number; unknown: number[]; budget?: number; live: number[] }> = [];
const seats: Array<{ stop(): Promise<void> }> = [];
try {
  await sleep(500);
  const up = await pawAsync("status", "--space", space);
  if (up.code !== 0) throw new Error(`paw status didn't bring the space up: ${up.out}`);
  // a known name that stays away: seen by the mailbox's ledger, then gone past the presence TTL
  const away = await seat("away1");
  for (let i = 0; i < 40 && !existsSync(join(env.PAW_HOME!, "spaces", space, "peers.json")); i++) await sleep(500);
  await sleep(3000);
  await away.stop();
  const live = await seat("live1");
  seats.push(live);
  await sleep(8000);
  for (const L of LINKS) {
    delayMs = L;
    await sleep(1000);
    const unknown: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await pawAsync("dm", `ghost-${process.pid}-${L}-${i}`, "hello?", "--space", space);
      if (r.code === 0 || !/no agent "ghost-/.test(r.out)) throw new Error(`L=${L}: the never-seen dm didn't say "no agent": exit ${r.code}: ${r.out}`);
      unknown.push(r.ms);
    }
    const liveMs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const r = await pawAsync("dm", "live1", `LIVE ${L} ${i}`, "--space", space);
      if (r.code !== 0) throw new Error(`L=${L}: the dm to a live agent failed: ${r.out}`);
      liveMs.push(r.ms);
    }
    const b = await pawAsync("dm", "away1", "nobody home", "--space", space, "--wait-for", "25");
    if (b.code === 0) throw new Error(`L=${L}: the dm to an agent that stays away exited 0`);
    rows.push({ L, unknown, budget: b.ms, live: liveMs });
    console.log(`L=${L}ms  unknown ${unknown.join("/")}ms (median ${median(unknown)})  live ${liveMs.join("/")}ms  --wait-for 25 → ${b.ms}ms (over by ${b.ms - 25_000}ms)`);
    if (process.env.MEASURE_VERBOSE === "1") console.log(`   --wait-for 25 said: ${b.out.trim().split("\n").filter((l) => !/PAW_RELEASE=dev/.test(l)).join(" | ")}`);
  }
  if (rows.length > 1) {
    const [a, z] = [rows[0]!, rows.at(-1)!];
    const perL = (f: (r: (typeof rows)[number]) => number) => (f(z) - f(a)) / (z.L - a.L);
    console.log(`slope over L: never-seen name ${perL((r) => median(r.unknown)).toFixed(2)} link delays · live agent ${perL((r) => median(r.live)).toFixed(2)} · --wait-for 25 overrun ${perL((r) => r.budget!).toFixed(2)}`);
  }
} catch (e) {
  console.error("✗ measurement aborted:", (e as Error).stack ?? e);
  process.exitCode = 1;
} finally {
  delayMs = 0;
  for (const s of seats) await s.stop().catch(() => {});
  const down = await pawAsync("down", "--space", space);
  if (down.code !== 0) console.error(`paw down: ${down.out}`);
  try {
    execFileSync("pkill", ["-f", `space ${space}`]);
  } catch {
    /* none left */
  }
  broker.kill("SIGTERM");
  proxy.close();
  if (process.env.MEASURE_KEEP === "1") console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
