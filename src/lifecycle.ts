/**
 * paw's daemon lifecycle: bring the mesh + control-plane manager up on demand so the operator
 * never runs `paw up` / `paw supervise` by hand, and tear down only what paw itself started.
 *
 * This builds on cotal — it never forks it. The mesh/manager are started by DRIVING cotal's public
 * `up`/`supervise` commands through bin/cotald.ts (the cotal composition root) under plain node
 * (cotaldViaNode) — never the current CLI runtime, which may be bun (bun can't host the mesh
 * manager's native node-pty). Reachability is
 * probed with cotal's isReachable, and the control plane with a real `ps` round-trip over a CotalEndpoint.
 * paw layers on top: a machine-wide default space (one shared mesh for all folder-named agents),
 * a serialized ensure() sequence, a one-shot respawn (never a loop), readiness gates so a following
 * `start` can't race, and per-space ownership markers under ~/.paw so stop() only kills paw's own
 * daemons — never the operator's hand-run mesh.
 */
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  readdirSync,
} from "node:fs";
import { cpus, homedir, loadavg, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chatStream,
  CotalEndpoint,
  createSpaceAuth,
  createSpaceStreams,
  dlvStream,
  dmStream,
  inboxStream,
  isReachable,
  mintCreds,
  probeConnect,
  mintLifecycleUid,
  newIdentity,
  taskStream,
} from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
// The machine-local workstation layer (auth paths, mesh registry) split out of core into
// @cotal-ai/workspace in cotal v0.8 (#120).
import { authDir, loadSpaceAuth, saveSpaceAuth } from "@cotal-ai/workspace";
import { daemonRoot } from "./release.ts";
import { supervisorScript } from "./supervisor.ts";
import { pawCotalRoot } from "./cotal-root.ts";
import { outsideGuiSession, spawnInGuiSession } from "./gui-session.ts";
import { withManagerControl, type ManagerControl } from "./control.ts";
import { LockTimeoutError, withFileLock, withFileLockAsync, type LockOpts } from "./lock.ts";
import { customServer, isRemoteSpace, pawServer } from "./server.ts";
import { assertIssuedStoresRetained } from "./issued-stores.ts";
import { readRemoteMesh } from "./remote-mesh.ts";
import { ensureShim, hubEnabled, hubModeFile, hubSocketPath, refuseHub } from "./hub/paths.ts";
import { STAMP_ENV } from "./log-stamp.ts";
import { checkLink, connectVerdict, diagnoseConnect, explainConnectFailure, LINK_STEP_MS, serverHostPort, SLOW_LINK_MS, slowLinkMs } from "./connect-diag.ts";
import { linkSeen } from "./broker-guard.ts";
import { classifyEndpointError, isAuthRefusal } from "./conn-state.ts";
import { reasonOf } from "./ux.ts";
import { retryUntil } from "./dm-wait.ts";
import { logOffset } from "./manager-log.ts";
import { HANG_STALE_MS, hangFact, hangRestartCommand, readHangState, type HangState } from "./hang-state.ts";

export interface EnsureOpts {
  /** Bring up (or adopt) the NATS mesh. Commands that talk to the mesh need this. */
  needMesh?: boolean;
  /** Bring up (or adopt) the control-plane manager. `start`/`ps`/`attach`/`stop` need this. */
  needManager?: boolean;
  /** The space to bring up. Required: every caller already knows the space it acts on (a parsed
   *  `--space`, `<agent>#<space>`, a record), and a fallback to PAW_SPACE here once probed team2027's
   *  hung manager for `paw attach yapless#paw` (2026-12-01). check:space-routing pins it. */
  space: string;
  /** Restart a running manager whose runtime differs from the resolved one. Only `paw runtime <r>` (or
   *  an explicit PAW_RUNTIME) asks for this: a switch despawns every agent, so a status/dm/keeper ensure()
   *  that merely notices a mismatch must never do it on its own. */
  switchRuntime?: boolean;
  /** The caller's own "does the manager answer?" probe, used in place of ensure's. `paw status` passes
   *  its ps read here so ONE resolved control rail serves both the probe and the status read — a
   *  resolve is ~0.5s of Ajv compile, and doing it twice was a third of `paw status`'s wall time. Must
   *  behave like the default probe: true iff a manager answered ok, never a throw. */
  managerProbe?: () => Promise<boolean>;
  /** Called once the broker is proven (or, on a remote space with a {@link managerProbe}, once it is
   *  about to be proven by that probe — see ensure()), still inside the lock, so a caller can start its
   *  own mesh work (paw chat's inbox + endpoint) concurrently with the manager/mailbox steps. Never
   *  called when ensure() fails before that point. */
  onMeshUp?: () => void;
  /** Don't print the "adopting an existing manager paw doesn't own — its runtime may not be <r>" advisory.
   *  For callers that only stop/start agents on whatever manager runs (relocate): the runtime is the one
   *  the agent already ran under, so the line is noise there (and printed mid-dry-run, it read as a fault). */
  quietForeignManager?: boolean;
  /** The caller's own deadline (epoch ms) — `paw dm --wait-for`'s one budget (src/dm-wait.ts dmDeadline). It
   *  owns ensure()'s WAITS: the lifecycle lock queue (else up to {@link LIFECYCLE_LOCK_HOLD_MS}) and a running
   *  manager's readiness (else {@link MANAGER_READY_MS}) end at it, each with a {@link DeadlineError} or the
   *  manager's own "isn't answering". Booting paw's own daemons (a local mesh, the hub, a fresh manager) is
   *  work, not a wait, and keeps its own caps. */
  deadline?: number;
}

/** ensure() stopped waiting because the caller's {@link EnsureOpts.deadline} came. The message names what it
 *  waited on and for how long; the caller adds what that means for its verb. */
export class DeadlineError extends Error {
  override name = "DeadlineError";
}

/** What is left of a deadline, never negative; `undefined` (no deadline) = `otherwise`. */
const msUntil = (deadline: number | undefined, otherwise: number): number => (deadline === undefined ? otherwise : Math.max(0, deadline - Date.now()));

/** Machine-wide default space. A folder maps to an agent NAME, not a space, so every paw agent
 *  shares ONE mesh and can address its peers. PAW_SPACE overrides for an isolated mesh. */

/** The single space all paw agents share unless explicitly overridden. */
import { resolveSpace } from "./space.ts";
import { PS_ENV } from "./ps-env.ts";
import { mailboxOwnerHome, managerOwnerHome, sameHome } from "./daemon-home.ts";
export { mailboxOwnerHome, managerOwnerHome, sameHome };
import { heldMessage, holdOn, migratePersonaCwd, reportPersonaCwd } from "./persona-cwd-gate.ts";
import { migratePersonaChannels, reportPersonaChannels } from "./persona-channels.ts";
import { assertPluginLaunchable, claudeSeatPersonas } from "./cotal-plugin.ts";
import { resolveSeatCap, seatCapArgs, seatCapOfCommands, seatCapText, MAX_SEATS_ENV } from "./seat-cap.ts";
export { resolveSpace };

/** The manager runtimes bin/cotald.ts registers (pty ships with the manager; tmux/cmux are the
 *  imported integrations). `pty` = headless warm agents (paw's default); `cmux`/`tmux` give each
 *  agent its own visible terminal tab/pane. */
export type Runtime = "pty" | "tmux" | "cmux";
export const RUNTIMES: readonly Runtime[] = ["pty", "tmux", "cmux"];

/** Parse a string into a Runtime, or undefined if it isn't one — for validating persisted/env values. */
function asRuntime(v: string | undefined): Runtime | undefined {
  const t = v?.trim();
  return t && (RUNTIMES as readonly string[]).includes(t) ? (t as Runtime) : undefined;
}

/** The runtime paw brings the manager up under, in precedence order:
 *    1. `PAW_RUNTIME` env (a one-shot override) — fails LOUD on garbage, never silently falls back;
 *    2. the space's sticky preference file (`paw runtime <r>`), only when a `space` is passed;
 *    3. `pty` (paw's headless default).
 *  The env stays fail-loud (a typo'd runtime should stop, not headlessly ignore the operator); a
 *  garbage preference FILE is ignored (it's read back, not typed live — treat corruption as unset). */
export function resolveRuntime(space?: string): Runtime {
  const env = process.env.PAW_RUNTIME?.trim();
  if (env) {
    const r = asRuntime(env);
    if (!r) throw new Error(`paw: PAW_RUNTIME="${env}" is not a runtime — expected ${RUNTIMES.join(", ")}`);
    return r;
  }
  if (space !== undefined) {
    const pref = readRuntimePreference(space);
    if (pref) return pref;
  }
  return "pty";
}

/**
 * Refuse a runtime paw's lifecycle structurally can't drive, BEFORE it kills a working manager to
 * switch. `cmux` spawns each agent into a cmux surface, which needs `CMUX_SOCKET_PATH` in the
 * spawning process — but paw starts the manager as a DETACHED daemon. That daemon inherits the
 * launching shell's env, so cmux works ONLY when `paw` itself is run from inside a cmux surface;
 * otherwise the manager comes up but every agent spawn fails ("cmux couldn't reach the app"). Fail
 * loud early so `paw runtime cmux` never strands the operator with a manager that can't spawn. `pty`
 * and `tmux` are always usable (tmux auto-starts its own server). Raw `paw cotal supervise --runtime
 * cmux` from inside cmux stays available — this only gates paw's OWN auto-managed daemon.
 */
export function assertRuntimeUsable(runtime: Runtime): void {
  if (runtime !== "cmux") return;
  // cmux is a SINGLETON app reachable over a stable DEFAULT unix socket — `cmux ping` finds it from
  // any shell, no cmux surface needed. paw starts the manager WITHOUT a surface-tied CMUX_SOCKET_PATH
  // (see startManagerDaemon), so probe exactly the way the manager will reach it: with that var unset.
  // (A stale surface socket the CLI would PREFER over the default is the "only works from the same
  // tab" bug — probing the default is the honest reachability signal.)
  const env = withToolPath({ ...process.env });
  delete env.CMUX_SOCKET_PATH;
  const r = spawnSync(cmuxBin(), ["ping"], { stdio: "ignore", env });
  if (r.error || r.status !== 0) {
    throw new Error(
      "paw: cmux runtime requested but the cmux app isn't reachable (`cmux ping` failed) — is cmux " +
        "running? Use `paw runtime tmux` or `paw runtime pty` otherwise.",
    );
  }
}

/** paw's per-space state dir under ~/.paw (pid/lock/log + ownership markers). Kept separate from
 *  cotal's `.cotal/` so paw owns its own singleton bookkeeping and cotal keeps creds/agent-files. */
/** paw's state root: `PAW_HOME`, else `~/.paw`. */
export function pawHomeDir(): string {
  return process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
}

