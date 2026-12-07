/**
 * `paw dm <name|folder|repo@branch|github:owner/repo|…> <message…>` — fire-and-forget DM to an agent.
 *
 * Send it and walk away; read the reply later with `paw inbox`. It sends under the stable "you"
 * identity (the same peer `paw inbox`/`paw chat` use), NOT cotal's throwaway `send` peer — that one
 * (registerPresence:false, no inbox) is gone the instant it sends, so the agent's reply is
 * undeliverable ("send went offline"). Sending as "you" addresses the reply to your durable inbox, and
 * the persistent mailbox beacon (src/mailbox.ts) keeps "you" present so a reply minutes later lands.
 *
 * There is no wait/stream mode on purpose: the LIVE conversation is `paw chat`; the ASYNC hand-off is
 * `paw dm` + `paw inbox`. (A former `--wait` bound "you"'s single durable consumer and could starve
 * `paw inbox`/`paw chat` — removed so dm never competes for that slot.)
 *
 * `--name <n>` targets an EXTRA agent instance at a DIRECTORY (multiple claudes in one dir): with a
 * folder target — a plain path OR an address handle (a `repo@branch` worktree / `github:` clone both
 * resolve to a directory) — it `registerInstance`s the name as an extra persona (fail-loud on
 * a collision) and DMs that instance instead of the folder's default. `--name` fails loud only when
 * combined with a bare agent NAME (a name already IS one agent; an extra is minted against a directory).
 * Mirrors `paw chat`/`paw open` so the same handle form addresses the extra you created there.
 */
import { CotalEndpoint, registry, type Command, type Presence } from "@cotal-ai/core";
import {
  assertUnambiguousTarget,
  canonicalDir,
  humanEndpointAuth,
  cliRestartConsent,
  ensureAgentSpawned,
  FIRST_SPAWN_READY_MS,
  SeatAliveError,
  SPAWN_READY_MS,
  stuckWarning,
  type RestartConsent,
  folderForName,
  registerInstance,
  resolveFolderAgent,
  senderEndpointAuth,
  setFolderName,
  stableHumanId,
  stableSenderId,
  waitForPeerId,
} from "./addressing.ts";
import { isAddressHandle, resolveAddress } from "./address.ts";
import { classifyEndpointError } from "./conn-state.ts";
import { absentVerdict, BEAT_OVERDUE_MS, BEAT_SETTLE_MS, beatVerdict, dmDeadline, dmWaitMs, meshExpiredMessage, retryUntil, seenInLedger, unconfirmedMessage, unknownAgentMessage, waitExpiredMessage, waitingForMeshLine, waitingLine } from "./dm-wait.ts";
import { linkSeen } from "./broker-guard.ts";
import { draftDm, mayHaveLanded, publishDraft } from "./mesh-publish.ts";
import { readLedger } from "./peer-ledger.ts";
import { withManagerControl } from "./control.ts";
import { attachedPlaceholders, composeMessage, peelWords, stageAttachment } from "./images.ts";
import { elsewhereFiles, runsElsewhere } from "./hosted.ts";
import { ensureMailboxIfFree, pawStartsMesh, resolveSpace } from "./lifecycle.ts";
import { humanPeer } from "./names.ts";
import { ROSTER_FRESH_MS } from "./roster.ts";
import { seatPids } from "./seat-witness.ts";
import { pawServer } from "./server.ts";
import { presenceIsLive } from "./ux.ts";

/** Every target form `paw dm` resolves (resolveTarget): an agent name, a folder, a local worktree, a
 *  GitHub repo/branch (cloned on first use), a URL or a website host. One string for every usage line. */
export const DM_TARGETS = "<name|@name|folder|folder@branch|owner/repo@branch|github:owner/repo[#branch]|https://…|host>";

const tty = process.stdout.isTTY === true;
const wrap = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = { dim: wrap("2"), cyan: wrap("36"), red: wrap("31") };
const errDim = (s: string) => (process.stderr.isTTY ? `\x1b[2m${s}\x1b[0m` : s);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One deadline shared by the connect wait, the presence wait and the publish (src/dm-wait.ts). */
export interface Budget {
  ms: number;
  deadline: number;
  space: string;
  server: string;
}
const left = (b: Budget) => Math.max(0, b.deadline - Date.now());

interface Args {
  target?: string;
  /** The message words, UNJOINED — an attachment path may contain spaces, and the shell already
   *  unquoted it into exactly one argv word, so joining first would make it unrecoverable. */
  words: string[];
  space?: string;
  server?: string;
  model?: string;
  name?: string;
  waitFor?: string;
  restart: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { words: [], restart: false };
  const words: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--space") out.space = argv[++i];
    else if (a === "--server") out.server = argv[++i];
    else if (a === "--model") out.model = argv[++i];
    else if (a === "--name") out.name = argv[++i];
    else if (a === "--restart") out.restart = true;
    else if (a === "--wait-for") out.waitFor = argv[++i];
    else if (a.startsWith("--"))
      throw new Error(`paw: unknown flag "${a}" — dm ${DM_TARGETS} "<message>" [--name n] [--model m] [--restart] [--wait-for s] [--space s]`);
    else words.push(a);
  }
  out.target = words.shift();
  out.words = words;
  return out;
}

/** The bare agent name a `paw dm` argv addresses, or undefined when it addresses anything else (a folder, a handle,
 *  an extra instance via `--name`). Pure but for the filesystem probe of a folder. */
