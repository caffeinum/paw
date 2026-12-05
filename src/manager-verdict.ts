/**
 * Is the space's manager hung — or is the way to it down or slow? The one question a smart `paw restart`
 * asks before it may bounce a manager whose code did not change (src/manager-fingerprint.ts planRestart).
 *
 * WHY its own module (chaos round 2, every seed, 2026-12-05): the restart used to ask ONE `ps` and read any
 * failure as "the manager isn't answering". Two concurrent restarts asked during a broker outage, both said so,
 * then queued on the revive lock — the second bounced the fleet the first had just revived and left the space
 * with no manager for a minute. Under a 1.5s latency toxic the same `ps` (its resolve included) outlived its
 * own deadline and both restarts bounced a healthy manager. A miss proves a hang only on a link that works:
 *
 *   1. the broker first — a mesh that doesn't answer says nothing about the manager, so it is waited out
 *      (bounded); still down → {@link MeshUnreachableError}, nothing restarted;
 *   2. a link whose greeting is slow FOR ITS DISTANCE (connect-diag slowLinkMs: never under {@link SLOW_LINK_MS},
 *      else {@link LINK_RTT_FACTOR} of its own round trips) → `unknown`: through it a slow manager and a hung one
 *      look the same;
 *   3. then `ps` for the manager's readiness window. No responder at all = the manager is off the mesh (still
 *      redialling after an outage — paw's broker guard holds a redial up to 60s), so the window stretches to
 *      {@link MANAGER_REJOIN_MS}; a link that drops or slows mid-ask → `unknown`; only silence on a fast,
 *      steady link for the whole window is `silent` — the one verdict that bounces.
 *
 * The probe's timeouts are generous next to the link: a resolve + `ps` get 10s each (hangwatch's own probe budget),
 * more on a link whose round trip needs it ({@link judgeTimeouts}). One control handle serves the whole judgement and a
 * miss is retried on a backoff ({@link PROBE_RETRY_MS} doubling to {@link PROBE_RETRY_MAX_MS}): a fresh handle (connect +
 * describe) plus a raw link check every 500ms was ~300 connections in an 80s rejoin window, right after a broker outage.
 */
import { checkLink, LINK_RTT_FACTOR, SLOW_LINK_MS, slowLinkMs, type LinkCheck } from "./connect-diag.ts";
import { ManagerControl } from "./control.ts";
import { MeshUnreachableError } from "./lifecycle.ts";
import { reasonOf, reasonWord, secsText } from "./ux.ts";

export type ManagerVerdict =
  | { kind: "answered" }
  /** The broker answered fast and steadily; the manager did not, for its whole window. */
  | { kind: "silent"; why: string }
  /** The link was slow or dropped, or the probe was refused: no verdict on the manager either way. */
  | { kind: "unknown"; why: string };

export { LINK_RTT_FACTOR, SLOW_LINK_MS, slowLinkMs, type LinkCheck };
/** The manager's readiness window on a working link — ensure()'s own (MANAGER_READY_MS). */
export const MANAGER_JUDGE_MS = 20_000;
/** The window when the manager has no responder on the mesh: the broker guard's longest redial wait + the readiness window. */
export const MANAGER_REJOIN_MS = 80_000;
/** The resolve and the `ps` of one probe (src/hangwatch.ts PROBE_RESOLVE_MS / PROBE_PS_MS). */
export const JUDGE_RESOLVE_MS = 10_000;
export const JUDGE_PS_MS = 10_000;
const LINK_RETRY_MS = 1_000;
/** The first retry after a miss, doubling per miss up to {@link PROBE_RETRY_MAX_MS}. */
export const PROBE_RETRY_MS = 500;
export const PROBE_RETRY_MAX_MS = 5_000;

/** A judgement's probe timeouts for a link whose round trip is `rttMs`: a narrowed resolve is ~10 round trips, a `ps`
 *  one — 10s each covers any link under ~1s, a slower one gets room for its own. Pure. */
