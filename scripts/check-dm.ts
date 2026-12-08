/**
 * `paw dm` to a known-but-absent agent (src/dm-wait.ts): the decision, the budget parsing, the
 * expiry messages. Pure; no mesh. The wire half is scripts/e2e-dm-wait.ts. Run: pnpm check:dm
 */
import { absentVerdict, BEAT_OVERDUE_MS, BEAT_SETTLE_MS, beatVerdict, DM_WAIT_MS, dmWaitMs, retryUntil, KNOWN_PEER_MAX_AGE_MS, seenInLedger, unknownAgentMessage, waitExpiredMessage, waitingForMeshLine } from "../src/dm-wait.ts";
import type { Ledger } from "../src/peer-ledger.ts";

let failures = 0;
function assert(cond: boolean, msg: string, detail = ""): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}${detail ? ` — ${detail}` : ""}`);
  }
}
const throws = (fn: () => unknown, re: RegExp): boolean => {
  try {
    fn();
    return false;
  } catch (e) {
    return re.test((e as Error).message);
  }
};

// ── the decision table ─────────────────────────────────────────────────────────────────────────
const v = (present: boolean, registered: boolean, onRoster: boolean, inLedger: boolean) => absentVerdict({ present, registered, onRoster, inLedger });
assert(v(true, false, true, false) === "send", "present on the roster → send now");
assert(v(true, true, true, true) === "send", "present beats registered (no wake for a live agent)");
assert(v(false, true, false, false) === "wake", "registered here, absent → wake (ensureAgentSpawned, unchanged)");
assert(v(false, true, false, true) === "wake", "registered + seen → still wake, never a passive wait");
assert(v(false, false, false, true) === "wait", "seen by the ledger, absent → wait for it");
assert(v(false, false, true, false) === "wait", "on the roster but offline → wait for it");
assert(v(false, false, false, false) === "unknown", "never registered, never seen → unknown, fail now");

// ── an overdue heartbeat (chaos round 2, B4 `1-exit0-lost`) ────────────────────────────────────────
assert(BEAT_OVERDUE_MS > 2000 && BEAT_OVERDUE_MS < 3000, "overdue = one 2s heartbeat plus slack");
assert(BEAT_SETTLE_MS > 6000, "the settle wait outlasts cotal's 6s presence TTL (the record is aged out inside it)");
assert(beatVerdict({ status: "idle", ts: 1500 }, 1000) === "alive", "an overdue record that beat since → alive (send)");
assert(beatVerdict({ status: "idle", ts: 1000 }, 1000) === "pending", "no newer beat, still idle → pending (keep watching)");
assert(beatVerdict({ status: "offline", ts: 1000 }, 1000) === "gone", "aged out to offline → gone (never send to that copy)");
assert(beatVerdict({ status: "asleep", ts: 1000 }, 1000) === "gone", "asleep (cotal 0.192) is not live either");
assert(beatVerdict(undefined, 1000) === "gone", "dropped from the roster → gone");
{
  const src = (await import("node:fs")).readFileSync(new URL("../src/dm.ts", import.meta.url), "utf8");
  assert(/Date\.now\(\) - present\.ts > BEAT_OVERDUE_MS[\s\S]{0,600}settleBeat\(/.test(src), "resolveByName settles an overdue record before it sends to it");
  assert(/\.sort\(\(a, b\) => b\.ts - a\.ts\)\[0\]/.test(src), "resolveByName takes the NEWEST live record of the name");
}

// ── a never-seen name skips the gate's lock (chaos round 2, B1 `4-unknown-slow`) ──────────────────────
{
  const { bareDmName } = await import("../src/dm.ts");
  assert(bareDmName(["ghost-abc", "hello"]) === "ghost-abc" && bareDmName(["@ghost-abc", "hi"]) === "ghost-abc", "a bare name (or @name) is a name the roster can answer for");
  assert(bareDmName(["ghost-abc", "hi", "--wait-for", "25", "--space", "beta"]) === "ghost-abc", "…flags after it don't change that");
  assert(bareDmName(["./x", "hi"]) === undefined && bareDmName(["/tmp", "hi"]) === undefined, "a path is a folder target, never looked up as a name");
  assert(bareDmName(["github:o/r", "hi"]) === undefined && bareDmName(["o/r@main", "hi"]) === undefined, "an address handle is not a bare name");
  assert(bareDmName([".", "hi", "--name", "extra"]) === undefined && bareDmName(["x", "hi", "--name", "extra"]) === undefined, "--name addresses an extra instance at a folder");
  assert(bareDmName(["scripts", "hi"]) === undefined, "a word that names a folder here is that folder's agent");
  const gate = (await import("node:fs")).readFileSync(new URL("../bin/paw.ts", import.meta.url), "utf8");
  assert(/const ensureNow = \(\): Promise<void> =>\s*retryUntil\(\(\) => ensureFn\(deadline\)[\s\S]{0,1200}\.dmGate\(args, space, server, deadline, waitMs, ensureNow\)/.test(gate), "bin/paw.ts hands ensure() to the roster gate instead of running it first (src/dm.ts dmGate)");
}

// ── a dm to a live agent needs no lifecycle lock (chaos round 3: "space beta is busy" behind a redialling manager) ───
{
  const { liveRecordOf, REJOIN_WAIT_MS } = await import("../src/dm.ts");
  const at = 1_800_000_000_000;
  const rec = (name: string, status: string, age: number) => ({ card: { id: `o.${name}`, name, kind: "agent" }, status, ts: at - age }) as never;
  assert(liveRecordOf([rec("s1", "idle", 1000)], "S1", at) !== undefined, "a live status with a fresh beat is a live record (case-insensitive)");
  assert(liveRecordOf([rec("s1", "offline", 100)], "s1", at) === undefined && liveRecordOf([rec("s1", "asleep", 100)], "s1", at) === undefined, "offline / asleep is not");
  assert(liveRecordOf([rec("s1", "idle", 20_000)], "s1", at) === undefined, "a live status whose beat is older than the roster's freshness window is not");
  assert(REJOIN_WAIT_MS === 60_000, "a seat that runs but is off the mesh is waited for up to the broker guard's redial cap (60s), named");
  const src = (await import("node:fs")).readFileSync(new URL("../src/dm.ts", import.meta.url), "utf8");
  assert(/const fast = known && \(liveRecordOf\(roster, name, Date\.now\(\)\) !== undefined \|\| \(folderForName\(space, name\) !== undefined && seatRunsHere\(space, name\)\.length > 0\)\);[\s\S]{0,300}if \(!fast\) return ensureNow\(\);\s*deferred = \{ ensure: ensureNow, ep \};\s*await ensureMailboxIfFree\(space\);/.test(src), "dmGate: a live record or a seat running here defers ensure() and hands its read endpoint to the send; the beacon is started only if the lock is free");
  assert(/read = await readRoster\(space, server, Math\.max\(first \? READ_FLOOR_MS : 0, deadline - Date\.now\(\)\)\);\s*if \(read \|\| pawStartsMesh\(space\) \|\| Date\.now\(\) >= deadline\) break;\s*await sleep\(Math\.min\(READ_RETRY_MS, deadline - Date\.now\(\)\)\);/.test(src), "dmGate: a cut read is read again within the budget, no lock (a local mesh paw starts goes to ensure()); the first read always gets its floor (--wait-for 0 still tries once)");
  assert(/if \(!read\) \{\s*if \(pawStartsMesh\(space\)\) return ensureNow\(\);\s*throw new Error\(meshExpiredMessage\(\{ name, space, server, budgetMs, seen: linkSeen\(server\) \}\)\);/.test(src), "dmGate: a mesh paw doesn't start that never reads is said as the mesh (unreachable, or slow by the link this process measured) — never a lock queue at the deadline (\"busy\")");
  assert(/const ep = opts\.ep \?\? new CotalEndpoint\(/.test(src) && /if \(!opts\.ep\) await startWithin\(ep, budget, ensure\);/.test(src), "sendAsYou rides the gate's started endpoint (one connect + snapshot per dm, ~8 round trips saved)");
  assert(/const pids = restartLive === undefined \? seatRunsHere\(space, target\) : \[\];[\s\S]{0,700}waitForPeerId\(ep, target, ms\);[\s\S]{0,600}await ensure\?\.\(\);\s*const spawn = \(\) =>\s*withManagerControl/.test(src), "resolveByName: a seat running here is waited for (no lock, no manager) before the deferred ensure() and the wake");
  assert(/if \(left\(budget\) <= 0\)\s*throw new NotJoinedError\(`paw: "\$\{target\}" runs \(pid \$\{pids\.join\(", "\)\}\) but didn't rejoin the mesh/.test(src), "…a wait that spent the budget says the seat didn't rejoin, NOT SENT — never the lock queue at the deadline (\"busy\")");
  assert(/await ensure\?\.\(\);\s*const r = await withManagerControl\(space, server, \(ctl\) => ensureAgentSpawned\(ctl, \{ space, name, cwd: folder/.test(src), "a folder target still ensures before its spawn");
  // round 4's first run: B4's slow trial gave up at 5.4s on the manager's own spawn timeout; the manager booted the seat 14s later
  const { isSpawnTimeout } = await import("../src/dm.ts");
  assert(isSpawnTimeout(new Error(`paw: couldn't start agent "s3" — space beta's manager didn't answer the spawn request in time (it may still start it — \`paw status\`)`)) && !isSpawnTimeout(new Error(`paw: couldn't start agent "s3" — space beta's manager refused the spawn (no folder)`)), "isSpawnTimeout: the manager's spawn timeout, never its refusal");
  assert(/if \(!\(e instanceof Error\) \|\| !isSpawnTimeout\(e\)\) throw e;[\s\S]{0,250}return \{ spawned: true, starting: true as const, timedOut: true as const \};/.test(src), "a wake whose spawn answered a timeout waits for the seat as one still starting (readyId says NOT sent if it never joins)");
  // round 5, seed 123: the manager logged `spawn request … refused (error): timeout` and launched nothing; the dm waited
  // 120s for a seat that never existed (B4 vacuous). No seat process within SPAWN_REASK_MS → the wake gate asks again.
  const { spawnReask, SPAWN_REASK_MS } = await import("../src/dm.ts");
  assert(spawnReask([]) && !spawnReask([4242]) && SPAWN_REASK_MS === 20_000, "a timed-out spawn is asked again only when no seat process runs here");
  assert(/if \("timedOut" in r\) \{[\s\S]{0,900}await waitForPeerId\(ep, target, SPAWN_REASK_MS\);[\s\S]{0,120}if \(id\) return \{ id, name: target \};[\s\S]{0,80}if \(spawnReask\(seatRunsHere\(space, target\)\)\) \{[\s\S]{0,250}r = await spawn\(\);/.test(src), "the re-ask: a join ends the wait, no seat process → one more spawn through the wake gate");
  const cron = (await import("node:fs")).readFileSync(new URL("../src/commands/cron.ts", import.meta.url), "utf8");
  assert(/sendAsYou\(\{[^}]*ensure: ensureSpace \}\)/.test(cron) && !/await ensure\(\{ needMesh: true, needManager: true, space \}\);\s*meshUp/.test(cron), "a cron fire defers ensure() to the send the same way");
}

// ── "seen recently" ────────────────────────────────────────────────────────────────────────────
const now = 1_800_000_000_000;
const ledger: Ledger = {
  "o.a1": { name: "Evals", first: now - 3600_000, last: now - 60_000 },
  "o.a2": { name: "ancient", first: now - 20 * 86400_000, last: now - KNOWN_PEER_MAX_AGE_MS - 1 },
};
assert(seenInLedger(ledger, "evals", now), "ledger match is case-insensitive");
assert(!seenInLedger(ledger, "ancient", now), "a sighting older than the window is not 'known'");
assert(!seenInLedger(ledger, "nobody", now), "a name the ledger never saw is not known");
assert(!seenInLedger({}, "evals", now), "an empty ledger knows nobody");

// ── the budget ─────────────────────────────────────────────────────────────────────────────────
assert(dmWaitMs(undefined, undefined) === DM_WAIT_MS && DM_WAIT_MS === 20_000, "default budget is 20s");
assert(dmWaitMs(undefined, "45") === 45_000, "PAW_DM_WAIT is seconds");
assert(dmWaitMs("2.5", "45") === 2500, "--wait-for beats PAW_DM_WAIT");
assert(dmWaitMs("0", undefined) === 0, "0 = don't wait");
assert(dmWaitMs(undefined, "  ") === DM_WAIT_MS, "a blank env var is unset");
assert(throws(() => dmWaitMs("soon", undefined), /--wait-for must be a number/), "garbage --wait-for fails loud");
assert(throws(() => dmWaitMs(undefined, "-1"), /PAW_DM_WAIT must be a number/), "negative PAW_DM_WAIT fails loud");
assert(throws(() => dmWaitMs("", undefined), /--wait-for/), "an empty --wait-for fails loud");

// ── messages ───────────────────────────────────────────────────────────────────────────────────
assert(unknownAgentMessage("zzz") === 'paw: no agent "zzz" present or known (`paw ps` for live names)', "unknown keeps today's wording");
const offline = waitExpiredMessage({ name: "evals", space: "team2027", server: "tls://b:4222", budgetMs: 20_000, meshUp: true });
assert(/"evals" stayed offline/.test(offline) && /mesh is up/.test(offline) && /20s/.test(offline) && /nothing was sent/.test(offline), "expiry on a live mesh names the AGENT as the problem", offline);
const raw = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4222"), { name: "ConnectionError" });
const down = waitExpiredMessage({ name: "evals", space: "alpha", server: "tls://b:4222", budgetMs: 20_000, meshUp: false, lastError: raw });
assert(/mesh unreachable/.test(down) && /space alpha/.test(down) && /tls:\/\/b:4222/.test(down) && /\(connection refused\)/.test(down) && /20s/.test(down), "expiry with the mesh down names the MESH and its SPACE, with the reason word", down);
assert(!/ECONNREFUSED|127\.0\.0\.1/.test(down), "…never the raw library string", down);
assert(!/stayed offline/.test(down), "…and doesn't blame the agent");
assert(/nothing was sent$|nothing was sent \(/.test(waitExpiredMessage({ space: "alpha", server: "s", budgetMs: 1000, meshUp: false })), "connect expiry before any target is resolved");
const timedOut = waitExpiredMessage({ space: "alpha", server: "s", budgetMs: 1000, meshUp: false, lastError: Object.assign(new Error("TIMEOUT"), { name: "TimeoutError" }) });
assert(/\(no answer\)/.test(timedOut) && !/TIMEOUT/.test(timedOut), "a nats timeout is said as `no answer`", timedOut);
{
  const { MeshUnreachableError } = await import("../src/lifecycle.ts");
  const own = waitExpiredMessage({ space: "alpha", server: "s", budgetMs: 1000, meshUp: false, lastError: new MeshUnreachableError("paw: mesh unreachable — space alpha's PAW_SERVER=s does not answer; …") });
  assert(/did not come back within 1s; nothing was sent/.test(own) && !/PAW_SERVER|\(paw/.test(own), "paw's own unreachable error with no reason word adds no parenthesis (never its first clause)", own);
  const worded = waitExpiredMessage({ space: "alpha", server: "s", budgetMs: 1000, meshUp: false, lastError: new MeshUnreachableError("paw: can't reach alpha at s — dns failed: …", { reason: "dns failed" }) });
  assert(/\(dns failed\)/.test(worded), "paw's own unreachable error says the reason word it carries", worded);
}
assert(waitingForMeshLine("alpha", "nats://nats:4222") === "waiting for the mesh of space alpha (nats://nats:4222) to come back…", "the waiting line names the space");
{
  // The chaos oracles read these lines (B9 4-alpha-unnamed, B1 3-no-reason): a refusal word AND the space.
  const { refusalReason } = await import("../chaos/oracles/vocab.mjs");
  assert(refusalReason(down, "evals") && /\balpha\b/.test(down), "the mesh-down expiry passes the chaos refusal vocabulary and names alpha");
}

// ── a transient mesh error is MeshUnreachableError — never a raw string, never "auth-mode mismatch" ──
{
  const { MeshUnreachableError, ensureSpaceStreams, meshRefusal, streamCheckFailure } = await import("../src/lifecycle.ts");
  const refused = Object.assign(new Error("connection refused"), { name: "ConnectionError" });
  const lost = streamCheckFailure("alpha", "nats://nats:4222", refused);
  assert(lost instanceof MeshUnreachableError && /space alpha/.test(lost.message) && lost.reason === "connection refused" && lost.cause === refused, "stream check: a refused dial is MeshUnreachableError naming the space", String(lost));
  const drift = new Error("stream name already in use with a different configuration");
  assert(streamCheckFailure("alpha", "s", drift) === drift, "stream check: a create the broker refused throws as is");
  const denied = new Error("Permissions Violation for Publish to \"$JS.API.STREAM.CREATE.DM_alpha\"");
  assert(streamCheckFailure("alpha", "s", denied) === denied, "stream check: a permission refusal throws as is (loud, not waited out)");

  // the real wire: nothing listens on the port → the raw nats ConnectionError must not escape.
  const { createServer } = await import("node:net");
  const port = await new Promise<number>((res) => {
    const srv = createServer().listen(0, "127.0.0.1", () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => res(p));
    });
  });
  const thrown = await ensureSpaceStreams("alpha", `nats://127.0.0.1:${port}`).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert(thrown instanceof MeshUnreachableError && /space alpha/.test(thrown.message) && thrown.reason === "connection refused", "ensureSpaceStreams on a dead port → MeshUnreachableError(space alpha, connection refused)", String(thrown));

  const auth = meshRefusal("alpha", "nats://nats:4222", Object.assign(new Error("Authorization Violation"), { name: "AuthorizationError" }));
  assert(!(auth instanceof MeshUnreachableError) && /auth-mode mismatch/.test(auth.message) && /space alpha/.test(auth.message) && /rejected credentials/.test(auth.message), "probe: an auth refusal keeps the auth-mode diagnosis, with the broker's reason", auth.message);
  for (const e of [refused, Object.assign(new Error("TIMEOUT"), { name: "TimeoutError" }), new Error("connection reset"), new Error("mesh connection closed")]) {
    const r = meshRefusal("alpha", "nats://nats:4222", e);
    assert(r instanceof MeshUnreachableError && !/auth-mode/.test(r.message) && /space alpha/.test(r.message) && !r.message.includes("TIMEOUT"), `probe: a transient \`${e.message}\` is MeshUnreachableError, not an auth mismatch`, r.message);
  }
  const stall = meshRefusal("alpha", "nats://nats:4222", Object.assign(new Error("Authentication Timeout"), { name: "AuthorizationError" }));
  assert(stall instanceof MeshUnreachableError && !/auth-mode|credential/.test(stall.message) && /space alpha/.test(stall.message) && stall.reason === "no answer", "probe: nats' Authentication Timeout (an AuthorizationError) is a stalled link → MeshUnreachableError, never an auth mismatch", stall.message);
  const odd = meshRefusal("alpha", "nats://nats:4222", new Error("jetstream not enabled for account"));
  assert(!(odd instanceof MeshUnreachableError) && !/auth-mode/.test(odd.message) && /space alpha/.test(odd.message) && /jetstream not enabled/.test(odd.message), "probe: anything else fails loud naming space, server and what it said", odd.message);
}

// ── cotal's probeConnect on nats' -ERR (patches/@cotal-ai__core@0.192.0.patch, 2026-12-07) ─────────────
// ensureRemoteMesh reads probeConnect's verdict; "Authentication Timeout" (auth_timeout cut CONNECT off — a
// stalled link) was `auth-required` and told the operator their signer was wrong.
{
  const { createServer } = await import("node:net");
  const { probeConnect } = await import("@cotal-ai/core");
  const verdict = async (err: string): Promise<string> => {
    const srv = createServer((s) => {
      s.write('INFO {"server_id":"x","version":"2.10.0","proto":1,"max_payload":1048576,"auth_required":true}\r\n');
      s.once("data", () => {
        s.write(`-ERR '${err}'\r\n`);
        s.end();
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    try {
      const r = await probeConnect(`nats://127.0.0.1:${(srv.address() as { port: number }).port}`, { timeoutMs: 3_000 });
      return r.ok ? "ok" : r.reason;
    } finally {
      srv.close();
    }
  };
  const stalled = await verdict("Authentication Timeout");
  assert(stalled === "timeout", "probeConnect: -ERR 'Authentication Timeout' is a timeout (a stalled link), not auth-required", stalled);
  const refused = await verdict("Authorization Violation");
  assert(refused === "auth-required", "probeConnect: -ERR 'Authorization Violation' stays auth-required", refused);
}

// ── retryUntil: the connect / gate wait ────────────────────────────────────────────────────────
{
  let t = 0;
  const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
  let calls = 0;
  let waits = 0;
  const flaky = async () => {
    if (++calls < 4) throw new Error("connection refused");
    return "up";
  };
  const r = await retryUntil(flaky, { deadline: 20_000, retryable: (e) => /refused/.test(e.message), onWait: () => waits++, expired: (e) => e, ...clock });
  assert(r === "up" && calls === 4, "mesh back within the budget → the call succeeds", `${r} after ${calls}`);
  assert(waits === 1, "…saying 'waiting' exactly once", `${waits}`);

  t = 0;
  calls = 0;
  let expiredErr = "";
  try {
    await retryUntil(async () => (calls++, Promise.reject(new Error("connection refused"))), {
      deadline: 5000,
      retryable: () => true,
      onWait: () => {},
      expired: (e) => new Error(`EXPIRED: ${e.message}`),
      ...clock,
    });
  } catch (e) {
    expiredErr = (e as Error).message;
  }
  assert(expiredErr === "EXPIRED: connection refused" && t === 5000, "mesh stays down → the expiry error, at the deadline", `${expiredErr} at ${t}`);

  t = 0;
  calls = 0;
  let authErr = "";
  try {
    await retryUntil(async () => (calls++, Promise.reject(new Error("Authorization Violation"))), { deadline: 20_000, retryable: (e) => /refused/.test(e.message), onWait: () => {}, expired: (e) => e, ...clock });
  } catch (e) {
    authErr = (e as Error).message;
  }
  assert(authErr === "Authorization Violation" && calls === 1 && t === 0, "a non-retryable error (auth) throws at once, no wait");
}

// ── #96: the usage names every target form; a live-but-unready seat says the DM was NOT sent ─────
{
  const { DM_TARGETS, notSentMessage, shellQuote } = await import("../src/dm.ts");
  const { SeatAliveError } = await import("../src/addressing.ts");
  const { registry } = await import("@cotal-ai/core");
  const cmd = registry.all<{ kind: "command"; name: string; usage?: string }>("command").find((c) => c.name === "dm");
  for (const form of ["github:owner/repo", "owner/repo@branch", "folder@branch", "folder", "name"])
    assert(DM_TARGETS.includes(form) && !!cmd?.usage?.includes(form), `dm usage lists ${form}`, cmd?.usage ?? "no dm command registered");
  assert(shellQuote("hi") === "hi" && shellQuote("it's done") === `'it'\\''s done'`, "shellQuote: bare word as is, an apostrophe survives", shellQuote("it's done"));
  const e = new SeatAliveError('paw: "canary" was launched as pid 49934 and its process is alive', { name: "canary", space: "team2027", pids: [49934] });
  const m = notSentMessage(e, "hi there");
  console.log(`    → ${m.replace(/\n/g, " ⏎ ")}`);
  assert(m.includes("alive (pid 49934)") && m.includes("the DM was NOT sent") && m.endsWith("paw dm canary#team2027 'hi there'"), "not sent: alive, NOT sent, the exact retry command", m);
}

if (failures) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("\ncheck:dm passed");