function pawDir(space: string): string {
  const dir = join(pawHomeDir(), "spaces", space);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function meshPidPath(space: string): string {
  return join(pawDir(space), "mesh.pid");
}
function managerPidPath(space: string): string {
  return join(pawDir(space), "manager.pid");
}
/** Records the runtime paw last started the manager under, next to manager.pid — so ensure() can
 *  tell a running pty manager from a requested cmux one and restart on a mismatch. */
function managerRuntimePath(space: string): string {
  return join(pawDir(space), "manager.runtime");
}
/** The recorded runtime of the manager paw started, or undefined if there's no (valid) marker.
 *  Exported for `paw runtime` (the "last started" line) — a per-space daemon marker, dropped on down. */
export function readRuntimeMarker(space: string): Runtime | undefined {
  return asRuntime(existsSync(managerRuntimePath(space)) ? readFileSync(managerRuntimePath(space), "utf8") : undefined);
}

/** The sticky per-space runtime preference the operator last set with `paw runtime <r>`. Unlike the
 *  manager.runtime MARKER (which daemon paw started, dropped on `paw down`), this is a DURABLE choice
 *  that outlives daemons — `stop()`/`paw down` keeps it. `~/.paw/spaces/<space>/runtime`. */
export function runtimePreferencePath(space: string): string {
  return join(pawDir(space), "runtime");
}
/** The space's runtime preference, or undefined if unset / garbage on disk (corruption → treat as
 *  unset so resolveRuntime falls through to pty, never fails loud on a file it read back itself). */
export function readRuntimePreference(space: string): Runtime | undefined {
  const p = runtimePreferencePath(space);
  return asRuntime(existsSync(p) ? readFileSync(p, "utf8") : undefined);
}
/** Persist the space's sticky runtime preference (validated by the caller against RUNTIMES). */
export function writeRuntimePreference(space: string, r: Runtime): void {
  writeFileSync(runtimePreferencePath(space), r);
}
function mailboxPidPath(space: string): string {
  return join(pawDir(space), "mailbox.pid");
}
function mailboxLogPath(space: string): string {
  return join(pawDir(space), "mailbox.log");
}
function meshLogPath(space: string): string {
  return join(pawDir(space), "mesh.log");
}
export function managerLogPath(space: string): string {
  return join(pawDir(space), "manager.log");
}
function lockPath(space: string): string {
  return join(pawDir(space), "lifecycle.lock");
}
/** Where cotal drops the detached mesh's JetStream store; pinned by paw so it's stable per space. */
function meshStoreDir(space: string): string {
  return join(pawDir(space), "nats");
}

/** True if `pid` is a live process. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Read a recorded pid from one of paw's ownership markers, or undefined if absent/garbage. */
function readPid(path: string): number | undefined {
  if (!existsSync(path)) return undefined;
  const pid = Number(readFileSync(path, "utf8").trim());
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

/** Record a pid paw started, so stop() knows it owns this daemon. */
function writePid(path: string, pid: number): void {
  writeFileSync(path, String(pid));
}

/** Last `tailN` lines of a log file (for surfacing a failed boot), or a note if it's missing. */
function tail(path: string, tailN = 25): string {
  if (!existsSync(path)) return `(no log at ${path})`;
  const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0);
  return lines.slice(-tailN).join("\n");
}

/** How long one ensure()/restart/stop can legitimately hold the lifecycle lock on a COLD, loaded
 *  machine: `cotal up` (spawnSync timeout {@link MESH_UP_TIMEOUT_MS}) + the adopt wait
 *  ({@link MESH_ADOPT_WAIT_MS}) + the hub ({@link HUB_READY_MS}) + the manager's readiness window
 *  ({@link MANAGER_READY_MS}), twice on a rollback. The lock is held across all of it. */
export const LIFECYCLE_LOCK_HOLD_MS = 480_000; // 180s + a fresh start's retries: 4 × MANAGER_BOOT_CAP_MS + MANAGER_RETRY_BACKOFF_MS
/**
 * Wait opts for the lifecycle lock. WHY not lock.ts's defaults (30s wait, 60s age-out): at LOGIN three
 * launchd jobs (fleet `paw start`, `paw global`, `paw web`) all call ensure() at once on a cold, loaded
 * machine, and the one that wins boots the mesh + manager while the others wait. That boot can outlast
 * 30s, so the waiters failed with "timed out acquiring lifecycle lock" — and with the 60s age-out a
 * later waiter broke the LIVE holder's lock and booted a second mesh/manager beside it. A dead holder
 * is still broken at once (pid stamp); the age test only catches a pid recycled across a reboot.
 */
export const LIFECYCLE_LOCK_OPTS: LockOpts = { maxWaitMs: LIFECYCLE_LOCK_HOLD_MS, staleMs: LIFECYCLE_LOCK_HOLD_MS + 60_000 };

/**
 * Serialize the whole ensure/stop sequence under paw's per-space lifecycle lock (src/lock.ts: O_EXCL,
 * pid-stamped, a dead holder broken at once). Async so the lock spans the awaited boot. A waiter says
 * so on stderr once — a cold boot can keep it waiting for a minute, and a silent wait reads as a hang.
 */
async function withLock<T>(space: string, fn: () => Promise<T>, deadline?: number): Promise<T> {
  const path = lockPath(space);
  try {
    return await withFileLockAsync(path, fn, {
      ...LIFECYCLE_LOCK_OPTS,
      maxWaitMs: Math.min(LIFECYCLE_LOCK_HOLD_MS, msUntil(deadline, LIFECYCLE_LOCK_HOLD_MS)),
      onWait: (holder) => console.error(`◌ another paw command${holder !== undefined ? ` (pid ${holder})` : ""} is starting ${space}…`),
    });
  } catch (e) {
    if (deadline === undefined || !(e instanceof LockTimeoutError) || e.lockPath !== path) throw e;
    throw new DeadlineError(
      `paw: space ${space} is busy — another paw command${e.holder !== undefined ? ` (pid ${e.holder})` : ""} still held its lifecycle lock when this command's time ran out (waited ${Math.round(e.waitedMs / 1000)}s)`,
      { cause: e },
    );
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The node binary the DAEMONS run with, resolved ABSOLUTELY — never via PATH (see nodeBin). The CLI
 * may run under bun (fast startup), but the daemons MUST be node: bun can't drive @lydell/node-pty's
 * native ioctl, so a bun-spawned manager produces pty stubs that never become claude (it bricked every
 * agent twice). WHY absolute (2026-08-04): Raycast, launchd and any stripped env have no node on PATH,
 * and paw used to work right up until it had to START a daemon, then die in a log.
 */
/** Resolve nvm's DEFAULT node the way nvm does, without sourcing nvm.sh: follow the alias chain
 *  (`default` → `stable` / `lts/*` / `24` / `v24.13.0`) to a versioned install under `<nvmDir>/versions/node`.
 *  `stable`/`node`/`latest` = highest installed; `lts/*` = its alias file if present, else the highest
 *  installed EVEN major; a bare/partial version = highest installed match. Returns undefined when nvm
 *  isn't here or nothing matches — never a fabricated path. nvmDir is injectable so tests can build a
 *  fake tree. */
export function resolveNvmDefault(nvmDir = join(homedir(), ".nvm")): string | undefined {
  const versionsDir = join(nvmDir, "versions", "node");
  let installed: string[];
  try {
    installed = readdirSync(versionsDir).filter((d) => /^v\d+\.\d+\.\d+$/.test(d));
  } catch {
    return undefined;
  }
  const byNewest = [...installed].sort((a, b) => cmpSemver(b, a));
  const readAlias = (name: string): string | undefined => {
    try { return readFileSync(join(nvmDir, "alias", name), "utf8").trim() || undefined; } catch { return undefined; }
  };
  let ref = readAlias("default");
  for (let hops = 0; ref && hops < 8; hops++) {
    if (ref === "stable" || ref === "node" || ref === "latest") { ref = byNewest[0]; break; }
    if (ref === "lts/*") { const a = readAlias("lts/*"); ref = a ?? byNewest.find((v) => Number(v.slice(1).split(".")[0]) % 2 === 0); if (!a) break; continue; }
    if (/^v\d+\.\d+\.\d+$/.test(ref)) break;
    const partial = ref.replace(/^v/, "");
    if (/^\d+(\.\d+)?$/.test(partial)) { ref = byNewest.find((v) => v.slice(1) === partial || v.slice(1).startsWith(partial + ".")); break; }
    const next = readAlias(ref); // a named alias pointing at another alias/version
    if (!next) return undefined;
    ref = next;
  }
  if (!ref) return undefined;
  const bin = join(versionsDir, ref, "bin", "node");
  return existsSync(bin) ? bin : undefined;
}
function cmpSemver(a: string, b: string): number {
  const pa = a.slice(1).split(".").map(Number), pb = b.slice(1).split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

/** The node the DAEMONS run under. nvm's default comes FIRST — on this box node comes from nvm, never
 *  brew (operator rule, 2026-09-01); brew node is merely what sits in PATH, which is why `process.execPath`
 *  kept resolving to it and a `brew upgrade node` then took every daemon down. The running process's own
 *  node is next (a CLI already under nvm), then the fixed system paths as a last resort. Fails loud when
 *  nothing is found — a bare "node" would fail later as somebody else's error. */
export function nodeBin(): string {
  const nvm = resolveNvmDefault();
  if (nvm) return nvm;
  if (basename(process.execPath) === "node") return process.execPath;
  const candidates = ["/usr/local/bin/node", "/opt/homebrew/bin/node", "/usr/bin/node"];
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    throw new Error(
      `paw: can't find a node binary to run the daemons with (no nvm default under ~/.nvm; looked in ${candidates.join(", ")}). ` +
        `paw's daemons must run under plain node; install node via nvm (\`nvm alias default <v>\`) or put it at one of those paths.`,
    );
  }
  return found;
}

/** Does node `version` strip TypeScript by default (no flag)? 22.18+ on the 22 line, 23.6+ after. */
export function stripsTypesNatively(version: string): boolean {
  const [maj, min] = version.replace(/^v/, "").split(".").map(Number);
  if (maj === 22) return min >= 18;
  if (maj === 23) return min >= 6;
  return maj > 23;
}

const nodeVersions = new Map<string, string>();
/** The version of the DAEMONS' node, which need not be this process's runtime (the CLI may be bun).
 *  One exec per binary per process — cheap next to the spawn it guards. */
function nodeVersionOf(node: string): string {
  if (node === process.execPath && !process.versions.bun) return process.versions.node;
  let v = nodeVersions.get(node);
  if (!v) {
    v = execFileSync(node, ["-p", "process.versions.node"], { encoding: "utf8", timeout: 10_000 }).trim();
    nodeVersions.set(node, v);
  }
  return v;
}

/**
 * Build the argv to run `entry` (a .ts composition root) under PLAIN node, which strips the types
 * itself. No tsx and no wrapper process: tsx's require hook cost ~460MB just loading cotal's 4MB
 * mcp.cjs (20MB under plain node, measured), and every tsx launch was TWO processes (cli.mjs plus the
 * node child it re-execs). Node is ABSOLUTE (see nodeBin), so the spawn has no PATH dependency, and
 * the entry comes from the RELEASE with its own node_modules beside it — one self-consistent tree.
 * Fails loud on a node too old to strip types: otherwise the daemon dies at line one with
 * ERR_UNKNOWN_FILE_EXTENSION in a log while the terminal says "mesh failed to start".
 */
function viaNode(entry: string, sub: string[]): [string, string[]] {
  const node = nodeBin();
  const version = nodeVersionOf(node);
  if (!stripsTypesNatively(version)) {
    throw new Error(
      `paw: the daemons' node (${node}, v${version}) can't run TypeScript natively — it needs node >= 22.18 ` +
        `(or >= 23.6). Install a newer node with nvm and \`nvm alias default <v>\`.`,
    );
  }
  return [node, [entry, ...sub]];
}

/** Resolve one of paw's composition roots INSIDE the pinned release, never inside the operator's
 *  checkout. Every daemon entry — bin/cotald.ts and bin/paw.ts alike — goes through here, so
 *  "which paw is about to run" is one lookup, taken fresh at spawn time. */
function daemonEntry(...parts: string[]): string {
  return join(daemonRoot(), ...parts);
}

/** Drive a raw cotal verb through bin/cotald.ts — the COTAL composition root (runCli + manager +
 *  connector). Used for the daemons (`up`, `supervise`) and exported for bin/paw.ts's
 *  `paw cotal <verb>` passthrough (runtime coordination, never a compile-time import). */
export function cotaldViaNode(sub: string[]): [string, string[]] {
  return viaNode(daemonEntry("bin", "cotald.ts"), sub);
}

/** Drive a PAW command through bin/paw.ts — for daemons that ARE paw commands (the mailbox beacon,
 *  and `paw web` re-execing itself off bun — see {@link reexecUnderNode}). */
export function pawViaNode(sub: string[]): [string, string[]] {
  return viaNode(daemonEntry("bin", "paw.ts"), sub);
}

/**
 * Re-exec a paw command under plain node when the CLI is running under bun, and return true if we did.
 *
 * paw's rule has always been "the CLI may run under bun, the DAEMONS must be node" — written for
 * node-pty's ioctl, which bun cannot drive. `paw web` is a long-running daemon started through that
 * same CLI, so it inherited bun, and hit a SECOND incompatibility: **bun's node:http server never
 * emits `upgrade`**, so the WebSocket handshake gets no reply at all. Measured side by side on the same
 * code: bun answers nothing (the client sits on "connecting…" until it times out), node returns
 * `101 Switching Protocols` immediately. Without the socket the browser has only its 2s poll, which
 * the browser itself throttles hard in a background tab — so messages appear to arrive only when you
 * focus or reload the page, which is exactly how it was reported.
 *
 * Re-exec rather than refuse: the operator asked for a server, and "run it a different way" is paw's
 * job, not theirs. The child inherits stdio so it looks identical from the terminal, and its exit code
 * becomes ours.
 */
export function reexecUnderNode(sub: string[]): boolean {
  if (!process.versions.bun) return false;
  const [cmd, args] = pawViaNode(sub);
  const child = spawn(cmd, args, { stdio: "inherit", env: daemonEnv(process.env) });
  child.on("exit", (code, signal) => {
    // A child killed by a signal has no exit code of its own; say which signal before exiting 1.
    if (signal) console.error(`paw: the node re-exec of \`paw ${sub[0] ?? ""}\` was killed by ${signal}`);
    process.exit(signal ? 1 : (code ?? 0));
  });
  // Forward the signals an operator actually sends a foreground server, so Ctrl-C stops the CHILD
  // rather than orphaning it behind a dead parent.
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
  return true;
}

/**
 * Are we running INSIDE a cotal-managed agent (vs a plain operator shell)? cotal stamps COTAL_NAME +
 * COTAL_SPACE on a managed agent's process, and every tool subprocess it spawns inherits them; an
 * operator shell has neither. Returns the agent's name when it belongs to THIS space, else undefined —
 * this is how `paw restart` knows it's about to kill its own caller and must hand off to a detached
 * child rather than bounce synchronously (which would die mid-revive).
 */
export function agentSelfName(space: string): string | undefined {
  const name = process.env.COTAL_NAME?.trim();
  if (!name) return undefined;
  const s = process.env.COTAL_SPACE?.trim();
  if (s && s !== space) return undefined; // an agent bound to a DIFFERENT space — not our caller here
  return name;
}

function restartPidPath(space: string): string {
  return join(pawDir(space), "restart.pid");
}
/** Where a detached self-restart streams its progress (the caller is dead by then — this is the record). */
export function restartLogPath(space: string): string {
  return join(pawDir(space), "restart.log");
}

/** True while a detached self-restart is in flight (its pidfile names a LIVE process). The guard that
 *  stops a second `paw restart` from stacking a competing bounce — the multi-manager mess of 2026-07-13. */
export function restartInFlight(space: string): boolean {
  const pid = readPid(restartPidPath(space));
  return pid !== undefined && alive(pid);
}

/**
 * Hand the fleet restart to a DETACHED child that outlives this process. `paw restart` run from INSIDE a
 * managed agent (see {@link agentSelfName}) can't finish synchronously: the bounce's revive step kills
 * its own caller mid-command → half-restart / stacked managers. So the caller spawns a detached
 * `paw restart` (plain node, reparented to launchd, COTAL_* stripped so the child isn't seen as an agent
 * and can't re-detach) that completes bounce + revive, then wakes `wakeAgent` back into a turn (a
 * respawned claude session sits idle until messaged). Pidfile-guarded so it can't stack. Returns false
 * if a restart is already in flight.
 */
/** The env var carrying the manager pids a hand-off's parent decided to bounce (comma-separated; empty = none was
 *  running). The child skips the bounce when they are gone and the fleet already runs the target (manager-fingerprint.ts). */
export const DECIDED_PIDS_ENV = "PAW_RESTART_DECIDED_PIDS";

/** The hand-off child's argv + env. `--full`: the parent already decided this restart bounces the manager (it only
 *  detaches then); `decidedPids`: the manager it decided on, so the child can tell a fleet another restart bounced in
 *  between. Pure; check:smart-restart. */
export function detachedRestartSpec(space: string, runtime: Runtime | undefined, wakeAgent: string, decidedPids: readonly number[]): { argv: string[]; env: Record<string, string> } {
  return { argv: ["restart", ...(runtime ? [runtime] : ["--full"]), "--space", space], env: { PAW_WAKE_AGENT: wakeAgent, [DECIDED_PIDS_ENV]: decidedPids.join(",") } };
}

/** The decided pids a hand-off child was started with ({@link detachedRestartSpec}). A child without them, or with a
 *  malformed list, fails loud: it would bounce on a verdict it can't check. Pure. */
export function decidedPidsOf(env: NodeJS.ProcessEnv): number[] {
  const raw = env[DECIDED_PIDS_ENV];
  if (raw === undefined) throw new Error(`paw: a detached restart (PAW_WAKE_AGENT=${env.PAW_WAKE_AGENT}) started without ${DECIDED_PIDS_ENV} — can't tell whether the fleet was bounced since its parent decided; nothing was restarted`);
  if (raw === "") return [];
  const pids = raw.split(",").map((p) => Number(p));
  if (!pids.every((p) => Number.isInteger(p) && p > 0)) throw new Error(`paw: ${DECIDED_PIDS_ENV}="${raw}" is not a list of pids — nothing was restarted`);
  return pids;
}

export function spawnDetachedRestart(space: string, runtime: Runtime | undefined, wakeAgent: string, decidedPids: readonly number[]): boolean {
  if (restartInFlight(space)) return false;
  const out = openSync(restartLogPath(space), "a");
  try {
    const spec = detachedRestartSpec(space, runtime, wakeAgent, decidedPids);
    const [cmd, args] = pawViaNode(spec.argv);
    const env = loggedDaemonEnv(spec.env);
    for (const k of Object.keys(env)) if (k.startsWith("COTAL_")) delete env[k]; // not an agent → don't re-detach
    const child = spawn(cmd, args, { detached: true, stdio: ["ignore", out, out], env });
    child.unref();
    if (child.pid) writePid(restartPidPath(space), child.pid);
    return true;
  } finally {
    closeSync(out);
  }
}

/** The detached child's final step: wake the agent it just revived so it RESUMES (a respawned session
 *  is idle until it gets a turn), then drop the in-flight pidfile. Best-effort — nudges via `paw dm` so
 *  it rides the same ensure/resolve/retry path a normal DM does. */
export function finishDetachedRestart(space: string, agent: string): void {
  try {
    const [cmd, args] = pawViaNode(["dm", agent, "↻ restarted onto the latest code — resume where you left off", "--space", space]);
    spawnSync(cmd, args, { stdio: "inherit", timeout: 90_000, env: daemonEnv() });
  } catch {
    /* best-effort wake — a delivery failure must not strand the pidfile */
  } finally {
    rmSync(restartPidPath(space), { force: true });
  }
}

// ---- detached self-handoffs: a verb that would kill its own caller (adopt, relocate, archive) -------
/** A verb run from INSIDE the agent/claude it is about to stop: it hands the work to a detached child
 *  (see {@link spawnDetachedHandoff}) whose progress lands in `<kind>.log`, guarded by `<kind>.pid`.
 *  A `key` scopes one to an agent (`archive.<name>.pid`): two agents may archive themselves at once. */
export type HandoffKind = "adopt" | "relocate" | "archive" | "rename";
const handoffBase = (kind: HandoffKind, key?: string): string => (key ? `${kind}.${key}` : kind);
function handoffPidPath(space: string, kind: HandoffKind, key?: string): string {
  return join(pawDir(space), `${handoffBase(kind, key)}.pid`);
}
/** Where a detached handoff streams progress (its caller is dead by the time it finishes — this log is the record). */
export function handoffLogPath(space: string, kind: HandoffKind, key?: string): string {
  return join(pawDir(space), `${handoffBase(kind, key)}.log`);
}
/** True while a detached handoff of `kind` is in flight (its pidfile names a LIVE process). */
export function handoffInFlight(space: string, kind: HandoffKind, key?: string): boolean {
  const pid = readPid(handoffPidPath(space, kind, key));
  return pid !== undefined && alive(pid);
}
/** The env var a detached handoff child carries, so it knows not to hand off again and to drop its pidfile. */
export function handoffEnvKey(kind: HandoffKind): string {
  return `PAW_${kind.toUpperCase()}_INFLIGHT`;
}
/**
 * Run `paw <sub…>` as a DETACHED child that outlives its caller: plain node, reparented to launchd,
 * COTAL_* stripped (it isn't an agent, so it can't re-detach), `PAW_<KIND>_INFLIGHT=1` set so it drops
 * the pidfile when done. The in-flight CHECK + pidfile WRITE run under a lock so two near-simultaneous
 * calls can't both spawn (TOCTOU) — a caller's own handoffInFlight check is advisory, this one is
 * authoritative. `cwd` moves the child out of a folder it may remove (archive). Returns false if one is
 * already in flight.
 */
export function spawnDetachedHandoff(
  space: string,
  kind: HandoffKind,
  sub: string[],
  extraEnv: NodeJS.ProcessEnv = {},
  opts: { key?: string; cwd?: string } = {},
): boolean {
  return withFileLock(`${handoffPidPath(space, kind, opts.key)}.lock`, () => {
    if (handoffInFlight(space, kind, opts.key)) return false;
    const out = openSync(handoffLogPath(space, kind, opts.key), "a");
    try {
      const [cmd, args] = pawViaNode(sub);
      const env = loggedDaemonEnv({ ...extraEnv, [handoffEnvKey(kind)]: "1" });
      for (const k of Object.keys(env)) if (k.startsWith("COTAL_")) delete env[k]; // child isn't an agent
      const child = spawn(cmd, args, { detached: true, stdio: ["ignore", out, out], env, ...(opts.cwd ? { cwd: opts.cwd } : {}) });
      child.unref();
      if (!child.pid) throw new Error(`paw: couldn't spawn the detached ${kind} (no pid) — see ${handoffLogPath(space, kind, opts.key)}`);
      writePid(handoffPidPath(space, kind, opts.key), child.pid);
      return true;
    } finally {
      closeSync(out);
    }
  });
}
/** A detached handoff child's final step: drop the in-flight pidfile. */
export function finishDetachedHandoff(space: string, kind: HandoffKind, key?: string): void {
  rmSync(handoffPidPath(space, kind, key), { force: true });
}

/** Where a detached self-adopt streams progress (the claude that launched it is dead by the time the
 *  new mesh agent is live — this log is the record). */
export function adoptLogPath(space: string): string {
  return handoffLogPath(space, "adopt");
}
/** True while a detached self-adopt is in flight. Stops a second `paw adopt .` stacking a competing takeover. */
export function adoptInFlight(space: string): boolean {
  return handoffInFlight(space, "adopt");
}
/**
 * Hand a self-adopt to a DETACHED child that outlives the claude it's about to kill. `paw adopt .` run
 * from INSIDE a claude session can't finish synchronously: making the session a mesh agent means killing
 * the very claude whose Bash tool is running this command. The child runs the SYNCHRONOUS
 * make-before-break takeover — it has no claude ancestor, so it brings the new agent up, confirms it
 * live, THEN kills the old claude. Returns false if an adopt is already in flight.
 */
export function spawnDetachedAdopt(space: string, folder: string, sessionId: string, name: string | undefined): boolean {
  const sub = ["adopt", folder, "--resume", sessionId, "--force", "--no-attach", "--space", space];
  if (name) sub.push("--name", name);
  return spawnDetachedHandoff(space, "adopt", sub);
}
/** The detached self-adopt child's final step: drop the in-flight pidfile. No wake-dm — unlike a restart
 *  (which nudges the agent to resume its task), an adopted session comes up idle and the operator
 *  attaches it, so there's nothing to wake. */
export function finishDetachedAdopt(space: string): void {
  finishDetachedHandoff(space, "adopt");
}

/** Nudge a revived agent into a turn via `paw dm` (a respawned session sits idle until messaged). Best-effort:
 *  the caller logs a failure, it never strands a pidfile. */
export function wakeAgent(space: string, agent: string, text: string): { ok: boolean; detail: string } {
  const [cmd, args] = pawViaNode(["dm", agent, text, "--space", space]);
  const r = spawnSync(cmd, args, { stdio: "inherit", timeout: 90_000, env: daemonEnv() });
  return r.status === 0 ? { ok: true, detail: "" } : { ok: false, detail: r.error?.message ?? `paw dm exited ${r.status ?? r.signal}` };
}

/** Where `cotal up --detach` records the detached mesh server's pid. Root-RELATIVE, so it must use
 *  the space's PINNED root (see pawCotalRoot) — resolved from the cwd it would read, and `paw down`
 *  would then kill, whichever unrelated checkout the operator happened to be standing in. */
function cotalNatsPidPath(space: string): string {
  return join(pawCotalRoot(space), ".cotal", "nats.pid");
}

/** NODE_OPTIONS preload flags, in both `--flag path` and `--flag=path` spellings. */
const PRELOAD_FLAGS = ["--require", "-r", "--import"];

/**
 * Drop preloads from NODE_OPTIONS whose target no longer exists; undefined when nothing survives.
 *
 * WHY: cmux wraps a claude session with `NODE_OPTIONS=--require=<tmp>/cmux-claude-node-options/
 * restore-node-options.cjs`, then REAPS that temp dir out from under the still-running session (the
 * same reaping src/images.ts stages pasted images around). Every node process spawned from such a
 * session dies at preload with MODULE_NOT_FOUND before reaching a line of its own code. paw's
 * detached children inherit the operator's env, so `paw adopt .` from that terminal printed its
 * "⟳ adopting…" banner from the PARENT while the child was already dead — the traceback went to
 * adopt.log, so the terminal showed a success banner and nothing happened, twice (2026-07-29).
 *
 * A preload that isn't on disk cannot be honoured and isn't paw's to keep, so drop it and say so,
 * rather than let node kill a daemon with a stack trace about a file the operator never named.
 * Only ABSOLUTE (and `file://`) targets are checked: a bare specifier (`--import tsx`) resolves from
 * node_modules at load time and a relative one against the CHILD's cwd, so neither is ours to judge.
 */
export function sanitizeNodeOptions(value: string | undefined): string | undefined {
  if (!value?.trim()) return value;
  const toks = value.split(/\s+/).filter(Boolean);
  const kept: string[] = [];
  const dropped: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    const eq = tok.indexOf("=");
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    if (!PRELOAD_FLAGS.includes(flag)) {
      kept.push(tok);
      continue;
    }
    const inline = eq !== -1;
    const target = inline ? tok.slice(eq + 1) : toks[i + 1];
    // A preload flag with no target is malformed — pass it through untouched; node's own error names
    // the real problem better than a silent paw edit would.
    if (target === undefined || !stalePreload(target)) {
      kept.push(tok);
      if (!inline && target !== undefined) kept.push(toks[++i]);
      continue;
    }
    dropped.push(target);
    if (!inline) i++;
  }
  if (dropped.length)
    console.error(`paw: dropped ${dropped.length} stale NODE_OPTIONS preload(s) — ${dropped.join(", ")} (no longer on disk)`);
  return kept.length ? kept.join(" ") : undefined;
}

/** Is this preload target a path we can check AND missing? Unresolvable shapes answer false. */
function stalePreload(target: string): boolean {
  let path = target;
  if (path.startsWith("file://")) {
    try {
      path = fileURLToPath(path);
    } catch {
      return false; // a malformed URL is node's to complain about, not ours to drop
    }
  } else if (!isAbsolute(path)) {
    return false; // bare specifier or child-cwd-relative — not resolvable from here
  }
  return !existsSync(path);
}

/**
 * Directories paw's daemons need on PATH, in fallback order. Everything paw's toolchain actually
 * shells out to lives in one of these on a normal macOS box: node, tmux, cmux, gh (Homebrew),
 * bun and the `paw`/`claude` launchers (~/.bun/bin, ~/.local/bin).
 */
export function toolDirs(): string[] {
  const home = homedir();
  return [
    dirname(nodeBin()),
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".opencode", "bin"), // opencode's curl installer (the operator's chosen install)
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
}

/**
 * Guarantee the child can find paw's toolchain, whatever PATH we inherited.
 *
 * WHY (2026-08-04): a daemon inherits the env of whoever ran `paw`, and Raycast runs extensions with a
 * MINIMAL PATH — no shell rc, no nvm, no `/opt/homebrew/bin`. On this class of box that means node,
 * tmux, cmux, gh and claude are ALL unreachable. Resolving node absolutely (see nodeBin) only fixed the
 * first hop: the manager would then come up and fail to exec `tmux`, never spawn an agent, and never
 * answer ps — surfacing as "manager started but did not answer ps within 8s (is tmux running and
 * reachable?)", which reads like a tmux problem and is not one.
 *
 * Missing dirs are APPENDED, never prepended: the operator's own PATH ordering is a deliberate choice
 * (it is how a chosen node version or a shimmed binary wins) and paw must not reorder it — only
 * backfill what isn't there at all. Non-existent dirs are skipped so PATH doesn't accumulate noise.
 */
function withToolPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const present = new Set((env.PATH ?? "").split(":").filter(Boolean));
  const missing = toolDirs().filter((d) => !present.has(d) && existsSync(d));
  if (missing.length) env.PATH = [...(env.PATH ? [env.PATH] : []), ...missing].join(":");
  return env;
}

/**
 * The env every paw-spawned child gets: the operator's, minus preloads that would kill it before it
 * runs (see sanitizeNodeOptions), plus whatever it needs to find paw's toolchain (see withToolPath).
 * `extra` wins over the inherited env.
 */
/**
 * Claude Code stamps its OWN process tree with session markers (`CLAUDE_CODE_CHILD_SESSION`,
 * `CLAUDE_CODE_SESSION_ID`, `CLAUDECODE`, the messaging socket/token, …). A `paw restart`/`paw start`
 * typed INSIDE a claude session — an agent restarting the fleet, the operator's `!paw …`, or a claude
 * tool call — inherits them, the detached manager inherits them from paw, and every agent the manager
 * spawns then boots as a "child session": **transcript saving is OFF** ("inherited
 * CLAUDE_CODE_CHILD_SESSION marker", 2026-09-08, operator screenshot), which silently breaks the one
 * thing paw's durability rests on. These describe the session paw was invoked FROM, never the one
 * being launched, so they are dropped at every daemon boundary. Operator CONFIG under the same prefix
 * (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, …) is deliberately kept — this is an
 * explicit marker list, not a prefix wipe.
 */
export const HARNESS_SESSION_MARKERS = [
  "CLAUDECODE",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_NO_FLICKER",
  "CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS",
] as const;

export function stripHarnessMarkers(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of HARNESS_SESSION_MARKERS) delete out[k];
  return out;
}

