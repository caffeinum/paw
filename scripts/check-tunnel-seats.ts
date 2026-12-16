/**
 * The relays that carry a SANDBOXED seat to a tunneled space's broker (docs/notes/remote-mesh.md#sandboxed-and-kit-seats),
 * hermetic: no VM, no `container`, no WireGuard.
 *
 *   T1 `container network inspect default` parsed; a missing gateway/subnet fails loud
 *   T2 subnet math (v4, v4-mapped v6, junk)
 *   T3 the gateway relay: listens only once its address is on an interface, pipes to the tunnel's end, closes when the
 *      address leaves and listens again when it comes back, drops sources outside the VM subnet (logged once), and says
 *      why while it can't read the network
 *   T4 the VM loopback relay: the default gateway from /proc/net/route; a connection on its port reaches the gateway's
 *   T5 the port forwarder never forwards the tunnel's port (bin/paw-sandbox-forward.mjs `exclude`), said once
 *   T6 paw sleep reads the VM loopback relay and its keeper loop as plumbing (claude seat)
 *
 *   node scripts/check-tunnel-seats.ts
 */
import net from "node:net";
import { networkInterfaces } from "node:os";

const gw = await import("../bin/paw-tunnel-gateway.mjs");
const lb = await import("../bin/paw-vm-loopback.mjs");
const fwd = await import("../bin/paw-sandbox-forward.mjs");
const { vmSessionProcs } = await import("../src/sleep.ts");
const { loopbackKeeperSh } = await import("../src/sandbox.ts");

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${!cond && detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const freePort = () =>
  new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
/** An upstream that answers every line with `ECHO <line>` — stands in for wireproxy's end. */
async function echoServer(): Promise<{ port: number; close(): void }> {
  const srv = net.createServer((s) => s.on("data", (d) => s.write(`ECHO ${d}`)));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return { port: (srv.address() as net.AddressInfo).port, close: () => srv.close() };
}
/** One round trip through host:port, or the error code / "closed". */
function roundTrip(port: number, host = "127.0.0.1"): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => (s.destroy(), resolve("timeout")), 3000);
    s.on("connect", () => s.write("ping"));
    s.on("data", (d) => (clearTimeout(t), s.destroy(), resolve(String(d))));
    s.on("error", (e: NodeJS.ErrnoException) => (clearTimeout(t), resolve(e.code ?? e.message)));
    s.on("close", () => (clearTimeout(t), resolve("closed")));
  });
}

// T1
const inspect = JSON.stringify([{ configuration: { name: "default", mode: "nat" }, id: "default", status: { ipv4Gateway: "192.168.64.1", ipv4Subnet: "192.168.64.0/24", ipv6Subnet: "fd00::/64" } }]);
ok("T1 network inspect → gateway + subnet", JSON.stringify(gw.parseNetworkInspect(inspect)) === JSON.stringify({ gateway: "192.168.64.1", subnet: "192.168.64.0/24" }));
let threw = "";
try {
  gw.parseNetworkInspect(JSON.stringify([{ status: { ipv4Subnet: "192.168.64.0/24" } }]));
} catch (e) {
  threw = (e as Error).message;
}
ok("T1b no ipv4Gateway fails loud", /names no ipv4Gateway/.test(threw), threw);

// T2
ok("T2 in the subnet (v4 and v4-mapped)", gw.inSubnet("192.168.64.41", "192.168.64.0/24") && gw.inSubnet("::ffff:192.168.64.2", "192.168.64.0/24"));
ok("T2b outside: another net, a LAN host, v6, junk", !gw.inSubnet("192.168.65.1", "192.168.64.0/24") && !gw.inSubnet("10.0.0.5", "192.168.64.0/24") && !gw.inSubnet("fd00::1", "192.168.64.0/24") && !gw.inSubnet("999.1.1.1", "192.168.64.0/24") && !gw.inSubnet(undefined as never, "192.168.64.0/24"));

