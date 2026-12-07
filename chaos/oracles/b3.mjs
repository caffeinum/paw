// B3 — every line typed in `paw chat @agent` reaches it exactly once and in order, unless chat said `✕ not sent`;
// `/retry` never doubles a line ("once" = lib.notOnce); the agent's replies appear on screen; /quit exits 0 within 10s.
// "In order" is the order of the FIRST hand-offs, read with the same at-least-once accommodation as "once": a line
// whose first hand-off cotal lost reaches the agent marked as a re-delivery, after ack_wait (rule 2, 2b).
// Read as user vocabulary only: `✕ not sent`, `◌ sending`, the reply text. Never layout, colour or times.
import { notOnce, receipts, REDELIVERY_RATE_BOUND, ref, verdict, within } from "./lib.mjs";

export function b3(ix) {
  const v = [];
  const sessions = Object.entries(ix.chat);
  let sendingThenDelivered = false;
  let deliveredInFault = false;
  let earlyInOrder = sessions.length > 0;
  // (1b) no chat line reaches an agent that nobody typed — against every session's typed lines
  const typedAll = new Set(sessions.flatMap(([, evs]) => evs.filter((e) => e.kind === "chat.type").map((e) => e.nonce)));
  const chatTargets = new Set(sessions.map(([, evs]) => `${evs.find((e) => e.kind === "chat.start")?.space ?? "beta"}/${evs.find((e) => e.kind === "chat.start")?.target ?? "s1"}`));
  const strangers = ix.recv.filter((r) => chatTargets.has(`${r.space}/${r.name}`) && /^L\d+:/.test(r.text ?? "") && !typedAll.has(r.nonce));
  if (strangers.length) v.push({ rule: "1-stranger", msg: `${strangers.length} chat line(s) reached an agent that no session typed`, refs: strangers.slice(0, 5).map(ref) });
  for (const [session, evs] of sessions) {
    const start = evs.find((e) => e.kind === "chat.start");
    const end = evs.find((e) => e.kind === "chat.end");
    const quit = evs.find((e) => e.kind === "chat.quit");
    const typed = evs.filter((e) => e.kind === "chat.type");
    const screens = evs.filter((e) => e.kind === "pty.screen");
    const screen = screens.map((e) => e.text).join("");
    const target = start?.target ?? "s1";
    const firstOf = (n) => receipts(ix, n, (r) => r.name === target && r.space === (start?.space ?? "beta"));
    const got = typed.map((tl) => ({ tl, r: firstOf(tl.nonce) }));
    const missing = got.filter((g) => g.r.live.length === 0);
    // (1) the received set = typed minus what chat said it did not send: a missing line is accounted for when the
    // quit screen names it (it lists kept/unsent lines in full), else by one of chat's `✕ not sent to …` verdicts
    // (one transcript line per give-up — the footer's `✕ N not sent` count is a repaint and is not counted)
    const quitScreen = quit ? screens.filter((e) => e.t >= quit.t).map((e) => e.text).join("") : "";
    const verdicts = (screen.match(/✕ not sent to /g) ?? []).length;
    const unexplained = missing.filter((g) => !quitScreen.includes(g.tl.nonce));
    if (unexplained.length > verdicts) v.push({ rule: "1-lost", msg: `${session}: ${unexplained.length} typed line(s) never reached ${target}, the quit screen didn't name them, and chat gave only ${verdicts} "✕ not sent" verdict(s): ${unexplained.slice(0, 5).map((g) => g.tl.line.split(":")[0]).join(",")}`, refs: unexplained.slice(0, 5).map((g) => ref(g.tl)) });
    // (2) order. A line chat gave up on (`✕ not sent`) and the user then `/retry`d goes out again at the BACK of the
    // queue (src/outbox.ts retry), behind lines typed after it: the header's "unless chat said ✕ not sent" — so a
    // line with a `✕ not sent` verdict and then a /retry between its typing and its first receipt is left out.
    const retries = evs.filter((e) => e.kind === "chat.retry");
    const gaveUp = screens.filter((e) => /✕ not sent to /.test(e.text));
    const resent = (g) => retries.some((x) => x.t > g.tl.t && x.t <= g.r.live[0].t && gaveUp.some((s) => s.t > g.tl.t && s.t <= x.t));
    const delivered = got.filter((g) => g.r.live.length && !resent(g)).sort((a, b) => a.r.live[0].t - b.r.live[0].t);
    // The order of the FIRST hand-offs: each line's first receipt without cotal's re-delivery marker (lib.receipts
    // `first`). cotal hands a line to the agent first in stream order — the order paw published it in. A hand-off lost
    // on the way (the seat's link black-holed under it, a consumer rebuilt mid-fetch) is re-delivered after the DM
    // durable's ack_wait (60s, cotal core's dmDurableConfig: explicit ack, no max_ack_pending) and MARKED to the agent —
    // `(broker redelivery, delivery 2: prior model handoff unknown)` — so it lands after lines typed later. That is
    // cotal's at-least-once recovery, the one "once" (lib.notOnce) already admits, not an order paw broke (round 5:
    // 4242 L96 and 1841650604 L114 twice — each the one line of its session typed ~1s into a timeout toxic, its only
    // receipt delivery 2 exactly 60.0s after it was typed, every other line's first hand-off in typed order). Such a line
    // is judged by (2b), not placed here; a line paw published late still arrives UNMARKED, out of order: a 2-order.
    const handed = delivered.filter((g) => g.r.first.length).sort((a, b) => a.r.first[0].t - b.r.first[0].t);
    const order = handed.map((g) => typed.indexOf(g.tl));
    for (let i = 1; i < order.length; i++)
      if (order[i] < order[i - 1]) {
        v.push({ rule: "2-order", msg: `${session}: ${typed[order[i]].line.split(":")[0]} was handed to ${target} after ${typed[order[i - 1]].line.split(":")[0]} but was typed before it — first hand-offs out of typed order`, refs: [ref(handed[i].r.first[0]), ref(handed[i - 1].r.first[0])] });
        break;
      }
    // (2b) a line whose first hand-off never reached the agent (every live receipt marked) is cotal's recovery, bounded:
    // at most REDELIVERY_RATE_BOUND of the session's delivered lines (B1's bound on re-deliveries; round 5 measured 0 or
    // 1 such line per session, ≤ 0.77%). A seat that loses first hand-offs systematically — cotal's, or paw's patches of
    // the seat's nats.js — fails here even when the late copies happen to arrive in order.
    const deliveredLines = got.filter((g) => g.r.live.length);
    const lostFirst = deliveredLines.filter((g) => !g.r.first.length);
    if (lostFirst.length && lostFirst.length / deliveredLines.length > REDELIVERY_RATE_BOUND)
      v.push({ rule: "2-redelivered", msg: `${session}: ${lostFirst.length} of ${deliveredLines.length} lines reached ${target} only as cotal re-deliveries (> ${REDELIVERY_RATE_BOUND * 100}%): ${lostFirst.slice(0, 5).map((g) => g.tl.line.split(":")[0]).join(",")}`, refs: lostFirst.slice(0, 5).map((g) => ref(g.r.live[0])) });
    // (3) never two messages for one line
    for (const g of got) if (notOnce(g.r)) v.push({ rule: "3-twice", msg: `${session}: ${g.tl.line.split(":")[0]} reached ${target} as ${notOnce(g.r)}`, refs: g.r.live.map(ref) });
    // (4) what the quit screen calls unsent is absent — not the lines it lists as unconfirmed (published, no ack: they
    // may have landed; src/chat.ts printUnsent)
    const afterQuit = quitScreen.split(/◌ \d+ messages? unconfirmed/)[0];
    for (const m of afterQuit.matchAll(/(L\d+):(n[0-9a-z]{6,})/g)) {
      if (!/not sent|unsent|held/i.test(afterQuit)) break;
      if (firstOf(m[2]).live.length) v.push({ rule: "4-unsent-arrived", msg: `${session}: quit listed ${m[1]} as not sent, but ${target} received it`, refs: [ref(quit)] });
    }
    // (5) replies the agent sent while chat was open appear on screen
    if (start && end)
      for (const s of ix.send.filter((s) => s.name === target && s.to === "you" && /^re:L\d+/.test(s.text) && s.t > start.t + 3000 && s.t < (quit?.t ?? end.t) - 5000 && typed.some((tl) => tl.nonce === s.nonce)))
        if (!screen.includes(s.text)) v.push({ rule: "5-reply-unseen", msg: `${session}: ${target}'s reply "${s.text}" never appeared on the chat screen`, refs: [ref(s)] });
    // (6) /quit exits 0 within 10s
    if (!end || end.exit !== 0 || end.quitMs === null || end.quitMs > 10_000) v.push({ rule: "6-quit", msg: `${session}: /quit → exit ${end?.exit ?? "none"}${end?.signal ? ` (signal ${end.signal})` : ""} after ${end?.quitMs ?? "∞"}ms (want exit 0 within 10s)`, refs: [ref(end ?? quit)] });

    const sendingAt = screens.find((e) => /◌ sending/.test(e.text))?.t;
    if (sendingAt && delivered.some((g) => g.r.live[0].t > sendingAt)) sendingThenDelivered = true;
    const netFaults = ix.faults.filter((f) => ["toxic", "reset-bursts", "proxy-disable", "nats-down"].includes(f.fault));
    if (delivered.some((g) => netFaults.some((f) => within(g.tl.t, f.begin, f.end)))) deliveredInFault = true;
    const early = got.filter((g) => g.tl.early);
    if (!(early.length && early.every((g) => g.r.live.length) && early.every((g, i) => i === 0 || g.r.live[0].t >= early[i - 1].r.live[0].t))) earlyInOrder = false;
  }
  const liveness = { sessions: sessions.length, sendingThenDelivered, deliveredInFault, earlyInOrder };
  return verdict("B3-chat-lines-once-in-order", "B3", { violations: v, liveness, livenessOk: sessions.length > 0 && sendingThenDelivered && deliveredInFault && earlyInOrder });
}
