/**
 * check:restart — a `paw restart` that fails half-way can be finished (the 2026-10-26 team2027 incident:
 * despawn → old manager stopped → broker stall → `could not acquire the manager lease …: timeout` →
 * exit 1, with no manager, the OLD mailbox, and the live list lost).
 *
 *   1. classifyManagerFailure: the incident's lines are transient; a duplicate manager, auth, a broken
 *      install, an unknown or empty log are fatal; a fatal marker wins over a transient one.
 *   2. startWithRetry: transient failures retry with the 5s/15s/30s backoff (injected sleep), reaping
 *      between attempts and saying each one; a fatal one stops at once; the cap is 4 starts.
 *   3. explainManagerFailure names a broker stall and the retries.
 *   4. the revive list: written (merged with a pending one), survives a failed restart, read back,
 *      consumed by the next run (revivePending, injected reviver) and deleted; a stale list is dropped
 *      out loud; a malformed one throws; a held lock makes ensure()'s pass skip, leaving the list.
 *   5. the failed-restart message: manager down, mailbox release (old vs new), pending names, how to finish.
 *   6. the revive set IS the despawned set (team2027, 2026-10-28: 11 despawned, 8 back — the 3 were
 *      running but off the mesh, some sandboxed): a fake rail lists running+offline and sandboxed seats;
 *      every running one is owed, an exited one is left down BY NAME, the summary names both.
 *   7. 2026-11-06 (team2027): the every-boot `connector opencode unavailable … not found` warning no longer
 *      makes a broker stall fatal or blames PATH; a live manager gets up to 60s, an exited one fails at 20s;
 *      the keeper finishes other spaces' failed restarts where their manager runs.
 *
 * Hermetic: temp PAW_HOME, PAW_SPACE=test-restart-<pid>, PAW_RELEASE=dev. No mesh, no manager, no agent.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = mkdtempSync(join(tmpdir(), "paw-restart-"));
const SPACE = `test-restart-${process.pid}`;
process.env.PAW_HOME = HOME;
process.env.PAW_RELEASE = "dev";
process.env.PAW_SPACE = SPACE;

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}

const { classifyManagerFailure, startWithRetry, explainManagerFailure, MANAGER_RETRY_BACKOFF_MS, reviveListPath, logSince, despawnManagedAgents } = await import("../src/lifecycle.ts");
const revive = await import("../src/revive.ts");

try {
  // ---- 1. classification ----
  const incident = [
    "! manager endpoint: timeout",
    'deprovision queue-ea (a1): membership inventory incomplete (timeout); rows on channels outside its launch policy stay RETAINED for uid u1',
    'could not acquire the manager lease for space "team2027": timeout',
  ];
  for (const l of incident) assert(classifyManagerFailure(l).kind === "transient", `transient: ${l.slice(0, 60)}`);
  assert(classifyManagerFailure(incident.join("\n")).reason === "lease timeout", "the incident tail is named a lease timeout");
  assert(classifyManagerFailure("nats: connect ETIMEDOUT 66.241.124.1:4222").kind === "transient", "transient: a connect timeout");
  assert(classifyManagerFailure("connection reset by peer").kind === "transient", "transient: a reset link");
  const fatal: Array<[string, string]> = [
    ['manager instance local.x already serves space "paw" from this workspace root (pty, pid 1, root /r) - stop it first', "duplicate manager"],
    ['could not acquire the manager lease for space "s": Permissions Violation for Publish to "$KV.x"', "lease refused by permissions"],
    ["nats: Authorization Violation", "auth refused"],
    ["tsx: line 20: exec: node: not found", "missing binary"],
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@cotal-ai/manager'", "broken install"],
    ["error: unknown option '--frobnicate'", "config error"],
    ["something unexplained happened", "unknown"],
    ["", "empty log"],
  ];
  for (const [l, what] of fatal) assert(classifyManagerFailure(l).kind === "fatal", `fatal: ${what}`);
  assert(classifyManagerFailure("! manager endpoint: timeout\nnats: Authorization Violation").kind === "fatal", "a fatal marker wins over a transient one");

  // ---- 2. retry / backoff with injected failures ----
  const run = async (results: Array<{ ok: true } | { ok: false; logTail: string }>) => {
    const sleeps: number[] = [];
    const logs: string[] = [];
    let cleanups = 0;
    let n = 0;
    const r = await startWithRetry({
      attempt: async () => results[Math.min(n++, results.length - 1)],
      cleanup: async () => void cleanups++,
      sleep: async (ms) => void sleeps.push(ms),
      log: (l) => logs.push(l),
    });
    return { r, sleeps, logs, cleanups, calls: n };
  };
  const stall = { ok: false as const, logTail: 'could not acquire the manager lease for space "team2027": timeout' };
  const a = await run([stall, stall, { ok: true }]);
  assert(a.r.ok && a.r.attempts === 3, "two stalls then up → up on attempt 3");
  assert(JSON.stringify(a.sleeps) === JSON.stringify([5_000, 15_000]), `backoff 5s then 15s (got ${a.sleeps})`);
  assert(a.cleanups === 2, "the half-started daemon is reaped before each retry");
  assert(a.logs.length === 3 && a.logs[0].includes("attempt 1/4") && a.logs[0].includes("lease timeout") && a.logs[0].includes("retrying in 5s"), "each failed attempt is said, with its cause and wait");
  assert(a.logs[2].includes("up on attempt 3/4"), "the recovery is said too");
  const b = await run([{ ok: false, logTail: "nats: Authorization Violation" }]);
  assert(!b.r.ok && b.r.attempts === 1 && b.sleeps.length === 0 && b.cleanups === 0, "a fatal failure is NOT retried");
  const c = await run([stall]);
  assert(!c.r.ok && c.r.attempts === 4 && c.calls === 4, "a stall that never clears stops after 4 starts");
  assert(JSON.stringify(c.sleeps) === JSON.stringify(MANAGER_RETRY_BACKOFF_MS) && MANAGER_RETRY_BACKOFF_MS.join() === "5000,15000,30000", "…after 5s, 15s, 30s");
  const d = await run([stall, { ok: false, logTail: 'a manager already serves space "x"' }]);
  assert(!d.r.ok && d.r.attempts === 2 && !d.r.ok && d.r.failure.kind === "fatal", "a fatal failure on a retry stops there");
  const e = await run([{ ok: true }]);
  assert(e.r.ok && e.r.attempts === 1 && e.logs.length === 0, "a first-try start says nothing extra");

  // logSince reads only this attempt's lines
  const log = join(HOME, "m.log");
  writeFileSync(log, "old: could not acquire the manager lease for space \"s\": timeout\n");
  const from = (await import("node:fs")).statSync(log).size;
  writeFileSync(log, "old: could not acquire the manager lease for space \"s\": timeout\nnew line\n");
  assert(logSince(log, from) === "new line", "logSince returns only what this attempt appended");

  // ---- 3. the error text ----
  const msg = explainManagerFailure({ logTail: incident.join("\n"), runtime: "pty", space: "team2027", logPath: "/x/manager.log", attempts: 4 });
  assert(msg.includes("on any of 4 attempts") && msg.includes("broker stalled") && msg.includes("lease timeout") && msg.includes("retried 3×"), "the final manager error names the stall and the retries");
  assert(msg.includes("/x/manager.log"), "…and points at the log");
  assert(!explainManagerFailure({ logTail: "x", runtime: "pty", space: "s", logPath: "/l" }).includes("attempts"), "a single attempt doesn't talk about attempts");

  // ---- 4. the revive list ----
  const path = reviveListPath(SPACE);
  assert(revive.writeReviveList(SPACE, []) === undefined && !existsSync(path), "nobody live → no list on disk");
  const t0 = new Date(Date.now() - 2 * 3_600_000); // the failed restart, 2h before the re-run
  const w = revive.writeReviveList(SPACE, ["queue-ea", "evals"], t0)!;
  assert(existsSync(path) && w.names.join() === "queue-ea,evals" && w.at === t0.toISOString(), "the live list is written with a timestamp");
  // the restart fails here: nothing clears the file
  const left = revive.readReviveList(SPACE)!;
  assert(left.names.join() === "queue-ea,evals", "the list survives a failed restart");
  const t1 = new Date();
  // the re-run finds nobody live (the manager is down) — the pending names still ride along
  const merged = revive.writeReviveList(SPACE, ["fly-hello", "evals"], t1)!;
  assert(merged.names.join() === "queue-ea,evals,fly-hello", "the next restart merges the pending names with its own live ones");
  assert(revive.pendingNames(SPACE, t1.getTime()).join() === "queue-ea,evals,fly-hello", "pendingNames reads a fresh list");

  // consumed by the next run
  const called: string[][] = [];
  const fakeRevive = async (_s: string, names: string[]) => (called.push(names), { revived: names, skipped: [] });
  await revive.revivePending(SPACE, fakeRevive);
  assert(called.length === 1 && called[0].join() === "queue-ea,evals,fly-hello", "ensure()'s pass revives exactly the listed agents");
  assert(!existsSync(path), "…and deletes the list");
  await revive.revivePending(SPACE, fakeRevive);
  assert(called.length === 1, "no list → nothing revived");

  // a listed agent that can't start: still consumed, said loud
  revive.writeReviveList(SPACE, ["queue-ea", "gone"]);
  const errs: string[] = [];
  const realErr = console.error;
  console.error = (...a: unknown[]) => void errs.push(a.join(" "));
  try {
    await revive.revivePending(SPACE, async (_s, names) => ({ revived: names.filter((n) => n !== "gone"), skipped: [{ name: "gone", why: "its folder /x is gone" }] }));
  } finally {
    console.error = realErr;
  }
  assert(errs.some((l) => l.includes("did not start") && l.includes("gone: its folder /x is gone") && l.includes("paw start gone")), "an agent that can't start is named loud, with the fix");
  assert(!existsSync(path), "…and the list is still consumed (no retry storm on every command)");

  // stale list
  revive.writeReviveList(SPACE, ["queue-ea"], new Date(Date.now() - 25 * 3_600_000));
  const said: string[] = [];
  assert(revive.pendingNames(SPACE, Date.now(), (l) => said.push(l)).length === 0, "a list older than 24h is not revived");
  assert(!existsSync(path) && said[0]?.includes("queue-ea") && said[0].includes("older than 24h"), "…it is dropped out loud, naming who it listed");

  // malformed
  writeFileSync(path, "{nope");
  let threw = "";
  try {
    revive.readReviveList(SPACE);
  } catch (err) {
    threw = (err as Error).message;
  }
  assert(threw.includes("not valid JSON"), "a malformed list fails loud");
  writeFileSync(path, JSON.stringify({ space: "other", at: new Date().toISOString(), names: [] }));
  threw = "";
  try {
    revive.readReviveList(SPACE);
  } catch (err) {
    threw = (err as Error).message;
  }
  assert(threw.includes("not a revive list"), "a list for another space fails loud");
  revive.clearReviveList(SPACE);

  // a held lock (a restart mid-bounce) → ensure()'s pass skips and leaves the list
  revive.writeReviveList(SPACE, ["queue-ea"]);
  const during: string[][] = [];
  await revive.withReviveLock(SPACE, async () => {
    await revive.revivePending(SPACE, async (_s, names) => (during.push(names), { revived: names, skipped: [] }));
  }, true);
  assert(during.length === 0 && existsSync(path), "while a restart holds the lock, ensure() leaves the list alone");
  revive.clearReviveList(SPACE);

  // ---- 5. the failed-restart message ----
  const base = { space: "team2027", manager: { pids: [] as number[] }, target: "/h/releases/new", pending: ["queue-ea"], revivePath: "/h/spaces/team2027/restart-revive.json" };
  const describe = (r: string) => `release ${r.split("/").pop()}`;
  const fail = revive.describeFailedRestart("paw: the manager didn't answer…", { ...base, mailbox: { pids: [7], root: "/h/releases/old" } }, {}, describe);
  assert(fail.startsWith("paw: the manager didn't answer…"), "the cause comes first");
  assert(fail.includes("manager: DOWN"), "says the manager is down");
  assert(fail.includes("mailbox: running on release old — NOT the release this restart was moving to (release new)"), "says the mailbox is still on the OLD release");
  assert(fail.includes("1 pending revive (saved in /h/spaces/team2027/restart-revive.json): queue-ea"), "names the pending agents and where they're saved");
  assert(fail.includes("`paw restart --space team2027` will bring back: queue-ea"), "says exactly how to finish");
  const ok = revive.describeFailedRestart("x", { ...base, manager: { pids: [9], root: "/h/releases/new" }, mailbox: { pids: [7], root: "/h/releases/new" }, pending: [] }, { liveSet: { known: true } }, describe);
  assert(ok.includes("manager: running (pid 9, release new)") && ok.includes("mailbox: running on release new (the new release)") && ok.includes("nothing to revive"), "a mailbox on the new release and an empty list read as such");
  // chaos round 2 (s123): a ps that failed is not "none were live", and a manager left as it was touched nobody
  const blind = revive.describeFailedRestart("x", { ...base, manager: { pids: [] }, mailbox: { pids: [7], root: "/h/releases/new" }, pending: [] }, { managerBefore: [9], liveSet: { known: false, why: "deadline-exceeded" } }, describe);
  assert(blind.includes("agents:  unknown — the restart couldn't read who was live (deadline-exceeded)") && !blind.includes("none were live"), "an unread live set reads as unknown, never \"none were live\"");
  const untouched = revive.describeFailedRestart("x", { ...base, manager: { pids: [9], root: "/h/releases/new" }, mailbox: { pids: [7], root: "/h/releases/new" }, pending: [] }, { managerBefore: [9], liveSet: { known: false, why: "mesh down" } }, describe);
  assert(untouched.includes("agents:  untouched — the restart stopped nothing"), "the same manager as before = the agents were never touched");
  const ledger = new revive.RevivalLedger(SPACE, () => undefined);
  ledger.unread("ps refused: timeout");
  assert(!ledger.liveSet().known, "a ledger whose only look failed doesn't know the live set");
  ledger.record([]);
  assert(ledger.liveSet().known, "a look that read rows (even none) knows it");
  assert(revive.mailboxRootFromCommand("/n/node /h/releases/abc/bin/paw.ts mailbox --space s --home /h") === "/h/releases/abc", "a beacon's code root is read from its command line");

  // ---- 6. revive set == despawned set ----
  {
    const rows = [
      { name: "ok", status: "running", mesh: "idle" },
      { name: "offmesh", status: "running", mesh: "offline" }, // presence lost in a broker stall, process up
      { name: "mcp-intern", status: "running", mesh: "offline" },
      { name: "neon", status: "running", mesh: "offline", sandbox: "container" }, // sandboxed, link dropped
      { name: "booting", status: "running", mesh: "absent" },
      { name: "termlost", status: "exited", mesh: "idle" }, // terminal gone, agent heartbeating
      { name: "dead", status: "exited", mesh: "offline" }, // stopped/died before the restart
    ];
    const despawned: string[] = [];
    const ledger = new revive.RevivalLedger(SPACE);
    // the pre-bounce capture saw an OLDER, presence-filtered world (only "ok" looked live)…
    ledger.record([{ name: "ok", status: "running", mesh: "idle" }]);
    // …the despawn's own rows are what count
    const realErr = console.error;
    console.error = () => {};
    try {
      await despawnManagedAgents(
        { ps: async () => ({ ok: true, data: rows }), despawn: async (n: string) => (despawned.push(n), { ok: true }) },
        { onTargets: (t) => void ledger.record(t), exitWaitMs: 0 },
      );
    } finally {
      console.error = realErr;
    }
    const owed = revive.pendingNames(SPACE);
    const runningDespawned = despawned.filter((n) => n !== "dead");
    assert(despawned.length === rows.length, "the despawn takes every listed seat");
    assert([...owed].sort().join() === [...runningDespawned].sort().join(), `the revive list == the despawned running set (got ${owed.join(",")})`);
    for (const n of ["offmesh", "mcp-intern", "neon"]) assert(owed.includes(n), `running-but-off-mesh ${n} is owed a revive`);
    assert(!owed.includes("dead"), "a seat whose process had already exited is NOT revived");
    const down = ledger.leftDown();
    assert(down.length === 1 && down[0].name === "dead" && down[0].why.includes("already exited"), "…it is named, with why");
    const lines = revive.describeRevival(owed, owed.filter((n) => n !== "neon"), [{ name: "neon", why: "the container would not start" }], down);
    assert(lines[0].includes(`brought back ${owed.length - 1}/${owed.length}`) && lines[0].includes("mcp-intern") && lines[0].includes("NOT back: neon"), "the summary names who came back and who didn't");
    assert(lines.some((l) => l.startsWith("left down: dead") && l.includes("paw start dead")), "the summary names who was left down and how to start it");
    assert(revive.revivalFailure(SPACE, owed.length, [{ name: "neon", why: "the container would not start" }]).includes("neon: the container would not start"), "a despawned agent that didn't come back fails loud with its reason");
    // a name seen running in either look stays owed, even if the other look saw it exited
    const l2 = new revive.RevivalLedger(SPACE);
    revive.clearReviveList(SPACE);
    l2.record([{ name: "x", status: "running", mesh: "offline" }]);
    l2.record([{ name: "x", status: "exited", mesh: "offline" }]);
    assert(revive.pendingNames(SPACE).join() === "x" && l2.leftDown().length === 0, "seen running once → owed, not left down");
    assert(revive.revivalPlan([]).revive.length === 0 && revive.describeRevival([], [], []).length === 0, "nobody listed → nothing owed, nothing said");
    revive.clearReviveList(SPACE);
    const rt = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "src", "commands", "runtime.ts"), "utf8");
    assert(!rt.includes("psRowAlive"), "runtime.ts no longer filters the revive set by mesh presence");
    assert(/onDespawnTargets:[\s\S]{0,200}ledger\.record\(rows\)/.test(rt), "paw restart records the despawn's own rows into the revive list");
  }

  console.log("6b. chaos round 2 (s123): the manager's ps refused — the process table names who goes down with it");
  {
    const { seatsUnderIn } = await import("../src/seat-witness.ts");
    const table = [
      "  10     1 /n/node /r/bin/cotald.ts supervise --space beta COTAL_SPACE=beta COTAL_NAME=caller", // a manager that inherited stamps
      "  11    10 claude --channels plugin:cotal COTAL_SPACE=beta COTAL_NAME=s1 COTAL_LIFECYCLE_UID=u1",
      "  12    11 node seat.cjs COTAL_SPACE=beta COTAL_NAME=s1", // s1's MCP server: not a seat of its own
      "  13    10 claude COTAL_SPACE=beta COTAL_NAME=s2",
      "  14    10 claude COTAL_SPACE=beta COTAL_NAME=s2", // a second root of one name: named once
      "  15     1 claude COTAL_SPACE=alpha COTAL_NAME=twin", // another space
      "  16     1 bash -c sleep 9", // unstamped
      // review of PR #171, P0 gap 3: a dev server s7 started in the background outlived `paw stop s7`, reparented to launchd
      "  17     1 node vite --port 5173 COTAL_SPACE=beta COTAL_NAME=s7",
      // another PAW_HOME's manager of a same-named space, and its seat
      "  20     1 /n/node /other/releases/x/bin/cotald.ts supervise --space beta --server nats://127.0.0.1:5222",
      "  21    20 claude COTAL_SPACE=beta COTAL_NAME=s9",
      // a persona `runtime: tmux` seat in the space's tmux session (pane 31 under the tmux server 30)
      "  30     1 tmux new-session -d -s cotal-beta",
      "  31    30 claude COTAL_SPACE=beta COTAL_NAME=s4",
    ].join("\n");
    const owners = { managers: [10], panes: [31] };
    const seats = seatsUnderIn(table, "beta", owners);
    assert(seats.map((x) => x.name).join() === "s1,s2,s4", `the seats under the manager and the space's tmux panes, roots only, each once, never the manager (got ${seats.map((x) => x.name).join(",")})`);
    assert(seats.find((x) => x.name === "s2")?.pids.join() === "13,14" && seats.find((x) => x.name === "s1")?.pids.join() === "11", "…with their root pids (checked again after the stop)");
    assert(!seats.some((x) => x.name === "s7"), "a stamped process reparented to launchd after `paw stop` is no seat (reviving it would START an agent stopped on purpose)");
    assert(!seats.some((x) => x.name === "s9"), "another home's manager's seat of a same-named space is not counted");
    assert(seatsUnderIn(table, "gamma", owners).length === 0, "a space with no stamped process has no seat");
    assert(seatsUnderIn(table, "beta", { managers: [], panes: [] }).length === 0, "no owner trees → no seats (never every stamped root)");
    const { seatOwners } = await import("../src/lifecycle.ts");
    const cmds: Record<number, string> = { 10: "/n/node /home/a/.paw/releases/x/bin/cotald.ts supervise --space beta --server nats://y", 20: "/n/node /other/releases/x/bin/cotald.ts supervise --space beta --server nats://z" };
    const own = seatOwners("beta", [10, 20, 99], { cmdOf: (pid) => cmds[pid], panes: () => [31], home: "/home/a/.paw" });
    assert(own.managers.join() === "10" && own.panes.join() === "31", `seatOwners: only this home's managers (99 exited), plus the tmux panes (got ${JSON.stringify(own)})`);
    let threw = false;
    try {
      seatOwners("beta", [40], { cmdOf: (_pid, env) => (env ? undefined : "/n/node /src/bin/cotald.ts supervise --space beta --server nats://y"), panes: () => [], home: "/home/a/.paw" });
    } catch (e) {
      threw = /can't tell which PAW_HOME/.test((e as Error).message);
    }
    assert(threw, "seatOwners: a manager whose home can't be read fails loud (the restart then stops nothing)");
    const { takeSparedOffList } = revive;
    revive.clearReviveList(SPACE);
    revive.writeReviveList(SPACE, ["s1", "s2", "s4"]);
    const alive = new Set([14]);
    const spared = await takeSparedOffList(SPACE, seats, { alive: (p) => alive.has(p), waitMs: 1_000, sleep: async () => {}, drop: revive.dropFromReviveList });
    assert(spared.length === 1 && spared[0].name === "s2" && spared[0].pids.join() === "14", "a witnessed seat still running after the stop is spared (said with its live pid)");
    assert(revive.pendingNames(SPACE).join() === "s1,s4", "…and taken off the revive list: reviving it would be refused as a second writer and fail the restart");
    revive.clearReviveList(SPACE);
    const lc = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "src", "lifecycle.ts"), "utf8");
    assert(/seatsWhenPsRefused\(pids\)[\s\S]{0,900}targets\.onTargets\(seats\.map/.test(lc), "stopOwnedManager owes the process table's seats a revive when the despawn's ps refused");
    assert(/process table couldn't be read[\s\S]{0,120}nothing was stopped/.test(lc), "…and refuses to signal when it can't read the table either");
    const rt = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "src", "commands", "runtime.ts"), "utf8");
    assert(/seatsWhenPsRefused: \(managerPids\) => \{\s*witnessed = seatsUnder\(space, seatOwners\(space, managerPids\)\)/.test(rt), "paw restart hands restartManager the process-table witness, over the stop's own trees");
    assert(/takeSparedOffList\(space, witnessed\)/.test(rt), "…and takes a seat the stop spared off the revive list");
    assert(/withReviveLock\([\s\S]{0,400}await restartFacts\([\s\S]{0,120}planRestart\(facts\)/.test(rt), "paw restart decides INSIDE the revive lock (a queued restart decides on what the other left)");
  }

  console.log("7. 2026-11-06: a healthy slow boot is not a broken install, and gets its time");
  {
    const boot = [
      "paw manager boot 2026-11-06T09:19:45Z",
      "! manager boot: connector opencode unavailable - opencode harness needs opencode on PATH (not found)",
      "! could not renew the liveness lease: timeout",
    ].join("\n");
    const c = classifyManagerFailure(boot);
    assert(c.kind === "transient", `the opencode-unavailable boot warning no longer reads as fatal (got ${c.kind}: ${c.reason})`);
    assert(classifyManagerFailure("paw manager boot\n! manager boot: connector opencode unavailable - … (not found)").kind === "fatal", "that warning alone is still an unrecognised (fatal) failure");
    assert(classifyManagerFailure("Error: Cannot find module '/x/node_modules/tsx'").kind === "fatal", "a real broken install stays fatal");
    const msg = explainManagerFailure({ space: SPACE, runtime: "pty", logTail: boot, logPath: "/x/manager.log", attempts: 1 });
    assert(!msg.includes("isn't on PATH") && !msg.includes("opencode"), "the explanation doesn't blame PATH for a benign warning");

    const { waitForManager } = await import("../src/lifecycle.ts");
    const clock = () => {
      let t = 0;
      return { now: () => t, sleep: async (ms: number) => void (t += ms) };
    };
    let c1 = clock();
    let calls = 0;
    const late = await waitForManager({ answers: async () => c1.now() >= 26_000 && ++calls > 0, alive: () => true, baseMs: 20_000, capMs: 60_000, ...c1 });
    assert(late, "a live manager that answers at 26s (the incident) is up, not failed");
    c1 = clock();
    const dead = await waitForManager({ answers: async () => false, alive: () => false, baseMs: 20_000, capMs: 60_000, ...c1 });
    assert(!dead && c1.now() >= 20_000 && c1.now() < 20_500, `an exited manager fails at the 20s base (${c1.now()}ms)`);
    c1 = clock();
    const hung = await waitForManager({ answers: async () => false, alive: () => true, baseMs: 20_000, capMs: 60_000, ...c1 });
    assert(!hung && c1.now() >= 60_000 && c1.now() < 60_500, `a live but silent manager fails at the 60s cap (${c1.now()}ms)`);

    const revive = await import("../src/revive.ts");
    const revived: string[] = [];
    const done = await revive.revivePendingElsewhere("global", {
      spaces: () => ["global", "team2027", "down"],
      managerUp: (s) => s !== "down",
      revive: async (s) => void revived.push(s),
    });
    assert(revived.join() === "team2027" && done.join() === "team2027", `the keeper revives other spaces' failed restarts only where a manager runs (${revived.join()})`);
    const loud = await revive.revivePendingElsewhere("global", {
      spaces: () => ["a", "b"],
      managerUp: () => true,
      revive: async (s) => {
        if (s === "a") throw new Error("boom");
        revived.push(s);
      },
    });
    assert(loud.join() === "a,b" && revived.includes("b"), "one space failing doesn't stop the next");
    const hungRevived: string[] = [];
    const hungDone = await revive.revivePendingElsewhere("global", { spaces: () => ["alpha", "team2027"], managerUp: () => true, revive: async (s) => void hungRevived.push(s), skip: new Set(["alpha"]) });
    assert(hungRevived.join() === "team2027" && hungDone.join() === "team2027", `a space the hang watch just found silent is not revived this tick — its list stands (${hungRevived.join()})`);
    const g = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "src", "global.ts"), "utf8");
    assert(/const othersAfter[\s\S]{0,500}revivePendingElsewhere\(space, \{ skip \}\)/.test(g), "the keeper tick runs it for the other spaces, skipping the ones the hang watch found silent");
  }

  // ---- restart waits out a mesh blip (chaos B5: an 8s broker restart right after the stop left no manager) ----
  {
    const { restartThroughMeshBlip, MeshUnreachableError } = await import("../src/lifecycle.ts");
    const nats = await import("@nats-io/transport-node");
    let calls = 0;
    const back = await restartThroughMeshBlip("beta", "nats://x", "mid-restart", async () => {
      if (++calls < 3) throw new nats.errors.TimeoutError();
      return "up";
    }, 5_000);
    assert(back === "up" && calls === 3, `a raw nats timeout during the restart is waited out, then the step runs (${calls} tries)`);
    let loudCalls = 0;
    const loud = await restartThroughMeshBlip("beta", "nats://x", "mid-restart", async () => {
      loudCalls++;
      throw new Error("paw: space beta's issued-authority store predates bounded retention");
    }, 5_000).catch((e: Error) => e);
    assert(loud instanceof Error && loudCalls === 1 && /predates/.test(loud.message), "a refusal is never retried");
    const t0 = Date.now();
    const gone = await restartThroughMeshBlip("beta", "nats://x", "with the old manager already stopped", async () => {
      throw new nats.errors.TimeoutError();
    }, 1_500).catch((e: Error) => e);
    assert(
      gone instanceof MeshUnreachableError && Date.now() - t0 < 4_000 && /space beta \(nats:\/\/x\) did not come back within 2s with the old manager already stopped \(no answer\)/.test(gone.message),
      `a mesh that stays down ends in a MeshUnreachableError naming the space, the step and a reason word (${(gone as Error).message})`,
    );
    const rm = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "src", "lifecycle.ts"), "utf8");
    assert(/throughBlip\("with the old manager already stopped", async \(\) => \{\s*await ensureHub\(space\);\s*await ensureManagerUp\(space, server\);/.test(rm), "restartManager brings the new manager up through the blip wait");
  }
} finally {
  rmSync(HOME, { recursive: true, force: true });
}

if (failures) {
  console.error(`check:restart — ${failures} failure(s)`);
  process.exit(1);
}
console.log("check:restart — all ok");
