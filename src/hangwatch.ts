/**
 * The keeper's hang watch: on every `paw global` tick, probe the control rail of every manager THIS home
 * runs on this machine, keep the streak of unanswered probes in `spaces/<s>/hangwatch.json`, and when a
 * streak is sustained tell the operator ONCE — the keeper's log line, a desktop notification and a mesh DM
 * from the peer `keeper` to every human peer on the space's roster (a headless machine's screen reaches
 * nobody), each channel retried until it lands; from then on a row in `paw status --problems`, `paw doctor`
 * and ensure()'s "isn't answering" error — naming the exact restart command. One line again when the streak
 * ends. The rules (why 10 minutes of silence, not a probe count, why a starved host's misses don't count, why an unreachable
 * broker says nothing, when a blind watch is said) are in src/hang-state.ts.
 *
 * It NEVER restarts, stops, interrupts or signals anything: probing is one read-only `ps`.
 *
 * Bounded, because a hung tick happened before (2026-10-29, the mini's keeper sat 2.5 days on a stalled
 * remote connect): every probe races a hard cap ({@link PROBE_CAP_MS}), probes of different spaces run
 * concurrently, and the control handle is closed without being awaited — the tick `process.exit`s anyway.
 *
 * Which managers: `managerMatchPattern` — the space-exact command signature ensure() itself trusts, never a
 * recorded pid; a `pgrep`/`ps` that fails is an error, never "gone" — filtered to THIS PAW_HOME
 * (`managerOwnerHome`: the release path, else the process's environment). Another home's manager on the same space name is not ours to judge; one whose home can't
 * be read is said in the log and left alone.
 */
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpus, loadavg } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { CotalEndpoint, DEV_OWNER, type Presence } from "@cotal-ai/core";
import { humanEndpointAuth, senderEndpointAuth, spaceDir, stableHumanId, stableSenderId } from "./addressing.ts";
import { spaceDirs } from "./boot-live.ts";
import { connectVerdict, diagnoseConnect } from "./connect-diag.ts";
import { ManagerControl } from "./control.ts";
import { outsideGuiSession } from "./gui-session.ts";
import { machineName } from "./host-stamp.ts";
import { withFileLockAsync } from "./lock.ts";
import { draftDm, publishDraft } from "./mesh-publish.ts";
import { presenceLive } from "./roster.ts";
import {
  blindSay,
  blindStatePath,
  blindStep,
  clearBlindState,
  clearHangState,
  hangGone,
  hangMeshText,
  hangSay,
  hangStatePath,
  hangStep,
  pendingTells,
  readBlindState,
  readHangState,
  setAsideRecord,
  TELL_TRIES,
  toldChannels,
  writeBlindState,
  writeHangState,
  type BlindState,
  type HangEvent,
  type HangState,
  type ProbeVerdict,
  type TellChannel,
} from "./hang-state.ts";
import { managerMatchPattern, managerOwnerHome, PGREP_MATCH, pawHomeDir, sameHome } from "./lifecycle.ts";
import { PS_ENV } from "./ps-env.ts";
import { pawServer } from "./server.ts";
import { reasonOf, reasonWord } from "./ux.ts";
import { humanPeer } from "./names.ts";
import { readLedger } from "./peer-ledger.ts";

/** The describe + contract fetch the probe allows (control.ts' own patient default). */
export const PROBE_RESOLVE_MS = 10_000;
/** The `ps` itself. With the resolve, 20s — ensure()'s readiness window (MANAGER_READY_MS). */
export const PROBE_PS_MS = 10_000;
/** A `ps` / `pgrep` of the manager processes. */
export const LIST_MS = 5_000;
/** The mesh report: connect, read the roster, one DM per human peer. */
export const TELL_CAP_MS = 20_000;
/** The peer the keeper's mesh reports come from. */
export const KEEPER_PEER = "keeper";
/** Per space, one sweep at a time; a lock older than this is a crashed keeper's (a sweep is ≤ ~60s). */
export const SWEEP_LOCK_STALE_MS = 5 * 60_000;
/** Each step of the broker check (DNS, TCP, INFO, TLS). */
export const BROKER_STEP_MS = 3_000;
/** The whole probe of one space, whatever hangs inside it. */
export const PROBE_CAP_MS = 30_000;

