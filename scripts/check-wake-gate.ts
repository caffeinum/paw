/**
 * The wake gate's judgement of a seat that isn't on the mesh (src/addressing.ts ensureAgentSpawned) and
 * the spawn lock's timeouts (src/lock.ts). Three 2026-10-14 failures, each pinned here:
 *
 *  1. "still booting" was read as a failed boot — the readiness timeout threw on a seat whose process
 *     was running, so the next wake restarted it and the sleep host retried into it;
 *  2. a waiter on spawn.<name>.lock gave up after 30s while a legitimate holder may hold it ~4 min
 *     ("timed out acquiring lock spawn.evals.lock", sleep.log), and a live holder's lock aged out at 60s;
 *  3. the keeper restarted `global` every ~3 min (562× in launchd-global.log) on a stale-PRESENCE
 *     judgement: its process ran, and 14–28 other agents went offline in the same minute.
 *
 * Hermetic: a fake manager, an isolated PAW_HOME and HOME (so ~/.claude.json and transcripts are temp).
 * Run: pnpm check:wake-gate
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "paw-wakegate-home-"));
process.env.HOME = home;
process.env.PAW_HOME = join(home, ".paw");
process.env.PAW_ALLOW_ANY_CWD = "1";
delete process.env.PAW_ROOT;

const {
  ensureAgentSpawned,
  ensurePersonaFile,
  personaFilePath,
  presencePlaneSuspect,
  seatBooting,
  ownPresenceRow,
  BUSY_GUARD_MS,
  SPAWN_LOCK_HOLD_MS,
  SPAWN_LOCK_OPTS,
  STARTING_GRACE_MS,
  SESSION_RELEASE_MS,
  stuckWarning,
  SPAWN_ACCEPT_MS,
  SPAWN_READY_MS,
  RETIREMENT_RETRY_MS,
  retirementRefusal,
  cliRestartConsent,
  quietFor,
  restartQuestion,
  restartRefusal,
  unreachableHint,
  SeatAliveError,
  FIRST_SPAWN_READY_MS,
} = await import("../src/addressing.ts");
const { readResumeId } = await import("../src/session.ts");
const { withFileLockAsync } = await import("../src/lock.ts");
const { readyId, NotJoinedError, notJoinedMessage, STARTING_JOIN_MS } = await import("../src/dm.ts");
type RosterEp = Parameters<typeof readyId>[0];
/** A sender's roster that reads `peers()` on every poll — what readyId watches for the seat's presence. */
const roster = (peers: () => Array<{ card: { id: string; name: string }; status: string }>): RosterEp => ({ getRoster: peers }) as unknown as RosterEp;
const livePeer = (name: string, id: string) => ({ card: { id, name }, status: "idle" });
const quick = { startingMs: 600, stuckMs: 300 };

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}

type Row = { name: string; status?: string; mesh?: string; id?: string; presenceIdentityVerified?: boolean };
type Ctl = Parameters<typeof ensureAgentSpawned>[0];
/** A manager whose ps answers `rows()` (re-read every call), recording despawn/spawn. */
function fakeCtl(rows: () => Row[], calls: string[]): Ctl {
  return {
    ps: async () => ({ ok: true, data: rows() }),
    despawn: async (n: string) => {
      calls.push(`despawn ${n}`);
      return { ok: true };
    },
    spawn: async (a: { name: string }) => {
      calls.push(`spawn ${a.name}`);
      return { ok: true, data: { name: a.name, owner: "local", actor: "ACTORNEW" } };
    },
  } as unknown as Ctl;
}
const healthy = async () => ({ kind: "ok" as const });
const fast = { graceMs: 300, readyMs: 600 };

