/**
 * The broker guard: one stuck or looping client must never be able to hammer the shared single-node broker.
 *
 * 2026-12-02 23:20Z–02:29Z the whole team2027 mesh went flaky from the CLIENT side: the fly broker never restarted
 * and looked healthy, ~12 clients/min dropped TCP before their TLS handshake and the mini's manager logged ~40
 * request timeouts/min, until a client-side restart (likely the MacBook's manager) cleared it. Every loop that
 * talks to the broker — nats.js reconnects (2s flat, forever on cotal's serve connections), cotal's rebuild and
 * lease/presence loops, paw's own retries — goes through the nats.js classes this wraps, once per process:
 *  - RECONNECT: each connection's reconnect wait is exponential with full jitter above a floor (1s … 60s, see
 *    {@link backoffMs}); a link that drops within {@link STABLE_MS} of connecting keeps counting, so a flapping
 *    link backs off too.
 *  - FRESH CONNECT: after connects to a server failed for want of the server (refused, reset, dial/TLS timeout), the
 *    next connect in this process waits out the same backoff (cotal's endpoint rebuilds, one-shot probes, CLI retries
 *    all open fresh connections). A refused credential or permission is that one connection's, never the server's.
 *  - NOT ANSWERING: {@link OPEN_AFTER} timeouts in a row on subjects the broker itself answers ($JS/$KV/$O/$SYS) hold
 *    that connection's broker requests and its publishes to them that carry a reply (JetStream pulls): none is sent
 *    (dropped pulls are counted into the recovery line), each request fails as a timeout after its own timeout. Past
 *    each backoff step one probe goes: the next broker request itself, or for a pull a PING round trip (flush) with the
 *    pull let through. Any answer releases them. A slow PEER (a service subject) never holds anything.
 *  - BUDGET: at most `requestsPerMin` asks and `dialsPerMin` dials in any 60s, per process. An ask is a request, a
 *    requestMany, or a publish that is not itself an answer (cotal's endpoint calls, describe retries and casts publish
 *    with their own reply subscription; JetStream pulls carry a reply). Answers are never counted: reply inboxes,
 *    JetStream acks and cotal's endpoint reply rails (`cotal.<space>.ep[.v1].reply.…`, how a manager answers a call).
 *    Past it a request fails as an unsent timeout and a publish is dropped — never thrown, a publish runs inside
 *    cotal's timers and subscription callbacks; a dial WAITS for the window (never fails, so it neither burns nats.js's
 *    maxReconnectAttempts nor fails a first connect). One loud line when a budget trips, one when it clears.
 *  - DEADLINE: a one-shot verb with a budget of its own (`paw dm --wait-for`) sets {@link setBrokerDeadline}; no
 *    fresh-connect backoff then waits past it, and no dial's timeout outlasts it by more than
 *    {@link DEADLINE_DIAL_FLOOR_MS}. The verb's budget, not this guard's pacing, says when it gives up.
 *  - LINK: every dial this process completes is timed, per server, and a dial that ran out of time keeps the time it had
 *    ({@link linkSeen}, the last {@link WINDOW_MS}) — what a one-shot verb judges a step that timed out by: a slow link
 *    is not an unreachable broker (src/dm-wait.ts slowLinkOf).
 *  - TEARDOWN: a flush or drain on a connection that closes rejects (ClosedConnectionError) instead of hanging the
 *    event loop out from under a CLI's top-level await (exit 13) — {@link guardTeardown}.
 *  - NAME: a connection opened with no `name` is named `paw:<role>@<machine>` ({@link connName}) so the broker's
 *    monitoring (/connz) can say whose it is; an explicit name (cotal's endpoints: `cotal:<agent>`) is never touched.
 *  - TLS SERVER NAME: a connection to a broker pinned in {@link TLS_NAMES_ENV} (a remote record's `tlsServername`) is
 *    verified as that name ({@link pinTlsServername}) — cotal has no option for it, and this is the one point every
 *    connection passes.
 *  - RETRY DELAYS: cotal's own fixed-cadence retry loops (describe re-publish, creds refresh, control dials, static
 *    reconcile, run take-back, attach reconnect) take their waits from {@link RETRY_HOOK}, which this sets; paw's
 *    patches on @cotal-ai/core, workspace, manager and the connector bundles read it and throw when it is absent.
 *
 * Installed by src/broker-guard-nats.ts (paw's daemons and CLI) and, in every seat whose connector bundles its own
 * nats.js (claude incl. sandboxed, codex host + personal, opencode plugin, hermes launcher), by paw's patch hook in
 * that bundle's `NatsConnectionImpl.connect` (`PAW_BROKER_GUARD` names this file). A leaf: node builtins only (a
 * sandboxed seat gets this one file copied in).
 * → docs/notes/cotal-dependency.md#broker-guard
 */
