/**
 * paw chat's outgoing messages: sent in order, retried through a flaky link, never silently dropped.
 *
 * A send on a slow remote broker failed with nats.js `TimeoutError` (`! timeout`) and the operator could
 * not tell whether the message went (team2027, 2026-10-27). Now a send whose failure is transient (a
 * timeout, a reconnect, a DNS/dial error — `classifyEndpointError`) is KEPT and re-published with
 * backoff, with the SAME message id (src/mesh-publish.ts), so a copy that did land is deduped by the
 * broker and a retry can never deliver twice. It gives up after {@link GIVE_UP_MS} — inside the
 * stream's 2-minute duplicate window, so even the last retry is still deduped — or at once on a
 * non-transient error (auth, permissions, anything unrecognised), and then says so ONCE; `/retry`
 * re-queues what failed, same ids.
 *
 * One FIFO: only the head is in flight, so a line typed while an earlier one is still retrying lands
 * after it. Pure apart from the injected publish and timers — check:chat drives it with a fake clock.
 */
import { spreadMs } from "./broker-guard.ts";
import { classifyEndpointError } from "./conn-state.ts";

/** Stop retrying a transient failure this long after the first attempt (< the 2m dedup window). */
export const GIVE_UP_MS = 90_000;
/** Waits between attempts, each spread with jitter above itself (src/broker-guard.ts spreadMs); the last repeats. */
export const BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000];

/** Why an in-flight attempt was abandoned by {@link Outbox.kick} (transient by construction). */
const RECONNECTED = "reconnected";

export type OutState = "queued" | "sending" | "retrying" | "sent" | "failed";

export interface OutItem<M> {
  seq: number;
  /** Who it is for, as the transcript names it (`kit`, `#general`). */
  label: string;
  msg: M;
  /** First attempt of the CURRENT run (a `/retry` starts a new run, same message). */
  firstAt: number;
  /** When the message was first submitted — for the dedup-window warning on `/retry`. */
  createdAt: number;
  attempts: number;
  state: OutState;
  lastError?: string;
  /** Ran into at least one transient failure in this run (the transcript showed `◌ sending…`). */
  retried: boolean;
  /** The broker reported the msgID as already stored — an earlier attempt had landed. */
  duplicate?: boolean;
  /** At least one attempt reached a publish (a copy MAY have landed) — a refusal before the publish
   *  (src/mesh-publish.ts NotPublishedError) cannot have, so no dedup warning applies to it. */
  published?: boolean;
}

export type OutEvent<M> =
  /** First transient failure of a run: the message is pending, a retry is scheduled. */
  | { kind: "pending"; item: OutItem<M>; error: string }
  | { kind: "sent"; item: OutItem<M> }
  /** Given up: `transient` false = refused outright; true = the bound passed. */
  | { kind: "failed"; item: OutItem<M>; error: string; transient: boolean };

export interface OutboxOpts<M> {
  publish: (msg: M) => Promise<{ duplicate?: boolean } | void>;
  onEvent: (e: OutEvent<M>) => void;
  now?: () => number;
  /** Run `fn` after `ms`; returns a cancel. Defaults to an unref'd setTimeout. */
  schedule?: (fn: () => void, ms: number) => () => void;
  giveUpMs?: number;
  backoffMs?: number[];
  /** The jitter source; tests pin it (`() => 0` = each wait exactly its rung). */
  random?: () => number;
}

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

export class Outbox<M> {
  private readonly q: OutItem<M>[] = [];
  private readonly failedItems: OutItem<M>[] = [];
  private seq = 0;
  private busy = false;
  private cancelWait: (() => void) | undefined;
  /** Set while an attempt is in flight: give up waiting on it (the socket it rode was replaced). */
  private abandon: (() => void) | undefined;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  private readonly giveUpMs: number;
  private readonly backoff: number[];
  private readonly random: () => number;
  private readonly waiters = new Map<number, (it: OutItem<M>) => void>();
  private readonly o: OutboxOpts<M>;
  /** Set by {@link close}: nothing more is attempted. */
  private closed = false;
  /** The attempt in flight, settled when its publish resolves, fails or is abandoned. */
  private attempt: Promise<void> | undefined;

