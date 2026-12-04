/**
 * The ONE `--settings` a paw claude launch carries. claude keeps only the last `--settings`, and three sources
 * set one: cotal (reasoning events / modes), a persona's `claudeArgs: --settings <file>` (the GitHub App identity),
 * and paw's per-launch plugin enablement. They are merged here, in argv order, into one inline JSON value.
 *
 * paw's part, per launch and never at user/local scope:
 *  - `enabledPlugins["cotal@cotal-mesh"] = true`: the seat's channel and its hooks (src/cotal-plugin.ts);
 *  - every OTHER plugin enabled at user, project or local scope (the agent's folder) that ships MCP servers → false.
 *    A plugin seat can't run under `--strict-mcp-config` (claude connects no plugin server there), so without
 *    strict these would start in every agent — the operator's own accounts (artil, slack) included. Their skills go
 *    with them;
 *  - `deniedMcpServers`: every user-scope, local-scope (`~/.claude.json` projects[folder]) and project-scope (each
 *    `.mcp.json` from the folder up, approved or not) MCP server the launch's own `--mcp-config` (what `paw mcp` shares,
 *    the persona's) does not declare — the operator's browser, accounts and tools are not an agent's. claude honours the key from `--settings` (verified 2026-12-03, claude -p init event);
 *  - `disableClaudeAiConnectors`: the operator's claude.ai connectors are never an agent's.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ClaudeDirs } from "./claude-dirs.ts";
import { COTAL_PLUGIN_ID } from "./cotal-plugin.ts";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

function deepMerge(a: Json, b: Json): Json {
  const out: Json = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(out[k]) && isObj(v) ? deepMerge(out[k] as Json, v) : v;
  return out;
}

/** Remove every `--settings X` / `--settings=X` from args (in place) and return the values in order. */
function takeSettings(args: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; ) {
    const a = args[i]!;
    if (a === "--settings") {
      if (i + 1 >= args.length) throw new Error("paw: the claude launch ends with a bare --settings");
      values.push(args[i + 1]!);
      args.splice(i, 2);
    } else if (a.startsWith("--settings=")) {
      values.push(a.slice("--settings=".length));
      args.splice(i, 1);
    } else i++;
  }
  return values;
}

/** A `--settings` value as JSON: inline, or a file read through `hostPath` (a sandboxed seat's VM path → host). */
function parseSettings(value: string, hostPath: (p: string) => string): Json {
  const inline = value.trimStart().startsWith("{");
  const file = inline ? undefined : hostPath(value);
  if (file !== undefined && !existsSync(file)) throw new Error(`paw: --settings ${value} — ${file} does not exist, so it can't be merged into the launch's one --settings`);
  const parsed: unknown = JSON.parse(inline ? value : readFileSync(file!, "utf8"));
  if (!isObj(parsed)) throw new Error(`paw: --settings ${value} is not a JSON object`);
  return parsed;
}

const readObj = (file: string): Json | undefined => {
  if (!existsSync(file)) return undefined;
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isObj(parsed)) throw new Error(`paw: ${file} is not a JSON object`);
  return parsed;
};

/** enabledPlugins as claude resolves them for a session in `cwd`: user, then the folder's project and local settings. */
function enabledPlugins(dirs: ClaudeDirs, cwd: string | undefined): Json {
  const files = [join(dirs.config, "settings.json"), ...(cwd ? [join(cwd, ".claude", "settings.json"), join(cwd, ".claude", "settings.local.json")] : [])];
  return files.reduce<Json>((acc, f) => {
    const e = readObj(f)?.enabledPlugins;
    return isObj(e) ? { ...acc, ...e } : acc;
  }, {});
}

