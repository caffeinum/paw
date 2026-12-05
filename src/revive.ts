/**
 * `paw restart`'s revive list — the agents that were live when it began, written to disk BEFORE the
 * manager bounce despawns them, so a restart that fails half-way can still be finished.
 *
 * The 2026-10-26 incident (team2027, a remote fly broker): `paw restart --space team2027` despawned
 * queue-ea, stopped the old manager, hit a broker stall (`could not acquire the manager lease …:
 * timeout`) and exited 1. The names it meant to revive lived only in that process's memory, so the
 * re-run two hours later started a manager and brought nobody back — the operator had to know to
 * `paw start queue-ea`.
 *
 * Now: `spaces/<s>/restart-revive.json` = `{ space, at, names }`. A successful restart revives the
 * names and deletes it. A failed one leaves it and says how to finish. The next `paw restart` merges it
 * into its own list; the next ensure() that brings the manager up revives it (both under one lock, so
 * one process does it). A list older than {@link REVIVE_FRESH_MS} is dropped, said out loud — it
 * predates whatever the operator has done since. Only the listed agents, through the usual wake gate
 * (ensureAgentSpawned: a live agent is reused, a live-but-stuck seat is never restarted without consent).
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { ensureAgentSpawned, folderForName, psRowRunning } from "./addressing.ts";
import { withManagerControl } from "./control.ts";
import { awaitSpawnHeadroom } from "./pacing.ts";
import { pawServer } from "./server.ts";
import { withFileLockAsync } from "./lock.ts";
import { codeRootFromCommand, describeCodeRoot } from "./manager-features.ts";
import { daemonRoot } from "./release.ts";
import { mailboxProcs, managerProcs, pawHomeDir, reviveListPath, type DespawnTarget } from "./lifecycle.ts";
import { pidAlive } from "./seat-witness.ts";

export const REVIVE_FRESH_MS = 24 * 60 * 60 * 1000;

export interface ReviveList {
  space: string;
  at: string;
  names: string[];
}

/** The list on disk, or undefined when there is none. A malformed file throws: it was written by paw. */
export function readReviveList(space: string): ReviveList | undefined {
  const p = reviveListPath(space);
  if (!existsSync(p)) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new Error(`paw: ${p} is not valid JSON (${(e as Error).message}) — it lists the agents a failed restart left down; fix or remove it`);
  }
  const l = v as Partial<ReviveList>;
  if (l?.space !== space || typeof l.at !== "string" || Number.isNaN(Date.parse(l.at)) || !Array.isArray(l.names) || !l.names.every((n) => typeof n === "string"))
    throw new Error(`paw: ${p} is not a revive list for space ${space} ({space, at, names}) — fix or remove it`);
  return l as ReviveList;
}

export function isFresh(list: ReviveList, now = Date.now()): boolean {
  return now - Date.parse(list.at) < REVIVE_FRESH_MS;
}

export function clearReviveList(space: string): void {
  rmSync(reviveListPath(space), { force: true });
}

/** A fresh pending list's names; a stale one is removed and said (never silently revived or dropped). */
export function pendingNames(space: string, now = Date.now(), say: (l: string) => void = (l) => console.error(l)): string[] {
  const list = readReviveList(space);
  if (!list) return [];
  if (isFresh(list, now)) return list.names;
  say(`paw: dropping a revive list from ${list.at} (older than ${REVIVE_FRESH_MS / 3_600_000}h): ${list.names.join(", ") || "(empty)"} — \`paw start <name>\` if any should still run`);
  clearReviveList(space);
  return [];
}

/** Write `names` ∪ the fresh pending list (order kept, pending first). Nothing to revive → no file. */
export function writeReviveList(space: string, names: string[], now = new Date()): ReviveList | undefined {
  const merged = [...new Set([...pendingNames(space, now.getTime()), ...names])];
  if (!merged.length) {
    clearReviveList(space);
    return undefined;
  }
  const list: ReviveList = { space, at: now.toISOString(), names: merged };
  const p = reviveListPath(space);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(list, null, 2) + "\n");
  renameSync(tmp, p);
  return list;
}

/** Take `name` out of a pending revive list (`paw archive`): a retired agent is owed no revival, and one left
 *  listed would make the next revive pass fail loud on "no folder registered". Returns whether it was listed;
 *  an emptied list is removed. The caller refuses while a restart is in flight (it holds the list). */
export function dropFromReviveList(space: string, name: string): boolean {
  const list = readReviveList(space);
  if (!list || !list.names.includes(name)) return false;
  const names = list.names.filter((n) => n !== name);
  if (!names.length) {
    clearReviveList(space);
    return true;
  }
  const p = reviveListPath(space);
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...list, names }, null, 2) + "\n");
  renameSync(tmp, p);
  return true;
}

