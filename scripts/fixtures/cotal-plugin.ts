/**
 * A throwaway claude config dir holding the cotal-mesh marketplace exactly as src/cotal-plugin.ts requires it
 * (declared + pinned, the clone at the pinned commit, the plugin at paw's cotal release), pointed at by
 * CLAUDE_CONFIG_DIR — so a check can build a claude launch without touching the operator's ~/.claude.
 */
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COTAL_MARKETPLACE, COTAL_MARKETPLACE_URL, PLUGIN_PINS, connectorVersion } from "../../src/cotal-plugin.ts";

/** `dir` given: the fixture goes there (e.g. a temp HOME's `~/.claude`) and CLAUDE_CONFIG_DIR is left alone. */
export function fakeCotalPlugin(opts: { enabledPlugins?: Record<string, boolean>; dir?: string } = {}): string {
  const dir = opts.dir ?? realpathSync(mkdtempSync(join(tmpdir(), "paw-claude-cfg-")));
  const version = connectorVersion();
  const sha = PLUGIN_PINS[version]!;
  const source = { source: "git", url: COTAL_MARKETPLACE_URL, ref: sha };
  const clone = join(dir, "plugins", "marketplaces", COTAL_MARKETPLACE);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ extraKnownMarketplaces: { [COTAL_MARKETPLACE]: { source } }, enabledPlugins: opts.enabledPlugins ?? {} }));
  mkdirSync(join(clone, ".git"), { recursive: true });
  writeFileSync(join(clone, ".git", "HEAD"), `${sha}\n`);
  mkdirSync(join(clone, "claude-plugin", "cotal", ".claude-plugin"), { recursive: true });
  writeFileSync(join(clone, "claude-plugin", "cotal", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "cotal", version }));
  // The seat's server and a hooks file, in the pinned clone's shape: what claude (and the sandbox's readiness check) reads.
  writeFileSync(join(clone, "claude-plugin", "cotal", ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["--optimize-for-size", "--max-semi-space-size=1", "${CLAUDE_PLUGIN_ROOT}/dist/seat.cjs"] } } }));
  mkdirSync(join(clone, "claude-plugin", "cotal", "hooks"), { recursive: true });
  writeFileSync(join(clone, "claude-plugin", "cotal", "hooks", "hooks.json"), JSON.stringify({ hooks: {} }));
  writeFileSync(join(dir, "plugins", "known_marketplaces.json"), JSON.stringify({ [COTAL_MARKETPLACE]: { source, installLocation: clone } }));
  writeFileSync(join(dir, "remote-settings.json"), JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [{ marketplace: COTAL_MARKETPLACE, plugin: "cotal" }] }));
  if (!opts.dir) process.env.CLAUDE_CONFIG_DIR = dir;
  return dir;
}
