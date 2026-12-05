// B10 — a `paw cron` wake-up reaches its agent as one DM from "cron" per due fire; missed fires collapse into
// one; a one-shot due during a broker outage is still delivered once afterwards; a keeper tick always ends.
import { incarnations, REDELIVERY_BOUND, ref, verdict } from "./lib.mjs";

const MIN = 60_000;

export function b10(ix) {
  const v = [];
  const cron = ix.plan.setup.cron;
  const pause = ix.faults.find((f) => f.fault === "keeper-pause");
  const fromCron = (r) => r.fromName === "cron" && !r.redelivery && !r.repeat && !r.historical;
  // (1) the one-shot: exactly one message, from "cron" — and at most REDELIVERY_BOUND marked re-deliveries of it
  // (lib.notOnce; the one-shot's text has no nonce, so it is counted here by its tag)
  const one = ix.recv.filter((r) => r.space === "beta" && r.name === cron.oneShot.agent && (r.text ?? "").includes(`CRON-1 ${cron.oneShot.tag}`));
  const oneFirst = one.filter(fromCron);
  const oneLive = one.filter((r) => !r.historical);
  if (oneFirst.length !== 1) v.push({ rule: "1-one-shot", msg: `the one-shot CRON-1 reached ${cron.oneShot.agent} as ${oneFirst.length} message(s) from "cron" (want exactly 1)`, refs: one.map(ref) });
  else if (oneLive.length > 1 + REDELIVERY_BOUND) v.push({ rule: "1-one-shot", msg: `the one-shot CRON-1 reached ${cron.oneShot.agent} ${oneLive.length} times (want 1, at most ${REDELIVERY_BOUND} marked re-delivery)`, refs: oneLive.map(ref) });
  for (const r of one.filter((r) => r.fromName !== "cron")) v.push({ rule: "1-sender", msg: `a cron fire reached ${r.name} as from "${r.fromName}", not "cron"`, refs: [ref(r)] });
  // (2) recurring: at most one catch-up after the pause; never two fires for one due occurrence. Every fire names the
  // occurrence its tick claimed (src/cron.ts fireText: `due <UTC minute>`), so a fire that ARRIVES late is told from a
  // second fire by its stamp: under a 1.5-2.5s link a keeper tick delivered its one fire 56s after claiming it, 52s
  // before the next tick's on-time fire (4242 round 3), and bucketing arrivals by minute read that as two fires.
  // b4cab15 blanked out every minute within a latency toxic + 3 min instead, as for an outage (review of PR #171); the
  // stamp needs neither window — two distinct fires for one occurrence is a double claim or a re-send, outage or not.
  const rec = ix.recv.filter((r) => r.space === "beta" && r.name === cron.recurring.agent && (r.text ?? "").includes(`CRON-R ${cron.recurring.tag}`) && fromCron(r)).sort((a, b) => a.t - b.t);
  const dueOf = (r) => /\bdue (\d{4}-\d\d-\d\dT\d\d:\d\dZ)/.exec(r.text ?? "")?.[1];
  for (const r of rec.filter((r) => !dueOf(r))) v.push({ rule: "2-no-due", msg: `a CRON-R fire reached ${r.name} without the occurrence it fires for ("due <minute>")`, refs: [ref(r)] });
  const byDue = new Map();
  for (const r of rec.filter(dueOf)) (byDue.get(dueOf(r)) ?? byDue.set(dueOf(r), []).get(dueOf(r))).push(r);
  for (const [due, rs] of byDue) if (rs.length > 1) v.push({ rule: "2-two-in-a-minute", msg: `${rs.length} CRON-R fires for the ${due} occurrence reached ${cron.recurring.agent}`, refs: rs.map(ref) });
  let before = 0;
  let afterResume = 0;
  let resumedIn = null;
  if (pause) {
    before = rec.filter((r) => r.t < pause.begin).length;
    const burst = rec.filter((r) => r.t >= pause.end && r.t <= pause.end + 50_000);
    if (burst.length > 2 || new Set(burst.map(dueOf)).size < burst.length) v.push({ rule: "2-no-collapse", msg: `${burst.length} CRON-R fires right after the keeper resumed (missed fires must collapse into one)`, refs: burst.map(ref) });
    const inPause = rec.filter((r) => r.t > pause.begin + 45_000 && r.t < pause.end);
    if (inPause.length) v.push({ rule: "2-fired-while-paused", msg: `${inPause.length} CRON-R fire(s) arrived while no keeper tick ran`, refs: inPause.map(ref) });
    const firstAfter = rec.find((r) => r.t >= pause.end);
    afterResume = rec.filter((r) => r.t >= pause.end).length;
    resumedIn = firstAfter ? firstAfter.t - pause.end : null;
    if (!firstAfter || firstAfter.t > pause.end + 2 * MIN + 30_000) v.push({ rule: "2-not-resumed", msg: `CRON-R fires did not resume within 2 periods of the keeper resuming`, refs: [] });
  }
  // (3) `paw cron ls` stops listing the one-shot once delivered
  if (oneFirst.length) {
    const stale = ix.clis.filter((c) => c.argv[0] === "cron" && c.argv[1] === "ls" && c.exit === 0 && c.start > oneFirst[0].t + 90_000 && (c.stdout ?? "").includes(cron.oneShot.tag));
    if (stale.length) v.push({ rule: "3-one-shot-listed", msg: `\`paw cron ls\` still listed the delivered one-shot`, refs: stale.slice(0, 3).map(ref) });
  }
  // (4) no `paw global` older than 16 min
  for (const i of incarnations(ix, (p) => (p.role === "cli" && p.verb === "global" ? "global" : null))) if (i.last - i.first > 16 * MIN) v.push({ rule: "4-tick-never-ended", msg: `a keeper tick (pid ${i.pid}) lived ${Math.round((i.last - i.first) / MIN)} min`, refs: [`ps@${i.first}`] });

  // liveness
  const due = ix.t0 + cron.oneShot.dueAt;
  const downAtDue = ix.faults.find((f) => f.fault === "nats-down" && f.begin <= due && f.end >= due);
  const ticks = ix.clis.filter((c) => c.lane === "keeper");
  const tickInOutage = !!downAtDue && ticks.some((c) => c.start <= downAtDue.end && (c.end ?? ix.endAt) >= downAtDue.begin);
  const burst = ix.events.find((e) => e.kind === "keeper.burst");
  const concurrent = !!burst && ticks.filter((c) => c.cid?.startsWith(`${burst.step}-`) && c.end !== null).length === 2;
  const pauseMs = pause ? pause.end - pause.begin : 0;
  const liveness = { recurringBeforePause: before, recurringAfterPause: afterResume, resumedAfterMs: resumedIn, pauseMs, tickDuringBrokerOutageAtDue: tickInOutage, concurrentTicks: concurrent, oneShotDeliveries: oneFirst.length };
  return verdict("B10-cron-fires-once-and-the-tick-ends", "B10", { violations: v, liveness, livenessOk: before >= 1 && afterResume >= 1 && pauseMs >= 3 * MIN - 5_000 && tickInOutage && concurrent });
}
