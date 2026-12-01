/**
 * The keeper's hang watch: on every `paw global` tick, probe the control rail of every manager THIS home
 * runs on this machine, keep the streak of unanswered probes in `spaces/<s>/hangwatch.json`, and when a
 * streak is sustained tell the operator ONCE — a desktop notification and the keeper's log line, and from
 * then on a row in `paw status --problems`, `paw doctor` and ensure()'s "isn't answering" error — naming
 * the exact restart command. One line again when the streak ends. The rules (why 10 probes over 10 min,
 * why a starved host's misses don't count, why an unreachable broker says nothing) are in src/hang-state.ts.
 *
 * It NEVER restarts, stops, interrupts or signals anything: probing is one read-only `ps`.
 *
 * Bounded, because a hung tick happened before (2026-10-29, the mini's keeper sat 2.5 days on a stalled
 * remote connect): every probe races a hard cap ({@link PROBE_CAP_MS}), probes of different spaces run
 * concurrently, and the control handle is closed without being awaited — the tick `process.exit`s anyway.
 *
 * Which managers: `managerProcs` — the space-exact command signature ensure() itself trusts, never a
 * recorded pid — filtered to THIS PAW_HOME (`managerOwnerHome`: the release path, else the process's
 * environment). Another home's manager on the same space name is not ours to judge; one whose home can't
 * be read is said in the log and left alone.
 */
import { spawnSync } from "node:child_process";
import { cpus, loadavg } from "node:os";
import { spaceDirs } from "./boot-live.ts";
import { connectVerdict, diagnoseConnect } from "./connect-diag.ts";
import { ManagerControl } from "./control.ts";
import { outsideGuiSession } from "./gui-session.ts";
import { clearHangState, hangGone, hangSay, hangStep, readHangState, writeHangState, type HangEvent, type ProbeVerdict } from "./hang-state.ts";
import { managerOwnerHome, managerProcs, pawHomeDir, sameHome } from "./lifecycle.ts";
import { PS_ENV } from "./ps-env.ts";
import { pawServer } from "./server.ts";
import { reasonOf, reasonWord } from "./ux.ts";

/** The describe + contract fetch the probe allows (control.ts' own patient default). */
export const PROBE_RESOLVE_MS = 10_000;
/** The `ps` itself. With the resolve, 20s — ensure()'s readiness window (MANAGER_READY_MS). */
export const PROBE_PS_MS = 10_000;
/** Each step of the broker check (DNS, TCP, INFO, TLS). */
export const BROKER_STEP_MS = 3_000;
/** The whole probe of one space, whatever hangs inside it. */
export const PROBE_CAP_MS = 30_000;

/** Reason words that are about the way to the broker, not the manager: such a miss says nothing about it. */
const BROKER_WORDS = new Set(["connection refused", "no route", "dns failed", "hung up", "reconnecting", "rejected credentials"]);

/** A failed `ps` reply's error as a verdict. Pure. */
export function classifyMiss(error: string | undefined): ProbeVerdict {
  if (error === undefined || !error.trim()) return { kind: "silent", why: "a refusal with no reason" };
  const word = reasonWord(error);
  if (word && BROKER_WORDS.has(word)) return { kind: "unreachable", why: word };
  return { kind: "silent", why: reasonOf(error) };
}

export interface ProbeDeps {
  /** true = the broker answers; a string = why it doesn't. Throws only when the server can't be checked at all. */
  broker: (server: string) => Promise<true | string>;
  /** One `ps` on the manager's control rail. */
  ps: (space: string, server: string) => Promise<{ ok: boolean; error?: string }>;
  capMs: number;
}

export const realProbeDeps: ProbeDeps = {
  async broker(server) {
    const t = await diagnoseConnect(server, { stepMs: BROKER_STEP_MS });
    const ok = (step: string) => t.steps.some((x) => x.step === step && x.outcome === "ok");
    const answered = ok("tcp") && (t.info?.tlsRequired || t.tlsFirst ? ok("tls") : ok("info"));
    return answered ? true : connectVerdict("unreachable", t).word;
  },
  async ps(space, server) {
    const ctl = new ManagerControl(space, server, PROBE_RESOLVE_MS, ["ps"]);
    try {
      return await ctl.ps(PROBE_PS_MS, PROBE_RESOLVE_MS);
    } finally {
      void ctl.close(); // never awaited: a drain that hangs on a dead link must not hold the tick
    }
  },
  capMs: PROBE_CAP_MS,
};

