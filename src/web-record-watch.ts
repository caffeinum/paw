/**
 * `paw web` follows its space's remote record. The process reads the record's dial facts ONCE — the TLS server-name
 * pins in src/broker-guard-nats.ts at import, the server and the signer root (its creds) in web() — so after
 * `paw mesh add <space> … --force` (a switch to or from a tailnet IP, a WireGuard tunnel, another signer root, a
 * rollback) every `paw web` of that space kept dialing the old server until someone kickstarted its launchd job, and
 * nothing said so.
 *
 * The baseline is the record broker-guard-nats read at import (the same read the pins came from; a change between that
 * and web() reads as a change). Then a cheap stat of the record every {@link RECORD_POLL_MS} (re-parsed only when its
 * inode/mtime/size move) compares the DIAL facts — server, tlsServername, tunnel, root; local ⇔ remote. Other fields
 * (human, flyApp, ts) never trigger. On a change:
 *  - under launchd (XPC_SERVICE_NAME is the web job's label, `dev.cotal.paw-web[.<space>]`, KeepAlive): ONE log line,
 *    then exit — launchd starts it again on the new record;
 *  - in a terminal: nothing restarts it, and exiting would take the page the operator is looking at down with no one
 *    to bring it back, so it keeps serving and prints a loud line naming the restart (once per distinct change).
 * A record that can't be read (parse error, stat error) is a change too: the line names the file and the fix; under
 * launchd the relaunch then fails loud until the record is fixed. → docs/notes/web.md#follows-the-record
 */
import { statSync } from "node:fs";
import { recordsAtStart } from "./broker-guard-nats.ts";
import { WEB_LABEL } from "./launchd-plist.ts";
import { readRemoteMesh, remoteMeshPath, type RemoteMesh } from "./remote-mesh.ts";

export const RECORD_POLL_MS = 5_000;

/** The fields of a record that decide what this process dials and as whom, as one comparable string. */
export function factsOf(r: RemoteMesh | undefined): string {
  if (!r) return "local";
  return JSON.stringify({
    server: r.server,
    tlsServername: r.tlsServername ?? null,
    tunnel: r.tunnel ? { wgConfig: r.tunnel.wgConfig, target: r.tunnel.target } : null,
    root: r.root,
  });
}

/** The space's dial facts on disk now. Throws on a record that can't be read. */
export function dialFacts(space: string): string {
  return factsOf(readRemoteMesh(space));
}

/** Whether this process is the launchd web job (KeepAlive restarts it), judged by the label launchd puts in every job's env. */
export function underWebJob(env: NodeJS.ProcessEnv = process.env): boolean {
  const label = env.XPC_SERVICE_NAME;
  return label === WEB_LABEL || (label?.startsWith(`${WEB_LABEL}.`) ?? false);
}

function stamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.ino}:${s.mtimeMs}:${s.size}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw e;
  }
}

export interface FollowOpts {
  intervalMs?: number;
  supervised?: boolean;
  /** The facts this process dials on. Default: the record as broker-guard-nats read it at import. */
  baseline?: string;
  log?: (line: string) => void;
  exit?: (code: number) => void;
}

/** Start following `space`'s record. Returns a stop function. */
export function followDialRecord(space: string, o: FollowOpts = {}): () => void {
  const path = remoteMeshPath(space);
  const supervised = o.supervised ?? underWebJob();
  const log = o.log ?? ((line: string) => console.error(line));
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const started = o.baseline ?? factsOf(recordsAtStart.find((r) => r.space === space));
  let seen: string | undefined; // undefined ⇒ the first tick reads, whatever moved before it started
  let said = started;
  const tick = (): void => {
    let facts: string;
    let why: string;
    let unreadable = false;
    try {
      const now = stamp(path);
      if (now === seen) return;
      seen = now;
      facts = dialFacts(space);
      why = `${space}'s remote record changed how it dials (${describe(started)} → ${describe(facts)})`;
    } catch (e) {
      seen = undefined; // keep re-reading until it reads
      unreadable = true;
      facts = `error:${(e as Error).message}`;
      why = `${space}'s remote record ${path} can't be read: ${(e as Error).message}`;
    }
    if (facts === said) return;
    said = facts;
    if (facts === started) {
      log(`paw web: ✓ ${space}'s remote record is back to what this process dials`);
      return;
    }
    const fix = `fix it with \`paw mesh add ${space} … --force\` (or \`paw mesh rm ${space}\`)`;
    if (supervised) {
      clearInterval(timer);
      log(unreadable
        ? `paw web: ✕ ${why} — exiting; launchd's restarts of paw web will fail until the record is fixed: ${fix}`
        : `paw web: ${why} — exiting so launchd restarts it on the new record`);
      exit(75);
      return;
    }
    log(unreadable
      ? `paw web: ✕ ${why} — this process keeps serving on the record it started with; ${fix}, then restart \`paw web\``
      : `paw web: ✕ ${why} — this process still dials the OLD broker; restart \`paw web\` (Ctrl-C, run it again)`);
  };
  const timer = setInterval(tick, o.intervalMs ?? RECORD_POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

function describe(facts: string): string {
  if (facts === "local") return "local broker";
  const f = JSON.parse(facts) as { server: string; tlsServername: string | null; tunnel: { target: string } | null; root: string };
  return [f.server, f.tlsServername && `as ${f.tlsServername}`, f.tunnel && `via tunnel to ${f.tunnel.target}`, `signer root ${f.root}`].filter(Boolean).join(" ");
}
