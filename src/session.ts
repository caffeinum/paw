/**
 * Session helpers shared by the connector (launch), the spawn site (two-writer guard), and `paw
 * status` (pin health) — kept in a leaf module so addressing.ts needn't pull in the connector.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { isKeyLine, LEGACY_CWD_KEY, PERSONA_CWD_KEY } from "./persona-cwd.ts";

/**
 * The raw value of one frontmatter `key:` line in an agent file, or undefined when the key (or the
 * frontmatter) is absent. The persona is paw's whole per-agent record — name, folder (`pawCwd:`), pin,
 * harness, flags — so every reader goes through this one parse. Throws if the file is unreadable.
 */
export function personaValue(configPath: string, key: string): string | undefined {
  const line = frontmatterLines(resolve(configPath))?.find((l) => l.trimStart().startsWith(`${key}:`));
  return line?.slice(line.indexOf(`${key}:`) + key.length + 1).trim();
}

/** Parsed frontmatter per persona path, valid while the file's (mtime ns, size) is unchanged. A roster
 *  read asks ~5 keys of every persona (~150 files) and `paw web` asks every 10s; the files almost never
 *  change. Any write moves the nanosecond mtime, so a cached answer is never one the file no longer gives. */
const frontmatterCache = new Map<string, { stamp: string; lines: string[] | undefined }>();

