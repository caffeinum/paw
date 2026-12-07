/**
 * Hermetic check for the nats.js reconnect patch (patches/@nats-io__transport-node@3.4.0.patch and the
 * bundled copy in patches/@cotal-ai__connector-claude-code@0.192.0.patch). A fake NATS server on loopback
 * accepts the client, then black-holes it (stops reading, never closes) while 32MB of publishes back up the
 * socket's write buffer. The client's PING timeout must still close that connection and redial — unpatched,
 * the close awaited a goodbye write that never drains and the client sat on the dead link (the sandboxed
 * agents' 15-minute mesh outages). → docs/notes/sandbox.md#mesh-reconnect
 *
 * And the abandoned dial: a server that accepts and never greets (toxiproxy's `timeout` toxic). The client's
 * connect timeout must reject AND close the socket — unpatched, the transport skipped its close for a connection
 * that never finished, and the socket held the process open until the peer hung up (chaos B5, round 3).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { connect } from "@nats-io/transport-node";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};

async function blackholedClientRedials(): Promise<boolean> {
  const conns: net.Socket[] = [];
  const server = net.createServer((s) => {
    conns.push(s);
    s.on("error", () => {});
    s.write('INFO {"server_id":"check","version":"2.12.0","proto":1,"max_payload":8388608,"headers":true}\r\n');
    if (conns.length === 1) return;
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString("latin1");
      for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (line.startsWith("PING")) s.write("PONG\r\n");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  // The first connection must answer the handshake PING before it goes dark.
  const first = new Promise<net.Socket>((r) => server.once("connection", r));
  const pending = connect({ servers: `127.0.0.1:${port}`, pingInterval: 500, maxPingOut: 2, reconnectTimeWait: 100, maxReconnectAttempts: -1 });
  (await first).once("data", () => conns[0].write("PONG\r\n"));
  const nc = await pending;
  conns[0].pause();
  const big = new Uint8Array(512 * 1024);
  for (let i = 0; i < 64; i++) nc.publish("check.fill", big);
  const deadline = Date.now() + 8000;
  while (conns.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  const redialed = conns.length >= 2;
  for (const s of conns) s.destroy();
  server.close();
  await nc.close().catch(() => {});
  return redialed;
}

ok("a stale connection with a backed-up write buffer is closed and redialed", await blackholedClientRedials());

async function silentGreetingIsClosed(): Promise<{ rejected: boolean; peerSawClose: boolean }> {
  let peer: net.Socket | undefined;
  let markRejected!: (v: boolean) => void;
  const rejectedP = new Promise<boolean>((r) => (markRejected = r));
  const closed = new Promise<void>((r) => {
    const server = net.createServer((s) => {
      peer = s;
      s.on("error", () => {});
      s.on("close", () => {
        server.close();
        r();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      void connect({ servers: `127.0.0.1:${port}`, timeout: 500, reconnect: false, maxReconnectAttempts: 0 }).then(
        (nc) => nc.close(),
        () => markRejected(true),
      );
    });
  });
  const rejected = await Promise.race([rejectedP, new Promise<boolean>((r) => setTimeout(() => r(false), 3000).unref())]);
  const peerSawClose = await Promise.race([closed.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 3000).unref())]);
  peer?.destroy();
  return { rejected, peerSawClose };
}

const silent = await silentGreetingIsClosed();
ok("a connect to a server that never greets rejects at its timeout", silent.rejected);
ok("that abandoned dial's socket is closed, not left holding the process open", silent.peerSawClose);

const mcp = readFileSync(createRequire(import.meta.url).resolve("@cotal-ai/connector-claude-code/mcp"), "utf8");
ok("the cotal MCP server's bundled transport bounds its goodbye flush", mcp.includes("paw patch: bound the goodbye flush"));
ok("the cotal MCP server's bundled transport destroys an abandoned dial", mcp.includes("if(!this.connected){/* paw patch: destroy an abandoned dial */"));
ok(
  "the cotal MCP server's bundled transport no longer awaits an unbounded goodbye write",
  !/await this\._send\(new TextEncoder\(\)\.encode\(""\)\)/.test(mcp),
);

