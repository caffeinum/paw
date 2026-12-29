#!/usr/bin/env node
/**
 * Composition root for the `paw` CLI — endpoint-native. This process imports ONLY @cotal-ai/core
 * (the registry + endpoint contracts) and paw's own command modules, which self-register into the
 * registry on import; dispatch is paw's own (first word → registry lookup → run). No @cotal-ai/cli,
 * no @cotal-ai/manager: the raw cotal CLI + the manager live behind bin/cotald.ts, a SEPARATE
 * composition root reached only as a subprocess — src/lifecycle.ts drives the daemons through it,
 * and `paw cotal <verb>` spawns it for raw cotal verbs paw doesn't surface.
 *
 * On top of dispatch, paw owns the daemon lifecycle (src/lifecycle.ts) so the operator never runs
 * `paw up` / `paw supervise`: a pre-dispatch gate brings the mesh (and, for control-plane verbs,
 * the manager) up before the command runs, routes `down` through paw's own teardown, and injects
 * the machine-wide default --space so the operator never types it.
 */
import "../src/log-stamp-boot.ts"; // first: timestamps a log-redirected daemon's lines (src/log-stamp.ts)
// Above the fast path below: ONLY core-free modules (check:chat walks this graph). Everything that pulls
// in @cotal-ai/* is a dynamic import after it, so `paw chat` paints its first frame before ~200ms of
// module loading instead of after.
import type { Command } from "@cotal-ai/core";
import { downSpace, explicitServer, explicitSpace, expandEqFlags, expandShortForm, failureLine, helpRequested, hoistAddressSpace, oneShotReplyNote, remoteCotalArgv, SHORT_FORMS, stripCotalNamespace, verbHelp, withDefaultSpace, withServer } from "../src/dispatch.ts";
import { readRemoteMesh } from "../src/remote-mesh.ts";
import { runCotalPassthrough } from "../src/cotal-tee.ts";
import { defaultSpaceFor, noteSpaceChoice, spaceChoiceOf } from "../src/space.ts";
import { pawHome } from "../src/chat-lookup.ts";
import { heldMessage, migratePersonaCwd, reportPersonaCwd } from "../src/persona-cwd-gate.ts";
import { migratePersonaChannels, reportPersonaChannels } from "../src/persona-channels.ts";

// A short form (`paw a` = `paw attach`) is expanded HERE, before anything reads the verb, so the
// mesh/manager gating, --space injection and the command lookup all see the real name.
const raw = [...process.argv.slice(2)];
if (raw.length) raw[0] = expandShortForm(raw[0]) as string;
const cmd = raw[0];
// The commit `paw web` runs, read before its modules load: what src/web-code-watch.ts compares against.
if (cmd === "web") await import("../src/code-start.ts");
// `paw <verb> --help` / `-h` (as a flag — see helpRequested) prints the verb's usage and exits, answered
// below before ANY gate: nothing loads the mesh, starts, spawns or registers (#78).
const wantsHelp = cmd !== undefined && helpRequested(cmd, raw.slice(1));

/** Verbs that write whole persona files with `pawCwd:` themselves, past setPersonaKeys' own refusal
 *  (src/persona-cwd-gate.ts assertNotHeld): refused while any space is held. */
const PERSONA_FILE_VERBS = new Set(["move", "relocate", "teleport"]);

