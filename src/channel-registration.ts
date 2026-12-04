/**
 * Did claude register the cotal plugin's channel for a seat? claude's own word, read from its MCP log for the plugin's
 * server (`<cache>/<project>/mcp-logs-plugin-cotal-cotal/<start>.jsonl`): "Channel notifications registered", or
 * "Channel notifications skipped: <why>", logged as it connects the server. claude's screen is no proof either way:
 * 2.1.336 folds the "messages from plugin:cotal@cotal-mesh inject directly" notice under "N more notice hidden", and
 * prints it from the --channels flag alone, even when the server's registration is skipped.
 *
 * The connector records where each launch's claude logs ({@link recordChannelLaunch}, in buildLaunch); cotal's manager
 * asks {@link channelRegistration} once the seat's startup watch ends (patches/@cotal-ai__manager, seat-start.js).
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { COTAL_PLUGIN_CHANNEL } from "./cotal-plugin.ts";

/** claude's MCP server name for the plugin's seat, `plugin:<plugin>:<server>`. */
export const COTAL_PLUGIN_SERVER = "plugin:cotal:cotal";
const REGISTERED = "Channel notifications registered";
const SKIPPED = "Channel notifications skipped: ";
/** claude cuts a path segment here and appends a hash of the whole path. */
const SEGMENT_MAX = 200;
const POLL_MS = 250;
/** How long after the startup watch ends claude may take to log the registration: the seat has joined by then. */
export const REGISTRATION_BOUND_MS = 15_000;

/** claude's cache root (env-paths "claude-cli", as claude computes it) for a process with this home and env. */
export function claudeCacheRoot(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === "darwin") return join(home, "Library", "Caches", "claude-cli-nodejs");
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "claude-cli-nodejs", "Cache");
  return join(env.XDG_CACHE_HOME || join(home, ".cache"), "claude-cli-nodejs");
}

/** claude's path segment for a cwd or server name. One longer than {@link SEGMENT_MAX} ends in a hash paw doesn't
 *  compute: `long` is its prefix, matched against the directory listing. */
export function claudeSegment(s: string): { exact: string } | { long: string } {
  const seg = s.replace(/[^a-zA-Z0-9]/g, "-");
  return seg.length <= SEGMENT_MAX ? { exact: seg } : { long: `${seg.slice(0, SEGMENT_MAX)}-` };
}

export interface ChannelLaunch {
  /** claude's cache root as this host reads it (a sandboxed seat's is in its VM home). */
  cacheRoot: string;
  /** claude's cwd as claude sees it: the project segment of its log dir and each line's `cwd`. */
  cwd: string;
  /** Lines before this (ms) are an earlier launch's. Taken before the spawn, on the clock claude logs with. */
  since: number;
}

/** What paw keeps per launch until the manager knows the seat's cwd. */
type RecordedLaunch = Omit<ChannelLaunch, "cwd"> & { sandboxed: boolean };

export type ChannelVerdict = { registered: true } | { registered: false; skipped?: string };

/** The verdict in one MCP log's text for this launch: registered once any line says so, else the last skip seen.
 *  claude ends every line with "\n": the text after the last one is a line it is still writing, read next poll. */
export function channelVerdict(text: string, launch: Pick<ChannelLaunch, "cwd" | "since">): ChannelVerdict {
  let skipped: string | undefined;
  for (const line of text.split("\n").slice(0, -1)) {
    if (!line.includes("Channel notifications")) continue;
    const e = JSON.parse(line) as { debug?: unknown; timestamp?: unknown; cwd?: unknown };
    if (e.cwd !== launch.cwd || typeof e.timestamp !== "string" || Date.parse(e.timestamp) < launch.since || typeof e.debug !== "string") continue;
    if (e.debug === REGISTERED) return { registered: true };
    if (e.debug.startsWith(SKIPPED)) skipped = e.debug.slice(SKIPPED.length);
  }
  return { registered: false, ...(skipped !== undefined ? { skipped } : {}) };
}