/** Plugins enabled for a session in `cwd` (not cotal) that declare MCP servers, or whose install paw can't read — each to be turned off. */
export function mcpPluginsToDisable(dirs: ClaudeDirs, cwd?: string): string[] {
  const enabled = enabledPlugins(dirs, cwd);
  const installedFile = join(dirs.config, "plugins", "installed_plugins.json");
  const installed = existsSync(installedFile) ? (JSON.parse(readFileSync(installedFile, "utf8")) as Json).plugins : undefined;
  const records = isObj(installed) ? installed : {};
  return Object.entries(enabled)
    .filter(([id, on]) => on === true && id !== COTAL_PLUGIN_ID)
    .map(([id]) => id)
    .filter((id) => {
      const entries = records[id];
      const paths = Array.isArray(entries) ? entries.map((e) => (isObj(e) && typeof e.installPath === "string" ? e.installPath : undefined)) : [];
      if (paths.length === 0 || paths.some((p) => p === undefined || !existsSync(p))) return true;
      return paths.some((p) => {
        if (existsSync(join(p!, ".mcp.json"))) return true;
        const manifest = join(p!, ".claude-plugin", "plugin.json");
        return existsSync(manifest) && (JSON.parse(readFileSync(manifest, "utf8")) as Json).mcpServers !== undefined;
      });
    });
}

/** The server names every `--mcp-config` in args declares (inline JSON, or a file read through `hostPath`). */
function launchMcpServers(args: string[], hostPath: (p: string) => string): Set<string> {
  const names = new Set<string>();
  args.forEach((a, i) => {
    if (a !== "--mcp-config") return;
    const v = args[i + 1];
    if (v === undefined) throw new Error("paw: the claude launch ends with a bare --mcp-config");
    const cfg = v.trimStart().startsWith("{") ? (JSON.parse(v) as unknown) : readObj(hostPath(v));
    if (!isObj(cfg)) throw new Error(`paw: --mcp-config ${v} is not a JSON object`);
    for (const n of Object.keys(isObj(cfg.mcpServers) ? cfg.mcpServers : {})) names.add(n);
  });
  return names;
}

/** Every `.mcp.json` claude reads as project scope for a session in `cwd`: the folder's and each ancestor's. */
function projectMcpFiles(cwd: string): string[] {
  const files: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    const f = join(dir, ".mcp.json");
    if (existsSync(f)) files.push(f);
    if (dirname(dir) === dir) return files;
  }
}

/**
 * The MCP servers a session in `cwd` would load beyond the launch's own `--mcp-config`: user scope and `cwd`-local
 * (~/.claude.json), and project scope (every `.mcp.json` from `cwd` up) whether the operator approved it or not.
 */
export function mcpServersToDeny(dirs: ClaudeDirs, cwd: string | undefined, args: string[], hostPath: (p: string) => string): string[] {
  const user = readObj(dirs.userJson);
  const local = cwd && isObj(user?.projects) ? (user.projects as Json)[cwd] : undefined;
  const project = cwd ? projectMcpFiles(cwd).map((f) => readObj(f)!.mcpServers) : [];
  const declared = [user?.mcpServers, isObj(local) ? local.mcpServers : undefined, ...project].flatMap((m) => (isObj(m) ? Object.keys(m) : []));
  const shared = launchMcpServers(args, hostPath);
  return [...new Set(declared)].filter((n) => !shared.has(n));
}

/** Fold every `--settings` in args into one inline value carrying paw's per-launch plugin and MCP settings. Mutates args;
 *  idempotent, so a launch already folded can take more args (`paw claude --fg`'s passthrough) and be folded again. */
export function composeLaunchSettings(args: string[], o: { disable: string[]; deny: string[]; hostPath: (p: string) => string }): void {
  const merged = takeSettings(args).map((v) => parseSettings(v, o.hostPath)).reduce(deepMerge, {} as Json);
  const theirs = isObj(merged.enabledPlugins) ? merged.enabledPlugins : {};
  if (theirs[COTAL_PLUGIN_ID] === false) throw new Error(`paw: this agent's --settings turn ${COTAL_PLUGIN_ID} off — the seat would never reach the mesh; drop that key`);
  const denied = merged.deniedMcpServers ?? [];
  if (!Array.isArray(denied)) throw new Error(`paw: this agent's --settings deniedMcpServers is not an array`);
  const ours = deepMerge(merged, {
    enabledPlugins: { ...theirs, ...Object.fromEntries(o.disable.filter((id) => theirs[id] !== true).map((id) => [id, false])), [COTAL_PLUGIN_ID]: true },
    disableClaudeAiConnectors: true,
  });
  const entries = [...denied, ...o.deny.map((serverName) => ({ serverName }))];
  ours.deniedMcpServers = entries.filter((e, i) => entries.findIndex((x) => JSON.stringify(x) === JSON.stringify(e)) === i);
  args.push("--settings", JSON.stringify(ours));
}
