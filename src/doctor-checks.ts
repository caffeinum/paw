/**
 * `paw doctor`'s checks: one exported function per check id, each a fact about THIS machine's paw state,
 * read from one process snapshot ({@link DoctorCtx}) and the files under $PAW_HOME. Every external input
 * (ps, launchctl, plutil, statfs, git, tmux, container, the network probes, the one write each fix makes)
 * goes through the ctx, so check:doctor drives every check from fixtures.
 *
 * Safety classes (docs/notes/cli.md#paw-doctor): a row's `fix` (class A) touches no live agent and loses
 * no data — a stale lock, a registry record nothing runs, a gone home's mailbox, a missing mailbox, a torn
 * release snapshot, the tmp dir, the signer's mode, a dead chat's inboxes. Everything else is a `command`
 * (class B) doctor prints and never runs.
 *
 * Never imported by the manager (bin/cotald.ts): nothing here is in the manager fingerprint.
 */
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { meshesDir, readMeshRegistry, removeMesh, type MeshEntry } from "@cotal-ai/workspace";
import type { ConnectTrace } from "./connect-diag.ts";
import { connectVerdict, diagnoseConnect, serverHostPort } from "./connect-diag.ts";
import { STALE_KINDS, inspectLock, removeStaleLock, type CmdOf, type LockInspection } from "./doctor-locks.ts";
import { FLEET_LABEL, GLOBAL_LABEL, WEB_LABEL, fleetJobBoots, jobState, launchctl, launchdDomain, plistPath, readJobPlist, type Launchctl } from "./launchd-plist.ts";
import {
  LIFECYCLE_LOCK_OPTS,
  classifyManagerFailure,
  cmuxAutomation,
  defaultTmuxEnv,
  durableTmpPath,
  ensureMailbox,
  mailboxOwnerHome,
  managerLogPath,
  managerOwnerHome as ownerHomeOfManager,
  nodeBin,
  readRuntimePreference,
  runtimeOfCommands,
  sameHome,
  stalePreloads,
  stripsTypesNatively,
  withoutBenignWarnings,
} from "./lifecycle.ts";
import { pidAlive } from "./lock.ts";
import { HANG_STALE_MS, readHangState, spanText } from "./hang-state.ts";
import { classify, localNameFor, localSpaces, readPersonaFact } from "./namespace.ts";
import { spacesInArgv } from "./prune.ts";
import { PS_ENV } from "./ps-env.ts";
import { LAUNCHER_TEMPLATE, bakedRepo, jobEntry, renderLauncher, treeProblem } from "./launcher.ts";
import { REPO_ROOT, currentRelease, daemonRoot, listReleases, releaseOfCode, releasePath, releasesDir, releasesInUse } from "./release.ts";
import { readRemoteMesh, type RemoteMesh } from "./remote-mesh.ts";
import { gatewayStatePath, probeTunnel, recentRestarts, tunnelConfPath, tunnelLogPath, tunnelSpec } from "./broker-tunnel.ts";
import { judgeLink, linkProbePath, readLinkStore } from "./broker-link.ts";
import { containerBin, claudeTokenFile } from "./sandbox.ts";
import { localServer } from "./server.ts";
import { personaTranscriptRoots, readResumeId, readSandbox, transcriptPath, unlessRefused } from "./session.ts";
import { checkSignerRoot } from "./signer-root.ts";
import { listSleeping, scanRecords } from "./sleep-state.ts";
import { DEFAULT_SPACE } from "./space.ts";
import { ORIGIN, readTeleported } from "./teleport-plan.ts";
import { legacyCwdFiles, migratePersonaCwdText, spaceDirs, spacePersonaFiles } from "./persona-cwd.ts";
import { channelFindings, channelRefusal } from "./persona-channels.ts";
import { blockersOf, endCommand, legacyCwdDaemon } from "./persona-cwd-gate.ts";
import { reasonOf, reasonWord, secsText } from "./ux.ts";
import { localHost, machineLabel } from "./host-stamp.ts";
import { claudeUserSettingsPath } from "./bypass-consent.ts";
import { claudeDirs } from "./claude-dirs.ts";
import { PIN_COMMAND, channelAdmission, channelPolicyProblem, claudeSeatPersonas, cotalPluginProblems } from "./cotal-plugin.ts";
import { outsideGuiSession } from "./gui-session.ts";
import { apiserverPlistPath, diagnoseInstallRoot, installRootOf, readApiserverInstallRoot, systemStartCommand } from "../bin/paw-container-root.mjs";
import type { PresenceHealth } from "./presence-health.ts";
import type { IssuedStore } from "./issued-stores.ts";
import type { BrokerAuth, BrokerLeases } from "./broker-creds.ts";
import type { ProblemsReport } from "./problems.ts";

// ---- the row model ---------------------------------------------------------------------------------

export type Status = "ok" | "warn" | "fail";

export interface Row {
  /** Stable id, e.g. "locks", "manager", "launchd.fleet". */
  id: string;
  /** Absent = a machine row. */
  space?: string;
  status: Status;
  /** ONE line: the fact. */
  fact: string;
  /** What --verbose / --json list. */
  items?: string[];
  /** Class A: what `--fix` does, and the doing (re-validates its precondition first; returns what it did). */
  fix?: { action: string; run: () => Promise<string> };
  /** Class B: the exact command for the operator, never run by doctor. */
  command?: string;
  /** A class-A repair `--fix` will not run here, and why. */
  skipped?: string;
}

/** What a bounce command always says. */
export const bounces = (space: string): string => `(bounces every agent in ${space} — your go)`;
const fullRestart = (space: string): string => `paw restart --full --space ${space}  ${bounces(space)}`;

// ---- the context -----------------------------------------------------------------------------------

export interface Proc {
  pid: number;
  ppid: number;
  cmd: string;
}

/** Every system call a check makes, injectable. */
export interface DoctorSh {
  /** `ps -axww -o pid=,ppid=,command=` — the ONE process snapshot. */
  ps(): string;
  /** One process's command line, or undefined when it's gone. */
  psCmd(pid: number): string | undefined;
  /** One process's command line with its environment appended (`ps -E`), or undefined. */
  psEnv(pid: number): string | undefined;
  /** One process's executable (`ps -o comm=`), or undefined when it's gone. */
  psComm(pid: number): string | undefined;
  launchctl: Launchctl;
  plutil(path: string): string;
  statfs(path: string): { bavail: number; bsize: number; blocks: number };
  nodeVersion(bin: string): string;
  git(args: string[]): { ok: boolean; out: string };
  tmuxHasSession(session: string): boolean;
  containerStatus(bin: string, capMs: number): Promise<{ timedOut: boolean; ok: boolean; out: string }>;
  /** True over ssh (a macOS Background session). */
  outsideGui(): boolean;
}

/** The network probes — only in the network phase, never under --offline. */
export interface DoctorNet {
  diagnose(server: string, stepMs: number): Promise<ConnectTrace>;
  /** The manager's ps: the agents it lists. Throws on any refusal. */
  managerPs(space: string, server: string): Promise<string[]>;
  presence(space: string, server: string, ms: number): Promise<PresenceHealth>;
  /** Both issued-authority streams' retention (src/issued-stores.ts). Throws on any read failure. */
  issuedStores(space: string, server: string): Promise<IssuedStore[]>;
  /** A remote broker's renewal + delivery lease rows (src/broker-creds.ts). Throws on any read failure. */
  brokerLeases(space: string, server: string): Promise<BrokerLeases>;
  /** The broker box's own `cotal doctor auth --json`, over `fly ssh`. Throws on any read failure. */
  brokerAuth(flyApp: string, space: string): Promise<BrokerAuth>;
  sweep(space: string): Promise<{ retired: string[]; skipped: string[] }>;
  /** The problems view's read of one space (src/problems.ts collectProblems) — the `agents` row. */
  problems(space: string): Promise<ProblemsReport>;
}

export interface DoctorCtx {
  pawHome: string;
  home: string;
  cotalHome: string;
  env: NodeJS.ProcessEnv;
  now: number;
  platform: NodeJS.Platform;
  uid: number;
  host: string;
  offline: boolean;
  /** The spaces this run checks (scope), in display order. */
  spaces: string[];
  sh: DoctorSh;
  net: DoctorNet;
  nodeBin: () => string;
  ensureMailbox: (space: string) => void;
  kill: (pid: number, sig: NodeJS.Signals) => void;
  removeMesh: (space: string) => void;
  readMeshRegistry: () => { entries: MeshEntry[]; unusable: Array<Error & { file?: string }> };
  /** PAW_HOME is unset or ~/.paw — machine-wide repairs (another home's mailbox) may run. */
  defaultHome: boolean;
  /** COTAL_HOME is set — the registry doctor reads is a chosen one. */
  cotalHomeSet: boolean;
  /** How long a capped network probe may take. */
  capMs: number;
  /** Lazily parsed snapshot; a ps failure throws from here, so only the checks that need it fail. */
  procs(): Proc[];
  /** The snapshot's raw text (what releasesInUse/spacesInArgv read). */
  listing(): string;
  /** Manager answers already probed this run (one per space), shared by `manager` and `agents.folder`. */
  managerAnswer: Map<string, Promise<ManagerAnswer>>;
  /** Broker probes, shared by `broker` and `presence`. */
  brokerAnswer: Map<string, Promise<BrokerAnswer>>;
}

export type ManagerAnswer = { ok: true; agents: string[] } | { ok: false; why: string };
export type BrokerAnswer = { ok: true; trace: ConnectTrace } | { ok: false; trace?: ConnectTrace; capped: boolean };

/** Parse `ps -axww -o pid=,ppid=,command=`. A line in another shape is thrown, never skipped. */
export function parseListing(text: string): Proc[] {
  const out: Proc[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) throw new Error(`unexpected ps line: ${JSON.stringify(line.slice(0, 120))}`);
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]!.trim() });
  }
  return out;
}

