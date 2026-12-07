/**
 * The stale-id forwarder: a DM addressed to a DEAD incarnation of an agent reaches its live one.
 *
 * Every agent restart mints a new mesh id, and cotal resolves a `to` that is an exact id to that id at
 * any status — so a peer that copied an old id out of an earlier message gets "stored … recipient was
 * idle at send; delivery not confirmed" and the DM sits on a subject nobody will ever read again
 * (2026-10-06, queue-ea → evals). cotal should resolve or refuse that send itself (the upstream ask is
 * in docs/notes/messaging.md); until it does, this runs inside the mailbox daemon and repairs it:
 *
 *   tail the DM stream → a DM whose recipient has no live presence → name it via the peer ledger →
 *   exactly one live instance of THAT name → re-publish under the ORIGINAL sender, marked forwarded.
 *
 * Rules (all in {@link decideForward}, pure): never forward to a different name; never guess a name (an
 * id the ledger doesn't know is left alone); a sleeping/waking name belongs to the sleep host; a DM sent
 * to a sleep stand-in while it stood in is the sleep host's (the wake re-delivers it), one sent to a
 * stand-in that had already retired is a dead id like any other; two live instances of a name is
 * ambiguous → left alone; no live instance yet → held (pending) and retried until PENDING_MS. Each
 * stream seq is decided once (a persisted cursor), each original message is forwarded at most once (a
 * persisted done-set + a deterministic msgID the broker dedups on), and a forward is addressed to a LIVE
 * id, so it is never itself a candidate — no loops.
 *
 * Publishing under the original sender's subject is the same move the sleep host makes, and needs the
 * same thing: an OPEN mesh. Under PAW_AUTH the broker forbids it, so the forwarder does not start there
 * (said loudly) — the ledger-based NAMING still works for every reader.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, createSpaceStreams, dmDurable, dmStream, parsePrincipalKey, spacePrefix, unicastSubject, type Presence } from "@cotal-ai/core";
import { connect } from "@nats-io/transport-node";
import { DeliverPolicy, JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import { backoffMs } from "./broker-guard.ts";
import { dmSender } from "./sleep-host.ts";
import { isAsleep, readSleepRecord, readWakingRecord } from "./sleep-state.ts";
import { isStandIn, presenceLive } from "./roster.ts";
import { ledgerName, observe, pruneLedger, readLedger, writeLedger, type Ledger } from "./peer-ledger.ts";
import { forwardId, forwardNote } from "./forward-mark.ts";

export { forwardId, forwardNote };

/** How long a DM to a dead id waits for its agent's next incarnation before it is given up on. */
export const PENDING_MS = 30 * 60_000;
/** cotal's presence heartbeat (EndpointOptions.heartbeatMs default): a live agent's record gets a new `ts` this often. */
export const HEARTBEAT_MS = 2000;
/** How often pending DMs are re-decided and the ledger flushed. */
const TICK_MS = 2000;
/** Original message ids remembered as forwarded (beyond this the broker's msgID dedup still holds). */
const DONE_CAP = 2000;

export type LivePeer = { id: string; name: string };

export type ForwardDecision =
  | { action: "skip"; reason: string }
  /** `awaitingBeat`: the recipient reads live but hasn't heartbeated since the DM — the ordinary state of a DM to a
   *  live agent for up to one heartbeat, so it is held without a log line. */
  | { action: "hold"; reason: string; awaitingBeat?: true; awaitingHandOff?: true }
  | { action: "forward"; name: string; to: string };

/** The reasons a DM is settled without a log line: the everyday outcome for a DM to a live agent. */
export const QUIET_SKIPS: ReadonlySet<string> = new Set(["recipient is live", "already forwarded"]);

