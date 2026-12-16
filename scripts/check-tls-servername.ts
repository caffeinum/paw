/**
 * A remote space's TLS server name (`tlsServername` on its record, PAW_TLS_SERVERNAME on every connection): dialing a
 * broker at an address its certificate does not name (a tailnet IP) while verifying the certificate as its hostname.
 * → docs/notes/remote-mesh.md#tls-server-name
 *
 * Part A, pure: the env format, the record field, `pinTlsServername` on a connection's options, the seat env.
 * Part B, a REAL TLS broker (a child process, so NODE_EXTRA_CA_CERTS trusts the test CA from its start): a self-signed
 * certificate for `broker.test` ONLY (no IP SAN), nats-server serving it on 127.0.0.1, a throwaway PAW_HOME whose
 * remote record dials `tls://127.0.0.1:<port>` with `tlsServername: broker.test`. The broker is NOT `handshake_first`: like the
 * live one it greets with a plaintext INFO and the client upgrades after it (nats.js startTLS) — the path the name must reach. Through src/broker-guard-nats.ts as
 * every paw process installs it:
 *   B1 cotal's own dial (probeConnect / isReachable with `tls: true`, via dialerFor + withDialedTlsHost) passes
 *   B2 a raw nats.js connect with paw's `tls: {}` (src/server.ts natsTls) passes, and its TLS session verified broker.test
 *   B4 a connection to the pinned server that turns TLS off (`tls: null`) is refused before it dials
 *   B5 paw's step-by-step connect diagnosis verifies the pinned name too (its TLS step is ok)
 *
 * Part C, the control (run first): the same record without `tlsServername` — cotal's dial to the IP fails, and a raw
 * dial fails on the certificate's name (the CA is trusted: the check is real, not switched off).
 *
 * Self-isolating: own temp dirs, own nats-server on a free port; never touches a live space.
 *   node scripts/check-tls-servername.ts        NATS_SERVER overrides the nats-server binary
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkTlsServername, formatTlsNames, parseTlsNames, pinTlsServername, TLS_NAMES_ENV, tlsServernameFor } from "../src/broker-guard.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SERVERNAME = "broker.test";

let fails = 0;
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

if (process.argv[2] === "B") await partB(Number(process.argv[3]));
else if (process.argv[2] === "C") await partC(Number(process.argv[3]));
else await main();
process.exit(fails ? 1 : 0);

async function main(): Promise<void> {
  partA();
  await partARecord();
  await runPartB();
}

function partA(): void {
  ok("A1 env parses tls://host:port=name, keyed case-insensitively", parseTlsNames("tls://100.64.1.2:4222=broker.example").get("100.64.1.2:4222") === "broker.example");
  ok("A1 two entries", parseTlsNames("tls://10.0.0.1:4222=a.example, tls://10.0.0.2:4222=b.example").size === 2);
  ok("A1 empty/unset = no pins", parseTlsNames(undefined).size === 0 && parseTlsNames("").size === 0);
  ok("A2 a nats:// (plaintext) entry is refused", throws(() => parseTlsNames("nats://10.0.0.1:4222=a.example"), /must be tls:\/\/host:port=name/));
  ok("A2 an entry without a port is refused", throws(() => parseTlsNames("tls://10.0.0.1=a.example"), /must be tls:\/\/host:port=name/));
  ok("A2 an IP as the server name is refused", throws(() => parseTlsNames("tls://10.0.0.1:4222=10.0.0.1"), /must be a DNS hostname/));
  ok("A2 a URL as the server name is refused", throws(() => checkTlsServername("https://a.example", "t"), /must be a DNS hostname/));
  ok("A3 records → env: only records naming one", formatTlsNames([{ server: "tls://10.0.0.1:4222", tlsServername: "a.example" }, { server: "tls://b.example:4222" }]) === "tls://10.0.0.1:4222=a.example");

  const names = parseTlsNames("tls://100.64.1.2:4222=broker.example");
  const o1: { servers?: string; tls?: Record<string, unknown> | null } = { servers: "tls://100.64.1.2:4222", tls: { host: "100.64.1.2" } };
  pinTlsServername(o1, names);
  ok("A4 a connect to the pinned server gets tls.servername (cotal's tls.host kept)", o1.tls?.servername === "broker.example" && o1.tls?.host === "100.64.1.2", JSON.stringify(o1.tls));
  const o2: { servers?: string; tls?: Record<string, unknown> | null } = { servers: "TLS://100.64.1.2:4222" };
  pinTlsServername(o2, names);
  ok("A4 no tls block yet → one is made (TLS required)", o2.tls?.servername === "broker.example");
  const o3: { servers?: string[]; tls?: Record<string, unknown> | null } = { servers: ["nats://127.0.0.1:4222"] };
  pinTlsServername(o3, names);
  ok("A4 another server is untouched", o3.tls === undefined);
  ok("A5 the pinned server with TLS turned off is refused", throws(() => pinTlsServername({ servers: "tls://100.64.1.2:4222", tls: null }, names), /turns TLS off/));
  ok("A5 a different explicit servername is refused", throws(() => pinTlsServername({ servers: "tls://100.64.1.2:4222", tls: { servername: "other.example" } }, names), /asks for "other\.example"/));
  ok(
    "A5 a list mixing two pinned names is refused",
    throws(() => pinTlsServername({ servers: "tls://10.0.0.1:4222,tls://10.0.0.2:4222" }, parseTlsNames("tls://10.0.0.1:4222=a.example,tls://10.0.0.2:4222=b.example")), /different TLS server names/),
  );
  ok("A6 tlsServernameFor reads the env for one server", tlsServernameFor("tls://100.64.1.2:4222", { [TLS_NAMES_ENV]: "tls://100.64.1.2:4222=broker.example" }) === "broker.example");
}

/** The record field and `paw mesh add --tls-servername`, in a throwaway PAW_HOME. */
async function partARecord(): Promise<void> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "paw-tlsname-rec-")));
  const saved = process.env.PAW_HOME;
  process.env.PAW_HOME = home;
  try {
    const { readRemoteMesh, writeRemoteMesh } = await import("../src/remote-mesh.ts");
    const mesh = await import("../src/commands/mesh.ts");
    const a = mesh.parseMeshArgs(["add", "rs", "--server", "tls://100.64.1.2:4222", "--root", "/r", "--tls-servername", "broker.example"]);
    ok("A7 mesh add takes --tls-servername", a.tlsServername === "broker.example");
    ok("A7 an IP as --tls-servername is refused", throws(() => mesh.parseMeshArgs(["add", "rs", "--server", "tls://100.64.1.2:4222", "--root", "/r", "--tls-servername", "100.64.1.2"]), /must be a DNS hostname/));
    ok("A7 only add takes it", throws(() => mesh.parseMeshArgs(["set", "rs", "--as", "me", "--tls-servername", "broker.example"]), /belong to `paw mesh add`/));
    writeRemoteMesh({ space: "rs", server: "tls://100.64.1.2:4222", root: "/r", tlsServername: "broker.example", ts: new Date().toISOString() });
    ok("A8 the record keeps tlsServername", readRemoteMesh("rs")?.tlsServername === "broker.example");
    writeFileSync(join(home, "spaces", "rs", "remote-mesh.json"), JSON.stringify({ space: "rs", server: "tls://100.64.1.2:4222", root: "/r", tlsServername: "100.64.1.2", ts: "t" }));
    ok("A8 a record naming an IP as its server name is refused", throws(() => readRemoteMesh("rs"), /must be a DNS hostname/));
  } finally {
    if (saved === undefined) delete process.env.PAW_HOME;
    else process.env.PAW_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  }
}