/** Which of the seats a bounce despawns come back: every one whose process was running, mesh presence
 *  or not (an off-mesh seat is still up — see psRowRunning). A seat whose process had already exited
 *  is left down — the operator stopped it, or it died — and NAMED, never silently dropped. Pure. */
export function revivalPlan(rows: Array<Pick<DespawnTarget, "name" | "status" | "mesh">>): { revive: string[]; down: Skipped[] } {
  const revive: string[] = [];
  const down: Skipped[] = [];
  for (const r of rows) {
    if (psRowRunning(r)) revive.push(r.name);
    else down.push({ name: r.name, why: `its process had already exited before the restart (status=${r.status ?? "?"}, mesh=${r.mesh ?? "?"})` });
  }
  return { revive: [...new Set(revive)], down };
}

/** The seats the ps-refused witness saw under a manager the restart has now stopped (src/seat-witness.ts) that still run:
 *  spared by the stop, unmanaged, their sessions held — reviving one would be refused as a second writer and fail the whole
 *  restart. Waits up to `waitMs` for the rest to go (a pty seat's pty closes with its manager), then takes the survivors off
 *  the revive list and returns them for the caller to say. */
export async function takeSparedOffList(
  space: string,
  witnessed: ReadonlyArray<{ name: string; pids: number[] }>,
  d: { alive: (pid: number) => boolean; waitMs: number; sleep: (ms: number) => Promise<void>; drop: (space: string, name: string) => boolean } = {
    alive: pidAlive,
    waitMs: 5_000,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    drop: dropFromReviveList,
  },
): Promise<Array<{ name: string; pids: number[] }>> {
  const live = () => witnessed.map((s) => ({ name: s.name, pids: s.pids.filter((p) => d.alive(p)) })).filter((s) => s.pids.length > 0);
  for (let waited = 0; live().length && waited < d.waitMs; waited += 200) await d.sleep(200);
  const spared = live();
  for (const s of spared) d.drop(space, s.name);
  return spared;
}

/** Whether `paw restart` ever read who was live: a failed read is "unknown", never "nobody". */
export type LiveSet = { known: true } | { known: false; why: string };

/** Accumulates `paw restart`'s revive decision across its two looks at the manager (the capture before
 *  the bounce and the despawn's own rows — or the process table's seats when the despawn's ps refused),
 *  keeping the on-disk list a superset of everything despawned that was running. A name seen running in
 *  either look is owed a revive. */
export class RevivalLedger {
  private readonly owed = new Set<string>();
  private readonly downs = new Map<string, string>();
  private readonly space: string;
  private readonly write: typeof writeReviveList;
  private read = false;
  private unreadWhy: string | undefined;
  constructor(space: string, write: typeof writeReviveList = writeReviveList) {
    this.space = space;
    this.write = write;
  }

  /** Fold `rows` in and rewrite the list (merged with any pending one). Returns the names now owed. */
  record(rows: Array<Pick<DespawnTarget, "name" | "status" | "mesh">>): string[] {
    this.read = true;
    const plan = revivalPlan(rows);
    for (const n of plan.revive) this.owed.add(n);
    for (const d of plan.down) this.downs.set(d.name, d.why);
    return this.write(this.space, [...this.owed])?.names ?? [];
  }

  /** A look that failed: kept as the reason, unless another look read the live set. */
  unread(why: string): void {
    this.unreadWhy ??= why;
  }

  liveSet(): LiveSet {
    return this.read ? { known: true } : { known: false, why: this.unreadWhy ?? "no look at the manager was made" };
  }

  /** Seats seen ONLY as exited — left down on purpose, said by name. */
  leftDown(): Skipped[] {
    return [...this.downs].filter(([n]) => !this.owed.has(n)).map(([name, why]) => ({ name, why }));
  }
}

/** One process at a time revives a list. `wait: false` (ensure()) skips when another holds it. */
export async function withReviveLock<T>(space: string, fn: () => Promise<T>, wait: boolean): Promise<T | undefined> {
  const path = `${reviveListPath(space)}.lock`;
  const opts = { maxWaitMs: wait ? 15 * 60_000 : 0, staleMs: 2 * 60 * 60_000 };
  try {
    return await withFileLockAsync(path, fn, opts);
  } catch (e) {
    if (!wait && /timed out after \d+s acquiring lock/.test((e as Error).message)) return undefined;
    throw e;
  }
}

export type Skipped = { name: string; why: string };

/** Re-spawn `names` (paw's folder→name registry) under the current manager — each resumes its pinned
 *  session. Idempotent: ensureAgentSpawned reuses a live agent. A name with no folder, a vanished
 *  folder, a stuck seat or a refused spawn is SKIPPED with its reason, never fabricated. */
