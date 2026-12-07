/**
 * The hang watch's record and its rules — pure, plus the one file it lives in. The keeper
 * (src/hangwatch.ts, on the 60s `paw global` tick) writes it; `paw status --problems`, `paw doctor` and
 * ensure()'s "isn't answering" error read it. Leaf module: lifecycle.ts imports it, so it imports no paw
 * module back.
 *
 * The incident (2026-11-30): team2027's manager on the mac (pid 93868, 11 days old) stopped answering its
 * control rail at some point; nothing said so until `paw attach` failed with "isn't answering — paw won't
 * start a second one". `paw doctor` already knew how to tell — nobody ran it. So the keeper probes every
 * manager of THIS home on every tick and, after a sustained streak, tells the operator ONCE. It never
 * restarts and never signals anything: the operator's rule is that no automation touches a live manager
 * or agent (the keeper's auto-unstick was removed for exactly that).
 *
 *   `$PAW_HOME/spaces/<s>/hangwatch.json` = the current streak of unanswered probes; absent = none.
 *
 * WHEN A STREAK IS "HUNG" ({@link sustained}) — judged on elapsed TIME, never on how many ticks ran:
 *  - the streak spans at least {@link HANG_MIN_MS} (10 min) with no answer, holds at least
 *    {@link HANG_MIN_PROBES} (3) misses at CALM load, and the probe that raises it is itself calm. A probe gives
 *    the manager 10s to resolve + 10s to answer `ps` — ensure()'s own readiness window is 20s. The span clears
 *    the transient causes: a booting manager answers within MANAGER_BOOT_CAP_MS (60s) and a restart gives it a
 *    new pid (a new streak); a broker reconnect bumps the epoch and costs one probe, and any answer ends the
 *    streak. Ten minutes against an 11-day incident costs nothing. The rule used to be TEN calm probes: a hang
 *    that also slowed the keeper (each tick paying the hung manager's timeouts, then a lock queue) postponed its
 *    own report without bound — chaos B8, 2026-12-04: ~8 probes in a 14-minute freeze, no report.
 *  - a miss while load1 ≥ 2×cores (src/pacing.ts' headroom gate) does NOT count toward the floor and never
 *    raises the report: on a starved host a live manager answers late (load 141 on 2026-08-21, ~550 for
 *    ~10 min after the 2026-10-30 login) — that is starvation, and a restart would deepen it. It doesn't end
 *    the streak either.
 *  - the starvation exemption is bounded: {@link HANG_STARVED_MS} (2h) and {@link HANG_STARVED_PROBES} (10)
 *    misses at ANY load is hung too, so a manager that hung during a long starvation still surfaces the same
 *    day, with the load named.
 * A broker that can't be reached (wifi down, a fly redeploy) says nothing about the manager: that probe
 * neither counts nor ends the streak; nor does a probe that failed with an error rather than silence
 * (`unknown`). Any answer ends it; a different pid set starts a new one.
 *
 * WHO IS TOLD (`told`): the report goes to the keeper's log once, and to each of two channels until it lands —
 * the desktop (`osascript`, this machine's screen) and the MESH (a DM from the peer `keeper` to every human
 * peer on the space's roster, so a headless machine's hang reaches the operator's chat on another machine;
 * the broker is known to answer whenever a manager is judged silent). A channel that fails is retried on
 * later ticks, up to {@link TELL_TRIES}; the log says the first failure and the giving up, nothing between.
 * The end of a reported streak goes once to the channels the report reached — on the mesh to the roster's humans then
 * AND every peer the report reached (`to`): whoever read "hung" reads "answers again", on the roster at that moment
 * or not (chaos B8 `2-no-recovery`, seed 1010885373: the report reached observer + you, the end only you).
 *
 * A BLIND watch (`spaces/<s>/hangwatch-blind.json`): a probe that can't judge the manager — the broker
 * unreachable, the broker answering but refusing the probe's credentials, or a probe failing without cotal's
 * EP_UNANSWERED marker (`unknown`: an error is not silence, the restart judge's rule — src/manager-verdict.ts) —
 * is no miss, so a watch that only ever gets such verdicts would say nothing forever. {@link BLIND_MS} (2h) of
 * nothing but those is said once (log + desktop), and once more when the watch sees again.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Calm misses a streak needs besides its span — a floor, so one or two unlucky probes are never a hang. */
