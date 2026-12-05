/**
 * `paw runtime [<pty|tmux|cmux>]` + `paw restart [<pty|tmux|cmux>]` — make the manager runtime an
 * explicit, discoverable surface instead of the hidden `PAW_RUNTIME` env var.
 *
 *   paw runtime            — LOCAL: show the sticky preference + the last-started runtime marker.
 *   paw runtime <r>        — set the sticky preference, then ensure() (restarts the manager on a switch).
 *   paw restart [<r>]      — force-bounce the paw-owned manager (optionally set the preference first).
 *
 * These self-ensure AFTER writing the preference, so they're deliberately OUT of bin/paw.ts's
 * NEEDS_MANAGER/NEEDS_MESH gating — pre-ensuring would boot the manager under the STALE runtime and
 * defeat the switch. `paw runtime` (no arg) is a pure local read; it needs no mesh at all.
 */
import { addressDeps } from "../dispatch.ts";
import { registry, type Command } from "@cotal-ai/core";
import { existsSync } from "node:fs";
import {
  agentRecord,
  assertUnambiguousTarget,
  elsewhereHint,
  elsewhereOutcome,
  personaFilePath,
  psRowRunning,
  registerLivePeer,
  resolveAgentFolder,
  restartAgent,
  type PsRow,
} from "../addressing.ts";
import { withManagerControl } from "../control.ts";
import {
  RUNTIMES,
  type Runtime,
  actualManagerRuntime,
  actualManagerSeatCap,
  agentSelfName,
  assertRuntimeUsable,
  decidedPidsOf,
  ensure,
  finishDetachedRestart,
  managerProcs,
  pawHomeDir,
  readRuntimePreference,
  resolveSpace,
  restartLogPath,
  restartKeepingManager,
  restartMailbox,
  restartManager,
  resolveRuntime,
  RESTART_MESH_WAIT_MS,
  seatOwners,
  reviveListPath,
  spawnDetachedRestart,
  writeRuntimePreference,
} from "../lifecycle.ts";
import { readForeground } from "../foreground.ts";
import { judgeManager } from "../manager-verdict.ts";
import { seatsUnder, type WitnessedSeat } from "../seat-witness.ts";
import { checkKitArgs, KIT_AGENT } from "../kit.ts";
import { claudeProjectsRoot, kitSessionsRoot, personaTranscriptRoots, readResumeId, readSandbox, transcriptExists } from "../session.ts";
import { pawServer } from "../server.ts";
import { applySwap, readSwapPersona, SWAP_AGENTS, type SwapRequest } from "../swap.ts";
import { assertManagerFeature, KIT_ARGS_FEATURE, KIT_DEFAULTS_FEATURE, runningManagerRoot } from "../manager-features.ts";
import { planRestart, releaseManagerFingerprint, type RestartFacts, type RestartPlan } from "../manager-fingerprint.ts";
import { heldMessage, restartHolders } from "../persona-cwd-gate.ts";
import { daemonRoot, releaseIdOfRoot } from "../release.ts";
import { resolveStopName } from "./stop.ts";
import { resolveSeatCap } from "../seat-cap.ts";
import {
  clearReviveList,
  describeFailedRestart,
  describeRevival,
  pendingNames,
  readLeftState,
  RevivalLedger,
  reviveAgents,
  revivalFailure,
  revivalPlan,
  runningMailboxRoot,
  takeSparedOffList,
  withReviveLock,
  type Skipped,
} from "../revive.ts";
import { assertMutableByName } from "../namespace.ts";

const tty = process.stdout.isTTY === true;
const wrap = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const c = { dim: wrap("2"), bold: wrap("1"), green: wrap("32"), yellow: wrap("33") };

export type RestartArgs = { space?: string; runtime?: Runtime; agent?: string; swap?: SwapRequest; mailbox?: boolean; full?: boolean };

/** Parse `[<runtime>] [--space s]`: at most one positional (the runtime), validated against RUNTIMES.
 *  `restart <agent>` also takes the harness swap: `--agent kit|claude`, `--model M`, and after `--`
 *  kit's own flags, kept verbatim (src/swap.ts). Pure; check:commands covers it. */
