/**
 * e2e:sandbox-claude — a SANDBOXED CLAUDE seat (the real claude in paw's image, signed in as live seats are) joins an
 * AUTHED cotal broker at the repo's pin on the cotal plugin channel, and answers a DM from the VM.
 *
 * The 2026-12-04 incident (team2027, cotal 0.192, claude 2.1.304 in the image): every `sandbox: container` claude seat
 * (vercel, betterstack) booted with `--channels plugin:cotal@cotal-mesh`, the plugin enabled, the marketplace pinned —
 * and never joined: claude loads an enabled marketplace plugin only through its install record
 * (`plugins/installed_plugins.json`), which paw never wrote into the VM's claude dir. claude logged
 * `Plugin "cotal" not cached at /paw/cotal-mesh` (plugin-cache-miss), started no `plugin:cotal:cotal` server, and only
 * then wrote the record — for the next launch. Steps:
 *
 *   0. control, model-free (`claude -p` with a bogus key, `--debug-file`): in paw's image, a claude dir holding paw's
 *      prepared cache but NO record reports plugin-cache-miss and starts no seat; the same dir after paw's
 *      `recordSandboxPluginInstall` starts `plugin:cotal:cotal` — so a pass below means the record is what fixed it;
 *   1. `paw start` of a sandboxed claude persona: one labelled container, live on the mesh;
 *   2. in the VM: the cache is the whole plugin with paw's patched runtime, the record names it, the seat process runs,
 *      and claude's MCP log for `plugin:cotal:cotal` registered the channel;
 *   3. a DM `reply with just the word: <w>` is answered by the VM's claude;
 *   4. `paw stop` leaves no container; teardown leaves no process or container naming the space.
 *
 * Sign-in is the live seats' own: the Claude OAuth token file (PAW_CLAUDE_TOKEN_FILE, default ~/.paw/secrets/
 * claude-oauth-token) is read by paw's launcher into the VM's env — one short model turn is spent. Isolation: own PAW_HOME,
 * COTAL_HOME, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR (the cotal-mesh marketplace at paw's pin copied from
 * E2E_COTAL_MESH_CLONE, else fetched), a decoy PAW_SPACE, a dead PAW_SERVER; the broker on the vmnet gateway; container
 * names carry the test space, never a live one.
 *
 *   npm i --prefix /tmp/cotal192 --ignore-scripts cotal-ai@0.192.0
 *   COTAL_BIN=/tmp/cotal192/node_modules/cotal-ai/dist/cotal.js E2E_COTAL_MESH_CLONE=<pinned clone> node scripts/e2e-sandbox-claude.ts
 *
 * Needs `container` running and the default sandbox image built (`paw sandbox build`). E2E_SANDBOX_HOST overrides the
 * broker address (default 192.168.64.1). E2E_KEEP=1 keeps the temp dirs.
 */
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

if (process.argv[2] === "--register") {
  // A folder agent registered as a sandboxed CLAUDE agent (no `agent:`), as vercel/betterstack are.
  const [, , , space, dir, name] = process.argv;
  const { setFolderName, ensurePersonaFile, setPersonaKeys } = await import("../src/addressing.ts");
  setFolderName(space!, dir!, name!);
  ensurePersonaFile(space!, name!, { kind: "folder" });
  setPersonaKeys(space!, name!, { pawCwd: dir, sandbox: "container", sandboxMemory: "2G", sandboxSkills: "false" });
  process.exit(0);
}
if (process.argv[2] === "--prepare-cache") {
  // paw's own cache preparation into a bare claude dir; `record` adds paw's install record (the fix).
  const [, , , dir, record] = process.argv;
  const { assertCotalPlugin, preparePluginCache } = await import("../src/cotal-plugin.ts");
  const { claudeDirs } = await import("../src/claude-dirs.ts");
  const { recordSandboxPluginInstall, seedSandboxClaude, SANDBOX_COTAL_MARKETPLACE } = await import("../src/sandbox.ts");
  const plugin = assertCotalPlugin(claudeDirs());
  seedSandboxClaude(dir!, "/tmp", { ownMcp: true, cotalPin: plugin.sha });
  preparePluginCache(dir!, plugin);
  if (record === "record") recordSandboxPluginInstall(dir!, plugin);
  console.log(JSON.stringify({ clone: plugin.clone, mount: SANDBOX_COTAL_MARKETPLACE }));
  process.exit(0);
}