/** A promise raced against `ms`; the loser is abandoned (process.exit ends it). */
export async function capped<T>(p: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<{ done: false }>((r) => {
    timer = setTimeout(() => r({ done: false }), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([p.then((value) => ({ done: true as const, value })), cap]);
  } finally {
    clearTimeout(timer);
  }
}

const capWord = (ms: number): string => `${ms % 1000 === 0 ? ms / 1000 : (ms / 1000).toFixed(1)}s`;

/** The real system: one ps, real launchctl/plutil/git/tmux/container, real network probes. */
export function realSh(): DoctorSh {
  return {
    ps() {
      const r = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      if (r.error || r.status !== 0) throw new Error(`can't list processes (ps: ${r.error?.message ?? r.stderr?.trim() ?? r.status})`);
      return r.stdout;
    },
    psCmd(pid) {
      const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
      return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
    },
    psEnv(pid) {
      const r = spawnSync("ps", [...PS_ENV, "-o", "command=", "-p", String(pid)], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
    },
    psComm(pid) {
      const r = spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" });
      return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
    },
    launchctl,
    plutil: (path) => execFileSync("plutil", ["-convert", "json", "-o", "-", path], { encoding: "utf8" }),
    statfs: (path) => {
      const s = statfsSync(path);
      return { bavail: Number(s.bavail), bsize: Number(s.bsize), blocks: Number(s.blocks) };
    },
    nodeVersion: (bin) => (bin === process.execPath && !process.versions.bun ? process.version : execFileSync(bin, ["-v"], { encoding: "utf8", timeout: 10_000 }).trim()),
    git(args) {
      const r = spawnSync("git", args, { encoding: "utf8" });
      if (r.error) throw new Error(`git: ${r.error.message}`);
      return { ok: r.status === 0, out: r.status === 0 ? r.stdout : (r.stderr || r.stdout).trim() };
    },
    tmuxHasSession(session) {
      const r = spawnSync("tmux", ["has-session", "-t", session], { env: defaultTmuxEnv(process.env), stdio: "ignore" });
      if (r.error) throw new Error(`tmux: ${r.error.message}`);
      return r.status === 0;
    },
    containerStatus(bin, capMs) {
      return new Promise((resolve) => {
        const child = spawn(bin, ["system", "status"], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (out += d));
        const t = setTimeout(() => {
          child.kill("SIGKILL");
          resolve({ timedOut: true, ok: false, out });
        }, capMs);
        child.on("error", (e) => (clearTimeout(t), resolve({ timedOut: false, ok: false, out: e.message })));
        child.on("close", (code) => (clearTimeout(t), resolve({ timedOut: false, ok: code === 0, out })));
      });
    },
    outsideGui: outsideGuiSession,
  };
}

export function realNet(): DoctorNet {
  return {
    diagnose: (server, stepMs) => diagnoseConnect(server, { stepMs }),
    async managerPs(space, server) {
      const { withManagerControl } = await import("./control.ts");
      return withManagerControl(
        space,
        server,
        async (ctl) => {
          const r = await ctl.ps(2000, 2000);
          if (!r.ok) throw new Error(r.error ?? "no reply");
          return ((r.data as Array<{ name: string }>) ?? []).map((row) => row.name);
        },
        { resolveMs: 2000, only: ["ps"] },
      );
    },
    async presence(space, server, ms) {
      const { probePresenceWrites } = await import("./presence-health.ts");
      return probePresenceWrites(space, server, undefined, ms);
    },
    async issuedStores(space, server) {
      const { readIssuedStores } = await import("./issued-stores.ts");
      return readIssuedStores(space, server);
    },
    async brokerLeases(space, server) {
      const { readBrokerLeases } = await import("./broker-creds.ts");
      return readBrokerLeases(space, server);
    },
    async brokerAuth(flyApp, space) {
      const { readFlyDoctorAuth } = await import("./broker-creds.ts");
      return readFlyDoctorAuth(flyApp, space);
    },
    async sweep(space) {
      const { sweepOrphanInboxes } = await import("./human-inbox.ts");
      return sweepOrphanInboxes(space);
    },
    async problems(space) {
      const { collectProblems } = await import("./problems.ts");
      return collectProblems([space]);
    },
  };
}

const SELF = /\bpaw(?:\.ts|\.mjs)? doctor(?: |$)/;

/** One process snapshot, the env, the paths. Nothing here writes. */
export function gatherCtx(opts: { offline: boolean; spaces: string[]; sh?: DoctorSh; net?: DoctorNet; capMs?: number } & Partial<DoctorCtx>): DoctorCtx {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const pawHome = opts.pawHome ?? (env.PAW_HOME?.trim() || join(home, ".paw"));
  const sh = opts.sh ?? realSh();
  let snapshot: { procs: Proc[]; text: string } | { error: Error } | undefined;
  const snap = (): { procs: Proc[]; text: string } => {
    if (!snapshot) {
      try {
        // Doctor's own process (and a launcher in front of it) names `--space <s>` too: never evidence.
        const procs = parseListing(sh.ps()).filter((p) => p.pid !== process.pid && !SELF.test(p.cmd));
        snapshot = { procs, text: procs.map((p) => `${p.pid} ${p.ppid} ${p.cmd}`).join("\n") };
      } catch (e) {
        snapshot = { error: e as Error };
      }
    }
    if ("error" in snapshot) throw snapshot.error;
    return snapshot;
  };
  return {
    pawHome,
    home,
    cotalHome: opts.cotalHome ?? (env.COTAL_HOME?.trim() || join(home, ".cotal")),
    env,
    now: opts.now ?? Date.now(),
    platform: opts.platform ?? process.platform,
    uid: opts.uid ?? process.getuid?.() ?? 0,
    host: opts.host ?? machineLabel(localHost()),
    offline: opts.offline,
    spaces: opts.spaces,
    sh,
    net: opts.net ?? realNet(),
    nodeBin: opts.nodeBin ?? nodeBin,
    ensureMailbox: opts.ensureMailbox ?? ((s) => ensureMailbox(s)),
    kill: opts.kill ?? ((pid, sig) => process.kill(pid, sig)),
    removeMesh: opts.removeMesh ?? removeMesh,
    readMeshRegistry: opts.readMeshRegistry ?? readMeshRegistry,
    defaultHome: opts.defaultHome ?? (!env.PAW_HOME?.trim() || sameHome(env.PAW_HOME.trim(), join(home, ".paw"))),
    cotalHomeSet: opts.cotalHomeSet ?? !!env.COTAL_HOME?.trim(),
    capMs: opts.capMs ?? 2500,
    procs: () => snap().procs,
    listing: () => snap().text,
    managerAnswer: new Map(),
    brokerAnswer: new Map(),
  };
}

// ---- small helpers ---------------------------------------------------------------------------------

export const tildeOf = (home: string) => (p: string): string => (p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p);

/** `4s`, `3m`, `5h`, `58d` — ux.ts's words, with days past 48h. */
export function ageText(ms: number): string {
  return ms >= 48 * 3_600_000 ? `${Math.round(ms / 86_400_000)}d` : secsText(ms);
}

/** GiB, one decimal under 10. */
export function gib(bytes: number): string {
  const g = bytes / 2 ** 30;
  return g < 10 ? g.toFixed(1) : String(Math.round(g));
}

const plural = (n: number, one: string, many: string): string => (n === 1 ? one : many);
const strip = (msg: string): string => msg.replace(/^paw( doctor)?: /, "").split("\n")[0]!.trim();
/** An error's whole text, for --verbose: a fact cut to the terminal's width must not lose the fix it names. */
const whole = (msg: string): string[] => msg.replace(/^paw( doctor)?: /, "").split("\n").map((l) => l.trimEnd()).filter(Boolean);
const spaceDir = (ctx: DoctorCtx, s: string): string => join(ctx.pawHome, "spaces", s);
const darwin = (ctx: DoctorCtx): boolean => ctx.platform === "darwin";

/** Each persona of a space: name + file. Read-only. */
function personaFiles(ctx: DoctorCtx, s: string): Array<{ name: string; file: string }> {
  const dir = join(spaceDir(ctx, s), "personas");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => ({ name: f.slice(0, -".md".length), file: join(dir, f) }));
}

const RUNNERS = new Set(["node", "bun", "tsx"]);
const FLAG_WITH_VALUE = new Set(["--require", "-r", "--import", "--loader"]);

/**
 * The args after `<node|bun|tsx> [node flags] [tsx cli] …/bin/<script>`, or undefined for any other
 * command line. A daemon is matched by its argv, never by words its command line merely contains: a
 * shell, a grep or an agent's Bash tool naming `paw.ts mailbox --space x --home y` is not a mailbox.
 */
export function daemonArgs(cmd: string, script: string): string[] | undefined {
  const t = cmd.trim().split(/\s+/);
  if (!RUNNERS.has(basename(t[0] ?? ""))) return undefined;
  for (let i = 1; i < t.length; i++) {
    const a = t[i]!;
    if (a === `bin/${script}` || a.endsWith(`/bin/${script}`)) return t.slice(i + 1);
    if (a.startsWith("-")) {
      if (FLAG_WITH_VALUE.has(a)) i++;
      continue;
    }
    if (a.includes("/tsx/")) continue;
    return undefined;
  }
  return undefined;
}

/** A mailbox argv: `… paw.ts mailbox --space <s> [--home <dir>]` and nothing else. */
export function mailboxOf(cmd: string): { space: string; home?: string } | undefined {
  const a = daemonArgs(cmd, "paw.ts");
  if (!a || a[0] !== "mailbox" || a[1] !== "--space" || !a[2]) return undefined;
  if (a.length === 3) return { space: a[2] };
  if (a[3] === "--home" && a.length >= 5) return { space: a[2], home: a.slice(4).join(" ") };
  return undefined;
}

/** Manager processes of `space`, any PAW_HOME: wrapper/child pairs (a pre-native release ran two) count once. */
export function managerProcs(ctx: DoctorCtx, space: string): Proc[] {
  const all = ctx.procs().filter((p) => {
    const a = daemonArgs(p.cmd, "cotald.ts");
    return !!a && a[0] === "supervise" && a[1] === "--space" && a[2] === space && a[3] === "--server";
  });
  const pids = new Set(all.map((p) => p.pid));
  return all.filter((p) => !pids.has(p.ppid));
}

/**
 * The PAW_HOME a manager belongs to: the home its release lives under (`<home>/releases/<id>/bin/cotald.ts`),
 * else its environment's PAW_HOME (none = ~/.paw). Undefined when neither tells.
 */
export function managerOwnerHome(ctx: DoctorCtx, p: Proc): string | undefined {
  try {
    return ownerHomeOfManager(p.cmd, () => ctx.sh.psEnv(p.pid));
  } catch {
    return undefined;
  }
}

/** This home's managers of `space`, and every other one (another PAW_HOME's, or one whose home can't be read). */
export function splitManagers(ctx: DoctorCtx, space: string): { ours: Proc[]; others: Array<Proc & { home?: string }> } {
  const ours: Proc[] = [];
  const others: Array<Proc & { home?: string }> = [];
  for (const p of managerProcs(ctx, space)) {
    const home = managerOwnerHome(ctx, p);
    if (home !== undefined && sameHome(home, ctx.pawHome)) ours.push(p);
    else others.push({ ...p, ...(home !== undefined ? { home } : {}) });
  }
  return { ours, others };
}

/** This home's managers of `space` only: what the manager, ui, tmpdir, presence and mailbox rows look at. */
export const ownManagers = (ctx: DoctorCtx, space: string): Proc[] => splitManagers(ctx, space).ours;

export function mailboxProcs(ctx: DoctorCtx, space: string): Proc[] {
  return ctx.procs().filter((p) => mailboxOf(p.cmd)?.space === space);
}

/** Run a check; a throw is a ✕ row naming it, never a skip. */
export async function guard(id: string, space: string | undefined, f: () => Row[] | Promise<Row[]>): Promise<Row[]> {
  try {
    return await f();
  } catch (e) {
    const msg = (e as Error).message || String(e);
    return [{ id, ...(space ? { space } : {}), status: "fail", fact: `check failed: ${strip(msg)}`, items: whole(msg) }];
  }
}

// ---- locks (machine + space) -----------------------------------------------------------------------

const SPAWN_LOCK_STALE_MS = 598_000; // addressing.ts SPAWN_LOCK_OPTS.staleMs (check:doctor asserts they agree; +20s boot-reconcile wait since 5e775ed)
export const LOCK_STALE = { lifecycle: LIFECYCLE_LOCK_OPTS.staleMs ?? 540_000, spawn: SPAWN_LOCK_STALE_MS, revive: 2 * 3_600_000, other: 60_000 };

/** The stale age lock.ts uses for a lock of this file name. */
export function lockStaleMs(file: string): number {
  if (file === "lifecycle.lock") return LOCK_STALE.lifecycle;
  if (/^spawn\..+\.lock$/.test(file)) return LOCK_STALE.spawn;
  if (/revive.*\.lock$/.test(file)) return LOCK_STALE.revive;
  return LOCK_STALE.other;
}

const cmdOfCtx = (ctx: DoctorCtx): CmdOf => (pid) => ctx.sh.psCmd(pid);

/** One locks row over `files` (label → path, stale age). Undefined when there are none. */
function locksRow(ctx: DoctorCtx, id: string, space: string | undefined, files: Array<{ label: string; path: string; staleMs: number }>): Row | undefined {
  const seen: Array<{ label: string; path: string; staleMs: number; got: LockInspection }> = [];
  for (const f of files) {
    const got = inspectLock(f.path, f.staleMs, ctx.now, cmdOfCtx(ctx));
    if (got) seen.push({ ...f, got });
  }
  if (!seen.length) return undefined;
  const item = (x: (typeof seen)[number]): string => `${x.path} ${x.got.pid !== undefined ? `pid=${x.got.pid}` : "no pid"} ${x.got.kind === "held" || x.got.kind === "fresh" ? "live" : x.got.kind} age=${ageText(x.got.ageMs)}`;
  const items = seen.map(item);
  const stale = seen.filter((x) => STALE_KINDS.has(x.got.kind));
  const base = { id, ...(space ? { space } : {}), items };
  if (!stale.length) {
    const pids = seen.map((x) => x.got.pid).filter((p): p is number => p !== undefined);
    const fact = pids.length === seen.length
      ? seen.length === 1 ? `1 held by pid ${pids[0]} (live)` : `${seen.length} held (pids ${pids.join(", ")}, live)`
      : `${seen.length} held, none stale`;
    return { ...base, status: "ok", fact };
  }
  const name = (x: (typeof stale)[number]): string => {
    const why = x.got.kind === "dead" ? `pid ${x.got.pid}` : x.got.kind === "reused" ? `pid ${x.got.pid} reused` : "no pid";
    return `${x.label} (${why}, ${ageText(x.got.ageMs)})`;
  };
  const n = stale.length;
  const fact = `${n} stale ${plural(n, "lock", "locks")} — ${plural(n, "holder", "holders")} gone: ${stale.map(name).join(", ")}`;
  return {
    ...base,
    status: "warn",
    fact,
    fix: {
      action: `remove ${plural(n, "it", "them")} (paw breaks ${plural(n, "it", "each")} on its next use anyway)`,
      run: async () => {
        const removed: string[] = [];
        const kept: string[] = [];
        for (const x of stale) {
          const r = removeStaleLock(x.path, x.staleMs, Date.now(), cmdOfCtx(ctx));
          if (r.removed) removed.push(x.label);
          else if (r.found) kept.push(`kept ${x.label}: pid ${r.found.pid ?? "?"} took it`);
        }
        return [removed.length ? `removed ${removed.length}: ${removed.join(", ")}` : "removed none", ...kept].join("; ");
      },
    },
  };
}

export function checkMachineLocks(ctx: DoctorCtx): Row[] {
  const tilde = tildeOf(ctx.home);
  const files = [`${claudeDirs(ctx.env, ctx.home).userJson}.paw-lock`, `${claudeUserSettingsPath()}.paw-lock`].map((path) => ({ label: tilde(path), path, staleMs: LOCK_STALE.other }));
  const row = locksRow(ctx, "locks", undefined, files);
  if (row?.status === "warn") {
    const what = row.items!.filter((i) => !/ live /.test(i)).length;
    row.fact = `${row.fact} — every spawn's folder pre-trust waits on ${plural(what, "it", "them")}`;
  }
  return row ? [row] : [];
}

export function checkSpaceLocks(ctx: DoctorCtx, s: string): Row[] {
  const dir = spaceDir(ctx, s);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".lock"))
    .sort()
    .map((f) => ({ label: f.slice(0, -".lock".length), path: join(dir, f), staleMs: lockStaleMs(f) }));
  const row = locksRow(ctx, "locks", s, files);
  return row ? [row] : [];
}

// ---- machine rows ----------------------------------------------------------------------------------

export function checkDisk(ctx: DoctorCtx): Row[] {
  let at = ctx.pawHome;
  while (!existsSync(at) && at !== "/") at = join(at, "..");
  const st = ctx.sh.statfs(at);
  const free = st.bavail * st.bsize;
  const used = Math.round((1 - st.bavail / st.blocks) * 100);
  const where = `where ${tildeOf(ctx.home)(ctx.pawHome)} lives`;
  const command = `du -sh ${tildeOf(ctx.home)(ctx.pawHome)}/* | sort -h  (paw's share; paw release --prune 3 · paw spaces prune free some)`;
  const g = free / 2 ** 30;
  if (g < 10) return [{ id: "disk", status: g < 2 ? "fail" : "warn", fact: `${gib(free)} GiB free ${where} — a full disk latched presence and took the fleet down (2026-10-13)`, command }];
  return [{ id: "disk", status: "ok", fact: `${gib(free)} GiB free (${used}% used) ${where}` }];
}

