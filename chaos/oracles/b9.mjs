// B9 — with PAW_SPACE=alpha in the shell, a command naming beta acts on beta only: it never touches, starts or
// waits on alpha; a hung alpha manager never hangs beta commands; an empty PAW_SPACE / `--space ""` is refused.
import { incarnations, managerTrees, notOnce, receipts, ref, sampleAt, stubKey, verdict } from "./lib.mjs";

export function b9(ix) {
  const v = [];
  const fz = ix.faults.find((f) => f.fid === "alpha-freeze");
  const b9 = ix.clis.filter((c) => c.lane === "b9");
  const frozenAt = (t) => managerTrees(sampleAt(ix, t)?.procs ?? [], "alpha").some((p) => p.stat.startsWith("T"));
  const inFreeze = (c) => fz && c.start >= fz.begin && c.start <= fz.end;

  // (1) twin#beta nonces only ever reach beta/twin
  for (const c of b9.filter((c) => c.argv[0] === "dm" && c.space === "beta" && c.nonce)) {
    const wrong = ix.recv.filter((r) => r.nonce === c.nonce && !(r.space === "beta" && r.name === "twin"));
    if (wrong.length) v.push({ rule: "1-wrong-space", msg: `\`paw ${c.argv.join(" ")}\` (PAW_SPACE=alpha) reached ${wrong.map((r) => `${r.space}/${r.name}`).join(",")}`, refs: wrong.map(ref) });
    // ... and one that exits 0 reaches it once
    const r = receipts(ix, c.nonce, (x) => x.space === "beta" && x.name === "twin");
    if (c.exit === 0 && notOnce(r)) v.push({ rule: "1-twice", msg: `\`paw ${c.argv.join(" ")}\` reached beta/twin as ${notOnce(r)}`, refs: r.live.map(ref) });
  }
  // (2) alpha's manager and stubs are never touched by a beta-addressed verb
  const alphaInc = incarnations(ix, (p) => (p.role === "manager" && p.space === "alpha" ? "alpha manager" : stubKey(p)?.startsWith("alpha/") ? stubKey(p) : null));
  for (const c of b9.filter((c) => c.space === "beta" && c.end !== null)) {
    for (const i of alphaInc) {
      const ended = !i.alive && i.goneBy !== null && i.goneBy >= c.start && i.last <= c.end + 30_000;
      const began = i.first > c.start && i.first <= c.end + 30_000 && i.first > ix.t0;
      if (ended || began) v.push({ rule: "2-touched-alpha", msg: `${i.who} pid ${i.pid} ${ended ? "ended" : "started"} while \`paw ${c.argv.join(" ")}\` (aimed at beta) ran`, refs: [ref(c), `ps@${ended ? i.goneBy : i.first}`] });
    }
  }
  // (3) every beta verb finishes within 90s while alpha is frozen. The plan keeps B4's sabotaged trials off B9's starts
  // (every plan had one under them in round 3: 108s and 113s on B4's slow s3 + exit1 s4, nothing to do with alpha). A
  // `paw start` that still met one gets the LONGEST sabotaged boot under it, not their sum: it starts its agents in
  // parallel and waits for all (src/start.ts), and a failing agent's repeat boots are one wait, not one each (the sum
  // allowed 90 + 90 + 65 + …s — review of PR #171). Slow = 90s by design; a failing boot meets paw's 60s wake gate.
  const SABOTAGE_MS = { slow: 90_000, "never-join": 65_000, exit1: 65_000, blocker: 65_000 };
  const sabotageMs = (c) =>
    c.argv[0] !== "start" ? 0 : Math.max(0, ...ix.boots.filter((b) => b.space === "beta" && b.t >= c.start && b.t <= (c.end ?? c.start) && SABOTAGE_MS[b.mode]).map((b) => SABOTAGE_MS[b.mode]));
  for (const c of b9.filter((c) => c.space === "beta" && inFreeze(c))) {
    const want = 90_000 + sabotageMs(c);
    if (c.end === null || c.killed || c.ms > want) v.push({ rule: "3-beta-hung", msg: `\`paw ${c.argv.join(" ")}\` took ${c.ms ?? "∞"}ms while alpha was frozen (want ≤ ${want / 1000}s${want > 90_000 ? ", B4's sabotaged boots included" : ""})`, refs: [ref(c)] });
  }
  // (3b) a verb aimed at beta never waits on alpha: what it says when it fails is about beta, never alpha's manager
  for (const c of b9.filter((c) => c.space === "beta" && c.end !== null && c.exit !== 0))
    if (/\balpha\b/.test(c.stderr ?? "")) v.push({ rule: "3-waited-on-alpha", msg: `\`paw ${c.argv.join(" ")}\` (aimed at beta, PAW_SPACE=alpha) failed on alpha: ${JSON.stringify((c.stderr ?? "").trim().slice(-300))}`, refs: [ref(c)] });
  // (4) alpha verbs during the freeze end within 120s; a refusal names alpha
  for (const c of b9.filter((c) => c.space === "alpha" && inFreeze(c))) {
    if (c.end === null || c.killed || c.ms > 120_000) v.push({ rule: "4-alpha-hung", msg: `\`paw ${c.argv.join(" ")}\` (alpha, frozen) took ${c.ms ?? "∞"}ms (want ≤ 120s)`, refs: [ref(c)] });
    else if (c.exit !== 0 && !/alpha/.test(c.stderr)) v.push({ rule: "4-alpha-unnamed", msg: `\`paw ${c.argv.join(" ")}\` failed without naming alpha: ${JSON.stringify(c.stderr.trim().slice(-300))}`, refs: [ref(c)] });
  }
  // (5) an empty space is refused fast and starts nothing
  const empties = b9.filter((c) => c.intent === "empty-space");
  for (const c of empties) {
    if (c.exit === 0) v.push({ rule: "5-empty-accepted", msg: `\`${c.env?.PAW_SPACE === "" ? "PAW_SPACE= " : ""}paw ${c.argv.join(" ")}\` exited 0 (an empty space must be refused)`, refs: [ref(c)] });
    else if (c.ms >= 5_000) v.push({ rule: "5-empty-slow", msg: `the empty-space refusal took ${c.ms}ms (want < 5s)`, refs: [ref(c)] });
  }
  const strays = ix.ps.flatMap((s) => s.procs.filter((p) => (p.role === "manager" || p.role === "mailbox") && !ix.plan.spaces.includes(p.space)).map((p) => ({ s, p })));
  if (strays.length) v.push({ rule: "5-stray-space", msg: `a ${strays[0].p.role} for space "${strays[0].p.space}" ran — something started a space nobody named`, refs: [`ps@${strays[0].s.t}`] });

  // liveness
  const betaDelivered = b9.some((c) => c.argv[0] === "dm" && c.space === "beta" && c.exit === 0 && frozenAt(c.start) && receipts(ix, c.nonce, (r) => r.space === "beta" && r.name === "twin").all.length);
  const twinInc = incarnations(ix, (p) => (stubKey(p) === "beta/twin" ? "beta/twin" : null));
  const restartChanged = b9.some((c) => c.argv[0] === "restart" && inFreeze(c) && twinInc.some((i) => !i.alive && i.goneBy >= c.start && i.last <= (c.end ?? c.start) + 30_000));
  const alphaHit = b9.some((c) => c.space === "alpha" && inFreeze(c) && frozenAt(c.start));
  const liveness = { betaDmDeliveredWhileAlphaFrozen: betaDelivered, betaRestartChangedPidDuringFreeze: restartChanged, alphaVerbHitFrozenManager: alphaHit, emptySpaceCalls: empties.length, verbs: b9.length };
  return verdict("B9-named-space-is-the-space", "B9", { violations: v, liveness, livenessOk: betaDelivered && restartChanged && alphaHit && empties.length > 0 });
}