export function parseArgs(argv: string[], verb: string): RestartArgs {
  const out: RestartArgs = {};
  const end = argv.indexOf("--");
  const mine = end === -1 ? argv : argv.slice(0, end);
  let swapAgent: string | undefined;
  let model: string | undefined;
  const value = (i: number, flag: string) => {
    const v = mine[i];
    if (v === undefined || v.startsWith("-")) throw new Error(`paw: ${flag} needs a value`);
    return v;
  };
  const usage = verb === "restart" ? `restart [<agent> [--agent kit|claude] [--model M] [-- <kit flags>] | <${RUNTIMES.join("|")}> | --mailbox | --full] [--space s]` : `${verb} [<${RUNTIMES.join("|")}>] [--space s]`;
  for (let i = 0; i < mine.length; i++) {
    const a = mine[i];
    if (a === "--space") out.space = value(++i, "--space");
    else if (verb === "restart" && a === "--agent") swapAgent = value(++i, "--agent");
    else if (verb === "restart" && a === "--model") model = value(++i, "--model");
    else if (verb === "restart" && a === "--mailbox") out.mailbox = true;
    else if (verb === "restart" && a === "--full") out.full = true;
    else if (a.startsWith("-")) throw new Error(`paw: unknown flag "${a}" — ${usage}`);
    else {
      if (out.runtime !== undefined || out.agent !== undefined)
        throw new Error(`paw: ${verb} takes a single target — got "${out.runtime ?? out.agent}" and "${a}"`);
      if ((RUNTIMES as readonly string[]).includes(a)) out.runtime = a as Runtime;
      // `paw restart <agent>` bounces ONE agent; `paw restart <runtime>` bounces the manager. The two
      // sets are disjoint and tiny, so the word itself says which is meant — and an agent that happens
      // to be NAMED `tmux` is caught by the runtime branch above and reported by the caller, never
      // silently restarted as the wrong thing.
      else if (verb === "restart") out.agent = a;
      else throw new Error(`paw: "${a}" is not a runtime — expected ${RUNTIMES.join(", ")}`);
    }
  }
  const kitArgs = end === -1 ? undefined : argv.slice(end + 1);
  if (out.full && (out.mailbox || out.agent !== undefined))
    throw new Error(`paw: restart --full bounces the MANAGER (every agent) — it takes no ${out.mailbox ? "--mailbox" : `agent ("${out.agent}")`}`);
  if (out.mailbox && (out.runtime !== undefined || out.agent !== undefined || swapAgent !== undefined || kitArgs !== undefined))
    throw new Error(`paw: restart --mailbox restarts only the mailbox daemon — it takes no agent, runtime or swap (got "${out.runtime ?? out.agent ?? swapAgent ?? "--"}")`);
  if (swapAgent === undefined) {
    if (model !== undefined) throw new Error("paw: restart --model needs --agent kit|claude — it is saved in the persona as part of the swap");
    if (kitArgs !== undefined) throw new Error("paw: `--` passes flags to kit — it needs --agent kit");
    return out;
  }
  if (out.agent === undefined)
    throw new Error(`paw: --agent swaps ONE agent's harness — name it: \`paw restart <agent> --agent ${swapAgent}\`${out.runtime ? ` ("${out.runtime}" is a runtime)` : ""}`);
  if (!(SWAP_AGENTS as readonly string[]).includes(swapAgent))
    throw new Error(`paw: restart --agent "${swapAgent}" — a restart swaps an agent between ${SWAP_AGENTS.join(" and ")}; any other harness is a persona edit`);
  if (kitArgs !== undefined && swapAgent !== KIT_AGENT)
    throw new Error(`paw: \`--\` passes flags to kit, and --agent ${swapAgent} is not kit — claude's own flags are \`paw claude <flags>\` (claudeArgs)`);
  out.swap = { agent: swapAgent, model, kitArgs };
  return out;
}

/** The manager's seats RIGHT NOW — captured before a bounce so we can bring back exactly the ones that
 *  were running, not the whole registry. A ps that fails says WHY instead of an empty list: with no manager
 *  the answer is "no manager answered" (nobody to revive, and `paw restart` from a cold state STARTS one),
 *  but a manager that didn't answer is not "nobody was live" — the failed-restart message says unknown. */
