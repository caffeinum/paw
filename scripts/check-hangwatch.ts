/**
 * The keeper's hang watch (src/hang-state.ts + src/hangwatch.ts): the streak rules (10 calm misses over
 * ≥10 min, a starved host's misses don't count but 2h at any load does, an unreachable broker says
 * nothing, any answer or another pid ends it), one report per streak and one line when it ends, the probe's
 * hard cap against a fake manager that never answers / answers late / answers after the cap, a fake broker
 * on a real socket, the sweep over a temp PAW_HOME, the problems row, doctor's and ensure()'s readers.
 * Hermetic: no mesh, no manager, nothing signalled, no notification shown. Run: pnpm check:hangwatch
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "paw-hangwatch-")));
process.env.PAW_HOME = join(ROOT, "p");
process.env.HOME = join(ROOT, "h");

const H = await import("../src/hang-state.ts");
const W = await import("../src/hangwatch.ts");
const P = await import("../src/problems.ts");
const L = await import("../src/lifecycle.ts");
type HangState = import("../src/hang-state.ts").HangState;
type ProbeVerdict = import("../src/hang-state.ts").ProbeVerdict;

let failures = 0;
function assert(cond: boolean, msg: string, got?: unknown): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}${got === undefined ? "" : ` — got ${JSON.stringify(got)}`}`);
  }
}
async function throwsAsync(f: () => unknown, re: RegExp, msg: string): Promise<void> {
  try {
    await f();
    assert(false, msg, "no throw");
  } catch (e) {
    assert(re.test((e as Error).message), msg, (e as Error).message);
  }
}

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const silent: ProbeVerdict = { kind: "silent", why: "no answer" };
const calm = { load: 3, cores: 10 };
const hot = { load: 30, cores: 10 };

/** Drive `n` ticks one minute apart from `from`; returns the final record and every event in order. */
function drive(prev: HangState | undefined, ticks: Array<{ at: number; verdict?: ProbeVerdict; load?: { load: number; cores: number }; pids?: number[] }>) {
  let cur = prev;
  const events: Array<{ at: number; e: import("../src/hang-state.ts").HangEvent }> = [];
  for (const t of ticks) {
    const r = H.hangStep(cur, { space: "team2027", pids: t.pids ?? [93868], verdict: t.verdict ?? silent, now: t.at, ...(t.load ?? calm) });
    cur = r.next;
    for (const e of r.events) events.push({ at: t.at, e });
  }
  return { cur, events };
}
const minutes = (from: number, n: number, o: Omit<Parameters<typeof drive>[1][number], "at"> = {}) => Array.from({ length: n }, (_, i) => ({ at: from + i * MIN, ...o }));

