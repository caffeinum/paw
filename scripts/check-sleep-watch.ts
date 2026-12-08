/**
 * check:sleep-watch — the sleep host's broker calls, counted by a PRIVATE nats-server's own monitor (/jsz), and its one
 * watch across a real reconnect and a real close. The team2027 broker on 2026-12-08: every sleeper's backlog re-read
 * every 15s at 7 JetStream API calls per filter, one of them an error every time (~30 req/s, ~10% errors, 32 sleepers).
 *
 *   R1 a backlog read is 2 API calls (create, delete) and no error, empty or not (a pull per 200 messages is no API call)
 *   R2 it returns exactly what is stored after the cursor, oldest first — across pulls, and past a crashed read's
 *      leftover consumer (another start: refused as taken; the same start, partly delivered) — never fewer, never twice
 *   R3 countOnly is the create's own count
 *   S1 one watch hears a DM to any watched subject; S2 the broker restarts: the reconnect is a gap naming every sleeper,
 *      and a DM after it is heard; S3 a connection that closes (no reconnect left) is re-dialled by the next sync, the gap
 *      said, and a DM after it heard; S4 a re-dial that replaces a connection which was down (not yet reconnected) says
 *      the gap for the sleepers it carried
 *
 * Never 127.0.0.1:4222 or a shared broker: its own nats-server on random ports (NATS_SERVER overrides the binary).
 *   node scripts/check-sleep-watch.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
await import("../src/broker-guard-nats.ts");
const { connect } = await import("@nats-io/transport-node");
const { jetstreamManager, RetentionPolicy, StorageType, AckPolicy, DeliverPolicy } = await import("@nats-io/jetstream");
const { dmStream } = await import("@cotal-ai/core");
const { readFiltered, SleepWatch } = await import("../src/sleep-dial.ts");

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
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise<number>((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => r(p));
    });
  });
async function until(what: () => boolean | Promise<boolean>, ms: number, stepMs = 50): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await what()) return true;
    if (Date.now() >= deadline) return false;
    await pause(stepMs);
  }
}

const [port, mon] = [await freePort(), await freePort()];
const store = mkdtempSync(join(tmpdir(), "pawsleepwatch-"));
let srv: ChildProcess | undefined;
const start = async () => {
  srv = spawn(NATS, ["-a", "127.0.0.1", "-p", String(port), "-m", String(mon), "-js", "-sd", store], { stdio: "ignore" });
  if (!(await until(async () => (await fetch(`http://127.0.0.1:${mon}/varz`).then((r) => r.ok).catch(() => false)), 15_000, 100))) throw new Error(`private nats-server never came up (monitor :${mon})`);
};
const stop = async () => {
  const p = srv;
  if (!p || p.exitCode !== null) return;
  p.kill("SIGTERM");
  await until(() => p.exitCode !== null || p.signalCode !== null, 10_000);
};
const api = async (): Promise<{ total: number; errors: number }> => {
  const j = (await (await fetch(`http://127.0.0.1:${mon}/jsz`)).json()) as { api?: { total?: number; errors?: number } };
  if (typeof j.api?.total !== "number") throw new Error("/jsz carries no api.total");
  return { total: j.api.total, errors: j.api.errors ?? 0 };
};
/** The JetStream API calls (and errors) `fn` makes, by the broker's own count. */
const counted = async <T>(fn: () => Promise<T>): Promise<{ v: T; calls: number; errors: number }> => {
  const a = await api();
  const v = await fn();
  const b = await api();
  return { v, calls: b.total - a.total, errors: b.errors - a.errors };
};

