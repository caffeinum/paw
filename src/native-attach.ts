/**
 * Native (non-pty) attach for tmux — the multiplexer runtimes watch each agent in a real terminal
 * window, so there's no ws pty to stream (the manager's `attach` op throws by design). Instead paw
 * drives the multiplexer directly: select the agent's window, then attach (or switch-client if the
 * operator is already inside tmux). The manager names the per-space session `cotal-<space>` and each
 * window after the agent, so the target is deterministic — paw needn't parse the manager's guidance.
 *
 * cmux attach is intentionally NOT here: cmux agents live in a GUI app tab paw can't take a terminal
 * over, so `paw attach` just points the operator at the tab (see src/open.ts). pty keeps the ws path.
 */
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * TWO tmux servers on one socket path (2026-09-23): the running server's socket FILE disappeared (cause
 * not established), and the next `tmux new-session` — the manager spawning an agent — found no server
 * there and started a SECOND one, which now owns the path. The first server keeps running every agent
 * it had, but no `tmux` command can reach it: `paw attach` finds no window, the manager marks those
 * agents `exited`, and they are in fact heartbeating on the mesh. tmux's own remedy is SIGUSR1, which
 * makes a server recreate its socket — but the path is taken, so the newer server's socket has to be
 * moved aside first. This returns what `paw attach` needs to say that, or undefined when it isn't the
 * case (the agent really isn't in any tmux server, or it's in the one the socket reaches).
 */
export function tmuxSplit(holderPids: number[]): { agentServer: number; socketServer?: number; socketPath?: string } | undefined {
  const sh = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: ["ignore", "pipe", "ignore"], env: plainTmuxEnv() }).stdout?.toString().trim() ?? "";
  let agentServer: number | undefined;
  for (const pid of holderPids) {
    const ppid = Number(sh("ps", ["-o", "ppid=", "-p", String(pid)]));
    if (ppid > 1 && /^tmux\b/.test(sh("ps", ["-o", "command=", "-p", String(ppid)]))) {
      agentServer = ppid;
      break;
    }
  }
  if (!agentServer) return undefined;
  const socketServer = Number(sh("tmux", ["display-message", "-p", "#{pid}"])) || undefined;
  if (socketServer === agentServer) return undefined;
  const socketPath = sh("tmux", ["display-message", "-p", "#{socket_path}"]) || undefined;
  return { agentServer, socketServer, socketPath };
}

/** Does the agent's window exist in the tmux server the socket reaches? Exact name match. */
export function tmuxWindowExists(space: string, name: string): boolean {
  const r = spawnSync("tmux", ["list-windows", "-t", `=${tmuxSession(space)}`, "-F", "#{window_name}"], { stdio: ["ignore", "pipe", "ignore"], env: plainTmuxEnv() });
  return r.status === 0 && (r.stdout?.toString() ?? "").split("\n").includes(name);
}

/** The recovery, spelled out. Pure, so it's testable; paw never runs it itself — moving sockets under
 *  a live fleet is the operator's call, and the command is short enough to read before running. */
export function tmuxSplitAdvice(name: string, split: { agentServer: number; socketServer?: number; socketPath?: string }): string {
  const path = split.socketPath ?? "/private/tmp/tmux-$(id -u)/default";
  const aside = `${path}-${split.socketServer ?? "new"}`;
  return [
    `  ${name} is still running — in tmux server ${split.agentServer}, which lost its socket: the path now belongs to ${split.socketServer ? `server ${split.socketServer}` : "another server"}, so no tmux command (or paw) can reach it.`,
    `  every agent that server runs is in the same state: live on the mesh, marked exited by the manager.`,
    `  recover — move the newer server's socket aside, then have ${split.agentServer} recreate its own:`,
    `    mv ${path} ${aside} && kill -USR1 ${split.agentServer}`,
    `  agents started in the newer server stay reachable with:  tmux -S ${aside} attach`,
  ].join("\n");
}

function plainTmuxEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.TMUX_TMPDIR;
  delete env.TMUX;
  return env;
}

/** The tmux session the manager opens per space (manager.ts: `cotal-${space}`). */
export function tmuxSession(space: string): string {
  return `cotal-${space}`;
}

