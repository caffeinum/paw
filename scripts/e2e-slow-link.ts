/**
 * END-TO-END (not in CI): a SLOW link to the broker is not a dead broker, nor a hung manager — chaos round 2's item 10.
 * Under a 1.5s latency toxic `paw stop` printed "mesh unreachable … start that broker yourself" (cotal's 1s INFO
 * probe), and ensure()'s 1.5s readiness probe failed every attempt, so a keeper tick held a space's lifecycle lock for
 * 107s and said the manager "isn't answering". Here, on an ISOLATED broker reached through an in-process TCP proxy
 * that delays everything the broker sends by 1.5s (toxiproxy's downstream latency, as the chaos stack applies it):
 *
 *   1. through a 0ms link, `paw status` brings the space up (mesh, manager, mailbox) and answers;
 *   2. the link turns slow (1500ms downstream): `paw status --json` still answers — never "mesh unreachable", never
 *      "isn't answering";
 *   3. through a 1000ms and a 1500ms link, a dm that needs ensure() — `--wait-for 25` to a name the mailbox's ledger
 *      knows and that stays away — runs out of its budget on the slow link: it says so (the broker answers, slowly;
 *      nothing was sent), never "mesh unreachable", never "isn't answering"; inside chaos B1's 25-40s window
 *      (testing.md round 6 — scripts/measure-dm-link.ts measured "mesh unreachable … (no answer)" at 1000ms and
 *      "isn't answering … (it had 0s)" at 1500ms);
 *   4. teardown: `paw down`, proxy and broker stopped, temp dirs removed (E2E_KEEP=1 keeps them).
 *
 * Isolation: own nats-server on a free port behind the proxy (PAW_SERVER = the proxy, never 4222), PAW_HOME /
 * COTAL_HOME / HOME / CLAUDE_CONFIG_DIR / PAW_COTAL_ROOT temp dirs under /tmp, PAW_SPACE=test-sl-<pid>, PAW_RELEASE=dev.
 *
 *   node scripts/e2e-slow-link.ts      (NATS_SERVER=<path> to pick the broker binary; default: the one in node_modules)
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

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

const work = realpathSync(mkdtempSync("/tmp/paw-sl-"));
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

const space = `test-sl-${process.pid}`;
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

let fails = 0;
const ok = (cond: boolean, msg: string, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${msg}${!cond && detail ? `\n    ${detail.replace(/\n/g, "\n    ")}` : ""}`);
  if (!cond) fails++;
};
// The proxy runs in THIS process, so a CLI is waited for asynchronously: spawnSync would freeze the event loop that
// forwards its bytes. A child that resolves with its output.
const pawAsync = (...args: string[]): Promise<{ code: number | null; out: string; ms: number }> => {
  const t0 = Date.now();
  const p = spawn(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], { env, cwd: work });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return new Promise((r) => p.on("exit", (code) => r({ code, out, ms: Date.now() - t0 })));
};

try {
  await new Promise((r) => setTimeout(r, 500));
  const up = await pawAsync("status", "--space", space);
  ok(up.code === 0, `through a 0ms link \`paw status\` brings the space up (${up.ms}ms)`, up.out);

  delayMs = 1500;
  console.log("the link turns slow: 1500ms on everything the broker sends");
  const slow = await pawAsync("status", "--space", space, "--json");
  ok(!/mesh unreachable/.test(slow.out), "a slow broker is never \"mesh unreachable\"", slow.out);
  ok(!/isn't answering — paw won't start a second one/.test(slow.out), "a slow link is never reported as a hung manager", slow.out);
  ok(slow.code === 0, `\`paw status --json\` answers through it (${slow.ms}ms)`, slow.out);

  // 3. a dm that needs ensure(): a name the mailbox's ledger saw, that stays away (its seat dials the broker directly)
  delayMs = 0;
  process.env.PAW_HOME = env.PAW_HOME;
  process.env.PAW_SPACE = space;
  await import("../src/broker-guard-nats.ts");
  const { CotalEndpoint } = await import("@cotal-ai/core");
  const away = new CotalEndpoint({ space, servers: `nats://127.0.0.1:${brokerPort}`, channels: [], registerPresence: true, consume: true, watchPresence: false, card: { name: "away1", kind: "agent" } });
  away.on("error", () => {});
  away.on("warning", () => {});
  await away.start();
  const ledger = join(env.PAW_HOME!, "spaces", space, "peers.json");
  for (let i = 0; i < 60 && !(existsSync(ledger) && readFileSync(ledger, "utf8").includes("away1")); i++) await new Promise((r) => setTimeout(r, 500));
  await away.stop();
  ok(existsSync(ledger) && readFileSync(ledger, "utf8").includes("away1"), "the mailbox's ledger knows away1 (seen, then gone)");
  await new Promise((r) => setTimeout(r, 8_000)); // past the presence TTL: the dm needs ensure() and waits
  for (const L of [1000, 1500]) {
    delayMs = L;
    await new Promise((r) => setTimeout(r, 1000));
    const dm = await pawAsync("dm", "away1", "nobody home", "--space", space, "--wait-for", "25");
    const said = dm.out.split("\n").filter((l) => !/PAW_RELEASE=dev/.test(l)).join(" | ");
    console.log(`  ${L}ms link, \`paw dm away1 --wait-for 25\` → exit ${dm.code} in ${dm.ms}ms: ${said}`);
    ok(dm.code !== 0 && /nothing was sent/.test(dm.out), `${L}ms: a dm that needs ensure() ends saying nothing was sent (exit ${dm.code}, ${dm.ms}ms)`, said);
    ok(!/mesh unreachable/.test(dm.out), `${L}ms: …never "mesh unreachable" of a broker that answers, slowly`, said);
    ok(!/isn't answering/.test(dm.out), `${L}ms: …never a manager "isn't answering" it never asked`, said);
    ok(dm.ms >= 25_000 && dm.ms <= 40_000, `${L}ms: …inside chaos B1's 25-40s window for a --wait-for 25 dm (${dm.ms}ms)`, said);
  }
  delayMs = 0;
} catch (e) {
  fails++;
  console.error("✗ e2e aborted:", (e as Error).stack ?? e);
} finally {
  delayMs = 0;
  const down = await pawAsync("down", "--space", space);
  if (down.code !== 0) console.error(`paw down: ${down.out}`);
  try {
    execFileSync("pkill", ["-f", `space ${space}`]);
  } catch {
    /* none left */
  }
  broker.kill("SIGTERM");
  proxy.close();
  if (process.env.E2E_KEEP === "1") console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
console.log(fails ? `\n✗ ${fails} failed` : "\n✓ slow link e2e passed");
process.exit(fails ? 1 : 0);
