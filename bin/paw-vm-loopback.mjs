#!/usr/bin/env node
/**
 * Runs INSIDE a sandboxed seat's VM on a tunneled space (docs/notes/remote-mesh.md#sandboxed-and-kit-seats): the VM half
 * of the broker tunnel's reach. The seat dials the record's `tls://127.0.0.1:<port>` unchanged; this listens on the VM's
 * own 127.0.0.1:<port> and pipes each connection to the same port on the VM's default gateway — the host's vmnet
 * address, where bin/paw-tunnel-gateway.mjs relays to wireproxy. TLS stays end to end (the seat verifies the broker's
 * hostname); this only moves bytes.
 *
 *   node /paw/seat/paw-vm-loopback.mjs <port> <ready-file>
 *
 * Started detached by the seat's shell before it execs the seat (src/sandbox.ts sandboxSeatSh), which waits for
 * `<ready-file>` and refuses to start the seat without it. Copied per launch into the read-only seat dir.
 * Plain node, no dependencies.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";

/** `/proc/net/route` text → the default route's gateway (dotted v4), or undefined. Pure. */
export function defaultGateway(routeText) {
  for (const line of routeText.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 3 || f[1] !== "00000000" || f[2] === "00000000") continue;
    const hex = f[2];
    if (!/^[0-9A-Fa-f]{8}$/.test(hex)) continue;
    return [3, 2, 1, 0].map((i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16)).join(".");
  }
  return undefined;
}

/** Listen on `host:port`, pipe every connection to `target():port`. Resolves with the server once listening. */
export function startLoopback({ host = "127.0.0.1", port, targetPort = port, target, note }) {
  return new Promise((resolve, reject) => {
    const srv = createServer((sock) => {
      let to;
      try {
        to = target();
      } catch (e) {
        note(`no gateway to relay to: ${e.message}`);
        return sock.destroy();
      }
      const up = connect({ host: to, port: targetPort });
      up.on("error", (e) => {
        note(`relay to ${to}:${targetPort} failed: ${e.code ?? e.message}`);
        sock.destroy();
      });
      sock.on("error", () => up.destroy());
      sock.pipe(up);
      up.pipe(sock);
    });
    srv.once("error", reject);
    srv.listen({ host, port, exclusive: true }, () => {
      srv.removeListener("error", reject);
      resolve(srv);
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.argv[2]);
  const ready = process.argv[3];
  const note = (msg) => process.stderr.write(`[paw-vm-loopback] ${new Date().toISOString()} ${msg}\n`);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !ready) {
    note("usage: paw-vm-loopback.mjs <port> <ready-file>");
    process.exit(2);
  }
  const target = () => {
    const gw = defaultGateway(readFileSync("/proc/net/route", "utf8"));
    if (!gw) throw new Error("/proc/net/route has no default route");
    return gw;
  };
  try {
    note(`relaying 127.0.0.1:${port} → ${target()}:${port} (the host's broker tunnel gateway)`);
    await startLoopback({ port, target, note });
  } catch (e) {
    note(`can't start: ${e.code ?? e.message}`);
    process.exit(1);
  }
  writeFileSync(ready, `${process.pid}\n`);
}
