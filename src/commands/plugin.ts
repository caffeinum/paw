/**
 * `paw plugin pin` — pin claude's cotal-mesh marketplace to the Cotal.git commit paw's cotal release is
 * ({@link PLUGIN_PINS}, src/cotal-plugin.ts): the one user-scope step every claude seat needs. It declares the
 * marketplace in claude's USER settings (`extraKnownMarketplaces`, `$CLAUDE_CONFIG_DIR` honoured) and moves claude's
 * clone to the commit. It never enables the plugin (that stays per launch, src/launch-settings.ts), never touches
 * claude's plugin cache, and never touches a running agent. Idempotent; prints every change; exits non-zero while
 * the plugin still can't serve a claude seat (`paw doctor` cotal.plugin).
 *
 * Why not "edit the settings, then `claude plugin marketplace update`": claude 2.1.336 lists no marketplace whose
 * record (`plugins/known_marketplaces.json`) differs from its declaration — `update` then answers "not found" — and
 * `add` refuses a source the declaration doesn't name (proven 2026-12-04 on throwaway CLAUDE_CONFIG_DIRs). So the
 * declaration goes first, then `marketplace add <url>#<sha>` re-records and re-clones at the commit; a record
 * already pinned whose clone moved gets `marketplace update`, which re-clones at the record's ref.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { registry, type Command } from "@cotal-ai/core";
import { claudeUserSettingsPath, editClaudeUserSettings } from "../bypass-consent.ts";
import { claudeDirs } from "../claude-dirs.ts";
import { COTAL_MARKETPLACE, COTAL_MARKETPLACE_URL, PLUGIN_PINS, connectorVersion, gitHead, isPinnedSource, pinnedSource, pluginLaunchProblems } from "../cotal-plugin.ts";

const USAGE = "plugin pin";
/** claude's default 120s clone bound timed out on Cotal.git (2026-12-04); the operator's own value wins. */
const GIT_TIMEOUT_MS = "300000";

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** claude's own record of the marketplace (`plugins/known_marketplaces.json`), or undefined when it has none. */
function knownRecord(config: string): Record<string, unknown> | undefined {
  const file = join(config, "plugins", "known_marketplaces.json");
  if (!existsSync(file)) return undefined;
  const all = obj(JSON.parse(readFileSync(file, "utf8")));
  if (!all) throw new Error(`paw: ${file} is not a JSON object`);
  return obj(all[COTAL_MARKETPLACE]);
}

const cloneOf = (rec: Record<string, unknown> | undefined): string | undefined => (typeof rec?.installLocation === "string" ? rec.installLocation : undefined);
/** The commit a clone is at, or undefined when there is none. */
const headOf = (clone: string | undefined): string | undefined => (clone && existsSync(join(clone, ".git")) ? gitHead(clone) : undefined);

/** Declare the pinned source in the user settings; returns the line saying what changed. */
function pinDeclaration(sha: string): string {
  const file = claudeUserSettingsPath();
  const want = pinnedSource(sha);
  let before: unknown;
  const wrote = editClaudeUserSettings(`pin the ${COTAL_MARKETPLACE} marketplace`, (settings) => {
    const markets = settings.extraKnownMarketplaces ?? {};
    if (!obj(markets)) throw new Error(`paw: ${file}'s extraKnownMarketplaces is ${JSON.stringify(markets)}, not an object — fix it by hand`);
    const entry = (markets as Record<string, unknown>)[COTAL_MARKETPLACE];
    if (entry !== undefined && !obj(entry)) throw new Error(`paw: ${file}'s extraKnownMarketplaces["${COTAL_MARKETPLACE}"] is ${JSON.stringify(entry)}, not an object — fix it by hand`);
    before = obj(entry)?.source;
    if (isPinnedSource(before, sha)) return false;
    settings.extraKnownMarketplaces = { ...(markets as Record<string, unknown>), [COTAL_MARKETPLACE]: { ...obj(entry), source: want } };
    return true;
  });
  return wrote
    ? `${file}: extraKnownMarketplaces["${COTAL_MARKETPLACE}"].source ${before === undefined ? "(none)" : JSON.stringify(before)} → ${JSON.stringify(want)}`
    : `${file}: extraKnownMarketplaces["${COTAL_MARKETPLACE}"] already pinned at ${sha} — unchanged`;
}

