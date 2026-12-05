/**
 * END-TO-END (not in CI): two concurrent smart `paw restart`s — chaos round 2's P0 (every seed, 2026-12-05). Both used to
 * decide "the manager isn't answering" BEFORE taking any lock (one `ps` during a broker outage), queue on the revive
 * lock, and bounce the manager twice: the second killed the fleet the first had just revived. Here, on an ISOLATED
 * broker and home of its own, with real releases (the smart path needs them):
 *
 *   1. `paw release` + `paw status` bring the space up on release A; the manager answers;
 *   2. the broker goes away and two `paw restart`s start; the broker comes back 8s later → both wait the mesh out,
 *      judge the manager AFTER it, keep it: neither prints `restarting the manager`, the manager pid never changes;
 *   3. the manager is frozen (SIGSTOP — alive, silent, on a healthy link) and two `paw restart`s start → exactly ONE
 *      bounces it ("isn't answering", ps refused → the process table witness), the other — queued behind it — finds
 *      the manager replaced and does nothing; ONE `stopped manager` line in all, a new manager that answers;
 *   4. teardown (also on failure): SIGCONT, `paw down`, the broker stopped, temp dirs removed (E2E_KEEP=1 keeps them).
 *
 * Isolation: own nats-server (PAW_SERVER, a free port, never 4222), PAW_HOME / COTAL_HOME / HOME / CLAUDE_CONFIG_DIR /
 * PAW_COTAL_ROOT temp dirs under /tmp, PAW_SPACE=test-rr-<pid>. No agent is spawned.
 *
 *   node scripts/e2e-restart-race.ts      (NATS_SERVER=<path> to pick the broker binary; default: the one in node_modules)
 */
import { execFileSync, spawn, spawnSync, type ChildProcess, type SpawnSyncReturns } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));

function natsBinary(): string {
  if (process.env.NATS_SERVER) return process.env.NATS_SERVER;
  const pnpm = join(REPO, "node_modules", ".pnpm");
  for (const d of readdirSync(pnpm).filter((x) => x.startsWith("@eplightning+nats-server-"))) {
    const pkg = d.replace(/^@eplightning\+/, "").replace(/@[^@]+$/, "");
    const bin = join(pnpm, d, "node_modules", "@eplightning", pkg, "bin", "nats-server");
    if (existsSync(bin)) return bin;
  }
  throw new Error("no nats-server binary — set NATS_SERVER=<path>");
}

