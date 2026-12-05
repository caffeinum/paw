// B5 — `paw restart --full` brings back exactly the agents that were running (same names, same conversation),
// including one whose process ran but had dropped off the mesh; stopped/asleep agents stay down; DMs sent
// during the bounce (by name or to an old id) arrive once (lib.notOnce); a failed restart names who it left down and the
// next restart brings them back.
import { managerTrees, notOnce, planObs, receipts, ref, sampleAt, statusRows, verdict } from "./lib.mjs";

const BOUND = 3 * 60_000;

export function b5(ix) {
  const v = [];
  const lv = { managerPidChanged: false, revived: 0, mutedRevived: 0, oldIdLanded: false, transientExit0: false, failureRecovered: false, restarts: 0 };
  const restarts = ix.clis.filter((c) => c.lane === "b5" && c.argv[0] === "restart" && c.end !== null);
  const primaries = restarts.filter((c) => !c.recoverOf);
  const muted = new Set(ix.mutes.filter((m) => m.space === "beta").map((m) => m.name));
  const betaStubsAt = (t) => new Set((sampleAt(ix, t)?.procs ?? []).filter((p) => p.role === "stub" && p.COTAL_SPACE === "beta").map((p) => p.COTAL_NAME));
  const recallOf = (agent, restart, phase) => {
    const probe = ix.obsSend.find((s) => s.op === "probe" && s.target === agent && s.ok && /^RECALL/.test(s.text ?? "") && planObs(ix, s.step)?.restart === restart && planObs(ix, s.step)?.phase === phase);
    if (!probe) return { probe: null };
    const reply = ix.obsMsg.find((m) => m.fromName === agent && (m.text ?? "").startsWith(`RECALL ${probe.nonce}`));
    const m = reply && /session=(\S+) turn=(\d+)/.exec(reply.text);
    return { probe, reply, session: m?.[1], turn: m ? Number(m[2]) : undefined };
  };

  /** Judge "the fleet is back" for `expected`, measured from `from` (a restart that exited 0). */
  const judgeRevival = (c, expected, label, restartName) => {
    const after = c.end;
    const mgrBefore = managerTrees(sampleAt(ix, c.start - 1)?.procs ?? [], "beta").map((p) => `${p.pid}:${p.start}`);
    const mgrAfter = managerTrees(sampleAt(ix, Math.min(after + BOUND, ix.endAt))?.procs ?? [], "beta").map((p) => `${p.pid}:${p.start}`);
    // A recovery after a failed restart that left NO manager (its stderr says `manager: DOWN`) replaces nothing: ∅ → a
    // new manager is the revival. A primary restart always had one to replace.
    const fromNone = !!restartName && c.recoverOf !== undefined && c.recoverOf !== null && !mgrBefore.length;
    if ((mgrBefore.length || fromNone) && mgrAfter.length && !mgrAfter.some((m) => mgrBefore.includes(m))) lv.managerPidChanged = true;
    else v.push({ rule: "1-manager-same", msg: `${label}: beta's manager ${mgrBefore.join(",") || "∅"} → ${mgrAfter.join(",") || "∅"} — the restart did not replace it`, refs: [ref(c)] });
    // live set from `paw status --json` (the after-probe for this restart) and the observer's roster
    const st = ix.clis.find((s) => s.argv[0] === "status" && s.restart === restartName && s.phase === "after" && s.exit === 0 && s.start >= after - 5_000);
    const rows = st && statusRows(st);
    const liveSt = rows ? new Set(rows.filter((r) => r.live === true).map((r) => r.name)) : null;
    // Live in ANY reading within the bound ("back within 3 min"): the last reading can fall in the B10 broker outage
    // that starts inside r1's bound, where every agent reads offline (123 round 3: twin idle from 675s, offline at 819s
    // with everyone else) — an empty roster is the observer blind, never "nobody is live".
    const readings = ix.roster.filter((r) => r.space === "beta" && r.t <= after + BOUND && r.t >= after && r.peers.length > 0);
    const roster = readings.at(-1);
    const liveRoster = readings.length ? new Set(readings.flatMap((r) => r.peers.filter((p) => p.kind === "agent" && p.status !== "offline").map((p) => p.name))) : null;
    for (const [what, set] of [["`paw status --json`", liveSt], ["the observer's roster", liveRoster]]) {
      if (!set) {
        v.push({ rule: "1-no-reading", msg: `${label}: no ${what} reading after the restart to judge revival by`, refs: [ref(c)] });
        continue;
      }
      const missing = [...expected].filter((n) => !set.has(n));
      const extra = [...set].filter((n) => !expected.has(n) && ["s7", "s8"].includes(n));
      if (missing.length) v.push({ rule: "1-not-revived", msg: `${label}: ${missing.join(",")} ran before the restart but ${what} doesn't show them live within 3 min`, refs: [ref(c), st ? ref(st) : `roster@${roster?.t}`] });
      if (extra.length) v.push({ rule: "1-woke-the-sleepers", msg: `${label}: ${extra.join(",")} (stopped/asleep before) came back live`, refs: [ref(c)] });
    }
    // stopped + asleep stay down (process table)
    const procsLater = sampleAt(ix, Math.min(after + BOUND, ix.endAt))?.procs ?? [];
    for (const n of ["s7", "s8"]) if (!expected.has(n) && procsLater.some((p) => p.role === "stub" && p.COTAL_SPACE === "beta" && p.COTAL_NAME === n)) v.push({ rule: "1-down-came-up", msg: `${label}: ${n} had no process before the restart but has one after`, refs: [ref(c)] });
    // each answers a probe, continuing its conversation
    for (const n of expected) {
      const before = recallOf(n, restartName, "before");
      const now = recallOf(n, restartName, "after");
      if (!now.probe) continue; // only the s1-s6 workers are RECALL-probed
      if (!now.reply) {
        v.push({ rule: "1-no-answer", msg: `${label}: ${n} did not answer the observer's probe after the restart`, refs: [ref(now.probe)] });
        continue;
      }
      if (before.session && now.session !== before.session) v.push({ rule: "1-amnesia", msg: `${label}: ${n} came back in session ${now.session}, not its own ${before.session}`, refs: [ref(now.reply)] });
      else if (before.turn !== undefined && !(now.turn > before.turn)) v.push({ rule: "1-turns", msg: `${label}: ${n}'s turn count ${before.turn} → ${now.turn}`, refs: [ref(now.reply)] });
      else if (before.session) {
        lv.revived++;
        if (muted.has(n)) lv.mutedRevived++;
      }
    }
  };

  for (const c of primaries) {
    lv.restarts++;
    const expected = betaStubsAt(c.start - 1);
    const name = c.restart;
    if (c.exit === 0) {
      judgeRevival(c, expected, `restart ${name}`, name);
      if (ix.faults.some((f) => f.behaviour === "B5" && f.begin >= c.start - 2_000 && f.begin <= c.end && !f.params?.held)) lv.transientExit0 = true;
    } else {
      const named = [...expected].filter((n) => new RegExp(`\\b${n}\\b`).test(c.stderr));
      if (!named.length) v.push({ rule: "2-unnamed", msg: `restart ${name} exited ${c.exit ?? c.signal} without naming who it left down: ${JSON.stringify(c.stderr.trim().slice(-300))}`, refs: [ref(c)] });
      const rec = restarts.find((r) => r.recoverOf === c.step);
      if (!rec) v.push({ rule: "2-no-recovery", msg: `restart ${name} failed and no recovery restart ran`, refs: [ref(c)] });
      else if (rec.exit !== 0) v.push({ rule: "2-recovery-failed", msg: `the recovery restart after ${name} exited ${rec.exit}: ${JSON.stringify(rec.stderr.trim().slice(-300))}`, refs: [ref(rec)] });
      else {
        judgeRevival(rec, expected, `recovery of ${name}`, name);
        lv.failureRecovered = true;
      }
    }
    // DMs during the bounce: exactly once by the current incarnation
    for (const d of ix.clis.filter((d) => d.lane === "b5" && d.argv[0] === "dm" && d.start >= c.start && d.start <= c.end && d.end !== null && d.exit === 0)) {
      const r = receipts(ix, d.nonce, (x) => x.space === "beta" && x.name === d.target[1]);
      if (r.live.length === 0) v.push({ rule: "3-bounce-dm-lost", msg: `a dm to ${d.target[1]} sent during restart ${name} exited 0 but never arrived`, refs: [ref(d)] });
      else if (notOnce(r)) v.push({ rule: "3-bounce-dm-twice", msg: `a dm to ${d.target[1]} during restart ${name} arrived as ${notOnce(r)}`, refs: r.live.map(ref) });
    }
  }

  // old-id DMs (open mesh forwards them to the current incarnation)
  for (const s of ix.obsSend.filter((s) => s.op === "dm-marked" && s.ok)) {
    const mark = ix.obsMark.find((m) => m.label === planObs(ix, s.step)?.label);
    const r = receipts(ix, s.nonce, (x) => x.space === "beta" && x.name === "s1");
    if (r.live.length === 0) {
      v.push({ rule: "3-old-id-lost", msg: `the observer's DM ${s.nonce} to s1's previous id never reached s1`, refs: [ref(s)] });
      continue;
    }
    if (notOnce(r)) v.push({ rule: "3-old-id-twice", msg: `the old-id DM ${s.nonce} reached s1 as ${notOnce(r)}`, refs: r.live.map(ref) });
    if (r.all[0].fromName !== "observer") v.push({ rule: "3-old-id-sender", msg: `the old-id DM reached s1 as from "${r.all[0].fromName}", not "observer"`, refs: [ref(r.all[0])] });
    const acks = ix.obsMsg.filter((m) => m.space === "beta" && (m.text ?? "").startsWith(`ACK ${s.nonce}`));
    const ackIds = new Set(acks.map((m) => m.id));
    if (ackIds.size !== 1) v.push({ rule: "3-old-id-acks", msg: `the observer got ${ackIds.size} ACKs for its old-id DM ${s.nonce} (want exactly one)`, refs: acks.map(ref) });
    else if (mark?.markedId && acks[0].fromId === mark.markedId) v.push({ rule: "3-old-id-ack-from-old", msg: `the ACK for the old-id DM came from the OLD id ${mark.markedId}`, refs: [ref(acks[0])] });
    else if (mark?.markedId && acks[0].fromId) lv.oldIdLanded = true;
  }

  const liveness = { ...lv };
  const ok = lv.managerPidChanged && lv.revived >= 4 && lv.mutedRevived >= 1 && lv.oldIdLanded && lv.transientExit0 && lv.failureRecovered;
  return verdict("B5-restart-revives-exactly-the-running-fleet", "B5", { violations: v, liveness, livenessOk: ok });
}