/** connector-claude-code's control socket, `<TMPDIR>/cotal-<32 chars>.sock`, must fit sun_path. */
const SEAT_SOCKET_BYTES = "/cotal-".length + 32 + ".sock".length;
const SUN_PATH_MAX = process.platform === "darwin" ? 104 : 108;

/**
 * A TMPDIR macOS never purges, for paw's daemons and every agent they launch. cotal keeps LIVE state
 * in os.tmpdir(): each seat's launch material (the control token the hub re-reads whenever a seat
 * reconnects) and its control socket. macOS purges `/var/folders/…/T` under disk pressure — on
 * 2026-10-13 a full disk wiped them, and after the hub restarted no running agent could rejoin until
 * it was restarted. `$PAW_HOME/tmp` survives that. A PAW_HOME too long for the socket path (a
 * `mktemp -d` test home) falls back to a short per-home dir under /tmp — tests outlive no purge.
 */
export function daemonTmpDir(): string {
  const home = process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
  let dir = join(home, "tmp");
  if (Buffer.byteLength(dir) + SEAT_SOCKET_BYTES >= SUN_PATH_MAX) {
    dir = join(`/tmp/paw-${userInfo().uid}`, createHash("sha256").update(home).digest("hex").slice(0, 8));
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Model-provider credentials a SHELL may carry. A daemon started from it — the manager a `paw chat` cold-starts
 * inside a project whose `.env.local` exports them — hands them to every agent it ever launches, and claude
 * prefers them over the machine's login. 2026-11-05: `~/Github/team2027/evals/.env.local` carried an org token
 * that has Claude Code disabled; evals + queue-ea took DMs off the mesh but failed every turn ("Your
 * organization has disabled Claude subscription access") and sat on unacked inboxes until the manager was
 * restarted from a clean shell. An agent's login is the machine's, never the caller's shell: these are dropped
 * from the INHERITED env; `extra` (a launch that sets one on purpose, e.g. the sandbox's token file) still wins.
 */
export const CALLER_CREDENTIALS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] as const;

export function stripCallerCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of CALLER_CREDENTIALS) delete out[k];
  return out;
}

export function daemonEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = stripHarnessMarkers({ ...stripCallerCredentials(process.env), TMPDIR: daemonTmpDir(), ...extra });
  // PAW_COTAL_HUB overrides the hub mode for THIS command only. A daemon that inherited it (the
  // manager's connector reads it per spawn) would pin the mode for its whole life and outlive the
  // shell — `paw hub off` could never take effect. The sticky mode file is the daemons' answer.
  delete env.PAW_COTAL_HUB;
  const opts = sanitizeNodeOptions(env.NODE_OPTIONS);
  if (opts === undefined) delete env.NODE_OPTIONS;
  else env.NODE_OPTIONS = opts;
  return withToolPath(env);
}

/** {@link daemonEnv} for a daemon whose stdout/stderr go to a paw log file: it timestamps its own
 *  lines (src/log-stamp.ts) and drops the flag, so its children don't inherit it. */
export function loggedDaemonEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return daemonEnv({ ...extra, [STAMP_ENV]: "1" });
}

/** Ephemeral privileged creds for a control-plane probe, mirroring cotal up's authSetup: ensure
 *  the space's trust material exists, then mint a one-shot "manager"-profile creds. Returns
 *  undefined when no auth material is on disk (open/dev mesh — probes connect bare). */
async function probeCreds(space: string): Promise<string | undefined> {
  const dir = authDir(pawCotalRoot(space));
  const auth = loadSpaceAuth(dir, space);
  if (!auth) return undefined;
  // cotal 0.25 requires a lifecycleUid for an operator instrument's ep caller rows: the reply rail is
  // lifecycle-keyed (SPEC 13.1/13.2), so a cred minted without one is refused at MINT time — which
  // under PAW_AUTH took down `ensure()` before the mesh was even probed.
  return mintCreds(auth, newIdentity(), "control-caller-privileged", { lifecycleUid: mintLifecycleUid() });
}

/** Ensure the space's auth material exists on disk before the mesh boots under JWT auth, so the
 *  detached server and later probes share one account. mirrors cotal up's authSetup. Only runs when
 *  PAW_AUTH=1 — the default open mesh skips it. */
async function ensureSpaceAuth(space: string): Promise<void> {
  const dir = authDir(pawCotalRoot(space));
  if (loadSpaceAuth(dir, space)) return;
  saveSpaceAuth(dir, await createSpaceAuth(space));
}

/**
 * One control-plane `ps` round-trip scoped to `space`: connect a request/reply-only endpoint, ask
 * the manager for its agent list, disconnect. Returns true iff a manager answered ok — used to
 * adopt an already-running manager (the operator's or a prior paw) instead of starting a second
 * one that would split queue-grouped control requests.
 */
async function managerAnswers(space: string, server: string, t: ProbeTimeouts = probeTimeouts(0)): Promise<boolean> {
  // `creds` used to be a parameter (probeCreds' output). ManagerControl mints its own per-tier
  // instrument from the same space auth material, so passing one in would be a second answer to
  // "which credential does a control call use" — and the tier now follows the command, which a
  // caller-supplied cred cannot express.
  try {
    // The resolve narrowed to `ps`, the one command a readiness probe sends (src/control.ts resolveCommands): through a
    // 1.5s link a full resolve took 21s, this one 15s — and both are the same tamper-checked walk.
    return await withManagerControl(space, server, async (ctl) => (await ctl.ps(t.psMs)).ok, { resolveMs: t.resolveMs, only: ["ps"] });
  } catch {
    return false; // a probe failure is just "no manager" — never a thrown startup
  }
}

/** The step cap of a link check made inside a readiness window of `windowMs`: at most a third of it per step (a TLS
 *  link check is up to three steps), never over {@link LINK_STEP_MS}, never under 250ms (a check with no time at all
 *  can only read "down"). Pure. */
export function linkStepMs(windowMs: number): number {
  return Math.max(250, Math.min(LINK_STEP_MS, Math.floor(windowMs / 3)));
}

export type ProbeTimeouts = { resolveMs: number; psMs: number };
/** The readiness probe's timeouts for a link whose broker greeting took `linkMs`. On a working link the short
 *  {@link READY_PROBE_MS} (a probe made before the manager registers must fail fast and retry); on a slow one a
 *  resolve is several round trips, so that cap failed every attempt and a healthy manager read as hung — the keeper
 *  tick held a space's lifecycle lock 107s with "isn't answering — it had 20s" under a 1.5s latency toxic (chaos
 *  round 2). Pure. */
export function probeTimeouts(linkMs: number): ProbeTimeouts {
  // Measured through a 1.5s downstream link: the narrowed resolve + ps took 15s (~10 link delays), a ps on it 3s.
  return { resolveMs: Math.max(READY_PROBE_MS, 12 * linkMs), psMs: Math.max(2000, 4 * linkMs) };
}

/**
 * Can we actually open a connection to the mesh in our mode (not merely reach the port)? isReachable
 * counts an auth-rejecting server as reachable, so it can't prove ownership; a real ep.start() throws
 * on auth-reject. Returns undefined when the connection opened, else the error that stopped it — the
 * caller tells an auth refusal (a foreign / mismatched mesh) from a broker that dropped in between.
 */
async function meshConnectable(space: string, server: string, creds?: string): Promise<Error | undefined> {
  const ep = new CotalEndpoint({
    space,
    servers: server,
    creds,
    channels: [],
    consume: false,
    registerPresence: false,
    watchPresence: false,
    card: { name: "paw-meshprobe", kind: "endpoint" },
  });
  ep.on("error", () => {});
  try {
    await ep.start();
    return undefined;
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e));
  } finally {
    await ep.stop().catch(() => {});
  }
}

/**
 * The broker answered the reachability probe, then the full connect failed with `e`. Three causes, three
 * errors — never an auth diagnosis for a broker that merely dropped between the two probes (chaos B1):
 *  - an auth / permission refusal → the port is held by a mesh in the other auth mode;
 *  - a transient connection error → {@link MeshUnreachableError}, so `paw dm` waits it out;
 *  - anything else → a plain error naming the space, the server and what it said (fail loud).
 */
export function meshRefusal(space: string, server: string, e: Error): Error {
  if (isAuthRefusal(e))
    return new Error(
      `paw: ${server} is already held by a mesh paw can't use for space ${space} — it ${reasonOf(e.message)} (auth-mode mismatch — set PAW_AUTH to match it, or free the port).`,
      { cause: e },
    );
  if (classifyEndpointError(e) === "transient")
    return new MeshUnreachableError(`paw: mesh unreachable — space ${space} (${server}) answered the probe, then the connection failed (${reasonOf(e.message)})`, {
      reason: reasonOf(e.message),
      cause: e,
    });
  return new Error(`paw: ${server} answered but space ${space} could not open a connection on it: ${e.message}`, { cause: e });
}

/**
 * Bring the mesh up, or adopt a running one. ALWAYS the detached path (never a terminal-tied
 * foreground spawn) — this is the bug-1 fix: a foreground mesh died with the launching command.
 *
 * Order:
 *  1. reachable -> reuse (nothing to do).
 *  2. a paw mesh.pid that's alive-but-unreachable (hung) -> SIGTERM once, then respawn ONCE.
 *  3. otherwise -> drive `up --detach` (plain node) and adopt the nats pid it records.
 * On a respawn that still fails, surface the mesh log tail and throw — NO retry loop.
 */
async function ensureMesh(space: string, server: string): Promise<void> {
  // Default to an OPEN localhost mesh so CLI verbs connect with no creds (zero-config). Opt into
  // JWT auth with PAW_AUTH=1, in which case we set up trust material and probe/connect with creds.
  const open = process.env.PAW_AUTH !== "1";
  if (!open) await ensureSpaceAuth(space);
  const creds = open ? undefined : await probeCreds(space);

  // 5s, not cotal's 1s default: a greeting 1.5s late on a slow link is a broker that answers — read at 1s it printed
  // "mesh unreachable … start that broker yourself" for a PAW_SERVER that was merely slow (chaos round 2, `paw stop`).
  // A refused port still answers at once; only a silent one is waited for.
  if (await isReachable(server, { ...(creds ? { creds } : {}), timeoutMs: LINK_STEP_MS })) {
    // isReachable() returns true even when the server AUTH-REJECTS us, so it can't distinguish our
    // mesh from a foreign / auth-mismatched one squatting the port. Confirm we can actually open a
    // connection in our mode before adopting; otherwise fail loud rather than adopt an unusable mesh.
    const refused = await meshConnectable(space, server, creds);
    if (refused === undefined) return;
    throw meshRefusal(space, server, refused);
  }

  if (customServer())
    throw new MeshUnreachableError(
      `paw: mesh unreachable — space ${space}'s PAW_SERVER=${server} does not answer; paw only starts the default mesh, start that broker yourself (e.g. \`nats-server -js -p <port>\`).`,
    );

  const recorded = readPid(meshPidPath(space));
  if (recorded !== undefined && alive(recorded)) {
    // Alive but unreachable: a hung server holding the port. SIGTERM once, wait briefly, respawn ONCE.
    try {
      process.kill(recorded, "SIGTERM");
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 20 && alive(recorded); i++) await sleep(100);
    rmSync(meshPidPath(space), { force: true });
  }

  await bootLocalMesh(space, server, { open, creds });
}

/** A space's broker did not answer, or dropped mid-check (a PAW_SERVER / remote broker paw does not start,
 *  or any broker failing transiently between paw's probes) — a network or broker-restart condition, never
 *  auth. Typed so `paw dm` can wait it out (src/dm-wait.ts). */
export class MeshUnreachableError extends Error {
  override name = "MeshUnreachableError";
  /** The fixed reason word (src/ux.ts) when the failure gave one; a wait's expiry line says it. */
  readonly reason?: string;
  constructor(message: string, o: { reason?: string; cause?: unknown } = {}) {
    super(message, o.cause === undefined ? undefined : { cause: o.cause });
    this.reason = o.reason;
  }
  /** Set by a remote-mesh probe: the parts a screen composes its one line from. */
  diag?: { space: string; server: string; at: string; word: string; hint: string; trace: string };
}

/** `--verbose` or PAW_CONN_DEBUG=1: a one-shot command prints the connect trace under its error. */
const verboseConnect = (): boolean => process.argv.includes("--verbose") || process.env.PAW_CONN_DEBUG === "1";

/** `cotal up` is a short-lived bootstrapper; past this it is killed and the boot reported failed. */
export const MESH_UP_TIMEOUT_MS = 60_000;
/** After a `cotal up` that exited non-zero, how long to watch for the broker to answer anyway. */
export const MESH_ADOPT_WAIT_MS = 15_000;

/**
 * The `cotal up` argv paw drives (through bin/cotald.ts). **`--no-manager` is load-bearing (cotal 0.84):**
 * paw starts its OWN manager right after (`cotald supervise`, see startManagerDaemon), so `up` must not
 * try to. When it did, cotal's #1629 self-exec guard refused — `up` would re-exec `process.argv[1]`, and
 * that is bin/cotald.ts, not the `cotal-ai` package's entry — and printed "! control plane degraded:
 * refusing to re-exec this process as `cotal` …". Harmless before 0.84; since 0.84 a degraded control
 * plane makes `up --detach` EXIT 1 even though the broker came up, which paw read as "mesh failed to
 * start" — so every COLD boot failed (the 2026-10-20 reboot: the login `paw start` fleet job exited 1,
 * the 60s keeper tick then found the mesh up and succeeded).
 */
export function meshUpArgs(space: string, server: string, open: boolean, storeDir: string): string[] {
  return ["up", "--detach", "--no-manager", "--space", space, "--server", server, ...(open ? ["--open"] : []), "--store-dir", storeDir];
}

/**
 * Boot the LOCAL broker for `space` at `server` by driving `cotal up --detach` (plain node, never the
 * current runtime — the CLI may be bun, which can't host the mesh manager's native node-pty), and adopt
 * the nats pid it records as paw-owned so stop() tears down only the mesh paw started. Exported for
 * check:boot, which runs it on a private port (ensureMesh only ever boots the default :4222).
 *
 * `cotal up` exiting non-zero is NOT taken as "no mesh" on its own: under PAW_AUTH=1 it still reports a
 * degraded control plane (its delivery daemon hits the same self-exec guard — see meshUpArgs), and a
 * concurrent boot of the same broker by another process (another local space shares :4222 and NOT this
 * space's lifecycle lock; two `up`s in one root race on `.cotal/`) fails the loser while the winner's
 * broker comes up. So on a non-zero exit paw watches the broker for {@link MESH_ADOPT_WAIT_MS}: one that
 * answers AND accepts a connection in our auth mode is adopted, with the exit status and log tail said
 * on stderr; otherwise the boot fails loud with the log tail. Never a retry loop.
 */
