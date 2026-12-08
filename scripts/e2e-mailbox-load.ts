/**
 * e2e:mailbox-load — what ONE machine's paw costs a shared broker, measured on a private AUTHED cotal broker's own monitoring
 * (nats-server `-m`: /connz, /connz?state=closed, /jsz). The team2027 broker at 02:35Z on 2026-12-08 (release 9400b4ee2ce4):
 *   (1) 32 connections `paw:mailbox@aleks-mac-mini` — one watch per SLEEPING agent in the mailbox's sleep host — each asking
 *       ~0.8 JetStream API requests/s, ~10% of them errors: ~27–36 JS API req/s for nothing;
 *   (2) the operator's "you" (`cotal:aleks-mac-mini`) on 11 connections, one of them sending ~53 msgs/s: paw web's dialog
 *       view re-reading the whole space's DM backlog every 10s and its #channel backlog on every 4s poll;
 *   (3) ~49 reconnects/min with the live count flat: one-shot connections by design — the keeper tick's three control
 *       handles + a raw TLS probe per space, paw web's inbox-lag dial every 10s.
 *
 * The stand-in: `cotal up` (JWT auth + TLS, no manager) from COTAL_BIN, its nats-server relaunched with `-m`; a TCP proxy in
 * front of it that every paw process here dials (the space's record names the proxy), so the test can cut THIS machine's
 * link while another machine's DM still lands; a plain private nats-server as PAW_SERVER (never 127.0.0.1:4222).
 * `paw cotal ps --space <s>` ensures the manager + mailbox; E2E_SLEEPERS sleep records this machine hosts; E2E_CHATS
 * `paw chat`-shaped "you"s (a consuming human inbox + its echo tap each); `paw web` with a socket open (as a tab holds it)
 * and its dialog polled every 4s (as the company page polls it); a DM + #general backlog to read.
 *
 * Measured, then bounded:
 *   A  at rest: connections by name, JS API req/s (+ errors), msgs/s by name, connections closed per minute;
 *   B  the dialog view: the web observer's msgs/s and the JS API req/s while it is polled;
 *   C  the keeper's other-space duties for this space (hang-watch probe, sleep sweep, live record): connections per tick;
 *   D  the link cut: this machine's link drops for E2E_CUT_S; E2E_CUT_DMS DMs to one sleeper land meanwhile (another
 *      machine's): its wake is still triggered after the link returns, the woken seat reads each of them EXACTLY once
 *      (none lost, none twice), the other stand-ins come back once each, the mailbox stays bounded, and the "you"
 *      connections are as many as before — never two for one process;
 *   E  a DM to another sleeper at rest: its wake latency, and the woken seat reads it exactly once.
 *
 * The woken seats: `claude` on the manager's PATH is scripts/fixtures/claude-seat-stub.mjs (cotal's real seat from the
 * pinned plugin's cache, no model, no login), as in e2e:authed-spawn. Each DM says `reply with just the word: <token>`;
 * the stub answers every DM it is handed, so its `replied <token>` lines count what the seat read: 0 = lost, 2+ = a
 * duplicate. The cotal-mesh marketplace at paw's pin comes from E2E_COTAL_MESH_CLONE (a clone at that commit) or ssh.
 *
 *   COTAL_BIN=<cotal-ai@<repo's cotal>>/dist/cotal.js node scripts/e2e-mailbox-load.ts
 *
 * E2E_SLEEPERS (30), E2E_CHATS (3), E2E_WINDOW_S (60), E2E_DMS (3000), E2E_POSTS (600), E2E_KEEPER_TICKS (3),
 * E2E_CUT_S (12), E2E_CUT_DMS (3), E2E_REPORT_ONLY=1 (print, assert nothing), E2E_REPORT=<file> (the measurements, for a before/after), E2E_KEEP=1
 * (keep the temp dir). Isolated: own brokers,
 * PAW_HOME, COTAL_HOME, HOME, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR; PAW_SPACE a decoy; nothing reads or writes ~/.paw, ~/.cotal
 * or ~/.claude, and nothing dials 127.0.0.1:4222.
 */
