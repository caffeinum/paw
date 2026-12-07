/**
 * `paw dm` to a KNOWN agent that is briefly off the mesh: wait for it instead of refusing it.
 *
 * WHY: the team2027 broker (one node on Fly) redeploys on every push to paw main — a 10–60s gap in
 * which the connection is down and then presence (memory-backed, republished by each endpoint's 2s
 * heartbeat) is briefly empty. `paw dm evals …` from a cron, an agent or the office bridge then failed
 * at once with `no agent "evals" present or known` against an agent that was fine and reconnecting.
 *
 * Known = registered in this paw home (that path wakes it, unchanged — src/addressing.ts
 * ensureAgentSpawned), on the roster in any status, or in the peer ledger (spaces/<s>/peers.json, the
 * mailbox's record of every id it has seen) within {@link KNOWN_PEER_MAX_AGE_MS}. Such a name gets a
 * bounded wait (connect + presence share one budget); a name never seen anywhere still fails at once.
 *
 * Leaf module (pure + node env parsing) so check:dm tests the decision without a mesh.
 */
import { backoffMs, type LinkSeen } from "./broker-guard.ts";
import { SLOW_LINK_MS } from "./connect-diag.ts";
import type { Ledger } from "./peer-ledger.ts";
import { presenceIsLive, reasonOf } from "./ux.ts";

/** Default budget for the connect + presence wait. Covers a broker redeploy's usual gap. */
export const DM_WAIT_MS = 20_000;
/** A ledger sighting older than this no longer makes a name "known" — that agent is gone, not reconnecting. */
export const KNOWN_PEER_MAX_AGE_MS = 7 * 24 * 3600_000;

/** The budget: `--wait-for <s>` > `PAW_DM_WAIT` (seconds) > {@link DM_WAIT_MS}. 0 = no wait. Garbage fails loud. */
export function dmWaitMs(flag: string | undefined, env: string | undefined = process.env.PAW_DM_WAIT): number {
  const [raw, from] = flag !== undefined ? [flag, "--wait-for"] : env !== undefined && env.trim() !== "" ? [env, "PAW_DM_WAIT"] : [undefined, ""];
  if (raw === undefined) return DM_WAIT_MS;
  const s = Number(raw.trim());
  if (!raw.trim() || !Number.isFinite(s) || s < 0) throw new Error(`paw: ${from} must be a number of seconds ≥ 0 (got "${raw}")`);
  return Math.round(s * 1000);
}

/** When `paw dm`'s wait started: bin/paw.ts starts it before the mesh gate, so the gate's wait and
 *  sendAsYou's share ONE budget. Unset (in-process callers: web, cron, office) = the send's own start. */
let clockStart: number | undefined;
export function startDmClock(now = Date.now()): void {
  clockStart ??= now;
}
export function dmDeadline(budgetMs: number, now = Date.now()): number {
  return (clockStart ?? now) + budgetMs;
}

/**
 * Run `fn`; while it throws a `retryable` error and the deadline hasn't passed, say `onWait` once and
 * retry after `stepMs`, else after a jittered exponential backoff (src/broker-guard.ts backoffMs). Past the
 * deadline → `expired(lastError)`. A non-retryable error throws as is.
 */
export async function retryUntil<T>(
  fn: () => Promise<T>,
  o: { deadline: number; retryable: (e: Error) => boolean; onWait: () => void; expired: (e: Error) => Error; stepMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void> },
): Promise<T> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let said = false;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (!o.retryable(err)) throw err;
      const rest = o.deadline - now();
      if (rest <= 0) throw o.expired(err);
      if (!said) o.onWait();
      said = true;
      await sleep(Math.min(o.stepMs ?? backoffMs(attempt), rest));
    }
  }
}

/** Did the ledger see an id under this name (case-insensitive) within the window? Pure. */
export function seenInLedger(ledger: Ledger, name: string, now: number, maxAgeMs = KNOWN_PEER_MAX_AGE_MS): boolean {
  const want = name.toLowerCase();
  return Object.values(ledger).some((e) => e.name.toLowerCase() === want && now - e.last <= maxAgeMs);
}