export async function bootLocalMesh(space: string, server: string, o: { open: boolean; creds?: string }): Promise<void> {
  const [meshExec, upArgs] = cotaldViaNode(meshUpArgs(space, server, o.open, meshStoreDir(space)));
  const meshFd = openSync(meshLogPath(space), "a");
  const res = spawnSync(meshExec, upArgs, {
    stdio: ["ignore", meshFd, meshFd],
    timeout: MESH_UP_TIMEOUT_MS,
    cwd: pawCotalRoot(space),
    env: loggedDaemonEnv(),
  });
  closeSync(meshFd);
  const natsPid = readPid(cotalNatsPidPath(space)); // `up --detach` recorded the server pid here
  if (res.status !== 0) {
    const how = res.error ? `cotal up failed: ${res.error.message}` : `cotal up exited ${res.status ?? res.signal ?? "?"}`;
    if (!(await meshComesUp(space, server, o.creds, MESH_ADOPT_WAIT_MS)))
      throw new Error(
        `paw: mesh failed to start at ${server} (${how}).\n--- mesh.log tail (${meshLogPath(space)}) ---\n${tail(meshLogPath(space))}\n` +
          `--- end of mesh.log tail — paw: the mesh did not come up (${how}) ---`,
      );
    console.error(
      `paw: ${how}, but the mesh at ${server} is up and accepts us — adopting it. mesh.log tail:\n${tail(meshLogPath(space), 6)}`,
    );
    if (natsPid !== undefined && alive(natsPid)) writePid(meshPidPath(space), natsPid);
    return;
  }
  if (natsPid !== undefined) writePid(meshPidPath(space), natsPid);

  if (!(await isReachable(server))) {
    throw new Error(
      `paw: mesh started but is not reachable at ${server}.\n--- mesh.log tail ---\n${tail(meshLogPath(space))}`,
    );
  }
}

/** Does the broker at `server` answer — and accept a connection in our auth mode — within `ms`? */
async function meshComesUp(space: string, server: string, creds: string | undefined, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if ((await isReachable(server, creds ? { creds } : undefined)) && (await meshConnectable(space, server, creds)) === undefined) return true;
    if (Date.now() >= deadline) return false;
    await sleep(250);
  }
}

const REMOTE_CONNECT_MS = 10_000;

/**
 * The REMOTE counterpart of {@link ensureMesh}: a space with a record (src/remote-mesh.ts) lives on a
 * broker paw does not run, so there is nothing to start — only to prove. One credentialed connect with
 * TLS REQUIRED, minted from the record root's signer, tells the four failures apart so each names its
 * own fix instead of surfacing later as a manager that "didn't answer".
 */
async function ensureRemoteMesh(space: string, server: string): Promise<void> {
  const rec = readRemoteMesh(space);
  if (!rec) throw new Error(`paw: ensureRemoteMesh called for local space "${space}"`);
  const creds = await probeCreds(space);
  if (!creds)
    throw new Error(`paw: space "${space}" is remote but no signer loads under ${authDir(rec.root)} — \`paw mesh add ${space} --force …\` with the right --root`);
  // 10s and no more: a stalled broker stays stalled for minutes, so a longer wait only hides the
  // cause. On failure the diagnosis below names the step that stalled instead.
  const r = await probeConnect(server, { creds, tls: true, timeoutMs: REMOTE_CONNECT_MS });
  if (r.ok) return;
  if (r.reason === "auth-required")
    throw new Error(
      `paw: the mesh ${space} at ${server} rejected our credentials — the signer under ${rec.root} is not this mesh's account signer (re-run \`cotal auth signer --out …\` — \`cotal mint --signer\` before cotal 0.100 — on the box and copy it again)`,
    );
  if (r.reason === "stale-auth") throw new Error(`paw: the mesh ${space} at ${server} read our credentials as expired — check this machine's clock`);
  if (r.reason === "tls-unsupported")
    throw new Error(`paw: the mesh ${space} at ${server} answered without TLS — a remote space is dialed with TLS required; point \`paw mesh add ${space} --force …\` at the broker's TLS listener`);
  const trace = await diagnoseConnect(server);
  const v = connectVerdict(r.reason, trace);
  const { host, port } = serverHostPort(server);
  const e = new MeshUnreachableError(
    `paw: can't reach ${space} at ${server} — ${v.word}: ${v.hint}\n  paw doesn't start remote mesh servers · --verbose shows the connect trace` +
      (verboseConnect() ? `\n  ${explainConnectFailure(r.reason, trace, REMOTE_CONNECT_MS)}` : ""),
    { reason: v.word },
  );
  e.diag = { space, server, at: `${host}:${port}`, word: v.word, hint: v.hint, trace: explainConnectFailure(r.reason, trace, REMOTE_CONNECT_MS) };
  throw e;
}

/** The broker tunnel of a remote space whose record names one (src/broker-tunnel.ts). Lazy: most spaces have none. */
async function ensureTunnelFor(space: string): Promise<void> {
  if (!readRemoteMesh(space)?.tunnel) return;
  await (await import("./broker-tunnel.ts")).ensureBrokerTunnel(space);
}

async function stopStaleTunnel(space: string): Promise<void> {
  if (readRemoteMesh(space)?.tunnel) return;
  await (await import("./broker-tunnel.ts")).stopBrokerTunnel(space, "the space's record names no tunnel any more");
}

/** The mesh step of ensure()/restartManager: prove a remote broker, or start/adopt the local one. */
async function ensureMeshFor(space: string, server: string): Promise<void> {
  if (isRemoteSpace(space)) await ensureRemoteMesh(space, server);
  else await ensureMesh(space, server);
}

/** Open-mesh stream bootstrap applies to LOCAL spaces only: an auth broker's streams are provisioned
 *  by `cotal up` where it runs, and an agent cred cannot create them. */
function wantsSpaceStreams(space: string): boolean {
  return process.env.PAW_AUTH !== "1" && !isRemoteSpace(space);
}

/**
 * Make sure an OPEN mesh has the space's message streams (CHAT_/DM_/TASK_/… — core's
 * createSpaceStreams, the one definition every TS endpoint uses), creating them when any is missing.
 *
 * A TS endpoint creates them lazily as it starts consuming (CotalEndpoint.ensureStreams), and none of
 * paw's own daemons consumes — so in a brand-new space they appeared with the first CLAUDE agent. kit
 * (cotal-go) deliberately never creates them: as the first agent of a fresh space `kit run` died with
 * "stream DM_<space> … not found". One listing when they exist (the steady state), so it costs one
 * round trip, and it creates nothing on a mesh that already has them — a drifted stream config is never
 * re-added over. Auth meshes are skipped: `cotal up` provisions their streams, and an agent can't.
 */
export async function ensureSpaceStreams(space: string, server: string): Promise<"present" | "created"> {
  try {
    const nc = await connect({ servers: server });
    try {
      const jsm = await jetstreamManager(nc);
      const want = [chatStream(space), dmStream(space), taskStream(space), inboxStream(space), dlvStream(space)];
      const have = new Set<string>();
      for await (const name of jsm.streams.names()) have.add(name);
      if (want.every((s) => have.has(s))) return "present";
      await createSpaceStreams(jsm, space);
      return "created";
    } finally {
      await nc.close().catch(() => {});
    }
  } catch (e) {
    throw streamCheckFailure(space, server, e);
  }
}

/** A stream check that lost the broker (refused, reset, timed out) is the mesh going away under us — a
 *  {@link MeshUnreachableError} naming the space, which `paw dm` waits out. Every other failure (a create
 *  the broker refused, a drifted stream) is returned as is. Exported for check:dm. */
export function streamCheckFailure(space: string, server: string, e: unknown): unknown {
  if (!(e instanceof Error) || classifyEndpointError(e) !== "transient") return e;
  const reason = reasonOf(e.message);
  return new MeshUnreachableError(`paw: mesh unreachable — space ${space} (${server}) dropped while paw checked its streams (${reason})`, { reason, cause: e });
}

/** How long to wait for a freshly-started manager to answer ps (the readiness gate).
 *
 *  RAISED from 8s for cotal 0.25, and the reason is structural rather than "it got slower": on the v0.4
 *  service rail a control call is not one request. The caller must DESCRIBE the endpoint, fetch its
 *  contract documents from the store and recompile them before it can invoke anything — and none of
 *  that can succeed until the manager has finished REGISTERING its service, which happens after the
 *  process is up. Measured on an idle machine: registration lands a few seconds in, and the whole
 *  resolve then costs ~450ms. 8s left almost no room for the first successful attempt, and a manager
 *  that was in fact healthy failed the gate. */
const MANAGER_READY_MS = 20_000;

/** How long a FRESHLY started manager whose process is still alive gets past {@link MANAGER_READY_MS}.
 *  On a slow broker its service registration lands late: team2027 (remote fly broker) took 10–18s per
 *  boot in October and 24s on 2026-11-06, when the 20s gate gave up on a manager that answered 6s
 *  later. Past 20s only a LIVE process keeps the wait going; a process that exited ends it at once. */
const MANAGER_BOOT_CAP_MS = 60_000;

/** The readiness wait, pure for check:restart: answer → true; past `baseMs` stop unless the process is
 *  alive, never past `capMs`; a process that has exited stops the wait as soon as `baseMs` is up. */
export async function waitForManager(o: {
  answers: () => Promise<boolean>;
  alive: () => boolean;
  baseMs: number;
  capMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const now = o.now ?? Date.now;
  const nap = o.sleep ?? sleep;
  const start = now();
  for (;;) {
    if (await o.answers()) return true;
    const spent = now() - start;
    if (spent >= o.capMs || (spent >= o.baseMs && !o.alive())) return false;
    await nap(150);
  }
}
/** The resolve deadline for ONE readiness probe. Deliberately short, and this is the load-bearing half
 *  of the fix above: the probe runs in a RETRY LOOP, so an attempt made before the manager registers
 *  must FAIL FAST and let the next attempt run. With the default 10s resolve deadline a single early
 *  attempt outlived the entire readiness window — one probe, no retries, a false "didn't answer". */
export const READY_PROBE_MS = 1500;

/**
 * Spawn the `supervise` daemon under `runtime` through bin/cotald.ts under plain node (NOT the current
 * runtime — a bun-hosted manager can't drive node-pty, so its agents never boot). Detached + paw
 * owns the child pid. `--runtime` only for non-pty: pty is supervise's default (auto→pty), and the
 * known-good path stays flag-free. Records the runtime marker so a later ensure() can detect a switch.
 * Shared by ensureManagerUp's fresh-start, switch, and rollback paths.
 */
function startManagerDaemon(space: string, server: string, runtime: Runtime): void {
  const mgrFd = openSync(managerLogPath(space), "a");
  const [mgrExec, supArgs] = cotaldViaNode([
    "supervise",
    "--space",
    space,
    "--server",
    server,
    ...(runtime === "pty" ? [] : ["--runtime", runtime]),
    ...seatCapArgs(resolveSeatCap(space)),
  ]);
  // Pin the manager's tmux to the standard default socket (see defaultTmuxEnv) so its
  // `cotal-<space>` session is visible to the operator's plain shell + `paw attach`, not stranded
  // on the launching shell's/surface's inherited socket. EVERY runtime: a pty/cmux manager still
  // launches a persona `runtime: tmux` seat through cotal's tmux runtime (src/seat-runtime.ts).
  let env = defaultTmuxEnv(loggedDaemonEnv());
  if (runtime === "cmux") {
    // A manager launched from INSIDE a cmux surface inherits that window's whole anchor —
    // CMUX_SOCKET/SURFACE_ID/PANEL_ID/TAB_ID/WORKSPACE_ID/PORT/AGENT_LAUNCH_* — which goes stale the
    // moment that window changes, so a LATER spawn targets a dead surface ("cmux couldn't reach the
    // app"), i.e. spawns "only work from the same tab". Strip EVERY CMUX_* var so the detached manager
    // opens tabs via the singleton app's DEFAULT socket, no surface context — a spawn works from
    // wherever paw was launched. Keep only the resolved CLI path (the manager runs detached, often
    // outside a surface where CMUX_BUNDLED_CLI_PATH is unset).
    const cli = env.CMUX_BUNDLED_CLI_PATH?.trim() || cmuxBin();
    for (const k of Object.keys(env)) if (k.startsWith("CMUX_")) delete env[k];
    env.CMUX_BUNDLED_CLI_PATH = cli;
    // cmux also injects a per-surface shim dir onto PATH (…/cmux-cli-shims/<panelId>/…); it goes
    // stale with the surface and shadows the real `cmux`, so drop those entries too.
    if (env.PATH) env.PATH = env.PATH.split(":").filter((p) => !p.includes("cmux-cli-shims")).join(":");
    // Present the socket password so the detached manager (no cmux lineage) passes cmux's
    // `socketControlMode: "password"` gate — the default `cmuxOnly` rejects it outright. Without a
    // password set, the manager only works while it still has cmux ancestry (fresh from a surface),
    // then breaks the moment it detaches. See cmuxSocketPassword + CLAUDE.md.
    const pw = cmuxSocketPassword();
    if (pw) env.CMUX_SOCKET_PASSWORD = pw;
  }
  if (outsideGuiSession()) {
    // Over ssh: a manager spawned here would hand every agent a session with no keychain ("Not logged
    // in") and no GUI-domain services (Apple container). Start it as a launchd job in the login session.
    closeSync(mgrFd);
    const pid = spawnInGuiSession({
      label: `dev.cotal.paw.manager.${space.replace(/[^A-Za-z0-9_.-]/g, "_")}`,
      program: mgrExec,
      args: supArgs,
      env,
      cwd: pawCotalRoot(space),
      log: managerLogPath(space),
      plistDir: join(daemonTmpDir(), "launchd"),
    });
    writePid(managerPidPath(space), pid);
    writeFileSync(managerRuntimePath(space), runtime);
    return;
  }
  const child = spawn(mgrExec, supArgs, { detached: true, stdio: ["ignore", mgrFd, mgrFd], env, cwd: pawCotalRoot(space) });
  child.unref();
  closeSync(mgrFd);
  if (child.pid) writePid(managerPidPath(space), child.pid);
  writeFileSync(managerRuntimePath(space), runtime);
}

/** All agent names the manager currently lists (alive or not), via one ps round-trip — captured
 *  BEFORE a bounce so {@link reapRuntimeUi} can target exactly this space's tabs/windows (cmux labels
 *  carry no space, so we need the names). Best-effort: empty on any failure, never throws. */
async function managerAgentNames(space: string, server: string): Promise<string[]> {
  try {
    return await withManagerControl(space, server, async (ctl) => {
      const reply = await ctl.ps(2000);
      if (!reply.ok) return [];
      const rows = (reply.data as Array<{ name?: unknown }>) ?? [];
      return rows.map((r) => r.name).filter((n): n is string => typeof n === "string" && n.length > 0);
    });
  } catch {
    return [];
  }
}

/** The cmux CLI: the bundled absolute path when paw runs inside a cmux surface, else `cmux` on PATH.
 *  Mirrors @cotal-ai/cmux's driver so paw's reap talks to the same app the manager spawned tabs into. */
/**
 * Env for any tmux command paw runs (the manager spawn + the reap), normalized to tmux's STANDARD
 * default socket by stripping `$TMUX` and `$TMUX_TMPDIR`.
 *
 * WHY: paw starts the manager as a DETACHED daemon that inherits whatever `$TMUX` / `$TMUX_TMPDIR`
 * the launching shell or surface had. tmux's socket is chosen from those vars, so the manager's tmux
 * server can land on a socket the operator's plain shell (and `paw attach`) never look at — then
 * `tmux ls` reports "no server running", the `cotal-<space>` session is invisible, and the agents are
 * effectively headless though marked tmux (bug c). Stripping both vars pins the manager to
 * `/tmp/tmux-<uid>/default` — exactly where a fresh operator shell and attachTmux resolve `tmux`.
 * Directly mirrors the CMUX_* stripping the cmux runtime already needs (same detached-daemon /
 * inherited-surface-socket class of bug). CAVEAT: an operator who sets a CUSTOM `TMUX_TMPDIR` in
 * their own interactive shell must export the same value for `paw attach`/`tmux attach` to find the
 * default-socket session — the fix targets the common (default-socket) setup.
 */
export function defaultTmuxEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  delete env.TMUX; // don't bind to the launching tmux server (it may close, or be a foreign socket)
  delete env.TMUX_TMPDIR; // fall back to the standard per-user socket dir
  return env;
}

function cmuxBin(): string {
  const explicit = process.env.CMUX_BUNDLED_CLI_PATH?.trim();
  if (explicit) return explicit;
  // CMUX_BUNDLED_CLI_PATH is only set INSIDE a cmux surface; paw often runs outside one, so fall
  // back to the macOS app's bundled CLI (it talks to the singleton app over its default socket),
  // else a bare `cmux` on PATH.
  const bundled = "/Applications/cmux.app/Contents/Resources/bin/cmux";
  return existsSync(bundled) ? bundled : "cmux";
}

/**
 * The cmux socket password from the operator's `~/.config/cmux/cmux.json`, or undefined if unset.
 * cmux's `automation.socketControlMode: "password"` gates socket control by a password; paw's manager
 * is a DETACHED daemon with no cmux-surface lineage, so under the default `cmuxOnly` it's rejected
 * entirely — the operator must switch to `password` mode (see CLAUDE.md). The manager's cmux CLI does
 * NOT reliably auto-read the file-managed password, so paw injects it as `CMUX_SOCKET_PASSWORD`
 * explicitly. Tolerant of JSONC (the config is commented) — a targeted match on the key, no full parse.
 */
function cmuxSocketPassword(): string | undefined {
  const cfg = join(process.env.HOME ?? homedir(), ".config", "cmux", "cmux.json");
  if (!existsSync(cfg)) return undefined;
  try {
    // Ignore commented-out lines (`// "socketPassword" : "…"`) so a template default isn't picked up.
    for (const raw of readFileSync(cfg, "utf8").split("\n")) {
      if (/^\s*\/\//.test(raw)) continue;
      const m = raw.match(/"socketPassword"\s*:\s*"([^"]+)"/);
      if (m) return m[1];
    }
  } catch {
    /* unreadable config — treat as unset */
  }
  return undefined;
}

/**
 * Close the given runtime's leftover UI for `space`, so a restart/switch doesn't leave the OLD
 * manager's windows/tabs orphaned next to the freshly-revived ones (the duplicate window/tab bug).
 * The manager DOES tear its own children down on a clean SIGTERM — proven for tmux — but that can
 * miss under cmux (the detached daemon's socket close can fail/lag on shutdown), so paw reaps
 * DEFENSIVELY after the old manager is stopped and before revival recreates anything. Best-effort
 * and NEVER throws: a stale/unreachable runtime must not abort the restart.
 *
 *  - tmux: nuke the whole per-space session `cotal-<space>` — safe on a restart, since reviveAgents
 *    and the new manager's `ensureSession` recreate the session + windows. Session-scoped, so no
 *    agent names are needed (this is also `stop()`/`paw down`'s reap).
 *  - cmux: each agent is its OWN `cotal-<name>` tab and cmux labels carry no space, so we can only
 *    SAFELY close the tabs of the KNOWN agents — closing every `cotal-*` would nuke other spaces'
 *    agents. List workspaces, match each `cotal-<name>` label, close it by ref. No names → no-op.
 *  - pty: no visible UI — no-op.
 */