// /tmp, not os.tmpdir(): the hub socket path under macOS' /var/folders/… is past the 103-byte unix socket limit.
const work = realpathSync(mkdtempSync("/tmp/paw-rr-"));
const dir = (...p: string[]) => {
  const d = join(work, ...p);
  mkdirSync(d, { recursive: true });
  return d;
};
const port = await new Promise<number>((r) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});
if (port === 4222) throw new Error("refusing the live broker's port");
const space = `test-rr-${process.pid}`;
const env: NodeJS.ProcessEnv = {
  PATH: [dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
  LANG: process.env.LANG ?? "en_US.UTF-8",
  HOME: dir("home"),
  PAW_HOME: dir("paw"),
  PAW_SPACE: space,
  PAW_SERVER: `nats://127.0.0.1:${port}`,
  PAW_COTAL_ROOT: dir("cotal-root"),
  PAW_RUNTIME: "pty",
  COTAL_HOME: dir("cotal-home"),
  XDG_CONFIG_HOME: dir("xdg"),
  CLAUDE_CONFIG_DIR: dir("claude"),
  COTAL_TELEMETRY_DISABLED: "1",
  COTAL_NO_PROMPT: "1",
};
const store = dir("nats-store");
const nats = natsBinary();
let broker: ChildProcess | undefined;
const startBroker = () => {
  broker = spawn(nats, ["-js", "-p", String(port), "-a", "127.0.0.1", "-sd", store], { stdio: "ignore" });
};
const stopBroker = async () => {
  const b = broker;
  broker = undefined;
  if (!b || b.exitCode !== null) return;
  await new Promise<void>((r) => {
    b.once("exit", () => r());
    b.kill("SIGTERM");
  });
};

let fails = 0;
const ok = (cond: boolean, msg: string, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${msg}${!cond && detail ? `\n    ${detail.replace(/\n/g, "\n    ")}` : ""}`);
  if (!cond) fails++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const paw = (...args: string[]): SpawnSyncReturns<string> => spawnSync(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], { env, cwd: work, encoding: "utf8", timeout: 300_000 });
/** `paw …` as a child, so two can run at once. */
function pawAsync(...args: string[]): Promise<{ code: number | null; out: string }> {
  const p = spawn(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], { env, cwd: work });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  return new Promise((r) => p.on("exit", (code) => r({ code, out })));
}
const managers = (): number[] => {
  const r = spawnSync("pgrep", ["-f", `cotald\\.ts supervise --space ${space}( |$)`], { encoding: "utf8" });
  return r.stdout.split("\n").filter(Boolean).map(Number);
};
const answers = (): boolean => paw("status", "--space", space, "--json").status === 0;

let frozen: number[] = [];
try {
  startBroker();
  await sleep(500);
  const rel = paw("release");
  ok(rel.status === 0, "`paw release` snapshots this checkout into the temp home", rel.stderr);
  const up = paw("status", "--space", space);
  ok(up.status === 0, "`paw status` brings the isolated space up on the release", up.stderr);
  const m0 = managers();
  ok(m0.length === 1, `one manager runs (pid ${m0.join(", ")})`);
  if (m0.length !== 1) throw new Error("no manager to restart");

  console.log("2. two restarts during a broker outage");
  await stopBroker();
  const outage = [pawAsync("restart", "--space", space), pawAsync("restart", "--space", space)];
  await sleep(8000);
  startBroker();
  const [a, b] = await Promise.all(outage);
  const both = `${a.out}\n---\n${b.out}`;
  ok(a.code === 0 && b.code === 0, "both restarts exit 0", both);
  ok(!/restarting the manager/.test(both), "neither bounced the manager on a verdict read during the outage", both);
  ok(/waiting up to/.test(both), "the outage was waited out, not read as a hung manager", both);
  ok(managers().join() === m0.join(), `the manager pid never changed (${managers().join(", ")})`);
  ok(answers(), "the kept manager answers");

  console.log("3. two restarts against a frozen (hung) manager");
  frozen = managers();
  for (const pid of frozen) process.kill(pid, "SIGSTOP");
  const [c, d] = await Promise.all([pawAsync("restart", "--space", space), pawAsync("restart", "--space", space)]);
  frozen = [];
  const pair = `${c.out}\n---\n${d.out}`;
  ok(c.code === 0 && d.code === 0, "both restarts exit 0", pair);
  ok((pair.match(/restarting the manager — the manager isn't answering/g) ?? []).length === 1, "exactly one restart bounced the hung manager", pair);
  ok((pair.match(/stopped manager \(pid/g) ?? []).length === 1, "ONE manager stop in all — no double bounce", pair);
  ok(/replaced while this restart waited its turn/.test(pair), "the queued restart found the manager replaced and did nothing", pair);
  ok(/process table shows no seat/.test(pair), "ps refused at the despawn: the process table was asked who goes down", pair);
  const m1 = managers();
  ok(m1.length === 1 && !m0.includes(m1[0]!), `a new manager runs (pid ${m1.join(", ")})`);
  ok(answers(), "…and answers");
} catch (e) {
  fails++;
  console.error("✗ e2e aborted:", (e as Error).stack ?? e);
} finally {
  for (const pid of frozen) {
    try {
      process.kill(pid, "SIGCONT");
    } catch {
      /* gone */
    }
  }
  if (!broker) startBroker();
  const down = paw("down", "--space", space);
  if (down.status !== 0) console.error(`paw down: ${down.stderr}`);
  for (const pid of managers()) process.kill(pid, "SIGKILL");
  await stopBroker();
  try {
    execFileSync("pkill", ["-f", `space ${space}`]);
  } catch {
    /* none left */
  }
  if (process.env.E2E_KEEP === "1") console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
console.log(fails ? `\n✗ ${fails} failed` : "\n✓ restart race e2e passed");
process.exit(fails ? 1 : 0);