export function bareDmName(argv: string[]): string | undefined {
  const a = parseArgs(argv);
  const target = a.target?.startsWith("@") ? a.target.slice(1) : a.target;
  if (!target || a.name !== undefined || !/^[A-Za-z0-9_.-]+$/.test(target) || isAddressHandle(target)) return undefined;
  try {
    canonicalDir(target);
    return undefined; // a folder here: the folder's agent, spawned if absent
  } catch {
    return target;
  }
}

/** The pause between two roster reads of the dm gate (a read a reset cut, a broker briefly down). */
const READ_RETRY_MS = 500;
/** The least time the gate's first roster read gets, whatever the budget left. */
const READ_FLOOR_MS = 1_000;

/** How long a send waits for a seat that runs here but is off the mesh to rejoin before it wakes it: the broker guard's
 *  longest redial wait (src/broker-guard.ts, 60s) — a seat redialling after an outage is back within it. */
export const REJOIN_WAIT_MS = 60_000;
/** How long a spawn the manager answered with a timeout gets to show a seat process here before the wake gate asks
 *  again (round 4's late launch came 14s after the reply). */
export const SPAWN_REASK_MS = 20_000;
/** After a spawn answered with a timeout: ask again only when no process of the seat runs here. Pure; check:dm. */
export const spawnReask = (pids: number[]): boolean => pids.length === 0;

/** `fn` run at most once; later calls share its promise. */
function once(fn: () => Promise<void>): () => Promise<void> {
  let p: Promise<void> | undefined;
  return () => (p ??= fn());
}

/** A "you" sender endpoint, started, with the space's presence roster read — with NO lock and no manager — within `ms`;
 *  undefined (and the endpoint stopped) when it can't be read in time (a down or slow mesh: no verdict). The dm gate
 *  hands a read that answered to the send ({@link takeDeferred}), so a dm to a live agent connects and snapshots once:
 *  each of those is ~8 round trips (scripts/measure-dm-link.ts). */
async function readRoster(space: string, server: string, ms: number): Promise<{ ep: CotalEndpoint; roster: Presence[] } | undefined> {
  if (ms <= 0) return undefined;
  const auth = await humanEndpointAuth(space, "operator");
  const card = auth.creds ? { name: humanPeer(space), kind: "endpoint" as const } : { name: humanPeer(space), kind: "endpoint" as const, id: stableHumanId(space) };
  const ep = new CotalEndpoint({ space, servers: server, ...auth, card, registerPresence: false, consume: false, watchPresence: true });
  ep.on("error", () => {});
  ep.on("warning", () => {});
  let timer: NodeJS.Timeout | undefined;
  const read = (async () => {
    await ep.start();
    return (await ep.waitForPresenceSnapshot(ms)) === "snapshot" ? ep.getRoster() : undefined;
  })();
  read.catch(() => {}); // a rejection after the timer won must not become an unhandled one
  let roster: Presence[] | undefined;
  try {
    roster = await Promise.race([read, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]).catch(() => undefined);
  } finally {
    clearTimeout(timer);
  }
  if (roster) return { ep, roster };
  void ep.stop().catch(() => {});
  return undefined;
}

/** The bare name's live record on a roster: a live status with a heartbeat inside the roster's freshness window. A record
 *  that reads live but went quiet a moment ago is still the send path's to settle (resolveByName's beat check). Pure. */
export function liveRecordOf(roster: Presence[], name: string, now: number): Presence | undefined {
  const want = name.toLowerCase();
  return roster.find((p) => p.card.name.toLowerCase() === want && presenceIsLive(p.status) && now - p.ts < ROSTER_FRESH_MS);
}

/** The least time `paw chat`'s lock-free roster read gets ({@link liveTargetGate}); a read that needs longer (a slow or
 *  down mesh) is no verdict, and chat takes ensure()'s path as before. */
export const LIVE_GATE_READ_MS = 5_000;

/**
 * `paw chat`'s half of {@link dmGate}: does a chat to `name` need ensure() at all? Read the roster with NO lock and no
 * manager; a live record of the name (a fresh heartbeat) = it is up, and talking to it needs neither the lifecycle lock
 * nor the manager — ensure() runs only for a wake or a command that drives the manager. Anything else (no live record,
 * a roster that can't be read in time, a seat that runs here but is off the mesh — chat's wake gate may ask to restart
 * that one) = false: ensure() as before. The read's endpoint is stopped either way (chat dials its own). A chat started
 * behind a held lock (a restart's burst, a keeper tick) waited on it for a target that was up (testing.md round 6).
 */
export async function liveTargetGate(space: string, server: string, name: string, ms = LIVE_GATE_READ_MS): Promise<boolean> {
  let read: Awaited<ReturnType<typeof readRoster>>;
  try {
    read = await readRoster(space, server, ms);
  } catch {
    // A read that can't even start (no signer here, a refused credential) is no verdict either: ensure()'s path runs
    // next and says what is wrong, loud, as it always has.
    return false;
  }
  if (!read) return false;
  void read.ep.stop().catch(() => {});
  return liveRecordOf(read.roster, name, Date.now()) !== undefined;
}

/** Root pids of `name`'s seat in `space` on THIS machine (cotal's stamps, src/seat-witness.ts), or none. A `ps` that
 *  fails is no evidence either way — the caller then takes the path that needs none. */
function seatRunsHere(space: string, name: string): number[] {
  try {
    return seatPids({ space, name });
  } catch {
    return [];
  }
}