import { hostname } from "node:os";

export const FLOOR_MS = 1_000;
export const CAP_MS = 60_000;
/** A connection up at least this long starts its next reconnect from the floor again — once: the first redial after
 *  the drop spends the stability, so a broker that stays down sees that connection's waits grow to the cap. */
export const STABLE_MS = 30_000;
/** Broker-answered timeouts in a row that hold a connection's broker requests. */
export const OPEN_AFTER = 3;
export const WINDOW_MS = 60_000;
/** 100/s sustained. A manager at rest sends ~50/min (liveness + renewal lease, presence); a fleet revive and every
 *  agent's `paw status` against it are the bursts this leaves room for. A tight retry loop meets it within a second. */
export const DEFAULT_REQUESTS_PER_MIN = 6_000;
/** A process cap, not a pace: each connection's own redials are paced by its reconnect backoff (≥1s, doubling). The
 *  mailbox holds the most — a watch connection and a stand-in endpoint per sleeper (~33 in team2027), the beacon,
 *  ledger, relays and one-shot forwards — and redials them all at once on a start or a broker blip. */
export const DEFAULT_DIALS_PER_MIN = 300;
/** The seat env var naming this file for a connector bundle's patch hook. */
export const BROKER_GUARD_ENV = "PAW_BROKER_GUARD";
export const REQUESTS_ENV = "PAW_BROKER_REQUESTS_PER_MIN";
export const DIALS_ENV = "PAW_BROKER_DIALS_PER_MIN";
/** How long a held connection's PING probe may take before it counts as unanswered. */
export const PROBE_MS = 5_000;
/** The process-global slot paw's cotal patches read their retry waits from (`globalThis[RETRY_HOOK]`). */
export const RETRY_HOOK = Symbol.for("paw.brokerRetry");
/** Where the guard's lines go when no `log` option was given: a process with a screen of its own (paw chat)
 *  installs a sink here so the lines land in its connection state instead of tearing through the TUI. */
export const GUARD_LOG = Symbol.for("paw.brokerGuardLog");
export function setBrokerGuardLog(sink: ((line: string) => void) | undefined): void {
  (globalThis as unknown as Record<symbol, ((line: string) => void) | undefined>)[GUARD_LOG] = sink;
}
/** The process-global slot holding a one-shot verb's deadline (epoch ms on the guard's clock). Only a process whose
 *  whole life is that verb sets it (bin/paw.ts for `paw dm`); a daemon never does. */
export const DEADLINE = Symbol.for("paw.brokerDeadline");
/** A dial started at or past the deadline still gets this long: the step that needs it (a send whose wait ended
 *  as the broker came back) is the verb's last, and a dial cut shorter than a TLS handshake would fail it for nothing. */
export const DEADLINE_DIAL_FLOOR_MS = 2_000;
export function setBrokerDeadline(at: number | undefined): void {
  (globalThis as unknown as Record<symbol, number | undefined>)[DEADLINE] = at;
}
const brokerDeadline = (): number | undefined => (globalThis as unknown as Record<symbol, number | undefined>)[DEADLINE];
/** What a connection with no name of its own is called: role and machine, set by the process
 *  ({@link setConnRole}, {@link setConnMachine}) or handed down in the env (a seat's role, the machine). */
export const CONN_ROLE_ENV = "PAW_CONN_ROLE";
export const CONN_MACHINE_ENV = "PAW_CONN_MACHINE";
const CONN_ROLE = Symbol.for("paw.connRole");
const NAME_PART_MAX = 40;
const namePart = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, NAME_PART_MAX);
/** This process's role in its connections' names (`paw <verb>` sets its verb): wins over the env and argv. */
export function setConnRole(role: string): void {
  const part = namePart(role);
  if (!part) throw new Error(`paw broker guard: connection role "${role}" has nothing left after cleaning`);
  (globalThis as unknown as Record<symbol, string | undefined>)[CONN_ROLE] = part;
}
/** This machine's name on the space (src/host-stamp.ts machineName), for this process and every child it spawns. */
export function setConnMachine(machine: string): void {
  const part = namePart(machine);
  if (!part) throw new Error(`paw broker guard: machine name "${machine}" has nothing left after cleaning`);
  process.env[CONN_MACHINE_ENV] = part;
}
/** The role a process's command line names: `paw <verb>` → the verb, `cotald supervise` → manager, a `<dir>/daemon`
 *  or `<dir>/index` entry → the dir, else the script's own name. */