/** Run one `claude plugin marketplace …` under the same config dir; throws unless claude reports `ok`. */
function claudeMarketplace(args: string[]): string {
  const env = { ...process.env, CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS: process.env.CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS ?? GIT_TIMEOUT_MS };
  const shown = `claude plugin marketplace ${args.join(" ")}`;
  console.log(`  running \`${shown}\` (CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS=${env.CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS})…`);
  const r = spawnSync("claude", ["plugin", "marketplace", ...args, "--json"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: Number(env.CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS) + 60_000 });
  if (r.error) throw new Error(`paw: \`${shown}\` failed to run: ${r.error.message}`);
  const last = r.stdout.trim().split("\n").at(-1) ?? "";
  let result: Record<string, unknown> | undefined;
  try {
    result = obj(JSON.parse(last));
  } catch {
    result = undefined;
  }
  if (r.status !== 0 || result?.outcome !== "ok")
    throw new Error(`paw: \`${shown}\` failed (exit ${r.status}): ${String(result?.message ?? (r.stderr.trim() || last || "no output"))}`);
  return String(result.message ?? "ok");
}

const where = (rec: Record<string, unknown> | undefined): string => {
  const clone = cloneOf(rec);
  return `record ${rec ? JSON.stringify(rec.source) : "(none)"}, clone ${clone ?? "(none)"} at ${headOf(clone) ?? "nothing"}`;
};

/** Bring claude's record and clone to the pin: `add` re-records an unpinned one, `update` re-clones a pinned one. */
function pinClone(config: string, sha: string): void {
  const before = knownRecord(config);
  const was = where(before);
  if (isPinnedSource(before?.source, sha) && headOf(cloneOf(before)) === sha) {
    console.log(`  claude's ${COTAL_MARKETPLACE} ${was} — unchanged`);
    return;
  }
  const msg = isPinnedSource(before?.source, sha)
    ? claudeMarketplace(["update", COTAL_MARKETPLACE])
    : claudeMarketplace(["add", `${COTAL_MARKETPLACE_URL}#${sha}`, "--scope", "user"]);
  const after = knownRecord(config);
  console.log(`  claude: ${msg.split("\n").at(-1)}`);
  console.log(`  claude's ${COTAL_MARKETPLACE} ${was}\n    → ${where(after)}`);
  if (!isPinnedSource(after?.source, sha) || headOf(cloneOf(after)) !== sha)
    throw new Error(`paw: claude reported success, but its ${COTAL_MARKETPLACE} ${where(after)} — not pinned at ${sha}`);
}

export function pinPlugin(): void {
  const config = claudeDirs().config;
  const version = connectorVersion();
  const sha = PLUGIN_PINS[version];
  if (!sha) throw new Error(`paw: paw knows no ${COTAL_MARKETPLACE} commit for cotal ${version} — add it to PLUGIN_PINS in src/cotal-plugin.ts`);
  console.log(`paw plugin pin: ${COTAL_MARKETPLACE} → ${COTAL_MARKETPLACE_URL} at ${sha} (cotal ${version}), claude config ${config}`);
  console.log(`  ${pinDeclaration(sha)}`);
  pinClone(config, sha);
  console.log(`✓ ${COTAL_MARKETPLACE} pinned at ${sha}; the plugin stays enabled per launch only`);

  const left = pluginLaunchProblems();
  if (left.length) {
    console.error(`paw: the pin is done, but the cotal plugin still can't serve a claude seat (${left.length}):\n  - ${left.join("\n  - ")}`);
    process.exitCode = 1;
  }
}

function plugin(argv: string[]): void {
  if (argv.length !== 1 || argv[0] !== "pin") throw new Error(`paw: usage: paw ${USAGE} (machine-wide: no --space, no other argument; got ${JSON.stringify(argv)})`);
  pinPlugin();
}

const pluginCommand: Command = {
  kind: "command",
  name: "plugin",
  group: "Setup",
  summary: "pin claude's cotal-mesh marketplace to the cotal release paw runs (user-scope declaration + clone; never enables it)",
  usage: USAGE,
  run: async (a) => plugin([...a.raw]),
};

registry.register(pluginCommand);
