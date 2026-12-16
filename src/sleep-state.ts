/**
 * The on-disk state of `paw sleep` — a leaf module (node + remote-mesh.ts only) so addressing.ts can call
 * {@link prepareWake}/{@link clearSleep} without an import cycle.
 *
 * Layout under `$PAW_HOME/spaces/<space>/sleep/`:
 *  - `<name>.json`   the agent is ASLEEP: its seat was despawned, its persona/registry/pin are untouched,
 *                    and the sleep host (inside the mailbox daemon) holds a stand-in presence under its
 *                    name so `cotal_dm("<name>")` still resolves.
 *  - `<name>.waking` the agent is being woken: the stand-in stays up until the new seat is on the mesh,
 *                    then the host forwards the DMs that arrived while it slept.
 *  - `<name>.beacon` the pid of the process holding the stand-in presence (present ⇔ the stand-in is up).
 *  - `<name>.yielded` the pid of that process once its stand-in went `offline` for a wake (the manager
 *                    refuses a hard-pinned spawn while a LIVE presence holds the name). A spawner waits for
 *                    it — {@link awaitStandInYield} — instead of colliding with paw's own stand-in.
 *
 * WHY a stand-in is needed at all (measured on cotal 0.48.1 and 0.58.0, scripts/probe-sleep-dm.ts):
 * every spawn mints a FRESH actor nkey, so a respawned agent listens on a different DM subject than the
 * one it had, and its new durable starts at the stream's activation frontier (SPEC §8). A DM published to
 * the old principal is stored — the DM stream is limits-retained — but nothing will ever read it.
 * Meanwhile a sender whose roster no longer holds the name fails at resolution ("no peer"). So paw must
 * own both the NAME (stand-in presence, stable per-agent actor) and the BACKLOG (re-publish on wake).
 */
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readRemoteMesh } from "./remote-mesh.ts";

export interface SleepRecord {
  name: string;
  folder: string;
  /** When the seat was despawned (ms). */
  since: number;
  /** DM stream last_seq captured BEFORE the sleep decision was read: everything after it on the agent's
   *  old subject or the stand-in's subject is backlog the woken agent is owed. */
  cursorSeq: number;
  /** The despawned incarnation's wire principal `<owner>.<actor>` — DMs from senders still holding its
   *  (offline) roster entry land on its subject, and are forwarded too. */
  lastId?: string;
  /** Why it was put to sleep (for the log and `paw sleep`). */
  reason: string;
  /** Consecutive failed wakes and the last error — after MAX_WAKE_FAILURES the record goes back to
   *  asleep (stand-in re-raised) instead of retrying forever in silence. */
  wakeFailures?: number;
  lastError?: string;
  /** Stream seqs already re-delivered to the woken agent (a retried forward never sends one twice). */
  forwarded?: number[];
  /** REMOTE space only: the manager instance (this machine's) that ran the seat when it was slept. The
   *  sleep host stands in only for a record whose instance is still this machine's (src/hosted.ts). */
  instanceId?: string;
  /** When a wake was asked for (ms) — set by {@link prepareWake}; `paw status` shows how long it has waited. */
  wakeRequestedAt?: number;
}

/** Failed wakes in a row before the agent is put back to sleep and the failure surfaced. */
export const MAX_WAKE_FAILURES = 3;

/** `$PAW_HOME/spaces/<space>/sleep`, without creating it — for readers that must not leave a dir behind. */
export function sleepPath(space: string): string {
  return join(process.env.PAW_HOME?.trim() || join(homedir(), ".paw"), "spaces", space, "sleep");
}

export function sleepDir(space: string): string {
  const dir = sleepPath(space);
  mkdirSync(dir, { recursive: true });
  return dir;
}

const recordPath = (space: string, name: string) => join(sleepDir(space), `${name}.json`);
const wakingPath = (space: string, name: string) => join(sleepDir(space), `${name}.waking`);
const beaconPath = (space: string, name: string) => join(sleepDir(space), `${name}.beacon`);
const yieldedPath = (space: string, name: string) => join(sleepDir(space), `${name}.yielded`);

/** The stand-in's actor token: stable per (space, name) so a re-raised stand-in (mailbox restart) keeps
 *  the same DM subject, NATS-safe (`[A-Za-z0-9_]`, no dashes). */
export function standInActor(space: string, name: string): string {
  return `pawsleep_${createHash("sha256").update(`${space}\0${name}`).digest("hex").slice(0, 24)}`;
}

/**
 * REMOTE (authed) space: a broker-authenticated endpoint's id IS its cred's nkey, so the stand-in's
 * stable actor is a persisted nkey of its own — `sleep/<name>.standin.nkey` (0600, a bearer secret,
 * never printed). Not the agent's identity: the agent's seat nkey is its manager's to mint.
 */
