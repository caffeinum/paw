/**
 * e2e:static-retire — an accepted spawn whose NEW incarnation the manager retires seconds later (team2027 2026-12-03
 * 22:44 after `paw restart --full`: agent-browser, beads-d9yzp, devops, qa, release-manager, ux; 2026-12-05 22:40:
 * release-manager). manager.log said only "static retirement <name>: retired 1 issuance(s) bound to uid <the uid it had
 * just accepted>" — no "seat reaped" line for that uid, no "static reconcile terminal" line (the boot reconcile had
 * completed minutes before), and paw reported "accepted … but it never reached the mesh … the manager retired it".
 *
 * Root cause (cotal 0.192 manager, dist/seat-start.js): after the acceptance the spawn runs more broker operations — the
 * provisioning mint, and after the seat is launched the activation CAS on a FRESH `lifecycle-executor` connection. When
 * one of them throws (on team2027 a broker that answered nothing for a while: the dial or request timed out), the
 * spawn's `finally` drives the "orphaned spawn" rollback: the exact-op static terminal on the uid it just accepted. The
 * seat never entered the manager's table, so nothing logs "seat reaped", the failure goes only to the spawn goal's
 * terminal (paw reads acceptance, not the goal), and the name is free again at once.
 *
 * Here that is reproduced on demand: an ISOLATED authed broker (JWT + TLS, as e2e-authed-spawn) reached through a
 * TLS-terminating proxy that reads each connection's CONNECT and STALLS the second `lifecycle-executor` connection
 * pinned to one agent's slot (the activation CAS after launch) — the broker never answers it, like the fly broker.
 *
 *   0. three agents (alpha, beta, victim) join;
 *   1. `paw restart --full`: the revive spawns victim, the proxy stalls its activation CAS, the manager retires the uid
 *      it accepted (the incident's manager.log signature: retirement of THAT uid, no "seat reaped" for it, after "static
 *      reconcile completed"); paw re-drives the spawn once, says so, and the restart brings back 3/3;
 *   2. an immediate `paw start victim` finds it live;
 *   3. `paw stop victim`, the proxy armed again, `paw start victim` — the same re-drive on the start verb;
 *   4. a SECOND rollback in a row (two stalls armed) is not re-driven again: `paw start` skips victim with the loud
 *      reason, naming the retirement and that the manager never ran the seat (paw start's exit code is its own business);
 *   5. teardown leaves no process naming the space.
 *
 *   COTAL_BIN=<cotal-ai@0.192.0>/dist/cotal.js E2E_COTAL_MESH_CLONE=<cotal-mesh clone at paw's pin> node scripts/e2e-static-retire.ts
 *
 * Isolation as e2e-authed-spawn: own broker, PAW_HOME, COTAL_HOME, HOME, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR, a decoy
 * PAW_SPACE, PAW_SERVER a dead port, fake `claude` (scripts/fixtures/claude-seat-stub.mjs). E2E_KEEP=1 keeps the dirs.
 */
import { execFileSync, spawn, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect as netConnect, createServer, type Socket } from "node:net";
import { connect as tlsConnect, TLSSocket } from "node:tls";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const COTAL = process.env.COTAL_BIN ?? "";
if (!COTAL || !existsSync(COTAL)) throw new Error("e2e:static-retire needs COTAL_BIN=<cotal-ai package>/dist/cotal.js (see the header)");
const want = JSON.parse(readFileSync(join(REPO, "node_modules/@cotal-ai/cli/package.json"), "utf8")).version as string;
const have = JSON.parse(readFileSync(join(dirname(dirname(COTAL)), "package.json"), "utf8")) as { name: string; version: string };
if (have.name !== "cotal-ai" || have.version !== want) throw new Error(`COTAL_BIN is ${have.name}@${have.version}; the repo pins cotal-ai ${want}`);

const { COTAL_MARKETPLACE, COTAL_MARKETPLACE_URL, PLUGIN_PINS, connectorVersion } = await import("../src/cotal-plugin.ts");
const tag = `${process.pid}`;
const R = `retire-${tag}`;
const DECOY = `retiredecoy-${tag}`;
const AGENTS = ["alpha", "beta", "victim"];
const VICTIM = "victim";
const work = realpathSync(mkdtempSync("/tmp/psr-"));
const dir = (...p: string[]) => {
  const d = join(work, ...p);
  mkdirSync(d, { recursive: true });
  return d;
};
const remoteRoot = dir("remote");
const localRoot = dir("local");
const bin = dir("bin");
const cc = dir("claude");
const folders = Object.fromEntries(AGENTS.map((a) => [a, dir("agents", a)]));
for (const f of Object.values(folders)) execFileSync("git", ["init", "-q"], { cwd: f });
const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
const brokerPort = await freePort();
const cert = join(work, "cert.pem");
const key = join(work, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });

