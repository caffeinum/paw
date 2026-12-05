/**
 * The cotal Claude Code plugin every paw claude seat joins the mesh through (`--channels plugin:cotal@cotal-mesh`).
 *
 * claude runs the plugin's own seat (`node ${CLAUDE_PLUGIN_ROOT}/dist/seat.cjs`, server `plugin:cotal:cotal`) and its
 * hooks from its cache of the `cotal-mesh` marketplace, whose runtime bundles paw replaces with its patched
 * connector's (same release, patches/ applied) — never `--plugin-dir` on node_modules. The seat and the manager's launcher
 * exchange a versioned control key and launch material, so the plugin MUST be the exact cotal release paw's
 * connector is: the marketplace is pinned to that release's commit ({@link PLUGIN_PINS}) and every launch and
 * `paw doctor` refuse a mismatch here. Never a git or claude spawn; its one write is claude's cached copy of this
 * plugin, which carries paw's patched runtime ({@link preparePluginCache}). A leaf: it never imports cotal.
 *
 * Pinning is the operator's one user-scope step, `paw plugin pin` (src/commands/plugin.ts): it declares
 * `extraKnownMarketplaces["cotal-mesh"].source = {git, url, ref: <sha>}` in claude's user settings and re-clones
 * at the commit; it enables nothing and adds no hook. The plugin is enabled PER LAUNCH only (src/launch-settings.ts).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type ClaudeDirs, claudeDirs } from "./claude-dirs.ts";
import { isClaudeHarness, readAgentType } from "./session.ts";

export const COTAL_MARKETPLACE = "cotal-mesh";
export const COTAL_PLUGIN_ID = `cotal@${COTAL_MARKETPLACE}`;
/** claude's channel ref for the plugin's server: the `--channels` value, and paw's mesh-seat marker in `ps`. */
export const COTAL_PLUGIN_CHANNEL = `plugin:${COTAL_PLUGIN_ID}`;
export const COTAL_MARKETPLACE_URL = "git@github.com:Cotal-AI/Cotal.git";
export const PLUGIN_SUBDIR = join("claude-plugin", "cotal");
/** claude's tool-name server segment for the plugin's server `plugin:cotal:cotal`: `mcp__plugin_cotal_cotal__cotal_dm`. */
export const COTAL_PLUGIN_TOOL_SERVER = "plugin_cotal_cotal";
/**
 * The code claude runs from the plugin: the seat, the MCP server it loads, the hook/monitor clients. Each is the
 * same bundle paw's connector ships, so claude's cached copy carries paw's patched one (patches/, the goodbye-flush
 * bound and PAW_BACKGROUND_PROBE live in mcp.cjs) — written by {@link preparePluginCache} before every launch.
 */
const PLUGIN_RUNTIME = ["dist/seat.cjs", "dist/mcp.cjs", "dist/hook.cjs", "dist/monitor.cjs", "dist/command-reader.cjs"];

/** cotal release → the Cotal.git commit its tag names (`v<ver>`, `@cotal-ai/*@<ver>`). A bump adds a row. */
export const PLUGIN_PINS: Readonly<Record<string, string>> = {
  "0.192.0": "1fa7d3f8b9c33aa3b4c6365f2cea16c409c96477",
};

/** claude's dev-channel flag: `server:cotal` behind it is the pre-plugin seat (refused in a launch now); the plugin behind
 *  it is how a personal-plan account (Pro/Max) loads the cotal plugin channel, which no allowlist of its own admits. */
export const LEGACY_DEV_CHANNELS_FLAG = "--dangerously-load-development-channels";

/** A seat's `ps` marker: the plugin channel (allowlisted or, on a personal plan, as a dev channel), or the dev channel a
 *  seat from an older release still runs on. */
const MESH_FLAGS = [`--channels ${COTAL_PLUGIN_CHANNEL}`, `${LEGACY_DEV_CHANNELS_FLAG} ${COTAL_PLUGIN_CHANNEL}`, `${LEGACY_DEV_CHANNELS_FLAG} server:cotal`];