/** What {@link dmGate} hands the send when it skipped ensure(): the ensure() (the lifecycle lock + mesh + manager) the
 *  dm runs only if it must wake its agent, and the started endpoint whose roster it read. bin/paw.ts and this module run
 *  in one process. */
let deferred: { ensure: () => Promise<void>; ep: CotalEndpoint } | undefined;
/** Take what the gate deferred (once). */
export function takeDeferred(): { ensure: () => Promise<void>; ep: CotalEndpoint } | undefined {
  const d = deferred;
  deferred = undefined;
  return d;
}

/**
 * `paw dm`'s gate (bin/paw.ts): what the verb needs before it runs, decided on the presence roster read with NO lock.
 *  - a folder, a handle or an extra instance (`--name`) spawns-if-absent through the manager → `ensureNow()`, as ever;
 *  - a bare name never seen anywhere (not registered here, not in the peer ledger, not on the roster) → `no agent … NOT
 *    sent`, at once (chaos round 2, B1 `4-unknown-slow`: the gate queued every dm on the lifecycle lock first, 18-25s
 *    behind a burst of restarts, then said "busy");
 *  - a bare name with a live record, or whose seat process runs here (off the mesh while it redials after an outage) →
 *    NO ensure(): publishing to a live peer needs neither the lifecycle lock nor the manager. Every dm used to queue on
 *    the lock, and after a broker outage restarts and keeper ticks held it in turn waiting for a manager still
 *    redialling — "space beta is busy … nothing was sent" for dms to agents that were up (chaos round 3, B1/B2 vacuous;
 *    the plan then kept faults away from it). ensure() is handed to the send for the one path that needs it, a wake;
 *    the "you" beacon every ensure() keeps up is started now only if the lock is free (a holder's ensure() starts it);
 *  - anything else (a registered agent that is down, a roster that can't be read in time) → `ensureNow()`.
 */
export async function dmGate(argv: string[], space: string, server: string, deadline: number, budgetMs: number, ensureNow: () => Promise<void>): Promise<void> {
  const name = bareDmName(argv);
  if (!name) return ensureNow();
  // A read a link reset cut, or a broker briefly down, is read again within the budget — still with no lock: falling
  // back to ensure() at the first cut put the dm back in the lock queue it skips. A mesh that is paw's to start (the
  // default local one) goes to ensure() at once — it boots it; any other that never reads is said here, as the mesh.
  // The first read always gets a floor (`--wait-for 0` = no waiting, still one try — the send's own snapshot wait has the
  // same 1s floor).
  let read: { ep: CotalEndpoint; roster: Presence[] } | undefined;
  for (let first = true; ; first = false) {
    read = await readRoster(space, server, Math.max(first ? READ_FLOOR_MS : 0, deadline - Date.now()));
    if (read || pawStartsMesh(space) || Date.now() >= deadline) break;
    await sleep(Math.min(READ_RETRY_MS, deadline - Date.now()));
  }
  if (!read) {
    if (pawStartsMesh(space)) return ensureNow();
    throw new Error(meshExpiredMessage({ name, space, server, budgetMs, seen: linkSeen(server) }));
  }
  const { ep, roster } = read;
  const want = name.toLowerCase();
  const known = folderForName(space, name) !== undefined || seenInLedger(readLedger(space), name, Date.now()) || roster.some((p) => p.card.name.toLowerCase() === want);
  const fast = known && (liveRecordOf(roster, name, Date.now()) !== undefined || (folderForName(space, name) !== undefined && seatRunsHere(space, name).length > 0));
  if (!fast) void ep.stop().catch(() => {});
  if (!known) throw new Error(`${unknownAgentMessage(name)}\npaw: the DM to "${name}" was NOT sent`);
  if (!fast) return ensureNow();
  deferred = { ensure: ensureNow, ep };
  await ensureMailboxIfFree(space);
}

/** Resolve the target to a present agent id, spawning/waking it if it's a known folder or an
 *  offline-but-known agent name (mirrors `paw chat`'s @mention behaviour). */
/** The addressable id for a (possibly just-spawned) agent. On a FRESH spawn, wait for its PRESENCE
 *  before returning: presence-up implies the agent connected and provisioned its 0.11 durable DM inbox,
 *  so the send doesn't race an un-provisioned JetStream stream ("jetstream is not enabled" / not-found).
 *  A REUSED live agent is already provisioned — its start-reply/presence id is usable at once. */
export const FRESH_SPAWN_MS = 20_000;
export const LIVE_AGENT_MS = 8_000;
/** How long a send waits for a seat that is still starting to join: the rest of a fresh session's boot
 *  window, of which the wake gate already spent {@link SPAWN_READY_MS}. */
export const STARTING_JOIN_MS = FIRST_SPAWN_READY_MS - SPAWN_READY_MS;

/** A woken seat never joined the mesh in time, so nothing was published to it. */
export class NotJoinedError extends Error {
  override name = "NotJoinedError";
  readonly agent: string;
  constructor(message: string, agent: string) {
    super(message);
    this.agent = agent;
  }
}

/**
 * A seat the wake gate left starting or stuck is sent to only once it is seen live. Its allocated principal
 * is no proof that its DM inbox exists: on an open mesh (paw's default) the seat creates its durable when it
 * connects, starting at the DM stream's frontier, so a message stored before that is acked and never
 * delivered (chaos B4 `1-exit0-lost`). Presence is the proof — cotal binds a seat's consumers before it
 * publishes presence. Not live in time → {@link NotJoinedError}, nothing sent.
 */
