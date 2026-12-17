/**
 * ONE probe of the real network path to a remote space's broker — what every seat's connect walks before its
 * credentials matter: DNS, TCP, the broker's plaintext NATS INFO line, then the TLS upgrade verified as the name the
 * record pins. No CONNECT, no creds: nothing past TLS is sent, so the broker sees an anonymous socket that hangs up.
 *
 * Raw sockets of our own (node:net/tls), never nats.js: the broker guard (src/broker-guard.ts) wraps nats-core's
 * classes only, so a probe never counts against its budget nor feeds its backoff.
 *
 * A tunneled space (src/broker-tunnel.ts) dials `tls://127.0.0.1:<port>` — the record's `server` — and that is the
 * path probed: it is what the seats use. The TLS name is the record's `tlsServername`, else the URL's host. A private
 * CA is trusted through NODE_EXTRA_CA_CERTS like every other paw connection (node reads it at startup).
 *
 * Distinct from src/link-probe.ts (chat's PING on an open connection). → docs/notes/remote-mesh.md#broker-link-probe
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { createConnection, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { serverHostPort } from "./connect-diag.ts";

/** How a probe failed, in paw's reason words (src/ux.ts) plus the two a raw probe can tell apart:
 *  `cert rejected` (TLS verification refused the broker's certificate) and `not a broker` (no NATS INFO, or a broker
 *  that offers no TLS — a remote space requires it). */
export type ProbeFail = "connection refused" | "hung up" | "no answer" | "no route" | "dns failed" | "cert rejected" | "not a broker";

export const PROBE_FAILS: readonly ProbeFail[] = ["connection refused", "hung up", "no answer", "no route", "dns failed", "cert rejected", "not a broker"];

export type ProbeResult = { ok: true; ms: number } | { ok: false; kind: ProbeFail; ms: number; detail: string };

export interface ProbeTarget {
  host: string;
  port: number;
  /** The name the certificate is verified as; undefined = the host is an IP and the cert must carry that IP. */
  servername?: string;
}

/** The hard ceiling of one probe, every step included. */
export const PROBE_TIMEOUT_MS = 10_000;
/** After the handshake, how long the probe waits for the broker to close its end before dropping the socket. */
export const CLOSE_WAIT_MS = 2_000;

/** A record's probe target: its `server` (a tunnel's local end included) verified as its `tlsServername`, else the host. */
export function probeTargetOf(rec: { server: string; tlsServername?: string }): ProbeTarget {
  const { host, port } = serverHostPort(rec.server);
  const servername = rec.tlsServername ?? (isIP(host) ? undefined : host);
  return { host, port, ...(servername ? { servername } : {}) };
}

const CERT_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_GET_ISSUER_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_UNTRUSTED",
  "CERT_REJECTED",
  "HOSTNAME_MISMATCH",
]);

/** Pure: the failure word for an error raised at `stage`. Unknown codes are `hung up` with the raw text kept in `detail`. */
export function classifyProbeError(stage: "dns" | "tcp" | "info" | "tls", e: { code?: string; message?: string }): ProbeFail {
  const code = e.code ?? "";
  if (stage === "dns") return "dns failed";
  if (code === "ECONNREFUSED") return "connection refused";
  if (code === "ENETUNREACH" || code === "EHOSTUNREACH" || code === "ENETDOWN" || code === "EHOSTDOWN") return "no route";
  if (code === "ETIMEDOUT") return "no answer";
  if (stage === "tls" && CERT_CODES.has(code)) return "cert rejected";
  return "hung up";
}

/** One probe, never throws, never outlives `timeoutMs` (its sockets are destroyed at the deadline). The handshake's
 *  time is the result; the close after it is clean (close_notify, then the broker's close) and costs ≤ {@link CLOSE_WAIT_MS}. */
export function probeBroker(target: ProbeTarget, opts: { timeoutMs?: number; lookup?: (host: string) => Promise<{ address: string }> } = {}): Promise<ProbeResult> {
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const lookup = opts.lookup ?? ((h: string) => dnsLookup(h));
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  return new Promise((resolve) => {
    let done = false;
    let stage: "dns" | "tcp" | "info" | "tls" = "dns";
    let sock: Socket | undefined;
    let tls: TLSSocket | undefined;
    /** The handshake's ms once it completed: from then on the probe is ok, whatever its close does. */
    let okMs: number | undefined;
    const finish = (r: ProbeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(closeTimer);
      tls?.destroy();
      sock?.destroy();
      resolve(r);
    };
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const fail = (kind: ProbeFail, detail: string) => finish(okMs !== undefined ? { ok: true, ms: okMs } : { ok: false, kind, ms: ms(), detail });
    const onError = (e: NodeJS.ErrnoException) => fail(classifyProbeError(stage, e), `${stage}: ${e.code ?? e.message}`);
    const timer = setTimeout(() => fail("no answer", `${stage}: nothing within ${timeoutMs}ms`), timeoutMs);

    const dial = (address: string) => {
      if (done) return;
      stage = "tcp";
      sock = createConnection({ host: address, port: target.port });
      sock.once("error", onError);
      sock.once("close", () => fail("hung up", `${stage}: the broker closed the connection`));
      sock.once("connect", () => (stage = "info"));
      let buf = "";
      const onData = (d: Buffer) => {
        buf += d.toString("latin1");
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return buf.length > 64 * 1024 ? fail("not a broker", "info: no line end in 64KiB") : undefined;
        sock!.off("data", onData);
        const m = /^INFO\s+(\{.*\})\s*$/.exec(buf.slice(0, nl));
        if (!m) return fail("not a broker", `info: ${JSON.stringify(buf.slice(0, 40))}`);
        let info: Record<string, unknown>;
        try {
          info = JSON.parse(m[1]!) as Record<string, unknown>;
        } catch {
          return fail("not a broker", "info: its JSON does not parse");
        }
        if (info.tls_required !== true && info.tls_available !== true) return fail("not a broker", "info: the broker offers no TLS");
        stage = "tls";
        sock!.removeAllListeners("close");
        sock!.removeAllListeners("error");
        sock!.on("error", () => {});
        tls = tlsConnect({ socket: sock!, host: target.host, ...(target.servername ? { servername: target.servername } : {}) });
        // A clean goodbye, not a cut: destroying the socket right at secureConnect drops the client's TLS 1.3
        // Finished, and the broker logs `TLS handshake error: EOF` for every probe — the very line a real Fly EOF
        // shows. end() flushes it and sends close_notify; the probe resolves when the broker closes (≤ CLOSE_WAIT_MS).
        tls.once("secureConnect", () => {
          okMs = ms();
          tls!.end();
          closeTimer = setTimeout(() => finish({ ok: true, ms: okMs! }), Math.min(CLOSE_WAIT_MS, timeoutMs));
        });
        tls.on("data", () => {});
        tls.once("error", onError);
        tls.once("close", () => fail("hung up", "tls: the broker closed the connection during the handshake"));
      };
      sock.on("data", onData);
    };

    if (isIP(target.host)) dial(target.host);
    else lookup(target.host).then((a) => dial(a.address), (e: NodeJS.ErrnoException) => fail("dns failed", `dns: ${e.code ?? e.message}`));
  });
}
