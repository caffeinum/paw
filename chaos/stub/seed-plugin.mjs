#!/usr/bin/env node
// Image-build step: give the container's ~/.claude the cotal plugin state every paw claude launch checks
// (src/cotal-plugin.ts), with no network: the cotal-mesh marketplace declared and pinned at PLUGIN_PINS[<connector
// version>], a "clone" at that commit holding the pinned connector's own plugin (its version stamped as the release's
// marketplace bundle carries it), and the organization's channel policy admitting it. Nothing is enabled: paw enables
// the plugin per launch, and lays its patched runtime into claude's plugin cache before each one.
// Fails the build unless paw's own checks then find nothing wrong.
//   node seed-plugin.mjs <paw checkout>
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [app] = process.argv.slice(2);
if (!app) throw new Error("usage: seed-plugin.mjs <paw checkout>");
const p = await import(pathToFileURL(join(app, "src", "cotal-plugin.ts")).href);
const { claudeDirs } = await import(pathToFileURL(join(app, "src", "claude-dirs.ts")).href);
const { claudeConnector } = await import(pathToFileURL(join(app, "node_modules", "@cotal-ai", "connector-claude-code", "dist", "index.js")).href);

const version = p.connectorVersion();
const sha = p.PLUGIN_PINS[version];
if (!sha) throw new Error(`seed-plugin: paw pins no ${p.COTAL_MARKETPLACE} commit for cotal ${version}`);
if (!claudeConnector.pluginRoot) throw new Error("seed-plugin: the connector declares no pluginRoot");

const dirs = claudeDirs();
const clone = join(dirs.config, "plugins", "marketplaces", p.COTAL_MARKETPLACE);
const pluginDir = join(clone, p.PLUGIN_SUBDIR);
mkdirSync(join(clone, ".git"), { recursive: true });
writeFileSync(join(clone, ".git", "HEAD"), `${sha}\n`);
cpSync(claudeConnector.pluginRoot, pluginDir, { recursive: true, dereference: true });
const manifest = join(pluginDir, ".claude-plugin", "plugin.json");
writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, "utf8")), version }, null, 2) + "\n");

const merge = (file, edit) => {
  const o = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  edit(o);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, JSON.stringify(o, null, 2) + "\n");
};
merge(join(dirs.config, "settings.json"), (o) => {
  (o.extraKnownMarketplaces ??= {})[p.COTAL_MARKETPLACE] = { source: { source: "git", url: p.COTAL_MARKETPLACE_URL, ref: sha } };
});
merge(join(dirs.config, "plugins", "known_marketplaces.json"), (o) => {
  o[p.COTAL_MARKETPLACE] = { source: { source: "git", url: p.COTAL_MARKETPLACE_URL, ref: sha }, installLocation: clone, lastUpdated: new Date().toISOString() };
});
merge(join(dirs.config, "remote-settings.json"), (o) => {
  o.channelsEnabled = true;
  o.allowedChannelPlugins = [{ marketplace: p.COTAL_MARKETPLACE, plugin: "cotal" }];
});

const problems = p.pluginLaunchProblems(dirs);
if (problems.length) throw new Error(`seed-plugin: paw still refuses the plugin:\n  - ${problems.join("\n  - ")}`);
console.log(`seed-plugin: ${p.COTAL_PLUGIN_ID} ${version} pinned at ${sha} in ${clone}`);
