/**
 * The sleep host: keeps a sleeping agent ADDRESSABLE and wakes it on its first DM.
 *
 * Runs inside the mailbox daemon (already one long-lived beacon process per space that `ensure()` keeps
 * up). For every `sleep/<name>.json` it raises a STAND-IN presence under the agent's name, with a stable
 * per-agent actor (`standInActor`), so a sender's `cotal_dm("<name>")` resolves to it instead of failing
 * with "no peer". It also listens on the despawned incarnation's own DM subject (`lastId`): a sender
 * that still holds the old, offline roster entry publishes there.
 *
 * A DM on either subject → `ensureAgentSpawned` (the normal interactive --resume spawn, which flips the
 * record to `.waking`) WITH THE STAND-IN STILL UP, so the name never goes dead during the boot → once the
 * seat is on the mesh, lower the stand-in → re-publish every DM that arrived since the sleep (stream seq >
 * cursorSeq on either subject) to the new principal, UNDER ITS ORIGINAL SENDER, so the agent sees an
 * ordinary DM it can answer. Each forwarded seq is recorded, so a retried forward never sends one twice;
 * a second pass a few seconds later catches DMs sent during the hand-over.
 *
 * Failure handling, because this runs inside the process that keeps "you" reachable: every tick is
 * caught and logged (a corrupt record is reported and skipped, never thrown), a wake that keeps failing
 * goes back to sleep after MAX_WAKE_FAILURES with its error on the record (`paw status` shows it), and an
 * agent whose registry entry vanished or moved is NOT woken — its record is dropped, loudly.
 *
 * The live wake is ONE watch connection for every sleeper (SleepWatch, src/sleep-dial.ts), and a backlog is
 * read only when something may be owed: a stand-in came up (mail that landed before it), the watch had a
 * gap (a core subscription replays nothing), a wake failed back to sleep (its DM is unforwarded), a DM
 * came during a failed wake's back-off — at most OWED_READS_PER_PASS agents per read, on one connection.
 * Until 2026-12-07 every sleeper had its own watch connection and every 15s sweep re-read every sleeper's
 * backlog: on team2027, 32 sleepers were 32 connections and ~30 JetStream API requests/s (~10% errors),
 * and a watch whose connection had closed stayed put — that sleeper unwakeable, its read failing every
 * sweep and aborting the reads of every sleeper after it.
 *
 * REMOTE (JWT-authed) space: the same host, dialling with paw's narrow per-job creds (src/sleep-dial.ts)
 * — the watch's cred names exactly the watched subjects (subscribe only), a backlog read is a one-shot
 * cred for its batch's pinned consumers, a one-shot forward connection per wake, the stand-in under its
 * own persisted nkey. It stands in ONLY for an agent this machine hosts: a record whose manager instance
 * is not this machine's, or whose persona is not here, is dropped loudly and never stood in for.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { CotalEndpoint, DEV_OWNER, parsePrincipalKey, unicastRecvFilter, unicastSubject } from "@cotal-ai/core";
import { jetstream } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { agentRecord, ensureAgentSpawned, personaFilePath, psRowAlive, stuckWarning, wirePrincipal, type PsRow } from "./addressing.ts";
import { dropSharedManagerControl, sharedManagerControl, withManagerControl, type ManagerReply } from "./control.ts";
import { localManagerInstanceId } from "./hosted.ts";
import { watchConsumerName } from "./remote-creds.ts";
import { SleepWatch, dmLastSeqOn, openForward, openReads, openTap, openWatch, readFiltered, standInEndpointAuth, standInPrincipal } from "./sleep-dial.ts";
import {
  MAX_WAKE_FAILURES,
  addForwarded,
  clearSleep,
  clearWaking,
  failWake,
  foldStaleWaking,
  markStandIn,
  markYielded,
  prepareWake,
  readSleepRecord,
  readWakingRecord,
  scanRecords,
  sleepLog,
  standInActor,
  type SleepRecord,
} from "./sleep-state.ts";
import { isRemoteSpace, pawServer } from "./server.ts";

const TICK_MS = 1000;
/** How often the tick also reconciles against the manager's ps. */
const SWEEP_MS = 15_000;
/** A ps that didn't answer is asked again after this, doubling to {@link RECONCILE_RETRY_MAX_MS}: each ask of a
 *  manager that is down re-opened an issuer + rail pair, 8 connections a minute for nothing. */
const RECONCILE_RETRY_MAX_MS = 5 * 60_000;
/** Backlogs read at once, on one connection (remote: one cred for all of them): a watch gap that owes every
 *  sleeper a read is a few passes, never a burst of one dial per sleeper. */
export const OWED_READS_PER_PASS = 16;
/** A stand-in that failed to come up is raised again after this, doubling to {@link RAISE_RETRY_MAX_MS}. */
const RAISE_RETRY_MS = 2_000;
const RAISE_RETRY_MAX_MS = 60_000;
/** A sleeper whose backlog read failed is read again after this, doubling to {@link READ_RETRY_MAX_MS} — its own
 *  back-off: one sleeper that keeps failing never holds back another's read. */
