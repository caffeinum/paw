/**
 * The broker tunnel daemon of a remote space whose record carries `tunnel` (src/broker-tunnel-spec.ts): wireproxy, a
 * userspace WireGuard client (no tun device, no root), forwards `127.0.0.1:<port>` to the broker's private address,
 * so every connection of the space skips the public edge in front of the broker (team2027: Fly's TCP proxy reset
 * every seat at once, hundreds of times a day, while the broker itself was healthy).
 *
 * Kept alive by paw's one supervisor (src/supervisor.ts, the hub's loop): a wireproxy that exits is restarted with
 * backoff and a log line. Started by ensure() and restartManager before anything dials the space, and by the keeper
 * tick for every space this home runs daemons in ({@link tunnelSweep}); the sweep also restarts a wireproxy that is
 * running but carries no broker greeting for {@link DEAD_TICKS} ticks in a row. Stopped by `paw down` and by a full
 * restart of a space whose record no longer names a tunnel. Owned by COMMAND SIGNATURE: the generated wireproxy
 * config's path, which sits under this PAW_HOME, so an isolated test home never sees the live one's tunnel.
 *
 * The WireGuard config holds a private key: paw checks its mode and owner, hands wireproxy its PATH (`WGConfig =`),
 * never reads, copies or prints it. wireproxy echoes a MALFORMED key in its fatal error ("invalid base64 string: <key>"),
 * so its output reaches tunnel.log (0600) only through {@link REDACT_FILTER}, and every tail paw shows passes
 * {@link redactKeys} too. One WireGuard peer, one client: a start is refused while any other wireproxy on this machine
 * (another PAW_HOME's, a test's, a hand-run one) uses the same WireGuard config ({@link wireproxiesUsing}).
 *
 * Beside it, on a machine with Apple's `container`: the GATEWAY RELAY (bin/paw-tunnel-gateway.mjs, {@link ensureGateway})
 * under the same supervisor loop — `<vmnet gateway>:<port>` → `127.0.0.1:<port>`, so a sandboxed seat's VM (whose
 * 127.0.0.1 is its own) reaches the tunnel; started, adopted, swept and stopped with wireproxy.
 * → docs/notes/remote-mesh.md#wireguard-tunnel, #sandboxed-and-kit-seats
 */