export function checkNode(ctx: DoctorCtx): Row[] {
  const tilde = tildeOf(ctx.home);
  const command = "nvm install --lts && nvm alias default lts/*";
  let bin: string;
  try {
    bin = ctx.nodeBin();
  } catch (e) {
    return [{ id: "node", status: "fail", fact: strip((e as Error).message), items: whole((e as Error).message), command }];
  }
  const version = ctx.sh.nodeVersion(bin);
  if (bin.startsWith("/opt/homebrew/") || bin.startsWith("/usr/local/Cellar/")) {
    return [{ id: "node", status: "warn", fact: `daemons' node is Homebrew's (${bin}) — a brew upgrade deletes it under running jobs`, command }];
  }
  if (!stripsTypesNatively(version)) return [{ id: "node", status: "warn", fact: `node ${version} can't strip types — the CLI falls back to tsx (slow)`, command }];
  return [{ id: "node", status: "ok", fact: `${tilde(bin)} (${version}, native TS)` }];
}

export function checkNodeOptions(ctx: DoctorCtx): Row[] {
  const v = ctx.env.NODE_OPTIONS;
  if (!v?.trim()) return [];
  const stale = stalePreloads(v);
  if (!stale.length) return [{ id: "node-options", status: "ok", fact: "NODE_OPTIONS preloads all present" }];
  return [{
    id: "node-options",
    status: "warn",
    fact: `NODE_OPTIONS preloads a missing file: ${stale.join(", ")} — daemons drop it; every other node errors`,
    items: stale,
    command: "remove it from your shell rc (grep -n NODE_OPTIONS ~/.zshrc ~/.zprofile)",
  }];
}

export function checkEnvSpace(ctx: DoctorCtx): Row[] {
  const v = ctx.env.PAW_SPACE;
  if (v === undefined) return [];
  if (!v.trim()) return [{ id: "env.space", status: "fail", fact: "PAW_SPACE is set but empty — every paw verb refuses", command: "unset PAW_SPACE" }];
  return [{ id: "env.space", status: "ok", fact: `PAW_SPACE=${v.trim()} in this shell — bare verbs act there` }];
}

export function checkTmpdir(ctx: DoctorCtx): Row[] {
  const tilde = tildeOf(ctx.home);
  const dir = durableTmpPath();
  const durable = dir === join(ctx.pawHome, "tmp");
  const label = durable ? "durable" : "per-home fallback (PAW_HOME is too long for a socket path)";
  if (!existsSync(dir)) {
    return [{
      id: "tmpdir",
      status: "warn",
      fact: `${tilde(dir)} is missing — daemons create it on start`,
      fix: { action: "create it (0700)", run: async () => {
        if (existsSync(dir)) return `${tilde(dir)} exists now — left alone`;
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
        return `created ${tilde(dir)} (0700)`;
      } },
    }];
  }
  const mode = statSync(dir).mode & 0o777;
  if (mode !== 0o700) {
    return [{
      id: "tmpdir",
      status: "warn",
      fact: `${tilde(dir)} is ${mode.toString(8).padStart(4, "0")} — seat control tokens live there`,
      fix: { action: "chmod 700 it", run: async () => {
        if ((statSync(dir).mode & 0o777) === 0o700) return `${tilde(dir)} is 0700 now — left alone`;
        chmodSync(dir, 0o700);
        return `chmod 700 ${tilde(dir)}`;
      } },
    }];
  }
  return [{ id: "tmpdir", status: "ok", fact: `${tilde(dir)}, ${label} (0700, ${readdirSync(dir).length} entries)` }];
}

export function checkRelease(ctx: DoctorCtx): Row[] {
  const pin = ctx.env.PAW_RELEASE?.trim();
  if (pin === "dev") return [{ id: "release", status: "warn", fact: "PAW_RELEASE=dev — daemons start from the checkout", command: "unset PAW_RELEASE" }];
  if (pin) {
    const path = releasePath(pin);
    if (!existsSync(path)) return [{ id: "release", status: "fail", fact: `PAW_RELEASE=${pin} but ${tildeOf(ctx.home)(path)} is gone`, command: "unset PAW_RELEASE" }];
    return [{ id: "release", status: "ok", fact: `PAW_RELEASE=${pin} (${ageText(ctx.now - statSync(path).mtimeMs)})` }];
  }
  const cur = currentRelease();
  if (!cur) return [{ id: "release", status: "fail", fact: "no release pinned — daemons can't start", command: "paw release" }];
  return [{ id: "release", status: "ok", fact: `current ${cur.id} (${ageText(ctx.now - cur.createdAt)})` }];
}

/**
 * The global launcher (~/.local/bin/paw) and the checkout it runs. A hand-written one lets bun
 * auto-install from its cache when node_modules goes missing (2026-12-01: every command died on the
 * wrong nkeys); an installed one (scripts/install-launcher.sh) falls back to the release instead, and
 * `launcher.deps` says when it is doing so — its note prints once per command and is easy to miss.
 * `code` is where this process's code runs from (REPO_ROOT; injectable for the check).
 */
export function checkLauncher(ctx: DoctorCtx, code = REPO_ROOT): Row[] {
  const tilde = tildeOf(ctx.home);
  const path = join(ctx.home, ".local", "bin", "paw");
  const running = releaseOfCode(code);
  const install = (repo: string | undefined) => `sh ${repo ? tilde(join(repo, "scripts", "install-launcher.sh")) : "<your paw checkout>/scripts/install-launcher.sh"}`;
  if (!existsSync(path)) return [{ id: "launcher", status: "ok", fact: `no ${tilde(path)} — paw is launched some other way` }];
  const text = readFileSync(path, "utf8");
  const repo = bakedRepo(text);
  if (repo === undefined) {
    const autoInstalls = /\bbun\b/.test(text) && !text.includes("--no-install");
    return [{
      id: "launcher",
      status: "warn",
      fact: autoInstalls
        ? `${tilde(path)} is hand-written and lets bun auto-install — with node_modules gone it runs whatever bun's cache holds (2026-12-01)`
        : `${tilde(path)} is hand-written — it never falls back to the release when the checkout's node_modules breaks`,
      command: install(running === undefined ? code : undefined),
    }];
  }
  if (!existsSync(join(repo, "bin", "paw.ts"))) {
    return [{ id: "launcher", status: "fail", fact: `${tilde(path)} runs ${tilde(repo)}, which is not a paw checkout — every paw command fails`, command: install(running === undefined ? code : undefined) }];
  }
  const template = join(repo, LAUNCHER_TEMPLATE);
  const rows: Row[] = [];
  if (!existsSync(template)) rows.push({ id: "launcher", status: "warn", fact: `${tilde(template)} is gone (a branch from before it?) — can't tell whether ${tilde(path)} is current` });
  else if (renderLauncher(readFileSync(template, "utf8"), repo) !== text) rows.push({ id: "launcher", status: "warn", fact: `${tilde(path)} is older than ${tilde(template)}`, command: install(repo) });
  else rows.push({ id: "launcher", status: "ok", fact: `${tilde(path)} → ${tilde(repo)} (bun --no-install; the release when node_modules breaks)` });
  const problem = treeProblem(repo);
  if (problem) {
    const now = running !== undefined ? `this paw runs from release ${running}` : "paw falls back to the current release";
    rows.push({ id: "launcher.deps", status: "warn", fact: `${tilde(repo)}'s ${problem} — ${now}, so checkout edits aren't live`, command: `cd ${tilde(repo)} && pnpm install --frozen-lockfile` });
  } else rows.push({ id: "launcher.deps", status: "ok", fact: `${tilde(repo)}'s node_modules matches pnpm-lock.yaml` });
  return rows;
}

/** Torn snapshots: `.staging-<id>-<pid>` dirs whose writer is gone (a live one is a snapshot in progress). */
export function checkReleaseStaging(ctx: DoctorCtx): Row[] {
  const dir = releasesDir();
  if (!existsSync(dir)) return [];
  const torn = (): string[] =>
    readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.startsWith(".staging-"))
      .filter((e) => {
        const pid = Number(/-(\d+)$/.exec(e.name)?.[1]);
        return !(pid > 0 && pidAlive(pid));
      })
      .map((e) => e.name);
  const found = torn();
  if (!found.length) return [];
  return [{
    id: "release.staging",
    status: "warn",
    fact: `${found.length} torn release ${plural(found.length, "snapshot", "snapshots")} (${found.length === 1 ? found[0] : ".staging-…"})`,
    items: found.map((n) => join(dir, n)),
    fix: { action: `remove ${plural(found.length, "it", "them")} (a crashed \`paw release\` left ${plural(found.length, "it", "them")})`, run: async () => {
      const now = torn();
      for (const n of now) rmSync(join(dir, n), { recursive: true, force: true });
      return `removed ${now.length}: ${now.join(", ")}`;
    } },
  }];
}

export function checkReleaseCount(ctx: DoctorCtx): Row[] {
  const all = listReleases();
  if (!all.length) return [];
  const inUse = releasesInUse(ctx.listing());
  const used = all.filter((r) => inUse.has(r.id)).length;
  if (all.length <= 10) return [{ id: "release.count", status: "ok", fact: `${all.length} ${plural(all.length, "release", "releases")} on disk (${used} in use)` }];
  return [{
    id: "release.count",
    status: "warn",
    fact: `${all.length} releases on disk (${used} in use, current kept)`,
    items: all.map((r) => `${r.id}${inUse.has(r.id) ? " (in use)" : ""}`),
    command: "paw release --prune 3  (keeps current + every in-use)",
  }];
}

export function checkReleaseInUse(ctx: DoctorCtx): Row[] {
  const dir = releasesDir();
  const rows: Row[] = [];
  const pat = new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/([^/\\s]+)/`);
  for (const p of ctx.procs()) {
    const id = pat.exec(p.cmd)?.[1];
    if (!id || id.startsWith(".") || id === "current" || existsSync(releasePath(id))) continue;
    const space = /--space(?:=|\s+)(\S+)/.exec(p.cmd)?.[1];
    let command: string | undefined;
    if (/cotald\.ts supervise /.test(p.cmd) && space) command = fullRestart(space);
    else if ((/paw\.ts mailbox /.test(p.cmd) || /hub\/daemon\.mjs /.test(p.cmd)) && space) command = `paw restart --space ${space}`;
    else if (/paw\.m?[jt]s web\b/.test(p.cmd)) command = `launchctl kickstart -k ${launchdDomain()}/${WEB_LABEL}`;
    rows.push({ id: "release.in-use", status: "fail", fact: `pid ${p.pid} runs release ${id}, which is gone from disk`, items: [p.cmd.slice(0, 80)], ...(command ? { command } : {}) });
  }
  return rows;
}

/** The agent names a fleet argv starts (between `start` and `--space`, minus flags). */
const fleetNames = (args: string[]): string[] => {
  const start = args.indexOf("start");
  const flag = args.indexOf("--space", start + 1);
  return start < 0 ? [] : args.slice(start + 1, flag < 0 ? undefined : flag).filter((a) => !a.startsWith("-"));
};
const argSpace = (args: string[]): string | undefined => {
  const i = args.indexOf("--space");
  return i >= 0 ? args[i + 1] : undefined;
};

export function checkLaunchdFleet(ctx: DoctorCtx): Row[] {
  if (!darwin(ctx)) return [];
  const tilde = tildeOf(ctx.home);
  const command = "paw launchd install <names…>  (re-runs paw start --boot now: starts registered agents that are down, never restarts live ones)";
  let job;
  try {
    job = readJobPlist(FLEET_LABEL, ctx.sh.plutil);
  } catch (e) {
    return [{ id: "launchd.fleet", status: "fail", fact: strip((e as Error).message), items: whole((e as Error).message), command }];
  }
  if (!job) return [{ id: "launchd.fleet", status: "warn", fact: "no login job — after a reboot nothing comes back", command }];
  const args = job.plist.ProgramArguments;
  const missing = (what: string): Row[] => [{ id: "launchd.fleet", status: "fail", fact: `${FLEET_LABEL} runs ${tilde(what)}, which is missing — nothing starts at login`, command }];
  const exe = args[0];
  if (!exe || !existsSync(exe)) return missing(exe ?? "(no program)");
  const body = statSync(exe).size < 4096 ? readFileSync(exe, "utf8") : "";
  if (body.startsWith("#!/bin/sh")) {
    const nvm = /export NVM_DIR=("[^"\n]*")/.exec(body);
    const fixed = /export PAW_LAUNCHER_NODE=("[^"\n]*")/.exec(body) ?? /exec ("[^"\n]*") "\$@"/.exec(body);
    if (nvm) {
      const nvmSh = join(JSON.parse(nvm[1]!) as string, "nvm.sh");
      if (!existsSync(nvmSh)) return missing(nvmSh);
    } else if (fixed) {
      const node = JSON.parse(fixed[1]!) as string;
      if (!existsSync(node)) return missing(node);
    }
  }
  if (args[1] && !existsSync(args[1])) return missing(args[1]);
  const space = argSpace(args) ?? DEFAULT_SPACE;
  if (!fleetJobBoots(args)) return [{ id: "launchd.fleet", status: "warn", fact: `the fleet job predates paw start --boot — after a reboot only ${space} comes back`, command }];
  const n = fleetNames(args).length;
  return [{ id: "launchd.fleet", status: "ok", fact: `${FLEET_LABEL}: paw start --boot (${n} ${plural(n, "agent", "agents")} in ${space}) at login` }];
}

/** A job's log (`spaces/<its --space>/<log>.log`), or undefined when its plist doesn't name a space. */
function jobLogPath(ctx: DoctorCtx, label: string, log: string): string | undefined {
  let space: string | undefined;
  try {
    space = argSpace(readJobPlist(label, ctx.sh.plutil)?.plist.ProgramArguments ?? []);
  } catch {
    space = undefined; // the state row stands on launchctl; an unreadable plist only drops the log hint
  }
  return space ? tildeOf(ctx.home)(join(ctx.pawHome, "spaces", space, `${log}.log`)) : undefined;
}
function jobLog(ctx: DoctorCtx, label: string, log: string): string {
  const path = jobLogPath(ctx, label, log);
  return path ? `  (log: ${path})` : "";
}

/**
 * What each installed job runs after its node shim (2026-12-01). A job made by `paw launchd install` runs
 * `$PAW_HOME/bin/paw-launcher` (the global launcher, rendered): the checkout while its node_modules matches
 * the lockfile, else the release. An older job runs `<checkout>/bin/paw.ts` straight — a missing tree killed
 * the keeper every 60s and crash-looped `paw web`, a drifted one ran silently. The fix re-installs the jobs
 * with their current names, port and space (it re-runs `paw start --boot` and reloads `paw web`; no live
 * agent is restarted).
 */
export function checkLaunchdLauncher(ctx: DoctorCtx): Row[] {
  if (!darwin(ctx)) return [];
  const tilde = tildeOf(ctx.home);
  const jobs: { label: string; args: string[] }[] = [];
  for (const label of [FLEET_LABEL, WEB_LABEL, GLOBAL_LABEL]) {
    try {
      const job = readJobPlist(label, ctx.sh.plutil);
      if (job) jobs.push({ label, args: job.plist.ProgramArguments });
    } catch {
      /* an unreadable plist is launchd.fleet's (or launchctl's) row, not this one */
    }
  }
  if (!jobs.length) return [];
  const command = launchdReinstall(jobs);
  const raw: string[] = [];
  const missing: string[] = [];
  const stale: string[] = [];
  const unknown: string[] = [];
  const via = new Set<string>();
  for (const { label, args } of jobs) {
    const e = jobEntry(args);
    if (!e || e.kind === "missing") {
      if (label !== FLEET_LABEL) missing.push(`${label} (${tilde(e?.path ?? "no program")})`); // the fleet's is launchd.fleet's row
    }
    else if (e.kind === "raw") raw.push(`${label} (${tilde(e.path)})`);
    else if (e.stale === undefined) unknown.push(`${label} (${tilde(join(e.repo, LAUNCHER_TEMPLATE))} is gone)`);
    else if (e.stale) stale.push(`${label} (${tilde(e.path)} is older than ${tilde(join(e.repo, LAUNCHER_TEMPLATE))})`);
    else via.add(`${tilde(e.path)} → ${tilde(e.repo)}`);
  }
  const rows: Row[] = [];
  if (missing.length) rows.push({ id: "launchd.launcher", status: "fail", fact: `${plural(missing.length, "a job runs", `${missing.length} jobs run`)} a launcher that is missing — ${plural(missing.length, "it", "they")} can't start`, items: missing, command });
  if (raw.length) rows.push({ id: "launchd.launcher", status: "warn", fact: `${plural(raw.length, "a job runs", `${raw.length} jobs run`)} the checkout straight, with no tree check — a missing node_modules kills ${plural(raw.length, "it", "them")}, a drifted one runs silently (2026-12-01)`, items: raw, command });
  if (stale.length) rows.push({ id: "launchd.launcher", status: "warn", fact: `the jobs' launcher is older than the checkout's template`, items: stale, command });
  if (unknown.length) rows.push({ id: "launchd.launcher", status: "warn", fact: `the jobs' launcher template is gone (a branch from before it?) — can't tell whether it is current`, items: unknown });
  if (!rows.length) rows.push({ id: "launchd.launcher", status: "ok", fact: `${jobs.length} ${plural(jobs.length, "job runs", "jobs run")} through ${[...via].join(", ")} (the release when node_modules breaks)` });
  return rows;
}

