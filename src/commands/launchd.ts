/**
 * `paw launchd` — bring the fleet (and `paw web`) up at LOGIN, without a human typing a paw command.
 *
 *   paw launchd install <name>… [--no-web] [--web-port N] [--space s]
 *   paw launchd uninstall [--space s]
 *   paw launchd [status] [--space s]
 *
 * WHY: paw's daemons are lazy — mesh, manager, mailbox and web come up on the first paw command that
 * `ensure()`s them, and after a reboot NOTHING runs until the operator types one. The 2026-08-21
 * reboot left the fleet down for hours for exactly that reason. The Telegram bridge already had a
 * launchd job (`dev.cotal.telegram`); paw itself didn't.
 *
 * TWO jobs, deliberately shaped differently:
 *  - `dev.cotal.paw` runs `paw start <names…>` ONCE at login (RunAtLoad, NO KeepAlive). `paw start`
 *    is a one-shot that exits after the fleet is up; the daemons it ensures are DETACHED and outlive
 *    it. KeepAlive on a one-shot would make launchd re-run it every ThrottleInterval forever — and a
 *    periodic `paw start` would also re-wake any agent the operator had deliberately `paw stop`ped.
 *  - `dev.cotal.paw-web` runs `paw web --no-open` with KeepAlive: a long-lived server is what
 *    KeepAlive is FOR (it dies → launchd restarts it).
 *
 * The agent LIST is explicit, baked into the plist: `paw start` with no names starts EVERY registered
 * agent (28 on this machine), which is the thundering herd that took the box down. With no names
 * given, install captures the agents LIVE right now — "make what's running come back at login" — and
 * fails loud if nothing is live, rather than guessing. The spawn-pacing gate (src/pacing.ts) still
 * staggers the boot.
 *
 * EVERY SPACE (2026-11-08): the job runs `paw start --boot <names…> --space <s>` — the baked names in <s>,
 * plus, in every space (team2027, a remote mesh, included), the agents this machine's manager ran before the
 * reboot, from the keeper-written `spaces/<space>/live.json` (src/boot-live.ts, src/reboot.ts). Other spaces
 * are NOT baked into the plist: their list changes with every hire, stop and sleep, and a baked one would be
 * stale by the next reboot. A space with no record starts nothing. An older plist (no `--boot`) keeps
 * starting only its own space until `paw launchd install` is re-run — `status` says so.
 *
 * Runs the CLI the way an interactive `paw` does — through paw's launcher (`$PAW_HOME/bin/paw-launcher`,
 * rendered from scripts/paw-launcher.sh), on node: the CHECKOUT's bin/paw.mjs while its node_modules matches
 * the lockfile, else the current release's with one note (2026-12-01). The daemons it ensures resolve
 * through the pinned release, as always. PATH is written into the plist from
 * `toolDirs()` because launchd starts jobs with a minimal environment — the same class of failure
 * `nodeBin`/`withToolPath` exist for.
 *
 * LOCAL — it writes plists and talks to launchctl; out of bin/paw.ts's NEEDS_* gating.
 */
import { registry, type Command } from "@cotal-ai/core";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { psRowAlive, type PsRow } from "../addressing.ts";
import { withManagerControl } from "../control.ts";
import { JOB_LAUNCHER, LAUNCHER_TEMPLATE, jobEntry, renderLauncher } from "../launcher.ts";
import { nodeBin, resolveSpace, toolDirs } from "../lifecycle.ts";
import { REPO_ROOT, assertRunsFromCheckout } from "../release.ts";
import { pawServer } from "../server.ts";
import { FLEET_LABEL, fleetJobBoots, GLOBAL_INTERVAL_S, GLOBAL_LABEL, jobState, launchctl, launchdDomain, plistPath, readJobPlist, renameInFleetArgs, WEB_LABEL } from "../launchd-plist.ts";

// The read-only side lives in a leaf (src/launchd-plist.ts) so `paw doctor` reads the jobs without registering this verb.
export { FLEET_LABEL, fleetJobBoots, GLOBAL_INTERVAL_S, GLOBAL_LABEL, jobState, plistPath, readJobPlist, renameInFleetArgs, WEB_LABEL };


export interface LaunchdArgs {
  action: "install" | "uninstall" | "status";
  names: string[];
  web: boolean;
  global: boolean;
  webPort?: number;
  space?: string;
}