/** One probe: the broker first (a broker that doesn't answer says nothing about the manager), then `ps`. Never outlives `capMs`. */
export async function probeManager(space: string, server: string, deps: ProbeDeps = realProbeDeps): Promise<ProbeVerdict> {
  let stage: "broker" | "manager" = "broker";
  const secs = `${Math.round(deps.capMs / 1000)}s`;
  const run = (async (): Promise<ProbeVerdict> => {
    const b = await deps.broker(server);
    if (b !== true) return { kind: "unreachable", why: b };
    stage = "manager";
    const t0 = Date.now();
    const r = await deps.ps(space, server);
    return r.ok ? { kind: "answered", ms: Date.now() - t0 } : classifyMiss(r.error);
  })();
  run.catch(() => {}); // a rejection after the cap won must not become an unhandled one
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<ProbeVerdict>((resolve) => {
    timer = setTimeout(() => resolve(stage === "broker" ? { kind: "unreachable", why: `no answer from the broker in ${secs}` } : { kind: "silent", why: `no answer in ${secs}` }), deps.capMs);
  });
  try {
    return await Promise.race([run, cap]);
  } finally {
    clearTimeout(timer);
  }
}

/** This home's manager processes of `space`, and the ones whose home can't be told. */
export interface Managers {
  ours: number[];
  unknown: Array<{ pid: number; why: string }>;
}

function psLine(pid: number, env: boolean): string | undefined {
  const r = spawnSync("ps", [...(env ? PS_ENV : []), "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

export function ownManagers(space: string, home = pawHomeDir()): Managers {
  const out: Managers = { ours: [], unknown: [] };
  for (const pid of managerProcs(space)) {
    const cmd = psLine(pid, false);
    if (cmd === undefined) continue; // exited since the pgrep
    try {
      if (sameHome(managerOwnerHome(cmd, () => psLine(pid, true)), home)) out.ours.push(pid);
    } catch (e) {
      out.unknown.push({ pid, why: (e as Error).message });
    }
  }
  return out;
}

export function notifyDesktop(title: string, body: string): void {
  if (process.platform !== "darwin") throw new Error("no desktop notification off macOS");
  if (outsideGuiSession()) throw new Error("not in a GUI login session (ssh / Background) — no desktop notification");
  const script = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"].flatMap((l) => ["-e", l]);
  const r = spawnSync("osascript", [...script, title, body], { encoding: "utf8", timeout: 10_000 });
  if (r.error || r.status !== 0) throw new Error(`osascript failed: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`);
}

export interface SweepDeps {
  now: () => number;
  load: () => number;
  cores: number;
  home: string;
  spaces: () => string[];
  managers: (space: string) => Managers;
  server: (space: string) => string;
  probe: (space: string, server: string) => Promise<ProbeVerdict>;
  notify: (title: string, body: string) => void;
  log: (line: string) => void;
}

export interface SweepResult {
  space: string;
  verdict?: ProbeVerdict;
  events: HangEvent[];
  error?: string;
}

/**
 * One keeper pass over every space dir of this home. Spaces are probed concurrently; a failure in one is
 * its log line and its `error`, never the others'. Writes only `spaces/<s>/hangwatch.json`.
 */
export async function hangwatchSweep(partial: Partial<SweepDeps> = {}): Promise<SweepResult[]> {
  const home = partial.home ?? pawHomeDir();
  const d: SweepDeps = {
    now: Date.now,
    load: () => loadavg()[0]!,
    cores: cpus().length,
    spaces: spaceDirs,
    managers: (s) => ownManagers(s, home),
    server: pawServer,
    probe: (s, server) => probeManager(s, server),
    notify: notifyDesktop,
    log: (l) => console.error(l),
    ...partial,
    home,
  };
  const emit = (events: HangEvent[], now: number) => {
    for (const e of events) {
      const say = hangSay(e, now);
      d.log(say.log);
      if (!say.notify) continue;
      try {
        d.notify(say.notify.title, say.notify.body);
      } catch (err) {
        d.log(`paw keeper: couldn't show the desktop notification (${(err as Error).message}) — the line above is the report`);
      }
    }
  };
  const one = async (space: string): Promise<SweepResult> => {
    try {
      const prev = readHangState(space, d.home);
      const m = d.managers(space);
      for (const u of m.unknown) d.log(`paw keeper: not watching ${space}'s manager pid ${u.pid} — ${u.why.replace(/^paw: /, "")}`);
      if (!m.ours.length) {
        const events = hangGone(prev);
        if (prev) clearHangState(space, d.home);
        emit(events, d.now());
        return { space, events };
      }
      const verdict = await d.probe(space, d.server(space));
      const now = d.now();
      const { next, events } = hangStep(prev, { space, pids: m.ours, verdict, now, load: d.load(), cores: d.cores });
      if (next) writeHangState(next, d.home);
      else if (prev) clearHangState(space, d.home);
      emit(events, now);
      return { space, verdict, events };
    } catch (e) {
      const msg = (e as Error).message;
      d.log(`paw keeper: hang watch of ${space} failed: ${msg.replace(/^paw: /, "")}`);
      return { space, events: [], error: msg };
    }
  };
  return Promise.all(d.spaces().map(one));
}