import { spawn, spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { checkTunnelServer, checkWgConfigFile, TUNNEL_HOST, type BrokerTunnel } from "./broker-tunnel-spec.ts";
import { listRemoteMeshes, readRemoteMesh, remoteMeshPath, type RemoteMesh } from "./remote-mesh.ts";
import { supervisorScript } from "./supervisor.ts";
import { withFileLockAsync } from "./lock.ts";

export const TUNNEL_TAG = "paw-broker-tunnel";
export const GATEWAY_TAG = "paw-tunnel-gateway";
/** The host half of a sandboxed seat's way to the tunnel (docs/notes/remote-mesh.md#sandboxed-and-kit-seats). */
export const GATEWAY_SCRIPT = fileURLToPath(new URL("../bin/paw-tunnel-gateway.mjs", import.meta.url));
/** How long a started tunnel may take to carry a verified broker greeting (the first WireGuard handshake ~2s). */
export const TUNNEL_READY_MS = 20_000;
/** Consecutive keeper ticks with a running wireproxy but no broker greeting through it before the sweep restarts it. */
export const DEAD_TICKS = 3;

function pawHome(): string {
  return process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
}
export function tunnelDir(space: string, home = pawHome()): string {
  return join(home, "spaces", space, "broker-tunnel");
}
export function tunnelConfPath(space: string, home = pawHome()): string {
  return join(tunnelDir(space, home), "wireproxy.conf");
}
export function tunnelLogPath(space: string, home = pawHome()): string {
  return join(tunnelDir(space, home), "tunnel.log");
}
export function gatewayStatePath(space: string, home = pawHome()): string {
  return join(tunnelDir(space, home), "gateway.json");
}
function healthPath(space: string): string {
  return join(tunnelDir(space), "health.json");
}

/** wireproxy's config: the WireGuard config by PATH (its key is never copied) and one TCP forward. Pure. */
export function renderWireproxyConf(t: BrokerTunnel, port: number): string {
  return `# written by paw for this space's broker tunnel — edit the space's record (paw mesh add), not this file\nWGConfig = ${t.wgConfig}\n\n[TCPClientTunnel]\nBindAddress = ${TUNNEL_HOST}:${port}\nTarget = ${t.target}\n`;
}

/** Anything key-shaped blanked out of text paw shows: whatever follows wireproxy's key errors ("invalid base64 string:",
 *  "key should be 32 bytes:") and every base64/hex run of 20+ chars, so a truncated or malformed key goes too. Pure. */
export function redactKeys(text: string): string {
  return text
    .replace(/(invalid base64 string|key should be \d+ bytes)[^:\n]*:[^\n]*/g, "$1: <redacted>")
    .replace(/[A-Za-z0-9+/=_-]{20,}/g, "<redacted>");
}

/** The same rules as {@link redactKeys} as a line-buffered sed, between wireproxy and tunnel.log (supervisorScript's
 *  filter): wireproxy's own output never reaches the disk unredacted. */
export const REDACT_FILTER = `sed -E ${process.platform === "darwin" ? "-l" : "-u"} -e 's#(invalid base64 string|key should be [0-9]+ bytes)[^:]*:.*#\\1: <redacted>#' -e 's#[A-Za-z0-9+/=_-]{20,}#<redacted>#g'`;

/** The client binary: `PAW_WIREPROXY` (absolute), else `wireproxy` on PATH or in paw's tool dirs. Throws naming how. */
export function wireproxyBin(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.PAW_WIREPROXY?.trim();
  const runnable = (p: string): boolean => {
    try {
      accessSync(p, constants.X_OK);
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (set) {
    if (!isAbsolute(set) || !runnable(set)) throw new Error(`paw: PAW_WIREPROXY=${set} is not an absolute path to an executable`);
    return set;
  }
  const dirs = [...(env.PATH ?? "").split(delimiter), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"].filter(Boolean);
  for (const d of dirs) if (runnable(join(d, "wireproxy"))) return join(d, "wireproxy");
  throw new Error(
    "paw: no wireproxy binary (the userspace WireGuard client a tunneled space needs) — put a checksum-verified release from " +
      "github.com/windtf/wireproxy/releases at ~/.local/bin/wireproxy, or set PAW_WIREPROXY=<absolute path>",
  );
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** This home's tunnel processes for `space` (the supervisor loop and its wireproxy) by signature: `-c <our conf>`. */
export function tunnelProcs(space: string): Array<{ pid: number; supervisor: boolean }> {
  const r = spawnSync("pgrep", [...(process.platform === "darwin" ? ["-a", "-f"] : ["-f"]), ` -c ${escapeRegex(tunnelConfPath(space))}$`], { encoding: "utf8" });
  if (r.error) throw new Error(`paw: couldn't list the broker tunnel's processes (${r.error.message})`);
  if (r.status !== 0 && r.status !== 1) throw new Error(`paw: pgrep exited ${r.status} listing the broker tunnel's processes`);
  const pids = r.stdout.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);
  return pids.flatMap((pid) => {
    const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    const cmd = ps.status === 0 ? ps.stdout.trim() : "";
    return cmd ? [{ pid, supervisor: cmd.startsWith("/bin/sh") }] : [];
  });
}

/** This home's gateway relay processes for `space` (its supervisor loop and the node relay) by signature:
 *  `--gateway-for <our wireproxy conf>` last on the command line; `port` is the `--port` it was started with. */
export function gatewayProcs(space: string): Array<{ pid: number; supervisor: boolean; port: number | undefined }> {
  const r = spawnSync("pgrep", [...(process.platform === "darwin" ? ["-a", "-f"] : ["-f"]), ` --gateway-for ${escapeRegex(tunnelConfPath(space))}$`], { encoding: "utf8" });
  if (r.error) throw new Error(`paw: couldn't list the tunnel gateway's processes (${r.error.message})`);
  if (r.status !== 0 && r.status !== 1) throw new Error(`paw: pgrep exited ${r.status} listing the tunnel gateway's processes`);
  const pids = r.stdout.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);
  return pids.flatMap((pid) => {
    const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    const cmd = ps.status === 0 ? ps.stdout.trim() : "";
    const port = / --port (\d+) /.exec(cmd);
    return cmd ? [{ pid, supervisor: cmd.startsWith("/bin/sh"), port: port ? Number(port[1]) : undefined }] : [];
  });
}

/** Every wireproxy of this user on this machine (clients and their supervisor loops, any PAW_HOME) with the config
 *  it runs: the `-c <conf>` its command line ends in. */
export function wireproxyProcs(): Array<{ pid: number; conf: string }> {
  const r = spawnSync("pgrep", ["-U", String(process.getuid?.() ?? 0), "-f", "wireproxy"], { encoding: "utf8" });
  if (r.error) throw new Error(`paw: couldn't list wireproxy processes (${r.error.message})`);
  if (r.status !== 0 && r.status !== 1) throw new Error(`paw: pgrep exited ${r.status} listing wireproxy processes`);
  const pids = r.stdout.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 1 && n !== process.pid);
  return pids.flatMap((pid) => {
    const ps = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    const m = ps.status === 0 ? / -c (\S+)\s*$/.exec(ps.stdout) : null;
    return m ? [{ pid, conf: m[1]! }] : [];
  });
}

function sameFile(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return a === b;
  }
}

/** The wireproxies (other than the one running `ownConf`) whose config is `wgConfig` itself or names it in
 *  `WGConfig =`. Only that field's NAME is matched: a config may hold a key and nothing of it is kept or shown. A
 *  config that can't be read counts as a user (it can't be ruled out). */
export function wireproxiesUsing(wgConfig: string, ownConf: string): Array<{ pid: number; conf: string }> {
  return wireproxyProcs().filter(({ conf }) => {
    if (sameFile(conf, ownConf)) return false;
    if (sameFile(conf, wgConfig)) return true;
    let text: string;
    try {
      text = readFileSync(conf, "utf8");
    } catch {
      return true;
    }
    return [...text.matchAll(/^\s*WGConfig\s*=\s*(.+?)\s*$/gm)].some((m) => sameFile(m[1]!, wgConfig));
  });
}

export type TunnelProbe = { ok: true; infoMs: number; tlsMs: number } | { ok: false; why: string };

/** One broker greeting through the tunnel: TCP to its local end, the plaintext NATS INFO, then a TLS upgrade VERIFIED
 *  as `servername`. No credentials: nothing past TLS is sent. wireproxy accepts TCP locally whatever the far side does,
 *  so only INFO proves the tunnel carries. */
export function probeTunnel(port: number, servername: string, ms = 5000): Promise<TunnelProbe> {
  return new Promise((resolve) => {
    const t0 = performance.now();
    let infoMs = 0;
    let done = false;
    const finish = (r: TunnelProbe) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, why: infoMs ? `no TLS handshake within ${ms}ms` : `no NATS INFO greeting through the tunnel within ${ms}ms` }), ms);
    const sock = netConnect({ host: TUNNEL_HOST, port });
    let buf = "";
    sock.on("error", (e: NodeJS.ErrnoException) => finish({ ok: false, why: e.code === "ECONNREFUSED" ? `nothing listens on ${TUNNEL_HOST}:${port}` : (e.code ?? e.message) }));
    sock.on("close", () => finish({ ok: false, why: infoMs ? "the tunnel hung up during TLS" : "the tunnel hung up before the broker's INFO (the far side is unreachable)" }));
    const onData = (d: Buffer) => {
      buf += d.toString("latin1");
      if (!buf.includes("\r\n")) return;
      sock.off("data", onData);
      if (!buf.startsWith("INFO ")) return finish({ ok: false, why: "the tunnel answered with something that is not a NATS INFO" });
      infoMs = Math.round(performance.now() - t0);
      sock.removeAllListeners("close");
      const tls = tlsConnect({ socket: sock, servername });
      tls.once("secureConnect", () => {
        const tlsMs = Math.round(performance.now() - t0) - infoMs;
        tls.destroy();
        finish({ ok: true, infoMs, tlsMs });
      });
      tls.once("error", (e: NodeJS.ErrnoException) => finish({ ok: false, why: `TLS as ${servername} failed: ${e.code ?? e.message}` }));
    };
    sock.on("data", onData);
  });
}