export async function readyId(
  ep: Pick<CotalEndpoint, "getRoster">,
  name: string,
  r: { spawned: boolean; id?: string; starting?: true; stuck?: string },
  waits: { startingMs: number; stuckMs: number; freshMs?: number; liveMs?: number } = { startingMs: STARTING_JOIN_MS, stuckMs: LIVE_AGENT_MS },
): Promise<string> {
  if (r.stuck || r.starting) {
    const ms = r.stuck ? waits.stuckMs : waits.startingMs;
    if (!r.stuck) console.error(errDim(`paw: "${name}" is still starting — waiting up to ${Math.round(ms / 1000)}s for it to join the mesh before sending…`));
    const live = await waitForPeerId(ep, name, ms);
    if (live) return live;
    throw new NotJoinedError(
      r.stuck
        ? `paw: ${stuckWarning(name, r.stuck)} — the DM was NOT sent`
        : `paw: "${name}" is still starting and did not join the mesh within ${Math.round(ms / 1000)}s more — the DM was NOT sent (a seat that hasn't joined has no inbox to hold it)`,
      name,
    );
  }
  if (!r.spawned && r.id) return r.id;
  const ms = r.spawned ? (waits.freshMs ?? FRESH_SPAWN_MS) : (waits.liveMs ?? LIVE_AGENT_MS);
  const id = await waitForPeerId(ep, name, ms);
  if (!id) throw new NotJoinedError(`paw: "${name}" did not come up on the mesh within ${Math.round(ms / 1000)}s — the DM was NOT sent`, name);
  return id;
}

/** readyId's waits under `paw dm`'s one deadline: a seat that isn't on the mesh yet is waited for as long as
 *  the verb's budget has left — never less than the fixed floors (a `--wait-for 25` dm gave up after the 8s
 *  live-agent floor, chaos B1 `4-budget`). */
export function budgetWaits(budget: Budget): { startingMs: number; stuckMs: number; freshMs: number; liveMs: number } {
  const rest = left(budget);
  return { startingMs: STARTING_JOIN_MS, stuckMs: LIVE_AGENT_MS, freshMs: Math.max(FRESH_SPAWN_MS, rest), liveMs: Math.max(LIVE_AGENT_MS, rest) };
}

async function resolveTarget(
  ep: CotalEndpoint,
  space: string,
  server: string,
  target: string,
  model: string | undefined,
  nameFlag: string | undefined,
  restartLive: RestartConsent | undefined,
  byName: boolean,
  budget: Budget,
  ensure: (() => Promise<void>) | undefined,
): Promise<{ id: string; name: string }> {
  if (target.startsWith("@")) target = target.slice(1); // `@name` = that agent, like everywhere else
  const me = ep.card.id;
  // The NEWEST live-status record of the name: a seat killed a moment ago and its next incarnation can both be listed.
  const live = (name: string) =>
    ep
      .getRoster()
      .filter((p) => p.card.name.toLowerCase() === name.toLowerCase() && p.card.id !== me && presenceIsLive(p.status))
      .sort((a, b) => b.ts - a.ts)[0];
  if (byName) return resolveByName(ep, space, server, target, model, restartLive, live, budget, ensure);

  // A URL / web: / gh: / github: handle, a repo@branch worktree, or a bare host → spawn-if-absent under
  // its name; a plain folder path too. An explicit handle's errors surface (fail loud); a plain string
  // that isn't a path/host falls through to agent-name resolution below.
  if (isAddressHandle(target)) {
    const addr = resolveAddress(target, space);
    // --name registers a SAME-directory EXTRA at the handle's resolved dir (clone/worktree), mirroring
    // chat/open; without it the handle resolves to the folder's default (label-hinted, else basename).
    const name = nameFlag
      ? registerInstance(space, addr.cwd, nameFlag)
      : addr.name
        ? setFolderName(space, addr.cwd, addr.name).name
        : resolveFolderAgent(space, addr.cwd);
    await ensure?.();
    const r = await withManagerControl(space, server, (ctl) => ensureAgentSpawned(ctl, { space, name, cwd: addr.cwd, model, brief: addr.brief, kind: addr.kind, restartLive }));
    return { id: await readyId(ep, name, r, budgetWaits(budget)), name };
  }
  let folder: string | undefined;
  try {
    folder = canonicalDir(target);
  } catch {
    /* not a path — treat as an agent name below */
  }
  if (folder) {
    // With --name, address (registering it if new) an EXTRA instance at this folder instead of the
    // folder's default agent; registerInstance fails loud if the name collides with any known agent.
    const name = nameFlag ? registerInstance(space, folder, nameFlag) : resolveFolderAgent(space, folder);
    await ensure?.();
    const r = await withManagerControl(space, server, (ctl) => ensureAgentSpawned(ctl, { space, name, cwd: folder, model, restartLive }));
    return { id: await readyId(ep, name, r, budgetWaits(budget)), name };
  }

  // An agent name: --name is meaningless here — a bare name already IS the address (an extra is minted
  // against a FOLDER, not another agent name).
  if (nameFlag)
    throw new Error(
      `paw: --name adds an extra agent to a FOLDER — combine it with a folder path (e.g. \`paw dm . "…" --name ${nameFlag}\`), ` +
        `not with an agent name "${target}"`,
    );
  return resolveByName(ep, space, server, target, model, restartLive, live, budget, ensure);
}

/** An agent NAME: prefer a live peer; wake a known-but-offline one via its registered folder. Never
 *  registers or spawns anything that isn't already a registered agent. */