// ── the stalling proxy: NATS sends INFO in the clear, then the client upgrades to TLS and sends CONNECT {jwt} ──────────
type Stall = { alias: string; left: number; perUid: Map<string, number> };
let stall: Stall | undefined;
const stalled: { alias: string; uid: string; at: number }[] = [];
const held = new Set<Socket>();
const proxyErrors: string[] = [];
/** The incarnation a lifecycle-executor credential is pinned to (its slot and uid key grants), else undefined. */
function executorPin(connectLine: string): { alias: string; uid: string } | undefined {
  const jwt = (JSON.parse(connectLine.slice("CONNECT ".length)) as { jwt?: string }).jwt;
  if (!jwt) return undefined;
  const claims = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")) as { name?: string; nats?: { pub?: { allow?: string[] } } };
  if (claims.name !== "lifecycle-executor") return undefined;
  const allow = claims.nats?.pub?.allow ?? [];
  const alias = allow.map((s) => /^\$KV\.[^.]+\.mgrslot\.[^.]+\.([^.]+)$/.exec(s)?.[1]).find(Boolean);
  const uid = allow.map((s) => /^\$KV\.[^.]+\.uid\.([a-z0-9]+)$/.exec(s)?.[1]).find(Boolean);
  if (!alias || !uid) throw new Error(`a lifecycle-executor credential without a slot or uid grant: ${JSON.stringify(allow)}`);
  return { alias, uid };
}
const certPem = readFileSync(cert);
const keyPem = readFileSync(key);
const proxy = createServer((client) => {
  const up = netConnect(brokerPort, "127.0.0.1");
  const kill = () => {
    client.destroy();
    up.destroy();
  };
  client.on("error", kill);
  up.on("error", kill);
  let info = Buffer.alloc(0);
  const onInfo = (d: Buffer) => {
    info = Buffer.concat([info, d]);
    const end = info.indexOf("\r\n");
    if (end < 0) return;
    up.off("data", onInfo);
    up.pause();
    client.write(info);
    const ct = new TLSSocket(client, { isServer: true, key: keyPem, cert: certPem });
    const ut = tlsConnect({ socket: up, servername: "localhost", ca: certPem });
    ct.on("error", kill);
    ut.on("error", kill);
    let head = Buffer.alloc(0);
    const onConnect = (c: Buffer) => {
      head = Buffer.concat([head, c]);
      const nl = head.indexOf("\r\n");
      if (nl < 0) return;
      ct.off("data", onConnect);
      ct.pause();
      const line = head.subarray(0, nl).toString("utf8");
      let pin: { alias: string; uid: string } | undefined;
      try {
        pin = line.startsWith("CONNECT ") ? executorPin(line) : undefined;
      } catch (e) {
        proxyErrors.push((e as Error).message);
        kill();
        return;
      }
      if (pin && stall && pin.alias === stall.alias) {
        const nth = (stall.perUid.get(pin.uid) ?? 0) + 1;
        stall.perUid.set(pin.uid, nth);
        // A spawn's executors for its NEW uid: #1 the activation saga (before provisioning), #2 the `active` CAS after
        // the launch, #3+ its rollback. A predecessor's teardown dials one for ITS uid, never a second.
        if (nth === 2 && stall.left > 0) {
          stall.left--;
          stalled.push({ alias: pin.alias, uid: pin.uid, at: Date.now() });
          held.add(client);
          return; // never forwarded, never answered: the dial waits out its own timeout
        }
      }
      ut.write(head);
      ct.pipe(ut);
      ut.pipe(ct);
      ct.resume();
    };
    ct.on("data", onConnect);
  };
  up.on("data", onInfo);
});
const proxyPort = await new Promise<number>((r) => proxy.listen(0, "127.0.0.1", () => r((proxy.address() as { port: number }).port)));
/** Stall the activation CAS (after the launch) of the next `times` spawns of `alias`. */
const arm = (alias: string, times = 1) => (stall = { alias, left: times, perUid: new Map() });

