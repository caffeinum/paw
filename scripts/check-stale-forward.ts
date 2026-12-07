/** Hermetic checks for the peer ledger and the stale-id forwarder's decisions (no mesh, no claude). */
import { existsSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PAW_HOME = mkdtempSync(join(tmpdir(), "pawstalechk-"));
const L = await import("../src/peer-ledger.ts");
const F = await import("../src/stale-forward.ts");
const { nameReplyTargets } = await import("../src/log.ts");
const { standInActor } = await import("../src/sleep-state.ts");
const { ADDRESSING_BRIEF } = await import("../src/brief.ts");
const { meshBrief } = await import("../src/connector.ts");
const { kitBrief } = await import("../src/kit.ts");

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const throws = (f: () => unknown) => {
  try {
    f();
    return false;
  } catch {
    return true;
  }
};

const OLD = "local.UDWRH5U4HBQTZ2LSYPM2AMFOQ2E33UPXYJCSYYGK7QNZK5H3KMHTLHHJ";
const NEW = "local.UA7YYP5MJQDFQEFZGDCGEVRBSO2L7VD3HN475X7QHH2YZBCGX3TITX4X";
const QEA = "local.QUEUEEA";

// ── ledger ──────────────────────────────────────────────────────────────────────────────────────
const led: Record<string, { name: string; first: number; last: number }> = {};
ok("observe records a new id", L.observe(led, OLD, "evals", 1000) && led[OLD].name === "evals");
ok("observe of the same heartbeat is no change", !L.observe(led, OLD, "evals", 1000));
ok("observe widens last", L.observe(led, OLD, "evals", 2000) && led[OLD].last === 2000 && led[OLD].first === 1000);
L.observe(led, NEW, "evals", 5000);
L.observe(led, QEA, "queue-ea", 900);
ok("newest incarnation is the later first-seen", L.newestIdFor(led, "evals") === NEW);
ok("old id is an old instance", L.isOldInstance(led, OLD) && !L.isOldInstance(led, NEW));
ok("label: old id → 'evals (old instance)'", L.peerLabel(led, OLD) === "evals (old instance)");
ok("label: current id → 'evals'", L.peerLabel(led, NEW) === "evals");
ok("label: a name passes through", L.peerLabel(led, "evals") === "evals");
ok("label: an unknown id stays the raw id (never guessed)", L.peerLabel(led, "local.NOPE") === "local.NOPE");
ok("ledgerName has no suffix", L.ledgerName(led, OLD) === "evals");

const pr = { a: { name: "x", first: 0, last: 0 }, b: { name: "y", first: 0, last: 100 }, c: { name: "z", first: 0, last: 200 } };
L.pruneLedger(pr, 1000, 950, 10);
ok("prune drops entries unseen past max age", !("a" in pr) && "b" in pr && "c" in pr);
L.pruneLedger(pr, 1000, 10_000, 1);
ok("prune keeps the newest under the cap", Object.keys(pr).join() === "c");

ok("missing ledger file reads as empty", Object.keys(L.readLedger("s1")).length === 0);
L.writeLedger("s1", led);
ok("ledger round-trips through disk", L.readLedger("s1")[OLD].name === "evals" && existsSync(L.ledgerPath("s1")));
ok("labelPeer reads the on-disk ledger", L.labelPeer("s1", OLD) === "evals (old instance)");
mkdirSync(join(process.env.PAW_HOME!, "spaces", "bad"), { recursive: true });
writeFileSync(L.ledgerPath("bad"), "{nope");
ok("a corrupt ledger fails loud", throws(() => L.readLedger("bad")));

// ── transcript reply naming ─────────────────────────────────────────────────────────────────────
const blocks = nameReplyTargets("s1", [
  { kind: "reply", to: OLD, text: "hi" },
  { kind: "reply", to: "global", text: "wake x" },
  { kind: "reply", to: "local.UNKNOWN", text: "?" },
  { kind: "assistant", text: "plain" },
] as never);
ok("↩ old id renders as 'evals (old instance)'", (blocks[0] as { to: string }).to === "evals (old instance)");
ok("↩ a name is untouched", (blocks[1] as { to: string }).to === "global");
ok("↩ an unknown id stays the id", (blocks[2] as { to: string }).to === "local.UNKNOWN");
ok("non-reply blocks pass through", blocks[3].kind === "assistant");

// ── forwarder decisions ─────────────────────────────────────────────────────────────────────────
const base = {
  recipient: OLD,
  sender: QEA,
  ledger: { [OLD]: { name: "evals", first: 1000, last: 2000 }, [NEW]: { name: "evals", first: 5000, last: 9000 }, [QEA]: { name: "queue-ea", first: 1, last: 9000 } },
  live: [{ id: NEW, name: "evals" }, { id: QEA, name: "queue-ea" }],
  rosterFresh: true,
  asleep: () => false,
  alreadyForwarded: false,
  sentAt: 8000,
};
const d0 = F.decideForward(base);
ok("the incident: DM to evals' old id → forward to its live instance", d0.action === "forward" && d0.to === NEW && d0.name === "evals", JSON.stringify(d0));
ok("a live recipient is left alone", F.decideForward({ ...base, recipient: NEW }).action === "skip");
ok("an id the ledger doesn't know is never guessed", F.decideForward({ ...base, recipient: "local.WHO" }).action === "skip");
ok("never forwarded twice", F.decideForward({ ...base, alreadyForwarded: true }).action === "skip");
ok("recipient seen alive at/after send (catch-up) → skip", F.decideForward({ ...base, sentAt: 1500 }).action === "skip");
ok("a sleeping/waking name belongs to the sleep host", F.decideForward({ ...base, asleep: (n) => n === "evals" }).action === "skip");
{
  // 4242 round 3c, B4 `4-lost`: s4's sleep record was still waking (two failed wakes) while a recovery wake had brought up
  // another incarnation; that one was SIGKILLed and a DM to it was skipped as the sleep host's, which reads only its
  // stand-in and the incarnation it slept (rec.lastId)
  const waking = { ...base, asleep: (n: string) => n === "evals" };
  ok("a waking name's DM to the incarnation it slept is the sleep host's", F.decideForward({ ...waking, sleepReads: (_n, r) => r === OLD }).action === "skip");
  const other = F.decideForward({ ...waking, sleepReads: () => false });
  ok("a waking name's DM to an incarnation the sleep host doesn't read is forwarded to the live one", other.action === "forward" && other.to === NEW, JSON.stringify(other));
}
ok("a stand-in recipient belongs to the sleep host", F.decideForward({ ...base, recipient: `local.${standInActor("s1", "evals")}` }).action === "skip");
{
  // chaos 4242 round 3, B4 `4-lost`: s3 woke from a sleep, crashed later, and the observer's by-name DM (every s3 record
  // offline) went to the retired stand-in's id — skipped as "the sleep host's", and nothing ever forwarded it
  const SI = `local.${standInActor("s1", "evals")}`;
  const retired = { ...base, recipient: SI, standIn: { name: "evals", last: 3000 } };
  const r = F.decideForward(retired);
  ok("a DM to a stand-in that had retired before it was sent → forwarded to the agent's live instance", r.action === "forward" && r.to === NEW, JSON.stringify(r));
  ok("…held while the agent has no live instance yet", F.decideForward({ ...retired, live: [{ id: QEA, name: "queue-ea" }] }).action === "hold");
  ok("a DM sent while the stand-in stood in is the sleep host's (the wake re-delivers it)", F.decideForward({ ...retired, standIn: { name: "evals", last: 8000 } }).action === "skip");
  ok("a retired stand-in's DM while its agent sleeps again is the sleep host's", F.decideForward({ ...retired, asleep: (n) => n === "evals" }).action === "skip");
}
ok("no live instance yet → hold", F.decideForward({ ...base, live: [{ id: QEA, name: "queue-ea" }] }).action === "hold");
ok("roster not current → hold", F.decideForward({ ...base, rosterFresh: false }).action === "hold");
ok("two live instances → ambiguous skip", F.decideForward({ ...base, live: [...base.live, { id: "local.OTHER", name: "evals" }] }).action === "skip");
ok("never forwards to a different name", F.decideForward({ ...base, live: [{ id: "local.X", name: "evals-reviewer" }] }).action === "hold");
ok("a forward (addressed to the live id) is never re-forwarded — no loop", F.decideForward({ ...base, recipient: NEW, sender: QEA }).action === "skip");
{
  // chaos round 2, B4 `1-exit0-lost`/`4-lost`: s4 SIGKILLed at 400.0s read `idle` until 406.3s, and a DM sent in that
  // window was settled "recipient is live" for good — the dead id's last heartbeat PREDATES the DM.
  const killed = { ...base, live: [{ id: OLD, name: "evals" }, { id: QEA, name: "queue-ea" }], ledger: { ...base.ledger, [OLD]: { name: "evals", first: 1000, last: 7900 } }, sentAt: 8000 };
  const d = F.decideForward(killed);
  ok("a recipient that reads live but hasn't heartbeated since the DM is HELD, not settled", d.action === "hold" && d.awaitingBeat === true, JSON.stringify(d));
  const beat = F.decideForward({ ...killed, ledger: { ...killed.ledger, [OLD]: { name: "evals", first: 1000, last: 8100 } } });
  ok("…its next heartbeat after the DM settles it as live, quietly", beat.action === "skip" && F.QUIET_SKIPS.has(beat.reason), JSON.stringify(beat));
  const gone = F.decideForward({ ...killed, live: [{ id: NEW, name: "evals" }, { id: QEA, name: "queue-ea" }] });
  ok("…its record went stale and the agent came back: forwarded to the new incarnation", gone.action === "forward" && gone.to === NEW, JSON.stringify(gone));
  const none = F.decideForward({ ...killed, live: [{ id: QEA, name: "queue-ea" }] });
  ok("…nothing live yet: held as a DM to a dead id (logged once), not awaiting a beat", none.action === "hold" && !none.awaitingBeat, JSON.stringify(none));
  const src = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "src", "stale-forward.ts"), "utf8");
  ok("the tail logs a dead id's hold once per seq, and never an awaiting-beat or awaiting-hand-off hold", /!d\.awaitingBeat && !d\.awaitingHandOff && !holdSaid\.has\(seq\)/.test(src));
  // review of PR #171: cotal refreshes a record on a heartbeat QUIETLY (no `roster` event), and the ledger learned
  // heartbeats only from that event — a DM to a live agent whose last status CHANGE predated it was held until some
  // other peer changed status (up to 30 min in a quiet space), and a stand-in's `last` went stale the same way
  ok("every decision re-reads the live roster into the ledger and the stand-ins first (heartbeats are quiet)", /const roster = ep\.getRoster\(\);\s*learnRoster\(roster\);\s*const taken = await handedOver\(recipient, seq, roster\);\s*const d = decideForward\(/.test(src));
  // cross-machine skew: the sender's clock 90s ahead of a live recipient's — its beats stay "before" the DM for 90s
  const skewed = { ...killed, sentAt: 8000 + 90_000 };
  ok("a sender clock ahead of the recipient's keeps a live recipient's DM held on `ts` alone", F.decideForward(skewed).action === "hold");
  const twoBeats = F.decideForward({ ...skewed, beatAtHold: 7900, ledger: { ...killed.ledger, [OLD]: { name: "evals", first: 1000, last: 7900 + 2 * F.HEARTBEAT_MS } } });
  ok("…two beats past the one it had when the hold began (its own clock) settle it as live, quietly", twoBeats.action === "skip" && F.QUIET_SKIPS.has(twoBeats.reason), JSON.stringify(twoBeats));
  const oneBeat = F.decideForward({ ...skewed, beatAtHold: 7900, ledger: { ...killed.ledger, [OLD]: { name: "evals", first: 1000, last: 7900 + F.HEARTBEAT_MS } } });
  ok("…one beat is not enough (a beat published before the DM may reach the forwarder after it)", oneBeat.action === "hold", JSON.stringify(oneBeat));
  const deadSkew = F.decideForward({ ...skewed, beatAtHold: 7900, live: [{ id: NEW, name: "evals" }, { id: QEA, name: "queue-ea" }] });
  ok("…a recipient that never beats again is still forwarded to its next incarnation", deadSkew.action === "forward" && deadSkew.to === NEW, JSON.stringify(deadSkew));
  ok("the hold's first beat is remembered per seq and dropped when it settles", /beatAtHold\.set\(seq, ledger\[recipient\]\.last\)/.test(src) && /beatAtHold\.delete\(seq\)/.test(src));
}

