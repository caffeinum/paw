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
 *   2. a link whose greeting takes {@link SLOW_LINK_MS} or more → `unknown`: through it a slow manager and a
 *      hung one look the same;
 *   3. then `ps` for the manager's readiness window. No responder at all = the manager is off the mesh (still
 *      redialling after an outage — paw's broker guard holds a redial up to 60s), so the window stretches to
 *      {@link MANAGER_REJOIN_MS}; a link that drops or slows mid-ask → `unknown`; only silence on a fast,
 *      steady link for the whole window is `silent` — the one verdict that bounces.
 *
 * The probe's timeouts are generous next to the link: it only runs on a link under {@link SLOW_LINK_MS}, and a
 * resolve + `ps` get 10s each (hangwatch's own probe budget).
 */
import { connectVerdict, diagnoseConnect } from "./connect-diag.ts";
import { ManagerControl } from "./control.ts";
import { MeshUnreachableError } from "./lifecycle.ts";
import { reasonOf, reasonWord, secsText } from "./ux.ts";

export type ManagerVerdict =
  | { kind: "answered" }
  /** The broker answered fast and steadily; the manager did not, for its whole window. */
  | { kind: "silent"; why: string }
  /** The link was slow or dropped, or the probe was refused: no verdict on the manager either way. */
  | { kind: "unknown"; why: string };

/** One greeting from the broker: how long it took, or why there was none (a fixed reason word). */
export type LinkCheck = { ok: true; ms: number } | { ok: false; why: string };

/** A greeting slower than this makes the link too slow to judge a manager through. A local broker greets in ms. */
export const SLOW_LINK_MS = 500;
/** Each step of the broker check (TCP, INFO, TLS): a link slower than this reads as down, and is waited out. */
export const LINK_STEP_MS = 5_000;
/** The manager's readiness window on a working link — ensure()'s own (MANAGER_READY_MS). */
export const MANAGER_JUDGE_MS = 20_000;
/** The window when the manager has no responder on the mesh: the broker guard's longest redial wait + the readiness window. */
export const MANAGER_REJOIN_MS = 80_000;
/** The resolve and the `ps` of one probe (src/hangwatch.ts PROBE_RESOLVE_MS / PROBE_PS_MS). */
export const JUDGE_RESOLVE_MS = 10_000;
export const JUDGE_PS_MS = 10_000;
const LINK_RETRY_MS = 1_000;
const PROBE_RETRY_MS = 500;

export interface JudgeDeps {
  link(server: string): Promise<LinkCheck>;
  ps(space: string, server: string): Promise<{ ok: boolean; error?: string; code?: string }>;
  now(): number;
  sleep(ms: number): Promise<void>;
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

/** A failed `ps` reply as a miss. `absent` = no responder on the manager's rails (cotal's no-responders
 *  `unavailable`): the manager isn't on the mesh right now. Pure. */
export function classifyPsMiss(r: { error?: string; code?: string }): { kind: "absent" | "silent" | "transport" | "refused"; why: string } {
  const text = (r.error ?? "").trim();
  if (!text) return { kind: "silent", why: "a refusal with no reason" };
  if (r.code === "unavailable" && /no manager answered/i.test(text)) return { kind: "absent", why: "no responder on the manager's rails" };
  const word = reasonWord(text);
  if (word === "rejected credentials") return { kind: "refused", why: word };
  if (word && TRANSPORT.has(word)) return { kind: "transport", why: word };
  return { kind: "silent", why: word ?? reasonOf(text.replace(/^paw: /, "")) };
}

const slow = (ms: number): ManagerVerdict => ({
  kind: "unknown",
  why: `the link to the broker is slow (its greeting took ${ms}ms) — through it a slow manager and a hung one look the same`,
});

/** The verdict, under `o`'s bounds. Throws {@link MeshUnreachableError} when the mesh stays down past `meshWaitMs`. */
export async function judgeManager(space: string, server: string, o: JudgeOpts, d: JudgeDeps = realJudgeDeps): Promise<ManagerVerdict> {
  let link = await d.link(server);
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
  const start = d.now();
  let windowMs = o.readyMs ?? MANAGER_JUDGE_MS;
  let tries = 0;
  let last = "";
  for (;;) {
    if (slowest >= SLOW_LINK_MS) return slow(slowest);
    const r = await d.ps(space, server);
    tries++;
    if (r.ok) return { kind: "answered" };
    const miss = classifyPsMiss(r);
    if (miss.kind === "refused") return { kind: "unknown", why: `the manager's rail refused paw's probe (${miss.why})` };
    const again = await d.link(server);
    if (!again.ok) return { kind: "unknown", why: `the mesh dropped while paw asked the manager (${again.why})` };
    slowest = Math.max(slowest, again.ms);
    if (miss.kind === "transport") return { kind: "unknown", why: `the link dropped mid-ask (${miss.why})` };
    if (miss.kind === "absent") windowMs = Math.max(windowMs, o.rejoinMs ?? MANAGER_REJOIN_MS);
    last = miss.why;
    if (d.now() - start >= windowMs) break;
    await d.sleep(PROBE_RETRY_MS);
  }
  if (slowest >= SLOW_LINK_MS) return slow(slowest);
  return { kind: "silent", why: `no answer in ${secsText(d.now() - start)} over a link that greets in ${slowest}ms (${tries} ${tries === 1 ? "try" : "tries"}; last: ${last})` };
}

/** The broker's greeting through `diagnoseConnect` — raw TCP + INFO (+ TLS), no credentials needed. */
export async function checkLink(server: string): Promise<LinkCheck> {
  const t = await diagnoseConnect(server, { stepMs: LINK_STEP_MS });
  const ok = (step: string) => t.steps.some((x) => x.step === step && x.outcome === "ok");
  const answered = ok("tcp") && (t.info?.tlsRequired || t.tlsFirst ? ok("tls") : ok("info"));
  if (!answered) return { ok: false, why: connectVerdict("unreachable", t).word };
  return { ok: true, ms: t.steps.filter((s) => s.step !== "dns").reduce((sum, s) => sum + s.ms, 0) };
}

export const realJudgeDeps: JudgeDeps = {
  link: checkLink,
  async ps(space, server) {
    const ctl = new ManagerControl(space, server, JUDGE_RESOLVE_MS, ["ps"]);
    try {
      return await ctl.ps(JUDGE_PS_MS, JUDGE_RESOLVE_MS);
    } finally {
      await ctl.close();
    }
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