export function parseLaunchdArgs(argv: string[]): LaunchdArgs {
  const out: LaunchdArgs = { action: "status", names: [], web: true, global: true };
  let actionSet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--space") out.space = argv[++i];
    else if (a === "--no-web") out.web = false;
    else if (a === "--no-global") out.global = false;
    else if (a === "--web-port") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n <= 0 || n > 65535) throw new Error(`paw: --web-port needs a port number, got "${argv[i]}"`);
      out.webPort = n;
    } else if (a.startsWith("-")) throw new Error(`paw: unknown flag "${a}" — launchd install|uninstall|status [<name>…] [--no-web] [--web-port N] [--space <s>]`);
    else if (!actionSet && (a === "install" || a === "uninstall" || a === "status")) {
      out.action = a;
      actionSet = true;
    } else if (actionSet && out.action === "install") out.names.push(a);
    else throw new Error(`paw: unexpected "${a}" — launchd install|uninstall|status [<name>…]`);
  }
  return out;
}

/** Each job's launcher name — what Login Items / Background Items shows for it. */
export const FLEET_BIN = "paw-fleet";
export const WEB_BIN = "paw-web";
export const GLOBAL_BIN = "paw-global";

export interface JobSpec {
  label: string;
  args: string[];
  keepAlive: boolean;
  /** Re-run every N seconds (launchd StartInterval). For a one-shot reconcile, not a daemon. */
  startInterval?: number;
  log: string;
  cwd: string;
  env: Record<string, string>;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The plist body for a job. Pure — asserted byte-for-byte in check:commands. */
export function renderPlist(job: JobSpec): string {
  const env = Object.entries(job.env)
    .map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(job.label)}</string>
  <key>ProgramArguments</key>
  <array>
${job.args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(job.cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <${job.keepAlive ? "true" : "false"}/>${job.startInterval ? `\n  <key>StartInterval</key>\n  <integer>${job.startInterval}</integer>` : ""}
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xml(job.log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(job.log)}</string>
</dict>
</plist>
`;
}

/** A node path that SURVIVES upgrades. A plist bakes ONE absolute path for the life of the job, and every
 *  real node binary lives in a VERSIONED directory — brew's Cellar (a `brew upgrade node` deleted it and
 *  took paw-web/fleet/global down at once, 2026-08-31) and nvm's `versions/node/vX` alike. On this box
 *  node comes from nvm, never brew (operator rule), and nvm has no fixed symlink — so the stable thing
 *  paw can bake is a SHIM it owns (`$PAW_HOME/bin/<name>`) that sources nvm.sh and asks `nvm which default`
 *  at launch: nvm itself picks the node every time the job starts, so an `nvm install`/`alias default`
 *  later needs no reinstall. Without nvm the shim carries nodeBin() (resolved once, baked).
 *  One shim PER JOB, named after it: macOS lists a launchd agent in Login Items / Background Items under
 *  its executable's basename, so a shared `node` shim made every paw job read "node" (2026-10-19).
 *  The shim hands that node to paw's launcher (its first argument, {@link writeJobLauncher}) as
 *  PAW_LAUNCHER_NODE instead of exec'ing node on the checkout itself (2026-12-01), so a job gets the same
 *  tree check as an interactive `paw`; every exec keeps the job's pid. */
export function stableNodeBin(name: string): string {
  const nvmDir = process.env.NVM_DIR ?? join(homedir(), ".nvm");
  const dir = join(pawHome(), "bin");
  mkdirSync(dir, { recursive: true });
  const shim = join(dir, name);
  writeFileSync(shim, existsSync(join(nvmDir, "nvm.sh")) ? nvmShim(nvmDir) : fixedShim(nodeBin()), { mode: 0o755 });
  chmodSync(shim, 0o755);
  return shim;
}
/** The shim body: nvm's own resolution, no re-implementation. `--no-use` skips the slow auto-use on
 *  source; `nvm which default` prints the absolute binary. */
export function nvmShim(nvmDir: string): string {
  return `#!/bin/sh
# paw-owned job shim: nvm's DEFAULT node at launch time, handed to paw's launcher ("$1") (written by \`paw launchd install\`).
export NVM_DIR=${JSON.stringify(nvmDir)}
. "$NVM_DIR/nvm.sh" --no-use || { echo "paw node shim: can't source $NVM_DIR/nvm.sh" >&2; exit 78; }
PAW_LAUNCHER_NODE="$(nvm which default 2>/dev/null)"
[ -x "$PAW_LAUNCHER_NODE" ] || { echo "paw node shim: nvm has no usable default node (nvm alias default <v>)" >&2; exit 78; }
export PAW_LAUNCHER_NODE
exec /bin/sh "$@"
`;
}
/** No nvm: the node resolved at install time, behind a named shim all the same. */
export function fixedShim(node: string): string {
  return `#!/bin/sh
# paw-owned job shim (written by \`paw launchd install\`; no nvm, so the node resolved at install), handed to paw's launcher ("$1").
export PAW_LAUNCHER_NODE=${JSON.stringify(node)}
exec /bin/sh "$@"
`;
}
function pawHome(): string {
  return process.env.PAW_HOME ?? join(homedir(), ".paw");
}

/**
 * Render the checkout's launcher template (scripts/paw-launcher.sh) with `repo` baked in, to
 * `$PAW_HOME/bin/paw-launcher`, atomically. Every job runs it: the checkout while its node_modules is the
 * one pnpm-lock.yaml names, else the current release with one note in the job's log, else a loud exit —
 * a job that ran `node <checkout>/bin/paw.ts` raw died every 60s with ERR_MODULE_NOT_FOUND when
 * node_modules vanished, and ran a drifted tree silently (2026-12-01). A rendered copy, not the template in
 * place: it survives a branch switch to a commit without the template, and doctor can tell when it's stale.
 */
export function writeJobLauncher(repo = REPO_ROOT, home = pawHome()): string {
  const template = join(repo, LAUNCHER_TEMPLATE);
  if (!existsSync(template)) throw new Error(`paw: ${template} is missing — \`paw launchd install\` needs a checkout that has the launcher template`);
  const dir = join(home, "bin");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, JOB_LAUNCHER);
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, renderLauncher(readFileSync(template, "utf8"), repo), { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, path);
  return path;
}