export const HANG_MIN_PROBES = 3;
export const HANG_MIN_MS = 10 * 60_000;
export const HANG_STARVED_MS = 2 * 3_600_000;
export const HANG_STARVED_PROBES = 10;
/** pacing.ts' headroom factor: load1 at or above ncpu × this is a starved host. */
export const STARVED_FACTOR = 2;
/** A record the keeper hasn't touched for this long is not evidence (the keeper stopped ticking). */
export const HANG_STALE_MS = 10 * 60_000;
/** How many ticks a report channel that fails is retried before the keeper gives up on it for the streak. */
export const TELL_TRIES = 30;
/** A watch that can't judge the manager for this long is said once. */
export const BLIND_MS = 2 * 3_600_000;

/** Where a report goes besides the log: this machine's screen, and the human peers on the mesh. */
export type TellChannel = "desktop" | "mesh";
export const TELL_CHANNELS: readonly TellChannel[] = ["desktop", "mesh"];
/** One channel's delivery of a streak's report: when it landed, else how many ticks tried and the last failure. */
export interface Tell {
  at?: number;
  tries: number;
  why?: string;
  /** The mesh report's message id per human peer id, kept across tries: a try whose publish landed but whose
   *  ack (or the tell's cap) didn't is retried under the SAME id, so the broker stores it once (B8: a report
   *  that reached both humans, then failed its cap, was sent again 49s later as a second report). */
  ids?: Record<string, string>;
  /** The mesh report's recipients once it landed: human peer id → name. Its end goes to them too. */
  to?: Record<string, string>;
}

/** What one probe of a manager found. */
export type ProbeVerdict =
  | { kind: "answered"; ms: number }
  /** The broker answered and the manager did not: cotal's EP_UNANSWERED marker on the probe (its `ps` or the describe
   *  resolving it ran to its deadline, or nothing serves the manager's rails) — the one miss a streak counts. */
  | { kind: "silent"; why: string }
  /** The probe couldn't reach the broker — says nothing about the manager. */
  | { kind: "unreachable"; why: string }
  /** The broker answered but refused the probe (credentials, permissions) — the watch can't judge the manager. */
  | { kind: "blind"; why: string }
  /** The probe failed WITHOUT the marker: a reply the manager sent with an error, a contract mismatch, a local resolve
   *  error, a probe that outlived its own deadlines — no verdict on the manager, so neither a miss nor an answer. */
  | { kind: "unknown"; why: string };

export interface HangState {
  v: 1;
  space: string;
  /** The manager process(es) this streak belongs to — another set is another manager. */
  pids: number[];
  /** First unanswered probe of the streak. */
  since: number;
  lastProbe: number;
  /** Unanswered probes in the streak, and how many of them at calm load. */
  misses: number;
  calmMisses: number;
  /** The last miss's reason, as the screens say it. */
  why: string;
  /** load1 / cores at the last miss. */
  load: number;
  cores: number;
  /** Set once the streak was reported; the log line is never repeated for this streak. */
  alertedAt?: number;
  /** Per channel, where the report has (not yet) landed — see WHO IS TOLD above. */
  told?: Partial<Record<TellChannel, Tell>>;
}

export type HangEvent =
  | { kind: "started"; state: HangState }
  | { kind: "alert"; state: HangState }
  /** A reported streak ended: it answered, its process is gone, or another process serves the space now. */
  | { kind: "ended"; how: "answers" | "gone" | "replaced"; state: HangState; pids?: number[] };

const pawHome = (): string => process.env.PAW_HOME?.trim() || join(homedir(), ".paw");

export function hangStatePath(space: string, home = pawHome()): string {
  return join(home, "spaces", space, "hangwatch.json");
}

/** The record, or undefined when there is none. A malformed one throws — paw wrote it. */
export function readHangState(space: string, home = pawHome()): HangState | undefined {
  const p = hangStatePath(space, home);
  if (!existsSync(p)) return undefined;
  let s: HangState;
  try {
    s = JSON.parse(readFileSync(p, "utf8")) as HangState;
  } catch (e) {
    throw new Error(`paw: hang watch record ${p} is not JSON (${(e as Error).message}) — delete it to reset`);
  }
  const nums = [s?.since, s?.lastProbe, s?.misses, s?.calmMisses, s?.load, s?.cores];
  if (s?.v !== 1 || s.space !== space || !Array.isArray(s.pids) || !s.pids.every((p) => Number.isInteger(p) && p > 0) || !nums.every((n) => typeof n === "number" && Number.isFinite(n)) || typeof s.why !== "string")
    throw new Error(`paw: hang watch record ${p} has an unexpected shape — delete it to reset`);
  if (s.told !== undefined && !validTold(s.told)) throw new Error(`paw: hang watch record ${p} has an unexpected shape — delete it to reset`);
  return s;
}