export function reapRuntimeUi(space: string, runtime: Runtime | undefined, agentNames: string[] = []): void {
  // tmux, for EVERY manager runtime: a persona `runtime: tmux` seat (src/seat-runtime.ts) opens the same
  // `cotal-<space>` session under a pty/cmux manager, and its shell window outlives the despawn just the
  // same. Every caller has stopped the manager (which despawned its seats) first, so the session holds
  // nothing live. Reap on the SAME (default) socket the manager was pinned to (defaultTmuxEnv) — else a
  // paw launched with a surface-specific TMUX_TMPDIR would kill-session on the wrong socket and leave
  // the real cotal-<space> session orphaned. Exact-match target (`=`): never a prefix of another space's.
  spawnSync("tmux", ["kill-session", "-t", `=cotal-${space}`], { stdio: "ignore", env: withToolPath(defaultTmuxEnv(process.env)) });
  if (runtime === "tmux") return;
  if (runtime === "cmux") {
    if (!agentNames.length) return; // no known agents → nothing safe to close (labels carry no space)
    const bin = cmuxBin();
    const listed = spawnSync(bin, ["list-workspaces"], { encoding: "utf8", env: withToolPath({ ...process.env }) });
    if (listed.error || listed.status !== 0 || typeof listed.stdout !== "string") return; // cmux unreachable
    const wanted = agentNames.map((n) => `cotal-${n}`);
    for (const line of listed.stdout.split("\n")) {
      const ref = (line.match(/workspace:\d+/) ?? line.match(/[0-9a-f-]{36}/i))?.[0];
      if (!ref) continue;
      // Match the WHOLE label (a leading glyph → endsWith) so `cotal-web` never matches `cotal-web-2`.
      const label = line.slice(line.indexOf(ref) + ref.length).replace(/\s*\[selected\]\s*$/, "").trim();
      if (!wanted.some((w) => label === w || label.endsWith(` ${w}`))) continue;
      spawnSync(bin, ["close-workspace", "--workspace", ref], { stdio: "ignore", env: withToolPath({ ...process.env }) }); // best-effort
    }
  }
  // pty / undefined: nothing to reap.
}

/**
 * Identify paw's long-lived daemons by COMMAND SIGNATURE, not by the recorded spawn().pid.
 *
 * WHY: paw records `spawn().pid` for the manager (and mailbox), but those daemons run under tsx,
 * which spawns a re-exec CHILD for the real module graph — and cotal's supervise may itself detach.
 * The pid paw sees is only the tsx WRAPPER; correctness then hinges on that wrapper staying alive AND
 * forwarding signals, and a SINGLE recorded pid can't represent the DUPLICATE managers that a night of
 * restart churn leaves behind (each overwrites the marker, orphaning the last). So stop/restart could
 * miss the real, ppid=1 orphan → "no paw-owned manager" on restart, a still-running manager after down.
 *
 * FIX: since ONLY paw ever starts a `cotald supervise` / `paw.ts mailbox` for a given space, a pgrep
 * match on that exact command line IS paw's daemon — no pid bookkeeping required. The pattern is
 * SPACE-EXACT so space `owntest-1` never matches `owntest-11`: the manager pattern is bounded by the
 * always-emitted trailing ` --server`, the mailbox pattern by end-of-arg (`--space` is its last arg).
 */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
/** pgrep -f pattern → pids (empty on no match / pgrep unavailable). Never throws. */
/** `pgrep -f` that also sees its OWN ANCESTORS. macOS pgrep silently excludes the calling process's ancestors
 *  (`-a` includes them); procps (Linux) only skips itself, and its `-a` means "print the command line". So any paw
 *  command run inside an agent — whose ancestor IS its space's manager — could not see that manager: `paw restart
 *  --full --space <own space>` reported "no manager running", adopted it and bounced nothing (2026-11-07). */
export const PGREP_MATCH = process.platform === "darwin" ? ["-a", "-f"] : ["-f"];

function pgrepF(pattern: string): number[] {
  const r = spawnSync("pgrep", [...PGREP_MATCH, pattern], { encoding: "utf8" });
  if (r.error || typeof r.stdout !== "string") return [];
  return parsePids(r.stdout);
}
function parsePids(stdout: string): number[] {
  return stdout
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}
/** {@link pgrepF} without blocking the event loop, so several scans (and other I/O) overlap. */
function pgrepFAsync(pattern: string): Promise<number[]> {
  return new Promise((resolve) =>
    execFile("pgrep", [...PGREP_MATCH, pattern], { encoding: "utf8" }, (_err, stdout) => resolve(typeof stdout === "string" ? parsePids(stdout) : [])),
  );
}
/** pid → command line (`env` adds the environment, `ps -E`), one `ps -p <pid>` per pid run CONCURRENTLY.
 *  Not one `ps -p a,b`: macOS ps given a pid LIST walks every process and costs ~130ms, where a single
 *  pid is ~15ms. A pid that exited in between is just absent. Never throws. */
async function psCommandsAsync(pids: number[], env = false): Promise<Map<number, string>> {
  const one = (pid: number) =>
    new Promise<[number, string] | undefined>((resolve) =>
      execFile("ps", [...(env ? PS_ENV : []), "-o", "command=", "-p", String(pid)], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }, (err, stdout) =>
        resolve(!err && typeof stdout === "string" ? [pid, stdout.trim()] : undefined),
      ),
    );
  return new Map((await Promise.all(pids.map(one))).filter((e): e is [number, string] => e !== undefined));
}
/** The pgrep -f regex that matches paw's manager daemon (`cotald supervise`) for exactly `space`.
 *  Space-EXACT via the trailing ` --server` (always emitted right after `--space <space>`), so
 *  `owntest-1` never matches `owntest-11`'s command line. Exported for hermetic unit coverage. */
export function managerMatchPattern(space: string): string {
  return `cotald\\.ts supervise --space ${escapeRegex(space)} --server`;
}
/** The pgrep -f regex that matches paw's "you" mailbox beacon (`paw.ts mailbox`) for exactly `space`.
 *  `--space <space>` is the LAST arg, so anchor the value at a space-or-end boundary — again so
 *  `owntest-1` never matches `owntest-11`. Exported for hermetic unit coverage. */
export function mailboxMatchPattern(space: string): string {
  return `paw\\.ts mailbox --space ${escapeRegex(space)}( |$)`;
}
/** The pgrep -f regex for paw's cotal hub of exactly `space`: matches BOTH the supervisor shell (its
 *  argv carries the hub's whole command line) and the hub process under it. Same space-exact anchor
 *  as the mailbox's. Exported for hermetic unit coverage. */
export function hubMatchPattern(space: string): string {
  return `hub/daemon\\.mjs --space ${escapeRegex(space)} --socket`;
}
/** All live pids of paw's cotal hub for `space` — supervisor shell and hub alike. */
export function hubProcs(space: string): number[] {
  return pgrepF(hubMatchPattern(space));
}
/** All live pids of paw's manager daemon for `space` (one node process each since the
 *  tsx wrapper went away — older managers still show two — plus any duplicates left by prior churn). The signature-based source of truth for stop/restart ownership. */
export function managerProcs(space: string): number[] {
  return pgrepF(managerMatchPattern(space));
}
/** All live pids of paw's "you" mailbox beacon for `space`. */
export function mailboxProcs(space: string): number[] {
  return pgrepF(mailboxMatchPattern(space));
}
/** pid → command line of the space's live mailbox beacons, as {@link scanDaemons} lists them. */
export type MailboxScan = Map<number, string>;
/**
 * The manager AND mailbox of `space` in ONE process listing: `pgrep` over both signatures, with the
 * command lines, so ensure()'s adopt path pays one process walk instead of a `pgrep` per daemon plus
 * a `ps -p` per hit. Each line is classified by the SAME space-exact regexes {@link managerProcs} and
 * {@link mailboxProcs} hand pgrep (both are plain ERE that JS reads the same). A line neither matches
 * means the listing came back in a shape this doesn't know — thrown, never guessed at.
 */
export function scanDaemons(space: string): { manager: Map<number, string>; mailbox: MailboxScan } {
  // The flag that prints the full command line: `-l` with `-f` on BSD/macOS pgrep, `-a` on procps (Linux).
  const list = process.platform === "linux" ? "-a" : "-l";
  const r = spawnSync("pgrep", [...PGREP_MATCH, list, `${managerMatchPattern(space)}|${mailboxMatchPattern(space)}`], { encoding: "utf8" });
  if (r.error) throw new Error(`paw: couldn't list paw's daemons for "${space}" (pgrep: ${r.error.message})`);
  return classifyDaemonListing(space, r.stdout);
}
/** {@link scanDaemons}' parse of the pgrep listing, pure. Exported for hermetic unit coverage. */
export function classifyDaemonListing(space: string, stdout: string): { manager: Map<number, string>; mailbox: MailboxScan } {
  const mgr = new RegExp(managerMatchPattern(space));
  const mbx = new RegExp(mailboxMatchPattern(space));
  const manager = new Map<number, string>();
  const mailbox: MailboxScan = new Map();
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const m = /^\s*(\d+) (.*)$/.exec(line);
    const pid = m ? Number(m[1]) : NaN;
    if (!m || !(pid > 0)) throw new Error(`paw: unexpected pgrep line while listing "${space}"'s daemons: ${JSON.stringify(line)}`);
    const cmd = m[2].trim();
    if (mgr.test(cmd)) manager.set(pid, cmd);
    else if (mbx.test(cmd)) mailbox.set(pid, cmd);
    else throw new Error(`paw: pgrep listed pid ${pid} for "${space}"'s daemons but its command matches neither signature: ${JSON.stringify(cmd)}`);
  }
  return { manager, mailbox };
}
/**
 * The runtime the manager is ACTUALLY running, read from its live command line — never the
 * `manager.runtime` marker file. startManagerDaemon only emits `--runtime <r>` for non-pty (pty is
 * supervise's default), so an owned supervise proc with no flag IS pty. The marker can lie: it's
 * written at spawn time, so failed/rolled-back switches and daemon churn leave it naming a runtime
 * no live process runs — that stale marker made `paw runtime cmux` "adopt" a pty manager as
 * already-cmux and never restart (the 2026-07-12 empty-cmux-tabs bug). Undefined when no owned
 * manager proc is alive.
 */
export function actualManagerRuntime(space: string, pids: number[] = managerProcs(space)): Runtime | undefined {
  return runtimeOfCommands(commandsOf(pids));
}
/** The seat cap the manager ACTUALLY runs with, off its live command line (undefined = unlimited). */
export function actualManagerSeatCap(space: string, pids: number[] = managerProcs(space)): number | undefined {
  return seatCapOfCommands(commandsOf(pids));
}
function commandsOf(pids: number[]): string[] {
  return pids.map((pid) => {
    const res = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return res.status === 0 ? res.stdout : "";
  });
}
/** {@link actualManagerRuntime} over command lines already in hand (a {@link scanDaemons} listing). */
export function runtimeOfCommands(cmds: Iterable<string>): Runtime | undefined {
  for (const cmd of cmds) {
    if (!cmd.includes("supervise")) continue;
    const m = /--runtime (\S+)/.exec(cmd);
    if (!m) return "pty"; // owned supervise with no --runtime flag = supervise's default
    return (RUNTIMES as readonly string[]).includes(m[1]) ? (m[1] as Runtime) : undefined;
  }
  return undefined;
}
/** SIGTERM (or SIGKILL) a set of pids; a pid already gone is fine. */
function signalProcs(pids: number[], sig: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {
      /* already exited */
    }
  }
}

/** Poll `ps` until a manager answers or `ms` elapses. True iff one answered — the readiness gate so
 *  a following `start` doesn't race a not-yet-listening manager. NO loop beyond the deadline. */
/**
 * Turn a manager-startup failure into something an operator can act on.
 *
 * The old message dumped ~20 lines of manager.log and asked "is tmux running and reachable?" —
 * which is the WRONG question in every case except one, and reads as a tmux fault when the real cause
 * is usually visible three lines up in the log it just printed. Reported live (2026-08-20) with the
 * operator's own diagnosis attached: their connection was on a dead LTE link, and nothing in the
 * message connected the two.
 *
 * So: read the tail, name the cause, keep it SHORT, and point at the file rather than reprinting it.
 * The log is still there for anyone who wants all of it — a path is a better offer than 20 lines of
 * someone else's output.
 *
 * Exported + pure for tests: this is error text, which is exactly the code that never gets exercised
 * until it matters.
 */
export function explainManagerFailure(o: { logTail: string; runtime: string; space: string; logPath: string; attempts?: number }): string {
  const lines = withoutBenignWarnings(o.logTail).split("\n").filter((l) => l.trim());
  const last = lines.slice(-3).join("\n");
  const leaseLosses = lines.filter((l) => l.includes("lost its singleton lease")).length;
  const retried = o.attempts !== undefined && o.attempts > 1;
  const head = `paw: the manager didn't answer within ${Math.round(MANAGER_READY_MS / 1000)}s (${Math.round(MANAGER_BOOT_CAP_MS / 1000)}s while its process stayed up)${retried ? ` on any of ${o.attempts} attempts` : ""} (space "${o.space}", runtime ${o.runtime}).`;

  // A SECOND manager is a different fault with a different fix, and it says so itself in the log.
  //
  // Detected ONLY from that self-report, never from a process count: a healthy manager USED to be
  // TWO processes (the tsx wrapper + its node child), so `managerProcs().length > 1` was true on
  // every working install — and a manager still running from a pre-native-TS release is two today. I shipped that heuristic and it would have called every single
  // failure a duplicate-manager fault (caught the same day, by reading `ps` on a healthy box).
  if (lines.some((l) => l.includes("already serves space"))) {
    return `${head}\n\n  another manager is already serving this space — they compete and neither wins.\n  fix: \`paw down\` and try again.\n\n  log: ${o.logPath}`;
  }
  // Lease churn: the manager IS starting, repeatedly, and tearing its agents down each time.
  if (leaseLosses > 0) {
    return (
      `${head}\n\n  it started but keeps LOSING ITS LEASE and restarting (${leaseLosses}× in this log), which drops\n` +
      `  every agent each time. cotal ≤0.20 treats any mesh timeout as "another manager took over", so a\n` +
      `  loaded or slow machine causes it — a fleet of agents booting at once will do it.\n` +
      `  fix: \`paw down\`, wait for the load to drop, then retry. (cotal 0.21 fixes the underlying bug.)\n\n  log: ${o.logPath}`
    );
  }
  const failure = classifyManagerFailure(o.logTail);
  if (failure.kind === "transient") {
    return (
      `${head}\n\n  the link to the broker stalled while it started (${failure.reason})${retried ? ` — retried ${o.attempts! - 1}×, it never cleared` : ""}:\n` +
      `  ${last}\n  fix: check the broker is reachable (\`paw status --space ${o.space}\`), then retry.\n\n  log: ${o.logPath}`
    );
  }
  // A missing binary is the ONE case where naming the runtime is the right question.
  if (lines.some((l) => /not found|ENOENT|couldn't reach|no such file/i.test(l))) {
    return `${head}\n\n  it couldn't launch its runtime — something it needs isn't on PATH${o.runtime !== "pty" ? ` (is ${o.runtime} installed and running?)` : ""}.\n\n  ${last}\n\n  log: ${o.logPath}`;
  }
  return `${head}\n\n  ${last || "(nothing in the log yet — it may still be starting)"}\n\n  log: ${o.logPath}`;
}

/**
 * Is this manager-startup failure worth another start? `logTail` must be ONLY what this attempt wrote
 * (an older line would classify the wrong start). Transient = the broker link stalled: a lease or
 * endpoint call that timed out, a connect that timed out / was reset (2026-10-26: team2027's fly broker
 * stalled for seconds, the manager logged `could not acquire the manager lease …: timeout` and exited,
 * and `paw restart` left the space with NO manager). Fatal markers win over transient ones, and a log
 * with neither is fatal too — only a NAMED broker stall is retried; auth, a duplicate manager, a broken
 * install or an unexplained failure fail loud at once. Pure; check:restart covers it.
 */
export type ManagerFailure = { kind: "transient" | "fatal"; reason: string };
const FATAL_MANAGER_MARKERS: Array<[RegExp, string]> = [
  [/already serves space|Two processes claim manager instance/, "another manager already serves this space"],
  [/authoriz|permissions? violation|authentication|not authorized|bad (creds|credentials)|user .*expired|AUTH_/i, "the broker refused its credentials"],
  [/not found|ENOENT|no such file|couldn't reach|Cannot find (module|package)|ERR_MODULE_NOT_FOUND|SyntaxError|TypeError|ReferenceError/, "a broken install or runtime"],
  [/unknown (option|flag|argument)|invalid (option|config)/i, "a configuration error"],
];
const TRANSIENT_MANAGER_MARKERS: Array<[RegExp, string]> = [
  [/could not acquire the manager lease[^\n]*\b(timeout|timed out)/i, "lease timeout"],
  [/manager endpoint: [^\n]*\b(timeout|timed out)/i, "endpoint timeout"],
  [/membership inventory incomplete \(timeout\)/i, "membership inventory timeout"],
  [/\b(ETIMEDOUT|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|EPIPE|CONNECTION_REFUSED)\b|connection (timed out|timeout|closed|refused|reset)|\bdisconnected\b/i, "broker connection dropped"],
  [/\b(timeout|timed out)\b/i, "broker timeout"],
];
/** Warnings a HEALTHY manager prints at every boot. `connector opencode unavailable … not found` is
 *  logged on each start of a machine without opencode (team2027, every boot since 2026-10-28) and
 *  matched the broken-install marker: on 2026-11-06 a manager that came up 6s past the readiness window
 *  was called fatal ("isn't on PATH"), not retried, and its 8 despawned agents were left down. */
const BENIGN_BOOT_WARNINGS = [/manager boot: connector \S+ unavailable\b/];
export function withoutBenignWarnings(logTail: string): string {
  return logTail
    .split("\n")
    .filter((l) => !BENIGN_BOOT_WARNINGS.some((re) => re.test(l)))
    .join("\n");
}

export function classifyManagerFailure(rawTail: string): ManagerFailure {
  const logTail = withoutBenignWarnings(rawTail);
  for (const [re, reason] of FATAL_MANAGER_MARKERS) if (re.test(logTail)) return { kind: "fatal", reason };
  for (const [re, reason] of TRANSIENT_MANAGER_MARKERS) if (re.test(logTail)) return { kind: "transient", reason };
  return { kind: "fatal", reason: logTail.trim() ? "an unrecognised failure" : "nothing in the log" };
}

/** Backoff before each RETRY of a fresh manager start that failed transiently (so up to 4 starts). */
export const MANAGER_RETRY_BACKOFF_MS = [5_000, 15_000, 30_000];

export type StartAttempt = { ok: true } | { ok: false; logTail: string };
/**
 * Run `attempt` (start a manager, wait for its readiness), retrying ONLY a transient failure, after
 * `cleanup` (reap the half-started daemon) and each `backoffMs` wait, saying every attempt out loud.
 * A fatal failure returns at once. The probe timeouts inside `attempt` are untouched — a retry is a
 * new start, not a longer wait. Injectable sleep/log for check:restart.
 */
export async function startWithRetry(o: {
  attempt: () => Promise<StartAttempt>;
  cleanup: () => Promise<void>;
  backoffMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
}): Promise<{ ok: true; attempts: number } | { ok: false; attempts: number; logTail: string; failure: ManagerFailure }> {
  const backoff = o.backoffMs ?? MANAGER_RETRY_BACKOFF_MS;
  const nap = o.sleep ?? sleep;
  const log = o.log ?? ((l: string) => console.error(l));
  const total = backoff.length + 1;
  for (let n = 1; ; n++) {
    const r = await o.attempt();
    if (r.ok) {
      if (n > 1) log(`paw: manager up on attempt ${n}/${total}`);
      return { ok: true, attempts: n };
    }
    const failure = classifyManagerFailure(r.logTail);
    if (failure.kind === "fatal" || n === total) return { ok: false, attempts: n, logTail: r.logTail, failure };
    const wait = backoff[n - 1];
    log(`paw: manager start attempt ${n}/${total} failed — transient broker error (${failure.reason}); retrying in ${Math.round(wait / 1000)}s`);
    await o.cleanup();
    await nap(wait);
  }
}

/** The lines a log gained since byte offset `from` (one manager start's own output), last `tailN`.
 *  Reads at most 1MB — the manager log is long-lived and large. */
export function logSince(path: string, from: number, tailN = 25): string {
  if (!existsSync(path)) return "";
  const size = statSync(path).size;
  const start = Math.max(from, size - (1 << 20));
  if (size <= start) return "";
  const buf = Buffer.alloc(size - start);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  return buf.toString("utf8").split("\n").filter((l) => l.length > 0).slice(-tailN).join("\n");
}

/** Probe until the manager answers or `ms` is up — at least one probe, even with no time left. */
async function managerReady(space: string, server: string, ms = MANAGER_READY_MS, t?: ProbeTimeouts): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await managerAnswers(space, server, t)) return true;
    if (Date.now() >= deadline) return false;
    await sleep(Math.min(150, deadline - Date.now()));
  }
}

