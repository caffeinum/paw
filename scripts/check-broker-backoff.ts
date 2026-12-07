/**
 * The broker guard (src/broker-guard.ts): one stuck or looping client can't hammer the shared broker.
 *
 * Part B, a REAL manager: a private nats-server behind a counting TCP proxy (the proxy parses the NATS
 * protocol and counts, per client PROCESS, every request — PUB/HPUB with a reply subject — and every dial). The
 * manager of a throwaway space dials the proxy. Then nats-server is SIGSTOPped (it stops answering; sockets stay
 * up) for four minutes and SIGCONTed:
 *   B1 the manager's requests in any 60s stay under its budget (PAW_BROKER_REQUESTS_PER_MIN set here), dials too
 *   B2 its request rate FALLS OFF while the broker is silent (last minute well below the first) and logs the hold
 *   B3 after SIGCONT it recovers: its control rail answers `ps` and its log says the broker answers again
 * Part A, hermetic (a fake NATS server in this process, the guard installed here with a fixed random):
 *   A1 backoffMs: 0 for none, 1s floor, doubling ceiling, 60s cap
 *   A2 broker-answered timeouts hold the connection's broker requests (unsent, failing as timeouts) but for
 *      one probe per backoff step; an answer releases them
 *   A3 the per-process request budget: past it nothing is sent, refusals are timeouts naming the budget, one line
 *   A4 a link that flaps right after connecting redials on a growing backoff, not every 2s
 *   A5 fresh connects to a dead address back off too
 *   A6 a link that stayed up past STABLE_MS (fake clock) and then lost its server redials on a growing backoff
 *
 * Self-isolating: its own PAW_HOME, cotal root, space (test-backoff-<pid>), nats-server and PAW_SERVER; COTAL_*
 * from the calling shell are dropped. NATS_SERVER overrides the nats-server binary.
 *   node scripts/check-broker-backoff.ts          (part B here, then part A in a fresh child process)
 *   node scripts/check-broker-backoff.ts A        (part A alone)
 *
 * Two processes because the two parts need different guards on the ONE nats-core copy a process has: part B runs
 * ensure() + ManagerControl in this process, and paw's patched cotal retries read their waits from the guard every paw
 * process installs first (src/broker-guard-nats.ts, as bin/paw.ts does — without it they throw "paw patch: no broker
 * guard in this process", the manager's readiness probe failed and part B died in ensure()); part A installs its own
 * guard with a fixed random, a 40-request budget and a captured log, which a guard already on that copy would replace.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const MANAGER_REQUESTS_PER_MIN = 600;
const MANAGER_DIALS_PER_MIN = 20;
const STOP_MS = 4 * 60_000;

for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
const home = tmp("paw-backoff-home-");
const cotalRoot = tmp("paw-backoff-cotal-");
const jsDir = tmp("paw-backoff-js-");
const space = `test-backoff-${process.pid}`;
Object.assign(process.env, {
  PAW_HOME: home,
  PAW_COTAL_ROOT: cotalRoot,
  PAW_SPACE: space,
  PAW_RELEASE: "dev",
  PAW_RUNTIME: "pty",
  PAW_BROKER_REQUESTS_PER_MIN: String(MANAGER_REQUESTS_PER_MIN),
  PAW_BROKER_DIALS_PER_MIN: String(MANAGER_DIALS_PER_MIN),
});

const NATS =
  process.env.NATS_SERVER ??
  (() => {
    const pnpm = join(REPO, "node_modules", ".pnpm");
    const dir = readdirSync(pnpm).find((d) => d.startsWith(`@eplightning+nats-server-${process.platform}-${process.arch}@`));
    if (!dir) throw new Error("no nats-server: set NATS_SERVER");
    return join(pnpm, dir, "node_modules", "@eplightning", `nats-server-${process.platform}-${process.arch}`, "bin", "nats-server");
  })();

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise<number>((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => r(p));
    });
  });
const until = async <T>(fn: () => Promise<T | undefined> | T | undefined, ms: number, step = 1000): Promise<T | undefined> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(step);
  }
  return undefined;
};

/** Client→server NATS protocol reader: calls `onOp(op, args)` per op, skipping payloads. */
function protocolReader(onOp: (op: string, args: string[]) => void): (chunk: Buffer) => void {
  let buf = Buffer.alloc(0);
  let skip = 0;
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (skip) {
        const n = Math.min(skip, buf.length);
        buf = buf.subarray(n);
        skip -= n;
        if (skip) return;
      }
      const eol = buf.indexOf("\r\n");
      if (eol < 0) return;
      const line = buf.subarray(0, eol).toString("latin1");
      buf = buf.subarray(eol + 2);
      const [op = "", ...args] = line.split(" ").filter(Boolean);
      const OP = op.toUpperCase();
      if (OP === "PUB") skip = Number(args.at(-1)) + 2;
      else if (OP === "HPUB") skip = Number(args.at(-1)) + 2;
      onOp(OP, args);
    }
  };
}
/** Does a PUB/HPUB carry a reply subject (a request)? PUB s [r] n · HPUB s [r] h n */
const replyOf = (op: string, args: string[]): string | undefined => (op === "PUB" ? (args.length === 3 ? args[1] : undefined) : op === "HPUB" ? (args.length === 4 ? args[1] : undefined) : undefined);

