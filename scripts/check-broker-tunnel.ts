/**
 * A remote space's WireGuard broker tunnel (record `tunnel`, src/broker-tunnel-spec.ts + src/broker-tunnel.ts).
 * → docs/notes/remote-mesh.md#wireguard-tunnel
 *
 * Part A, pure: the record field and its rules (absolute config path, host:port target, server = tls://127.0.0.1:<port>,
 * a TLS server name required), `paw mesh add` flag pairing, the config's mode/owner check (0644 refused with the chmod,
 * 0600 passes), the generated wireproxy config (the WireGuard config by PATH only), key redaction, the hub's supervisor
 * text unchanged by the shared supervisorScript; a MALFORMED key (wireproxy's "invalid base64 string: <key>") redacted by
 * redactKeys and by the sed filter between wireproxy and the log; `mesh log -n`; a tunneled space refuses sandboxed
 * seats (sandboxTunnelPort) and kit seats (kitLaunch: --tls-servername), and `mesh add` lists only kit agents whose kit
 * predates that flag.
 *
 * Part B, supervision (a child process, so NODE_EXTRA_CA_CERTS trusts the test CA): a fake broker on 127.0.0.1 that
 * greets with a plaintext NATS INFO then upgrades to TLS with a certificate for `broker.test` only; a fake `wireproxy`
 * (PAW_WIREPROXY) that reads the generated config and forwards BindAddress → Target as plain TCP. Asserts:
 *   B1 ensureBrokerTunnel starts the supervisor + client; the probe gets INFO and TLS verified as broker.test
 *   B2 a second ensure adopts ("running"), starts nothing
 *   B3 the client killed → the supervisor restarts it (new pid, a logged exit), the tunnel answers again
 *   B4 the record's target changed → the tunnel is restarted onto the new config
 *   B5 the far side dead → the keeper sweep counts misses and kills the client on the 3rd; the supervisor restarts it
 *   B6 a missing supervisor (space daemons "up") → the sweep starts the tunnel again; a space "down" → left alone
 *   B7 the tunnel port held by a foreign listener → ensure refuses, naming the port
 *   B8 a 0640 config / no binary → ensure refuses before starting anything
 *   B9 stopBrokerTunnel → no process left
 *   B10 tunnel.log is 0600; a second space on the SAME WireGuard config is refused while the first runs (one peer, one client)
 *   B11 a wireproxy that dies printing a malformed key: the key never reaches tunnel.log nor ensure's error
 *   B12 the tunnel's gateway relay (sandboxed seats) runs supervised beside it, waiting while no VM network is up
 *   B13 a missing gateway relay → the sweep starts it again; B9 covers its stop
 *   B14 a gateway relay on another port than the tunnel's → stopped and started fresh (adopt checks --port)
 *   B15 `paw mesh rm` refuses while the gateway relay alone still runs
 *   B16 the sweep's gateway start waits for the space's start.lock (ensure's starter holds it)
 *
 *   node scripts/check-broker-tunnel.ts
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "@cotal-ai/core";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SERVERNAME = "broker.test";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const throws = async (f: () => unknown, re: RegExp): Promise<string | false> => {
  try {
    await f();
    return false;
  } catch (e) {
    const m = (e as Error).message;
    return re.test(m) ? m : false;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = (p: string) => realpathSync(mkdtempSync(join(tmpdir(), p)));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

if (process.argv[2] === "B") await partB(process.argv[3]!, process.argv[4]!, process.argv[5]!);
else await main();
process.exit(fails ? 1 : 0);

async function main(): Promise<void> {
  const dir = tmp("paw-tunnel-a-");
  process.env.PAW_HOME = join(dir, "home");
  try {
    await partA(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const b = tmp("paw-tunnel-b-");
  try {
    const key = join(b, "key.pem");
    const cert = join(b, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
      "-subj", `/CN=${SERVERNAME}`, "-addext", `subjectAltName=DNS:${SERVERNAME}`, "-keyout", key, "-out", cert,
    ], { stdio: "ignore" });
    const env: NodeJS.ProcessEnv = { ...process.env, PAW_HOME: join(b, "home"), NODE_EXTRA_CA_CERTS: cert };
    for (const k of Object.keys(env)) if (k.startsWith("COTAL_") || k === "PAW_TLS_SERVERNAME" || k === "PAW_WIREPROXY") delete env[k];
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "B", b, key, cert], { env, cwd: REPO, encoding: "utf8", timeout: 240_000 });
    process.stdout.write(r.stdout);
    if (r.status !== 0) {
      process.stderr.write(r.stderr);
      ok("part B exited 0", false, `status ${r.status}${r.signal ? ` signal ${r.signal}` : ""}`);
    }
  } finally {
    // part B stops its own tunnels; anything left names this dir and is killed here
    spawnSync("pkill", ["-f", b]);
    rmSync(b, { recursive: true, force: true });
  }
}

async function partA(dir: string): Promise<void> {
  const spec = await import("../src/broker-tunnel-spec.ts");
  const { renderWireproxyConf, redactKeys, REDACT_FILTER } = await import("../src/broker-tunnel.ts");
  const { readRemoteMesh, writeRemoteMesh, remoteMeshPath } = await import("../src/remote-mesh.ts");
  const { parseMeshArgs, tlsStrandedPersonas } = await import("../src/commands/mesh.ts");
  const { supervisorScript } = await import("../src/supervisor.ts");
  const { HUB_SUPERVISOR } = await import("../src/lifecycle.ts");

  ok("A1 target: a .internal name, an IP, [v6]:port pass", ["app.internal:4222", "10.0.0.1:4222", "[fd00::3]:4222"].every((t) => spec.checkTunnelTarget(t, "t") === t));
  ok("A2 target: no port, a URL, port 0/70000 refused", ["app.internal", "tls://app:4222", "a:0", "a:70000", "a b:1"].every((t) => { try { spec.checkTunnelTarget(t, "t"); return false; } catch { return true; } }));
  ok("A3 server must be the tunnel's local end", !!(await throws(() => spec.checkTunnelServer("tls://10.1.1.1:4222", "broker.test", "w"), /tls:\/\/127\.0\.0\.1:<port>/)));
  ok("A4 a tunnel needs a TLS server name", !!(await throws(() => spec.checkTunnelServer("tls://127.0.0.1:14222", undefined, "w"), /--tls-servername/)));
  ok("A5 local end + name → the port", spec.checkTunnelServer("tls://127.0.0.1:14222", "broker.test", "w") === 14222);

  const conf = join(dir, "wg.conf");
  writeFileSync(conf, "[Interface]\n[Peer]\n", { mode: 0o644 });
  chmodSync(conf, 0o644);
  ok("A6 a 0644 WireGuard config is refused with the chmod", !!(await throws(() => spec.checkWgConfigFile(conf, "w"), /0644 — it holds a private key; `chmod 600/)));
  chmodSync(conf, 0o600);
  ok("A7 a 0600 config of ours passes", (spec.checkWgConfigFile(conf, "w"), true));
  ok("A8 a missing config is refused", !!(await throws(() => spec.checkWgConfigFile(join(dir, "nope.conf"), "w"), /can't be read \(ENOENT\)/)));
  ok("A9 a relative config path is refused", !!(await throws(() => spec.checkWgConfigPath("wg.conf", "w"), /absolute path/)));

  const base = { space: "tun", server: "tls://127.0.0.1:14222", root: dir, tlsServername: "broker.test", ts: new Date().toISOString() };
  writeRemoteMesh({ ...base, tunnel: { wgConfig: conf, target: "app.internal:4222" } });
  ok("A10 the record round-trips its tunnel", JSON.stringify(readRemoteMesh("tun")?.tunnel) === JSON.stringify({ wgConfig: conf, target: "app.internal:4222" }));
  writeFileSync(remoteMeshPath("tun"), JSON.stringify({ ...base, tlsServername: undefined, tunnel: { wgConfig: conf, target: "app.internal:4222" } }));
  ok("A11 a record with a tunnel and no server name fails loud", !!(await throws(() => readRemoteMesh("tun"), /--tls-servername/)));
  writeFileSync(remoteMeshPath("tun"), JSON.stringify({ ...base, tunnel: { wgConfig: conf } }));
  ok("A12 a malformed tunnel fails loud", !!(await throws(() => readRemoteMesh("tun"), /tunnel must be \{wgConfig, target\}/)));
  writeRemoteMesh(base);
  ok("A13 a record without a tunnel has none", readRemoteMesh("tun")?.tunnel === undefined);

  const args = parseMeshArgs(["add", "tun", "--server", "tls://127.0.0.1:14222", "--root", dir, "--tls-servername", "broker.test", "--wg-config", conf, "--wg-target", "app.internal:4222"]);
  ok("A14 mesh add parses --wg-config/--wg-target", args.wgConfig === conf && args.wgTarget === "app.internal:4222");
  ok("A15 one without the other is refused", !!(await throws(() => parseMeshArgs(["add", "tun", "--wg-config", conf]), /go together/)));
  ok("A16 the flags belong to add", !!(await throws(() => parseMeshArgs(["set", "tun", "--as", "x", "--wg-target", "a:1"]), /belong to `paw mesh add`/)));

  const rendered = renderWireproxyConf({ wgConfig: conf, target: "app.internal:4222" }, 14222);
  ok("A17 wireproxy config: WGConfig by path, loopback bind, target", rendered.includes(`WGConfig = ${conf}\n`) && rendered.includes("BindAddress = 127.0.0.1:14222\n") && rendered.includes("Target = app.internal:4222\n"));
  const fakeKey = "aGVsbG8gd29ybGQgdGhpcyBpcyBhIGZha2Uga2V5ISE=";
  ok("A18 a WireGuard-shaped key is redacted from shown text", redactKeys(`PrivateKey = ${fakeKey}`) === "PrivateKey = <redacted>");
  const bad = ["invalid base64 string: aGVsbG8gd29ybGQ!!", "key should be 32 bytes: aGVsbG8gd29y", "PrivateKey = aGVsbG8gd29ybGQgdGhpcyBpcyBh"];
  const shown = bad.map(redactKeys);
  ok("A20 a malformed/truncated key is redacted from shown text", shown.every((l) => !/aGVsbG8/.test(l) && l.includes("<redacted>")), JSON.stringify(shown));
  const sedOut = spawnSync("/bin/sh", ["-c", `printf '%s\\n' "$@" | ${REDACT_FILTER}`, "sh", ...bad], { encoding: "utf8" });
  ok("A21 the sed filter in front of tunnel.log redacts the same lines", sedOut.status === 0 && !/aGVsbG8/.test(sedOut.stdout) && sedOut.stdout.trim().split("\n").length === 3 && sedOut.stdout.split("<redacted>").length === 4, JSON.stringify(sedOut.stdout));
  ok("A22 mesh log parses -n, refuses it elsewhere", parseMeshArgs(["log", "tun", "-n", "5"]).lines === 5 && !!(await throws(() => parseMeshArgs(["ls", "-n", "5"]), /-n belongs to/)));

  writeRemoteMesh({ ...base, tunnel: { wgConfig: conf, target: "app.internal:4222" } });
  const { assertSandboxSpace, sandboxTunnelPort } = await import("../src/sandbox.ts");
  ok("A23 a tunneled space takes a sandboxed seat (the gateway + VM loopback relays carry it)", (assertSandboxSpace("tun", "boxed"), true) && sandboxTunnelPort("tun") === 14222);
  const personas = join(process.env.PAW_HOME!, "spaces", "tun", "personas");
  mkdirSync(personas, { recursive: true });
  writeFileSync(join(personas, "boxed.md"), "---\nname: boxed\nsandbox: container\n---\n");
  writeFileSync(join(personas, "kitty.md"), "---\nname: kitty\nagent: kit\n---\n");
  writeFileSync(join(personas, "plain.md"), "---\nname: plain\n---\n");
  const oldKit = join(dir, "old-kit");
  writeFileSync(oldKit, "#!/bin/sh\necho 'flags:'; echo '  -server string'\n", { mode: 0o755 });
  const newKit = join(dir, "new-kit");
  writeFileSync(newKit, "#!/bin/sh\necho 'flags:'; echo '  -tls-servername string'\n", { mode: 0o755 });
  const stranded = tlsStrandedPersonas("tun", process.env.PAW_HOME!, { ...process.env, KIT_BIN: oldKit });
  ok("A24 mesh add names only the kit agents whose kit predates --tls-servername", stranded.length === 1 && stranded[0]!.name === "kitty" && /has no --tls-servername/.test(stranded[0]!.why), JSON.stringify(stranded));
  ok("A24b a rebuilt kit strands nobody", tlsStrandedPersonas("tun", process.env.PAW_HOME!, { ...process.env, KIT_BIN: newKit }).length === 0);
  const { kitLaunch } = await import("../src/kit.ts");
  const kargs = kitLaunch({ name: "kitty", space: "tun", id: "x", lifecycleUid: "u", servers: "tls://127.0.0.1:14222" } as never, { kitArgs: [], body: "", storage: "kit", pin: "p" } as never, { bin: "/bin/true", brief: "/dev/null", sessionExists: () => false, env: { PAW_TLS_SERVERNAME: "tls://127.0.0.1:14222=broker.test" } }).args;
  ok("A25 a kit seat on a tunneled space dials the tunnel's end, verified as the broker's name", kargs[kargs.indexOf("--server") + 1] === "tls://127.0.0.1:14222" && kargs[kargs.indexOf("--tls-servername") + 1] === "broker.test", kargs.join(" "));
  ok("A19 the hub's supervisor text is unchanged by the shared script", HUB_SUPERVISOR === supervisorScript("cotal-hub-supervisor", "hub") && HUB_SUPERVISOR.includes('echo "[cotal-hub-supervisor] $(date -u +%FT%TZ) hub exited $rc'));
}

/** The fake broker: plaintext INFO, then TLS for broker.test. `alive=false` closes every new connection at once. */
function fakeBroker(key: string, cert: string): { port: Promise<number>; setAlive(v: boolean): void; close(): void } {
  let alive = true;
  const ctx = tls.createSecureContext({ key: readFileSync(key), cert: readFileSync(cert) });
  const srv = net.createServer((sock) => {
    if (!alive) return sock.destroy();
    sock.write(`INFO {"server_id":"fake","tls_required":true}\r\n`);
    const t = new tls.TLSSocket(sock, { isServer: true, secureContext: ctx });
    t.on("error", () => {});
  });
  const port = new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as net.AddressInfo).port)));
  return { port, setAlive: (v) => void (alive = v), close: () => srv.close() };
}