/** Is this `ps` command line a paw/cotal mesh seat? Every managed claude carries one of {@link MESH_FLAGS}. */
export function isMeshCommand(cmd: string): boolean {
  return MESH_FLAGS.some((f) => cmd.includes(f));
}

/** paw's installed (patched) @cotal-ai/connector-claude-code dir. Resolved, not imported: named.ts/fleet.ts read
 *  this module's marker, and must not load cotal's connector bundle. */
function connectorRoot(): string {
  return dirname(fileURLToPath(new URL("../package.json", import.meta.resolve("@cotal-ai/connector-claude-code"))));
}

/** The cotal release paw's connector is — the version the plugin must be. */
export function connectorVersion(): string {
  const file = join(connectorRoot(), "package.json");
  const v = (JSON.parse(readFileSync(file, "utf8")) as { name?: unknown; version?: unknown });
  if (v.name !== "@cotal-ai/connector-claude-code" || typeof v.version !== "string" || !v.version) throw new Error(`paw: ${file} is not @cotal-ai/connector-claude-code's package.json with a version`);
  return v.version;
}

export interface PluginState {
  version: string;
  sha: string;
  /** the marketplace clone (`installLocation`) */
  clone: string;
  /** the plugin inside the clone */
  pluginDir: string;
  /** claude's cached copies of cotal other than this version's — residue to clean */
  strayCache: string[];
}

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The commit a git checkout is at: HEAD detached, or the branch HEAD names (loose ref or packed-refs). */
export function gitHead(dir: string): string {
  const git = join(dir, ".git");
  const head = readFileSync(join(git, "HEAD"), "utf8").trim();
  if (!head.startsWith("ref: ")) return head;
  const ref = head.slice(5);
  if (existsSync(join(git, ref))) return readFileSync(join(git, ref), "utf8").trim();
  const packed = existsSync(join(git, "packed-refs")) ? readFileSync(join(git, "packed-refs"), "utf8") : "";
  const line = packed.split("\n").find((l) => l.endsWith(` ${ref}`));
  if (!line) throw new Error(`paw: ${dir}'s HEAD names ${ref}, which neither .git/${ref} nor packed-refs holds`);
  return line.split(" ")[0]!;
}

/** The one source claude must declare and record for cotal-mesh: the git url, pinned at `sha`. */
export function pinnedSource(sha: string): { source: "git"; url: string; ref: string } {
  return { source: "git", url: COTAL_MARKETPLACE_URL, ref: sha };
}

export function isPinnedSource(v: unknown, sha: string): boolean {
  const s = obj(v);
  return !!s && s.source === "git" && s.url === COTAL_MARKETPLACE_URL && s.ref === sha;
}

/** The one command that pins the marketplace (src/commands/plugin.ts). */
export const PIN_COMMAND = "paw plugin pin";
const pinFix = `\`${PIN_COMMAND}\``;