const STANDIN_SUFFIX = ".standin.nkey";
const standInKeyPath = (space: string, name: string) => join(sleepDir(space), `${name}${STANDIN_SUFFIX}`);

function parseStandInIdentity(file: string): { id: string; seed: string } {
  const v = JSON.parse(readFileSync(file, "utf8")) as { id?: unknown; seed?: unknown };
  if (typeof v.id !== "string" || typeof v.seed !== "string") throw new Error(`paw: ${file} is not a {id, seed} identity — delete it to mint a new stand-in`);
  return { id: v.id, seed: v.seed };
}

/** The persisted stand-in identity, or undefined when none was ever minted. A malformed file throws. */
export function readStandInIdentity(space: string, name: string): { id: string; seed: string } | undefined {
  const file = standInKeyPath(space, name);
  return existsSync(file) ? parseStandInIdentity(file) : undefined;
}

/** Persist `fresh` as the stand-in identity unless one exists; returns the one on disk. The file appears
 *  whole (written aside, then hard-linked into place — link refuses to replace one a racer claimed first):
 *  {@link standInIndex} may scan the dir at any moment and must never see a half-written identity. */
export function claimStandInIdentity(space: string, name: string, fresh: { id: string; seed: string }): { id: string; seed: string } {
  const cur = readStandInIdentity(space, name);
  if (cur) return cur;
  const file = standInKeyPath(space, name);
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true }); // a crash between write and link left one behind: never write through it
  writeFileSync(tmp, JSON.stringify(fresh), { mode: 0o600, flag: "wx" });
  try {
    linkSync(tmp, file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return parseStandInIdentity(file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return fresh;
}

const standInIndexes = new Map<string, { mtimeMs: number; byActor: Map<string, string> }>();
const reportedBadStandIns = new Set<string>();

/**
 * Persisted stand-in actor → agent name for `space`, read once and reused until the sleep dir's entries
 * change (its mtime): a name lookup that misses must not re-scan every `*.standin.nkey` (3.9 ms a miss
 * with 200 of them, on the web daemon's loop). A file that will not parse is named on stderr once and
 * left out — it stays broken for its own agent (readStandInIdentity throws there), but must not stop every
 * other id from resolving.
 */
export function standInIndex(space: string): ReadonlyMap<string, string> {
  const dir = sleepPath(space);
  if (!existsSync(dir)) return new Map();
  const mtimeMs = statSync(dir).mtimeMs;
  const hit = standInIndexes.get(space);
  if (hit && hit.mtimeMs === mtimeMs) return hit.byActor;
  const byActor = new Map<string, string>();
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(STANDIN_SUFFIX)) continue;
    const file = join(dir, f);
    try {
      byActor.set(parseStandInIdentity(file).id, f.slice(0, -STANDIN_SUFFIX.length));
    } catch (e) {
      if (!reportedBadStandIns.has(file)) {
        reportedBadStandIns.add(file);
        console.error(`paw: skipping unreadable stand-in identity ${file} (${(e as Error).message}) — delete it to mint a new stand-in`);
      }
    }
  }
  standInIndexes.set(space, { mtimeMs, byActor });
  return byActor;
}

/** The stand-in's actor on `space`: the persisted nkey on a remote space (undefined until minted), the
 *  stable hash on an open mesh. */
export function standInActorFor(space: string, name: string): string | undefined {
  return readRemoteMesh(space) ? readStandInIdentity(space, name)?.id : standInActor(space, name);
}

/**
 * The agent whose stand-in the mesh id `id` is, or undefined. Answered from paw's own record of the
 * stand-in — a persisted nkey `sleep/<name>.standin.nkey` (remote space), else the stable `pawsleep_` hash
 * of a `candidates` name (open mesh: nothing per-name is left on disk once the agent woke) — never from
 * the roster, where a lowered stand-in is gone. A DM "you" sends to a sleeping agent's name lands on its
 * stand-in id and is re-delivered to the woken agent, so this is who it was for. `candidates` is only
 * asked for on a `pawsleep_` id.
 */
export function standInNameOf(space: string, id: string, candidates: () => ReadonlyMap<string, string>): string | undefined {
  const actor = id.slice(id.indexOf(".") + 1);
  if (actor.startsWith("pawsleep_")) return candidates().get(actor);
  return standInIndex(space).get(actor);
}

function parse(file: string): SleepRecord {
  const rec = JSON.parse(readFileSync(file, "utf8")) as SleepRecord;
  if (typeof rec.name !== "string" || typeof rec.folder !== "string" || typeof rec.cursorSeq !== "number") {
    throw new Error(`corrupt sleep record ${file} — fix or delete it`);
  }
  return rec;
}