const COTAL = process.env.COTAL_BIN ?? "";
if (!COTAL || !existsSync(COTAL)) throw new Error("e2e:sandbox-claude needs COTAL_BIN=<cotal-ai package>/dist/cotal.js (see the header)");
const want = JSON.parse(readFileSync(join(REPO, "node_modules/@cotal-ai/cli/package.json"), "utf8")).version as string;
const have = JSON.parse(readFileSync(join(dirname(dirname(COTAL)), "package.json"), "utf8")) as { name: string; version: string };
if (have.name !== "cotal-ai") throw new Error(`COTAL_BIN is ${have.name}, not the cotal-ai package`);
if (have.version !== want) throw new Error(`COTAL_BIN is cotal-ai@${have.version}; the repo pins cotal ${want}`);
const tokenFile = process.env.PAW_CLAUDE_TOKEN_FILE ?? join(homedir(), ".paw", "secrets", "claude-oauth-token");
if (!existsSync(tokenFile)) throw new Error(`e2e:sandbox-claude signs the VM's claude in as live seats do: ${tokenFile} is missing (PAW_CLAUDE_TOKEN_FILE)`);

const { COTAL_MARKETPLACE, COTAL_MARKETPLACE_URL, PLUGIN_PINS, connectorVersion } = await import("../src/cotal-plugin.ts");
const { defaultSandboxImage } = await import("../src/sandbox.ts");
const IMAGE = defaultSandboxImage();

const GW = process.env.E2E_SANDBOX_HOST ?? "192.168.64.1";
const tag = `${process.pid}`;
const R = `sbclaude-${tag}`;
const DECOY = `sbcdecoy-${tag}`;
const NAME = "sclaude";
const home = realpathSync(mkdtempSync("/tmp/psc-"));
const work = realpathSync(mkdtempSync("/tmp/psc-work-"));
const remoteRoot = join(work, "remote");
const localRoot = join(work, "local");
const agentDir = join(work, "agent");
const cc = join(work, "claude");
for (const d of [remoteRoot, join(localRoot, ".cotal", "auth"), agentDir, join(work, "cotalhome"), join(work, "xdg"), join(cc, "plugins")]) mkdirSync(d, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: agentDir });

