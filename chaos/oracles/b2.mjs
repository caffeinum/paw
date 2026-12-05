// B2 — an agent's reply to me shows up in `paw inbox` exactly once, even across a mailbox death or freeze and a
// broker outage;
// `--json` never marks anything read; never two "you" peers for one home; a second home is refused.
import { longestRun, nonceOf, parseJson, ref, verdict } from "./lib.mjs";

export function b2(ix) {
  const v = [];
  const faultsAt = (t) => ix.faults.filter((f) => t >= f.begin && t <= f.end);
  const faultNote = (t) => (faultsAt(t).length ? `, during ${faultsAt(t).map((f) => f.fault).join("+")}` : "");
  const reads = ix.clis.filter((c) => c.argv?.[0] === "inbox" && c.end !== null && c.argv.includes("--space") && c.argv[c.argv.indexOf("--space") + 1] === "beta" && !c.env?.PAW_HOME?.startsWith("/p2"));
  const jsonReads = reads.filter((c) => c.argv.includes("--json") && c.exit === 0);
  const msgsOf = (c) => {
    const j = parseJson(c.stdout);
    return Array.isArray(j?.messages) ? j.messages : [];
  };
  // `--json` lists the backlog with the shared read cursor: unread = newer than the cursor
  const unreadOf = (c) => {
    const j = parseJson(c.stdout);
    return Array.isArray(j?.messages) && typeof j.cursor === "number" ? j.messages.filter((m) => m.ts > j.cursor) : [];
  };
  // every copy of every re:<nonce> any read ever showed: nonce → Set(ts)
  const copies = new Map();
  const shownAnywhere = new Set();
  for (const c of jsonReads) for (const m of msgsOf(c)) {
    const n = /^re:(n[0-9a-z]{6,})/.exec(m.text ?? "")?.[1];
    if (!n) continue;
    (copies.get(n) ?? copies.set(n, new Set()).get(n)).add(`${m.from}|${m.ts}`);
    shownAnywhere.add(n);
  }
  for (const c of reads.filter((c) => !c.argv.includes("--json") && c.exit === 0)) for (const m of (c.stdout ?? "").matchAll(/re:(n[0-9a-z]{6,})/g)) shownAnywhere.add(m[1]);

  // "you" presence in beta, from the observer's roster (it never goes through toxiproxy)
  const betaRoster = ix.roster.filter((r) => r.space === "beta");
  const yous = (r) => r.peers.filter((p) => p.name === "you" && p.kind === "endpoint").length;

  // (1) EVERY reply a live agent sent to "you" (its send succeeded) lands in `paw inbox` exactly once — whether
  // or not a mailbox / a "you" presence / the broker was up when it was sent
  const replies = ix.send.filter((s) => s.to === "you" && s.ok && s.space === "beta" && /^re:n/.test(s.text));
  const finalRead = ix.clis.find((c) => c.intent === "read-final" && c.exit === 0);
  let counted = 0;
  for (const s of replies) {
    const n = nonceOf(s.text);
    if (finalRead && s.t > finalRead.start - 30_000) continue; // too late for the last read to have seen it
    counted++;
    const k = copies.get(n)?.size ?? 0;
    if (!shownAnywhere.has(n)) v.push({ rule: "1-missing", msg: `reply re:${n} (sent by ${s.name}${faultNote(s.t)}) never showed in any \`paw inbox\``, refs: [ref(s)] });
    else if (k > 1) v.push({ rule: "1-twice", msg: `reply re:${n} showed in \`paw inbox\` as ${k} different messages`, refs: [ref(s)] });
  }

  // (2) `--json` never marks read: back-to-back pairs agree; after a plain read, the next --json drops those
  const sentBetween = (a, b) => replies.some((s) => s.t >= a - 5000 && s.t <= b);
  const pairs = new Map();
  for (const c of jsonReads.filter((c) => c.pair)) (pairs.get(c.pair) ?? pairs.set(c.pair, []).get(c.pair)).push(c);
  let unreadSeen = 0;
  for (const [p, cs] of pairs) {
    if (cs.length !== 2) continue;
    const [a, b] = cs.sort((x, y) => x.pairIdx - y.pairIdx);
    const ka = unreadOf(a).map((m) => `${m.from}|${m.ts}`).sort().join(",");
    const kb = unreadOf(b).map((m) => `${m.from}|${m.ts}`).sort().join(",");
    if (unreadOf(a).length) unreadSeen++;
    // a plain `paw inbox` or a `paw chat` (it shares the unread cursor) between the two may move it
    const chatOpen = Object.values(ix.chat).some((evs) => {
      const s0 = evs.find((e) => e.kind === "chat.start")?.t;
      const s1 = evs.find((e) => e.kind === "chat.end")?.t ?? ix.endAt;
      return s0 !== undefined && s0 < b.end && s1 > a.start;
    });
    const marker = ix.clis.some((c) => ((c.argv?.[0] === "inbox" && !c.argv.includes("--json")) || c.argv?.[0] === "chat") && c.start < b.end && (c.end ?? c.start) > a.start);
    if (!sentBetween(a.start, b.end) && ka !== kb && !chatOpen && !marker)
      v.push({ rule: "2-json-moved-cursor", msg: `two back-to-back \`paw inbox --json\` (${p}) disagreed with no reply sent between them`, refs: [ref(a), ref(b)] });
  }
  const groups = new Map();
  for (const c of reads.filter((c) => c.markGroup && c.exit === 0)) (groups.get(c.markGroup) ?? groups.set(c.markGroup, []).get(c.markGroup)).push(c);
  for (const [, cs] of groups) {
    const plain = cs.find((c) => !c.argv.includes("--json"));
    const after = cs.find((c) => c.argv.includes("--json"));
    if (!plain || !after) continue;
    const marked = new Set([...(plain.stdout ?? "").matchAll(/re:(n[0-9a-z]{6,})/g)].map((m) => m[1]));
    const still = unreadOf(after).map((m) => nonceOf(m.text)).filter((n) => n && marked.has(n));
    if (still.length) v.push({ rule: "2-plain-did-not-mark", msg: `after a plain \`paw inbox\` showed ${still.join(",")}, the next --json still listed them unread`, refs: [ref(plain), ref(after)] });
  }

  // (3) never two "you" presences for more than 10s
  const [dupMs, dupFrom] = longestRun(betaRoster, (r) => yous(r) > 1);
  if (dupMs > 10_000) v.push({ rule: "3-two-you", msg: `the observer saw two "you" peers in beta for ${Math.round(dupMs / 1000)}s`, refs: [`roster@${dupFrom}`] });

  // (4) the second home is refused and adds no "you"
  const second = ix.clis.filter((c) => c.intent === "second-home");
  for (const c of second) {
    if (c.exit === 0) v.push({ rule: "4-second-home-ran", msg: `a paw verb on beta with PAW_HOME=/p2 exited 0 (a second home on the same space must be refused)`, refs: [ref(c)] });
    const after = betaRoster.filter((r) => r.t > c.end && r.t < c.end + 15_000);
    if (after.some((r) => yous(r) > 1)) v.push({ rule: "4-second-you", msg: `after the second-home attempt the roster showed two "you"`, refs: [ref(c)] });
  }

  // (5) never two mailbox processes for beta under /p for more than 10s
  const mbx = (s) => s.procs.filter((p) => p.role === "mailbox" && p.space === "beta" && (p.home ?? "/p") === "/p").length;
  const [twoMs, twoFrom] = longestRun(ix.ps, (s) => mbx(s) > 1);
  if (twoMs > 10_000) v.push({ rule: "5-two-mailboxes", msg: `two beta mailboxes ran under /p for ${Math.round(twoMs / 1000)}s`, refs: [`ps@${twoFrom}`] });

  // liveness
  const noMailboxAt = (t) => {
    let best = null;
    for (const s of ix.ps) {
      if (s.t <= t) best = s;
      else break;
    }
    return best && mbx(best) === 0;
  };
  const sentWhileNoMailbox = replies.filter((s) => noMailboxAt(s.t) && shownAnywhere.has(nonceOf(s.text)));
  // ... and while the broker was unreachable (its send completed across the outage), and while the mailbox was frozen
  const during = (kinds) => replies.filter((s) => ix.faults.some((f) => kinds.includes(f.fault) && (s.calledAt ?? s.t) >= f.begin && (s.calledAt ?? s.t) <= f.end) && shownAnywhere.has(nonceOf(s.text)));
  const sentInOutage = during(["nats-down", "proxy-disable"]);
  const sentWhileMailboxStopped = during(["mailbox-stop"]);
  // all three halves of the promise, always: the plan runs B2 only with a mailbox kill, a mailbox stop and a broker outage
  // to carry each reply (chaos/plan.mjs). A plan without a stop used to pass B2 with that reply unasked (64 of 304 plans
  // in round 3, seed 455188487 among the "all-PASS" ones — review of PR #171).
  const liveness = { repliesChecked: counted, repliesSentWithNoMailboxAndRead: sentWhileNoMailbox.length, repliesSentInBrokerOutageAndRead: sentInOutage.length, repliesSentWhileMailboxStoppedAndRead: sentWhileMailboxStopped.length, readsWithUnread: unreadSeen, secondHomeRan: second.length > 0 };
  const livenessOk = sentWhileNoMailbox.length >= 1 && sentInOutage.length >= 1 && sentWhileMailboxStopped.length >= 1 && unreadSeen >= 1 && second.length > 0 && counted > 0;
  return verdict("B2-replies-reach-my-inbox-once", "B2", { violations: v, liveness, livenessOk });
}