// T3 — the gateway is 127.0.0.1 here (any address this host has), its port differs from the upstream's.
{
  const up = await echoServer();
  const port = await freePort();
  const notes: string[] = [];
  let present = false;
  let discoverFails = true;
  let discovers = 0;
  let subnet = "127.0.0.0/8";
  const states: unknown[] = [];
  const g = gw.startGateway({
    port,
    upstream: { host: "127.0.0.1", port: up.port },
    discover: async () => {
      discovers++;
      if (discoverFails) throw new Error("container apiserver not running");
      return { gateway: "127.0.0.1", subnet };
    },
    hasAddress: () => present,
    note: (m: string) => notes.push(m),
    onState: (s: unknown) => states.push(s),
    pollMs: 50,
    rediscoverMs: 0,
  });
  await sleep(200);
  ok("T3a the network can't be read → not listening, why said once", (await roundTrip(port)) === "ECONNREFUSED" && notes.filter((n) => /can't read the VM network: container apiserver not running/.test(n)).length === 1 && /can't read/.test(String(g.state().why)), notes.join(" | "));
  discoverFails = false;
  await sleep(200);
  ok("T3b network read, address not on any interface (no VM yet) → waits, never exits", (await roundTrip(port)) === "ECONNREFUSED" && /waiting for 127\.0\.0\.1/.test(String(g.state().why)) && discovers > 2);
  present = true;
  await sleep(200);
  ok("T3c the address appears → listens on it and relays to the tunnel's end", (await roundTrip(port)) === "ECHO ping" && g.state().bound === `127.0.0.1:${port}`, JSON.stringify(g.state()));
  // The listener's own address (server.address(), not the discovered gateway) and reachability elsewhere: a wildcard
  // bind would answer on this host's other addresses (then drop by subnet) instead of refusing the connection.
  const other = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address;
  ok("T3c2 bound to the gateway address only, never a wildcard", g.state().bound === `127.0.0.1:${port}` && (!other || (await roundTrip(port, other)) === "ECONNREFUSED"), `${JSON.stringify(g.state())} other=${other} → ${other ? await roundTrip(port, other) : "-"}`);
  if (!other) console.log("  (no non-loopback IPv4 address here: T3c2 checked the bound address only)");
  present = false;
  await sleep(200);
  ok("T3d the address leaves (bridge torn down) → closed", (await roundTrip(port)) === "ECONNREFUSED" && g.state().bound === null && notes.some((n) => /left this host's interfaces/.test(n)));
  present = true;
  await sleep(200);
  ok("T3e it comes back → listening again", (await roundTrip(port)) === "ECHO ping");
  subnet = "10.0.0.0/8";
  present = false;
  await sleep(150);
  present = true;
  await sleep(200);
  const r1 = await roundTrip(port);
  const r2 = await roundTrip(port);
  ok("T3f a source outside the VM subnet is dropped, logged once", [r1, r2].every((r) => r === "closed" || r === "ECONNRESET") && notes.filter((n) => /refused a connection from 127\.0\.0\.1 — not in the VM subnet 10\.0\.0\.0\/8/.test(n)).length === 1, `${r1} ${r2} ${notes.join(" | ")}`);
  ok("T3g every change reached onState (gateway.json)", states.length >= 4 && states.some((s) => (s as { bound: unknown }).bound));
  g.stop();
  await sleep(100);
  ok("T3h stop closes it", (await roundTrip(port)) === "ECONNREFUSED");
  up.close();
}

// T4
{
  const route = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t0140A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t0040A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0\n";
  ok("T4 /proc/net/route → the default gateway (little-endian hex)", lb.defaultGateway(route) === "192.168.64.1");
  ok("T4b no default route → undefined", lb.defaultGateway("Iface\tDestination\tGateway\neth0\t0040A8C0\t00000000\t0001\n") === undefined);
  const up = await echoServer();
  const port = await freePort();
  const srv = await lb.startLoopback({ port, targetPort: up.port, target: () => "127.0.0.1", note: () => {} });
  ok("T4c a connection on the VM's loopback port reaches the gateway's", (await roundTrip(port)) === "ECHO ping");
  srv.close();
  up.close();
}

// T5
{
  const notes: string[] = [];
  const f = fwd.startForwarder({
    transport: { listListening: async () => [{ port: 41001, addrs: ["127.0.0.1"] }, { port: 41002, addrs: ["0.0.0.0"] }], relay: () => { throw new Error("no relay in this check"); } },
    note: (m: string) => notes.push(m),
    container: "c",
    pollMs: 60_000,
    bind: ["127.0.0.1"],
    exclude: [41001],
  });
  await sleep(200);
  await f.poll();
  ok("T5 the tunnel's port is never forwarded, the others are", JSON.stringify(f.forwarded()) === "[41002]" && !f.skipped().includes(41001), JSON.stringify({ fw: f.forwarded(), sk: f.skipped() }));
  ok("T5b …said once", notes.filter((n) => /forward 41001: never forwarded — the broker tunnel's port/.test(n)).length === 1, notes.join(" | "));
  f.stop();
}

// T6
{
  const ps = ["  1     0  100 /sbin/init", " 10     1   99 /usr/local/bin/claude --resume x", " 11    12   99 /usr/local/bin/node /paw/seat/paw-vm-loopback.mjs 14999 /tmp/paw-vm-loopback.ready", ` 12     1   99 /bin/sh -c ${loopbackKeeperSh(14999)}`].join("\n");
  const p = vmSessionProcs(ps);
  ok("T6 paw sleep: a claude seat's loopback relay is plumbing, not detached work", p.ok && p.detached.length === 0, JSON.stringify(p));
}

console.log(fails ? `\n${fails} FAILED` : "\ncheck:tunnel-seats passed");
process.exit(fails ? 1 : 0);