/** The CLI invocation every job shares: the job's named node shim + paw's launcher (which judges the
 *  checkout's tree and runs node over the checkout's or the release's bin/paw.mjs — no tsx). */
function pawCli(name: string): string[] {
  assertRunsFromCheckout("`paw launchd install`");
  return [stableNodeBin(name), writeJobLauncher()];
}

export function jobEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: toolDirs().join(":"), HOME: homedir() };
  // The state root + a pinned release are the two things a login shell might carry that the job must
  // agree with; forward them only when the operator actually set them.
  // PAW_SERVER (a broker of the operator's own) likewise. NOT PAW_COTAL_HUB: it is a one-command
  // override, and baked into a job (the 60s keeper especially) it would re-assert the hub forever and
  // make `paw hub off` impossible. The durable hub choice is the space's `paw hub on|off` file.
  // A private CA (NODE_EXTRA_CA_CERTS / SSL_CERT_FILE) too: without it every job's broker dial — the keeper's link
  // probes, its ensure() of a manager — rejects a broker the operator's shell trusts.
  for (const k of ["PAW_HOME", "PAW_RELEASE", "PAW_RUNTIME", "PAW_SERVER", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) if (process.env[k]) env[k] = process.env[k] as string;
  return env;
}

export function fleetJob(space: string, names: string[], opts: { cli?: string[]; env?: Record<string, string>; log: string; cwd: string }): JobSpec {
  return {
    label: FLEET_LABEL,
    args: [...(opts.cli ?? pawCli(FLEET_BIN)), "start", "--boot", ...names, "--space", space],
    keepAlive: false,
    log: opts.log,
    cwd: opts.cwd,
    env: opts.env ?? jobEnv(),
  };
}

export function webJob(space: string, port: number | undefined, opts: { cli?: string[]; env?: Record<string, string>; log: string; cwd: string }): JobSpec {
  return {
    label: WEB_LABEL,
    args: [...(opts.cli ?? pawCli(WEB_BIN)), "web", "--no-open", ...(port ? ["--port", String(port)] : []), "--space", space],
    keepAlive: true,
    log: opts.log,
    cwd: opts.cwd,
    env: opts.env ?? jobEnv(),
  };
}

export function globalJob(space: string, opts: { cli?: string[]; env?: Record<string, string>; log: string; cwd: string }): JobSpec {
  return {
    label: GLOBAL_LABEL,
    args: [...(opts.cli ?? pawCli(GLOBAL_BIN)), "global", "--space", space],
    keepAlive: false,
    startInterval: GLOBAL_INTERVAL_S,
    log: opts.log,
    cwd: opts.cwd,
    env: opts.env ?? jobEnv(),
  };
}