console.log("streak rules");
{
  const first = drive(undefined, [{ at: T0 }]);
  assert(first.cur?.misses === 1 && first.cur.calmMisses === 1 && first.cur.since === T0 && first.events.map((x) => x.e.kind).join() === "started", "first miss: a streak starts, said once in the log", first);
  assert(H.hangSay(first.events[0]!.e, T0).notify === undefined, "a streak's start is a log line, never a notification");

  // 1/min, calm: the 10th miss is at +9m (span < 10m) — the report waits for +10m, the 11th.
  const run = drive(undefined, minutes(T0, 21));
  const alerts = run.events.filter((x) => x.e.kind === "alert");
  assert(alerts.length === 1 && alerts[0]!.at === T0 + 10 * MIN, "10 calm misses over ≥10m → reported exactly once, at +10m", alerts.map((a) => (a.at - T0) / MIN));
  assert(run.cur?.alertedAt === T0 + 10 * MIN && run.cur.misses === 21, "the record keeps counting after the report and remembers it", run.cur);
  const early = drive(undefined, minutes(T0, 10).map((t, i) => ({ ...t, at: T0 + i * 1000 })));
  assert(early.cur?.calmMisses === 10 && !early.events.some((x) => x.e.kind === "alert"), "10 misses in 10s (a fast loop) are not 10 minutes — no report");

  // A starved host (load1 ≥ 2×cores): misses don't count toward the ten…
  const starvedRun = drive(undefined, minutes(T0, 119, { load: hot }));
  assert(starvedRun.cur?.calmMisses === 0 && starvedRun.cur.misses === 119 && !starvedRun.events.some((x) => x.e.kind === "alert"), "≤2h of misses on a starved host: no report", starvedRun.cur);
  // …but 2h at any load is hung too, and the report names the load.
  const twoH = drive(starvedRun.cur, [{ at: T0 + 120 * MIN, load: hot }]);
  const a2 = twoH.events.find((x) => x.e.kind === "alert");
  assert(!!a2 && /Host load is 30\/10 — a restart won't fix starvation/.test(H.hangSay(a2.e, T0 + 120 * MIN).log), "2h of misses at ANY load is reported, naming the load", a2 && H.hangSay(a2.e, T0 + 120 * MIN).log);
  // Interleaved: starved misses neither count nor end the streak.
  const mixed = drive(undefined, [...minutes(T0, 5), ...minutes(T0 + 5 * MIN, 10, { load: hot }), ...minutes(T0 + 15 * MIN, 5)]);
  const ma = mixed.events.filter((x) => x.e.kind === "alert");
  assert(ma.length === 1 && ma[0]!.at === T0 + 19 * MIN && mixed.cur?.misses === 20 && mixed.cur.calmMisses === 10, "starved misses in the middle neither count nor end the streak", ma.map((a) => (a.at - T0) / MIN));

  // An unreachable broker says nothing about the manager.
  const unr: ProbeVerdict = { kind: "unreachable", why: "no route" };
  assert(H.hangStep(undefined, { space: "s", pids: [1], verdict: unr, now: T0, ...calm }).next === undefined, "unreachable with no streak: no record");
  const kept = H.hangStep(first.cur, { space: "team2027", pids: [93868], verdict: unr, now: T0 + MIN, ...calm });
  assert(kept.next?.misses === 1 && kept.next.lastProbe === T0 + MIN && kept.events.length === 0, "unreachable mid-streak: neither a miss nor an end, lastProbe moves", kept.next);

  // Any answer ends it — silently before a report, one line after.
  const quiet = H.hangStep(first.cur, { space: "team2027", pids: [93868], verdict: { kind: "answered", ms: 300 }, now: T0 + MIN, ...calm });
  assert(quiet.next === undefined && quiet.events.length === 0, "an answer before the report: the streak is dropped, nothing said");
  const back = H.hangStep(run.cur, { space: "team2027", pids: [93868], verdict: { kind: "answered", ms: 300 }, now: T0 + 30 * MIN, ...calm });
  const backSay = H.hangSay(back.events[0]!, T0 + 30 * MIN);
  assert(back.next === undefined && back.events.length === 1 && back.events[0]!.kind === "ended" && /answers again \(silent for 20m, 21 probes\)/.test(backSay.log) && !!backSay.notify, "an answer after the report: ONE recovery line (+ notification)", backSay);

  // Another pid set is another manager.
  const repl = H.hangStep(run.cur, { space: "team2027", pids: [5555], verdict: silent, now: T0 + 30 * MIN, ...calm });
  assert(repl.events.map((x) => x.kind).join() === "ended,started" && repl.next?.pids.join() === "5555" && repl.next.misses === 1 && /was replaced by pid 5555/.test(H.hangSay(repl.events[0]!, T0).log), "a new pid: the reported streak ends (replaced) and a new one starts", repl.events.map((x) => x.kind));
  const reord = H.hangStep({ ...first.cur!, pids: [2, 3] }, { space: "team2027", pids: [3, 2], verdict: silent, now: T0 + MIN, ...calm });
  assert(reord.next?.misses === 2 && reord.events.length === 0, "the same pids in another order are the same manager");
  assert(H.hangGone(run.cur).length === 1 && /is gone/.test(H.hangSay(H.hangGone(run.cur)[0]!, T0).log) && H.hangGone(first.cur).length === 0 && H.hangGone(undefined).length === 0, "no manager any more: one line only for a reported streak");
  let threw = false;
  try {
    H.hangStep(undefined, { space: "s", pids: [], verdict: silent, now: T0, ...calm });
  } catch {
    threw = true;
  }
  assert(threw, "hangStep with no pids fails loud (that is hangGone's case)");

  // The report itself.
  const say = H.hangSay(alerts[0]!.e, T0 + 10 * MIN);
  assert(
    say.log === "paw keeper: ✕ team2027: manager pid 93868 hasn't answered the keeper for 10m — 11 probes (last: no answer). Nothing was restarted. When you choose: paw restart --full --space team2027 (bounces every agent in team2027 — your go)",
    "the report's log line names the pid, the span, the probes and the exact command",
    say.log,
  );
  assert(say.notify?.title === "paw: team2027's manager isn't answering" && /paw restart --full --space team2027$/.test(say.notify.body) && /Nothing was restarted/.test(say.notify.body), "the notification names the command too", say.notify);
  assert(H.sustained({ since: T0, misses: 10, calmMisses: 10 }, T0 + 10 * MIN) && !H.sustained({ since: T0, misses: 10, calmMisses: 9 }, T0 + 10 * MIN), "sustained: the 10 / 10m boundary");
  assert(H.liveHang(run.cur, run.cur!.lastProbe + H.HANG_STALE_MS) === run.cur && H.liveHang(run.cur, run.cur!.lastProbe + H.HANG_STALE_MS + 1) === undefined && H.liveHang(first.cur, T0) === undefined, "liveHang: only a REPORTED record the keeper still keeps");
  assert(H.spanText(11 * 86_400_000) === "11d" && H.spanText(3 * 3_600_000) === "3h" && H.spanText(45_000) === "45s", "spanText says days past 48h");
}

console.log("record file");
{
  const s: HangState = { v: 1, space: "rec", pids: [7], since: T0, lastProbe: T0, misses: 1, calmMisses: 1, why: "no answer", load: 1, cores: 8 };
  H.writeHangState(s);
  assert(JSON.stringify(H.readHangState("rec")) === JSON.stringify(s), "write → read round-trips");
  writeFileSync(H.hangStatePath("rec"), "{bad");
  await throwsAsync(() => H.readHangState("rec"), /not JSON .* delete it to reset/, "a malformed record fails loud, naming the reset");
  writeFileSync(H.hangStatePath("rec"), JSON.stringify({ ...s, space: "other" }));
  await throwsAsync(() => H.readHangState("rec"), /unexpected shape/, "a record for another space is refused");
  H.clearHangState("rec");
  assert(H.readHangState("rec") === undefined && !existsSync(H.hangStatePath("rec")), "clear removes it");
}

console.log("classifyMiss");
{
  const v = (e: string | undefined) => JSON.stringify(W.classifyMiss(e));
  assert(v("no manager answered on the endpoint rails (no-responders: x)") === JSON.stringify({ kind: "silent", why: "no manager answered" }), "no responders → silent");
  assert(v("timeout") === JSON.stringify({ kind: "silent", why: "no answer" }) && v("deadline-exceeded: describe") === JSON.stringify({ kind: "silent", why: "no answer" }), "a timeout / resolve deadline → silent");
  assert(v("connect ECONNREFUSED 127.0.0.1:4222") === JSON.stringify({ kind: "unreachable", why: "connection refused" }), "connection refused → unreachable (the broker, not the manager)");
  assert(v("Authorization Violation") === JSON.stringify({ kind: "unreachable", why: "rejected credentials" }), "rejected credentials → unreachable");
  assert(W.classifyMiss(undefined).kind === "silent" && W.classifyMiss("").kind === "silent", "a refusal with no text is still a miss");
}

console.log("probe: hard cap against a fake manager");
{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const deps = (ps: () => Promise<{ ok: boolean; error?: string }>, broker: () => Promise<true | string> = async () => true): import("../src/hangwatch.ts").ProbeDeps => ({ broker, ps, capMs: 1000 });
  const timed = async (f: () => Promise<ProbeVerdict>) => {
    const t0 = Date.now();
    const v = await f();
    return { v, ms: Date.now() - t0 };
  };
  let r = await timed(() => W.probeManager("s", "nats://x", deps(() => new Promise(() => {}))));
  assert(r.v.kind === "silent" && (r.v as { why: string }).why === "no answer in 1s" && r.ms < 1400, "a manager that NEVER answers: silent at the cap, not a second later", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => (await sleep(400), { ok: true }))));
  assert(r.v.kind === "answered" && r.ms < 1000, "a manager that answers LATE but inside the cap: answered", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => (await sleep(1500), { ok: true }))));
  assert(r.v.kind === "silent" && r.ms < 1400, "a manager that answers after the cap: a miss (the tick moved on)", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => (await sleep(1200), Promise.reject(new Error("late boom"))))));
  await sleep(400); // the late rejection lands here: it must not be an unhandled one (this process would die)
  assert(r.v.kind === "silent", "a rejection after the cap is swallowed, not an unhandled rejection");
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => ({ ok: true }), () => new Promise(() => {}))));
  assert(r.v.kind === "unreachable" && (r.v as { why: string }).why === "no answer from the broker in 1s", "a broker check that hangs: unreachable at the cap (never a manager miss)", r);
  let asked = 0;
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => (asked++, { ok: true }), async () => "connection refused")));
  assert(r.v.kind === "unreachable" && asked === 0, "a broker that refuses: unreachable, the manager is never asked", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => ({ ok: false, error: "no manager answered on the endpoint rails (503)" }))));
  assert(r.v.kind === "silent", "no responders from the manager: silent", r);
}

