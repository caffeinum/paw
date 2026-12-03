/**
 * The ONE `--settings` a paw claude launch carries. claude keeps only the last `--settings`, and three sources
 * set one: cotal (reasoning events / modes), a persona's `claudeArgs: --settings <file>` (the GitHub App identity),
 * and paw's per-launch plugin enablement. They are merged here, in argv order, into one inline JSON value.
 *
 * paw's part, per launch and never at user/local scope:
 *  - `enabledPlugins["cotal@cotal-mesh"] = true`: the seat's channel and its hooks (src/cotal-plugin.ts);
 *  - every OTHER user-enabled plugin that ships MCP servers → false. A plugin seat can't run under
 *    `--strict-mcp-config` (claude connects no plugin server there), so without strict these would start in
 *    every agent — the operator's own accounts (artil, slack) included. Their skills go with them;
 *  - `disableClaudeAiConnectors`: the operator's claude.ai connectors are never an agent's.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { COTAL_PLUGIN_ID, type ClaudeDirs } from "./cotal-plugin.ts";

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

/** User-enabled plugins (not cotal) that declare MCP servers, or whose install paw can't read — each to be turned off. */
export function mcpPluginsToDisable(dirs: ClaudeDirs): string[] {
  const settingsFile = join(dirs.config, "settings.json");
  const enabled = existsSync(settingsFile) ? (JSON.parse(readFileSync(settingsFile, "utf8")) as Json).enabledPlugins : undefined;
  if (!isObj(enabled)) return [];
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

/** Fold every `--settings` in args into one inline value carrying paw's per-launch plugin settings. Mutates args. */
export function composeLaunchSettings(args: string[], o: { disable: string[]; hostPath: (p: string) => string }): void {
  const merged = takeSettings(args).map((v) => parseSettings(v, o.hostPath)).reduce(deepMerge, {} as Json);
  const theirs = isObj(merged.enabledPlugins) ? merged.enabledPlugins : {};
  if (theirs[COTAL_PLUGIN_ID] === false) throw new Error(`paw: this agent's --settings turn ${COTAL_PLUGIN_ID} off — the seat would never reach the mesh; drop that key`);
  const ours = deepMerge(merged, {
    enabledPlugins: { ...theirs, ...Object.fromEntries(o.disable.filter((id) => theirs[id] !== true).map((id) => [id, false])), [COTAL_PLUGIN_ID]: true },
    disableClaudeAiConnectors: true,
  });
  args.push("--settings", JSON.stringify(ours));
}