/** Pure: what to do with one DM, given who is live right now and what the ledger knows. */
export function decideForward(a: {
  recipient: string;
  sender: string;
  ledger: Ledger;
  live: LivePeer[];
  rosterFresh: boolean;
  asleep: (name: string) => boolean;
  alreadyForwarded: boolean;
  /** The DM's own `ts`. Only a heartbeat at or after it proves the recipient had its chance to read it: live now,
   *  or (a catch-up after the mailbox was down) alive when it was sent — the old instance may have read it. */
  sentAt: number;
  /** The recipient's last heartbeat `ts` when this DM was first held awaiting one. Its own clock, like every later beat:
   *  two beats past it prove the recipient kept running after the DM even when the SENDER's clock is ahead of the
   *  recipient's, which would otherwise stretch the hold by the skew. */
  beatAtHold?: number;
  /** The recipient is a sleep stand-in seen on the roster: whose name it held, and its last presence write. */
  standIn?: { name: string; last: number };
  /** Does the sleep host read this recipient's subject for `name` (its stand-in, or the incarnation it slept)? Absent:
   *  every DM of an asleep/waking name is the sleep host's. */
  sleepReads?: (name: string, recipient: string) => boolean;
  /** The recipient seat's own DM durable, read now: `true` = it acked this DM (handed it to its agent), `false` = the
   *  durable exists and hasn't, absent = there is no durable to read (not a seat, or already deprovisioned). */
  handedOver?: boolean;
  /** This forwarder read the recipient's durable while it was live and the DM wasn't handed over (persisted). */
  unreadWhileLive?: boolean;
}): ForwardDecision {
  if (a.alreadyForwarded) return { action: "skip", reason: "already forwarded" };
  const seen = a.ledger[a.recipient];
  const isLive = a.live.some((p) => p.id === a.recipient);
  const beatAfter = !!seen && (seen.last >= a.sentAt || (a.beatAtHold !== undefined && seen.last >= a.beatAtHold + 2 * HEARTBEAT_MS));
  if (beatAfter) {
    // A beat after the DM proves the recipient RAN after it, not that it took it: a live idle seat whose hand-off was
    // still pending was stopped 4-7s later and the DM died with its inbox (chaos 4242, round 6 run, B4 `1-exit0-lost` ×2
    // + `4-lost`: `paw stop s3` waited 14s on the lifecycle lock, the dms went to the live s3, both settled "recipient is
    // live"). Where the seat's durable can be read, its ack decides: not taken while live → held; it died without taking
    // it → forwarded to its next incarnation like any DM to a dead id.
    if (a.handedOver === false && isLive) return { action: "hold", reason: "recipient is live but hasn't taken the DM yet", awaitingHandOff: true };
    if (isLive || (a.handedOver !== false && !a.unreadWhileLive)) return { action: "skip", reason: isLive ? "recipient is live" : "recipient was alive when it was sent" };
  }
  // Reads live, but no heartbeat since the DM: a seat SIGKILLed a moment ago reads `idle` for seconds (cotal
  // can't publish its offline), and settling "live" on that record lost the DM for good (chaos B4 `1-exit0-lost`,
  // `4-lost`). Held and re-decided each tick: its next heartbeat settles it, or its record goes stale and the
  // DM waits for the agent's next incarnation like any other DM to a dead id.
  if (isLive) return { action: "hold", reason: "recipient reads live but hasn't heartbeated since the DM", awaitingBeat: true };
  // A stand-in's mail while it stands in is the sleep host's: the wake re-delivers its backlog. After the wake its id is
  // a dead one: a peer that copied it while the agent slept (or picks the newest record when every one reads offline)
  // sent to nobody — chaos 4242 round 3, B4 `4-lost`: s3 crashed after a sleep, the observer's DM went to the retired
  // stand-in and nothing forwarded it.
  if (a.standIn && a.standIn.last >= a.sentAt) return { action: "skip", reason: `sent while the sleep host stood in for ${a.standIn.name} — the wake re-delivers it` };
  if (!a.standIn && STAND_IN.test(a.recipient)) return { action: "skip", reason: "recipient is a sleep stand-in never seen on the roster (sleep host's)" };
  const name = a.standIn?.name ?? ledgerName(a.ledger, a.recipient);
  if (!name) return { action: "skip", reason: "recipient id unknown to the ledger — not guessing a name" };
  // Only the subjects the sleep host reads are its mail. A DM to an incarnation that came up while the record was still
  // waking (a recovery wake beside a failing sleep wake) and then died is read by nobody but this forwarder — 4242
  // round 3c, B4 `4-lost`: s4 crashed while its sleep record was waking, and the observer's DM to it was dropped.
  if (a.asleep(name) && (a.sleepReads?.(name, a.recipient) ?? true)) return { action: "skip", reason: `${name} is asleep/waking — the sleep host owns its mail` };
  if (!a.rosterFresh) return { action: "hold", reason: "roster not current — can't tell who is live" };
  const targets = a.live.filter((p) => p.name === name && p.id !== a.recipient);
  if (targets.length === 0) return { action: "hold", reason: `no live instance of ${name} yet` };
  if (targets.length > 1) return { action: "skip", reason: `${targets.length} live instances of ${name} — ambiguous, not picking` };
  if (targets[0].id === a.sender) return { action: "skip", reason: `sender is ${name}'s live instance itself` };
  return { action: "forward", name, to: targets[0].id };
}

/** An open mesh's stand-in id (src/sleep-state.ts standInActor). */
const STAND_IN = /\.pawsleep_[0-9a-f]+$/;

