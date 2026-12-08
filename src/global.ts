/**
 * `paw global` — bring up the always-on "GLOBAL" agent: a persistent, usually-idle mesh peer that can
 * reach the whole machine. Whenever a bridge (Telegram, etc.) is on the mesh you always have someone to
 * DM even if no folder-agents are up — from Telegram it shows in /switch and the /help footer. Warm +
 * resume-pinned like any paw agent, so it survives a manager bounce (revived by `paw restart`); idempotent
 * — reuses a live one rather than spawning a duplicate.
 *
 * Name: `global` (NOT `telegram` — the Telegram bridge itself joins the mesh as "telegram", so that name
 * would collide). Rooted at a DEDICATED `~/.paw/global` workspace rather than $HOME: it still reaches the
 * whole box (paw's usual bypassPermissions, no cwd confinement → Read/Bash anywhere via absolute paths),
 * but a neutral cwd avoids colliding with (and orphaning) an agent the operator may already have at $HOME.
 * Full machine access is the intended capability, kept behind the same allowlist the bridge enforces.
 */
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registry, type Command } from "@cotal-ai/core";
import { canonicalDir, ensureAgentSpawned, lookupFolderName, setFolderName, stuckWarning } from "./addressing.ts";
import { resolveSpace, withEnsuredManager } from "./lifecycle.ts";
import { optedIn, sleepSweep, sweepOtherSpaces } from "./sleep.ts";
import { tidySweep } from "./commands/tidy.ts";
import { revivePendingElsewhere } from "./revive.ts";
import { cronSweep } from "./commands/cron.ts";
import { recordLive, recordLiveElsewhere } from "./boot-live.ts";
import { LegacyCwdError } from "./session.ts";
import { HeldSpaceError } from "./persona-cwd-gate.ts";
import { closeSharedManagerControls, sharedManagerControl } from "./control.ts";
import { pawServer } from "./server.ts";

/** The always-on agent's fixed mesh name. Exported so other surfaces can reference it without a literal. */
export const GLOBAL_NAME = "global";

const GLOBAL_BRIEF =
  "You are the always-on GLOBAL agent for this machine. Your cwd is a neutral ~/.paw/global workspace, but " +
  "you have FULL machine access (no sandbox) — Read/run/edit anywhere via absolute paths. You're DM'd (often " +
  "from Telegram) to do things on the host: answer questions, run commands, kick off or hand off work to " +
  "folder-specific agents. Usually idle; when messaged, act and report back concisely. You are a peer on the " +
  "cotal mesh — reach teammates with the cotal_* tools.";

/** The global agent's dedicated workspace: `$PAW_HOME/global` (default `~/.paw/global`), created on demand.
 *  A neutral cwd so it never collides with a folder-agent the operator already has (e.g. one at $HOME). */
function globalFolder(): string {
  const root = process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
  const dir = join(root, "global");
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The keeper tick is launchd's one-shot (StartInterval 60s): launchd starts no new tick while one still runs, so
 *  a tick that never exits silently ends every keeper duty — cron, sleep, tidy, global's revival. The mini's
 *  stalled for 2.5 days (2026-10-29 → 10-31) after a team2027 broker stall left an open handle behind a finished
 *  tick. So the tick exits as soon as its work is done, and a tick still running at the deadline exits loudly. */
const TICK_DEADLINE_MS = 15 * 60_000;
/** How long the tick waits for its control handles to close before it exits anyway. */
const TICK_CLOSE_MS = 2_000;

/** Parse the only flag we accept: `--space <s>` (bin/paw.ts appends the default). */
function parseSpace(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--space") return argv[i + 1];
    if (argv[i].startsWith("--space=")) return argv[i].slice("--space=".length);
  }
  return undefined;
}

/** Every command the tick sends (the probe's and live record's `ps`; the sleep sweep's `despawn`, resolved by `inspect`):
 *  only these contracts are resolved, as the probe's own handle did — a full resolve is ~0.5s of CPU and a contract fetch
 *  per command, on exactly the loaded hosts the hang watch judges, and a mismatch on a command it never sends would turn
 *  a probe that the manager answered into `unknown`. */
export const TICK_COMMANDS = ["ps", "inspect", "despawn"] as const;

/** The tick's control handle for `space`: ONE per space for the whole tick (src/control.ts sharedManagerControl; a stale
 *  one is replaced). The hang watch's probe, the sleep sweep and the live record all ask the same manager — each with a
 *  handle of its own was an issuer + rail pair apiece, 6 of the ~10 connections a tick cost the team2027 broker per
 *  keeper, every minute (2026-12-08). */
