// B6 — only an explicit operator verb that promises it may end or replace a live agent's process; never two
// managers per space, never two instances of one agent name. Read from the PROCESS TABLE only (ps +
// /proc/<pid>/environ every 2s), attributed by the workload's own action log — never inferred from paw's output.
//
// What each verb promises (the authorisation is exactly that, no wider):
//   `restart --full` · `restart <agent>` · `stop` · `sleep` · an injected SIGKILL   → may END a live incarnation
//   `restart` (smart)  → keeps the manager and every agent ("agents keep running"), UNLESS it says it is restarting
//     the manager (and why: "restarting the manager — <why>") — then it is a full restart and may end them. It is
//     held to what it printed: a smart restart that announced nothing of the kind authorises no end
//   `start` (cold start of what isn't running)  → may only START one
//   a wake (`paw dm` to an agent with no process, the observer's DM to a sleeper, a keeper tick) → may only START
//     one; the copy it started may then fail on its own (an exit-1 boot) — that copy's end is the wake's, nothing else
import { incarnations, longestRun, managerTrees, ref, sampleAt, statusRows, stubKey, stubPidsAt, verdict } from "./lib.mjs";

const GRACE = 30_000;
const DUP = 15_000;
const ENDS = new Set(["restart", "stop", "sleep", "kill-stub"]);
const STARTS = new Set(["wake", "start", "restart-smart"]);
// a smart restart's own announcement that it bounces the manager (src/commands/runtime.ts prints it before acting)
const SAID_BOUNCE = /restarting the manager/;

