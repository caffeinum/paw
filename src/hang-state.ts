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
 * WHEN A STREAK IS "HUNG" ({@link sustained}):
 *  - {@link HANG_PROBES} (10) unanswered probes at CALM load, spanning at least {@link HANG_MIN_MS} (10 min).
 *    A probe gives the manager 10s to resolve + 10s to answer `ps` — ensure()'s own readiness window is
 *    20s — so ten misses in a row is minutes of a manager every paw command would fail against. Ten ticks
 *    clear the transient causes: a booting manager answers within MANAGER_BOOT_CAP_MS (60s) and a restart
 *    gives it a new pid (a new streak); a broker reconnect bumps the epoch and costs one probe. Ten minutes
 *    against an 11-day incident costs nothing.
 *  - a miss while load1 ≥ 2×cores (src/pacing.ts' headroom gate) does NOT count toward the ten: on a
 *    starved host a live manager answers late (load 141 on 2026-08-21, ~550 for ~10 min after the
 *    2026-10-30 login) — that is starvation, and a restart would deepen it. It doesn't end the streak
 *    either.
 *  - the starvation exemption is bounded: {@link HANG_STARVED_MS} (2h) of misses at ANY load is hung too,
 *    so a manager that hung during a long starvation still surfaces the same day, with the load named.
 * A broker that can't be reached (wifi down, a fly redeploy) says nothing about the manager: that probe
 * neither counts nor ends the streak. Any answer ends it; a different pid set starts a new one.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HANG_PROBES = 10;
export const HANG_MIN_MS = 10 * 60_000;
export const HANG_STARVED_MS = 2 * 3_600_000;
/** pacing.ts' headroom factor: load1 at or above ncpu × this is a starved host. */
export const STARVED_FACTOR = 2;
/** A record the keeper hasn't touched for this long is not evidence (the keeper stopped ticking). */
export const HANG_STALE_MS = 10 * 60_000;

/** What one probe of a manager found. */
export type ProbeVerdict =
  | { kind: "answered"; ms: number }
  /** The broker answered and the manager did not (timeout, no responders, a resolve that never came back). */
  | { kind: "silent"; why: string }
  /** The probe couldn't reach the broker — says nothing about the manager. */
  | { kind: "unreachable"; why: string };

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
  /** Set once the streak was reported; the report is never repeated for this streak. */
  alertedAt?: number;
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
  return s;
}

export function writeHangState(s: HangState, home = pawHome()): void {
  const p = hangStatePath(s.space, home);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(`${p}.tmp`, JSON.stringify(s, null, 2) + "\n");
  renameSync(`${p}.tmp`, p);
}

export function clearHangState(space: string, home = pawHome()): void {
  rmSync(hangStatePath(space, home), { force: true });
}

export const starved = (load: number, cores: number): boolean => load >= cores * STARVED_FACTOR;

/** Is this streak a hung manager (see the module comment)? Pure. */
export function sustained(s: Pick<HangState, "since" | "misses" | "calmMisses">, now: number): boolean {
  const span = now - s.since;
  return (s.calmMisses >= HANG_PROBES && span >= HANG_MIN_MS) || (s.misses >= HANG_PROBES && span >= HANG_STARVED_MS);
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
  if (v.kind === "unreachable") return { next: cur ? { ...cur, lastProbe: o.now } : undefined, events };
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
  if (next.alertedAt === undefined && sustained(next, o.now)) {
    next.alertedAt = o.now;
    events.push({ kind: "alert", state: next });
  }
  return { next, events };
}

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
      return { log: `paw keeper: ${who} didn't answer its control rail (${s.why}) — watching; reported after ${HANG_PROBES} misses over ≥${spanText(HANG_MIN_MS)}, nothing is restarted` };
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
