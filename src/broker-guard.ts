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
 *  - FRESH CONNECT: after failed connects to a server, the next connect in this process waits out the same backoff
 *    (cotal's endpoint rebuilds, one-shot probes, CLI retries all open fresh connections).
 *  - NOT ANSWERING: {@link OPEN_AFTER} timeouts in a row on subjects the broker itself answers ($JS/$KV/$O/$SYS) hold
 *    that connection's broker requests: none is sent, each fails as a timeout after its own timeout, and one probe
 *    goes through per backoff step. Any answer releases them. A slow PEER (a service subject) never holds anything.
 *  - BUDGET: at most `requestsPerMin` requests and `dialsPerMin` dials in any 60s, per process. Past it a request
 *    fails as an unsent timeout and a dial fails. One loud line when a budget trips, one when it clears.
 *
 * Installed by src/broker-guard-nats.ts (paw's daemons and CLI) and, in a claude seat, by the connector patch's hook
 * in the bundled nats.js (`PAW_BROKER_GUARD` names this file). A leaf: node builtins only, nothing imported.
 * → docs/notes/cotal-dependency.md#broker-guard
 */

export const FLOOR_MS = 1_000;
export const CAP_MS = 60_000;
/** A connection up at least this long starts its next reconnect from the floor again. */
export const STABLE_MS = 30_000;
/** Broker-answered timeouts in a row that hold a connection's broker requests. */
export const OPEN_AFTER = 3;
export const WINDOW_MS = 60_000;
/** 100/s sustained. A manager at rest sends ~50/min (liveness + renewal lease, presence); a fleet revive and every
 *  agent's `paw status` against it are the bursts this leaves room for. A tight retry loop meets it within a second. */
export const DEFAULT_REQUESTS_PER_MIN = 6_000;
/** A manager holds ~5 connections; a CLI one or two. */
export const DEFAULT_DIALS_PER_MIN = 30;
export const REQUESTS_ENV = "PAW_BROKER_REQUESTS_PER_MIN";
export const DIALS_ENV = "PAW_BROKER_DIALS_PER_MIN";

/** Subjects the broker answers itself (JetStream API and acks, KV, object store, system). */
const BROKER_SUBJECT = /^\$(JS|KV|O|SYS)\./;

/** The wait before attempt `attempt` (1-based) after failures: 0 for none, else uniform in [floor, min(cap, floor·2^(attempt-1))]. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  if (attempt <= 0) return 0;
  const ceiling = Math.min(CAP_MS, FLOOR_MS * 2 ** Math.min(attempt - 1, 16));
  return Math.round(FLOOR_MS + random() * (ceiling - FLOOR_MS));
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
    this.at[this.next] = t;
    this.next = (this.next + 1) % this.limit;
    return true;
  }
}

type Options = { servers?: string | string[]; reconnectDelayHandler?: () => number };
interface ProtocolLike {
  options: Options;
}
interface ProtocolClass {
  connect(this: unknown, options: Options, publisher: unknown): Promise<unknown>;
  prototype: { dial(this: ProtocolLike, srv: unknown): Promise<void> };
}
interface ConnLike {
  options: Options;
}
type RequestFn = (this: ConnLike, subject: string, data?: unknown, opts?: { timeout?: number }) => Promise<unknown>;
interface ConnClass {
  prototype: { request: RequestFn; requestMany: (this: ConnLike, subject: string, data?: unknown, opts?: unknown) => Promise<unknown> };
}
/** The nats.js classes every connection of one nats-core copy goes through. */
export interface NatsClasses {
  NatsConnectionImpl: ConnClass;
  ProtocolHandler: ProtocolClass;
  TimeoutError: new (options?: ErrorOptions) => Error;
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

const INSTALLED = Symbol.for("paw.brokerGuard");
const isTimeout = (e: unknown): boolean => (e as Error | undefined)?.name === "TimeoutError";
const serverOf = (o: Options): string => [o.servers ?? []].flat().join(",");

/** Wrap one nats-core copy's classes. Idempotent per copy: a second call returns the first guard. */
export function installBrokerGuard(nats: NatsClasses, o: GuardOptions = {}): BrokerGuard {
  const host = nats.ProtocolHandler as unknown as Record<symbol, BrokerGuard | undefined>;
  const existing = host[INSTALLED];
  if (existing) return existing;

  const now = o.now ?? Date.now;
  const random = o.random ?? Math.random;
  const log = o.log ?? ((line: string) => console.error(line));
  const guard: BrokerGuard = {
    requestsPerMin: o.requestsPerMin ?? budgetFromEnv(process.env, REQUESTS_ENV, DEFAULT_REQUESTS_PER_MIN),
    dialsPerMin: o.dialsPerMin ?? budgetFromEnv(process.env, DIALS_ENV, DEFAULT_DIALS_PER_MIN),
  };
  const who = `pid ${process.pid} (${process.argv.slice(1, 3).map((a) => a.split("/").slice(-2).join("/")).join(" ")})`;
  const requests: Trip = { what: "request", unit: "requests", budget: new WindowBudget(guard.requestsPerMin, now), refused: 0 };
  const dials: Trip = { what: "dial", unit: "dials", budget: new WindowBudget(guard.dialsPerMin, now), refused: 0 };
  const conns = new WeakMap<Options, ConnState>();
  const servers = new Map<string, ServerState>();

  const take = (t: Trip, detail: string): boolean => {
    if (t.budget.take()) {
      if (t.refused) log(`paw broker guard: ✓ the ${t.what} budget clears — ${t.refused} ${t.unit} refused while it was spent (${who})`);
      t.refused = 0;
      return true;
    }
    if (!t.refused++)
      log(`paw broker guard: ✕ ${t.what} budget spent — ${t.budget.limit} ${t.unit} to the broker in the last 60s from ${who}; refusing ${t.unit} until the window drains (${detail}). A loop here is hammering the broker; its own log names it`);
    return false;
  };
  const drawn = (s: { drawnFor: number; drawn: number }, attempt: number): number => {
    if (s.drawnFor !== attempt) {
      s.drawn = backoffMs(attempt, random);
      s.drawnFor = attempt;
    }
    return s.drawn;
  };
  const unsent = (timeoutMs: number, why: string): Promise<never> =>
    new Promise((_, reject) => setTimeout(() => reject(new nats.TimeoutError({ cause: new Error(`paw broker guard: not sent — ${why}`) })), timeoutMs));

  const P = nats.ProtocolHandler;
  const connect = P.connect;
  P.connect = async function (this: unknown, options: Options, publisher: unknown) {
    const server = serverOf(options);
    const st: ConnState = { server, attempts: 0, okAt: 0, drawnFor: -1, drawn: 0, timeouts: 0, opens: 0, openUntil: 0, openedAt: 0, probing: false };
    conns.set(options, st);
    options.reconnectDelayHandler = () => drawn(st, st.attempts);
    let fresh = servers.get(server);
    if (!fresh) servers.set(server, (fresh = { fails: 0, lastFailAt: 0, drawnFor: -1, drawn: 0 }));
    const wait = drawn(fresh, fresh.fails) - (now() - fresh.lastFailAt);
    if (fresh.fails && wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      const h = await connect.call(this, options, publisher);
      fresh.fails = 0;
      return h;
    } catch (e) {
      fresh.fails++;
      fresh.lastFailAt = now();
      throw e;
    }
  };

  const dial = P.prototype.dial;
  P.prototype.dial = async function (this: ProtocolLike, srv: unknown) {
    const st = conns.get(this.options);
    if (st) {
      if (st.okAt && now() - st.okAt >= STABLE_MS) st.attempts = 0;
      st.attempts++;
    }
    if (!take(dials, `dialing ${serverOf(this.options)}`)) throw new Error(`paw broker guard: dial refused — ${dials.budget.limit} dials in the last 60s from this process`);
    await dial.call(this, srv);
    if (st) {
      st.okAt = now();
      st.timeouts = 0;
      if (st.openUntil) log(`paw broker guard: ✓ ${st.server} reconnected — broker requests flow again (held ${Math.round((now() - st.openedAt) / 1000)}s, ${who})`);
      st.opens = 0;
      st.openUntil = 0;
      st.probing = false;
    }
  };

  const answered = (st: ConnState) => {
    st.timeouts = 0;
    st.probing = false;
    if (!st.openUntil) return;
    log(`paw broker guard: ✓ ${st.server} answers again — broker requests flow (held ${Math.round((now() - st.openedAt) / 1000)}s, ${who})`);
    st.opens = 0;
    st.openUntil = 0;
  };
  const timedOut = (st: ConnState, subject: string, probe: boolean) => {
    if (probe) {
      st.probing = false;
      st.opens++;
      st.openUntil = now() + backoffMs(st.opens, random);
      return;
    }
    if (st.openUntil) return;
    if (++st.timeouts < OPEN_AFTER) return;
    st.opens = 1;
    st.openedAt = now();
    st.openUntil = st.openedAt + backoffMs(1, random);
    log(`paw broker guard: ⚠ ${st.server} answered none of the last ${OPEN_AFTER} broker requests (last ${subject}) — holding this connection's broker requests: none is sent, each fails as a timeout; one probe per ${FLOOR_MS / 1000}–${CAP_MS / 1000}s backoff step (${who})`);
  };

  const C = nats.NatsConnectionImpl.prototype;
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
    const p = request.call(this, subject, data, opts);
    if (st) p.then(() => answered(st), (e: unknown) => (isTimeout(e) ? timedOut(st, subject, probe) : answered(st)));
    return p;
  };
  const requestMany = C.requestMany;
  C.requestMany = function (this: ConnLike, subject: string, data?: unknown, opts?: unknown) {
    if (!take(requests, `last ${subject}`)) return unsent((opts as { maxWait?: number } | undefined)?.maxWait || 1000, `the request budget (${requests.budget.limit}/min) is spent (${subject})`);
    return requestMany.call(this, subject, data, opts);
  };

  host[INSTALLED] = guard;
  return guard;
}
