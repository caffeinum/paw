/**
 * ONE deadline owns `paw dm --wait-for` (chaos B1 `4-budget`: a `--wait-for 25` dm gave up after 86-89s). Hermetic:
 * no broker, no paw daemons — fake sockets, a fake endpoint and a throwaway PAW_HOME.
 *
 *   G1 the broker guard's fresh-connect backoff waits no longer than the deadline (and still waits without one)
 *   G2 a dial to a broker that accepts and never speaks gives up at the deadline (never below the dial floor),
 *      not at nats.js's 20s; the connection's own timeout is restored after the dial
 *   U1 the publish loop under a budget stops at the deadline — no floor of 6 tries past it — and says
 *      "not confirmed" when an ack may have been lost (passes the chaos refusal vocabulary)
 *   U2 a budget already spent still gets exactly one try
 *   U3 no attempt could have landed (never issued / no stream) → "nothing was sent"
 *   U4 a budgetless send (sendToPeerId) keeps its 6 tries and says so
 *   U5 an ack on a retry succeeds, every try the same msgID
 *   L1 ensure() with a deadline stops queueing on a live holder's lifecycle lock at the deadline (DeadlineError
 *      naming the holder; dm's line says nothing was sent), not after LIFECYCLE_LOCK_HOLD_MS
 *   R1 a seat not on the mesh yet is waited for as long as the budget has left (never below the floors)
 *   R2 one that never shows up: the DM was NOT sent (a NotJoinedError, in the refusal vocabulary)
 *   R3 any failure resolving the target (a spawn the manager didn't answer) says the DM was NOT sent, once
 *   S1-S5 a mesh step that timed out is judged by the link the guard MEASURED (src/dm-wait.ts slowLinkOf): a dial cut
 *      shorter than the link's own dial (a 1.5s link, the deadline's 2s floor) is a slow link — "answers, but slowly …
 *      nothing was sent", never "mesh unreachable"; a fast link gone quiet, a refused broker, an unmeasured one stay
 *      "mesh unreachable"
 *
 *   node scripts/check-dm-deadline.ts
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
const home = realpathSync(mkdtempSync(join(tmpdir(), "paw-dmdeadline-home-")));
const cotalRoot = realpathSync(mkdtempSync(join(tmpdir(), "paw-dmdeadline-cotal-")));
const space = `test-dmdeadline-${process.pid}`;
Object.assign(process.env, { PAW_HOME: home, PAW_COTAL_ROOT: cotalRoot, PAW_SPACE: space, PAW_RELEASE: "dev" });

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const secs = (ms: number) => `${(ms / 1000).toFixed(2)}s`;
const timed = async <T>(fn: () => Promise<T>): Promise<{ ms: number; value?: T; error?: Error }> => {
  const t0 = Date.now();
  try {
    const value = await fn();
    return { ms: Date.now() - t0, value };
  } catch (e) {
    return { ms: Date.now() - t0, error: e as Error };
  }
};
const freePort = () =>
  new Promise<number>((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => r(p));
    });
  });

const G = await import("../src/broker-guard.ts");
let skew = 0;
const nats = await import("@nats-io/transport-node/lib/nats-base-client.js");
G.installBrokerGuard(nats as unknown as Parameters<typeof G.installBrokerGuard>[0], { random: () => 1, log: () => {}, now: () => Date.now() + skew });
const { connect } = await import("@nats-io/transport-node");
const { refusalReason } = await import("../chaos/oracles/vocab.mjs");

try {
  // ── G1: the fresh-connect backoff ends at the deadline ─────────────────────────────────────────────
  const dead = `127.0.0.1:${await freePort()}`;
  const dial = () => connect({ servers: dead, maxReconnectAttempts: 0, timeout: 1000 }).then((c) => c.close());
  for (let i = 0; i < 4; i++) {
    skew += 120_000; // past any backoff: the failures build up without waiting them out
    await dial().catch(() => {});
  }
  // 4 failures, random() = 1 → the next connect would wait the 8s ceiling.
  G.setBrokerDeadline(Date.now() + skew + 1_000);
  const g1 = await timed(dial);
  ok("G1 a fresh connect after failures waits no longer than the deadline", !!g1.error && g1.ms < 2_000, `failed after ${secs(g1.ms)} (the backoff alone was 8s)`);
  G.setBrokerDeadline(undefined);
  const g1b = await timed(dial);
  ok("G1 …without a deadline the backoff still holds the next connect", !!g1b.error && g1b.ms >= 4_000, `failed after ${secs(g1b.ms)}`);

  // ── G2: a silent broker's dial ends at the deadline, not nats.js's 20s ──────────────────────────────
  const silent = net.createServer((s) => s.on("error", () => {})); // accepts, never sends INFO
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  const quiet = `127.0.0.1:${(silent.address() as net.AddressInfo).port}`;
  const dialQuiet = (timeout?: number) => connect({ servers: quiet, maxReconnectAttempts: 0, ...(timeout ? { timeout } : {}) }).then((c) => c.close());
  skew += 120_000;
  G.setBrokerDeadline(Date.now() + skew + 4_000);
  const g2 = await timed(() => dialQuiet());
  ok("G2 a dial to a silent broker gives up at the deadline", !!g2.error && g2.ms >= 3_500 && g2.ms < 5_500, `${secs(g2.ms)} with 4s left (nats.js default: 20s)`);
  skew += 120_000;
  G.setBrokerDeadline(Date.now() + skew - 5_000);
  const g2b = await timed(() => dialQuiet());
  ok("G2 …a dial past the deadline still gets the dial floor, no less", !!g2b.error && g2b.ms >= G.DEADLINE_DIAL_FLOOR_MS - 200 && g2b.ms < G.DEADLINE_DIAL_FLOOR_MS + 1_500, `${secs(g2b.ms)} (floor ${secs(G.DEADLINE_DIAL_FLOOR_MS)})`);
  skew += 120_000;
  G.setBrokerDeadline(Date.now() + skew + 60_000);
  const g2c = await timed(() => dialQuiet(1_500));
  ok("G2 …a dial timeout shorter than the time left is kept", !!g2c.error && g2c.ms < 2_800, `${secs(g2c.ms)} with timeout 1.5s, 60s left`);
  G.setBrokerDeadline(undefined);
  silent.close();

  // ── U: the publish loop ───────────────────────────────────────────────────────────────────────────
  const { unicastResilient, BUDGETLESS_TRIES } = await import("../src/dm.ts");
  const { NotPublishedError } = await import("../src/mesh-publish.ts");
  type Publish = (subject: string, data: string, opts: { msgID: string }) => Promise<{ seq: number }>;
  const fakeEp = (publish: Publish) => ({ space, card: { id: "human.you", name: "you" }, conn: { nc: {}, js: { publish } } });
  const ids: string[] = [];
  const timeoutAfter = (ms: number): Publish => async (_s, _d, o) => {
    ids.push(o.msgID);
    await new Promise((r) => setTimeout(r, ms));
    throw Object.assign(new Error("TIMEOUT"), { name: "TimeoutError" });
  };
  const send = (publish: Publish, budgetMs?: number, deadline?: number) =>
    unicastResilient(fakeEp(publish) as never, "agent.evals", "hi", {
      target: "evals",
      space,
      server: "nats://b:4222",
      ...(budgetMs !== undefined ? { budget: { ms: budgetMs, deadline: deadline ?? Date.now() + budgetMs, space, server: "nats://b:4222" } } : {}),
    });

  ids.length = 0;
  const u1 = await timed(() => send(timeoutAfter(300), 1_500));
  ok("U1 a budgeted send whose acks never come stops at the deadline", !!u1.error && u1.ms >= 1_500 && u1.ms < 2_300, `${secs(u1.ms)}, ${ids.length} tries in a 1.5s budget`);
  ok("U1 …retrying the SAME msgID within it", ids.length >= 2 && new Set(ids).size === 1, `${ids.length} tries, ${new Set(ids).size} ids`);
  ok("U1 …and says the DM is not confirmed (an ack may be lost), never the raw `TIMEOUT`", /the DM to "evals" is not confirmed/.test(u1.error?.message ?? "") && /within 2s \(no answer\)/.test(u1.error?.message ?? "") && !/TIMEOUT/.test(u1.error?.message ?? ""), u1.error?.message);
  ok("U1 …in the chaos refusal vocabulary, naming the agent and the space", refusalReason(u1.error?.message ?? "", "evals") && (u1.error?.message ?? "").includes(space));

  ids.length = 0;
  const u2 = await timed(() => send(timeoutAfter(100), 25_000, Date.now() - 1));
  ok("U2 a budget already spent gets exactly one try (no 6-try floor)", !!u2.error && ids.length === 1 && u2.ms < 600, `${ids.length} tries in ${secs(u2.ms)}`);

  let issued = 0;
  const unsent = await timed(() =>
    send(async () => {
      issued++;
      throw new NotPublishedError("reconnecting - try again shortly");
    }, 1_000),
  );
  ok("U3 never issued (no connection) → nothing was sent", /nothing was sent to "evals"/.test(unsent.error?.message ?? "") && !/not confirmed/.test(unsent.error?.message ?? "") && issued >= 2, unsent.error?.message);
  const noStream = await timed(() => send(async () => Promise.reject(new Error("no responders")), 1_000));
  ok("U3 the broker said no stream takes it → nothing was sent", /nothing was sent to "evals"/.test(noStream.error?.message ?? ""), noStream.error?.message);
  const mixed: Array<() => Error> = [() => Object.assign(new Error("TIMEOUT"), { name: "TimeoutError" }), () => new NotPublishedError("reconnecting - try again shortly")];
  let n = 0;
  const mix = await timed(() => send(async () => Promise.reject(mixed[Math.min(n++, 1)]!()), 1_000));
  ok("U3 one try that may have landed keeps it not confirmed, whatever the later tries said", /is not confirmed/.test(mix.error?.message ?? ""), mix.error?.message);

  ids.length = 0;
  const u4 = await timed(() => send(timeoutAfter(10)));
  ok("U4 a budgetless send tries 6 times and says so", ids.length === BUDGETLESS_TRIES && BUDGETLESS_TRIES === 6 && /in 6 tries/.test(u4.error?.message ?? ""), `${ids.length} tries: ${u4.error?.message}`);

  ids.length = 0;
  let k = 0;
  const u5 = await timed(() =>
    send(async (_s, _d, o) => {
      ids.push(o.msgID);
      if (++k < 3) throw Object.assign(new Error("TIMEOUT"), { name: "TimeoutError" });
      return { seq: 1 };
    }, 10_000),
  );
  ok("U5 an ack on a retry succeeds, the same msgID each try", !u5.error && ids.length === 3 && new Set(ids).size === 1, u5.error?.message ?? `${ids.length} tries`);

  const { budgetWaits, readyId, unresolvedMessage, FRESH_SPAWN_MS, LIVE_AGENT_MS } = await import("../src/dm.ts");
  const w25 = budgetWaits({ ms: 25_000, deadline: Date.now() + 25_000, space, server: "nats://x" });
  ok("R1 a seat not yet on the mesh is waited for as long as the budget has left", w25.liveMs >= 24_000 && w25.freshMs >= 24_000, JSON.stringify(w25));
  const w0 = budgetWaits({ ms: 1_000, deadline: Date.now() - 1, space, server: "nats://x" });
  ok("R1 …never below the fixed floors", w0.liveMs === LIVE_AGENT_MS && w0.freshMs === FRESH_SPAWN_MS, JSON.stringify(w0));
  const r2 = await timed(() => readyId({ getRoster: () => [] } as unknown as Parameters<typeof readyId>[0], "evals", { spawned: false }, { startingMs: 0, stuckMs: 0, liveMs: 300 }));
  ok("R2 a reused seat that never shows up waits its liveMs, then says the DM was NOT sent", r2.ms >= 250 && /did not come up on the mesh within .* the DM was NOT sent/.test(r2.error?.message ?? "") && refusalReason(r2.error?.message ?? "", "evals"), `${secs(r2.ms)}: ${r2.error?.message}`);
  const spawnTimeout = unresolvedMessage(new Error(`paw: couldn't start agent "s3" — space ${space}'s manager didn't answer the spawn request in time`), "s3");
  ok("R3 a failure resolving the target says the DM was NOT sent, in the refusal vocabulary", /the DM to "s3" was NOT sent$/.test(spawnTimeout) && refusalReason(spawnTimeout, "s3"), spawnTimeout);
  const { isManagerLinkDrop } = await import("../src/dm.ts");
  ok(
    "R4 a wake whose first ps met a dropped link is retried within the budget; no manager on the mesh, a spawn timeout and others are not",
    isManagerLinkDrop(new Error("paw: manager isn't answering (read ECONNRESET)")) &&
      isManagerLinkDrop(new Error("paw: manager isn't answering (timeout)")) &&
      isManagerLinkDrop(new Error("paw: manager isn't answering (unavailable: the describe retry for manager could not publish: closed connection)")) &&
      !isManagerLinkDrop(new Error("paw: manager isn't answering (no manager answered)")) &&
      !isManagerLinkDrop(new Error(`paw: couldn't start agent "s3" — space ${space}'s manager didn't answer the spawn request in time`)),
  );
  const said = "paw: nothing was sent to \"s3\" — x";
  ok("R3 …once: a line that already says so is left as is", unresolvedMessage(new Error(said), "s3") === said);

  // ── L1: the lifecycle lock queue ends at the deadline ───────────────────────────────────────────────
  const { ensure, DeadlineError, pawHomeDir } = await import("../src/lifecycle.ts");
  const pawDir = (sp: string) => join(pawHomeDir(), "spaces", sp);
  const { deadlineSpentMessage } = await import("../src/dm-wait.ts");
  const holder = spawn("sleep", ["60"], { stdio: "ignore" });
  try {
    mkdirSync(pawDir(space), { recursive: true });
    writeFileSync(join(pawDir(space), "lifecycle.lock"), String(holder.pid));
    const l1 = await timed(() => ensure({ needMesh: true, space, deadline: Date.now() + 1_500 }));
    ok("L1 ensure() stops queueing on a live holder's lock at the deadline", l1.error instanceof DeadlineError && l1.ms >= 1_400 && l1.ms < 2_500, `${secs(l1.ms)}: ${l1.error?.message}`);
    ok("L1 …naming the space and the holder", new RegExp(`space ${space} is busy — another paw command \\(pid ${holder.pid}\\) still held its lifecycle lock`).test(l1.error?.message ?? ""), l1.error?.message);
    const line = l1.error ? deadlineSpentMessage(l1.error) : "";
    ok("L1 …and dm's line says nothing was sent, in the chaos refusal vocabulary", /; nothing was sent \(PAW_DM_WAIT/.test(line) && refusalReason(line, "evals"), line);
  } finally {
    holder.kill("SIGKILL");
    rmSync(join(pawDir(space), "lifecycle.lock"), { force: true });
  }

  // ── S: a mesh step that times out is judged by the link this process MEASURED, never by the timeout alone ────
  // A fake broker whose INFO and PONG each come `delayMs` late (a downstream latency, as toxiproxy's), or never.
  const { slowLinkOf, meshExpiredMessage, SLOW_DIAL_FACTOR } = await import("../src/dm-wait.ts");
  const fakeBroker = async (o: { delayMs: number; silent?: boolean }) => {
    const socks = new Set<net.Socket>();
    const server = net.createServer((s) => {
      socks.add(s);
      s.on("error", () => {});
      s.on("close", () => socks.delete(s));
      const later = (line: string) => setTimeout(() => !o.silent && !s.destroyed && s.write(line), o.delayMs);
      later('INFO {"server_id":"slow","version":"2.12.0","proto":1,"max_payload":8388608,"headers":true}\r\n');
      let buf = "";
      s.on("data", (d) => {
        buf += d.toString("latin1");
        for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
          if (buf.slice(0, i).startsWith("PING")) later("PONG\r\n");
          buf = buf.slice(i + 2);
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { at: `nats://127.0.0.1:${(server.address() as net.AddressInfo).port}`, o, close: () => (socks.forEach((x) => x.destroy()), server.close()) };
  };
  const dialTo = (at: string) => connect({ servers: at, maxReconnectAttempts: 0 }).then((c) => c.close());
  // a 1.5s link: a dial (INFO + PONG) takes ~3s — more than the 2s a dial past the deadline gets
  const slowB = await fakeBroker({ delayMs: 1_500 });
  try {
    G.setBrokerDeadline(undefined);
    await dialTo(slowB.at);
    const s1 = G.linkSeen(slowB.at);
    ok("S1 the guard measures the slowest dial it completed per broker", (s1?.dialMs ?? 0) >= 2_900 && (s1?.dialMs ?? 0) < 4_500 && G.linkSeen(slowB.at.replace("nats://", ""))?.dialMs === s1?.dialMs, JSON.stringify(s1));
    skew += 120_000;
    G.setBrokerDeadline(Date.now() + skew - 1_000); // spent: this dial gets the floor
    const late = await timed(() => dialTo(slowB.at));
    G.setBrokerDeadline(undefined);
    const s2 = G.linkSeen(slowB.at);
    ok("S2 …and the time a dial that timed out had (past the deadline: the floor)", late.error?.name === "TimeoutError" && s2?.timedOutGivenMs === G.DEADLINE_DIAL_FLOOR_MS, `${late.error?.name}, ${JSON.stringify(s2)}`);
    const slow = slowLinkOf(late.error, s2);
    ok("S3 a dial cut shorter than the link's own measured dial is a SLOW link, not an unreachable mesh", slow !== undefined && slow.dialMs === s2?.dialMs, JSON.stringify(slow));
    const said = meshExpiredMessage({ name: "evals", space, server: slowB.at, budgetMs: 25_000, lastError: late.error, seen: s2 });
    ok(
      "S3 …said as that: it answers but slowly, nothing was sent — never \"mesh unreachable\" — in the refusal vocabulary",
      /answers, but slowly — a connect took 3\.\d+s here; the 25s budget ran out before the dm could finish; nothing was sent to "evals"/.test(said) && !/unreachable/.test(said) && refusalReason(said, "evals"),
      said,
    );
  } finally {
    G.setBrokerDeadline(undefined);
    slowB.close();
  }
  // the timeout toxic: a link that greeted in ms, then accepts and never answers — the 2s it had is evidence
  const flaky = await fakeBroker({ delayMs: 0 });
  try {
    await dialTo(flaky.at);
    flaky.o.silent = true;
    skew += 120_000;
    G.setBrokerDeadline(Date.now() + skew - 1_000);
    const dead = await timed(() => dialTo(flaky.at));
    G.setBrokerDeadline(undefined);
    const seen = G.linkSeen(flaky.at);
    ok("S4 a fast link that stops answering is NOT slow: its timed-out dial had far more than its measured dial", dead.error?.name === "TimeoutError" && slowLinkOf(dead.error, seen) === undefined && (seen?.timedOutGivenMs ?? 0) >= SLOW_DIAL_FACTOR * (seen?.dialMs ?? Infinity), JSON.stringify(seen));
    ok("S4 …it is \"mesh unreachable\", as before", /^paw: mesh unreachable — space /.test(meshExpiredMessage({ space, server: flaky.at, budgetMs: 25_000, lastError: dead.error, seen })));
  } finally {
    G.setBrokerDeadline(undefined);
    flaky.close();
  }
  const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { name: "ConnectionError" });
  ok("S5 a refused broker is unreachable whatever was measured (the proxy-disable shape)", slowLinkOf(refused, { dialMs: 3_000, timedOutGivenMs: 2_000 }) === undefined);
  ok("S5 …a link never measured is too", slowLinkOf(Object.assign(new Error("timeout"), { name: "TimeoutError" }), undefined) === undefined);
  ok("S5 …a read that didn't finish (no error) on a measured slow link is slow", slowLinkOf(undefined, { dialMs: 3_000 })?.dialMs === 3_000);
} finally {
  for (const d of [home, cotalRoot]) rmSync(d, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} failure(s)` : "\nall dm deadline checks passed");
process.exit(fails ? 1 : 0);