export function judgeTimeouts(rttMs: number): { resolveMs: number; psMs: number } {
  return { resolveMs: Math.max(JUDGE_RESOLVE_MS, 15 * rttMs), psMs: Math.max(JUDGE_PS_MS, 5 * rttMs) };
}

export interface JudgeDeps {
  link(server: string): Promise<LinkCheck>;
  ps(space: string, server: string, t: { resolveMs: number; psMs: number }): Promise<{ ok: boolean; error?: string; code?: string; unanswered?: { command: string | undefined } }>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Called once the verdict is in (the real deps close their one control handle). */
  close?(): Promise<void>;
}

export interface JudgeOpts {
  /** How long a down mesh is waited for before the restart gives up with nothing restarted. */
  meshWaitMs: number;
  readyMs?: number;
  rejoinMs?: number;
  say: (line: string) => void;
}

/** Words about the way to the broker: a `ps` that failed with one of these says nothing about the manager. */
const TRANSPORT = new Set(["connection refused", "no route", "dns failed", "hung up", "reconnecting"]);

/** A failed `ps` reply ({@link JudgeDeps.ps}) as a miss. Only cotal's EP_UNANSWERED marker is evidence of silence
 *  (control.ts `ManagerReply.unanswered`): no valid reply reached paw.
 *   - `absent`: the manager isn't serving its endpoint at all — no responder on its rails (`unavailable`), or no answer
 *     to the DESCRIBE. A manager still redialling after a broker restart answers neither (round 2's 840s burst: judged
 *     "silent" after 21s, the manager answered the despawn seconds later);
 *   - `silent`: the manager resolved, and the `ps` ITSELF went unanswered to its deadline — the one miss that may bounce;
 *   - `transport` / `refused`: the link dropped, or the broker refused paw's credentials;
 *   - `unknown`: everything else — a reply the manager sent (`{ok:false}`), a contract or digest mismatch, `not-found`,
 *     a local resolve error, a failure with no reason. `unavailable`/`deadline-exceeded` WITHOUT the marker are raised
 *     where something did answer too, so they are no verdict either. Reading them as silence bounced a manager that
 *     was answering (review of PR #171, P0 gap 2). Pure. */
export function classifyPsMiss(r: { ok?: boolean; error?: string; code?: string; unanswered?: { command: string | undefined } }): { kind: "absent" | "silent" | "transport" | "refused" | "unknown"; why: string } {
  const text = (r.error ?? "").trim();
  if (r.unanswered) {
    if (r.unanswered.command === "describe") return { kind: "absent", why: "no answer to the describe" };
    if (r.code === "unavailable") return { kind: "absent", why: "no responder on the manager's rails" };
    if (r.code === "deadline-exceeded") return { kind: "silent", why: `${r.unanswered.command ?? "the request"} went unanswered to its deadline` };
    return { kind: "unknown", why: `an unanswered ${r.unanswered.command ?? "request"} with code ${r.code ?? "none"} — not a timeout` };
  }
  if (!text) return { kind: "unknown", why: "the probe failed and gave no reason" };
  const word = reasonWord(text);
  if (word === "rejected credentials") return { kind: "refused", why: word };
  if (word && TRANSPORT.has(word)) return { kind: "transport", why: word };
  return { kind: "unknown", why: `${word ?? reasonOf(text.replace(/^paw: /, ""))}${r.code ? ` (${r.code})` : ""} — an error, not silence` };
}

const slow = (ms: number): ManagerVerdict => ({
  kind: "unknown",
  why: `the link to the broker is slow (its greeting took ${ms}ms) — through it a slow manager and a hung one look the same`,
});

/** The verdict, under `o`'s bounds. Throws {@link MeshUnreachableError} when the mesh stays down past `meshWaitMs`. */
export async function judgeManager(space: string, server: string, o: JudgeOpts, d: JudgeDeps = realJudgeDeps()): Promise<ManagerVerdict> {
  try {
    return await judge(space, server, o, d);
  } finally {
    await d.close?.();
  }
}

