/**
 * END-TO-END `paw dm` to a known agent that is briefly off the mesh (src/dm-wait.ts), on an ISOLATED
 * broker of its own (refuses anything else):
 *
 *   1. own nats-server (PAW_SERVER) + ensure() → the mailbox, which writes the peer ledger;
 *   2. a stub seat "evals" (not registered here — another machine's agent) comes up, the ledger learns it;
 *   3. evals goes away; `paw dm evals` while it's down → "waiting for evals…", evals comes back within the
 *      budget → delivered EXACTLY once;
 *   4. evals stays down → `paw dm evals --wait-for 4` fails loud after the budget ("stayed offline");
 *   5. an unknown name fails at once with today's message;
 *   6. the BROKER goes away (the Fly redeploy): `paw dm evals` waits for the mesh, the broker comes back on
 *      the same port + store, evals reconnects and republishes presence → delivered exactly once;
 *   7. the broker stays down → fails loud after the budget naming the MESH, not the agent;
 *   8. (run before 6) a dm to a LIVE agent needs neither the lifecycle lock nor the manager: sent at once while
 *      another command holds the lock, and while the manager is frozen (chaos round 3: "space beta is busy" behind
 *      restarts and ticks waiting for a manager still redialling). ONE deadline still owns a dm that does need them
 *      (chaos B1 4-budget): a held lock (else a 480s queue) and a manager that doesn't answer (else 20s) end it at its
 *      budget.
 *
 *   PAW_HOME=$(mktemp -d) PAW_SPACE=dmwait-$$ PAW_RELEASE=dev PAW_COTAL_ROOT=$(mktemp -d) node scripts/e2e-dm-wait.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import "../src/broker-guard-nats.ts"; // paw's core patch retries through it; its stub seats run in this process
import { CotalEndpoint, type CotalMessage } from "@cotal-ai/core";
import { removeMesh } from "@cotal-ai/workspace";

const space = process.env.PAW_SPACE ?? "";
if (!process.env.PAW_HOME || !space.startsWith("dmwait-") || process.env.PAW_RELEASE !== "dev" || !process.env.PAW_COTAL_ROOT)
  throw new Error("isolated run only: PAW_HOME, PAW_SPACE=dmwait-*, PAW_RELEASE=dev, PAW_COTAL_ROOT");
const REPO = fileURLToPath(new URL("..", import.meta.url));
const port = await new Promise<number>((r) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});
process.env.PAW_SERVER = `nats://127.0.0.1:${port}`;
const storeDir = mkdtempSync(join(tmpdir(), "pawdmwaitjs-"));
/** NATS_SERVER, else nats-server on PATH, else the one in node_modules (@eplightning/nats-server-*). */
function natsBinary(): string {
  if (process.env.NATS_SERVER) return process.env.NATS_SERVER;
  const onPath = spawnSync("sh", ["-c", "command -v nats-server"], { encoding: "utf8" }).stdout.trim();
  if (onPath) return onPath;
  const pnpm = join(REPO, "node_modules", ".pnpm");
  for (const d of readdirSync(pnpm).filter((x) => x.startsWith("@eplightning+nats-server-"))) {
    const pkg = d.replace(/^@eplightning\+/, "").replace(/@[^@]+$/, "");
    const bin = join(pnpm, d, "node_modules", "@eplightning", pkg, "bin", "nats-server");
    if (existsSync(bin)) return bin;
  }
  throw new Error("no nats-server binary — set NATS_SERVER=<path>");
}
if (port === 4222) throw new Error("refusing the live broker's port");
const NATS = natsBinary();
const startNats = () => spawn(NATS, ["-js", "-p", String(port), "-a", "127.0.0.1", "-sd", storeDir], { stdio: "ignore" });
let nats: ChildProcess = startNats();

const { ensure, managerProcs, pawHomeDir, stop } = await import("../src/lifecycle.ts");
const { readLedger } = await import("../src/peer-ledger.ts");
const { pawServer } = await import("../src/server.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const until = async (cond: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) if (cond()) return true;
  return cond();
};
const text = (m: CotalMessage) => m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" ");