/** The fleet plist's path when its login `paw start` names `name` in `space` (read-only), else undefined. */
export function fleetJobStarts(space: string, name: string): string | undefined {
  const job = readJobPlist(FLEET_LABEL);
  return job && renameInFleetArgs(job.plist.ProgramArguments, space, name, name) ? job.path : undefined;
}

/**
 * Keep the login fleet job pointing at an agent through `paw rename`: the job bakes agent NAMES, so a
 * renamed agent silently dropped out of the next login's `paw start` (vibeos-landing → vibeos-ceo,
 * 2026-10-03). Rewrites the plist ON DISK only — re-bootstrapping would RunAtLoad and wake every agent in
 * the list, sleepers included — so launchd picks it up at the next login. Returns the plist path it
 * rewrote, or undefined when there is no fleet job or it doesn't start `from`.
 */
export function renameInFleetJob(space: string, from: string, to: string): string | undefined {
  const job = readJobPlist(FLEET_LABEL);
  if (!job) return undefined;
  const { path, plist } = job;
  const args = renameInFleetArgs(plist.ProgramArguments, space, from, to);
  if (!args) return undefined;
  const tmp = `${path}.paw-rename.json`;
  writeFileSync(tmp, JSON.stringify({ ...plist, ProgramArguments: args }));
  try {
    execFileSync("plutil", ["-convert", "xml1", "-o", path, tmp]);
  } finally {
    unlinkSync(tmp);
  }
  return path;
}

function logPath(space: string, name: string): string {
  const dir = join(process.env.PAW_HOME?.trim() || join(homedir(), ".paw"), "spaces", space);
  mkdirSync(dir, { recursive: true });
  return join(dir, `${name}.log`);
}

/** Write + (re)load one job. bootout first so a re-install replaces the running definition.
 *  The bootstrap RETRIES once: launchd answers `Bootstrap failed: 5: Input/output error` when the
 *  bootout it just did hasn't finished tearing the old instance down (seen live 2026-09-01 on the
 *  KeepAlive web job — the same plist bootstrapped fine by hand two seconds later). Returns the
 *  failure instead of throwing so `install` can finish writing EVERY plist before it reports: the
 *  first version threw here, and one job's race left the jobs after it on their STALE definition
 *  (global still pointed at the deleted brew node while the command said it had installed it). */
function loadJob(job: JobSpec): string | undefined {
  const path = plistPath(job.label);
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  launchctl(["bootout", `${launchdDomain()}/${job.label}`]); // absent is fine
  writeFileSync(path, renderPlist(job));
  let r = launchctl(["bootstrap", launchdDomain(), path]);
  if (!r.ok && /Input\/output error/.test(r.out)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); // let the bootout settle (sync command path)
    r = launchctl(["bootstrap", launchdDomain(), path]);
  }
  // launchd sometimes answers EIO for a bootstrap that nevertheless took (the job is listed, with a
  // pid, seconds later — seen live 2026-09-01). The truth is whether the label is loaded, so ask.
  if (!r.ok && launchctl(["print", `${launchdDomain()}/${job.label}`]).ok) return undefined;
  return r.ok ? undefined : `paw: launchctl bootstrap ${job.label} failed: ${r.out}`;
}

function unloadJob(label: string): boolean {
  const path = plistPath(label);
  launchctl(["bootout", `${launchdDomain()}/${label}`]);
  if (!existsSync(path)) return false;
  unlinkSync(path);
  return true;
}

/** Who's live right now — the default install list. Empty when the manager's down. */
async function liveNames(space: string): Promise<string[]> {
  try {
    return await withManagerControl(space, pawServer(space), async (ctl) => {
      const ps = await ctl.ps();
      return ps.ok ? ((ps.data as PsRow[]) ?? []).filter(psRowAlive).map((r) => r.name) : [];
    });
  } catch {
    return [];
  }
}