/** `paw launchd install …` that re-creates the installed jobs as they are: the fleet's names and space,
 *  web's port, and `--no-web`/`--no-global` for the ones that aren't installed. */
function launchdReinstall(jobs: { label: string; args: string[] }[]): string {
  const of = (label: string) => jobs.find((j) => j.label === label)?.args;
  const fleet = of(FLEET_LABEL);
  const web = of(WEB_LABEL);
  const space = argSpace(fleet ?? web ?? of(GLOBAL_LABEL) ?? []);
  const port = web ? web[web.indexOf("--port") + 1] : undefined;
  return [
    "paw launchd install",
    ...(fleet ? fleetNames(fleet) : ["<names…>"]),
    ...(space ? ["--space", space] : []),
    ...(!web ? ["--no-web"] : web.includes("--port") && port ? ["--web-port", port] : []),
    ...(!of(GLOBAL_LABEL) ? ["--no-global"] : []),
  ].join(" ");
}

export function checkLaunchdWeb(ctx: DoctorCtx): Row[] {
  if (!darwin(ctx)) return [];
  const state = jobState(WEB_LABEL, ctx.sh.launchctl);
  if (state === "not installed" || state.startsWith("running")) return [{ id: "launchd.web", status: "ok", fact: `${WEB_LABEL}: ${state}` }];
  if (state === "installed, not loaded") {
    return [{ id: "launchd.web", status: "warn", fact: `${WEB_LABEL} is installed but not loaded — paw web is down`, command: `launchctl bootstrap ${launchdDomain()} ${tildeOf(ctx.home)(plistPath(WEB_LABEL))}` }];
  }
  return [{ id: "launchd.web", status: "warn", fact: `${WEB_LABEL}: ${state} — paw web is down`, command: `launchctl kickstart -k ${launchdDomain()}/${WEB_LABEL}${jobLog(ctx, WEB_LABEL, "launchd-web")}` }];
}

export function checkLaunchdGlobal(ctx: DoctorCtx): Row[] {
  if (!darwin(ctx)) return [];
  const state = jobState(GLOBAL_LABEL, ctx.sh.launchctl);
  const bootstrap = `launchctl bootstrap ${launchdDomain()} ${tildeOf(ctx.home)(plistPath(GLOBAL_LABEL))}`;
  if (state === "not installed") return [{ id: "launchd.global", status: "ok", fact: `${GLOBAL_LABEL}: not installed` }];
  if (state === "installed, not loaded") return [{ id: "launchd.global", status: "warn", fact: `${GLOBAL_LABEL} is installed but not loaded — global can stay down`, command: bootstrap }];
  if (state.startsWith("running")) return [{ id: "launchd.global", status: "ok", fact: `${GLOBAL_LABEL}: every 60s, ${state}` }];
  const exit = /last exit (-?\d+)\)/.exec(state)?.[1];
  if (exit === undefined) return [{ id: "launchd.global", status: "ok", fact: `${GLOBAL_LABEL}: every 60s, not run yet` }];
  if (exit !== "0") {
    const log = jobLogPath(ctx, GLOBAL_LABEL, "launchd-global");
    return [{ id: "launchd.global", status: "warn", fact: `${GLOBAL_LABEL}: every 60s, last exit ${exit}`, ...(log ? { command: `tail -20 ${log}` } : {}) }];
  }
  return [{ id: "launchd.global", status: "ok", fact: `${GLOBAL_LABEL}: every 60s, last exit 0` }];
}

/** `space.<hex>.json` → the space it names, or undefined. */
const spaceOfRegistryFile = (file: string | undefined): string | undefined => {
  const hex = file ? /space\.([0-9a-f]+)\.json$/.exec(basename(file))?.[1] : undefined;
  return hex ? Buffer.from(hex, "hex").toString("utf8") : undefined;
};

export function checkRegistry(ctx: DoctorCtx): Row[] {
  const where = tildeOf(ctx.home)(meshesDir());
  const { entries, unusable } = ctx.readMeshRegistry();
  const names = entries.map((e) => e.space).sort();
  const rows: Row[] = [{ id: "registry", status: "ok", fact: names.length ? `${names.length} ${plural(names.length, "mesh", "meshes")} in ${where} (${names.join(", ")})` : `no meshes in ${where}` }];
  for (const u of unusable) {
    const s = spaceOfRegistryFile(u.file);
    rows.push({ id: "registry", status: "fail", fact: strip(u.message), items: whole(u.message), command: s ? `paw cotal meshes rm ${s}` : `rm ${u.file ?? "<the file named above>"}` });
  }
  return rows;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const loopback = (server: string): boolean => {
  try {
    return LOOPBACK.has(serverHostPort(server).host);
  } catch {
    return false;
  }
};

/** Registry records nothing runs, left by a dead test home: the next mesh start on that URL fails. */
export function leftoverEntries(ctx: DoctorCtx, entries: MeshEntry[]): Array<{ entry: MeshEntry; why: "store" | "shared" }> {
  const argv = spacesInArgv(ctx.listing());
  const out: Array<{ entry: MeshEntry; why: "store" | "shared" }> = [];
  for (const e of entries) {
    const origin = (e as MeshEntry & { origin?: string }).origin;
    if (origin !== undefined && origin !== "up") continue;
    if (!loopback(e.server) || e.space === DEFAULT_SPACE || argv.has(e.space)) continue;
    if (managerProcs(ctx, e.space).length || mailboxProcs(ctx, e.space).length) continue;
    if (personaFiles(ctx, e.space).length) continue; // this home's own space: its record comes back with it
    if (e.storeDir && !existsSync(e.storeDir)) out.push({ entry: e, why: "store" });
    else if (entries.some((o) => o !== e && o.server === e.server)) out.push({ entry: e, why: "shared" });
  }
  return out;
}

export function checkRegistryLeftover(ctx: DoctorCtx): Row[] {
  const where = tildeOf(ctx.home)(meshesDir());
  const allowed = ctx.cotalHomeSet || ctx.defaultHome;
  return leftoverEntries(ctx, ctx.readMeshRegistry().entries).map(({ entry, why }) => {
    const fact = why === "store"
      ? `${entry.space} claims ${entry.server}, but its store is gone and nothing runs it — the next mesh start fails "already in use"`
      : `${entry.space} claims ${entry.server} beside another record, and nothing runs it — the next mesh start fails "already in use"`;
    const row: Row = { id: "registry.leftover", status: "warn", fact, items: [`${entry.space} ${entry.server}${entry.storeDir ? ` store=${entry.storeDir}` : ""}`] };
    if (!allowed) return { ...row, skipped: "PAW_HOME is a test home; machine-wide repairs run from ~/.paw" };
    return {
      ...row,
      fix: {
        action: `drop its record from ${where} · its broker streams: paw spaces prune shows them`,
        run: async () => {
          const fresh = gatherCtx({ ...ctx, offline: ctx.offline, spaces: ctx.spaces, sh: ctx.sh, net: ctx.net });
          const still = leftoverEntries(fresh, ctx.readMeshRegistry().entries).some((l) => l.entry.space === entry.space);
          if (!still) return `${entry.space}: no longer a leftover — left alone`;
          ctx.removeMesh(entry.space);
          return `dropped ${entry.space} from ${where}`;
        },
      },
    };
  });
}

/** A mailbox argv whose `--home` is gone from disk. */
const orphanOf = (cmd: string): { space: string; home: string } | undefined => {
  const m = mailboxOf(cmd);
  return m?.home !== undefined && !existsSync(m.home) ? { space: m.space, home: m.home } : undefined;
};

export function checkDaemonsOrphan(ctx: DoctorCtx): Row[] {
  const tilde = tildeOf(ctx.home);
  const rows: Row[] = [];
  for (const p of ctx.procs()) {
    const o = orphanOf(p.cmd);
    if (!o) continue;
    const { space, home } = o;
    // Only the gone home's own manager is named: another home's (the live fleet's) is never a kill target.
    const mgrs = managerProcs(ctx, space)
      .filter((q) => { const h = managerOwnerHome(ctx, q); return h !== undefined && sameHome(h, home); })
      .map((q) => `manager pid ${q.pid} of the same gone home — kill ${q.pid} (your call)`);
    const row: Row = { id: "daemons.orphan", status: "warn", fact: `mailbox pid ${p.pid} (space ${space}) belongs to PAW_HOME ${tilde(home)}, which is gone`, items: mgrs };
    if (!ctx.defaultHome) {
      rows.push({ ...row, skipped: "PAW_HOME is a test home; machine-wide repairs run from ~/.paw" });
      continue;
    }
    rows.push({
      ...row,
      fix: {
        action: "stop it (SIGTERM)",
        run: async () => {
          const now = ctx.sh.psCmd(p.pid);
          const again = now ? orphanOf(now) : undefined;
          const exe = ctx.sh.psComm(p.pid);
          if (!again || again.home !== home || !exe || !RUNNERS.has(basename(exe))) return `mailbox pid ${p.pid}: no longer that orphan — left alone`;
          ctx.kill(p.pid, "SIGTERM");
          return `stopped mailbox pid ${p.pid} (PAW_HOME ${tilde(home)} is gone)`;
        },
      },
    });
  }
  return rows;
}

/** Every persona of every space: the machine-wide `pins` row. */
export function checkPins(ctx: DoctorCtx): Row[] {
  const byPin = new Map<string, string[]>();
  let any = false;
  for (const s of localSpaces(ctx.pawHome)) {
    for (const { name, file } of personaFiles(ctx, s)) {
      any = true;
      if (readTeleported(file)) continue;
      const pin = readResumeId(file);
      if (pin) byPin.set(pin, [...(byPin.get(pin) ?? []), `${name}#${s}`]);
    }
  }
  if (!any) return [];
  const twice = [...byPin].filter(([, who]) => who.length > 1);
  if (!twice.length) return [{ id: "pins", status: "ok", fact: "no session pinned by two agents" }];
  return twice.map(([pin, who]) => ({
    id: "pins",
    status: "fail" as const,
    fact: `session ${pin.slice(0, 8)} is pinned by ${who.slice(0, -1).join(", ")} and ${who.at(-1)} — two writers on one transcript`,
    items: who.map((w) => `${w} resume=${pin}`),
    command: `paw rm <one>#<space>  (keeps the transcript) — or paw adopt <folder> --resume ${pin} --replace --name <keeper>`,
  }));
}

/** Does any check have a reason to look at cmux? */
function cmuxInUse(ctx: DoctorCtx): boolean {
  if (ctx.env.PAW_RUNTIME?.trim() === "cmux") return true;
  if (ctx.spaces.some((s) => readRuntimePreference(s) === "cmux")) return true;
  return ctx.procs().some((p) => /cotald\.ts supervise .*--runtime cmux\b/.test(p.cmd));
}

export function checkCmux(ctx: DoctorCtx): Row[] {
  if (!darwin(ctx) || !cmuxInUse(ctx)) return [];
  const a = cmuxAutomation(ctx.home);
  const command = `set "automation": {"socketControlMode": "fullOpenAccess"} in ${tildeOf(ctx.home)(a.file)}, then restart the cmux app`;
  if (!a.exists) return [{ id: "cmux", status: "fail", fact: `${tildeOf(ctx.home)(a.file)} is missing — cmux's default (cmuxOnly) rejects paw's detached manager`, command }];
  if (a.mode === undefined || a.mode === "cmuxOnly") return [{ id: "cmux", status: "warn", fact: "cmux automation is cmuxOnly (default) — it rejects paw's detached manager", command }];
  if (a.mode === "password" && !a.password) return [{ id: "cmux", status: "warn", fact: "cmux automation is password, but cmux.json sets no socketPassword — paw's manager can't authenticate", command }];
  return [{ id: "cmux", status: "ok", fact: `cmux automation: ${a.mode}` }];
}

/** A persona anywhere with `sandbox: container`. */
function sandboxedPersonas(ctx: DoctorCtx): boolean {
  return localSpaces(ctx.pawHome).some((s) => personaFiles(ctx, s).some(({ file }) => readSandbox(file) === "container"));
}

function containerApplies(ctx: DoctorCtx): boolean {
  return darwin(ctx) && (sandboxedPersonas(ctx) || existsSync(apiserverPlistPath(ctx.home)));
}

const containerBinOr = (ctx: DoctorCtx): string | undefined => {
  try {
    return containerBin(ctx.env);
  } catch {
    return undefined;
  }
};

export function checkContainerRoot(ctx: DoctorCtx): Row[] {
  if (!containerApplies(ctx)) return [];
  const tilde = tildeOf(ctx.home);
  const plist = apiserverPlistPath(ctx.home);
  const bin = containerBinOr(ctx);
  const diag = diagnoseInstallRoot({ bin, plistPath: plist, uid: ctx.uid }) as string | undefined;
  const recorded = readApiserverInstallRoot(plist) as string | undefined;
  if (diag === undefined) {
    return [{ id: "container.root", status: "ok", fact: recorded ? `apiserver root ${tilde(recorded)} (network plugin present)` : "no apiserver registered yet — paw registers it on the first sandboxed wake" }];
  }
  const fixLine = diag.split("\n").find((l) => l.includes("system stop;"))?.trim();
  const command = fixLine?.includes("Fix: `") ? /Fix: `([^`]+)`/.exec(fixLine)?.[1] : fixLine;
  return [{
    id: "container.root",
    status: "fail",
    fact: `apiserver registered with CONTAINER_INSTALL_ROOT=${tilde(recorded ?? "?")}, which has no container-network-vmnet — every container call times out`,
    items: diag.split("\n"),
    ...(command ? { command } : {}),
  }];
}

export async function checkContainerApiserver(ctx: DoctorCtx): Promise<Row[]> {
  if (ctx.offline || !containerApplies(ctx)) return [];
  if (ctx.sh.outsideGui()) return [{ id: "container.apiserver", status: "ok", fact: "over ssh — the GUI apiserver isn't visible from here" }];
  let bin: string;
  try {
    bin = containerBin(ctx.env);
  } catch (e) {
    return [{ id: "container.apiserver", status: "fail", fact: strip((e as Error).message), items: whole((e as Error).message) }];
  }
  const r = await ctx.sh.containerStatus(bin, ctx.capMs);
  const start = (() => {
    try {
      return systemStartCommand(installRootOf(bin)) as string;
    } catch {
      return undefined;
    }
  })();
  if (r.timedOut) return [{ id: "container.apiserver", status: "warn", fact: `container system status didn't answer in ${capWord(ctx.capMs)}`, ...(start ? { command: start } : {}) }];
  if (/not running|not registered/i.test(r.out)) return [{ id: "container.apiserver", status: "warn", fact: "apiserver isn't running (after a reboot?) — paw starts it on the next sandboxed wake", ...(start ? { command: start } : {}) }];
  if (!r.ok) return [{ id: "container.apiserver", status: "warn", fact: `container system status: ${r.out.trim().split("\n")[0] || "failed with no output"}`, ...(start ? { command: start } : {}) }];
  return [{ id: "container.apiserver", status: "ok", fact: "apiserver running" }];
}