export function roleOfArgv(argv: readonly string[]): string {
  const parts = (argv[1] ?? "").split(/[\\/]/);
  const base = (parts.at(-1) ?? "").replace(/\.(ts|mts|js|mjs|cjs)$/, "");
  if (base === "paw") return argv[2] ?? "cli";
  if (base === "cotald") return argv[2] === "supervise" ? "manager" : `cotald-${argv[2] ?? "cli"}`;
  if (["daemon", "index", "main"].includes(base) && parts.length > 1) return parts.at(-2)!;
  return base || "node";
}
/** `paw:<role>@<machine>` — no secrets, no user content: a verb or script name and a machine name. */
export function connName(argv: readonly string[] = process.argv, env: NodeJS.ProcessEnv = process.env, host: string = hostname()): string {
  const role = (globalThis as unknown as Record<symbol, string | undefined>)[CONN_ROLE] || namePart(env[CONN_ROLE_ENV] ?? "") || namePart(roleOfArgv(argv)) || "node";
  const machine = namePart(env[CONN_MACHINE_ENV] ?? "") || namePart(env.PAW_MACHINE ?? "") || namePart(host.split(".")[0] ?? "");
  if (!machine) throw new Error("paw broker guard: no machine name for a connection's name — PAW_CONN_MACHINE, PAW_MACHINE and the hostname are all empty");
  return `paw:${role}@${machine}`;
}
/** nats-core's dial timeout when the options set none. */
const NATS_DIAL_TIMEOUT_MS = 20_000;

/** The env naming the TLS server name a broker's certificate is checked against when paw dials it at an address the
 *  certificate does not name (a tailnet IP in front of a broker whose only cert is for its public hostname):
 *  `tls://host:port=name[,tls://host:port=name]`. src/broker-guard-nats.ts sets it from the remote records'
 *  `tlsServername`; brokerGuardEnv hands it to every seat. → docs/notes/remote-mesh.md#tls-server-name */
export const TLS_NAMES_ENV = "PAW_TLS_SERVERNAME";
const DNS_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;
/** `host:port` of a broker URL as one key (`tls://H:4222`, `nats://h:4222`, `h:4222` and `h` are one broker). */
const brokerKey = (server: string): string => {
  const hp = server.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").toLowerCase();
  return /:\d+$/.test(hp) ? hp : `${hp}:4222`;
};

/** A TLS server name a certificate can carry as a DNS SAN: a hostname, never an IP literal (an IP is checked as an IP). */
export function checkTlsServername(name: string, where: string): string {
  if (!DNS_NAME.test(name) || /^[\d.]+$/.test(name))
    throw new Error(`paw: ${where}: TLS server name "${name}" must be a DNS hostname (the name on the broker's certificate), not an IP or URL`);
  return name;
}

/** {@link TLS_NAMES_ENV} parsed: broker key → server name. Anything malformed throws — a pin that silently fails to
 *  apply would dial the IP and be refused by the certificate check with no word about why. */
export function parseTlsNames(raw: string | undefined): Map<string, string> {
  const names = new Map<string, string>();
  for (const entry of (raw ?? "").split(",").map((e) => e.trim()).filter(Boolean)) {
    const at = entry.lastIndexOf("=");
    const server = entry.slice(0, at);
    if (at < 0 || !/^tls:\/\/[^\s/=,]+:\d+$/i.test(server))
      throw new Error(`paw: ${TLS_NAMES_ENV} entry "${entry}" must be tls://host:port=name — a server name applies only to a TLS-required broker`);
    names.set(brokerKey(server), checkTlsServername(entry.slice(at + 1), TLS_NAMES_ENV));
  }
  return names;
}

/** The {@link TLS_NAMES_ENV} value for these remote records (src/remote-mesh.ts shape). */
export function formatTlsNames(records: ReadonlyArray<{ server: string; tlsServername?: string }>): string {
  return records.flatMap((r) => (r.tlsServername ? [`${r.server}=${r.tlsServername}`] : [])).join(",");
}

/** The server name `server` is verified as, when one is pinned for it. */
export function tlsServernameFor(server: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return parseTlsNames(env[TLS_NAMES_ENV]).get(brokerKey(server.split(",")[0] ?? ""));
}