async function resolveByName(
  ep: CotalEndpoint,
  space: string,
  server: string,
  target: string,
  model: string | undefined,
  restartLive: RestartConsent | undefined,
  live: (name: string) => { card: { id: string; name: string }; status: string; ts: number } | undefined,
  budget: Budget,
  ensure: (() => Promise<void>) | undefined,
): Promise<{ id: string; name: string }> {
  // An unread roster can't support an absence verdict (it said "not present" for a live agent).
  await ep.waitForPresenceSnapshot(Math.max(1000, Math.min(5000, left(budget))));
  let present = live(target);
  if (present && Date.now() - present.ts > BEAT_OVERDUE_MS) {
    // Its last heartbeat is overdue. A seat SIGKILLed 2s ago still reads `idle` until cotal ages it out, and a DM
    // sent to that id exited 0 and was never read (chaos B4 `1-exit0-lost`). Wait for it to beat or be aged out.
    const stale = present;
    const verdict = await settleBeat(ep, stale.card.id, stale.ts, Math.min(BEAT_SETTLE_MS, left(budget)));
    if (verdict === "gone") {
      console.error(errDim(`paw: "${target}" read ${stale.status} but its last heartbeat was ${Math.round((Date.now() - stale.ts) / 1000)}s ago and cotal has aged it out — not sending to that copy`));
      present = live(target);
    }
    // `alive`: it beat — send. `pending`: never aged out (this endpoint's view is behind) — no evidence either way.
  }
  const home = folderForName(space, target);
  const want = target.toLowerCase();
  const verdict = absentVerdict({
    present: !!present,
    registered: !!home,
    onRoster: ep.getRoster().some((p) => p.card.name.toLowerCase() === want && p.card.id !== ep.card.id),
    inLedger: !present && !home && seenInLedger(readLedger(space), target, Date.now()),
  });
  if (verdict === "send") return { id: present!.card.id, name: present!.card.name };
  if (verdict === "wake") {
    // Its seat runs here but is off the mesh: after an outage every seat redials on the broker guard's backoff, and a
    // wake would need the lifecycle lock and a manager that is redialling too. Waited for without either, bounded by
    // the redial cap — unless someone may consent to restarting a stuck seat (a tty, --restart): the wake gate asks.
    const pids = restartLive === undefined ? seatRunsHere(space, target) : [];
    if (pids.length) {
      const ms = Math.min(left(budget), REJOIN_WAIT_MS);
      console.error(errDim(`paw: "${target}" runs (pid ${pids.join(", ")}) but isn't on the mesh — waiting up to ${Math.round(ms / 1000)}s for it to rejoin (a seat redials on the broker guard's backoff, up to ${Math.round(REJOIN_WAIT_MS / 1000)}s)…`));
      const back = await waitForPeerId(ep, target, ms);
      if (back) return { id: back, name: target };
      // the budget went on the wait: a wake (the lock, the manager) has no time left — said as what happened, never as
      // the lock queue that would answer at the deadline ("busy", chaos round 4's first run)
      if (left(budget) <= 0)
        throw new NotJoinedError(`paw: "${target}" runs (pid ${pids.join(", ")}) but didn't rejoin the mesh within ${Math.round(ms / 1000)}s — the DM was NOT sent (a seat redials on the broker guard's backoff, up to ${Math.round(REJOIN_WAIT_MS / 1000)}s)`, target);
    }
    await ensure?.();
    const spawn = () =>
      withManagerControl(space, server, (ctl) => ensureAgentSpawned(ctl, { space, name: target, cwd: home!, model, restartLive })).catch((e: unknown) => {
        // The manager ANSWERED the spawn with its own timeout — a step of its spawn (creds, durables) ran out, and it may
        // still start the seat (it says so). Round 4's first run: B4's slow trial in the B10 aftermath gave up at 5.4s
        // with 14.6s of budget left, and the manager booted s3 14s later. The seat is waited for as one still starting;
        // it joins → sent, it doesn't → NOT sent, said by readyId.
        if (!(e instanceof Error) || !isSpawnTimeout(e)) throw e;
        console.error(errDim(`paw: ${space}'s manager may still start "${target}" (its spawn answered a timeout) — waiting for it to join…`));
        return { spawned: true, starting: true as const, timedOut: true as const };
      });
    let r: Awaited<ReturnType<typeof spawn>> = await spawn();
    if ("timedOut" in r) {
      // ... but "may" is all that reply says: the same manager log line also ends a spawn it refused outright (round 5,
      // seed 123: `spawn request … for persona "s3" refused (error): timeout` while the broker guard held its connection
      // after a timeout toxic; nothing launched, and the dm waited 120s for a seat that never existed). A seat it did
      // start has a process here at once (paw stamps it): none within SPAWN_REASK_MS → the wake gate asks again, once —
      // it reads the manager's ps first, so a launch that landed late is reused, never doubled.
      const id = await waitForPeerId(ep, target, SPAWN_REASK_MS);
      if (id) return { id, name: target };
      if (spawnReask(seatRunsHere(space, target))) {
        console.error(errDim(`paw: no "${target}" process ${Math.round(SPAWN_REASK_MS / 1000)}s after that spawn — asking ${space}'s manager again…`));
        r = await spawn();
      }
    }
    return { id: await readyId(ep, target, r, budgetWaits(budget)), name: target };
  }
  if (verdict === "unknown") throw new Error(unknownAgentMessage(target));
  // Known (seen on this mesh) but not here right now — a broker redeploy / reconnect gap. Wait, bounded.
  console.error(errDim(waitingLine(target)));
  await waitForPeerId(ep, target, left(budget));
  const back = live(target);
  if (back) return { id: back.card.id, name: back.card.name };
  throw new Error(waitExpiredMessage({ name: target, space: budget.space, server: budget.server, budgetMs: budget.ms, meshUp: ep.presenceView().state === "current" }));
}

