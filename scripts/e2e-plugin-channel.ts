/**
 * END-TO-END: a real claude seat on the cotal plugin channel is confirmed from claude's own registration log, not its
 * screen, on an ISOLATED broker with a THROWAWAY claude config dir (the cotal-mesh marketplace cloned at the pin, the
 * machine's Claude token in its settings `env`):
 *
 *   1. logged in → claude logs "Channel notifications registered" → the seat stores NO startupNotice, even when its
 *      screen folds the channel notice under "N more notice hidden";
 *   2. the same agent respawned (`--resume` its pin) → still none;
 *   3. a folder nobody seeded: paw's pre-trust lands in $CLAUDE_CONFIG_DIR/.claude.json (never ~/.claude.json), so
 *      the first launch never shows claude's folder-trust dialog;
 *   4. a second agent with the token gone (claude logs "Channel notifications skipped: …") → the startupNotice is
 *      stored and manager.log names claude's skip reason.
 *
 *   PATH=<nats-server dir>:$PATH PAW_HOME=/tmp/<short> PAW_SPACE=chan-test-<n> PAW_RELEASE=dev PAW_COTAL_ROOT=<tmp> \
 *     node scripts/e2e-plugin-channel.ts
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import "../src/broker-guard-nats.ts";
import { removeMesh } from "@cotal-ai/workspace";

const space = process.env.PAW_SPACE ?? "";
if (!process.env.PAW_HOME || !space.startsWith("chan-test") || process.env.PAW_RELEASE !== "dev" || !process.env.PAW_COTAL_ROOT)
  throw new Error("isolated run only: PAW_HOME, PAW_SPACE=chan-test-*, PAW_RELEASE=dev, PAW_COTAL_ROOT");
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
const tokenFile = join(homedir(), ".paw", "secrets", "claude-oauth-token");
if (!existsSync(tokenFile)) throw new Error(`needs the machine's Claude token at ${tokenFile}`);

const { COTAL_MARKETPLACE, COTAL_MARKETPLACE_URL, PLUGIN_PINS, connectorVersion } = await import("../src/cotal-plugin.ts");
const { seedSandboxClaude } = await import("../src/sandbox.ts");
const { claudeCacheRoot, claudeSegment } = await import("../src/channel-registration.ts");

// The throwaway claude config: claude, the connector and the manager all read it through CLAUDE_CONFIG_DIR.
const cc = realpathSync(mkdtempSync(join(tmpdir(), "pawchan-cc-")));
process.env.CLAUDE_CONFIG_DIR = cc;
const sha = PLUGIN_PINS[connectorVersion()]!;
const clone = join(cc, "plugins", "marketplaces", COTAL_MARKETPLACE);
mkdirSync(clone, { recursive: true });
const git = (...a: string[]) => execFileSync("git", ["-C", clone, ...a], { stdio: ["ignore", "ignore", "inherit"], timeout: 300_000 });
git("init", "-q");
git("remote", "add", "origin", `ssh://${COTAL_MARKETPLACE_URL.replace(":", "/")}`);
git("fetch", "-q", "--depth", "1", "origin", sha);
git("-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD");
const editJson = (file: string, edit: (o: Record<string, any>) => void) => {
  const o = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
  edit(o);
  writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
};
const seed = (cwd: string) => {
  seedSandboxClaude(cc, cwd, { cotalPin: sha });
  editJson(join(cc, "plugins", "known_marketplaces.json"), (o) => (o[COTAL_MARKETPLACE].installLocation = clone));
};
const setToken = (on: boolean) =>
  editJson(join(cc, "settings.json"), (o) => {
    if (on) o.env = { CLAUDE_CODE_OAUTH_TOKEN: readFileSync(tokenFile, "utf8").trim() };
    else delete o.env;
  });

const port = await new Promise<number>((r) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});
process.env.PAW_SERVER = `nats://127.0.0.1:${port}`;
process.env.PAW_RUNTIME = "tmux";
process.env.PAW_MODEL ??= "haiku";
const nats = spawn("nats-server", ["-js", "-p", String(port), "-a", "127.0.0.1", "-sd", mkdtempSync(join(tmpdir(), "pawchanjs-"))], { stdio: "ignore" });

const { ManagerControl } = await import("../src/control.ts");
const { ensureAgentSpawned, setFolderName } = await import("../src/addressing.ts");
const { ensure, stop, managerLogPath } = await import("../src/lifecycle.ts");
const { pawServer } = await import("../src/server.ts");
const { capturePane } = await import("../src/unstick.ts");
const { classifyStartupScreen } = await import("../src/native-attach.ts");

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ctl = new ManagerControl(space, pawServer(space));
type Row = { name: string; mesh?: string; startupNotice?: string };
const row = async (name: string): Promise<Row | undefined> => ((await ctl.ps()).data as Row[] | undefined)?.find((r) => r.name === name);
/** The seat's row once its startup verdict is in: the hook runs after the seat joins, the reply carries any notice. */
const settled = async (name: string): Promise<Row | undefined> => {
  for (let i = 0; i < 40; i++) {
    const r = await row(name);
    if (r?.mesh && r.mesh !== "absent") return r;
    await sleep(1000);
  }
  return row(name);
};
const folder = (name: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `pawchan-${name}-`)));
  seed(dir);
  setFolderName(space, dir, name);
  return dir;
};
const logFrom = () => (existsSync(managerLogPath(space)) ? readFileSync(managerLogPath(space), "utf8").length : 0);
const logSince = (at: number) => (existsSync(managerLogPath(space)) ? readFileSync(managerLogPath(space), "utf8").slice(at) : "");
const registrationLines = (cwd: string) => {
  const seg = claudeSegment(cwd);
  if (!("exact" in seg)) throw new Error(`test folder path too long: ${cwd}`);
  const dir = join(claudeCacheRoot(process.platform, process.env, homedir()), seg.exact, "mcp-logs-plugin-cotal-cotal");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n")).filter((l) => l.includes("Channel notifications"));
};