/** Reason words about the way to the broker (the link dropped mid-probe): such a miss says nothing about the manager. */
const TRANSPORT_WORDS = new Set(["connection refused", "no route", "dns failed", "hung up", "reconnecting"]);

/** A failed probe `ps` — control.ts' `ManagerReply`: `unanswered` = cotal's EP_UNANSWERED marker was on it. */
export type ProbeReply = { ok: boolean; error?: string; code?: string; unanswered?: { command: string | undefined } };

/** A failed `ps` reply as a verdict — the restart judge's rule (src/manager-verdict.ts classifyPsMiss): only cotal's
 *  EP_UNANSWERED marker is evidence of silence. With it, the `ps` (or the describe resolving it) ran to its deadline, or
 *  nothing serves the manager's rails — `silent`: a manager still redialling after a broker restart misses like that
 *  too, which the judge waits out for its rejoin window (MANAGER_REJOIN_MS, 80s); a streak is ten minutes. Without it: the
 *  link's words are `unreachable`, a refusal of the probe's credentials or permissions is `blind` (the broker answered:
 *  the watch can't judge, never a hang), and anything else — a reply the manager sent with an error, a contract or
 *  digest mismatch, `not-found`, a local resolve error, no reason at all — is `unknown`: reading those as silence
 *  reported a manager that was answering as hung. Pure. */