export const READ_RETRY_MS = 15_000;
export const READ_RETRY_MAX_MS = 5 * 60_000;
/** A tick still running after this is wedged on a broker call that never settled. Before this bound ONE
 *  hung await held the tick's guard forever: from ~17:31Z on 2026-11-05 the team2027 host raised no
 *  stand-in and finished no paw-command wake for the rest of the day, logging nothing (sleep.md). */
export const TICK_DEADLINE_MS = 5 * 60_000;
/** The wake loop (yield the name, drive `.waking` records) is its own, short-bounded loop, so a slow
 *  sweep can never keep a `paw start`/`chat`/`dm` waiting on the yield. */
export const WAKE_TICK_DEADLINE_MS = 60_000;
/** One wake attempt (spawn lock + retirement wait + held-name retries + first-spawn readiness) can take
 *  minutes; past this it is a hung attempt — counted as a failed wake and retried on the backoff. */
export const WAKE_DEADLINE_MS = 10 * 60_000;
/** One backlog read (a JetStream consumer + fetch). A hung one used to block that agent's read chain —
 *  and every forward behind it — forever. */
export const BACKLOG_READ_MS = 60_000;
/** One stand-in presence call (start / setStatus / stop). */
const PRESENCE_CALL_MS = 20_000;

/** `p`, or a rejection naming `what` once `ms` pass. The underlying work is not cancelled — the caller
 *  only stops WAITING on it, loudly. */
export function bounded<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not settle within ${ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`}`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * A guarded periodic body: one run at a time, but a run still going after `deadlineMs` is reported (with
 * the step it is stuck at) and NO LONGER holds the guard, so the next tick runs. Never throws.
 */
export function guardedTicker(label: string, deadlineMs: number, body: (step: (s: string) => void) => Promise<void>, report: (line: string) => void): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    let at = "start";
    try {
      await bounded(body((s) => (at = s)), deadlineMs, label);
    } catch (e) {
      const msg = (e as Error).message;
      report(/did not settle within/.test(msg) ? `${msg} — stuck at: ${at}; the next tick runs anyway` : `${label} failed at ${at}: ${msg}`);
    } finally {
      running = false;
    }
  };
}

/** Per-key serialization where a link that never settles is cut loose after `ms` instead of blocking
 *  every later link for that key. */
export function boundedSerial(ms: number): <T>(key: string, what: string, fn: () => Promise<T>) => Promise<T> {
  const chains = new Map<string, Promise<unknown>>();
  return <T>(key: string, what: string, fn: () => Promise<T>): Promise<T> => {
    const run = () => bounded(fn(), ms, what);
    const next = (chains.get(key) ?? Promise.resolve()).then(run, run);
    chains.set(key, next.catch(() => {}));
    return next;
  };
}

/** Pure: back-off before retrying a failed wake — 1m, 2m, 4m … capped at 30m. */
export function retryDelayMs(failures: number): number {
  return failures <= 0 ? 0 : Math.min(30 * 60_000, 60_000 * 2 ** (failures - 1));
}

/** Pure: sleeping names that nonetheless have a live seat in the manager's ps (and no wake in flight). */
export function reconcileTargets(sleeping: string[], rows: PsRow[], inflight: Set<string>): string[] {
  return sleeping.filter((name) => {
    const row = rows.find((r) => r.name === name);
    return !!row && psRowAlive(row) && row.mesh !== "absent" && !inflight.has(name);
  });
}
/** Gap before the second forward pass that catches DMs sent while the stand-in was handing over. */
const STRAGGLER_MS = 3000;

/** The subjects a sleeping agent's mail can arrive on: the stand-in's and the despawned seat's.
 *  `standIn` defaults to the open mesh's stable hash actor; a remote space passes its persisted nkey. */
export function backlogFilters(space: string, rec: SleepRecord, standIn: { owner: string; actor: string } = { owner: DEV_OWNER, actor: standInActor(space, rec.name) }): string[] {
  const out = [unicastRecvFilter(space, standIn.owner, standIn.actor)];
  const old = rec.lastId ? parsePrincipalKey(rec.lastId) : undefined;
  if (old) out.push(unicastRecvFilter(space, old.owner, old.actor));
  return out;
}

/** The sender tokens of a DM subject `cotal.<space>.inst.<rO>.<rA>.<sO>.<sA>`, or undefined. */
export function dmSender(subject: string): { owner: string; actor: string } | undefined {
  const p = subject.split(".");
  return p.length === 7 && p[2] === "inst" ? { owner: p[5], actor: p[6] } : undefined;
}

/** Pure: where to start reading the backlog. A cursor beyond the stream's end means the stream was reset
 *  under us — the cursor no longer means anything, so everything retained is forwarded (a duplicate is
 *  better than a lost DM). */
export function effectiveCursor(cursorSeq: number, lastSeq: number): number {
  return cursorSeq > lastSeq ? 0 : cursorSeq;
}

/** Pure: which backlog entries still need forwarding (idempotent re-runs skip the recorded seqs). */
export function toForward<T extends { seq: number }>(backlog: T[], forwarded: number[] | undefined): T[] {
  const done = new Set(forwarded ?? []);
  return backlog.filter((m) => !done.has(m.seq));
}

/** The note a re-published DM leads with. */
export function sleepNote(sentAt: number, now: number): string {
  return `[sent ${Math.max(1, Math.round((now - sentAt) / 60_000))}m ago, while you were asleep]`;
}
const SLEEP_NOTE = /^\[sent \d+m ago, while you were asleep\]$/;