/** The slice of {@link ManagerControl} the pre-stop despawn needs (a seam for check:commands). */
export interface DespawnRail {
  ps(timeoutMs?: number): Promise<{ ok: boolean; data?: unknown; error?: string }>;
  despawn(name: string, timeoutMs?: number): Promise<{ ok: boolean; error?: string }>;
}

/** A ps row the pre-stop despawn takes down (the fields the revive decision reads). */
export type DespawnTarget = { name: string; pid?: unknown; status?: string; mesh?: string };

/** Despawn every agent the manager lists, in parallel. Returns who went down and who didn't; never
 *  throws on a per-agent refusal (one stuck seat must not keep the rest up), and says each failure
 *  out loud — that agent will be SPARED by the signal that follows, i.e. left running unmanaged. */
export async function despawnManagedAgents(
  ctl: DespawnRail,
  opts: { exitWaitMs?: number; isAlive?: (pid: number) => boolean; onTargets?: (rows: DespawnTarget[]) => void } = {},
): Promise<{ stopped: string[]; failed: string[]; lingering: number[] }> {
  const ps = await ctl.ps(4000);
  if (!ps.ok) throw new Error(`ps refused: ${ps.error ?? "no reason given"}`);
  const rows = ((ps.data as Array<{ name?: unknown; pid?: unknown }>) ?? []).filter(
    (r): r is DespawnTarget => typeof r.name === "string" && r.name.length > 0,
  );
  // The exact rows about to go down, BEFORE any goes: `paw restart` records its revive list from
  // these, so it brings back the set it despawned — not a second, earlier ps filtered by presence.
  opts.onTargets?.(rows);
  const names = rows.map((r) => r.name);
  // A despawn reply is not exit proof (measured on 0.58: the seat is still alive for a moment after
  // it). Wait on the pids the rows carry (pty; tmux rows carry none — its session reap follows), so
  // a revival never starts a second writer on a session the old seat is still closing.
  const pids = rows.map((r) => r.pid).filter((p): p is number => typeof p === "number" && p > 0);
  const results = await Promise.all(
    names.map(async (name) => {
      try {
        const r = await ctl.despawn(name, 30_000);
        return { name, ok: r.ok, why: r.error };
      } catch (e) {
        return { name, ok: false, why: (e as Error).message };
      }
    }),
  );
  const stopped = results.filter((r) => r.ok).map((r) => r.name);
  const failed = results.filter((r) => !r.ok);
  if (stopped.length) console.error(`paw: despawned ${stopped.length} agent(s) before stopping the manager`);
  for (const f of failed) {
    console.error(`paw: ⚠ couldn't despawn ${f.name} (${f.why ?? "no reason given"}) — it may be left running unmanaged`);
  }
  const isAlive = opts.isAlive ?? alive;
  const deadline = Date.now() + (opts.exitWaitMs ?? 20_000);
  let lingering = pids.filter(isAlive);
  while (lingering.length && Date.now() < deadline) {
    await sleep(100);
    lingering = lingering.filter(isAlive);
  }
  if (lingering.length) console.error(`paw: ⚠ seat pid(s) ${lingering.join(", ")} still running after despawn`);
  return { stopped, failed: failed.map((f) => f.name), lingering };
}

/** Stop paw's manager for `space` by COMMAND SIGNATURE (all matching procs — there may be duplicates
 *  from prior churn, plus the tsx wrapper + re-exec child of each), wait until the signature clears
 *  (bounded ~4s), SIGKILL any straggler, then drop the now-secondary pid + runtime markers. A process
 *  gone is stronger than "stopped answering ps", so a following start binds a free control subject.
 *  Best-effort, never throws. */
/** A restart's half of the stop: who to revive is reported to `onTargets`; when the manager's ps refuses (a hung
 *  manager — exactly what a restart replaces), `seatsWhenPsRefused` reads the seats off the process table instead
 *  ({@link seatOwners}: only the trees the stop takes down). */
export type StopTargets = { onTargets: (rows: DespawnTarget[]) => void; seatsWhenPsRefused: (managerPids: number[]) => string[] };

async function stopOwnedManager(space: string, targets?: StopTargets): Promise<void> {
  const pids = managerProcs(space);
  if (pids.length) {
    // cotal ≥0.49: a manager that HANDLES a SIGTERM spares its agents — they keep running, stay on the
    // mesh, and the next manager does NOT adopt them (its ps is empty). paw's restart/down/switch all mean
    // "the fleet goes down with the manager", and a spared agent is worse than a stopped one: paw
    // can't see it in ps, and its two-writer guard then REFUSES to revive it (its session is held).
    // So despawn every managed agent explicitly first. A manager that won't answer falls through to
    // the signal (and the runtime UI reap) — the old behaviour.
    let reported = false;
    const onTargets = targets ? (rows: DespawnTarget[]) => ((reported = true), targets.onTargets(rows)) : undefined;
    await withManagerControl(space, pawServer(space), (ctl) => despawnManagedAgents(ctl, { onTargets })).catch((e: Error) => {
      if (!targets || reported) return console.error(`paw: couldn't despawn agents before stopping the manager (${e.message}) — signalling it anyway`);
      // A manager whose ps refused can't handle a SIGTERM either (frozen or wedged): the SIGKILL below ends it, its pty
      // seats (its children) go down when their ptys close, the tmux ones with the session the restart reaps — and a
      // restart owes each a revive. The process table is the witness, read over exactly those trees ({@link seatOwners}),
      // never every stamped process: a restart that revived nobody here once said "none were live" after killing 14
      // (chaos round 2), and one that revived every stamped root started agents stopped on purpose. A seat still running
      // after the stop is the caller's to say, never revived over (runtime.ts bounce). A table that can't be read throws:
      // nothing is stopped.
      let seats: string[];
      try {
        seats = targets.seatsWhenPsRefused(pids);
      } catch (te) {
        throw new Error(`paw: the manager's ps refused (${e.message}) and the process table couldn't be read (${(te as Error).message}) — can't tell which agents run, so nothing was stopped`);
      }
      console.error(
        `paw: couldn't despawn agents before stopping the manager (${e.message}) — signalling it anyway; ` +
          (seats.length ? `the process table shows ${seats.length} seat(s) of space ${space}: ${seats.join(", ")} — they are revived after` : `the process table shows no seat of space ${space}`),
      );
      targets.onTargets(seats.map((name) => ({ name, status: "running" })));
    });
    signalProcs(pids, "SIGTERM");
    console.error(`paw: stopped manager (pid ${pids.join(", ")})`);
  }
  // 15s, not 4: a 0.5x manager's clean stop deregisters its service instance, releases its lease and
  // drains its planes (~3s measured idle). SIGKILLing it mid-stop leaves a registration every later
  // ps has to wait out.
  for (let i = 0; i < 150 && managerProcs(space).length > 0; i++) await sleep(100);
  signalProcs(managerProcs(space), "SIGKILL"); // any straggler that ignored SIGTERM
  rmSync(managerPidPath(space), { force: true });
  rmSync(managerRuntimePath(space), { force: true });
}

/** Stop paw's "you" mailbox beacon for `space` by COMMAND SIGNATURE — same rationale as the manager
 *  (the recorded pid is only the tsx wrapper; churn can leave duplicate beacons, each a stale "you").
 *  Wait for the signature to clear so a fresh beacon doesn't briefly double-register "you". */
async function stopMailbox(space: string): Promise<void> {
  const pids = mailboxProcs(space);
  if (pids.length) {
    signalProcs(pids, "SIGTERM");
    console.error(`paw: stopped mailbox (pid ${pids.join(", ")})`);
  }
  for (let i = 0; i < 20 && mailboxProcs(space).length > 0; i++) await sleep(100);
  signalProcs(mailboxProcs(space), "SIGKILL");
  rmSync(mailboxPidPath(space), { force: true });
}

/**
 * Restart ONLY `space`'s mailbox daemon — the "you" beacon and the sleep host inside it — onto the code
 * `ensureMailbox` starts now, leaving the manager and every agent alone. Sleeping agents' stand-ins drop
 * for the second the beacon is down and come back with the fresh host, which also picks up any `.waking`
 * record a wedged or older host left behind. A mailbox from another PAW_HOME is refused, never killed.
 * Returns the pids it stopped.
 */
export async function restartMailbox(space: string): Promise<number[]> {
  // Under the lifecycle lock, like every other mailbox start: two concurrent smart restarts each stopped the
  // beacon and each started one, and two beta mailboxes ran side by side for 4 min (chaos B2 `5-two-mailboxes`).
  return withLock(space, async () => {
    adoptRunningMailbox(space); // throws on a foreign-home beacon BEFORE anything is signalled
    const was = mailboxProcs(space);
    await stopMailbox(space);
    if (mailboxProcs(space).length) throw new Error(`paw: the "${space}" mailbox (pid ${mailboxProcs(space).join(", ")}) survived SIGKILL — not starting a second one`);
    ensureMailbox(space);
    return was;
  });
}

/**
 * `paw restart` onto a release whose MANAGER FINGERPRINT equals the running manager's
 * (src/manager-fingerprint.ts): the manager, the hub and every agent keep running on the release they
 * started from; only the mailbox (the "you" beacon, the sleep host, the office bridge) moves onto the
 * code `ensureMailbox` starts now. The mesh is proved first, and a hub that should run but doesn't is
 * started. Returns the mailbox pids it stopped.
 */
export async function restartKeepingManager(space: string): Promise<number[]> {
  const server = pawServer(space);
  await withLock(space, () =>
    restartThroughMeshBlip(space, server, "before restarting the mailbox", async () => {
      await ensureMeshFor(space, server);
      await ensureHub(space);
    }),
  );
  return restartMailbox(space);
}

/**
 * Bring the control-plane manager up under the resolved runtime (env > space preference > pty), or
 * adopt a running one.
 *
 * Order:
 *  1. probe `ps` -> a manager answers:
 *       - it's the runtime we want (or one paw doesn't own / can't identify) -> ADOPT (don't start a second).
 *       - it's ours but a DIFFERENT runtime -> the operator switched the preference; the manager is a
 *         background daemon so the setting alone can't change it -> RESTART it into the new runtime.
 *         paw agents are durable (resume pins), so they re-wake on the next chat/open.
 *  2. DRIVE the registered `supervise` daemon (plain node, detached) under the runtime, own its pid,
 *     and record the runtime marker.
 *  3. poll `ps` until it serves, or ~8s — a readiness gate so a following `start` doesn't race a
 *     not-yet-listening manager. On timeout surface the manager log tail and throw — NO loop.
 *
 * ROLLBACK NET: a runtime SWITCH kills the (known-good) old manager BEFORE starting the new one, so a
 * new runtime that never comes up (e.g. cmux not installed/reachable) would leave NO manager. When a
 * switch's new manager misses the readiness window, we roll back — restart the PREVIOUS runtime and
 * throw — so the operator always ends with a working manager. A fresh start (no previous manager) has
 * nothing to roll back to and just throws the readiness-timeout error.
 */
/** What the keeper's hang watch (src/hangwatch.ts) knows about THIS manager, for ensure()'s "isn't answering"
 *  error: how long it has gone unanswered. Empty when the keeper has no current streak for these pids. */
export function keeperHangNote(space: string, running: number[], now: number): string {
  let s: HangState | undefined;
  try {
    s = readHangState(space);
  } catch (e) {
    return ` · ${(e as Error).message.replace(/^paw: /, "")}`;
  }
  if (!s || now - s.lastProbe > HANG_STALE_MS || !s.pids.some((p) => running.includes(p))) return "";
  return ` · the keeper: ${hangFact(s, now)} — \`${hangRestartCommand(space)}\` bounces every agent in ${space}`;
}

/** A running manager's runtime differs from the resolved one: restart only on an explicit ask. */
export function runtimeMismatchAction(switchRuntime: boolean, envRuntime: string | undefined): "switch" | "warn" {
  return switchRuntime || envRuntime !== undefined ? "switch" : "warn";
}