/** Give `name` a persona and a transcript last written `ageMs` ago (a `--resume` boot writes one). */
function transcriptAged(space: string, name: string, folder: string, ageMs: number | undefined): void {
  ensurePersonaFile(space, name);
  const pin = readResumeId(personaFilePath(space, name));
  if (!pin) throw new Error("persona has no resume pin");
  if (ageMs === undefined) return;
  const dir = join(home, ".claude", "projects", folder.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${pin}.jsonl`);
  writeFileSync(file, '{"type":"mode"}\n');
  const t = (Date.now() - ageMs) / 1000;
  utimesSync(file, t, t);
}

const folder = mkdtempSync(join(tmpdir(), "paw-wakegate-folder-"));

try {
  // --- pure judgements -----------------------------------------------------------------------------
  const now = 5_000_000_000;
  assert(seatBooting({ name: "a", status: "running", mesh: "absent" }, now - 20_000, now), "seatBooting: running + transcript 20s old → booting");
  assert(!seatBooting({ name: "a", status: "running", mesh: "absent" }, now - BUSY_GUARD_MS - 1, now), "seatBooting: nothing written for longer than the busy window → stuck (the 13-hour boot still restarts)");
  assert(!seatBooting({ name: "a", status: "running", mesh: "absent" }, undefined, now), "seatBooting: no transcript → no evidence → not booting");
  assert(!seatBooting({ name: "a", status: "exited", mesh: "absent" }, now - 1000, now), "seatBooting: an exited process is not booting");
  assert(!seatBooting(undefined, now - 1000, now), "seatBooting: no row → not booting");

  const fleet = (offline: number, idle: number): Row[] => [
    { name: "global", status: "running", mesh: "offline" },
    ...Array.from({ length: offline }, (_, i) => ({ name: `off${i}`, status: "running", mesh: "offline" })),
    ...Array.from({ length: idle }, (_, i) => ({ name: `idle${i}`, status: "running", mesh: "idle" })),
  ];
  assert(presencePlaneSuspect(fleet(20, 6), "global"), "plane: 20/26 other running seats offline → the presence plane, not global");
  assert(!presencePlaneSuspect(fleet(1, 20), "global"), "plane: global alone offline among a live fleet → a real zombie judgement");
  assert(!presencePlaneSuspect(fleet(1, 0), "global"), "plane: one other seat is too few to judge");
  assert(!presencePlaneSuspect([...fleet(0, 2), { name: "x", status: "exited", mesh: "offline" }, { name: "y", status: "exited", mesh: "offline" }], "global"), "plane: exited seats don't count — they're dead, not lagging");

  // --- fix 1a: a seat sitting at `starting…` that is still booting is left alone ----------------------
  {
    const calls: string[] = [];
    transcriptAged("g1", "evals", folder, 20_000);
    const r = await ensureAgentSpawned(fakeCtl(() => [{ name: "evals", status: "running", mesh: "absent", id: "ACTOROLD" }], calls), {
      space: "g1",
      name: "evals",
      cwd: folder,
      probePresence: healthy,
      timing: fast,
    });
    assert(r.starting === true && !r.spawned && r.id === "local.ACTOROLD", `absent + booting: returns starting with its address (${JSON.stringify(r)})`);
    assert(calls.length === 0, `absent + booting: nothing despawned or spawned (${calls.join() || "no calls"})`);
  }
  // --- a seat booting after a stop reads its STOPPED incarnation's offline (cotal ps's name fallback) ----------------
  // chaos 123 round 6r, B4's slow wake: `paw start` had launched s3 (transcript 93s old), the dm's gate read the old
  // record's `offline`, said "busy, not a zombie", waited 8s and said NOT sent; s3 joined 22s later.
  {
    const off = { name: "a", status: "running", mesh: "offline", id: "X" };
    assert(ownPresenceRow({ ...off, presenceIdentityVerified: false }).mesh === "absent", "ownPresenceRow: an offline that is another incarnation's record → absent (the seat has none of its own)");
    assert(ownPresenceRow({ ...off, presenceIdentityVerified: true }).mesh === "offline", "ownPresenceRow: the seat's OWN offline stays offline");
    assert(ownPresenceRow(off).mesh === "offline", "ownPresenceRow: a row without the field (older cotal) reads as it is");
    assert(ownPresenceRow({ ...off, mesh: "idle", presenceIdentityVerified: false }).mesh === "idle", "ownPresenceRow: only `offline` is rewritten");

    const calls: string[] = [];
    transcriptAged("g1b", "s3", folder, 93_000);
    const r = await ensureAgentSpawned(fakeCtl(() => [{ name: "s3", status: "running", mesh: "offline", id: "ACTORNEW", presenceIdentityVerified: false }], calls), {
      space: "g1b",
      name: "s3",
      cwd: folder,
      probePresence: healthy,
      timing: fast,
    });
    assert(r.starting === true && !r.spawned && r.id === "local.ACTORNEW" && !r.busy, `booting under an old incarnation's offline: starting, with the NEW seat's address — never "busy" (${JSON.stringify(r)})`);
    assert(calls.length === 0, `booting under an old incarnation's offline: nothing despawned or spawned (${calls.join() || "no calls"})`);

    const own: string[] = [];
    transcriptAged("g1c", "s3", folder, 93_000);
    const b = await ensureAgentSpawned(fakeCtl(() => [{ name: "s3", status: "running", mesh: "offline", id: "ACTOROLD", presenceIdentityVerified: true }], own), {
      space: "g1c",
      name: "s3",
      cwd: folder,
      probePresence: healthy,
      timing: fast,
    });
    assert(b.busy === true && !b.starting && own.length === 0, `its OWN offline + a recent transcript: still busy, not restarted (${JSON.stringify(b)})`);
  }
  // --- a manager still reconciling its accepted goals at boot refuses the spawn "retry shortly": retried, not final ----
  // (chaos 4242 round 3b: `paw restart --full` revived 0/14 and three --wait-for 120 dms failed at once on that refusal)
  {
    const calls: string[] = [];
    let refusals = 2;
    transcriptAged("g0", "evals", folder, undefined);
    const ctl = {
      ps: async () => ({ ok: true, data: calls.includes("spawn evals ok") ? [{ name: "evals", status: "running", mesh: "idle" }] : [] }),
      despawn: async () => ({ ok: true }),
      spawn: async (a: { name: string }) => {
        if (refusals-- > 0) {
          calls.push(`spawn ${a.name} refused`);
          return { ok: false, error: "the manager is still reconciling accepted goals at boot; retry shortly (SPEC 13.6)" };
        }
        calls.push(`spawn ${a.name} ok`);
        return { ok: true, data: { name: a.name, owner: "local", actor: "ACTORNEW" } };
      },
    } as unknown as Ctl;
    const r = await ensureAgentSpawned(ctl, { space: "g0", name: "evals", cwd: folder, probePresence: healthy, timing: fast });
    assert(r.spawned && calls.join() === "spawn evals refused,spawn evals refused,spawn evals ok", `boot reconcile: the refused spawn is retried until the manager takes it (${calls.join()})`);
    const { isBootReconcileRefusal } = await import("../src/addressing.ts");
    assert(!isBootReconcileRefusal("unknown connector \"x\"") && !isBootReconcileRefusal(undefined), "boot reconcile: no other refusal is retried as one");
  }
  // ...and one that wrote nothing is still restarted (the bound on a stuck boot stays).
  {
    const calls: string[] = [];
    transcriptAged("g2", "evals", folder, undefined);
    const r = await ensureAgentSpawned(fakeCtl(() => (calls.includes("spawn evals") ? [{ name: "evals", status: "running", mesh: "idle" }] : [{ name: "evals", status: "running", mesh: "absent" }]), calls), {
      space: "g2",
      name: "evals",
      cwd: folder,
      probePresence: healthy,
      timing: fast,
      restartLive: "allow",
    });
    assert(calls.join() === "despawn evals,spawn evals" && r.spawned && !r.starting, `absent + no progress: restarted as before (${calls.join()})`);
  }

  // --- fix 1b: the readiness timeout on a running process is "starting", not a throw -----------------
  {
    const calls: string[] = [];
    transcriptAged("g3", "fresh", folder, undefined);
    let spawned = false;
    const ctl = fakeCtl(() => (spawned ? [{ name: "fresh", status: "running", mesh: "absent" }] : []), calls);
    const spawn = (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn;
    (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
      spawned = true;
      return spawn(a);
    };
    const t = Date.now();
    const r = await ensureAgentSpawned(ctl, { space: "g3", name: "fresh", cwd: folder, probePresence: healthy, timing: fast });
    assert(r.spawned && r.starting === true && r.id === "local.ACTORNEW", `ready timeout + process running → starting, with the allocated principal (${JSON.stringify(r)})`);
    assert(Date.now() - t < 5000, "ready timeout: returns after the readiness wait, no extra blocking");

    // chaos B4 1-exit0-lost: the allocated principal is no address. On an open mesh the seat creates its
    // DM durable on connect, starting at the stream's frontier, so a DM published before it joined was
    // acked and never delivered. readyId sends only to a seat seen live, else NOT sent.
    assert(STARTING_JOIN_MS === FIRST_SPAWN_READY_MS - SPAWN_READY_MS, "starting: a sender waits out the rest of a fresh session's boot window");
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    let never: unknown;
    const t0 = Date.now();
    await readyId(roster(() => []), "fresh", r, quick)
      .then(
        (id) => (never = id),
        (e: unknown) => (never = e),
      )
      .finally(() => (console.error = orig));
    assert(
      never instanceof NotJoinedError && never.agent === "fresh" && /"fresh" is still starting and did not join the mesh within 1s more — the DM was NOT sent/.test(never.message),
      `starting + never joins → NOT sent, nothing published to ${r.id} (${String((never as Error)?.message ?? never)})`,
    );
    assert(Date.now() - t0 >= quick.startingMs, "starting: it waited the join window before saying no");
    assert(errs.some((l) => l.includes('"fresh" is still starting — waiting up to')), `starting: says it is waiting for the seat to join (${errs.join(" | ")})`);
    assert(
      never instanceof NotJoinedError && notJoinedMessage(never, "g3", "it's done").endsWith(`paw: retry once it's live: paw dm fresh#g3 'it'\\''s done'`),
      "starting: the refusal ends with the exact retry command, text shell-quoted",
    );
    const joinsAt = Date.now() + 250;
    console.error = () => {};
    const joined = await readyId(roster(() => (Date.now() >= joinsAt ? [livePeer("fresh", "local.ACTORLIVE")] : [{ card: { id: "local.ACTOROLD", name: "fresh" }, status: "offline" }])), "fresh", r, quick).finally(
      () => (console.error = orig),
    );
    assert(joined === "local.ACTORLIVE", `starting + joins inside the window → sent to the LIVE presence id, never the allocated one (${joined})`);
  }
  {
    const calls: string[] = [];
    let err = "";
    await ensureAgentSpawned(fakeCtl(() => [], calls), { space: "g4", name: "gone", cwd: folder, probePresence: healthy, timing: fast }).catch((e: Error) => (err = e.message));
    assert(err.includes("never reached the mesh") && err.includes("its process is gone (ps row: missing)"), `ready timeout + row gone → throws loud (${err.split("\n")[0]})`);
  }
  {
    let err = "";
    let spawned = false;
    const ctl = fakeCtl(() => (spawned ? [{ name: "dead", status: "exited", mesh: "absent" }] : []), []);
    const spawn = (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn;
    (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
      spawned = true;
      return spawn(a);
    };
    await ensureAgentSpawned(ctl, { space: "g5", name: "dead", cwd: folder, probePresence: healthy, timing: fast }).catch((e: Error) => (err = e.message));
    assert(err.includes("its process is gone (ps row: status=exited)"), "ready timeout + process exited → throws loud");
  }

  // --- #96: the readiness verdict asks the OS, not only the manager's ps ---------------------------
  {
    // The canary case: the manager launched pid 4242, then dropped the seat and retired its uid. ps has
    // no row; the pid runs and is on the mesh. Not "gone", not a connector refusal — and said at once.
    const calls: string[] = [];
    transcriptAged("g96a", "canary", folder, undefined);
    const ctl = fakeCtl(() => [], calls);
    (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
      calls.push(`spawn ${a.name}`);
      return { ok: true, data: { name: a.name, owner: "local", actor: "ACTOR96", uid: "uid96" } };
    };
    const asked: string[] = [];
    let err: Error | undefined;
    const t = Date.now();
    await ensureAgentSpawned(ctl, {
      space: "g96a",
      name: "canary",
      cwd: folder,
      probePresence: healthy,
      timing: { ...fast, readyMs: 60_000, firstSpawnMs: 180_000 },
      witness: {
        pids: (uid) => (asked.push(`pids ${uid}`), [4242]),
        alive: () => true,
        retired: (uid) => `static retirement canary: retired 1 issuance(s) bound to uid ${uid}`,
        onMesh: async (id) => (asked.push(`onMesh ${id}`), true),
      },
    }).catch((e: Error) => (err = e));
    const m = err?.message ?? "";
    console.log(`    → ${m.split("\n")[0]}`);
    assert(err instanceof SeatAliveError && (err as InstanceType<typeof SeatAliveError>).pids.join() === "4242", "#96 disowned: throws SeatAliveError carrying the live pid");
    assert(m.includes("launched as pid 4242") && m.includes("alive") && m.includes("it is on the mesh") && m.includes("no longer lists it"), "#96 disowned: says launched, alive, on the mesh, unlisted");
    assert(m.includes("bound to uid uid96") && m.includes(`paw restart canary#g96a`), "#96 disowned: quotes the manager's retirement line and names the fix");
    assert(!m.includes("process is gone") && !m.includes("connector") && !m.includes("paw release"), "#96 disowned: no false 'gone', no connector/old-manager blame");
    assert(asked.includes("pids uid96") && asked.includes("onMesh local.ACTOR96"), `#96 disowned: the OS is asked for THIS launch's uid, the roster for its principal (${asked.join(", ")})`);
    assert(Date.now() - t < 15_000, `#96 disowned: the verdict comes from the evidence, not after the 60s budget (${Date.now() - t}ms)`);
  }
  {
    // A slow first boot: listed, alive, joins after the 60s-equivalent → waited for, said out loud, ready.
    const calls: string[] = [];
    transcriptAged("g96b", "slow", folder, undefined);
    let joinAt = Infinity;
    const ctl = fakeCtl(() => (calls.includes("spawn slow") ? [{ name: "slow", status: "running", mesh: Date.now() >= joinAt ? "idle" : "absent" }] : []), calls);
    const spawn = (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn;
    (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
      joinAt = Date.now() + 1500;
      return spawn(a);
    };
    const said: string[] = [];
    const r = await ensureAgentSpawned(ctl, {
      space: "g96b",
      name: "slow",
      cwd: folder,
      probePresence: healthy,
      timing: { ...fast, readyMs: 600, firstSpawnMs: 5000 },
      say: (l) => said.push(l),
      witness: { pids: () => [5151], alive: () => true, retired: () => undefined, onMesh: async () => false },
    });
    console.log(`    → ${said.join(" | ")}`);
    assert(r.spawned && !r.starting, `#96 slow joiner: live once it joins, not 'starting' (${JSON.stringify(r)})`);
    assert(said.some((l) => l.includes("launched as pid 5151, alive, not on the mesh yet after") && l.includes("waiting up to 5s")), "#96 slow joiner: says launched as pid N, alive, not on the mesh yet");
  }
  {
    // Not first: a resumed session keeps the plain budget even with its pid alive → 'starting' at readyMs.
    const calls: string[] = [];
    transcriptAged("g96c", "resumed", folder, 3_600_000);
    const ctl = fakeCtl(() => (calls.includes("spawn resumed") ? [{ name: "resumed", status: "running", mesh: "absent" }] : []), calls);
    const said: string[] = [];
    const t = Date.now();
    const r = await ensureAgentSpawned(ctl, {
      space: "g96c",
      name: "resumed",
      cwd: folder,
      probePresence: healthy,
      restartLive: "allow",
      timing: { ...fast, readyMs: 600, firstSpawnMs: 30_000 },
      say: (l) => said.push(l),
      witness: { pids: () => [6161], alive: () => true, retired: () => undefined, onMesh: async () => false },
    });
    assert(r.starting === true && Date.now() - t < 5000, `#96 resumed session: plain budget, then starting (${JSON.stringify(r)})`);
    assert(said.some((l) => l.includes("launched as pid 6161, alive, not on the mesh yet")), `#96 resumed session: the starting line names the live pid (${said.join(" | ")})`);
  }
  {
    // Truly dead: it ran, exited, and the manager reaped + retired it → still a loud failure, with the
    // honest reason (it ran and exited), never a "never launched" connector story.
    let n = 0;
    const ctl = fakeCtl(() => [], []);
    (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => ({ ok: true, data: { name: a.name, owner: "local", actor: "ACTORDEAD", uid: "uiddead" } });
    let err = "";
    const tDead = Date.now();
    await ensureAgentSpawned(ctl, {
      space: "g96d",
      name: "dead96",
      cwd: folder,
      probePresence: healthy,
      timing: { ...fast, readyMs: 600, firstSpawnMs: 30_000 },
      witness: { pids: () => (n++ < 1 ? [7171] : []), alive: () => true, retired: () => undefined, onMesh: async () => false },
    }).catch((e: Error) => (err = e.message));
    console.log(`    → ${err.split("\n")[0]}`);
    assert(err.includes("its process is gone (ps row: missing; it ran as pid 7171 and exited)"), "#96 dead pid: gone, naming the pid that ran");
    assert(Date.now() - tDead < 12_000, `#96 dead pid: the extension ends when the pid dies, not at the 30s budget (${Date.now() - tDead}ms)`);
    assert(!err.includes("connector may have refused"), "#96 dead pid: no connector-refusal claim once a process was seen");
  }
  {
    // Never seen at all: the connector-refusal hypothesis is still offered, marked as a possibility.
    let err = "";
    await ensureAgentSpawned(fakeCtl(() => [], []), {
      space: "g96e",
      name: "ghost",
      cwd: folder,
      probePresence: healthy,
      timing: fast,
      witness: { pids: () => [], alive: () => false, retired: () => undefined, onMesh: async () => false },
    }).catch((e: Error) => (err = e.message));
    assert(err.includes("process is gone (ps row: missing)") && err.includes("no process carrying this launch was ever seen"), "#96 never launched: says no process was ever seen");
  }
  // --- the rolled-back spawn: accepted, then its OWN uid retired, never reaped as a seat --------------
  // team2027 2026-12-03 22:44 (`paw restart --full`): agent-browser, beads-d9yzp, devops, qa, release-manager, ux were
  // accepted, launched, and ~23s later manager.log said only "static retirement <n>: retired 1 issuance(s) bound to uid
  // <the uid it had accepted>" — no "seat reaped" for it (cotal's orphaned-spawn rollback after the activation CAS timed
  // out). No retirement refusal came first, so the vercel re-drive (raced) never applied: paw failed the agent.
  const rolledBack = (space: string, name: string, o: { pids: (n: number) => number[]; reaped?: (uid: string) => string | undefined; retiredUntil: number }) => {
    const calls: string[] = [];
    const said: string[] = [];
    let n = 0;
    let live = false;
    transcriptAged(space, name, folder, undefined);
    const ctl = fakeCtl(() => (live ? [{ name, status: "running", mesh: "idle" }] : []), calls);
    (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
      calls.push(`spawn ${a.name}`);
      n++;
      if (n > o.retiredUntil) live = true;
      return { ok: true, data: { name: a.name, owner: "local", actor: `ACTOR${n}`, uid: `uid${n}` } };
    };
    let polls = 0;
    const witness = {
      pids: () => o.pids(polls++),
      alive: () => true,
      retired: (uid: string) => (Number(uid.slice(3)) <= o.retiredUntil ? `static retirement ${name}: retired 1 issuance(s) bound to uid ${uid}` : undefined),
      reaped: o.reaped ?? (() => undefined),
      onMesh: async () => false,
    };
    return ensureAgentSpawned(ctl, { space, name, cwd: folder, probePresence: healthy, timing: { ...fast, readyMs: 3000, firstSpawnMs: 3000 }, witness, say: (l) => said.push(l), progress: () => {} }).then(
      (r) => ({ r, err: undefined as Error | undefined, calls, said }),
      (e: Error) => ({ r: undefined, err: e, calls, said }),
    );
  };
  {
    // It launched (pid seen), the manager retired its uid and the pid is gone, no reap line → one more spawn, said.
    const { r, err, calls, said } = await rolledBack("g18", "ux", { pids: (p) => (p < 1 ? [8778] : []), retiredUntil: 1 });
    console.log(`    → ${said.join(" | ") || err?.message.split("\n")[0]}`);
    assert(!!r?.spawned && calls.filter((c) => c === "spawn ux").length === 2, `rolled back: no refusal first, a pid seen, still re-driven once (${calls.join()} · ${err?.message.split("\n")[0] ?? ""})`);
    assert(said.some((l) => l.includes("uid uid1") && l.includes("without ever running it as a seat") && l.includes("bound to uid uid1")), `rolled back: says so, quoting the manager's line (${said.join(" | ")})`);
  }
  {
    // Twice in a row → bounded: the second is loud, naming the retirement and that the seat never ran.
    const { err, calls } = await rolledBack("g19", "qa", { pids: () => [], retiredUntil: 2 });
    const m = err?.message ?? "";
    assert(calls.filter((c) => c === "spawn qa").length === 2 && m.includes("the manager retired it") && m.includes("never ran the seat") && m.includes("uid uid2"), `rolled back twice: one re-drive, then loud (${calls.join()} · ${m.split(" — ").slice(0, 3).join(" — ")})`);
  }
  {
    // A seat that RAN (the manager reaped it, then retired it) is a real launch failure: no re-drive.
    const { err, calls } = await rolledBack("g20", "devops", { pids: (p) => (p < 1 ? [9191] : []), reaped: (uid) => `seat reaped: devops (UX, uid ${uid}, pid 9191) - its own process exited; exit code 1`, retiredUntil: 1 });
    assert(calls.filter((c) => c === "spawn devops").length === 1 && !!err && !err.message.includes("never ran the seat"), `reaped then retired: not re-driven, the exit is the verdict (${calls.join()} · ${err?.message.split(" — ")[0]})`);
  }
  {
    // Retired but its pid still runs (#96): never re-driven over a live process — SeatAliveError.
    const { err, calls } = await rolledBack("g21", "agent-browser", { pids: () => [4711], retiredUntil: 1 });
    assert(err instanceof SeatAliveError && calls.filter((c) => c === "spawn agent-browser").length === 1, `rolled back, pid alive: SeatAliveError, no second spawn (${calls.join()})`);
  }
  {
    const { seatPidsIn } = await import("../src/seat-witness.ts");
    const ps = [
      "  100     1 /bin/zsh",
      "49934 95273 /Users/a/.local/bin/claude --x server:cotal COTAL_NAME=canary COTAL_SPACE=team2027 COTAL_LIFECYCLE_UID=plw",
      "49991 49934 node mcp.js COTAL_NAME=canary COTAL_SPACE=team2027 COTAL_LIFECYCLE_UID=plw",
      " 8071 27863 rg COTAL_NAME=canary  COTAL_SPACE=team2027",
      "  300   200 claude COTAL_NAME=canary COTAL_SPACE=team2027 COTAL_LIFECYCLE_UID=older",
      "  400   200 claude COTAL_NAME=canary COTAL_SPACE=paw COTAL_LIFECYCLE_UID=plw",
    ].join("\n");
    assert(seatPidsIn(ps, { space: "team2027", name: "canary", uid: "plw" }).join() === "49934", "seatPidsIn: this launch's root pid only (not its children, an older uid, another space)");
    assert(seatPidsIn(ps, { space: "team2027", name: "canary-env", uid: "plw" }).length === 0, "seatPidsIn: name is exact");
    const { seatRetirement } = await import("../src/manager-log.ts");
    const log = join(home, "manager.log");
    writeFileSync(log, "2026-11-05T03:00:00.000Z static retirement canary: retired 1 issuance(s) bound to uid plw\n");
    const from = 0;
    writeFileSync(log, "2026-11-05T03:00:00.000Z static retirement canary: retired 1 issuance(s) bound to uid old\n2026-11-05T03:40:51.333Z static retirement canary: retired 1 issuance(s) bound to uid plw\n");
    assert(!!seatRetirement(log, "canary", "plw", from)?.endsWith("bound to uid plw") && !seatRetirement(log, "canary", "nope", from), "seatRetirement: finds THIS uid's retirement line only");
    assert(!seatRetirement(log, "canary-env", "plw", from), "seatRetirement: name is exact");
    // 2026-11-24 vercel: a spawn accepted right behind a retirement refusal, retired before it launched.
    writeFileSync(log, "2026-11-24T23:36:59.098Z static retirement vercel: no credential-ledger row was ever released under uid 5liql4woj1okjnjh65125x6pmvvmrn7; the barrier's eviction set is empty (SPEC 13.1)\n");
    assert(!!seatRetirement(log, "vercel", "5liql4woj1okjnjh65125x6pmvvmrn7", 0)?.includes("no credential-ledger row"), "seatRetirement: a never-launched incarnation's retirement line counts too");
    assert(!seatRetirement(log, "vercel", "5liql4woj1okjnjh65125x6pmvvmrn", 0), "seatRetirement: a uid prefix is not this uid");
    const { seatReaped } = await import("../src/manager-log.ts");
    writeFileSync(
      log,
      "2026-12-03T22:39:31.709Z seat reaped: ux (UBUSFUZ, uid ojnzf05o, pid 31598) - this manager stopped it at local.UC23's request; exit detail unavailable from runtime \"pty\"\n" +
        "2026-12-03T22:44:18.223Z static retirement ux: retired 1 issuance(s) bound to uid ehx7yngera\n",
    );
    assert(!!seatReaped(log, "ux", "ojnzf05o", 0) && !seatReaped(log, "ux", "ehx7yngera", 0), "seatReaped: the predecessor ran as a seat, the rolled-back uid never did");
    assert(!seatReaped(log, "ux", "ojnzf05", 0) && !seatReaped(log, "u", "ojnzf05o", 0), "seatReaped: uid and name are exact");

  }

  // --- fix 3: the global loop — running + offline + idle transcript, with the fleet offline too ------
  {
    const calls: string[] = [];
    transcriptAged("g6", "global", folder, 184_000); // just past the busy guard, as in launchd-global.log
    const r = await ensureAgentSpawned(fakeCtl(() => fleet(20, 6), calls), { space: "g6", name: "global", cwd: folder, probePresence: healthy, timing: fast });
    assert(!r.spawned && calls.length === 0, `global loop: fleet-wide offline → NOT restarted (${calls.join() || "no calls"})`);
  }
  {
    const calls: string[] = [];
    transcriptAged("g7", "global", folder, 184_000);
    let n = 0;
    const rows = () => (n++ < 1 ? fleet(0, 6) : [{ name: "global", status: "running", mesh: "idle" }, ...fleet(0, 6).slice(1)]);
    const r = await ensureAgentSpawned(fakeCtl(rows, calls), { space: "g7", name: "global", cwd: folder, probePresence: healthy, timing: fast, restartLive: "allow" });
    assert(calls.join() === "despawn global,spawn global" && r.spawned, `lone offline seat in a live fleet: still restarted (${calls.join()})`);
  }

  // --- fix 4: a LONE seat that never registers is restarted on a backoff, then left for a human -----
  {
    const R = await import("../src/restart-history.ts");
    const { RESTART_CAP, RESTART_BACKOFF_MS, RESTART_WINDOW_MS, restartVerdict } = R;
    const t0 = 7_000_000_000;
    assert(restartVerdict(undefined, t0).kind === "go", "verdict: no history → restart");
    assert(restartVerdict({ restarts: [t0] }, t0 + RESTART_BACKOFF_MS - 1).kind === "wait", "verdict: 1 restart → wait the base backoff");
    assert(restartVerdict({ restarts: [t0] }, t0 + RESTART_BACKOFF_MS).kind === "go", "verdict: 1 restart, backoff elapsed → restart");
    assert(restartVerdict({ restarts: [t0, t0 + 1] }, t0 + 1 + RESTART_BACKOFF_MS).kind === "wait", "verdict: 2 restarts → the backoff doubles");
    assert(restartVerdict({ restarts: [t0, t0 + 1] }, t0 + 1 + 2 * RESTART_BACKOFF_MS).kind === "go", "verdict: 2 restarts, doubled backoff elapsed → restart");
    const capped = Array.from({ length: RESTART_CAP }, (_, i) => t0 + i);
    assert(restartVerdict({ restarts: capped }, t0 + RESTART_CAP - 1 + RESTART_BACKOFF_MS * 2 ** (RESTART_CAP - 1) - 1).kind === "wait", "verdict: the last allowed restart still gets its backoff");
    assert(restartVerdict({ restarts: capped }, t0 + RESTART_WINDOW_MS - 1).kind === "stuck", `verdict: ${RESTART_CAP} restarts in the window, backoff over → stuck`);
    assert(RESTART_WINDOW_MS > RESTART_BACKOFF_MS * (2 ** RESTART_CAP - 1), "verdict: the window outlasts the whole schedule (else the cap is never reached)");
    assert(restartVerdict({ restarts: capped }, t0 + RESTART_CAP + RESTART_WINDOW_MS).kind === "go", "verdict: restarts older than the window are forgotten");
    assert(restartVerdict({ restarts: [t0], stuck: t0 }, t0 + 10 * RESTART_WINDOW_MS).kind === "stuck", "verdict: stuck is sticky until live / a human restart");

    // The scenario: `lone` runs but never registers (offline), the rest of the fleet is live, its
    // transcript is quiet. Wake after wake; time is moved by ageing the history file.
    const space = "g8";
    const name = "lone";
    transcriptAged(space, name, folder, 400_000);
    let isLive = false;
    const rows = (): Row[] => [{ name, status: "running", mesh: isLive ? "idle" : "offline", id: "local.ACTORLONE" }, ...fleet(0, 6).slice(1)];
    const wake = async (calls: string[]) => {
      let err = "";
      const r = await ensureAgentSpawned(fakeCtl(rows, calls), { space, name, cwd: folder, probePresence: healthy, timing: fast, restartLive: "allow" }).catch((e: Error) => {
        err = e.message;
        return undefined;
      });
      return { r, err };
    };
    const age = (ms: number) => {
      const h = R.readRestartHistory(space, name);
      if (!h) throw new Error("no restart history to age");
      writeFileSync(R.restartHistoryPath(space, name), JSON.stringify({ ...h, restarts: h.restarts.map((t) => t - ms) }));
    };

    let restarts = 0;
    for (let i = 1; i <= RESTART_CAP; i++) {
      const calls: string[] = [];
      const { r, err } = await wake(calls);
      if (calls.join() === "despawn lone,spawn lone") restarts++;
      assert(!err && r?.starting === true && calls.join() === "despawn lone,spawn lone", `lone seat: wake ${i} restarts it (${calls.join() || err})`);
      const again: string[] = [];
      const w = await wake(again);
      assert(again.length === 0 && w.r?.starting === true && w.r.id === "local.ACTORLONE", `lone seat: an immediate re-wake is backed off — no restart, still addressable (${again.join() || "no calls"})`);
      age(RESTART_BACKOFF_MS * 2 ** (i - 1) - 60_000);
      const early: string[] = [];
      await wake(early);
      assert(early.length === 0, `lone seat: a minute before backoff ${i} ends → still not restarted`);
      age(60_000);
    }
    assert(restarts === RESTART_CAP && R.readRestartHistory(space, name)?.restarts.length === RESTART_CAP, `lone seat: exactly ${RESTART_CAP} restarts recorded`);
    {
      const calls: string[] = [];
      const { r, err } = await wake(calls);
      assert(!err && calls.length === 0, `lone seat: past the cap → nothing stopped or started, and no throw (${err || calls.join() || "no calls"})`);
      assert(
        r?.starting === true && r.id === "local.ACTORLONE" && !!r.stuck && r.stuck.includes(`${name} is stuck`) && r.stuck.includes(`${RESTART_CAP}×`) && r.stuck.includes("needs a human"),
        `lone seat: past the cap → stuck outcome with its allocated principal (${JSON.stringify(r)})`,
      );
      const warn = stuckWarning(name, r!.stuck!);
      assert(warn.startsWith(`⚠ ${name} is stuck`) && !warn.includes("queued") && warn.endsWith(`paw open/log/restart ${name}`), `stuck warning: no inbox claim (${warn})`);
      let notSent: unknown;
      await readyId(roster(() => []), name, r!, quick).then(
        (id) => (notSent = id),
        (e: unknown) => (notSent = e),
      );
      assert(
        notSent instanceof NotJoinedError && notSent.message.includes(warn) && notSent.message.includes("the DM was NOT sent"),
        `dm: a stuck seat not seen live → NOT sent, never published to its allocated id (${String((notSent as Error)?.message ?? notSent)})`,
      );
      const back = await readyId(roster(() => [livePeer(name, "local.ACTORLONE2")]), name, r!, quick);
      assert(back === "local.ACTORLONE2", `dm: a stuck seat that joins after all → sent to its LIVE id, not the allocated one (${back})`);
      assert(R.readRestartHistory(space, name)?.stuck !== undefined, "lone seat: marked stuck on disk (paw status reads it)");
      age(RESTART_WINDOW_MS * 3);
      const later: string[] = [];
      const w = await wake(later);
      assert(later.length === 0 && !!w.r?.stuck, "lone seat: still stuck hours later — no silent return to the restart loop");
    }
    {
      const { formatStatus } = await import("../src/status.ts");
      const h = R.readRestartHistory(space, name)!;
      const out = formatStatus(
        [{ name, folder, mesh: "offline", live: false, durable: true, conflictPids: [], inbox: { kind: "none" }, stuck: { since: h.stuck!, restarts: h.restarts.length } }],
        Date.now(),
        200,
      );
      assert(out.includes("stuck") && out.includes("needs a human"), "paw status: the stuck seat says it needs a human");
    }
    {
      isLive = true;
      const calls: string[] = [];
      const { r, err } = await wake(calls);
      assert(!err && r?.spawned === false && calls.length === 0, `lone seat: once live it is reused (${err || JSON.stringify(r)})`);
      assert(R.readRestartHistory(space, name) === undefined, "lone seat: a live sighting resets the history");
      isLive = false;
      const again: string[] = [];
      await wake(again);
      assert(again.join() === "despawn lone,spawn lone", `lone seat: after the reset, the next death gets a prompt restart again (${again.join()})`);
    }
  }

  {
    // The same budget covers a seat parked at `starting…` (absent) that wrote nothing: backed off, not restarted.
    const R = await import("../src/restart-history.ts");
    transcriptAged("g9", "mute", folder, undefined);
    const calls: string[] = [];
    const rows = () => [{ name: "mute", status: "running", mesh: "absent", id: "local.ACTORMUTE" }, ...fleet(0, 6).slice(1)];
    await ensureAgentSpawned(fakeCtl(rows, calls), { space: "g9", name: "mute", cwd: folder, probePresence: healthy, timing: fast, restartLive: "allow" });
    assert(calls.join() === "despawn mute,spawn mute" && R.readRestartHistory("g9", "mute")?.restarts.length === 1, `absent lone seat: first restart recorded (${calls.join()})`);
    const again: string[] = [];
    const r = await ensureAgentSpawned(fakeCtl(rows, again), { space: "g9", name: "mute", cwd: folder, probePresence: healthy, timing: fast, restartLive: "allow" });
    assert(again.length === 0 && r.starting === true, `absent lone seat: re-wake within the backoff → no restart (${again.join() || "no calls"})`);
  }

  // --- fix 5: a spawn refused while the old copy's retirement still reserves the name ----------------
  // 2026-10-21 team2027: the wake gate despawned a zombie 2027-intern, the immediate spawn was refused
  // "reserved pending retirement … remedy=retry", and paw gave up — leaving the agent offline by its own hand.
  {
    const lastAttempt =
      "the static retirement did not complete (cleanup failed: broker teardown: membership inventory incomplete (timeout); rows on channels outside its launch policy stay RETAINED for uid U1)";
    const refusal = (last?: string) => ({
      ok: false,
      code: "failed-precondition",
      error:
        `the name "zed" is reserved pending retirement: its previous agent's despawn started that lifecycle's teardown (footprint + standing-authority revoke + auth-side retirement), and the name frees only when all of it completes${last ? ` (last attempt: ${last})` : ""}. NEXT: wait a moment and retry this spawn (retrying re-drives the whole teardown), or pick another name. [lifecycle blockedOp=retirement opId=4f1fc4386f07e903f1b3ef99bf remedy=retry]`,
      blocked: { blockedOp: "retirement", opId: "4f1fc4386f07e903f1b3ef99bf", remedy: "retry" },
    });
    /** A zombie `zed` (running, offline, quiet) in a live fleet whose respawn is refused `refusals` times. */
    const scenario = async (space: string, refusals: number, last?: string, extra?: (ctl: Ctl, calls: string[]) => void) => {
      transcriptAged(space, "zed", folder, 1_740_000);
      const calls: string[] = [];
      let spawned = false;
      const ctl = fakeCtl(() => [{ name: "zed", status: "running", mesh: spawned ? "idle" : "offline" }, ...fleet(0, 6).slice(1)], calls);
      let n = 0;
      (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
        calls.push(`spawn ${a.name}`);
        if (++n <= refusals) return refusal(last);
        spawned = true;
        return { ok: true, data: { name: a.name, owner: "local", actor: "ACTORNEW" } };
      };
      extra?.(ctl, calls);
      const lines: string[] = [];
      let err = "";
      const r = await ensureAgentSpawned(ctl, {
        space,
        name: "zed",
        cwd: folder,
        probePresence: healthy,
        timing: { ...fast, retireMs: 400, retireStepMs: 20 },
        progress: (l) => lines.push(l),
        restartLive: "allow",
      }).catch((e: Error) => ((err = e.message), undefined));
      return { r, err, calls, lines };
    };
    {
      const { r, err, calls, lines } = await scenario("g10", 2);
      assert(!err && !!r?.spawned && calls.join() === "despawn zed,spawn zed,spawn zed,spawn zed", `retirement: re-driven until the 3rd spawn lands (${err || calls.join()})`);
      assert(lines.filter((l) => l.startsWith("waiting for cotal to finish retiring the old zed")).length === 1, `retirement: one progress line, not one per attempt (${lines.join(" | ")})`);
    }
    {
      const { r, err, calls } = await scenario("g11", 1000, lastAttempt);
      const spawns = calls.filter((c) => c === "spawn zed").length;
      console.log(`    final message:\n${err.split("\n").map((l) => `      ${l}`).join("\n")}`);
      assert(!r && spawns > 2 && spawns < 40, `retirement: bounded — gives up after ${spawns} attempts, no endless spin`);
      const [head, cause, retry, raw, ...rest] = err.split("\n");
      assert(head === "paw: zed is offline — paw stopped it to restart it (process up, but offline on the mesh and quiet for 29m), and cotal is still retiring the old copy, so the new start was refused.", `retirement: says paw left it offline, and why (${head})`);
      assert(cause.includes("the g11 broker is timing out") && cause.includes("broker/manager link"), `retirement: a timing-out teardown names the broker link (${cause})`);
      assert(retry.trim() === "its session is kept. retry: paw start zed --space g11", `retirement: one exact retry command (${retry})`);
      assert(raw.includes("opId=4f1fc4386f07e903f1b3ef99bf") && raw.includes("membership inventory incomplete") && rest.length === 0, "retirement: cotal's raw facts on ONE trailing line");
    }
    {
      // The re-drive polls at a short step: with retirement done after ~1.5s, the spawn lands within ~2s
      // (it used to double 1→2→4→8s, so a ~2s retirement cost a ~7s restart).
      const R = await import("../src/addressing.ts");
      assert(R.RETIREMENT_STEP_MS <= 500 && R.RETIREMENT_STEP_MAX_MS <= 1000, `retirement: re-drive step ${R.RETIREMENT_STEP_MS}ms growing to at most ${R.RETIREMENT_STEP_MAX_MS}ms`);
      const calls: string[] = [];
      transcriptAged("g14", "fast", folder, 1_740_000);
      let spawned = false;
      const freeAt = Date.now() + 1_500;
      const ctl = fakeCtl(() => [{ name: "fast", status: "running", mesh: spawned ? "idle" : "offline" }, ...fleet(0, 6).slice(1)], calls);
      (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
        calls.push(`spawn ${a.name}`);
        if (Date.now() < freeAt) return refusal();
        spawned = true;
        return { ok: true, data: { name: a.name, owner: "local", actor: "ACTORNEW" } };
      };
      const t0 = Date.now();
      const r = await ensureAgentSpawned(ctl, { space: "g14", name: "fast", cwd: folder, probePresence: healthy, timing: fast, progress: () => {}, restartLive: "allow" });
      const took = Date.now() - freeAt;
      assert(!!r.spawned && took < 1_000, `retirement: spawn lands ${took}ms after the name frees (bound 1s; was up to 8s), ${Date.now() - t0}ms in all`);
    }
    {
      // vercel 2026-11-24: the spawn after the refusals was ACCEPTED, but the manager retired that new
      // incarnation before it launched ("no credential-ledger row was ever released under uid …") and
      // paw waited out the budget, then said "the manager logged nothing". Now: one more spawn, said.
      const calls: string[] = [];
      transcriptAged("g15", "vercel", folder, 1_740_000);
      let n = 0;
      let live = false;
      const ctl = fakeCtl(() => [...(live ? [{ name: "vercel", status: "running", mesh: "idle" }] : []), ...fleet(0, 6).slice(1)], calls);
      (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
        calls.push(`spawn ${a.name}`);
        n++;
        if (n === 1) return refusal();
        if (n === 3) live = true;
        return { ok: true, data: { name: a.name, owner: "local", actor: `ACTOR${n}`, uid: `uid${n}` } };
      };
      const said: string[] = [];
      const witness = { pids: () => [], alive: () => false, retired: (uid: string) => (uid === "uid2" ? `static retirement vercel: no credential-ledger row was ever released under uid ${uid}` : undefined), reaped: () => undefined, onMesh: async () => undefined };
      const r = await ensureAgentSpawned(ctl, { space: "g15", name: "vercel", cwd: folder, probePresence: healthy, timing: { ...fast, retireStepMs: 20 }, witness, say: (l) => said.push(l), progress: () => {} });
      assert(!!r.spawned && calls.filter((c) => c === "spawn vercel").length === 3, `retirement race: accepted-then-retired seat is spawned once more (${calls.join()})`);
      assert(said.some((l) => l.includes("without ever running it as a seat") && l.includes("uid uid2")), `retirement race: said out loud, with the manager's line (${said.join(" | ")})`);
      // Bounded: a second accepted-then-retired outcome fails loud, naming the manager's retirement.
      const calls2: string[] = [];
      transcriptAged("g16", "vercel", folder, 1_740_000);
      let m = 0;
      const ctl2 = fakeCtl(() => fleet(0, 6).slice(1), calls2);
      (ctl2 as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
        calls2.push(`spawn ${a.name}`);
        return ++m === 1 ? refusal() : { ok: true, data: { name: a.name, owner: "local", actor: `ACTOR${m}`, uid: `uid${m}` } };
      };
      const always = { ...witness, retired: (uid: string) => `static retirement vercel: no credential-ledger row was ever released under uid ${uid}` };
      const err = await ensureAgentSpawned(ctl2, { space: "g16", name: "vercel", cwd: folder, probePresence: healthy, timing: { ...fast, retireStepMs: 20 }, witness: always, say: () => {}, progress: () => {} }).then(
        () => "",
        (e: Error) => e.message,
      );
      assert(calls2.filter((c) => c === "spawn vercel").length === 3 && err.includes("the manager retired it") && !err.includes("logged nothing"), `retirement race: bounded to one re-drive, then loud (${calls2.join()} · ${err.split(" — ")[0]})`);
      // The re-drive's own spawnPinned is short: the manager has just logged the accepted uid's final
      // teardown, so a reservation still refusing gets REDRIVE_RETIRE_MS (not the full 45s), and that's
      // what keeps SPAWN_LOCK_HOLD_MS under the wake deadline.
      const R = await import("../src/addressing.ts");
      const calls3: string[] = [];
      transcriptAged("g17", "vercel", folder, 1_740_000);
      let k = 0;
      const ctl3 = fakeCtl(() => fleet(0, 6).slice(1), calls3);
      (ctl3 as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
        calls3.push(`spawn ${a.name}`);
        k++;
        return k === 2 ? { ok: true, data: { name: a.name, owner: "local", actor: "ACTOR2", uid: "uid2" } } : refusal();
      };
      const t3 = Date.now();
      const err3 = await ensureAgentSpawned(ctl3, { space: "g17", name: "vercel", cwd: folder, probePresence: healthy, timing: { ...fast, retireMs: 60_000, retireStepMs: 200 }, witness, say: () => {}, progress: () => {} }).then(
        () => "",
        (e: Error) => e.message,
      );
      const took3 = Date.now() - t3;
      assert(err3.includes("still retiring") && took3 >= R.REDRIVE_RETIRE_MS && took3 < R.REDRIVE_RETIRE_MS + 5_000, `retirement race: the re-drive's reservation wait is bounded by ${R.REDRIVE_RETIRE_MS / 1000}s, not the first try's 60s (${took3}ms · ${err3.split("\n")[0]})`);
    }
    {
      // A plain start (nothing stopped here) that hits the reservation: not "offline by paw".
      const msg = retirementRefusal({ space: "g12", name: "zed", waitedMs: RETIREMENT_RETRY_MS, error: refusal().error, opId: "op1", tty: false });
      assert(msg.startsWith("paw: couldn't start zed — cotal is still retiring its previous copy") && msg.includes("still not retired after 45s of retries.") && !msg.includes("\x1b"), `retirement: plain start, no timeout cause (${msg.split("\n")[0]})`);
      assert(retirementRefusal({ space: "g12", name: "zed", waitedMs: 1, error: "", tty: true }).includes("\x1b[2m"), "retirement: the raw line is dim on a tty");
    }
    {
      // An unknown refusal is NOT retried: it fails loud with the manager's own words.
      const { err, calls } = await scenario("g13", 0, undefined, (ctl, calls) => {
        (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
          calls.push(`spawn ${a.name}`);
          return { ok: false, error: "capacity exhausted", blocked: { blockedOp: "registration", remedy: "reconcile" } };
        };
      });
      assert(calls.filter((c) => c === "spawn zed").length === 1 && err.includes("couldn't start agent \"zed\" — space ") && err.includes("manager refused the spawn (capacity exhausted)"), `retirement: other lifecycle refusals fail at once, verbatim (${err.split("\n")[0]})`);
    }
  }

  // --- fix 6: a LIVE process is never restarted without the operator's go ---------------------------
  // 2026-10-22: `paw chat @2027-intern` judged a running seat a zombie and the gate killed it unasked.
  {
    const R = await import("../src/restart-history.ts");
    assert(quietFor(3 * 3_600_000 + 22 * 60_000) === "3h22m" && quietFor(14 * 60_000) === "14m" && quietFor(40_000) === "40s" && quietFor(3 * 3_600_000) === "3h", "quietFor: 3h22m / 14m / 40s / 3h");
    const quiet = 3 * 3_600_000 + 22 * 60_000;
    const zombie = (space: string, status = "running") => {
      transcriptAged(space, "2027-intern", folder, quiet);
      let spawned = false;
      const calls: string[] = [];
      const ctl = fakeCtl(() => [{ name: "2027-intern", status: spawned ? "running" : status, mesh: spawned ? "idle" : "offline", id: "local.ACTORZ" }, ...fleet(0, 6).slice(1)], calls);
      const spawn = (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn;
      (ctl as unknown as { spawn: (a: { name: string }) => Promise<unknown> }).spawn = async (a) => {
        spawned = true;
        return spawn(a);
      };
      return { ctl, calls };
    };
    const why = "off the mesh, silent 3h22m";
    {
      const { ctl, calls } = zombie("g14");
      const r = await ensureAgentSpawned(ctl, { space: "g14", name: "2027-intern", cwd: folder, probePresence: healthy, timing: fast });
      console.log(`    refusal: ${r.stuck}`);
      assert(calls.length === 0, `no consent: nothing stopped or started (${calls.join() || "no calls"})`);
      assert(r.stuck === restartRefusal("2027-intern", "g14", why) && r.stuck.endsWith("NOT restarted without your go: `paw restart 2027-intern#g14`"), `no consent: refusal names the exact command (${r.stuck})`);
      assert(r.starting === true && r.id === "local.ACTORZ", "no consent: the outcome still names its allocated principal");
      assert(R.readRestartHistory("g14", "2027-intern") === undefined, "no consent: no restart recorded");
      const refused = await readyId(roster(() => []), "2027-intern", r, quick).catch((e: Error) => e);
      assert(
        refused instanceof NotJoinedError && refused.message.includes("paw restart 2027-intern#g14") && refused.message.includes("NOT sent"),
        `dm: refused restart → NOT sent + the exact command (${String((refused as Error)?.message ?? refused)})`,
      );
    }
    {
      const { ctl, calls } = zombie("g15");
      const asked: string[] = [];
      const r = await ensureAgentSpawned(ctl, { space: "g15", name: "2027-intern", cwd: folder, probePresence: healthy, timing: fast, restartLive: async (q) => (asked.push(q), false) });
      console.log(`    prompt: ${asked[0]}`);
      assert(asked.length === 1 && asked[0] === restartQuestion("2027-intern", why) && asked[0] === "2027-intern looks stuck (off the mesh, silent 3h22m). restart it? [y/N] ", `tty: asks one line (${asked[0]})`);
      assert(calls.length === 0 && !!r.stuck, `tty, answered no: nothing stopped (${calls.join() || "no calls"})`);
    }
    {
      const { ctl, calls } = zombie("g16");
      const r = await ensureAgentSpawned(ctl, { space: "g16", name: "2027-intern", cwd: folder, probePresence: healthy, timing: fast, restartLive: async () => true });
      assert(calls.join() === "despawn 2027-intern,spawn 2027-intern" && r.spawned && !r.stuck, `tty, answered y: restarted (${calls.join()})`);
    }
    {
      const { ctl, calls } = zombie("g17", "exited");
      const r = await ensureAgentSpawned(ctl, { space: "g17", name: "2027-intern", cwd: folder, probePresence: healthy, timing: fast });
      assert(calls.join() === "despawn 2027-intern,spawn 2027-intern" && r.spawned, `dead process: respawned without asking (${calls.join()})`);
    }
    assert(cliRestartConsent(true) === "allow", "--restart → allow");
    if (!process.stdin.isTTY || !process.stderr.isTTY) assert(cliRestartConsent(false) === undefined, "no tty, no --restart → no consent (refuse)");
  }

  // --- the unreachable hint: never `paw down` (it tears down the whole space) -----------------------
  {
    const busy = unreachableHint("2027-intern", "team2027", true);
    const plain = unreachableHint("2027-intern", "team2027", undefined);
    console.log(`    hint (busy): ${busy}\n    hint: ${plain}`);
    assert(!busy.includes("paw down") && !plain.includes("paw down"), "hint: no `paw down`");
    assert(busy.includes("wait") && busy.endsWith("`paw restart 2027-intern#team2027`") && !busy.includes("\n"), "hint (busy): wait, or restart — one line");
    assert(plain === 'paw: "2027-intern" isn\'t reachable on the mesh — `paw restart 2027-intern#team2027`', `hint: restart (${plain})`);
    // The command it names is valid: `paw restart <name>#<space>` hoists to `restart <name> --space <space>`.
    const { hoistAddressSpace } = await import("../src/dispatch.ts");
    const deps = { knownSpaces: () => ["team2027"], isKnownSpace: (x: string) => x === "team2027", pathExists: () => false };
    const argv = hoistAddressSpace("restart", ["2027-intern#team2027"], deps);
    assert(argv.join(" ") === "2027-intern --space team2027", `hint: \`paw restart 2027-intern#team2027\` parses (${argv.join(" ")})`);
  }

  // --- fix 2: spawn-lock waiters outlast a legitimate holder ---------------------------------------
  {
    // The worst legitimate holder, walked as a timeline (not the constant's own addends): grace · session
    // release · attempt 1's spawnPinned (held-name window, then the full retirement window, then a spawn call
    // that answers at SPAWN_ACCEPT_MS) · its readiness wait (no pid ever seen → SPAWN_READY_MS, plus the
    // witness read that finds the retirement) · the re-drive's spawnPinned (REDRIVE_RETIRE_MS + a spawn
    // call) · attempt 2's first-spawn readiness · the presence probe.
    const { REDRIVE_RETIRE_MS } = await import("../src/addressing.ts");
    const { PRESENCE_PROBE_MS } = await import("../src/presence-health.ts");
    const { WAKE_DEADLINE_MS } = await import("../src/sleep-host.ts");
    const attempt1 = SESSION_RELEASE_MS + RETIREMENT_RETRY_MS + 2 * SPAWN_ACCEPT_MS + SPAWN_READY_MS + 5_000;
    const attempt2 = REDRIVE_RETIRE_MS + SPAWN_ACCEPT_MS + FIRST_SPAWN_READY_MS;
    const worst = STARTING_GRACE_MS + SESSION_RELEASE_MS + attempt1 + attempt2 + PRESENCE_PROBE_MS;
    assert(SPAWN_LOCK_HOLD_MS >= worst && FIRST_SPAWN_READY_MS > SPAWN_READY_MS, `lock: wait (${SPAWN_LOCK_HOLD_MS / 1000}s) covers the worst legitimate holder walked step by step (${worst / 1000}s, incl. the accepted-then-retired re-drive)`);
    assert(SPAWN_LOCK_HOLD_MS < WAKE_DEADLINE_MS, `lock: the hold (${SPAWN_LOCK_HOLD_MS / 1000}s) stays under a wake's ${WAKE_DEADLINE_MS / 1000}s deadline`);
  }
  assert(SPAWN_LOCK_OPTS.maxWaitMs === SPAWN_LOCK_HOLD_MS && SPAWN_LOCK_OPTS.staleMs === SPAWN_LOCK_HOLD_MS, "lock: waiters wait the hold bound, and a live holder isn't aged out sooner");
  {
    // A LIVE holder (our own pid) whose lock is 90s old — past the generic 60s stale age. With the spawn
    // opts it is waited out, not broken; with the old defaults it was broken mid-spawn.
    const lock = join(home, "spawn.live.lock");
    writeFileSync(lock, String(process.pid));
    const old = (Date.now() - 90_000) / 1000;
    utimesSync(lock, old, old);
    let entered = 0;
    const waiter = withFileLockAsync(lock, async () => (entered = Date.now()), SPAWN_LOCK_OPTS);
    await new Promise((r) => setTimeout(r, 400));
    assert(entered === 0, "lock: a 90s-old lock held by a LIVE pid is not broken (was: aged out at 60s → two spawners)");
    const released = Date.now();
    rmSync(lock);
    await waiter;
    assert(entered >= released, "lock: the waiter gets it once the holder releases");

    writeFileSync(lock, String(process.pid));
    utimesSync(lock, old, old);
    let broke = false;
    await withFileLockAsync(lock, async () => (broke = true), { maxWaitMs: 200 });
    assert(broke, "lock: (the old default 60s stale age broke that live holder — the bug)");

    writeFileSync(lock, "999999"); // a pid that doesn't exist
    const t = Date.now();
    await withFileLockAsync(lock, async () => {}, SPAWN_LOCK_OPTS);
    assert(Date.now() - t < 500, "lock: a DEAD holder's lock is still broken at once");
  }
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
}

if (failures) {
  console.error(`\ncheck:wake-gate — ${failures} failure(s)`);
  process.exit(1);
}
console.log("\ncheck:wake-gate — all ok");
process.exit(0);
