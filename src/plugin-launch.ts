/**
 * Turn cotal's claude launch into a plugin-channel launch: the seat is the `cotal@cotal-mesh` plugin's own server
 * (`plugin:cotal:cotal`), admitted by the organization's allowedChannelPlugins, instead of cotal's `--mcp-config`
 * entry behind `--dangerously-load-development-channels server:cotal` + `--plugin-dir <node_modules connector>`.
 *
 * cotal ≥0.145 binds `server:cotal` only to a server claude's own config declares (a user-scope `cotal` MCP entry —
 * global state paw never writes), and a dev-channel launch needs a person at its prompt. The plugin's server reads
 * the same launch env (material, control socket, COTAL_*) by inheriting claude's process env, exactly as cotal's
 * entry did. Every step checks cotal's shape and throws when it is not what this rewrite knows.
 */
import { claudeConnector } from "@cotal-ai/connector-claude-code";
import { readFileSync, writeFileSync } from "node:fs";
import { COTAL_PLUGIN_CHANNEL, LEGACY_DEV_CHANNELS_FLAG as DEV_FLAG } from "./cotal-plugin.ts";

const DEV_REF = "server:cotal";

/** Replace the one `flag value` pair in args with `replacement`. Throws unless exactly one is there. */
function replacePair(args: string[], flag: string, value: string, what: string, replacement: string[] = []): void {
  const at = (from: number) => args.findIndex((a, j) => j >= from && a === flag && args[j + 1] === value);
  const i = at(0);
  if (i === -1) throw new Error(`paw: cotal's claude launch has no \`${flag} ${value}\` (${what}) — src/plugin-launch.ts must learn cotal's new shape`);
  if (at(i + 1) !== -1) throw new Error(`paw: cotal's claude launch passes \`${flag} ${value}\` twice`);
  args.splice(i, 2, ...replacement);
}

interface McpConfig {
  mcpServers?: Record<string, unknown>;
}

/** Delete cotal's own `cotal` server from `--mcp-config` (inline JSON or cotal's 0600 file). Throws without one. */
function dropCotalServer(args: string[]): void {
  const i = args.indexOf("--mcp-config");
  if (i === -1 || i + 1 >= args.length) throw new Error("paw: cotal's claude launch has no --mcp-config — src/plugin-launch.ts must learn cotal's new shape");
  const raw = args[i + 1]!;
  const inline = raw.trimStart().startsWith("{");
  const cfg = JSON.parse(inline ? raw : readFileSync(raw, "utf8")) as McpConfig;
  if (!cfg.mcpServers?.cotal) throw new Error("paw: cotal's --mcp-config has no `cotal` server to replace with the plugin's");
  delete cfg.mcpServers.cotal;
  if (!inline) writeFileSync(raw, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  else if (Object.keys(cfg.mcpServers).length === 0) args.splice(i, 2);
  else args[i + 1] = JSON.stringify(cfg);
}

/** The plugin channel's flag pair for how claude admits it (src/cotal-plugin.ts channelAdmission). */
export function pluginChannelPair(mode: "allowlist" | "development"): [string, string] {
  return [mode === "allowlist" ? "--channels" : DEV_FLAG, COTAL_PLUGIN_CHANNEL];
}

/** Rewrite args in place. `--strict-mcp-config` goes too: under it claude connects no plugin server at all. */
export function toPluginChannel(args: string[], mode: "allowlist" | "development"): void {
  const root = claudeConnector.pluginRoot;
  if (!root) throw new Error("paw: @cotal-ai/connector-claude-code declares no pluginRoot — can't find its --plugin-dir");
  replacePair(args, DEV_FLAG, DEV_REF, "the dev channel the plugin replaces", pluginChannelPair(mode));
  replacePair(args, "--plugin-dir", root, "cotal's node_modules plugin, whose hooks would run beside the marketplace plugin's");
  for (let i; (i = args.indexOf("--strict-mcp-config")) !== -1; ) args.splice(i, 1);
  dropCotalServer(args);
}

/** The finished launch (persona claudeArgs included) carries the plugin channel once — as `--channels`, or on a
 *  personal plan as the dev channel naming only the plugin — and nothing that undoes it. */
export function assertPluginChannelOnly(args: string[]): void {
  const refsOf = (flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
  const channels = refsOf("--channels");
  const dev = refsOf(DEV_FLAG);
  const one = channels.length + dev.length === 1 && [...channels, ...dev][0] === COTAL_PLUGIN_CHANNEL;
  if (!one) {
    if (dev.length && dev.some((r) => r !== COTAL_PLUGIN_CHANNEL))
      throw new Error(`paw: this launch passes ${DEV_FLAG} ${JSON.stringify(dev)}, which cuts the seat off its plugin channel — drop it from the agent's claudeArgs (\`paw doctor\` personas.channels names the fix)`);
    throw new Error(`paw: a seat's only channel is ${COTAL_PLUGIN_CHANNEL}, this launch passes --channels ${JSON.stringify(channels)}${dev.length ? ` and ${DEV_FLAG} ${JSON.stringify(dev)}` : ""} — drop --channels from the agent's claudeArgs (\`paw doctor\` personas.channels)`);
  }
  if (args.includes("--strict-mcp-config"))
    throw new Error(`paw: this launch passes --strict-mcp-config, which cuts the seat off its plugin channel — drop it from the agent's claudeArgs (\`paw doctor\` personas.channels names the fix)`);
}