// review of PR #171, finding 8: c899529 patched the transport and the MCP server's copy; every other seat-side bundle of
// nats.js kept the early return, and a long-lived seat leaked a socket on each redial that met the connect timeout
{
  const { join } = await import("node:path");
  const pkgRoot = (pkg: string) => join(new URL("..", import.meta.url).pathname, "node_modules", pkg); // package.json isn't exported
  const bundles: Array<[string, string]> = [
    ["@cotal-ai/connector-claude-code", "dist/structured-host.cjs"],
    ["@cotal-ai/connector-codex", "dist/host.js"],
    ["@cotal-ai/connector-codex", "dist/personal.js"],
    ["@cotal-ai/connector-hermes", "dist/launch.js"],
    ["@cotal-ai/connector-opencode", "dist/plugin/index.js"],
  ];
  for (const [pkg, file] of bundles) {
    const src = readFileSync(join(pkgRoot(pkg), file), "utf8");
    ok(
      `${pkg}/${file}'s bundled transport remembers the socket it dials and destroys an abandoned dial`,
      src.includes("*/this.dialing=socket;") && src.includes("if(!this.connected){/* paw patch: destroy an abandoned dial */this.done=true;this.dialing?.destroy();this.socket?.destroy();return}") && !/async _closed\([A-Za-z0-9_$]+,internal=true\)\{if\(!this\.connected\)return;/.test(src),
    );
  }
}

// The bounded goodbye flush, run as each copy SHIPS it: the NodeTransport's `_closed` cut out of the bundle and called on a
// transport whose goodbye write never drains (a dead link with a backed-up send buffer). It must finish — close the
// socket and resolve `closed()` — about 1s later. Unbounded it never returns, the stale connection is never closed and
// the seat never redials (the 2026-10-29 15-minute VM outages). Every seat-side bundle runs a resident connection: the
// claude connector's mcp.cjs had the bound since that incident; its structured-host.cjs and connector-codex/-hermes/
// -opencode got it 2026-12-07 (testing.md round 6).
{
  const { join } = await import("node:path");
  const root = new URL("..", import.meta.url).pathname;
  /** `async _closed(<err>, internal = true) {…}` — the node transport's (the bundles' other transport has `_internal`),
   *  cut by brace matching that skips strings and comments; a template literal or a regex in it is refused, loud. */
  const closedMethod = (src: string, where: string): string => {
    const start = src.search(/async _closed\(\s*[A-Za-z0-9_$]+\s*,\s*internal\s*=\s*true\s*\)\s*\{/);
    if (start < 0) throw new Error(`${where}: no NodeTransport _closed(…, internal = true) in it`);
    let depth = 0;
    for (let i = src.indexOf("{", start); i < src.length; i++) {
      const c = src[i]!;
      if (c === '"' || c === "'") {
        for (i++; src[i] !== c; i++) if (src[i] === "\\") i++;
      } else if (c === "/" && src[i + 1] === "*") i = src.indexOf("*/", i + 2) + 1;
      else if (c === "/" && src[i + 1] === "/") i = src.indexOf("\n", i);
      else if (c === "`" || (c === "/" && /[=(,:!&|?{};]\s*$/.test(src.slice(Math.max(0, i - 8), i)))) throw new Error(`${where}: a template or regex literal in _closed — extend the cutter`);
      else if (c === "{") depth++;
      else if (c === "}" && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error(`${where}: _closed never closes its brace`);
  };
  const copies: Array<[string, string]> = [
    ["@nats-io/transport-node", "lib/node_transport.js"],
    ["@cotal-ai/connector-claude-code", "dist/mcp.cjs"],
    ["@cotal-ai/connector-claude-code", "dist/structured-host.cjs"],
    ["@cotal-ai/connector-codex", "dist/host.js"],
    ["@cotal-ai/connector-codex", "dist/personal.js"],
    ["@cotal-ai/connector-hermes", "dist/launch.js"],
    ["@cotal-ai/connector-opencode", "dist/plugin/index.js"],
  ];
  for (const [pkg, file] of copies) {
    const where = `${pkg}/${file}`;
    let outcome: string;
    try {
      const closed = new Function(`return ({ ${closedMethod(readFileSync(join(root, "node_modules", pkg, file), "utf8"), where)} })._closed;`)() as (this: unknown, err?: Error, internal?: boolean) => Promise<void>;
      const seen = { destroyed: false, notified: false };
      const transport = {
        connected: true,
        done: false,
        options: {},
        socket: { removeAllListeners() {}, destroy: () => void (seen.destroyed = true) },
        _send: () => new Promise<void>(() => {}), // the kernel never takes the write: it never settles
        closedNotification: { resolve: () => void (seen.notified = true) },
      };
      const t0 = Date.now();
      let timer: NodeJS.Timeout | undefined; // held (not unref'd): an unbounded _closed leaves nothing else to keep the loop alive
      const done = await Promise.race([closed.call(transport, undefined, true).then(() => true), new Promise<boolean>((r) => (timer = setTimeout(() => r(false), 3000)))]);
      clearTimeout(timer);
      const ms = Date.now() - t0;
      outcome = done && seen.destroyed && seen.notified && ms >= 900 && ms < 2000 ? "" : `finished: ${done}, socket destroyed: ${seen.destroyed}, closed() resolved: ${seen.notified}, after ${ms}ms`;
    } catch (e) {
      outcome = (e as Error).message;
    }
    ok(`${where}: a goodbye write that never drains is given 1s, then the socket is closed`, !outcome, outcome);
  }
}

if (fails) {
  console.error(`\n${fails} check(s) failed`);
  process.exit(1);
}
console.log("\nall nats reconnect checks passed");
process.exit(0);
