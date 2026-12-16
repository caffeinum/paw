/**
 * `sandbox: container` — a claude agent that runs inside its own Linux VM (Apple's `container`, macOS 26+,
 * Apple silicon) yet is the same peer on the cotal mesh. docs/notes/sandbox.md.
 *
 * The connector builds claude's launch exactly as for any agent, then {@link sandboxLaunch} turns it into
 * `container run … <image> claude <the same args>`, run by paw's launcher (bin/paw-sandbox-run.mjs). The VM
 * sees only what is mounted:
 *  - the agent's folder, read-write, at its own path (the only host folder it can change);
 *  - its own claude config dir ($PAW_HOME/spaces/<s>/sandbox/<name>/claude) at /paw/claude — transcripts,
 *    `.claude.json`, settings — so `--resume` finds the session after any restart;
 *  - its persistent HOME ($PAW_HOME/containers/<name>) at /root — `~/.env` (auto-sourced by every bash), dotfiles,
 *    CLI installs; the rest of the VM's filesystem is wiped every launch;
 *  - READ-ONLY: the pinned cotal-mesh marketplace clone at /paw/cotal-mesh (the cotal plugin: the seat claude
 *    starts as its MCP child, and its hooks), the launch's material dir(s) (its mesh creds, persona file,
 *    paw-brief.md), a TLS CA file if one is set;
 *  - read-write: `<cotal root>/.cotal/events` (the MCP server's event write-ahead log) — never the root itself,
 *    which holds the space's signer on a remote space;
 *  - READ-ONLY: the operator's skills and pure plugins (src/sandbox-skills.ts), each its own mount, never ~/.claude.
 * No `--strict-mcp-config` (it would cut off the plugin's seat): the VM's own user/project MCP servers load.
 * Claude authenticates with the operator's OAuth token, read by the launcher from a 0600 file into the
 * environment (never argv, never the LaunchSpec, never a persona or a log line).
 *
 * v1 is remote spaces only: a local broker listens on 127.0.0.1, which a VM cannot reach.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, appendFileSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { LaunchSpec } from "@cotal-ai/core";
import { isClaudeHarness, readAgentType, readCwd, readHeadless, readSandbox, sandboxClaudeDir, sandboxStateDir } from "./session.ts";
import { isRemoteSpace } from "./server.ts";
import { readRemoteMesh } from "./remote-mesh.ts";
import { checkTunnelServer } from "./broker-tunnel-spec.ts";
import { outsideGuiSession } from "./gui-session.ts";
import { forceRemoveContainers } from "../bin/paw-sandbox-kill.mjs";
import { apiserverPlistPath, diagnoseInstallRoot, installRootOf, networkPluginDir, readApiserverInstallRoot, systemStartCommand } from "../bin/paw-container-root.mjs";
import { claudeDirs } from "./claude-dirs.ts";
import { assertCotalPlugin, COTAL_MARKETPLACE, COTAL_MARKETPLACE_URL, COTAL_PLUGIN_ID, type PluginState, pluginCacheDir, pluginCacheProblems, preparePluginCache } from "./cotal-plugin.ts";
import { BROKER_GUARD_ENV, DIALS_ENV, REQUESTS_ENV, TLS_NAMES_ENV } from "./broker-guard.ts";
import { collectSandboxSkills, readSandboxSkills, SANDBOX_SKILLS_MOUNT, type SandboxSkillSet, type SkillSelection } from "./sandbox-skills.ts";

/** Where the agent's claude config dir is mounted inside the VM (the image's CLAUDE_CONFIG_DIR). */
export const SANDBOX_CLAUDE_MOUNT = "/paw/claude";
/** Per-launch copies of the single host files the seat reads (persona, TLS CA), read-only in the VM. */
export const SANDBOX_SEAT_MOUNT = "/paw/seat";
/** The seat's control socket INSIDE the VM: the MCP server listens, the plugin hooks dial — both in the VM,
 *  so the host path cotal picked (under the host's TMPDIR, absent in the VM) is replaced. cotal ≥0.192 binds
 *  and dials only in a directory that exists, is the user's own and is 0700 — never the VM's /tmp itself —
 *  so the VM command makes {@link SANDBOX_CONTROL_DIR} before it execs claude. */
export const SANDBOX_CONTROL_DIR = "/tmp/cotal-control";
export const SANDBOX_CONTROL_SOCKET = `${SANDBOX_CONTROL_DIR}/ctl.sock`;
/** The broker tunnel's VM half (bin/paw-vm-loopback.mjs), copied into the seat dir on a tunneled space, run by the
 *  image's node (absolute: a node the agent installs into its home never replaces it). */
export const SANDBOX_LOOPBACK = `${SANDBOX_SEAT_MOUNT}/paw-vm-loopback.mjs`;
export const SANDBOX_LOOPBACK_ARGV = `/usr/local/bin/node ${SANDBOX_LOOPBACK} `;
const LOOPBACK_READY = "/tmp/paw-vm-loopback.ready";
const LOOPBACK_LOG = "/tmp/paw-vm-loopback.log";
const LOOPBACK_SRC = fileURLToPath(new URL("../bin/paw-vm-loopback.mjs", import.meta.url));
/** How the loopback relay's keeper loop starts (its argv in the VM's `ps` is `/bin/sh -c <this>…`): paw sleep reads
 *  it as plumbing. */
export const SANDBOX_LOOPBACK_KEEPER = "paw_vm_loopback=1; d=1; while :; do";
/** Most seconds between two respawns of the VM's loopback relay; a relay that lived this long restarts the backoff. */
export const LOOPBACK_BACKOFF_MAX_S = 30;
/**
 * The keeper loop (POSIX sh, single-quote free): runs the relay in the foreground and respawns it whenever it exits
 * (an agent's `pkill node`), with doubling backoff capped at {@link LOOPBACK_BACKOFF_MAX_S}s, one line per respawn
 * into the relay's log. `node` and `log` are overridable for the host-side check only.
 */
export function loopbackKeeperSh(port: number, o: { node?: string; script?: string; ready?: string } = {}): string {
  const run = `${o.node ?? "/usr/local/bin/node"} ${o.script ?? SANDBOX_LOOPBACK} ${port} ${o.ready ?? LOOPBACK_READY}`;
  return (
    `${SANDBOX_LOOPBACK_KEEPER} t0=$(date +%s); ${run}; rc=$?; ` +
    `[ $(($(date +%s) - t0)) -ge ${LOOPBACK_BACKOFF_MAX_S} ] && d=1; ` +
    `echo "[paw-vm-loopback] $(date -u +%Y-%m-%dT%H:%M:%SZ) relay exited $rc — respawning in \${d}s (the seat reaches its broker only through it)"; ` +
    `sleep $d; d=$((d * 2)); [ $d -gt ${LOOPBACK_BACKOFF_MAX_S} ] && d=${LOOPBACK_BACKOFF_MAX_S}; done`
  );
}
/**
 * The VM's command, run by /bin/sh. `controlDir`: a claude seat's private control dir first. `tunnelPort` (a tunneled space): start the
 * VM's loopback relay under its keeper loop ({@link loopbackKeeperSh}) DETACHED (a child of the VM's init, never of
 * the seat — sleep's process walk names both as plumbing), wait ≤10s for the relay to listen on the VM's
 * 127.0.0.1:<port>, and refuse to start the seat without it (a seat that could never reach its broker). Then exec the
 * seat (`$0` + args), so the seat's process is still the image's claude (or the mounted kit), a child of the VM's init.
 */