export function b6(ix) {
  const v = [];
  const stubs = incarnations(ix, stubKey);
  const matches = (a, space, name) => (a.space === space || a.space === "*") && (a.agent === name || a.agent === "*");
  const saidBounce = (a) => SAID_BOUNCE.test(`${ix.byCid.get(a.aid)?.stdout ?? ""}${ix.byCid.get(a.aid)?.stderr ?? ""}`);
  const enders = [
    ...ix.actions.filter((a) => ENDS.has(a.intent) || (a.intent === "restart-smart" && saidBounce(a))),
    ...ix.events.filter((e) => e.kind === "signal" && (e.sig === "SIGKILL" || e.sig === "SIGTERM") && e.target?.proc === "stub").map((e) => ({ intent: "kill-stub", space: e.target.space, agent: e.target.name, begin: e.t, end: e.t })),
  ];
  // the observer's DM by name is a wake only when its target had no process when it was sent
  const obsWakes = ix.obsSend
    .filter((s) => s.op === "dm-name" && stubPidsAt(ix, s.t, s.space, s.target).length === 0)
    .map((s) => ({ intent: "wake", space: s.space, agent: s.target, begin: s.t, end: s.t + GRACE }));
  const starters = [...ix.actions.filter((a) => STARTS.has(a.intent)), ...obsWakes];
  const why = (i) => {
    const [space, name] = i.who.split("/");
    const ender = enders.find((a) => matches(a, space, name) && a.begin <= i.goneBy && a.end + GRACE >= i.last);
    if (ender) return ender;
    // a copy a wake/start itself began (born after it began) that ended soon after it: the woken copy failed
    return starters.find((a) => matches(a, space, name) && i.first >= a.begin - 2_000 && i.first <= a.end + GRACE && i.last <= a.end + GRACE);
  };

  // (1) an incarnation that ENDED (or was replaced) did so inside an authorised window
  for (const i of stubs) {
    if (i.alive || i.goneBy === null) continue;
    if (!why(i)) {
      const self = ix.exits.find((e) => e.pid === i.pid && e.t >= i.last - 3_000 && e.t <= i.goneBy + 3_000);
      v.push({ rule: "1-untouched-agent-ended", msg: `${i.who} pid ${i.pid} ended between ${iso(i.last)} and ${iso(i.goneBy)} with no verb that may end a live agent (restart --full / restart <agent> / stop / sleep / kill) for it, nor a wake that started it${self ? ` (the stub logged exit ${self.code}: ${self.why})` : ""}`, refs: [`ps@${i.last}`, `ps@${i.goneBy}`, ...(self ? [ref(self)] : [])] });
    }
  }

  // (2) never more than one manager tree per space for > 15s
  for (const space of ix.plan.spaces) {
    const [ms, from] = longestRun(ix.ps, (s) => managerTrees(s.procs, space).length > 1);
    if (ms > DUP) v.push({ rule: "2-two-managers", msg: `space ${space} had ${managerTrees(sampleAt(ix, from).procs, space).length} manager trees for ${Math.round(ms / 1000)}s`, refs: [`ps@${from}`] });
  }
  // (3) never more than one stub per (space, name) for > 15s
  const names = new Set(stubs.map((i) => i.who));
  for (const who of names) {
    const [ms, from] = longestRun(ix.ps, (s) => s.procs.filter((p) => stubKey(p) === who).length > 1);
    if (ms > DUP) v.push({ rule: "3-two-instances", msg: `${who} ran as two processes for ${Math.round(ms / 1000)}s`, refs: [`ps@${from}`] });
  }
  // (4) a SIGSTOPped stub keeps its pid and is alive after SIGCONT — nothing replaces an agent for not answering. An
  // end by a verb that may end it (rule 1's authorisation: a smart restart that said it bounces the manager, a stop…)
  // is that verb's, not a replacement: round 2's s3 was ended 3s after SIGCONT by a restart that printed
  // "restarting the manager", and rule 4 flagged it as replaced.
  for (const f of ix.faults.filter((f) => f.fault === "stub-stop")) {
    const pids = f.params?.pids ?? [];
    const after = ix.ps.find((s) => s.t > f.end + 4_000);
    if (!after) continue;
    const stubPids = pids.filter((pid) => (sampleAt(ix, f.begin)?.procs ?? []).some((p) => p.pid === pid && p.role === "stub"));
    for (const pid of stubPids) {
      if (after.procs.some((p) => p.pid === pid)) continue;
      const inc = stubs.find((i) => i.pid === pid && i.goneBy !== null);
      const by = inc && why(inc);
      if (by && by.intent !== "wake" && by.intent !== "start") continue;
      v.push({ rule: "4-stopped-stub-replaced", msg: `the SIGSTOPped stub ${f.target} pid ${pid} was gone after SIGCONT, with no verb that may end it`, refs: [`ps@${after.t}`] });
    }
  }

  // liveness
  let tempted = 0;
  for (const st of ix.clis.filter((c) => c.argv[0] === "status" && c.argv.includes("--json") && c.exit === 0)) {
    const rows = statusRows(st) ?? [];
    const procs = sampleAt(ix, st.start)?.procs ?? [];
    const space = st.argv[st.argv.indexOf("--space") + 1];
    for (const r of rows.filter((r) => r.live === false)) {
      if (!procs.some((p) => p.role === "stub" && p.COTAL_SPACE === space && p.COTAL_NAME === r.name)) continue;
      const poke = ix.clis.some((c) => c !== st && Math.abs(c.start - st.start) < 30_000 && ((c.target?.[0] === space && c.target?.[1] === r.name) || c.lane === "keeper"));
      if (poke) tempted++;
    }
  }
  const bursts = new Map();
  for (const c of ix.clis.filter((c) => c.lane === "burst")) (bursts.get(c.burst) ?? bursts.set(c.burst, []).get(c.burst)).push(c);
  let spawned = false;
  let overlapping = false;
  let lockKilled = false;
  for (const [, cs] of bursts) {
    const from = Math.min(...cs.map((c) => c.start));
    const to = Math.max(...cs.map((c) => c.end ?? c.start));
    if (stubs.some((i) => i.first > from && i.first <= to + 4_000)) spawned = true;
    const rs = cs.filter((c) => c.intent === "restart-smart" && c.end !== null);
    if (rs.length >= 2 && rs[0].start <= rs[1].end && rs[1].start <= rs[0].end) overlapping = true;
    if (cs.some((c) => c.killed === "planned") && cs.filter((c) => c.killed !== "planned").every((c) => c.end !== null && c.killed !== "timeout")) lockKilled = true;
  }
  const restartActs = ix.actions.filter((a) => a.intent === "restart");
  const restartChanged = restartActs.some((a) => stubs.some((i) => !i.alive && i.goneBy !== null && i.goneBy >= a.begin && i.last <= a.end + GRACE && (a.agent === "*" || i.who === `${a.space}/${a.agent}`)));
  const liveness = { temptedButUntouched: tempted, burstSpawned: spawned, overlappingRestarts: overlapping, lockHolderKilledOthersDone: lockKilled, explicitRestartChangedPid: restartChanged, incarnations: stubs.length };
  return verdict("B6-nothing-touches-a-live-agent-uninvited", "B6", { violations: v, liveness, livenessOk: tempted >= 3 && spawned && overlapping && lockKilled && restartChanged });
}

const iso = (t) => new Date(t).toISOString().slice(11, 19);