/** Events per pid with timestamps. */
class Ledger {
  readonly requests = new Map<number, number[]>();
  readonly dials = new Map<number, number[]>();
  add(map: Map<number, number[]>, pid: number) {
    const l = map.get(pid) ?? [];
    l.push(Date.now());
    map.set(pid, l);
  }
  /** The most events in any 60s window. */
  static peak(ts: number[]): number {
    let best = 0;
    for (let i = 0, j = 0; j < ts.length; j++) {
      while (ts[j]! - ts[i]! >= 60_000) i++;
      best = Math.max(best, j - i + 1);
    }
    return best;
  }
  static between(ts: number[], from: number, to: number): number {
    return ts.filter((t) => t >= from && t < to).length;
  }
}

/** The client process on the other end of a loopback connection to our proxy (this process when it dials itself). */
function clientPid(clientPort: number): number {
  const out = execFileSync("lsof", ["-nP", `-iTCP:${clientPort}`, "-sTCP:ESTABLISHED", "-Fp"], { encoding: "utf8" });
  const pids = [...out.matchAll(/^p(\d+)$/gm)].map((m) => Number(m[1])).filter((p) => p !== process.pid);
  if (!pids.length) return process.pid;
  if (pids.length !== 1) throw new Error(`proxy: client port ${clientPort} maps to processes [${pids.join(", ")}], not exactly one`);
  return pids[0]!;
}

/** A TCP proxy to `target` that counts each client process's requests and dials. */
async function countingProxy(target: number, ledger: Ledger): Promise<{ port: number; close: () => void }> {
  const socks = new Set<net.Socket>();
  const server = net.createServer((client) => {
    socks.add(client);
    let pid = -1;
    try {
      pid = clientPid(client.remotePort!);
    } catch (e) {
      console.error(`    proxy: ${(e as Error).message}`);
    }
    ledger.add(ledger.dials, pid);
    const upstream = net.connect(target, "127.0.0.1");
    socks.add(upstream);
    const read = protocolReader((op, args) => {
      if (replyOf(op, args)) ledger.add(ledger.requests, pid);
    });
    client.on("data", (d) => {
      read(d);
      upstream.write(d);
    });
    upstream.on("data", (d) => client.write(d));
    const end = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", end).on("close", end);
    upstream.on("error", end).on("close", end);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      for (const s of socks) s.destroy();
      server.close();
    },
  };
}

