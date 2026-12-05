// B1 — a `paw dm` that exits 0 reaches its agent exactly once (lib.notOnce: one message, at most one marked
// re-delivery, and fewer than 2% re-deliveries over the run); one that exits non-zero says why in the user's words
// (vocab.mjs) and is never delivered afterwards; an unknown name fails at once.
import { notOnce, receipts, ref, verdict, within } from "./lib.mjs";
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
  // the worst latency toxic (latency + jitter) a cli overlapped
  const linkDelayMs = (c) =>
    Math.max(0, ...ix.faults.filter((f) => f.fault === "toxic" && f.params?.type === "latency" && f.begin <= c.end && (f.end ?? Infinity) >= c.start).map((f) => (f.params.attributes?.latency ?? 0) + (f.params.attributes?.jitter ?? 0)));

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
      // the overrun is the stage in flight (a dial, one manager probe, one publish ack): a few round trips, so a latency
      // toxic adds 4 link delays, as for an unknown name (123 round 3b: 40.3s under a 1.5s+1s link)
      const budgetMax = 40_000 + 4 * linkDelayMs(c);
      if (c.waitFor === 25 && !c.killed && (c.ms < 25_000 || c.ms > budgetMax)) v.push({ rule: "4-budget", msg: `a --wait-for 25 dm gave up after ${(c.ms / 1000).toFixed(1)}s (want 25-${budgetMax / 1000}s)`, refs: [ref(c)] });
    }
    redeliveries += r.again.length;
  }
  if (delivered && redeliveries / delivered > 0.02) v.push({ rule: "5-redelivery-rate", msg: `${redeliveries} same-message redeliveries over ${delivered} deliveries (> 2%)`, refs: [] });
  // a never-seen name fails at once — when the mesh can answer. With the broker unreachable no implementation can read
  // the roster, so it can't tell an unknown name from an absent one: waiting out its budget is the honest no. Judged by
  // the FAULTS the dm ran into, never by its wording (a dm that met an outage behind a busy lifecycle lock said "busy",
  // also true — 3 of round 2's 9 slow cases). A latency toxic slows the read itself: the roster read is ~6 round trips
  // (TCP, INFO, CONNECT/PONG, the presence watch's consumer and its snapshot), so it gets 6 link delays more — 4 read
  // paw's own correct answer at its 16s read cap as slow (15.1s/16.0s under a 1.5s+1s link, round 3 final).
  const UNKNOWN_MS = 5000;
  const UNKNOWN_RTTS = 6;
  const BLINDING = new Set(["nats-down", "proxy-disable", "reset-bursts"]);
  const blinded = (c) => ix.faults.some((f) => f.begin <= c.end && (f.end ?? Infinity) >= c.start && (BLINDING.has(f.fault) || (f.fault === "toxic" && f.params?.type === "timeout")));
  for (const c of unknown) {
    if (c.exit === 0) v.push({ rule: "4-unknown-succeeded", msg: `a dm to the never-seen name ${c.target?.[1]} exited 0`, refs: [ref(c)] });
    else if (!refusalReason(c.stderr, c.target?.[1])) v.push({ rule: "4-unknown-no-reason", msg: `a dm to the never-seen name ${c.target?.[1]} exited ${c.exit ?? c.signal} without saying why: ${JSON.stringify(c.stderr.trim().slice(-300))}`, refs: [ref(c)] });
    else if (!blinded(c) && c.ms >= UNKNOWN_MS + UNKNOWN_RTTS * linkDelayMs(c))
      v.push({ rule: "4-unknown-slow", msg: `a dm to the never-seen name ${c.target?.[1]} took ${(c.ms / 1000).toFixed(1)}s (want < ${((UNKNOWN_MS + UNKNOWN_RTTS * linkDelayMs(c)) / 1000).toFixed(1)}s${linkDelayMs(c) ? `, under a ${linkDelayMs(c)}ms link` : ""})`, refs: [ref(c)] });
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