type TlsOptions = Record<string, unknown> & { servername?: string };
/** Verify a connection to a pinned broker as its pinned name: `tls.servername` is the name Node sends as SNI and checks
 *  the certificate against (over the dialed host, which for an IP literal would otherwise be checked as an IP). The
 *  pin REQUIRES TLS: a connection that turned TLS off, or named another server name, is refused before it dials. */
export function pinTlsServername(options: { servers?: string | string[]; tls?: TlsOptions | null }, names: ReadonlyMap<string, string>): void {
  if (!names.size) return;
  const servers = [options.servers ?? []].flat().flatMap((s) => s.split(",")).map((s) => s.trim()).filter(Boolean);
  const pinned = new Set(servers.map((s) => names.get(brokerKey(s))));
  if (!pinned.size || (pinned.size === 1 && pinned.has(undefined))) return;
  const shown = servers.join(",");
  if (pinned.size > 1) throw new Error(`paw: ${shown} mixes brokers with different TLS server names (${TLS_NAMES_ENV}) — one connection verifies one name`);
  const name = [...pinned][0]!;
  if (options.tls === null) throw new Error(`paw: ${shown} is verified as "${name}" (${TLS_NAMES_ENV}), but this connection turns TLS off`);
  const tls = options.tls ?? {};
  if (tls.servername !== undefined && tls.servername !== name)
    throw new Error(`paw: ${shown} is verified as "${name}" (${TLS_NAMES_ENV}), but this connection asks for "${tls.servername}"`);
  options.tls = { ...tls, servername: name };
}
export interface RetryHook {
  /** A flat retry loop's wait before attempt `attempt`: {@link backoffMs}. */
  backoffMs(attempt: number): number;
  /** A scheduled wait (cotal's own rung) spread above itself: {@link spreadMs}. */
  spreadMs(ms: number): number;
}

/** Subjects the broker answers itself (JetStream API and acks, KV, object store, system). */
const BROKER_SUBJECT = /^\$(JS|KV|O|SYS)\./;
/** Publishes that answer something (a reply inbox, a JetStream ack, a cotal endpoint reply rail — core's
 *  endpoint-subjects.js epReplySubject): never an ask, never counted. */
const ANSWER_SUBJECT = /^(_INBOX[._]|\$JS\.ACK\.|cotal\.[^.]+\.ep\.(v1\.)?reply\.)/;

/** The wait before attempt `attempt` (1-based) after failures: 0 for none, else uniform in [floor, min(cap, floor·2^(attempt-1))]. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  if (attempt <= 0) return 0;
  const ceiling = Math.min(CAP_MS, FLOOR_MS * 2 ** Math.min(attempt - 1, 16));
  return Math.round(FLOOR_MS + random() * (ceiling - FLOOR_MS));
}

/** A scheduled wait spread with jitter above itself: 0 stays 0, else uniform in [w, 2w] for w = max(ms, floor). A
 *  rung cotal already chose is never shortened (no more load than before), only de-synchronised and floored. */
export function spreadMs(ms: number, random: () => number = Math.random): number {
  if (ms <= 0) return 0;
  const w = Math.max(FLOOR_MS, ms);
  return Math.round(w + random() * w);
}

/** A per-minute budget from the environment: unset = the default; anything but a positive whole number throws. */
export function budgetFromEnv(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw.trim())) throw new Error(`paw: ${key}="${raw}" must be a positive whole number (per minute, per process)`);
  return Number(raw.trim());
}

/** At most `limit` events in any {@link WINDOW_MS}. */
export class WindowBudget {
  readonly limit: number;
  private readonly at: Float64Array;
  private next = 0;
  private readonly now: () => number;
  constructor(limit: number, now: () => number) {
    this.limit = limit;
    this.now = now;
    this.at = new Float64Array(limit).fill(-Infinity);
  }
  take(): boolean {
    const t = this.now();
    if (t - this.at[this.next] < WINDOW_MS) return false;
    this.claim(t);
    return true;
  }
  /** Claim the next free slot, now or later: the ms until it is free (0 = now). Waiters queue in claim order. */
  reserve(): number {
    const t = this.now();
    const at = Math.max(t, this.at[this.next] + WINDOW_MS);
    this.claim(at);
    return at - t;
  }
  private claim(at: number) {
    this.at[this.next] = at;
    this.next = (this.next + 1) % this.limit;
  }
}