export function classifyMiss(r: Omit<ProbeReply, "ok">): ProbeVerdict {
  if (r.unanswered) {
    const what = r.unanswered.command === "describe" ? "the describe" : (r.unanswered.command ?? "the request");
    if (r.code === "unavailable") return { kind: "silent", why: "no responder on its rails" };
    if (r.code === "deadline-exceeded") return { kind: "silent", why: `no answer to ${what}` };
    return { kind: "unknown", why: `${what} went unanswered with code ${r.code ?? "none"} — not a timeout` };
  }
  const error = r.error?.trim() ?? "";
  if (!error) return { kind: "unknown", why: "the probe failed and gave no reason" };
  const text = error.replace(/^paw: /, "");
  const word = reasonWord(text);
  if (word && TRANSPORT_WORDS.has(word)) return { kind: "unreachable", why: word };
  if (word === "rejected credentials") return { kind: "blind", why: word };
  // paw's own errors are sentences: their first clause, not reasonOf's first three words.
  const why = word ?? (text === error ? reasonOf(text) : text.split(/ — |\n| \(/)[0]!.trim().slice(0, 100));
  return { kind: "unknown", why: `${why}${r.code && why !== r.code ? ` (${r.code})` : ""} — an error, not silence` };
}

export interface ProbeDeps {
  /** true = the broker answers; a string = why it doesn't. Throws only when the server can't be checked at all. */
  broker: (server: string) => Promise<true | string>;
  /** One `ps` on the manager's control rail. */
  ps: (space: string, server: string) => Promise<ProbeReply>;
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

/** One probe: the manager's `ps`; only a MISS asks the broker, and a broker that doesn't answer makes the miss
 *  `unreachable` (it says nothing about the manager). Never outlives `capMs`. A `ps` still running at the cap outlived its
 *  own deadlines (resolve + `ps`, 20s): paw's side is stuck, which says nothing about the manager — `unknown`; a manager
 *  that doesn't answer is the marker's `silent`, inside them. The broker check went FIRST until 2026-12-08: a raw TCP +
 *  TLS dial per space per tick that never sent CONNECT — one more connection a minute per keeper on the shared broker,
 *  logged there as a TLS handshake EOF (~2/min on team2027) — to learn nothing a `ps` that answers hasn't. */
export async function probeManager(space: string, server: string, deps: ProbeDeps = realProbeDeps): Promise<ProbeVerdict> {
  let stage: "broker" | "manager" = "manager";
  const secs = `${Math.round(deps.capMs / 1000)}s`;
  const run = (async (): Promise<ProbeVerdict> => {
    const t0 = Date.now();
    const r = await deps.ps(space, server);
    if (r.ok) return { kind: "answered", ms: Date.now() - t0 };
    stage = "broker";
    const b = await deps.broker(server);
    return b !== true ? { kind: "unreachable", why: b } : classifyMiss(r);
  })();
  run.catch(() => {}); // a rejection after the cap won must not become an unhandled one
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<ProbeVerdict>((resolve) => {
    timer = setTimeout(
      () =>
        resolve(
          stage === "broker"
            ? { kind: "unreachable", why: `no answer from the broker in ${secs}` }
            : { kind: "unknown", why: `the probe's ps didn't finish in ${secs}, past its own deadlines — not the manager's silence` },
        ),
      deps.capMs,
    );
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

/** One process's command line (`env` adds its environment); undefined = no such process. A `ps` that
 *  failed, timed out or was killed THROWS — "couldn't look" is never "it exited". */
function psLine(pid: number, env: boolean): string | undefined {
  const r = spawnSync("ps", [...(env ? PS_ENV : []), "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: LIST_MS, maxBuffer: 16 * 1024 * 1024 });
  const out = typeof r.stdout === "string" ? r.stdout.trim() : "";
  if (r.error) throw new Error(`ps of pid ${pid} failed (${r.error.message})`);
  if (r.signal) throw new Error(`ps of pid ${pid} was stopped by ${r.signal} (over ${LIST_MS / 1000}s)`);
  if (r.status === 0 && out) return out;
  if (r.status === 1 && !out) return undefined;
  throw new Error(`ps of pid ${pid} exited ${r.status}${r.stderr?.trim() ? `: ${r.stderr.trim()}` : ""}`);
}

/** Every pid whose command carries `space`'s manager signature. `pgrep` exits 1 for none; anything else
 *  that isn't a listing THROWS (lifecycle's own pgrep reads a failure as "none" — here that would be a
 *  made-up "the manager is gone"). */
export function listManagerPids(space: string): number[] {
  const r = spawnSync("pgrep", [...PGREP_MATCH, managerMatchPattern(space)], { encoding: "utf8", timeout: LIST_MS });
  if (r.error) throw new Error(`couldn't list ${space}'s manager processes (pgrep: ${r.error.message})`);
  if (r.signal) throw new Error(`couldn't list ${space}'s manager processes (pgrep stopped by ${r.signal}, over ${LIST_MS / 1000}s)`);
  if (r.status === 1) return [];
  if (r.status !== 0) throw new Error(`couldn't list ${space}'s manager processes (pgrep exited ${r.status}${r.stderr?.trim() ? `: ${r.stderr.trim()}` : ""})`);
  return r.stdout
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
}

export function ownManagers(space: string, home = pawHomeDir(), list: (space: string) => number[] = listManagerPids): Managers {
  const out: Managers = { ours: [], unknown: [] };
  for (const pid of list(space)) {
    try {
      const cmd = psLine(pid, false);
      if (cmd === undefined) continue; // `ps` looked and it's gone: exited since the pgrep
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

/** The human peers on a roster: live endpoint presences — the mailbox beacon / chat of each machine's
 *  operator (no role), cotal's operator console (`operator`) — one per id. Infra endpoints carry a role
 *  (the manager's `manager`, provisioners); paw's own tool endpoints (`paw-*`) and the keeper itself are
 *  not humans either. Pure. */
export function humanPeers(roster: Presence[], now: number): Array<{ id: string; name: string }> {
  const out = new Map<string, string>();
  for (const p of roster) {
    const name = p.card.name;
    const role = p.card.role;
    if (p.card.kind !== "endpoint" || (role !== undefined && role !== "operator") || !name || name === KEEPER_PEER || name.startsWith("paw-") || !presenceLive(p, now)) continue;
    out.set(p.card.id, name);
  }
  return [...out].map(([id, name]) => ({ id, name }));
}

/** `humans` plus this home's own human peer when it isn't among them: its inbox stream holds a DM while its mailbox is
 *  off the roster. Pure. */
export function withOwnHuman(humans: Array<{ id: string; name: string }>, own: { id: string; name: string } | undefined): Array<{ id: string; name: string }> {
  return own && !humans.some((h) => h.id === own.id) ? [...humans, own] : humans;
}

/** `humans` plus every peer in `also` that isn't among them (the peers a hang report reached, for its end). Pure. */
export function withPeers(humans: Array<{ id: string; name: string }>, also: Array<{ id: string; name: string }>): Array<{ id: string; name: string }> {
  const out = [...humans];
  for (const p of also) if (!out.some((h) => h.id === p.id)) out.push(p);
  return out;
}

/** This home's own human peer, when paw can name its wire id without the roster: on an open mesh the mailbox's card id
 *  is the persisted `human.id` under cotal's dev owner (never minted here — no file, no human yet); on an authed or
 *  remote space the newest id the peer ledger saw under this home's human name. */
async function ownHuman(space: string): Promise<{ id: string; name: string } | undefined> {
  const name = humanPeer(space);
  if ((await humanEndpointAuth(space, "operator")).creds === undefined) return existsSync(join(spaceDir(space), "human.id")) ? { id: `${DEV_OWNER}.${stableHumanId(space)}`, name } : undefined;
  let best: { id: string; last: number } | undefined;
  for (const [id, e] of Object.entries(readLedger(space))) if (e.name === name && (!best || e.last > best.last)) best = { id, last: e.last };
  return best ? { id: best.id, name } : undefined;
}

/**
 * The mesh report: a DM from the peer `keeper` to every human peer on `space`'s roster, so the operator's
 * chat/inbox on ANY machine sees what this machine's keeper saw (the mini is headless: its desktop
 * notification reaches nobody) — and always to THIS home's own human, on the roster or not: right after a broker
 * outage the mailbox's "you" was still re-registering, the report reached only "observer", and "you" never got it
 * (chaos B8 `1-inbox-reports`, 2026-12-05) — and to every peer in `also` (a report's recipients, for its end).
 * Returns who was told; throws when nobody could be — never a silent no-op. Bounded by {@link TELL_CAP_MS}; the
 * handle's close is never awaited.
 */
export async function tellHumans(space: string, server: string, text: string, ids: Record<string, string> = {}, also: Array<{ id: string; name: string }> = [], capMs = TELL_CAP_MS): Promise<Array<{ id: string; name: string }>> {
  const auth = await senderEndpointAuth(space, KEEPER_PEER);
  const card = auth.creds ? { name: KEEPER_PEER, kind: "endpoint" as const } : { name: KEEPER_PEER, kind: "endpoint" as const, id: stableSenderId(space, KEEPER_PEER) };
  const ep = new CotalEndpoint({ space, servers: server, ...auth, card, channels: [], registerPresence: false, consume: false, watchPresence: true });
  ep.on("error", () => {});
  const run = (async () => {
    await ep.start();
    const snap = await ep.waitForPresenceSnapshot(5_000);
    const humans = withPeers(withOwnHuman(humanPeers(ep.getRoster(), Date.now()), await ownHuman(space)), also);
    if (!humans.length) throw new Error(snap === "timeout" ? "the roster didn't load in 5s" : "no human peer is online on the mesh");
    for (const h of humans) {
      ids[h.id] ??= randomUUID(); // recorded BEFORE the publish: a retry of a try that may have landed reuses it
      await publishDraft(ep, { ...draftDm(ep, h.id, text), id: ids[h.id] });
    }
    return humans;
  })();
  run.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer from the mesh in ${Math.round(capMs / 1000)}s`)), capMs);
  });
  try {
    return await Promise.race([run, cap]);
  } finally {
    clearTimeout(timer);
    void ep.stop().catch(() => {});
  }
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
  /** The mesh report ({@link tellHumans}) to the roster's humans and `also`: who was told. */
  tell: (space: string, server: string, text: string, ids: Record<string, string>, also: Array<{ id: string; name: string }>) => Promise<Array<{ id: string; name: string }>>;
  /** This machine's name in `space` — the mesh report says where the restart runs. */
  machine: (space: string) => string;
  log: (line: string) => void;
}

export interface SweepResult {
  space: string;
  verdict?: ProbeVerdict;
  events: HangEvent[];
  error?: string;
  /** Another sweep held this space's lock: nothing was read or written. */
  skipped?: true;
}

/** The spaces whose manager this sweep found `silent` (the broker answered, the manager didn't), with why. Pure. */
export function silentSpaces(results: SweepResult[]): Map<string, string> {
  return new Map(results.flatMap((r) => (r.verdict?.kind === "silent" ? [[r.space, r.verdict.why] as const] : [])));
}

const CHANNEL_TEXT: Record<TellChannel, string> = { desktop: "the desktop notification", mesh: "the mesh report" };

/**
 * One keeper pass over every space dir of this home. Spaces are probed concurrently; a failure in one is
 * its log line and its `error`, never the others'. Per space ONE sweep at a time (`hangwatch.lock`, not
 * waited for: a busy space is skipped this tick). Writes only `spaces/<s>/hangwatch*.json`.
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
    tell: (s, server, text, ids, also) => tellHumans(s, server, text, ids, also),
    machine: (s) => machineName(s),
    log: (l) => console.error(l),
    ...partial,
    home,
  };
  const notify = (title: string, body: string, what: string): void => {
    try {
      d.notify(title, body);
    } catch (err) {
      d.log(`paw keeper: couldn't show the desktop notification (${(err as Error).message}) — the line above is ${what}`);
    }
  };

  /** A record that doesn't read is moved aside and said ONCE (log + desktop) — never a per-tick log line that blinds the watch for good. */
  const readOrSetAside = <T>(space: string, read: () => T | undefined, path: string): T | undefined => {
    try {
      return read();
    } catch (e) {
      const to = setAsideRecord(path, d.now());
      const msg = (e as Error).message.replace(/^paw: /, "").replace(/ — delete it to reset$/, "");
      d.log(`paw keeper: ⚠ ${msg} — moved it to ${to}; the hang watch of ${space} starts fresh`);
      notify(`paw: ${space}'s hang watch record was unreadable`, `moved to ${to}; watching from scratch`, "the report");
      return undefined;
    }
  };

  /** Try one channel for `e`; true when it landed. */
  const send = async (space: string, c: TellChannel, e: HangEvent, now: number, ids: Record<string, string> = {}): Promise<{ ok: true; to?: Record<string, string> } | { ok: false; why: string }> => {
    try {
      if (c === "desktop") {
        const n = hangSay(e, now).notify;
        if (!n) throw new Error(`paw: no notification for a ${e.kind} event`);
        d.notify(n.title, n.body);
        return { ok: true };
      }
      const text = hangMeshText(e, now, d.machine(space));
      if (!text) throw new Error(`paw: no mesh report for a ${e.kind} event`);
      const also = Object.entries(e.state.told?.mesh?.to ?? {}).map(([id, name]) => ({ id, name }));
      const who = await d.tell(space, d.server(space), text, ids, e.kind === "ended" ? also : []);
      d.log(`paw keeper: ${e.kind === "alert" ? "the report" : "its end"} reached ${[...new Set(who.map((h) => h.name))].join(", ")} on the mesh (as "${KEEPER_PEER}")`);
      return { ok: true, to: Object.fromEntries(who.map((h) => [h.id, h.name])) };
    } catch (err) {
      return { ok: false, why: (err as Error).message.replace(/^paw: /, "") };
    }
  };

  /** The report's channels that haven't landed: retried every tick until they do or {@link TELL_TRIES}. The
   *  mesh only after a `silent` verdict — the broker just answered. Mutates `s.told`. */
  const deliver = async (s: HangState, verdict: ProbeVerdict | undefined, now: number): Promise<void> => {
    const alert: HangEvent = { kind: "alert", state: s };
    for (const c of pendingTells(s)) {
      if (c === "mesh" && verdict?.kind !== "silent") continue;
      const prev = s.told?.[c];
      const ids = { ...prev?.ids };
      const r = await send(s.space, c, alert, now, ids);
      const tries = (prev?.tries ?? 0) + 1;
      const kept = Object.keys(ids).length ? { ids } : {};
      s.told = { ...s.told, [c]: r.ok ? { at: now, tries, ...(r.to ? { to: r.to } : {}) } : { tries, why: r.why, ...kept } };
      if (r.ok) continue;
      if (tries === 1) d.log(`paw keeper: couldn't send ${CHANNEL_TEXT[c]} for ${s.space} (${r.why}) — retrying each tick, up to ${TELL_TRIES} times`);
      else if (tries >= TELL_TRIES) d.log(`paw keeper: gave up on ${CHANNEL_TEXT[c]} for ${s.space} after ${tries} tries (last: ${r.why}) — the ✕ line above is the report`);
    }
  };

  /** Each event's log line; a reported streak's end also goes, once, to the channels its report reached. */
  const say = async (events: HangEvent[], now: number): Promise<void> => {
    for (const e of events) {
      d.log(hangSay(e, now).log);
      if (e.kind !== "ended") continue;
      for (const c of toldChannels(e.state)) {
        const r = await send(e.state.space, c, e, now);
        if (!r.ok) d.log(`paw keeper: couldn't send ${CHANNEL_TEXT[c]} of that (${r.why}) — the line above is the report`);
      }
    }
  };

  const blind = (space: string, prev: BlindState | undefined, verdict: ProbeVerdict, now: number): void => {
    const { next, events } = blindStep(prev, { space, verdict, now });
    if (next) writeBlindState(next, d.home);
    else if (prev) clearBlindState(space, d.home);
    for (const e of events) {
      const say = blindSay(e, now);
      d.log(say.log);
      if (say.notify) notify(say.notify.title, say.notify.body, "the report");
    }
  };

  const watch = async (space: string): Promise<SweepResult> => {
    const prev = readOrSetAside(space, () => readHangState(space, d.home), hangStatePath(space, d.home));
    const prevBlind = readOrSetAside(space, () => readBlindState(space, d.home), blindStatePath(space, d.home));
    const m = d.managers(space);
    for (const u of m.unknown) d.log(`paw keeper: not watching ${space}'s manager pid ${u.pid} — ${u.why.replace(/^paw: /, "")}`);
    // A pid of the streak that couldn't be looked at is neither gone nor replaced: this tick judges nothing.
    const unsure = prev?.pids.filter((p) => m.unknown.some((u) => u.pid === p)) ?? [];
    if (unsure.length) {
      d.log(`paw keeper: hang watch of ${space} skipped this tick — couldn't look at pid ${unsure.join(", ")}; the record is kept`);
      return { space, events: [] };
    }
    if (!m.ours.length) {
      const events = hangGone(prev);
      if (prev) clearHangState(space, d.home);
      if (prevBlind) clearBlindState(space, d.home);
      await say(events, d.now());
      return { space, events };
    }
    const verdict = await d.probe(space, d.server(space));
    const now = d.now();
    blind(space, prevBlind, verdict, now);
    const { next, events } = hangStep(prev, { space, pids: m.ours, verdict, now, load: d.load(), cores: d.cores });
    // Written before anything is sent: a tick that dies mid-send must not report the streak a second time.
    if (next) writeHangState(next, d.home);
    else if (prev) clearHangState(space, d.home);
    await say(events, now);
    if (next && pendingTells(next).length) {
      await deliver(next, verdict, now);
      writeHangState(next, d.home);
    }
    return { space, verdict, events };
  };

  const one = async (space: string): Promise<SweepResult> => {
    let entered = false;
    try {
      mkdirSync(join(d.home, "spaces", space), { recursive: true });
      return await withFileLockAsync(
        join(d.home, "spaces", space, "hangwatch.lock"),
        () => {
          entered = true;
          return watch(space);
        },
        { maxWaitMs: 0, staleMs: SWEEP_LOCK_STALE_MS },
      );
    } catch (e) {
      const msg = (e as Error).message;
      if (!entered && /acquiring lock/.test(msg)) return { space, events: [], skipped: true };
      d.log(`paw keeper: hang watch of ${space} failed: ${msg.replace(/^paw: /, "")}`);
      return { space, events: [], error: msg };
    }
  };
  return Promise.all(d.spaces().map(one));
}