/** Pure: the live, non-stand-in peers on a roster snapshot. */
export function livePeers(space: string, roster: Presence[], now: number): LivePeer[] {
  return roster.filter((p) => presenceLive(p, now) && !isStandIn(space, p.card.name, p.card.id)).map((p) => ({ id: p.card.id, name: p.card.name }));
}

/** Pure: the forwarded envelope — original sender/body/replyTo kept, new id, new recipient, note first. */
export function forwardEnvelope(data: Record<string, unknown>, origId: string, oldId: string, to: string): Record<string, unknown> {
  const parts = Array.isArray(data.parts) ? data.parts : [];
  return { ...data, id: forwardId(origId, to), to, parts: [{ kind: "text", text: forwardNote(oldId) }, ...parts] };
}

/** `unread`: seqs whose recipient was read live without having taken them (its DM durable's ack floor below the seq) —
 *  kept across a mailbox restart, since a stopped seat's durable is deprovisioned with it and can't be read after. */
type State = { cursor: number; pending: Array<{ seq: number; since: number }>; done: string[]; unread?: number[] };

function statePath(space: string): string {
  const root = process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
  return join(root, "spaces", space, "stale-forward.json");
}

function readState(space: string): State | undefined {
  const file = statePath(space);
  if (!existsSync(file)) return undefined;
  const s = JSON.parse(readFileSync(file, "utf8")) as State;
  if (typeof s.cursor !== "number" || !Array.isArray(s.pending) || !Array.isArray(s.done)) throw new Error(`corrupt forwarder state ${file} — fix or delete it`);
  return s;
}

function writeState(space: string, s: State): void {
  const file = statePath(space);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(s));
  renameSync(`${file}.tmp`, file);
}

const fwdLog = (msg: string) => console.error(`[forward] ${msg}`);

