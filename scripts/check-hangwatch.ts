/**
 * The keeper's hang watch (src/hang-state.ts + src/hangwatch.ts): the streak rules (≥10 min of silence with
 * at least 3 calm misses, judged on time — a slow keeper's few ticks still report; a starved host's misses
 * don't count but 2h at any load does, an unreachable broker says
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

  // 1/min, calm: the report waits for the span — +10m, the 11th probe, never earlier.
  const run = drive(undefined, minutes(T0, 21));
  const alerts = run.events.filter((x) => x.e.kind === "alert");
  assert(alerts.length === 1 && alerts[0]!.at === T0 + 10 * MIN, "calm misses over ≥10m → reported exactly once, at +10m", alerts.map((a) => (a.at - T0) / MIN));
  assert(run.cur?.alertedAt === T0 + 10 * MIN && run.cur.misses === 21, "the record keeps counting after the report and remembers it", run.cur);
  const early = drive(undefined, minutes(T0, 10).map((t, i) => ({ ...t, at: T0 + i * 1000 })));
  assert(early.cur?.calmMisses === 10 && !early.events.some((x) => x.e.kind === "alert"), "10 misses in 10s (a fast loop) are not 10 minutes — no report");

  // Time, not ticks (chaos B8): a hang that also slows the keeper — each tick pays the hung manager's timeouts,
  // then a lock queue, then a 3-minute gap with no tick at all — still reports once the span is 10 minutes.
  const slow = drive(undefined, [0, 80, 160, 240, 420, 500, 580, 660, 740].map((s) => ({ at: T0 + s * 1000 })));
  const sa = slow.events.filter((x) => x.e.kind === "alert");
  assert(sa.length === 1 && sa[0]!.at === T0 + 660_000 && slow.cur?.misses === 9, "a slow keeper (80s ticks, a 3-min gap): ONE report at the first probe past 10 min, the 8th", sa.map((a) => (a.at - T0) / 1000));
  const sparse = drive(undefined, [{ at: T0 }, { at: T0 + 4 * MIN }, { at: T0 + 7 * MIN }, { at: T0 + 10 * MIN }, { at: T0 + 13 * MIN }]);
  const spa = sparse.events.filter((x) => x.e.kind === "alert");
  assert(spa.length === 1 && spa[0]!.at === T0 + 10 * MIN, "3+ calm misses spanning 10 min with 3-minute keeper gaps → one report", spa.map((a) => (a.at - T0) / MIN));
  const two = drive(undefined, [{ at: T0 }, { at: T0 + 30 * MIN }]);
  assert(!two.events.some((x) => x.e.kind === "alert") && two.cur?.calmMisses === 2, "two misses half an hour apart are under the probe floor — no report");
  const third = drive(two.cur, [{ at: T0 + 31 * MIN }]);
  assert(third.events.filter((x) => x.e.kind === "alert").length === 1, "the third calm miss of a ≥10-min streak reports it");

  // A starved host (load1 ≥ 2×cores): misses don't count toward the ten…
  const starvedRun = drive(undefined, minutes(T0, 119, { load: hot }));
  assert(starvedRun.cur?.calmMisses === 0 && starvedRun.cur.misses === 119 && !starvedRun.events.some((x) => x.e.kind === "alert"), "≤2h of misses on a starved host: no report", starvedRun.cur);
  // …but 2h at any load is hung too, and the report names the load.
  const twoH = drive(starvedRun.cur, [{ at: T0 + 120 * MIN, load: hot }]);
  const a2 = twoH.events.find((x) => x.e.kind === "alert");
  assert(!!a2 && /Host load is 30\/10 — a restart won't fix starvation/.test(H.hangSay(a2.e, T0 + 120 * MIN).log), "2h of misses at ANY load is reported, naming the load", a2 && H.hangSay(a2.e, T0 + 120 * MIN).log);
  // Interleaved: starved misses neither count nor end the streak, and never raise the report — the first CALM
  // probe past 10 min does.
  const mixed = drive(undefined, [...minutes(T0, 5), ...minutes(T0 + 5 * MIN, 10, { load: hot }), ...minutes(T0 + 15 * MIN, 5)]);
  const ma = mixed.events.filter((x) => x.e.kind === "alert");
  assert(ma.length === 1 && ma[0]!.at === T0 + 15 * MIN && mixed.cur?.misses === 20 && mixed.cur.calmMisses === 10, "starved misses in the middle neither count, end the streak nor raise the report", ma.map((a) => (a.at - T0) / MIN));
  const hotOnly = drive(undefined, [...minutes(T0, 3), ...minutes(T0 + 3 * MIN, 30, { load: hot })]);
  assert(!hotOnly.events.some((x) => x.e.kind === "alert") && hotOnly.cur?.calmMisses === 3, "3 calm misses then 30 min of starved ones: no report while the host stays starved");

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
  assert(
    H.sustained({ since: T0, misses: 3, calmMisses: 3 }, T0 + 10 * MIN, true) &&
      !H.sustained({ since: T0, misses: 3, calmMisses: 2 }, T0 + 10 * MIN, true) &&
      !H.sustained({ since: T0, misses: 30, calmMisses: 30 }, T0 + 10 * MIN - 1, true) &&
      !H.sustained({ since: T0, misses: 3, calmMisses: 3 }, T0 + 10 * MIN, false),
    "sustained: the 3 calm / 10m boundary, raised only by a calm probe",
  );
  assert(H.sustained({ since: T0, misses: 10, calmMisses: 0 }, T0 + 120 * MIN, false) && !H.sustained({ since: T0, misses: 9, calmMisses: 0 }, T0 + 120 * MIN, false), "sustained: the starved bound, 10 misses over 2h at any load");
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

console.log("classifyMiss: only cotal's EP_UNANSWERED marker is silence");
{
  type Reply = Omit<import("../src/hangwatch.ts").ProbeReply, "ok">;
  const v = (r: Reply) => W.classifyMiss(r);
  const marked = (command: string, code: string, error: string): Reply => ({ error: `no manager answered on the endpoint rails (${code}: ${error})`, code, unanswered: { command } });
  assert(JSON.stringify(v(marked("ps", "deadline-exceeded", "no reply within 10000ms"))) === JSON.stringify({ kind: "silent", why: "no answer to ps" }), "the marker: the ps itself unanswered to its deadline → silent");
  assert(JSON.stringify(v(marked("describe", "deadline-exceeded", "no describe reply from manager within 10000ms on the ep rail"))) === JSON.stringify({ kind: "silent", why: "no answer to the describe" }), "the marker: the describe resolving it unanswered → silent");
  assert(JSON.stringify(v(marked("describe", "unavailable", "no responders"))) === JSON.stringify({ kind: "silent", why: "no responder on its rails" }), "the marker: no responder on the manager's rails → silent");
  assert(v(marked("ps", "internal", "x")).kind === "unknown", "the marker with a code that is no timeout or no-responder → unknown", v(marked("ps", "internal", "x")));
  const unmarked: Array<[string, Reply]> = [
    ["a reply the manager sent with an error ({ok:false})", { error: "internal: ps failed", code: "internal" }],
    ["a contract mismatch", { error: "contract-mismatch: pinned digests a/b do not match the served contract c/d", code: "contract-mismatch" }],
    ["not-found", { error: "not-found: no command ps", code: "not-found" }],
    ["deadline-exceeded WITHOUT the marker (raised where something answered)", { error: "deadline-exceeded: a reply arrived after the deadline", code: "deadline-exceeded" }],
    ["unavailable WITHOUT the marker", { error: "unavailable: the endpoint is draining", code: "unavailable" }],
    ["a bare timeout from no producer that marks it", { error: "timeout" }],
    ["paw's own resolve error", { error: 'paw: no manager of this machine has registered in remote space "team2027" yet (no instance identity under /x) — refusing …' }],
    ["an empty error", { error: "" }],
    ["no error at all", {}],
  ];
  for (const [what, r] of unmarked) assert(v(r).kind === "unknown", `${what} → unknown, never silent`, v(r));
  assert(
    (v(unmarked[6]![1]) as { why: string }).why === 'no manager of this machine has registered in remote space "team2027" yet — an error, not silence',
    "paw's own error: its first clause, never `paw`",
    v(unmarked[6]![1]),
  );
  assert(JSON.stringify(v({ error: "connect ECONNREFUSED 127.0.0.1:4222" })) === JSON.stringify({ kind: "unreachable", why: "connection refused" }), "connection refused → unreachable (the broker, not the manager)");
  assert(JSON.stringify(v({ error: "Authorization Violation" })) === JSON.stringify({ kind: "blind", why: "rejected credentials" }), "rejected credentials after the broker answered → blind (the watch can't judge), never unreachable");
  assert(
    JSON.stringify(v({ error: 'Permissions Violation for Publish to "ep.inst.x.y.ps"' })) === JSON.stringify({ kind: "blind", why: "rejected credentials" }) && JSON.stringify(v({ error: "user authentication expired" })) === JSON.stringify({ kind: "blind", why: "rejected credentials" }),
    "a permission / expired-auth refusal on the rail → blind",
  );
}

console.log("a manager that answers with an error is never reported hung");
{
  // 25 minutes of a probe whose ps the manager ANSWERS with an error (no marker): no streak, no report — and the blind
  // record says the watch couldn't judge it after 2h. (Before: each such probe was a silent miss, reported at 10 min.)
  const answering: import("../src/hangwatch.ts").ProbeDeps = { broker: async () => true, ps: async () => ({ ok: false, error: "internal: ps failed", code: "internal" }), capMs: 1000 };
  const verdict = await W.probeManager("s", "nats://x", answering);
  assert(verdict.kind === "unknown", "the probe's verdict on an error reply is unknown", verdict);
  const run = drive(undefined, minutes(T0, 25, { verdict }));
  assert(run.cur === undefined && run.events.length === 0, "25 minutes of error replies: no streak, no report", run);
  const mid = drive(undefined, [...minutes(T0, 3), ...minutes(T0 + 3 * MIN, 20, { verdict })]);
  assert(mid.cur?.misses === 3 && mid.events.every((e) => e.e.kind === "started"), "error replies mid-streak neither count nor end it", mid.cur);
  let b: import("../src/hang-state.ts").BlindState | undefined;
  const told: string[] = [];
  for (let t = 0; t <= 121; t++) {
    const r = H.blindStep(b, { space: "s", verdict, now: T0 + t * MIN });
    b = r.next;
    for (const e of r.events) told.push(H.blindSay(e, T0 + t * MIN).log);
  }
  assert(told.length === 1 && /can't watch s's manager: the keeper's probe fails without an answer \(internal — an error, not silence\) for 2h/.test(told[0]!), "2h of error replies: the blind watch is said once", told);
}

console.log("the keeper tick's control handle (review of fix/mailbox-load, finding A6)");
{
  // Constructing a handle dials nothing: a port nobody listens on, never 127.0.0.1:4222.
  const G = await import("../src/global.ts");
  const C = await import("../src/control.ts");
  const srv = "nats://127.0.0.1:1";
  const t = await G.tickControl("hw-tick", srv);
  assert([...(t.commands ?? [])].sort().join() === "despawn,inspect,ps", "the tick's shared handle resolves only the commands the tick sends (ps, inspect, despawn) — the probe never pays a full resolve", t.commands);
  assert((await G.tickControl("hw-tick", srv)) === t, "…and is ONE handle per space for the whole tick");
  const whole = await C.sharedManagerControl("hw-tick", srv);
  assert(whole !== t && whole.commands === undefined, "a holder that wants the whole surface gets its own shared handle, never the tick's narrowed one");
  await C.closeSharedManagerControls();
}

console.log("probe: hard cap against a fake manager");
{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const deps = (ps: () => Promise<import("../src/hangwatch.ts").ProbeReply>, broker: () => Promise<true | string> = async () => true): import("../src/hangwatch.ts").ProbeDeps => ({ broker, ps, capMs: 1000 });
  const timed = async (f: () => Promise<ProbeVerdict>) => {
    const t0 = Date.now();
    const v = await f();
    return { v, ms: Date.now() - t0 };
  };
  // A real ps ends by its own deadlines (resolve + ps, 20s, under the 30s cap): one still running at the cap is paw's side stuck.
  let r = await timed(() => W.probeManager("s", "nats://x", deps(() => new Promise(() => {}))));
  assert(r.v.kind === "unknown" && /didn't finish in 1s/.test((r.v as { why: string }).why) && r.ms < 1400, "a ps that NEVER returns: no verdict at the cap, not a second later — not the manager's silence", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => (await sleep(400), { ok: true }))));
  assert(r.v.kind === "answered" && r.ms < 1000, "a manager that answers LATE but inside the cap: answered", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => (await sleep(1500), { ok: true }))));
  assert(r.v.kind === "unknown" && r.ms < 1400, "a ps that returns after the cap: no verdict (the tick moved on)", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => (await sleep(1200), Promise.reject(new Error("late boom"))))));
  await sleep(400); // the late rejection lands here: it must not be an unhandled one (this process would die)
  assert(r.v.kind === "unknown", "a rejection after the cap is swallowed, not an unhandled rejection");
  const miss = async (): Promise<import("../src/hangwatch.ts").ProbeReply> => ({ ok: false, error: "no manager answered on the endpoint rails (deadline-exceeded: no reply)", code: "deadline-exceeded", unanswered: { command: "ps" } });
  r = await timed(() => W.probeManager("s", "nats://x", deps(miss, () => new Promise(() => {}))));
  assert(r.v.kind === "unreachable" && (r.v as { why: string }).why === "no answer from the broker in 1s", "a miss whose broker check hangs: unreachable at the cap (never a manager miss)", r);
  let dialled = 0;
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => ({ ok: true }), async () => (dialled++, true))));
  assert(r.v.kind === "answered" && dialled === 0, "a manager that answers: answered, and the broker is never dialled raw (no TLS-EOF probe per tick)", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(miss, async () => "connection refused")));
  assert(r.v.kind === "unreachable" && (r.v as { why: string }).why === "connection refused", "a miss with a broker that refuses: unreachable — the miss says nothing about the manager", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => ({ ok: false, error: "no manager answered on the endpoint rails (unavailable: no responders)", code: "unavailable", unanswered: { command: "ps" } }))));
  assert(r.v.kind === "silent", "no responders from the manager (the marker): silent", r);
  r = await timed(() => W.probeManager("s", "nats://x", deps(async () => ({ ok: false, error: "no manager answered on the endpoint rails (deadline-exceeded: no reply)", code: "deadline-exceeded", unanswered: { command: "ps" } }))));
  assert(r.v.kind === "silent", "a ps unanswered to its deadline (the marker): silent", r);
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
  const told: string[] = [];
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
    tell: async (s: string, server: string, text: string) => (told.push(`${s} ${server} ${text}`), [{ id: "local.MB", name: "aleks-macbook" }, { id: "local.MINI", name: "aleks-mac-mini" }]),
    machine: () => "aleks-mac-mini",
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
  const sil = W.silentSpaces(res);
  assert(sil.size === 1 && sil.get("a") === "no answer", "silentSpaces: only the space whose manager was silent (not gone, not failed) — the tick's other-space sweeps skip it", [...sil]);
  assert(W.silentSpaces([{ space: "u", verdict: { kind: "unreachable", why: "no route" }, events: [] }, { space: "k", verdict: { kind: "answered", ms: 3 }, events: [] }, { space: "s", events: [], skipped: true }]).size === 0, "silentSpaces: an unreachable broker, an answer or a skipped sweep is never silent");
  const n0 = notes.length;
  for (let i = 1; i <= 15; i++) {
    clock = T0 + i * MIN;
    res = await sweep();
  }
  const alerts = logs.filter((l) => l.startsWith("paw keeper: ✕ a:"));
  assert(alerts.length === 1 && notes.length - n0 === 1 && /^paw: a's manager isn't answering \|/.test(notes[n0]!), "16 ticks of silence: ONE report, ONE notification", { alerts, notes });
  assert(
    told.length === 1 && /^a nats:\/\/fake\/a ✕ a's manager on aleks-mac-mini isn't answering: manager pid 111 hasn't answered the keeper for 10m — 11 probes \(last: no answer\)\. Nothing was restarted\. When you choose, on aleks-mac-mini: `paw restart --full --space a`/.test(told[0]!),
    "…and ONE mesh report to the human peers, naming the machine and the command (the mini's hang reaches the mac)",
    told,
  );
  assert(logs.filter((l) => l === 'paw keeper: the report reached aleks-macbook, aleks-mac-mini on the mesh (as "keeper")').length === 1, "who the mesh report reached is one log line");
  const toldRec = H.readHangState("a")?.told;
  assert(toldRec?.desktop?.at !== undefined && toldRec.mesh?.at !== undefined, "the record says both channels landed", toldRec);
  // The notifier failing is said, never fatal.
  verdicts.set("a", { kind: "answered", ms: 5 });
  clock = T0 + 16 * MIN;
  const rec = await W.hangwatchSweep({ ...base, spaces: () => ["a"], managers: () => ({ ours: [111], unknown: [] }), notify: () => { throw new Error("no GUI here"); } });
  assert(rec[0]!.events[0]?.kind === "ended" && logs.some((l) => /a's manager \(pid 111\) answers again/.test(l)) && logs.some((l) => /couldn't send the desktop notification of that \(no GUI here\) — the line above is the report/.test(l)) && !existsSync(H.hangStatePath("a")), "it answers: one recovery line; a notifier that throws is logged", logs.slice(-3));
  assert(told.length === 2 && /^a nats:\/\/fake\/a ✓ on aleks-mac-mini: a's manager \(pid 111\) answers again/.test(told[1]!), "the end goes to the mesh too, once", told);
  // Bounded and concurrent: two spaces whose probes never return finish together, at the cap (no verdict: a ps past
  // its own deadlines is paw's side stuck, not the manager's silence).
  const t0 = Date.now();
  const never: import("../src/hangwatch.ts").ProbeDeps = { broker: async () => true, ps: () => new Promise(() => {}), capMs: 800 };
  const out = await W.hangwatchSweep({ ...base, spaces: () => ["x", "y"], managers: () => ({ ours: [1], unknown: [] }), probe: (s, server) => W.probeManager(s, server, never) });
  const took = Date.now() - t0;
  assert(out.every((o) => o.verdict?.kind === "unknown") && took < 1300, `two probes that never return run concurrently, the sweep ends at the cap (${took}ms)`, out);
  H.clearHangState("x");
  H.clearHangState("y");
}

console.log("delivery: retried until it lands, never repeated");
{
  const home = process.env.PAW_HOME!;
  let clock = T0;
  const logs: string[] = [];
  const shown: string[] = [];
  const told: string[] = [];
  let notifyFails = 0;
  let tellFails = 0;
  let verdict: ProbeVerdict = silent;
  const run = (o: Partial<import("../src/hangwatch.ts").SweepDeps> = {}) =>
    W.hangwatchSweep({
      now: () => clock,
      load: () => 2,
      cores: 10,
      home,
      spaces: () => ["d"],
      managers: () => ({ ours: [444], unknown: [] }),
      server: () => "tls://b",
      probe: async () => verdict,
      notify: (t) => {
        if (notifyFails > 0) {
          notifyFails--;
          throw new Error("osascript failed: timed out");
        }
        shown.push(t);
      },
      tell: async (_s, _server, text) => {
        if (tellFails > 0) {
          tellFails--;
          throw new Error("no human peer is online on the mesh");
        }
        told.push(text);
        return [{ id: "local.MB", name: "aleks-macbook" }];
      },
      machine: () => "aleks-mac-mini",
      log: (l) => void logs.push(l),
      ...o,
    });
  // A notifier that fails for the first 15 ticks of the report, a mesh with nobody on it for 3.
  for (let i = 0; i <= 10; i++) {
    clock = T0 + i * MIN;
    if (i === 10) {
      notifyFails = 15;
      tellFails = 3;
    }
    await run();
  }
  for (let i = 11; i <= 40; i++) {
    clock = T0 + i * MIN;
    await run();
  }
  assert(shown.length === 1 && told.length === 1, "a failing notifier and an empty mesh are retried each tick: each lands exactly once", { shown, told });
  assert(logs.filter((l) => l.startsWith("paw keeper: ✕ d:")).length === 1, "the ✕ log line stays one per streak");
  assert(
    logs.filter((l) => /couldn't send the desktop notification for d \(osascript failed: timed out\) — retrying each tick, up to 30 times/.test(l)).length === 1 &&
      logs.filter((l) => /couldn't send the mesh report for d/.test(l)).length === 1,
    "each channel's first failure is one log line, the retries are quiet",
    logs.filter((l) => /couldn't/.test(l)),
  );
  const rec = H.readHangState("d");
  assert(rec?.told?.desktop?.tries === 16 && rec.told.desktop.at === T0 + 25 * MIN && rec.told.mesh?.tries === 4, "the record keeps the tries and when each landed", rec?.told);

  // A try whose publish may have landed (B8: both humans got the report, then the tell failed its cap) is retried
  // under the SAME message id per human, so the broker stores one report.
  H.clearHangState("d");
  const idsSeen: string[][] = [];
  let capFails = 1;
  const capTell = async (_s: string, _server: string, _text: string, ids: Record<string, string>) => {
    ids["local.HUMAN1"] ??= `id-${idsSeen.length}`;
    idsSeen.push(Object.values(ids));
    if (capFails-- > 0) throw new Error("no answer from the mesh in 20s");
    return [{ id: "local.HUMAN1", name: "you" }];
  };
  for (let i = 0; i <= 12; i++) {
    clock = T0 + i * MIN;
    await run({ tell: capTell });
  }
  assert(idsSeen.length === 2 && idsSeen[0].join() === "id-0" && idsSeen[1].join() === "id-0", "a mesh report retried after a failed try reuses its message id", idsSeen);
  assert(H.readHangState("d")?.told?.mesh?.at !== undefined && H.readHangState("d")?.told?.mesh?.ids === undefined, "the ids go once it lands", H.readHangState("d")?.told);

  // The end goes to every peer the report reached, on the roster then or not (chaos B8 `2-no-recovery`, seed
  // 1010885373: the report reached observer + you, the end — read off a roster without the observer — only you).
  H.clearHangState("d");
  const alsoSeen: Array<Array<{ id: string; name: string }>> = [];
  const rosterTell = (roster: Array<{ id: string; name: string }>) => async (_s: string, _server: string, _text: string, _ids: Record<string, string>, also: Array<{ id: string; name: string }>) => {
    alsoSeen.push(also);
    return W.withPeers(roster, also);
  };
  for (let i = 0; i <= 11; i++) {
    clock = T0 + i * MIN;
    await run({ tell: rosterTell([{ id: "o.OBS", name: "observer" }, { id: "local.YOU", name: "you" }]) });
  }
  assert(JSON.stringify(H.readHangState("d")?.told?.mesh?.to) === JSON.stringify({ "o.OBS": "observer", "local.YOU": "you" }), "a landed mesh report records who it reached", H.readHangState("d")?.told);
  logs.length = 0;
  verdict = { kind: "answered", ms: 3 };
  clock = T0 + 12 * MIN;
  await run({ tell: rosterTell([{ id: "local.YOU", name: "you" }]) });
  verdict = silent;
  assert(alsoSeen.length === 2 && alsoSeen[0].length === 0 && JSON.stringify(alsoSeen[1]) === JSON.stringify([{ id: "o.OBS", name: "observer" }, { id: "local.YOU", name: "you" }]), "the end is sent to the report's recipients (the report itself to the roster only)", alsoSeen);
  assert(logs.some((l) => l === `paw keeper: its end reached you, observer on the mesh (as "keeper")`), "the end reaches the observer that left the roster", logs);
  assert(JSON.stringify(W.withPeers([{ id: "a", name: "you" }], [{ id: "a", name: "you" }, { id: "b", name: "observer" }])) === JSON.stringify([{ id: "a", name: "you" }, { id: "b", name: "observer" }]), "withPeers adds each peer once");

  // A mesh that never takes it: given up after TELL_TRIES, said once; a non-silent verdict doesn't spend a try.
  H.clearHangState("d");
  logs.length = 0;
  told.length = 0;
  tellFails = 1_000;
  for (let i = 0; i <= 10; i++) {
    clock = T0 + i * MIN;
    await run();
  }
  verdict = { kind: "unreachable", why: "no route" };
  for (let i = 11; i <= 20; i++) {
    clock = T0 + i * MIN;
    await run();
  }
  assert(H.readHangState("d")?.told?.mesh?.tries === 1, "the mesh isn't tried while the broker doesn't answer (no try spent)", H.readHangState("d")?.told);
  verdict = silent;
  for (let i = 21; i <= 70; i++) {
    clock = T0 + i * MIN;
    await run();
  }
  assert(H.readHangState("d")?.told?.mesh?.tries === H.TELL_TRIES && logs.filter((l) => /gave up on the mesh report for d after 30 tries \(last: no human peer is online on the mesh\)/.test(l)).length === 1, "a channel that never lands: given up after 30 tries, one line", logs.filter((l) => /mesh/.test(l)));
  tellFails = 0;
  verdict = { kind: "answered", ms: 3 };
  clock = T0 + 71 * MIN;
  await run();
  assert(told.length === 0 && logs.some((l) => /d's manager \(pid 444\) answers again/.test(l)), "its end goes only where the report landed (desktop), not to the mesh it never reached", told);
  verdict = silent;
  H.clearHangState("d");
}

console.log("a listing that failed is never 'gone'");
{
  const home = process.env.PAW_HOME!;
  const logs: string[] = [];
  const notes: string[] = [];
  const reported: HangState = { v: 1, space: "e", pids: [555, 556], since: T0, lastProbe: T0 + 20 * MIN, misses: 20, calmMisses: 20, why: "no answer", load: 1, cores: 10, alertedAt: T0 + 10 * MIN, told: { desktop: { at: T0 + 10 * MIN, tries: 1 } } };
  H.writeHangState(reported);
  const base = { now: () => T0 + 21 * MIN, load: () => 2, cores: 10, home, spaces: () => ["e"], server: () => "nats://x", probe: async () => silent, notify: (t: string) => void notes.push(t), tell: async () => [], machine: () => "m", log: (l: string) => void logs.push(l) };
  let r = await W.hangwatchSweep({ ...base, managers: () => ({ ours: [], unknown: [{ pid: 555, why: "ps of pid 555 was stopped by SIGTERM (over 5s)" }, { pid: 556, why: "ps of pid 556 was stopped by SIGTERM (over 5s)" }] }) });
  assert(r[0]!.events.length === 0 && notes.length === 0 && JSON.stringify(H.readHangState("e")) === JSON.stringify(reported), "a ps that timed out for the hung pids: no 'gone', no notification, the record untouched", { events: r[0]!.events, notes });
  r = await W.hangwatchSweep({ ...base, managers: () => ({ ours: [555], unknown: [{ pid: 556, why: "ps of pid 556 failed (EAGAIN)" }] }) });
  assert(r[0]!.events.length === 0 && H.readHangState("e")?.pids.join() === "555,556" && logs.some((l) => /hang watch of e skipped this tick — couldn't look at pid 556; the record is kept/.test(l)), "one pid of the streak unlistable: not 'replaced' either — the tick is skipped, said", logs.slice(-2));
  r = await W.hangwatchSweep({ ...base, managers: () => { throw new Error("couldn't list e's manager processes (pgrep stopped by SIGTERM, over 5s)"); } });
  assert(r[0]!.error !== undefined && H.readHangState("e") !== undefined && notes.length === 0, "a pgrep that failed: the space's error line, the record kept");

  // The real listing: a fake `ps`/`pgrep` that fail are errors, never "exited".
  const bin = join(ROOT, "fakebin");
  const { mkdirSync, chmodSync } = await import("node:fs");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "ps"), "#!/bin/sh\necho 'ps: boom' >&2\nexit 2\n");
  writeFileSync(join(bin, "pgrep"), "#!/bin/sh\necho 'pgrep: boom' >&2\nexit 3\n");
  chmodSync(join(bin, "ps"), 0o755);
  chmodSync(join(bin, "pgrep"), 0o755);
  const realPath = process.env.PATH;
  const gone = W.ownManagers("e", home, () => [99_999_991]);
  assert(gone.ours.length === 0 && gone.unknown.length === 0, "a pid the real ps says doesn't exist: exited (not unknown)", gone);
  process.env.PATH = `${bin}:${realPath}`;
  try {
    const failed = W.ownManagers("e", home, () => [process.pid]);
    assert(failed.ours.length === 0 && failed.unknown.length === 1 && /ps of pid \d+ exited 2: ps: boom/.test(failed.unknown[0]!.why), "a ps that fails: the pid is UNKNOWN with the reason, never dropped as exited", failed);
    await throwsAsync(() => W.listManagerPids("e"), /couldn't list e's manager processes \(pgrep exited 3: pgrep: boom\)/, "a pgrep that fails throws, never []");
  } finally {
    process.env.PATH = realPath;
  }
  assert(W.listManagerPids("hangwatch-no-such-space-xyz").length === 0, "a pgrep that matches nothing is [] (exit 1)");
  H.clearHangState("e");
}

console.log("one sweep per space at a time");
{
  const home = process.env.PAW_HOME!;
  const notes: string[] = [];
  H.writeHangState({ v: 1, space: "f", pids: [666], since: T0, lastProbe: T0 + 9 * MIN, misses: 10, calmMisses: 9, why: "no answer", load: 1, cores: 10 });
  const sweepF = () =>
    W.hangwatchSweep({
      now: () => T0 + 10 * MIN,
      load: () => 2,
      cores: 10,
      home,
      spaces: () => ["f"],
      managers: () => ({ ours: [666], unknown: [] }),
      server: () => "nats://x",
      probe: () => new Promise((r) => setTimeout(() => r(silent), 300)),
      notify: (t) => void notes.push(t),
      tell: async () => [{ id: "local.YOU", name: "you" }],
      machine: () => "m",
      log: () => {},
    });
  const [a, b] = await Promise.all([sweepF(), sweepF()]);
  const rs = [a![0]!, b![0]!];
  assert(rs.filter((r) => r.skipped).length === 1 && rs.filter((r) => r.events.some((e) => e.kind === "alert")).length === 1 && notes.length === 1, "two sweeps at once: one runs, one is skipped — ONE alert, ONE notification", { rs, notes });
  assert(H.readHangState("f")?.misses === 11 && !existsSync(join(home, "spaces", "f", "hangwatch.lock")), "no lost increment; the lock is released", H.readHangState("f"));
  H.clearHangState("f");
}

console.log("an unreadable record and a blind watch are said once");
{
  const home = process.env.PAW_HOME!;
  const logs: string[] = [];
  const notes: string[] = [];
  let clock = T0;
  let verdict: ProbeVerdict = { kind: "blind", why: "rejected credentials" };
  const run = () =>
    W.hangwatchSweep({
      now: () => clock,
      load: () => 2,
      cores: 10,
      home,
      spaces: () => ["g"],
      managers: () => ({ ours: [777], unknown: [] }),
      server: () => "nats://x",
      probe: async () => verdict,
      notify: (t, body) => void notes.push(`${t} | ${body}`),
      tell: async () => [{ id: "local.YOU", name: "you" }],
      machine: () => "m",
      log: (l) => void logs.push(l),
    });
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(home, "spaces", "g"), { recursive: true });
  writeFileSync(H.hangStatePath("g"), "{trunc");
  await run();
  const moved = logs.filter((l) => /hang watch record .*hangwatch\.json is not JSON .* moved it to .*hangwatch\.json\.corrupt-\d+; the hang watch of g starts fresh/.test(l));
  assert(moved.length === 1 && notes.length === 1 && /hang watch record was unreadable/.test(notes[0]!) && !existsSync(H.hangStatePath("g")), "a truncated record: moved aside, said once (log + desktop)", { logs, notes });
  for (let i = 1; i <= 121; i++) {
    clock = T0 + i * MIN;
    await run();
  }
  assert(logs.filter((l) => /not JSON/.test(l)).length === 1, "…and never again — the watch runs on");
  const blindLines = logs.filter((l) => l.startsWith("paw keeper: ⚠ can't watch g's manager"));
  assert(
    blindLines.length === 1 && /the broker refuses the keeper's probe \(rejected credentials\) for 2h, 121 probes — a hang of g's manager would go unreported until this clears/.test(blindLines[0]!) && notes.length === 2 && /^paw: can't watch g's manager \|/.test(notes[1]!),
    "2h of a blind watch: ONE log line + ONE notification",
    { blindLines, notes },
  );
  assert(H.readHangState("g") === undefined, "blind probes never count as misses");
  verdict = silent;
  clock = T0 + 122 * MIN;
  await run();
  assert(logs.some((l) => /✓ the hang watch sees g's manager again \(it couldn't for 2h: rejected credentials\)/.test(l)) && H.readBlindState("g") === undefined && H.readHangState("g")?.misses === 1, "it sees again: one line, the blind record gone, the miss counts", logs.slice(-3));

  // Unreachable for 2h is said too; a sleeping laptop's gap restarts the count.
  const b0 = H.blindStep(undefined, { space: "g", verdict: { kind: "unreachable", why: "no route" }, now: T0 });
  const gap = H.blindStep(b0.next, { space: "g", verdict: { kind: "unreachable", why: "no route" }, now: T0 + 3 * 3_600_000 });
  assert(gap.events.length === 0 && gap.next?.since === T0 + 3 * 3_600_000, "a gap the keeper didn't tick through starts a new blind streak, never an instant report", gap);
  assert(/the broker hasn't answered \(no route\)/.test(H.blindSay({ kind: "blind", state: { ...b0.next!, toldAt: T0 } }, T0 + 2 * 3_600_000).log), "an unreachable broker is said as such");
  H.clearHangState("g");
}

console.log("human peers on the roster");
{
  const now = T0;
  const pres = (name: string, id: string, kind: string, status = "idle", ts = now, role?: string) => ({ card: { name, id, kind, ...(role ? { role } : {}) }, status, ts }) as unknown as import("@cotal-ai/core").Presence;
  const hs = W.humanPeers(
    [
      pres("aleks-macbook", "o.a", "endpoint"),
      pres("aleks-macbook", "o.a", "endpoint"),
      pres("aleks-mac-mini", "o.b", "endpoint"),
      pres("lizard", "o.c", "agent"),
      pres("paw-bind", "o.d", "endpoint"),
      pres("keeper", "o.e", "endpoint"),
      pres("you", "o.f", "endpoint", "offline"),
      pres("old", "o.g", "endpoint", "idle", now - 60_000),
      pres("manager", "o.h", "endpoint", "idle", now, "manager"),
      pres("console", "o.i", "endpoint", "idle", now, "operator"),
    ],
    now,
  );
  assert(JSON.stringify(hs) === JSON.stringify([{ id: "o.a", name: "aleks-macbook" }, { id: "o.b", name: "aleks-mac-mini" }, { id: "o.i", name: "console" }]), "live endpoint presences with no role (or cotal's operator console), one per id; agents, the manager, paw-* tools, the keeper and stale/offline records are not humans", hs);
  // chaos B8 `1-inbox-reports` (round 2, both seeds): the report went out right after B10's broker outage, while "you" was
  // still re-registering — it reached only "observer". This home's own human is always told; its inbox holds the DM.
  const own = { id: "local.f415", name: "you" };
  assert(JSON.stringify(W.withOwnHuman([{ id: "o.x", name: "observer" }], own)) === JSON.stringify([{ id: "o.x", name: "observer" }, own]), "this home's own human is told even when it is off the roster");
  assert(W.withOwnHuman([own], own).length === 1 && W.withOwnHuman([], undefined).length === 0, "…once, and only when paw can name it");
  const src = readFileSync(join(import.meta.dirname, "..", "src", "hangwatch.ts"), "utf8");
  assert(/withOwnHuman\(humanPeers\(ep\.getRoster\(\), Date\.now\(\)\), await ownHuman\(space\)\)/.test(src), "tellHumans adds this home's own human to the roster's");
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