/** Everything wrong with the cotal plugin on this machine, each with its fix; [] = launchable. */
export function cotalPluginProblems(dirs: ClaudeDirs = claudeDirs(), version = connectorVersion()): { problems: string[]; state?: PluginState } {
  const sha = PLUGIN_PINS[version];
  if (!sha) return { problems: [`paw knows no ${COTAL_MARKETPLACE} commit for cotal ${version} — add it to PLUGIN_PINS in src/cotal-plugin.ts`] };
  const problems: string[] = [];
  const plugins = join(dirs.config, "plugins");

  const settingsFile = join(dirs.config, "settings.json");
  const settings = existsSync(settingsFile) ? obj(readJson(settingsFile)) : undefined;
  if (obj(settings?.enabledPlugins)?.[COTAL_PLUGIN_ID] === true)
    problems.push(`${settingsFile} enables ${COTAL_PLUGIN_ID} at user scope — it adds cotal's hooks to every claude session on this machine; paw enables it per launch. Remove that enabledPlugins key`);
  const declared = obj(obj(obj(settings?.extraKnownMarketplaces)?.[COTAL_MARKETPLACE])?.source);
  if (!declared) problems.push(`${settingsFile} declares no ${COTAL_MARKETPLACE} marketplace — ${pinFix}`);
  else if (!isPinnedSource(declared, sha))
    problems.push(`${settingsFile}'s ${COTAL_MARKETPLACE} source is ${JSON.stringify(declared)}, not ${COTAL_MARKETPLACE_URL} pinned at ${sha} (cotal ${version}) — ${pinFix}`);

  if (existsSync(dirs.userJson) && obj(obj(readJson(dirs.userJson))?.mcpServers)?.cotal !== undefined)
    problems.push(`${dirs.userJson} declares a user-scope MCP server "cotal" — every paw seat would run it beside the plugin's (two seats, one identity). Remove it: \`claude mcp remove cotal --scope user\``);


  const knownFile = join(plugins, "known_marketplaces.json");
  const known = existsSync(knownFile) ? obj(obj(readJson(knownFile))?.[COTAL_MARKETPLACE]) : undefined;
  if (!known) return { problems: [...problems, `claude knows no ${COTAL_MARKETPLACE} marketplace (${knownFile}) — ${pinFix}`] };
  const source = obj(known.source);
  // claude lists no marketplace whose record's source differs from its declaration (claude 2.1.336, 2026-12-04):
  // a declaration pinned by hand over an unpinned record leaves every launch without the plugin.
  if (!isPinnedSource(source, sha))
    problems.push(`${knownFile}'s ${COTAL_MARKETPLACE} source is ${JSON.stringify(source)}, not ${COTAL_MARKETPLACE_URL} pinned at ${sha} (a \`cotal setup\`/\`up\` repoints it to a local dir; claude hides a marketplace whose record differs from its declaration) — ${pinFix}`);
  const clone = typeof known.installLocation === "string" ? known.installLocation : undefined;
  if (!clone || !existsSync(join(clone, ".git"))) return { problems: [...problems, `the ${COTAL_MARKETPLACE} clone ${clone ?? "(no installLocation)"} is missing — ${pinFix}`] };
  const head = gitHead(clone);
  if (head !== sha) problems.push(`the ${COTAL_MARKETPLACE} clone ${clone} is at ${head}, not ${sha} (cotal ${version}) — ${pinFix}`);

  const pluginDir = join(clone, PLUGIN_SUBDIR);
  const manifest = join(pluginDir, ".claude-plugin", "plugin.json");
  const pluginVersion = existsSync(manifest) ? obj(readJson(manifest))?.version : undefined;
  if (pluginVersion !== version)
    problems.push(`the cotal plugin in ${pluginDir} is ${JSON.stringify(pluginVersion ?? "missing")}, paw's connector is ${version} — the seat and the launcher refuse each other across releases. ${pinFix}`);

  const cacheRoot = dirname(pluginCacheDir(dirs.config, version));
  // claude writes a user-scope install record itself the first time a launch's --settings enables the plugin (seen
  // 2026-12-03, claude 2.1.336): harmless, nothing is enabled by it. One naming another copy than this release's is not.
  const installedFile = join(plugins, "installed_plugins.json");
  const installed = existsSync(installedFile) ? obj(obj(readJson(installedFile))?.plugins)?.[COTAL_PLUGIN_ID] : undefined;
  if (installed !== undefined && !Array.isArray(installed)) problems.push(`${installedFile}'s ${COTAL_PLUGIN_ID} entry is not a list — remove it; claude writes it again at the next launch`);
  for (const e of Array.isArray(installed) ? installed : [])
    if (obj(e)?.installPath !== join(cacheRoot, version))
      problems.push(`${installedFile} records ${COTAL_PLUGIN_ID} (${String(obj(e)?.scope)} scope) at ${String(obj(e)?.installPath)}, not cotal ${version}'s ${join(cacheRoot, version)} — remove that entry; claude writes it again at the next launch`);
  const cached = existsSync(cacheRoot) ? readdirSync(cacheRoot) : [];
  if (cached.includes(version))
    for (const [f, st] of runtimeStates(join(cacheRoot, version), pluginDir))
      if (st === "foreign")
        problems.push(`claude's cached cotal ${version} (${join(cacheRoot, version)}) has a ${f} that is neither the pinned clone's nor paw's patched one — remove that cache dir; the next launch writes it again`);
  return { problems, state: { version, sha, clone, pluginDir, strayCache: cached.filter((d) => d !== version).map((d) => join(cacheRoot, d)) } };
}