function frontmatterLines(path: string): string[] | undefined {
  let stamp: string;
  try {
    const st = statSync(path, { bigint: true });
    stamp = `${st.mtimeNs}:${st.size}`;
  } catch {
    frontmatterCache.delete(path);
    readFileSync(path, "utf8"); // throws the same error an uncached read did
    throw new Error(`paw: ${path} could not be stat'd but could be read`);
  }
  const hit = frontmatterCache.get(path);
  if (hit?.stamp === stamp) return hit.lines;
  const lines = readFileSync(path, "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1].split("\n");
  frontmatterCache.set(path, { stamp, lines });
  return lines;
}

/** A scalar frontmatter value with quotes stripped. A missing file is "no value", not an error: listings
 *  read every registered agent, and one absent file must not take the whole view down. */
function scalar(configPath: string | undefined, key: string): string | undefined {
  if (!configPath || !existsSync(resolve(configPath))) return undefined;
  return personaValue(configPath, key)?.replace(/^["']|["']$/g, "") || undefined;
}

/**
 * Read a paw `resume:` session id from an agent file's YAML frontmatter, if present. paw writes this
 * at birth (a minted uuid) and when adopting an existing claude session; a config with no resume key
 * cold-starts. Returns undefined when the key is absent. Throws (fail-loud) if a declared config file
 * is unreadable, rather than silently cold-starting an intended resume.
 */
export function readResumeId(configPath: string | undefined): string | undefined {
  if (!configPath) return undefined;
  // Drop a YAML inline comment (requires whitespace before '#'), then quotes/whitespace.
  const value = personaValue(configPath, "resume")?.replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
  if (value?.startsWith("|") || value?.startsWith(">")) {
    throw new Error(`paw: resume id in ${configPath} looks like a YAML block scalar ("${value}"); a session id must be a single-line value`);
  }
  return value || undefined;
}

/**
 * Read the `claudeArgs:` line from an agent file's frontmatter — extra claude flags the operator
 * asked for when the agent was created (`paw claude --model opus --add-dir /x`), which the connector
 * replays on EVERY launch so a restart is the same claude they started.
 *
 * Stored as a JSON array, not a shell string: an arg can contain spaces (`--append-system-prompt "be
 * terse"`), and re-splitting a flattened string is the quoting bug this whole path exists to avoid.
 * A malformed value throws rather than silently launching without the operator's flags.
 */
export function readClaudeArgs(configPath: string | undefined): string[] {
  return readArgsKey(configPath, "claudeArgs", '["--model","opus"]');
}

/**
 * Read the `kitArgs:` line — kit flags the operator gave after `--` (`paw restart <agent> --agent kit --
 * -m grok-4.7 -e high`), appended VERBATIM to every `kit run` (src/kit.ts). Same JSON-array rule and
 * the same throw on a malformed value as {@link readClaudeArgs}.
 */
export function readKitArgs(configPath: string | undefined): string[] {
  return readArgsKey(configPath, "kitArgs", '["-m","grok-4.7"]');
}

function readArgsKey(configPath: string | undefined, key: string, example: string): string[] {
  const value = configPath ? personaValue(configPath, key) : undefined;
  if (!value) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error(`paw: ${key} in ${configPath} is not valid JSON (${value}) — expected an array like ${example}`);
  }
  if (!Array.isArray(parsed) || parsed.some((a) => typeof a !== "string"))
    throw new Error(`paw: ${key} in ${configPath} must be an array of strings, got ${value}`);
  return parsed as string[];
}

/** The persona's `agent:` frontmatter — which CONNECTOR runs this agent (codex, opencode, …).
 *  Absent ⇒ the manager's default ("claude", paw's opinionated connector). Durable in the persona so a
 *  restart/revival/wake respawns the SAME harness, not a claude with someone else's transcript. */
export function readAgentType(configPath: string | undefined): string | undefined {
  return scalar(configPath, "agent");
}

/** The persona's `headless:` flag — run this claude agent as `claude -p` (stream-json) with no TUI
 *  (docs/notes/headless.md). Absent ⇒ false (the TUI). Anything but `true`/`false` throws: a typo must
 *  not silently boot the other mode. */
export function readHeadless(configPath: string | undefined): boolean {
  const v = scalar(configPath, "headless");
  if (v === undefined || v === "false") return false;
  if (v === "true") return true;
  throw new Error(`paw: headless: in ${configPath} is "${v}" — expected true or false`);
}

/** The persona's `sandbox:` key — run this agent inside a VM (src/sandbox.ts). `container` (Apple's
 *  `container`) is the only kind; absent ⇒ no sandbox. Anything else throws: a typo must never boot the
 *  agent UNsandboxed on the host. */
export type SandboxKind = "container";
export function readSandbox(configPath: string | undefined): SandboxKind | undefined {
  const v = scalar(configPath, "sandbox");
  if (v === undefined) return undefined;
  if (v === "container") return v;
  throw new Error(`paw: sandbox: in ${configPath} is "${v}" — the only sandbox is \`container\` (Apple's container)`);
}

/** The persona's `runtime:` key — which runtime runs THIS seat, whatever the space's manager runs
 *  (cotal ≥0.107 picks a runtime per seat; docs/notes/lifecycle.md#per-seat-runtime). `pty` | `tmux`;
 *  absent ⇒ the manager's own. cmux is refused: a detached manager reaches the app only with the env
 *  `paw runtime cmux` gives it. Anything else throws: a typo must never boot it somewhere unexpected. */
export type SeatRuntime = "pty" | "tmux";
export function readSeatRuntime(configPath: string | undefined): SeatRuntime | undefined {
  const v = scalar(configPath, "runtime");
  if (v === undefined) return undefined;
  if (v === "pty" || v === "tmux") return v;
  if (v === "cmux") throw new Error(`paw: runtime: cmux in ${configPath} — a single cmux seat isn't supported; \`paw runtime cmux\` runs the whole space there`);
  throw new Error(`paw: runtime: in ${configPath} is "${v}" — expected pty or tmux`);
}

/** A sandboxed agent's own state on the host: `$PAW_HOME/spaces/<space>/sandbox/<name>`, beside the
 *  persona `…/spaces/<space>/personas/<name>.md` it is derived from. */
export function sandboxStateDir(configPath: string): string {
  return join(dirname(dirname(resolve(configPath))), "sandbox", basename(configPath, ".md"));
}

/** The sandboxed claude's CLAUDE_CONFIG_DIR, as the host sees it (mounted at /paw/claude in the VM):
 *  its transcripts, `.claude.json` and settings — so they survive every container restart. */
export function sandboxClaudeDir(configPath: string): string {
  return join(sandboxStateDir(configPath), "claude");
}

/** Default scheduling priority for agents: low, so their builds, tests and dev servers only get the CPU
 *  the operator's own apps leave free. `PAW_NICE` overrides the default; persona `nice:` overrides per agent. */
export const DEFAULT_NICE = 10;

export function parseNice(raw: string, where: string): number {
  const n = Number(raw);
  if (!/^-?\d+$/.test(raw) || n < 0 || n > 20) throw new Error(`paw: nice ${JSON.stringify(raw)} in ${where} — expected a whole number 0 (normal) … 20 (lowest)`);
  return n;
}

/** The agent's priority: persona `nice:` > PAW_NICE > DEFAULT_NICE. A bad value throws. */
export function readNice(configPath: string | undefined): number {
  const v = scalar(configPath, "nice");
  if (v !== undefined) return parseNice(v, configPath!);
  const env = process.env.PAW_NICE?.trim();
  return env ? parseNice(env, "PAW_NICE") : DEFAULT_NICE;
}

/** True when this agent writes a claude jsonl that `paw log` / the web trace can tail.
 *  Absent `agent:` is paw's default claude connector. `cotal`/`paw` are aliases of the same harness. */
export function isClaudeHarness(agentType: string | undefined): boolean {
  if (!agentType) return true;
  return agentType === "claude" || agentType === "cotal" || agentType === "paw";
}

/** True when this agent's conversation is a Claude Code jsonl at its `resume:` pin — the claude harness
 *  itself (~/.claude/projects), or kit (src/kit.ts), which writes the same format in the store its
 *  `storage:` names (see {@link transcriptRoots}). paw log, the web trace and the pin-health column
 *  read it the same way for both. */
export function writesClaudeTranscript(agentType: string | undefined): boolean {
  return isClaudeHarness(agentType) || agentType === "kit";
}

/**
 * Read the `shareTools:` line from an agent file's frontmatter — which of the operator's MCP servers
 * this agent gets, forwarded to the manager as `--share-tools` at spawn.
 *
 * Absent ⇒ undefined ⇒ EVERY server declared for the connector, which is cotal's own default and the
 * behaviour `paw mcp add` promises ("adds to all agents"). `none` is a real value meaning share
 * nothing, and is deliberately distinct from absent — "I chose none" must not read as "I said nothing".
 * Since cotal 0.69 the spawn op takes the parsed list (core's `parseShareSelection`), not this string.
 */
export function readShareTools(configPath: string | undefined): string | undefined {
  return scalar(configPath, "shareTools");
}

/** cotal ≥0.68 connectors no longer read the persona's `model:` themselves: the LAUNCHER resolves the
 *  model (flag, else this pin) and hands it over as `LaunchOpts.model`. */
export function readModel(configPath: string | undefined): string | undefined {
  return scalar(configPath, "model");
}

/** A persona readCwd refuses: it still has a legacy `cwd:` line. Refuses that one agent, never its space. */
export class LegacyCwdError extends Error {}

/** The folder a registered agent runs in (`pawCwd:`) — undefined for an orphaned persona (no folder).
 *  A legacy `cwd:` line (not migrated yet, ambiguous, or an older paw's write — src/persona-cwd-gate.ts) is
 *  refused with a {@link LegacyCwdError}, never read as the folder nor ignored. A scan over many personas
 *  reads each through {@link unlessRefused}. */
export function readCwd(configPath: string | undefined): string | undefined {
  if (configPath && existsSync(resolve(configPath)) && frontmatterLines(resolve(configPath))?.some((l) => isKeyLine(l, LEGACY_CWD_KEY))) {
    throw new LegacyCwdError(
      `paw: ${configPath} still has a \`${LEGACY_CWD_KEY}:\` line — cotal 0.192 refuses it and paw now keeps the folder in \`${PERSONA_CWD_KEY}:\`. ` +
        "paw moves it once no daemon from an older paw reads this space, and names the file on every run if it can't — `paw doctor` says which (personas.cwd)",
    );
  }
  return scalar(configPath, PERSONA_CWD_KEY);
}

const namedRefusals = new Set<string>();

/**
 * One persona's read inside a scan of many (a space's roster, every space's): a {@link LegacyCwdError} names
 * that file on stderr — once per process, so a daemon's tick doesn't repeat it — and the scan goes on
 * without it. One refused agent never hides the rest of its space. Any other error still throws.
 */
export function unlessRefused<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (e) {
    if (!(e instanceof LegacyCwdError)) throw e;
    if (!namedRefusals.has(e.message)) {
      namedRefusals.add(e.message);
      process.stderr.write(`${e.message} — left out until then\n`);
    }
    return undefined;
  }
}
/** Claude Code's own transcript store: `~/.claude/projects/<slug of cwd>/<id>.jsonl`. */
export function claudeProjectsRoot(): string {
  return join(homedir(), ".claude", "projects");
}

/** kit's own transcript store: `<KIT_HOME|~/.kit>/sessions/<slug of cwd>/<id>.jsonl` — the same slug and
 *  the same Claude Code JSONL format, but a different file: kit forks a claude session here on its first
 *  resume and appends only to its copy (kit's default storage mode). */
export function kitSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.KIT_HOME?.trim() || join(homedir(), ".kit"), "sessions");
}