async function run(argv: string[]): Promise<void> {
  const a = parseLaunchdArgs(argv);
  const space = a.space ?? resolveSpace();

  if (a.action === "status") {
    console.log(`${FLEET_LABEL}      ${jobState(FLEET_LABEL)}`);
    console.log(`${WEB_LABEL}  ${jobState(WEB_LABEL)}`);
    console.log(`${GLOBAL_LABEL}  ${jobState(GLOBAL_LABEL)}  (every ${GLOBAL_INTERVAL_S}s: \`paw global\`)`);
    console.log(`  plists: ${plistPath(FLEET_LABEL)} · ${plistPath(WEB_LABEL)} · ${plistPath(GLOBAL_LABEL)}`);
    const job = readJobPlist(FLEET_LABEL);
    if (job && !fleetJobBoots(job.plist.ProgramArguments))
      console.log(`  ⚠ the fleet job predates \`paw start --boot\`: after a reboot it brings back only its own space — re-run \`paw launchd install\` so every space this machine hosts comes back`);
    const raw = [FLEET_LABEL, WEB_LABEL, GLOBAL_LABEL].filter((l) => {
      const j = l === FLEET_LABEL ? job : readJobPlist(l);
      return j && jobEntry(j.plist.ProgramArguments)?.kind === "raw";
    });
    if (raw.length)
      console.log(`  ⚠ ${raw.join(", ")} run${raw.length === 1 ? "s" : ""} the checkout's bin/paw.ts straight (installed before 2026-12-01): no tree check, no release fallback — re-run \`paw launchd install\``);
    return;
  }

  if (a.action === "uninstall") {
    const f = unloadJob(FLEET_LABEL);
    const w = unloadJob(WEB_LABEL);
    const g = unloadJob(GLOBAL_LABEL);
    console.log(`✓ paw launchd — removed ${[f && FLEET_LABEL, w && WEB_LABEL, g && GLOBAL_LABEL].filter(Boolean).join(", ") || "nothing (not installed)"}`);
    return;
  }

  let names = a.names;
  if (!names.length) {
    names = await liveNames(space);
    if (!names.length) {
      throw new Error(
        "paw: nothing is live to capture and no agents were named — `paw launchd install <name>…`\n" +
          "  (not the whole registry: starting every registered agent at login is the herd that took the machine down)",
      );
    }
    console.log(`  capturing the live fleet: ${names.join(", ")}`);
  }

  const cwd = homedir();
  // Every plist is WRITTEN and every bootstrap ATTEMPTED before any failure is reported: a job that
  // won't load must not leave the jobs after it on their stale definition (2026-09-01: the web job's
  // bootstrap race aborted the install and global kept pointing at a node that no longer existed).
  const failures: string[] = [];
  const load = (job: JobSpec, okLine: string): void => {
    const err = loadJob(job);
    if (err) { failures.push(err); console.log(`✗ ${job.label}: not loaded — ${err}`); } else console.log(okLine);
  };
  load(
    fleetJob(space, names, { log: logPath(space, "launchd"), cwd }),
    `✓ ${FLEET_LABEL}: \`paw start --boot ${names.join(" ")}\` at login (running now) — plus, in every space, what this machine ran before the reboot (spaces/<s>/live.json)`,
  );
  if (a.web) {
    load(webJob(space, a.webPort, { log: logPath(space, "launchd-web"), cwd }), `✓ ${WEB_LABEL}: \`paw web --no-open${a.webPort ? ` --port ${a.webPort}` : ""}\` kept alive`);
  } else {
    unloadJob(WEB_LABEL);
  }
  if (a.global) {
    load(globalJob(space, { log: logPath(space, "launchd-global"), cwd }), `✓ ${GLOBAL_LABEL}: \`paw global\` every ${GLOBAL_INTERVAL_S}s — global can't stay down`);
  } else {
    unloadJob(GLOBAL_LABEL);
  }
  console.log(`  logs: ${logPath(space, "launchd")}${a.web ? ` · ${logPath(space, "launchd-web")}` : ""}`);
  console.log("  `paw launchd status` to check · `paw launchd uninstall` to remove");
  if (failures.length) {
    throw new Error(`${failures.length} launchd job(s) did not load (plists are written; re-run \`paw launchd install\` or \`launchctl bootstrap gui/$UID ~/Library/LaunchAgents/<label>.plist\`):\n  ${failures.join("\n  ")}`);
  }
}

const launchdCommand: Command = {
  kind: "command",
  name: "launchd",
  group: "Lifecycle",
  summary: "start the fleet (and paw web) at login via launchd — install <name>… | uninstall | status",
  usage: "launchd install <name>… [--no-web] [--web-port N] [--no-global] · launchd uninstall · launchd status   [--space <s>]",
  run: (a) => run([...a.raw]),
};

registry.register(launchdCommand);
