/**
 * e2e:sandbox-wake — a SANDBOXED agent spawns, sleeps and wakes by DM on an AUTHED cotal broker at the repo's pin.
 *
 * The 2026-12-04 incident (team2027, cotal 0.192): every `sandbox: container` persona the manager had to (re)spawn was
 * refused — `supervise is a restart policy this host cannot enforce: runtime "pty" cannot prove prior local work ended`.
 * paw put cotal's `supervise` restart policy on every sandboxed spawn; cotal ≥0.192 refuses a restart policy at accept
 * unless the runtime proves the previous incarnation's work ended (`Runtime.supportsWorkClosure`), which the built-in pty
 * runtime never declares. Here every step is a user-visible verb on a sealed broker, with a real VM:
 *
 *   0. control: a spawn op that still carries `supervise` (what paw sent before the fix) is refused by name — the gate
 *      is live on this manager, so a pass below means something;
 *   1. a sandboxed persona is spawned (`paw restart --agent kit` writes the swap and starts it): one labelled container,
 *      live on the mesh, and a DM is answered FROM the VM;
 *   2. `paw stop`, then `paw start <agent>` respawns it (the path the incident refused);
 *   3. `paw sleep --now --force` takes the VM down; a raw roster DM (another agent's cotal_dm) wakes it through the
 *      mailbox's sleep host and is answered from a fresh VM;
 *   4. asleep again, `paw dm` wakes it on the way and is answered;
 *   5. the manager log carries no supervise refusal;
 *   6. teardown leaves no process or container naming the space.
 *
 * No model and no login: the seat is kit on its offline fake provider (`-P fake:codex`), cross-built for linux/arm64 by
 * paw itself. Isolation: own PAW_HOME, COTAL_HOME, XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR, KIT_HOME; a decoy PAW_SPACE; a
 * dead PAW_SERVER; the broker on the vmnet gateway (the only host address a VM reaches); container names carry the
 * test space, never a live one.
 *
 *   npm i --prefix /tmp/cotal192 --ignore-scripts cotal-ai@0.192.0
 *   COTAL_BIN=/tmp/cotal192/node_modules/cotal-ai/dist/cotal.js KIT_SRC=<kit checkout> node scripts/e2e-sandbox-wake.ts
 *
 * Needs `container` running and the default sandbox image built (`paw sandbox build`). E2E_SANDBOX_HOST overrides the
 * broker address (default 192.168.64.1 — up while any container runs). E2E_KEEP=1 keeps the temp dirs.
 */
import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