console.log("probe: the real broker check against a fake broker on a socket");
{
  const listen = (onConn: (s: import("node:net").Socket) => void) =>
    new Promise<{ srv: Server; port: number }>((res) => {
      const srv = createServer(onConn);
      srv.listen(0, "127.0.0.1", () => res({ srv, port: (srv.address() as { port: number }).port }));
    });
  const greet = await listen((s) => s.write(`INFO {"server_id":"fake","version":"2.10.0","tls_required":false}\r\n`));
  assert((await W.realProbeDeps.broker(`nats://127.0.0.1:${greet.port}`)) === true, "a broker that greets with INFO answers");
  greet.srv.close();
  const closed = await listen(() => {});
  const port = closed.port;
  await new Promise((r) => closed.srv.close(r));
  assert((await W.realProbeDeps.broker(`nats://127.0.0.1:${port}`)) === "connection refused", "nothing listening: connection refused");
}

console.log("sweep");
{
  const home = process.env.PAW_HOME!;
  let clock = T0;
  const logs: string[] = [];
  const notes: string[] = [];
  const verdicts = new Map<string, ProbeVerdict | Error>();
  const base = {
    now: () => clock,
    load: () => 2,
    cores: 10,
    home,
    server: (s: string) => `nats://fake/${s}`,
    probe: async (s: string) => {
      const v = verdicts.get(s);
      if (v instanceof Error) throw v;
      if (!v) throw new Error(`no verdict for ${s}`);
      return v;
    },
    notify: (title: string, body: string) => void notes.push(`${title} | ${body}`),
    log: (l: string) => void logs.push(l),
  };
  // b: no manager any more, but a REPORTED streak on disk → one "gone" line, record dropped.
  H.writeHangState({ v: 1, space: "b", pids: [222], since: T0 - 60 * MIN, lastProbe: T0 - MIN, misses: 60, calmMisses: 60, why: "no answer", load: 1, cores: 10, alertedAt: T0 - 50 * MIN });
  verdicts.set("a", { kind: "silent", why: "no answer" });
  verdicts.set("c", new Error("paw: a bad server"));
  const sweep = () =>
    W.hangwatchSweep({
      ...base,
      spaces: () => ["a", "b", "c"],
      managers: (s) => (s === "a" ? { ours: [111], unknown: [{ pid: 999, why: "paw: can't tell which PAW_HOME" }] } : s === "c" ? { ours: [333], unknown: [] } : { ours: [], unknown: [] }),
    });
  let res = await sweep();
  assert(res.find((x) => x.space === "b")?.events[0]?.kind === "ended" && !existsSync(H.hangStatePath("b")) && logs.some((l) => /b's manager \(pid 222\) is gone/.test(l)), "a reported space with no manager: one 'gone' line, record removed", logs);
  assert(res.find((x) => x.space === "c")?.error === "paw: a bad server" && logs.some((l) => l === "paw keeper: hang watch of c failed: a bad server"), "a failing space is its own log line; the others still ran", logs);
  assert(logs.some((l) => l === "paw keeper: not watching a's manager pid 999 — can't tell which PAW_HOME"), "a manager whose home can't be told is said, never watched");
  assert(H.readHangState("a")?.misses === 1 && logs.some((l) => /a's manager \(pid 111\) didn't answer/.test(l)), "a: the first miss is recorded and logged");
  const n0 = notes.length;
  for (let i = 1; i <= 15; i++) {
    clock = T0 + i * MIN;
    res = await sweep();
  }
  const alerts = logs.filter((l) => l.startsWith("paw keeper: ✕ a:"));
  assert(alerts.length === 1 && notes.length - n0 === 1 && /^paw: a's manager isn't answering \|/.test(notes[n0]!), "16 ticks of silence: ONE report, ONE notification", { alerts, notes });
  // The notifier failing is said, never fatal.
  verdicts.set("a", { kind: "answered", ms: 5 });
  clock = T0 + 16 * MIN;
  const rec = await W.hangwatchSweep({ ...base, spaces: () => ["a"], managers: () => ({ ours: [111], unknown: [] }), notify: () => { throw new Error("no GUI here"); } });
  assert(rec[0]!.events[0]?.kind === "ended" && logs.some((l) => /a's manager \(pid 111\) answers again/.test(l)) && logs.some((l) => /couldn't show the desktop notification \(no GUI here\) — the line above is the report/.test(l)) && !existsSync(H.hangStatePath("a")), "it answers: one recovery line; a notifier that throws is logged", logs.slice(-3));
  // Bounded and concurrent: two spaces whose managers never answer finish together, at the cap.
  const t0 = Date.now();
  const never: import("../src/hangwatch.ts").ProbeDeps = { broker: async () => true, ps: () => new Promise(() => {}), capMs: 800 };
  const out = await W.hangwatchSweep({ ...base, spaces: () => ["x", "y"], managers: () => ({ ours: [1], unknown: [] }), probe: (s, server) => W.probeManager(s, server, never) });
  const took = Date.now() - t0;
  assert(out.every((o) => o.verdict?.kind === "silent") && took < 1300, `two hung managers are probed concurrently, the sweep ends at the cap (${took}ms)`, out);
  H.clearHangState("x");
  H.clearHangState("y");
}

console.log("ownership");
{
  const home = join(ROOT, "p");
  assert(L.managerOwnerHome(`/n/node ${home}/releases/abc/bin/cotald.ts supervise --space s --server nats://x`, undefined) === home, "a release manager's home is its release path");
  const dev = "/n/node /src/paw/bin/cotald.ts supervise --space s --server nats://x";
  assert(L.managerOwnerHome(dev, `${dev} PATH=/bin PAW_HOME=/tmp/t1 X=1`) === "/tmp/t1", "a checkout manager's home is its environment's PAW_HOME");
  assert(L.managerOwnerHome(dev, `${dev} PATH=/bin`) === join(process.env.HOME!, ".paw"), "no PAW_HOME in its env = ~/.paw");
  await throwsAsync(() => L.managerOwnerHome(dev, undefined), /can't tell which PAW_HOME the running manager belongs to/, "an unreadable env fails loud");
  const none = W.ownManagers("hangwatch-no-such-space-xyz");
  assert(none.ours.length === 0 && none.unknown.length === 0, "a space with no manager process: nothing to watch");
}

console.log("readers: problems row, ensure()'s error");
{
  const now = T0 + 60 * MIN;
  const hung: HangState = { v: 1, space: "team2027", pids: [93868], since: T0, lastProbe: now - MIN, misses: 61, calmMisses: 61, why: "no answer", load: 2, cores: 10, alertedAt: T0 + 10 * MIN };
  const input = { space: "team2027", machine: "aleks-macbook", managerDown: false, hung, rows: [], sleep: new Map(), wedges: new Map(), asks: [], gone: new Set<string>(), ownedHere: () => true };
  const ps = P.classify(input, now);
  const p = ps[0];
  assert(ps.length === 1 && p?.reason === "manager-hung" && p.group === "dead" && p.name === "team2027", "a reported hang is one DEAD space row", ps);
  assert(p?.fact === "manager pid 93868 hasn't answered the keeper — 61 probes (last: no answer)" && P.sinceText(p, now) === "since 1h", "its FACT and FOR", { fact: p?.fact, for: p && P.sinceText(p, now) });
  assert(p?.primary?.class === "shown" && p.actions.every((a) => a.key === undefined) && p.primary.cmd === "paw restart --full --space team2027  (bounces every agent in team2027 — your go)", "its command is SHOWN, never bound to a key", p?.actions);
  const text = P.renderProblems({ now, machine: "aleks-macbook", spaces: [{ space: "team2027", remote: true, server: "tls://b", read: "manager-hung" }], notRead: [], problems: ps, errors: [] }, { width: 200, now, tty: false });
  assert(/✕ team2027 \(space\)\s+aleks-macbook\s+manager pid 93868 hasn't answered/.test(text) && text.includes("paw restart --full --space team2027"), "the one-shot shows it as a space row with the command", text);

  let statusCalls = 0;
  const deps = (hang: HangState | undefined) => ({
    now: () => now,
    managerUp: () => true,
    hang: () => hang,
    liveRecord: () => undefined,
    status: async () => (statusCalls++, { rows: [], errors: [] }),
    fleet: async () => ({ agents: {}, orphans: [], other: [], machine: { load: 0, cores: 1 }, measured: true }),
    remote: () => true,
    server: () => "tls://b",
    machine: () => "aleks-macbook",
  });
  let r = await P.collectProblems(["team2027"], deps(hung));
  assert(r.spaces[0]?.read === "manager-hung" && r.problems[0]?.reason === "manager-hung" && statusCalls === 0, "collect: a reported hang is the row, and the hung manager's ps is never waited on", { read: r.spaces[0], statusCalls });
  r = await P.collectProblems(["team2027"], deps({ ...hung, lastProbe: now - H.HANG_STALE_MS - 1 }));
  assert(r.spaces[0]?.read === "ok" && statusCalls === 1, "collect: a record the keeper stopped keeping is not evidence — read as usual");
  const { alertedAt: _a, ...unreported } = hung;
  r = await P.collectProblems(["team2027"], deps(unreported));
  assert(r.spaces[0]?.read === "ok" && statusCalls === 2, "collect: a streak not yet reported is not a row");

  H.writeHangState({ ...hung, space: "gone-mgr", lastProbe: Date.now() });
  assert(P.realDeps.hang("gone-mgr") === undefined, "collect (real deps): a record about a manager process that no longer runs is not shown (after a restart the new pid isn't the hung one)");
  H.clearHangState("gone-mgr");
  H.writeHangState({ ...hung, space: "nt", lastProbe: Date.now() });
  const note = L.keeperHangNote("nt", [93868], Date.now());
  assert(/^ · the keeper: manager pid 93868 hasn't answered the keeper for \S+ — 61 probes \(last: no answer\) — `paw restart --full --space nt` bounces every agent in nt$/.test(note), "ensure()'s error: the keeper's fact + the exact command", note);
  assert(L.keeperHangNote("nt", [1], Date.now()) === "" && L.keeperHangNote("nt", [93868], Date.now() + H.HANG_STALE_MS + 60_000) === "" && L.keeperHangNote("nope", [93868], Date.now()) === "", "ensure()'s error: nothing for another pid, a stale record or none");
  writeFileSync(H.hangStatePath("nt"), "{bad");
  assert(/hang watch record .* is not JSON/.test(L.keeperHangNote("nt", [93868], Date.now())), "ensure()'s error: a malformed record is said, never hidden");
}

rmSync(ROOT, { recursive: true, force: true });
if (failures) {
  console.error(`\n${failures} hang watch check(s) failed`);
  process.exit(1);
}
console.log("\nall hang watch checks passed 🐾");
process.exit(0);
