/**
 * WHEN paw may rewrite a space's personas from `cwd:` to `pawCwd:` (src/persona-cwd.ts): only once no
 * daemon that reads that space's personas runs code from before pawCwd. Such a daemon (a manager, a
 * mailbox, `paw web`) reads only `cwd:`, so a migrated persona is an orphan to it — revive skips the
 * agent, a handoff answers "has no folder", addressing hands the name out again — and its registration
 * paths write a fresh `cwd:` line back. So a space with one is HELD: left as it is, and paw refuses to
 * write a `pawCwd:` there (a new folder registration, a move, a relocate, a teleport), naming the daemons.
 * Reads and messages go on; readCwd refuses each legacy agent on its own.
 *
 * A daemon's code root is the path before its `bin/cotald.ts supervise` / `bin/paw.ts mailbox|web`;
 * it predates pawCwd when that root has no src/persona-cwd.ts (a release gone from disk counts too), or
 * when it started before that file appeared there — a `paw web` run from the checkout keeps the code it
 * loaded across a `git pull`. It holds only its own PAW_HOME's spaces (its `--home`, else its environment).
 * Core-free: bin/paw.ts runs this before its fast path.
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { envHome, sameHome } from "./daemon-home.ts";
import { PS_ENV } from "./ps-env.ts";
import { legacyCwdFiles, migrateSpacePersonaCwd, migrationLine, spaceDirs } from "./persona-cwd.ts";

export interface LegacyDaemon {
  pid: number;
  root: string;
  /** A manager or mailbox is replaced by `paw restart`; a `paw web` outlives it. */
  kind: "manager" | "mailbox" | "web";
  /** The `--space` it serves; undefined for a `paw web` without one, which reads every space. */
  space?: string;
  cmd: string;
}

const DAEMON_RE = /(\S+)\/bin\/(?:cotald\.ts (supervise)|paw\.m?[jt]s (mailbox|web))(?=\s|$)/;

/** When `pid` started (epoch ms), from `ps -o lstart=`; undefined once it has exited. Throws on anything else. */
export function processStart(pid: number): number | undefined {
  const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  if (r.error) throw new Error(`paw: can't read when pid ${pid} started (ps: ${r.error.message})`);
  const text = r.stdout.trim();
  if (r.status === 1 && !text) return undefined;
  const at = Date.parse(text);
  if (r.status !== 0 || Number.isNaN(at)) throw new Error(`paw: can't read when pid ${pid} started (ps exit ${r.status}: ${JSON.stringify(text || r.stderr.trim())})`);
  return at;
}

/** When `root` got src/persona-cwd.ts (its birth time; its mtime on a filesystem that keeps no birth time). */
function pawCwdSince(root: string): number | undefined {
  const f = join(root, "src", "persona-cwd.ts");
  if (!existsSync(f)) return undefined;
  const st = statSync(f);
  return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
}

/** ps's lstart has second precision; a process that started in the same second as the file is not older. */
const LSTART_SLACK_MS = 1000;

/** `ps -axww -o pid=,command=`. Throws when the process table can't be read — never a guessed "none". */
export function processListing(): string {
  const r = spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`paw: can't list processes to see which daemons still read \`cwd:\` (ps: ${r.error?.message ?? r.stderr?.trim() ?? r.status})`);
  return r.stdout;
}

/** `pid`'s command line with its environment appended (`ps -E`); undefined once it has exited. */
export function processEnvLine(pid: number): string | undefined {
  const r = spawnSync("ps", [...PS_ENV, "-o", "command=", "-p", String(pid)], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
}

/** How a process is probed: when it started, and its environment line — the real `ps`, or a fixture's. */
export interface ProcessProbe {
  startedAt: (pid: number) => number | undefined;
  envOf: (pid: number) => string | undefined;
}
export const PS_PROBE: ProcessProbe = { startedAt: processStart, envOf: processEnvLine };

/**
 * The PAW_HOME a daemon serves: its `--home` marker, else its environment's PAW_HOME (none = ~/.paw). Neither
 * `cotald supervise` nor `paw web` carries `--home`, and a throwaway test home's daemon must not hold the live
 * one, so the environment is read; when it can't be, this throws rather than guess either way. Undefined
 * once the process has exited.
 */
function daemonHome(pid: number, cmd: string, probe: ProcessProbe): string | undefined {
  const marker = /--home(?:=|\s+)(\S+)/.exec(cmd)?.[1];
  if (marker !== undefined) return marker;
  const env = probe.envOf(pid);
  if (env === undefined && probe.startedAt(pid) === undefined) return undefined;
  return envHome(cmd.trim(), env, `daemon (pid ${pid})`, "no --home");
}

/** The process as a persona-reading daemon of `pawHome` whose code predates pawCwd, else undefined (one of another home is not one). */
export function legacyCwdDaemon(pid: number, cmd: string, pawHome: string, probe: ProcessProbe = PS_PROBE): LegacyDaemon | undefined {
  const d = DAEMON_RE.exec(cmd);
  if (!d) return undefined;
  const root = d[1]!;
  const since = pawCwdSince(root);
  if (since !== undefined) {
    const started = probe.startedAt(pid);
    if (started === undefined || started + LSTART_SLACK_MS >= since) return undefined;
  }
  const home = daemonHome(pid, cmd, probe);
  if (home === undefined || !sameHome(home, pawHome)) return undefined;
  const kind = d[2] ? "manager" : (d[3] as "mailbox" | "web");
  const space = /--space(?:=|\s+)(\S+)/.exec(cmd)?.[1];
  return { pid, root, kind, ...(space ? { space } : {}), cmd };
}

/** Every such daemon in a `ps -o pid=,command=` listing. */
export function legacyCwdDaemons(listing: string, pawHome: string, probe: ProcessProbe = PS_PROBE): LegacyDaemon[] {
  return listing.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    const d = m && legacyCwdDaemon(Number(m[1]), m[2]!, pawHome, probe);
    return d ? [d] : [];
  });
}