/** Watch the record of `id` (overdue at `ts0`) until it beats, is aged out, or `ms` is up. */
async function settleBeat(ep: Pick<CotalEndpoint, "getRoster">, id: string, ts0: number, ms: number): Promise<"alive" | "gone" | "pending"> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = beatVerdict(ep.getRoster().find((p) => p.card.id === id), ts0);
    if (v !== "pending" || Date.now() >= deadline) return v;
    await sleep(200);
  }
}

/** POSIX single-quote a word for a copy-pasteable command line. Pure. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_@%+=:,./#-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** A just-launched agent whose process is alive but couldn't take the DM: say it is alive, that the DM
 *  was NOT sent, and the exact command that sends it once the agent is reachable (#96). Pure. */
export function notSentMessage(e: SeatAliveError, text: string): string {
  return `${e.message}\npaw: "${e.agent}" is alive (pid ${e.pids.join(", ")}) — the DM was NOT sent. Retry once it's reachable: paw dm ${e.agent}#${e.space} ${shellQuote(text)}`;
}

/** Resolving the target publishes nothing, so a failure there is a DM NOT sent — said once, after paw's
 *  own line (a spawn the manager didn't answer read only `failed to start agent "s3" (timeout)`, chaos
 *  B1/B4 `no-reason`). Pure. */
export function unresolvedMessage(e: Error, target: string): string {
  return /\b(?:not sent|nothing was sent)\b/i.test(e.message) ? e.message : `${e.message}\npaw: the DM to "${target}" was NOT sent`;
}

/** The wake's first manager call (ps) failed on a dropped or timed-out link — nothing was spawned yet, so the resolve
 *  can run again. Matched on paw's own wording plus the endpoint classifier (or a closed control connection); "no manager answered" (none on the mesh)
 *  stays the gate's to judge. Pure; exported for check:dm-deadline. */