/** The plugin server's MCP log dirs for this launch's cwd (more than one only for a long cwd's hashed segment). */
function logDirs(launch: ChannelLaunch): string[] {
  if (!existsSync(launch.cacheRoot)) return [];
  const project = claudeSegment(launch.cwd);
  const server = claudeSegment(COTAL_PLUGIN_SERVER);
  if (!("exact" in server)) throw new Error(`paw: claude's log segment for ${COTAL_PLUGIN_SERVER} is hashed — paw can't name its dir`);
  const projects = "exact" in project ? [project.exact] : readdirSync(launch.cacheRoot).filter((d) => d.startsWith(project.long));
  return projects.map((p) => join(launch.cacheRoot, p, `mcp-logs-${server.exact}`)).filter((d) => existsSync(d));
}

/** Read every log of this launch's dirs once. */
export function readChannelVerdict(launch: ChannelLaunch): ChannelVerdict {
  let skipped: string | undefined;
  for (const dir of logDirs(launch))
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".jsonl"))) {
      const v = channelVerdict(readFileSync(join(dir, f), "utf8"), launch);
      if (v.registered) return v;
      skipped = v.skipped ?? skipped;
    }
  return { registered: false, ...(skipped !== undefined ? { skipped } : {}) };
}

const launches = new Map<string, RecordedLaunch>();

/** Where seat `name`'s claude, about to launch, logs its channel registration: a sandboxed seat's claude runs in its
 *  VM (linux, `XDG_CACHE_HOME=/root/.cache`), whose home is `sandboxHome` on this host. */
export function recordChannelLaunch(name: string, o: { sandboxHome?: string }): void {
  const cacheRoot = o.sandboxHome
    ? claudeCacheRoot("linux", { XDG_CACHE_HOME: join(o.sandboxHome, ".cache") }, o.sandboxHome)
    : claudeCacheRoot(process.platform, process.env, homedir());
  launches.set(name, { cacheRoot, since: Date.now(), sandboxed: o.sandboxHome !== undefined });
}

/**
 * undefined once claude logged the plugin channel registered for seat `name`'s latest launch (in `cwd`, the folder the
 * manager launched it in); otherwise, after `boundMs`, why not — the skip claude logged, or that it logged none. Never
 * throws: cotal's manager stores the answer as the seat's startup notice.
 */
export async function channelRegistration(seat: { name: string; cwd: string | undefined }, boundMs = REGISTRATION_BOUND_MS): Promise<string | undefined> {
  const recorded = launches.get(seat.name);
  if (!recorded) return `paw recorded no plugin launch for "${seat.name}" in this manager, so nothing says claude registered its ${COTAL_PLUGIN_CHANNEL} channel`;
  if (!seat.cwd) return `the manager launched "${seat.name}" with no folder, so paw can't find claude's MCP log for ${COTAL_PLUGIN_SERVER}`;
  try {
    // claude logs process.cwd(): the real path on this host; a sandboxed seat's folder is mounted at the path as given.
    const launch: ChannelLaunch = { cacheRoot: recorded.cacheRoot, since: recorded.since, cwd: recorded.sandboxed ? seat.cwd : realpathSync(seat.cwd) };
    let v = readChannelVerdict(launch);
    for (const end = Date.now() + boundMs; !v.registered && Date.now() < end; v = readChannelVerdict(launch))
      await new Promise((r) => setTimeout(r, POLL_MS));
    if (v.registered) return undefined;
    return v.skipped !== undefined
      ? `claude skipped the ${COTAL_PLUGIN_CHANNEL} channel: ${v.skipped}`
      : `claude logged no ${COTAL_PLUGIN_CHANNEL} channel registration within ${boundMs / 1000}s (MCP logs for ${COTAL_PLUGIN_SERVER} under ${launch.cacheRoot}, cwd ${launch.cwd})`;
  } catch (e) {
    return `paw couldn't read claude's MCP log for ${COTAL_PLUGIN_SERVER} under ${recorded.cacheRoot}: ${(e as Error).message}`;
  }
}