export type AbsentVerdict = "send" | "wake" | "wait" | "unknown";

/**
 * What `paw dm <name>` does with a bare agent name, once the roster is readable. Pure.
 *  - present on the roster → send;
 *  - registered here → wake (ensureAgentSpawned — today's semantics, untouched);
 *  - on the roster offline / seen by the ledger → wait for it to come back;
 *  - none of these → unknown, fail now.
 */
export function absentVerdict(o: { present: boolean; registered: boolean; onRoster: boolean; inLedger: boolean }): AbsentVerdict {
  if (o.present) return "send";
  if (o.registered) return "wake";
  if (o.onRoster || o.inLedger) return "wait";
  return "unknown";
}

/** cotal's presence heartbeat is 2s (endpoint-options `heartbeatMs`): a record that reads live but whose last beat is
 *  older than one beat plus slack is OVERDUE — a live seat would have written again by now. */
export const BEAT_OVERDUE_MS = 2_250;
/** How long an overdue record gets to beat again or be aged out: cotal marks a silent peer offline one presence TTL
 *  (6s) after its last beat, on its next sweep. */
export const BEAT_SETTLE_MS = 8_000;

/** One look at a record that was overdue at `ts0`: it beat since (`alive`), it is offline or gone from the roster
 *  (`gone` — a seat SIGKILLed a moment ago reads `idle` until cotal ages it out), or neither yet. Pure. */
export function beatVerdict(rec: { status: string; ts: number } | undefined, ts0: number): "alive" | "gone" | "pending" {
  if (!rec || !presenceIsLive(rec.status)) return "gone";
  return rec.ts > ts0 ? "alive" : "pending";
}

export const unknownAgentMessage = (name: string): string => `paw: no agent "${name}" present or known (\`paw ps\` for live names)`;

export const waitingLine = (name: string): string => `waiting for ${name} to come back on the mesh…`;
export const waitingForMeshLine = (space: string, server: string): string => `waiting for the mesh of space ${space} (${server}) to come back…`;

const secs = (ms: number): string => `${Math.round(ms / 1000)}s`;

/** The reason word for the last error a wait saw — never its raw text (src/ux.ts). paw's own
 *  MeshUnreachableError carries its word, or none when the probe only learned that nothing answered;
 *  a library error is reduced by {@link reasonOf}. Pure. */
export function lastReason(e: Error): string | undefined {
  if (e.name === "MeshUnreachableError") return (e as { reason?: string }).reason;
  return reasonOf(e.message);
}

/** The budget ran out. Names WHICH half failed: the mesh itself (and its space), or the agent on a reachable
 *  mesh. Pure. */
export function waitExpiredMessage(o: { name?: string; space: string; server: string; budgetMs: number; meshUp: boolean; lastError?: Error }): string {
  const why = o.lastError ? lastReason(o.lastError) : undefined;
  if (!o.meshUp)
    return (
      `paw: mesh unreachable — space ${o.space} (${o.server}) did not come back within ${secs(o.budgetMs)}${why ? ` (${why})` : ""}; ` +
      `${o.name ? `nothing was sent to "${o.name}"` : "nothing was sent"} (PAW_DM_WAIT / --wait-for <s> to wait longer)`
    );
  return (
    `paw: "${o.name}" stayed offline — the mesh is up but it did not come back within ${secs(o.budgetMs)}; nothing was sent ` +
    `(it is known from an earlier sighting, not registered here, so paw can't wake it — \`paw ps\` for live names, PAW_DM_WAIT / --wait-for <s> to wait longer)`
  );
}

/** A timed-out dial that had fewer than this many of its link's own measured dials says nothing about the broker. */
export const SLOW_DIAL_FACTOR = 2;