export function checkContainerToken(ctx: DoctorCtx): Row[] {
  if (!darwin(ctx) || !sandboxedPersonas(ctx)) return [];
  try {
    return [{ id: "container.token", status: "ok", fact: `token file ${tildeOf(ctx.home)(claudeTokenFile(ctx.env))} (0600)` }];
  } catch (e) {
    const msg = strip((e as Error).message);
    const file = /^(\S+) \(the Claude OAuth token\)/.exec(msg)?.[1] ?? / and (\S+) does not exist/.exec(msg)?.[1];
    const command = /chmod 600 it/.test(msg) && file ? `chmod 600 ${file}` : /does not exist/.test(msg) ? `claude setup-token, then save the token to ${file} (chmod 600)` : undefined;
    return [{ id: "container.token", status: "fail", fact: msg, items: whole((e as Error).message), ...(command ? { command } : {}) }];
  }
}

export function checkWorktrees(ctx: DoctorCtx): Row[] {
  const root = join(ctx.pawHome, "repos");
  if (!existsSync(root)) return [];
  const clones: string[] = [];
  for (const owner of readdirSync(root, { withFileTypes: true })) {
    if (!owner.isDirectory()) continue;
    for (const repo of readdirSync(join(root, owner.name), { withFileTypes: true })) {
      if (repo.isDirectory() && !repo.name.endsWith(".worktrees") && existsSync(join(root, owner.name, repo.name, ".git"))) clones.push(join(owner.name, repo.name));
    }
  }
  if (!clones.length) return [];
  const rows: Row[] = [];
  for (const c of clones.sort()) {
    const dir = join(root, c);
    const r = ctx.sh.git(["-C", dir, "worktree", "list", "--porcelain"]);
    if (!r.ok) {
      rows.push({ id: "worktrees", status: "fail", fact: `${c}: git worktree list failed — ${r.out.split("\n")[0]}` });
      continue;
    }
    const n = r.out.split("\n").filter((l) => /^prunable\b/.test(l)).length;
    if (n) rows.push({ id: "worktrees", status: "warn", fact: `${c}: ${n} ${plural(n, "worktree whose dir is", "worktrees whose dir is")} gone`, command: `git -C ${tildeOf(ctx.home)(dir)} worktree prune` });
  }
  if (!rows.length) rows.push({ id: "worktrees", status: "ok", fact: `${clones.length} paw ${plural(clones.length, "clone", "clones")}, no prunable worktrees` });
  return rows;
}

/** The cotal plugin every claude seat joins through (src/cotal-plugin.ts): the exact cotal release paw's connector is,
 *  pinned, nothing of it at user scope, and allowed by the organization's channel policy. Every launch refuses the same. */
export function checkCotalPlugin(ctx: DoctorCtx): Row[] {
  const dirs = claudeDirs(ctx.env, ctx.home);
  const { problems, state } = cotalPluginProblems(dirs);
  const policy = channelPolicyProblem(dirs);
  const all = [...problems, ...(policy ? [policy] : [])];
  if (all.length) {
    const seats = claudeSeatPersonas([...spaceDirs(ctx.pawHome).values()]).length;
    const status = seats ? "fail" : "warn";
    const who = seats ? `${seats} claude ${plural(seats, "persona", "personas")} here refuse` : "no persona here is a claude seat, but a claude spawn refuses";
    const pin = all.some((p) => p.includes(PIN_COMMAND)) ? { command: `${PIN_COMMAND}  (user-scope marketplace declaration + clone; enables nothing, touches no agent)` } : {};
    return [{ id: "cotal.plugin", status, fact: `the cotal plugin can't serve a claude seat (${all.length} ${plural(all.length, "problem", "problems")}) — ${who}: ${all[0]}`, items: all, ...pin }];
  }
  const admitted = channelAdmission(dirs);
  const how = "mode" in admitted && admitted.mode === "development"
    ? "loaded as a dev channel (personal plan: no organization allowlist; the startup watch answers claude's dev-channel prompt)"
    : "allowed by the organization's channel policy";
  const rows: Row[] = [{ id: "cotal.plugin", status: "ok", fact: `cotal plugin ${state!.version} at ${state!.sha.slice(0, 12)} (pinned), ${how}` }];
  if (state!.strayCache.length)
    rows.push({ id: "cotal.plugin", status: "warn", fact: `claude caches other cotal plugin copies (${state!.strayCache.map(tildeOf(ctx.home)).join(", ")}) — residue of a \`cotal setup\`/\`up\``, command: `rm -rf ${state!.strayCache.join(" ")}` });
  return rows;
}

export async function machineChecks(ctx: DoctorCtx): Promise<Row[]> {
  const sync: Array<[string, (c: DoctorCtx) => Row[] | Promise<Row[]>]> = [
    ["disk", checkDisk],
    ["node", checkNode],
    ["node-options", checkNodeOptions],
    ["env.space", checkEnvSpace],
    ["tmpdir", checkTmpdir],
    ["release", checkRelease],
    ["release.staging", checkReleaseStaging],
    ["release.count", checkReleaseCount],
    ["release.in-use", checkReleaseInUse],
    ["launcher", (c) => checkLauncher(c)],
    ["launchd.fleet", checkLaunchdFleet],
    ["launchd.web", checkLaunchdWeb],
    ["launchd.global", checkLaunchdGlobal],
    ["launchd.launcher", checkLaunchdLauncher],
    ["registry", checkRegistry],
    ["registry.leftover", checkRegistryLeftover],
    ["daemons.orphan", checkDaemonsOrphan],
    ["locks", checkMachineLocks],
    ["pins", checkPins],
    ["cmux", checkCmux],
    ["container.root", checkContainerRoot],
    ["container.apiserver", checkContainerApiserver],
    ["container.token", checkContainerToken],
    ["worktrees", checkWorktrees],
    ["cotal.plugin", checkCotalPlugin],
  ];
  const out = await Promise.all(sync.map(([id, f]) => guard(id, undefined, () => f(ctx))));
  return out.flat();
}

// ---- space rows ------------------------------------------------------------------------------------

/** The space's broker: its remote record's, else the local one. */
export function spaceServer(s: string): { server: string; remote?: RemoteMesh } {
  const remote = readRemoteMesh(s);
  return remote ? { server: remote.server, remote } : { server: localServer() };
}

function brokerAnswer(ctx: DoctorCtx, s: string, server: string, remote: boolean): Promise<BrokerAnswer> {
  let p = ctx.brokerAnswer.get(s);
  if (!p) {
    p = (async (): Promise<BrokerAnswer> => {
      const r = await capped(ctx.net.diagnose(server, remote ? 1500 : 800), ctx.capMs);
      if (!r.done) return { ok: false, capped: true };
      const t = r.value;
      const ok = (step: string) => t.steps.some((x) => x.step === step && x.outcome === "ok");
      const answered = remote ? ok("tcp") && (ok("tls") || t.tlsFirst === true) : ok("tcp") && ok("info");
      return answered ? { ok: true, trace: t } : { ok: false, trace: t, capped: false };
    })();
    ctx.brokerAnswer.set(s, p);
  }
  return p;
}

function managerAnswer(ctx: DoctorCtx, s: string, server: string): Promise<ManagerAnswer> {
  let p = ctx.managerAnswer.get(s);
  if (!p) {
    p = (async (): Promise<ManagerAnswer> => {
      try {
        const r = await capped(ctx.net.managerPs(s, server), ctx.capMs);
        return r.done ? { ok: true, agents: r.value } : { ok: false, why: `no answer in ${capWord(ctx.capMs)}` };
      } catch (e) {
        const msg = (e as Error).message;
        const word = reasonWord(msg);
        return { ok: false, why: word === "no answer" ? "no answer in 2s" : (word ?? reasonOf(strip(msg))) };
      }
    })();
    ctx.managerAnswer.set(s, p);
  }
  return p;
}

export async function checkBroker(ctx: DoctorCtx, s: string): Promise<Row[]> {
  if (ctx.offline) return [];
  const { server, remote } = spaceServer(s);
  const a = await brokerAnswer(ctx, s, server, !!remote);
  if (a.ok) {
    if (!remote) {
      const ms = a.trace.steps.filter((x) => x.outcome === "ok").reduce((n, x) => n + x.ms, 0);
      return [{ id: "broker", space: s, status: "ok", fact: `answers (${ms}ms)` }];
    }
    const parts = a.trace.steps.filter((x) => x.outcome === "ok" && x.step !== "info").map((x) => `${x.step} ${x.ms}ms`);
    return [{ id: "broker", space: s, status: "ok", fact: `answers over TLS (${parts.join(" · ")})` }];
  }
  const verdict = a.trace ? connectVerdict("unreachable", a.trace) : { word: "no answer", hint: `no answer in ${capWord(ctx.capMs)}` };
  if (remote) return [{ id: "broker", space: s, status: "fail", fact: `${server}: ${verdict.word} — ${verdict.hint}` }];
  if (ownManagers(ctx, s).length) return [{ id: "broker", space: s, status: "fail", fact: `${server}: ${verdict.word} — the manager here has no broker`, command: `paw status --space ${s}  (ensures the mesh)` }];
  if (server !== localServer() || ctx.env.PAW_SERVER?.trim()) return [{ id: "broker", space: s, status: "fail", fact: `${server}: ${verdict.word} — ${verdict.hint}` }];
  return [{ id: "broker", space: s, status: "ok", fact: "down — starts on the next paw command" }];
}

/** A tunneled space's WireGuard tunnel (src/broker-tunnel.ts): client binary, config mode/owner, the supervised
 *  processes of THIS home, restarts in the last hour, and (online) a verified broker greeting through it — then its
 *  gateway relay for sandboxed seats ({@link checkTunnelGateway}). */
