#!/usr/bin/env node
/**
 * The broker tunnel's gateway relay (docs/notes/remote-mesh.md#sandboxed-and-kit-seats): the HOST half of how a
 * sandboxed seat reaches a tunneled space's broker. The tunnel's local end is the host's 127.0.0.1:<port>, which a VM
 * can't reach (its 127.0.0.1 is its own); the one host address every VM reaches is the vmnet gateway (`container
 * network inspect default` → status.ipv4Gateway). This relay listens on `<gateway>:<port>` — never a wildcard — and
 * pipes each connection to `127.0.0.1:<port>` (wireproxy). The VM half is bin/paw-vm-loopback.mjs, so the seat keeps
 * dialing `tls://127.0.0.1:<port>` and verifies the broker's certificate end to end: this relay only sees ciphertext.
 *
 * - A connection whose source is not in the vmnet subnet is dropped (the host forwards IP, so a LAN peer could route
 *   to the gateway address).
 * - The bridge exists only while some VM runs, and vmnet may hand out another subnet: the relay binds when the gateway
 *   address is on an interface, closes when it goes, re-reads the network when it is missing, and never exits for it.
 * - State for `paw doctor` in `--state <file>` ({bound, gateway, subnet, why, at}); one log line per change on stdout
 *   (the supervisor's log).
 *
 *   node paw-tunnel-gateway.mjs --port <p> --container <bin> --state <file> --gateway-for <the tunnel's wireproxy.conf>
 *
 * Run under paw's supervisor (src/supervisor.ts) beside wireproxy, by src/broker-tunnel.ts; `--gateway-for` is its
 * signature (last on the command line). Plain node ESM, no dependencies.
 */
import { spawn } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";

export const POLL_MS = 2_000;
/** How often a MISSING gateway address makes the relay ask `container` for the network again. */
export const REDISCOVER_MS = 30_000;

/** `container network inspect default` JSON → { gateway, subnet } (IPv4), or throws naming what is missing. Pure. */
export function parseNetworkInspect(json) {
  const rows = JSON.parse(json);
  const s = (Array.isArray(rows) ? rows[0] : rows)?.status;
  const gateway = s?.ipv4Gateway;
  const subnet = s?.ipv4Subnet;
  if (typeof gateway !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(gateway)) throw new Error("`container network inspect default` names no ipv4Gateway");
  if (typeof subnet !== "string" || !/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(subnet)) throw new Error("`container network inspect default` names no ipv4Subnet");
  return { gateway, subnet };
}