async function ensureManagerUp(space: string, server: string, switchRuntime = false, probe?: () => Promise<boolean>, quietForeign = false, deadline?: number): Promise<MailboxScan | undefined> {
  const runtime = resolveRuntime(space);
  let previous: Runtime | undefined; // the known-good runtime we killed on a switch — the rollback target

  if (await (probe ? probe().catch(() => false) : managerAnswers(space, server))) {
    // OWNERSHIP BY SIGNATURE, not the recorded pid: only paw starts a `cotald supervise` for a space,
    // so a running one IS paw's even when the pid marker went stale (the whole bug). The RUNNING
    // runtime comes from the live process's own command line (actualManagerRuntime) — NEVER the
    // manager.runtime marker, which is written at spawn time and survives failed switches/churn: a
    // stale cmux marker over a pty process made this adopt-branch skip the restart and strand every
    // agent headless while `paw runtime cmux` reported "already running cmux" (2026-07-12). A manager
    // answering ps that has NO cotald supervise proc is a foreign one paw didn't start — stays
    // unidentified, never killed.
    // ONE process listing for both signatures: the mailbox step right after reads its half (ensure()).
    const scan = scanDaemons(space);
    const ownedByUs = scan.manager.size > 0;
    const running: Runtime | undefined = ownedByUs ? (runtimeOfCommands(scan.manager.values()) ?? "pty") : undefined;
    // ADOPT a running manager whose runtime matches (or one we don't own) — no surface needed to
    // merely talk to a live manager, so `paw ps`/`dm` from a NON-cmux shell reach a running cmux
    // manager fine. The assertRuntimeUsable gate is only for STARTING/SWITCHING cmux (below).
    if (!ownedByUs || running === runtime) {
      // Unconditional — not just when PAW_RUNTIME is explicitly set. A foreign manager (one this pgrep
      // signature doesn't recognize as paw's own, e.g. a leftover from an earlier code/version, a
      // crash, or a differently-shaped invocation) silently answering ps means the operator's runtime
      // PREFERENCE (paw runtime <r> / paw start) gets silently adopted-around instead of honored — with
      // no visible switch message, so a "why did my agents come up pty when I set tmux" mystery has NO
      // diagnostic trail. Costs nothing to always print; only fires on the actually-surprising path.
      if (!ownedByUs && !quietForeign) {
        console.error(
          `paw: adopting an existing manager paw doesn't own — its runtime may not be ${runtime}. ` +
            `\`paw down\` then re-run to force ${runtime}.`,
        );
      }
      // A seat cap is a manager option: like the runtime, never bounce the fleet implicitly to apply it.
      if (ownedByUs) {
        const want = resolveSeatCap(space);
        const has = seatCapOfCommands(scan.manager.values());
        if (want !== has)
          console.error(
            `paw: ⚠ the manager runs with seat cap ${seatCapText(has)} but ${MAX_SEATS_ENV} / the space's max-seats says ${seatCapText(want)} — ` +
              `NOT restarting implicitly. \`paw restart --full --space ${space}\` applies it.`,
          );
      }
      return scan.mailbox;
    }
    // Ours, identified, and it differs. Switching despawns the WHOLE fleet, so only an explicit ask does
    // it. 2026-10-02: a stray pty manager appeared beside the freshly cut-over tmux one, a plain
    // `paw status` read the stray's runtime, "switched" pty → tmux, and bounced all 25 agents.
    const pids = managerProcs(space);
    if (runtimeMismatchAction(switchRuntime, process.env.PAW_RUNTIME) === "warn") {
      console.error(
        `paw: ⚠ the manager is running ${running} but this space prefers ${runtime} (pid ${pids.join(", ")}) — NOT switching ` +
          `implicitly (it would despawn every agent). \`paw runtime ${runtime}\` switches on purpose; several pids may mean a stray manager.`,
      );
      return scan.mailbox;
    }
    // Explicit switch → restart into the requested runtime (the point of the knob).
    // Assert we CAN start the target BEFORE we kill the known-good manager, else a cmux-no-surface
    // switch would strand us with none.
    assertRuntimeUsable(runtime);
    await assertIssuedStoresRetained(space, server);
    assertPluginLaunchable(`switching ${space}'s manager runtime`, claudeSeatPersonas([pawDir(space)]));
    console.error(
      `paw: switching manager runtime ${running} → ${runtime} — restarting (durable agents re-wake on next chat/open)`,
    );
    // Capture the OLD runtime's agent names (cmux tabs are `cotal-<name>`) BEFORE we stop it, so we
    // can reap its orphaned UI once it's down — the manager can miss its own cmux teardown on SIGTERM.
    const uiNames = running === "cmux" ? await managerAgentNames(space, server) : [];
    await stopOwnedManager(space);
    reapRuntimeUi(space, running, uiNames); // reap the OLD runtime's windows/tabs before revival re-creates them
    previous = running; // keep the known-good runtime so we can roll back if the new one won't boot
  } else {
    // "Didn't answer ps" is NOT "no manager running". On a starved host (load 80+, deep swap) a live
    // manager answers late, and this branch used to start a SECOND one beside it — the keeper alone
    // runs ensure() every 60s. Two processes on one manager instance then fight over its lease and
    // both keep serving (cotal 0.48–0.58: "Two processes claim manager instance X: stop one of them"),
    // the registration epoch flips back and forth, and agents read "off mesh" — the recurring
    // duplicate-manager incident, last seen 2026-10-02 (pid 3414 from Sep 28 vs 58625 from 14:20).
    // A running manager is checked by SIGNATURE, as everywhere else here; it gets the full readiness
    // window, and if it still doesn't answer paw fails loud instead of starting a competitor.
    const running = managerProcs(space);
    if (running.length) {
      // A caller's deadline owns this wait (paw dm --wait-for): it is the time it asked to wait, not 20s.
      const readyMs = msUntil(deadline, MANAGER_READY_MS);
      // Spent before the manager could be asked (a slow link took it, testing.md round 6: "isn't answering (it had 0s)"
      // through a 1.5s link): no verdict on a manager nobody asked — the time ran out, said as that.
      const measured = linkSeen(server)?.dialMs;
      if (deadline !== undefined && readyMs === 0)
        throw new DeadlineError(
          `paw: ${space}'s manager (pid ${running.join(", ")}) was never asked — this command's time ran out first` +
            (measured !== undefined && measured >= SLOW_LINK_MS ? ` (a slow link: a connect to the broker took ${(measured / 1000).toFixed(1)}s here)` : ""),
        );
      const t0 = Date.now();
      // The first probe failed: measure the link, so a slow or distant one gets probes that fit it (through a slow link
      // the fast probe failed every attempt and a healthy manager read as hung). The check is the window's time too: a
      // link that accepts and never greets cost up to 3 × LINK_STEP_MS of a dm's 20s (review of PR #171). A window too
      // short for this check to see a slow greeting still has what this process's dials measured (src/broker-guard.ts).
      const link = await checkLink(server, linkStepMs(readyMs));
      const slowGreetingMs = link.ok && link.ms >= slowLinkMs(link) ? link.ms : undefined;
      const slowDialMs = measured !== undefined && measured >= SLOW_LINK_MS ? measured : undefined;
      if (await managerReady(space, server, Math.max(0, readyMs - (Date.now() - t0)), probeTimeouts(link.ok ? link.ms : 0))) return undefined;
      const how =
        slowGreetingMs !== undefined ? `the broker's greeting took ${slowGreetingMs}ms` : slowDialMs !== undefined ? `a connect to the broker took ${(slowDialMs / 1000).toFixed(1)}s here` : undefined;
      if (how !== undefined) {
        throw new Error(
          `paw: ${space}'s manager (pid ${running.join(", ")}) isn't answering through a slow link — ${how}, so this says nothing about a hang — and paw won't start a second one · retry once the link settles` +
            keeperHangNote(space, running, Date.now()),
        );
      }
      // Load is named only when it IS high: "load 3" on 18 cores offered as a cause was a guess.
      const load = loadavg()[0];
      const cores = cpus().length;
      throw new Error(
        `paw: ${space}'s manager (pid ${running.join(", ")}) isn't answering — paw won't start a second one (it had ${Math.round(readyMs / 1000)}s) · wait a bit, or \`paw restart --full --space ${space}\` if it's hung` +
          (load > cores ? ` (host load ${load.toFixed(0)}/${cores})` : "") +
          keeperHangNote(space, running, Date.now()),
      );
    }
    // No manager running → we're about to START one fresh under `runtime`; cmux needs a surface.
    assertRuntimeUsable(runtime);
    // The personas move BEFORE the issued-store gate: a refused start must not also leave them on `cwd:`.
    await migrateBeforeFreshStart(space);
    await assertIssuedStoresRetained(space, server);
    assertPluginLaunchable(`starting ${space}'s manager`, claudeSeatPersonas([pawDir(space)]));
  }

  if (previous === undefined) {
    // A fresh start (nothing to roll back to): a broker stall is retried, anything else fails loud now.
    const logPath = managerLogPath(space);
    const r = await startWithRetry({
      attempt: async () => {
        const from = logOffset(logPath);
        startManagerDaemon(space, server, runtime);
        const up = await waitForManager({
          answers: () => managerAnswers(space, server),
          alive: () => managerProcs(space).length > 0,
          baseMs: MANAGER_READY_MS,
          capMs: MANAGER_BOOT_CAP_MS,
        });
        return up ? { ok: true } : { ok: false, logTail: logSince(logPath, from) };
      },
      cleanup: () => stopOwnedManager(space),
    });
    if (r.ok) return undefined;
    throw new Error(explainManagerFailure({ logTail: r.logTail, runtime, space, logPath, attempts: r.attempts }));
  }

  startManagerDaemon(space, server, runtime);
  if (await managerReady(space, server)) return undefined;

  // The switch's new runtime never came up — restore the previous, known-good manager so the
  // operator isn't left with NONE, then fail loud naming both runtimes.
  const logTail = tail(managerLogPath(space));
  await stopOwnedManager(space); // reap the half-started (possibly-alive) new daemon
  startManagerDaemon(space, server, previous);
  await managerReady(space, server);
  throw new Error(
    `paw: manager failed to start under ${runtime} (is it installed + reachable?) — restored the ${previous} manager.\n` +
      `--- manager.log tail ---\n${logTail}`,
  );
}

/** The mailbox's argv: `--home` is the OWNERSHIP marker {@link mailboxOwnerHome} reads back — the
 *  PAW_HOME this beacon's human identity (`spaces/<s>/human.id`) comes from. Last, after `--space`, so
 *  {@link mailboxMatchPattern}'s space-exact anchor still holds and a home with spaces stays one value. */
export function mailboxArgs(space: string): string[] {
  return ["mailbox", "--space", space, "--home", pawHomeDir()];
}

function psCommandSync(pid: number, env: boolean): string | undefined {
  const r = spawnSync("ps", [...(env ? PS_ENV : []), "-o", "command=", "-p", String(pid)], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

/** The pane pids of the space's tmux session (`cotal-<space>`, the default socket {@link reapRuntimeUi} reaps). No tmux,
 *  no server or no such session → none; any other failure throws ("couldn't look" is never "none"). */
export function tmuxPanePids(space: string): number[] {
  const r = spawnSync("tmux", ["list-panes", "-s", "-t", `=cotal-${space}`, "-F", "#{pane_pid}"], { encoding: "utf8", env: withToolPath(defaultTmuxEnv(process.env)) });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
  if (r.error) throw new Error(`couldn't list the cotal-${space} tmux panes (${r.error.message})`);
  if (r.status !== 0) {
    if (/no server running|can't find session|session not found|error connecting to/i.test(r.stderr ?? "")) return [];
    throw new Error(`couldn't list the cotal-${space} tmux panes (tmux exited ${r.status}: ${(r.stderr ?? "").trim() || "no output"})`);
  }
  return r.stdout.split("\n").map((l) => Number(l.trim())).filter((n) => Number.isInteger(n) && n > 1);
}

/** The process trees a restart's stop takes down, for the ps-refused witness (src/seat-witness.ts seatsUnder): THIS
 *  home's manager processes (a pty seat is a manager's child; another home's manager of a same-named space is not ours to
 *  count) and the panes of the space's tmux session. A manager whose home can't be read throws (never a guess). */
export function seatOwners(
  space: string,
  managerPids: readonly number[],
  d: { cmdOf: (pid: number, env: boolean) => string | undefined; panes: (space: string) => number[]; home: string } = { cmdOf: psCommandSync, panes: tmuxPanePids, home: pawHomeDir() },
): { managers: number[]; panes: number[] } {
  const managers: number[] = [];
  for (const pid of managerPids) {
    const cmd = d.cmdOf(pid, false);
    if (cmd === undefined) continue; // exited since the listing
    if (sameHome(managerOwnerHome(cmd, () => d.cmdOf(pid, true)), d.home)) managers.push(pid);
  }
  return { managers, panes: d.panes(space) };
}

/** A running manager of `space` that belongs to THIS PAW_HOME (its pid), else undefined. A manager whose home can't
 *  be read throws (never a guess). */
export function managerOfThisHome(space: string): number | undefined {
  return seatOwners(space, managerProcs(space), { cmdOf: psCommandSync, panes: () => [], home: pawHomeDir() }).managers[0];
}

/** A running mailbox of `space` that belongs to THIS PAW_HOME (its pid), else undefined — `paw office serve`
 *  refuses to start beside one, since that mailbox already hosts this home's office bridge. */
export function mailboxOfThisHome(space: string): number | undefined {
  const ours = pawHomeDir();
  for (const pid of mailboxProcs(space)) {
    const cmd = psCommandSync(pid, false);
    if (cmd !== undefined && sameHome(mailboxOwnerHome(cmd, () => psCommandSync(pid, true)), ours)) return pid;
  }
  return undefined;
}

/**
 * Adopt-or-refuse for the "you" beacons ALREADY running for `space`, found by command signature from
 * any PAW_HOME and any release. True = one of ours is up (adopt, spawn nothing); false = none runs.
 * Throws when one belongs to a DIFFERENT PAW_HOME: two homes on one broker space are two human ids,
 * two "you" peers, and replies landing on whichever inbox the agent resolved (the 2026-10-21 incident:
 * a test home started a second beacon in the live `paw` space). Exported for check:mailbox.
 */
export function adoptRunningMailbox(space: string, running: number[] | MailboxScan = mailboxProcs(space)): boolean {
  const ours = pawHomeDir();
  let adopted = false;
  const pids = Array.isArray(running) ? running : [...running.keys()];
  for (const pid of pids) {
    const cmd = Array.isArray(running) ? psCommandSync(pid, false) : running.get(pid);
    if (cmd === undefined) continue; // exited between pgrep and ps
    const home = mailboxOwnerHome(cmd, () => psCommandSync(pid, true));
    if (!sameHome(home, ours)) {
      throw new Error(
        `paw: space "${space}" already has a "you" mailbox (pid ${pid}) from another PAW_HOME (${home}); this one is ${ours}. ` +
          `Two homes on one space mint two human ids — use a space of your own (PAW_SPACE=test-$$) or the same PAW_HOME.`,
      );
    }
    adopted = true;
  }
  return adopted;
}

/**
 * Ensure the persistent "you" mailbox beacon is up: a paw-owned daemon that holds the human's "you"
 * identity online so agents can always resolve + deliver replies to you (read with `paw inbox`).
 * Ownership is by COMMAND SIGNATURE ({@link adoptRunningMailbox}), never the recorded pid: a beacon
 * from another PAW_HOME is invisible to our pid file, and trusting it put two "you" peers on the live
 * mesh. Otherwise spawn it DETACHED — `<abs node> bin/paw.ts mailbox --space <s> --home <h>`,
 * stdout/stderr to mailbox.log, then unref so it outlives this command. Non-blocking: the beacon comes
 * up in ~1s, long before an agent could reply. A foreign-home beacon fails the command loud; a SPAWN
 * failure only warns — a dead beacon bounds replies by presence TTL, it must not block a real command.
 */
export function ensureMailbox(space: string, running?: MailboxScan): void {
  if (adoptRunningMailbox(space, running)) return;
  try {
    const out = openSync(mailboxLogPath(space), "a");
    try {
      // Spawn the beacon under plain node no matter how this process was launched (see viaNode) — a
      // dead "you" beacon silently drops replies. The mailbox is a PAW command, so it runs through
      // bin/paw.ts (the paw composition root), not cotald.
      const [cmd, args] = pawViaNode(mailboxArgs(space));
      const child = spawn(cmd, args, {
        detached: true,
        stdio: ["ignore", out, out],
        env: loggedDaemonEnv(),
        cwd: pawCotalRoot(space),
      });
      // Heard only while this process lives (the child is unref'd): the restart and the keeper tick, which is
      // when a beacon that refuses to start must not go unnoticed in mailbox.log.
      child.once("exit", (code, signal) =>
        console.error(`paw: the "you" mailbox beacon for space ${space} exited (${signal ?? `code ${code}`}) — replies are presence-TTL bounded until it's up; see ${mailboxLogPath(space)}`),
      );
      child.unref();
      if (child.pid) writePid(mailboxPidPath(space), child.pid);
    } finally {
      closeSync(out);
    }
  } catch (e) {
    console.error(`paw: could not start the "you" mailbox beacon — replies are presence-TTL bounded until it's up (${(e as Error).message})`);
  }
}

/** Is this space's broker paw's to start — the default local mesh (no remote record, no PAW_SERVER)? Everywhere else a
 *  down broker is waited out, never booted. */
export function pawStartsMesh(space: string): boolean {
  return !isRemoteSpace(space) && !customServer();
}

/**
 * The "you" beacon WITHOUT queuing on the lifecycle lock — for a verb that skipped ensure() (`paw dm` to a live agent,
 * src/dm.ts dmGate): running → nothing to do; else started under the lock if it is free this instant. A holder is mid
 * ensure()/restart, and every one of those ends by starting the beacon itself.
 */
export async function ensureMailboxIfFree(space: string): Promise<void> {
  if (adoptRunningMailbox(space)) return;
  try {
    await withFileLockAsync(lockPath(space), async () => ensureMailbox(space), { ...LIFECYCLE_LOCK_OPTS, maxWaitMs: 0 });
  } catch (e) {
    if (e instanceof LockTimeoutError && e.lockPath === lockPath(space)) return;
    throw e;
  }
}

function hubLogPath(space: string): string {
  return join(pawDir(space), "hub.log");
}

/** The hub's supervisor (src/supervisor.ts): restarts the hub whenever it exits — the watchdog's SIGKILL on a stalled
 *  loop, a crash, an uncaught-error burst. Meanwhile the shims answer tool calls with "hub unavailable" and keep
 *  reconnecting. */
export const HUB_SUPERVISOR = supervisorScript("cotal-hub-supervisor", "hub");

/** Live shims connected to (or retrying) this space's hub — one per claude in hub mode. */
export function hubShimProcs(space: string): number[] {
  return pgrepF(hubShimPattern(space));
}
function hubShimPattern(space: string): string {
  return `cotal-shim ${escapeRegex(hubSocketPath(space))}$`;
}

export interface HubState {
  on: boolean;
  /** Where `on` came from: the PAW_COTAL_HUB override, the space's sticky mode, a mode file that says
   *  neither on nor off (treated as off), or nothing at all (off). */
  source: "env" | "sticky" | "garbage" | "default";
  /** A running manager that was started with PAW_COTAL_HUB in its env (by a paw from before daemons
   *  stopped inheriting it): its connector follows that value, not the sticky mode, until restarted. */
  managerPinned?: string;
  supervisor: number[];
  hub: number[];
  answers: boolean;
  shims: number;
}

export async function hubState(space: string): Promise<HubState> {
  // Every process scan runs CONCURRENTLY and none blocks the event loop: `paw status` overlaps this
  // with its own collect. Same answers as hubProcs/hubShimProcs/managerProcs, one `ps` per question.
  const [pids, shims, managers] = await Promise.all([
    pgrepFAsync(hubMatchPattern(space)),
    pgrepFAsync(hubShimPattern(space)),
    pgrepFAsync(managerMatchPattern(space)),
  ]);
  const [cmds, managerEnvs, answers] = await Promise.all([
    psCommandsAsync(pids),
    psCommandsAsync(managers, true),
    pids.length > 0 ? hubAnswers(hubSocketPath(space)) : Promise.resolve(false),
  ]);
  const file = hubModeFile(space);
  const supervisor = pids.filter((p) => (cmds.get(p) ?? "").startsWith("/bin/sh"));
  return {
    on: hubEnabled(space),
    source: process.env.PAW_COTAL_HUB?.trim() ? "env" : file === "garbage" ? "garbage" : file ? "sticky" : "default",
    managerPinned: managerHubEnv(managers.map((p) => managerEnvs.get(p) ?? "")),
    supervisor,
    hub: pids.filter((p) => !supervisor.includes(p)),
    answers,
    shims: shims.length,
  };
}

/** The one-line hub summary `paw status` / `paw hub` print. Nothing when the hub is off and gone. Pure. */
export function formatHubLine(h: HubState): string | undefined {
  if (!h.on && h.hub.length === 0 && h.supervisor.length === 0 && h.shims === 0) return undefined;
  const mode = `${h.on ? "on" : "off"}${h.source === "env" ? " (PAW_COTAL_HUB override, this shell only)" : h.source === "garbage" ? " (mode file unreadable/garbage → treated as off)" : h.source === "default" ? " (default)" : ""}`;
  const proc = h.hub.length ? `hub pid ${h.hub.join(",")}` : "hub NOT running";
  const sup = h.supervisor.length ? "supervised" : "NO supervisor";
  const sock = h.answers ? "socket answers" : "socket NOT answering";
  const warn = h.on && (!h.hub.length || !h.answers) ? " ⚠ agents' cotal tools are down until it's back (`paw hub on`)" : !h.on && h.shims ? " — still serving agents launched in hub mode" : "";
  const pinned = h.managerPinned !== undefined ? ` ⚠ the running manager was started with PAW_COTAL_HUB=${h.managerPinned} and follows THAT for new spawns — \`paw restart\` makes it follow the sticky mode` : "";
  return `cotal hub: ${mode} · ${proc} · ${sup} · ${sock} · ${h.shims} agent${h.shims === 1 ? "" : "s"} on shims${warn}${pinned}`;
}

/** PAW_COTAL_HUB as seen in a running manager's own environment (`ps -E` lines, one per manager), if any. */
function managerHubEnv(psE: string[]): string | undefined {
  for (const out of psE) {
    const m = /(?:^|\s)PAW_COTAL_HUB=(\S*)/.exec(out);
    if (m) return m[1];
  }
  return undefined;
}

/** Socket accepts a connection — the hub's readiness signal (bind happens before it listens). */
function hubAnswers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(path);
    s.once("connect", () => (s.destroy(), resolve(true)));
    s.once("error", () => resolve(false));
  });
}

const HUB_READY_MS = 15_000;

/** Start the space's cotal hub under its supervisor, or adopt a running one (hub mode on only — see hubEnabled).
 *  Fails loud if the shim can't be built or the hub never listens — the connector is about to point
 *  every new agent's MCP server at it. */
