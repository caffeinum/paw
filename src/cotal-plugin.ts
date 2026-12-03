/**
 * The cotal Claude Code plugin every paw claude seat joins the mesh through (`--channels plugin:cotal@cotal-mesh`).
 *
 * claude runs the plugin's own seat (`node ${CLAUDE_PLUGIN_ROOT}/dist/seat.cjs`, server `plugin:cotal:cotal`) and its
 * hooks from the `cotal-mesh` marketplace — never paw's node_modules copy. The seat and the manager's launcher
 * exchange a versioned control key and launch material, so the plugin MUST be the exact cotal release paw's
 * connector is: the marketplace is pinned to that release's commit ({@link PLUGIN_PINS}) and every launch and
 * `paw doctor` refuse a mismatch here. File reads only — never a git or claude spawn, never a write. A leaf:
 * it never imports cotal.
 *
 * Pinning is the operator's one user-scope step (it enables nothing, adds no hook):
 *   `extraKnownMarketplaces["cotal-mesh"].source.ref = <sha>` in ~/.claude/settings.json, then
 *   `claude plugin marketplace update cotal-mesh`. The plugin is enabled PER LAUNCH only (src/launch-settings.ts).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export const COTAL_MARKETPLACE = "cotal-mesh";
export const COTAL_PLUGIN_ID = `cotal@${COTAL_MARKETPLACE}`;
/** claude's channel ref for the plugin's server: the `--channels` value, and paw's mesh-seat marker in `ps`. */
export const COTAL_PLUGIN_CHANNEL = `plugin:${COTAL_PLUGIN_ID}`;
export const COTAL_MARKETPLACE_URL = "git@github.com:Cotal-AI/Cotal.git";
const PLUGIN_SUBDIR = join("claude-plugin", "cotal");
/** The files claude runs from the plugin: the seat, the MCP server it loads, the hook client. */
const PLUGIN_RUNTIME = ["dist/seat.cjs", "dist/mcp.cjs", "dist/hook.cjs"];

/** cotal release → the Cotal.git commit its tag names (`v<ver>`, `@cotal-ai/*@<ver>`). A bump adds a row. */
export const PLUGIN_PINS: Readonly<Record<string, string>> = {
  "0.192.0": "1fa7d3f8b9c33aa3b4c6365f2cea16c409c96477",
};

const MESH_FLAG = `--channels ${COTAL_PLUGIN_CHANNEL}`;

/** Is this `ps` command line a paw/cotal mesh seat? Every managed claude carries the plugin channel flag. */
export function isMeshCommand(cmd: string): boolean {
  return cmd.includes(MESH_FLAG);
}

export interface ClaudeDirs {
  /** claude's config dir: `$CLAUDE_CONFIG_DIR`, else `~/.claude` */
  config: string;
  /** claude's user config file: `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` */
  userJson: string;
}

export function claudeDirs(env: NodeJS.ProcessEnv = process.env, home = homedir()): ClaudeDirs {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  if (dir && !isAbsolute(dir)) throw new Error(`paw: CLAUDE_CONFIG_DIR="${dir}" is not absolute — paw cannot know which plugin store claude reads`);
  return { config: dir || join(home, ".claude"), userJson: join(dir || home, ".claude.json") };
}