try {
  const on = folder("chon");
  const off = folder("choff");
  // One signed-in turn caches the organization's settings (remote-settings.json: the channel allowlist).
  setToken(true);
  execFileSync("claude", ["-p", "say ok", "--model", "haiku"], { cwd: on, stdio: ["ignore", "ignore", "inherit"], timeout: 120_000 });
  if (!existsSync(join(cc, "remote-settings.json"))) throw new Error(`claude cached no organization settings in ${cc}`);
  await ensure({ needMesh: true, needManager: true, space });

  // ── 1. registered ──────────────────────────────────────────────────────────────────────────────────
  await ensureAgentSpawned(ctl, { space, name: "chon", cwd: on });
  await sleep(18_000); // the startup watch + the hook's read have ended
  const r1 = await settled("chon");
  const screen = capturePane(space, "chon") ?? "";
  console.log(screen.split("\n").filter((l) => l.trim()).map((l) => `    | ${l}`).join("\n"));
  ok("claude logged the plugin channel registered", registrationLines(on).some((l) => l.includes("Channel notifications registered")), registrationLines(on).join(" | "));
  ok("the seat joined", !!r1 && r1.mesh !== "absent", JSON.stringify(r1));
  ok("…and NO startupNotice is stored", !!r1 && r1.startupNotice === undefined, r1?.startupNotice);
  console.log(`  (screen ${/notices? hidden/.test(screen) ? "folds the channel notice under \"N more notice hidden\"" : /inject directly in this session/.test(screen) ? "shows the channel notice" : "shows neither"})`);

  // ── 2. respawned on --resume ────────────────────────────────────────────────────────────────────────
  await ctl.despawn("chon");
  await sleep(4000);
  await ensureAgentSpawned(ctl, { space, name: "chon", cwd: on });
  await sleep(18_000);
  const r2 = await settled("chon");
  ok("the respawned seat (--resume) stores no startupNotice either", !!r2 && r2.mesh !== "absent" && r2.startupNotice === undefined, JSON.stringify(r2));
  await ctl.despawn("chon");

  // ── 3. trusted in CLAUDE_CONFIG_DIR ─────────────────────────────────────────────────────────────────
  const fresh = folder("chtrust");
  editJson(join(cc, ".claude.json"), (o) => delete o.projects[fresh]);
  const trustOf = (file: string) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).projects?.[fresh]?.hasTrustDialogAccepted : undefined);
  let booting = true;
  let sawTrust = false;
  const watcher = (async () => {
    while (booting) {
      if (classifyStartupScreen(capturePane(space, "chtrust") ?? "").kind === "trust") sawTrust = true;
      await sleep(250);
    }
  })();
  const spawnError = await ensureAgentSpawned(ctl, { space, name: "chtrust", cwd: fresh }).then(() => undefined, (e: Error) => e.message);
  await sleep(10_000);
  booting = false;
  await watcher;
  const r4 = await settled("chtrust");
  ok("the unseeded folder's first launch came up", !spawnError && !!r4 && r4.mesh !== "absent", spawnError ?? JSON.stringify(r4));
  ok("…without ever showing claude's folder-trust dialog", !sawTrust);
  ok("paw pre-trusted it in $CLAUDE_CONFIG_DIR/.claude.json", trustOf(join(cc, ".claude.json")) === true);
  ok("…and wrote nothing for it to ~/.claude.json", trustOf(join(homedir(), ".claude.json")) === undefined);
  await ctl.despawn("chtrust");

  // ── 4. not registered ───────────────────────────────────────────────────────────────────────────────
  setToken(false);
  const at = logFrom();
  await ensureAgentSpawned(ctl, { space, name: "choff", cwd: off });
  await sleep(18_000);
  const r3 = await settled("choff");
  const log = logSince(at);
  ok("claude logged the channel skipped", registrationLines(off).some((l) => l.includes("Channel notifications skipped")), registrationLines(off).join(" | "));
  ok("the seat joined anyway", !!r3 && r3.mesh !== "absent", JSON.stringify(r3));
  ok("…and its startupNotice IS stored", !!r3?.startupNotice && /did not register the plugin:cotal@cotal-mesh channel/.test(r3.startupNotice), r3?.startupNotice);
  ok("manager.log names claude's skip reason", /! choff: claude skipped the plugin:cotal@cotal-mesh channel: /.test(log), log.split("\n").filter((l) => l.includes("choff")).slice(-4).join(" | "));
} finally {
  await ctl.close().catch(() => {});
  await stop({ space }).catch((e) => console.error("stop:", (e as Error).message));
  removeMesh(space);
  nats.kill("SIGTERM");
}
console.log(fails ? `${fails} FAILED` : "e2e passed");
process.exit(fails ? 1 : 0);