export const tickControl = (space: string, server = pawServer(space)) => sharedManagerControl(space, server, TICK_COMMANDS);

/** The hang watch as the tick runs it (src/hangwatch.ts): every manager of this home probed on the tick's handle.
 *  The spaces whose manager it found silent, with why. */
export async function keeperHangwatch(spaces?: () => string[]): Promise<Map<string, string>> {
  const m = await import("./hangwatch.ts");
  const probe = (s: string, server: string) => m.probeManager(s, server, { ...m.realProbeDeps, ps: async (sp, sv) => (await tickControl(sp, sv)).ps(m.PROBE_PS_MS, m.PROBE_RESOLVE_MS) });
  return m.silentSpaces(await m.hangwatchSweep({ probe, ...(spaces ? { spaces } : {}) }));
}

/**
 * The tick's duties for every space but its own (`primary`, done on the tick's ensured manager): revive a failed
 * restart, the hibernation sweep, the live record — on the tick's handles, each only where this machine's manager runs,
 * failures isolated per space. A space whose manager the hang watch just found `silent` is not asked again this tick:
 * each ask would wait out the same timeout against the same hung manager (B8: two 10s resolves per tick) and slow every
 * duty after it. Its revive list and live record stand until it answers; the hang watch reports it.
 */
export async function keeperOthers(primary: string, silent: Map<string, string>): Promise<void> {
  const skip = new Set([...silent.keys()].filter((s) => s !== primary));
  for (const s of skip) console.error(`paw keeper: ${s}'s manager didn't answer the hang watch (${silent.get(s)}) — not reviving, sleep-sweeping or recording it this tick`);
  await revivePendingElsewhere(primary, { skip }).catch((e: Error) => console.error(`paw keeper: reviving other spaces failed: ${e.message}`));
  await sweepOtherSpaces(primary, { skip, withCtl: async (s, fn) => fn(await tickControl(s)) }).catch((e: Error) => console.error(`paw keeper: sleep sweep of other spaces failed: ${e.message}`));
  // Who is live in every other space this machine's manager runs — what the login fleet job brings back
  // after a reboot (src/boot-live.ts). After the sleep sweep, so a sleeper is never recorded live.
  await recordLiveElsewhere(primary, { skip, ctl: (s) => tickControl(s) }).catch((e: Error) => console.error(`paw keeper: recording other spaces' live agents failed: ${e.message}`));
}