// Before any verb reads a persona, the chat pre-shell lookup included: legacy `cwd:` → `pawCwd:`
// (src/persona-cwd-gate.ts), in every space no older daemon still reads. A file paw can't move is named on
// every run and refused per agent by readCwd; a held space refuses only writes of `pawCwd:`.
{
  let pass;
  try {
    pass = migratePersonaCwd(pawHome());
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  reportPersonaCwd(pass, (line) => console.error(line));
  // Same moment, claudeArgs: the dev-channel flag the plugin channel replaced (src/persona-channels.ts).
  try {
    reportPersonaChannels(migratePersonaChannels(pawHome()), (line) => console.error(line));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  if (pass.held.length) {
    console.error(heldMessage(pass.held));
    if (cmd !== undefined && !wantsHelp && PERSONA_FILE_VERBS.has(cmd)) process.exit(1);
  }
}

// FAST PATH: `paw chat` on a terminal paints its skeleton frame and holds the keyboard now
// (src/chat-preshell.ts); chat.ts adopts the frame once it has loaded. A failure to lex argv here is
// not ours to report — the real dispatch below says it properly.
if (cmd === "chat" && process.stdin.isTTY && process.stdout.isTTY && !wantsHelp) {
  const { paintPreshell } = await import("../src/chat-preshell.ts");
  let args: string[] | undefined;
  try {
    args = hoistAddressSpace(cmd, raw.slice(1));
  } catch {
    args = undefined; // reported by the dispatch below, with its real message
  }
  if (args) paintPreshell(args);
}

await import("../src/broker-guard-nats.ts"); // before anything dials: backoff + a hard broker budget on every connection (src/broker-guard.ts)
const { setConnMachine, setConnRole } = await import("../src/broker-guard.ts");
const { machineName } = await import("../src/host-stamp.ts");
// What this process's unnamed broker connections are called on the broker's /connz: `paw:<verb>@<machine>`.
if (cmd !== undefined && /^[a-z][a-z0-9-]*$/.test(cmd)) setConnRole(cmd);
const { registry } = await import("@cotal-ai/core");
const { cotaldViaNode, ensure, resolveSpace, stop } = await import("../src/lifecycle.ts");
const { loadAllCommands, loadCommandsFor } = await import("../src/command-modules.ts");

/** `paw dm`'s gate: a broker paw doesn't run (PAW_SERVER, a remote space) that is mid-restart — the
 *  team2027 broker redeploys on every push — is waited out within dm's budget instead of refused
 *  (src/dm-wait.ts). ONE deadline owns the whole verb: the gate's retries, ensure()'s lock queue and
 *  manager wait, the broker guard's connect backoff and dial timeouts (this process is the verb, so the
 *  guard's deadline is process-wide), then the send's presence wait and publish. */
async function gateDm(ensureFn: (deadline: number) => Promise<unknown>, args: string[], space: string): Promise<void> {
  const { dmWaitMs, retryUntil, startDmClock, dmDeadline, deadlineSpentMessage, meshExpiredMessage, waitingForMeshLine } = await import("../src/dm-wait.ts");
  const { DeadlineError, MeshUnreachableError } = await import("../src/lifecycle.ts");
  const { linkSeen, setBrokerDeadline } = await import("../src/broker-guard.ts");
  const { pawServer } = await import("../src/server.ts");
  const at = args.indexOf("--wait-for");
  const eq = args.find((a) => a.startsWith("--wait-for="));
  const waitMs = dmWaitMs(at >= 0 ? args[at + 1] : eq?.slice("--wait-for=".length));
  startDmClock();
  const deadline = dmDeadline(waitMs);
  setBrokerDeadline(deadline);
  const server = pawServer(space);
  const ensureNow = (): Promise<void> =>
    retryUntil(() => ensureFn(deadline), {
      deadline,
      retryable: (e) => e instanceof MeshUnreachableError,
      onWait: () => process.stderr.write(`${process.stderr.isTTY ? "\x1b[2m" : ""}${waitingForMeshLine(space, server)}${process.stderr.isTTY ? "\x1b[0m" : ""}\n`),
      expired: (e) => new Error(meshExpiredMessage({ space, server, budgetMs: waitMs, lastError: e, seen: linkSeen(server) }), { cause: e }),
    }).then(
      () => undefined,
      (e: unknown) => {
        if (e instanceof DeadlineError) throw new Error(deadlineSpentMessage(e), { cause: e });
        throw e;
      },
    );
  // The roster decides, with no lock: a never-seen name is refused now, a live agent needs no ensure() at all (the send
  // runs it only to wake one), everything else ensures here as before (src/dm.ts dmGate).
  await (await import("../src/dm.ts")).dmGate(args, space, server, deadline, waitMs, ensureNow);
}
const { serverFlagFor } = await import("../src/server-flag.ts");

/** Verbs bin/paw.ts answers itself without any registry Command — they load no command module. */
const INLINE_VERBS = new Set(["cotal", "down", "create", "send"]);

/** Commands that talk to the mesh — they need NATS reachable before they run. */
const NEEDS_MESH = new Set(["inbox", "msg", "ask", "who", "history", "watch", "files", "bind"]);
/** Commands that drive the control plane — they additionally need the manager answering.
 *  `dm` is here too: it spawns the folder's agent through the manager. (`open`/`attach` ensure after
 *  deciding they may — off a tty they refuse to create an agent, and that refusal must not boot a mesh.)
 *  (`sessions`/`log` are local reads; `adopt` runs its own ensure once it decides to start;
 *  `mailbox` is the daemon ensure() itself spawns — gating it would recurse into the lock.) */
const NEEDS_MANAGER = new Set(["dm", "tidy"]); // status, chat, open, attach, rename, rm, stop and hire ensure() themselves — each shares ensure()'s probe rail (lifecycle.ts ensureManagerOn)
/** Verbs that read EVERY space or none and so take no injected --space: `paw doctor` is a machine checkup, and the
 *  shell's PAW_SPACE must not narrow it (an explicit --space still does); `paw plugin` edits claude's config only; `paw feedback` talks to no mesh. */
const ALL_SPACE_VERBS = new Set(["doctor", "plugin", "feedback"]);
/** Verbs that write agent state (personas, pins, folders) — they name the space when PAW_SPACE picked it. */
const SPACE_WRITING_VERBS = new Set(["adopt", "hire", "rename", "rm", "archive", "unarchive", "move", "relocate", "nice", "sleep", "claude", "teleport", "cron"]);

/** Raw cotal verbs that drive the control plane — the passthrough must bring the manager up too,
 *  or a cold-machine `paw cotal ps`/`start` dead-ends on a mesh with no manager answering. */
const COTAL_NEEDS_MANAGER = new Set(["start", "ps", "stop", "attach", "spawn", "despawn"]);
// cotal verbs that talk to no mesh and reject a --space flag — passed through untouched.
const COTAL_SPACELESS = new Set(["feedback"]);

/** One-screen help: every registered (non-hidden) command + the raw-cotal passthrough hint. */
function help(): string {
  const commands = registry
    .all<Command>("command")
    .filter((c) => c.hidden !== true)
    .sort((a, b) => a.name.localeCompare(b.name));
  // The short form rides next to its verb (`attach, a`), so the help is where you learn them.
  const short = Object.fromEntries(Object.entries(SHORT_FORMS).map(([k, v]) => [v, k]));
  const label = (n: string) => (short[n] ? `${n}, ${short[n]}` : n);
  const width = Math.max(...commands.map((c) => label(c.name).length));
  const lines = commands.map((c) => `  ${label(c.name).padEnd(width)}  ${c.summary}`);
  return [
    "paw — warm claude agents on the cotal mesh, one per folder",
    "",
    "usage: paw <command> [args]",
    "",
    ...lines,
    `  ${"down".padEnd(width)}  stop the daemons paw started for this space`,
    "",
    "address another space: <agent>#<space> = <agent> --space <space>   (paw dm intern#team2027 \"hi\"; quote it under zsh extendedglob)",
    "raw cotal verbs: paw cotal <cmd> …   (subprocess passthrough to the cotal CLI)",
  ].join("\n");
}

/** One verb's help (`paw <verb> --help`, `paw help <verb>`), or undefined when it isn't a verb. */
function usageOf(verb: string): string | undefined {
  if (verb === "down") return verbHelp({ name: "down", usage: "down [--space <s>]", summary: "stop the daemons paw started for this space" });
  const c = registry.all<Command>("command").find((x) => x.name === verb);
  const short = Object.entries(SHORT_FORMS).find(([, v]) => v === verb)?.[0];
  return c && verbHelp(c, short);
}

// Only the verb's own module is evaluated (src/command-modules.ts) — loading all ~43 was most of a
// short command's startup. help, completion and an unknown word still load every one.
if (cmd === undefined || !INLINE_VERBS.has(cmd)) await loadCommandsFor(cmd);

// Help before anything else can run: an unknown word falls through to its own loud error below.
const helpVerb = cmd === "help" && raw[1] !== undefined && !raw[1].startsWith("-") ? expandShortForm(raw[1]) : wantsHelp && cmd !== "help" ? cmd : undefined;
const verbUsage = helpVerb === undefined ? undefined : usageOf(helpVerb);
if (verbUsage !== undefined) {
  console.log(verbUsage);
  process.exit(0);
}
if (cmd === "help" && helpVerb !== undefined) {
  process.stderr.write(`paw: no command "${helpVerb}" to show help for — run \`paw help\` for the list\n`);
  process.exit(1);
}

try {
  if (cmd === "cotal") {
    // `paw cotal <verb…>` escape hatch: spawn the COTAL composition root (bin/cotald.ts) as a
    // subprocess under plain node — runtime coordination, never a compile-time import. The verb still
    // gets a live mesh + the default --space, or it would run against a missing/wrong space.
    const rest = stripCotalNamespace(raw);
    if (rest.length === 0) {
      console.log("paw cotal <cmd> — passthrough to the cotal CLI; e.g. `paw cotal console`");
      process.exit(0);
    }
    const replyNote = oneShotReplyNote(rest);
    if (replyNote) console.error(replyNote);
    const spaceless = COTAL_SPACELESS.has(rest[0]);
    // The space this verb runs in — its `--space`, else PAW_SPACE or the default — is the one ensured, local
    // or remote: a local `--space` once fell through to PAW_SPACE here, as the command gate did (2026-12-01).
    const space = spaceless ? undefined : (explicitSpace(rest) ?? resolveSpace());
    const remote = space === undefined ? undefined : readRemoteMesh(space);
    if (space !== undefined) setConnMachine(machineName(space));
    if (space !== undefined) await ensure({ needMesh: true, needManager: COTAL_NEEDS_MANAGER.has(rest[0]), space });
    if (remote) {
      // cotal can't resolve a remote paw space by name: run it from the record root (its signer) with
      // the record's server and no --space — see remoteCotalArgv.
      const { argv: remoteArgv, droppedCreds } = remoteCotalArgv(rest, remote.server);
      if (droppedCreds)
        process.stderr.write(
          `paw: --creds dropped — a raw creds file can't make control calls; cotal mints the one-shot instrument from ${remote.root}/.cotal/auth\n`,
        );
      const [exec, args] = cotaldViaNode(remoteArgv);
      process.exit(await runCotalPassthrough(rest[0], exec, args, { cwd: remote.root, space: remote.space, remote: true }));
    }
    const [exec, args] = cotaldViaNode(space ? withDefaultSpace(rest, space) : rest);
    process.exit(await runCotalPassthrough(rest[0], exec, args, { space, remote: false }));
  }

  if (cmd === "claude") {
    // `paw claude <claude-args…>`: exec the REAL claude in THIS terminal, mesh-wired (src/claude.ts).
    // A DEDICATED early branch (peer of `cotal`), BEFORE the NEEDS_* gating and BEFORE withDefaultSpace:
    // claude.ts self-ensures, and appending a trailing `--space` would leak into the claude passthrough.
    // The remaining raw tokens go through verbatim (claude.ts peels its own --space/--name first).
    const { runClaude } = await import("../src/claude.ts");
    await runClaude(hoistAddressSpace(cmd, raw.slice(1)));
    process.exit(0); // runClaude normally process.exit()s on the child's exit; this is a fallback
  }

  if (cmd === "__complete" || cmd === "completion") {
    // `paw __complete <words…>` / `paw completion …`: shell-completion (src/commands/complete.ts).
    // A DEDICATED early branch, BEFORE withDefaultSpace/expandEqFlags — `__complete`'s argv is
    // another command's HALF-TYPED line (the last word is the one under the cursor: an appended
    // trailing --space would corrupt it), and `completion install` reads its positional shell arg
    // the same trailing slot withDefaultSpace would clobber (`install --space paw` → tries to
    // install for shell "--space"). Neither needs a space at all — both are local-only.
    const command = registry.all<Command>("command").find((c) => c.name === cmd)!;
    await command.run({ values: {}, positionals: [], raw: raw.slice(1) });
    process.exit(0);
  }

  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(help());
    process.exit(0);
  }

  if (cmd === "create") {
    // `create` was folded into `paw chat --fresh` (hard remove, no alias). Redirect, don't silently 404.
    throw new Error(
      `paw: \`create\` was folded into \`paw chat --fresh\` — run \`paw chat --fresh <folder>\` to birth a new agent.`,
    );
  }
  if (cmd === "send") {
    // There is no top-level `send` anymore (it was cotal's). Human→agent traffic is `paw dm` (the
    // reply lands in `paw inbox`); channel/role sends are `paw msg` / `paw ask`; the raw mesh send
    // stays reachable via `paw cotal send …`.
    throw new Error(
      "paw: no `send` command — use `paw dm <agent> \"<msg>\"` (reply lands in `paw inbox`), " +
        "`paw msg <#channel> \"<text>\"`, `paw ask <role> \"<text>\"`, or `paw cotal send …` for the raw mesh send.",
    );
  }
  if (cmd === "down") {
    // `down` is a paw lifecycle verb: tear down only the daemons paw started for this space.
    await stop({ space: downSpace(raw.slice(1), resolveSpace) });
    process.exit(0);
  }

  const find = () => registry.all<Command>("command").find((c) => c.name === cmd);
  // A verb whose src/command-modules.ts entry is missing or stale still resolves (check:dispatch catches the map).
  const command = find() ?? (await loadAllCommands(), find());
  if (!command) {
    // No silent fallthrough to cotal: an unknown word is an error, with the passthrough as the way out.
    throw new Error(`paw: unknown command "${cmd}" — run \`paw\` for the list, or \`paw cotal ${cmd} …\` for a raw cotal verb.`);
  }

  // The gate ensures the space the command runs in: --space / `<agent>#<space>` (hoisted to --space
  // FIRST), else PAW_SPACE or the default. A local --space once fell through to PAW_SPACE here, so
  // `paw attach yapless#paw` under PAW_SPACE=team2027 failed on team2027's hung manager (2026-12-01).
  const args = hoistAddressSpace(cmd, raw.slice(1));
  // A machine checkup over every space resolves no default space and gates nothing: it must run even
  // under an empty PAW_SPACE, one of the states it reports.
  if (ALL_SPACE_VERBS.has(cmd) && explicitSpace(args) === undefined) {
    await command.run({ values: {}, positionals: [], raw: expandEqFlags(args) });
  } else {
    // Unnamed, a spawning verb run inside an agent defaults to THAT agent's space (src/space.ts).
    const space = explicitSpace(args) ?? defaultSpaceFor(cmd);
    setConnMachine(machineName(space));
    const flagged = explicitSpace(raw.slice(1)) !== undefined;
    const choice = spaceChoiceOf({ space, flag: flagged, address: !flagged && explicitSpace(args) !== undefined, verb: cmd, env: process.env });
    noteSpaceChoice(choice);
    // A verb that WRITES agent state names the space when PAW_SPACE picked it: an `export PAW_SPACE=…` in a
    // shell rc is invisible, and it routed `paw adopt .` into another machine's space (2026-11-11).
    if (choice.how === "env" && SPACE_WRITING_VERBS.has(cmd)) process.stderr.write(`paw: space ${space} (from PAW_SPACE)\n`);
    // Before anything boots or dials: a `--server` that isn't this space's broker (on a space with no
    // remote record, anything but a local nats:// broker; on a recorded one, any other broker) is refused
    // here (#142), and the verb is handed the vetted value, so it dials what was checked. `mesh` writes
    // the record, so its --server is the one being recorded. Only an explicit --server is checked: a verb
    // without one must not start failing on a malformed PAW_SERVER or record it never reads.
    const serverFlag = explicitServer(args);
    const vetted = cmd !== "mesh" && serverFlag !== undefined ? withServer(args, serverFlagFor(space, serverFlag)) : args;
    if (cmd === "dm") await gateDm((deadline) => ensure({ needMesh: true, needManager: true, space, deadline }), vetted, space);
    else if (NEEDS_MANAGER.has(cmd)) await ensure({ needMesh: true, needManager: true, space });
    else if (NEEDS_MESH.has(cmd)) await ensure({ needMesh: true, space });

    const argv = expandEqFlags(withDefaultSpace(vetted, space));
    await command.run({ values: {}, positionals: [], raw: argv });
  }
} catch (err) {
  // A `paw chat` that failed before its banner: the skeleton frame promised a chat — take it down first.
  if (cmd === "chat") (await import("../src/chat-preshell.ts")).eraseFrame();
  // Operator-facing failures should read as one clear line, not a V8 stack dump. The errors paw
  // throws are already actionable; keep the full stack behind PAW_DEBUG for when it isn't.
  // Never exit 1 SILENTLY: an error with an empty message (or a thrown non-Error) used to print a blank
  // line, and a launchd log then showed a failed run with no reason. failureLine always names one.
  process.stderr.write(failureLine(cmd, err, !process.stderr.isTTY) + "\n");
  if (process.env.PAW_DEBUG) console.error(err);
  process.exit(1);
}