const parseOpt = (file: string) => (existsSync(file) ? parse(file) : undefined);

function atomicWrite(file: string, rec: SleepRecord): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(rec, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function writeSleepRecord(space: string, rec: SleepRecord): void {
  atomicWrite(recordPath(space, rec.name), rec);
}

export function writeWakingRecord(space: string, rec: SleepRecord): void {
  atomicWrite(wakingPath(space, rec.name), rec);
}

export function readSleepRecord(space: string, name: string): SleepRecord | undefined {
  return parseOpt(recordPath(space, name));
}

export function readWakingRecord(space: string, name: string): SleepRecord | undefined {
  return parseOpt(wakingPath(space, name));
}

export function isAsleep(space: string, name: string): boolean {
  return existsSync(recordPath(space, name));
}

export type SleepState = "asleep" | "waking" | "wake failed" | "sleep record corrupt";

/** What `paw status` shows for an agent paw is holding offline on purpose. A record it cannot read says
 *  so rather than reading as a plain "offline". */
export function sleepState(space: string, name: string): SleepState | undefined {
  try {
    // A `.json` beside a `.waking` is a sleep recorded AFTER that wake was asked for: the agent is asleep,
    // the `.waking` is a leftover the host folds in ({@link foldStaleWaking}).
    const rec = readSleepRecord(space, name);
    if (rec) return rec.lastError ? "wake failed" : "asleep";
    const waking = readWakingRecord(space, name);
    if (waking) return waking.lastError ? "wake failed" : "waking";
    return undefined;
  } catch {
    return "sleep record corrupt";
  }
}

/** Every readable record with `ext`, plus the files that would not parse — one bad file must never take
 *  the sleep host (and with it the mailbox's "you" beacon) down. */
export function scanRecords(space: string, ext: ".json" | ".waking"): { records: SleepRecord[]; bad: string[] } {
  const records: SleepRecord[] = [];
  const bad: string[] = [];
  for (const f of readdirSync(sleepDir(space)).filter((f) => f.endsWith(ext))) {
    try {
      records.push(parse(join(sleepDir(space), f)));
    } catch (e) {
      bad.push(`${f}: ${(e as Error).message}`);
    }
  }
  return { records, bad };
}

export function listSleeping(space: string): SleepRecord[] {
  return scanRecords(space, ".json").records;
}

export function listWaking(space: string): SleepRecord[] {
  return scanRecords(space, ".waking").records;
}

export function clearWaking(space: string, name: string): void {
  rmSync(wakingPath(space, name), { force: true });
}

/** Forget any sleep state for `name` (stop/rm/rename): a DM must not resurrect an agent the operator
 *  stopped, removed or renamed. Returns whether there was any. */
export function clearSleep(space: string, name: string): boolean {
  const had = existsSync(recordPath(space, name)) || existsSync(wakingPath(space, name));
  rmSync(recordPath(space, name), { force: true });
  rmSync(wakingPath(space, name), { force: true });
  return had;
}

/** Record a failed wake. After MAX_WAKE_FAILURES the agent goes back to asleep — the host re-raises its
 *  stand-in so the name stays addressable — and the error stays on the record for `paw status`. */
export function failWake(space: string, name: string, error: string): { failures: number; backToSleep: boolean } {
  const rec = readWakingRecord(space, name);
  if (!rec) return { failures: 0, backToSleep: false };
  const failures = (rec.wakeFailures ?? 0) + 1;
  const next = { ...rec, wakeFailures: failures, lastError: error };
  if (failures >= MAX_WAKE_FAILURES) {
    writeSleepRecord(space, next);
    rmSync(wakingPath(space, name), { force: true });
    return { failures, backToSleep: true };
  }
  writeWakingRecord(space, next);
  return { failures, backToSleep: false };
}

function alive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** pid holding `name`'s stand-in presence, or undefined (a dead holder's file is reaped). */
export function standInHolder(space: string, name: string): number | undefined {
  const file = beaconPath(space, name);
  if (!existsSync(file)) return undefined;
  const pid = Number(readFileSync(file, "utf8").trim());
  if (Number.isInteger(pid) && alive(pid)) return pid;
  rmSync(file, { force: true });
  return undefined;
}

export function markStandIn(space: string, name: string, up: boolean): void {
  rmSync(yieldedPath(space, name), { force: true }); // a raised stand-in holds the name; a lowered one has none to yield
  if (up) writeFileSync(beaconPath(space, name), `${process.pid}\n`);
  else rmSync(beaconPath(space, name), { force: true });
}

/** Pure: one record owing the backlog of both — the EARLIER cursor (everything after it is still owed)
 *  and every seq either already forwarded (never sent twice). `next` supplies the rest. */