  constructor(o: OutboxOpts<M>) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.schedule = o.schedule ?? defaultSchedule;
    this.giveUpMs = o.giveUpMs ?? GIVE_UP_MS;
    this.backoff = o.backoffMs ?? BACKOFF_MS;
    this.random = o.random ?? Math.random;
  }

  /** Queue a message; resolves with the item once it is sent or has failed for good. */
  submit(label: string, msg: M): Promise<OutItem<M>> {
    const at = this.now();
    const item: OutItem<M> = { seq: ++this.seq, label, msg, firstAt: at, createdAt: at, attempts: 0, state: "queued", retried: false };
    return this.enqueue(item);
  }

  /** Re-queue every failed message (oldest first), same ids. Returns what was re-queued. */
  retry(): OutItem<M>[] {
    const again = this.failedItems.splice(0);
    for (const it of again) {
      it.state = "queued";
      it.attempts = 0;
      it.retried = false;
      it.lastError = undefined;
      void this.enqueue(it);
    }
    return again;
  }

  /**
   * The connection came back: stop waiting out the backoff and try the head now. An attempt still in
   * flight rode the OLD socket — its ack can never come — so it is abandoned and the head re-sent at
   * once (same id: if that copy did land, the broker dedups it; its late result is ignored).
   */
  kick(): void {
    if (this.abandon) return this.abandon();
    if (!this.cancelWait) return;
    this.cancelWait();
    this.cancelWait = undefined;
    void this.pump();
  }

  /**
   * Re-address queued messages in place, so their order holds. `fn` returns the replacement, or undefined to keep a
   * message. The replacement must keep the message's id: an earlier attempt that did land is then the broker's
   * duplicate (one stream, one msgID window), never a second copy. The head in flight is left alone (its attempt may
   * be landing as this runs). Returns how many changed.
   */
  retarget(fn: (msg: M) => M | undefined): number {
    let n = 0;
    this.q.forEach((it, i) => {
      if (i === 0 && this.busy) return;
      const next = fn(it.msg);
      if (next === undefined) return;
      it.msg = next;
      n++;
    });
    return n;
  }

  /**
   * Stop sending, for good: no backoff wait fires and no new attempt starts, so what {@link pending} lists afterwards is
   * exactly what never goes. The attempt already in flight can't be called back: this waits up to `ms` for it to settle
   * and returns its item when it is still in flight then (it may yet land). A chat that listed its unsent lines and then
   * kept pumping sent 27 of them while it quit, after the reconnect (chaos 1010885373 round 3, B3 `4-unsent-arrived`).
   */
  async close(ms: number): Promise<OutItem<M> | undefined> {
    this.closed = true;
    this.cancelWait?.();
    this.cancelWait = undefined;
    if (this.busy && this.attempt) {
      let cancel: (() => void) | undefined;
      await Promise.race([this.attempt, new Promise<void>((res) => (cancel = this.schedule(res, ms)))]);
      cancel?.();
    }
    return this.busy ? this.q[0] : undefined;
  }

  /** Not yet sent and not failed (in flight, retrying, or queued behind one). */
  pending(): OutItem<M>[] {
    return [...this.q];
  }

  failed(): OutItem<M>[] {
    return [...this.failedItems];
  }

  private enqueue(item: OutItem<M>): Promise<OutItem<M>> {
    const done = new Promise<OutItem<M>>((res) => this.waiters.set(item.seq, res));
    this.q.push(item);
    void this.pump();
    return done;
  }

  private settle(item: OutItem<M>): void {
    this.q.shift();
    this.waiters.get(item.seq)?.(item);
    this.waiters.delete(item.seq);
  }

  private async pump(): Promise<void> {
    if (this.busy || this.cancelWait || this.closed) return;
    const item = this.q[0];
    if (!item) return;
    this.busy = true;
    if (item.state === "queued") {
      // A run's clock starts when it reaches the head — a line queued behind a retrying one gets its
      // own full window, not the leftovers of the one ahead.
      item.firstAt = this.now();
      item.state = "sending";
    }
    item.attempts++;
    let error: Error | undefined;
    let ack: { duplicate?: boolean } | void = undefined;
    let abandoned = false;
    const gaveUpWaiting = new Promise<void>((res) => (this.abandon = () => ((abandoned = true), res())));
    let attempted!: () => void;
    this.attempt = new Promise<void>((res) => (attempted = res));
    try {
      ack = await Promise.race([this.o.publish(item.msg), gaveUpWaiting]);
    } catch (e) {
      error = e instanceof Error ? e : new Error(String(e));
    }
    this.abandon = undefined;
    this.busy = false;
    this.attempt = undefined;
    attempted();
    if (abandoned) {
      // Not a failure of the message: the link was replaced under it. Resend now, no backoff.
      item.lastError = RECONNECTED;
      if (this.now() - item.firstAt < this.giveUpMs) return void this.pump();
      error = new Error(RECONNECTED);
    }
    if (!error) {
      item.state = "sent";
      item.published = true;
      if (ack && ack.duplicate) item.duplicate = true;
      this.settle(item);
      this.o.onEvent({ kind: "sent", item });
      return void this.pump();
    }
    const text = error.message || String(error);
    item.lastError = text;
    if (error.name !== "NotPublishedError") item.published = true;
    const transient = classifyEndpointError(error) === "transient";
    const elapsed = this.now() - item.firstAt;
    if (!transient || elapsed >= this.giveUpMs) {
      item.state = "failed";
      this.settle(item);
      this.failedItems.push(item);
      this.o.onEvent({ kind: "failed", item, error: text, transient });
      return void this.pump();
    }
    if (!item.retried) {
      item.retried = true;
      this.o.onEvent({ kind: "pending", item, error: text });
    }
    item.state = "retrying";
    if (this.closed) return;
    const rung = this.backoff[Math.min(item.attempts - 1, this.backoff.length - 1)];
    const wait = Math.min(spreadMs(rung, this.random), Math.max(0, this.giveUpMs - elapsed));
    this.cancelWait = this.schedule(() => {
      this.cancelWait = undefined;
      void this.pump();
    }, wait);
  }
}