/** The record's tunnel with every check that needs the machine: the server shape, the client binary, the config's
 *  mode/owner. Throws naming the fix. */
export function tunnelSpec(rec: RemoteMesh): { tunnel: BrokerTunnel; port: number; servername: string; bin: string; conf: string } {
  if (!rec.tunnel) throw new Error(`paw: space "${rec.space}" has no broker tunnel`);
  const port = checkTunnelServer(rec.server, rec.tlsServername, remoteMeshPath(rec.space));
  checkWgConfigFile(rec.tunnel.wgConfig, `space ${rec.space}'s broker tunnel`);
  return { tunnel: rec.tunnel, port, servername: rec.tlsServername!, bin: wireproxyBin(), conf: renderWireproxyConf(rec.tunnel, port) };
}

/** The last `n` lines of the space's tunnel log, key-redacted (`paw mesh log <space>`, failure messages). */
export function tunnelLogTail(space: string, n = 8, home = pawHome()): string {
  try {
    return redactKeys(readFileSync(tunnelLogPath(space, home), "utf8").trimEnd().split("\n").slice(-n).join("\n"));
  } catch {
    return "(no log yet)";
  }
}

/** The tunnel log, opened for append and 0600 whatever umask or an earlier paw left (wireproxy's lines land here). */
function openLog(space: string): number {
  mkdirSync(tunnelDir(space), { recursive: true, mode: 0o700 });
  const fd = openSync(tunnelLogPath(space), "a", 0o600);
  fchmodSync(fd, 0o600);
  return fd;
}

