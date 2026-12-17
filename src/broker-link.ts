/**
 * The broker LINK record of a remote space: what the keeper's probes (src/link-probe-broker.ts) measured of the real
 * network path to its broker, so link trouble — the Fly edge proxy cutting handshakes — is a number, not a guess.
 *
 * Store: `$PAW_HOME/spaces/<s>/link-probe.json` (0600, atomic write): per-hour UTC buckets, 7 days kept — count, fails
 * by kind, slow (> {@link SLOW_MS}), p50/p90 and the hour's ok-latencies (so a day's percentiles are exact, not an
 * average of hourly ones). `lastSweepAt` caps the keeper at one sweep per {@link MIN_SWEEP_GAP_MS}.
 *
 * Sweep (keeper tick, src/global.ts): every remote space whose manager or mailbox of THIS home runs here gets
 * {@link PROBES_PER_SWEEP} probes {@link PROBE_GAP_MS} apart, spaces in parallel; a probe that couldn't finish before
 * {@link SWEEP_CAP_MS} is never started, so a dead broker can't stretch the tick. Spaces nobody here uses are skipped.
 *
 * Summary/judgement (doctor `broker.link`, `paw mesh probe`): {@link summarize} + {@link judgeLink}.
 * → docs/notes/remote-mesh.md#broker-link-probe
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withFileLockAsync } from "./lock.ts";
import { PROBE_FAILS, PROBE_TIMEOUT_MS, probeBroker, probeTargetOf, type ProbeFail, type ProbeResult, type ProbeTarget } from "./link-probe-broker.ts";
import { listRemoteMeshes, type RemoteMesh } from "./remote-mesh.ts";

/** A handshake slower than this counts as slow (the 2026-12-16 soak: 42 of 1726 over 1s). */
export const SLOW_MS = 1_000;
export const PROBES_PER_SWEEP = 3;
export const PROBE_GAP_MS = 2_000;
/** The whole sweep's ceiling: no probe starts unless its {@link PROBE_TIMEOUT_MS} fits before it. */
export const SWEEP_CAP_MS = 40_000;
/** At most one sweep per space in this window (the keeper ticks every 60s; a hand-run `paw global` can't double it). */
export const MIN_SWEEP_GAP_MS = 50_000;
export const KEEP_MS = 7 * 24 * 3600_000;
const HOUR_MS = 3600_000;

export interface Bucket {
  /** UTC hour, `2026-12-16T14`. */
  hour: string;
  count: number;
  fails: Partial<Record<ProbeFail, number>>;
  slow: number;
  /** Over the hour's ok probes; absent when none succeeded. */
  p50?: number;
  p90?: number;
  okMs: number[];
}

export interface LinkStore {
  server: string;
  lastSweepAt?: string;
  lastProbeAt?: string;
  buckets: Bucket[];
}

function stateRoot(): string {
  return process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
}

export function linkProbePath(space: string, home = stateRoot()): string {
  return join(home, "spaces", space, "link-probe.json");
}

export const hourOf = (ms: number): string => new Date(ms).toISOString().slice(0, 13);
const hourMs = (hour: string): number => Date.parse(`${hour}:00:00.000Z`);