// The host claude config paw checks before every claude launch: the cotal-mesh marketplace declared + recorded at paw's
// pin, its clone at that commit, the org's channel policy allowing the plugin (the VM's claude fetches its own).
const sha = PLUGIN_PINS[connectorVersion()];
if (!sha) throw new Error(`paw pins no cotal-mesh commit for cotal ${connectorVersion()}`);
const clone = join(cc, "plugins", "marketplaces", COTAL_MARKETPLACE);
const given = process.env.E2E_COTAL_MESH_CLONE;
if (given) {
  const head = execFileSync("git", ["-C", given, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (head !== sha) throw new Error(`E2E_COTAL_MESH_CLONE ${given} is at ${head}, not paw's pin ${sha}`);
  cpSync(given, clone, { recursive: true });
} else {
  mkdirSync(clone, { recursive: true });
  const git = (...a: string[]) => execFileSync("git", ["-C", clone, ...a], { stdio: ["ignore", "ignore", "inherit"], timeout: 300_000 });
  git("init", "-q");
  git("remote", "add", "origin", `ssh://${COTAL_MARKETPLACE_URL.replace(":", "/")}`);
  git("fetch", "-q", "--depth", "1", "origin", sha);
  git("-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD");
}
const source = { source: "git", url: COTAL_MARKETPLACE_URL, ref: sha };
writeFileSync(join(cc, "settings.json"), JSON.stringify({ extraKnownMarketplaces: { [COTAL_MARKETPLACE]: { source } } }), { mode: 0o600 });
writeFileSync(join(cc, "plugins", "known_marketplaces.json"), JSON.stringify({ [COTAL_MARKETPLACE]: { source, installLocation: clone, lastUpdated: new Date().toISOString() } }), { mode: 0o600 });
writeFileSync(join(cc, "remote-settings.json"), JSON.stringify({ channelsEnabled: true, allowedChannelPlugins: [{ marketplace: COTAL_MARKETPLACE, plugin: "cotal" }] }), { mode: 0o600 });

const port = await new Promise<number>((r, j) => {
  const s = createServer().once("error", j).listen(0, GW, () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});
const server = `tls://${GW}:${port}`;
const cert = join(work, "cert.pem");
const key = join(work, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", `subjectAltName=DNS:localhost,IP:${GW}`], { stdio: "ignore" });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  PAW_HOME: home,
  PAW_SPACE: DECOY,
  PAW_SERVER: "nats://127.0.0.1:9",
  PAW_RELEASE: "dev",
  PAW_RUNTIME: "pty",
  PAW_CLAUDE_TOKEN_FILE: tokenFile,
  COTAL_HOME: join(work, "cotalhome"),
  XDG_CONFIG_HOME: join(work, "xdg"),
  CLAUDE_CONFIG_DIR: cc,
  COTAL_SKIP_CONNECTOR_SEED: "1",
  COTAL_TELEMETRY_DISABLED: "1",
  COTAL_NO_PROMPT: "1",
  NODE_EXTRA_CA_CERTS: cert,
};
for (const k of ["PAW_COTAL_ROOT", "PAW_AUTH", "PAW_COTAL_HUB", "SSL_CERT_FILE", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) delete env[k];

let fails = 0;
let checks = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  checks++;
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const run = (cmd: string, args: string[], cwd = REPO, timeout = 300_000): SpawnSyncReturns<string> => spawnSync(cmd, args, { env, cwd, encoding: "utf8", timeout });
const paw = (...args: string[]) => run(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args]);
const self = (...args: string[]) => run(process.execPath, [fileURLToPath(import.meta.url), ...args]);
const cotal = (...args: string[]) => run(process.execPath, [COTAL, ...args], remoteRoot);
const out = (r: SpawnSyncReturns<string>) => `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/^paw: PAW_RELEASE=dev.*\n/gm, "");
const last = (r: SpawnSyncReturns<string>) => out(r).trim().split("\n").slice(-3).join(" | ");
const must = (what: string, r: SpawnSyncReturns<string>) => {
  if (r.status !== 0) throw new Error(`e2e:sandbox-claude setup failed — ${what}: ${out(r).trim()}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const procs = (needle: string) => execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(needle) && !l.includes("e2e-sandbox-claude"));
const containers = () =>
  (JSON.parse(execFileSync("container", ["ls", "--all", "--format", "json"], { encoding: "utf8" })) as Array<{ configuration: { id: string; labels?: Record<string, string> }; status?: string | { state?: string } }>)
    .filter((c) => c.configuration.labels?.["paw.space"] === R)
    .map((c) => ({ id: c.configuration.id, agent: c.configuration.labels?.["paw.agent"], state: typeof c.status === "string" ? c.status : c.status?.state }));
const runningVMs = () => containers().filter((c) => c.state === "running");
const inVM = (id: string, sh: string) => spawnSync("container", ["exec", id, "sh", "-c", sh], { encoding: "utf8", timeout: 60_000 });
type Row = { name: string; live?: boolean };
const row = (): Row | undefined => {
  const r = paw("status", "--space", R, "--json");
  try {
    return (JSON.parse(r.stdout) as { rows: Row[] }).rows.find((x) => x.name === NAME);
  } catch {
    return undefined;
  }
};
async function until(what: () => boolean, ms: number, stepMs = 2000): Promise<boolean> {
  for (const end = Date.now() + ms; ; await sleep(stepMs)) {
    if (what()) return true;
    if (Date.now() >= end) return false;
  }
}
/** The DM to the human whose text is exactly `text`, as `paw inbox --json` lists it (a JSON document). */
async function inboxReply(text: string, ms: number): Promise<Record<string, unknown> | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(3000)) {
    try {
      const doc = JSON.parse(paw("inbox", "--space", R, "--json").stdout) as { messages: Array<Record<string, unknown>> };
      const hit = doc.messages.find((m) => typeof m.text === "string" && m.text.trim() === text);
      if (hit) return hit;
    } catch {
      /* not answering yet */
    }
  }
  return undefined;
}

