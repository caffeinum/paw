/**
 * e2e:authed-spawn — every paw path that SPAWNS an agent, on an AUTHED cotal broker (static JWT + TLS, `cotal up
 * --no-manager` as cotal-host/start.sh runs it). The 2026-12-03 rollback: cotal ≥0.111's manager bounds a static spawn by
 * the spawner's ISSUED evidence (SPEC 13.15), paw's control instrument was an unissued mint, and every `paw start` on
 * team2027 was refused — "the spawner holds no issued evidence (SPEC 13.15), so it hands on no grant". The gates before
 * it ran on an OPEN broker, where nothing is bounded. Here the broker is sealed, and every step is a user-visible verb:
 *
 *   0. join: `paw mesh add`; `paw open <folder> --no-attach` spawns the folder's agent and it reaches the mesh;
 *   1. control: the PRE-FIX credential (an unissued control-caller-privileged mint, src/control.ts before the fix)
 *      asking this manager for the same spawn is refused by name — the bound is live here, so a pass below means
 *      something;
 *   2. `paw dm` → the seat → its reply in `paw inbox` (the seat's own issued credential answers on the authed mesh);
 *   3. `paw stop` (admin tier), then `paw start <agent>` — the incident's verb — brings it back; `paw attach` under a real
 *      pty reaches the seat's screen and Ctrl-] detaches with the agent still live, pinned to this machine's manager and
 *      unpinned (`paw cotal attach`, cotal locating the seat); cotal 0.192 read the roster by the space's NAME, which
 *      paw's remote space isn't registered under, and was refused for want of credentials;
 *   4. `paw stop`, then `paw dm` spawns it on the way and the DM is answered (the dm wake);
 *   5. `paw sleep --now --force`, then a raw roster DM (how another agent's cotal_dm reaches a sleeper) is answered:
 *      the mailbox's sleep host woke it with ITS OWN control rail;
 *   6. `paw restart <agent>`, then `paw restart --space` (manager + mailbox bounce, the agent revived) and a DM is
 *      still answered;
 *   7. the keeper's hang-watch probe and `paw web`'s /api/status answer on the authed rail;
 *   8. teardown leaves no process naming the space.
 *
 * No model and no login: `claude` on the manager's PATH is scripts/fixtures/claude-seat-stub.mjs (cotal's real seat from
 * the pinned plugin's cache; answers "reply with just the word: <w>"). Isolation for every child: own broker, PAW_HOME,
 * COTAL_HOME, HOME, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR (the cotal-mesh marketplace at paw's pin: E2E_COTAL_MESH_CLONE, a
 * clone at that commit, or fetched over ssh), PAW_SPACE a decoy, PAW_SERVER a dead port, a PATH without ~/.local/bin.
 * Nothing reads or writes the operator's ~/.paw, ~/.cotal or ~/.claude.
 *
 *   npm i --prefix /tmp/cotal192 --ignore-scripts cotal-ai@0.192.0
 *   COTAL_BIN=/tmp/cotal192/node_modules/cotal-ai/dist/cotal.js node scripts/e2e-authed-spawn.ts
 *
 * COTAL_BIN must be the `cotal-ai` package at the repo's @cotal-ai/cli version (it runs the broker and its delivery
 * daemon). E2E_KEEP=1 keeps the temp dirs.
 */