export function mergeBacklog(prior: SleepRecord, next: SleepRecord): SleepRecord {
  const forwarded = [...new Set([...(prior.forwarded ?? []), ...(next.forwarded ?? [])])].sort((a, b) => a - b);
  return { ...next, cursorSeq: Math.min(prior.cursorSeq, next.cursorSeq), ...(forwarded.length ? { forwarded } : {}) };
}

/**
 * Record `seqs` as handed over (never forwarded again) on whichever record holds `name`'s backlog NOW: the `.waking` of
 * the wake in progress, else the sleep record a re-sleep folded it into mid-forward — the forward used to rewrite a
 * `.waking` the re-sleep had just removed, and the next wake re-sent what had already gone (chaos round 2 B4 `4-twice`).
 * Returns which record took them, or undefined when neither exists.
 */
export function addForwarded(space: string, name: string, seqs: number[]): "waking" | "asleep" | undefined {
  const add = (rec: SleepRecord): SleepRecord => ({ ...rec, forwarded: [...new Set([...(rec.forwarded ?? []), ...seqs])].sort((a, b) => a - b) });
  const waking = readWakingRecord(space, name);
  if (waking) {
    writeWakingRecord(space, add(waking));
    return "waking";
  }
  const asleep = readSleepRecord(space, name);
  if (asleep) {
    writeSleepRecord(space, add(asleep));
    return "asleep";
  }
  return undefined;
}

/**
 * A `.waking` with a `.json` beside it: the agent was slept again after that wake was asked for (the
 * live team2027 fly/vercel state, 2026-11-05 — a wake the host never finished, then a later sleep). The
 * `.json` is the truth; the `.waking` is folded into it (its backlog stays owed) and removed. Returns
 * whether there was one. A record that won't parse throws — never silently dropped.
 */
export function foldStaleWaking(space: string, name: string): boolean {
  const waking = readWakingRecord(space, name);
  const rec = readSleepRecord(space, name);
  if (!waking || !rec) return false;
  writeSleepRecord(space, mergeBacklog(waking, rec));
  rmSync(wakingPath(space, name), { force: true });
  return true;
}

/**
 * Called by `ensureAgentSpawned` BEFORE it spawns: if `name` is asleep, flip it to waking (stamped with
 * when). The stand-in stays UP until the new seat reaches the mesh (the host lowers it then), so the name
 * never goes dead during the boot; DMs arriving meanwhile land on the stand-in and are forwarded. The
 * spawner must then wait for the host to YIELD the name ({@link awaitStandInYield}). Returns whether a
 * wake is in progress.
 */
export function prepareWake(space: string, name: string): boolean {
  const rec = readSleepRecord(space, name);
  if (rec) {
    const waking = readWakingRecord(space, name);
    writeWakingRecord(space, { ...(waking ? mergeBacklog(waking, rec) : rec), wakeRequestedAt: Date.now() });
    rmSync(recordPath(space, name), { force: true });
  }
  return existsSync(wakingPath(space, name));
}

/** The host's ack that `name`'s stand-in went offline for a wake (or clears it). */
export function markYielded(space: string, name: string, on: boolean): void {
  if (on) writeFileSync(yieldedPath(space, name), `${process.pid}\n`);
  else rmSync(yieldedPath(space, name), { force: true });
}

/** Who holds `name`'s stand-in and whether THAT holder has yielded it. An ack from another pid (a host
 *  that has since restarted) means nothing. */
export function standInYield(space: string, name: string): { holder?: number; yielded: boolean } {
  const holder = standInHolder(space, name);
  if (holder === undefined) return { yielded: false };
  const file = yieldedPath(space, name);
  const ack = existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : undefined;
  return { holder, yielded: ack === holder };
}

/**
 * Wait until no stand-in holds `name`, or its holder has yielded it. `{ holder, yielded: false }` after
 * `timeoutMs` means the sleep host never answered — spawning then collides with paw's OWN stand-in
 * ("hard-pinned name already held by a live incarnation"), so the caller must fail loud, not spawn.
 */
export async function awaitStandInYield(space: string, name: string, timeoutMs: number, stepMs = 250): Promise<{ holder?: number; yielded: boolean }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const y = standInYield(space, name);
    if (y.holder === undefined || y.yielded || Date.now() >= deadline) return y;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Append one line to the space's sleep log — every sleep and wake is recorded with its reason. */
export function sleepLog(space: string, line: string): void {
  const file = join(sleepPath(space), "..", "sleep.log");
  writeFileSync(file, `${new Date().toISOString()} ${line}\n`, { flag: "a" });
  console.error(`paw sleep: ${line}`);
}
