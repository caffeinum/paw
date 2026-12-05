// B4 — a DM to a stopped / crashed / asleep agent wakes exactly one copy and delivers once, or says it was not
// sent — in the user's words (vocab.mjs), within a bound; a woken agent continues its own conversation; status
// never shows a dead agent live; what peers sent while it was down reaches it once ("once" = lib.notOnce).
import { longestRun, managerTrees, notOnce, planObs, receipts, ref, sampleAt, statusRows, verdict } from "./lib.mjs";
import { refusalReason } from "./vocab.mjs";

// how long a verb may stay silent before saying no: a wake waits for the seat to join (up to 180s for a fresh
// session with a live pid, src/control.ts) + 60s; a hung manager is reported within 120s (as B9's 4-alpha-hung)
const WAKE_NO_MS = 240_000;
const HUNG_NO_MS = 120_000;

export function b4(ix) {
  const v = [];
  const rounds = ix.plan.setup.wakeRounds ?? [];
  const t0 = ix.t0;
  const lv = { stop: false, crash: false, sleep: false, variants: new Set(), slowOk: false, neverJoinNo: false, triple: false, observerWhileDown: false, sessionsCompared: 0, deadStatusRead: 0 };
  const recall = (agent, phase, round) => {
    const probe = ix.obsSend.find((s) => s.op === "probe" && s.target === agent && /^RECALL/.test(s.text ?? "") && s.ok && planObs(ix, s.step)?.round === round && planObs(ix, s.step)?.phase === phase);
    if (!probe) return undefined;
    const reply = ix.obsMsg.find((m) => m.fromName === agent && (m.text ?? "").startsWith(`RECALL ${probe.nonce}`));
    if (!reply) return { probe };
    const m = /session=(\S+) turn=(\d+)/.exec(reply.text);
    return { probe, reply, session: m?.[1], turn: Number(m?.[2]) };
  };
  rounds.forEach((rd) => {
    const i = rd.round;
    const a = rd.agent;
    const at = t0 + rd.at;
    lv.variants.add(rd.variant);
    const dms = ix.clis.filter((c) => c.behaviour === "B4" && c.round === i && c.argv[0] === "dm" && !c.recovery && c.end !== null);
    let deliveredOne = false;
    for (const c of dms) {
      const r = receipts(ix, c.nonce, (x) => x.name === a && x.space === "beta");
      if (c.exit === 0) {
        if (r.live.length === 0) v.push({ rule: "1-exit0-lost", msg: `round ${i} (${rd.method}/${rd.variant}): \`paw dm ${a}\` exited 0 but ${c.nonce} never arrived`, refs: [ref(c)] });
        else if (notOnce(r)) v.push({ rule: "1-twice", msg: `round ${i}: ${c.nonce} arrived as ${notOnce(r)}`, refs: r.live.map(ref) });
        else deliveredOne = true;
        if (rd.variant === "slow" && r.all.length) lv.slowOk = true;
      } else {
        if (r.all.length) v.push({ rule: "1-said-no-but-delivered", msg: `round ${i}: \`paw dm ${a}\` exited ${c.exit} but ${c.nonce} was delivered`, refs: [ref(c), ...r.all.map(ref)] });
        if (!refusalReason(c.stderr, a)) v.push({ rule: "1-no-reason", msg: `round ${i} (${rd.variant}): \`paw dm ${a}\` exited ${c.exit ?? c.signal} without saying it was not sent or why: ${JSON.stringify(c.stderr.trim().slice(-300))}`, refs: [ref(c)] });
        if (c.ms > WAKE_NO_MS) v.push({ rule: "1-slow-no", msg: `round ${i} (${rd.variant}): \`paw dm ${a}\` was silent ${Math.round(c.ms / 1000)}s before saying no (want ≤ ${WAKE_NO_MS / 1000}s)`, refs: [ref(c)] });
        if (rd.variant === "never-join") lv.neverJoinNo = true;
      }
    }
    if (deliveredOne && rd.variant === "normal") lv[rd.method] = true;
    if (rd.triple && dms.length >= 3) lv.triple = true;

    // (2) one stub process at most (15s make-before-break allowance); none after an exit-1 boot
    const win = ix.ps.filter((s) => s.t >= at && s.t <= at + 160_000);
    const [dup, dupFrom] = longestRun(win, (s) => s.procs.filter((p) => p.role === "stub" && p.COTAL_SPACE === "beta" && p.COTAL_NAME === a).length > 1);
    if (dup > 15_000) v.push({ rule: "2-two-copies", msg: `round ${i}: two ${a} processes for ${Math.round(dup / 1000)}s`, refs: [`ps@${dupFrom}`] });
    if (rd.variant === "exit1") {
      const lastDm = Math.max(0, ...dms.map((c) => c.end));
      const later = ix.ps.filter((s) => s.t > lastDm + 5000 && s.t < at + 120_000);
      const alive = later.find((s) => s.procs.some((p) => p.role === "stub" && p.COTAL_SPACE === "beta" && p.COTAL_NAME === a));
      if (lastDm && alive) v.push({ rule: "2-exit1-lingers", msg: `round ${i}: after an exit-1 boot of ${a}, a ${a} process still ran`, refs: [`ps@${alive.t}`] });
    }

    // (3) a normal wake continues its own conversation
    if (rd.variant === "normal") {
      const before = recall(a, "before", i);
      const after = recall(a, "after", i);
      if (before?.session && after?.session) {
        lv.sessionsCompared++;
        if (before.session !== after.session) v.push({ rule: "3-amnesia", msg: `round ${i}: ${a} woke into session ${after.session}, not its own ${before.session}`, refs: [ref(after.reply)] });
        else if (!(after.turn > before.turn)) v.push({ rule: "3-turns", msg: `round ${i}: ${a}'s turn count went ${before.turn} → ${after.turn}`, refs: [ref(after.reply)] });
      }
    }

    // (4) what the observer sent while it was down arrives once, from "observer"
    for (const s of ix.obsSend.filter((s) => s.op === "dm-name" && s.target === a && planObs(ix, s.step)?.round === i && s.ok)) {
      const r = receipts(ix, s.nonce, (x) => x.name === a);
      const wokeAt = ix.boots.find((b) => b.name === a && b.space === "beta" && b.t > s.t && (b.mode === "normal" || b.mode === "slow"))?.t;
      if (r.all.length === 0) {
        if (wokeAt && wokeAt + 5 * 60_000 < ix.endAt) v.push({ rule: "4-lost", msg: `round ${i}: the observer's DM ${s.nonce} to ${a} (sent while it was down) never arrived after it woke`, refs: [ref(s)] });
      } else {
        if (notOnce(r)) v.push({ rule: "4-twice", msg: `round ${i}: the observer's ${s.nonce} reached ${a} as ${notOnce(r)}`, refs: r.live.map(ref) });
        if (r.all[0].fromName !== "observer") v.push({ rule: "4-sender", msg: `round ${i}: the observer's DM reached ${a} as from "${r.all[0].fromName}"`, refs: [ref(r.all[0])] });
        if (wokeAt && r.all[0].t > wokeAt + 5 * 60_000 + (r.all[0].t > wokeAt ? 0 : 0)) v.push({ rule: "4-late", msg: `round ${i}: the observer's DM reached ${a} ${Math.round((r.all[0].t - wokeAt) / 1000)}s after it woke (want ≤ 5 min)`, refs: [ref(r.all[0])] });
        if (s.via === "last-known" || s.via === "roster") lv.observerWhileDown = true;
      }
    }

    // (5) status never shows a long-dead agent live
    for (const c of ix.clis.filter((c) => c.behaviour === "B4" && c.round === i && c.argv[0] === "status" && c.exit === 0)) {
      const rows = statusRows(c);
      const row = rows?.find((r) => r.name === a);
      // dead through the read: the first sample after it too (ps samples every 2s — 123 round 3: s4's woken stub booted
      // 0.1s before the status call, after the last sample, and the status that read it live was right)
      const deadFor = ix.ps.filter((s) => s.t >= c.start - 20_000 && s.t <= c.start);
      const next = ix.ps.find((s) => s.t >= c.end);
      const noStub = (s) => !s.procs.some((p) => p.role === "stub" && p.COTAL_SPACE === "beta" && p.COTAL_NAME === a);
      const dead = deadFor.length >= 8 && deadFor.every(noStub) && next !== undefined && noStub(next);
      if (dead && typeof row?.live === "boolean") lv.deadStatusRead++;
      if (dead && row?.live === true) v.push({ rule: "5-dead-shown-live", msg: `round ${i}: \`paw status --json\` showed ${a} live after 20s with no process`, refs: [ref(c)] });
    }
  });
  // (6) a dm while the space's manager is hung (alive, not answering) never starts a second manager: it waits for
  // the one there or says it isn't answering — and a dm that exits 0 is delivered once, one that doesn't, never
  const hang = ix.plan.setup.hang;
  let hungMet = false;
  if (hang) {
    const fz = ix.faults.find((f) => f.fid === "alpha-freeze");
    const win = ix.ps.filter((s) => s.t >= t0 + hang.from && s.t <= t0 + hang.until + 120_000);
    const [two, twoFrom] = longestRun(win, (s) => managerTrees(s.procs, hang.space).length > 1);
    if (two > 15_000) v.push({ rule: "6-second-manager", msg: `while ${hang.space}'s manager was hung, ${hang.space} ran ${managerTrees(sampleAt(ix, twoFrom).procs, hang.space).length} manager trees for ${Math.round(two / 1000)}s (a dm must not start a second one)`, refs: [`ps@${twoFrom}`] });
    for (const c of ix.clis.filter((c) => (c.hungManager || c.afterHang) && c.end !== null)) {
      const r = receipts(ix, c.nonce, (x) => x.space === hang.space && x.name === hang.agent);
      if (c.exit === 0) {
        if (!r.live.length) v.push({ rule: "6-exit0-lost", msg: `\`paw ${c.argv.join(" ")}\` (${hang.space}'s manager ${c.hungManager ? "hung" : "just thawed"}) exited 0 but ${c.nonce} never arrived`, refs: [ref(c)] });
        else if (notOnce(r)) v.push({ rule: "6-twice", msg: `${c.nonce} arrived as ${notOnce(r)}`, refs: r.live.map(ref) });
      } else {
        if (r.all.length) v.push({ rule: "6-said-no-but-delivered", msg: `\`paw ${c.argv.join(" ")}\` exited ${c.exit} but ${c.nonce} was delivered`, refs: [ref(c), ...r.all.map(ref)] });
        if (c.hungManager && c.ms > HUNG_NO_MS) v.push({ rule: "6-slow-no", msg: `\`paw ${c.argv.join(" ")}\` (${hang.space}'s manager hung) was silent ${Math.round(c.ms / 1000)}s before saying no (want ≤ ${HUNG_NO_MS / 1000}s)`, refs: [ref(c)] });
        if (!refusalReason(c.stderr, hang.agent)) v.push({ rule: "6-no-reason", msg: `\`paw ${c.argv.join(" ")}\` (${hang.space}'s manager hung) exited ${c.exit ?? c.signal} without saying why: ${JSON.stringify((c.stderr ?? "").trim().slice(-300))}`, refs: [ref(c)] });
      }
    }
    // liveness: a dm started while the manager was frozen (ps state T) with ≥25s of the freeze still to run
    const frozen = (t) => managerTrees(sampleAt(ix, t)?.procs ?? [], hang.space).some((p) => p.stat.startsWith("T"));
    hungMet = !!fz && ix.clis.some((c) => c.hungManager && c.start >= fz.begin && c.start <= fz.end - 25_000 && frozen(c.start));
  }

  const liveness = { rounds: rounds.length, sessionsCompared: lv.sessionsCompared, deadStatusRead: lv.deadStatusRead, ...(hang ? { dmMetHungManager: hungMet } : {}), wokeFromStop: lv.stop, wokeFromCrash: lv.crash, wokeFromSleep: lv.sleep, variants: [...lv.variants], slowBootDelivered: lv.slowOk, neverJoinSaidNo: lv.neverJoinNo, tripleWake: lv.triple, observerMsgWhileDownDelivered: lv.observerWhileDown };
  const allVariants = ["normal", "slow", "never-join", "exit1", "blocker"].every((x) => lv.variants.has(x));
  return verdict("B4-wake-is-honest-single-and-continuing", "B4", { violations: v, liveness, livenessOk: (!hang || hungMet) && lv.sessionsCompared >= 1 && lv.deadStatusRead >= 1 && lv.stop && lv.crash && lv.sleep && allVariants && lv.slowOk && lv.neverJoinNo && lv.triple && lv.observerWhileDown });
}