/** claude in paw's image, `-p` with a bogus key (no model turn), against claude dir `dir` with the clone mounted where a
 *  seat's is; resolves to its debug log. */
function probeClaude(dir: string, clonePath: string): string {
  const r = spawnSync(
    "container",
    ["run", "--rm", "-l", `paw.space=${R}`, "-l", "paw.agent=probe", "-e", "CLAUDE_CONFIG_DIR=/paw/claude", "-e", "ANTHROPIC_API_KEY=sk-ant-e2e-bogus", "-v", `${dir}:/paw/claude`, "-v", `${clonePath}:/paw/cotal-mesh:ro`, IMAGE,
      "sh", "-c", `cd /tmp && timeout 60 /usr/local/bin/claude -p hi --channels plugin:cotal@cotal-mesh --settings '{"enabledPlugins":{"cotal@cotal-mesh":true}}' --debug-file /paw/claude/probe-debug.log >/dev/null 2>&1; true`],
    { encoding: "utf8", timeout: 180_000 },
  );
  const log = join(dir, "probe-debug.log");
  if (!existsSync(log)) throw new Error(`the control's claude wrote no debug log: ${r.stderr?.slice(-400)}`);
  return readFileSync(log, "utf8");
}

try {
  // ── 0. control: the install record is what makes claude start the plugin's seat ───────────────────────────────
  const bare = join(work, "control-claude");
  const prep = (record: string) => JSON.parse(self("--prepare-cache", bare, record).stdout.trim().split("\n").pop() || "{}") as { clone?: string };
  const p0 = prep("none");
  if (!p0.clone) throw new Error("--prepare-cache printed no clone");
  const noRecord = probeClaude(bare, p0.clone);
  ok("control: paw's cache with NO install record → claude reports plugin-cache-miss and starts no plugin:cotal:cotal", /plugin-cache-miss|not cached at \/paw\/cotal-mesh/.test(noRecord) && !/MCP server "plugin:cotal:cotal": Starting connection/.test(noRecord), noRecord.split("\n").find((l) => /cache-miss|not cached/.test(l))?.slice(0, 200));
  rmSync(bare, { recursive: true, force: true });
  prep("record");
  const withRecord = probeClaude(bare, p0.clone);
  ok("…the same cache WITH paw's record → claude starts plugin:cotal:cotal", /MCP server "plugin:cotal:cotal": Starting connection/.test(withRecord) && !/plugin-cache-miss/.test(withRecord), withRecord.split("\n").find((l) => /plugin:cotal:cotal/.test(l))?.slice(0, 200));

  // ── setup: the authed broker on the vmnet gateway, joined as a remote space ───────────────────────────────────
  must("cotal up", cotal("up", "--detach", "--no-manager", "--space", R, "--server", server, "--host", GW, "--tls-cert", cert, "--tls-key", key, "--store-dir", join(work, "store")));
  const exported = join(work, "signer.json");
  must("cotal auth signer", cotal("auth", "signer", "--out", exported));
  copyFileSync(exported, join(localRoot, ".cotal", "auth", "auth.json"));
  must("paw mesh add", paw("mesh", "add", R, "--server", server, "--root", localRoot));
  must("register", self("--register", R, agentDir, NAME));

  // ── 1. paw start: a sandboxed claude seat ──────────────────────────────────────────────────────────────────────
  const start = paw("start", NAME, "--space", R);
  ok("paw start <sandboxed claude agent> is accepted", start.status === 0 && /1 started/.test(out(start)), last(start));
  ok("…one running VM labelled with the test space + agent", await until(() => runningVMs().length === 1 && runningVMs()[0].agent === NAME, 60_000), JSON.stringify(containers()));
  ok("…and it reaches the mesh (presence live)", await until(() => row()?.live === true, 240_000, 3000), JSON.stringify(row()));

  // ── 2. what the VM's claude actually runs ──────────────────────────────────────────────────────────────────────
  const vm = runningVMs()[0]?.id ?? "";
  const ver = connectorVersion();
  const cacheVM = `/paw/claude/plugins/cache/cotal-mesh/cotal/${ver}`;
  const connector = join(REPO, "node_modules", "@cotal-ai", "connector-claude-code");
  const sum = (f: string) => execFileSync("shasum", ["-a", "256", f], { encoding: "utf8" }).split(" ")[0];
  const vmSums = inVM(vm, `cd ${cacheVM} && sha256sum dist/seat.cjs dist/mcp.cjs .mcp.json .claude-plugin/plugin.json hooks/hooks.json`);
  const vmSum = (f: string) => vmSums.stdout.split("\n").find((l) => l.endsWith(` ${f}`))?.split(" ")[0];
  ok(
    "in the VM the cache is the whole plugin: paw's patched seat.cjs + mcp.cjs, the clone's .mcp.json/manifest/hooks",
    vmSums.status === 0 &&
      vmSum("dist/seat.cjs") === sum(join(connector, "dist", "seat.cjs")) &&
      vmSum("dist/mcp.cjs") === sum(join(connector, "dist", "mcp.cjs")) &&
      [".mcp.json", ".claude-plugin/plugin.json", "hooks/hooks.json"].every((f) => vmSum(f) === sum(join(clone, "claude-plugin", "cotal", f))),
    vmSums.stdout.trim().replaceAll("\n", " | ").slice(0, 400) || vmSums.stderr.slice(0, 200),
  );
  const rec = inVM(vm, "cat /paw/claude/plugins/installed_plugins.json");
  const entry = (() => {
    try {
      return (JSON.parse(rec.stdout) as { plugins: Record<string, Array<{ installPath?: string; gitCommitSha?: string }>> }).plugins["cotal@cotal-mesh"]?.[0];
    } catch {
      return undefined;
    }
  })();
  ok("…claude's install record names that cache at paw's pin", entry?.installPath === cacheVM && entry?.gitCommitSha === sha, rec.stdout.slice(0, 300));
  const ps = inVM(vm, "ps -eo args");
  ok("…the plugin's seat process runs under the VM's claude", ps.stdout.includes(`${cacheVM}/dist/seat.cjs`), ps.stdout.split("\n").filter((l) => /seat|claude/.test(l)).join(" | ").slice(0, 300));
  const mcpLog = inVM(vm, "cat /root/.cache/claude-cli-nodejs/*/mcp-logs-plugin-cotal-cotal/*.jsonl 2>/dev/null");
  ok("…and claude's plugin:cotal:cotal MCP log registered the channel", /Channel notifications registered/.test(mcpLog.stdout), mcpLog.stdout.split("\n").filter((l) => /hannel/.test(l)).join(" | ").slice(0, 300));

  // ── 3. a DM answered by the VM's claude ────────────────────────────────────────────────────────────────────────
  const word = `pawsbx${tag}`;
  must("dm", paw("dm", "--space", R, NAME, `reply with just the word: ${word}`));
  const hit = await inboxReply(word, 240_000);
  ok("a DM is answered by the sandboxed claude seat (the bare word, from it)", !!hit && JSON.stringify(hit).includes(NAME), JSON.stringify(hit)?.slice(0, 300));

  // ── 4. stop ────────────────────────────────────────────────────────────────────────────────────────────────────
  must("stop", paw("stop", NAME, "--space", R));
  ok("paw stop leaves no container", await until(() => containers().length === 0, 30_000), JSON.stringify(containers()));
} finally {
  console.log(out(paw("down", "--space", R)).trim());
  console.log(out(cotal("down", "--yes")).trim().split("\n").slice(-2).join("\n"));
  await sleep(2000);
  for (const c of containers()) spawnSync("container", ["delete", "--force", c.id]);
  const left = [...procs(R), ...procs(DECOY), ...procs(work)];
  ok("teardown leaves no process or container naming the test space", left.length === 0 && containers().length === 0, left.join(" | "));
  for (const l of left) {
    try {
      process.kill(Number(l.trim().split(/\s+/)[0]), "SIGTERM");
    } catch {
      /* gone */
    }
  }
  if (process.env.E2E_KEEP) console.log(`E2E_KEEP: kept ${home} ${work}`);
  else for (const d of [home, work]) rmSync(d, { recursive: true, force: true });
}
console.log(`\ne2e:sandbox-claude — ${checks} checks, ${fails} failure(s)`);
if (fails) process.exit(1);
