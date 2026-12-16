/**
 * The broker link probe (src/link-probe-broker.ts) and its keeper record (src/broker-link.ts): doctor `broker.link`,
 * `paw mesh probe`. → docs/notes/remote-mesh.md#broker-link-probe
 *
 * Part A, pure + files (this process): failure words, probe targets (a tunnel's local end, the pinned name), bucket math,
 * percentiles, 7-day retention, the hour/24h windows, the summary text, the doctor thresholds (ok/warn/fail, no data said
 * as no data, stale), atomic 0600 writes, doctor's row through checkBrokerLink, `mesh probe` args.
 * Part B, real sockets (a child process, so NODE_EXTRA_CA_CERTS trusts the test certs from its start): fake brokers on
 * 127.0.0.1 — a good INFO+TLS one (ok + ms), one that hangs up after INFO (hung up), one that never answers (no answer,
 * inside the timeout), one with a cert for another name (cert rejected), one that isn't NATS (not a broker), a refused
 * port, a failing DNS lookup; the broker guard sees none of it. A child WITHOUT the CA gets `cert rejected` from the good
 * one (the CA really is what NODE_EXTRA_CA_CERTS adds).
 * Part C, the keeper sweep: a fake clock proves the cap (no probe started past it) and one sweep per minute; a REAL dead
 * broker can't push a real sweep past its cap; only remote spaces run here are probed (a local space and a remote space
 * nobody here uses are skipped); the record lands 0600, re-pointing a record starts a fresh history.
 *
 * Self-isolating: own temp PAW_HOME, own listeners on free ports; never touches a live space.
 *   node scripts/check-broker-link.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SERVERNAME = "broker.test";
let fails = 0;
const sockets = new Set<net.Socket>();
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const throws = (f: () => unknown, re: RegExp): boolean => {
  try {
    f();
    return false;
  } catch (e) {
    return re.test((e as Error).message);
  }
};

const home = realpathSync(mkdtempSync(join(tmpdir(), "paw-brokerlink-")));
process.env.PAW_HOME = join(home, "paw");
process.env.PAW_SPACE = `test-${process.pid}`;
mkdirSync(process.env.PAW_HOME, { recursive: true });

const link = await import("../src/broker-link.ts");
const probe = await import("../src/link-probe-broker.ts");

try {
  if (process.argv[2] === "B") await partB(process.argv[3]!);
  else if (process.argv[2] === "U") await partUntrusted(process.argv[3]!);
  else {
    await partA();
    await runNetParts();
    await partC();
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
process.exit(fails ? 1 : 0);

// ── A ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
async function partA(): Promise<void> {
  const { classifyProbeError, probeTargetOf } = probe;
  ok("A1 ECONNREFUSED → connection refused", classifyProbeError("tcp", { code: "ECONNREFUSED" }) === "connection refused");
  ok("A1 EHOSTUNREACH → no route", classifyProbeError("tcp", { code: "EHOSTUNREACH" }) === "no route");
  ok("A1 a cert code at TLS → cert rejected", classifyProbeError("tls", { code: "ERR_TLS_CERT_ALTNAME_INVALID" }) === "cert rejected" && classifyProbeError("tls", { code: "SELF_SIGNED_CERT_IN_CHAIN" }) === "cert rejected");
  ok("A1 a reset at TLS → hung up", classifyProbeError("tls", { code: "ECONNRESET" }) === "hung up");
  ok("A1 any dns error → dns failed", classifyProbeError("dns", { code: "ENOTFOUND" }) === "dns failed");

  const src = readFileSync(fileURLToPath(new URL("../src/link-probe-broker.ts", import.meta.url)), "utf8");
  const imports = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
  ok("A1 the probe dials raw node sockets only — never nats.js, so the broker guard never counts or trips on it", imports.join() === "node:dns/promises,node:net,node:tls,./connect-diag.ts", imports.join());
  const tun = probeTargetOf({ server: "tls://127.0.0.1:14222", tlsServername: "broker.example" });
  ok("A2 a tunneled record probes its local end, verified as the pinned name", tun.host === "127.0.0.1" && tun.port === 14222 && tun.servername === "broker.example", JSON.stringify(tun));
  const pub = probeTargetOf({ server: "tls://broker.example:4222" });
  ok("A2 a plain record: the URL host is the name", pub.host === "broker.example" && pub.servername === "broker.example");
  ok("A2 an IP with no pinned name: no servername (the cert must carry the IP)", probeTargetOf({ server: "tls://10.0.0.1:4222" }).servername === undefined);

  ok("A3 percentile nearest-rank", link.percentile([10, 20, 30, 40, 50, 60, 70, 80, 90, 100], 90) === 90 && link.percentile([5], 50) === 5 && link.percentile([], 90) === undefined);

  const T = Date.parse("2026-12-16T14:30:00Z");
  const r = (ms: number) => ({ ok: true as const, ms });
  const f = (kind: "hung up" | "no answer") => ({ ok: false as const, kind, ms: 10_000, detail: "x" });
  let s = link.addResults({ server: "tls://b:4222", buckets: [] }, [r(100), r(1500), f("hung up")], T);
  s = link.addResults(s, [r(200)], T + 60_000);
  const b = s.buckets[0]!;
  ok("A4 one bucket per UTC hour", s.buckets.length === 1 && b.hour === "2026-12-16T14", JSON.stringify(s.buckets));
  ok("A4 count, fails by kind, slow >1s", b.count === 4 && b.fails["hung up"] === 1 && b.slow === 1, JSON.stringify(b));
  ok("A4 p50/p90 over the ok probes only", b.p50 === 200 && b.p90 === 1500, `${b.p50}/${b.p90}`);
  s = link.addResults(s, [r(50)], T + 3600_000);
  ok("A4 the next hour opens a new bucket", s.buckets.length === 2 && s.buckets[1]!.hour === "2026-12-16T15");
  const old = link.addResults({ server: "x", buckets: [{ hour: "2026-12-08T13", count: 1, fails: {}, slow: 0, okMs: [1] }, { hour: "2026-12-09T15", count: 1, fails: {}, slow: 0, okMs: [1] }] }, [r(1)], T);
  ok("A5 retention: buckets older than 7 days are dropped", old.buckets.map((x) => x.hour).join() === "2026-12-09T15,2026-12-16T14", old.buckets.map((x) => x.hour).join());

  // 24h like the soak: 4320 probes, 4 failed (2 hung up, 2 no answer), 42 slow
  let day: import("../src/broker-link.ts").LinkStore = { server: "tls://broker.example:4222", buckets: [] };
  const start = Date.parse("2026-12-15T15:00:00Z");
  for (let h = 0; h < 24; h++) {
    const res: import("../src/link-probe-broker.ts").ProbeResult[] = Array.from({ length: 180 }, (_, i) => r(h * 180 + i < 42 ? 1200 : 150 + (i % 50)));
    if (h === 3) res.splice(0, 2, f("hung up"), f("hung up"));
    if (h === 4) res.splice(0, 2, f("no answer"), f("no answer"));
    day = link.addResults(day, res, start + h * 3600_000 + 60_000);
  }
  const now = Date.parse("2026-12-16T14:05:00Z");
  const sum = link.summarize(day.buckets, now, 24 * 3600_000);
  const txt = link.summaryText(sum);
  ok("A6 24h summary: the soak's numbers", txt.startsWith("4/4320 failed (2 hung up, 2 no answer), 42 slow >1s, p50 "), txt);
  ok("A6 the 1h window = this hour + the last (hour buckets)", link.summarize(day.buckets, now, 3600_000).count === 360);
  ok("A6 no probes is said, not a 0", link.summaryText(link.summarizeResults([])) === "no probes");
  ok("A6 every probe failed: no fake latency", link.summaryText(link.summarizeResults([f("no answer")])) === "1/1 failed (1 no answer), no handshake succeeded");

  // thresholds
  const j = (st: import("../src/broker-link.ts").LinkStore | undefined, used = true, at = now) => link.judgeLink(st, at, used);
  ok("A7 a soak-like day (4/4320 = 0.093% failed, 0.97% slow) is under both warn rates → ok", j(day).status === "ok", j(day).fact);
  const bad = link.addResults(day, [f("hung up"), f("hung up"), f("hung up"), f("hung up"), f("hung up")], now);
  ok("A7 >0.1% of a day failed → warn", j(bad).status === "warn", j(bad).fact);
  const slowDay = link.addResults(day, Array.from({ length: 100 }, () => r(1500)), now);
  ok("A7 >2% of a day slow → warn", j(slowDay).status === "warn", j(slowDay).fact);
  const broken = link.addResults({ server: "x", buckets: [] }, [r(100), f("no answer"), f("no answer")], now);
  ok("A7 this hour ≥20% failed with ≥3 probes → fail", j(broken).status === "fail", j(broken).fact);
  const two = link.addResults({ server: "x", buckets: [] }, [f("no answer"), f("no answer")], now);
  ok("A7 under 3 probes is not yet a fail", j(two).status !== "fail", j(two).status);
  ok("A8 no file, space runs here → warn naming the keeper", j(undefined).status === "warn" && /no probes yet/.test(j(undefined).fact));
  ok("A8 no file, nothing here runs it → ok, says why", j(undefined, false).status === "ok" && /doesn't probe it/.test(j(undefined, false).fact));
  ok("A8 stale while used → warn", j(day, true, now + 3600_000).status === "warn" && /stopped probing/.test(j(day, true, now + 3600_000).fact));
  ok("A8 stale and unused → ok, says so", j(day, false, now + 3600_000).status === "ok" && /nothing here runs the space now/.test(j(day, false, now + 3600_000).fact));

  // atomic 0600 write + doctor row
  const sp = "rs-doctor";
  link.writeLinkStore(sp, day);
  const path = link.linkProbePath(sp);
  ok("A9 the record is 0600", (statSync(path).mode & 0o777) === 0o600, (statSync(path).mode & 0o777).toString(8));
  ok("A9 no temp file left behind", readdirSync(join(process.env.PAW_HOME!, "spaces", sp)).join() === "link-probe.json");
  ok("A9 round-trips", link.readLinkStore(sp)?.buckets.length === 24);
  const dc = await import("../src/doctor-checks.ts");
  const mkctx = (procs: Array<{ pid: number; ppid: number; cmd: string }>) =>
    ({ pawHome: process.env.PAW_HOME!, now, procs: () => procs, sh: { psEnv: () => undefined } }) as unknown as import("../src/doctor-checks.ts").DoctorCtx;
  const mailbox = [{ pid: 4242, ppid: 1, cmd: `node /r/bin/paw.ts mailbox --space ${sp}` }];
  const row = dc.checkBrokerLink(mkctx(mailbox), sp)[0]!;
  ok("A10 doctor broker.link: last hour + 24h in one line", row.id === "broker.link" && row.status === "ok" && /· 1h: 0\/360 failed, p50 \d+ms, p90 \d+ms · 24h: 4\/4320 failed \(2 hung up, 2 no answer\), 42 slow >1s/.test(row.fact), row.fact);
  link.writeLinkStore(sp, broken);
  const fr = dc.checkBrokerLink(mkctx(mailbox), sp)[0]!;
  ok("A10 a failing hour → ✕ with the soak command", fr.status === "fail" && /paw mesh probe rs-doctor/.test(fr.command ?? ""), JSON.stringify(fr));
  const none = dc.checkBrokerLink(mkctx([{ pid: 4243, ppid: 1, cmd: "node /r/bin/paw.ts mailbox --space rs-none" }]), "rs-none")[0]!;
  ok("A10 no data: says no data and why", none.status === "warn" && /no probes yet/.test(none.fact), none.fact);
  writeFileSync(path, "{nope");
  const garbled = dc.checkBrokerLink(mkctx([]), sp)[0]!;
  ok("A10 an unreadable record → ✕, never empty", garbled.status === "fail" && /not JSON/.test(garbled.fact), garbled.fact);

  const mesh = await import("../src/commands/mesh.ts");
  const pa = mesh.parseMeshArgs(["probe", "rs", "--n", "5", "--every", "0.5"]);
  ok("A11 mesh probe takes --n/--every", pa.verb === "probe" && pa.probes === 5 && pa.everyS === 0.5);
  ok("A11 --n belongs to mesh probe", throws(() => mesh.parseMeshArgs(["ls", "--n", "5"]), /belong to `paw mesh probe`/));
  ok("A11 --n 0 is refused", throws(() => mesh.parseMeshArgs(["probe", "rs", "--n", "0"]), /positive probe count/));
}

// ── B: real sockets, in a child that trusts the test certs ─────────────────────────────────────────────────────────
function certFor(dir: string, name: string): { cert: string; key: string } {
  const cert = join(dir, `${name}.pem`);
  const key = join(dir, `${name}.key`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", `/CN=${name}`, "-addext", `subjectAltName=DNS:${name}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { cert, key };
}

async function runNetParts(): Promise<void> {
  const dir = join(home, "certs");
  mkdirSync(dir);
  const good = certFor(dir, SERVERNAME);
  const other = certFor(dir, "other.test");
  const bundle = join(dir, "bundle.pem");
  writeFileSync(bundle, readFileSync(good.cert, "utf8") + readFileSync(other.cert, "utf8"));
  const base = { ...process.env };
  delete base.NODE_EXTRA_CA_CERTS;
  for (const [part, env] of [["B", { ...base, NODE_EXTRA_CA_CERTS: bundle }], ["U", base]] as const) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), part, dir], { env, encoding: "utf8", timeout: 120_000 });
    process.stdout.write(r.stdout ?? "");
    if (r.stderr?.trim()) process.stderr.write(r.stderr);
    ok(`part ${part} exited 0`, r.status === 0, `status ${r.status}`);
  }
}

type Behaviour = "good" | "eof" | "silent" | "wrongcert" | "http";
function fakeBroker(dir: string, how: Behaviour): Promise<{ port: number; close: () => void }> {
  const { cert, key } = how === "wrongcert" ? { cert: join(dir, "other.test.pem"), key: join(dir, "other.test.key") } : { cert: join(dir, `${SERVERNAME}.pem`), key: join(dir, `${SERVERNAME}.key`) };
  const srv = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("error", () => {});
    sock.on("close", () => sockets.delete(sock));
    if (how === "silent") return;
    if (how === "http") return void sock.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    sock.write(`INFO {"server_id":"fake","version":"2.10.0","tls_required":true,"auth_required":true}\r\n`);
    if (how === "eof") return void sock.end();
    const t = new tls.TLSSocket(sock, { isServer: true, cert: readFileSync(cert), key: readFileSync(key) });
    t.on("error", () => {});
  });
  return new Promise((res) => srv.listen(0, "127.0.0.1", () => res({ port: (srv.address() as net.AddressInfo).port, close: () => (srv.close(), sockets.forEach((s) => s.destroy())) })));
}
function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => res(p));
    });
  });
}

async function partB(dir: string): Promise<void> {
  const target = (port: number) => probe.probeTargetOf({ server: `tls://127.0.0.1:${port}`, tlsServername: SERVERNAME });
  const servers: Array<{ close: () => void }> = [];
  try {
    const g = await fakeBroker(dir, "good");
    servers.push(g);
    const r1 = await probe.probeBroker(target(g.port), { timeoutMs: 3000 });
    ok("B1 good INFO+TLS broker → ok with ms (CA from NODE_EXTRA_CA_CERTS)", r1.ok && r1.ms >= 0 && r1.ms < 3000, JSON.stringify(r1));
    const e = await fakeBroker(dir, "eof");
    servers.push(e);
    const r2 = await probe.probeBroker(target(e.port), { timeoutMs: 3000 });
    ok("B2 closes after INFO → hung up", !r2.ok && r2.kind === "hung up", JSON.stringify(r2));
    const s = await fakeBroker(dir, "silent");
    servers.push(s);
    const t0 = Date.now();
    const r3 = await probe.probeBroker(target(s.port), { timeoutMs: 1500 });
    const took = Date.now() - t0;
    ok("B3 never answers → no answer, within its timeout", !r3.ok && r3.kind === "no answer" && took < 2500, `${JSON.stringify(r3)} in ${took}ms`);
    const w = await fakeBroker(dir, "wrongcert");
    servers.push(w);
    const r4 = await probe.probeBroker(target(w.port), { timeoutMs: 3000 });
    ok("B4 a cert for another name → cert rejected", !r4.ok && r4.kind === "cert rejected", JSON.stringify(r4));
    const h = await fakeBroker(dir, "http");
    servers.push(h);
    const r5 = await probe.probeBroker(target(h.port), { timeoutMs: 3000 });
    ok("B5 not NATS → not a broker", !r5.ok && r5.kind === "not a broker", JSON.stringify(r5));
    const dead = await freePort();
    const r6 = await probe.probeBroker(target(dead), { timeoutMs: 3000 });
    ok("B6 refused port → connection refused", !r6.ok && r6.kind === "connection refused", JSON.stringify(r6));
    const r7 = await probe.probeBroker({ host: "broker.invalid", port: g.port, servername: SERVERNAME }, { timeoutMs: 3000, lookup: async () => Promise.reject(Object.assign(new Error("getaddrinfo ENOTFOUND broker.invalid"), { code: "ENOTFOUND" })) });
    ok("B7 a failing lookup → dns failed", !r7.ok && r7.kind === "dns failed", JSON.stringify(r7));
    const r8 = await probe.probeBroker({ host: "broker.test", port: g.port, servername: SERVERNAME }, { timeoutMs: 3000, lookup: async () => ({ address: "127.0.0.1" }) });
    ok("B8 a name resolved then dialed → ok", r8.ok, JSON.stringify(r8));

    // C-real: a dead broker under a real sweep cannot push it past its cap
    const sp = "rs-dead";
    const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
    writeRemoteMesh({ space: sp, server: `tls://127.0.0.1:${s.port}`, root: "/r", tlsServername: SERVERNAME, ts: new Date().toISOString() });
    const c0 = Date.now();
    const said = await link.linkProbeSweep((x) => x === sp, { capMs: 2500, gapMs: 200, probeTimeoutMs: 1000 });
    const took2 = Date.now() - c0;
    const st = link.readLinkStore(sp)!;
    ok("C9 a real dead broker: the sweep ends inside its cap", took2 < 2500 + 300, `${took2}ms`);
    ok("C9 … and records what it probed (no answer)", st.buckets[0]?.fails["no answer"] === 2 && st.buckets[0]?.count === 2, JSON.stringify(st.buckets));
    ok("C9 … and says it for the keeper's log", said.length === 1 && /rs-dead: broker link 2\/2 probes failed \(no answer/.test(said[0]!), said.join());
  } finally {
    servers.forEach((s) => s.close());
  }
}

async function partUntrusted(dir: string): Promise<void> {
  const g = await fakeBroker(dir, "good");
  try {
    const r = await probe.probeBroker(probe.probeTargetOf({ server: `tls://127.0.0.1:${g.port}`, tlsServername: SERVERNAME }), { timeoutMs: 3000 });
    ok("U1 without NODE_EXTRA_CA_CERTS the same broker is cert rejected", !r.ok && r.kind === "cert rejected", JSON.stringify(r));
  } finally {
    g.close();
  }
}

// ── C: the keeper sweep, fake clock ─────────────────────────────────────────────────────────────────────────────────
async function partC(): Promise<void> {
  const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
  const ts = new Date().toISOString();
  writeRemoteMesh({ space: "rs-used", server: "tls://127.0.0.1:14222", root: "/r", tlsServername: "broker.example", ts });
  writeRemoteMesh({ space: "rs-idle", server: "tls://idle.example:4222", root: "/r", ts });
  mkdirSync(join(process.env.PAW_HOME!, "spaces", "local-one"), { recursive: true });

  let clock = Date.parse("2026-12-16T14:00:00Z");
  const probed: string[] = [];
  const deps = (over: Partial<import("../src/broker-link.ts").SweepDeps> = {}) => ({
    now: () => clock,
    sleep: async (ms: number) => void (clock += ms),
    probe: async (t: import("../src/link-probe-broker.ts").ProbeTarget) => {
      probed.push(`${t.host}:${t.port}/${t.servername}`);
      clock += 120;
      return { ok: true as const, ms: 120 };
    },
    ...over,
  });
  const used = (s: string) => s === "rs-used" || s === "local-one";
  await link.linkProbeSweep(used, deps());
  ok("C1 only the remote space run here is probed (local + unused remote skipped)", probed.length === 3 && probed.every((p) => p === "127.0.0.1:14222/broker.example"), probed.join(" "));
  ok("C1 the unused remote space gets no record", !existsSync(link.linkProbePath("rs-idle")));
  const st = link.readLinkStore("rs-used")!;
  ok("C2 the record holds the sweep's 3 probes, 0600", st.buckets[0]?.count === 3 && (statSync(link.linkProbePath("rs-used")).mode & 0o777) === 0o600);

  probed.length = 0;
  clock += 20_000;
  await link.linkProbeSweep(used, deps());
  ok("C3 a second sweep inside a minute probes nothing", probed.length === 0, `${probed.length}`);
  clock += 40_000;
  await link.linkProbeSweep(used, deps());
  ok("C3 a minute later it probes again", probed.length === 3 && link.readLinkStore("rs-used")!.buckets[0]!.count === 6, `${probed.length}`);

  // the cap: every probe burns its whole timeout
  probed.length = 0;
  clock += 60_000;
  const t0 = clock;
  await link.linkProbeSweep(used, deps({
    capMs: 25_000,
    probe: async () => {
      probed.push("dead");
      clock += 10_000;
      return { ok: false as const, kind: "no answer" as const, ms: 10_000, detail: "tcp: nothing within 10000ms" };
    },
  }));
  ok("C4 a dead broker: no probe starts past the cap (2 of 3 fit in 25s)", probed.length === 2 && clock - t0 <= 25_000, `${probed.length} probes, ${clock - t0}ms`);

  writeRemoteMesh({ space: "rs-used", server: "tls://127.0.0.1:15222", root: "/r", tlsServername: "broker.example", ts });
  clock += 60_000;
  await link.linkProbeSweep(used, deps());
  const re = link.readLinkStore("rs-used")!;
  ok("C5 a record re-pointed at another broker starts a fresh history", re.server === "tls://127.0.0.1:15222" && re.buckets.reduce((n, b) => n + b.count, 0) === 3, JSON.stringify(re.buckets.map((b) => b.count)));

  const thrown = await link.linkProbeSweep(used, (clock += 60_000, deps({ probe: async () => Promise.reject(new Error("boom")) })));
  ok("C6 a probe that throws is said, never fails the sweep", thrown.length === 1 && /rs-used: broker link probe failed: boom/.test(thrown[0]!), thrown.join());
}