const validTold = (t: unknown): boolean =>
  typeof t === "object" &&
  t !== null &&
  Object.entries(t).every(([k, v]) => (TELL_CHANNELS as readonly string[]).includes(k) && typeof v === "object" && v !== null && Number.isInteger((v as Tell).tries) && ((v as Tell).at === undefined || Number.isFinite((v as Tell).at)) && validIds((v as Tell).ids) && validIds((v as Tell).to));

const validIds = (ids: unknown): boolean =>
  ids === undefined || (typeof ids === "object" && ids !== null && Object.values(ids).every((id) => typeof id === "string" && id.length > 0));

/** Atomic replace through a tmp file of this process's own (two writers never share one). */
function writeAtomic(p: string, body: unknown): void {
  mkdirSync(join(p, ".."), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(body, null, 2) + "\n");
  renameSync(tmp, p);
}

export function writeHangState(s: HangState, home = pawHome()): void {
  writeAtomic(hangStatePath(s.space, home), s);
}

/** Move a record that doesn't read aside (`<file>.corrupt-<stamp>`) so the watch can start fresh; returns where it went. */
export function setAsideRecord(p: string, now: number): string {
  const to = `${p}.corrupt-${now}`;
  renameSync(p, to);
  return to;
}

export function clearHangState(space: string, home = pawHome()): void {
  rmSync(hangStatePath(space, home), { force: true });
}

export const starved = (load: number, cores: number): boolean => load >= cores * STARVED_FACTOR;

/** Is this streak a hung manager, judged at a probe whose load was `calm` (see the module comment)? Pure. */
export function sustained(s: Pick<HangState, "since" | "misses" | "calmMisses">, now: number, calm: boolean): boolean {
  const span = now - s.since;
  return (calm && s.calmMisses >= HANG_MIN_PROBES && span >= HANG_MIN_MS) || (s.misses >= HANG_STARVED_PROBES && span >= HANG_STARVED_MS);
}

/** A reported streak the keeper is still keeping — what the problems view and doctor show. Pure. */
export function liveHang(s: HangState | undefined, now: number): HangState | undefined {
  return s?.alertedAt !== undefined && now - s.lastProbe <= HANG_STALE_MS ? s : undefined;
}

const sortedPids = (pids: number[]): number[] => [...pids].sort((a, b) => a - b);
const samePids = (a: number[], b: number[]): boolean => {
  const [x, y] = [sortedPids(a), sortedPids(b)];
  return x.length === y.length && x.every((p, i) => p === y[i]);
};

/**
 * One probe applied to the space's record. Pure: `prev` is the record on disk, `pids` this home's manager
 * processes of the space right now. Returns the record to keep (undefined = delete it) and what to say.
 */
export function hangStep(
  prev: HangState | undefined,
  o: { space: string; pids: number[]; verdict: ProbeVerdict; now: number; load: number; cores: number },
): { next: HangState | undefined; events: HangEvent[] } {
  if (!o.pids.length) throw new Error(`paw: hangStep for ${o.space} needs the manager's pids — a space with none is hangGone`);
  const events: HangEvent[] = [];
  let cur = prev;
  if (cur && !samePids(cur.pids, o.pids)) {
    if (cur.alertedAt !== undefined) events.push({ kind: "ended", how: "replaced", state: cur, pids: o.pids });
    cur = undefined;
  }
  const v = o.verdict;
  if (v.kind === "answered") {
    if (cur?.alertedAt !== undefined) events.push({ kind: "ended", how: "answers", state: cur });
    return { next: undefined, events };
  }
  if (v.kind === "unreachable" || v.kind === "blind" || v.kind === "unknown") return { next: cur ? { ...cur, lastProbe: o.now } : undefined, events };
  const calm = !starved(o.load, o.cores);
  const next: HangState = {
    ...(cur ?? { v: 1 as const, space: o.space, pids: sortedPids(o.pids), since: o.now, misses: 0, calmMisses: 0 }),
    lastProbe: o.now,
    why: v.why,
    load: o.load,
    cores: o.cores,
  };
  next.misses += 1;
  if (calm) next.calmMisses += 1;
  if (!cur) events.push({ kind: "started", state: next });
  if (next.alertedAt === undefined && sustained(next, o.now, calm)) {
    next.alertedAt = o.now;
    events.push({ kind: "alert", state: next });
  }
  return { next, events };
}