export async function reviveAgents(
  space: string,
  names: string[],
  say: (l: string) => void = (l) => console.log(l),
): Promise<{ revived: string[]; skipped: Skipped[] }> {
  const revived: string[] = [];
  const skipped: Skipped[] = [];
  if (!names.length) return { revived, skipped };
  await withManagerControl(space, pawServer(space), async (ctl) => {
    for (const name of names) {
      let folder: string | undefined;
      try {
        folder = folderForName(space, name);
      } catch (e) {
        skipped.push({ name, why: (e as Error).message }); // a refused persona (legacy `cwd:`) — the rest still revive
        continue;
      }
      if (!folder) {
        skipped.push({ name, why: "no folder registered for it" });
        continue;
      }
      if (!existsSync(folder)) {
        skipped.push({ name, why: `its folder ${folder} is gone` });
        continue;
      }
      // Anti-thundering-herd: a revival after a load-induced lease loss must not deepen the
      // starvation that caused it. Bounded — after the cap the spawn proceeds regardless.
      const headroom = await awaitSpawnHeadroom({
        onWait: (load, thr) => say(`  load ${load.toFixed(0)} > ${thr} — pausing revival until the machine has headroom…`),
      });
      if (headroom === "gave-up") say(`  still loaded after the wait cap — spawning ${name} anyway`);
      try {
        const r = await ensureAgentSpawned(ctl, { space, name, cwd: folder });
        if (r.stuck) skipped.push({ name, why: r.stuck });
        else revived.push(name);
      } catch (e) {
        skipped.push({ name, why: (e as Error).message }); // e.g. the two-writer guard — the rest still revive
      }
    }
  });
  return { revived, skipped };
}

/** What a revive pass did, one line each: who came back BY NAME, who was owed and didn't (the loud
 *  failure follows), and who was left down on purpose. Nothing when nobody was owed or left. Pure. */
export function describeRevival(owed: string[], revived: string[], skipped: Skipped[], leftDown: Skipped[] = []): string[] {
  const out: string[] = [];
  if (owed.length) {
    const back = `brought back ${revived.length}/${owed.length} agent(s)${revived.length ? `: ${revived.join(", ")}` : ""}`;
    out.push(skipped.length ? `${back} — NOT back: ${skipped.map((x) => x.name).join(", ")}` : back);
  }
  for (const d of leftDown) out.push(`left down: ${d.name} — ${d.why}; \`paw start ${d.name}\` if it should run`);
  return out;
}

/** The loud end of a revival that left someone down. Pure. */
export function revivalFailure(space: string, total: number, skipped: Skipped[]): string {
  return (
    `paw: ${skipped.length}/${total} agent(s) the restart meant to bring back did not start:\n` +
    skipped.map((s) => `  ${s.name}: ${s.why}`).join("\n") +
    `\n  start them by hand once fixed: paw start ${skipped.map((s) => s.name).join(" ")} --space ${space}`
  );
}

/** The keeper tick's half, for every space but its own (whose ensure() already runs revivePending): a
 *  failed `paw restart` whose manager came up anyway — team2027, 2026-11-06: the manager answered 6s past
 *  the readiness window, the restart exited 1, and its 8 agents stayed down until a hand re-run. Only a
 *  space whose manager runs on this machine; the keeper never starts one to do this. */
export async function revivePendingElsewhere(
  primary: string,
  deps: { spaces?: () => string[]; managerUp?: (s: string) => boolean; revive?: (s: string) => Promise<void>; skip?: ReadonlySet<string> } = {},
): Promise<string[]> {
  const spaces = (deps.spaces ?? spacesWithReviveList)();
  const managerUp = deps.managerUp ?? ((s: string) => managerProcs(s).length > 0);
  const revive = deps.revive ?? ((s: string) => revivePending(s));
  const done: string[] = [];
  for (const space of spaces) {
    if (space === primary || deps.skip?.has(space) || !managerUp(space)) continue;
    await revive(space).catch((e: Error) => console.error(`paw keeper: reviving ${space}'s failed restart failed: ${e.message}`));
    done.push(space);
  }
  return done;
}

function spacesWithReviveList(): string[] {
  const dir = join(pawHomeDir(), "spaces");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(reviveListPath(d.name)))
    .map((d) => d.name);
}

/** ensure()'s half: a manager is up and a failed restart's list is waiting — revive it, then delete it.
 *  A failure is printed loud but doesn't fail the unrelated command that happened to bring the manager up. */