export async function checkBrokerTunnel(ctx: DoctorCtx, s: string, rec: RemoteMesh): Promise<Row[]> {
  return [...(await checkTunnelClient(ctx, s, rec)), ...checkTunnelGateway(ctx, s, rec)];
}

/** The gateway relay (bin/paw-tunnel-gateway.mjs) beside a running tunnel, on a machine with Apple's `container`:
 *  running and listening on the vmnet gateway, or waiting for the bridge (no VM runs — fine), or failing. */
export function checkTunnelGateway(ctx: DoctorCtx, s: string, rec: RemoteMesh): Row[] {
  const id = "broker.tunnel.gateway";
  try {
    containerBin(ctx.env);
  } catch {
    return [];
  }
  const tunnelUp = ctx.procs().some((p) => p.cmd.startsWith("/bin/sh") && p.cmd.endsWith(`-c ${tunnelConfPath(s, ctx.pawHome)}`));
  if (!tunnelUp) return [];
  const procs = ctx.procs().filter((p) => p.cmd.endsWith(`--gateway-for ${tunnelConfPath(s, ctx.pawHome)}`));
  const relay = procs.filter((p) => !p.cmd.startsWith("/bin/sh"));
  if (!procs.some((p) => p.cmd.startsWith("/bin/sh")))
    return [{ id, space: s, status: "fail", fact: "the tunnel runs without its gateway relay — sandboxed seats can't reach the broker", command: `paw status --space ${s}  (starts it; the keeper tick does too)` }];
  if (!relay.length) return [{ id, space: s, status: "fail", fact: "the gateway relay is between restarts — it keeps exiting", command: `paw mesh log ${s}` }];
  let st: { bound?: string | null; subnet?: string | null; why?: string | null } = {};
  try {
    st = JSON.parse(readFileSync(gatewayStatePath(s, ctx.pawHome), "utf8"));
  } catch {
    return [{ id, space: s, status: "ok", fact: `relay pid ${relay[0]!.pid} starting (no state yet)` }];
  }
  if (st.bound) return [{ id, space: s, status: "ok", fact: `${st.bound} → 127.0.0.1:${new URL(rec.server).port} for sandboxed seats (VM subnet ${st.subnet} only), relay pid ${relay[0]!.pid}` }];
  const waiting = /^waiting for /.test(st.why ?? "");
  return [{ id, space: s, status: waiting ? "ok" : "fail", fact: `relay pid ${relay[0]!.pid} not listening — ${st.why ?? "no reason recorded"}`, ...(waiting ? {} : { command: `paw mesh log ${s}` }) }];
}

async function checkTunnelClient(ctx: DoctorCtx, s: string, rec: RemoteMesh): Promise<Row[]> {
  const tilde = tildeOf(ctx.home);
  const id = "broker.tunnel";
  let spec: ReturnType<typeof tunnelSpec>;
  try {
    spec = tunnelSpec(rec);
  } catch (e) {
    return [{ id, space: s, status: "fail", fact: strip((e as Error).message), items: whole((e as Error).message) }];
  }
  const sig = `-c ${tunnelConfPath(s, ctx.pawHome)}`;
  const procs = ctx.procs().filter((p) => p.cmd.endsWith(sig));
  const supervisor = procs.filter((p) => p.cmd.startsWith("/bin/sh"));
  const client = procs.filter((p) => !p.cmd.startsWith("/bin/sh"));
  const log = tilde(tunnelLogPath(s, ctx.pawHome));
  const up = ownManagers(ctx, s).length > 0 || mailboxProcs(ctx, s).length > 0;
  const where = `127.0.0.1:${spec.port} → ${rec.tunnel!.target}`;
  if (!supervisor.length) {
    if (!up) return [{ id, space: s, status: "ok", fact: `${where}: down with the space — starts with it` }];
    return [{ id, space: s, status: "fail", fact: `${where}: NOT running while the space's daemons are up — its agents have no broker`, command: `paw status --space ${s}  (starts it; the keeper tick does too)` }];
  }
  if (!client.length) return [{ id, space: s, status: "fail", fact: `${where}: supervisor pid ${supervisor[0]!.pid} is between restarts — wireproxy keeps exiting`, command: `paw mesh log ${s}  (key-redacted tail of ${log})` }];
  const restarts = recentRestarts(s, ctx.now, ctx.pawHome);
  const pids = `wireproxy pid ${client.map((p) => p.pid).join(",")}, supervised`;
  const churn = restarts ? `, ${restarts} restart${restarts === 1 ? "" : "s"} in the last hour` : "";
  if (ctx.offline) return [{ id, space: s, status: restarts >= 3 ? "warn" : "ok", fact: `${where}: ${pids}${churn}`, ...(restarts >= 3 ? { command: `paw mesh log ${s}  (key-redacted tail of ${log})` } : {}) }];
  const probe = await probeTunnel(spec.port, spec.servername, ctx.capMs);
  if (!probe.ok) return [{ id, space: s, status: "fail", fact: `${where}: ${pids}${churn} — ${probe.why}`, command: `paw mesh log ${s}  (key-redacted tail of ${log})` }];
  return [{
    id,
    space: s,
    status: restarts >= 3 ? "warn" : "ok",
    fact: `${where}: answers, TLS verified as ${spec.servername} (INFO ${probe.infoMs}ms · TLS ${probe.tlsMs}ms), ${pids}${churn}`,
    ...(restarts >= 3 ? { command: `paw mesh log ${s}  (key-redacted tail of ${log})` } : {}),
  }];
}

/** What the keeper's broker link probes measured (src/broker-link.ts): last hour + 24h, failures by kind, slow, p90.
 *  A file read only — offline too. No data says why, never a 0. */
export function checkBrokerLink(ctx: DoctorCtx, s: string): Row[] {
  const id = "broker.link";
  // "Runs here" = a manager or mailbox of THIS home — the keeper's own test (src/global.ts linkProbeKeeper). A mailbox
  // whose home can't be read is the mailbox row's ✕, not counted here.
  const ownMailbox = mailboxProcs(ctx, s).some((p) => {
    try {
      return sameHome(mailboxOwnerHome(p.cmd, () => ctx.sh.psEnv(p.pid)), ctx.pawHome);
    } catch {
      return false;
    }
  });
  const used = ownManagers(ctx, s).length > 0 || ownMailbox;
  let store: ReturnType<typeof readLinkStore>;
  try {
    store = readLinkStore(s, ctx.pawHome);
  } catch (e) {
    return [{ id, space: s, status: "fail", fact: strip((e as Error).message), items: [linkProbePath(s, ctx.pawHome)] }];
  }
  const j = judgeLink(store, ctx.now, used);
  return [{ id, space: s, status: j.status, fact: j.fact, ...(j.status !== "ok" ? { command: `paw mesh probe ${s} --n 20  (an on-demand soak of the same handshake)` } : {}) }];
}

export function checkSigner(ctx: DoctorCtx, s: string, rec: RemoteMesh): Row[] {
  const tilde = tildeOf(ctx.home);
  const auth = join(rec.root, ".cotal", "auth", "auth.json");
  if (existsSync(auth)) {
    const mode = statSync(auth).mode & 0o777;
    if (mode & 0o077) {
      return [{
        id: "signer",
        space: s,
        status: "warn",
        fact: `auth.json is ${mode.toString(8).padStart(4, "0")} — a bearer secret readable by others`,
        items: [auth],
        fix: { action: "chmod 600 it", run: async () => {
          if (!(statSync(auth).mode & 0o077)) return `${tilde(auth)} is 0600 now — left alone`;
          chmodSync(auth, 0o600);
          return `chmod 600 ${tilde(auth)}`;
        } },
      }];
    }
  }
  try {
    checkSignerRoot(s, rec.root);
  } catch (e) {
    return [{ id: "signer", space: s, status: "fail", fact: strip((e as Error).message), items: whole((e as Error).message) }];
  }
  return [{ id: "signer", space: s, status: "ok", fact: existsSync(auth) ? `${tilde(auth)} (0600)` : `${tilde(join(rec.root, ".cotal", "auth"))} (split layout)` }];
}

export function checkName(ctx: DoctorCtx, s: string, rec: RemoteMesh): Row[] {
  if (rec.human) return [{ id: "name", space: s, status: "ok", fact: `you are "${rec.human}" there` }];
  return [{
    id: "name",
    space: s,
    status: "warn",
    fact: `you are "you" there — a shared broker needs one name per machine`,
    command: `paw mesh set ${s} --as ${ctx.host}  (running daemons keep the old name until a restart)`,
  }];
}

/** Why a manager doesn't answer, from its own log (read-only); undefined when the log names no cause. */
function managerLogCause(s: string): string | undefined {
  const path = managerLogPath(s);
  if (!existsSync(path)) return "no manager.log";
  const tail = withoutBenignWarnings(readFileSync(path, "utf8").split("\n").slice(-50).join("\n"));
  if (/already serves space/.test(tail)) return "another manager serves this space";
  const { reason } = classifyManagerFailure(tail);
  // A hung manager's log is often healthy: say nothing, never "a failure" nobody logged.
  return reason === "an unrecognised failure" ? undefined : reason;
}

/** `release <id>` / `checkout <root>`; undefined when the command line names neither. */
const releaseOfCmd = (cmd: string): string | undefined => {
  const id = /\/releases\/([^/\s]+)\/bin\/cotald\.ts/.exec(cmd)?.[1];
  if (id) return `release ${id}`;
  const root = /(\S+)\/bin\/cotald\.ts/.exec(cmd)?.[1];
  return root ? `checkout ${root}` : undefined;
};

/** Another PAW_HOME's manager on this space: a fact, never a command (a restart from here would bounce the wrong fleet). */
function foreignManagerRow(ctx: DoctorCtx, s: string, p: Proc & { home?: string }, oursToo: boolean): Row {
  const who = p.home !== undefined ? `PAW_HOME ${tildeOf(ctx.home)(p.home)}` : "a PAW_HOME doctor can't read (no release path, no environment)";
  const fact = oursToo ? `pid ${p.pid} belongs to ${who} — two managers on one space fight for the lease` : `pid ${p.pid} belongs to ${who}, not this one — run doctor there to check it`;
  return { id: "manager", space: s, status: "warn", fact, items: [`${p.pid} ${p.cmd}`] };
}

export async function checkManager(ctx: DoctorCtx, s: string): Promise<Row[]> {
  const { ours: procs, others } = splitManagers(ctx, s);
  const base = { id: "manager", space: s };
  const foreign = others.map((p) => foreignManagerRow(ctx, s, p, procs.length > 0));
  if (!procs.length) return foreign.length ? foreign : [await noManagerRow(ctx, s)];
  return [...(await checkOwnManager(ctx, s, procs)), ...foreign];
}

/**
 * No manager of this home: the problems view's own manager-down rule (src/problems.ts classify over
 * live.json), so `paw doctor` and `paw status --problems` never disagree about a space whose agents were live.
 */
async function noManagerRow(ctx: DoctorCtx, s: string): Promise<Row> {
  const base = { id: "manager", space: s };
  const [{ classify: classifyProblems }, { readLiveRecord }] = await Promise.all([import("./problems.ts"), import("./boot-live.ts")]);
  const live = readLiveRecord(s);
  const [p] = classifyProblems(
    { space: s, machine: ctx.host, ...(live ? { live } : {}), managerDown: true, rows: [], sleep: new Map(), wedges: new Map(), asks: [], gone: new Set(), ownedHere: () => true },
    ctx.now,
  );
  if (!p) return { ...base, status: "ok", fact: "not running here — starts on the next paw command" };
  return { ...base, status: "fail", fact: p.fact, items: live!.names, ...(p.primary ? { command: p.primary.cmd } : {}) };
}

async function checkOwnManager(ctx: DoctorCtx, s: string, procs: Proc[]): Promise<Row[]> {
  const base = { id: "manager", space: s };
  if (procs.length > 1) return [{ ...base, status: "fail", fact: `${procs.length} managers serve ${s} (pids ${procs.map((p) => p.pid).join(", ")}) — they fight for the lease`, items: procs.map((p) => `${p.pid} ${p.cmd}`), command: fullRestart(s) }];
  const p = procs[0]!;
  const argv0 = basename(p.cmd.split(/\s+/)[0]!);
  if (argv0 === "bun") return [{ ...base, status: "fail", fact: `pid ${p.pid} runs under bun — node-pty breaks every agent`, command: fullRestart(s) }];
  // A segment that can't be read is left out, never filled with a placeholder.
  const head = [`pid ${p.pid}`, runtimeOfCommands([p.cmd]), releaseOfCmd(p.cmd)].filter((x): x is string => x !== undefined).join(" · ");
  if (ctx.offline) return [{ ...base, status: "ok", fact: `${head} · answer not checked (--offline)` }];
  const a = await managerAnswer(ctx, s, spaceServer(s).server);
  if (a.ok) return [{ ...base, status: "ok", fact: `${head} · answers (${a.agents.length} ${plural(a.agents.length, "agent", "agents")})` }];
  const cause = managerLogCause(s);
  return [{ ...base, status: "fail", fact: `${head} · isn't answering (${a.why}${cause ? `; log: ${cause}` : ""})${keeperStreak(ctx, s, p.pid)}`, command: fullRestart(s) }];
}

/** How long the keeper's hang watch (src/hangwatch.ts) has had no answer from this manager; empty when it has no streak for it. */
function keeperStreak(ctx: DoctorCtx, s: string, pid: number): string {
  const h = readHangState(s, ctx.pawHome);
  if (!h || !h.pids.includes(pid) || ctx.now - h.lastProbe > HANG_STALE_MS) return "";
  return ` · keeper: no answer for ${spanText(ctx.now - h.since)}, ${h.misses} ${plural(h.misses, "probe", "probes")}${h.alertedAt !== undefined ? ", reported" : ""}`;
}