/** A stand-in wireproxy: parses `-c <conf>` (WGConfig must exist), forwards BindAddress → Target as plain TCP. */
function fakeWireproxy(dir: string): string {
  const path = join(dir, "wireproxy");
  writeFileSync(
    path,
    `#!${process.execPath}
const fs = require("node:fs"), net = require("node:net");
const conf = fs.readFileSync(process.argv[process.argv.indexOf("-c") + 1], "utf8");
const get = (k) => (new RegExp("^" + k + " = (.+)$", "m").exec(conf) || [])[1];
fs.statSync(get("WGConfig"));
const [bh, bp] = get("BindAddress").split(":"), t = get("Target"), i = t.lastIndexOf(":");
net.createServer((c) => { const u = net.connect(Number(t.slice(i + 1)), t.slice(0, i)); c.pipe(u).pipe(c); u.on("error", () => c.destroy()); c.on("error", () => u.destroy()); })
  .listen(Number(bp), bh);
`,
    { mode: 0o755 },
  );
  return path;
}

async function partB(dir: string, key: string, cert: string): Promise<void> {
  const t = await import("../src/broker-tunnel.ts");
  const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
  const space = "tun";
  const wg = join(dir, "wg.conf");
  writeFileSync(wg, "[Interface]\n[Peer]\n", { mode: 0o600 });
  const broker = fakeBroker(key, cert);
  const broker2 = fakeBroker(key, cert);
  const [bport, bport2, port] = [await broker.port, await broker2.port, await freePort()];
  const record = (target: string) =>
    writeRemoteMesh({ space, server: `tls://127.0.0.1:${port}`, root: dir, tlsServername: SERVERNAME, tunnel: { wgConfig: wg, target }, ts: new Date().toISOString() });
  record(`127.0.0.1:${bport}`);
  const fake = fakeWireproxy(dir);
  // A stand-in `container` CLI: the VM network's gateway is an address no interface here has, so the gateway relay
  // starts, reads it and waits (its relaying is check:tunnel-seats'; the real vmnet path is e2e-tunnel-seats').
  const fakeContainer = join(dir, "container");
  writeFileSync(fakeContainer, `#!/bin/sh\n[ "$1 $2 $3" = "network inspect default" ] || exit 64\necho '[{"status":{"ipv4Gateway":"10.255.255.1","ipv4Subnet":"10.255.255.0/24"}}]'\n`, { mode: 0o755 });
  process.env.PAW_CONTAINER = fakeContainer;

  process.env.PAW_WIREPROXY = join(dir, "no-such-wireproxy");
  ok("B8a no binary → refused, naming PAW_WIREPROXY", !!(await throws(() => t.ensureBrokerTunnel(space, 3000), /PAW_WIREPROXY=.* is not an absolute path to an executable/)) && t.tunnelProcs(space).length === 0);
  process.env.PAW_WIREPROXY = fake;
  chmodSync(wg, 0o640);
  ok("B8b a 0640 WireGuard config → refused before starting anything", !!(await throws(() => t.ensureBrokerTunnel(space, 3000), /0640/)) && t.tunnelProcs(space).length === 0);
  chmodSync(wg, 0o600);

  const blocker = net.createServer((s) => s.end("HELLO\r\n"));
  await new Promise<void>((r) => blocker.listen(port, "127.0.0.1", () => r()));
  ok("B7 the tunnel port held by another process → refused", !!(await throws(() => t.ensureBrokerTunnel(space, 3000), new RegExp(`127\\.0\\.0\\.1:${port} .*already taken`))));
  await new Promise<void>((r) => blocker.close(() => r()));

  const first = await t.ensureBrokerTunnel(space);
  const procs = t.tunnelProcs(space);
  const probe = await t.probeTunnel(port, SERVERNAME);
  ok("B1 started: supervisor + client, INFO then TLS verified as broker.test", first === "started" && procs.filter((p) => p.supervisor).length === 1 && procs.filter((p) => !p.supervisor).length === 1 && probe.ok, JSON.stringify(probe));
  ok("B1b the generated config is 0600", (readFileSync(t.tunnelConfPath(space)), (await import("node:fs")).statSync(t.tunnelConfPath(space)).mode & 0o777) === 0o600);
  const wrong = await t.probeTunnel(port, "other.test");
  ok("B1c the certificate check is real: another name is refused", !wrong.ok && /TLS as other\.test failed/.test(wrong.why), JSON.stringify(wrong));

  ok("B2 a second ensure adopts the running tunnel", (await t.ensureBrokerTunnel(space)) === "running" && t.tunnelProcs(space).length === 2);

  let gstate: { bound?: unknown; why?: string } = {};
  for (let i = 0; i < 40; i++) {
    await sleep(100);
    try {
      gstate = JSON.parse(readFileSync(t.gatewayStatePath(space), "utf8"));
      if (gstate.why?.startsWith("waiting")) break;
    } catch {}
  }
  const gprocs = t.gatewayProcs(space);
  ok("B12 the tunnel starts its gateway relay (supervised) — no VM here, so it waits for the vmnet gateway", gprocs.filter((p) => p.supervisor).length === 1 && gprocs.filter((p) => !p.supervisor).length === 1 && gstate.bound === null && /waiting for 10\.255\.255\.1/.test(gstate.why ?? ""), JSON.stringify({ gprocs, gstate }));
  ok("B12b the gateway's processes are not the tunnel's (signature), and not counted as wireproxies", t.tunnelProcs(space).length === 2 && !t.wireproxyProcs().some((w) => gprocs.some((g) => g.pid === w.pid)));
  for (const p of gprocs.sort((a, b) => Number(b.supervisor) - Number(a.supervisor))) process.kill(p.pid, "SIGKILL");
  await sleep(300);
  const s12 = await t.tunnelSweep(() => true);
  ok("B13 a missing gateway relay is started again by the sweep", s12.some((l) => /tunnel gateway relay started again/.test(l)) && t.gatewayProcs(space).filter((p) => p.supervisor).length === 1, JSON.stringify(s12));

  const onPort = (p: number) => t.gatewayProcs(space).filter((g) => g.port === p);
  ok("B14a the running relay is adopted on its own port, nothing restarted", (await t.ensureGateway(space, port)) === "running" && onPort(port).length === 2 && t.gatewayProcs(space).length === 2);
  const stalePort = await freePort();
  ok("B14 a relay on another port (the record changed while it outlived its tunnel) is stopped and started fresh", (await t.ensureGateway(space, stalePort)) === "started" && onPort(port).length === 0 && onPort(stalePort).filter((g) => g.supervisor).length === 1, JSON.stringify(t.gatewayProcs(space)));
  const s14 = await t.tunnelSweep(() => true);
  ok("B14b … and the sweep puts it back on the tunnel's port", s14.some((l) => /tunnel gateway relay started again/.test(l)) && onPort(stalePort).length === 0 && onPort(port).filter((g) => g.supervisor).length === 1 && /another port than the tunnel's/.test(readFileSync(t.tunnelLogPath(space), "utf8")), JSON.stringify({ s14, g: t.gatewayProcs(space) }));

  const { withFileLockAsync } = await import("../src/lock.ts");
  for (const p of t.gatewayProcs(space).sort((a, b) => Number(b.supervisor) - Number(a.supervisor))) process.kill(p.pid, "SIGKILL");
  await sleep(300);
  let sweep16: Promise<string[]> | undefined;
  let duringLock = -1;
  await withFileLockAsync(join(t.tunnelDir(space), "start.lock"), async () => {
    sweep16 = t.tunnelSweep(() => true);
    await sleep(1500);
    duringLock = t.gatewayProcs(space).length;
  });
  const s16 = await sweep16!;
  ok("B16 the sweep starts the gateway relay only under the space's start.lock (never beside a starter holding it)", duringLock === 0 && s16.some((l) => /gateway relay started again/.test(l)) && t.gatewayProcs(space).filter((g) => g.supervisor).length === 1, JSON.stringify({ duringLock, s16 }));

  const { registry } = await import("@cotal-ai/core");
  await import("../src/commands/mesh.ts");
  const meshCmd = registry.resolve<Command>("command", "mesh");
  for (const p of t.tunnelProcs(space).sort((a, b) => Number(b.supervisor) - Number(a.supervisor))) process.kill(p.pid, "SIGKILL");
  await sleep(300);
  ok(
    "B15 `paw mesh rm` refuses while only the gateway relay still runs",
    t.tunnelProcs(space).length === 0 && t.gatewayProcs(space).length > 0 && !!(await throws(() => meshCmd.run({ raw: ["rm", space] } as never), /still has paw daemons running/)),
  );
  await t.ensureBrokerTunnel(space);

  const client = t.tunnelProcs(space).find((p) => !p.supervisor)!.pid;
  process.kill(client, "SIGKILL");
  let back: Array<{ pid: number; supervisor: boolean }> = [];
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    back = t.tunnelProcs(space).filter((p) => !p.supervisor);
    if (back.length && back[0]!.pid !== client && (await t.probeTunnel(port, SERVERNAME, 1000)).ok) break;
  }
  const log = readFileSync(t.tunnelLogPath(space), "utf8");
  ok("B3 a killed client is restarted by its supervisor and answers again", back.length === 1 && back[0]!.pid !== client && (await t.probeTunnel(port, SERVERNAME)).ok);
  ok("B3b the exit is logged loudly", /\[paw-broker-tunnel\] \S+ wireproxy exited \d+ — restarting in 1s/.test(log) && t.recentRestarts(space) === 1, log.trim().split("\n").slice(-2).join(" | "));

  record(`127.0.0.1:${bport2}`);
  const sup1 = t.tunnelProcs(space).find((p) => p.supervisor)!.pid;
  const re = await t.ensureBrokerTunnel(space);
  ok("B4 a changed target restarts the tunnel onto the new config", re === "started" && !t.tunnelProcs(space).some((p) => p.pid === sup1) && readFileSync(t.tunnelConfPath(space), "utf8").includes(`Target = 127.0.0.1:${bport2}`));

  broker2.setAlive(false);
  const before = t.tunnelProcs(space).find((p) => !p.supervisor)!.pid;
  const up = () => true;
  const s1 = await t.tunnelSweep(up);
  const s2 = await t.tunnelSweep(up);
  const s3 = await t.tunnelSweep(up);
  ok("B5 two dead ticks are counted, the third restarts wireproxy", s1.length === 0 && s2.length === 0 && s3.length === 1 && /carried nothing for 3 ticks/.test(s3[0]!), JSON.stringify(s3));
  broker2.setAlive(true);
  let after: number | undefined;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    after = t.tunnelProcs(space).find((p) => !p.supervisor)?.pid;
    if (after && after !== before && (await t.probeTunnel(port, SERVERNAME, 1000)).ok) break;
  }
  ok("B5b … and the restarted client carries the broker again", after !== undefined && after !== before && (await t.probeTunnel(port, SERVERNAME)).ok);

  const sup = t.tunnelProcs(space).find((p) => p.supervisor)!.pid;
  process.kill(sup, "SIGKILL");
  await sleep(300);
  ok("B6a a space that is down is left alone", (await t.tunnelSweep(() => false)).length === 0 && !t.tunnelProcs(space).some((p) => p.supervisor));
  const s6 = await t.tunnelSweep(up);
  ok("B6 a missing supervisor is started again by the sweep", s6.length === 1 && /started again/.test(s6[0]!) && t.tunnelProcs(space).filter((p) => p.supervisor).length === 1 && (await t.probeTunnel(port, SERVERNAME)).ok, JSON.stringify(s6));

  ok("B10 tunnel.log is 0600", (statSync(t.tunnelLogPath(space)).mode & 0o777) === 0o600);
  writeRemoteMesh({ space: "tun2", server: `tls://127.0.0.1:${await freePort()}`, root: dir, tlsServername: SERVERNAME, tunnel: { wgConfig: wg, target: `127.0.0.1:${bport}` }, ts: new Date().toISOString() });
  ok("B10b a second tunnel on the same WireGuard config is refused while the first runs", !!(await throws(() => t.ensureBrokerTunnel("tun2", 3000), /another wireproxy already uses WireGuard config/)) && t.tunnelProcs("tun2").length === 0);

  ok("B9 stop leaves no process (tunnel and gateway relay)", (await t.stopBrokerTunnel(space, "check")) && t.tunnelProcs(space).length === 0 && t.gatewayProcs(space).length === 0);
  ok("B9b … and the port is free again", !(await t.probeTunnel(port, SERVERNAME, 1000)).ok);

  const leaky = join(dir, "leaky", "wireproxy");
  mkdirSync(join(dir, "leaky"));
  const secret = "c2VjcmV0LWJ1dC1tYWxmb3JtZWQta2V5";
  writeFileSync(leaky, `#!/bin/sh\necho "$(date) invalid base64 string: ${secret}!" >&2\nexit 1\n`, { mode: 0o755 });
  process.env.PAW_WIREPROXY = leaky;
  const err = await throws(() => t.ensureBrokerTunnel("tun2", 3000), /carried no verified broker greeting/);
  await sleep(500);
  const leakLog = readFileSync(t.tunnelLogPath("tun2"), "utf8");
  ok("B11 a malformed key in wireproxy's fatal error never reaches tunnel.log nor ensure's error", !!err && !err.includes(secret) && !leakLog.includes(secret) && /invalid base64 string: <redacted>/.test(leakLog) && /wireproxy exited 1/.test(leakLog), JSON.stringify(leakLog.split("\n").slice(-3)));
  await t.stopBrokerTunnel("tun2", "check");
  ok("B11b stopped", t.tunnelProcs("tun2").length === 0);
  process.env.PAW_WIREPROXY = fake;
  broker.close();
  broker2.close();
}