type RuntimeState = "patched" | "older" | "upstream" | "foreign" | "missing";

/** The marker every hunk in patches/ opens with: a cached bundle carrying it was written by a paw launch. */
const PAW_PATCH_MARK = "/* paw patch:";

/** Each runtime file of a cached plugin copy: paw's patched bundle, the patched bundle of another paw release (`older`:
 *  carries paw's patch marker, differs from this release's — every release whose patches/ hunks changed leaves one
 *  behind), the pinned clone's (claude's own copy), or other. */
function runtimeStates(cacheDir: string, pluginDir: string): Array<[string, RuntimeState]> {
  const connector = connectorRoot();
  return PLUGIN_RUNTIME.map((f) => {
    const at = join(cacheDir, f);
    if (!existsSync(at)) return [f, "missing"];
    const bytes = readFileSync(at);
    if (bytes.equals(readFileSync(join(connector, f)))) return [f, "patched"];
    const upstream = join(pluginDir, f);
    if (existsSync(upstream) && bytes.equals(readFileSync(upstream))) return [f, "upstream"];
    return [f, bytes.includes(PAW_PATCH_MARK) ? "older" : "foreign"];
  });
}

/** claude's cached copy of cotal `version` under the claude config dir `config` (what `${CLAUDE_PLUGIN_ROOT}` names). */
export function pluginCacheDir(config: string, version: string): string {
  return join(config, "plugins", "cache", COTAL_MARKETPLACE, "cotal", version);
}

/** Every regular file under `dir`, relative to it. */
function filesUnder(dir: string, rel = ""): string[] {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = join(rel, e.name);
    return e.isDirectory() ? filesUnder(dir, r) : e.isFile() ? [r] : [];
  });
}

/**
 * Everything that keeps a cached copy from serving the seat; [] = claude can start the plugin's server from it:
 * every file of the pinned clone's plugin is there (the runtime bundles as paw's patched ones, the rest as the clone
 * has them), so the manifest, `.mcp.json` (which names `dist/seat.cjs`) and the hooks are all claude would read.
 */
export function pluginCacheProblems(cacheDir: string, state: PluginState): string[] {
  if (!existsSync(cacheDir)) return [`${cacheDir} does not exist`];
  const runtime = new Set(PLUGIN_RUNTIME);
  const problems: string[] = [];
  const missing = filesUnder(state.pluginDir).filter((f) => !runtime.has(f) && (!existsSync(join(cacheDir, f)) || statSync(join(cacheDir, f)).size !== statSync(join(state.pluginDir, f)).size));
  if (missing.length) problems.push(`${cacheDir} lacks the pinned clone's ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ` (+${missing.length - 6} more)` : ""}`);
  const off = runtimeStates(cacheDir, state.pluginDir).filter(([, st]) => st !== "patched");
  if (off.length) problems.push(`${cacheDir} runs ${off.map(([f, st]) => `${f} (${st})`).join(", ")}, not paw's patched runtime`);
  return problems;
}

/**
 * Make claude's cached copy of the plugin ({@link pluginCacheDir}) complete and running paw's patched runtime. A copy
 * missing any of the pinned clone's files (none yet, or one left half-deleted — the 2026-12-04 VM caches holding only
 * LICENSE) is rebuilt whole in a staging dir beside it and swapped in by rename, so claude never meets a half-written
 * one; a complete copy only has each runtime bundle still the clone's, or another paw release's patched one, replaced (atomically) with paw's connector's.
 * Throws on a bundle that is neither, and unless the copy is complete and patched afterwards. Called right before each
 * claude launch; claude re-copying the cache from the clone is undone at the next one. Returns the paths it wrote.
 */