// ── helper modes (re-exec'd under the test env) ───────────────────────────────────────────────────────────────────
if (process.argv[2] === "--register") {
  // A folder agent registered as a sandboxed CLAUDE agent (never started), as vercel/betterstack are.
  const [, , , space, dir, name] = process.argv;
  const { setFolderName, ensurePersonaFile, setPersonaKeys } = await import("../src/addressing.ts");
  setFolderName(space!, dir!, name!);
  ensurePersonaFile(space!, name!, { kind: "folder" });
  setPersonaKeys(space!, name!, { pawCwd: dir, sandbox: "container", sandboxMemory: "1G" });
  process.exit(0);
}
if (process.argv[2] === "--spawn-supervised") {
  // The spawn op paw sent for a sandboxed persona before the fix: the same fields plus cotal's `supervise` policy.
  const [, , , space, name, cwd] = process.argv;
  await import("../src/broker-guard-nats.ts");
  const { withManagerControl } = await import("../src/control.ts");
  const { personaFilePath } = await import("../src/addressing.ts");
  const { pawServer } = await import("../src/server.ts");
  const reply = await withManagerControl(space!, pawServer(space!), (ctl) =>
    ctl.spawn({ name, config: personaFilePath(space!, name!), cwd, identity: name, agent: "kit", events: false, shareTools: [], supervise: { restarts: 3, windowMs: 1_800_000 } }),
  );
  console.log(JSON.stringify({ ok: reply.ok === true, error: reply.error ?? null }));
  process.exit(0);
}
if (process.argv[2] === "--send-raw") {
  // DM <name> as the human through the roster, WITHOUT paw's wake path (how another agent's cotal_dm reaches it).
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

const COTAL = process.env.COTAL_BIN ?? "";
const KIT_SRC = process.env.KIT_SRC ?? "";
if (!COTAL || !existsSync(COTAL)) throw new Error("e2e:sandbox-wake needs COTAL_BIN=<cotal-ai package>/dist/cotal.js (see the header)");
if (!KIT_SRC || !existsSync(join(KIT_SRC, "go.mod"))) throw new Error("e2e:sandbox-wake needs KIT_SRC=<kit checkout>");
const want = JSON.parse(readFileSync(join(REPO, "node_modules/@cotal-ai/cli/package.json"), "utf8")).version as string;
const have = JSON.parse(readFileSync(join(dirname(dirname(COTAL)), "package.json"), "utf8")) as { name: string; version: string };
if (have.name !== "cotal-ai") throw new Error(`COTAL_BIN is ${have.name}, not the cotal-ai package`);
if (have.version !== want) throw new Error(`COTAL_BIN is cotal-ai@${have.version}; the repo pins cotal ${want}`);

const GW = process.env.E2E_SANDBOX_HOST ?? "192.168.64.1";
const tag = `${process.pid}`;
const R = `sbwake-${tag}`;
const DECOY = `sbwdecoy-${tag}`;
const NAME = "swake";
const home = realpathSync(mkdtempSync("/tmp/psw-")); // short: control sockets live under PAW_HOME
const work = realpathSync(mkdtempSync("/tmp/psw-work-"));
const remoteRoot = join(work, "remote");
const localRoot = join(work, "local");
const agentDir = join(work, "agent");
for (const d of [remoteRoot, join(localRoot, ".cotal", "auth"), agentDir, join(work, "cotalhome"), join(work, "xdg"), join(work, "claude"), join(work, "hostkit")]) mkdirSync(d, { recursive: true });
execFileSync("git", ["init", "-q"], { cwd: agentDir });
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
const hostKit = join(work, "hostkit", "kit");
execFileSync("go", ["build", "-o", hostKit, "./cmd/kit"], { cwd: KIT_SRC, stdio: "inherit" });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  PAW_HOME: home,
  PAW_SPACE: DECOY,
  PAW_SERVER: "nats://127.0.0.1:9",
  PAW_RELEASE: "dev",
  PAW_RUNTIME: "pty",
  COTAL_HOME: join(work, "cotalhome"),
  XDG_CONFIG_HOME: join(work, "xdg"),
  CLAUDE_CONFIG_DIR: join(work, "claude"),
  COTAL_SKIP_CONNECTOR_SEED: "1",
  COTAL_TELEMETRY_DISABLED: "1",
  COTAL_NO_PROMPT: "1",
  NODE_EXTRA_CA_CERTS: cert,
  KIT_BIN: hostKit,
  KIT_SRC, // paw cross-builds the linux kit itself on the first sandboxed spawn
  KIT_HOME: join(work, "kithome"),
};
for (const k of ["PAW_COTAL_ROOT", "PAW_AUTH", "PAW_COTAL_HUB", "KIT_LINUX_BIN", "SSL_CERT_FILE"]) delete env[k];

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
  if (r.status !== 0) throw new Error(`e2e:sandbox-wake setup failed — ${what}: ${out(r).trim()}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const procs = (needle: string) => execFileSync("ps", ["-A", "-o", "pid=,command="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(needle) && !l.includes("e2e-sandbox-wake"));
const containers = () =>
  (JSON.parse(execFileSync("container", ["ls", "--all", "--format", "json"], { encoding: "utf8" })) as Array<{ configuration: { id: string; labels?: Record<string, string> }; status?: string | { state?: string } }>)
    .filter((c) => c.configuration.labels?.["paw.space"] === R)
    .map((c) => ({ id: c.configuration.id, agent: c.configuration.labels?.["paw.agent"], state: typeof c.status === "string" ? c.status : c.status?.state }));
const runningVMs = () => containers().filter((c) => c.state === "running");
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
const live = () => until(() => row()?.live === true, 120_000);
async function inboxHas(re: RegExp, ms: number): Promise<string | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(3000)) {
    const hit = out(paw("inbox", "--space", R, "--json")).split("\n").find((l) => re.test(l));
    if (hit) return hit;
  }
  return undefined;
}
// kit's fake provider runs the named tool call, then replies FAKE-REPLY … with the DM's last line.
const shell = (cmd: string) => `FAKE: ${JSON.stringify([{ name: "shell_command", args: JSON.stringify({ command: cmd }) }])}`;
const fromVM = (probe: string) => `${shell("uname -sm")}\n${probe}`;
const answeredFromVM = (hit: string | undefined) => !!hit && /Linux aarch64/.test(hit);
const SUPERVISE_REFUSAL = /supervise is a restart policy this host cannot enforce/;

try {
  // ── setup: the authed broker on the vmnet gateway, joined as a remote space ───────────────────────────────────
  must("cotal up", cotal("up", "--detach", "--no-manager", "--space", R, "--server", server, "--host", GW, "--tls-cert", cert, "--tls-key", key, "--store-dir", join(work, "store")));
  const exported = join(work, "signer.json");
  must("cotal auth signer", cotal("auth", "signer", "--out", exported));
  copyFileSync(exported, join(localRoot, ".cotal", "auth", "auth.json"));
  must("paw mesh add", paw("mesh", "add", R, "--server", server, "--root", localRoot));
  must("register", self("--register", R, agentDir, NAME));
  const persona = join(home, "spaces", R, "personas", `${NAME}.md`);

  // ── 1. the first spawn ─────────────────────────────────────────────────────────────────────────────────────────
  const swap = paw("restart", NAME, "--space", R, "--agent", "kit", "--", "-P", "fake:codex");
  const p = readFileSync(persona, "utf8");
  ok(
    "a sandboxed persona is spawned (paw restart --agent kit writes the swap and starts it, no supervise refusal)",
    swap.status === 0 && /^agent: kit$/m.test(p) && /^sandbox: container$/m.test(p) && !SUPERVISE_REFUSAL.test(out(swap)),
    last(swap),
  );
  ok("…the seat is one running VM labelled with the test space + agent", runningVMs().length === 1 && runningVMs()[0].agent === NAME, JSON.stringify(containers()));
  ok("…and it reaches the mesh", await live(), JSON.stringify(row()));
  must("dm 1", paw("dm", "--space", R, NAME, fromVM(`probe-one-${tag}`)));
  const r1 = await inboxHas(new RegExp(`FAKE-REPLY.*probe-one-${tag}`), 120_000);
  ok("a DM is answered from the VM (linux/arm64)", answeredFromVM(r1), r1?.slice(0, 300));

  // ── 0. the gate is live: a spawn op still carrying supervise is refused ────────────────────────────────────────
  // After the first spawn so the persona is a kit one; the name is held, so a refusal for any OTHER reason fails this.
  must("stop for the control", paw("stop", NAME, "--space", R));
  await until(() => row()?.live !== true, 30_000);
  let ctl = self("--spawn-supervised", R, NAME, agentDir);
  let verdict = JSON.parse(ctl.stdout.trim().split("\n").pop() || "{}") as { ok?: boolean; error?: string | null };
  for (let i = 0; i < 15 && verdict.ok === false && /retir/i.test(verdict.error ?? "") && !SUPERVISE_REFUSAL.test(verdict.error ?? ""); i++) {
    await sleep(3000);
    ctl = self("--spawn-supervised", R, NAME, agentDir);
    verdict = JSON.parse(ctl.stdout.trim().split("\n").pop() || "{}") as typeof verdict;
  }
  ok(
    "control: a sandboxed spawn op carrying `supervise` (paw's pre-fix op) is refused by this manager",
    ctl.status === 0 && verdict.ok === false && SUPERVISE_REFUSAL.test(verdict.error ?? ""),
    verdict.error ?? out(ctl).trim().split("\n").slice(-2).join(" | "),
  );
  ok("…and it left no VM behind", runningVMs().length === 0, JSON.stringify(containers()));

  // ── 2. paw start respawns it ───────────────────────────────────────────────────────────────────────────────────
  const start = paw("start", NAME, "--space", R);
  ok("paw start <sandboxed agent> is accepted and starts it", start.status === 0 && /1 started/.test(out(start)) && !SUPERVISE_REFUSAL.test(out(start)), last(start));
  ok("…in a VM, and it reaches the mesh", (await live()) && runningVMs().length === 1, JSON.stringify(containers()));

  // ── 3. sleep, then a roster DM wakes it through the sleep host ─────────────────────────────────────────────────
  const slept = paw("sleep", NAME, "--now", "--force", "--space", R);
  ok("paw sleep --now --force puts it to sleep", slept.status === 0, last(slept));
  ok("…and its VM is gone", await until(() => runningVMs().length === 0, 30_000), JSON.stringify(containers()));
  await sleep(5000); // the stand-in comes up under the mailbox
  const raw = self("--send-raw", R, NAME, fromVM(`awake-${tag}`));
  const r3 = raw.status === 0 ? await inboxHas(new RegExp(`FAKE-REPLY.*awake-${tag}`), 180_000) : undefined;
  ok("a roster DM to the sleeping sandboxed agent wakes it through the mailbox's sleep host, answered from the VM", answeredFromVM(r3), raw.status === 0 ? r3?.slice(0, 300) : last(raw));
  ok("…in one fresh VM", runningVMs().length === 1, JSON.stringify(containers()));

  // ── 4. asleep again, paw dm wakes it on the way ────────────────────────────────────────────────────────────────
  ok("asleep again", (await live()) && paw("sleep", NAME, "--now", "--force", "--space", R).status === 0 && (await until(() => runningVMs().length === 0, 30_000)), JSON.stringify(containers()));
  const dm = paw("dm", "--space", R, NAME, fromVM(`dmwake-${tag}`));
  const r4 = dm.status === 0 ? await inboxHas(new RegExp(`FAKE-REPLY.*dmwake-${tag}`), 180_000) : undefined;
  ok("paw dm to the sleeping sandboxed agent wakes it and is answered from the VM", answeredFromVM(r4), dm.status === 0 ? r4?.slice(0, 300) : last(dm));

  // ── 5. no supervise refusal anywhere ───────────────────────────────────────────────────────────────────────────
  const log = readFileSync(join(home, "spaces", R, "manager.log"), "utf8");
  const refusals = log.split("\n").filter((l) => SUPERVISE_REFUSAL.test(l) && !l.includes("--spawn-supervised"));
  // The control's own refusal is the one line allowed (a refused op is logged by the manager too).
  ok("the manager log carries no supervise refusal besides the control's", refusals.length <= 1, refusals.join(" | ").slice(0, 400));

  must("stop", paw("stop", NAME, "--space", R));
  ok("paw stop leaves no container", await until(() => containers().length === 0, 30_000), JSON.stringify(containers()));
} finally {
  // ── 6. teardown ────────────────────────────────────────────────────────────────────────────────────────────────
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
console.log(`\ne2e:sandbox-wake — ${checks} checks, ${fails} failure(s)`);
if (fails) process.exit(1);
