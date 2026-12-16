/**
 * e2e:tunnel-seats — sandboxed and kit seats on a TUNNELED space (docs/notes/remote-mesh.md#sandboxed-and-kit-seats).
 * Real VMs, a real paw manager (PAW_RELEASE=dev), kit built from KIT_SRC (host + linux/arm64), fully isolated: own
 * PAW_HOME, COTAL_HOME, XDG_CONFIG_HOME, a decoy PAW_SPACE, test container names only.
 *
 * Part A, hermetic, full auth: a throwaway JWT + TLS broker (`cotal up`) on the vmnet gateway whose certificate names
 * `broker.test` (and the gateway IP, for cotal's own setup) — never 127.0.0.1. The space's record dials
 * `tls://127.0.0.1:<P>` verified as broker.test through a broker TUNNEL whose client is a stand-in wireproxy
 * (PAW_WIREPROXY: a plain TCP relay 127.0.0.1:<P> → the broker; no WireGuard), supervised by paw like the real one.
 *   A1 the tunnel and its gateway relay come up with the space; the relay listens on the vmnet gateway
 *   A2 a sandboxed KIT seat (fake provider) starts: the VM's loopback relay runs, kit runs `--tls-servername`
 *   A3 a DM is answered from the VM; the VM's connection goes to <gateway>:<P> (the relay), not the broker's address
 *   A4 inside the VM: INFO then TLS verified as broker.test through 127.0.0.1:<P>; another name is refused
 *   A5 forwards.json never lists <P>; the launcher said so
 *   A6 the tunnel client killed → its supervisor restarts it, the seat reconnects, a second DM is answered
 *   A7 paw sleep reads the VM's loopback relay as plumbing; teardown leaves no process or container of the space
 *
 * Part B, the REAL transport (only with E2E_WG_CONFIG, E2E_WG_TARGET, E2E_TLS_SERVERNAME): paw's tunnel through real
 * wireproxy over WireGuard to the real broker, and its gateway relay. No credentials for the test space exist there,
 * so nothing authenticates — the run proves TLS verified as the broker's hostname plus the broker's answer:
 *   B1 the host's kit (`kit run --tls-servername`) reaches the broker: refused for AUTHORIZATION, not by x509;
 *      with another name it is refused by x509
 *   B2 a throwaway VM (paw's image, the seat shell's loopback relay): node gets INFO + TLS authorized as the broker's
 *      hostname through the VM's 127.0.0.1:<P>; the linux kit in the VM gets the same authorization refusal
 * Refuses to run while ANY wireproxy runs (one peer, one client); the WireGuard config is passed by path, never read.
 *
 *   COTAL_BIN=<cotal-ai@0.192.0>/dist/cotal.js KIT_SRC=<kit checkout with --tls-servername> \
 *     [E2E_WG_CONFIG=<conf> E2E_WG_TARGET=<app>.internal:4222 E2E_TLS_SERVERNAME=<cert host>] node scripts/e2e-tunnel-seats.ts
 *
 * Needs `container` running with another VM keeping the vmnet bridge up OR none (part A starts its own), and the
 * default sandbox image built (`paw sandbox build`). E2E_SANDBOX_HOST overrides the gateway (default 192.168.64.1).
 */
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

if (process.argv[2] === "--register") {
  const [, , , space, dir, name] = process.argv;
  const { setFolderName, ensurePersonaFile, setPersonaKeys } = await import("../src/addressing.ts");
  setFolderName(space!, dir!, name!);
  ensurePersonaFile(space!, name!, { kind: "folder" });
  setPersonaKeys(space!, name!, { pawCwd: dir, sandbox: "container", sandboxMemory: "1G" });
  process.exit(0);
}

const COTAL = process.env.COTAL_BIN ?? "";
const KIT_SRC = process.env.KIT_SRC ?? "";
if (!COTAL || !existsSync(COTAL)) throw new Error("e2e:tunnel-seats needs COTAL_BIN=<cotal-ai package>/dist/cotal.js");
if (!KIT_SRC || !existsSync(join(KIT_SRC, "go.mod"))) throw new Error("e2e:tunnel-seats needs KIT_SRC=<kit checkout>");
const WG = process.env.E2E_WG_CONFIG?.trim();
const WG_TARGET = process.env.E2E_WG_TARGET?.trim();
const REAL_NAME = process.env.E2E_TLS_SERVERNAME?.trim();
if ((WG || WG_TARGET || REAL_NAME) && !(WG && WG_TARGET && REAL_NAME)) throw new Error("part B needs all of E2E_WG_CONFIG, E2E_WG_TARGET, E2E_TLS_SERVERNAME");