/**
 * A mesh step that failed as `paw dm`'s budget ran out, judged by the link THIS process measured (src/broker-guard.ts
 * linkSeen: the slowest dial it completed, the time the last timed-out dial had) — never by a timeout alone. Slow, not
 * unreachable, when:
 *  - the broker answered a dial here that took at least {@link SLOW_LINK_MS} (a link that greets fast and then goes
 *    quiet is trouble, not slowness);
 *  - the failure is a timeout ("no answer"; no error = a read that didn't finish) — a refused, reset or unresolvable
 *    broker is unreachable whatever was measured;
 *  - the last dial that timed out had less than {@link SLOW_DIAL_FACTOR} of that measured dial: it was cut shorter than
 *    the link needs (past the deadline a dial gets src/broker-guard.ts DEADLINE_DIAL_FLOOR_MS).
 * Through a 1s link (scripts/measure-dm-link.ts) a dm that needed ensure() spent its 25s on the roster read and
 * ensure(), its send's connect got the 2s floor against a ~2s dial, timed out, and the dm said "mesh unreachable" of a
 * broker that had answered every dial of the run. Pure.
 */
export function slowLinkOf(lastError: Error | undefined, seen: LinkSeen | undefined): { dialMs: number } | undefined {
  const dialMs = seen?.dialMs;
  if (dialMs === undefined || dialMs < SLOW_LINK_MS) return undefined;
  if (lastError !== undefined && lastReason(lastError) !== "no answer") return undefined;
  if (seen?.timedOutGivenMs !== undefined && seen.timedOutGivenMs >= SLOW_DIAL_FACTOR * dialMs) return undefined;
  return { dialMs };
}

/** The budget ran out on a link {@link slowLinkOf} found slow: what paw measured, and that nothing was sent — never
 *  "unreachable" of a broker that answered. Pure. */
export function slowLinkMessage(o: { name?: string; space: string; server: string; budgetMs: number; dialMs: number }): string {
  return (
    `paw: space ${o.space}'s broker (${o.server}) answers, but slowly — a connect took ${(o.dialMs / 1000).toFixed(1)}s here; the ${secs(o.budgetMs)} ` +
    `budget ran out before the dm could finish; ${o.name ? `nothing was sent to "${o.name}"` : "nothing was sent"} (PAW_DM_WAIT / --wait-for <s> to wait longer)`
  );
}

/** A mesh the dm couldn't finish with in its budget: {@link slowLinkMessage} when the link this process measured is
 *  slow ({@link slowLinkOf}), else "mesh unreachable" ({@link waitExpiredMessage}). Pure. */
export function meshExpiredMessage(o: { name?: string; space: string; server: string; budgetMs: number; lastError?: Error; seen: LinkSeen | undefined }): string {
  const slow = slowLinkOf(o.lastError, o.seen);
  return slow ? slowLinkMessage({ ...o, dialMs: slow.dialMs }) : waitExpiredMessage({ ...o, meshUp: false });
}

/** ensure()'s own wait ran out at `paw dm`'s deadline (lifecycle.ts DeadlineError, naming what it waited on):
 *  that is the whole dm's answer — nothing was published. Pure. */
export const deadlineSpentMessage = (e: Error): string => `${e.message}; nothing was sent (PAW_DM_WAIT / --wait-for <s> to wait longer)`;

/**
 * The publish never got an ack: after the budget (`budgetMs`) or, for a budgetless send, after `tries` tries. Says
 * only what paw knows. When an attempt may have been stored (src/mesh-publish.ts mayHaveLanded — an ack lost on a
 * dropping link), the DM is NOT CONFIRMED and may still arrive; a re-run would be a NEW message, so it says to look
 * for a reply first. When no attempt can have been stored, nothing was sent. Pure.
 */
export function unconfirmedMessage(o: { target: string; space: string; server: string; budgetMs?: number; tries: number; lastError: Error; landed: boolean }): string {
  const within = o.budgetMs !== undefined ? `within ${secs(o.budgetMs)}` : `in ${o.tries} tries`;
  const why = lastReason(o.lastError);
  const mesh = `space ${o.space}'s mesh (${o.server})`;
  if (o.landed)
    return (
      `paw: the DM to "${o.target}" is not confirmed — ${mesh} did not acknowledge it ${within}${why ? ` (${why})` : ""}. ` +
      `It may still arrive: check \`paw inbox\` for a reply before sending it again (a re-send is a new message)`
    );
  return `paw: nothing was sent to "${o.target}" — ${mesh} did not take the DM ${within}${why ? ` (${why})` : ""}`;
}