const SPACE = "sleepwatchchk";
const server = `nats://127.0.0.1:${port}`;
try {
  await start();
  const nc = await connect({ servers: server });
  const jsm = await jetstreamManager(nc);
  await jsm.streams.add({ name: dmStream(SPACE), subjects: [`cotal.${SPACE}.inst.>`], retention: RetentionPolicy.Limits, storage: StorageType.Memory });
  const js = jsm.jetstream();
  const quiet = `cotal.${SPACE}.inst.local.quiet.*.*`;
  const busy = `cotal.${SPACE}.inst.local.busy.*.*`;
  for (let i = 0; i < 5; i++) await js.publish(`cotal.${SPACE}.inst.local.other.local.x`, JSON.stringify({ i }));
  for (let i = 0; i < 450; i++) await js.publish(`cotal.${SPACE}.inst.local.busy.local.s${i % 3}`, JSON.stringify({ i }));

  const empty = await counted(() => readFiltered(nc, SPACE, quiet, 0, "pawsl_chk_quiet"));
  ok("R1 an empty backlog read is 2 JetStream API calls (create, delete), no error — it was 7, one an error every time", empty.calls === 2 && empty.errors === 0 && empty.v.msgs.length === 0, `${empty.calls} calls, ${empty.errors} errors`);
  const full = await counted(() => readFiltered(nc, SPACE, busy, 0, "pawsl_chk_busy"));
  const seqs = full.v.msgs.map((m) => m.seq);
  ok("R1 a 450-message read is the same 2 API calls (its 3 pulls are not API requests), no error", full.calls === 2 && full.errors === 0, `${full.calls} calls, ${full.errors} errors`);
  ok("R2 it returns every message after the cursor, oldest first, once", full.v.msgs.length === 450 && seqs.every((s, i) => i === 0 || s > seqs[i - 1]!) && new Set(seqs).size === 450 && (full.v.msgs[449]!.data as { i: number }).i === 449);
  const after = await readFiltered(nc, SPACE, busy, seqs[399]!, "pawsl_chk_busy");
  ok("R2 a cursor mid-stream returns only what is after it", after.msgs.length === 50 && after.msgs[0]!.seq === seqs[400], `${after.msgs.length}`);

  // A crashed read's leftover holding the name: another start (refused as taken), then the same start partly delivered.
  await jsm.consumers.add(dmStream(SPACE), { name: "pawsl_chk_left", filter_subject: busy, deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: 1_000, ack_policy: AckPolicy.None, inactive_threshold: 60_000_000_000, mem_storage: true });
  const past1 = await readFiltered(nc, SPACE, busy, 0, "pawsl_chk_left");
  ok("R2 a leftover consumer with another start is replaced, nothing lost", past1.msgs.length === 450, `${past1.msgs.length}`);
  const cfg = { name: "pawsl_chk_left", filter_subject: busy, deliver_policy: DeliverPolicy.StartSequence, opt_start_seq: 1, ack_policy: AckPolicy.None, inactive_threshold: 60_000_000_000, mem_storage: true };
  await jsm.consumers.add(dmStream(SPACE), cfg);
  const leftover = await js.consumers.get(dmStream(SPACE), "pawsl_chk_left");
  for await (const m of await leftover.fetch({ max_messages: 7, expires: 2000 })) void m; // a crashed read delivered 7
  const past2 = await readFiltered(nc, SPACE, busy, 0, "pawsl_chk_left");
  ok("R2 a leftover with the SAME start that already delivered part is replaced: all 450 still read", past2.msgs.length === 450 && past2.msgs[0]!.seq === seqs[0], `${past2.msgs.length}`);
  const left = await jsm.consumers.list(dmStream(SPACE)).next();
  ok("R2 no read leaves its consumer behind", left.length === 0, left.map((c) => c.name).join());
  const cnt = await counted(() => readFiltered(nc, SPACE, busy, 0, "pawsl_chk_count", true));
  ok("R3 countOnly is the create's own count: 2 calls", cnt.v.pending === 450 && cnt.v.msgs.length === 0 && cnt.calls === 2 && cnt.errors === 0, `${cnt.v.pending} pending, ${cnt.calls} calls`);

  // ── the one watch on a real broker ────────────────────────────────────────────────────────────────────────────────
  const heard: string[] = [];
  const gaps: string[][] = [];
  const names = ["s0", "s1", "s2"];
  const filtersOf = (n: string) => [`cotal.${SPACE}.inst.local.st${n}.*.*`, `cotal.${SPACE}.inst.local.old${n}.*.*`];
  const want = new Map(names.map((n) => [n, filtersOf(n)] as [string, string[]]));
  let reconnects = 3;
  let lastDialled: Awaited<ReturnType<typeof connect>> | undefined;
  const w = new SleepWatch({
    // every dial may reconnect `reconnects` times (S3 sets 0: the restart closes it)
    open: async () => ({ nc: (lastDialled = await connect({ servers: server, maxReconnectAttempts: reconnects, reconnectTimeWait: 200 })), expSec: Infinity }),
    scoped: false,
    onDm: (name, from) => heard.push(`${name}<-${from}`),
    onGap: (g) => gaps.push(g),
  });
  await w.sync(want);
  const dm = (name: string, from: string) => js.publish(`cotal.${SPACE}.inst.local.old${name}.local.snd`, JSON.stringify({ from: { name: from } }));
  await dm("s1", "a");
  ok("S1 one watch hears a DM on a sleeper's old-seat subject", await until(() => heard.includes("s1<-a"), 5000), heard.join());
  await nc.close();
  await stop();
  await start(); // same port: the watch reconnects (the publisher dials afresh)
  ok("S2 a broker restart: the reconnect is a gap naming every sleeper on the watch", await until(() => gaps.length === 1, 20_000) && gaps[0]!.join() === names.join(), JSON.stringify(gaps));
  const nc2 = await connect({ servers: server });
  const js2 = (await jetstreamManager(nc2)).jetstream();
  await (await jetstreamManager(nc2)).streams.add({ name: dmStream(SPACE), subjects: [`cotal.${SPACE}.inst.>`], storage: StorageType.Memory }).catch(() => {});
  await js2.publish(`cotal.${SPACE}.inst.local.sts2.local.snd`, JSON.stringify({ from: { name: "b" } }));
  ok("S2 …and a DM after it is heard", await until(() => heard.includes("s2<-b"), 5000), heard.join());
  reconnects = 0;
  await w.sync(new Map()); // nobody asleep: its connection is let go
  await w.sync(want); // a fresh dial that will not reconnect
  await nc2.close();
  await stop();
  ok("S3 a connection that closes under the watch: its sleepers are not heard", await until(() => !w.watching("s0"), 10_000));
  ok("S3 …(it closes: no reconnect left)", await until(() => !!lastDialled?.isClosed(), 20_000));
  await start();
  const before = w.dials;
  await w.sync(want);
  ok("S3 …the next sync re-dials and says the gap for every one of them", w.dials === before + 1 && w.watching("s0") && gaps.length === 2 && gaps[1]!.join() === names.join(), JSON.stringify(gaps));
  const nc3 = await connect({ servers: server });
  await nc3.publish(`cotal.${SPACE}.inst.local.sts0.local.snd`, JSON.stringify({ from: { name: "c" } }));
  ok("S3 …and a DM after it is heard", await until(() => heard.includes("s0<-c"), 5000), heard.join());
  await w.close();

  // S4 (review finding B1): a remote watch's cred names its sleepers, so a NEW sleeper re-dials it. The link drops; the
  // broker is back before nats.js reconnects the old connection; the re-dial wins and closes the old one, which will never
  // say `reconnect` — the re-dial itself must say the gap, or a DM sent during the drop wakes nobody.
  const g4: string[][] = [];
  const covered = new SleepWatch({
    open: async () => ({ nc: await connect({ servers: server, maxReconnectAttempts: -1, reconnectTimeWait: 60_000 }), expSec: Infinity }),
    scoped: true,
    onDm: (name, from) => heard.push(`${name}<-${from}`),
    onGap: (g) => g4.push(g),
  });
  await covered.sync(new Map([["s0", filtersOf("s0")], ["s1", filtersOf("s1")]]));
  await nc3.close();
  await stop();
  ok("S4 the link drops: the watch's sleepers are not heard", await until(() => !covered.watching("s0"), 10_000));
  await start();
  await covered.sync(new Map([["s0", filtersOf("s0")], ["s1", filtersOf("s1")], ["s2", filtersOf("s2")]]));
  ok("S4 …a new sleeper's re-dial replaces the connection that was down: the gap is said for the sleepers it carried", g4.length === 1 && ["s0", "s1"].every((n) => g4[0]!.includes(n)) && covered.watching("s0") && covered.watching("s2"), JSON.stringify(g4));
  await covered.close();
} finally {
  await stop();
  rmSync(store, { recursive: true, force: true });
}
console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