/** `paw dm …` as a child: resolves with its exit code, output and wall time. */
function pawDm(...args: string[]): Promise<{ code: number | null; out: string; err: string; ms: number }> {
  const t0 = Date.now();
  const p = spawn("node", [join(REPO, "bin/paw.ts"), "dm", ...args, "--space", space], { env: process.env });
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  return new Promise((r) => p.on("exit", (code) => r({ code, out, err, ms: Date.now() - t0 })));
}

/** A mesh seat as paw sees a remote agent: present under a name, consuming its DM inbox. */
const got: CotalMessage[] = [];
async function seat(name: string): Promise<CotalEndpoint> {
  const ep = new CotalEndpoint({ space, servers: pawServer(space), channels: [], registerPresence: true, consume: true, watchPresence: true, card: { name, kind: "agent" } });
  ep.on("message", (m: CotalMessage) => {
    if (m.to) got.push(m);
  });
  ep.on("error", () => {});
  ep.on("warning", () => {});
  await ep.start();
  return ep;
}
const copies = (tag: string) => got.filter((m) => text(m).includes(tag)).length;

const seats: CotalEndpoint[] = [];
try {
  await sleep(500);
  await ensure({ needMesh: true, space });

  let evals = await seat("evals");
  seats.push(evals);
  ok("ledger learned evals (seen on the mesh, not registered here)", await until(() => Object.values(readLedger(space)).some((e) => e.name === "evals"), 20_000));

  // Warm the manager (dm is NEEDS_MANAGER) so the timings below measure the wait, not a cold start.
  const warm = await pawDm("evals", "WARM");
  ok("warm-up dm to the live evals is delivered", warm.code === 0 && (await until(() => copies("WARM") === 1, 10_000)), warm.err.trim());

  // ── 3. down, back within the budget → delivered once ──────────────────────────────────────────
  await evals.stop();
  await sleep(7000); // past the 6s presence TTL: the roster no longer has it
  const pending = pawDm("evals", "DM-1 while you were away");
  await sleep(4000);
  evals = await seat("evals");
  seats.push(evals);
  const r1 = await pending;
  ok("dm to a known-but-absent agent waits, then succeeds", r1.code === 0, `exit ${r1.code} in ${r1.ms}ms: ${r1.err.trim()}`);
  ok("…printing one 'waiting for evals' line", (r1.err.match(/waiting for evals to come back on the mesh/g) ?? []).length === 1, r1.err.trim());
  await sleep(3000);
  ok("…delivered exactly once", copies("DM-1") === 1, `${copies("DM-1")} copies`);

  // ── 3b. chaos round 2, B4 `1-exit0-lost`: a seat SIGKILLed a moment ago still reads `idle` ─────────
  {
    const child = spawn(process.execPath, [join(REPO, "scripts", "fixtures", "mesh-seat.mjs"), space, pawServer(space), "crashy"], { cwd: REPO, stdio: ["ignore", "pipe", "inherit"] });
    let said = "";
    child.stdout!.on("data", (d) => (said += d));
    ok("a seat in its own process comes up", await until(() => said.startsWith("up "), 20_000), said.trim());
    await sleep(2500); // the mailbox's ledger learns it
    child.kill("SIGKILL");
    await new Promise((r) => child.once("exit", r));
    await sleep(1500); // its last heartbeat is now overdue, its record not yet aged out (6s TTL)
    const rc = await pawDm("crashy", "DM-K to a seat that just died", "--wait-for", "12");
    ok("a dm to a seat killed a moment ago does NOT exit 0 to the dead id", rc.code !== 0, `exit ${rc.code} in ${rc.ms}ms: ${rc.err.trim()}`);
    ok("…it waited for the stale record to be aged out, and said so", /"crashy" read idle but its last heartbeat was \d+s ago and cotal has aged it out — not sending to that copy/.test(rc.err), rc.err.trim());
    ok("…then waited for the agent within the budget and said nothing was sent", /"crashy" stayed offline/.test(rc.err), rc.err.trim());
  }

  // ── 4. stays down → fails loud after the budget ────────────────────────────────────────────────
  await evals.stop();
  await sleep(7000);
  const r2 = await pawDm("evals", "DM-2 nobody home", "--wait-for", "4");
  ok("dm to an agent that stays offline fails", r2.code !== 0, `exit ${r2.code}`);
  ok("…after the budget, not at once", r2.ms >= 4000, `${r2.ms}ms`);
  ok("…saying the agent stayed offline on a live mesh", /"evals" stayed offline — the mesh is up/.test(r2.err), r2.err.trim());
  ok("…and nothing was sent", copies("DM-2") === 0);

  // ── 5. unknown → fails immediately ─────────────────────────────────────────────────────────────
  const r3 = await pawDm("nobody-ever-xyz", "hello?");
  ok("dm to an unknown name fails", r3.code !== 0 && /no agent "nobody-ever-xyz" present or known/.test(r3.err), r3.err.trim());
  ok("…without waiting", !/waiting for/.test(r3.err) && r3.ms < 8000, `${r3.ms}ms`);
  {
    // 5b. chaos round 2, B1 `4-unknown-slow`: the gate queued every dm on the lifecycle lock before looking the name
    // up — 18-25s behind a burst of restarts holding it. A never-seen name is answered from the roster first.
    const holder = spawn("sleep", ["120"], { stdio: "ignore" });
    const lock = join(pawHomeDir(), "spaces", space, "lifecycle.lock");
    try {
      writeFileSync(lock, String(holder.pid));
      const r = await pawDm("ghost-never-seen", "hello?", "--wait-for", "20");
      ok("5b. a dm to a never-seen name answers at once even while another command holds the lifecycle lock", r.code !== 0 && r.ms < 5000, `exit ${r.code} in ${r.ms}ms`);
      ok("5b. …saying no agent and that nothing was sent, never \"busy\"", /no agent "ghost-never-seen" present or known/.test(r.err) && /the DM to "ghost-never-seen" was NOT sent/.test(r.err) && !/busy/.test(r.err), r.err.trim());
      const k = await pawDm("evals", "DM-5b to a KNOWN name behind the lock", "--wait-for", "3");
      ok("5b. …a KNOWN name still takes today's path (it waits on the lock)", k.code !== 0 && /busy/.test(k.err), `exit ${k.code}: ${k.err.trim()}`);
    } finally {
      rmSync(lock, { force: true });
      holder.kill("SIGKILL");
    }
  }

  // ── 8. a dm to a LIVE agent needs no lock and no manager; one that needs them ends at its budget ──
  evals = await seat("evals");
  seats.push(evals);
  await sleep(3000);
  const holder = spawn("sleep", ["120"], { stdio: "ignore" });
  const lock = join(pawHomeDir(), "spaces", space, "lifecycle.lock");
  try {
    writeFileSync(lock, String(holder.pid));
    // chaos round 3: after a broker outage restarts and keeper ticks held beta's lock in turn, waiting for a manager still
    // redialling, and every dm queued behind them — "space beta is busy … nothing was sent" to agents that were up
    const live = await pawDm("evals", "DM-5 to a live agent behind a held lock", "--wait-for", "12");
    ok("8. a dm to a live agent is sent at once while another command holds the lifecycle lock", live.code === 0 && live.ms < 8000, `exit ${live.code} in ${live.ms}ms: ${live.err.trim()}`);
    ok("8. …delivered exactly once, never \"busy\"", (await until(() => copies("DM-5") === 1, 10_000)) && !/busy/.test(live.err), `${copies("DM-5")} copies: ${live.err.trim()}`);
    await evals.stop();
    await sleep(7000); // past the presence TTL: a dm to it now needs ensure() (the lock) before it can wait or wake
    const r6 = await pawDm("evals", "DM-5b to an absent agent behind a held lock", "--wait-for", "3");
    ok("8. a dm that needs ensure() behind the held lock fails at its budget, not after the 480s lock wait", r6.code !== 0 && r6.ms >= 3000 && r6.ms < 9000, `exit ${r6.code} in ${r6.ms}ms`);
    ok("8. …naming the space, the holder, and that nothing was sent", new RegExp(`space ${space} is busy — another paw command \\(pid ${holder.pid}\\).*; nothing was sent`).test(r6.err), r6.err.trim());
  } finally {
    rmSync(lock, { force: true });
    holder.kill("SIGKILL");
  }
  const managers = managerProcs(space);
  ok("a manager runs to freeze", managers.length > 0, managers.join(","));
  evals = await seat("evals");
  seats.push(evals);
  await sleep(3000);
  for (const pid of managers) process.kill(pid, "SIGSTOP");
  try {
    const r7live = await pawDm("evals", "DM-6 to a live agent while the manager is frozen", "--wait-for", "12");
    ok("8. a dm to a live agent is sent while the manager doesn't answer (publishing needs no manager)", r7live.code === 0 && r7live.ms < 8000 && (await until(() => copies("DM-6") === 1, 10_000)), `exit ${r7live.code} in ${r7live.ms}ms: ${r7live.err.trim()}`);
    await evals.stop();
    await sleep(7000);
    const r7 = await pawDm("evals", "DM-6b to an absent agent while the manager is frozen", "--wait-for", "4");
    ok("8. a dm that needs the manager while it doesn't answer fails at its budget, not after the 20s manager wait", r7.code !== 0 && r7.ms >= 4000 && r7.ms < 11000, `exit ${r7.code} in ${r7.ms}ms`);
    ok("8. …saying the manager isn't answering", /manager \(pid [\d, ]+\) isn't answering — paw won't start a second one/.test(r7.err), r7.err.trim());
  } finally {
    for (const pid of managers) process.kill(pid, "SIGCONT");
  }
  await sleep(4000);
  ok("…and neither of those was sent", copies("DM-5b") === 0 && copies("DM-6b") === 0);
  evals = await seat("evals");
  seats.push(evals);
  await sleep(3000);
  const r8 = await pawDm("evals", "DM-7 once the manager answers again", "--wait-for", "20");
  ok("the thawed manager serves the next dm", r8.code === 0 && (await until(() => copies("DM-7") === 1, 10_000)), `exit ${r8.code}: ${r8.err.trim()}`);
  const r0 = await pawDm("evals", "DM-8 with no waiting", "--wait-for", "0");
  ok("8. --wait-for 0 (no waiting) still sends to a live agent: one try", r0.code === 0 && (await until(() => copies("DM-8") === 1, 10_000)), `exit ${r0.code} in ${r0.ms}ms: ${r0.err.trim()}`);

  // ── 6. the broker restarts (the Fly redeploy) mid-send ─────────────────────────────────────────
  nats.kill("SIGTERM");
  await new Promise((r) => nats.once("exit", r));
  const during = pawDm("evals", "DM-3 across a broker restart", "--wait-for", "40");
  await sleep(6000);
  nats = startNats();
  const r4 = await during;
  ok("dm across a broker restart succeeds", r4.code === 0, `exit ${r4.code} in ${r4.ms}ms: ${r4.err.trim()}`);
  await sleep(3000);
  ok("…delivered exactly once", copies("DM-3") === 1, `${copies("DM-3")} copies`);

  // ── 7. the broker stays down → fails loud naming the MESH ──────────────────────────────────────
  nats.kill("SIGTERM");
  await new Promise((r) => nats.once("exit", r));
  const r5 = await pawDm("evals", "DM-4 into the void", "--wait-for", "3");
  ok("dm with the broker down for good fails", r5.code !== 0 && r5.ms >= 3000, `exit ${r5.code} in ${r5.ms}ms`);
  ok("…saying the mesh of the space was unreachable, not the agent", new RegExp(`mesh unreachable — space ${space} \\(nats://127\\.0\\.0\\.1:\\d+\\) did not come back within 3s`).test(r5.err) && !/stayed offline/.test(r5.err), r5.err.trim());
  ok("…in paw's words, never a raw library string", !/ECONNREFUSED|ConnectionError/.test(r5.err), r5.err.trim());
  nats = startNats();
  await sleep(4000);
  ok("…and nothing was sent", copies("DM-4") === 0);
} finally {
  for (const ep of seats) await ep.stop().catch(() => {});
  await stop({ space }).catch((e) => console.error("stop:", (e as Error).message));
  removeMesh(space);
  nats.kill("SIGTERM");
}
console.log(fails ? `${fails} FAILED` : "e2e passed");
process.exit(fails ? 1 : 0);