export async function ensureHub(space: string): Promise<void> {
  if (!hubEnabled(space)) return;
  refuseHub(space);
  const path = hubSocketPath(space);
  if (hubProcs(space).length > 0) return;
  ensureShim(daemonRoot());
  const out = openSync(hubLogPath(space), "a");
  try {
    // Plain node, never tsx: see src/hub/daemon.mjs (tsx's require hook costs ~400MB on mcp.cjs).
    // V8 sized for an I/O-bound server (measured, 25 sessions: 226MB → 118MB phys_footprint). NOT
    // --lite-mode/--jitless: those drop WebAssembly, and node's fetch (undici) needs it.
    const entry = daemonEntry("src", "hub", "daemon.mjs");
    const v8 = ["--optimize-for-size", "--max-semi-space-size=1", "--max-old-space-size=1024"];
    const child = spawn("/bin/sh", ["-c", HUB_SUPERVISOR, "paw-cotal-hub", nodeBin(), ...v8, entry, "--space", space, "--socket", path], {
      detached: true,
      stdio: ["ignore", out, out],
      env: daemonEnv(),
      cwd: pawCotalRoot(space),
    });
    child.unref();
  } finally {
    closeSync(out);
  }
  for (let waited = 0; waited < HUB_READY_MS; waited += 200) {
    if (await hubAnswers(path)) return;
    await sleep(200);
  }
  throw new Error(`paw: the cotal hub did not start listening on ${path} within ${HUB_READY_MS / 1000}s — see ${hubLogPath(space)}:\n${tail(hubLogPath(space), 8)}`);
}

/** Stop the space's hub + supervisor by signature. Each live session leaves the mesh cleanly on
 *  SIGTERM; their claudes' shims keep retrying until a hub is back (or claude exits). */
export async function stopHub(space: string): Promise<void> {
  const pids = hubProcs(space);
  if (!pids.length) return;
  signalProcs(pids, "SIGTERM");
  console.error(`paw: stopped cotal hub (pid ${pids.join(", ")})`);
  for (let i = 0; i < 30 && hubProcs(space).length > 0; i++) await sleep(100);
  signalProcs(hubProcs(space), "SIGKILL");
}

/**
 * Ensure paw's daemons are up for this invocation. Serialized under paw's per-space lock so two
 * paw commands racing don't each boot a mesh/manager. start-once-per-invocation: on failure the
 * underlying step surfaces the relevant log tail and throws non-zero — NO background respawn loop,
 * NO idle GC.
 */
export async function ensure(opts: EnsureOpts): Promise<{ space: string; server: string }> {
  const space = opts.space;
  const server = pawServer(space);
  if (opts.needManager) resolveRuntime(space); // fail loud on a bad PAW_RUNTIME before booting; the cmux-surface gate is in ensureManagerUp (adopt needs no surface)
  // A REMOTE broker paw never starts, about to be dialled by the caller's own manager probe: that
  // answer proves the broker, so the separate connect probe is skipped. Only a probe that fails runs
  // the full proof (connect + step-by-step diagnosis), which still names the broker fault plainly.
  const proveByProbe = !!(opts.needManager && opts.managerProbe && isRemoteSpace(space));
  await withLock(space, async () => {
    // A tunneled remote space's broker is reached only through its tunnel: up before anything dials (the probe too).
    if (opts.needMesh || opts.needManager) await ensureTunnelFor(space);
    if (opts.needMesh || opts.needManager) {
      if (!proveByProbe) await ensureMeshFor(space, server);
      opts.onMeshUp?.();
    }
    // Before anything can spawn: a kit agent can't be the space's first peer without them.
    if (opts.needManager && wantsSpaceStreams(space)) await ensureSpaceStreams(space, server);
    // The hub before the manager: the connector points every agent the manager spawns at it.
    if (opts.needMesh || opts.needManager) await ensureHub(space);
    let mailboxes: MailboxScan | undefined;
    let managerError: unknown;
    if (opts.needManager) {
      let probe = opts.managerProbe;
      if (proveByProbe) {
        const answered = await probe!().catch(() => false);
        if (!answered) await ensureRemoteMesh(space, server);
        probe = async () => answered;
      }
      try {
        mailboxes = await ensureManagerUp(space, server, opts.switchRuntime, probe, opts.quietForeignManager, opts.deadline);
      } catch (e) {
        managerError = e;
      }
    }
    // Any mesh-up context keeps "you" reachable — so a fire-and-forget `paw dm` gets a reply later. Even after a
    // refused manager start: the fresh start may have stopped the old mailbox to move the personas.
    if (opts.needMesh || opts.needManager) ensureMailbox(space, mailboxes);
    if (managerError !== undefined) throw managerError;
  }, opts.deadline);
  // A `paw restart` that failed after despawning left its revive list; the manager is up now, so bring
  // those agents back (src/revive.ts). Lazy import: revive.ts reaches addressing.ts, which imports this.
  if (opts.needManager && existsSync(reviveListPath(space))) await (await import("./revive.ts")).revivePending(space);
  return { space, server };
}

/** The revive list `paw restart` writes before it despawns (src/revive.ts owns its format). */
export function reviveListPath(space: string): string {
  return join(pawDir(space), "restart-revive.json");
}

/**
 * ensure() the mesh + manager with its "is the manager up?" probe riding `ctl` — the handle the
 * command then drives the manager with. Every probe is a full service resolve (describe + contract
 * fetch + an Ajv compile of every validator), so a command that ensure()d and then opened its own
 * control resolved TWICE: `paw chat <folder>` paid it once in the probe and again for the spawn, which
 * on a loaded host is two of cotal's `! schema: compile took …` advisories. Same move `paw status`
 * makes with its ps read.
 *
 * ensure() brings up `ctl`'s OWN space — never PAW_SPACE or the default: an `ensureSpaceFor` here once
 * ensured the CURRENT space for a local `--space`, so `paw stop x#paw` under PAW_SPACE=team2027 probed
 * team2027's manager (2026-12-01 sweep). The probe is shared only when `ctl` dials paw's server for that
 * space; otherwise ensure() probes on its own rail. A probe that didn't answer drops `ctl`'s rails:
 * ensure() may then have started a fresh manager, and a rail resolved against the one before would
 * address a ghost.
 */
export async function ensureManagerOn(ctl: ManagerControl, opts: { onMeshUp?: () => void; quietForeignManager?: boolean } = {}): Promise<void> {
  let answered = false;
  const managerProbe = async () => (answered = (await ctl.ps(2000, READY_PROBE_MS)).ok);
  const shared = ctl.server === pawServer(ctl.space);
  await ensure({ needMesh: true, needManager: true, space: ctl.space, ...(shared ? { managerProbe } : {}), ...(opts.onMeshUp ? { onMeshUp: opts.onMeshUp } : {}), ...(opts.quietForeignManager ? { quietForeignManager: true } : {}) });
  if (!answered) await ctl.close();
}

/** {@link ensureManagerOn} scoped like `withManagerControl`: one resolved handle for the whole command,
 *  always closed. For the commands that used to `ensure()` and then `withManagerControl` back to back. */
export async function withEnsuredManager<T>(
  space: string,
  fn: (ctl: ManagerControl, server: string) => Promise<T>,
  opts: { quietForeignManager?: boolean } = {},
): Promise<T> {
  const server = pawServer(space);
  return withManagerControl(space, server, async (ctl) => {
    await ensureManagerOn(ctl, opts.quietForeignManager ? { quietForeignManager: true } : {});
    return fn(ctl, server);
  });
}

/** The restart's persona pass (src/persona-cwd-gate.ts), its old daemons already down. Any outcome is printed and
 *  the restart goes on: the new supervise runs the same pass, and readCwd refuses each agent left on `cwd:`. */
function migrateBeforeStart(space: string): void {
  try {
    const pass = migratePersonaCwd(pawHomeDir(), { only: space });
    reportPersonaCwd(pass, (line) => console.error(line));
    if (pass.held.length) console.error(heldMessage(pass.held));
  } catch (e) {
    console.error(`paw: the restart's \`cwd:\` → \`pawCwd:\` pass failed — ${(e as Error).message}`);
  }
  try {
    reportPersonaChannels(migratePersonaChannels(pawHomeDir(), { only: space }), (line) => console.error(line));
  } catch (e) {
    console.error(`paw: the restart's claudeArgs dev-channel pass failed — ${(e as Error).message}`);
  }
}

/**
 * A fresh manager start (a crash, then any ensure) runs the persona pass itself, before the issued-store gate
 * can refuse the start: a refused start would otherwise leave every persona on `cwd:` and readCwd refusing each.
 * The space's own mailbox from before pawCwd alone would hold the space, so when it is the only holder it is
 * stopped first (ensure() starts the current one after, even on a refused start). Any other holder (a `paw web`)
 * is left running and the pass names it.
 */
async function migrateBeforeFreshStart(space: string): Promise<void> {
  try {
    const held = holdOn(pawHomeDir(), space);
    if (held?.blockers.every((d) => d.kind === "mailbox" && d.space === space)) {
      console.error(`paw: space ${space}'s mailbox (pid ${held.blockers.map((d) => d.pid).join(", ")}) predates \`pawCwd:\` — replacing it before the manager starts`);
      await stopMailbox(space);
    }
    migrateBeforeStart(space);
  } catch (e) {
    console.error(`paw: couldn't replace space ${space}'s mailbox from before \`pawCwd:\` — ${(e as Error).message}`);
  }
}

/**
 * Force-restart the paw-owned manager under the resolved runtime — the bounce `paw restart` needs
 * that ensure()/ensureManagerUp() won't do on its own (they only restart on a runtime MISMATCH, so
 * they can't reload a same-runtime manager after e.g. a connector edit). Under the lifecycle lock:
 * ensure the mesh, stop the paw-owned manager (drop its pid + runtime markers, wait for it to stop
 * answering), start it fresh via ensureManagerUp (resolved runtime + rollback net), then re-arm the
 * mailbox beacon. Fails loud if paw doesn't OWN the running manager — paw can only restart a daemon
 * it started (`paw down` won't help either; the operator must stop a foreign manager themselves).
 */
/** How long `paw restart` waits out a mesh that drops under it (a broker restart, a flapping link). */
export const RESTART_MESH_WAIT_MS = 90_000;

/**
 * Run one step of a restart, waiting out a TRANSIENT mesh failure (a broker restart, a link that drops or
 * stalls) for up to {@link RESTART_MESH_WAIT_MS}, then a MeshUnreachableError naming the space and the step.
 * Auth, a refusal or anything unrecognised throws at once. Before this, a `paw restart --full` that met an
 * 8s broker restart right after stopping the manager died on the issued-store read's raw `timeout` and left
 * the space with no manager (chaos B5, every seed, 2026-12-05).
 */
export async function restartThroughMeshBlip<T>(space: string, server: string, what: string, fn: () => Promise<T>, waitMs = RESTART_MESH_WAIT_MS): Promise<T> {
  return retryUntil(fn, {
    deadline: Date.now() + waitMs,
    retryable: (e) => e instanceof MeshUnreachableError || classifyEndpointError(e) === "transient",
    onWait: () => console.error(`paw: the mesh of space ${space} (${server}) dropped ${what} — waiting up to ${Math.round(waitMs / 1000)}s for it to come back…`),
    expired: (e) => {
      // A paw MeshUnreachableError already carries its reason word; its message's first clause is just "paw".
      const reason = (e instanceof MeshUnreachableError ? e.reason : undefined) ?? reasonOf(e.message.replace(/^paw: /, ""));
      return new MeshUnreachableError(`paw: mesh unreachable — space ${space} (${server}) did not come back within ${Math.round(waitMs / 1000)}s ${what} (${reason})`, { reason, cause: e });
    },
  });
}

export async function restartManager(opts: { space: string; onDespawnTargets?: (rows: DespawnTarget[]) => void; seatsWhenPsRefused?: (managerPids: number[]) => string[] }): Promise<void> {
  const space = opts.space;
  const server = pawServer(space);
  assertRuntimeUsable(resolveRuntime(space)); // fail loud BEFORE stopping the manager (else a cmux-no-surface restart strands us)
  assertPluginLaunchable(`restarting ${space}'s manager`, claudeSeatPersonas([pawDir(space)])); // every claude it revives would refuse — the old manager keeps serving
  const throughBlip = <T>(what: string, fn: () => Promise<T>) => restartThroughMeshBlip(space, server, what, fn);
  await withLock(space, async () => {
    await ensureTunnelFor(space);
    await throughBlip("before stopping anything", async () => {
      await ensureMeshFor(space, server);
      if (wantsSpaceStreams(space)) await ensureSpaceStreams(space, server); // the revival below may start a kit agent first
    });
    // OWNERSHIP BY SIGNATURE: paw owns the manager iff a `cotald supervise` for this space is running
    // (only paw starts one). No running manager isn't an error — `paw restart` with nothing up should
    // just START one (ensureManagerUp below does), not fail loud. This replaces the old dead-pid-marker
    // guard that mis-reported "no paw-owned manager" whenever the tsx wrapper's pid had gone stale.
    const wasRunning = managerProcs(space).length > 0;
    if (!wasRunning) console.error(`paw: no manager running in space ${space} — starting one.`);
    // The RUNNING runtime (marker) is the one whose windows/tabs exist — capture it + the agent names
    // (for cmux) BEFORE the stop drops the marker, so we can reap the old UI. `paw restart <r>` can be
    // a SWITCH (the command layer wrote the new preference first), so `running` may differ from the
    // runtime ensureManagerUp brings up next — always reap the OLD one, not the new.
    const running = readRuntimeMarker(space);
    if (wasRunning) {
      // A new manager would die on issued stores from before bounded retention: refuse while the old one still serves.
      // With none running, the personas move first and ensureManagerUp's fresh start refuses after them.
      await throughBlip("before stopping anything", () => assertIssuedStoresRetained(space, server));
      const uiNames = running === "cmux" ? await managerAgentNames(space, server) : [];
      const targets = opts.onDespawnTargets ? { onTargets: opts.onDespawnTargets, seatsWhenPsRefused: opts.seatsWhenPsRefused ?? (() => { throw new Error("no process-table witness given"); }) } : undefined;
      await stopOwnedManager(space, targets);
      reapRuntimeUi(space, running, uiNames); // old UI gone before ensureManagerUp + revival create the new
    }
    // Refresh the beacon too — a restart renews the whole daemon set. A STALE beacon (old paw code or
    // an old @cotal-ai in its long-lived memory) can hold "you" under a mismatched id (e.g. a
    // server-minted nkey instead of the current stableHumanId), so agents reply to a "you" that
    // `paw inbox` doesn't read → replies vanish. Kill it by SIGNATURE (all beacons, stale wrapper pid
    // and all) so a fresh one registers under the current identity. Stopped HERE, with the manager:
    // once neither old daemon reads the space, its personas move from `cwd:` to `pawCwd:` before the
    // new ones start (src/persona-cwd-gate.ts).
    await stopMailbox(space);
    // A tunnel the record no longer names (rolled back to a direct server): nothing of this space uses it any more.
    await stopStaleTunnel(space);
    migrateBeforeStart(space);
    // A restart renews the hub too, so it runs the code the new manager's connector expects.
    let managerError: unknown;
    try {
      await stopHub(space);
      await throughBlip("with the old manager already stopped", async () => {
        await ensureHub(space);
        await ensureManagerUp(space, server);
      });
    } catch (e) {
      managerError = e;
    }
    // EVEN WHEN the manager failed: the beacon needs only the mesh (proved above), not the manager's
    // lease — a failed restart used to leave the OLD release's beacon running beside no manager.
    ensureMailbox(space);
    if (managerError !== undefined) throw managerError;
  });
}

/** Tear down ONLY the daemons paw started for this space (identified by paw's ownership markers).
 *  Never touches a mesh/manager paw merely adopted — those have no paw pid marker. Idempotent and
 *  serialized under the same lock as ensure(). */
export async function stop(opts: { space: string }): Promise<void> {
  const space = opts.space;
  await withLock(space, async () => {
    // Manager + mailbox first (both ride on the mesh), then the mesh under them. Manager + mailbox
    // are killed by COMMAND SIGNATURE (stopOwnedManager/stopMailbox) — the pid markers only track the
    // tsx wrapper and can't catch a re-exec'd orphan or a duplicate from churn, so a marker-only kill
    // is exactly what left a manager running after `paw down`. The MESH pid is correct (it's cotal's
    // own nats.pid, not a spawn() pid), so it stays a marker kill.
    const runtime = readRuntimeMarker(space); // before stopOwnedManager drops the marker below
    await stopOwnedManager(space);
    // The tmux runtime's per-window teardown closes agent windows but leaves the session's shell
    // window behind (`cotal-<space>`), so stopping the manager alone orphans the session. Reap it via
    // the shared helper (tmux → kill-session; cmux → no-op here with no agent names; pty → nothing).
    reapRuntimeUi(space, runtime);
    await stopMailbox(space);
    await stopHub(space);
    await (await import("./broker-tunnel.ts")).stopBrokerTunnel(space, "paw down");
    killOwned(meshPidPath(space), "mesh");
  });
}

/** SIGTERM a pid paw recorded, then drop the marker. A pid that's already gone is fine. */
function killOwned(path: string, label: string): void {
  const pid = readPid(path);
  if (pid === undefined) return;
  if (alive(pid)) {
    try {
      process.kill(pid, "SIGTERM");
      console.error(`paw: stopped ${label} (pid ${pid})`);
    } catch {
      /* raced to exit */
    }
  }
  rmSync(path, { force: true });
}

// ---- read-only views for `paw doctor` --------------------------------------------------------------
// New declarations only: the ones they mirror sit in startManagerDaemon's launch closure (the manager
// fingerprint, src/manager-fingerprint.ts), so editing those would make the next `paw restart` a full bounce.

/** The NODE_OPTIONS preload targets {@link sanitizeNodeOptions} would drop (absolute and missing). Never prints. */
export function stalePreloads(value: string | undefined): string[] {
  if (!value?.trim()) return [];
  const toks = value.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const tok = toks[i];
    const eq = tok.indexOf("=");
    const flag = eq === -1 ? tok : tok.slice(0, eq);
    if (!PRELOAD_FLAGS.includes(flag)) continue;
    const target = eq !== -1 ? tok.slice(eq + 1) : toks[++i];
    if (target !== undefined && stalePreload(target)) out.push(target);
  }
  return out;
}

/** The path {@link daemonTmpDir} returns, without creating it. */
export function durableTmpPath(): string {
  const home = process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
  const dir = join(home, "tmp");
  return Buffer.byteLength(dir) + SEAT_SOCKET_BYTES >= SUN_PATH_MAX ? join(`/tmp/paw-${userInfo().uid}`, createHash("sha256").update(home).digest("hex").slice(0, 8)) : dir;
}

/** cmux's socket-control settings, read the way {@link cmuxSocketPassword} reads the password (JSONC, `//` lines skipped). */
export function cmuxAutomation(home = process.env.HOME ?? homedir()): { file: string; exists: boolean; mode?: string; password: boolean } {
  const file = join(home, ".config", "cmux", "cmux.json");
  if (!existsSync(file)) return { file, exists: false, password: false };
  let mode: string | undefined;
  let password = false;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (/^\s*\/\//.test(raw)) continue;
    const m = raw.match(/"socketControlMode"\s*:\s*"([^"]+)"/);
    if (m && mode === undefined) mode = m[1];
    if (/"socketPassword"\s*:\s*"[^"]+"/.test(raw)) password = true;
  }
  return { file, exists: true, ...(mode !== undefined ? { mode } : {}), password };
}

/** The per-space lifecycle lock's path (ensure()'s lock). */
export function lifecycleLockPath(space: string): string {
  return lockPath(space);
}