{
  // chaos 4242, round 6 run, B4 `1-exit0-lost` ×2 + `4-lost`: `paw stop s3` waited 14s on the lifecycle lock, two dms
  // (and the observer's) went to the LIVE s3 in that gap, the forwarder settled them "recipient is live" on its next
  // heartbeat, and the stop deprovisioned s3's inbox with them unread 4-9s later; s3's next incarnation never got them.
  const ran = { ...base, live: [{ id: OLD, name: "evals" }, { id: QEA, name: "queue-ea" }], ledger: { ...base.ledger, [OLD]: { name: "evals", first: 1000, last: 8100 } }, sentAt: 8000 };
  const waiting = F.decideForward({ ...ran, handedOver: false });
  ok("a live seat that beat after the DM but hasn't taken it (its durable's ack floor) is HELD, quietly", waiting.action === "hold" && waiting.awaitingHandOff === true, JSON.stringify(waiting));
  const took = F.decideForward({ ...ran, handedOver: true });
  ok("…once it took it, settled as live, quietly", took.action === "skip" && F.QUIET_SKIPS.has(took.reason), JSON.stringify(took));
  ok("…no durable to read (not a seat): settled on the beat, as before", F.decideForward(ran).action === "skip");
  const stopped = { ...ran, live: [{ id: QEA, name: "queue-ea" }] };
  const diedUnread = F.decideForward({ ...stopped, live: [{ id: NEW, name: "evals" }, { id: QEA, name: "queue-ea" }], unreadWhileLive: true });
  ok("it was stopped with the DM untaken (its durable gone with it): forwarded to the next incarnation", diedUnread.action === "forward" && diedUnread.to === NEW, JSON.stringify(diedUnread));
  const notYet = F.decideForward({ ...stopped, unreadWhileLive: true });
  ok("…held as a DM to a dead id while no incarnation is up", notYet.action === "hold" && !notYet.awaitingHandOff && !notYet.awaitingBeat, JSON.stringify(notYet));
  const stillThere = F.decideForward({ ...stopped, live: [{ id: NEW, name: "evals" }, { id: QEA, name: "queue-ea" }], handedOver: false });
  ok("…its durable still readable and untaken after it died: forwarded too", stillThere.action === "forward" && stillThere.to === NEW, JSON.stringify(stillThere));
  ok("a dead recipient never read untaken stays \"alive when it was sent\" (unchanged)", F.decideForward({ ...stopped, live: [{ id: NEW, name: "evals" }, { id: QEA, name: "queue-ea" }] }).action === "skip");
  const src = (await import("node:fs")).readFileSync(join(import.meta.dirname, "..", "src", "stale-forward.ts"), "utf8");
  ok("an untaken DM is persisted as unread when first held (a stop deprovisions the durable; the mailbox may restart)", /if \(d\.action === "hold" && d\.awaitingHandOff && !unread\.has\(seq\)\) \{\s*unread\.add\(seq\);\s*state\.unread = \[\.\.\.unread\];\s*writeState\(space, state\);/.test(src));
  ok("the hand-off is the seat's own durable (kind agent + its lifecycle), a missing durable is no evidence, anything else throws", /p\.card\.kind === "agent"/.test(src) && /dmDurable\(key\.owner, key\.actor/.test(src) && /JetStreamApiCodes\.ConsumerNotFound\) return undefined;\s*throw e;/.test(src));
}

const now = 100_000;
const roster = [
  { card: { id: NEW, name: "evals" }, status: "idle", ts: now - 1000 },
  { card: { id: OLD, name: "evals" }, status: "idle", ts: now - 60_000 },
  { card: { id: `local.${standInActor("s1", "sleepy")}`, name: "sleepy" }, status: "idle", ts: now - 500 },
  { card: { id: "local.OFF", name: "off" }, status: "offline", ts: now - 100 },
];
const lp = F.livePeers("s1", roster as never, now);
ok("livePeers: fresh heartbeat only, no stand-ins, no offline", lp.length === 1 && lp[0].id === NEW, JSON.stringify(lp));

ok("forwardId is deterministic (broker msgID dedup on retry)", F.forwardId("m1", NEW) === F.forwardId("m1", NEW) && F.forwardId("m1", NEW) !== F.forwardId("m2", NEW));
const env = F.forwardEnvelope({ id: "m1", ts: 8000, space: "s1", from: { id: QEA, name: "queue-ea" }, to: OLD, parts: [{ kind: "text", text: "the ask" }], replyTo: "r9" }, "m1", OLD, NEW);
const parts = env.parts as Array<{ kind: string; text: string }>;
ok("forward keeps sender, body and replyTo", (env.from as { id: string }).id === QEA && parts[1].text === "the ask" && env.replyTo === "r9");
ok("forward is re-addressed with a fresh id", env.to === NEW && env.id === F.forwardId("m1", NEW));
ok("forward is marked, naming the old instance", parts[0].text.includes("forwarded") && parts[0].text.includes(OLD));

// ── label: two ids of one name living side by side are not "old" ─────────────────────────────────
{
  // 2026-10-24: the stable "you" (f415…) and a second "you" (8b2c…, first seen later) both heartbeating.
  // Picking the newest `first` called the LIVE stable id "you (old instance)".
  const two: Record<string, { name: string; first: number; last: number }> = {
    "local.f415": { name: "you", first: 1_000, last: 900_000 },
    "local.8b2c": { name: "you", first: 500_000, last: 900_500 },
  };
  ok("label: concurrent ids of one name → neither is an old instance", !L.isOldInstance(two, "local.f415") && !L.isOldInstance(two, "local.8b2c"));
  ok("label: the live stable 'you' renders plain 'you'", L.peerLabel(two, "local.f415") === "you");
  const restart = { a: { name: "evals", first: 1_000, last: 100_000 }, b: { name: "evals", first: 100_000 + 5_000, last: 200_000 } };
  ok("label: a successor starting after the last sighting → old instance", L.isOldInstance(restart, "a") && !L.isOldInstance(restart, "b"));
  const lag = { a: { name: "evals", first: 1_000, last: 100_000 }, b: { name: "evals", first: 100_000 - 30_000, last: 200_000 } };
  ok("label: the file's up-to-60s `last` lag still reads as a restart", L.isOldInstance(lag, "a"));
}

// ── a forward and its original are ONE message to every reader ──────────────────────────────────
{
  const FM = await import("../src/forward-mark.ts");
  const { conversationEntries, dmRow } = await import("../src/feed.ts");
  const ME = "local.you";
  const orig = { id: "o1", ts: 7000, space: "s1", from: { id: ME, name: "you" }, to: OLD, parts: [{ kind: "text", text: "hi evals" }] };
  const fwd = F.forwardEnvelope(orig, "o1", OLD, NEW) as typeof orig;
  ok("forwardedFrom reads the dead id off the note", FM.forwardedFrom(fwd.parts) === OLD && FM.forwardedFrom(orig.parts) === undefined);
  ok("withoutForwardNote leaves what the sender wrote", JSON.stringify(FM.withoutForwardNote(fwd.parts)) === JSON.stringify(orig.parts));
  const fr = dmRow(fwd as never, ME), or = dmRow(orig as never, ME);
  ok("isForwardOf pairs by id, not text", FM.isForwardOf(fr, or) && !FM.isForwardOf(fr, { ...or, id: "o2" }) && !FM.isForwardOf(fr, { ...or, to: "local.ELSE" }));
  const both = conversationEntries([or, fr], ME, "s1", { withSent: true });
  ok("your DM to a dead id + its forward → one entry, the original", both.length === 1 && both[0].text === "hi evals" && both[0].to === "evals" && both[0].forwardedFrom === undefined, JSON.stringify(both));
  const lonely = conversationEntries([or], ME, "s1", { withSent: true });
  ok("a DM to a dead id that was NOT forwarded stays visible", lonely.length === 1 && lonely[0].text === "hi evals");
  const spoof = { ...fwd, id: "not-the-forward-id" };
  ok("a note-shaped message that isn't the forward's id is not dropped", conversationEntries([or, dmRow(spoof as never, ME)], ME, "s1", { withSent: true }).length === 2);
  const inbound = F.forwardEnvelope({ id: "i1", ts: 7100, space: "s1", from: { id: NEW, name: "evals" }, to: "local.youold", parts: [{ kind: "text", text: "result" }] }, "i1", "local.youold", ME);
  const inbox = conversationEntries([dmRow(inbound as never, ME)], ME, "s1");
  ok("an agent's DM to your old id, forwarded: shown once, sender's words, marked", inbox.length === 1 && inbox[0].text === "result" && inbox[0].forwardedFrom === "local.youold", JSON.stringify(inbox));
  ok("…at the original's ts, so the unread cursor counts one message", inbox[0].ts === 7100 && both[0].ts === 7000 && fr.ts === or.ts);
}

// ── brief ───────────────────────────────────────────────────────────────────────────────────────
const line = ADDRESSING_BRIEF.join(" ");
ok("brief: address by name, ids change on restart (one sentence)", ADDRESSING_BRIEF.length === 1 && /by NAME/.test(line) && /change on every restart/.test(line));
ok("claude brief carries it", meshBrief("evals", undefined, { machine: "test-box", human: "you" }).includes(line));
ok("kit brief carries it", kitBrief("evals", undefined, { machine: "test-box", human: "you" }).includes(line));

console.log(fails ? `\n${fails} FAILED` : "\nall passed");
process.exit(fails ? 1 : 0);