/** Where a kit agent's session lives — the persona's `storage:` key. `kit` (absent ⇒ this) is kit's own
 *  store, forking a claude session on resume; `claude` is `kit run --overwrite`: read and append the
 *  claude transcript itself, so an agent that was a claude agent keeps ONE transcript. Anything else
 *  throws — a typo must not silently fork an agent off its claude session. */
export type KitStorage = "kit" | "claude";
export function readKitStorage(configPath: string | undefined): KitStorage {
  const v = scalar(configPath, "storage");
  if (v === undefined || v === "kit") return "kit";
  if (v === "claude") return "claude";
  throw new Error(`paw: storage: in ${configPath} is "${v}" — expected kit (kit's own store, the default) or claude (kit --overwrite)`);
}

/**
 * The transcript stores to search for an agent's sessions, in lookup order. A kit agent on kit's own
 * store looks there FIRST, then claude's (an id found there is the claude original kit forks on its
 * first resume); every other agent — claude, and kit with `storage: claude` — is claude-only. Never
 * search kit's store for a claude agent: the same id can exist in both with DIFFERENT continuations.
 */
export function transcriptRoots(agentType: string | undefined, storage: KitStorage = "kit"): string[] {
  return agentType === "kit" && storage === "kit" ? [kitSessionsRoot(), claudeProjectsRoot()] : [claudeProjectsRoot()];
}