const GW = process.env.E2E_SANDBOX_HOST ?? "192.168.64.1";
const tag = `${process.pid}`;
const R = `sbtun-${tag}`;
const DECOY = `sbtdecoy-${tag}`;
const NAME = "tkit";
const SERVERNAME = "broker.test";
const home = realpathSync(mkdtempSync("/tmp/pst-"));
const work = realpathSync(mkdtempSync("/tmp/pst-work-"));
const remoteRoot = join(work, "remote");
const localRoot = join(work, "local");
const agentDir = join(work, "agent");
for (const d of [remoteRoot, join(localRoot, ".cotal", "auth"), agentDir, join(work, "cotalhome"), join(work, "xdg"), join(work, "hostkit"), join(work, "linuxkit")]) mkdirSync(d, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: agentDir });
const freePort = (host: string) =>
  new Promise<number>((r, j) => {
    const s = createServer().once("error", j).listen(0, host, () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
const brokerPort = await freePort(GW).catch(() => {
  throw new Error(`e2e:tunnel-seats: can't bind ${GW} — the vmnet bridge exists only while a VM runs; start any container first`);
});
const P = await freePort("127.0.0.1");
const cert = join(work, "cert.pem");
const key = join(work, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", `/CN=${SERVERNAME}`, "-addext", `subjectAltName=DNS:${SERVERNAME},IP:${GW}`], { stdio: "ignore" });
const hostKit = join(work, "hostkit", "kit");
const linuxKit = join(work, "linuxkit", "kit");
execFileSync("go", ["build", "-o", hostKit, "./cmd/kit"], { cwd: KIT_SRC, stdio: "inherit" });
execFileSync("go", ["build", "-o", linuxKit, "./cmd/kit"], { cwd: KIT_SRC, stdio: "inherit", env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "arm64" } });
const fakeWireproxy = join(work, "wireproxy");
writeFileSync(
  fakeWireproxy,
  `#!${process.execPath}
const fs = require("node:fs"), net = require("node:net");
const conf = fs.readFileSync(process.argv[process.argv.indexOf("-c") + 1], "utf8");
const get = (k) => (new RegExp("^" + k + " = (.+)$", "m").exec(conf) || [])[1];
fs.statSync(get("WGConfig"));
const [bh, bp] = get("BindAddress").split(":"), t = get("Target"), i = t.lastIndexOf(":");
net.createServer((c) => { const u = net.connect(Number(t.slice(i + 1)), t.slice(0, i)); c.pipe(u).pipe(c); u.on("error", () => c.destroy()); c.on("error", () => u.destroy()); }).listen(Number(bp), bh);
`,
  { mode: 0o755 },
);
const fakeWg = join(work, "wg.conf");
writeFileSync(fakeWg, "[Interface]\n[Peer]\n", { mode: 0o600 });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  PAW_HOME: home,
  PAW_SPACE: DECOY,
  PAW_SERVER: "nats://127.0.0.1:9",
  PAW_RELEASE: "dev",
  PAW_RUNTIME: "pty",
  COTAL_HOME: join(work, "cotalhome"),
  XDG_CONFIG_HOME: join(work, "xdg"),
  COTAL_SKIP_CONNECTOR_SEED: "1",
  NODE_EXTRA_CA_CERTS: cert,
  KIT_BIN: hostKit,
  KIT_LINUX_BIN: linuxKit,
  KIT_HOME: join(work, "kithome"),
  PAW_WIREPROXY: fakeWireproxy,
};
for (const k of ["PAW_COTAL_ROOT", "PAW_AUTH", "PAW_COTAL_HUB", "SSL_CERT_FILE", "PAW_TLS_SERVERNAME", "E2E_WG_CONFIG", "PAW_CONTAINER"]) delete env[k];

let fails = 0;
let checks = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  checks++;
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const run = (cmd: string, args: string[], o: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {}): SpawnSyncReturns<string> =>
  spawnSync(cmd, args, { env: o.env ?? env, cwd: o.cwd ?? REPO, encoding: "utf8", timeout: o.timeout ?? 300_000 });
const paw = (args: string[]) => run(process.execPath, [join(REPO, "bin/paw.ts"), ...args]);
const cotal = (args: string[]) => run(process.execPath, [COTAL, ...args], { cwd: remoteRoot });
const out = (r: SpawnSyncReturns<string>) => `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/^paw: PAW_RELEASE=dev.*\n/gm, "");
const must = (what: string, r: SpawnSyncReturns<string>) => {
  if (r.status !== 0) throw new Error(`e2e:tunnel-seats setup failed — ${what}: ${out(r).trim()}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const procs = (needle: string) => execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(needle) && !l.includes("e2e-tunnel-seats"));
const containers = (space = R) =>
  (JSON.parse(execFileSync("container", ["ls", "--all", "--format", "json"], { encoding: "utf8" })) as Array<{ configuration: { id: string; labels?: Record<string, string> }; status?: { state?: string } }>)
    .filter((c) => c.configuration.labels?.["paw.space"] === space)
    .map((c) => ({ id: c.configuration.id, agent: c.configuration.labels?.["paw.agent"], state: c.status?.state }));
async function inboxHas(re: RegExp, ms: number): Promise<string | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(3000)) {
    const hit = out(paw(["inbox", "--space", R, "--json"])).split("\n").find((l) => re.test(l));
    if (hit) return hit;
  }
  return undefined;
}
const shell = (cmd: string) => `FAKE: ${JSON.stringify([{ name: "shell_command", args: JSON.stringify({ command: cmd }) }])}`;
/** A node script run in a VM: INFO through 127.0.0.1:<port>, then TLS as `name` (CA file optional). Prints JSON. */
const TLS_PROBE = `const net=require("net"),tls=require("tls"),fs=require("fs");const [port,name,ca]=process.argv.slice(1);const s=net.connect(+port,"127.0.0.1");let b="";const done=(o)=>{console.log(JSON.stringify(o));process.exit(0)};setTimeout(()=>done({ok:false,why:"timeout",info:b.slice(0,40)}),8000);s.on("error",e=>done({ok:false,why:e.code||e.message}));s.on("data",function d(x){b+=x;if(!b.includes("\\r\\n"))return;s.off("data",d);const t=tls.connect({socket:s,servername:name,...(ca?{ca:fs.readFileSync(ca)}:{})});t.on("secureConnect",()=>done({ok:true,info:b.startsWith("INFO "),authorized:t.authorized}));t.on("error",e=>done({ok:false,info:b.startsWith("INFO "),why:e.code||e.message}))})`;
const tunnelMod = await import("../src/broker-tunnel.ts");