function v4(ip) {
  const m = /^(?:::ffff:)?(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip ?? "");
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return undefined;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/** Is `ip` (v4, or v4-mapped v6) inside `cidr`? Anything unparsable is outside. Pure. */
export function inSubnet(ip, cidr) {
  const [base, bitsRaw] = cidr.split("/");
  const a = v4(ip);
  const b = v4(base);
  const bits = Number(bitsRaw);
  if (a === undefined || b === undefined || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((a & mask) >>> 0) === ((b & mask) >>> 0);
}

/** Is `addr` configured on any interface of this machine right now? */
export function hostHasAddress(addr) {
  return Object.values(networkInterfaces()).some((list) => (list ?? []).some((i) => i.family === "IPv4" && i.address === addr));
}

/** The live discovery: `container network inspect default`. */
export function containerDiscover(bin) {
  return () =>
    new Promise((resolve, reject) => {
      const c = spawn(bin, ["network", "inspect", "default"], { stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
      let out = "";
      let err = "";
      c.stdout.on("data", (d) => (out += d));
      c.stderr.on("data", (d) => (err += d));
      c.on("error", reject);
      c.on("close", (code) => {
        if (code !== 0) return reject(new Error(`\`${bin} network inspect default\` exited ${code}: ${err.trim().slice(0, 200)}`));
        try {
          resolve(parseNetworkInspect(out));
        } catch (e) {
          reject(e);
        }
      });
    });
}

/**
 * Start the relay. `discover()` → Promise<{gateway, subnet}>; `hasAddress(ip)` → is it on an interface now;
 * `upstream` = { host, port } (wireproxy); `port` the gateway-side port; `note(msg)` one log line; `onState(state)`
 * on every change. Returns { stop(), state(), tick() }.
 */
export function startGateway({ port, upstream, discover, hasAddress = hostHasAddress, note, onState = (/** @type {unknown} */ _s) => {}, pollMs = POLL_MS, rediscoverMs = REDISCOVER_MS, now = Date.now }) {
  let net; // { gateway, subnet }
  let lastDiscover = 0;
  let server;
  let bound = "";
  let why = "starting";
  let stopped = false;
  let busy = false;
  let lastSaid = "";
  const conns = new Set();
  const refusedFrom = new Set();

  const say = (msg) => {
    if (msg === lastSaid) return;
    lastSaid = msg;
    note(msg);
  };
  const state = () => ({ bound: bound || null, gateway: net?.gateway ?? null, subnet: net?.subnet ?? null, why: bound ? null : why });
  let lastState = "";
  const publish = () => {
    const s = JSON.stringify(state());
    if (s === lastState) return;
    lastState = s;
    onState(state());
  };

  const onConnection = (sock) => {
    const from = sock.remoteAddress ?? "";
    if (!net || !inSubnet(from, net.subnet)) {
      if (!refusedFrom.has(from)) {
        refusedFrom.add(from);
        note(`refused a connection from ${from} — not in the VM subnet ${net?.subnet ?? "(unknown)"}`);
      }
      sock.destroy();
      return;
    }
    const up = connect({ host: upstream.host, port: upstream.port });
    conns.add(sock);
    sock.on("close", () => conns.delete(sock));
    sock.on("error", () => up.destroy());
    up.on("error", (e) => {
      note(`a VM connection from ${from} found no tunnel at ${upstream.host}:${upstream.port} (${e.code ?? e.message})`);
      sock.destroy();
    });
    sock.pipe(up);
    up.pipe(sock);
  };

  const close = (reason) => {
    if (!server) return;
    const s = server;
    server = undefined;
    bound = "";
    why = reason;
    s.close();
    for (const c of conns) c.destroy();
    say(`closed ${s.address()?.address ?? ""}:${port} — ${reason}`);
  };

  const bind = (host) =>
    new Promise((resolve, reject) => {
      const s = createServer(onConnection);
      s.once("error", reject);
      s.listen({ host, port, exclusive: true }, () => {
        s.removeListener("error", reject);
        s.on("error", (e) => note(`listener error on ${host}:${port}: ${e.code ?? e.message}`));
        resolve(s);
      });
    });

  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      if (server && net && !hasAddress(net.gateway)) close(`${net.gateway} left this host's interfaces (no VM runs, or vmnet moved)`);
      if (server) return;
      if (!net || (!hasAddress(net.gateway) && now() - lastDiscover >= rediscoverMs)) {
        lastDiscover = now();
        try {
          const found = await discover();
          if (!net || found.gateway !== net.gateway || found.subnet !== net.subnet) say(`vmnet: gateway ${found.gateway}, subnet ${found.subnet}`);
          net = found;
        } catch (e) {
          why = `can't read the VM network: ${e.message}`;
          say(why);
          return;
        }
      }
      if (stopped) return;
      if (!hasAddress(net.gateway)) {
        why = `waiting for ${net.gateway} (the vmnet bridge exists only while a VM runs)`;
        say(why);
        return;
      }
      try {
        server = await bind(net.gateway);
      } catch (e) {
        why = `can't listen on ${net.gateway}:${port} (${e.code ?? e.message})`;
        say(why);
        if (e.code === "EADDRNOTAVAIL") lastDiscover = 0;
        return;
      }
      if (stopped) return close("stopped");
      const at = server.address();
      bound = `${at.address}:${at.port}`;
      if (at.address !== net.gateway) {
        why = `listening on ${bound}, not the gateway ${net.gateway} — refusing to serve`;
        close(why);
        return;
      }
      refusedFrom.clear();
      say(`listening on ${bound} → ${upstream.host}:${upstream.port} (VM subnet ${net.subnet} only)`);
    } finally {
      busy = false;
      publish();
    }
  }

  const timer = setInterval(tick, pollMs);
  void tick();
  return {
    tick,
    state,
    stop() {
      stopped = true;
      clearInterval(timer);
      close("stopped");
      publish();
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const opt = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined) {
      process.stderr.write(`paw tunnel gateway: bad argument ${argv[i]}\n`);
      process.exit(2);
    }
    opt[argv[i].slice(2)] = argv[i + 1];
  }
  const port = Number(opt.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !opt.container || !opt.state || !opt["gateway-for"]) {
    process.stderr.write("usage: paw-tunnel-gateway.mjs --port <p> --container <bin> --state <file> --gateway-for <conf>\n");
    process.exit(2);
  }
  const note = (msg) => process.stdout.write(`[paw-tunnel-gateway] ${new Date().toISOString()} ${msg}\n`);
  const g = startGateway({
    port,
    upstream: { host: "127.0.0.1", port },
    discover: containerDiscover(opt.container),
    note,
    onState: (s) => {
      try {
        writeFileSync(`${opt.state}.tmp`, `${JSON.stringify({ ...s, pid: process.pid, at: new Date().toISOString() })}\n`, { mode: 0o600 });
        renameSync(`${opt.state}.tmp`, opt.state);
      } catch (e) {
        note(`can't write ${opt.state}: ${e.message}`);
      }
    },
  });
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.on(sig, () => {
      g.stop();
      process.exit(0);
    });
}