async function partB(): Promise<void> {
  const natsPort = await freePort();
  const nats = spawn(NATS, ["-js", "-p", String(natsPort), "-a", "127.0.0.1", "-sd", jsDir], { stdio: "ignore" });
  const ledger = new Ledger();
  const proxy = await countingProxy(natsPort, ledger);
  process.env.PAW_SERVER = `nats://127.0.0.1:${proxy.port}`;
  const { ensure, managerLogPath, managerProcs, stop } = await import("../src/lifecycle.ts");
  const { ManagerControl } = await import("../src/control.ts");
  const { CAP_MS } = await import("../src/broker-guard.ts");
  const { removeMesh } = await import("@cotal-ai/workspace");
  let stopped = false;
  try {
    const natsUp = await until(
      () =>
        new Promise<true | undefined>((r) => {
          const c = net.createConnection(natsPort, "127.0.0.1", () => (c.end(), r(true)));
          c.on("error", () => r(undefined));
        }),
      20_000,
      200,
    );
    if (!natsUp) throw new Error(`nats-server never came up on ${natsPort}`);
    await ensure({ needMesh: true, needManager: true, space });
    const [manager, ...more] = managerProcs(space);
    if (!manager || more.length) throw new Error(`expected one manager for ${space}, found [${managerProcs(space).join(", ")}]`);
    await sleep(20_000);
    const t0 = Date.now();
    await sleep(60_000);
    const reqs = () => ledger.requests.get(manager) ?? [];
    const baseline = Ledger.between(reqs(), t0, Date.now());
    console.log(`    manager pid ${manager}: ${baseline} requests in the minute before the broker stops`);

    nats.kill("SIGSTOP");
    stopped = true;
    const s0 = Date.now();
    for (let t = 0; t < STOP_MS; t += 30_000) {
      await sleep(30_000);
      console.log(`    broker stopped ${Math.round((Date.now() - s0) / 1000)}s: ${Ledger.between(reqs(), Date.now() - 30_000, Date.now())} requests in the last 30s`);
    }
    const s1 = Date.now();
    const firstMin = Ledger.between(reqs(), s0, s0 + 60_000);
    const lastMin = Ledger.between(reqs(), s1 - 60_000, s1);
    nats.kill("SIGCONT");
    stopped = false;

    const log = () => readFileSync(managerLogPath(space), "utf8");
    ok("B2 the manager's request rate falls off while the broker is silent", lastMin < firstMin && lastMin <= 60, `first minute ${firstMin}, last minute ${lastMin}, before the stop ${baseline}`);
    ok("B2 the manager logs that it holds its broker requests", log().includes("paw broker guard: ⚠"), log().split("\n").find((l) => l.includes("paw broker guard: ⚠")));

    const ctl = new ManagerControl(space, process.env.PAW_SERVER);
    const back = await until(async () => ((await ctl.ps().catch(() => ({ ok: false }))).ok ? true : undefined), 180_000, 5_000);
    await ctl.close();
    ok("B3 after SIGCONT the manager's control rail answers again", back === true);
    // The rail that answered `ps` is not the connection the guard held: that one comes back on its own redial (or
    // probe), so the line may follow the answer. Measured over 9 runs on 8d991be: 0-2s after SIGCONT (read at the
    // instant ps answered it was missing in 3 of 9 — this check's race, not paw's). Bounded by what the guard
    // allows a held connection: one backoff step at its cap (CAP_MS) plus one dial (NATS_DIAL_TIMEOUT_MS, 20s).
    const flowBound = CAP_MS + 20_000;
    const flowLine = () => log().split("\n").find((l) => /paw broker guard: ✓ .* (answers again|reconnected)/.test(l));
    const again = await until(flowLine, Math.max(0, s1 + flowBound - Date.now()), 500);
    ok("B3 the manager logs that broker requests flow again", !!again, again ? `${Math.round((Date.now() - s1) / 1000)}s after SIGCONT — ${again}` : `none within ${flowBound / 1000}s of SIGCONT`);

    for (const [pid, ts] of ledger.requests) console.log(`    pid ${pid}${pid === manager ? " (manager)" : ""}: ${ts.length} requests, peak ${Ledger.peak(ts)}/60s`);
    for (const [pid, ts] of ledger.dials) console.log(`    pid ${pid}${pid === manager ? " (manager)" : ""}: ${ts.length} dials, peak ${Ledger.peak(ts)}/60s`);
    ok("B1 the manager's requests never exceed its budget in any 60s", Ledger.peak(reqs()) <= MANAGER_REQUESTS_PER_MIN, `peak ${Ledger.peak(reqs())} ≤ ${MANAGER_REQUESTS_PER_MIN}`);
    const dials = ledger.dials.get(manager) ?? [];
    ok("B1 the manager's dials never exceed its budget in any 60s", Ledger.peak(dials) <= MANAGER_DIALS_PER_MIN, `peak ${Ledger.peak(dials)} ≤ ${MANAGER_DIALS_PER_MIN}`);
  } finally {
    if (stopped) nats.kill("SIGCONT");
    await stop({ space }).catch((e) => console.error("stop:", (e as Error).message));
    removeMesh(space);
    proxy.close();
    nats.kill("SIGTERM");
    delete process.env.PAW_SERVER;
  }
}

