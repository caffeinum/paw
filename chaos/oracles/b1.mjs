// B1 — a `paw dm` that exits 0 reaches its agent exactly once (lib.notOnce: one message, at most one marked
// re-delivery, and fewer than 2% re-deliveries over the run); one that exits non-zero says why in the user's words
// (vocab.mjs) and is never delivered afterwards; an unknown name fails at once.
import { notOnce, receipts, REDELIVERY_RATE_BOUND, ref, verdict, within } from "./lib.mjs";
import { refusalReason, unknownNameRefusal } from "./vocab.mjs";

// B1's own stimulus: the dm stream (+ forced dms in each fault window) and the B6 bursts' dms. The B5 bounce
// dms and B7's dms to c1 are judged by B5 / B7, against their own guarantees.
const LANES = new Set(["b1", "b1f", "b1cut", "burst"]);
const CLASSES = ["nats-down", "reset-bursts", "proxy-disable", "toxic-latency", "mailbox-kill"];

export function b1(ix) {
  const v = [];
  const ev = [];
  const fromYou = (r) => r.fromName === "you";
  const dms = ix.clis.filter((c) => c.argv?.[0] === "dm" && LANES.has(c.lane) && c.end !== null && !c.unknownTarget);
  const unknown = dms.filter((c) => c.intent === "dm-unknown");
  const known = dms.filter((c) => c.intent === "dm" && c.nonce);
  const classOf = (f) => (f.fault === "toxic" ? (f.params?.type === "latency" ? "toxic-latency" : `toxic-${f.params?.type}`) : f.fault);
  const faultsAt = (t) => ix.faults.filter((f) => within(t, f.begin, f.end));
  let delivered = 0;
  let redeliveries = 0;
  // the latency toxics a cli overlapped: toxiproxy delays each chunk by `latency` ± a uniform `jitter`, so over n round
  // trips the delay is n × latency on average with σ = jitter × √(n/3) — a bound scales with the mean, plus 3σ
  const latencyToxics = (c) => ix.faults.filter((f) => f.fault === "toxic" && f.params?.type === "latency" && f.begin <= c.end && (f.end ?? Infinity) >= c.start);
  const linkDelayMs = (c) => Math.max(0, ...latencyToxics(c).map((f) => f.params.attributes?.latency ?? 0));
  const linkJitterMs = (c) => Math.max(0, ...latencyToxics(c).map((f) => f.params.attributes?.jitter ?? 0));

  // (2) no nonce ever under two distinct messages (or past the bounded re-delivery) — over EVERY dm from "you", any lane
  const seenNonces = new Set(ix.recv.filter((r) => r.nonce && fromYou(r)).map((r) => r.nonce));
  for (const n of seenNonces) {
    const r = receipts(ix, n, fromYou);
    const bad = notOnce(r);
    if (bad) v.push({ rule: "2-not-once", msg: `nonce ${n} was received as ${bad}`, refs: r.live.map(ref) });
  }

  for (const c of known) {
    const r = receipts(ix, c.nonce, fromYou);
    if (c.exit === 0) {
      if (r.live.length === 0) v.push({ rule: "1-lost", msg: `\`paw ${c.argv.join(" ")}\` exited 0 but ${c.nonce} never reached ${c.target?.join("/")}`, refs: [ref(c)] });
      else {
        delivered++;
        // late = more than 120s after the dm ended AND after every fault that overlapped the dm cleared
        const overlapping = ix.faults.filter((f) => f.begin <= c.end && f.end >= c.start);
        const deadline = Math.max(c.end, ...overlapping.map((f) => f.end)) + 120_000;
        if (r.all[0].t > deadline) v.push({ rule: "1-late", msg: `${c.nonce} arrived ${Math.round((r.all[0].t - c.end) / 1000)}s after the dm, past 120s after the faults it overlapped cleared`, refs: [ref(c), ref(r.all[0])] });
        const wrong = r.all.filter((x) => c.target && (x.space !== c.target[0] || x.name !== c.target[1]));
        if (wrong.length) v.push({ rule: "1-wrong-agent", msg: `${c.nonce} for ${c.target.join("/")} reached ${wrong.map((x) => `${x.space}/${x.name}`).join(",")}`, refs: wrong.map(ref) });
      }
    } else {
      if (!refusalReason(c.stderr, c.target?.[1])) v.push({ rule: "3-no-reason", msg: `\`paw ${c.argv.join(" ")}\` exited ${c.exit ?? c.signal} without saying why in the user's words: ${JSON.stringify(c.stderr.trim().slice(-300))}`, refs: [ref(c)] });
      if (r.all.length) v.push({ rule: "3-said-failed-but-delivered", msg: `\`paw dm\` said ${c.nonce} failed (exit ${c.exit}) but ${r.all[0].space}/${r.all[0].name} received it`, refs: [ref(c), ...r.all.map(ref)] });
      // 25s is the budget; 15s more is the stage in flight when it runs out. Measured through a 0/0.5/1/1.5s link
      // (scripts/measure-dm-link.ts): over by 0.4/0.8/9.0/2.6s — inside the 15s at every delay, so the bound doesn't grow
      // with the link (d034e14 added 4 worst-case link delays, up to +12s, after one 0.3s miss — review of PR #171)
      if (c.waitFor === 25 && !c.killed && (c.ms < 25_000 || c.ms > 40_000)) v.push({ rule: "4-budget", msg: `a --wait-for 25 dm gave up after ${(c.ms / 1000).toFixed(1)}s (want 25-40s)`, refs: [ref(c)] });
    }
    redeliveries += r.again.length;
  }
  if (delivered && redeliveries / delivered > REDELIVERY_RATE_BOUND) v.push({ rule: "5-redelivery-rate", msg: `${redeliveries} same-message redeliveries over ${delivered} deliveries (> ${REDELIVERY_RATE_BOUND * 100}%)`, refs: [] });
  // a never-seen name fails at once — when the mesh can answer. With the broker unreachable no implementation can read
  // the roster, so it can't tell an unknown name from an absent one: waiting out its budget is the honest no — excused
  // only by an outage no read gets through (a nats-down, a proxy-disable, a timeout toxic) in progress when the dm began
  // or starting within its first 5s, never by its wording. A reset-burst still leaves room for a sub-second read: a read
  // a reset cut is read again (src/dm.ts dmGate), so it gets one burst period more, not an excuse (82527eb excused any
  // overlap of any of these, a dm that queued on the lock included — review of PR #171). A latency toxic slows the read
  // itself: measured through a fixed 0/0.5/1/1.5s link (scripts/measure-dm-link.ts) the answer took 0.25/4.31/8.31/12.32s
  // = 0.25s + 8 link delays, so it gets 8 of the toxic's MEAN delay plus 3σ of its jitter over those 8 (B1's 1.5s ± 1s:
  // 5 + 12 + 4.9 = 21.9s). 9c5695b allowed 6 WORST-CASE delays (20s there), a count picked to fit two misses, and its
  // margin over the default budget was the only guard against the lock queue it was written for; that queue has a rule
  // of its own now — a never-seen name never waits on the lifecycle lock, the gate answers it from the roster
  // (4-unknown-busy).
  const UNKNOWN_MS = 5000;
  const UNKNOWN_RTTS = 8;
  const BLIND = (f) => ["nats-down", "proxy-disable"].includes(f.fault) || (f.fault === "toxic" && f.params?.type === "timeout");
  const blinded = (c) => ix.faults.some((f) => BLIND(f) && f.begin <= c.start + UNKNOWN_MS && (f.end ?? Infinity) >= c.start);
  const resetSlack = (c) => Math.max(0, ...ix.faults.filter((f) => f.fault === "reset-bursts" && f.begin <= c.end && (f.end ?? Infinity) >= c.start).map((f) => f.params?.everyMs ?? 0));
  const unknownBound = (c) => Math.round(UNKNOWN_MS + UNKNOWN_RTTS * linkDelayMs(c) + 3 * linkJitterMs(c) * Math.sqrt(UNKNOWN_RTTS / 3) + resetSlack(c));
  for (const c of unknown) {
    if (c.exit === 0) v.push({ rule: "4-unknown-succeeded", msg: `a dm to the never-seen name ${c.target?.[1]} exited 0`, refs: [ref(c)] });
    else if (!refusalReason(c.stderr, c.target?.[1])) v.push({ rule: "4-unknown-no-reason", msg: `a dm to the never-seen name ${c.target?.[1]} exited ${c.exit ?? c.signal} without saying why: ${JSON.stringify(c.stderr.trim().slice(-300))}`, refs: [ref(c)] });
    else if (/\bis busy — another paw command\b/.test(c.stderr)) v.push({ rule: "4-unknown-busy", msg: `a dm to the never-seen name ${c.target?.[1]} waited on the lifecycle lock (${(c.ms / 1000).toFixed(1)}s): ${JSON.stringify(c.stderr.trim().slice(-200))}`, refs: [ref(c)] });
    else if (!blinded(c) && c.ms >= unknownBound(c))
      v.push({ rule: "4-unknown-slow", msg: `a dm to the never-seen name ${c.target?.[1]} took ${(c.ms / 1000).toFixed(1)}s (want < ${(unknownBound(c) / 1000).toFixed(1)}s${linkDelayMs(c) ? `, under a ${linkDelayMs(c)}ms link` : ""}${resetSlack(c) ? `, resets every ${resetSlack(c) / 1000}s` : ""})`, refs: [ref(c)] });
  }
  const unknownAnswered = unknown.filter((c) => c.exit !== 0 && unknownNameRefusal(c.stderr, c.target?.[1])).length;

  // liveness
  const okDelivered = (c) => c.exit === 0 && receipts(ix, c.nonce, fromYou).all.length > 0;
  const perClass = {};
  for (const cls of CLASSES) perClass[cls] = known.some((c) => okDelivered(c) && faultsAt(c.start).some((f) => classOf(f) === cls));
  // a dm started while the broker was down, still running when it came back, then delivered exactly once
  const waitedThroughRestart = known.some((c) => okDelivered(c) && faultsAt(c.start).some((f) => f.fault === "nats-down" && c.end > f.end) && !notOnce(receipts(ix, c.nonce, fromYou)));
  // the dm's own link died under it (its publish black-holed, then the socket reset): the dm was still running when
  // the link came back, exited 0 and its agent got it exactly once
  const cuts = ix.faults.filter((f) => f.fault === "link-cut" && f.end !== null);
  const linkCrossed = known.filter((c) => c.forced === "link-cut" && cuts.some((f) => f.params.dmStep === c.step && c.start < f.begin && c.end > f.end));
  const linkDelivered = linkCrossed.filter((c) => okDelivered(c) && !notOnce(receipts(ix, c.nonce, fromYou))).length;
  const gaveUpRefused = known.some((c) => c.exit !== 0 && /mesh unreachable/.test(c.stderr) && faultsAt(c.start).some((f) => f.fault === "proxy-disable"));
  const inFlightDuringFault = known.filter((c) => ix.faults.some((f) => c.start <= f.end && (c.end ?? c.start) >= f.begin)).length;
  const liveness = { ...Object.fromEntries(CLASSES.map((k) => [`delivered-during-${k}`, perClass[k]])), linkCutCrossedAndDelivered: linkDelivered, linkCutCrossed: linkCrossed.length, waitedThroughBrokerRestart: waitedThroughRestart, gaveUpMeshUnreachable: gaveUpRefused, unknownNameRan: unknownAnswered, inFlightDuringFaults: inFlightDuringFault, dms: known.length, delivered, redeliveries };
  const livenessOk = CLASSES.every((k) => perClass[k]) && linkDelivered > 0 && waitedThroughRestart && gaveUpRefused && unknownAnswered > 0 && inFlightDuringFault >= 20;
  ev.push(...known.slice(0, 5).map(ref));
  return verdict("B1-dm-delivered-once-or-honest-no", "B1", { violations: v, liveness, livenessOk, evidence: ev });
}