function logLine(space: string, text: string): void {
  const fd = openLog(space);
  try {
    writeSync(fd, `[${TUNNEL_TAG}] ${new Date().toISOString()} ${text}\n`);
  } finally {
    closeSync(fd);
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

/** Loops first (so they can't restart their clients), then the clients; SIGKILL whatever is left after 3s. */
async function stopProcs(all: () => Array<{ pid: number; supervisor: boolean }>): Promise<Array<{ pid: number }>> {
  const procs = all();
  const kill = (pid: number, sig: NodeJS.Signals) => {
    try {
      process.kill(pid, sig);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
    }
  };
  for (const p of procs.filter((p) => p.supervisor)) kill(p.pid, "SIGTERM");
  for (const p of procs.filter((p) => !p.supervisor)) kill(p.pid, "SIGTERM");
  for (let i = 0; i < 30 && all().length; i++) await sleep(100);
  for (const p of all()) kill(p.pid, "SIGKILL");
  return procs;
}

async function stopGateway(space: string, why: string): Promise<void> {
  const procs = await stopProcs(() => gatewayProcs(space));
  logLine(space, `stopped the gateway relay (pid ${procs.map((p) => p.pid).join(", ")}) — ${why}`);
}

/** Stop the space's tunnel and its gateway relay. */
export async function stopBrokerTunnel(space: string, why: string): Promise<boolean> {
  const procs = await stopProcs(() => [...tunnelProcs(space), ...gatewayProcs(space)]);
  if (!procs.length) return false;
  logLine(space, `stopped (${why})`);
  console.error(`paw: stopped ${space}'s broker tunnel (pid ${procs.map((p) => p.pid).join(", ")}) — ${why}`);
  return true;
}

/**
 * The space's tunnel is up and carries a verified broker greeting, or this throws. No tunnel on the record → nothing
 * (a tunnel left from an earlier record is stopped by a full restart, never here: running daemons may still use it).
 * Running with the current config → adopted. Running with an older config (the record changed) → restarted.
 */
export async function ensureBrokerTunnel(space: string, readyMs = TUNNEL_READY_MS): Promise<"none" | "running" | "started"> {
  const rec = readRemoteMesh(space);
  if (!rec?.tunnel) return "none";
  mkdirSync(tunnelDir(space), { recursive: true, mode: 0o700 });
  // ensure() (under the space's lifecycle lock) and the keeper sweep (under none) may race: one starter at a time.
  return withStartLock(space, () => startOrAdopt(space, rec, readyMs), readyMs);
}

/** The space's one-starter-at-a-time lock: the tunnel's start and its gateway relay's both run under it. */
function withStartLock<T>(space: string, fn: () => Promise<T>, readyMs = TUNNEL_READY_MS): Promise<T> {
  return withFileLockAsync(join(tunnelDir(space), "start.lock"), fn, { maxWaitMs: readyMs + 15_000, staleMs: readyMs + 60_000 });
}

async function startOrAdopt(space: string, rec: RemoteMesh, readyMs: number): Promise<"running" | "started"> {
  const spec = tunnelSpec(rec);
  const path = tunnelConfPath(space);
  const written = existsSync(path) ? readFileSync(path, "utf8") : undefined;
  if (tunnelProcs(space).length) {
    if (written === spec.conf) {
      await ensureGateway(space, spec.port);
      return "running";
    }
    await stopBrokerTunnel(space, "the space's record names another tunnel now");
  }
  const rivals = wireproxiesUsing(spec.tunnel.wgConfig, path);
  if (rivals.length)
    throw new Error(
      `paw: space ${space}'s broker tunnel not started — another wireproxy already uses WireGuard config ${spec.tunnel.wgConfig} (${rivals.map((r) => `pid ${r.pid}, -c ${r.conf}`).join("; ")}). ` +
        "Two clients on one peer key fight over the endpoint and both degrade; stop that one, or give this home its own peer (one peer per running tunnel)",
    );
  const busy = await probeTunnel(spec.port, spec.servername, 1500);
  if (busy.ok || !/nothing listens/.test(busy.why))
    throw new Error(`paw: ${TUNNEL_HOST}:${spec.port} (space ${space}'s tunnel port) is already taken by a process that isn't this space's tunnel — pick another port in \`paw mesh add ${space} --server tls://${TUNNEL_HOST}:<port> …\``);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, spec.conf, { mode: 0o600 });
  renameSync(tmp, path);
  rmSync(healthPath(space), { force: true });
  logLine(space, `starting ${spec.bin} → ${spec.tunnel.target} on ${TUNNEL_HOST}:${spec.port}`);
  const out = openLog(space);
  try {
    const child = spawn("/bin/sh", ["-c", supervisorScript(TUNNEL_TAG, "wireproxy", REDACT_FILTER), TUNNEL_TAG, spec.bin, "-s", "-c", path], {
      detached: true,
      stdio: ["ignore", out, out],
      env: { PATH: "/usr/bin:/bin", HOME: homedir() },
    });
    child.unref();
  } finally {
    closeSync(out);
  }
  let last: TunnelProbe = { ok: false, why: "not probed" };
  for (const t0 = Date.now(); Date.now() - t0 < readyMs; await sleep(250)) {
    last = await probeTunnel(spec.port, spec.servername, Math.min(5000, readyMs));
    if (last.ok) {
      await ensureGateway(space, spec.port);
      return "started";
    }
  }
  throw new Error(
    `paw: space ${space}'s broker tunnel started but carried no verified broker greeting within ${readyMs / 1000}s (${last.why}); ` +
      `it keeps retrying under its supervisor — \`paw mesh log ${space}\` for more:\n${tunnelLogTail(space)}`,
  );
}

/**
 * The gateway relay of a running tunnel (bin/paw-tunnel-gateway.mjs, under the same supervisor loop as wireproxy, its
 * output in tunnel.log): `<vmnet gateway>:<port>` → the tunnel's `127.0.0.1:<port>`, so a sandboxed seat reaches the
 * broker. Only on a machine with Apple's `container` CLI (no VM can run without it); running on `port` → adopted,
 * on another port (the record changed while the gateway outlived its tunnel) → stopped and started fresh. Call it
 * under the space's start.lock (startOrAdopt, the sweep). Returns what it did.
 */
export async function ensureGateway(space: string, port: number): Promise<"no-container" | "running" | "started"> {
  const { containerBin } = await import("./sandbox.ts");
  let bin: string;
  try {
    bin = containerBin();
  } catch {
    return "no-container";
  }
  const procs = gatewayProcs(space);
  const sup = procs.filter((p) => p.supervisor);
  if (sup.length === 1 && sup[0]!.port === port && procs.every((p) => p.port === port)) return "running";
  if (procs.length) await stopGateway(space, sup.length ? `its relay runs on another port than the tunnel's ${port}` : "a relay without its supervisor");
  const { nodeBin } = await import("./lifecycle.ts");
  logLine(space, `starting the gateway relay (vmnet gateway:${port} → ${TUNNEL_HOST}:${port}) for sandboxed seats`);
  const out = openLog(space);
  try {
    const child = spawn(
      "/bin/sh",
      ["-c", supervisorScript(GATEWAY_TAG, "gateway relay"), GATEWAY_TAG, nodeBin(), GATEWAY_SCRIPT, "--port", String(port), "--container", bin, "--state", gatewayStatePath(space), "--gateway-for", tunnelConfPath(space)],
      { detached: true, stdio: ["ignore", out, out], env: { PATH: "/usr/bin:/bin", HOME: homedir() } },
    );
    child.unref();
  } finally {
    closeSync(out);
  }
  return "started";
}

/** Restarts the supervisor logged in the last hour (each `wireproxy exited` line). */
export function recentRestarts(space: string, now = Date.now(), home = pawHome()): number {
  let text: string;
  try {
    text = readFileSync(tunnelLogPath(space, home), "utf8");
  } catch {
    return 0;
  }
  return text.split("\n").filter((l) => {
    const m = new RegExp(`^\\[${TUNNEL_TAG}\\] (\\S+) wireproxy exited`).exec(l);
    return m !== null && now - Date.parse(m[1]!) < 3_600_000;
  }).length;
}

function readMisses(space: string): number {
  try {
    const n = Number((JSON.parse(readFileSync(healthPath(space), "utf8")) as { misses?: unknown }).misses);
    return Number.isInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * The keeper tick's duty, per space under this home with a tunnel on its record and paw daemons running here
 * (`daemonsUp`): a missing supervisor is started again ({@link ensureBrokerTunnel}); a running wireproxy that carries
 * no broker greeting for {@link DEAD_TICKS} ticks in a row is killed (its supervisor restarts it, with backoff) —
 * loud in the tunnel log and on stderr. Never starts a tunnel for a space that is down, never touches anything else.
 */
export async function tunnelSweep(daemonsUp: (space: string) => boolean): Promise<string[]> {
  const said: string[] = [];
  for (const rec of listRemoteMeshes()) {
    if (!rec.tunnel || !daemonsUp(rec.space)) continue;
    const space = rec.space;
    try {
      const procs = tunnelProcs(space);
      if (!procs.some((p) => p.supervisor)) {
        if (procs.length) await stopBrokerTunnel(space, "keeper: a wireproxy without its supervisor");
        logLine(space, "keeper: no supervisor running for a space whose daemons are up — starting the tunnel");
        await ensureBrokerTunnel(space);
        said.push(`${space}: broker tunnel started again`);
        continue;
      }
      const spec = tunnelSpec(rec);
      if ((await withStartLock(space, () => ensureGateway(space, spec.port))) === "started") said.push(`${space}: tunnel gateway relay started again`);
      const probe = await probeTunnel(spec.port, spec.servername);
      const misses = probe.ok ? 0 : readMisses(space) + 1;
      writeFileSync(healthPath(space), `${JSON.stringify({ misses, at: new Date().toISOString(), ...(probe.ok ? {} : { why: probe.why }) })}\n`, { mode: 0o600 });
      if (probe.ok || misses < DEAD_TICKS) continue;
      const clients = procs.filter((p) => !p.supervisor);
      logLine(space, `keeper: no broker greeting through the tunnel for ${misses} ticks (${probe.why}) — restarting wireproxy (pid ${clients.map((p) => p.pid).join(", ") || "none"})`);
      for (const p of clients) process.kill(p.pid, "SIGTERM");
      writeFileSync(healthPath(space), `${JSON.stringify({ misses: 0, at: new Date().toISOString(), restarted: true })}\n`, { mode: 0o600 });
      said.push(`${space}: broker tunnel carried nothing for ${misses} ticks (${probe.why}) — wireproxy restarted`);
    } catch (e) {
      said.push(`${space}: broker tunnel check failed: ${(e as Error).message}`);
    }
  }
  return said;
}