export function sandboxSeatSh(o: { controlDir: boolean; tunnelPort?: number }): string {
  const steps = o.controlDir ? [`mkdir -m 700 ${SANDBOX_CONTROL_DIR}`] : [];
  if (o.tunnelPort !== undefined) {
    if (!Number.isInteger(o.tunnelPort) || o.tunnelPort < 1 || o.tunnelPort > 65535) throw new Error(`paw: tunnel port ${o.tunnelPort} is not a TCP port`);
    steps.push(
      `( /bin/sh -c '${loopbackKeeperSh(o.tunnelPort)}' </dev/null >>${LOOPBACK_LOG} 2>&1 & )`,
      `i=0; while [ ! -e ${LOOPBACK_READY} ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; [ -e ${LOOPBACK_READY} ] || { echo "paw: the VM's broker tunnel relay (127.0.0.1:${o.tunnelPort}) did not start — the seat could never reach its broker:" >&2; cat ${LOOPBACK_LOG} >&2; exit 1; }`,
    );
  }
  return [...steps, 'exec "$0" "$@"'].join(" && ");
}
/** The port a sandboxed seat on `space` dials through the broker tunnel (the record's `tls://127.0.0.1:<port>`), or
 *  undefined when the space has no tunnel. */
export function sandboxTunnelPort(space: string): number | undefined {
  const rec = readRemoteMesh(space);
  if (!rec?.tunnel) return undefined;
  return checkTunnelServer(rec.server, rec.tlsServername, `space ${space}'s record`);
}
/** On a tunneled space: the relay script into the launch's seat dir (mounted read-only at /paw/seat). */
export function copySandboxLoopback(seatDir: string): void {
  copyFileSync(LOOPBACK_SRC, join(seatDir, basename(SANDBOX_LOOPBACK)));
}
export const DEFAULT_SANDBOX_MEMORY = "2G";
/** The VM's HOME: the agent's persistent home dir on the host ({@link sandboxHomeDir}) is mounted here, rw.
 *  claude runs as the VM's root, whose home is /root — tools that assume `~` find it where they expect. */
export const SANDBOX_HOME_MOUNT = "/root";
/** Sourced by every bash in the VM (BASH_ENV): PATH for the home's tools, then the agent's own `~/.env`. */
export const SANDBOX_BASH_ENV = "/paw/seat/bashenv.sh";
/** The image's claude, by absolute path: a `claude` the agent installs into its home must not replace it. */
export const SANDBOX_CLAUDE_BIN = "/usr/local/bin/claude";

const H = SANDBOX_HOME_MOUNT;
/** Tool dirs inside the persistent home, ahead of the image's own (which still resolve: node, git, …). */
const HOME_PATH = [`${H}/.local/bin`, `${H}/node_modules/.bin`, `${H}/.local/share/pnpm`, `${H}/.bun/bin`, `${H}/.cargo/bin`, `${H}/go/bin`];
const IMAGE_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];
/**
 * The VM's fixed env — PATHS, never secrets — handed to `container run --env-file` from a host file paw
 * writes per launch. Every installer's default lands in the persistent home, so a plain `npm i -g x`,
 * `pip install x`, `cargo install x` or a tool's own config/auth (XDG dirs) survives the rootfs wipe.
 */
export const SANDBOX_VM_ENV: Readonly<Record<string, string>> = {
  HOME: H,
  PATH: [...HOME_PATH, ...IMAGE_PATH].join(":"),
  NPM_CONFIG_PREFIX: `${H}/.local`,
  PNPM_HOME: `${H}/.local/share/pnpm`,
  PIP_USER: "1",
  PYTHONUSERBASE: `${H}/.local`,
  CARGO_HOME: `${H}/.cargo`,
  GOPATH: `${H}/go`,
  BUN_INSTALL: `${H}/.bun`,
  XDG_CONFIG_HOME: `${H}/.config`,
  XDG_DATA_HOME: `${H}/.local/share`,
  XDG_CACHE_HOME: `${H}/.cache`,
  BASH_ENV: SANDBOX_BASH_ENV,
  ENV: SANDBOX_BASH_ENV,
};

/** BASH_ENV's body — the ONE place a bash in the VM gets its setup, in this order:
 *  1. the home's tool dirs back on PATH (a login bash's /etc/profile resets PATH before BASH_ENV runs);
 *  2. the agent's own `~/.env`, exported;
 *  3. the agent's `~/.bashrc`, LAST, so an installer's PATH line there wins (fly's install.sh appends
 *     `export PATH="$HOME/.fly/bin:$PATH"` to it — `!fly auth login` was "command not found" without this).
 *  The whole file runs ONCE per shell (`bash -lc` reaches it twice: the seeded `~/.profile`, then BASH_ENV —
 *  a second pass would re-read `~/.env` over what `~/.bashrc` set). Step 3 is bash-only (not dash via ENV,
 *  not bash in POSIX mode) and skipped while bash is already reading `~/.bashrc` (an interactive shell, or
 *  a `~/.bashrc` that sources this file — paw's seeded one does): no recursion, no double load.
 *  The guard is NOT exported: a child bash loads `~/.bashrc` again, as its functions/aliases need. An error
 *  in `~/.bashrc` prints on stderr (bash names the file and line) and the command still runs. Holds no
 *  value of its own — the secrets stay in the home. */
export function sandboxBashEnv(): string {
  return [
    "# paw (src/sandbox.ts): every bash in this sandbox sources this — via BASH_ENV, and login shells via the",
    "# ~/.profile paw seeds when you have none. Your own setup goes in ~/.bashrc / ~/.env (both read here, in",
    "# that order after PATH) — your home persists across launches; the rest of the VM's filesystem does not.",
    'if [ -z "${__paw_bashenv:-}" ]; then',
    "  __paw_bashenv=1",
    `  case ":$PATH:" in *":${HOME_PATH[0]}:"*) ;; *) PATH="${HOME_PATH.join(":")}:$PATH" ;; esac`,
    "  export PATH",
    '  if [ -f "$HOME/.env" ]; then set -a; . "$HOME/.env"; set +a; fi',
    '  if [ -n "${BASH_VERSION:-}" ] && ! shopt -oq posix; then',
    '    case " ${BASH_SOURCE[*]} " in',
    '      *" $HOME/.bashrc "*) ;;',
    '      *) if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi ;;',
    "    esac",
    "  fi",
    "fi",
    "",
  ].join("\n");
}