export async function startStaleForwarder(space: string, server: string): Promise<() => Promise<void>> {
  const ledger = readLedger(space);
  let ledgerDirty = false;
  // Decisions read `last` from memory (every heartbeat); the FILE only needs a new id, a renamed one,
  // or `last` moved by a minute — otherwise a 2s heartbeat per agent would rewrite it constantly.
  const note = (id: string, name: string, ts: number) => {
    const before = ledger[id] ? { ...ledger[id] } : undefined;
    if (!observe(ledger, id, name, ts)) return;
    if (!before || before.name !== name || ledger[id].last - before.last >= 60_000 || ledger[id].first !== before.first) ledgerDirty = true;
  };

  const ep = new CotalEndpoint({
    space,
    servers: server,
    channels: [],
    registerPresence: false,
    consume: false,
    watchPresence: true,
    card: { name: "paw-forwarder", kind: "endpoint" },
  });
  ep.on("error", (e: Error) => fwdLog(`observer: ${e.message}`));
  /** Stand-ins seen on the roster (kept out of the ledger: a stand-in is not an incarnation of its agent). */
  const standIns = new Map<string, { name: string; last: number }>();
  // Fed by the `roster` event AND re-read before every decision: cotal refreshes a record on a heartbeat QUIETLY (no
  // `roster` event, endpoint-presence applyPresence), so the event alone left a live recipient's `last` at its last
  // status change — a DM to it held until some other peer changed status, up to PENDING_MS in a quiet space, and a
  // stand-in's DM decided just after a wake was forwarded on top of the sleep host's re-delivery (review of PR #171).
  const learnRoster = (roster: Presence[]) => {
    for (const p of roster) {
      if (!isStandIn(space, p.card.name, p.card.id)) note(p.card.id, p.card.name, p.ts);
      else if ((standIns.get(p.card.id)?.last ?? -1) < p.ts) standIns.set(p.card.id, { name: p.card.name, last: p.ts });
    }
  };
  ep.on("roster", learnRoster);
  await ep.start();
  await ep.waitForPresenceSnapshot(5000);
  learnRoster(ep.getRoster());
  // Seed from the DM backlog: every sender's (id, name) is authenticated by its subject.
  for (const m of await ep.dmHistory({ limit: 2000 })) note(m.from.id, m.from.name, m.ts);

  const nc = await connect({ servers: server });
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  const stream = dmStream(space);
  // Open mode creates the space's streams lazily on the first consuming endpoint; the mailbox may be
  // first on a fresh broker. Idempotent — the same call every agent makes.
  await createSpaceStreams(jsm, space);
  const last =(await jsm.streams.info(stream)).state.last_seq;
  const state: State = readState(space) ?? { cursor: last, pending: [], done: [] };
  if (state.cursor > last) {
    fwdLog(`cursor ${state.cursor} is past the DM stream's end (${last}) — the stream was reset; starting from its end`);
    state.cursor = last;
    state.pending = [];
  }
  writeState(space, state);

  const asleep = (name: string) => isAsleep(space, name) || readWakingRecord(space, name) !== undefined;
  const sleepReads = (name: string, recipient: string) => {
    const rec = readSleepRecord(space, name) ?? readWakingRecord(space, name);
    return !rec || recipient === rec.lastId || isStandIn(space, name, recipient);
  };
  const unread = new Set(state.unread ?? []);
  /** Why each held seq is held (the give-up line names it). */
  const heldFor = new Map<number, string>();
  /** Did the recipient SEAT take stream seq `seq` — its own DM durable's ack floor (cotal acks a DM once it is handed to
   *  the agent)? Read only for a seat on the roster (kind agent, a lifecycle on its record); undefined = nothing to read
   *  (not a seat, or its durable already deprovisioned with a stop). */
  const handedOver = async (recipient: string, seq: number, roster: Presence[]): Promise<boolean | undefined> => {
    const rec = roster.find((p) => p.card.id === recipient && p.card.kind === "agent" && typeof p.lifecycleUid === "string" && p.lifecycleUid);
    const key = rec ? parsePrincipalKey(recipient) : undefined;
    if (!rec || !key) return undefined;
    try {
      const ci = await jsm.consumers.info(stream, dmDurable(key.owner, key.actor, rec.lifecycleUid as string));
      return ci.ack_floor.stream_seq >= seq;
    } catch (e) {
      if (e instanceof JetStreamApiError && e.code === JetStreamApiCodes.ConsumerNotFound) return undefined;
      throw e;
    }
  };
  /** Held seqs whose hold was logged (a dead id's hold is said once, never on every tick). */
  const holdSaid = new Set<number>();
  /** Held seqs awaiting a beat → the recipient's last heartbeat `ts` when the hold began (decideForward `beatAtHold`). */
  const beatAtHold = new Map<number, number>();

  /** Decide one stored DM. Returns true when it is settled (forwarded or skipped), false to keep holding. */
  const handle = async (seq: number, subject: string, data: Record<string, unknown>): Promise<boolean> => {
    const snd = dmSender(subject);
    const rcp = subject.split(".");
    if (!snd || rcp.length !== 7) return true;
    const sender = `${snd.owner}.${snd.actor}`;
    const recipient = `${rcp[3]}.${rcp[4]}`;
    const from = data.from as { id?: unknown; name?: unknown } | undefined;
    if (!from || from.id !== sender || typeof data.id !== "string") return true; // forged/malformed — never relay
    if (typeof from.name === "string") note(sender, from.name, typeof data.ts === "number" ? data.ts : Date.now());
    const origId = data.id;
    const roster = ep.getRoster();
    learnRoster(roster);
    const taken = await handedOver(recipient, seq, roster);
    const d = decideForward({
      recipient,
      sender,
      ledger,
      live: livePeers(space, roster, Date.now()),
      rosterFresh: ep.presenceView().fresh,
      asleep,
      sleepReads,
      alreadyForwarded: state.done.includes(origId),
      sentAt: typeof data.ts === "number" ? data.ts : Date.now(),
      standIn: standIns.get(recipient),
      ...(beatAtHold.has(seq) ? { beatAtHold: beatAtHold.get(seq)! } : {}),
      ...(taken !== undefined ? { handedOver: taken } : {}),
      unreadWhileLive: unread.has(seq),
    });
    if (d.action === "hold" && d.awaitingHandOff && !unread.has(seq)) {
      unread.add(seq);
      state.unread = [...unread];
      writeState(space, state);
    }
    if (d.action === "hold" && d.awaitingBeat && !beatAtHold.has(seq) && ledger[recipient]) beatAtHold.set(seq, ledger[recipient].last);
    if (d.action !== "hold" || !d.awaitingBeat) beatAtHold.delete(seq);
    if (d.action === "hold") {
      heldFor.set(seq, d.reason);
      // Said once per seq, and only once it is about a dead id: a held DM to a live agent is settled by its next heartbeat.
      if (!d.awaitingBeat && !d.awaitingHandOff && !holdSaid.has(seq)) {
        holdSaid.add(seq);
        fwdLog(`seq ${seq} to ${recipient}: holding — ${d.reason} (up to ${PENDING_MS / 60_000}m)`);
      }
      return false;
    }
    holdSaid.delete(seq);
    if (d.action === "skip") {
      if (!QUIET_SKIPS.has(d.reason)) fwdLog(`seq ${seq} to ${recipient}: not forwarded — ${d.reason}`);
      return true;
    }
    const target = parsePrincipalKey(d.to);
    if (!target) throw new Error(`live instance of ${d.name} has no valid principal (${d.to})`);
    const msg = forwardEnvelope(data, origId, recipient, d.to);
    await js.publish(unicastSubject(space, target.owner, target.actor, snd.owner, snd.actor), JSON.stringify(msg), { msgID: msg.id as string });
    state.done = [...state.done, origId].slice(-DONE_CAP);
    writeState(space, state); // after the publish: a crash re-sends at worst, and the msgID dedups that
    fwdLog(`seq ${seq}: DM from ${String(from.name)} to ${d.name}'s old instance ${recipient} → re-sent to ${d.to}`);
    return true;
  };

  let stopped = false;
  const tail = async () => {
    let failures = 0;
    while (!stopped) {
      try {
        const c = await js.consumers.get(stream, {
          filter_subjects: [`${spacePrefix(space)}.inst.>`],
          deliver_policy: DeliverPolicy.StartSequence,
          opt_start_seq: state.cursor + 1,
        });
        const msgs = await c.consume();
        stopTail = () => msgs.stop();
        for await (const m of msgs) {
          let data: Record<string, unknown> | undefined;
          try {
            data = m.json();
          } catch {
            /* not a cotal envelope */
          }
          if (data && !(await handle(m.seq, m.subject, data))) state.pending.push({ seq: m.seq, since: Date.now() });
          state.cursor = m.seq;
          writeState(space, state);
          failures = 0;
        }
      } catch (e) {
        failures++;
        if (!stopped) fwdLog(`tail failed (${failures}× in a row), restarting from seq ${state.cursor + 1}: ${(e as Error).message}`);
      }
      if (!stopped) await new Promise((r) => setTimeout(r, Math.max(TICK_MS, backoffMs(failures))));
    }
  };
  let stopTail = () => {};
  void tail();

  /** A pending seq whose retry failed waits out its own backoff before the next one (in memory: a restart retries at once). */
  const retryBackoff = new Map<number, { failures: number; at: number }>();
  /** A held seq is fetched from the stream once; re-deciding it each tick is local until it is forwarded. */
  const fetched = new Map<number, { subject: string; data: Record<string, unknown> } | null>();
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      // The tail appends to `pending` while this awaits, so settle by seq rather than replacing the list.
      const settled = new Set<number>();
      for (const p of [...state.pending]) {
        if (Date.now() - p.since > PENDING_MS) {
          fwdLog(`seq ${p.seq}: gave up after ${PENDING_MS / 60_000}m — ${heldFor.get(p.seq) ?? "no live instance of its recipient's agent"}`);
          settled.add(p.seq);
          continue;
        }
        const backoff = retryBackoff.get(p.seq);
        if (backoff && Date.now() < backoff.at) continue;
        try {
          if (!fetched.has(p.seq)) {
            const sm = await jsm.streams.getMessage(stream, { seq: p.seq });
            fetched.set(p.seq, sm ? { subject: sm.subject, data: sm.json() } : null);
          }
          const m = fetched.get(p.seq);
          if (!m || (await handle(p.seq, m.subject, m.data))) settled.add(p.seq);
          retryBackoff.delete(p.seq);
        } catch (e) {
          const failures = (backoff?.failures ?? 0) + 1;
          const wait = backoffMs(failures);
          retryBackoff.set(p.seq, { failures, at: Date.now() + wait });
          fwdLog(`seq ${p.seq}: retry failed (${failures}× in a row), next in ${Math.round(wait / 1000)}s — ${(e as Error).message}`);
        }
      }
      if (settled.size) {
        for (const seq of settled) {
          retryBackoff.delete(seq);
          fetched.delete(seq);
          holdSaid.delete(seq);
          beatAtHold.delete(seq);
          unread.delete(seq);
          heldFor.delete(seq);
        }
        state.pending = state.pending.filter((p) => !settled.has(p.seq));
        state.unread = [...unread];
        writeState(space, state);
      }
      if (ledgerDirty) {
        ledgerDirty = false;
        writeLedger(space, pruneLedger(ledger, Date.now()));
      }
    } catch (e) {
      fwdLog(`tick failed: ${(e as Error).message}`);
    } finally {
      ticking = false;
    }
  };
  const timer = setInterval(() => void tick(), TICK_MS);
  await tick();
  fwdLog(`up for space "${space}" — DMs to a restarted agent's old id reach its live instance`);
  return async () => {
    stopped = true;
    clearInterval(timer);
    stopTail();
    await tick();
    await ep.stop().catch(() => {});
    await nc.close().catch(() => {});
  };
}