export function checkManagerTmpdir(ctx: DoctorCtx, s: string): Row[] {
  const rows: Row[] = [];
  for (const p of ownManagers(ctx, s)) {
    const env = ctx.sh.psEnv(p.pid);
    if (env === undefined) continue; // exited since the snapshot
    const tmp = /(?:^| )TMPDIR=(\S+)/.exec(env.startsWith(p.cmd) ? env.slice(p.cmd.length) : env)?.[1];
    if (tmp !== undefined && sameHome(tmp, durableTmpPath())) continue;
    rows.push({
      id: "manager.tmpdir",
      space: s,
      status: "warn",
      fact: `manager pid ${p.pid} runs with ${tmp === undefined ? "no TMPDIR" : `TMPDIR=${tmp}`} — a disk-full purge strands every seat`,
      command: fullRestart(s),
    });
  }
  return rows;
}

export function checkUi(ctx: DoctorCtx, s: string): Row[] {
  const procs = ownManagers(ctx, s);
  if (runtimeOfCommands(procs.map((p) => p.cmd)) !== "tmux") return [];
  const own = ctx.env.TMUX_TMPDIR?.trim();
  if (own) return [{ id: "ui", space: s, status: "warn", fact: `your shell sets TMUX_TMPDIR=${own}; paw's sessions are on the default socket`, command: "unset TMUX_TMPDIR" }];
  if (!ctx.sh.tmuxHasSession(`cotal-${s}`)) return [{ id: "ui", space: s, status: "warn", fact: `no cotal-${s} session on the default tmux socket — paw attach can't find the agents` }];
  return [{ id: "ui", space: s, status: "ok", fact: `tmux session cotal-${s} on the default socket` }];
}

function sleepingIn(ctx: DoctorCtx, s: string): number {
  return existsSync(join(spaceDir(ctx, s), "sleep")) ? listSleeping(s).length : 0;
}

export function checkMailbox(ctx: DoctorCtx, s: string): Row[] {
  const tilde = tildeOf(ctx.home);
  const rows: Row[] = [];
  const procs = mailboxProcs(ctx, s);
  const ours: Proc[] = [];
  const theirs: Array<{ p: Proc; owner: string }> = [];
  for (const p of procs) {
    // A gone home's mailbox is daemons.orphan's row: one fact, one place.
    if (orphanOf(p.cmd)) continue;
    let owner: string;
    try {
      owner = mailboxOwnerHome(p.cmd, () => ctx.sh.psEnv(p.pid));
    } catch {
      rows.push({ id: "mailbox", space: s, status: "fail", fact: `pid ${p.pid}: can't tell which PAW_HOME it belongs to (no --home, environment unreadable)`, items: [`${p.pid} ${p.cmd}`] });
      continue;
    }
    if (sameHome(owner, ctx.pawHome)) ours.push(p);
    else theirs.push({ p, owner });
  }
  for (const p of ours) rows.push({ id: "mailbox", space: s, status: "ok", fact: `pid ${p.pid}, this PAW_HOME` });
  // Another home's mailbox is a conflict only when this home runs daemons on the space too.
  const oursHere = ours.length > 0 || ownManagers(ctx, s).length > 0;
  for (const { p, owner } of theirs) {
    const base = { id: "mailbox", space: s, items: [`${p.pid} ${p.cmd}`] };
    if (!oursHere) {
      rows.push({ ...base, status: "warn", fact: `pid ${p.pid} belongs to PAW_HOME ${tilde(owner)}, not this one — run doctor there to check it` });
      continue;
    }
    // Never `paw down` here: it stops the space's manager by signature, whichever home owns it. The
    // mailbox to stop is the test home's: theirs from ~/.paw, ours from a test home.
    const target = ctx.defaultHome || !ours.length ? { pid: p.pid, whose: "that home's" } : { pid: ours[0]!.pid, whose: "this test home's" };
    rows.push({
      ...base,
      status: "fail",
      fact: `pid ${p.pid} belongs to PAW_HOME ${tilde(owner)} — two homes on one space mint two "you" peers`,
      command: `kill ${target.pid}  (${target.whose} "you" mailbox; touches no agent)`,
    });
  }
  if (procs.length) return rows;
  const { ours: managers, others } = splitManagers(ctx, s);
  const asleep = sleepingIn(ctx, s);
  if (!managers.length && !asleep) return [{ id: "mailbox", space: s, status: "ok", fact: "not running (nothing needs it)" }];
  const wakes = asleep ? ` (and wakes of ${asleep} sleeping ${plural(asleep, "agent", "agents")})` : "";
  const row: Row = { id: "mailbox", space: s, status: "warn", fact: `no mailbox — replies to you${wakes} have no host` };
  // Another home's manager serves this space name: a mailbox from here would be a second "you" on its mesh.
  if (others.length) return [{ ...row, skipped: `another PAW_HOME's manager serves ${s} (pid ${others.map((p) => p.pid).join(", ")})` }];
  return [{
    ...row,
    fix: {
      action: "start it (adopt-or-spawn from the pinned release; touches no agent)",
      run: async () => {
        const fresh = gatherCtx({ ...ctx, offline: ctx.offline, spaces: ctx.spaces, sh: ctx.sh, net: ctx.net });
        const up = mailboxProcs(fresh, s)[0];
        if (up) return `mailbox pid ${up.pid} is up now — left alone`;
        daemonRoot(); // fail loud when no release is pinned, before ensureMailbox would only warn
        ctx.ensureMailbox(s);
        for (let i = 0; i < 15; i++) {
          const seen = mailboxProcs(gatherCtx({ ...ctx, offline: ctx.offline, spaces: ctx.spaces, sh: ctx.sh, net: ctx.net }), s)[0];
          if (seen) return `started the "you" mailbox (pid ${seen.pid})`;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error(`the mailbox didn't come up — see ${tilde(join(spaceDir(ctx, s), "mailbox.log"))}`);
      },
    },
  }];
}

export async function checkPresence(ctx: DoctorCtx, s: string): Promise<Row[]> {
  const { server, remote } = spaceServer(s);
  if (ctx.offline || remote || !ownManagers(ctx, s).length) return [];
  const b = await brokerAnswer(ctx, s, server, false);
  if (!b.ok) return [];
  const command = `free disk first, then ${fullRestart(s)}`;
  const r = await capped(ctx.net.presence(s, server, 1500), ctx.capMs);
  if (!r.done) return [{ id: "presence", space: s, status: "fail", fact: `presence writes time out (no answer in ${capWord(ctx.capMs)}) — agents can't come online`, command }];
  const h = r.value;
  if (h.kind === "ok") return [{ id: "presence", space: s, status: "ok", fact: "presence writes land" }];
  if (h.kind === "latched") return [{ id: "presence", space: s, status: "fail", fact: "presence writes time out (latched) — agents can't come online", command }];
  if (h.kind === "not-permitted") {
    const { probeRefusedLine } = await import("./presence-health.ts");
    const line = probeRefusedLine(h.message, "paw doctor");
    return [{ id: "presence", space: s, status: "fail", fact: strip(line), items: whole(line) }];
  }
  if (h.kind === "no-bucket") return [{ id: "presence", space: s, status: "warn", fact: "presence probe: no presence bucket on the broker yet" }];
  return [{ id: "presence", space: s, status: "warn", fact: `presence probe: ${reasonOf(h.message)}` }];
}

/** cotal 0.111+ managers refuse issued stores from before bounded retention: a restart would leave the space with none. */
export async function checkIssuedStores(ctx: DoctorCtx, s: string): Promise<Row[]> {
  if (ctx.offline) return [];
  const { server, remote } = spaceServer(s);
  const b = await brokerAnswer(ctx, s, server, !!remote);
  if (!b.ok) return [];
  let r;
  try {
    r = await capped(ctx.net.issuedStores(s, server), ctx.capMs);
  } catch (e) {
    return [{ id: "issued-stores", space: s, status: "fail", fact: `issued stores unreadable — a manager start refuses until they read: ${strip((e as Error).message)}` }];
  }
  if (!r.done) return [{ id: "issued-stores", space: s, status: "fail", fact: `issued stores unreadable (no answer in ${capWord(ctx.capMs)}) — a manager start refuses until they read` }];
  const stale = r.value.filter((x) => x.state === "before-retention").map((x) => x.stream);
  if (stale.length) {
    const { issuedStoreRefusal } = await import("./issued-stores.ts");
    const msg = issuedStoreRefusal(s, stale);
    return [{ id: "issued-stores", space: s, status: "fail", fact: strip(msg), items: whole(msg) }];
  }
  const absent = r.value.filter((x) => x.state === "absent").length;
  return [{ id: "issued-stores", space: s, status: "ok", fact: absent === 2 ? "no issued stores yet (a manager creates them bounded)" : "issued stores have bounded retention" }];
}

/** A remote broker's renewal lease and delivery daemon, read off the mesh KV. */
export async function checkBrokerRenewal(ctx: DoctorCtx, s: string, rec: RemoteMesh): Promise<Row[]> {
  if (ctx.offline) return [];
  const b = await brokerAnswer(ctx, s, rec.server, true);
  if (!b.ok) return [];
  let r;
  try {
    r = await capped(ctx.net.brokerLeases(s, rec.server), ctx.capMs);
  } catch (e) {
    return [{ id: "broker.renewal", space: s, status: "fail", fact: `the broker's lease rows are unreadable: ${strip((e as Error).message)}` }];
  }
  if (!r.done) return [{ id: "broker.renewal", space: s, status: "fail", fact: `the broker's lease rows are unreadable (no answer in ${capWord(ctx.capMs)})` }];
  const { judgeLeases } = await import("./broker-creds.ts");
  return [{ id: "broker.renewal", space: s, ...judgeLeases(s, ctx.now, r.value, rec.flyApp !== undefined) }];
}

/** A remote broker's own daemon creds: last re-sign and remaining life, read on the box over `fly ssh`. */
export async function checkBrokerCreds(ctx: DoctorCtx, s: string, rec: RemoteMesh): Promise<Row[]> {
  if (ctx.offline) return [];
  if (!rec.flyApp)
    return [{
      id: "broker.creds",
      space: s,
      status: "warn",
      fact: "the broker's daemon creds are not checked — no Fly app recorded for its box",
      command: `paw mesh set ${s} --fly-app <app>  (the Fly app that runs ${rec.server})`,
    }];
  const { judgeBrokerAuth } = await import("./broker-creds.ts");
  try {
    return [{ id: "broker.creds", space: s, ...judgeBrokerAuth(s, rec.flyApp, ctx.now, await ctx.net.brokerAuth(rec.flyApp, s)) }];
  } catch (e) {
    return [{ id: "broker.creds", space: s, status: "fail", fact: `can't read the broker's daemon creds on Fly app ${rec.flyApp}: ${strip((e as Error).message)}` }];
  }
}

/** Reasons doctor shows in its own rows (agents.folder, sleep — they work --offline), left out of `agents`. */
const OWN_ROW_REASONS = new Set<string>(["manager-down", "manager-hung", "folder-gone", "wake-failed", "sleep-corrupt"]);

/**
 * The agents of a space with an answering manager, read by the problems view itself (src/problems.ts):
 * dead, stuck, asleep with mail, offline on another machine, idle with background work. Doctor detects
 * none of these on its own; the operator acts on them in `paw top --problems`.
 */
export async function checkAgents(ctx: DoctorCtx, s: string): Promise<Row[]> {
  if (ctx.offline || !ownManagers(ctx, s).length) return [];
  const a = await managerAnswer(ctx, s, spaceServer(s).server);
  if (!a.ok) return []; // the manager row says why
  const base = { id: "agents", space: s };
  const view = `paw status --problems --space ${s}`;
  const ms = ctx.capMs * 4;
  const r = await capped(ctx.net.problems(s), ms).catch((e: Error) => ({ done: true as const, error: e }));
  if (!r.done) return [{ ...base, status: "warn", fact: `couldn't read its agents (no answer in ${capWord(ms)})`, command: view }];
  if ("error" in r) return [{ ...base, status: "warn", fact: `couldn't read its agents: ${await problemError(r.error.message)}`, command: view }];
  const read = r.value.spaces.find((x) => x.space === s);
  if (!read) return []; // the manager went away between the probes: the manager row tells
  if (read.read === "error") return [{ ...base, status: "warn", fact: `couldn't read its agents: ${read.error}`, command: view }];
  const ps = r.value.problems.filter((p) => !OWN_ROW_REASONS.has(p.reason));
  const notRead = r.value.errors.map((e) => `not read: ${strip(e)}`);
  if (!ps.length) {
    if (notRead.length) return [{ ...base, status: "warn", fact: `none dead, stuck or holding mail — but ${notRead.length} ${plural(notRead.length, "read", "reads")} failed`, items: notRead, command: view }];
    return [{ ...base, status: "ok", fact: "none dead, stuck or holding mail" }];
  }
  const { GROUPS } = await import("./problems.ts");
  const groups = GROUPS.map((g) => [g.title.toLowerCase(), ps.filter((p) => p.group === g.group).map((p) => p.name)] as const).filter(([, ns]) => ns.length > 0);
  const names = (ns: readonly string[]): string => `${ns.slice(0, 3).join(", ")}${ns.length > 3 ? ` +${ns.length - 3}` : ""}`;
  return [{
    ...base,
    status: ps.some((p) => p.group === "dead") ? "fail" : "warn",
    fact: `${ps.length} ${plural(ps.length, "needs", "need")} you — ${groups.map(([t, ns]) => `${ns.length} ${t}: ${names(ns)}`).join(" · ")}`,
    items: [...ps.map((p) => `${p.name}: ${p.fact}${p.primary ? ` → ${p.primary.cmd}` : ""}`), ...notRead],
    command: `paw top --problems --space ${s}  (runs an action only on your key and y/N)`,
  }];
}

const problemError = async (msg: string): Promise<string> => (await import("./problems.ts")).errorText(msg);

export async function checkAgentsFolder(ctx: DoctorCtx, s: string): Promise<Row[]> {
  const files = personaFiles(ctx, s);
  if (!files.length) return [];
  let live = new Set<string>();
  if (!ctx.offline && ownManagers(ctx, s).length) {
    const a = await managerAnswer(ctx, s, spaceServer(s).server);
    if (a.ok) live = new Set(a.agents);
  }
  const gone: Array<{ name: string; folder: string }> = [];
  let counted = 0;
  for (const { name, file } of files) {
    const p = unlessRefused(() => readPersonaFact(file, name)); // a refused one is the personas.cwd row's
    if (!p || p.teleported) continue;
    counted++;
    const w = classify(p);
    if (w.kind === "folder-gone" && !live.has(name)) gone.push({ name, folder: w.folder });
  }
  if (!counted) return [];
  if (!gone.length) return [{ id: "agents.folder", space: s, status: "ok", fact: `${counted} ${plural(counted, "agent", "agents")}, every folder present` }];
  const wt = gone.filter((g) => g.folder.includes("/.claude/worktrees/")).length;
  return [{
    id: "agents.folder",
    space: s,
    status: "warn",
    fact: `${gone.length} ${plural(gone.length, "agent's folder is", "agents' folders are")} gone${wt ? ` (${wt} under .claude/worktrees)` : ""} — paw status shows ${plural(gone.length, "it", "them")} ⚠`,
    items: gone.map((g) => `paw rm ${g.name}#${s}   (${tildeOf(ctx.home)(g.folder)})`),
    command: `paw rm <name>#${s}  (transcript kept) — --verbose lists each`,
  }];
}

/** Personas still on the legacy `cwd:` key (src/persona-cwd-gate.ts): held by an older daemon, or too ambiguous to move. */
export function checkPersonaCwd(ctx: DoctorCtx, s: string): Row[] {
  const files = legacyCwdFiles(spaceDir(ctx, s));
  if (!files.length) return [];
  const tilde = tildeOf(ctx.home);
  const blockers = blockersOf(s, ctx.procs().flatMap((p) => legacyCwdDaemon(p.pid, p.cmd, ctx.pawHome) ?? []));
  if (blockers.length) {
    return [{
      id: "personas.cwd",
      space: s,
      status: "fail",
      fact: `${files.length} ${plural(files.length, "persona still says", "personas still say")} \`cwd:\` — ${blockers.length} daemon(s) from before pawCwd read ${plural(files.length, "it", "them")}`,
      items: [...blockers.map((d) => `pid ${d.pid} (${tilde(d.root)}) — ${endCommand(d)}`), ...files.map(tilde)],
      command: endCommand(blockers[0]!),
    }];
  }
  const refused = files.flatMap((f) => {
    try {
      migratePersonaCwdText(readFileSync(f, "utf8"), tilde(f));
      return [];
    } catch (e) {
      return [strip((e as Error).message)];
    }
  });
  if (!refused.length) return [{ id: "personas.cwd", space: s, status: "warn", fact: `${files.length} ${plural(files.length, "persona still says", "personas still say")} \`cwd:\` — the next paw command moves ${plural(files.length, "it", "them")} to \`pawCwd:\``, items: files.map(tilde) }];
  return [{
    id: "personas.cwd",
    space: s,
    status: "fail",
    fact: `${refused.length} ${plural(refused.length, "persona", "personas")} can't move from \`cwd:\` to \`pawCwd:\` — paw refuses ${plural(refused.length, "that agent", "those agents")} until fixed by hand`,
    items: refused,
    command: "edit each named file: keep the one folder line, as `pawCwd:`",
  }];
}

/** Personas whose claudeArgs no plugin-channel launch accepts (src/persona-channels.ts): the redundant dev flag paw drops
 *  on the next run, and every other channel or flag that refuses the agent at spawn. */
export function checkPersonaChannels(ctx: DoctorCtx, s: string): Row[] {
  const tilde = tildeOf(ctx.home);
  const found = spacePersonaFiles(spaceDir(ctx, s)).flatMap((f) => {
    try {
      const findings = channelFindings(readFileSync(f, "utf8"), tilde(f));
      const refusal = channelRefusal(findings, tilde(f));
      return refusal || findings.redundant ? [{ f, refusal, redundant: findings.redundant }] : [];
    } catch (e) {
      return [{ f, refusal: strip((e as Error).message), redundant: false }];
    }
  });
  const refused = found.flatMap((x) => (x.refusal ? [strip(x.refusal)] : []));
  if (refused.length)
    return [{
      id: "personas.channels",
      space: s,
      status: "fail",
      fact: `${refused.length} ${plural(refused.length, "agent's", "agents'")} claudeArgs carry a channel or flag the plugin-channel launch refuses — ${plural(refused.length, "it doesn't", "they don't")} start`,
      items: refused,
      command: "edit each named persona's claudeArgs",
    }];
  if (found.length)
    return [{ id: "personas.channels", space: s, status: "warn", fact: `${found.length} ${plural(found.length, "persona's", "personas'")} claudeArgs still carry \`--dangerously-load-development-channels server:cotal\` — the next paw command drops it`, items: found.map((x) => tilde(x.f)) }];
  return [];
}

export function checkFrozen(ctx: DoctorCtx, s: string): Row[] {
  const copies: Array<{ name: string; to: string; at?: string; folder?: string; pin?: string; written?: number }> = [];
  for (const { name, file } of personaFiles(ctx, s)) {
    const t = readTeleported(file);
    if (!t) continue;
    const pin = readResumeId(file);
    const path = pin ? transcriptPath(pin, personaTranscriptRoots(file)) : undefined;
    const written = path ? statSync(path).mtimeMs : undefined;
    const p = unlessRefused(() => readPersonaFact(file, name));
    copies.push({ name, to: t.to, ...(t.at ? { at: t.at } : {}), ...((t.cwd ?? p?.cwd) ? { folder: t.cwd ?? p?.cwd } : {}), ...(pin ? { pin } : {}), ...(written !== undefined ? { written } : {}) });
  }
  if (!copies.length) return [];
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
  const split = copies.filter((c) => c.at && c.written !== undefined && c.written > Date.parse(c.at));
  if (!split.length) {
    const shown = copies.slice(0, 2).map((c) => `${c.name} → ${c.to}`);
    const more = copies.length > 2 ? `, +${copies.length - 2}` : "";
    return [{ id: "frozen", space: s, status: "ok", fact: `${copies.length} teleported away (${shown.join(", ")}${more}) — none written here since`, items: copies.map((c) => `${c.name} → ${c.to}${c.at ? ` at ${c.at}` : ""}`) }];
  }
  return split.map((c) => ({
    id: "frozen",
    space: s,
    status: "warn" as const,
    fact: `${c.name} → ${c.to} (${day(Date.parse(c.at!))}), but its session ${c.pin!.slice(0, 8)} was written here ${day(c.written!)} — one session continued on two machines`,
    items: [`${c.name} resume=${c.pin} teleportedAt=${c.at} transcript mtime=${new Date(c.written!).toISOString()}`],
    command: `paw teleport ${c.name}#${s} --back  — or paw adopt ${c.folder ? tildeOf(ctx.home)(c.folder) : "<folder>"}, which makes ${localNameFor(s, c.name)} here (your call)`,
  }));
}

export function checkSleep(ctx: DoctorCtx, s: string): Row[] {
  if (!existsSync(join(spaceDir(ctx, s), "sleep"))) return [];
  const { records, bad } = scanRecords(s, ".json");
  const rows: Row[] = [];
  for (const b of bad) rows.push({ id: "sleep", space: s, status: "fail", fact: `sleep record corrupt: ${b.split(":")[0]}`, items: [join(spaceDir(ctx, s), "sleep", b.split(":")[0]!)] });
  const failed = records.filter((r) => r.lastError);
  if (failed.length) {
    rows.push({
      id: "sleep",
      space: s,
      status: "warn",
      fact: `wake failed: ${failed.map((r) => `${r.name} (${r.wakeFailures ?? 1}×)`).join(", ")}`,
      items: failed.map((r) => `${r.name}: ${r.lastError}`),
      command: `paw start ${failed.map((r) => r.name).join(" ")} --space ${s}`,
    });
  }
  if (records.length && !failed.length) {
    const names = records.map((r) => r.name).sort();
    const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? `, +${names.length - 3}` : "");
    rows.push({ id: "sleep", space: s, status: "ok", fact: `${records.length} asleep (${shown})`, items: names });
  }
  return rows;
}