/** Seeded `~/.bashrc` (only when absent): an interactive non-login bash reads it, and it pulls in BASH_ENV. */
export const SANDBOX_SEED_BASHRC = `# interactive shells (container exec … bash): the same PATH + ~/.env as the agent's own\n[ -f ${SANDBOX_BASH_ENV} ] && . ${SANDBOX_BASH_ENV}\n`;
/** Seeded `~/.profile` (only when the home has no login file at all — bash reads the FIRST of
 *  ~/.bash_profile, ~/.bash_login, ~/.profile): a login bash (`!cmd`'s `bash -lc`, `paw sandbox shell`'s
 *  `bash -l`) reads no `~/.bashrc` on its own; this sends it through BASH_ENV, which does. */
export const SANDBOX_SEED_PROFILE = `# login shells (bash -l: !cmd from paw chat/web, paw sandbox shell): the same PATH, ~/.env and ~/.bashrc as every bash here\n[ -f ${SANDBOX_BASH_ENV} ] && . ${SANDBOX_BASH_ENV}\n`;
const LOGIN_FILES = [".bash_profile", ".bash_login", ".profile"];

function pawHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PAW_HOME?.trim() || join(homedir(), ".paw");
}
/** A sandboxed agent's persistent home on the host, `$PAW_HOME/containers/<name>` (the VM's /root): its
 *  dotfiles, `~/.env`, CLI installs. One namespace for every space — {@link assertSandboxHomeOwner} refuses
 *  a second space's agent of the same name. */
export function sandboxHomeDir(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(pawHomeDir(env), "containers", name);
}
/** Which space owns `containers/<name>` — kept OUTSIDE the home, where the agent can't rewrite it. */
export function sandboxHomeOwnerFile(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(pawHomeDir(env), "containers", ".owners", name);
}
export function readSandboxHomeOwner(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const f = sandboxHomeOwnerFile(name, env);
  if (!existsSync(f)) return undefined;
  const owner = readFileSync(f, "utf8").trim();
  if (!owner) throw new Error(`paw: ${f} is empty — it must name the space that owns ${sandboxHomeDir(name, env)}`);
  return owner;
}
/** `containers/<name>` belongs to at most one space: another space's agent of the same name is refused. */
export function assertSandboxHomeOwner(space: string, name: string, env: NodeJS.ProcessEnv = process.env): void {
  const owner = readSandboxHomeOwner(name, env);
  if (owner !== undefined && owner !== space)
    throw new Error(
      `paw: ${sandboxHomeDir(name, env)} is the home of sandboxed "${name}" on space "${owner}" — a sandboxed agent named "${name}" on "${space}" would share its secrets. ` +
        `Pick another name, or (if ${name}#${owner} is gone for good) delete ${sandboxHomeDir(name, env)} and ${sandboxHomeOwnerFile(name, env)}`,
    );
}
/** Create (0700) and claim the agent's home; seed `~/.bashrc` (interactive shells) and `~/.profile` (login
 *  shells) that source BASH_ENV — each only when the agent has none of its own, never overwritten. */
export function claimSandboxHome(space: string, name: string, env: NodeJS.ProcessEnv = process.env): string {
  assertSandboxHomeOwner(space, name, env);
  const dir = sandboxHomeDir(name, env);
  mkdirSync(dirname(sandboxHomeOwnerFile(name, env)), { recursive: true, mode: 0o700 });
  chmodSync(dirname(dir), 0o700);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (!existsSync(sandboxHomeOwnerFile(name, env))) writeFileSync(sandboxHomeOwnerFile(name, env), `${space}\n`, { mode: 0o600 });
  const rc = join(dir, ".bashrc");
  if (!existsSync(rc)) writeFileSync(rc, SANDBOX_SEED_BASHRC, { mode: 0o600 });
  if (!LOGIN_FILES.some((f) => existsSync(join(dir, f)))) writeFileSync(join(dir, ".profile"), SANDBOX_SEED_PROFILE, { mode: 0o600 });
  return dir;
}

/** paw's image recipe, and the launcher that owns one container's lifetime. */
export const CONTAINERFILE = fileURLToPath(new URL("./sandbox/Containerfile", import.meta.url));
export const SANDBOX_RUNNER = fileURLToPath(new URL("../bin/paw-sandbox-run.mjs", import.meta.url));

/** The default image tag, keyed by the Containerfile's content: a recipe change asks for a rebuild instead
 *  of silently running the old image. */
export function defaultSandboxImage(): string {
  return `paw-sandbox:${createHash("sha256").update(readFileSync(CONTAINERFILE)).digest("hex").slice(0, 12)}`;
}

/** The `container` CLI: `PAW_CONTAINER`, else the first on PATH. Missing fails loud with the install. */
export function containerBin(env: NodeJS.ProcessEnv = process.env): string {
  const pinned = env.PAW_CONTAINER?.trim();
  const candidates = pinned ? [pinned] : (env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => join(d, "container"));
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      if (statSync(c).isFile()) return c;
    } catch {
      /* next */
    }
  }
  throw new Error(
    pinned
      ? `paw: PAW_CONTAINER=${pinned} is not an executable file`
      : "paw: `container` (Apple's container, github.com/apple/container) is not on PATH — install its signed release .pkg, then `<root>/bin/container system start --install-root <root>` (the real binary, never a symlink to it)",
  );
}

/** The Claude OAuth token FILE (never its contents): `PAW_CLAUDE_TOKEN_FILE`, else $PAW_HOME/secrets/claude-oauth-token.
 *  Must be a non-empty regular file readable by its owner only — anything else fails loud. */
export function claudeTokenFile(env: NodeJS.ProcessEnv = process.env): string {
  const f = env.PAW_CLAUDE_TOKEN_FILE?.trim() || join(env.PAW_HOME?.trim() || join(homedir(), ".paw"), "secrets", "claude-oauth-token");
  let st;
  try {
    st = statSync(f);
  } catch {
    throw new Error(`paw: a sandboxed claude signs in with your Claude OAuth token, and ${f} does not exist — \`claude setup-token\`, save the token there, chmod 600`);
  }
  if (!st.isFile()) throw new Error(`paw: ${f} (the Claude OAuth token) is not a regular file`);
  if (st.size === 0) throw new Error(`paw: ${f} (the Claude OAuth token) is empty`);
  if (st.mode & 0o077) throw new Error(`paw: ${f} (the Claude OAuth token) is readable by others (mode ${(st.mode & 0o777).toString(8)}) — chmod 600 it`);
  return f;
}

