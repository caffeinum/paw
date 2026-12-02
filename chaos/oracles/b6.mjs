// B6 — only an explicit operator verb (restart / stop / sleep) or a wake of a non-running agent may end or
// replace a live agent's process; never two managers per space, never two instances of one agent name.
// Read from the PROCESS TABLE only (ps + /proc/<pid>/environ every 2s), attributed by the workload's own
// action log — never inferred from paw's output.
import { incarnations, longestRun, managerTrees, ref, sampleAt, statusRows, stubKey, verdict } from "./lib.mjs";

const GRACE = 30_000;
const DUP = 15_000;
const AUTH = new Set(["restart", "stop", "sleep", "wake", "kill-stub"]);

export function b6(ix) {
  const v = [];
  const stubs = incarnations(ix, stubKey);
  // what may legitimately end an incarnation of space/name at time t
  const actions = ix.actions.filter((a) => AUTH.has(a.intent));
  // the observer's DMs to a sleeper wake it through the mailbox's sleep host: a peer's DM is a wake
  const obsWakes = ix.obsSend.filter((s) => s.op === "dm-name").map((s) => ({ intent: "wake", space: s.space, agent: s.target, begin: s.t, end: s.t }));
  const injected = ix.events.filter((e) => e.kind === "signal" && (e.sig === "SIGKILL" || e.sig === "SIGTERM") && e.target?.proc === "stub").map((e) => ({ intent: "kill-stub", space: e.target.space, agent: e.target.name, begin: e.t, end: e.t }));
  const authorised = (space, name, from, to) =>
    [...actions, ...obsWakes, ...injected].some((a) => (a.space === space || a.space === "*") && (a.agent === name || a.agent === "*") && a.begin <= to && a.end + GRACE >= from);

  // (1) an incarnation that ENDED (or was replaced) did so inside an authorised window
  for (const i of stubs) {
    if (i.alive || i.goneBy === null) continue;
    const [space, name] = i.who.split("/");
    if (!authorised(space, name, i.last, i.goneBy)) {
      const self = ix.exits.find((e) => e.pid === i.pid && e.t >= i.last - 3_000 && e.t <= i.goneBy + 3_000);
      v.push({ rule: "1-untouched-agent-ended", msg: `${i.who} pid ${i.pid} ended between ${iso(i.last)} and ${iso(i.goneBy)} with no restart/stop/sleep/wake action for it${self ? ` (the stub logged exit ${self.code}: ${self.why})` : ""}`, refs: [`ps@${i.last}`, `ps@${i.goneBy}`, ...(self ? [ref(self)] : [])] });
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
  // (4) a SIGSTOPped stub keeps its pid and is alive after SIGCONT
  for (const f of ix.faults.filter((f) => f.fault === "stub-stop")) {
    const pids = f.params?.pids ?? [];
    const after = ix.ps.find((s) => s.t > f.end + 4_000);
    if (!after) continue;
    const stubPids = pids.filter((pid) => (sampleAt(ix, f.begin)?.procs ?? []).some((p) => p.pid === pid && p.role === "stub"));
    for (const pid of stubPids) if (!after.procs.some((p) => p.pid === pid)) v.push({ rule: "4-stopped-stub-replaced", msg: `the SIGSTOPped stub ${f.target} pid ${pid} was gone after SIGCONT`, refs: [`ps@${after.t}`] });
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
