/**
 * How `paw sleep` and the sleep host reach the broker — bare on an open mesh (exactly as before), and
 * with paw's own NARROW creds on a REMOTE (JWT-authed) space (src/remote-creds.ts), TLS required.
 *
 * The connections, each holding only what its job needs:
 *  - ONE WATCH for every agent the sleep host stands in for ({@link SleepWatch}): live subscribe on each
 *    stand-in's and despawned seat's DM subjects, nothing else. Remote: one cred naming exactly those subjects
 *    (a connection per {@link WATCH_MAX_SLEEPERS} sleepers, so the cred stays far below the broker's control
 *    line). Never one connection per sleeper: 32 of them, each re-reading its backlog every 15s, were the
 *    team2027 broker's load on 2026-12-08 (~30 JetStream API requests/s, ~10% of them errors);
 *  - a READ of backlogs, only when one may be owed: the agents' subjects through named, filter-pinned
 *    consumers ({@link readFiltered}) — remote: one one-shot cred for a batch of agents ({@link openReads});
 *    the CLI's own reads use {@link openWatch};
 *  - a FORWARD per wake: publish to the woken seat's DM subjects from the backlog's senders, one-shot;
 *  - the STAND-IN presence: cotal's own `agent` profile for the persisted stand-in nkey (what the
 *    mailbox's "you" beacon holds too) — the agent's name on the roster, nothing of the agent's own.
 *
 * Callers must have decided the agent is hosted here (src/hosted.ts) BEFORE asking for any of these:
 * this module mints whatever it is asked to.
 */
import { DEV_OWNER, dmStream, idFromCreds, mintCreds, mintLifecycleUid, newIdentity } from "@cotal-ai/core";
import { AckPolicy, DeliverPolicy, JetStreamApiError, jetstream, jetstreamManager, type ConsumerConfig, type ConsumerInfo, type JetStreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, type NatsConnection, type Subscription } from "@nats-io/transport-node";
import { authDir, loadSpaceAuth } from "@cotal-ai/workspace";
import { pawCotalRoot } from "./cotal-root.ts";
import { FORWARD_TTL_SEC, RENEW_BEFORE_SEC, WATCH_TTL_SEC, credsSecondsLeft, filteredReadGrants, forwardGrants, signScopedCreds, tapGrants, watchConsumerName, watchGrants } from "./remote-creds.ts";
import { natsTls } from "./server.ts";
import { claimStandInIdentity, standInActor } from "./sleep-state.ts";
import { isRemoteSpace } from "./server.ts";

/** A held connection and when its cred runs out (unix seconds; Infinity on an open mesh). */
export interface Held {
  nc: NatsConnection;
  expSec: number;
}