// ── claude config + fake claude (as e2e-authed-spawn) ───────────────────────────────────────────────────────────────
const sha = PLUGIN_PINS[connectorVersion()];
if (!sha) throw new Error(`paw pins no cotal-mesh commit for cotal ${connectorVersion()}`);
const clone = join(cc, "plugins", "marketplaces", COTAL_MARKETPLACE);
const given = process.env.E2E_COTAL_MESH_CLONE;
if (given) {
  const headSha = execFileSync("git", ["-C", given, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (headSha !== sha) throw new Error(`E2E_COTAL_MESH_CLONE ${given} is at ${headSha}, not paw's pin ${sha}`);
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
const pawHome = dir("paw");
const env: NodeJS.ProcessEnv = {
  ...common,
  HOME: dir("home"),
  PAW_HOME: pawHome,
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Async: the proxy runs in THIS process, so a blocking spawnSync would freeze every connection through it.
const run = (cmd: string, args: string[], e: NodeJS.ProcessEnv, cwd = work, timeout = 420_000) =>
  new Promise<SpawnSyncReturns<string>>((resolve) => {
    const p = spawn(cmd, args, { env: e, cwd });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.on("close", (status, signal) => {
      clearTimeout(t);
      resolve({ pid: p.pid ?? 0, output: [null, stdout, stderr], stdout, stderr, status, signal } as SpawnSyncReturns<string>);
    });
  });
const out = (r: SpawnSyncReturns<string>) => `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/^paw: PAW_RELEASE=dev.*\n/gm, "");
const tail = (r: SpawnSyncReturns<string>, n = 4) => out(r).trim().split("\n").slice(-n).join(" | ");
const must = (what: string, r: SpawnSyncReturns<string>) => {
  if (r.status !== 0) throw new Error(`e2e:static-retire setup failed — ${what}: ${out(r).trim()}`);
};
const paw = (...args: string[]) => run(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], env);
const cotal = (...args: string[]) => run(process.execPath, [COTAL, ...args], brokerEnv, remoteRoot);
type Row = { name: string; live?: boolean };
const rows = async (): Promise<Row[]> => {
  const r = await paw("status", "--space", R, "--json");
  try {
    return (JSON.parse(r.stdout) as { rows: Row[] }).rows;
  } catch {
    return [];
  }
};
const isLive = async (name: string) => (await rows()).find((x) => x.name === name)?.live === true;
async function until(what: () => Promise<boolean>, ms: number, stepMs = 2000): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await what()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}
const managerLog = () => {
  const p = join(pawHome, "spaces", R, "manager.log");
  return existsSync(p) ? readFileSync(p, "utf8") : "";
};
/** The incident's manager.log signature for `name` after byte `from`: a completed static retirement of a uid that was
 *  never reaped (the seat never entered the manager's table), logged after the boot reconcile completed. */
function orphanRetirements(name: string, from: number): { uid: string; line: string; afterReconcile: boolean }[] {
  const whole = managerLog();
  const log = whole.slice(from);
  const found: { uid: string; line: string; afterReconcile: boolean }[] = [];
  const reconciled = log.indexOf("static reconcile completed");
  for (const m of log.matchAll(new RegExp(`^.*static retirement ${name}: retired \\d+ issuance\\(s\\) bound to uid ([a-z0-9]+).*$`, "gm"))) {
    const uid = m[1];
    if (new RegExp(`seat reaped: ${name} \\([^,]+, uid ${uid}[,)]`).test(whole)) continue; // a stop's reap can precede `from`
    found.push({ uid, line: m[0].trim(), afterReconcile: reconciled >= 0 && reconciled < (m.index ?? 0) });
  }
  return found;
}
const procs = (needle: string) =>
  execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(needle) && !l.includes("e2e-static-retire"));

try {
  must("cotal up", await cotal("up", "--detach", "--no-manager", "--space", R, "--server", `tls://localhost:${brokerPort}`, "--tls-cert", cert, "--tls-key", key, "--store-dir", join(work, "store")));
  const exported = join(work, "signer.json");
  must("cotal auth signer", await cotal("auth", "signer", "--out", exported));
  mkdirSync(join(localRoot, ".cotal", "auth"), { recursive: true });
  copyFileSync(exported, join(localRoot, ".cotal", "auth", "auth.json"));
  chmodSync(join(localRoot, ".cotal", "auth", "auth.json"), 0o600);
  // The space is joined THROUGH the proxy: every paw/cotal client of it (manager, mailbox, seats, CLI) dials it.
  must("paw mesh add", await paw("mesh", "add", R, "--server", `tls://localhost:${proxyPort}`, "--root", localRoot));

  // ── 0. three agents ──────────────────────────────────────────────────────────────────────────────────────────────
  for (const a of AGENTS) must(`paw open ${a}`, await paw("open", folders[a], "--no-attach", "--space", R));
  const allLive = await until(async () => {
    const rs = await rows();
    return AGENTS.every((a) => rs.find((x) => x.name === a)?.live === true);
  }, 120_000);
  ok("three agents (alpha, beta, victim) reach the mesh through the proxy", allLive, JSON.stringify(await rows()));

  // ── 1. restart --full with victim's activation CAS stalled ──────────────────────────────────────────────────────
  const from1 = managerLog().length;
  arm(VICTIM);
  const restart = await paw("restart", "--full", "--space", R);
  const rlog = out(restart);
  console.log(rlog.trim().split("\n").map((l) => `    | ${l}`).join("\n"));
  const orph1 = orphanRetirements(VICTIM, from1);
  ok("the proxy stalled victim's activation CAS during the restart's revive", stalled.length === 1 && orph1.some((o) => o.uid === stalled[0].uid), JSON.stringify(stalled));
  ok(
    "manager.log carries the incident's signature: victim's accepted uid retired, never reaped, after the boot reconcile completed",
    orph1.length === 1 && orph1[0].afterReconcile,
    orph1.map((o) => o.line).join(" | ") || "no orphan retirement",
  );
  ok("…and no other agent was retired that way", AGENTS.filter((a) => a !== VICTIM).every((a) => orphanRetirements(a, from1).length === 0));
  ok("paw re-drives that spawn once and says why (the manager retired the uid it accepted, never ran the seat)", /starting it once more/.test(rlog) && orph1.every((o) => rlog.includes(o.uid)), tail(restart));
  ok("paw restart --full brings back 3/3 (exit 0)", restart.status === 0 && /brought back 3\/3/.test(rlog), tail(restart));
  ok("…and victim is live after it", await until(() => isLive(VICTIM), 60_000));

  // ── 2. immediate paw start ──────────────────────────────────────────────────────────────────────────────────────
  const start2 = await paw("start", VICTIM, "--space", R);
  ok("an immediate paw start victim finds it live (nothing to start)", start2.status === 0 && !/never reached the mesh/.test(out(start2)), tail(start2));

  // ── 3. the same rollback on paw start ───────────────────────────────────────────────────────────────────────────
  must("paw stop victim", await paw("stop", VICTIM, "--space", R));
  await until(async () => !(await isLive(VICTIM)), 30_000);
  const from3 = managerLog().length;
  arm(VICTIM);
  const start3 = await paw("start", VICTIM, "--space", R);
  const orph3 = orphanRetirements(VICTIM, from3);
  ok("paw start: the stalled activation CAS leaves the same signature in manager.log", orph3.length === 1, orph3.map((o) => o.line).join(" | ") || "none");
  ok("paw start: re-driven once, said, and it starts (exit 0)", start3.status === 0 && /starting it once more/.test(out(start3)) && /1 started/.test(out(start3)), tail(start3));
  ok("…and victim is live", await until(() => isLive(VICTIM), 60_000));

  // ── 4. two rollbacks in a row: one re-drive only, then loud ─────────────────────────────────────────────────────
  must("paw stop victim", await paw("stop", VICTIM, "--space", R));
  await until(async () => !(await isLive(VICTIM)), 30_000);
  const from4 = managerLog().length;
  arm(VICTIM, 2);
  const start4 = await paw("start", VICTIM, "--space", R);
  const o4 = out(start4);
  const orph4 = orphanRetirements(VICTIM, from4);
  ok("two stalls → two orphan retirements in manager.log", orph4.length === 2, orph4.map((o) => o.line).join(" | ") || "none");
  ok(
    "the second is NOT re-driven again: paw start skips it loudly, naming the retirement and that the manager never ran the seat",
    /0 started, 0 already live, 1 skipped/.test(o4) && (o4.match(/starting it once more/g) ?? []).length === 1 && /the manager retired it/.test(o4) && /never ran the seat/.test(o4),
    tail(start4, 6),
  );
} finally {
  ok("the proxy read every CONNECT it saw", proxyErrors.length === 0, proxyErrors.join(" | "));
  stall = undefined;
  for (const s of held) s.destroy();
  console.log(out(await paw("down", "--space", R)).trim());
  const down = await cotal("down", "--yes");
  console.log(out(down).trim().split("\n").slice(-2).join("\n"));
  proxy.close();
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
console.log(`\ne2e:static-retire — ${checks} checks, ${fails} failure(s)`);
process.exit(fails ? 1 : 0);
