/**
 * `paw web` follows its space's remote record. The process reads the record's dial facts ONCE — the server in web(),
 * the TLS server-name pins in src/broker-guard-nats.ts at import — so after `paw mesh add <space> … --force` (a switch
 * to or from a tailnet IP, a WireGuard tunnel, a rollback) every `paw web` of that space kept dialing the old server
 * until someone kickstarted its launchd job, and nothing said so.
 *
 * A cheap stat of the record every {@link RECORD_POLL_MS} (re-parsed only when its mtime/inode/size move) compares the
 * DIAL facts — server, tlsServername, tunnel; local ⇔ remote — with the ones this process started on. Other fields
 * (human, flyApp, ts) never trigger. On a change:
 *  - under launchd (XPC_SERVICE_NAME is the web job's label, `dev.cotal.paw-web[.<space>]`, KeepAlive): ONE log line,
 *    then exit — launchd starts it again on the new record;
 *  - in a terminal: nothing restarts it, and exiting would take the page the operator is looking at down with no one
 *    to bring it back, so it keeps serving and prints a loud line naming the restart (once per distinct change).
 * A record that no longer parses is a change too (its error is the line). → docs/notes/web.md#follows-the-record
 */
import { statSync } from "node:fs";
import { WEB_LABEL } from "./launchd-plist.ts";
import { readRemoteMesh, remoteMeshPath } from "./remote-mesh.ts";

export const RECORD_POLL_MS = 5_000;

/** The record's fields that decide what this process dials, as one comparable string. Local (no record) is its own value. */
export function dialFacts(space: string): string {
  const r = readRemoteMesh(space);
  if (!r) return "local";
  return JSON.stringify({ server: r.server, tlsServername: r.tlsServername ?? null, tunnel: r.tunnel ? { wgConfig: r.tunnel.wgConfig, target: r.tunnel.target } : null });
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
  log?: (line: string) => void;
  exit?: (code: number) => void;
}

/** Start following `space`'s record. Returns a stop function. Reads the starting facts NOW (call it before dialing). */
export function followDialRecord(space: string, o: FollowOpts = {}): () => void {
  const path = remoteMeshPath(space);
  const supervised = o.supervised ?? underWebJob();
  const log = o.log ?? ((line: string) => console.error(line));
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const started = dialFacts(space);
  let seen = stamp(path);
  let said = started;
  const tick = (): void => {
    const now = stamp(path);
    if (now === seen) return;
    seen = now;
    let facts: string;
    let why: string;
    try {
      facts = dialFacts(space);
      why = `${space}'s remote record changed how it dials (${describe(started)} → ${describe(facts)})`;
    } catch (e) {
      facts = `error:${(e as Error).message}`;
      why = `${space}'s remote record no longer reads: ${(e as Error).message}`;
    }
    if (facts === said) return;
    said = facts;
    if (facts === started) {
      log(`paw web: ✓ ${space}'s remote record is back to what this process dials`);
      return;
    }
    if (supervised) {
      clearInterval(timer);
      log(`paw web: ${why} — exiting so launchd restarts it on the new record`);
      exit(75);
      return;
    }
    log(`paw web: ✕ ${why} — this process still dials the OLD broker; restart \`paw web\` (Ctrl-C, run it again)`);
  };
  const timer = setInterval(tick, o.intervalMs ?? RECORD_POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

function describe(facts: string): string {
  if (facts === "local") return "local broker";
  const f = JSON.parse(facts) as { server: string; tlsServername: string | null; tunnel: { target: string } | null };
  return [f.server, f.tlsServername && `as ${f.tlsServername}`, f.tunnel && `via tunnel to ${f.tunnel.target}`].filter(Boolean).join(" ");
}