/** Persona `sandboxImage:` (else {@link defaultSandboxImage}) and `sandboxMemory:` (else 2G). */
export function readSandboxImage(configPath: string | undefined): string {
  return scalarKey(configPath, "sandboxImage") ?? defaultSandboxImage();
}
export function readSandboxMemory(configPath: string | undefined): string {
  const v = scalarKey(configPath, "sandboxMemory") ?? DEFAULT_SANDBOX_MEMORY;
  if (!/^\d+[KMGT]?$/i.test(v)) throw new Error(`paw: sandboxMemory: in ${configPath} is "${v}" — expected an amount like 2G or 1536M`);
  return v;
}
/** Persona `sandboxForward:` — `false` turns off forwarding the VM's listening ports to the host's loopback (default on). */
export function readSandboxForward(configPath: string | undefined): boolean {
  const v = scalarKey(configPath, "sandboxForward");
  if (v === undefined || v === "true") return true;
  if (v === "false") return false;
  throw new Error(`paw: sandboxForward: in ${configPath} is "${v}" — expected true or false`);
}
/** Persona `sandboxOwnMcp:` — default on: the VM's own user- and project-scope MCP servers (`claude mcp add -s user …`
 *  inside the VM, the folder's `.mcp.json`) load. `false` asked for `--strict-mcp-config`, under which claude connects
 *  no plugin server — the seat's own — so it is refused at launch. */