/**
 * tmux server outlives a tmux upgrade (2026-10-20): the live server kept running 3.5a after Homebrew
 * swapped the binary for 3.8 and deleted the 3.5a Cellar. Commands (`display`, `select-window`) still
 * cross versions, but a 3.8 client can't ATTACH to a 3.5a server — it dies with "open terminal failed:
 * not a terminal", which names nothing. Pure; returns the explanation on a mismatch, else undefined.
 * `matchingClient` is where a client of the server's version would live; `matchingClientExists` says
 * whether it is there. paw never picks a binary itself — it names one.
 */
export function tmuxVersionMismatch(m: {
  serverVersion: string;
  clientVersion: string;
  space: string;
  name: string;
  matchingClient: string;
  matchingClientExists: boolean;
}): string | undefined {
  const server = m.serverVersion.trim();
  const client = m.clientVersion.trim().replace(/^tmux\s+/, "");
  if (!server || !client || server === client) return undefined;
  const session = tmuxSession(m.space);
  const attach = `${m.matchingClient} attach-session -t '=${session}' \\; select-window -t '${session}:${m.name}'`;
  return [
    `paw: the tmux server is ${server} but this tmux client is ${client} — the server predates a tmux upgrade, and a ${client} client can't attach to a ${server} server ("open terminal failed: not a terminal").`,
    `  two ways out:`,
    m.matchingClientExists
      ? `  1. attach with a matching ${server} client:\n       ${attach}`
      : `  1. attach with a matching ${server} client — there is none at ${m.matchingClient}; build tmux ${server} there (github.com/tmux/tmux/releases, ./configure --prefix=${m.matchingClient.replace(/\/bin\/tmux$/, "")}), then:\n       ${attach}`,
    `  2. restart the tmux server so it runs ${client} — that kills every agent in it (the whole fleet), so only with the operator's go.`,
  ].join("\n");
}

/** Where a tmux client of `version` would be installed (the operator's side-by-side builds). */
export function matchingTmuxClient(version: string): string {
  return join(homedir(), ".local", "opt", `tmux-${version}`, "bin", "tmux");
}

/** Fail loud before attach-session when the server and client versions differ. A server the socket
 *  doesn't reach is left to the select-window error below, which already explains it. */
function assertTmuxVersionsMatch(space: string, name: string, env: NodeJS.ProcessEnv): void {
  const read = (args: string[]) => spawnSync("tmux", args, { stdio: ["ignore", "pipe", "ignore"], env });
  const srv = read(["display-message", "-p", "#{version}"]);
  if (srv.status !== 0) return;
  const cli = read(["-V"]);
  if (cli.status !== 0) throw new Error(`paw: \`tmux -V\` failed (exit ${cli.status}) — can't check the client against tmux server ${srv.stdout.toString().trim()}`);
  const serverVersion = srv.stdout.toString().trim();
  const matchingClient = matchingTmuxClient(serverVersion);
  const why = tmuxVersionMismatch({
    serverVersion,
    clientVersion: cli.stdout.toString(),
    space,
    name,
    matchingClient,
    matchingClientExists: existsSync(matchingClient),
  });
  if (why) throw new Error(why);
}

/**
 * Attach to a tmux-runtime agent's window. Selects `<session>:<name>` first (so the attach lands on
 * that agent, not whatever window was last active), then attaches — `switch-client` when already
 * inside tmux (attach-session refuses to nest), `attach-session` otherwise. Fails loud with the
 * manual command when tmux isn't reachable, the window is gone, or the server's tmux version isn't
 * the client's (see tmuxVersionMismatch).
 */
export function attachTmux(space: string, name: string): void {
  const session = tmuxSession(space);
  const target = `${session}:${name}`;
  const inside = !!process.env.TMUX?.trim();
  const verb = inside ? "switch-client" : "attach-session";

  // The manager pins its tmux server to the STANDARD default socket (lifecycle.defaultTmuxEnv strips
  // $TMUX/$TMUX_TMPDIR), so from a plain shell we must resolve tmux the same way — else a stray
  // TMUX_TMPDIR in the operator's env would send us to an empty socket ("no server running"). When
  // the operator is already INSIDE tmux we keep their ambient env: switch-client needs their real
  // client on the (default) server the manager also uses.
  let env: NodeJS.ProcessEnv = process.env;
  if (!inside) {
    env = { ...process.env };
    delete env.TMUX_TMPDIR;
  }

  // switch-client is an ordinary command and crosses versions; only attach-session needs a client
  // that speaks the server's protocol. Checked before select-window so a refusal changes nothing.
  if (!inside) assertTmuxVersionsMatch(space, name, env);

  // Point the session at the agent's window. A missing window is a real error — don't silently
  // attach to some other agent's window.
  const sel = spawnSync("tmux", ["select-window", "-t", target], { stdio: ["ignore", "ignore", "pipe"], env });
  if (sel.status !== 0) {
    const why = sel.stderr?.toString().trim() || `no tmux window "${name}" in ${session}`;
    throw new Error(`paw: can't find "${name}" in tmux (${why}). Is it running? \`paw status ${name}\``);
  }

  const res = spawnSync("tmux", [verb, "-t", session], { stdio: "inherit", env });
  if (res.error) {
    throw new Error(
      `paw: tmux ${verb} failed — ${res.error.message}. Attach manually: ` +
        `tmux attach-session -t ${session} \\; select-window -t ${target}`,
    );
  }
}