export async function revivePending(space: string, revive: typeof reviveAgents = reviveAgents): Promise<void> {
  await withReviveLock(
    space,
    async () => {
      const names = pendingNames(space);
      if (!names.length) return clearReviveList(space);
      const at = readReviveList(space)!.at;
      console.error(`paw: a \`paw restart\` at ${at} failed after despawning — reviving ${names.join(", ")}`);
      const { revived, skipped } = await revive(space, names, (l) => console.error(l));
      clearReviveList(space);
      if (revived.length) console.error(`paw: revived ${revived.join(", ")}`);
      if (skipped.length) console.error(`${revivalFailure(space, names.length, skipped)}`);
    },
    false,
  );
}

/** A mailbox beacon's code root from its command line (`<root>/bin/paw.ts mailbox …`). Pure. */
export function mailboxRootFromCommand(cmd: string): string | undefined {
  return /(?:^|\s)(\/\S+)\/bin\/paw\.ts mailbox\b/.exec(cmd)?.[1];
}

function commandOf(pid: number): string {
  const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

/** The code root of the space's running mailbox, or undefined when none runs (or none names its root). */
export function runningMailboxRoot(space: string): string | undefined {
  for (const pid of mailboxProcs(space)) {
    const root = mailboxRootFromCommand(commandOf(pid));
    if (root) return root;
  }
  return undefined;
}

export interface LeftState {
  space: string;
  manager: { pids: number[]; root?: string };
  mailbox: { pids: number[]; root?: string };
  /** The release the restart was moving onto (daemonRoot()), or why it can't be named. */
  target: string;
  pending: string[];
  revivePath: string;
}

/** What a failed restart left behind, read from the live processes. */
export function readLeftState(space: string, pending: string[]): LeftState {
  const rootOf = (pids: number[], parse: (c: string) => string | undefined) => {
    for (const pid of pids) {
      const r = parse(commandOf(pid));
      if (r) return r;
    }
    return undefined;
  };
  const mgr = managerProcs(space);
  const mbx = mailboxProcs(space);
  let target: string;
  try {
    target = daemonRoot();
  } catch (e) {
    target = `(no release: ${(e as Error).message})`;
  }
  return {
    space,
    manager: { pids: mgr, root: rootOf(mgr, codeRootFromCommand) },
    mailbox: { pids: mbx, root: rootOf(mbx, mailboxRootFromCommand) },
    target,
    pending,
    revivePath: reviveListPath(space),
  };
}

/** What the failed restart knew about the agents besides the pending list: the manager pids it found
 *  before bouncing (an unchanged manager means it stopped nothing) and whether it ever read who was live. */
export interface FailedRestartContext {
  managerBefore?: number[];
  liveSet?: LiveSet;
}

/** The failed restart's message: the cause, then exactly what is up, down and pending, then how to finish. An
 *  empty pending list is only "none were live" when the restart READ the live set — a ps that failed is said as
 *  unknown, and a manager left exactly as it was means the agents were never touched. Pure. */
export function describeFailedRestart(cause: string, s: LeftState, ctx: FailedRestartContext = {}, describe: (root: string) => string = describeCodeRoot): string {
  const code = (root: string | undefined) => (root ? describe(root) : "unknown code");
  const manager = s.manager.pids.length
    ? `running (pid ${s.manager.pids.join(", ")}, ${code(s.manager.root)})`
    : "DOWN — no manager process for this space";
  const mailbox = !s.mailbox.pids.length
    ? "not running"
    : s.mailbox.root === s.target
      ? `running on ${code(s.mailbox.root)} (the new release)`
      : `running on ${code(s.mailbox.root)} — NOT the release this restart was moving to (${code(s.target)})`;
  const before = ctx.managerBefore ?? [];
  const untouched = before.length > 0 && s.manager.pids.length === before.length && before.every((p) => s.manager.pids.includes(p));
  const agents = s.pending.length
    ? `${s.pending.length} pending revive (saved in ${s.revivePath}): ${s.pending.join(", ")} (any still running are reused, not restarted)`
    : untouched
      ? "untouched — the restart stopped nothing (the manager above is the one it found)"
      : ctx.liveSet && !ctx.liveSet.known
        ? `unknown — the restart couldn't read who was live (${ctx.liveSet.why}); \`paw status --space ${s.space}\` shows who runs now`
        : "none were live, nothing to revive";
  return (
    `${cause}\n\n` +
    `paw restart --space ${s.space} did not finish. left behind:\n` +
    `  manager: ${manager}\n` +
    `  mailbox: ${mailbox}\n` +
    `  agents:  ${agents}\n` +
    (s.pending.length
      ? `to finish: \`paw restart --space ${s.space}\` will bring back: ${s.pending.join(", ")} (any command that starts the manager in the next 24h revives them too)`
      : `to finish: \`paw restart --space ${s.space}\``)
  );
}