async function judge(space: string, server: string, o: JudgeOpts, d: JudgeDeps): Promise<ManagerVerdict> {
  let link = await d.link(server);
  const waited = !link.ok;
  if (!link.ok) {
    const until = d.now() + o.meshWaitMs;
    o.say(`paw: the mesh of space ${space} (${server}) isn't answering (${link.why}) — waiting up to ${secsText(o.meshWaitMs)} for it before judging its manager…`);
    while (!link.ok && d.now() < until) {
      await d.sleep(Math.max(0, Math.min(LINK_RETRY_MS, until - d.now())));
      link = await d.link(server);
    }
    if (!link.ok)
      throw new MeshUnreachableError(
        `paw: mesh unreachable — space ${space} (${server}) did not answer within ${secsText(o.meshWaitMs)} (${link.why}); nothing was restarted — the manager and every agent were left as they were`,
        { reason: link.why },
      );
  }
  let slowest = link.ms;
  let slowAt = slowLinkMs(link);
  const rttMs = link.rttMs;
  const start = d.now();
  // A mesh that was down took the manager's connection with it: it redials on the broker guard's backoff (up to 60s
  // after a long outage), so it gets the rejoin window from the start.
  let windowMs = waited ? Math.max(o.readyMs ?? MANAGER_JUDGE_MS, o.rejoinMs ?? MANAGER_REJOIN_MS) : (o.readyMs ?? MANAGER_JUDGE_MS);
  let tries = 0;
  let last = "";
  for (;;) {
    if (slowest >= slowAt) return slow(slowest);
    const r = await d.ps(space, server, judgeTimeouts(rttMs));
    tries++;
    if (r.ok) return { kind: "answered" };
    const miss = classifyPsMiss(r);
    if (miss.kind === "refused") return { kind: "unknown", why: `the manager's rail refused paw's probe (${miss.why})` };
    if (miss.kind === "unknown") return { kind: "unknown", why: `paw's probe of the manager failed without going unanswered: ${miss.why}` };
    const again = await d.link(server);
    if (!again.ok) return { kind: "unknown", why: `the mesh dropped while paw asked the manager (${again.why})` };
    slowest = Math.max(slowest, again.ms);
    slowAt = Math.min(slowAt, slowLinkMs(again));
    if (miss.kind === "transport") return { kind: "unknown", why: `the link dropped mid-ask (${miss.why})` };
    if (miss.kind === "absent") windowMs = Math.max(windowMs, o.rejoinMs ?? MANAGER_REJOIN_MS);
    last = miss.why;
    if (d.now() - start >= windowMs) break;
    await d.sleep(Math.min(PROBE_RETRY_MAX_MS, PROBE_RETRY_MS * 2 ** (tries - 1), Math.max(0, windowMs - (d.now() - start))));
  }
  if (slowest >= slowAt) return slow(slowest);
  return { kind: "silent", why: `no answer in ${secsText(d.now() - start)} over a link that greets in ${slowest}ms (${tries} ${tries === 1 ? "try" : "tries"}; last: ${last})` };
}

/** The real deps: the raw link check, and ONE control handle for the judgement's every `ps` — a handle whose rail
 *  failed (`stale`) is closed and the next try opens a fresh one; {@link judgeManager} closes the last. */
export function realJudgeDeps(): JudgeDeps {
  let ctl: ManagerControl | undefined;
  const drop = async () => {
    const c = ctl;
    ctl = undefined;
    await c?.close();
  };
  return {
    link: checkLink,
    async ps(space, server, t) {
      ctl ??= new ManagerControl(space, server, t.resolveMs, ["ps"]);
      const r = await ctl.ps(t.psMs, t.resolveMs);
      if (!r.ok && ctl.stale) await drop();
      return r;
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    close: drop,
  };
}