/** {@link transcriptRoots} for a persona file (its `agent:` + `storage:`). No file ⇒ claude-only. */
export function personaTranscriptRoots(configPath: string | undefined): string[] {
  if (!configPath || !existsSync(resolve(configPath))) return [claudeProjectsRoot()];
  const agent = readAgentType(configPath);
  // A sandboxed agent writes ONLY into its own mounted stores — never ~/.claude or ~/.kit on the host: its claude
  // config dir (/paw/claude), and for kit on kit's own store its private home's `.kit/sessions` (KIT_HOME=/root/.kit).
  if (readSandbox(configPath)) {
    const claude = join(sandboxClaudeDir(configPath), "projects");
    if (agent !== "kit" || readKitStorage(configPath) === "claude") return [claude];
    return [join(process.env.PAW_HOME?.trim() || join(homedir(), ".paw"), "containers", basename(configPath, ".md"), ".kit", "sessions"), claude];
  }
  return transcriptRoots(agent, agent === "kit" ? readKitStorage(configPath) : undefined);
}

/**
 * True if a transcript for `sessionId` exists in one of `roots` (default: claude's projects), under any
 * cwd slug. Callers don't know the agent's cwd (the manager owns it since cotal #43), so we scan every
 * project dir. Decides resume-vs-create: a pinned id whose transcript exists is RESUMED (--resume); a
 * pin with no transcript yet is the agent's FIRST boot, so the session is CREATED at that exact id
 * (--session-id) — making the very first session durable, so the next restart can resume it.
 */
export function transcriptExists(sessionId: string, roots: string[] = [claudeProjectsRoot()]): boolean {
  return transcriptPath(sessionId, roots) !== undefined;
}