export function isManagerLinkDrop(e: Error): boolean {
  if (!/^paw: manager isn't answering \(/.test(e.message)) return false;
  // the control rail's own connection closing under it (cotal: "the describe retry … could not publish: closed
  // connection") is the same drop: 4242 round 3 final gave up at 10.9s on it, the retry's second try
  return classifyEndpointError(e) === "transient" || /\bclosed connection\b|\bconnection closed\b/i.test(e.message);
}

/** The manager answered a spawn with its own timeout (src/addressing.ts ensureAgentSpawned: "didn't answer the spawn
 *  request in time (it may still start it …)"). Pure; check:dm. */
export function isSpawnTimeout(e: Error): boolean {
  return /^paw: couldn't start agent "[^"]+" — space \S+'s manager didn't answer the spawn request in time/.test(e.message);
}

/** A woken seat that never joined: the refusal plus the exact command that sends it once it is live. Pure. */
export function notJoinedMessage(e: NotJoinedError, space: string, text: string): string {
  return `${e.message}\npaw: retry once it's live: paw dm ${e.agent}#${space} ${shellQuote(text)}`;
}

/** `ep.start()`, waiting out a DOWN mesh (refused/reset/DNS/timeout) within the budget. With a deferred `ensure`, the
 *  first failure runs it (a local mesh is paw's to start; on any other the ensure waits it out too). Auth and anything
 *  unrecognised still throw at once. Re-calling start() on the same endpoint is safe (startResilient). */
function startWithin(ep: CotalEndpoint, budget: Budget, ensure?: () => Promise<void>): Promise<void> {
  let ensured = false;
  return retryUntil(async () => {
    try {
      await ep.start();
    } catch (e) {
      if (!ensure || ensured || classifyEndpointError(e as Error) !== "transient") throw e;
      ensured = true;
      await ensure();
      await ep.start();
    }
  }, {
    deadline: budget.deadline,
    retryable: (e) => classifyEndpointError(e) === "transient",
    onWait: () => console.error(errDim(waitingForMeshLine(budget.space, budget.server))),
    expired: (e) => new Error(meshExpiredMessage({ space: budget.space, server: budget.server, budgetMs: budget.ms, lastError: e, seen: linkSeen(budget.server) }), { cause: e }),
  });
}

/** A budgetless send ({@link sendToPeerId}) tries this many times. */
export const BUDGETLESS_TRIES = 6;
const PUBLISH_RETRY_MS = 800;

/** Send, tolerating the boot-race window and a reconnecting link. A just-spawned agent publishes PRESENCE
 *  before it runs `ensureStreams` (cotal endpoint boot order), so a send right after presence can hit a
 *  not-yet-created DM stream ("jetstream is not enabled"); a publish mid-reconnect times out or finds no
 *  `js`. Both are transient, so retry. With a `budget` its deadline is the only bound: one try always (each
 *  waits at most nats.js's JetStream ack timeout), then more only while time is left — no floor of tries past
 *  it (chaos B1 4-budget). Without one, {@link BUDGETLESS_TRIES}. Every retry re-publishes the SAME drafted
 *  message (paw-owned id → JetStream `msgID` dedup), so an attempt whose ack was lost but that did land is not
 *  delivered twice. When none is acked it says what paw knows ({@link unconfirmedMessage}): not confirmed when
 *  a copy may have landed, nothing sent when none can have. A non-transient error (bad recipient) fails fast.
 *  Exported for check:dm-deadline. */
export async function unicastResilient(ep: CotalEndpoint, id: string, text: string, o: { target: string; space: string; server: string; budget?: Budget }): Promise<void> {
  const bootRace = (m: string) => /jetstream is not enabled|no stream|stream not found|no responders|timeout|503/i.test(m);
  const msg = draftDm(ep, id, text);
  const more = (tries: number) => (o.budget ? left(o.budget) > 0 : tries < BUDGETLESS_TRIES);
  let landed = false;
  for (let tries = 1; ; tries++) {
    try {
      await publishDraft(ep, msg);
      return;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (!bootRace(err.message) && classifyEndpointError(err) !== "transient") throw err;
      landed ||= mayHaveLanded(err);
      if (!more(tries))
        throw new Error(unconfirmedMessage({ target: o.target, space: o.space, server: o.server, budgetMs: o.budget?.ms, tries, lastError: err, landed }), { cause: err });
      await sleep(o.budget ? Math.min(PUBLISH_RETRY_MS, left(o.budget)) : PUBLISH_RETRY_MS);
    }
  }
}

/**
 * Send `text` to `target` as the stable "you" — THE send path, shared by `paw dm` and the web composer.
 *
 * It exists so there is exactly one answer to "how does the human send a message": target resolution
 * (folder → spawn, offline name → wake from its pin), the boot-race retry, and the pure-sender endpoint
 * shape are all decisions that must not drift between surfaces. A second copy in the web server would
 * be a second place for "why did my message wake the agent here but not there".
 *
 * A send needs NO durable consumer — publishing is not the contended half — so this can open its own
 * short-lived endpoint from anywhere without touching the single "you" inbox slot that `paw chat` binds.
 * Returns the RESOLVED agent name, which is not always what the caller typed (a folder path, a
 * worktree handle and a bare name all land here).
 */
export async function sendAsYou(opts: {
  space: string;
  server: string;
  target: string;
  text: string;
  model?: string;
  name?: string;
  /** Who approves the wake gate restarting a live-but-stuck agent; absent (web, tidy) ⇒ refused. */
  restartLive?: RestartConsent;
  /** `target` is an agent NAME only — never a folder/handle, whatever the cwd holds (paw cron). */
  byName?: boolean;
  /** Send as this non-human peer instead of "you" (paw cron fires as "cron"). */
  sender?: string;
  /** How long to wait for a down mesh / a known-but-absent agent (src/dm-wait.ts); default PAW_DM_WAIT or 20s. */
  waitMs?: number;
  /** ensure() the mesh + manager (the lifecycle lock), run only when the send needs it: before a spawn or a wake, and once
   *  if the mesh won't connect (it may be paw's to start). Absent: the caller ensured already, or never needs to. */
  ensure?: () => Promise<void>;
  /** A started "you" endpoint whose roster is read (the dm gate's): the send rides it and stops it. */
  ep?: CotalEndpoint;
}): Promise<{ name: string; from: string }> {
  const { space, server, target, text, model, name: nameFlag, restartLive, byName = false, sender } = opts;
  const ensure = opts.ensure ? once(opts.ensure) : undefined;
  const waitMs = opts.waitMs ?? dmWaitMs(undefined);
  const budget: Budget = { ms: waitMs, deadline: dmDeadline(waitMs), space, server };
  if (!byName) assertUnambiguousTarget(space, target); // a bare token that's BOTH a known name and a folder here → fail loud

  // Pure sender: watch the roster to resolve/spawn the target, but don't register presence (the mailbox
  // beacon holds "you") and don't consume (never touch the durable inbox slot — that's `paw inbox`'s).
  const humanAuth = sender ? await senderEndpointAuth(space, sender) : await humanEndpointAuth(space, "operator");
  const creds = humanAuth.creds;
  const peerName = sender ?? humanPeer(space);
  const card = creds
    ? { name: peerName, kind: "endpoint" as const }
    : { name: peerName, kind: "endpoint" as const, id: sender ? stableSenderId(space, sender) : stableHumanId(space) };
  const ep = opts.ep ?? new CotalEndpoint({ space, servers: server, ...humanAuth, card, registerPresence: false, consume: false, watchPresence: true });
  ep.on("error", (e: Error) => console.error(c.red("! " + e.message)));
  try {
    if (!opts.ep) await startWithin(ep, budget, ensure);
    // A link that drops under the wake's first manager call (its ps, before anything was spawned) is the budget's to wait
    // out: a --wait-for 25 dm inside B1's reset-bursts gave up at 7.8s on `manager isn't answering (read ECONNRESET)`
    // (chaos 1010885373 round 3 final, B1 4-budget).
    const tgt = await retryUntil(() => resolveTarget(ep, space, server, target, model, nameFlag, restartLive, byName, budget, ensure), {
      deadline: budget.deadline,
      retryable: isManagerLinkDrop,
      onWait: () => console.error(errDim(`paw: ${space}'s manager link dropped before the wake — retrying within the dm's ${Math.round(budget.ms / 1000)}s…`)),
      expired: (e) => e,
    }).catch((e: unknown) => {
      if (e instanceof SeatAliveError) throw new Error(notSentMessage(e, text));
      if (e instanceof NotJoinedError) throw new Error(notJoinedMessage(e, space, text), { cause: e });
      if (!(e instanceof Error)) throw e;
      throw new Error(unresolvedMessage(e, target), { cause: e });
    });
    // Attachments are paths on THIS machine — an agent running elsewhere would be told about files it can't open.
    const files = attachedPlaceholders(text);
    const away = files.length ? runsElsewhere(space, tgt.name, ep.getRoster().find((p) => p.card.id === tgt.id)?.card) : undefined;
    if (away) throw new Error(`paw: ${elsewhereFiles(tgt.name, away, files)}`);
    await unicastResilient(ep, tgt.id, text, { target: tgt.name, space, server, budget });
    return { name: tgt.name, from: ep.card.id };
  } finally {
    await ep.stop().catch(() => {});
  }
}

/**
 * Send `text` to the mesh id `id` as the non-human peer `sender` — no name resolution, no wake, no spawn.
 * The office bridge's roster mode uses it: it mirrors agents this machine doesn't host, and two of them can
 * share a name, so the id read off the roster is the only unambiguous address.
 */
export async function sendToPeerId(opts: { space: string; server: string; id: string; text: string; sender: string }): Promise<{ from: string }> {
  const { space, server, id, text, sender } = opts;
  const auth = await senderEndpointAuth(space, sender);
  const card = auth.creds ? { name: sender, kind: "endpoint" as const } : { name: sender, kind: "endpoint" as const, id: stableSenderId(space, sender) };
  const ep = new CotalEndpoint({ space, servers: server, ...auth, card, registerPresence: false, consume: false, watchPresence: false });
  ep.on("error", (e: Error) => console.error(c.red("! " + e.message)));
  await ep.start();
  try {
    await unicastResilient(ep, id, text, { target: id, space, server });
    return { from: ep.card.id };
  } finally {
    await ep.stop().catch(() => {});
  }
}

/** Read stdin to EOF — the `-` message form. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function dm(argv: string[]): Promise<void> {
  const { target, words, space: spaceArg, server: serverArg, model, name: nameFlag, restart, waitFor } = parseArgs(argv);
  const waitMs = dmWaitMs(waitFor);
  const space = spaceArg ?? resolveSpace();
  const server = serverArg ?? pawServer(space);

  // `paw dm <target> -` takes the message on STDIN. It exists for producers that hand text to a command
  // rather than building an argv — voice dictation being the one that prompted it. Two reasons it isn't
  // just `"$(cat)"` at the call site: dictated text is full of apostrophes and newlines, so shell
  // quoting breaks on the first possessive; and argv is world-readable in `ps`, so every utterance
  // would leak to any process listing on the machine.
  if (words.length === 1 && words[0] === "-") {
    if (process.stdin.isTTY) throw new Error('paw: `dm <target> -` reads the message on stdin — e.g. `echo "ship it" | paw dm voice -`');
    const piped = (await readStdin()).trim();
    if (!piped) throw new Error("paw: empty message on stdin — nothing to send");
    words[0] = piped;
  }

  // Peel attachment paths out of the message words (see src/images.ts). Unlike chat there's no
  // pending list — a one-shot dm carrying ONLY an image is a legitimate send, so the usage check
  // accepts a body OR attachments.
  const peeled = peelWords(words);
  // `--name` with no positional is a specific mistake with a specific fix, and the generic usage line
  // did not say so: --name mints an EXTRA agent at a FOLDER, so the folder is the part that is missing.
  // Reached for naturally after the ambiguity guard refuses a bare name, which is exactly when a bare
  // usage dump is least helpful.
  if (nameFlag && !peeled.body && !peeled.paths.length)
    throw new Error(
      `paw: --name adds an EXTRA agent at a FOLDER, so it needs the folder as well — e.g. \`paw dm . "${target ?? "…"}" --name ${nameFlag}\`.\n` +
        `       To message the EXISTING agent "${nameFlag}", drop --name: \`paw dm ${nameFlag} "${target ?? "…"}"\` — from a directory where that name isn't also a folder, or use its path.`,
    );
  if (!target || (!peeled.body && !peeled.paths.length))
    throw new Error(`paw: usage — dm ${DM_TARGETS} "<message>" (or \`-\` to read it on stdin, or an image path to attach)`);

  // Checked BEFORE the attachments are staged: an ambiguous target must fail without having copied
  // files into the space first. sendAsYou re-checks, so every sender carries the guard.
  assertUnambiguousTarget(space, target);

  const attachments = peeled.paths.map((src, i) => stageAttachment(space, src, i + 1));
  const text = composeMessage(peeled.body, attachments);

  // Send AS the stable "you" so the reply is addressed to your durable inbox — through the SHARED
  // sender, so the web composer and this command cannot drift apart.
  const gate = takeDeferred();
  const { name } = await sendAsYou({ space, server, target, text, model, name: nameFlag, restartLive: cliRestartConsent(restart), waitMs, ...(gate ? { ensure: gate.ensure, ep: gate.ep } : {}) });
  console.log(`${c.cyan("→ " + name)}${c.dim(":")} ${text}`);
  console.log(c.dim("sent → read replies with `paw inbox`"));
}

const dmCommand: Command = {
  kind: "command",
  name: "dm",
  group: "Mesh",
  summary: "fire-and-forget DM to an agent — read replies with `paw inbox` (use `paw chat` for a live conversation)",
  usage: `dm ${DM_TARGETS}[#space] "<message>"|- [--name n] [--model m] [--restart] [--wait-for s] [--space s]   (x#space = x --space space; --restart = may restart it if it looks stuck, else a tty asks; --wait-for s = how long to wait for a known agent or the mesh to come back, default 20, env PAW_DM_WAIT)`,
  run: (a) => dm([...a.raw]),
};

registry.register(dmCommand);