type Options = { name?: string; servers?: string | string[]; reconnectDelayHandler?: () => number; timeout?: number; tls?: TlsOptions | null };
/** A pending PING's settle handle: nats-core's `deferred()` (a promise carrying its own reject). */
interface Pong extends Promise<void> {
  reject(e: Error): void;
}
interface ProtocolLike {
  options: Options;
  _closed?: boolean;
  pongs: Pong[];
}
interface ProtocolClass {
  connect(this: unknown, options: Options, publisher: unknown): Promise<unknown>;
  prototype: {
    dial(this: ProtocolLike, srv: unknown): Promise<void>;
    close(this: ProtocolLike, err?: Error): Promise<void>;
    flush(this: ProtocolLike, p?: Pong): Promise<void>;
  };
}
interface ConnLike {
  options: Options;
  flush(): Promise<void>;
}
type RequestFn = (this: ConnLike, subject: string, data?: unknown, opts?: { timeout?: number }) => Promise<unknown>;
type PublishFn = (this: ConnLike, subject: string, data?: unknown, opts?: { reply?: string }) => void;
interface ConnClass {
  prototype: {
    request: RequestFn;
    requestMany: (this: ConnLike, subject: string, data?: unknown, opts?: unknown) => Promise<unknown>;
    publish: PublishFn;
  };
}
/** The nats.js classes every connection of one nats-core copy goes through. */
export interface NatsClasses {
  NatsConnectionImpl: ConnClass;
  ProtocolHandler: ProtocolClass;
  TimeoutError: new (options?: ErrorOptions) => Error;
  ClosedConnectionError: new () => Error;
}

export interface GuardOptions {
  requestsPerMin?: number;
  dialsPerMin?: number;
  log?: (line: string) => void;
  now?: () => number;
  random?: () => number;
}

export interface BrokerGuard {
  readonly requestsPerMin: number;
  readonly dialsPerMin: number;
}

interface ConnState {
  server: string;
  attempts: number;
  okAt: number;
  drawnFor: number;
  drawn: number;
  timeouts: number;
  opens: number;
  openUntil: number;
  openedAt: number;
  probing: boolean;
  dropped: number;
}
interface ServerState {
  fails: number;
  lastFailAt: number;
  drawnFor: number;
  drawn: number;
}
interface Trip {
  what: string;
  unit: string;
  budget: WindowBudget;
  refused: number;
}

/**
 * A flush or drain on a connection that closes settles. nats-core 3.4.0 rejects pending PINGs only when it resets for
 * the next dial (`resetOutbound`), never in `close()`: a `drain()`/`flush()` sent while a link is down, whose dial loop
 * then gives up (`maxReconnectAttempts` spent — paw's control rails allow one redial), waits forever on a promise
 * nothing holds the event loop for. Node then drains the loop and a CLI exits 13, "unsettled top-level await", with no
 * paw line (the chaos suite's B1/B5 runs). Here `close()` rejects every pong it leaves behind, and a flush after close —
 * `drain()` flushes once more in its `finally` — rejects at once, both with nats.js's own ClosedConnectionError, as
 * `flush()` on a closed connection already does.
 */
function guardTeardown(P: ProtocolClass, Closed: new () => Error): void {
  const close = P.prototype.close;
  P.prototype.close = async function (this: ProtocolLike, err?: Error) {
    try {
      return await close.call(this, err);
    } finally {
      for (const pong of this.pongs.splice(0)) pong.reject(new Closed());
    }
  };
  const flush = P.prototype.flush;
  P.prototype.flush = function (this: ProtocolLike, p?: Pong) {
    if (!this._closed) return flush.call(this, p);
    if (!p) return Promise.reject(new Closed());
    p.reject(new Closed());
    return p;
  };
}

const INSTALLED = Symbol.for("paw.brokerGuard");
const isTimeout = (e: unknown): boolean => (e as Error | undefined)?.name === "TimeoutError";
/** A connect that failed for want of the server (refused, reset, unreachable, dial or TLS-handshake timeout — nats.js
 *  wraps every transport failure as ConnectionError). Auth/permission refusals are the credential's, not the server's. */
const serverUnreachable = (e: unknown): boolean => ["ConnectionError", "TimeoutError"].includes((e as Error | undefined)?.name ?? "");
const serverOf = (o: Options): string => [o.servers ?? []].flat().join(",");