/** A re-publish's id: the same original handed to the same seat is the same message, so a retried or doubled forward
 *  is one copy (the broker dedups on msgID). Shaped like a UUID, as every other paw-owned id. */
export function sleepForwardId(origId: string, to: string): string {
  const h = createHash("sha256").update(`paw-sleep-forward\0${origId}\0${to}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

type BacklogDm = { subject: string; seq: number; data: Record<string, unknown> };

/**
 * Pure: what one forward hands the woken seat — ONE copy per original message. A backlog can hold a DM and the copy an
 * earlier wake re-published to a seat that never got to read it (it sits on that dead seat's subject, which the next
 * sleep's backlog reads): both are the same message. A re-publish is unwrapped — its own note dropped, so notes never
 * stack — and goes only when its original isn't going too. `all` is the whole backlog (forwarded seqs included, to
 * recognise a re-publish's original); `pending` the part not yet handed over.
 */
export function planSleepForward(all: BacklogDm[], pending: BacklogDm[]): { send: Array<BacklogDm & { origId: string; parts: unknown[] }>; skip: number[] } {
  const ids = new Map<string, BacklogDm>();
  for (const m of all) if (typeof m.data.id === "string") ids.set(m.data.id, m);
  const partsOf = (m: BacklogDm): unknown[] => (Array.isArray(m.data.parts) ? m.data.parts : []);
  const isRepublish = (m: BacklogDm) => SLEEP_NOTE.test(String((partsOf(m)[0] as { text?: unknown } | undefined)?.text ?? ""));
  /** The original a re-publish was made from, when it is in this backlog (its id is derived from the original's). */
  const originalOf = (m: BacklogDm): BacklogDm | undefined => {
    if (!isRepublish(m) || typeof m.data.id !== "string" || typeof m.data.to !== "string") return undefined;
    for (const o of all) if (typeof o.data.id === "string" && sleepForwardId(o.data.id, m.data.to) === m.data.id) return o;
    return undefined;
  };
  const going = new Set(pending.filter((m) => !isRepublish(m)).map((m) => m.data.id).filter((id): id is string => typeof id === "string"));
  const sent = new Set<string>();
  const send: Array<BacklogDm & { origId: string; parts: unknown[] }> = [];
  const skip: number[] = [];
  for (const m of pending) {
    const orig = originalOf(m);
    const origId = orig && typeof orig.data.id === "string" ? orig.data.id : typeof m.data.id === "string" ? m.data.id : `seq-${m.seq}`;
    if ((isRepublish(m) && orig && going.has(origId)) || sent.has(origId)) {
      skip.push(m.seq); // its original goes in this pass
      continue;
    }
    sent.add(origId);
    send.push({ ...m, origId, parts: isRepublish(m) ? partsOf(m).slice(1) : partsOf(m) });
  }
  return { send, skip };
}

/** Pure: the DM subjects a forward publishes on — the woken seat, from each backlog sender. */
export function forwardSubjects(space: string, target: { owner: string; actor: string }, subjects: string[]): string[] {
  const out = new Set<string>();
  for (const s of subjects) {
    const snd = dmSender(s);
    if (snd) out.add(unicastSubject(space, target.owner, target.actor, snd.owner, snd.actor));
  }
  return [...out];
}

/** Pure: may this machine stand in for `rec`? On a remote space only for an agent it hosts: the record
 *  names THIS machine's manager instance and the persona lives here. Local spaces: always. */
export function standInRefusal(o: { remote: boolean; rec: SleepRecord; localInstanceId?: string; personaHere: boolean }): string | undefined {
  if (!o.remote) return undefined;
  if (!o.localInstanceId) return "no manager of this machine has registered in the space";
  if (!o.rec.instanceId) return "its sleep record names no manager instance (not slept by this machine)";
  if (o.rec.instanceId !== o.localInstanceId) return `it was slept from manager ${o.rec.instanceId}, not this machine's ${o.localInstanceId} — hosted on another machine`;
  if (!o.personaHere) return "its persona is not in this machine's paw state — hosted on another machine";
  return undefined;
}

/** How many DMs are stored on `filters` after `cursorSeq` (the CLI's pre-despawn check). */
export async function dmsSince(space: string, name: string, filters: string[], cursorSeq: number, server = pawServer(space)): Promise<number> {
  const held = await openWatch(space, server, name, filters, "cli");
  try {
    let n = 0;
    for (const [i, f] of filters.entries()) n += (await readFiltered(held.nc, space, f, cursorSeq, watchConsumerName(space, name, "cli", i), true)).pending;
    return n;
  } finally {
    await held.nc.close().catch(() => {});
  }
}

/** The seqs stored on `filter` in (afterSeq, uptoSeq] — what a seat that ran between two sleeps took live. */
export async function dmSeqsBetween(space: string, name: string, filter: string, afterSeq: number, uptoSeq: number, server = pawServer(space)): Promise<number[]> {
  if (uptoSeq <= afterSeq) return [];
  const held = await openWatch(space, server, name, [filter], "cli");
  try {
    const { msgs } = await readFiltered(held.nc, space, filter, afterSeq, watchConsumerName(space, name, "cli", 0));
    return msgs.filter((m) => m.seq <= uptoSeq).map((m) => m.seq);
  } finally {
    await held.nc.close().catch(() => {});
  }
}

/** Every DM stored on `filters` after `cursorSeq`, oldest first (one filter-pinned read per subject). `last` is the DM
 *  stream's last sequence, read once per pass. */
async function readBacklog(nc: NatsConnection, space: string, name: string, filters: string[], cursorSeq: number, last: number): Promise<BacklogDm[]> {
  const from = effectiveCursor(cursorSeq, last);
  if (from !== cursorSeq) console.error(`[sleep] ${name}'s cursor ${cursorSeq} is past the DM stream's end (${last}) — the stream was reset; forwarding everything retained`);
  const out: BacklogDm[] = [];
  for (const [i, f] of filters.entries()) out.push(...(await readFiltered(nc, space, f, from, watchConsumerName(space, name, "host", i))).msgs);
  return out.sort((a, b) => a.seq - b.seq);
}

/**
 * Sleepers whose backlog may hold a DM nothing live will act on: a stand-in just raised, a gap in the watch, a wake
 * that failed back to sleep, a DM that came during a failed wake's back-off.
 *
 * Every {@link owe} is a new generation, and a read clears a sleeper only when no owe came after the read was taken:
 * a gap said while its read is in flight (the read may have passed the stream's end before that DM landed) keeps it
 * owed. A failed read backs off THAT sleeper only — one that always fails never delays another's read.
 */
export class OwedReads {
  private readonly owed = new Map<string, { since: number; gen: number; failures: number; retryAt: number }>();
  private gen = 0;

  owe(names: Iterable<string>, now: number): void {
    for (const n of names) {
      const cur = this.owed.get(n);
      this.owed.set(n, { since: cur?.since ?? now, gen: ++this.gen, failures: cur?.failures ?? 0, retryAt: cur?.retryAt ?? 0 });
    }
  }

  has(name: string): boolean {
    return this.owed.has(name);
  }

  get size(): number {
    return this.owed.size;
  }

  drop(name: string): void {
    this.owed.delete(name);
  }

  /** Forget everyone not in `held` (their records are gone). */
  keepOnly(held: Set<string>): void {
    for (const n of [...this.owed.keys()]) if (!held.has(n)) this.owed.delete(n);
  }

  /** Which owed sleepers the next read pass takes, each with the generation it is read at — not mid-wake, not inside a
   *  failed wake's back-off (its read would only find what that back-off holds back), not inside its own failed read's
   *  back-off, at most {@link OWED_READS_PER_PASS}, the ones owed the longest first. */
  next<T extends { name: string; wakeFailures?: number }>(sleeping: T[], inflight: Set<string>, failedAt: Map<string, number>, now: number): Array<{ rec: T; gen: number }> {
    return sleeping
      .filter((r) => {
        const o = this.owed.get(r.name);
        if (!o || inflight.has(r.name) || now < o.retryAt) return false;
        const last = failedAt.get(r.name);
        return !last || now - last >= retryDelayMs(r.wakeFailures ?? 0);
      })
      .sort((a, b) => this.owed.get(a.name)!.since - this.owed.get(b.name)!.since)
      .slice(0, OWED_READS_PER_PASS)
      .map((rec) => ({ rec, gen: this.owed.get(rec.name)!.gen }));
  }

  /** `name`'s backlog was read at generation `gen`: no longer owed — unless it was owed again since. */
  read(name: string, gen: number): void {
    const o = this.owed.get(name);
    if (!o) return;
    if (o.gen === gen) this.owed.delete(name);
    else this.owed.set(name, { ...o, failures: 0, retryAt: 0 });
  }

  /** `name`'s read failed: still owed, read again after its own back-off — returned, in ms. */
  failed(name: string, now: number): number {
    const o = this.owed.get(name);
    if (!o) return 0;
    const failures = o.failures + 1;
    const wait = Math.min(READ_RETRY_MAX_MS, READ_RETRY_MS * 2 ** (failures - 1));
    this.owed.set(name, { ...o, failures, retryAt: now + wait });
    return wait;
  }
}

/** What the sleep host says about the manager's `ps` it reconciles against: every failed ask (they are ≥30s apart, on a
 *  back-off) and the first answer after a failure — never a failure said once and a recovery never said. */
export function reconcileNote(failuresBefore: number, reply: { ok: boolean; error?: string }, retryMs: number): string | undefined {
  if (reply.ok) return failuresBefore ? `the manager's ps answers again (after ${failuresBefore} failed ask(s))` : undefined;
  return `the manager's ps failed (${reply.error ?? "no reply"}) — ${failuresBefore + 1} in a row, the control handle dropped; asked again in ${Math.round(retryMs / 1000)}s`;
}

export async function startSleepHost(space: string, server = pawServer(space)): Promise<() => Promise<void>> {
  const remote = isRemoteSpace(space);
  const standIns = new Map<string, { ep: CotalEndpoint }>();
  const inflight = new Set<string>();
  const failedAt = new Map<string, number>();
  const reportedBad = new Set<string>();
  /** Names whose stand-in is being raised (a raise left hanging by a cut-loose tick is never doubled). */
  const raising = new Set<string>();
  /** A stand-in that failed to come up is raised again after a back-off, not every second (each try is a connection). */
  const raiseFailed = new Map<string, { failures: number; at: number }>();
  /** Sleepers whose backlog may hold a DM nothing live will act on, and since when: a stand-in just raised, a gap in
   *  the watch, a wake that failed back to sleep, a DM that came during a failed wake's back-off. */
  const owed = new OwedReads();
  const owe = (names: Iterable<string>) => owed.owe(names, Date.now());
  /** Per-agent serialization of backlog reads (their consumer names are fixed per agent), each bounded. */
  const serialRead = boundedSerial(BACKLOG_READ_MS);
  const serial = <T>(name: string, fn: () => Promise<T>): Promise<T> => serialRead(name, `backlog read for ${name}`, fn);

  const filtersOf = (rec: SleepRecord) => backlogFilters(space, rec, standInPrincipal(space, rec.name));

  /** ONE live watch for every agent stood in for: a DM on any watched subject is a wake. */
  const watch = new SleepWatch({
    open: (subjects) => openTap(space, server, subjects),
    scoped: remote,
    onDm: (name, from) => void finish(name, `DM from ${from}`),
    onGap: (names, why) => {
      owe(names);
      console.error(`[sleep] ${why} — re-reading ${names.length} sleeper backlog(s)`);
    },
  });

  /** Read backlogs of `recs` on ONE connection — with `onWatch`, the watch's own while it is connected on an open mesh
   *  (only for sleepers it watches: it is closed once nobody is), else a one-shot connection (remote: a cred naming exactly
   *  their pinned consumers) — with the DM stream's last sequence read once. */
  const withReads = async <T>(recs: SleepRecord[], onWatch: boolean, fn: (read: (rec: SleepRecord) => Promise<BacklogDm[]>) => Promise<T>): Promise<T> => {
    const shared = onWatch ? watch.conn() : undefined;
    const nc = shared ?? (await openReads(space, server, recs.map((r) => ({ name: r.name, filters: filtersOf(r) }))));
    try {
      const last = await dmLastSeqOn(nc, space);
      return await fn((rec) => serial(rec.name, () => readBacklog(nc, space, rec.name, filtersOf(rec), rec.cursorSeq, last)));
    } finally {
      if (!shared) await nc.close().catch(() => {});
    }
  };

  const lower = async (name: string) => {
    const s = standIns.get(name);
    if (!s) return;
    standIns.delete(name);
    yielded.delete(name);
    markStandIn(space, name, false);
    watch.remove(name);
    owed.drop(name);
    await bounded(s.ep.stop(), PRESENCE_CALL_MS, `stopping ${name}'s stand-in`).catch((e) => console.error(`[sleep] ${(e as Error).message}`));
  };

  /** False — and the record dropped, loudly — when this machine may not stand in for `rec`. */
  const mayStandIn = (rec: SleepRecord): boolean => {
    const refusal = standInRefusal({ remote, rec, localInstanceId: remote ? localManagerInstanceId(space) : undefined, personaHere: existsSync(personaFilePath(space, rec.name)) });
    if (!refusal) return true;
    clearSleep(space, rec.name);
    sleepLog(space, `NOT standing in for ${rec.name} — ${refusal}; dropped its sleep record`);
    return false;
  };

  const raise = async (rec: SleepRecord) => {
    // The watch first (the tick synced it): a stand-in nobody listens behind would swallow the wake DM (the next
    // tick skips a name whose stand-in is up).
    if (!watch.watching(rec.name)) throw new Error(`${rec.name}'s DM subjects are not on the sleep watch — not raising a stand-in nobody listens behind`);
    const auth = await standInEndpointAuth(space, rec.name);
    const ep = new CotalEndpoint({
      space,
      servers: server,
      ...(auth.creds ? { creds: auth.creds, tls: auth.tls, lifecycleUid: auth.lifecycleUid } : {}),
      channels: [],
      registerPresence: true,
      consume: false, // the backlog stays in the stream; the host reads it on wake
      watchPresence: false,
      card: { name: rec.name, kind: auth.kind, ...(auth.cardId ? { id: auth.cardId } : {}), description: "asleep (paw sleep) — a DM wakes it" },
    });
    ep.on("error", (e: Error) => console.error(`[sleep] stand-in ${rec.name}: ${e.message}`));
    try {
      await bounded(ep.start(), PRESENCE_CALL_MS, `raising ${rec.name}'s stand-in`);
    } catch (e) {
      void ep.stop().catch(() => {});
      throw e;
    }
    standIns.set(rec.name, { ep });
    markStandIn(space, rec.name, true);
    // Mail that landed between the despawn and this stand-in (on the old seat's subject) is a wake too: read below.
    owe([rec.name]);
  };

  /**
   * Let the manager have the name WITHOUT taking it off the roster. The manager refuses a hard-pinned
   * spawn while any roster-LIVE peer holds the name (measured: "already held by a live incarnation"),
   * but offline rows don't occupy — and a sender's name lookup still falls back to an offline match when
   * nothing live holds it. So the stand-in goes `offline` (still present, still on its DM subject) for the
   * boot, the manager can spawn, senders keep resolving to the stand-in, and the moment the real seat is
   * live it wins the lookup outright.
   */
  const yielded = new Set<string>();
  /** Names whose woken seat is running but not yet on the mesh (logged once, not every tick). */
  const booting = new Set<string>();
  const yieldName = async (name: string) => {
    const s = standIns.get(name);
    if (!s || yielded.has(name)) return;
    await bounded(s.ep.setStatus("offline"), PRESENCE_CALL_MS, `yielding ${name}'s stand-in`);
    yielded.add(name);
    await new Promise((r) => setTimeout(r, 1500)); // let the manager's roster see it
    markYielded(space, name, true); // the spawner (`paw start`/`chat`/`dm`) waits for exactly this
  };

  /** Re-publish the not-yet-forwarded backlog to the woken agent, each DM under its original sender, ONE copy per
   *  original (planSleepForward). Every handed-over seq — and the re-publish's own — is recorded right after its
   *  publish, on whichever record holds the backlog by then (addForwarded): a re-sleep may fold the `.waking` away
   *  mid-forward, and a re-publish on this seat's subject must never come back as backlog of its own. */
  const forward = async (name: string, newId: string): Promise<number> => {
    const target = parsePrincipalKey(newId);
    if (!target) throw new Error(`woken "${name}" has no valid principal (${newId})`);
    const rec = readWakingRecord(space, name);
    if (!rec) throw new Error(`"${name}" has no .waking record to forward from — it was slept again (or its records were removed) while it woke; its backlog stays on the sleep record, nothing was forwarded`);
    // Its own connection, as on main: the agent is no longer watched (lowered above), so the watch's may close under it.
    const all = await withReads([rec], false, (read) => read(rec));
    const { send, skip } = planSleepForward(all, toForward(all, rec.forwarded));
    if (skip.length) addForwarded(space, name, skip);
    if (!send.length) return 0;
    const pub = await openForward(space, server, forwardSubjects(space, target, send.map((m) => m.subject)));
    try {
      const js = jetstream(pub);
      let n = 0;
      for (const { subject, seq, data, origId, parts } of send) {
        const snd = dmSender(subject);
        const handed = [seq];
        if (snd) {
          const ts = typeof data.ts === "number" ? data.ts : Date.now();
          const msg = { ...data, id: sleepForwardId(origId, newId), to: newId, parts: [{ kind: "text", text: sleepNote(ts, Date.now()) }, ...parts] };
          const ack = await js.publish(unicastSubject(space, target.owner, target.actor, snd.owner, snd.actor), JSON.stringify(msg), { msgID: msg.id });
          handed.push(ack.seq);
          n++;
        }
        // After EACH publish: a crash mid-forward never re-sends what went out, and a re-sleep keeps the record.
        const held = addForwarded(space, name, handed);
        if (held !== "waking")
          throw new Error(`the wake of "${name}" was overtaken mid-forward — ${held === "asleep" ? "it was slept again; what was handed over is recorded on its sleep record, the rest stays owed there" : "its sleep records are gone"} (${n} DM(s) went to ${newId})`);
      }
      return n;
    } finally {
      await pub.close().catch(() => {});
    }
  };

  /** Bring the agent up (stand-in kept until it is live) and hand it its backlog. */
  const finish = async (name: string, why: string) => {
    if (inflight.has(name)) return;
    const last = failedAt.get(name);
    const failures = (readWakingRecord(space, name) ?? readSleepRecord(space, name))?.wakeFailures ?? 0;
    if (last && Date.now() - last < retryDelayMs(failures)) {
      owe([name]); // backed off, not every tick — its backlog is read once the back-off is over, so this DM still wakes it
      return;
    }
    inflight.add(name);
    try {
      await bounded(attempt(name, why), WAKE_DEADLINE_MS, `wake of ${name}`);
    } catch (e) {
      booting.delete(name);
      failedAt.set(name, Date.now());
      const msg = (e as Error).message;
      const { failures, backToSleep } = failWake(space, name, msg);
      if (backToSleep) owe([name]); // its DM is still unforwarded: read again once the back-off is over
      if (backToSleep && yielded.delete(name)) {
        markYielded(space, name, false);
        await standIns.get(name)?.ep.setStatus("idle").catch(() => {});
      }
      sleepLog(
        space,
        backToSleep
          ? `wake of ${name} FAILED ${failures}× — back to sleep, stand-in kept; retrying in ${Math.round(retryDelayMs(failures) / 60_000)}m or on the next DM (last error: ${msg})`
          : `wake of ${name} FAILED (${failures}/${MAX_WAKE_FAILURES}) — ${msg}`,
      );
    } finally {
      inflight.delete(name);
    }
  };

  /** One wake attempt; throws on failure (counted by {@link finish}). */
  const attempt = async (name: string, why: string): Promise<void> => {
      prepareWake(space, name); // asleep -> waking, so failures are counted on the waking record
      const rec = readWakingRecord(space, name);
      if (!rec) return;
      const refusal = standInRefusal({ remote, rec, localInstanceId: remote ? localManagerInstanceId(space) : undefined, personaHere: existsSync(personaFilePath(space, name)) });
      if (refusal) {
        clearSleep(space, name);
        await lower(name);
        sleepLog(space, `NOT waking ${name} — ${refusal}; dropped its sleep record (${why})`);
        return;
      }
      const reg = agentRecord(space, name);
      if (!reg || reg.folder !== rec.folder) {
        clearSleep(space, name);
        await lower(name);
        sleepLog(space, `NOT waking ${name} — ${reg ? `it is now registered at ${reg.folder}, not ${rec.folder}` : "it is no longer registered"}; dropped its sleep record (${why})`);
        return;
      }
      await yieldName(name);
      await withManagerControl(space, server, async (ctl) => {
        // Returns once the seat is ON the mesh (ensureAgentSpawned waits for that) — only then does the
        // stand-in come down, so a sender never finds the name missing mid-boot.
        const r = await ensureAgentSpawned(ctl, { space, name, cwd: rec.folder });
        if (r.starting) {
          // Its seat runs but isn't on the mesh yet. Not a failed wake: keep the stand-in and the backlog,
          // and wait for THIS seat — the next tick asks the gate again, which won't restart a booting seat.
          if (!booting.has(name)) sleepLog(space, r.stuck ? `${stuckWarning(name, r.stuck)} — stand-in + backlog kept (${why})` : `${name} is still starting — waiting for its seat (stand-in kept, ${why})`);
          booting.add(name);
          return;
        }
        booting.delete(name);
        await lower(name);
        const ps = await ctl.ps();
        const row = ((ps.data as PsRow[]) ?? []).find((r) => r.name === name);
        if (!row?.id) throw new Error(`"${name}" is live but its ps row has no id`);
        const id = wirePrincipal(row.id);
        let n = await forward(name, id);
        await new Promise((r) => setTimeout(r, STRAGGLER_MS));
        n += await forward(name, id);
        clearWaking(space, name);
        failedAt.delete(name);
        sleepLog(space, `woke ${name} — ${why}; re-delivered ${n} DM(s)`);
      });
  };

  let reading = false;
  /** One read pass over the backlogs still owed ({@link OwedReads}): a backlog with DMs to hand over is a wake. Each
   *  sleeper's failure is its own: it stays owed and backs off alone. */
  const readOwed = async (sleeping: SleepRecord[]) => {
    if (reading || !owed.size) return;
    const batch = owed.next(sleeping, inflight, failedAt, Date.now());
    if (!batch.length) return;
    reading = true;
    const settled = new Set<string>();
    const fail = (name: string, msg: string) => {
      settled.add(name);
      console.error(`[sleep] owed backlog read of ${name} failed (${msg}) — read again in ${Math.round(owed.failed(name, Date.now()) / 1000)}s`);
    };
    try {
      await withReads(
        batch.map((b) => b.rec),
        true,
        async (read) => {
          for (const { rec, gen } of batch) {
            try {
              const pending = toForward(await read(rec), rec.forwarded);
              settled.add(rec.name);
              owed.read(rec.name, gen);
              if (pending.length) void finish(rec.name, `${pending.length} DM(s) waiting in its backlog`);
            } catch (e) {
              fail(rec.name, (e as Error).message);
            }
          }
        },
      );
    } catch (e) {
      for (const { rec } of batch) if (!settled.has(rec.name)) fail(rec.name, (e as Error).message);
    } finally {
      reading = false;
    }
  };

  let lastSweep = 0;
  let reconcileAt = 0;
  let reconcileFailures = 0;
  /** Why the watch is down, while it is (said once when it goes, once when it is back). */
  let watchDown: string | undefined;
  /** A failure said once per (name, message) — these loops run every second. */
  const said = new Set<string>();
  const sayOnce = (key: string, line: string) => {
    if (said.has(key)) return;
    said.add(key);
    sleepLog(space, line);
  };
  const reportBad = (bad: string[]) => {
    for (const b of bad) {
      if (reportedBad.has(b)) continue;
      reportedBad.add(b);
      sleepLog(space, `skipping unreadable sleep record ${b}`);
    }
  };

  /**
   * The WAKE loop: every `.waking` record — an external wake (`paw dm`/`chat`/`start`, spawning in another
   * process and waiting for the yield ack) or one this host started. Yield the name, then drive the
   * hand-off. Its own guard and a short deadline, so nothing the sweep waits on can hold a spawner up.
   */
  const wakeTick = guardedTicker("sleep host wake loop", WAKE_TICK_DEADLINE_MS, async (step) => {
    const waking = scanRecords(space, ".waking");
    reportBad(waking.bad);
    for (const rec of waking.records) {
      step(`folding a stale wake of ${rec.name}`);
      if (foldStaleWaking(space, rec.name)) {
        sleepLog(space, `${rec.name} was slept again after a wake that never finished — dropped the stale .waking (its backlog cursor is kept on the sleep record)`);
        continue;
      }
      step(`yielding ${rec.name}`);
      await yieldName(rec.name).catch((e) => sayOnce(`yield ${rec.name} ${(e as Error).message}`, `could not yield ${rec.name}'s stand-in for its wake — ${(e as Error).message}`));
      void finish(rec.name, "woken by a paw command");
    }
  }, (line) => sleepLog(space, line));

  const tick = guardedTicker("sleep host tick", TICK_DEADLINE_MS, async (step) => {
    const sleeping = scanRecords(space, ".json");
    const waking = scanRecords(space, ".waking");
    reportBad(sleeping.bad);
    // A waking agent KEEPS its stand-in until it is live; only a record that is gone entirely lowers it.
    const held = new Set([...sleeping.records, ...waking.records].map((r) => r.name));
    for (const name of [...standIns.keys()]) {
      step(`lowering ${name}`);
      if (!held.has(name) && !inflight.has(name)) await lower(name);
    }
    owed.keepOnly(held);
    for (const name of [...raiseFailed.keys()]) if (!held.has(name)) raiseFailed.delete(name);
    const raiseDue = (name: string) => {
      const f = raiseFailed.get(name);
      return !f || Date.now() - f.at >= Math.min(RAISE_RETRY_MAX_MS, RAISE_RETRY_MS * 2 ** (f.failures - 1));
    };
    const toRaise = sleeping.records.filter((rec) => !standIns.has(rec.name) && !inflight.has(rec.name) && !raising.has(rec.name) && raiseDue(rec.name) && mayStandIn(rec));
    // ONE watch for every agent stood in for (asleep or waking) and every one about to be: its subscriptions — and,
    // remote, its cred — follow this set. A stand-in is raised only once its DMs are heard.
    const want = new Map<string, string[]>();
    for (const rec of [...sleeping.records, ...waking.records]) if (standIns.has(rec.name) || raising.has(rec.name)) want.set(rec.name, filtersOf(rec));
    for (const rec of toRaise) want.set(rec.name, filtersOf(rec));
    step("syncing the sleep watch");
    const synced = await bounded(watch.sync(want), PRESENCE_CALL_MS, "syncing the sleep watch").then(
      () => true,
      (e: Error) => {
        if (watchDown === undefined) sleepLog(space, `the sleep watch is not whole — ${e.message.replace(/^paw: the sleep watch /, "it ")}; a stand-in is raised only once its DMs are heard`);
        watchDown = e.message;
        return false;
      },
    );
    if (synced && watchDown !== undefined) {
      sleepLog(space, "the sleep watch is whole again");
      watchDown = undefined;
    }
    for (const rec of toRaise) {
      if (!watch.watching(rec.name)) continue;
      step(`raising ${rec.name}`);
      raising.add(rec.name);
      try {
        await raise(rec);
        raiseFailed.delete(rec.name);
      } catch (e) {
        const failures = (raiseFailed.get(rec.name)?.failures ?? 0) + 1;
        raiseFailed.set(rec.name, { failures, at: Date.now() });
        console.error(`[sleep] raise ${rec.name}: ${(e as Error).message} — retried in ${Math.round(Math.min(RAISE_RETRY_MAX_MS, RAISE_RETRY_MS * 2 ** (failures - 1)) / 1000)}s`);
      } finally {
        raising.delete(rec.name);
      }
    }
    step("reading owed backlogs");
    await readOwed(sleeping.records);
    if (sleeping.records.length && Date.now() - lastSweep >= SWEEP_MS && Date.now() >= reconcileAt) {
      lastSweep = Date.now();
      // A seat that came up for a sleeping name OUTSIDE the wake path (a late boot, `paw claude`,
      // `paw cotal spawn`): the stand-in beside it would make the name ambiguous forever. Treat it as woken.
      // A manager that doesn't answer is asked again on a back-off — each ask re-opens its rail.
      step("reading the manager's ps");
      let ps: ManagerReply;
      try {
        const ctl = await bounded(sharedManagerControl(space, server), PRESENCE_CALL_MS, "opening the manager rail");
        ps = await bounded(ctl.ps(), PRESENCE_CALL_MS, "the manager's ps");
      } catch (e) {
        ps = { ok: false, error: (e as Error).message };
      }
      const retryMs = Math.min(RECONCILE_RETRY_MAX_MS, SWEEP_MS * 2 ** (reconcileFailures + 1));
      const note = reconcileNote(reconcileFailures, ps, retryMs);
      if (note) console.error(`[sleep] ${note}`);
      if (ps.ok) {
        reconcileFailures = 0;
        for (const name of reconcileTargets(sleeping.records.map((r) => r.name), (ps.data as PsRow[]) ?? [], inflight)) {
          sleepLog(space, `${name} has a live seat while recorded asleep — treating it as woken`);
          void finish(name, "a seat came up outside the wake path");
        }
      } else {
        reconcileFailures++;
        reconcileAt = Date.now() + retryMs;
        // A handle that failed may be pointing at an incarnation that is gone without saying so (`stale` unset): the
        // next ask resolves afresh, as paw web's poll does.
        await dropSharedManagerControl(space, server).catch(() => {});
      }
    }
  }, (line) => (/did not settle/.test(line) ? sleepLog(space, line) : console.error(`[sleep] ${line}`))); // a wedge goes to sleep.log
  const timer = setInterval(() => void tick(), TICK_MS);
  const wakeTimer = setInterval(() => void wakeTick(), TICK_MS);
  await tick();
  await wakeTick();
  console.error(`[sleep] host up for space "${space}"${remote ? " (remote: one narrow watch cred, hosted-here agents only)" : ""}`);
  return async () => {
    clearInterval(timer);
    clearInterval(wakeTimer);
    for (const name of [...standIns.keys()]) await lower(name);
    await watch.close();
  };
}