export function preparePluginCache(config: string, state: PluginState): string[] {
  const cacheDir = pluginCacheDir(config, state.version);
  const connector = connectorRoot();
  const written: string[] = [];
  const incomplete = !existsSync(cacheDir) || pluginCacheProblems(cacheDir, state).some((p) => p.includes(" lacks "));
  if (incomplete) {
    const staging = `${cacheDir}.paw-${process.pid}.staging`;
    rmSync(staging, { recursive: true, force: true });
    cpSync(state.pluginDir, staging, { recursive: true });
    for (const f of PLUGIN_RUNTIME) {
      mkdirSync(dirname(join(staging, f)), { recursive: true });
      writeFileSync(join(staging, f), readFileSync(join(connector, f)), { mode: 0o644 });
    }
    const old = `${cacheDir}.paw-${process.pid}.old`;
    if (existsSync(cacheDir)) renameSync(cacheDir, old);
    try {
      renameSync(staging, cacheDir);
    } catch (e) {
      // Another launch swapped its own complete copy in between: keep that one (checked below), drop ours.
      rmSync(staging, { recursive: true, force: true });
      if (!existsSync(cacheDir)) {
        rmSync(old, { recursive: true, force: true });
        throw new Error(`paw: could not put claude's cotal plugin cache in place at ${cacheDir}: ${(e as Error).message}`);
      }
    }
    rmSync(old, { recursive: true, force: true });
    written.push(cacheDir);
  } else {
    for (const [f, st] of runtimeStates(cacheDir, state.pluginDir)) {
      if (st === "patched") continue;
      if (st === "foreign") throw new Error(`paw: ${join(cacheDir, f)} is neither the pinned cotal ${state.version} clone's nor paw's patched copy — remove ${cacheDir}; the next launch writes it again`);
      const target = join(cacheDir, f);
      const tmp = `${target}.paw-${process.pid}.tmp`;
      try {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(tmp, readFileSync(join(connector, f)), { mode: 0o644 });
        renameSync(tmp, target);
      } catch (e) {
        throw new Error(`paw: could not write paw's patched ${f} into claude's cotal plugin cache ${cacheDir} (did something remove it meanwhile?): ${(e as Error).message}`);
      }
      written.push(target);
    }
  }
  const problems = pluginCacheProblems(cacheDir, state);
  if (problems.length) throw new Error(`paw: claude's cotal plugin cache can't serve the seat after paw wrote it — claude would start no mesh seat:\n  - ${problems.join("\n  - ")}`);
  return written;
}

/** Throw unless the cotal plugin claude will load is exactly paw's cotal release. Called on every claude launch. */
export function assertCotalPlugin(dirs: ClaudeDirs = claudeDirs()): PluginState {
  const { problems, state } = cotalPluginProblems(dirs);
  if (problems.length || !state) throw new Error(`paw: the cotal plugin can't serve this launch:\n  - ${problems.join("\n  - ")}`);
  return state;
}

/**
 * The pre-flight a release swap and a manager start run: every problem that would make each claude spawn refuse
 * (the plugin pin, the org's channel policy), found while the running release still serves. Read-only.
 */
export function pluginLaunchProblems(dirs: ClaudeDirs = claudeDirs()): string[] {
  const policy = channelPolicyProblem(dirs);
  return [...cotalPluginProblems(dirs).problems, ...(policy ? [policy] : [])];
}

/** The live persona files in these space dirs that launch a claude seat (no `agent:`, or a claude harness). */
export function claudeSeatPersonas(spaceDirs: string[]): string[] {
  return spaceDirs
    .map((d) => join(d, "personas"))
    .filter((d) => existsSync(d))
    .flatMap((d) => readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => join(d, e.name)))
    .filter((f) => isClaudeHarness(readAgentType(f)));
}