const t0 = tunnelMod.wireproxyProcs();
if (t0.length) {
  console.error(`e2e:tunnel-seats: refused — a wireproxy already runs (pid ${t0.map((p) => p.pid).join(", ")})`);
  process.exit(2);
}

try {
  // ── Part A ──────────────────────────────────────────────────────────────────────────────────────────
  must("cotal up", cotal(["up", "--detach", "--no-manager", "--space", R, "--server", `tls://${GW}:${brokerPort}`, "--host", GW, "--tls-cert", cert, "--tls-key", key, "--store-dir", join(work, "store")]));
  const exported = join(work, "signer.json");
  must("cotal auth signer", cotal(["auth", "signer", "--out", exported]));
  copyFileSync(exported, join(localRoot, ".cotal", "auth", "auth.json"));
  must("paw mesh add", paw(["mesh", "add", R, "--server", `tls://127.0.0.1:${P}`, "--tls-servername", SERVERNAME, "--wg-config", fakeWg, "--wg-target", `${GW}:${brokerPort}`, "--root", localRoot]));
  must("register", run(process.execPath, [join(REPO, "scripts/e2e-tunnel-seats.ts"), "--register", R, agentDir, NAME]));

  const swap = paw(["restart", NAME, "--space", R, "--agent", "kit", "--", "-P", "fake:codex"]);
  ok("A2 a sandboxed agent on the tunneled space swaps to kit and starts", swap.status === 0, out(swap).trim().split("\n").slice(-4).join(" | "));
  const tp = (await import("../src/broker-tunnel.ts")) as typeof tunnelMod;
  process.env.PAW_HOME = home;
  const tprocs = tp.tunnelProcs(R);
  const gprocs = tp.gatewayProcs(R);
  let gstate: { bound?: string | null; why?: string | null } = {};
  for (let i = 0; i < 20 && !gstate.bound; i++, await sleep(500)) {
    try {
      gstate = JSON.parse(readFileSync(tp.gatewayStatePath(R, home), "utf8"));
    } catch {}
  }
  ok("A1 the tunnel (stand-in wireproxy) and its gateway relay run supervised; the relay listens on the vmnet gateway", tprocs.length === 2 && gprocs.length === 2 && gstate.bound === `${GW}:${P}`, JSON.stringify({ tprocs, gprocs, gstate }));
  const cs = containers().filter((c) => c.state === "running");
  const id = cs[0]?.id ?? "";
  ok("A2b one running container for it", cs.length === 1 && cs[0]!.agent === NAME, JSON.stringify(containers()));
  const vmPs = id ? execFileSync("container", ["exec", id, "ps", "-eo", "pid=,ppid=,args="], { encoding: "utf8" }) : "";
  ok("A2c in the VM: the loopback relay under its keeper loop (a child of init) and kit run --server tls://127.0.0.1:<P> --tls-servername broker.test", new RegExp(`^\\s*\\d+\\s+\\d+\\s+/usr/local/bin/node /paw/seat/paw-vm-loopback\\.mjs ${P} `, "m").test(vmPs) && new RegExp(`^\\s*\\d+\\s+1\\s+/bin/sh -c paw_vm_loopback=1; `, "m").test(vmPs) && new RegExp(`/paw/kit/kit run .*--server tls://127\\.0\\.0\\.1:${P} --tls-servername ${SERVERNAME.replace(".", "\\.")} `).test(vmPs), vmPs.split("\n").filter((l) => /kit run|loopback/.test(l)).join(" | ").slice(0, 600));

  must("dm", paw(["dm", "--space", R, NAME, `${shell("uname -sm; cat /proc/net/tcp")}\nprobe-one`]));
  const r1 = await inboxHas(/FAKE-REPLY.*probe-one/, 150_000);
  ok("A3 a DM is answered from the VM over the tunnel (full JWT auth, TLS verified as broker.test)", !!r1 && /Linux aarch64/.test(r1), r1?.slice(0, 200));
  const hex = (ip: string, port: number) => `${ip.split(".").reverse().map((n) => Number(n).toString(16).padStart(2, "0")).join("").toUpperCase()}:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  const tcp = id ? execFileSync("container", ["exec", id, "cat", "/proc/net/tcp"], { encoding: "utf8" }) : "";
  const est = (remote: string) => tcp.split("\n").some((l) => { const f = l.trim().split(/\s+/); return f[2] === remote && f[3] === "01"; });
  ok("A3b the VM's mesh connection runs through the gateway relay (<gateway>:<P> established), never straight to the broker", est(hex(GW, P)) && !est(hex(GW, brokerPort)), tcp.split("\n").slice(0, 8).join(" | "));

  const probe = (name: string) => (id ? JSON.parse(execFileSync("container", ["exec", id, "/usr/local/bin/node", "-e", TLS_PROBE, String(P), name, "/paw/seat/ca/extra-ca.pem"], { encoding: "utf8" }).trim()) : {});
  const good = probe(SERVERNAME);
  const bad = probe("wrong.test");
  ok("A4 inside the VM, 127.0.0.1:<P>: INFO then TLS authorized as broker.test", good.ok === true && good.info === true && good.authorized === true, JSON.stringify(good));
  ok("A4b … and refused as another name (the pin is real)", bad.ok === false && bad.info === true && /ALTNAME|altname|Hostname/i.test(String(bad.why)), JSON.stringify(bad));

  const stateDir = join(home, "spaces", R, "sandbox", NAME);
  const fwd = existsSync(join(stateDir, "forwards.json")) ? (JSON.parse(readFileSync(join(stateDir, "forwards.json"), "utf8")) as { ports: number[]; skipped: number[] }) : { ports: [], skipped: [] };
  const llog = readFileSync(join(stateDir, "launcher.log"), "utf8");
  ok("A5 the port forwarder never takes <P> (forwards.json), and said so", !fwd.ports.includes(P) && !fwd.skipped.includes(P) && llog.includes(`forward ${P}: never forwarded — the broker tunnel's port`), JSON.stringify(fwd));

  const client = tp.tunnelProcs(R).find((p) => !p.supervisor)!.pid;
  process.kill(client, "SIGKILL");
  let back = false;
  // This process doesn't trust the test CA (NODE_EXTRA_CA_CERTS is read at startup): the restart is judged by pid + log,
  // the traffic by the DM below.
  for (let i = 0; i < 60 && !back; i++, await sleep(500)) back = tp.tunnelProcs(R).some((p) => !p.supervisor && p.pid !== client) && tp.recentRestarts(R, Date.now(), home) >= 1;
  ok("A6 the tunnel client killed → restarted by its supervisor (a new pid, the exit logged)", back);
  must("dm 2", paw(["dm", "--space", R, NAME, `${shell("echo again")}\nprobe-two`]));
  const r2 = await inboxHas(/FAKE-REPLY.*probe-two/, 150_000);
  ok("A6b … the seat reconnected through it and answers a second DM", !!r2, r2?.slice(0, 120));

  const { vmKitSessionProcs } = await import("../src/sleep.ts");
  const sp = id ? vmKitSessionProcs(execFileSync("container", ["exec", id, "ps", "-eo", "pid=,ppid=,etimes=,args="], { encoding: "utf8" })) : { ok: false };
  ok("A7 paw sleep reads the live VM: the loopback relay is plumbing (no detached work)", sp.ok === true && "detached" in sp && sp.detached.length === 0, JSON.stringify(sp));
  must("stop", paw(["stop", NAME, "--space", R]));
  ok("A7b paw stop leaves no container", containers().length === 0, JSON.stringify(containers()));
} finally {
  console.log(out(paw(["down", "--space", R])).trim());
  console.log(out(cotal(["down", "--yes"])).trim());
  await sleep(2000);
  for (const c of containers()) spawnSync("container", ["delete", "--force", c.id]);
  const left = [...procs(R), ...procs(DECOY), ...procs(home)];
  ok("A7c teardown leaves no process or container naming the test space or home", left.length === 0 && containers().length === 0, left.join(" | "));
  for (const l of left)
    try {
      process.kill(Number(l.trim().split(/\s+/)[0]), "SIGTERM");
    } catch {
      /* gone */
    }
}