/** human-inbox.ts's ledger shape, read without loading the inbox module (it pulls the whole spawn path in). */
function readInboxLedger(dir: string): Array<{ uid: string; pid: number }> {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      const file = join(dir, f);
      const v = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown; server?: unknown; channels?: unknown; startedAt?: unknown };
      if (typeof v.pid !== "number" || typeof v.server !== "string" || !Array.isArray(v.channels) || typeof v.startedAt !== "number")
        throw new Error(`${file} is not a chat-inbox ledger entry {pid, server, channels, startedAt}`);
      return { uid: f.slice(0, -".json".length), pid: v.pid };
    });
}

/** A remote space's chat inboxes (`paw chat` provisions its own there; a local space has none). */
export function checkChatInboxes(ctx: DoctorCtx, s: string): Row[] {
  const dir = join(spaceDir(ctx, s), "chat-inboxes");
  if (!existsSync(dir) || !readRemoteMesh(s)) return [];
  const ledger = readInboxLedger(dir);
  if (!ledger.length) return [];
  const dead = ledger.filter((e) => !pidAlive(e.pid));
  if (!dead.length) return [{ id: "chat-inboxes", space: s, status: "ok", fact: `${ledger.length} chat ${plural(ledger.length, "inbox", "inboxes")}, all held by running chats` }];
  const row: Row = {
    id: "chat-inboxes",
    space: s,
    status: "warn",
    fact: `${dead.length} chat ${plural(dead.length, "inbox", "inboxes")} left on the broker by dead chats (${plural(dead.length, "pid", "pids")} ${dead.map((e) => e.pid).join(", ")})`,
    items: dead.map((e) => join(dir, `${e.uid}.json`)),
  };
  if (ctx.offline) return [{ ...row, skipped: "(--offline)" }];
  return [{
    ...row,
    fix: {
      action: "retire them (what the next paw chat does)",
      run: async () => {
        const r = await capped(ctx.net.sweep(s), 8000);
        if (!r.done) throw new Error("the sweep didn't finish in 8s");
        // A ✓ only for a sweep that left no dead chat's inbox behind.
        const left = existsSync(dir) ? readInboxLedger(dir).filter((e) => !pidAlive(e.pid)) : [];
        if (left.length) throw new Error(`retired ${r.value.retired.length}, but ${left.length} dead ${plural(left.length, "chat's inbox is", "chats' inboxes are")} still on the ledger (${plural(left.length, "pid", "pids")} ${left.map((e) => e.pid).join(", ")})`);
        return `retired ${r.value.retired.length}${r.value.skipped.length ? `, ${r.value.skipped.length} held by running chats` : ""}`;
      },
    },
  }];
}

export function checkEmpty(ctx: DoctorCtx, s: string): Row[] {
  if (s === DEFAULT_SPACE || personaFiles(ctx, s).length || readRemoteMesh(s)) return [];
  if (ctx.readMeshRegistry().entries.some((e) => e.space === s)) return [];
  if (spacesInArgv(ctx.listing()).has(s)) return [];
  return [{
    id: "empty",
    space: s,
    status: "warn",
    fact: "nothing lives here — no agents, no daemons, no mesh record (a mistyped space?)",
    command: `rm -r ${tildeOf(ctx.home)(spaceDir(ctx, s))}  (doctor never deletes a space)`,
  }];
}

export async function spaceChecks(ctx: DoctorCtx, s: string): Promise<Row[]> {
  let rec: RemoteMesh | undefined;
  try {
    rec = readRemoteMesh(s);
  } catch (e) {
    return [{ id: "remote", space: s, status: "fail", fact: strip((e as Error).message), items: whole((e as Error).message) }];
  }
  // Start the network probes now: the rows below await what they need.
  if (!ctx.offline) {
    const { server } = spaceServer(s);
    void brokerAnswer(ctx, s, server, !!rec);
    void guard("manager", s, () => (ownManagers(ctx, s).length ? managerAnswer(ctx, s, server).then(() => []) : []));
  }
  const checks: Array<[string, () => Row[] | Promise<Row[]>]> = [
    ["broker", () => checkBroker(ctx, s)],
    ...(rec
      ? ([
          ["signer", () => checkSigner(ctx, s, rec!)],
          ["name", () => checkName(ctx, s, rec!)],
          ["broker.renewal", () => checkBrokerRenewal(ctx, s, rec!)],
          ["broker.creds", () => checkBrokerCreds(ctx, s, rec!)],
          ["broker.link", () => checkBrokerLink(ctx, s)],
          ...(rec.tunnel ? ([["broker.tunnel", () => checkBrokerTunnel(ctx, s, rec!)]] as Array<[string, () => Promise<Row[]>]>) : []),
        ] as Array<[string, () => Row[] | Promise<Row[]>]>)
      : []),
    ["manager", () => checkManager(ctx, s)],
    ["manager.tmpdir", () => checkManagerTmpdir(ctx, s)],
    ["ui", () => checkUi(ctx, s)],
    ["mailbox", () => checkMailbox(ctx, s)],
    ["presence", () => checkPresence(ctx, s)],
    ["issued-stores", () => checkIssuedStores(ctx, s)],
    ["agents", () => checkAgents(ctx, s)],
    ["locks", () => checkSpaceLocks(ctx, s)],
    ["agents.folder", () => checkAgentsFolder(ctx, s)],
    ["frozen", () => checkFrozen(ctx, s)],
    ["personas.cwd", () => checkPersonaCwd(ctx, s)],
    ["personas.channels", () => checkPersonaChannels(ctx, s)],
    ["sleep", () => checkSleep(ctx, s)],
    ["chat-inboxes", () => checkChatInboxes(ctx, s)],
    ["empty", () => checkEmpty(ctx, s)],
  ];
  const out = await Promise.all(checks.map(([id, f]) => guard(id, s, f)));
  return out.flat();
}
