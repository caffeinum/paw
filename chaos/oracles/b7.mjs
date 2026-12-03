// B7 — after the path to the broker silently black-holes (iptables DROP, no RST) and comes back for new dials only
// (the flows that were up stay dead, as behind a NAT that lost its state), the agents, the mailbox and the CLI work
// again on their own within minutes, with nothing restarted.
import { incarnations, managerTrees, obsAcks, receipts, ref, sampleAt, verdict } from "./lib.mjs";

const BOUND = 6 * 60_000;

export function b7(ix) {
  const v = [];
  const drop = ix.faults.find((f) => f.fault === "iptables-drop");
  const canaries = ix.plan.setup.spaces.beta.filter((n) => /^c\d$/.test(n));
  if (!drop) {
    v.push({ rule: "harness", msg: "the iptables DROP never ran", refs: [] });
    return verdict("B7-silent-link-drop-self-heals", "B7", { violations: v, liveness: {}, livenessOk: false });
  }
  const healed = drop.end;
  // (1) both canaries answer an observer probe within 6 min of the DROP's removal
  const firstAck = {};
  for (const c of canaries) {
    const probes = ix.obsSend.filter((s) => s.op === "probe" && s.target === c && s.ok && s.t >= drop.begin);
    const acked = probes.map((p) => obsAcks(ix, p.nonce).find((m) => m.fromName === c)).filter((m) => m && m.t >= healed).sort((a, b) => a.t - b.t);
    firstAck[c] = acked[0]?.t;
    if (!acked.length || acked[0].t > healed + BOUND) v.push({ rule: "1-canary-silent", msg: `${c} did not answer an observer probe within 6 min of the link coming back${acked.length ? ` (first answer after ${Math.round((acked[0].t - healed) / 1000)}s)` : ""}`, refs: [ref(drop)] });
  }
  // (2) the CLI works again on its own: the first `paw dm c1` started once c1 answers the observer again exits 0
  // and is received once, all within 6 min of the link coming back. (A dm started before c1 is back on the mesh
  // may honestly fail — B1 judges its wording; B7 judges recovery.)
  const backAt = firstAck.c1;
  const next = ix.clis.filter((c) => c.lane === "b7" && c.argv[0] === "dm" && backAt !== undefined && c.start >= backAt && c.end !== null).sort((a, b) => a.start - b.start)[0];
  if (!next) v.push({ rule: "2-no-dm", msg: `no \`paw dm c1\` ran after c1 was back on the mesh${backAt === undefined ? " (it never answered)" : ""}`, refs: [] });
  else {
    const r = receipts(ix, next.nonce, (x) => x.space === "beta" && x.name === "c1");
    if (next.exit !== 0) v.push({ rule: "2-dm-failed", msg: `the first \`paw dm c1\` after c1 was back exited ${next.exit ?? next.signal}: ${JSON.stringify(next.stderr.trim().slice(-300))}`, refs: [ref(next)] });
    else if (!r.all.length || r.all[0].t > healed + BOUND) v.push({ rule: "2-dm-not-received", msg: `the first \`paw dm c1\` after c1 was back was not received within 6 min of the link coming back`, refs: [ref(next)] });
    else if (r.first.length > 1) v.push({ rule: "2-dm-twice", msg: `it was received as ${r.first.length} messages`, refs: r.first.map(ref) });
  }
  // (3) nothing restarted: c1, c2, beta's manager and mailbox keep pid + start across the window
  const before = sampleAt(ix, drop.begin - 1)?.procs ?? [];
  const later = sampleAt(ix, Math.min(healed + BOUND, ix.endAt))?.procs ?? [];
  const id = (p) => `${p.pid}:${p.start}`;
  const pick = {
    ...Object.fromEntries(canaries.map((c) => [c, (ps) => ps.filter((p) => p.role === "stub" && p.COTAL_SPACE === "beta" && p.COTAL_NAME === c)])),
    "beta manager": (ps) => managerTrees(ps, "beta"),
    "beta mailbox": (ps) => ps.filter((p) => p.role === "mailbox" && p.space === "beta" && (p.home ?? "/p") === "/p"),
  };
  for (const [what, f] of Object.entries(pick)) {
    const a = f(before).map(id);
    const b = f(later).map(id);
    if (!a.length) v.push({ rule: "3-missing-before", msg: `${what} had no process before the DROP`, refs: [] });
    else if (a.join() !== b.join()) v.push({ rule: "3-restarted", msg: `${what} ${a.join(",")} → ${b.join(",") || "gone"} across the DROP window: recovery needed a restart`, refs: [ref(drop)] });
  }
  void incarnations;

  // liveness: the fault bit (probes unanswered ≥90s) and the stale-buffer condition was present (Send-Q > 0)
  const acksInDrop = ix.obsMsg.filter((m) => canaries.includes(m.fromName) && /^ACK /.test(m.text ?? "") && m.t >= drop.begin);
  const probesInDrop = new Set(ix.obsSend.filter((s) => s.op === "probe" && canaries.includes(s.target) && s.t >= drop.begin && s.t < healed).map((s) => s.nonce));
  const firstAnswerAfterDrop = acksInDrop.filter((m) => probesInDrop.has(m.text.split(" ")[1]) || m.t >= healed).sort((a, b) => a.t - b.t)[0];
  const silentMs = (firstAnswerAfterDrop?.t ?? ix.endAt) - drop.begin;
  const sendq = ix.misc.filter((e) => e.kind === "net.sendq" && e.t >= drop.begin && e.t <= healed).flatMap((e) => e.socks ?? []).filter((s) => canaries.includes(s.name) && s.sendq > 0);
  // ... and a canary's established flow was among those that stayed black-holed after the heal (so only a redial,
  // never the old flow reviving, can bring it back)
  const pinnedCanary = (drop.params?.pinned ?? []).filter((f) => canaries.includes(f.name)).length;
  const liveness = { probesUnansweredMs: silentMs, canarySendQSamples: sendq.length, maxSendQ: Math.max(0, ...sendq.map((s) => s.sendq)), canaryFlowsKeptDead: pinnedCanary, pinnedFlows: (drop.params?.pinned ?? []).length, recoveredAfterMs: Object.fromEntries(Object.entries(firstAck).map(([k, t]) => [k, t ? t - healed : null])) };
  return verdict("B7-silent-link-drop-self-heals", "B7", { violations: v, liveness, livenessOk: silentMs >= 90_000 && sendq.length > 0 && pinnedCanary > 0 });
}