/** The cotal release paw's connector is — the version the plugin must be. */
export function connectorVersion(): string {
  // Resolved, not imported: named.ts/fleet.ts read this module's marker, and must not load cotal's connector bundle.
  const file = fileURLToPath(new URL("../package.json", import.meta.resolve("@cotal-ai/connector-claude-code")));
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

function pinCommand(sha: string): string {
  return `set extraKnownMarketplaces["${COTAL_MARKETPLACE}"].source = {"source":"git","url":"${COTAL_MARKETPLACE_URL}","ref":"${sha}"} in ~/.claude/settings.json, then \`claude plugin marketplace update ${COTAL_MARKETPLACE}\``;
}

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
  if (!declared) problems.push(`${settingsFile} declares no ${COTAL_MARKETPLACE} marketplace — ${pinCommand(sha)}`);
  else if (declared.source !== "git" || declared.url !== COTAL_MARKETPLACE_URL || declared.ref !== sha)
    problems.push(`${settingsFile}'s ${COTAL_MARKETPLACE} source is ${JSON.stringify(declared)}, not ${COTAL_MARKETPLACE_URL} pinned at ${sha} (cotal ${version}) — ${pinCommand(sha)}`);

  if (existsSync(dirs.userJson) && obj(obj(readJson(dirs.userJson))?.mcpServers)?.cotal !== undefined)
    problems.push(`${dirs.userJson} declares a user-scope MCP server "cotal" — every paw seat would run it beside the plugin's (two seats, one identity). Remove it: \`claude mcp remove cotal --scope user\``);

  const installedFile = join(plugins, "installed_plugins.json");
  const installed = existsSync(installedFile) ? obj(obj(readJson(installedFile))?.plugins)?.[COTAL_PLUGIN_ID] : undefined;
  if (Array.isArray(installed) && installed.some((e) => obj(e)?.scope === "user"))
    problems.push(`${installedFile} installs ${COTAL_PLUGIN_ID} at user scope — \`claude plugin uninstall ${COTAL_PLUGIN_ID} --scope user\``);

  const knownFile = join(plugins, "known_marketplaces.json");
  const known = existsSync(knownFile) ? obj(obj(readJson(knownFile))?.[COTAL_MARKETPLACE]) : undefined;
  if (!known) return { problems: [...problems, `claude knows no ${COTAL_MARKETPLACE} marketplace (${knownFile}) — ${pinCommand(sha)}`] };
  const source = obj(known.source);
  if (source?.source !== "git" || source.url !== COTAL_MARKETPLACE_URL)
    problems.push(`${knownFile}'s ${COTAL_MARKETPLACE} source is ${JSON.stringify(source)}, not git ${COTAL_MARKETPLACE_URL} (a \`cotal setup\`/\`up\` repoints it to a local dir) — ${pinCommand(sha)}`);
  const clone = typeof known.installLocation === "string" ? known.installLocation : undefined;
  if (!clone || !existsSync(join(clone, ".git"))) return { problems: [...problems, `the ${COTAL_MARKETPLACE} clone ${clone ?? "(no installLocation)"} is missing — \`claude plugin marketplace update ${COTAL_MARKETPLACE}\``] };
  const head = gitHead(clone);
  if (head !== sha) problems.push(`the ${COTAL_MARKETPLACE} clone ${clone} is at ${head}, not ${sha} (cotal ${version}) — ${pinCommand(sha)}`);

  const pluginDir = join(clone, PLUGIN_SUBDIR);
  const manifest = join(pluginDir, ".claude-plugin", "plugin.json");
  const pluginVersion = existsSync(manifest) ? obj(readJson(manifest))?.version : undefined;
  if (pluginVersion !== version)
    problems.push(`the cotal plugin in ${pluginDir} is ${JSON.stringify(pluginVersion ?? "missing")}, paw's connector is ${version} — the seat and the launcher refuse each other across releases. ${pinCommand(sha)}`);

  const cacheRoot = join(plugins, "cache", COTAL_MARKETPLACE, "cotal");
  const cached = existsSync(cacheRoot) ? readdirSync(cacheRoot) : [];
  if (cached.includes(version))
    for (const f of PLUGIN_RUNTIME) {
      const a = join(cacheRoot, version, f);
      const b = join(pluginDir, f);
      if (!existsSync(a) || !existsSync(b) || !readFileSync(a).equals(readFileSync(b)))
        problems.push(`claude's cached cotal ${version} (${join(cacheRoot, version)}) differs from the pinned clone at ${f} — remove that cache dir; claude re-copies it from the clone`);
    }
  return { problems, state: { version, sha, clone, pluginDir, strayCache: cached.filter((d) => d !== version).map((d) => join(cacheRoot, d)) } };
}

/** Throw unless the cotal plugin claude will load is exactly paw's cotal release. Called on every claude launch. */
export function assertCotalPlugin(dirs: ClaudeDirs = claudeDirs()): PluginState {
  const { problems, state } = cotalPluginProblems(dirs);
  if (problems.length || !state) throw new Error(`paw: the cotal plugin can't serve this launch:\n  - ${problems.join("\n  - ")}`);
  return state;
}

/** The org's channel policy as claude last cached it (`remote-settings.json`): channels on, and this plugin allowed. */
export function channelPolicyProblem(dirs: ClaudeDirs = claudeDirs()): string | undefined {
  const file = join(dirs.config, "remote-settings.json");
  if (!existsSync(file)) return `${file} is missing — claude has not cached the organization's settings; run \`claude\` once while signed in`;
  const policy = obj(readJson(file));
  if (policy?.channelsEnabled !== true) return `the organization's settings (${file}) do not set channelsEnabled: true — no channel reaches any seat`;
  const allowed = policy.allowedChannelPlugins;
  if (Array.isArray(allowed) && !allowed.some((e) => obj(e)?.marketplace === COTAL_MARKETPLACE && obj(e)?.plugin === "cotal"))
    return `the organization's allowedChannelPlugins (${file}) do not list {marketplace: ${COTAL_MARKETPLACE}, plugin: cotal} — claude drops the seat's channel`;
  return undefined;
}