async function runPartB(): Promise<void> {
  const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));
  const dir = tmp("paw-tlsname-");
  const home = join(dir, "home");
  const root = join(dir, "root");
  mkdirSync(home);
  mkdirSync(root);
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", `/CN=${SERVERNAME}`, "-addext", `subjectAltName=DNS:${SERVERNAME}`, "-keyout", key, "-out", cert,
  ], { stdio: "ignore" });
  const port = await freePort();
  const conf = join(dir, "nats.conf");
  writeFileSync(conf, `listen: 127.0.0.1:${port}\ntls {\n  cert_file: "${cert}"\n  key_file: "${key}"\n}\n`);
  const nats = spawn(natsServer(), ["-c", conf], { stdio: ["ignore", "ignore", "pipe"] });
  let natsErr = "";
  nats.stderr.on("data", (d) => (natsErr += d));
  try {
    await waitPort(port);
    const space = `test-tlsname-${process.pid}`;
    mkdirSync(join(home, "spaces", space), { recursive: true });
    const record = { space, server: `tls://127.0.0.1:${port}`, root, ts: new Date().toISOString() };
    const env: NodeJS.ProcessEnv = { ...process.env, PAW_HOME: home, NODE_EXTRA_CA_CERTS: cert };
    for (const k of Object.keys(env)) if (k.startsWith("COTAL_") || k === TLS_NAMES_ENV) delete env[k];
    const child = (part: string) => {
      const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), part, String(port)], { env, cwd: REPO, encoding: "utf8", timeout: 60_000 });
      process.stdout.write(r.stdout ?? "");
      if (r.stderr?.trim()) process.stderr.write(r.stderr);
      ok(`part ${part} child exited clean`, r.status === 0, `status ${r.status}${r.error ? ` ${r.error.message}` : ""}`);
    };
    writeFileSync(join(home, "spaces", space, "remote-mesh.json"), JSON.stringify(record));
    child("C");
    writeFileSync(join(home, "spaces", space, "remote-mesh.json"), JSON.stringify({ ...record, tlsServername: SERVERNAME }));
    child("B");
  } finally {
    nats.kill("SIGKILL");
    if (fails && natsErr) console.error(natsErr.slice(-2000));
    rmSync(dir, { recursive: true, force: true });
  }
}