import { execFileSync, spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { spawn as ptySpawn } from "@lydell/node-pty";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

// ── helper modes (re-exec'd under the test env: NODE_EXTRA_CA_CERTS is read at node startup) ─────────────────────
if (process.argv[2] === "--legacy-spawn") {
  // The spawn src/control.ts sent before the fix: the same instance-pinned control-caller-privileged instrument, minted
  // with a plain mintCreds (no issuance, no generation), so it rides the legacy `ep` rail.
  const [, , , space, name, cwd] = process.argv;
  await import("../src/broker-guard-nats.ts");
  const core = await import("@cotal-ai/core");
  const { connect } = await import("@nats-io/transport-node");
  const { authDir, loadSpaceAuth } = await import("@cotal-ai/workspace");
  const { pawCotalRoot } = await import("../src/cotal-root.ts");
  const { pawServer } = await import("../src/server.ts");
  const { localManagerInstanceId } = await import("../src/hosted.ts");
  const { personaFilePath } = await import("../src/addressing.ts");
  const auth = loadSpaceAuth(authDir(pawCotalRoot(space!)), space!);
  const on = localManagerInstanceId(space!);
  if (!auth || !on) throw new Error(`--legacy-spawn: no signer or no manager instance for ${space}`);
  const identity = core.newIdentity();
  const uid = core.mintLifecycleUid();
  const creds = await core.mintCreds(auth, identity, "control-caller-privileged", { lifecycleUid: uid, endpointCapabilities: core.instancePinnedInstrumentCapabilities("privileged", on) });
  const caller = { owner: core.DEV_OWNER, actor: identity.id, uid };
  const nc = await connect({ servers: pawServer(space!), ...core.standaloneConnectOpts({ creds, tls: true }), maxReconnectAttempts: 0 });
  const service = await core.resolveService(nc, space!, core.BASELINE_LIFECYCLE_ENDPOINT, caller, { deadlineMs: 15_000, instanceId: on });
  const { reply } = await core.invokeCommand(nc, space!, service, "spawn", { name, config: personaFilePath(space!, name!), cwd, identity: name }, { deadlineMs: 30_000 });
  console.log(JSON.stringify({ ok: reply.ok === true, error: reply.error?.message ?? null }));
  await nc.close();
  process.exit(0);
}
if (process.argv[2] === "--send-raw") {
  // DM <name> as the human through the roster, WITHOUT paw's wake path.
  const [, , , space, name, text] = process.argv;
  await import("../src/broker-guard-nats.ts");
  const { CotalEndpoint } = await import("@cotal-ai/core");
  const { humanEndpointAuth } = await import("../src/addressing.ts");
  const { pawServer } = await import("../src/server.ts");
  const { humanPeer } = await import("../src/names.ts");
  const ep = new CotalEndpoint({ space: space!, servers: pawServer(space), ...(await humanEndpointAuth(space!, "operator")), card: { name: humanPeer(space!), kind: "endpoint" }, registerPresence: false, consume: false, watchPresence: true });
  ep.on("error", () => {});
  await ep.start();
  let to: string | undefined;
  for (let i = 0; i < 40 && !to; i++) {
    to = ep.getRoster().find((p) => p.card.name === name && p.status !== "offline")?.card.id;
    if (!to) await new Promise((r) => setTimeout(r, 500));
  }
  if (!to) throw new Error(`no live roster entry named ${name}`);
  await ep.unicast(to, text!);
  await ep.stop();
  process.exit(0);
}
if (process.argv[2] === "--hangwatch") {
  // One probe of the keeper's hang watch, as the keeper runs it (the broker guard first, as bin/paw.ts installs it).
  const [, , , space] = process.argv;
  await import("../src/broker-guard-nats.ts");
  const { probeManager } = await import("../src/hangwatch.ts");
  const { pawServer } = await import("../src/server.ts");
  console.log(JSON.stringify(await probeManager(space!, pawServer(space!))));
  process.exit(0);
}

const COTAL = process.env.COTAL_BIN ?? "";
if (!COTAL || !existsSync(COTAL)) throw new Error("e2e:authed-spawn needs COTAL_BIN=<cotal-ai package>/dist/cotal.js (see the header)");
const want = JSON.parse(readFileSync(join(REPO, "node_modules/@cotal-ai/cli/package.json"), "utf8")).version as string;
const have = JSON.parse(readFileSync(join(dirname(dirname(COTAL)), "package.json"), "utf8")) as { name: string; version: string };
if (have.name !== "cotal-ai") throw new Error(`COTAL_BIN is ${have.name}, not the cotal-ai package`);
if (have.version !== want) throw new Error(`COTAL_BIN is cotal-ai@${have.version}; the repo pins cotal ${want}`);

const { COTAL_MARKETPLACE, COTAL_MARKETPLACE_URL, PLUGIN_PINS, connectorVersion } = await import("../src/cotal-plugin.ts");
const tag = `${process.pid}`;
const R = `authspawn-${tag}`;
const DECOY = `authdecoy-${tag}`;
const NAME = "agent";
const work = realpathSync(mkdtempSync("/tmp/pas-")); // short: control sockets live under PAW_HOME
const dir = (...p: string[]) => {
  const d = join(work, ...p);
  mkdirSync(d, { recursive: true });
  return d;
};
const remoteRoot = dir("remote");
const localRoot = dir("local");
const agentDir = dir("agent");
const bin = dir("bin");
const cc = dir("claude");
execFileSync("git", ["init", "-q"], { cwd: agentDir });
const port = await new Promise<number>((r) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});
const server = `tls://localhost:${port}`;
const cert = join(work, "cert.pem");
const key = join(work, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });

