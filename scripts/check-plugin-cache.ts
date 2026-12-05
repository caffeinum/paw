/**
 * claude's cached cotal plugin after a paw release whose patches/ hunks changed.
 *
 * The cache (`<config>/plugins/cache/cotal-mesh/cotal/<ver>`) is shared by every launch on the machine and keeps the
 * patched bundle the LAST launch wrote. A release that changes a connector patch (same cotal version) finds the
 * previous release's patched mcp.cjs there: neither its own bytes nor the clone's. Read as "foreign", every claude
 * launch and the release swap's pre-flight (`pluginLaunchProblems`) refused it until someone removed the cache dir.
 * Hermetic: a throwaway config dir and plugin clone; the "patched" bytes are node_modules' (what a launch writes).
 *   P1 an older paw-patched mcp.cjs (paw's patch marker, other bytes) is no doctor problem and is rewritten
 *   P2 a file without paw's marker that is not the clone's still refuses the launch, and doctor names it
 *   P3 the clone's own copy is still rewritten
 *
 *   node scripts/check-plugin-cache.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fakeCotalPlugin } from "./fixtures/cotal-plugin.ts";
import { COTAL_MARKETPLACE, PLUGIN_SUBDIR, connectorVersion, cotalPluginProblems, preparePluginCache, type PluginState } from "../src/cotal-plugin.ts";
import { claudeDirs } from "../src/claude-dirs.ts";

let failures = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
};

const RUNTIME = ["dist/seat.cjs", "dist/mcp.cjs", "dist/hook.cjs", "dist/monitor.cjs", "dist/command-reader.cjs"];
// the same resolution as src/cotal-plugin.ts connectorRoot()
const connector = dirname(fileURLToPath(new URL("../package.json", import.meta.resolve("@cotal-ai/connector-claude-code"))));
const patched = (f: string) => readFileSync(join(connector, f));
const version = connectorVersion();

function fixture(): { state: PluginState; cache: string; config: string } {
  const config = fakeCotalPlugin({ dir: realpathSync(mkdtempSync(join(tmpdir(), "paw-plugin-cache-"))) });
  const clone = join(config, "plugins", "marketplaces", COTAL_MARKETPLACE);
  const pluginDir = join(clone, PLUGIN_SUBDIR);
  // the clone's runtime: claude's own upstream bytes, never carrying paw's marker
  for (const f of RUNTIME) {
    mkdirSync(dirname(join(pluginDir, f)), { recursive: true });
    writeFileSync(join(pluginDir, f), `// upstream cotal ${f}\n`);
  }
  const cache = join(config, "plugins", "cache", COTAL_MARKETPLACE, "cotal", version);
  for (const f of RUNTIME) {
    mkdirSync(dirname(join(cache, f)), { recursive: true });
    writeFileSync(join(cache, f), patched(f));
  }
  return { state: { version, sha: "", clone, pluginDir, strayCache: [] }, cache, config };
}

const problemsOf = (config: string) => cotalPluginProblems({ ...claudeDirs({ CLAUDE_CONFIG_DIR: config }) }).problems.filter((p) => /cached cotal/.test(p));
const mcp = (cache: string) => join(cache, "dist", "mcp.cjs");

// P1 — the previous release's patched bundle: paw's marker, other bytes (a hunk changed)
{
  const { state, cache, config } = fixture();
  const older = Buffer.from(patched("dist/mcp.cjs").toString("utf8").replace(",ClosedConnectionError:errors_1.errors.ClosedConnectionError", ""));
  ok("P1 fixture: the older bundle differs from this release's and carries paw's marker", !older.equals(patched("dist/mcp.cjs")) && older.includes("/* paw patch:"));
  writeFileSync(mcp(cache), older);
  ok("P1 doctor / the release pre-flight raise no cache problem for another paw release's bundle", problemsOf(config).length === 0, problemsOf(config).join("; "));
  let err: Error | undefined;
  let written: string[] = [];
  try {
    written = preparePluginCache(config, state);
  } catch (e) {
    err = e as Error;
  }
  ok("P1 the launch rewrites it with this release's patched bundle", !err && written.includes(mcp(cache)) && readFileSync(mcp(cache)).equals(patched("dist/mcp.cjs")), err?.message ?? written.join(","));
}

// P2 — not paw's, not the clone's: still refused, loud
{
  const { state, cache, config } = fixture();
  writeFileSync(mcp(cache), "// something else entirely\n");
  ok("P2 doctor names a foreign cached bundle", problemsOf(config).some((p) => p.includes("dist/mcp.cjs")), problemsOf(config).join("; "));
  let err: Error | undefined;
  try {
    preparePluginCache(config, state);
  } catch (e) {
    err = e as Error;
  }
  ok("P2 the launch refuses it", /is neither the pinned cotal .* clone's nor paw's patched copy/.test(err?.message ?? ""), err?.message);
  ok("P2 …and leaves it as it was", readFileSync(mcp(cache), "utf8") === "// something else entirely\n");
}

// P3 — claude re-copied the clone's bundle over paw's
{
  const { state, cache, config } = fixture();
  writeFileSync(mcp(cache), readFileSync(join(state.pluginDir, "dist", "mcp.cjs")));
  const written = preparePluginCache(config, state);
  ok("P3 the clone's bundle is rewritten with paw's", written.includes(mcp(cache)) && readFileSync(mcp(cache)).equals(patched("dist/mcp.cjs")));
}

if (failures) {
  console.error(`\n${failures} plugin-cache check(s) failed`);
  process.exit(1);
}
console.log("\nplugin cache: all checks pass");