/**
 * Throw, naming `what` is refused, while {@link pluginLaunchProblems} reports anything and `claudePersonas` (the
 * personas `what` would launch as claude seats) is non-empty. With none, a host of kit/hermes/acp/codex seats only
 * gets a warning: each claude spawn still refuses on its own (connector.buildLaunch's assertCotalPlugin).
 */
export function assertPluginLaunchable(what: string, claudePersonas: string[], dirs: ClaudeDirs = claudeDirs()): void {
  const problems = pluginLaunchProblems(dirs);
  if (!problems.length) return;
  const list = `\n  - ${problems.join("\n  - ")}\n  (\`paw doctor\` row cotal.plugin)`;
  if (claudePersonas.length)
    throw new Error(`paw: ${what} refused — ${claudePersonas.length} claude ${claudePersonas.length === 1 ? "persona" : "personas"} here would fail on the cotal plugin:${list}`);
  console.error(`paw: ⚠ ${what}: no persona here is a claude seat, so it goes ahead — but any claude spawn refuses on the cotal plugin:${list}`);
}

/**
 * How claude admits the cotal plugin channel for this account:
 * - `allowlist`: the organization's cached policy (`remote-settings.json`) has channels on and lists the plugin in
 *   `allowedChannelPlugins` → `--channels plugin:cotal@cotal-mesh`, no prompt (Team/Enterprise);
 * - `development`: a personal plan (Pro/Max: claude's `oauthAccount.organizationType`) has no organization policy, and
 *   claude's own channel allowlist has no cotal-mesh — `--channels` drops it ("not on the approved channels allowlist",
 *   seen 2026-12-04). It loads as `--dangerously-load-development-channels plugin:cotal@cotal-mesh`, whose one startup
 *   prompt the startup watch answers (connector.ts).
 * Anything else is a problem string: the launch refuses.
 */
export type ChannelAdmission = { mode: "allowlist" | "development" } | { problem: string };

const PERSONAL_PLANS = new Set(["claude_max", "claude_pro"]);

/** claude's `oauthAccount.organizationType` for the signed-in account, or undefined with no account in its user config
 *  (a token-only login: CLAUDE_CODE_OAUTH_TOKEN). */
function accountPlan(dirs: ClaudeDirs): string | undefined {
  if (!existsSync(dirs.userJson)) return undefined;
  const t = obj(obj(readJson(dirs.userJson))?.oauthAccount)?.organizationType;
  if (t !== undefined && typeof t !== "string") throw new Error(`paw: ${dirs.userJson} oauthAccount.organizationType is ${JSON.stringify(t)}, not a string`);
  return t;
}

export function channelAdmission(dirs: ClaudeDirs = claudeDirs()): ChannelAdmission {
  const file = join(dirs.config, "remote-settings.json");
  const policy = existsSync(file) ? obj(readJson(file)) : undefined;
  // No list = claude's default allowlist, which has no cotal-mesh: only an explicit entry admits the channel.
  const allowed = policy?.allowedChannelPlugins;
  const listed = Array.isArray(allowed) && allowed.some((e) => obj(e)?.marketplace === COTAL_MARKETPLACE && obj(e)?.plugin === "cotal");
  if (policy?.channelsEnabled === true && listed) return { mode: "allowlist" };
  const plan = accountPlan(dirs);
  if (plan !== undefined && PERSONAL_PLANS.has(plan) && policy?.channelsEnabled !== false) return { mode: "development" };
  if (!policy) return { problem: `${file} is missing — claude has not cached the organization's settings; run \`claude\` once while signed in` };
  if (policy.channelsEnabled !== true) return { problem: `the organization's settings (${file}) do not set channelsEnabled: true — no channel reaches any seat` };
  return { problem: `the organization's allowedChannelPlugins (${file}) do not list {marketplace: ${COTAL_MARKETPLACE}, plugin: cotal} — claude drops the seat's channel` };
}

/** The org's channel policy as a launch problem, or undefined when {@link channelAdmission} admits the channel. */
export function channelPolicyProblem(dirs: ClaudeDirs = claudeDirs()): string | undefined {
  const a = channelAdmission(dirs);
  return "problem" in a ? a.problem : undefined;
}