// ── Part B ────────────────────────────────────────────────────────────────────────────────────────────
if (WG && WG_TARGET && REAL_NAME) {
  const B = `sbtunreal-${tag}`;
  const bhome = realpathSync(mkdtempSync("/tmp/pstb-"));
  process.env.PAW_HOME = bhome;
  delete process.env.PAW_WIREPROXY;
  delete process.env.PAW_TLS_SERVERNAME;
  const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
  const PB = await freePort("127.0.0.1");
  const vmName = `paw-e2etun-${tag}`;
  const stopAll = () => {
    for (const p of [...tunnelMod.tunnelProcs(B), ...tunnelMod.gatewayProcs(B)].sort((a, b) => Number(b.supervisor) - Number(a.supervisor)))
      try {
        process.kill(p.pid, "SIGKILL");
      } catch {}
  };
  process.on("exit", stopAll);
  try {
    if (tunnelMod.wireproxyProcs().length) throw new Error("part B refused — a wireproxy runs");
    writeRemoteMesh({ space: B, server: `tls://127.0.0.1:${PB}`, root: work, tlsServername: REAL_NAME, tunnel: { wgConfig: WG, target: WG_TARGET }, ts: new Date().toISOString() });
    const started = await tunnelMod.ensureBrokerTunnel(B);
    ok("B0 the real tunnel (wireproxy over WireGuard) carries a verified broker greeting", started === "started" && (await tunnelMod.probeTunnel(PB, REAL_NAME)).ok);
    let gs: { bound?: string | null } = {};
    for (let i = 0; i < 20 && !gs.bound; i++, await sleep(500))
      try {
        gs = JSON.parse(readFileSync(tunnelMod.gatewayStatePath(B, bhome), "utf8"));
      } catch {}
    ok("B0b its gateway relay listens on the vmnet gateway", gs.bound === `${GW}:${PB}`, JSON.stringify(gs));

    const kitDial = (bin: string, name: string, wrap: (args: string[]) => string[]) => {
      const args = ["run", "-P", "fake:codex", "--cwd", "/tmp", "--name", "e2e-probe", "--space", B, "--server", `tls://127.0.0.1:${PB}`, "--tls-servername", name, "--session-id", "11111111-2222-3333-4444-555555555555"];
      const r = spawnSync(wrap([bin, ...args])[0]!, wrap([bin, ...args]).slice(1), { encoding: "utf8", timeout: 90_000, env: { PATH: "/usr/bin:/bin", HOME: bhome, KIT_HOME: join(bhome, "kit"), CLAUDE_CONFIG_DIR: join(bhome, "claude") } });
      return `${r.stdout}${r.stderr}`.split("\n").filter((l) => /connect|nats|x509|tls|Authorization/i.test(l)).join(" ").slice(0, 300);
    };
    const hostOk = kitDial(hostKit, REAL_NAME, (a) => a);
    const hostBad = kitDial(hostKit, "not-the-broker.example", (a) => a);
    ok("B1 the host's kit: TLS verified as the broker's name — refused for authorization (no creds), not by x509", /Authorization Violation|authorization/i.test(hostOk) && !/x509/.test(hostOk), hostOk);
    ok("B1b … as another name: refused by x509", /x509|certificate/i.test(hostBad), hostBad);

    // A throwaway VM in paw's image running the seat shell's loopback relay, then the probes.
    const { sandboxSeatSh, readSandboxImage } = await import("../src/sandbox.ts");
    const seat = join(work, "seat-b");
    mkdirSync(seat);
    copyFileSync(join(REPO, "bin", "paw-vm-loopback.mjs"), join(seat, "paw-vm-loopback.mjs"));
    const vmSh = `${sandboxSeatSh({ controlDir: false, tunnelPort: PB })}`;
    const vmRun = (cmd: string[]) =>
      run("container", ["run", "--rm", "--name", vmName, "-v", `${seat}:/paw/seat:ro`, "-v", `${join(work, "linuxkit")}:/paw/kit:ro`, readSandboxImage(undefined), "/bin/sh", "-c", vmSh, ...cmd], { timeout: 180_000 });
    const nodeGood = vmRun(["/usr/local/bin/node", "-e", TLS_PROBE, String(PB), REAL_NAME]);
    const ng = (() => { try { return JSON.parse(nodeGood.stdout.trim().split("\n").pop()!); } catch { return { raw: out(nodeGood).slice(0, 300) }; } })();
    ok("B2 in a VM, through its 127.0.0.1:<P> (loopback relay → gateway relay → wireproxy → WireGuard): INFO + TLS authorized as the broker's hostname", ng.ok === true && ng.info === true && ng.authorized === true, JSON.stringify(ng));
    const vmKit = vmRun(["/bin/sh", "-c", `HOME=/tmp KIT_HOME=/tmp/kit CLAUDE_CONFIG_DIR=/tmp/claude /paw/kit/kit run -P fake:codex --cwd /tmp --name e2e-probe --space ${B} --server tls://127.0.0.1:${PB} --tls-servername ${REAL_NAME} --session-id 11111111-2222-3333-4444-555555555555 2>&1 | grep -iE 'connect|nats|x509|authoriz' | head -3`]);
    ok("B2b the linux kit in the VM: TLS verified as the broker's name — refused for authorization, not by x509", /Authorization Violation|authorization/i.test(vmKit.stdout) && !/x509/.test(vmKit.stdout), out(vmKit).slice(0, 300));
  } finally {
    spawnSync("container", ["delete", "--force", vmName]);
    await tunnelMod.stopBrokerTunnel(B, "e2e teardown");
    ok("B3 teardown: no tunnel or gateway process, no wireproxy left", tunnelMod.tunnelProcs(B).length === 0 && tunnelMod.gatewayProcs(B).length === 0 && tunnelMod.wireproxyProcs().length === 0);
    rmSync(bhome, { recursive: true, force: true });
  }
}

if (process.env.E2E_KEEP) console.log(`E2E_KEEP: kept ${home} ${work}`);
else for (const d of [home, work]) rmSync(d, { recursive: true, force: true });
console.log(`\ne2e:tunnel-seats — ${checks} checks, ${fails} failure(s)`);
process.exit(fails ? 1 : 0);