async function globalUp(argv: string[]): Promise<void> {
  const space = parseSpace(argv) ?? resolveSpace();
  // The hang watch (src/hangwatch.ts) and `paw cron` go FIRST, side by side; everything after them may itself
  // wait on a hung manager — this space's own ensure() included.
  //  - the hang watch: every manager of this home, probed with a hard cap; a sustained silence is reported once,
  //    never acted on.
  //  - cron (every space): a scheduled wake-up must not wait on the wake authority's ensure(), on another space's
  //    manager answering, nor on the hang watch's capped probe of a frozen one (B10: a fire queued behind them slid
  //    into a broker outage and missed its period). Cron keeps its own ensure() of the target space; a failed fire
  //    is logged NOT delivered. A fire is a DM, nothing else.
  // Neither waits on the other and a failure of either is logged, never fails the tick.
  const [silent] = await Promise.all([
    keeperHangwatch().catch((e: Error) => (console.error(`paw keeper: hang watch failed: ${e.message}`), new Map<string, string>())),
    cronSweep().catch((e: Error) => console.error(`paw keeper: cron sweep failed: ${e.message}`)),
  ]);
  // GitHub PR activity → DMs from "github" (src/github-relay.ts): one sweep per machine over every space, after
  // global and whether or not bringing global up worked.
  const githubAfter = () =>
    import("./commands/github.ts").then((m) => m.githubKeeperSweep()).catch((e: Error) => console.error(`paw keeper: github sweep failed: ${e.message}`));
  // The duties of every OTHER space with work here (team2027, a remote mesh…) — regardless of whether bringing global
  // up worked.
  const othersAfter = () => keeperOthers(space, silent);
  // The duties above run whatever becomes of global: a throw anywhere in bringing it up (its persona held on
  // `cwd:` by an older daemon included) must not end the GitHub relay or the other spaces' sweeps.
  try {
    const folder = canonicalDir(globalFolder()); // dedicated ~/.paw/global workspace (full machine access, neutral cwd)
    // Fail loud rather than CLOBBER: the dedicated folder should only ever map to `global`. If it somehow
    // already holds a different name, force-renaming would orphan that agent — refuse and guide instead.
    const existing = lookupFolderName(space, folder);
    if (existing && existing !== GLOBAL_NAME) {
      throw new Error(
        `paw: ${folder} is already registered as agent "${existing}" (not "${GLOBAL_NAME}") — refusing to clobber it.\n` +
          `  \`paw rename ${folder} ${GLOBAL_NAME}\` to make it the global agent, or \`paw rm ${folder}\` to reset.`,
      );
    }
    const name = setFolderName(space, folder, GLOBAL_NAME).name; // pin the folder→name mapping to `global`
    const { spawned, starting, stuck } = await withEnsuredManager(space, async (ctl) => {
      const r = await ensureAgentSpawned(ctl, { space, name, cwd: folder, brief: GLOBAL_BRIEF });
      // The hibernation sweep rides this 60s keeper tick (this space here; the others after, see othersAfter). It only ever touches agents the operator OPTED IN
      // (`hibernate:` in the persona, via `paw sleep <name> --after 60m`), logs every sleep to sleep.log, and
      // costs nothing when nobody has opted in. A sweep failure is logged, never fails the tick.
      if (optedIn(space).length) {
        await sleepSweep(space, ctl).then(
          (s) => s.slept.length && console.error(`paw keeper: put to sleep: ${s.slept.join(", ")}`),
          (e: Error) => console.error(`paw keeper: sleep sweep failed: ${e.message}`),
        );
      }
      // What the login fleet job brings back after a reboot (src/boot-live.ts) — after the sleep sweep, so a
      // sleeper is never recorded live. Never fails the tick.
      await recordLive(space, ctl);
      // Every 6h: ask agents holding NEW background processes whether they still use them (paw tidy). A DM,
      // never a kill or restart — the agent decides. A failure is logged, never fails the tick.
      await tidySweep(space).then(
        (asked) => asked.length && console.error(`paw keeper: tidy asked: ${asked.join(", ")}`),
        (e: Error) => console.error(`paw keeper: tidy sweep failed: ${e.message}`),
      );
      return r;
    });
    // No automatic unstick sweep here any more. The keeper pressed Esc on canary-env-52 at a permission
    // prompt (2026-09-16), rejecting the call; the operator's rule is that nothing touches a live agent
    // without their go. `paw unstick <name>` is the manual tool.
    console.log(
      stuck
        ? stuckWarning(name, stuck)
        : starting
        ? `… global agent @${name} still starting (process running, not on the mesh yet) — a dm to it is sent once it joins`
        : spawned
          ? `✓ global agent up @${name} — full machine access, cwd ${folder}`
          : `✓ global agent already live @${name}`,
    );
    console.log(`  DM it: \`paw dm ${name} "…"\`  ·  from a bridge it's in /switch and the /help footer`);
    console.log(`  stays warm (resume-pinned), revived by \`paw restart\`; \`paw stop ${name}\` ends it`);
    if (name !== GLOBAL_NAME) {
      console.log(`  ⚠ note: the name "${GLOBAL_NAME}" was already taken by another folder, so it's "${name}"`);
    }
  } catch (e) {
    if (!(e instanceof LegacyCwdError || e instanceof HeldSpaceError)) throw e;
    console.error(`paw keeper: global held in space ${space} — ${(e as Error).message}`);
  } finally {
    await othersAfter();
    await githubAfter();
    // The tick's handles, let go cleanly rather than cut by the exit — bounded: a rail still opening on a stalled link
    // must not hold the tick (the exit after the tick cuts whatever is left).
    await Promise.race([closeSharedManagerControls(), new Promise<void>((r) => setTimeout(r, TICK_CLOSE_MS))]);
  }
}

const globalCommand: Command = {
  kind: "command",
  name: "global",
  group: "Lifecycle",
  summary: "bring up the always-on global agent (full machine access) — a persistent peer you can DM",
  usage: "global [--space <s>]",
  run: async (a) => {
    setTimeout(() => {
      console.error(`paw keeper: tick still running after ${TICK_DEADLINE_MS / 60_000} min — exiting so launchd can start the next one`);
      process.exit(1);
    }, TICK_DEADLINE_MS).unref();
    await globalUp([...a.raw]);
    process.exit(0); // a leftover handle (a stalled remote connect) must not keep the tick alive
  },
};

registry.register(globalCommand);