import { execFileSync, spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect as netConnect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── helper modes (re-exec'd under the test env: NODE_EXTRA_CA_CERTS is read at node startup) ─────────────────────────────
if (process.argv[2] === "--seed") {
  // N sleep records THIS machine hosts: persona here (its folder registers it; opted into sleep, so the keeper's sweep
  // reads the space), this machine's manager instance, an old seat id. A wake spawns the stub `claude` (see the header).
  const [, , , space, nStr, folder] = process.argv;
  const core = await import("@cotal-ai/core");
  const { localManagerInstanceId } = await import("../src/hosted.ts");
  const { personaFilePath } = await import("../src/addressing.ts");
  const { writeSleepRecord } = await import("../src/sleep-state.ts");
  let inst: string | undefined;
  for (let i = 0; i < 120 && !(inst = localManagerInstanceId(space!)); i++) await pause(500);
  if (!inst) throw new Error(`--seed: ${space}'s manager never registered an instance here`);
  mkdirSync(dirname(personaFilePath(space!, "x")), { recursive: true });
  for (let i = 0; i < Number(nStr); i++) {
    const name = `sleeper${i}`;
    writeFileSync(personaFilePath(space!, name), `---\nname: ${name}\npawCwd: ${folder}\nhibernate: 60m\n---\n`);
    writeSleepRecord(space!, { name, folder: folder!, since: Date.now(), cursorSeq: 0, lastId: `${core.DEV_OWNER}.${core.newIdentity().id}`, reason: "e2e:mailbox-load", instanceId: inst });
  }
  process.exit(0);
}
if (process.argv[2] === "--buckets") {
  // A relaunched broker lost cotal's memory-backed buckets (presence, membership): recreate them as cotal's reconcile does.
  const [, , , space] = process.argv;
  const core = await import("@cotal-ai/core");
  const { authDir, loadSpaceAuth } = await import("@cotal-ai/workspace");
  const { pawCotalRoot } = await import("../src/cotal-root.ts");
  const { pawServer } = await import("../src/server.ts");
  const auth = loadSpaceAuth(authDir(pawCotalRoot(space!)), space!);
  if (!auth) throw new Error("--buckets: no signer");
  const creds = await core.mintCreds(auth, core.newIdentity(), "provisioner");
  console.log(JSON.stringify(await core.reconcileSpaceMemoryBuckets({ servers: pawServer(space!), space: space!, creds })));
  process.exit(0);
}
if (process.argv[2] === "--flood") {
  // The backlog a busy space retains: DMs between agents (to an id nobody watches) and #general posts.
  const [, , , space, dmsStr, postsStr] = process.argv;
  await import("../src/broker-guard-nats.ts");
  const { CotalEndpoint, DEV_OWNER, newIdentity } = await import("@cotal-ai/core");
  const { humanEndpointAuth } = await import("../src/addressing.ts");
  const { pawServer } = await import("../src/server.ts");
  const ep = new CotalEndpoint({ space: space!, servers: pawServer(space), ...(await humanEndpointAuth(space!, "operator")), card: { name: "e2e-flood", kind: "endpoint" }, registerPresence: false, consume: false, watchPresence: false });
  ep.on("error", () => {});
  await ep.start();
  const to = `${DEV_OWNER}.${newIdentity().id}`;
  for (let i = 0; i < Number(dmsStr); i++) await ep.unicast(to, `backlog dm ${i} — ${"x".repeat(200)}`);
  for (let i = 0; i < Number(postsStr); i++) await ep.multicast(`backlog post ${i} — ${"y".repeat(120)}`, { channel: "general" });
  await ep.stop();
  process.exit(0);
}
if (process.argv[2] === "--chat") {
  // `paw chat` as it runs on a remote space, `n` times: its own provisioned human inbox (a consuming "you"), the tap of
  // its own channel posts on that endpoint, and the narrow echo tap of its own DMs (`cotal:chat-echo`). Parks until SIGTERM,
  // then quits as chat does (stop, retire the inbox).
  const [, , , space, nStr] = process.argv;
  await import("../src/broker-guard-nats.ts");
  const { CotalEndpoint } = await import("@cotal-ai/core");
  const { prepareHumanInbox } = await import("../src/human-inbox.ts");
  const { startEcho, tapOwnSubject } = await import("../src/chat-own.ts");
  const { humanPeer } = await import("../src/names.ts");
  const { pawServer } = await import("../src/server.ts");
  const server = pawServer(space!);
  const sessions: Array<{ ep: InstanceType<typeof CotalEndpoint>; echo: () => Promise<void>; release: () => Promise<void> }> = [];
  for (let i = 0; i < Number(nStr); i++) {
    const inbox = await prepareHumanInbox(space!, server, ["general"]);
    const { auth } = await inbox.provision();
    const ep = new CotalEndpoint({ space: space!, servers: server, ...auth, card: { name: humanPeer(space!), kind: "endpoint" }, registerPresence: true, consume: true, watchPresence: true });
    ep.on("error", (e: Error) => console.error(`[chat ${i}] ${e.message}`));
    tapOwnSubject(ep, space!, () => {});
    await ep.start();
    const echo = await startEcho(ep, space!, server, () => {}, (e) => console.error(`[chat ${i}] ${e.message}`));
    sessions.push({ ep, echo, release: inbox.release });
  }
  console.log("ready");
  const quit = async () => {
    for (const s of sessions) {
      await s.echo().catch(() => {});
      await s.ep.stop().catch(() => {});
      await s.release().catch((e: Error) => console.error(e.message));
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void quit());
  await new Promise(() => {});
}
if (process.argv[2] === "--keeper") {
  // The keeper tick's duties for a space that is not its own, as `paw global` runs them (src/global.ts): the hang
  // watch's probe of its manager, then the revive / sleep sweep / live record — on this machine's manager.
  const [, , , space] = process.argv;
  await import("../src/broker-guard-nats.ts");
  const { keeperHangwatch, keeperOthers } = await import("../src/global.ts");
  const { closeSharedManagerControls } = await import("../src/control.ts");
  const silent = await keeperHangwatch(() => [space!]);
  await keeperOthers("e2e-keeper-primary", silent);
  await closeSharedManagerControls();
  console.log(JSON.stringify({ silent: [...silent.keys()] }));
  process.exit(0);
}
if (process.argv[2] === "--proxy") {
  // THIS machine's link to the broker: a TCP proxy (TLS passes through) in its own process — the test's own process
  // blocks in spawnSync while helpers dial through it. SIGUSR1 cuts it (every piped socket dropped, new dials refused),
  // SIGUSR2 brings it back; it says "up"/"down" on stdout.
  const [, , , listenStr, targetStr] = process.argv;
  const piped = new Set<Socket>();
  let server: Server | undefined;
  const up = () => {
    if (server) return;
    const s = createServer((client) => {
      const to = netConnect(Number(targetStr), "127.0.0.1");
      piped.add(client);
      piped.add(to);
      const drop = () => {
        client.destroy();
        to.destroy();
        piped.delete(client);
        piped.delete(to);
      };
      client.on("error", drop).on("close", drop);
      to.on("error", drop).on("close", drop);
      client.pipe(to);
      to.pipe(client);
    });
    server = s;
    s.listen({ port: Number(listenStr), host: "::", ipv6Only: false }, () => console.log("up"));
  };
  const down = () => {
    const s = server;
    server = undefined;
    for (const x of piped) x.destroy();
    piped.clear();
    s?.close(() => console.log("down"));
  };
  process.on("SIGUSR1", down);
  process.on("SIGUSR2", up);
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1 << 30); // a cut leaves nothing else holding the loop open
  up();
  await new Promise(() => {});
}
if (process.argv[2] === "--dm-direct") {
  // ANOTHER machine's DM to a sleeper while this machine's link is down: straight to the broker (not the proxy), on the
  // stand-in's own subject, as a sender holding its roster entry publishes it.
  const [, , , space, name, server, ...texts] = process.argv;
  if (!texts.length) throw new Error("--dm-direct: no text to send");
  await import("../src/broker-guard-nats.ts");
  const { CotalEndpoint, DEV_OWNER } = await import("@cotal-ai/core");
  const { humanEndpointAuth } = await import("../src/addressing.ts");
  const { readStandInIdentity } = await import("../src/sleep-state.ts");
  const actor = readStandInIdentity(space!, name!)?.id;
  if (!actor) throw new Error(`--dm-direct: ${name} has no stand-in identity`);
  const ep = new CotalEndpoint({ space: space!, servers: server!, ...(await humanEndpointAuth(space!, "operator")), card: { name: "e2e-elsewhere", kind: "endpoint" }, registerPresence: false, consume: false, watchPresence: false });
  ep.on("error", () => {});
  await ep.start();
  for (const text of texts) await ep.unicast(`${DEV_OWNER}.${actor}`, text);
  await ep.stop();
  process.exit(0);
}

// ── the run ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
const N = Number(process.env.E2E_SLEEPERS ?? 30);
const CHATS = Number(process.env.E2E_CHATS ?? 3);
const WINDOW_S = Number(process.env.E2E_WINDOW_S ?? 60);
const DMS = Number(process.env.E2E_DMS ?? 3000);
const POSTS = Number(process.env.E2E_POSTS ?? 600);
const KEEPER_TICKS = Number(process.env.E2E_KEEPER_TICKS ?? 3);
const CUT_S = Number(process.env.E2E_CUT_S ?? 12);
const CUT_DMS = Number(process.env.E2E_CUT_DMS ?? 3);
const REPORT_ONLY = process.env.E2E_REPORT_ONLY === "1";
/** The bounds. None scales with N: what grows with the sleepers is one stand-in presence each (a presence is its own
 *  principal under auth; cotal gives every endpoint its own connection). */
const MAX_MAILBOX_CONNS = 4;
const MAX_JS_API_PER_S = 1;
const MAX_JS_ERRORS_PER_S = 0.05;
const MAX_CLOSED_PER_MIN_AT_REST = 2;
const MAX_DIALOG_MSGS_PER_S = 5;
/** One control handle for the tick (cotal's `mintControlInstrument` dials an issuer of its own beside the rail), the
 *  sleep sweep's DM-stream cursor read and its status roster read: 4, measured here, where no agent of the space is live.
 *  A space with live opted-in agents adds the sweep's INBOX-lag read (one connection for the batch) — not exercised here
 *  (no claude), so the bound carries it: 5. Main: 9 (three handles, a raw TLS probe), measured with a `--keeper` mode
 *  adapted to main's inline duties (main has no keeperHangwatch/keeperOthers). */
const MAX_KEEPER_CONNS_PER_TICK = 5;
/** D1: from the link's return to the wake trigger — a LIVENESS bound, not an improvement claim. Most of it is the broker
 *  guard's full-jitter redial (CAP_MS 60s, src/broker-guard.ts), so it spreads wide: main 50s once; this branch 4s, 17s,
 *  23s and 48s over four runs (12s cut). Bounded by that cap + one owed read's 15s back-off + 15s of slack: a wake that
 *  still hasn't fired by then is not the jitter. */
const MAX_WAKE_AFTER_LINK_S = 90;
/** E: a DM to a sleeper at rest rides the live watch — its wake is not a backlog read. */
const MAX_WAKE_AT_REST_S = 15;
/** How long a woken seat has to read its DMs, and how long after the last one a duplicate is still waited for. */
const DELIVER_WAIT_MS = 180_000;
const DUP_GRACE_MS = 30_000;
/** B: while the dialog is polled, new traffic keeps arriving (the live fleet never stops), this many DMs + posts every
 *  third poll — the incremental window must read only what is new. */
const B_TRICKLE = { dms: 20, posts: 5 };

const COTAL = process.env.COTAL_BIN ?? "";
if (!COTAL || !existsSync(COTAL)) throw new Error("e2e:mailbox-load needs COTAL_BIN=<cotal-ai package>/dist/cotal.js (see the header)");
const want = JSON.parse(readFileSync(join(REPO, "node_modules/@cotal-ai/cli/package.json"), "utf8")).version as string;
const have = JSON.parse(readFileSync(join(dirname(dirname(COTAL)), "package.json"), "utf8")) as { name: string; version: string };
if (have.name !== "cotal-ai" || have.version !== want) throw new Error(`COTAL_BIN is ${have.name}@${have.version}; the repo pins cotal-ai@${want}`);
const NATS = (() => {
  const pnpm = join(REPO, "node_modules", ".pnpm");
  const d = readdirSync(pnpm).find((x) => x.startsWith(`@eplightning+nats-server-${process.platform}-${process.arch}@`));
  if (!d) throw new Error("no bundled nats-server for the plain PAW_SERVER broker");
  return join(pnpm, d, "node_modules", "@eplightning", `nats-server-${process.platform}-${process.arch}`, "bin", "nats-server");
})();

const tag = `${process.pid}`;
const R = `mload-${tag}`;
const work = realpathSync(mkdtempSync("/tmp/pml-"));
const dir = (...p: string[]) => {
  const d = join(work, ...p);
  mkdirSync(d, { recursive: true });
  return d;
};
const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
const [port, mport, pport, plainPort, webPort] = [await freePort(), await freePort(), await freePort(), await freePort(), await freePort()];
const cert = join(work, "cert.pem");
const key = join(work, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
const remoteRoot = dir("remote");
const localRoot = dir("local");
const agentDir = dir("agent");
execFileSync("git", ["init", "-q"], { cwd: agentDir });
// The claude config the manager's seats read (as e2e:authed-spawn): the cotal-mesh marketplace declared + recorded at
// paw's pin, the org's channel policy allowing the plugin; the fake `claude` runs cotal's seat from it.
const cc = dir("claude");
const stubBin = dir("bin");
{
  const { COTAL_MARKETPLACE, COTAL_MARKETPLACE_URL, PLUGIN_PINS, connectorVersion } = await import("../src/cotal-plugin.ts");
  const sha = PLUGIN_PINS[connectorVersion()];
  if (!sha) throw new Error(`paw pins no cotal-mesh commit for cotal ${connectorVersion()}`);
  const clone = join(cc, "plugins", "marketplaces", COTAL_MARKETPLACE);
  const given = process.env.E2E_COTAL_MESH_CLONE;
  if (given) {
    const head = execFileSync("git", ["-C", given, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (head !== sha) throw new Error(`E2E_COTAL_MESH_CLONE ${given} is at ${head}, not paw's pin ${sha}`);
    cpSync(given, clone, { recursive: true });
  } else {
    mkdirSync(clone, { recursive: true });
    const git = (...a: string[]) => execFileSync("git", ["-C", clone, ...a], { stdio: ["ignore", "ignore", "inherit"], timeout: 300_000 });
    git("init", "-q");
    git("remote", "add", "origin", `ssh://${COTAL_MARKETPLACE_URL.replace(":", "/")}`);
    git("fetch", "-q", "--depth", "1", "origin", sha);
    git("-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD");
  }
  const source = { source: "git", url: COTAL_MARKETPLACE_URL, ref: sha };
  writeFileSync(join(cc, "settings.json"), JSON.stringify({ extraKnownMarketplaces: { [COTAL_MARKETPLACE]: { source } } }), { mode: 0o600 });
  writeFileSync(join(cc, "plugins", "known_marketplaces.json"), JSON.stringify({ [COTAL_MARKETPLACE]: { source, installLocation: clone, lastUpdated: new Date().toISOString() } }), { mode: 0o600 });
  writeFileSync(join(cc, "remote-settings.json"), JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [{ marketplace: COTAL_MARKETPLACE, plugin: "cotal" }] }), { mode: 0o600 });
  symlinkSync(join(REPO, "scripts", "fixtures", "claude-seat-stub.mjs"), join(stubBin, "claude"));
}
const PATH = [stubBin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
const common: NodeJS.ProcessEnv = { PATH, LANG: "en_US.UTF-8", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY_DISABLED: "1", COTAL_NO_PROMPT: "1", NODE_EXTRA_CA_CERTS: cert };
const brokerEnv: NodeJS.ProcessEnv = { ...common, HOME: dir("broker-home"), XDG_CONFIG_HOME: dir("broker-home", ".config"), COTAL_HOME: dir("broker-cotal"), CLAUDE_CONFIG_DIR: dir("broker-claude") };
const env: NodeJS.ProcessEnv = {
  ...common,
  HOME: dir("home"),
  PAW_HOME: dir("paw"),
  PAW_SPACE: `decoy-${tag}`,
  PAW_SERVER: `nats://127.0.0.1:${plainPort}`,
  PAW_RELEASE: "dev",
  PAW_RUNTIME: "pty",
  PAW_CONN_MACHINE: "e2e",
  COTAL_HOME: dir("cotal-home"),
  XDG_CONFIG_HOME: dir("xdg"),
  CLAUDE_CONFIG_DIR: cc,
};
const direct = `tls://localhost:${port}`;
const viaProxy = `tls://localhost:${pport}`;

let fails = 0;
let checks = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  checks++;
  const pass = cond || REPORT_ONLY;
  console.log(`${cond ? "✓" : REPORT_ONLY ? "·" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!pass) fails++;
};
const run = (cmd: string, args: string[], e: NodeJS.ProcessEnv, cwd = work, timeout = 180_000): SpawnSyncReturns<string> => spawnSync(cmd, args, { env: e, cwd, encoding: "utf8", timeout });
const out = (r: SpawnSyncReturns<string>) => `${r.stdout ?? ""}${r.stderr ?? ""}`;
const must = (what: string, r: SpawnSyncReturns<string>) => {
  if (r.status !== 0) throw new Error(`e2e:mailbox-load setup failed — ${what}: ${out(r).trim()}`);
  return r;
};
const paw = (...args: string[]) => run(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], env);
const self = (...args: string[]) => run(process.execPath, [fileURLToPath(import.meta.url), ...args], env, REPO);
const cotal = (...args: string[]) => run(process.execPath, [COTAL, ...args], brokerEnv, remoteRoot);
async function until(what: () => boolean | Promise<boolean>, ms: number, stepMs = 1000): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await what()) return true;
    if (Date.now() >= deadline) return false;
    await pause(stepMs);
  }
}

// ── the broker's own monitoring ─────────────────────────────────────────────────────────────────────────────────────────
type Conn = { cid: number; name?: string; in_msgs: number; out_msgs: number; in_bytes: number; out_bytes: number; start: string; stop?: string; reason?: string; subscriptions_list?: string[] };
const monitor = async <T>(path: string): Promise<T> => {
  const r = await fetch(`http://127.0.0.1:${mport}${path}`);
  if (!r.ok) throw new Error(`monitor ${path}: HTTP ${r.status}`);
  return (await r.json()) as T;
};
const connz = async (): Promise<Conn[]> => (await monitor<{ connections?: Conn[] }>("/connz?limit=100000&subs=1")).connections ?? [];
const closedz = async (): Promise<Conn[]> => (await monitor<{ connections?: Conn[] }>("/connz?state=closed&limit=100000")).connections ?? [];
const jsApi = async (): Promise<{ total: number; errors: number }> => {
  const j = await monitor<{ api?: { total?: number; errors?: number } }>("/jsz");
  if (typeof j.api?.total !== "number") throw new Error(`/jsz carries no api.total: ${JSON.stringify(j).slice(0, 300)}`);
  return { total: j.api.total, errors: j.api.errors ?? 0 };
};
const HUMAN = "cotal:you";
const groupOf = (name: string | undefined): string => {
  const n = name ?? "(unnamed)";
  if (/^cotal:sleeper\d+$/.test(n)) return "cotal:sleeper<i> (stand-ins)";
  return n;
};
const byGroup = (conns: Conn[]): Map<string, Conn[]> => {
  const m = new Map<string, Conn[]>();
  for (const c of conns) m.set(groupOf(c.name), [...(m.get(groupOf(c.name)) ?? []), c]);
  return m;
};
const count = (conns: Conn[], pred: (n: string) => boolean) => conns.filter((c) => pred(c.name ?? "")).length;
const isMailbox = (n: string) => n.startsWith("paw:mailbox@");
const isStandIn = (n: string) => /^cotal:sleeper\d+$/.test(n);
/** The web observer: the one "you" connection that taps the space's planes (src/web.ts webTapSubjects). */
const isWebObserver = (c: Conn) => c.name === HUMAN && (c.subscriptions_list ?? []).some((s) => s === `cotal.${R}.svc.>`);
/** Per-group msgs/s (client → broker) between two /connz snapshots; a connection born in between counts from 0. */
const rates = (a: Conn[], b: Conn[], secs: number): Array<[string, { conns: number; msgsPerS: number; kbPerS: number }]> => {
  const before = new Map(a.map((c) => [c.cid, c]));
  const out = new Map<string, { conns: number; msgs: number; bytes: number }>();
  for (const c of b) {
    const p = before.get(c.cid);
    const g = out.get(groupOf(c.name)) ?? { conns: 0, msgs: 0, bytes: 0 };
    g.conns++;
    g.msgs += c.in_msgs - (p?.in_msgs ?? 0);
    g.bytes += c.in_bytes - (p?.in_bytes ?? 0);
    out.set(groupOf(c.name), g);
  }
  return [...out].map(([k, v]) => [k, { conns: v.conns, msgsPerS: v.msgs / secs, kbPerS: v.bytes / 1024 / secs }] as [string, { conns: number; msgsPerS: number; kbPerS: number }]).sort((x, y) => y[1].msgsPerS - x[1].msgsPerS);
};
/** Connections the broker closed in [t0, t1], by name. */
const closedIn = async (t0: number, t1: number): Promise<Map<string, number>> => {
  const m = new Map<string, number>();
  for (const c of await closedz()) {
    const at = c.stop ? Date.parse(c.stop) : NaN;
    if (Number.isFinite(at) && at >= t0 && at <= t1) m.set(groupOf(c.name), (m.get(groupOf(c.name)) ?? 0) + 1);
  }
  return m;
};
const sum = (m: Map<string, number>) => [...m.values()].reduce((s, v) => s + v, 0);
const fmtMap = (m: Map<string, number>) => [...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v}× ${k}`).join(", ") || "none";
const table = (conns: Conn[]) => [...byGroup(conns)].sort((a, b) => b[1].length - a[1].length).map(([k, v]) => `${v.length}× ${k}`).join(", ");

// ── the processes ───────────────────────────────────────────────────────────────────────────────────────────────────────
const children: ChildProcess[] = [];
let broker: ChildProcess | undefined;
let brokerCmd: { bin: string; args: string[] } | undefined;
const startBroker = async () => {
  const log = openSync(join(work, "nats.log"), "a");
  broker = spawn(brokerCmd!.bin, [...brokerCmd!.args, "-m", String(mport)], { stdio: ["ignore", log, log], detached: true });
  if (!(await until(async () => (await fetch(`http://127.0.0.1:${mport}/varz`).then((r) => r.ok).catch(() => false)), 20_000, 300))) throw new Error("the relaunched broker's monitor never answered");
};
const stopProc = async (p: ChildProcess | undefined, sig: NodeJS.Signals = "SIGTERM") => {
  if (!p?.pid || p.exitCode !== null || p.signalCode !== null) return;
  p.kill(sig);
  await until(() => p.exitCode !== null || p.signalCode !== null, 15_000, 200);
};

/** The link THIS machine dials: a TCP proxy in front of the broker (--proxy), so the test can cut it. */
let proxy: ChildProcess | undefined;
let proxyState = "";
const proxyUp = async () => {
  if (!proxy) {
    proxy = spawn(process.execPath, [fileURLToPath(import.meta.url), "--proxy", String(pport), String(port)], { env, cwd: REPO, stdio: ["ignore", "pipe", "inherit"] });
    proxy.stdout!.on("data", (d) => (proxyState = String(d).trim().split("\n").pop() ?? proxyState));
  } else proxy.kill("SIGUSR2");
  if (!(await until(() => proxyState === "up", 10_000, 100))) throw new Error("the link proxy never came up");
};
const proxyCut = async () => {
  if (!proxy || proxy.exitCode !== null) return;
  proxy.kill("SIGUSR1");
  if (!(await until(() => proxyState === "down", 10_000, 100))) throw new Error("the link proxy never went down");
};

const sleepLog = () => {
  const f = join(env.PAW_HOME!, "spaces", R, "sleep.log");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
};
const standInsUp = () => {
  const d = join(env.PAW_HOME!, "spaces", R, "sleep");
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith(".beacon")).length : 0;
};
/** What the woken seats read: the stub answers each DM it is handed with one `replied <token> to …` line. */
const stubLog = () => {
  const f = join(cc, "claude-seat-stub.log");
  return existsSync(f) ? readFileSync(f, "utf8") : "";
};
const readCount = (token: string) => stubLog().split("\n").filter((l) => l.includes(`: replied ${token} to `)).length;
/** Wait until every token was read once (`allAt`: when, else undefined), then DUP_GRACE_MS more for a second copy;
 *  how many times each was read. */
async function deliveries(tokens: string[]): Promise<{ seen: number[]; allAt?: number }> {
  const all = await until(() => tokens.every((t) => readCount(t) >= 1), DELIVER_WAIT_MS, 500);
  const allAt = all ? Date.now() : undefined;
  await pause(DUP_GRACE_MS);
  return { seen: tokens.map(readCount), ...(allAt ? { allAt } : {}) };
}
const deliveryLine = (tokens: string[], seen: number[]) =>
  `${seen.filter((n) => n === 1).length}/${tokens.length} read once, ${seen.filter((n) => n === 0).length} lost, ${seen.filter((n) => n > 1).length} duplicated (${seen.join(",")})`;
const wokeLine = (name: string, from: number) => new RegExp(`woke ${name} — .*re-delivered (\\d+) DM`).exec(sleepLog().slice(from))?.[1];
const web = (path: string) => fetch(`http://127.0.0.1:${webPort}${path}`);
let wsSocket: Socket | undefined;
const openTab = () =>
  new Promise<void>((resolve, reject) => {
    const s = netConnect(webPort, "127.0.0.1");
    s.once("error", reject);
    s.once("connect", () => {
      s.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${webPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
      s.once("data", (d: Buffer) => (/^HTTP\/1\.1 101/.test(d.toString("latin1")) ? resolve() : reject(new Error(`paw web refused the socket: ${d.toString("latin1").split("\r\n")[0]}`))));
    });
    s.on("data", () => {}); // a tab reads its frames; this one discards them
    wsSocket = s;
  });

const report: string[] = [];
const say = (line: string) => {
  console.log(line);
  report.push(line);
};

try {
  // ── setup: the plain PAW_SERVER broker, the authed broker + its monitor, the proxy, the join ─────────────────────────
  const plain = spawn(NATS, ["-a", "127.0.0.1", "-p", String(plainPort), "-js", "-sd", dir("plain-store")], { stdio: "ignore", detached: true });
  children.push(plain);
  must("cotal up", cotal("up", "--detach", "--no-manager", "--space", R, "--server", direct, "--tls-cert", cert, "--tls-key", key, "--store-dir", join(work, "store")));
  const row = execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .find((l) => /nats-server/.test(l) && l.includes(work) && / -c /.test(l));
  if (!row) throw new Error("cotal up's nats-server is not in the process table");
  const [bpid, bin, ...bargs] = row.trim().split(/\s+/);
  brokerCmd = { bin: bin!, args: bargs };
  process.kill(Number(bpid), "SIGTERM");
  await until(() => !execFileSync("ps", ["-A", "-o", "pid="], { encoding: "utf8" }).split("\n").some((l) => l.trim() === bpid), 10_000, 200);
  await startBroker();
  await proxyUp();
  const exported = join(work, "signer.json");
  must("cotal auth signer", cotal("auth", "signer", "--out", exported));
  mkdirSync(join(localRoot, ".cotal", "auth"), { recursive: true });
  copyFileSync(exported, join(localRoot, ".cotal", "auth", "auth.json"));
  chmodSync(join(localRoot, ".cotal", "auth", "auth.json"), 0o600);
  must("paw mesh add", paw("mesh", "add", R, "--server", viaProxy, "--root", localRoot));
  must("recreate the memory buckets", self("--buckets", R));
  must("the manager + mailbox (paw cotal ps)", paw("cotal", "ps", "--space", R));
  must("seed the sleepers", self("--seed", R, String(N), agentDir));
  const raised = await until(() => standInsUp() >= N, 240_000, 1000);
  if (!raised) throw new Error(`only ${standInsUp()}/${N} stand-ins came up — sleep.log: ${sleepLog().trim().split("\n").slice(-5).join(" | ")}`);
  must("the backlog (DMs + #general posts)", self("--flood", R, String(DMS), String(POSTS)));
  const chat = spawn(process.execPath, [fileURLToPath(import.meta.url), "--chat", R, String(CHATS)], { env, cwd: REPO, stdio: ["ignore", "pipe", openSync(join(work, "chat.log"), "a")] });
  children.push(chat);
  let chatReady = false;
  chat.stdout!.on("data", (d) => (chatReady ||= String(d).includes("ready")));
  if (!(await until(() => chatReady, 180_000, 500))) throw new Error(`the chat sessions never came up — ${readFileSync(join(work, "chat.log"), "utf8").trim().split("\n").slice(-5).join(" | ")}`);
  const webProc = spawn(process.execPath, [join(REPO, "bin", "paw.mjs"), "web", "--space", R, "--port", String(webPort), "--no-open"], { env, cwd: work, stdio: ["ignore", openSync(join(work, "web.log"), "a"), openSync(join(work, "web.log"), "a")] });
  children.push(webProc);
  if (!(await until(async () => (await web("/api/status").then((r) => r.ok).catch(() => false)), 180_000, 1000))) throw new Error(`paw web never answered — ${readFileSync(join(work, "web.log"), "utf8").trim().split("\n").slice(-5).join(" | ")}`);
  await openTab();
  await pause(20_000); // past the sleep host's first sweep and the tab's first roster/reconcile ticks — steady state

  // ── A: at rest ──────────────────────────────────────────────────────────────────────────────────────────────────────
  const a0 = await connz();
  const j0 = await jsApi();
  const t0 = Date.now();
  await pause(WINDOW_S * 1000);
  const a1 = await connz();
  const j1 = await jsApi();
  const t1 = Date.now();
  const secs = (t1 - t0) / 1000;
  const closedA = await closedIn(t0, t1);
  const apiA = (j1.total - j0.total) / secs;
  const errA = (j1.errors - j0.errors) / secs;
  say(`\nA. at rest, ${N} sleepers + ${CHATS} chats + paw web (a tab open), over ${secs.toFixed(0)}s:`);
  say(`  connections: ${a1.length} — ${table(a1)}`);
  say(`  JetStream API: ${apiA.toFixed(2)} req/s (${errA.toFixed(2)} errors/s)`);
  say(`  closed: ${sum(closedA)} in the window (${((sum(closedA) * 60) / secs).toFixed(1)}/min) — ${fmtMap(closedA)}`);
  say(`  msgs/s by name: ${rates(a0, a1, secs).map(([k, v]) => `${k} ${v.msgsPerS.toFixed(2)}`).join(" · ")}`);
  ok(`A1 the mailbox holds ≤ ${MAX_MAILBOX_CONNS} paw:mailbox connections for ${N} sleepers (one shared watch, not one each)`, count(a1, isMailbox) <= MAX_MAILBOX_CONNS, `${count(a1, isMailbox)}`);
  ok(`A2 JetStream API ≤ ${MAX_JS_API_PER_S} req/s at rest with ${N} sleepers (no backlog poll)`, apiA <= MAX_JS_API_PER_S, `${apiA.toFixed(2)} req/s`);
  ok(`A3 JetStream API errors ≤ ${MAX_JS_ERRORS_PER_S}/s at rest`, errA <= MAX_JS_ERRORS_PER_S, `${errA.toFixed(2)}/s`);
  ok(`A4 ≤ ${MAX_CLOSED_PER_MIN_AT_REST} connections closed per minute at rest (no one-shot dial per poll)`, (sum(closedA) * 60) / secs <= MAX_CLOSED_PER_MIN_AT_REST, fmtMap(closedA));
  ok(`A5 one stand-in connection per sleeper`, count(a1, isStandIn) === N, `${count(a1, isStandIn)}`);

  // ── B: the dialog view polled as the company page polls it ─────────────────────────────────────────────────────────
  const dialog = async () => {
    const r = await web(`/api/dialog/sleeper0?limit=300&channel=general`);
    if (!r.ok) throw new Error(`/api/dialog answered ${r.status}: ${await r.text()}`);
    return (await r.json()) as { messages?: unknown[]; error?: string };
  };
  const first = await dialog(); // the first read is whole either way — not what the window measures
  if (first.error) say(`  (the dialog says: ${first.error})`);
  const b0 = await connz();
  const jb0 = await jsApi();
  const tb0 = Date.now();
  for (let poll = 0; Date.now() - tb0 < WINDOW_S * 1000; poll++) {
    if (poll % 3 === 2) must("the trickle during B", self("--flood", R, String(B_TRICKLE.dms), String(B_TRICKLE.posts)));
    await dialog();
    await pause(4000);
  }
  const b1 = await connz();
  const jb1 = await jsApi();
  const bsecs = (Date.now() - tb0) / 1000;
  const obs = (cs: Conn[]) => cs.filter(isWebObserver);
  if (obs(b1).length !== 1) throw new Error(`expected ONE web observer connection, found ${obs(b1).length}`);
  const ob1 = obs(b1)[0]!;
  const ob0 = obs(b0).find((c) => c.cid === ob1.cid);
  const dialogMsgs = (ob1.in_msgs - (ob0?.in_msgs ?? 0)) / bsecs;
  const dialogKb = (ob1.out_bytes - (ob0?.out_bytes ?? 0)) / 1024 / bsecs;
  const apiB = (jb1.total - jb0.total) / bsecs;
  say(`\nB. the dialog view (GET /api/dialog every 4s) over a ${DMS}-DM + ${POSTS}-post backlog, ${B_TRICKLE.dms} DMs + ${B_TRICKLE.posts} posts more every 3rd poll, ${bsecs.toFixed(0)}s:`);
  say(`  the web observer ("you"): ${dialogMsgs.toFixed(1)} msgs/s sent, ${dialogKb.toFixed(1)} KB/s delivered to it; JetStream API ${apiB.toFixed(2)} req/s overall`);
  ok(`B1 the dialog view costs ≤ ${MAX_DIALOG_MSGS_PER_S} msgs/s on the "you" observer (no whole-backlog re-read per poll)`, dialogMsgs <= MAX_DIALOG_MSGS_PER_S, `${dialogMsgs.toFixed(1)} msgs/s`);

  // ── C: the keeper's duties for this space, tick by tick ─────────────────────────────────────────────────────────────
  say(`\nC. the keeper's other-space duties (hang-watch probe, sleep sweep, live record), ${KEEPER_TICKS} ticks:`);
  const perTick: number[] = [];
  for (let i = 0; i < KEEPER_TICKS; i++) {
    const before = new Set((await connz()).map((c) => c.cid));
    const tk0 = Date.now();
    const k = self("--keeper", R);
    if (k.status !== 0) throw new Error(`the keeper pass failed: ${out(k).trim().split("\n").slice(-3).join(" | ")}`);
    const failed = (k.stderr ?? "").split("\n").filter((l) => /failed|didn't answer/.test(l));
    if (failed.length) throw new Error(`the keeper pass logged a failure: ${failed.join(" | ")}`);
    const live = JSON.parse(readFileSync(join(env.PAW_HOME!, "spaces", R, "live.json"), "utf8")) as { at: string };
    if (Date.parse(live.at) < tk0) throw new Error(`the keeper pass didn't record who is live in ${R} (live.json at ${live.at})`);
    await pause(1500); // its closes land
    const tk1 = Date.now();
    const closed = await closedIn(tk0, tk1);
    const born = (await connz()).filter((c) => !before.has(c.cid));
    perTick.push(sum(closed) + born.length);
    say(`  tick ${i + 1}: ${sum(closed) + born.length} connection(s) — closed: ${fmtMap(closed)}${born.length ? `; still open: ${table(born)}` : ""} · ${k.stdout.trim().split("\n").pop()}`);
  }
  ok(`C1 a keeper tick opens ≤ ${MAX_KEEPER_CONNS_PER_TICK} connections to this space's broker`, Math.max(...perTick) <= MAX_KEEPER_CONNS_PER_TICK, perTick.join(", "));

  // ── D: this machine's link cut; another machine DMs a sleeper meanwhile ────────────────────────────────────────────
  const d0 = await connz();
  const humans0 = count(d0, (n) => n === HUMAN);
  const echos0 = count(d0, (n) => n === "cotal:chat-echo");
  say(`\nD. the link cut for ${CUT_S}s — before: ${table(d0)}`);
  const logAt = sleepLog().length;
  await proxyCut();
  await pause(2000);
  const cutTokens = Array.from({ length: CUT_DMS }, (_, i) => `cut${i}x${tag}`);
  must("the DMs from elsewhere", self("--dm-direct", R, "sleeper7", direct, ...cutTokens.map((t) => `reply with just the word: ${t}`)));
  await pause(Math.max(0, CUT_S * 1000 - 2000));
  await proxyUp();
  const tUp = Date.now();
  const waking = join(env.PAW_HOME!, "spaces", R, "sleep", "sleeper7.waking");
  const woke = await until(() => existsSync(waking) || /(wake of|NOT waking|woke) sleeper7\b/.test(sleepLog().slice(logAt)), 120_000, 500);
  const wokeAfter = (Date.now() - tUp) / 1000;
  ok(`D1 a DM that landed while the link was down still triggers its sleeper's wake once the link is back, within ${MAX_WAKE_AFTER_LINK_S}s`, woke && wokeAfter <= MAX_WAKE_AFTER_LINK_S, woke ? `after ${wokeAfter.toFixed(0)}s` : sleepLog().slice(logAt).trim().split("\n").slice(-3).join(" | "));
  const { seen: cutSeen, allAt: cutReadAt } = await deliveries(cutTokens);
  say(`  sleeper7: wake triggered ${wokeAfter.toFixed(0)}s after the link returned; its seat read the ${CUT_DMS} DMs: ${deliveryLine(cutTokens, cutSeen)}${cutReadAt ? `, all read ${((cutReadAt - tUp) / 1000).toFixed(0)}s after the link returned` : ""}; the host said: re-delivered ${wokeLine("sleeper7", logAt) ?? "(no woke line)"} DM(s)`);
  ok(`D1b the woken seat read every DM sent during the cut exactly once (${CUT_DMS}: none lost, none twice)`, cutSeen.every((n) => n === 1), deliveryLine(cutTokens, cutSeen));
  // sleeper7 is awake: its stand-in is retired (N-1 beacons), and its own seat connects under the same name — so the
  // broker sees N `cotal:sleeper<i>` connections, one per name.
  const expectStandIns = N;
  const back = await until(async () => count(await connz(), isStandIn) >= expectStandIns && count(await connz(), (n) => n === HUMAN) >= humans0, 180_000, 2000);
  let worstHumans = 0;
  let worstMailbox = 0;
  for (let i = 0; i < 6; i++) {
    const c = await connz();
    worstHumans = Math.max(worstHumans, count(c, (n) => n === HUMAN));
    worstMailbox = Math.max(worstMailbox, count(c, isMailbox));
    await pause(5000);
  }
  const d1 = await connz();
  say(`  after: ${table(d1)}`);
  const sleeperNames = d1.filter((c) => isStandIn(c.name ?? "")).map((c) => c.name);
  ok(`D2 every stand-in is back after the cut, once each (${N - 1} stand-ins + sleeper7's seat, one connection per name)`, back && sleeperNames.length === expectStandIns && new Set(sleeperNames).size === expectStandIns && standInsUp() === N - 1, `${sleeperNames.length} connections, ${new Set(sleeperNames).size} names, ${standInsUp()} stand-ins`);
  ok(`D3 the "you" connections are as many as before the cut — never two for one process (${humans0})`, worstHumans === humans0 && count(d1, (n) => n === HUMAN) === humans0, `before ${humans0}, at most ${worstHumans} after`);
  ok(`D4 the chat echo taps are as many as before the cut (${echos0})`, count(d1, (n) => n === "cotal:chat-echo") === echos0, `${count(d1, (n) => n === "cotal:chat-echo")}`);
  ok(`D5 the mailbox still holds ≤ ${MAX_MAILBOX_CONNS} paw:mailbox connections after the cut`, worstMailbox <= MAX_MAILBOX_CONNS, `at most ${worstMailbox}`);

  // ── E: a DM to a sleeper at rest — the live watch's wake ────────────────────────────────────────────────────────────
  const eAt = sleepLog().length;
  const restToken = `rest0x${tag}`;
  const te = Date.now();
  must("the DM at rest", self("--dm-direct", R, "sleeper3", direct, `reply with just the word: ${restToken}`));
  const eWoke = await until(() => existsSync(join(env.PAW_HOME!, "spaces", R, "sleep", "sleeper3.waking")) || /(wake of|NOT waking|woke) sleeper3\b/.test(sleepLog().slice(eAt)), 120_000, 250);
  const eWokeAfter = (Date.now() - te) / 1000;
  const { seen: restSeen, allAt: restReadAt } = await deliveries([restToken]);
  say(`\nE. a DM to sleeper3 at rest: wake triggered ${eWoke ? `${eWokeAfter.toFixed(1)}s` : "never"} after the send; its seat read it: ${deliveryLine([restToken], restSeen)}${restReadAt ? `, ${((restReadAt - te) / 1000).toFixed(0)}s after the send` : ""}; the host said: re-delivered ${wokeLine("sleeper3", eAt) ?? "(no woke line)"} DM(s)`);
  ok(`E1 a DM at rest triggers its sleeper's wake within ${MAX_WAKE_AT_REST_S}s`, eWoke && eWokeAfter <= MAX_WAKE_AT_REST_S, eWoke ? `after ${eWokeAfter.toFixed(1)}s` : "never");
  ok(`E2 the woken seat read the DM exactly once`, restSeen[0] === 1, deliveryLine([restToken], restSeen));
} finally {
  wsSocket?.destroy();
  for (const c of children.slice().reverse()) await stopProc(c);
  paw("down", "--space", R);
  await stopProc(proxy);
  await stopProc(broker);
  cotal("down", "--yes");
  const left = execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((l) => (l.includes(R) || l.includes(work)) && !l.includes("e2e-mailbox-load"));
  for (const l of left) {
    try {
      process.kill(Number(l.trim().split(/\s+/)[0]), "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  if (process.env.E2E_KEEP) console.log(`E2E_KEEP: kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
if (process.env.E2E_REPORT) writeFileSync(process.env.E2E_REPORT, report.join("\n") + "\n");
console.log(`\ne2e:mailbox-load — ${checks} checks, ${fails} failure(s)${REPORT_ONLY ? " (E2E_REPORT_ONLY: nothing asserted)" : ""}`);
if (fails) process.exit(1);
