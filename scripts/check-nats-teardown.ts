/**
 * Teardown on a dropped link settles: no CLI exits 13 ("unsettled top-level await") with no paw line.
 *
 * nats-core 3.4.0's `close()` never rejects the PINGs still pending, and `drain()` flushes once more after it. A
 * `drain()`/`flush()` sent while a link is down, whose dial loop then gives up (`maxReconnectAttempts: 0`, as on paw's
 * control rails), waits on a promise nothing holds the event loop for: node drains it and exits 13. The chaos suite saw
 * it as `paw dm` / `paw restart` exiting 13 under nats-down, proxy-disable and reset bursts (B1, B5).
 *
 * Each case runs in its own node process against a fake NATS speaker in that process (no broker, no paw daemons).
 * Dropped link: connect with one subscription, drop the server, tear down `delay` ms into the reconnect window.
 *   T1 the guard (src/broker-guard.ts): a raw `drain()` rejects with ClosedConnectionError and the process exits 0
 *   T2 the guard: a PING the server never answers, then `close()` — the pending `flush()` rejects with
 *      ClosedConnectionError (exits 0); a protocol flush after close rejects at once
 *   T3 no guard, cotal's `drainAndClose` (what src/control.ts + src/human-inbox.ts tear down with): exits 0 within 2s
 *   T4 no guard, raw `drain()` / the T2 flush: still exit 13 — the cases reach nats.js's bug; if one turns green,
 *      nats.js fixed it upstream and T1/T2 no longer prove the guard (re-verify the guard on every nats bump)
 *   T5 a guard install without ClosedConnectionError (a connector hook not re-ported) throws before it wraps anything
 *
 *   node scripts/check-nats-teardown.ts
 */
import { spawnSync } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const DELAYS_MS = [0, 50, 900];

type Mode = "guard-drain" | "guard-close-pending" | "guard-flush-closed" | "drain-and-close" | "raw-drain" | "raw-close-pending";

if (process.argv[2] === "child") {
  await child(process.argv[3] as Mode, Number(process.argv[4]));
} else {
  await parent();
}

async function child(mode: Mode, delayMs: number): Promise<void> {
  if (mode.startsWith("guard-")) await import("../src/broker-guard-nats.ts");
  const { connect } = await import("@nats-io/transport-node");
  const socks = new Set<net.Socket>();
  let mute = false;
  const srv = net.createServer((s) => {
    socks.add(s);
    s.write(`INFO {"server_id":"fake","version":"2.10.0","proto":1,"max_payload":1048576,"headers":true}\r\n`);
    s.on("data", (d) => {
      if (!mute) for (const _ of String(d).matchAll(/PING\r\n/g)) s.write("PONG\r\n");
    });
    s.on("error", () => {});
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as net.AddressInfo;
  const nc = await connect({ servers: `127.0.0.1:${port}`, maxReconnectAttempts: 0 });
  nc.subscribe("x");
  const outcome = async (p: Promise<unknown>) =>
    p.then(
      () => "resolved",
      (e: Error) => `rejected ${e.name}`,
    );
  const report = (result: string, t0: number) => console.log(JSON.stringify({ result, ms: Date.now() - t0, closed: nc.isClosed() }));
  const protocol = (nc as unknown as { protocol: { flush(): Promise<void> } }).protocol;
  if (mode === "guard-close-pending" || mode === "raw-close-pending") {
    mute = true;
    const pending = outcome(nc.flush());
    await new Promise((r) => setTimeout(r, delayMs));
    const t0 = Date.now();
    await nc.close();
    srv.close();
    return report(await pending, t0);
  }
  if (mode === "guard-flush-closed") {
    await nc.close();
    srv.close();
    const t0 = Date.now();
    return report(await outcome(protocol.flush()), t0);
  }
  srv.close();
  for (const s of socks) s.destroy();
  await new Promise((r) => setTimeout(r, delayMs));
  const t0 = Date.now();
  if (mode === "drain-and-close") {
    const { drainAndClose } = await import("@cotal-ai/core");
    return report(await outcome(drainAndClose(nc)), t0);
  }
  report(await outcome(nc.drain()), t0);
}

async function parent(): Promise<void> {
  let failed = 0;
  const ok = (name: string, cond: boolean, detail = "") => {
    console.log(`${cond ? "✓" : "✕"} ${name}${detail ? ` — ${detail}` : ""}`);
    if (!cond) failed++;
  };
  const run = (mode: Mode, delayMs: number) => {
    const r = spawnSync(process.execPath, [SELF, "child", mode, String(delayMs)], { encoding: "utf8", timeout: 30_000 });
    if (r.error) throw new Error(`check-nats-teardown: the ${mode} child (delay ${delayMs}ms) did not run: ${r.error.message}`);
    const line = r.stdout.trim().split("\n").pop() ?? "";
    const parsed = line.startsWith("{") ? (JSON.parse(line) as { result: string; ms: number; closed: boolean }) : undefined;
    return { code: r.status, out: parsed, stderr: r.stderr, detail: `exit ${r.status}${parsed ? `, ${parsed.result} in ${parsed.ms}ms` : ""}${/unsettled top-level await/.test(r.stderr) ? ", unsettled top-level await" : ""}` };
  };

  for (const d of DELAYS_MS) {
    const drain = run("guard-drain", d);
    ok(`T1 guard: raw drain ${d}ms into the window settles`, drain.code === 0 && drain.out?.result === "rejected ClosedConnectionError" && drain.out.closed, drain.detail);
    const pending = run("guard-close-pending", d);
    ok(`T2 guard: a flush left unanswered ${d}ms, then close() — the flush rejects`, pending.code === 0 && pending.out?.result === "rejected ClosedConnectionError" && pending.out.closed, pending.detail);
    const belt = run("drain-and-close", d);
    ok(`T3 drainAndClose ${d}ms into the window settles within 2s`, belt.code === 0 && belt.out?.closed === true && belt.out.ms < 2_000, belt.detail);
    const raw = run("raw-drain", d);
    ok(`T4 unguarded raw drain ${d}ms into the window still strands (the case reaches nats.js's bug)`, raw.code === 13 && /unsettled top-level await/.test(raw.stderr), raw.detail);
    const rawPending = run("raw-close-pending", d);
    ok(`T4 unguarded flush left unanswered ${d}ms, then close(), still strands`, rawPending.code === 13 && /unsettled top-level await/.test(rawPending.stderr), rawPending.detail);
  }
  const closed = run("guard-flush-closed", 0);
  ok("T2 guard: a protocol flush after close() rejects at once", closed.code === 0 && closed.out?.result === "rejected ClosedConnectionError" && closed.out.ms < 100, closed.detail);

  const G = await import("../src/broker-guard.ts");
  const nats = await import("@nats-io/transport-node/lib/nats-base-client.js");
  const bare = { NatsConnectionImpl: nats.NatsConnectionImpl, ProtocolHandler: class {}, TimeoutError: nats.TimeoutError };
  let thrown: Error | undefined;
  try {
    G.installBrokerGuard(bare as unknown as Parameters<typeof G.installBrokerGuard>[0]);
  } catch (e) {
    thrown = e as Error;
  }
  ok("T5 a guard install without ClosedConnectionError throws", /ClosedConnectionError/.test(thrown?.message ?? ""), thrown?.message ?? "no throw");
  ok("T5 … before wrapping anything", !Object.getOwnPropertySymbols(bare.ProtocolHandler).length && !("connect" in bare.ProtocolHandler));

  if (failed) {
    console.error(`check-nats-teardown: ${failed} failed`);
    process.exit(1);
  }
  console.log("check-nats-teardown: all passed");
}