/** The legacy daemons that read `space`: its own, and every machine-wide one. */
export const blockersOf = (space: string, daemons: LegacyDaemon[]): LegacyDaemon[] => daemons.filter((d) => d.space === undefined || d.space === space);

export interface HeldSpace {
  space: string;
  files: string[];
  blockers: LegacyDaemon[];
}

export interface PersonaCwdPass {
  migrated: string[];
  refused: string[];
  held: HeldSpace[];
}

/**
 * Migrate every space (or just `only`) whose personas still say `cwd:` and that no legacy daemon reads.
 * ps runs only when some space has a legacy file, so the common case is a directory scan.
 */
export function migratePersonaCwd(pawHome: string, opts: { only?: string; listing?: () => string; probe?: ProcessProbe } = {}): PersonaCwdPass {
  const pass: PersonaCwdPass = { migrated: [], refused: [], held: [] };
  let daemons: LegacyDaemon[] | undefined;
  for (const [space, dir] of spaceDirs(pawHome)) {
    if (opts.only !== undefined && space !== opts.only) continue;
    const files = legacyCwdFiles(dir);
    if (!files.length) continue;
    daemons ??= legacyCwdDaemons((opts.listing ?? processListing)(), pawHome, opts.probe);
    const blockers = blockersOf(space, daemons);
    if (blockers.length) {
      pass.held.push({ space, files, blockers });
      continue;
    }
    const r = migrateSpacePersonaCwd(dir);
    pass.migrated.push(...r.migrated);
    pass.refused.push(...r.refused);
  }
  return pass;
}

/** `space`'s hold now: its personas left on `cwd:` and every legacy daemon that reads them; undefined = not held. */
export function holdOn(pawHome: string, space: string, listing: () => string = processListing, probe: ProcessProbe = PS_PROBE): HeldSpace | undefined {
  const dir = spaceDirs(pawHome).get(space);
  const files = dir ? legacyCwdFiles(dir) : [];
  if (!files.length) return undefined;
  const blockers = blockersOf(space, legacyCwdDaemons(listing(), pawHome, probe));
  return blockers.length ? { space, files, blockers } : undefined;
}

/**
 * What would still hold `space` after a restart replaces its own manager and mailbox: the legacy `paw web`
 * daemons that read it, when the space has personas left to migrate. Empty = the restart can migrate.
 */
export function restartHolders(pawHome: string, space: string, listing: () => string = processListing, probe: ProcessProbe = PS_PROBE): HeldSpace | undefined {
  const held = holdOn(pawHome, space, listing, probe);
  const blockers = held?.blockers.filter((d) => d.kind === "web") ?? [];
  return held && blockers.length ? { ...held, blockers } : undefined;
}

/** A write of `pawCwd:` into a held space: the legacy daemons there would see that agent as folderless. */
export class HeldSpaceError extends Error {}

/** Refuse to register a folder (`pawCwd:`) in a held space. Reads, messages and other persona keys go on. */
export function assertNotHeld(pawHome: string, space: string): void {
  const held = holdOn(pawHome, space);
  if (held) throw new HeldSpaceError(`paw: won't register a folder in space ${space} yet\n${heldMessage([held])}`);
}

/** How to end one legacy daemon. */
export const endCommand = (d: LegacyDaemon): string =>
  d.kind === "web" ? "launchctl kickstart -k gui/$(id -u)/dev.cotal.paw-web (or restart `paw web`)" : `paw release && paw restart --full${d.space === undefined ? "" : ` --space ${d.space}`}`;

/** The refusal for held spaces: which files wait, which daemons hold them, and the command that ends each. */
export function heldMessage(held: HeldSpace[]): string {
  const lines = held.flatMap((h) => [
    `  space ${h.space}: ${h.files.length} persona(s) still say \`cwd:\`, read by ${h.blockers.length} daemon(s) from before pawCwd:`,
    ...h.blockers.map((d) => `    pid ${d.pid} (${d.root}) — ${endCommand(d)}`),
  ]);
  return [
    "paw: personas can't move from `cwd:` to `pawCwd:` while a daemon from an older paw still reads them (it would see every agent as folderless and write `cwd:` back):",
    ...lines,
    "  paw moves them itself once those daemons are gone.",
  ].join("\n");
}

/** Print a pass's outcome: what moved, and every refused file (named on every run until fixed by hand). */
export function reportPersonaCwd(pass: PersonaCwdPass, write: (line: string) => void): void {
  if (pass.migrated.length) write(migrationLine(pass.migrated));
  for (const r of pass.refused) write(`${r} (paw refuses this agent alone until then)`);
}