export function readSandboxOwnMcp(configPath: string | undefined): boolean {
  const v = scalarKey(configPath, "sandboxOwnMcp");
  if (v === undefined || v === "true") return true;
  if (v === "false") return false;
  throw new Error(`paw: sandboxOwnMcp: in ${configPath} is "${v}" — expected true or false`);
}
function scalarKey(configPath: string | undefined, key: string): string | undefined {
  if (!configPath || !existsSync(configPath)) return undefined;
  const line = readFileSync(configPath, "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1].split("\n").find((l) => l.startsWith(`${key}:`));
  return line?.slice(key.length + 1).trim().replace(/^["']|["']$/g, "") || undefined;
}

/** v1: remote spaces only — a local broker listens on the host's 127.0.0.1, which a VM cannot reach. A TUNNELED
 *  remote space is fine: the seat reaches the tunnel's host end through the gateway relay (bin/paw-tunnel-gateway.mjs)
 *  and the VM's loopback relay ({@link sandboxSeatSh}). */
export function assertSandboxSpace(space: string, name: string): void {
  if (!isRemoteSpace(space))
    throw new Error(
      `paw: "${name}" can't be sandboxed on "${space}": it is a LOCAL space, and its broker listens on 127.0.0.1, which the VM can't reach. ` +
        "v1 runs sandboxed agents on remote spaces only (`paw mesh add`); see docs/notes/sandbox.md for the local plan",
    );
}

/** The harnesses that run INSIDE the VM: claude (its image binary) and kit (a linux kit, src/sandbox-kit.ts).
 *  Every other one (acp, hermes, codex, opencode…) would run on the host, unsandboxed — refused. */
export const SANDBOX_HARNESSES = "claude and kit";
export function sandboxHarnessRefusal(name: string, harness: string | undefined, configPath: string): string | undefined {
  if (isClaudeHarness(harness) || harness === "kit") return undefined;
  return `paw: "${name}" is \`agent: ${harness}\` — only ${SANDBOX_HARNESSES} agents run in a sandbox (a ${harness} seat would run on the host, unsandboxed); drop \`sandbox:\` from ${configPath} or the agent: pin`;
}

/**
 * Everything that must hold before a sandboxed agent may launch — checked on the CLI side (ensureAgentSpawned,
 * for a clear error at the prompt) and again in the manager's buildLaunch. Returns the agent's folder.
 */
export function assertSandboxable(space: string, name: string, configPath: string | undefined, harness: string | undefined = configPath ? readAgentType(configPath) : undefined): string {
  if (!configPath) throw new Error(`paw: "${name}" is sandboxed but has no persona file to read its folder from`);
  const refusal = sandboxHarnessRefusal(name, harness, configPath);
  if (refusal) throw new Error(refusal);
  if (readHeadless(configPath))
    throw new Error(`paw: "${name}" is headless, which needs the cotal hub's host socket — a sandboxed agent can't reach it; drop one of headless:/sandbox:`);
  assertSandboxSpace(space, name);
  const cwd = readCwd(configPath);
  if (!cwd) throw new Error(`paw: "${name}" is sandboxed but its persona has no pawCwd: — the folder is the only thing the VM may change`);
  if (!existsSync(cwd)) throw new Error(`paw: "${name}"'s folder ${cwd} does not exist`);
  assertSandboxHomeOwner(space, name);
  return cwd;
}

/** The host side is ready: the CLI, its services, the image, the token file. Fails loud on each. */
export function assertSandboxHostReady(
  configPath: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  o: { plistPath?: string; outsideGui?: boolean; harness?: string } = {},
): void {
  const plistPath = o.plistPath ?? apiserverPlistPath();
  // The Claude token is claude's; a sandboxed kit signs in with its provider's login (src/sandbox-kit.ts).
  const claude = isClaudeHarness("harness" in o ? o.harness : configPath ? readAgentType(configPath) : undefined);
  // Over ssh `container` can't see its apiserver (a GUI-domain XPC service), so both probes below are false
  // negatives there — and paw never starts it from here: `system start` over ssh registers it in user/<uid>, which
  // the login session can't see. The manager runs in the login session (src/gui-session.ts) and its launcher fails loud.
  if (o.outsideGui ?? outsideGuiSession()) {
    // Reading the apiserver's plist still works here: a wrong install root is said even over ssh.
    let bin: string | undefined;
    try {
      bin = containerBin(env);
    } catch {
      bin = undefined; // an ssh PATH without it: the diagnosis names the bad root without the real one
    }
    assertApiserverRoot(bin, plistPath);
    if (claude) claudeTokenFile(env);
    return;
  }
  const bin = containerBin(env);
  assertApiserverRoot(bin, plistPath);
  ensureApiserverRunning(bin, plistPath);
  const image = readSandboxImage(configPath);
  const inspect = spawnSync(bin, ["image", "inspect", image], { encoding: "utf8", timeout: 20_000 });
  if (inspect.status !== 0) throw new Error(`paw: the sandbox image ${image} is not built — \`paw sandbox build\``);
  if (claude) claudeTokenFile(env);
}

function containerStatus(bin: string): { ok: boolean; out: string } {
  const r = spawnSync(bin, ["system", "status"], { encoding: "utf8", timeout: 20_000 });
  return { ok: r.status === 0, out: (r.stderr || r.stdout || r.error?.message || "").trim() };
}

/** What `container system status` says when launchd has no apiserver at all — every reboot (2026-11-09). */
const APISERVER_NOT_REGISTERED = /not running|not registered/i;
const APISERVER_START_TIMEOUT_MS = 90_000;
let apiserverStartAttempted = false;

/**
 * `container system status`, and when the apiserver simply isn't registered (after a reboot), start it ONCE per
 * process — the real binary with the root it lives in, the same command the error prints — then probe again.
 * A plist that records another root is never overridden (that's the wrong-root diagnosis' job, run before this).
 * Any other status failure, a failed start, or a status still failing after it: the loud error, with the output.
 */
function ensureApiserverRunning(bin: string, plistPath: string): void {
  const first = containerStatus(bin);
  if (first.ok) return;
  const root = installRootOf(bin);
  const startCmd = systemStartCommand(root);
  const fail = (detail: string) => new Error(`paw: \`container system status\` failed — start it with \`${startCmd}\` (${detail})`);
  if (!APISERVER_NOT_REGISTERED.test(first.out) || apiserverStartAttempted) throw fail(first.out);
  const recorded = readApiserverInstallRoot(plistPath);
  if (recorded !== undefined && (existsSync(recorded) ? realpathSync(recorded) : recorded) !== root)
    throw new Error(
      `paw: Apple container's apiserver isn't running, and ${plistPath} records CONTAINER_INSTALL_ROOT=${recorded} while \`${bin}\` lives in ${root} — ` +
        `paw won't re-register it under another root. Start the install you mean: \`${startCmd}\` or \`${systemStartCommand(recorded)}\` (${first.out})`,
    );
  if (!existsSync(networkPluginDir(root))) throw fail(`${first.out}; ${root} has no ${networkPluginDir(root)}, so paw won't start it — the install is incomplete`);
  apiserverStartAttempted = true;
  const start = spawnSync(join(root, "bin", "container"), ["system", "start", "--install-root", root, "--disable-kernel-install"], {
    encoding: "utf8",
    timeout: APISERVER_START_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const startOut = `${start.stdout ?? ""}${start.stderr ?? ""}`.trim();
  if (start.status !== 0) {
    const how = start.error ? `${start.error.message}${start.error.message.includes("ETIMEDOUT") ? ` after ${APISERVER_START_TIMEOUT_MS / 1000}s` : ""}` : `exit ${start.status ?? start.signal}`;
    throw fail(`${first.out}; paw ran it and it failed (${how}): ${startOut || "no output"}`);
  }
  const again = containerStatus(bin);
  if (!again.ok) throw fail(`${first.out}; paw ran it (${startOut || "no output"}) but status still fails: ${again.out}`);
  process.stderr.write("paw: started Apple container's apiserver (it wasn't running — after a reboot?)\n");
}

/** Apple container's apiserver registered with an install root that has no network plugin crash-loops, and every
 *  probe just times out — name that cause (bin/paw-container-root.mjs). Never edits the plist. */
export function assertApiserverRoot(bin: string | undefined, plistPath: string = apiserverPlistPath()): void {
  const bad = diagnoseInstallRoot({ bin, plistPath });
  if (bad) throw new Error(bad);
}

/** Container ids allow [A-Za-z0-9_.-]; one launch = one fresh id, so a late cleanup of the previous launch
 *  can never stop its successor. */
export function containerName(space: string, name: string, suffix = randomBytes(3).toString("hex")): string {
  return `paw-${space}-${name}-${suffix}`.replace(/[^A-Za-z0-9_.-]/g, "_");
}

/** The topmost `node_modules` above `p` (pnpm's virtual store resolves inside it), or undefined. */
export function nodeModulesRoot(p: string): string | undefined {
  const parts = resolve(p).split(sep);
  const i = parts.indexOf("node_modules");
  return i === -1 ? undefined : parts.slice(0, i + 1).join(sep) || undefined;
}

/** Where the host's pinned cotal-mesh marketplace clone is mounted, read-only, in the VM: the VM's claude loads the
 *  cotal plugin (its seat, its hooks) from there, exactly the release the host's checks pinned. */
export const SANDBOX_COTAL_MARKETPLACE = "/paw/cotal-mesh";

/** A path a sandboxed seat's own argv names, as the host sees it: under its VM HOME or claude dir → the host dir
 *  mounted there; anything else is already a host path. */
export function sandboxHostPath(name: string, configPath: string, p: string): string {
  const under = (mount: string) => p === mount || p.startsWith(`${mount}/`);
  if (under(SANDBOX_HOME_MOUNT)) return join(sandboxHomeDir(name), p.slice(SANDBOX_HOME_MOUNT.length));
  if (under(SANDBOX_CLAUDE_MOUNT)) return join(sandboxClaudeDir(configPath), p.slice(SANDBOX_CLAUDE_MOUNT.length));
  return p;
}

/** Seed the agent's own claude config so the VM's first boot needs no human: onboarding done, its folder
 *  trusted, bypass-mode consent given. Merged into what is there; claude's own keys are kept. */
export function seedSandboxClaude(dir: string, cwd: string, opts: { ownMcp?: boolean; cotalPin?: string } = {}): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const merge = (file: string, edit: (o: Record<string, unknown>) => void) => {
    const p = join(dir, file);
    const o = existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>) : {};
    edit(o);
    const tmp = `${p}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(o, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, p);
  };
  merge(".claude.json", (o) => {
    o.hasCompletedOnboarding = true;
    const projects = (o.projects ??= {}) as Record<string, Record<string, unknown>>;
    // Only the folder: the VM mounts nothing above it, so its claude finds no enclosing git repo and never shows
    // 2.1.347's "part of the repository at …" prompt that makes the host trust the repo root too (src/cwd.ts).
    projects[cwd] = { ...(projects[cwd] ?? {}), hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true };
  });
  merge("settings.json", (o) => {
    o.skipDangerousModePermissionPrompt = true;
    // The operator's claude.ai connectors (their Gmail, Drive, …) are never the VM's by default.
    o.disableClaudeAiConnectors = true;
    // Own MCP on: the folder's `.mcp.json` servers start without the approval dialog nobody is at the pty to answer.
    if (opts.ownMcp) o.enableAllProjectMcpServers = true;
    // The cotal-mesh marketplace, declared and pinned as on the host (src/cotal-plugin.ts); enabled per launch only.
    if (opts.cotalPin) {
      const markets = (o.extraKnownMarketplaces ??= {}) as Record<string, unknown>;
      markets[COTAL_MARKETPLACE] = { source: { source: "git", url: COTAL_MARKETPLACE_URL, ref: opts.cotalPin } };
    }
  });
  if (opts.cotalPin) {
    mkdirSync(join(dir, "plugins"), { recursive: true, mode: 0o700 });
    merge(join("plugins", "known_marketplaces.json"), (o) => {
      o[COTAL_MARKETPLACE] = {
        source: { source: "git", url: COTAL_MARKETPLACE_URL, ref: opts.cotalPin },
        installLocation: SANDBOX_COTAL_MARKETPLACE,
        lastUpdated: new Date().toISOString(),
      };
    });
  }
}

/** The VM's own path of its cached cotal plugin: claude's install record must name it, never the host's. */
export function sandboxPluginInstallPath(version: string): string {
  return pluginCacheDir(SANDBOX_CLAUDE_MOUNT, version);
}

/**
 * Record the cotal plugin as installed in the agent's own claude config, in claude's own shape (`installed_plugins.json`
 * v2, user scope, at the VM path of the cache paw prepared). claude loads an enabled marketplace plugin only through
 * its install record: with none it logs `Plugin "cotal" not cached at /paw/cotal-mesh` (plugin-cache-miss), starts no
 * `plugin:cotal:cotal` server, and only THEN writes the record — so every first launch of a VM config (and any after
 * the record went) was a claude with no mesh seat (claude 2.1.304, 2026-12-04: vercel, betterstack). Other plugins'
 * entries are kept; written only when the cotal entry differs.
 */
export function recordSandboxPluginInstall(claudeDir: string, plugin: PluginState): void {
  const file = join(claudeDir, "plugins", "installed_plugins.json");
  const o = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; plugins?: unknown }) : { version: 2, plugins: {} };
  if (o.version !== 2 || !o.plugins || typeof o.plugins !== "object" || Array.isArray(o.plugins))
    throw new Error(`paw: ${file} is not claude's installed_plugins.json v2 ({version: 2, plugins: {…}}) — paw can't record the cotal plugin in it; move it aside and relaunch`);
  const plugins = o.plugins as Record<string, unknown>;
  const installPath = sandboxPluginInstallPath(plugin.version);
  const prev = Array.isArray(plugins[COTAL_PLUGIN_ID]) ? (plugins[COTAL_PLUGIN_ID] as Array<Record<string, unknown>>) : [];
  const same = prev.length === 1 && prev[0]!.scope === "user" && prev[0]!.installPath === installPath && prev[0]!.version === plugin.version && prev[0]!.gitCommitSha === plugin.sha;
  if (same) return;
  const now = new Date().toISOString();
  plugins[COTAL_PLUGIN_ID] = [{ scope: "user", installPath, version: plugin.version, installedAt: now, lastUpdated: now, gitCommitSha: plugin.sha }];
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(o, null, 2)}\n`, { mode: 0o644 });
  renameSync(tmp, file);
}

/** Throw — the launch is refused, never a VM claude with no mesh seat — unless the agent's claude config holds a
 *  complete, patched cotal plugin cache (its `.mcp.json` naming `dist/seat.cjs`) and the install record naming it. */
export function assertSandboxPluginReady(name: string, claudeDir: string, plugin: PluginState): void {
  const cacheDir = pluginCacheDir(claudeDir, plugin.version);
  const problems = pluginCacheProblems(cacheDir, plugin);
  const seat = join(cacheDir, "dist", "seat.cjs");
  if (!existsSync(seat)) problems.push(`${seat} is missing — claude would start no plugin:cotal:cotal server`);
  const mcp = join(cacheDir, ".mcp.json");
  const server = existsSync(mcp) ? (JSON.parse(readFileSync(mcp, "utf8")) as { mcpServers?: Record<string, { args?: unknown }> }).mcpServers?.cotal : undefined;
  if (!Array.isArray(server?.args) || !server.args.some((a) => typeof a === "string" && a.endsWith("/dist/seat.cjs"))) problems.push(`${mcp} declares no cotal server running dist/seat.cjs`);
  const file = join(claudeDir, "plugins", "installed_plugins.json");
  const rec = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { plugins?: Record<string, Array<{ installPath?: string }>> }).plugins?.[COTAL_PLUGIN_ID] : undefined;
  if (!rec?.some((e) => e.installPath === sandboxPluginInstallPath(plugin.version))) problems.push(`${file} records no ${COTAL_PLUGIN_ID} at ${sandboxPluginInstallPath(plugin.version)} — claude would skip the plugin as not cached`);
  if (problems.length)
    throw new Error(`paw: sandboxed "${name}" refused — its VM's claude would start without the cotal plugin's seat and never reach the mesh:\n  - ${problems.join("\n  - ")}`);
}

/** Env the VM gets, by NAME only (`-e KEY` inherits the launcher's value — no value is ever on argv). */
const PASS_ENV = ["TERM", "COLORTERM", "LANG", "LC_ALL", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "CLAUDE_CONFIG_DIR", "IS_SANDBOX", "CLAUDE_CODE_OAUTH_TOKEN"];
/** cotal vars that name HOST-only state and must not reach the VM. */
const HOST_ONLY_COTAL = new Set(["COTAL_HOME"]);

export interface SandboxLaunchOpts {
  space: string;
  name: string;
  configPath: string | undefined;
  env?: NodeJS.ProcessEnv;
  /** test seam: a fixed container id suffix */
  suffix?: string;
}

/**
 * Turn the claude LaunchSpec into the sandboxed one: `node paw-sandbox-run.mjs … -- run … <image> claude <args>`.
 * Pure apart from the seeding/mkdir of the agent's own dirs; every precondition throws.
 */
export function sandboxLaunch(spec: LaunchSpec, o: SandboxLaunchOpts): LaunchSpec {
  const env = o.env ?? process.env;
  const cwd = assertSandboxable(o.space, o.name, o.configPath);
  // The claude connector must never wrap another harness' persona: a kit agent's launch is sandbox-kit.ts'.
  if (!isClaudeHarness(readAgentType(o.configPath))) throw new Error(`paw: "${o.name}" is \`agent: ${readAgentType(o.configPath)}\`, not claude — the claude connector won't launch it`);
  const bin = containerBin(env);
  const tokenFile = claudeTokenFile(env);
  const configPath = o.configPath!;
  const claudeDir = sandboxClaudeDir(configPath);
  const ownMcp = readSandboxOwnMcp(configPath);
  if (!ownMcp)
    throw new Error(`paw: "${o.name}" sets sandboxOwnMcp: false, which meant --strict-mcp-config — under it claude connects no plugin server, and the seat is the cotal plugin's; drop the key`);
  const plugin = assertCotalPlugin(claudeDirs(env));
  seedSandboxClaude(claudeDir, cwd, { ownMcp, cotalPin: plugin.sha });
  // The VM's claude runs the plugin from its own cache (/paw/claude): paw's patched runtime goes there too, and its
  // install record, without which claude never loads it (assertSandboxPluginReady).
  preparePluginCache(claudeDir, plugin);
  recordSandboxPluginInstall(claudeDir, plugin);
  assertSandboxPluginReady(o.name, claudeDir, plugin);
  const home = claimSandboxHome(o.space, o.name, env);

  const args = [...spec.args];
  // The seat is the cotal plugin's server, loaded from the pinned clone mounted at SANDBOX_COTAL_MARKETPLACE. The
  // servers `paw mcp` shares run host commands with host secrets in their env — none goes into the VM, so the whole
  // --mcp-config goes. The VM's own user/project MCP scope (/paw/claude/.claude.json, the folder's .mcp.json) loads.
  if (!args.includes("--channels")) throw new Error("paw: the claude launch carries no plugin channel — a sandboxed agent would never reach the mesh");
  for (let i; (i = args.indexOf("--mcp-config")) !== -1; ) args.splice(i, 2);
  const ro = new Set<string>();
  const rw = new Map<string, string>([[cwd, cwd], [claudeDir, SANDBOX_CLAUDE_MOUNT], [home, SANDBOX_HOME_MOUNT]]);
  const promptFile = args.indexOf("--append-system-prompt-file");
  if (promptFile !== -1) ro.add(dirname(args[promptFile + 1]));
  for (const a of spec.artifacts ?? []) ro.add(a);
  const skills = mountSandboxSkills(claudeDir, sandboxStateDir(configPath), readSandboxSkills(configPath), env);
  for (const d of skills.pluginDirs) args.push("--plugin-dir", d);
  const seatEnv: Record<string, string> = { ...(spec.env ?? {}) };
  if (seatEnv.COTAL_LAUNCH_MATERIAL) ro.add(dirname(seatEnv.COTAL_LAUNCH_MATERIAL));
  // Single host FILES the seat reads (its persona, a TLS CA) are COPIED into a per-launch dir mounted
  // read-only at /paw/seat: a file's own directory may hold what the VM must not see (the CA's key, the
  // other agents' personas).
  const seatDir = join(sandboxStateDir(configPath), "seat");
  rmSync(seatDir, { recursive: true, force: true });
  mkdirSync(seatDir, { recursive: true, mode: 0o700 });
  const copyIn = (key: string, as: string) => {
    const host = seatEnv[key];
    if (!host) return;
    if (!existsSync(host)) throw new Error(`paw: ${key}=${host} does not exist — the sandboxed seat needs it`);
    copyFileSync(host, join(seatDir, as));
    seatEnv[key] = `${SANDBOX_SEAT_MOUNT}/${as}`;
  };
  copyIn("COTAL_AGENT_FILE", "agent.md");
  writeFileSync(join(seatDir, basename(SANDBOX_BASH_ENV)), sandboxBashEnv(), { mode: 0o644 });
  const tunnelPort = sandboxTunnelPort(o.space);
  if (tunnelPort !== undefined) copySandboxLoopback(seatDir);
  // The VM's fixed env (paths only) as a host file the run CLI reads — not under /paw/seat, the VM has no use for it.
  const vmEnvFile = join(sandboxStateDir(configPath), "vm.env");
  writeFileSync(vmEnvFile, Object.entries(SANDBOX_VM_ENV).map(([k, v]) => `${k}=${v}\n`).join(""), { mode: 0o600 });
  // The seat's mesh creds: the launch material names a file in the space's creds dir, which also holds
  // EVERY other agent's creds on this machine — so never that dir. A per-agent MIRROR dir holding only
  // this agent's file is mounted read-only AT that dir's path (the material's path resolves unchanged),
  // and the launcher re-copies it whenever the manager renews it (an atomic rename on the host, which a
  // single-file mount would not follow). A remote space always has creds; none means a launch paw can't sandbox.
  const material = seatEnv.COTAL_LAUNCH_MATERIAL;
  if (!material) throw new Error("paw: the claude launch carries no COTAL_LAUNCH_MATERIAL — nothing tells the sandboxed seat its mesh creds");
  const creds = (JSON.parse(readFileSync(material, "utf8")) as { creds?: string }).creds;
  if (!creds || !isAbsolute(creds) || !existsSync(creds)) throw new Error(`paw: the launch material ${material} names no readable creds file (${creds ?? "none"}) — a sandboxed seat could never reach the mesh`);
  const credsMirror = join(sandboxStateDir(configPath), "creds");
  rmSync(credsMirror, { recursive: true, force: true });
  mkdirSync(credsMirror, { recursive: true, mode: 0o700 });
  copyFileSync(creds, join(credsMirror, basename(creds)));
  const credsTarget = dirname(creds);
  copyIn("NODE_EXTRA_CA_CERTS", "node-extra-ca.pem");
  copyIn("SSL_CERT_FILE", "ssl-cert.pem");
  // The broker guard the patched plugin runtime loads: a VM seat talks to the shared remote broker like any other.
  if (!seatEnv[BROKER_GUARD_ENV]) throw new Error(`paw: the claude launch carries no ${BROKER_GUARD_ENV} — a sandboxed seat would dial the shared broker unguarded`);
  copyIn(BROKER_GUARD_ENV, "broker-guard.ts");
  const root = seatEnv.COTAL_WORKSPACE_ROOT;
  if (root) {
    const events = join(root, ".cotal", "events");
    mkdirSync(events, { recursive: true });
    rw.set(events, events);
  }

  seatEnv.COTAL_CONTROL_SOCKET = SANDBOX_CONTROL_SOCKET;
  seatEnv.CLAUDE_CONFIG_DIR = SANDBOX_CLAUDE_MOUNT;
  seatEnv.IS_SANDBOX = "1";
  // Every cotal var naming a host path must resolve in the VM. One paw doesn't know yet (a newer cotal's)
  // fails HERE, loud, instead of a seat that boots and never reaches the mesh.
  const targets = [...rw.values(), ...ro, SANDBOX_SEAT_MOUNT, credsTarget];
  for (const [k, v] of Object.entries(seatEnv)) {
    if (!k.startsWith("COTAL_") || HOST_ONLY_COTAL.has(k) || k === "COTAL_WORKSPACE_ROOT" || !v.startsWith("/")) continue;
    if (v === SANDBOX_CONTROL_SOCKET || targets.some((t) => v === t || v.startsWith(`${t}/`))) continue;
    throw new Error(`paw: cotal's launch passes ${k}=${v}, a host path the sandbox does not mount — src/sandbox.ts has to learn it`);
  }
  const passed = [
    ...Object.keys(seatEnv).filter((k) => k.startsWith("COTAL_") && !HOST_ONLY_COTAL.has(k)),
    ...PASS_ENV.filter((k) => k === "CLAUDE_CODE_OAUTH_TOKEN" || seatEnv[k] !== undefined),
    ...[BROKER_GUARD_ENV, REQUESTS_ENV, DIALS_ENV, TLS_NAMES_ENV].filter((k) => seatEnv[k] !== undefined),
  ];

  const name = containerName(o.space, o.name, o.suffix);
  const run = [
    "run", "--rm", "-i", "-t", "--init",
    "--name", name,
    "-l", `paw.space=${o.space}`,
    "-l", `paw.agent=${o.name}`,
    "-m", readSandboxMemory(configPath),
    "-w", cwd,
    "--env-file", vmEnvFile,
    ...[...rw].flatMap(([h, c]) => ["-v", `${h}:${c}`]),
    "-v", `${seatDir}:${SANDBOX_SEAT_MOUNT}:ro`,
    "-v", `${credsMirror}:${credsTarget}:ro`,
    ...[...ro].filter((p) => ![...rw.keys()].includes(p)).flatMap((p) => ["-v", `${p}:${p}:ro`]),
    "-v", `${plugin.clone}:${SANDBOX_COTAL_MARKETPLACE}:ro`,
    // AFTER /paw/claude: each nests inside it (or under /paw/plugins), read-only.
    ...skills.mounts.flatMap((m) => ["-v", `${m.host}:${m.vm}:ro`]),
    ...[...new Set(passed)].flatMap((k) => ["-e", k]),
    readSandboxImage(configPath),
    // The IMAGE's claude, never spec.command: the manager resolves that to the HOST binary's absolute
    // path (~/.local/bin/claude), which the VM doesn't have. Absolute, so a `claude` the agent installs
    // into its home's ~/.local/bin (first on the VM's PATH) never replaces the seat's own.
    "/bin/sh", "-c", sandboxSeatSh({ controlDir: true, tunnelPort }),
    SANDBOX_CLAUDE_BIN,
    ...args,
  ];
  return {
    ...spec,
    command: process.execPath,
    args: [SANDBOX_RUNNER, "--container", bin, "--token-file", tokenFile, "--plugin-cache", pluginCacheDir(claudeDir, plugin.version), "--name", name, "--space", o.space, "--agent", o.name, "--log", join(sandboxStateDir(configPath), "launcher.log"), "--forward", readSandboxForward(configPath) ? "on" : "off", ...(tunnelPort !== undefined ? ["--no-forward", String(tunnelPort)] : []), "--mirror-src", creds, "--mirror-dst", join(credsMirror, basename(creds)), "--", ...run],
    env: seatEnv,
  };
}

/**
 * The operator's skills for this launch (src/sandbox-skills.ts): what is mounted and what was skipped goes to
 * launcher.log (once per launch) and `skills.json` (read by `paw sandbox ls`). Empty mount points a previous launch
 * left in the agent's own skills dir are removed; an agent's own non-empty skill of the same name is shadowed.
 */
export function mountSandboxSkills(claudeDir: string, stateDir: string, select: SkillSelection, env: NodeJS.ProcessEnv): SandboxSkillSet {
  const set = collectSandboxSkills(select, env);
  const own = join(claudeDir, "skills");
  if (existsSync(own))
    for (const d of readdirSync(own)) {
      const p = join(own, d);
      if (statSync(p).isDirectory() && !readdirSync(p).length) rmdirSync(p);
    }
  const lines = [
    select === false
      ? "skills: off (persona sandboxSkills: false)"
      : `skills: ${set.mounts.filter((m) => m.kind === "skill").map((m) => m.name).join(", ") || "none"} · plugins: ${set.mounts.filter((m) => m.kind === "plugin").map((m) => m.name).join(", ") || "none"}`,
    ...set.skipped.map((s) => `${s.kind} ${s.name} NOT mounted — ${s.reason}`),
    ...set.mounts.filter((m) => m.kind === "skill" && existsSync(join(own, m.name))).map((m) => `the agent's own skill ${SANDBOX_SKILLS_MOUNT}/${m.name} is shadowed by the operator's (read-only)`),
  ];
  mkdirSync(stateDir, { recursive: true });
  appendFileSync(join(stateDir, "launcher.log"), lines.map((l) => `${new Date().toISOString()} [paw] ${l}\n`).join(""));
  writeFileSync(join(stateDir, "skills.json"), `${JSON.stringify({ selection: select, mounts: set.mounts, skipped: set.skipped }, null, 2)}\n`, { mode: 0o600 });
  return set;
}

/**
 * After a stop: wait (bounded) for the agent's VM to be gone — the launcher's detached `container stop` takes a
 * second or two after the seat's SIGTERM — then force-delete whatever remains, so `paw stop` returning means no
 * container is left. Returns the ids it had to force-delete.
 */
export async function reapSandbox(space: string, name: string, ms = 15_000): Promise<string[]> {
  const bin = containerBin();
  const mine = () => listSandboxContainers(bin).filter((c) => c.space === space && c.agent === name).map((c) => c.id);
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) if (!mine().length) return [];
  const left = mine();
  if (left.length) {
    // A wedged guest answers neither stop nor delete: escalate to a SIGKILL of the VM process, bounded.
    try {
      forceRemoveContainers(bin, left, { note: (m: string) => console.error(`paw: ${m}`) });
    } catch (e) {
      throw new Error(`paw: "${name}"'s container(s) ${left.join(" ")} outlived the stop and could not be removed: ${(e as Error).message}`);
    }
  }
  return left;
}

/** One paw sandbox container as `container ls --all --format json` reports it. */
export interface SandboxContainer {
  id: string;
  space: string;
  agent: string;
  state: string;
  memoryBytes?: number;
  ip?: string;
  started?: string;
}

/** paw's containers (labelled paw.space/paw.agent), every state. */
export function listSandboxContainers(bin: string = containerBin()): SandboxContainer[] {
  const r = spawnSync(bin, ["ls", "--all", "--format", "json"], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) throw new Error(`paw: \`container ls\` failed (${(r.stderr || r.error?.message || "").trim()})`);
  return parseContainerList(r.stdout);
}

type ListedContainer = {
  configuration?: { id?: string; labels?: Record<string, string>; resources?: { memoryInBytes?: number } };
  status?: { state?: string; startedDate?: string; networks?: Array<{ ipv4Address?: string }> };
};
export function parseContainerList(json: string): SandboxContainer[] {
  const rows = JSON.parse(json || "[]") as ListedContainer[];
  if (!Array.isArray(rows)) throw new Error("paw: `container ls --format json` did not print a list");
  return rows.flatMap((r) => {
    const labels = r.configuration?.labels ?? {};
    const space = labels["paw.space"];
    const agent = labels["paw.agent"];
    const id = r.configuration?.id;
    if (!space || !agent || !id) return [];
    return [{
      id,
      space,
      agent,
      state: r.status?.state ?? "unknown",
      memoryBytes: r.configuration?.resources?.memoryInBytes,
      ip: r.status?.networks?.[0]?.ipv4Address,
      started: r.status?.startedDate,
    }];
  });
}