/** Nearest-rank percentile of a list (sorted here); undefined for an empty one. */
export function percentile(values: readonly number[], p: number): number | undefined {
  if (!values.length) return undefined;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

/** Pure: the store with `results` (taken at `at`) added and buckets older than {@link KEEP_MS} dropped. */
export function addResults(store: LinkStore, results: readonly ProbeResult[], at: number): LinkStore {
  const buckets = store.buckets.filter((b) => at - hourMs(b.hour) < KEEP_MS).map((b) => ({ ...b, fails: { ...b.fails }, okMs: [...b.okMs] }));
  if (results.length) {
    const hour = hourOf(at);
    let b = buckets.find((x) => x.hour === hour);
    if (!b) buckets.push((b = { hour, count: 0, fails: {}, slow: 0, okMs: [] }));
    for (const r of results) {
      b.count++;
      if (!r.ok) b.fails[r.kind] = (b.fails[r.kind] ?? 0) + 1;
      else {
        b.okMs.push(r.ms);
        if (r.ms > SLOW_MS) b.slow++;
      }
    }
    const p50 = percentile(b.okMs, 50);
    const p90 = percentile(b.okMs, 90);
    delete b.p50;
    delete b.p90;
    if (p50 !== undefined) b.p50 = p50;
    if (p90 !== undefined) b.p90 = p90;
    buckets.sort((x, y) => x.hour.localeCompare(y.hour));
  }
  return { ...store, buckets, ...(results.length ? { lastProbeAt: new Date(at).toISOString() } : {}) };
}

export function readLinkStore(space: string, home = stateRoot()): LinkStore | undefined {
  const path = linkProbePath(space, home);
  if (!existsSync(path)) return undefined;
  let v: LinkStore;
  try {
    v = JSON.parse(readFileSync(path, "utf8")) as LinkStore;
  } catch (e) {
    throw new Error(`paw: ${path} is not JSON (${(e as Error).message})`);
  }
  if (typeof v !== "object" || v === null || typeof v.server !== "string" || !Array.isArray(v.buckets))
    throw new Error(`paw: ${path} is malformed (needs server and buckets)`);
  return v;
}

export function writeLinkStore(space: string, store: LinkStore, home = stateRoot()): void {
  const path = linkProbePath(space, home);
  mkdirSync(join(home, "spaces", space), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export interface Summary {
  count: number;
  failed: number;
  fails: Partial<Record<ProbeFail, number>>;
  slow: number;
  p50?: number;
  p90?: number;
}

/** Pure: totals over the hour buckets that overlap the window `(now - windowMs, now]` — hour granularity, so "1h" reads
 *  the current and the previous hour (1–2h of probes) and "24h" 24–25h. */
export function summarize(buckets: readonly Bucket[], now: number, windowMs: number): Summary {
  const since = hourMs(hourOf(now - windowMs));
  const sel = buckets.filter((b) => hourMs(b.hour) >= since && hourMs(b.hour) <= now);
  return summarizeResults(sel.flatMap((b) => [
    ...b.okMs.map((ms): ProbeResult => ({ ok: true, ms })),
    ...Object.entries(b.fails).flatMap(([k, n]) => Array.from({ length: n ?? 0 }, (): ProbeResult => ({ ok: false, kind: k as ProbeFail, ms: 0, detail: "" }))),
  ]));
}

export function summarizeResults(results: readonly ProbeResult[]): Summary {
  const fails: Partial<Record<ProbeFail, number>> = {};
  const okMs: number[] = [];
  for (const r of results) {
    if (r.ok) okMs.push(r.ms);
    else fails[r.kind] = (fails[r.kind] ?? 0) + 1;
  }
  const failed = results.length - okMs.length;
  const p50 = percentile(okMs, 50);
  const p90 = percentile(okMs, 90);
  return { count: results.length, failed, fails, slow: okMs.filter((ms) => ms > SLOW_MS).length, ...(p50 !== undefined ? { p50 } : {}), ...(p90 !== undefined ? { p90 } : {}) };
}

/** `4/4320 failed (2 hung up, 2 no answer), 42 slow >1s, p90 180ms` — the numbers, never a made-up one. */
export function summaryText(s: Summary): string {
  if (!s.count) return "no probes";
  const kinds = PROBE_FAILS.filter((k) => s.fails[k]).map((k) => `${s.fails[k]} ${k}`);
  const parts = [`${s.failed}/${s.count} failed${kinds.length ? ` (${kinds.join(", ")})` : ""}`];
  if (s.slow) parts.push(`${s.slow} slow >${SLOW_MS / 1000}s`);
  parts.push(s.p90 !== undefined ? `p50 ${s.p50}ms, p90 ${s.p90}ms` : "no handshake succeeded");
  return parts.join(", ");
}

/** FAIL: the last hour has ≥ this many probes (three sweeps — one bad probe of a fresh record's first sweep is not
 *  "broken") and ≥ {@link FAIL_HOUR_RATE} of them failed — the link is broken now. */
export const FAIL_HOUR_MIN = 9;
export const FAIL_HOUR_RATE = 0.2;
/** WARN: over 24h more than 1 in 1000 handshakes failed, or more than 2% were slow (the 2026-12-16 soak: 0.23%, 2.4%). */
export const WARN_DAY_FAIL_RATE = 0.001;
export const WARN_DAY_SLOW_RATE = 0.02;
/** WARN: the newest probe is older than this while the space runs here — the keeper isn't probing. */
export const STALE_MS = 15 * 60_000;

export type LinkStatus = "ok" | "warn" | "fail";

/** Pure: the doctor row for a store (`used` = a manager or mailbox of this home runs the space). */
export function judgeLink(store: LinkStore | undefined, now: number, used: boolean): { status: LinkStatus; fact: string } {
  if (!store || !store.lastProbeAt) {
    if (!used) return { status: "ok", fact: "no probes — nothing of this machine runs the space, so the keeper doesn't probe it" };
    return { status: "warn", fact: "no probes yet — the keeper tick probes this broker every minute while the space runs here (is the keeper installed? `paw launchd install`)" };
  }
  const hour = summarize(store.buckets, now, HOUR_MS);
  const day = summarize(store.buckets, now, 24 * HOUR_MS);
  const ageMs = now - Date.parse(store.lastProbeAt);
  // A newest probe stamped in the future (the clock moved back) is stale too: the windows below can't see those buckets.
  const future = ageMs < 0;
  const stale = future || ageMs > STALE_MS;
  const when = future ? `last probe stamped ${Math.round(-ageMs / 60_000)}m in the future (the clock moved back?)` : `last probe ${Math.round(ageMs / 60_000)}m ago`;
  const fact = `${store.server} · 1h: ${summaryText(hour)} · 24h: ${summaryText(day)}${stale ? ` · ${when}${used ? "" : " (nothing here runs the space now)"}` : ""}`;
  if (!stale && hour.count >= FAIL_HOUR_MIN && hour.failed / hour.count >= FAIL_HOUR_RATE) return { status: "fail", fact };
  if (stale && used) return { status: "warn", fact: `${fact} — the keeper stopped probing` };
  // Old numbers of a space nothing here runs any more describe no link anyone here uses: shown, never warned on.
  if (stale) return { status: "ok", fact };
  if (day.count && (day.failed / day.count > WARN_DAY_FAIL_RATE || day.slow / day.count > WARN_DAY_SLOW_RATE)) return { status: "warn", fact };
  return { status: "ok", fact };
}

export interface SweepDeps {
  probe?: (target: ProbeTarget) => Promise<ProbeResult>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  capMs?: number;
  gapMs?: number;
  probeTimeoutMs?: number;
  records?: () => RemoteMesh[];
}

/** One space's probes inside the sweep's deadline: never starts one whose timeout reaches past `deadline`. */
async function probeSpace(target: ProbeTarget, deadline: number, d: Required<Omit<SweepDeps, "records">>): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  for (let i = 0; i < PROBES_PER_SWEEP; i++) {
    if (i) {
      if (d.now() + d.gapMs + d.probeTimeoutMs > deadline) break;
      await d.sleep(d.gapMs);
    }
    if (d.now() + d.probeTimeoutMs > deadline) break;
    out.push(await d.probe(target));
  }
  return out;
}

/**
 * The keeper's sweep: probe every remote space `used(space)` says runs here, record, return one line per space with
 * a failure (the keeper logs them; a `used` that throws is one of those lines, never the whole sweep). Never throws for one space; never runs a space's sweep twice in
 * {@link MIN_SWEEP_GAP_MS}; bounded by `capMs`.
 */
export async function linkProbeSweep(used: (space: string) => boolean, deps: SweepDeps = {}): Promise<string[]> {
  const d = {
    probe: deps.probe ?? ((t: ProbeTarget) => probeBroker(t, { timeoutMs: deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS })),
    now: deps.now ?? Date.now,
    sleep: deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
    capMs: deps.capMs ?? SWEEP_CAP_MS,
    gapMs: deps.gapMs ?? PROBE_GAP_MS,
    probeTimeoutMs: deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS,
  };
  const started = d.now();
  const deadline = started + d.capMs;
  const said: string[] = [];
  await Promise.all((deps.records ?? listRemoteMeshes)().map(async (rec) => {
    try {
      if (!used(rec.space)) return;
      const lock = `${linkProbePath(rec.space)}.lock`;
      mkdirSync(join(stateRoot(), "spaces", rec.space), { recursive: true });
      // Claim the sweep under the lock (read + stamp), probe outside it, merge under it again. The async lock: a
      // contended one waits on timers, never blocks the tick's event loop (hang watch, cron) the way Atomics.wait does.
      const claimed = await withFileLockAsync(lock, async () => {
        const store = readLinkStore(rec.space) ?? { server: rec.server, buckets: [] };
        // A stamp in the future (the clock moved back) never blocks: else probing stops until the clock catches up.
        const gap = store.lastSweepAt ? started - Date.parse(store.lastSweepAt) : Infinity;
        if (gap >= 0 && gap < MIN_SWEEP_GAP_MS) return false;
        writeLinkStore(rec.space, { ...store, lastSweepAt: new Date(started).toISOString() });
        return true;
      }, { maxWaitMs: 2_000 });
      if (!claimed) return;
      const results = await probeSpace(probeTargetOf(rec), deadline, d);
      await withFileLockAsync(lock, async () => {
        const store = readLinkStore(rec.space) ?? { server: rec.server, buckets: [] };
        // A record re-pointed at another broker starts a fresh history: old numbers measured another path.
        const base = store.server === rec.server ? store : { server: rec.server, lastSweepAt: store.lastSweepAt, buckets: [] };
        writeLinkStore(rec.space, addResults(base, results, d.now()));
      }, { maxWaitMs: 2_000 });
      const failed = results.filter((r): r is Extract<ProbeResult, { ok: false }> => !r.ok);
      if (failed.length) said.push(`${rec.space}: broker link ${failed.length}/${results.length} probes failed (${failed.map((f) => `${f.kind}: ${f.detail}`).join("; ")})`);
    } catch (e) {
      said.push(`${rec.space}: broker link probe failed: ${(e as Error).message}`);
    }
  }));
  return said;
}

/** Resolves after `ms`, or as soon as `signal` aborts — a Ctrl-C never waits out a soak's `--every` gap. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => (clearTimeout(t), signal.removeEventListener("abort", done), resolve());
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** `paw mesh probe`'s loop: up to `n` probes `everyMs` apart, each handed to `onResult`; stops at the first abort
 *  (between probes, or during the gap). Returns what ran. */
export async function runSoak(n: number, everyMs: number, probe: () => Promise<ProbeResult>, signal: AbortSignal, onResult: (r: ProbeResult) => void = () => {}): Promise<ProbeResult[]> {
  const out: ProbeResult[] = [];
  for (let i = 0; i < n && !signal.aborted; i++) {
    if (i) await abortableSleep(everyMs, signal);
    if (signal.aborted) break;
    const r = await probe();
    out.push(r);
    onResult(r);
  }
  return out;
}