// The claude config the manager's seats read: the cotal-mesh marketplace declared + recorded at paw's pin, its clone at
// that commit, the org's channel policy allowing the plugin. The fake `claude` runs the seat from it.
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
symlinkSync(join(REPO, "scripts", "fixtures", "claude-seat-stub.mjs"), join(bin, "claude"));

const PATH = [bin, dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
const common: NodeJS.ProcessEnv = { PATH, TERM: "xterm-256color", LANG: process.env.LANG ?? "en_US.UTF-8", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY_DISABLED: "1", COTAL_NO_PROMPT: "1", NODE_EXTRA_CA_CERTS: cert };
const brokerEnv: NodeJS.ProcessEnv = { ...common, HOME: dir("broker-home"), CLAUDE_CONFIG_DIR: dir("broker-claude"), XDG_CONFIG_HOME: dir("broker-home", ".config") };
const env: NodeJS.ProcessEnv = {
  ...common,
  HOME: dir("home"),
  PAW_HOME: dir("paw"),
  PAW_SPACE: DECOY,
  PAW_SERVER: "nats://127.0.0.1:9",
  PAW_RELEASE: "dev",
  PAW_RUNTIME: "pty",
  PAW_MODEL: "haiku",
  COTAL_HOME: dir("cotal-home"),
  XDG_CONFIG_HOME: dir("xdg"),
  CLAUDE_CONFIG_DIR: cc,
};

let fails = 0;
let checks = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  checks++;
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const run = (cmd: string, args: string[], e: NodeJS.ProcessEnv, cwd = work, timeout = 240_000): SpawnSyncReturns<string> => spawnSync(cmd, args, { env: e, cwd, encoding: "utf8", timeout });
const out = (r: SpawnSyncReturns<string>) => `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/^paw: PAW_RELEASE=dev.*\n/gm, "");
const last = (r: SpawnSyncReturns<string>) => out(r).trim().split("\n").slice(-3).join(" | ");
/** Setup that is not itself a behavior under test: failing it makes the rest meaningless. */
const must = (what: string, r: SpawnSyncReturns<string>) => {
  if (r.status !== 0) throw new Error(`e2e:authed-spawn setup failed — ${what}: ${out(r).trim()}`);
};
const paw = (...args: string[]) => run(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], env);
const self = (...args: string[]) => run(process.execPath, [fileURLToPath(import.meta.url), ...args], env, REPO);
const cotal = (...args: string[]) => run(process.execPath, [COTAL, ...args], brokerEnv, remoteRoot);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const procs = (needle: string) =>
  execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(needle) && !l.includes("e2e-authed-spawn"));
type Row = { name: string; live?: boolean; mesh?: string };
const row = (): Row | undefined => {
  const r = paw("status", "--space", R, "--json");
  try {
    return (JSON.parse(r.stdout) as { rows: Row[] }).rows.find((x) => x.name === NAME);
  } catch {
    return undefined;
  }
};
async function until(what: () => boolean, ms: number, stepMs = 2000): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (what()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}
const live = () => until(() => row()?.live === true, 60_000);
const inboxHas = (word: string) => until(() => out(paw("inbox", "--space", R, "--json")).includes(word), 90_000, 3000);
/** A DM whose answer (the word) must reach `paw inbox`. */
async function answered(word: string): Promise<{ ok: boolean; detail: string }> {
  const r = paw("dm", "--space", R, NAME, `reply with just the word: ${word}`);
  if (r.status !== 0) return { ok: false, detail: `paw dm failed: ${last(r)}` };
  const got = await inboxHas(word);
  return { ok: got, detail: got ? "" : `no "${word}" in paw inbox` };
}
const plain = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").replace(/\x1b[\]P][^\x07\x1b]*(\x07|\x1b\\)/g, "");
/** A paw attach under a REAL pty: after cotal says "attached", the seat's own screen (the stub's banner, bytes from the
 *  seat's pty) must stream through, then Ctrl-] must detach and exit 0. */
async function ptyAttach(args: string[], ms: number): Promise<{ ok: boolean; detail: string }> {
  const p = ptySpawn(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], { name: "xterm-256color", cols: 120, rows: 40, cwd: work, env: env as Record<string, string> });
  let output = "";
  let code: number | undefined;
  p.onData((d) => (output += d));
  p.onExit((e) => (code = e.exitCode));
  const after = () => {
    const t = plain(output);
    const at = t.search(/attached to /);
    return at < 0 ? "" : t.slice(at);
  };
  const deadline = Date.now() + ms;
  while (code === undefined && Date.now() < deadline && !/seat stub/.test(after())) await sleep(500);
  const screen = /seat stub/.test(after());
  if (code === undefined) p.write("\x1d");
  for (let i = 0; i < 30 && code === undefined; i++) await sleep(500);
  if (code === undefined) p.kill();
  const detached = /detached/i.test(plain(output));
  const good = screen && code === 0 && detached;
  return { ok: good, detail: good ? "" : `screen=${screen} exit=${code} detached=${detached} — ${plain(output).trim().split("\n").slice(-6).join(" | ")}` };
}
const REFUSAL = /holds no issued evidence \(SPEC 13\.15\)/;

let webPid: number | undefined;
try {
  // ── the "remote": JWT auth + TLS, broker only (setup) ───────────────────────────────────────────────────────────
  must("cotal up", cotal("up", "--detach", "--no-manager", "--space", R, "--server", server, "--tls-cert", cert, "--tls-key", key, "--store-dir", join(work, "store")));
  // `auth signer` refuses an `--out` inside any `.cotal/` — export beside, then copy in, as an operator does.
  const exported = join(work, "signer.json");
  must("cotal auth signer", cotal("auth", "signer", "--out", exported));
  mkdirSync(join(localRoot, ".cotal", "auth"), { recursive: true });
  copyFileSync(exported, join(localRoot, ".cotal", "auth", "auth.json"));
  chmodSync(join(localRoot, ".cotal", "auth", "auth.json"), 0o600);

  // ── 0. join + the first spawn ───────────────────────────────────────────────────────────────────────────────────
  const add = paw("mesh", "add", R, "--server", server, "--root", localRoot);
  ok("paw mesh add joins the authed space", add.status === 0, add.status === 0 ? "" : last(add));
  const open = paw("open", agentDir, "--no-attach", "--space", R);
  ok("paw open <folder> --no-attach spawns its agent on the authed space (no SPEC 13.15 refusal)", open.status === 0 && !REFUSAL.test(out(open)), last(open));
  ok("…and the agent reaches the mesh", await live(), JSON.stringify(row()));

  // ── 1. the bound is live here: the pre-fix credential is refused ───────────────────────────────────────────────
  const stop1 = paw("stop", NAME, "--space", R);
  ok("paw stop (admin tier) stops it", stop1.status === 0 && (await until(() => row()?.live !== true, 30_000)), last(stop1));
  // A copy still being retired is refused for THAT reason first; the bound is what this asks about, so wait it out.
  let legacy = self("--legacy-spawn", R, NAME, agentDir);
  let verdict = JSON.parse(legacy.stdout.trim().split("\n").pop() || "{}") as { ok?: boolean; error?: string | null };
  for (let i = 0; i < 15 && verdict.ok === false && /retir/i.test(verdict.error ?? "") && !REFUSAL.test(verdict.error ?? ""); i++) {
    await sleep(3000);
    legacy = self("--legacy-spawn", R, NAME, agentDir);
    verdict = JSON.parse(legacy.stdout.trim().split("\n").pop() || "{}") as typeof verdict;
  }
  ok(
    "control: an UNISSUED control instrument (paw's pre-fix mint) asking for the same spawn is refused by the manager",
    legacy.status === 0 && verdict.ok === false && REFUSAL.test(verdict.error ?? ""),
    verdict.error ?? out(legacy).trim().split("\n").slice(-2).join(" | "),
  );

  // ── 2-3. paw start (the incident's verb) + a DM round trip ─────────────────────────────────────────────────────
  const start = paw("start", NAME, "--space", R);
  ok("paw start <agent> is accepted and starts it", start.status === 0 && /1 started/.test(out(start)) && !REFUSAL.test(out(start)), last(start));
  ok("…and it reaches the mesh", await live(), JSON.stringify(row()));
  const pong = await answered(`pong${tag}`);
  ok("paw dm → the agent → its reply in paw inbox", pong.ok, pong.detail);
  // `paw attach` pins this machine's manager (`--on`); `paw cotal attach` leaves cotal to locate the seat across the
  // space, as it does for an agent another host runs. Each read the roster by the space's NAME before the fix.
  const att = await ptyAttach(["attach", NAME, "--space", R], 90_000);
  ok("paw attach reaches the seat's screen on the authed broker and Ctrl-] detaches (exit 0)", att.ok, att.detail);
  const located = await ptyAttach(["cotal", "attach", "--name", NAME, "--space", R], 90_000);
  ok("paw cotal attach (no manager pin: cotal locates the seat) reaches the seat's screen and detaches", located.ok, located.detail);
  ok("…and the agent is still live after the detach", await live(), JSON.stringify(row()));

  // ── 4. the dm wake: a stopped agent is spawned on the way ──────────────────────────────────────────────────────
  must("paw stop", paw("stop", NAME, "--space", R));
  await until(() => row()?.live !== true, 30_000);
  const woke = await answered(`wake${tag}`);
  ok("paw dm to a stopped agent spawns it and is answered", woke.ok, woke.detail);

  // ── 5. the sleep host's wake (the mailbox's own control rail) ──────────────────────────────────────────────────
  const slept = paw("sleep", NAME, "--now", "--force", "--space", R);
  ok("paw sleep --now --force puts it to sleep", slept.status === 0, last(slept));
  await sleep(5000); // the stand-in comes up under the mailbox
  const raw = self("--send-raw", R, NAME, `reply with just the word: awake${tag}`);
  const awake = raw.status === 0 && (await inboxHas(`awake${tag}`));
  ok("a roster DM to the sleeping agent wakes it through the mailbox's sleep host and is answered", awake, raw.status === 0 ? "" : last(raw));

  // ── 6. restarts ───────────────────────────────────────────────────────────────────────────────────────────────
  const ra = paw("restart", NAME, "--space", R);
  ok("paw restart <agent> despawns and respawns it", ra.status === 0 && /restarted agent/.test(out(ra)), last(ra));
  const rs = paw("restart", "--space", R);
  ok("paw restart --space bounces manager + mailbox and revives the agent", rs.status === 0 && /brought back 1\/1/.test(out(rs)), last(rs));
  const again = await answered(`again${tag}`);
  ok("…and a DM after it is answered", again.ok, again.detail);

  // ── 7. the keeper's hang watch and paw web, on the same rail ──────────────────────────────────────────────────
  const hw = self("--hangwatch", R);
  ok("the keeper's hang-watch probe gets an answer from the authed manager", /"kind":"answered"/.test(hw.stdout), out(hw).trim().split("\n").pop());
  const webPort = await new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
  const web = spawn(process.execPath, [join(REPO, "bin", "paw.mjs"), "web", "--space", R, "--port", String(webPort), "--no-open"], { env, cwd: work, stdio: "ignore" });
  webPid = web.pid;
  let status: { rows?: Row[] } | undefined;
  for (let i = 0; i < 30 && !status?.rows?.some((x) => x.name === NAME && x.live === true); i++) {
    await sleep(2000);
    status = await fetch(`http://127.0.0.1:${webPort}/api/status`).then((r) => r.json() as Promise<{ rows?: Row[] }>).catch(() => undefined);
  }
  ok("paw web's /api/status reads the agent live through the manager", status?.rows?.some((x) => x.name === NAME && x.live === true) === true, JSON.stringify(status)?.slice(0, 300));
} finally {
  // ── 8. teardown ────────────────────────────────────────────────────────────────────────────────────────────────
  if (webPid) {
    try {
      process.kill(webPid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  console.log(out(paw("down", "--space", R)).trim());
  const down = cotal("down", "--yes");
  console.log(out(down).trim().split("\n").slice(-2).join("\n"));
  await sleep(2000);
  const left = [...procs(R), ...procs(DECOY), ...procs(work)];
  ok("teardown leaves no process naming the space or this run's dirs", left.length === 0, left.join(" | "));
  for (const l of left) {
    try {
      process.kill(Number(l.trim().split(/\s+/)[0]), "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  if (process.env.E2E_KEEP) console.log(`E2E_KEEP: kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
console.log(`\ne2e:authed-spawn — ${checks} checks, ${fails} failure(s)`);
if (fails) process.exit(1);