async function managedRows(space: string): Promise<{ rows: PsRow[] } | { error: string }> {
  try {
    return await withManagerControl(space, pawServer(space), async (ctl) => {
      const ps = await ctl.ps();
      if (!ps.ok) return { error: ps.error ?? "no reason given" };
      const rows = ((ps.data as PsRow[]) ?? []).filter((r) => typeof r?.name === "string" && r.name.length > 0);
      registerRunning(space, rows);
      return { rows };
    });
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** A running agent paw never spawned (`cotal_spawn`) is registered from its ps row NOW, while its
 *  process still names its session — after the bounce the manager forgets it and so would we. Off-mesh
 *  seats too: their process runs, and they come back like the rest. */
function registerRunning(space: string, rows: PsRow[]): void {
  for (const row of rows) if (psRowRunning(row)) registerLivePeer(space, row);
}

/** What {@link planRestart} needs, read off the live processes and the releases on disk — inside the revive
 *  lock. A fact that can't be read becomes its error, which the plan turns into a full restart naming it. */
async function restartFacts(space: string, full: boolean, runtime: Runtime | undefined, managerPidsBefore: number[], handOff: boolean): Promise<RestartFacts> {
  const managerPids = managerProcs(space);
  const attempt = (fn: () => string | undefined, none: string): string | { error: string } => {
    try {
      return fn() ?? { error: none };
    } catch (e) {
      return { error: (e as Error).message };
    }
  };
  return {
    full,
    handOff,
    runtime,
    pendingRevive: existsSync(reviveListPath(space)),
    managerPids,
    managerPidsBefore,
    managerRoot: attempt(() => runningManagerRoot(space, managerPids), "no supervise process"),
    mailboxRoot: attempt(() => runningMailboxRoot(space), "no mailbox running, or its code root can't be read"),
    runningRuntime: managerPids.length ? actualManagerRuntime(space, managerPids) : undefined,
    preferredRuntime: resolveRuntime(space),
    runningSeatCap: managerPids.length ? actualManagerSeatCap(space, managerPids) : undefined,
    preferredSeatCap: resolveSeatCap(space),
    targetRoot: attempt(daemonRoot, "none"),
    releaseOf: (root) => releaseIdOfRoot(root),
    fingerprintOf: (root) => releaseManagerFingerprint(root).fingerprint,
    judgeManager: () => judgeManager(space, pawServer(space), { meshWaitMs: RESTART_MESH_WAIT_MS, say: (l) => console.error(l) }),
  };
}

function reportRevival(owed: string[], revived: string[], skipped: Skipped[], leftDown: Skipped[] = []): void {
  for (const l of describeRevival(owed, revived, skipped, leftDown)) console.log(l.startsWith("left down") ? c.yellow(`  ${l}`) : c.dim(`  ${l}`));
}

/** `paw runtime` (no arg): the preference + what the manager is ACTUALLY running (live process
 *  cmdline, never the spawn-time marker — a stale marker is exactly the drift this must expose). */
function show(space: string): void {
  const pref = readRuntimePreference(space);
  const actual = actualManagerRuntime(space);
  console.log(`preferred: ${pref ? c.bold(pref) : c.dim("pty (default)")}`);
  console.log(`running:   ${actual ? c.bold(actual) : c.dim("none — no paw-owned manager alive")}`);
  if (actual !== undefined && (pref ?? "pty") !== actual) {
    console.log(c.yellow(`  drift: preferred ${pref ?? "pty"} ≠ running ${actual} — run \`paw runtime ${pref ?? "pty"}\` (or \`paw restart\`) to apply`));
  }
}

async function runtime(argv: string[]): Promise<void> {
  const { space: spaceArg, runtime: r } = parseArgs(argv, "runtime");
  const space = spaceArg ?? resolveSpace();
  if (r === undefined) {
    show(space);
    return;
  }
  assertRuntimeUsable(r); // refuse cmux-without-a-surface BEFORE writing the preference or bouncing the manager
  const before = actualManagerRuntime(space); // live-process truth — a stale marker must not fake "already running"
  const read = await managedRows(space); // capture who's running so a switch brings them back
  // No manager process = nobody to bring back. A running one that didn't answer is said, never read as "nobody".
  if ("error" in read && managerProcs(space).length)
    console.error(c.yellow(`paw: ⚠ couldn't read which agents run (${read.error}) — a switch brings none of them back; \`paw start <name>\` after`));
  const plan = revivalPlan("rows" in read ? read.rows : []);
  const liveBefore = plan.revive;
  writeRuntimePreference(space, r);
  // ensure() resolves the NEW preference; ensureManagerUp restarts on a mismatch (with the rollback net).
  await ensure({ needMesh: true, needManager: true, space, switchRuntime: true });
  console.log(c.green(`✓ runtime set to ${r}`));
  if (before === r) console.log(c.dim(`  manager already running ${r} — no restart`));
  else if (before === undefined) console.log(c.dim(`  manager started (${r})`));
  else console.log(c.dim(`  manager restarted ${before} → ${r}`));
  // A switch bounced the manager and dropped its agents — bring the previously-live ones back (in the
  // NEW runtime). No-op when nothing bounced (ensureAgentSpawned reuses live agents).
  const { revived, skipped } = await reviveAgents(space, liveBefore);
  reportRevival(liveBefore, revived, skipped, before === r ? [] : plan.down);
  if (skipped.length) throw new Error(revivalFailure(space, liveBefore.length, skipped));
}

async function restart(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv, "restart");
  const { runtime: r, swap, mailbox, full } = parsed;
  let { space: spaceArg, agent: target } = parsed;
  // `paw restart team2027` names a SPACE, not an agent: it used to run the one-agent path, whose ensure()
  // refused on the very hung manager the operator was trying to restart (2026-12-02). A word that is no
  // agent here but IS a space restarts that space's manager.
  // bin/paw.ts injects the default space as --space, so "named" means it is on the operator's own argv.
  const spaceNamed = process.argv.some((a) => a === "--space" || a.startsWith("--space=") || /#[A-Za-z0-9_-]+$/.test(a));
  if (target !== undefined && swap === undefined && (!spaceNamed || spaceArg === target)) {
    const inSpace = spaceArg ?? resolveSpace();
    if (!agentRecord(inSpace, target) && addressDeps().isKnownSpace(target)) {
      console.log(c.dim(`  "${target}" is a space — restarting its manager`));
      spaceArg = target;
      target = undefined;
    }
  }
  const space = spaceArg ?? resolveSpace();
  // `paw restart --mailbox` — the "you" beacon + the sleep host, nothing else: the lever for a wedged or
  // outdated sleep host (stuck `.waking`, a stand-in that never yields) that touches no agent.
  if (mailbox) {
    const was = await restartMailbox(space);
    console.log(`${c.green("✓")} restarted the ${space} mailbox ${c.dim(was.length ? `(was pid ${was.join(", ")}) — no agent was touched` : "(none was running) — no agent was touched")}`);
    return;
  }
  // `.` or a folder path names that folder's agent, as on stop/attach/log. A bare name stays a name (an
  // unregistered one goes to the manager as-is: a live `cotal_spawn` peer is restartable too).
  let agent: string | undefined;
  if (target !== undefined) {
    assertUnambiguousTarget(space, target);
    agent = resolveStopName(space, target);
    // A teleported frozen copy: this machine's manager doesn't run it — restarting or swapping it here
    // used to print "✓ started X (it wasn't running)" for a seat on another machine (src/namespace.ts).
    assertMutableByName(space, agent, swap !== undefined ? "swap" : "restart");
  }

  // `paw restart <agent> --agent kit|claude …` — switch its harness in the persona FIRST (printed, with
  // the undo), then the plain restart below boots it on the new one. Done before ensure(): a refused
  // swap must not boot a manager, and the persona is the whole record, so the manager isn't needed.
  if (swap !== undefined) {
    if (!agentRecord(space, agent!))
      throw new Error(`paw: "${agent}" is not a registered agent in space ${space}${elsewhereHint(space, agent!)} — \`paw status --space ${space}\` lists them; a swap edits its persona`);
    // A manager older than kit swaps ignores `kitArgs:` and refuses a kit persona with no `provider:`
    // AFTER accepting the spawn, logging nothing: the agent was stopped and never came back while the
    // CLI sat in its readiness wait (ccswitch, 2026-10-20). Ask the manager's own code first; refuse
    // before the persona is touched.
    if (swap.agent.trim() === KIT_AGENT) {
      assertManagerFeature(space, KIT_ARGS_FEATURE, `restart ${agent} --agent kit`);
      // An older manager's kit connector throws on a persona with no provider:/-m/-P after accepting it.
      const cur = readSwapPersona(space, agent!);
      const given = swap.model !== undefined || swap.kitArgs !== undefined; // flags given replace the persona's
      const named = checkKitArgs(given ? (swap.kitArgs ?? []) : cur.kitArgs, "the kit args");
      if (swap.model === undefined && !named.model && !named.provider && !cur.provider)
        assertManagerFeature(space, KIT_DEFAULTS_FEATURE, `restart ${agent} --agent kit with no model (kit's own defaults)`);
    }
    if (!applySwap(space, agent!, swap, (line) => console.log(line))) console.log(c.dim(`  restarting ${agent} anyway`));
  }

  // `paw restart <agent>` — bounce ONE agent, leaving the manager and every other agent alone. There
  // was no verb for this: `paw restart` means the MANAGER, and the only way to cycle a single agent was
  // `paw stop` followed by `paw chat`/`paw start`. It matters most right after a config change an agent
  // only reads at startup (a new MCP server, an edited persona), which is exactly when bouncing the
  // whole fleet would be the wrong tool.
  if (agent !== undefined) {
    // Unregistered AND no manager running → it can't be a live cotal peer either. Say so before
    // booting a manager just to find out (a typo used to start one).
    if (!agentRecord(space, agent) && managerProcs(space).length === 0) {
      throw new Error(`paw: "${agent}" is neither a runtime (${RUNTIMES.join(", ")}) nor a known agent${elsewhereHint(space, agent)} — \`paw status\` lists the agents`);
    }
    await ensure({ needMesh: true, needManager: true, space });
    await withManagerControl(space, pawServer(space), async (ctl) => {
      const folder = await resolveAgentFolder(ctl, space, agent); // a live cotal_spawn peer counts too
      if (!folder)
        throw new Error(
          `paw: "${agent}" is neither a runtime (${RUNTIMES.join(", ")}) nor a known agent${elsewhereHint(space, agent)} — \`paw status\` lists the agents`,
        );
      if (!existsSync(folder)) throw new Error(`paw: "${agent}" is registered at ${folder}, which no longer exists`);
      const persona = personaFilePath(space, agent);
      const pin = readResumeId(persona);
      // A sandboxed agent writes its transcript only into its own mounted store (src/sandbox.ts).
      const roots = readSandbox(persona) ? personaTranscriptRoots(persona) : [claudeProjectsRoot(), kitSessionsRoot()];
      const warm = !!pin && transcriptExists(pin, roots);
      const res = await restartAgent(ctl, { space, name: agent, cwd: folder, progress: (line) => console.log(c.dim(`  ${line}`)) });
      console.log(
        res.starting
          ? `${c.yellow("…")} ${agent}'s process runs but it hasn't reached the mesh yet ${c.dim("— a dm to it is sent once it joins; `paw status` shows when it's up")}`
          : res.elsewhere
          ? `${c.yellow("⚠")} ${agent} ${elsewhereOutcome(res.elsewhere)}`
          : res.restarted
          ? `${c.green("✓")} restarted ${agent} ${c.dim(warm ? "— it resumes its pinned session, so it keeps its context" : "— on a FRESH session (no transcript at its pin yet)")}`
          : `${c.green("✓")} started ${agent} ${c.dim("(it wasn't running)")}`,
      );
    });
    return;
  }
  // A release that doesn't change what the manager loads (src/manager-fingerprint.ts) moves only the
  // mailbox: the manager and every agent keep running — no turn cut, no background job killed. Decided
  // INSIDE the revive lock, so a restart that queued behind another decides on what that one left: two
  // concurrent restarts used to both decide "the manager isn't answering" during a broker outage, and the
  // second bounced the fleet the first had just revived (chaos round 2, every seed). The keep path never
  // touches the agent that may be running it; a bounce from inside an agent hands off to a detached child.
  const detachedChild = process.env.PAW_WAKE_AGENT !== undefined; // set only on the detached child we spawn
  // A hand-off child decides against the manager its parent decided on, inside the parent's lock — not the one it
  // finds now: another restart may have bounced the fleet between the parent's release of the lock and this start.
  const managerPidsBefore = detachedChild ? decidedPidsOf(process.env) : managerProcs(space);
  const selfAgent = detachedChild ? undefined : agentSelfName(space);
  let handOff: number[] | undefined;
  const outcome = await withReviveLock(
    space,
    async (): Promise<{ owed: string[]; skipped: Skipped[] } | undefined> => {
      const facts = await restartFacts(space, full === true, r, managerPidsBefore, detachedChild);
      const plan = await planRestart(facts);
      if (plan.kind === "replaced") {
        console.log(`${c.green("✓")} the manager was replaced while this restart waited its turn ${c.dim(`(pid ${plan.was.join(", ") || "none"} → ${plan.pid})`)} — it and the mailbox run release ${plan.release}; nothing left to do`);
        return { owed: [], skipped: [] };
      }
      if (plan.kind === "keep-manager") return keepManager(space, plan);
      if (!full) console.log(c.dim(`  restarting the manager — ${plan.why}`));
      // The bounce moves this space's personas to `pawCwd:` once its own old manager + mailbox are down; a
      // machine-wide daemon from an older paw (`paw web`) would still read them, so refuse before stopping anything.
      const held = restartHolders(pawHomeDir(), space);
      if (held) throw new Error(heldMessage([held]));
      // Run from INSIDE the agent this bounce will kill (COTAL_NAME set) → the synchronous path can't finish
      // (revive kills its own caller mid-command → half-restart / stacked managers, 2026-07-13). Hand off to a
      // detached child — after this lock is released — that outlives us, completes the bounce+revive, and
      // wakes us back into a turn. The child has COTAL_* stripped, so it falls through to the synchronous path.
      if (selfAgent) {
        handOff = facts.managerPids;
        return undefined;
      }
      if (r !== undefined) {
        assertRuntimeUsable(r); // refuse cmux-without-a-surface before writing the preference / bouncing
        writeRuntimePreference(space, r);
      }
      return bounce(space);
    },
    true,
  );

  if (handOff) {
    if (r !== undefined) {
      assertRuntimeUsable(r); // fail loud NOW (synchronously) if the runtime is unusable — before detaching
      writeRuntimePreference(space, r);
    }
    const launched = spawnDetachedRestart(space, r, selfAgent!, handOff);
    console.log(
      launched
        ? c.green("⟳ restarting detached") +
            c.dim(` — bouncing the manager, reviving, and resuming ${selfAgent}; progress in ${restartLogPath(space)}`)
        : c.yellow("⟳ a restart is already in flight — not stacking another"),
    );
    return;
  }
  // If WE are the detached child, the bounce + revive are done — wake the agent that launched us so it
  // resumes its task (a respawned session is idle until it gets a turn), then clear the in-flight pidfile.
  if (detachedChild) finishDetachedRestart(space, process.env.PAW_WAKE_AGENT!);
  if (outcome?.skipped.length) throw new Error(revivalFailure(space, outcome.owed.length, outcome.skipped));
}

/** The keep-manager path: the manager and every agent stay; only the mailbox moves to the new release. A
 *  failed restart's revive list is revived through the kept manager (ensure()'s own move — it used to force a
 *  full bounce of everyone else too). A manager that couldn't be judged is said, never guessed. */
async function keepManager(space: string, plan: Extract<RestartPlan, { kind: "keep-manager" }>): Promise<{ owed: string[]; skipped: Skipped[] }> {
  const was = await restartKeepingManager(space);
  const since = plan.from === plan.to ? `already on release ${plan.to}` : `unchanged since release ${plan.from} (same cotal + connector)`;
  console.log(`${c.green("✓")} manager ${since} — agents keep running; mailbox now on release ${plan.to}`);
  console.log(c.dim(`  manager fingerprint ${plan.fingerprint}; mailbox ${was.length ? `was pid ${was.join(", ")}` : "wasn't running"}. \`paw restart --full --space ${space}\` bounces the manager anyway`));
  if (plan.unknown) console.log(c.yellow(`  ⚠ the manager was kept without a verdict: ${plan.unknown} — \`paw status --space ${space}\` once the link settles; \`paw restart --full --space ${space}\` if it's hung`));
  const owed = pendingNames(space);
  if (!owed.length) return { owed, skipped: [] };
  console.log(c.dim(`  a failed restart left ${owed.join(", ")} to revive — bringing them back through the kept manager`));
  const { revived, skipped } = await reviveAgents(space, owed);
  reportRevival(owed, revived, skipped);
  clearReviveList(space);
  return { owed, skipped };
}

/** The full bounce: the revive list goes to DISK before the bounce despawns anyone (src/revive.ts) — a restart
 *  that fails half-way (2026-10-26: a broker stall after the despawn) used to lose who was live with it. A list
 *  a previous failed restart left is merged in. Runs under the revive lock, so an ensure() elsewhere can't
 *  consume the list mid-bounce. */
async function bounce(space: string): Promise<{ owed: string[]; skipped: Skipped[] }> {
  // Two looks, one ledger: the seats running now (the list is on disk even if the despawn never gets to ps),
  // then the exact rows the despawn takes down — or, when the manager's ps refused, the seats the process
  // table shows — so the revive set IS the despawned set (minus seats whose process had already exited, named).
  const ledger = new RevivalLedger(space);
  const before = await managedRows(space);
  if ("rows" in before) ledger.record(before.rows);
  else ledger.unread(before.error);
  const managerBefore = managerProcs(space);
  // the seats the process table showed under the stopped manager (ps refused): checked again once it is gone
  let witnessed: WitnessedSeat[] = [];
  try {
    await restartManager({
      space,
      onDespawnTargets: (rows) => {
        registerRunning(space, rows as PsRow[]);
        ledger.record(rows);
      },
      seatsWhenPsRefused: (managerPids) => {
        witnessed = seatsUnder(space, seatOwners(space, managerPids)).filter((s) => !readForeground(space, s.name));
        return witnessed.map((s) => s.name);
      },
    });
  } catch (e) {
    throw new Error(describeFailedRestart((e as Error).message, readLeftState(space, pendingNames(space)), { managerBefore, liveSet: ledger.liveSet() }));
  }
  // A witnessed seat still running now was spared by the stop: unmanaged, its session held — a revive would be refused as
  // a second writer and fail the restart. Taken off the list and said, never revived over (review of PR #171, P0 gap 3).
  for (const s of await takeSparedOffList(space, witnessed))
    console.log(c.yellow(`  ⚠ ${s.name} (pid ${s.pids.join(", ")}) still runs after its manager stopped — not revived (a second copy would be a second writer on its session): \`kill ${s.pids.join(" ")}\`, then \`paw start ${s.name} --space ${space}\``));
  const owed = pendingNames(space);
  const now = actualManagerRuntime(space) ?? readRuntimePreference(space) ?? "pty";
  console.log(c.green(`✓ manager restarted (${now})`));
  // The bounce dropped every agent — re-spawn the ones that were running (each resumes its session),
  // so `paw restart` brings everyone back without a manual `dm`/`chat` probe.
  const { revived, skipped } = await reviveAgents(space, owed);
  reportRevival(owed, revived, skipped, ledger.leftDown());
  clearReviveList(space);
  return { owed, skipped };
}

const runtimeCommand: Command = {
  kind: "command",
  name: "runtime",
  group: "Lifecycle",
  summary: "show or set the manager runtime (pty/tmux/cmux) — a sticky per-space preference",
  usage: "runtime [<pty|tmux|cmux>] [--space s]",
  run: (a) => runtime([...a.raw]),
};

const restartCommand: Command = {
  kind: "command",
  name: "restart",
  group: "Lifecycle",
  summary: "restart ONE agent (`restart <agent>`, `--agent kit|claude` swaps its harness), only the mailbox + sleep host (`--mailbox`, no agent touched), or cut the daemons over to the current release — the manager (and every agent) only when its code changed (`--full` always; `<runtime>` switches)",
  usage: "restart [<agent> [--agent kit|claude] [--model M] [-- <kit flags>] | <pty|tmux|cmux> | --mailbox | --full] [--space s]",
  run: (a) => restart([...a.raw]),
};

registry.register(runtimeCommand);
registry.register(restartCommand);