/** What this process measured of a broker's link lately ({@link linkSeen}). */
export interface LinkSeen {
  /** The slowest dial it completed in the last {@link WINDOW_MS}: TCP, the INFO greeting, CONNECT + PONG — the link as
   *  its connections see it now. */
  dialMs?: number;
  /** The time the last dial that ran out of time in that window had (a deadline's floor cuts it short). */
  timedOutGivenMs?: number;
}
type Dials = { done: Array<{ at: number; ms: number }>; timedOut?: { at: number; givenMs: number } };
/** Per process, not per guard: every nats-core copy here dials the same links. */
const LINKS_SEEN = Symbol.for("paw.brokerLinks");
const linksSeen = (): Map<string, Dials> => ((globalThis as unknown as Record<symbol, Map<string, Dials>>)[LINKS_SEEN] ??= new Map());
const hostPort = (server: string): string => server.replace(/^[a-z]+:\/\//i, "");
function noteDial(server: string, at: number, seen: { ms: number } | { timedOutGivenMs: number }): void {
  const key = hostPort(server);
  const d = linksSeen().get(key) ?? { done: [] };
  d.done = d.done.filter((x) => at - x.at < WINDOW_MS);
  if ("ms" in seen) d.done.push({ at, ms: seen.ms });
  else d.timedOut = { at, givenMs: seen.timedOutGivenMs };
  linksSeen().set(key, d);
}
/** What this process's dials of the last {@link WINDOW_MS} measured of `server`'s link (`nats://h:p` and `h:p` are one
 *  link), or undefined when none: a one-shot verb's evidence for judging a step that timed out (src/dm-wait.ts
 *  slowLinkOf, lifecycle.ts' manager wait). Older dials say nothing about the link now. */
export function linkSeen(server: string, at = Date.now()): LinkSeen | undefined {
  const d = linksSeen().get(hostPort(server));
  if (!d) return undefined;
  const recent = d.done.filter((x) => at - x.at < WINDOW_MS);
  const timedOut = d.timedOut && at - d.timedOut.at < WINDOW_MS ? d.timedOut.givenMs : undefined;
  if (!recent.length && timedOut === undefined) return undefined;
  return { ...(recent.length ? { dialMs: Math.max(...recent.map((x) => x.ms)) } : {}), ...(timedOut !== undefined ? { timedOutGivenMs: timedOut } : {}) };
}

/** Wrap one nats-core copy's classes. Idempotent per copy: a second call returns the first guard. */
export function installBrokerGuard(nats: NatsClasses, o: GuardOptions = {}): BrokerGuard {
  const host = nats.ProtocolHandler as unknown as Record<symbol, BrokerGuard | undefined>;
  const existing = host[INSTALLED];
  if (existing) return existing;
  if (typeof nats.ClosedConnectionError !== "function")
    throw new Error("paw broker guard: installBrokerGuard was not handed nats-core's ClosedConnectionError — a connector bundle's patch hook must pass errors.ClosedConnectionError beside TimeoutError (re-port the hook with `pnpm patch`)");

  const now = o.now ?? Date.now;
  const random = o.random ?? Math.random;
  const slot = globalThis as unknown as Record<symbol, RetryHook | undefined>;
  slot[RETRY_HOOK] ??= { backoffMs: (attempt) => backoffMs(attempt, random), spreadMs: (ms) => spreadMs(ms, random) };
  const log = o.log ?? ((line: string) => {
    const sink = (globalThis as unknown as Record<symbol, ((line: string) => void) | undefined>)[GUARD_LOG];
    if (sink) sink(line);
    else console.error(line);
  });
  const guard: BrokerGuard = {
    requestsPerMin: o.requestsPerMin ?? budgetFromEnv(process.env, REQUESTS_ENV, DEFAULT_REQUESTS_PER_MIN),
    dialsPerMin: o.dialsPerMin ?? budgetFromEnv(process.env, DIALS_ENV, DEFAULT_DIALS_PER_MIN),
  };
  const who = `pid ${process.pid} (${process.argv.slice(1, 3).map((a) => a.split("/").slice(-2).join("/")).join(" ")})`;
  const requests: Trip = { what: "request", unit: "requests", budget: new WindowBudget(guard.requestsPerMin, now), refused: 0 };
  const dials = { budget: new WindowBudget(guard.dialsPerMin, now), waited: 0 };
  const tlsNames = parseTlsNames(process.env[TLS_NAMES_ENV]);
  const conns = new WeakMap<Options, ConnState>();
  const servers = new Map<string, ServerState>();

  const take = (t: Trip, detail: string): boolean => {
    if (t.budget.take()) {
      if (t.refused) log(`paw broker guard: ✓ the ${t.what} budget clears — ${t.refused} ${t.unit} refused while it was spent (${who})`);
      t.refused = 0;
      return true;
    }
    if (!t.refused++)
      log(`paw broker guard: ✕ ${t.what} budget spent — ${t.budget.limit} ${t.unit} to the broker in the last 60s from ${who}; refusing ${t.unit} until the window drains — a request fails as a timeout, a publish is dropped (${detail}). A loop here is hammering the broker; its own log names it`);
    return false;
  };
  const drawn = (s: { drawnFor: number; drawn: number }, attempt: number): number => {
    if (s.drawnFor !== attempt) {
      s.drawn = backoffMs(attempt, random);
      s.drawnFor = attempt;
    }
    return s.drawn;
  };
  /** The ms to the process's deadline ({@link setBrokerDeadline}); Infinity when none is set. */
  const untilDeadline = (): number => {
    const at = brokerDeadline();
    return at === undefined ? Infinity : Math.max(0, at - now());
  };
  const unsent = (timeoutMs: number, why: string): Promise<never> =>
    new Promise((_, reject) => setTimeout(() => reject(new nats.TimeoutError({ cause: new Error(`paw broker guard: not sent — ${why}`) })), timeoutMs));

  const P = nats.ProtocolHandler;
  guardTeardown(P, nats.ClosedConnectionError);
  const connect = P.connect;
  P.connect = async function (this: unknown, options: Options, publisher: unknown) {
    if (!options.name) options.name = connName();
    pinTlsServername(options, tlsNames);
    const server = serverOf(options);
    const st: ConnState = { server, attempts: 0, okAt: 0, drawnFor: -1, drawn: 0, timeouts: 0, opens: 0, openUntil: 0, openedAt: 0, probing: false, dropped: 0 };
    conns.set(options, st);
    options.reconnectDelayHandler = () => drawn(st, st.attempts);
    let fresh = servers.get(server);
    if (!fresh) servers.set(server, (fresh = { fails: 0, lastFailAt: 0, drawnFor: -1, drawn: 0 }));
    const wait = Math.min(drawn(fresh, fresh.fails) - (now() - fresh.lastFailAt), untilDeadline());
    if (fresh.fails && wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      const h = await connect.call(this, options, publisher);
      fresh.fails = 0;
      return h;
    } catch (e) {
      if (serverUnreachable(e)) {
        fresh.fails++;
        fresh.lastFailAt = now();
      }
      throw e;
    }
  };

  const dial = P.prototype.dial;
  P.prototype.dial = async function (this: ProtocolLike, srv: unknown) {
    const st = conns.get(this.options);
    if (st) {
      if (st.okAt && now() - st.okAt >= STABLE_MS) {
        st.attempts = 0;
        st.okAt = 0;
      }
      st.attempts++;
    }
    const wait = dials.budget.reserve();
    if (wait > 0) {
      if (!dials.waited++)
        log(`paw broker guard: ✕ dial budget spent — ${dials.budget.limit} dials to the broker in the last 60s from ${who}; later dials wait for the window (this one ${Math.round(wait / 1000)}s, dialing ${serverOf(this.options)}). A loop here is hammering the broker; its own log names it`);
      await new Promise((r) => setTimeout(r, wait));
      if (this._closed) throw new Error(`paw broker guard: the connection to ${serverOf(this.options)} closed while its dial waited for the dial budget`);
    } else if (dials.waited) {
      log(`paw broker guard: ✓ the dial budget clears — ${dials.waited} dials waited for it (${who})`);
      dials.waited = 0;
    }
    const left = untilDeadline();
    const own = this.options.timeout;
    if (left !== Infinity) this.options.timeout = Math.min(own || NATS_DIAL_TIMEOUT_MS, Math.max(DEADLINE_DIAL_FLOOR_MS, left));
    const given = this.options.timeout || NATS_DIAL_TIMEOUT_MS;
    const t0 = now();
    try {
      await dial.call(this, srv);
      noteDial(serverOf(this.options), Date.now(), { ms: now() - t0 });
    } catch (e) {
      if ((e as Error | undefined)?.name === "TimeoutError") noteDial(serverOf(this.options), Date.now(), { timedOutGivenMs: given });
      throw e;
    } finally {
      this.options.timeout = own;
    }
    if (st) {
      st.okAt = now();
      st.timeouts = 0;
      if (st.openUntil) log(`paw broker guard: ✓ ${st.server} reconnected — broker requests flow again (${heldFor(st)}, ${who})`);
      release(st);
    }
  };

  const heldFor = (st: ConnState) => `held ${Math.round((now() - st.openedAt) / 1000)}s, ${st.dropped} JetStream pulls dropped meanwhile`;
  const release = (st: ConnState) => {
    st.opens = 0;
    st.openUntil = 0;
    st.probing = false;
    st.dropped = 0;
  };
  const answered = (st: ConnState) => {
    st.timeouts = 0;
    st.probing = false;
    if (!st.openUntil) return;
    log(`paw broker guard: ✓ ${st.server} answers again — broker requests flow (${heldFor(st)}, ${who})`);
    release(st);
  };
  const timedOut = (st: ConnState, subject: string, probe: boolean) => {
    if (probe) {
      if (!st.probing) return;
      st.probing = false;
      st.opens++;
      st.openUntil = now() + backoffMs(st.opens, random);
      return;
    }
    if (st.openUntil) return;
    if (++st.timeouts < OPEN_AFTER) return;
    st.opens = 1;
    st.openedAt = now();
    st.dropped = 0;
    st.openUntil = st.openedAt + backoffMs(1, random);
    log(`paw broker guard: ⚠ ${st.server} answered none of the last ${OPEN_AFTER} broker requests (last ${subject}) — holding this connection's broker requests: none is sent, each fails as a timeout, its JetStream pulls are dropped (counted); one probe per ${FLOOR_MS / 1000}–${CAP_MS / 1000}s backoff step (${who})`);
  };
  /** A held connection past its step with only pulls to send: one PING round trip is the probe. */
  const probeByPing = (nc: ConnLike, st: ConnState, subject: string) => {
    st.probing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((r) => (timer = setTimeout(() => r("late"), PROBE_MS)));
    Promise.race([nc.flush(), late]).then(
      (r) => (r === "late" ? timedOut(st, subject, true) : answered(st)),
      () => (st.probing = false),
    ).finally(() => clearTimeout(timer));
  };

  const C = nats.NatsConnectionImpl.prototype;
  /** request/requestMany publish through C.publish: counted once, as the request. */
  let inAsk = false;
  const asking = <T>(send: () => T): T => {
    inAsk = true;
    try {
      return send();
    } finally {
      inAsk = false;
    }
  };
  const request = C.request;
  C.request = function (this: ConnLike, subject: string, data?: unknown, opts?: { timeout?: number }) {
    const timeoutMs = opts?.timeout || 1000;
    const st = BROKER_SUBJECT.test(subject) ? conns.get(this.options) : undefined;
    let probe = false;
    if (st?.openUntil) {
      if (now() < st.openUntil || st.probing) return unsent(timeoutMs, `${st.server} is not answering broker requests (${subject})`);
      probe = st.probing = true;
    }
    if (!take(requests, `last ${subject}`)) {
      if (probe && st) st.probing = false;
      return unsent(timeoutMs, `the request budget (${requests.budget.limit}/min) is spent (${subject})`);
    }
    const p = asking(() => request.call(this, subject, data, opts));
    if (st) p.then(() => answered(st), (e: unknown) => (isTimeout(e) ? timedOut(st, subject, probe) : answered(st)));
    return p;
  };
  const requestMany = C.requestMany;
  C.requestMany = function (this: ConnLike, subject: string, data?: unknown, opts?: unknown) {
    if (!take(requests, `last ${subject}`)) return unsent((opts as { maxWait?: number } | undefined)?.maxWait || 1000, `the request budget (${requests.budget.limit}/min) is spent (${subject})`);
    return asking(() => requestMany.call(this, subject, data, opts));
  };
  const publish = C.publish;
  C.publish = function (this: ConnLike, subject: string, data?: unknown, opts?: { reply?: string }) {
    if (inAsk || (!opts?.reply && ANSWER_SUBJECT.test(subject))) return publish.call(this, subject, data, opts);
    const st = opts?.reply && BROKER_SUBJECT.test(subject) ? conns.get(this.options) : undefined;
    if (st?.openUntil) {
      if (now() < st.openUntil || st.probing) {
        st.dropped++;
        return;
      }
      if (!take(requests, `probe for ${subject}`)) return void st.dropped++;
      probeByPing(this, st, subject);
    }
    if (!take(requests, `last ${subject}`)) return;
    return publish.call(this, subject, data, opts);
  };

  host[INSTALLED] = guard;
  return guard;
}