/** What a booting claude's terminal is showing, as far as paw may act on it. */
export type StartupScreen =
  | { kind: "trust" }
  /** claude's normal input box with its mode footer — booted and waiting for input, nothing to answer. */
  | { kind: "ready" }
  /** claude's dev-channel prompt: a personal plan's plugin seat (src/cotal-plugin.ts channelAdmission) shows it, and
   *  cotal's runtime answers it (the connector's `confirm`) — nothing for paw to log. */
  | { kind: "devChannel" }
  | { kind: "other"; prompt: boolean };

const TRUST_YES = /Yes, I trust this folder/;
/** The footer under claude's input box (permission mode / shortcuts hint). */
const READY_FOOTER = /bypass permissions on|accept edits on|plan mode on|shift\+tab to cycle|\? for shortcuts/i;
/** The input box's prompt line: `❯ …`/`> …`, bare or inside the box border `│ > │`. */
const INPUT_LINE = /^\s*[│|]?\s*[❯>](\s|$)/;

/** Is the BOTTOM of the screen claude's idle input box + footer? Only the last lines count: older
 *  scrollback above can still hold a dialog's leftover "Enter to confirm". Pure. */
export function isIdleInput(text: string): boolean {
  const tail = text.split("\n").filter((l) => l.trim()).slice(-8);
  return tail.some((l) => READY_FOOTER.test(l)) && tail.some((l) => INPUT_LINE.test(l));
}

/**
 * Classify a captured pane. Pure; exported for check:trust. The trust dialog is
 * the "Yes, I trust this folder" menu, whose DEFAULT is "No, exit" — a blind Enter there quits claude — and
 * 2.1.347's repository prompt ("Yes, I trust this folder and its repository", default "No, continue without…").
 * `prompt` marks an unrecognised screen that is waiting on a keypress, worth logging.
 */
export function classifyStartupScreen(text: string): StartupScreen {
  if (text.split("\n").some((l) => TRUST_YES.test(l))) return { kind: "trust" };
  if (isIdleInput(text)) return { kind: "ready" };
  if (text.includes("WARNING: Loading development channels")) return { kind: "devChannel" };
  return { kind: "other", prompt: /Enter to confirm|Esc to cancel|\(y\/n\)|\[Y\/n\]/i.test(text) };
}

/**
 * READ (never answer) claude's startup screen in an agent's tmux window.
 *
 * An allowlisted plugin-channel seat shows no dev-channels gate (a personal plan's does, answered by cotal's runtime
 * as its `confirm`): cotal's runtime presses Enter once at the channel's
 * registration notice (the connector's `confirm`) and ENDS the seat when it has not shown within 15s. The
 * workspace-trust dialog is no longer answered by anyone — paw pre-trusts the folder (src/cwd.ts, and again
 * in the connector right before the launch), so a dialog on screen means a concurrent claude rewrite won the
 * race and the seat ends at that bound. paw only NAMES what is on screen, for `cause()`.
 * Best-effort, never throws: a missing window or tmux is not a spawn failure.
 */
export function readStartupPrompt(
  space: string,
  name: string,
  env: NodeJS.ProcessEnv,
): { screen: StartupScreen; text: string } | undefined {
  const target = `${tmuxSession(space)}:${name}`;
  const cap = spawnSync("tmux", ["capture-pane", "-p", "-t", target], { encoding: "utf8", timeout: 2000, env });
  if (cap.status !== 0 || typeof cap.stdout !== "string") return undefined;
  return { screen: classifyStartupScreen(cap.stdout), text: cap.stdout };
}