/** The path to `sessionId`'s transcript in the FIRST of `roots` that holds it, or undefined if none does.
 *  `slug` (a cwd's project-dir name) is tried first within each root — a shortcut inside a root, never a
 *  reason to prefer a later root over an earlier one. The same id in two project dirs of one root (`paw
 *  relocate` copies a session to the new folder's dir and keeps the original as a backup) → the NEWEST
 *  file: the copy the agent appends to, never the frozen original readdir order happens to list first. */
export function transcriptPath(sessionId: string, roots: string[] = [claudeProjectsRoot()], slug?: string): string | undefined {
  for (const root of roots) {
    if (!existsSync(root)) continue;
    if (slug && existsSync(join(root, slug, `${sessionId}.jsonl`))) return join(root, slug, `${sessionId}.jsonl`);
    let best: { file: string; mtimeMs: number } | undefined;
    for (const dir of readdirSync(root)) {
      const file = join(root, dir, `${sessionId}.jsonl`);
      if (!existsSync(file)) continue;
      const mtimeMs = statSync(file).mtimeMs;
      if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs };
    }
    if (best) return best.file;
  }
  return undefined;
}

/** {@link transcriptPath} for many sessions at once — the same answer per id (first root, then the
 *  NEWEST project dir copy, whose `<id>.jsonl` exists), from ONE listing of each project dir. Asked
 *  one id at a time, `paw status` probed every project dir per agent per column: ~100k existsSync. */
export function transcriptPaths(sessionIds: Iterable<string>, roots: string[] = [claudeProjectsRoot()]): Map<string, string> {
  const want = new Set(sessionIds);
  const out = new Map<string, string>();
  if (want.size === 0) return out;
  if (want.size <= 4) {
    for (const id of want) {
      const file = transcriptPath(id, roots);
      if (file) out.set(id, file);
    }
    return out;
  }
  const done = new Set<string>(); // found in an earlier root: a later root never overrides it
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for (const dir of listDir(root)) {
      let names: string[];
      try {
        names = listDir(join(root, dir));
      } catch {
        continue; // not a directory (or vanished) — transcriptPath's existsSync finds nothing there either
      }
      for (const n of names) {
        if (!n.endsWith(".jsonl")) continue;
        const id = n.slice(0, -".jsonl".length);
        if (!want.has(id) || done.has(id)) continue;
        const file = join(root, dir, n);
        if (!existsSync(file)) continue;
        const had = out.get(id);
        if (!had || statSync(file).mtimeMs > statSync(had).mtimeMs) out.set(id, file); // a relocated copy: newest wins, as transcriptPath
      }
    }
    for (const id of out.keys()) done.add(id);
  }
  return out;
}

/** A directory's entry names, re-read only when its mtime moves (adding, removing or renaming an entry
 *  always does). `transcriptPaths` lists ~400 project dirs per roster read, and `paw web` reads the
 *  roster every 10s; the listing is the same unless a session file was created or removed. */
const dirCache = new Map<string, { mtimeMs: number; names: string[] }>();

function listDir(dir: string): string[] {
  const mtimeMs = statSync(dir).mtimeMs;
  const hit = dirCache.get(dir);
  if (hit?.mtimeMs === mtimeMs) return hit.names;
  const names = readdirSync(dir);
  dirCache.set(dir, { mtimeMs, names });
  return names;
}

/** The last-modified time (ms) of `sessionId`'s transcript — a proxy for the agent's "last active"
 *  — or undefined if it has no transcript yet. Same scan as {@link transcriptExists}. */
export function transcriptMtime(sessionId: string, roots: string[] = [claudeProjectsRoot()]): number | undefined {
  const file = transcriptPath(sessionId, roots);
  return file ? statSync(file).mtimeMs : undefined;
}

/** A hermes agent's adopted Hermes profile (`hermesHome:`, src/hermes.ts) — absent ⇒ paw's own profile. */
export function readHermesHome(configPath: string | undefined): string | undefined {
  return scalar(configPath, "hermesHome");
}