async function dialWith(space: string, server: string, creds: string | undefined): Promise<NatsConnection> {
  return connect({
    servers: server,
    ...natsTls(space),
    ...(creds ? { authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` } : {}),
  });
}

const held = async (space: string, server: string, creds: string): Promise<Held> => ({ nc: await dialWith(space, server, creds), expSec: Math.floor(Date.now() / 1000) + credsSecondsLeft(creds) });

/** One agent's watch connection for its `filters` — the CLI's (`paw sleep`'s own reads). `purpose` names its consumers. */
export async function openWatch(space: string, server: string, name: string, filters: string[], purpose: "host" | "cli"): Promise<Held> {
  if (!isRemoteSpace(space)) return { nc: await dialWith(space, server, undefined), expSec: Infinity };
  const names = filters.map((_, i) => watchConsumerName(space, name, purpose, i));
  return held(space, server, await signScopedCreds(space, `sleep-watch-${purpose}`, newIdentity(), watchGrants(space, filters, names), WATCH_TTL_SEC));
}

/** A {@link SleepWatch} connection: subscribe to exactly `subjects`, publish nothing (open mesh: bare). */
export async function openTap(space: string, server: string, subjects: string[]): Promise<Held> {
  if (!isRemoteSpace(space)) return { nc: await dialWith(space, server, undefined), expSec: Infinity };
  return held(space, server, await signScopedCreds(space, "sleep-watch-host", newIdentity(), tapGrants(subjects), WATCH_TTL_SEC));
}

/** A one-shot connection that may read every agent of `reads` through its pinned host consumers (open mesh: bare). */
export async function openReads(space: string, server: string, reads: Array<{ name: string; filters: string[] }>): Promise<NatsConnection> {
  if (!isRemoteSpace(space)) return dialWith(space, server, undefined);
  const filters = reads.flatMap((r) => r.filters);
  const names = reads.flatMap((r) => r.filters.map((_, i) => watchConsumerName(space, r.name, "host", i)));
  return dialWith(space, server, await signScopedCreds(space, "sleep-read", newIdentity(), filteredReadGrants(space, filters, names), FORWARD_TTL_SEC));
}

/** A one-shot connection allowed to publish exactly `subjects` (open mesh: bare). */
export async function openForward(space: string, server: string, subjects: string[]): Promise<NatsConnection> {
  if (!isRemoteSpace(space)) return dialWith(space, server, undefined);
  return dialWith(space, server, await signScopedCreds(space, "sleep-forward", newIdentity(), forwardGrants(subjects), FORWARD_TTL_SEC));
}

/** Sleepers per watch connection on a remote space: two subjects each, so a cred of ~130 subjects (~16 KB), far below
 *  the 64 KiB control line cotal's broker config allows a CONNECT (a JWT past it is dropped silently). */
export const WATCH_MAX_SLEEPERS = 64;
/** A watch connection that could not be dialled is retried after this, doubling up to {@link WATCH_RETRY_MAX_MS}
 *  (the host ticks every second; a refused cred must not be re-signed and re-sent at that rate). */
export const WATCH_RETRY_MS = 2_000;
export const WATCH_RETRY_MAX_MS = 60_000;
/** A connection being replaced must answer a PING within this to prove it heard everything until the new one was
 *  subscribed; one that doesn't is a gap. */
export const WATCH_LIVE_PROBE_MS = 5_000;

/** A subject a subscription and a cred can name: dot-separated tokens, none empty or holding whitespace, `>` only last.
 *  One record's malformed subject must never fail the shared watch's dial for every sleeper. */
export function validSubject(s: string): boolean {
  const t = s.split(".");
  return t.every((x, i) => x.length > 0 && !/\s/.test(x) && (x === ">" ? i === t.length - 1 : !x.includes(">")) && (x === "*" || !x.includes("*")));
}

interface Tap {
  held?: Held;
  /** The subjects the held connection's cred names (remote) — what it may subscribe without a re-dial. */
  covers: Set<string>;
  names: Set<string>;
  /** Its connection closed under it (nats.js gave up reconnecting): the next sync re-dials. */
  lost: boolean;
  /** Its connection said `disconnect` (or went stale) and has not said `reconnect` since: DMs may be passing it by. */
  down: boolean;
  dialing?: Promise<void>;
  failures: number;
  retryAt: number;
}

export interface SleepWatchOptions {
  /** Dial a connection that may subscribe to exactly `subjects` ({@link openTap}). */
  open: (subjects: string[]) => Promise<Held>;
  /** Remote: the cred names the subjects — a sleeper it doesn't cover needs a re-dial. Open mesh: never. */
  scoped: boolean;
  /** A DM on a watched agent's subject. */
  onDm: (name: string, from: string) => void;
  /** These agents may have been sent DMs nobody heard — a core subscription replays nothing: read their backlogs. */
  onGap: (names: string[], why: string) => void;
  maxPerTap?: number;
  now?: () => number;
}

/**
 * The live wake of every agent the sleep host stands in for, on ONE connection (remote: one per
 * {@link WATCH_MAX_SLEEPERS}). An agent added or removed is a SUB/UNSUB on it. Remote: the cred names every
 * subject it may subscribe to, so an agent it doesn't cover re-dials it with the union — make-before-break: the
 * new connection subscribes and flushes before the old one closes, so no DM falls in between (one heard twice
 * is one wake: the host's wake is idempotent). The cred is renewed the same way {@link RENEW_BEFORE_SEC} before
 * it runs out.
 *
 * A DM that arrives while a connection is down is NOT replayed by a core subscription: on every reconnect,
 * and when a connection that closed under it is re-dialled, {@link SleepWatchOptions.onGap} names the agents
 * it carried and the host reads their backlogs from the stream. Until 2026-12-08 a closed watch stayed in the
 * host's map: its agent could not be woken by a DM until the mailbox restarted.
 */
export class SleepWatch {
  private readonly o: SleepWatchOptions;
  private readonly maxPerTap: number;
  private readonly now: () => number;
  private readonly agents = new Map<string, { filters: string[]; subs: Subscription[]; tap: Tap }>();
  private taps: Tap[] = [];
  private closed = false;
  /** Connections this watch dialled (dials ≠ sleepers: the checks count them). */
  dials = 0;

  constructor(o: SleepWatchOptions) {
    this.o = o;
    this.maxPerTap = o.scoped ? (o.maxPerTap ?? WATCH_MAX_SLEEPERS) : Infinity;
    this.now = o.now ?? Date.now;
  }

  /** True when `name`'s DMs are heard right now: subscribed on a connection that is up. */
  watching(name: string): boolean {
    const a = this.agents.get(name);
    return !!a && a.subs.length > 0 && !!a.tap.held && !a.tap.lost && !a.tap.down && !a.tap.held.nc.isClosed();
  }

  names(): string[] {
    return [...this.agents.keys()];
  }

  /** Open mesh: the one watch connection while it is connected — owed backlog reads ride it, no dial of their own.
   *  Never while it is reconnecting (a read would wait out the guard's back-off). It is the watch's: a sync that finds
   *  nobody asleep closes it, so only a read of sleepers it is watching may ride it. */
  conn(): NatsConnection | undefined {
    if (this.o.scoped) return undefined;
    const t = this.taps[0];
    return t?.held && !t.lost && !t.down && !t.held.nc.isClosed() ? t.held.nc : undefined;
  }

  /** Watch exactly `want` (name → its DM filters): subscribe the new, unsubscribe the gone, dial what needs it.
   *  Throws when a connection that needs a dial can't get one (the agents on it are not {@link watching}) or a name's
   *  filters are not subjects (that name only is left out — never in a cred every other sleeper shares). */
  async sync(want: Map<string, string[]>): Promise<void> {
    if (this.closed) throw new Error("paw: the sleep watch is closed");
    for (const [name, a] of [...this.agents]) {
      const w = want.get(name);
      if (!w || w.join("\0") !== a.filters.join("\0")) this.remove(name);
    }
    const refused: string[] = [];
    for (const [name, filters] of want) {
      if (this.agents.has(name)) continue;
      const bad = filters.filter((f) => !validSubject(f));
      if (bad.length) {
        refused.push(`${name} (${bad.join(", ")})`);
        continue;
      }
      let tap = this.taps.find((t) => t.names.size < this.maxPerTap);
      if (!tap) this.taps.push((tap = { covers: new Set(), names: new Set(), lost: false, down: false, failures: 0, retryAt: 0 }));
      tap.names.add(name);
      this.agents.set(name, { filters, subs: [], tap });
    }
    const failed: string[] = [];
    for (const tap of [...this.taps]) {
      if (!tap.names.size) {
        this.taps = this.taps.filter((t) => t !== tap);
        if (tap.held) void tap.held.nc.close().catch(() => {});
        continue;
      }
      try {
        await this.settle(tap);
      } catch (e) {
        failed.push(`${tap.names.size} sleeper(s): ${(e as Error).message}`);
      }
    }
    const why = [...(refused.length ? [`refuses ${refused.join(", ")}: not a subject it can subscribe to`] : []), ...(failed.length ? [`could not be dialled for ${failed.join("; ")}`] : [])];
    if (why.length) throw new Error(`paw: the sleep watch ${why.join("; it ")}`);
  }

  remove(name: string): void {
    const a = this.agents.get(name);
    if (!a) return;
    this.agents.delete(name);
    a.tap.names.delete(name);
    for (const s of a.subs) s.unsubscribe();
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const name of [...this.agents.keys()]) this.remove(name);
    const taps = this.taps;
    this.taps = [];
    for (const t of taps) await t.held?.nc.close().catch(() => {});
  }

  private covered(tap: Tap): boolean {
    if (!this.o.scoped) return true;
    for (const n of tap.names) for (const f of this.agents.get(n)!.filters) if (!tap.covers.has(f)) return false;
    return true;
  }

  private async settle(tap: Tap): Promise<void> {
    if (tap.dialing) return tap.dialing;
    const h = tap.held;
    if (h && h.nc.isClosed()) tap.lost = true;
    const due = !h || tap.lost || h.expSec - this.now() / 1000 <= RENEW_BEFORE_SEC || !this.covered(tap);
    if (h && !due) {
      const fresh = [...tap.names].filter((n) => !this.agents.get(n)!.subs.length);
      for (const n of fresh) this.agents.get(n)!.subs = this.subscribe(h.nc, n);
      if (fresh.length) await h.nc.flush();
      return;
    }
    if (this.now() < tap.retryAt) throw new Error(`its last dial failed — retried in ${Math.ceil((tap.retryAt - this.now()) / 1000)}s`);
    tap.dialing = this.dial(tap).finally(() => (tap.dialing = undefined));
    return tap.dialing;
  }

  private async dial(tap: Tap): Promise<void> {
    const subjects = [...new Set([...tap.names].flatMap((n) => this.agents.get(n)!.filters))];
    let fresh: Held;
    try {
      fresh = await this.o.open(subjects);
    } catch (e) {
      tap.failures++;
      tap.retryAt = this.now() + Math.min(WATCH_RETRY_MAX_MS, WATCH_RETRY_MS * 2 ** (tap.failures - 1));
      throw e;
    }
    this.dials++;
    tap.failures = 0;
    tap.retryAt = 0;
    const old = tap.held;
    // An agent added while the dial was in flight that this cred doesn't name waits for the next sync (its re-dial).
    const names = [...tap.names].filter((n) => !this.o.scoped || this.agents.get(n)!.filters.every((f) => subjects.includes(f)));
    const subs = new Map(names.map((n) => [n, this.subscribe(fresh.nc, n)] as const));
    try {
      await fresh.nc.flush();
    } catch (e) {
      await fresh.nc.close().catch(() => {});
      throw e; // the agents keep their subscriptions on the connection being replaced, which still hears them
    }
    // The connection being replaced heard everything up to now only if it never dropped: a closed one, one that said
    // `disconnect` without a `reconnect` since, or one that can't answer a PING now (a link that died silently) is a gap.
    const why = tap.lost
      ? "the sleep watch's connection closed under it and was re-dialled"
      : !old
        ? undefined
        : tap.down || !(await answers(old.nc))
          ? "the sleep watch's connection was down when it was replaced"
          : undefined;
    for (const [n, s] of subs) {
      const a = this.agents.get(n);
      if (a?.tap === tap) a.subs = s;
      else for (const x of s) x.unsubscribe(); // woken (or moved) while the dial was in flight
    }
    tap.held = fresh;
    tap.covers = new Set(subjects);
    tap.lost = false;
    tap.down = false;
    this.follow(tap, fresh);
    if (old) void old.nc.close().catch(() => {}); // the new connection is subscribed first: make-before-break
    if (why) this.o.onGap(names, why);
  }

  /** Subscribe `name` on `nc`: its subscriptions, for the caller to hold. Its subscriptions on a connection being replaced
   *  stay until that one closes (after the new one is flushed), and what they hear still counts — make-before-break. */
  private subscribe(nc: NatsConnection, name: string): Subscription[] {
    const a = this.agents.get(name)!;
    return a.filters.map((f) => {
      const sub = nc.subscribe(f);
      void (async () => {
        for await (const m of sub) {
          if (!this.agents.has(name)) continue; // no longer stood in for: nothing of it to wake
          let from = "?";
          try {
            from = (m.json() as { from?: { name?: string } }).from?.name ?? "?";
          } catch {
            /* still a wake */
          }
          this.o.onDm(name, from);
        }
      })();
      return sub;
    });
  }

  /** A reconnect (nats.js re-subscribes, but replays nothing) is a gap for every agent on this connection, and so is a
   *  client-side slow consumer (it dropped messages); a disconnect marks it down until then (a re-dial meanwhile says the
   *  gap); a close marks it lost — the next sync re-dials it and says the gap then. */
  private follow(tap: Tap, h: Held): void {
    void (async () => {
      for await (const s of h.nc.status()) {
        if (tap.held !== h) return;
        if (s.type === "disconnect" || s.type === "staleConnection") tap.down = true;
        if (s.type === "reconnect") {
          tap.down = false;
          this.o.onGap([...tap.names], "the sleep watch's connection reconnected");
        }
        if (s.type === "slowConsumer") this.o.onGap([...tap.names], "the sleep watch fell behind and dropped messages (slow consumer)");
      }
    })().catch(() => {});
    void h.nc.closed().then(() => {
      if (tap.held === h && !this.closed) tap.lost = true;
    });
  }
}

/** Does `nc` answer a PING within {@link WATCH_LIVE_PROBE_MS}? */
async function answers(nc: NatsConnection): Promise<boolean> {
  if (nc.isClosed()) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), WATCH_LIVE_PROBE_MS)));
  return Promise.race([nc.flush().then(() => true, () => false), late]).finally(() => clearTimeout(timer));
}

/** The stand-in's principal: the persisted nkey on a remote space (minted on first use), the stable
 *  hash on an open mesh. */
export function standInPrincipal(space: string, name: string): { owner: string; actor: string } {
  if (!isRemoteSpace(space)) return { owner: DEV_OWNER, actor: standInActor(space, name) };
  return { owner: DEV_OWNER, actor: claimStandInIdentity(space, name, newIdentity()).id };
}

/** CotalEndpoint options for the stand-in presence. Remote: the stand-in nkey minted as cotal's `agent`
 *  (presence + its own DM subject; no channel rows), TLS required, a fresh lifecycle uid, and card kind
 *  `endpoint` — the kind "you" (the mailbox beacon) registers as. An authed `agent`-kind presence must
 *  first prove its incarnation by a provisioned `dm_` durable (SPEC 13.1 fail-before-presence); a
 *  stand-in consumes nothing, so it provisions nothing — the host reads the stream itself. Senders resolve
 *  it by name exactly as they resolve "you". Open mesh: unchanged (`agent`, the hash actor). */
export async function standInEndpointAuth(space: string, name: string): Promise<{ creds?: string; tls?: true; lifecycleUid?: string; cardId?: string; kind: "agent" | "endpoint" }> {
  if (!isRemoteSpace(space)) return { cardId: standInActor(space, name), kind: "agent" };
  const dir = authDir(pawCotalRoot(space));
  const auth = loadSpaceAuth(dir, space);
  if (!auth) throw new Error(`paw: space "${space}" is remote but no signer loads under ${dir} — see \`paw mesh add\``);
  const identity = claimStandInIdentity(space, name, newIdentity());
  const lifecycleUid = mintLifecycleUid();
  return { creds: await mintCreds(auth, identity, "agent", { lifecycleUid }), tls: true, lifecycleUid, kind: "endpoint" };
}

/** A one-shot connection that may read the DM stream's info and nothing else (open mesh: bare). */
export async function openStreamInfo(space: string, server: string): Promise<NatsConnection> {
  if (!isRemoteSpace(space)) return dialWith(space, server, undefined);
  const grants = { pub: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${dmStream(space)}`], sub: [] };
  return dialWith(space, server, await signScopedCreds(space, "dm-cursor", newIdentity(), grants, FORWARD_TTL_SEC));
}

/** The DM stream's last sequence over `nc` — one STREAM.INFO (no `$JS.API.INFO` probe first). */
export async function dmLastSeqOn(nc: NatsConnection, space: string): Promise<number> {
  return (await (await jetstreamManager(nc, { checkAPI: false })).streams.info(dmStream(space))).state.last_seq;
}

/** JetStream's answers to a CREATE whose name a consumer already holds with another config: "consumer already
 *  exists" (10148) and "consumer name already in use" (10013). */
const NAME_TAKEN = new Set([10148, 10013]);

/** Create the read's consumer. A crashed read's leftover holds the name: another start is refused as taken, the
 *  same start comes back as the leftover itself, which may have delivered part of the backlog already — either way
 *  it is deleted and created afresh. Any other failure (a timeout, a refused grant) is the caller's. */
async function createReadConsumer(jsm: JetStreamManager, stream: string, config: Partial<ConsumerConfig> & { name: string }): Promise<ConsumerInfo> {
  try {
    const ci = await jsm.consumers.add(stream, config);
    if (ci.delivered.consumer_seq === 0) return ci;
  } catch (e) {
    if (!(e instanceof JetStreamApiError) || !NAME_TAKEN.has(e.code)) throw e;
  }
  await jsm.consumers.delete(stream, config.name);
  return jsm.consumers.add(stream, config);
}

/**
 * Every message stored on ONE `filter` after `afterSeq`, oldest first, read through a NAMED consumer
 * (`cname`) so the remote grant can pin both name and filter. The consumer is created per read and
 * deleted after; `countOnly` returns just its pending count. Shared by both modes. `stream` defaults to
 * the DM stream (the chat-peers read also reads the agent's posts off the chat stream).
 *
 * Two broker calls when nothing is stored — the create (its reply carries the pending count) and the delete;
 * else one pull per 200 messages between them, read until the last message delivered says nothing is pending.
 * It was seven per filter, one of them an error every time: `jetstreamManager`'s own `$JS.API.INFO`, a delete of
 * a consumer that wasn't there, the create, three INFOs (the consumer handle, the count, the loop's check) and
 * the delete — the sleep host's every-15s read of every sleeper, ~0.8 JetStream API requests/s per sleeper on the
 * team2027 broker (2026-12-08).
 */
export async function readFiltered(
  nc: NatsConnection,
  space: string,
  filter: string,
  afterSeq: number,
  cname: string,
  countOnly = false,
  stream = dmStream(space),
): Promise<{ pending: number; msgs: Array<{ subject: string; seq: number; data: Record<string, unknown> }> }> {
  const jsm = await jetstreamManager(nc, { checkAPI: false });
  const ci = await createReadConsumer(jsm, stream, {
    name: cname,
    filter_subject: filter,
    deliver_policy: DeliverPolicy.StartSequence,
    opt_start_seq: afterSeq + 1,
    ack_policy: AckPolicy.None,
    inactive_threshold: 60_000_000_000, // 60s in ns: a crashed reader's consumer reaps itself
    mem_storage: true,
  });
  const msgs: Array<{ subject: string; seq: number; data: Record<string, unknown> }> = [];
  try {
    const pending = ci.num_pending;
    if (countOnly || pending === 0) return { pending, msgs };
    const c = jetstream(nc).consumers.getConsumerFromInfo(ci);
    for (let left = pending; left > 0; ) {
      const batch = await c.fetch({ max_messages: Math.min(200, left), expires: 2000 });
      let n = 0;
      for await (const m of batch) {
        n++;
        left = m.info.pending; // what is still stored past this one: a DM that arrived mid-read is read too
        try {
          msgs.push({ subject: m.subject, seq: m.seq, data: m.json() });
        } catch {
          /* not a cotal envelope — nothing to forward */
        }
      }
      if (n === 0) break;
    }
    return { pending, msgs };
  } finally {
    await jsm.consumers.delete(stream, cname).catch(() => {});
  }
}