/** The channels a reported streak's report still has to reach (not landed, not given up). Pure. */
export function pendingTells(s: HangState | undefined): TellChannel[] {
  if (s?.alertedAt === undefined) return [];
  return TELL_CHANNELS.filter((c) => s.told?.[c]?.at === undefined && (s.told?.[c]?.tries ?? 0) < TELL_TRIES);
}

/** The channels a reported streak's report reached — where its end is said. Pure. */
export const toldChannels = (s: HangState): TellChannel[] => TELL_CHANNELS.filter((c) => s.told?.[c]?.at !== undefined);

/** No manager of this home runs the space any more. Pure. */
export function hangGone(prev: HangState | undefined): HangEvent[] {
  return prev?.alertedAt !== undefined ? [{ kind: "ended", how: "gone", state: prev }] : [];
}

/** `45s`, `14m`, `3h`, `11d`. */
export function spanText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 120) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 120) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** The exact command the alert names. A restart of a manager bounces every agent it runs — the operator's call. */
export const hangRestartCommand = (space: string): string => `paw restart --full --space ${space}`;

const pidText = (pids: number[]): string => `pid ${pids.join(", ")}`;
const probes = (n: number): string => `${n} ${n === 1 ? "probe" : "probes"}`;

/** The one-line FACT every reader of a hung record says (the keeper's report, ensure()'s error). `now`
 *  undefined leaves the span out — the problems view's FOR column already says it. Pure. */
export function hangFact(s: HangState, now: number | undefined): string {
  const load = s.misses > s.calmMisses ? `, ${s.misses - s.calmMisses} at host load ≥ ${STARVED_FACTOR}×cores` : "";
  const span = now === undefined ? "" : ` for ${spanText(now - s.since)}`;
  return `manager ${pidText(s.pids)} hasn't answered the keeper${span} — ${probes(s.misses)} (last: ${s.why}${load})`;
}

export interface HangSay {
  /** The keeper's stderr line (its launchd log). */
  log: string;
  /** A desktop notification, for the events the operator must see. */
  notify?: { title: string; body: string };
}

/** What the keeper says for one event. Pure. */
export function hangSay(e: HangEvent, now: number): HangSay {
  const s = e.state;
  const who = `${s.space}'s manager (${pidText(s.pids)})`;
  switch (e.kind) {
    case "started":
      return { log: `paw keeper: ${who} didn't answer its control rail (${s.why}) — watching; reported once it stays silent for ${spanText(HANG_MIN_MS)} (${HANG_MIN_PROBES}+ probes), nothing is restarted` };
    case "alert": {
      const load = starved(s.load, s.cores) ? ` Host load is ${s.load.toFixed(0)}/${s.cores} — a restart won't fix starvation.` : "";
      return {
        log: `paw keeper: ✕ ${s.space}: ${hangFact(s, now)}. Nothing was restarted.${load} When you choose: ${hangRestartCommand(s.space)} (bounces every agent in ${s.space} — your go)`,
        notify: {
          title: `paw: ${s.space}'s manager isn't answering`,
          body: `${pidText(s.pids)}, silent for ${spanText(now - s.since)} (${probes(s.misses)}). Nothing was restarted.${load} When you choose: ${hangRestartCommand(s.space)}`,
        },
      };
    }
    case "ended": {
      const was = `silent for ${spanText(s.lastProbe - s.since)}, ${probes(s.misses)}`;
      const what =
        e.how === "answers" ? `answers again (${was})` : e.how === "gone" ? `is gone — no manager of this machine runs ${s.space} now (${was})` : `was replaced by ${pidText(e.pids ?? [])} (${was}) — watching the new one`;
      return { log: `paw keeper: ✓ ${who} ${what}`, notify: { title: `paw: ${s.space}'s manager ${e.how === "answers" ? "answers again" : e.how === "gone" ? "is gone" : "was replaced"}`, body: `${who} ${what}` } };
    }
  }
}

/** The mesh DM for an event (the peer `keeper` to every human peer): the report and its end, naming the
 *  machine whose keeper saw it — the restart runs THERE. `started` is the log's alone. Pure. */