/** A fake NATS server: greets, answers PING, records requests; `answer` replies to them; `flapMs` drops each link. */
async function fakeNats(o: { flapMs?: number } = {}) {
  const state = { answer: false, refuse: false, requests: 0, accepts: 0, acceptedAt: [] as number[], sockets: new Set<net.Socket>() };
  const server = net.createServer((s) => {
    state.accepts++;
    state.acceptedAt.push(Date.now());
    if (state.refuse) return void s.destroy();
    state.sockets.add(s);
    s.on("error", () => {});
    s.on("close", () => state.sockets.delete(s));
    s.write('INFO {"server_id":"check","version":"2.12.0","proto":1,"max_payload":8388608,"headers":true}\r\n');
    const subs: Array<{ re: RegExp; sid: string }> = [];
    s.on(
      "data",
      protocolReader((op, args) => {
        if (op === "PING") {
          s.write("PONG\r\n");
          if (o.flapMs) setTimeout(() => s.destroy(), o.flapMs);
        } else if (op === "SUB") {
          const subject = args[0]!;
          const re = new RegExp(`^${subject.replace(/\./g, "\\.").replace(/\*/g, "[^.]+").replace(/>$/, ".+")}$`);
          subs.push({ re, sid: args.at(-1)! });
        } else {
          const reply = replyOf(op, args);
          if (!reply) return;
          state.requests++;
          const sub = state.answer ? subs.find((x) => x.re.test(reply)) : undefined;
          if (sub) s.write(`MSG ${reply} ${sub.sid} 2\r\nok\r\n`);
        }
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    state,
    port: (server.address() as net.AddressInfo).port,
    close: () => {
      for (const s of state.sockets) s.destroy();
      server.close();
    },
  };
}

async function partA(): Promise<void> {
  const G = await import("../src/broker-guard.ts");
  ok("A1 no failures, no wait", G.backoffMs(0) === 0);
  ok("A1 the first retry waits the floor", G.backoffMs(1, () => 0.7) === G.FLOOR_MS);
  ok("A1 the ceiling doubles", G.backoffMs(3, () => 1) === 4 * G.FLOOR_MS && G.backoffMs(3, () => 0) === G.FLOOR_MS);
  ok("A1 capped at 60s", G.backoffMs(40, () => 1) === G.CAP_MS && G.backoffMs(40, () => 0) === G.FLOOR_MS);
  let budgetErr = "";
  try {
    G.budgetFromEnv({ X: "0" }, "X", 1);
  } catch (e) {
    budgetErr = (e as Error).message;
  }
  ok("A1 a bad budget in the environment throws", /positive whole number/.test(budgetErr), budgetErr);

  const lines: string[] = [];
  const REQUESTS = 40;
  let skew = 0;
  const nats = await import("@nats-io/transport-node/lib/nats-base-client.js");
  const guard = G.installBrokerGuard(nats as unknown as Parameters<typeof G.installBrokerGuard>[0], { requestsPerMin: REQUESTS, dialsPerMin: 30, random: () => 1, log: (l) => lines.push(l), now: () => Date.now() + skew });
  ok("A guard installed once per nats copy", G.installBrokerGuard(nats as unknown as Parameters<typeof G.installBrokerGuard>[0]) === guard);
  const { connect } = await import("@nats-io/transport-node");

  const fake = await fakeNats();
  const nc = await connect({ servers: `127.0.0.1:${fake.port}`, maxReconnectAttempts: 0 });
  const kv = async () => {
    try {
      await nc.request("$KV.check.key", "x", { timeout: 200 });
      return "answered";
    } catch (e) {
      return (e as Error).name === "TimeoutError" ? ((e as Error).cause ? "held" : "timeout") : `error ${(e as Error).message}`;
    }
  };
  const results: string[] = [];
  const a2 = Date.now();
  while (Date.now() - a2 < 12_000) results.push(await kv());
  const sentWhileSilent = fake.state.requests;
  ok("A2 three broker timeouts hold the connection's broker requests", results.slice(0, 3).every((r) => r === "timeout") && results.filter((r) => r === "held").length > 20, `${results.length} calls: ${results.filter((r) => r === "timeout").length} sent and timed out, ${results.filter((r) => r === "held").length} held unsent`);
  ok("A2 held, only one probe per backoff step reaches the broker", sentWhileSilent <= 3 + 4, `${sentWhileSilent} requests sent in 12s (3 + probes at +1s, +2s, +4s, +8s)`);
  ok("A2 the hold is said once", lines.filter((l) => l.includes("paw broker guard: ⚠")).length === 1, lines.find((l) => l.includes("⚠")));
  fake.state.answer = true;
  const released = await until(async () => ((await kv()) === "answered" ? true : undefined), 20_000, 0);
  ok("A2 an answer to the next probe releases the hold", released === true && lines.some((l) => /✓ .* answers again/.test(l)), lines.find((l) => l.includes("answers again")));
  const before = fake.state.requests;
  const flowing = await Promise.all([kv(), kv(), kv()]);
  ok("A2 requests flow again", flowing.every((r) => r === "answered") && fake.state.requests === before + 3, flowing.join(", "));

  const spentBefore = fake.state.requests;
  const outcomes = await Promise.all(
    Array.from({ length: 100 }, () =>
      nc.request("svc.echo", "x", { timeout: 300 }).then(
        () => "answered",
        (e: Error) => (e.name === "TimeoutError" && String((e.cause as Error | undefined)?.message).includes("request budget") ? "refused" : `other ${e.message}`),
      ),
    ),
  );
  const answered = outcomes.filter((r) => r === "answered").length;
  ok("A3 past the budget nothing more is sent", fake.state.requests <= REQUESTS && fake.state.requests - spentBefore === answered, `${fake.state.requests} requests sent in this minute, budget ${REQUESTS}`);
  ok("A3 the rest fail as timeouts naming the budget", outcomes.filter((r) => r === "refused").length === 100 - answered && answered < 100, `${answered} answered, ${100 - answered} refused`);
  ok("A3 the spent budget is said once", lines.filter((l) => l.includes("request budget spent")).length === 1, lines.find((l) => l.includes("budget spent")));
  await nc.close();
  fake.close();

  const flap = await fakeNats({ flapMs: 100 });
  const fc = await connect({ servers: `127.0.0.1:${flap.port}`, maxReconnectAttempts: -1 });
  await sleep(20_000);
  const gaps = flap.state.acceptedAt.slice(1).map((t, i) => t - flap.state.acceptedAt[i]!);
  ok("A4 a flapping link redials on a growing backoff", flap.state.accepts <= 6 && gaps.length >= 3 && gaps.at(-1)! > 3_000, `${flap.state.accepts} dials in 20s, gaps ${gaps.map((g) => `${(g / 1000).toFixed(1)}s`).join(" ")}`);
  await fc.close().catch(() => {});
  flap.close();

  const steady = await fakeNats();
  const sc = await connect({ servers: `127.0.0.1:${steady.port}`, maxReconnectAttempts: -1 });
  skew += G.STABLE_MS + 1_000;
  steady.state.refuse = true;
  const killedAt = steady.state.acceptedAt.length;
  for (const s of steady.state.sockets) s.destroy();
  await sleep(20_000);
  const redials = steady.state.acceptedAt.slice(killedAt);
  const redialGaps = redials.slice(1).map((t, i) => t - redials[i]!);
  ok("A6 a stable link that loses its server redials on a growing backoff, not every second", redials.length <= 6 && redialGaps.length >= 3 && redialGaps.at(-1)! > 3_000, `${redials.length} redials in 20s, gaps ${redialGaps.map((g) => `${(g / 1000).toFixed(1)}s`).join(" ")}`);
  await sc.close().catch(() => {});
  steady.close();

  const dead = await freePort();
  const attempts: number[] = [];
  const a5 = Date.now();
  while (Date.now() - a5 < 15_000) {
    attempts.push(Date.now());
    await connect({ servers: `127.0.0.1:${dead}`, maxReconnectAttempts: 0, timeout: 500 }).then((c) => c.close(), () => {});
  }
  ok("A5 fresh connects to a dead address back off", attempts.length <= 6, `${attempts.length} connects in 15s`);
}

const partAOnly = process.argv[2] === "A";
try {
  if (partAOnly) await partA();
  else {
    if (!existsSync(NATS)) throw new Error(`no nats-server at ${NATS}`);
    await import("../src/broker-guard-nats.ts"); // what every paw process installs before anything dials
    await partB();
    const a = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "A"], { stdio: "inherit", env: process.env });
    if (a.status !== 0) {
      console.log(`✗ part A (its own process) exited ${a.status ?? a.signal}`);
      fails++;
    }
  }
} finally {
  for (const d of [home, cotalRoot, jsDir]) rmSync(d, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} failure(s)` : "\nall broker backoff checks passed");
process.exit(fails ? 1 : 0);