async function partB(port: number): Promise<void> {
  const server = `tls://127.0.0.1:${port}`;
  await import("../src/broker-guard-nats.ts");
  ok("B0 the record's tlsServername reached this process's env", process.env[TLS_NAMES_ENV] === `${server}=${SERVERNAME}`, process.env[TLS_NAMES_ENV]);
  const { brokerGuardEnv } = await import("../src/broker-guard-seat.ts");
  ok("B0 and every seat's env", brokerGuardEnv("claude")[TLS_NAMES_ENV] === `${server}=${SERVERNAME}`);

  const core = await import("@cotal-ai/core");
  const probe = await core.probeConnect(server, { tls: true, timeoutMs: 5000 });
  ok("B1 cotal probeConnect(tls: true) to the IP passes, verified as the pinned name", probe.ok === true, JSON.stringify(probe));
  ok("B1 cotal isReachable(tls: true)", (await core.isReachable(server, { tls: true, timeoutMs: 5000 })) === true);

  const { connect } = await import("@nats-io/transport-node");
  const nc = await connect({ servers: server, tls: {}, timeout: 5000, reconnect: false });
  const sock = (nc as unknown as { protocol: { transport: { socket: { servername?: string; authorized?: boolean } } } }).protocol.transport.socket;
  ok("B2 a raw nats.js connect with tls: {} passes", sock.authorized === true, `servername ${sock.servername}`);
  ok("B2 its TLS session named broker.test", sock.servername === SERVERNAME);
  await nc.close();

  let off = "";
  try {
    await connect({ servers: server, tls: null, timeout: 5000, reconnect: false });
  } catch (e) {
    off = (e as Error).message;
  }
  ok("B4 the pinned server with TLS off is refused before it dials", /turns TLS off/.test(off), off.slice(0, 160));

  const { diagnoseConnect } = await import("../src/connect-diag.ts");
  const trace = await diagnoseConnect(server, { stepMs: 5000 });
  const tlsStep = trace.steps.find((s) => s.step === "tls");
  ok("B5 the broker greeted in plaintext first (INFO, then the upgrade — not TLS-first)", trace.steps.find((s) => s.step === "info")?.outcome === "ok" && trace.info?.tlsRequired === true && !trace.tlsFirst);
  ok("B5 the connect diagnosis' TLS step verifies the pinned name", tlsStep?.outcome === "ok", JSON.stringify(trace.steps));
}

/** The control: the same record WITHOUT tlsServername — cotal's dial to the IP is refused by the certificate check. */
async function partC(port: number): Promise<void> {
  const server = `tls://127.0.0.1:${port}`;
  await import("../src/broker-guard-nats.ts");
  ok("C0 no tlsServername on the record → no pin in the env", process.env[TLS_NAMES_ENV] === undefined);
  const core = await import("@cotal-ai/core");
  const probe = await core.probeConnect(server, { tls: true, timeoutMs: 5000 });
  ok("C1 without the pin cotal's dial to the IP fails (the cert names only broker.test)", probe.ok === false, JSON.stringify(probe));
  const { connect } = await import("@nats-io/transport-node");
  let refused = "";
  try {
    const bad = await connect({ servers: server, tls: {}, timeout: 5000, reconnect: false });
    await bad.close();
  } catch (e) {
    refused = `${(e as Error).message} ${((e as Error).cause as Error | undefined)?.message ?? ""}`;
  }
  ok("C2 and a raw nats.js dial is refused by the certificate check itself (trusted CA, wrong name)", /altname|does not match|Hostname\/IP/i.test(refused), refused.slice(0, 160));
}

function natsServer(): string {
  if (process.env.NATS_SERVER) return process.env.NATS_SERVER;
  const pnpm = join(REPO, "node_modules", ".pnpm");
  const d = readdirSync(pnpm).find((x) => x.startsWith(`@eplightning+nats-server-${process.platform}-${process.arch}@`));
  if (!d) throw new Error("no nats-server: set NATS_SERVER");
  return join(pnpm, d, "node_modules", "@eplightning", `nats-server-${process.platform}-${process.arch}`, "bin", "nats-server");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

async function waitPort(port: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const up = await new Promise<boolean>((r) => {
      const c = net.connect(port, "127.0.0.1", () => (c.destroy(), r(true)));
      c.once("error", () => r(false));
    });
    if (up) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`nats-server never listened on ${port}`);
}
