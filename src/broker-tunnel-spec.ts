/**
 * The broker tunnel SETTING of a remote space (`tunnel` on its record, src/remote-mesh.ts): reach the space's broker
 * through a userspace WireGuard client (wireproxy) instead of the public internet. The client forwards
 * `127.0.0.1:<port>` to the broker's PRIVATE address (`target`, e.g. Fly's `<app>.internal:4222` on 6PN), so the
 * record's server is `tls://127.0.0.1:<port>` and its `tlsServername` the broker certificate's hostname (#187).
 *
 * Pure checks only (plus one stat for the config's mode): every paw process reads remote records, so nothing here
 * may start or dial anything. The daemon side is src/broker-tunnel.ts. → docs/notes/remote-mesh.md#wireguard-tunnel
 */
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

export interface BrokerTunnel {
  /** Absolute path of a wg-quick style WireGuard config (`[Interface]` + `[Peer]`). Holds a private key: 0600,
   *  owned by this user, never read by paw beyond its mode; wireproxy reads it by path. */
  wgConfig: string;
  /** The broker's private `host:port` inside the WireGuard network (a 6PN `.internal` name, an IP, `[v6]:port`). */
  target: string;
}

/** The host the tunnel binds — loopback only, so nothing off this machine can ride it. */
export const TUNNEL_HOST = "127.0.0.1";

/** `host:port` with a DNS name, an IPv4 or a bracketed IPv6 and a port in range. */
export function checkTunnelTarget(raw: string, where: string): string {
  const m = /^(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?):(\d{1,5})$/.exec(raw);
  const port = m ? Number(m[2]) : 0;
  if (!m || port < 1 || port > 65535)
    throw new Error(`paw: ${where}: tunnel target "${raw}" must be host:port (a private name such as <app>.internal:4222, an IP, or [v6]:port)`);
  return raw;
}

/** An absolute path, and nothing else is judged here (the record parse must not stat). */
export function checkWgConfigPath(raw: string, where: string): string {
  if (!isAbsolute(raw)) throw new Error(`paw: ${where}: WireGuard config "${raw}" must be an absolute path`);
  return raw;
}

/** The config exists, is a regular file owned by `uid` and readable by nobody else (it holds a private key). Throws
 *  with the exact fix; the contents are never read. */
export function checkWgConfigFile(path: string, where: string, uid: number = process.getuid?.() ?? 0): void {
  checkWgConfigPath(path, where);
  let st;
  try {
    st = statSync(path);
  } catch (e) {
    throw new Error(`paw: ${where}: WireGuard config ${path} can't be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
  }
  if (!st.isFile()) throw new Error(`paw: ${where}: WireGuard config ${path} is not a regular file`);
  if (st.uid !== uid) throw new Error(`paw: ${where}: WireGuard config ${path} is owned by uid ${st.uid}, not you (${uid}) — it holds a private key`);
  const mode = st.mode & 0o777;
  if (mode & 0o077)
    throw new Error(`paw: ${where}: WireGuard config ${path} is ${mode.toString(8).padStart(4, "0")} — it holds a private key; \`chmod 600 ${path}\``);
}

/** A tunnel needs the record's server to be the tunnel's own loopback end (`tls://127.0.0.1:<port>`) and a TLS server
 *  name (the broker's certificate never names 127.0.0.1). Returns the port the tunnel binds. */
export function checkTunnelServer(server: string, tlsServername: string | undefined, where: string): number {
  const u = new URL(server);
  if (u.hostname !== TUNNEL_HOST)
    throw new Error(`paw: ${where}: a tunneled space's server must be the tunnel's local end tls://${TUNNEL_HOST}:<port> (got ${server})`);
  if (!tlsServername)
    throw new Error(`paw: ${where}: a tunneled space needs --tls-servername <the broker certificate's hostname> — its certificate never names ${TUNNEL_HOST}`);
  return Number(u.port);
}

/** The record field, parsed: an object with exactly these two strings. */
export function parseTunnel(v: unknown, where: string): BrokerTunnel {
  const t = v as Partial<BrokerTunnel>;
  if (typeof t !== "object" || t === null || typeof t.wgConfig !== "string" || typeof t.target !== "string")
    throw new Error(`paw: ${where}: tunnel must be {wgConfig, target}`);
  return { wgConfig: checkWgConfigPath(t.wgConfig, where), target: checkTunnelTarget(t.target, where) };
}