export function hangMeshText(e: HangEvent, now: number, machine: string): string | undefined {
  const s = e.state;
  if (e.kind === "started") return undefined;
  if (e.kind === "alert") {
    const load = starved(s.load, s.cores) ? ` Host load is ${s.load.toFixed(0)}/${s.cores} — a restart won't fix starvation.` : "";
    return `✕ ${s.space}'s manager on ${machine} isn't answering: ${hangFact(s, now)}. Nothing was restarted.${load} When you choose, on ${machine}: \`${hangRestartCommand(s.space)}\` (bounces every agent ${machine} runs in ${s.space} — your go)`;
  }
  const say = hangSay(e, now).log.replace(/^paw keeper: ✓ /, "");
  return `✓ on ${machine}: ${say}`;
}

/** A watch that can't judge the manager (see A BLIND watch above). */
export interface BlindState {
  v: 1;
  space: string;
  /** What the probes got: the broker unreachable, the broker refusing the probe, or a probe failing with no verdict. */
  kind: "unreachable" | "blind" | "unknown";
  since: number;
  lastProbe: number;
  probes: number;
  why: string;
  /** Set once said; never repeated for this streak. */
  toldAt?: number;
}

export type BlindEvent = { kind: "blind"; state: BlindState } | { kind: "sees"; state: BlindState };

export function blindStatePath(space: string, home = pawHome()): string {
  return join(home, "spaces", space, "hangwatch-blind.json");
}

export function readBlindState(space: string, home = pawHome()): BlindState | undefined {
  const p = blindStatePath(space, home);
  if (!existsSync(p)) return undefined;
  let s: BlindState;
  try {
    s = JSON.parse(readFileSync(p, "utf8")) as BlindState;
  } catch (e) {
    throw new Error(`paw: hang watch record ${p} is not JSON (${(e as Error).message}) — delete it to reset`);
  }
  const nums = [s?.since, s?.lastProbe, s?.probes];
  if (s?.v !== 1 || s.space !== space || (s.kind !== "unreachable" && s.kind !== "blind" && s.kind !== "unknown") || !nums.every((n) => typeof n === "number" && Number.isFinite(n)) || typeof s.why !== "string" || (s.toldAt !== undefined && !Number.isFinite(s.toldAt)))
    throw new Error(`paw: hang watch record ${p} has an unexpected shape — delete it to reset`);
  return s;
}

export function writeBlindState(s: BlindState, home = pawHome()): void {
  writeAtomic(blindStatePath(s.space, home), s);
}

export function clearBlindState(space: string, home = pawHome()): void {
  rmSync(blindStatePath(space, home), { force: true });
}

/** One probe applied to the blind record. A gap of more than {@link HANG_STALE_MS} since the last probe (the
 *  keeper wasn't ticking: a sleeping laptop) starts a new streak. Pure. */
export function blindStep(prev: BlindState | undefined, o: { space: string; verdict: ProbeVerdict; now: number }): { next: BlindState | undefined; events: BlindEvent[] } {
  const v = o.verdict;
  if (v.kind === "answered" || v.kind === "silent") return { next: undefined, events: prev?.toldAt !== undefined ? [{ kind: "sees", state: prev }] : [] };
  const cur = prev && o.now - prev.lastProbe <= HANG_STALE_MS ? prev : undefined;
  const next: BlindState = { ...(cur ?? { v: 1 as const, space: o.space, since: o.now, probes: 0 }), kind: v.kind, lastProbe: o.now, why: v.why, probes: (cur?.probes ?? 0) + 1 };
  if (next.toldAt === undefined && o.now - next.since >= BLIND_MS) {
    next.toldAt = o.now;
    return { next, events: [{ kind: "blind", state: next }] };
  }
  return { next, events: [] };
}

/** What the keeper says for a blind event. Pure. */
export function blindSay(e: BlindEvent, now: number): HangSay {
  const s = e.state;
  if (e.kind === "sees") return { log: `paw keeper: ✓ the hang watch sees ${s.space}'s manager again (it couldn't for ${spanText(s.lastProbe - s.since)}: ${s.why})` };
  const what =
    s.kind === "unreachable"
      ? `the broker hasn't answered (${s.why})`
      : s.kind === "blind"
        ? `the broker refuses the keeper's probe (${s.why})`
        : `the keeper's probe fails without an answer (${s.why})`;
  const body = `${what} for ${spanText(now - s.since)}, ${probes(s.probes)} — a hang of ${s.space}'s manager would go unreported until this clears`;
  return { log: `paw keeper: ⚠ can't watch ${s.space}'s manager: ${body}`, notify: { title: `paw: can't watch ${s.space}'s manager`, body } };
}
