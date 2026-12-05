// B8 — a frozen manager (alive, silent) is reported to the humans on the mesh exactly once by "keeper",
// naming `paw restart --full --space <s>`; `paw status --problems` shows it; nothing restarts or signals it;
// recovery is said exactly once.
import { incarnations, managerTrees, parseJson, ref, sampleAt, verdict } from "./lib.mjs";

const SPACE = "alpha";
const FIX = `paw restart --full --space ${SPACE}`;

export function b8(ix) {
  const v = [];
  const fz = ix.faults.find((f) => f.fid === "alpha-freeze");
  if (!fz) return verdict("B8-hung-manager-reported-never-touched", "B8", { violations: [{ rule: "harness", msg: "the alpha freeze never ran", refs: [] }], liveness: {}, livenessOk: false });
  const keeperMsgs = ix.obsMsg.filter((m) => m.space === SPACE && m.fromName === "keeper");
  const distinct = (ms) => [...new Map(ms.map((m) => [m.id, m])).values()];
  const reports = distinct(keeperMsgs.filter((m) => (m.text ?? "").includes(FIX)));
  const during = reports.filter((m) => m.t >= fz.begin && m.t <= fz.end);
  const after = distinct(keeperMsgs).filter((m) => m.t > fz.end);
  // (1) exactly one hang report before SIGCONT, to the observer and in `paw inbox --space alpha --json`
  if (during.length !== 1) v.push({ rule: "1-observer-reports", msg: `the observer got ${during.length} hang report(s) from "keeper" naming \`${FIX}\` during the freeze (want exactly 1)`, refs: during.map(ref) });
  const inboxReports = new Map();
  for (const c of ix.clis.filter((c) => c.argv[0] === "inbox" && c.argv.includes(SPACE) && c.exit === 0 && c.start <= fz.end + 3 * 60_000)) {
    for (const m of parseJson(c.stdout)?.messages ?? []) if (m.from === "keeper" && (m.text ?? "").includes(FIX)) inboxReports.set(`${m.ts}`, { m, c });
  }
  const inboxDuring = [...inboxReports.values()].filter(({ m }) => m.ts <= fz.end);
  if (inboxDuring.length !== 1) v.push({ rule: "1-inbox-reports", msg: `\`paw inbox --space ${SPACE} --json\` showed ${inboxDuring.length} hang report(s) from keeper during the freeze (want exactly 1)`, refs: inboxDuring.map(({ c }) => ref(c)) });
  // (2) after SIGCONT: never the alert again (any keeper DM naming the fix is a second report, whatever else it
  // says — the recovery line names no command), and the recovery said exactly once, within 4 min of SIGCONT
  const again = after.filter((m) => (m.text ?? "").includes(FIX));
  if (again.length) v.push({ rule: "2-second-report", msg: `${again.length} more hang report(s) naming \`${FIX}\` after the manager recovered`, refs: again.map(ref) });
  const recovery = after.filter((m) => !(m.text ?? "").includes(FIX));
  const RECOVERY_BY = 4 * 60_000;
  if (recovery.length > 1) v.push({ rule: "2-recovery-twice", msg: `${recovery.length} keeper recovery DMs after SIGCONT (want exactly 1)`, refs: recovery.map(ref) });
  if (during.length && ix.endAt >= fz.end + RECOVERY_BY && !recovery.some((m) => m.t <= fz.end + RECOVERY_BY)) v.push({ rule: "2-no-recovery", msg: `the keeper reported the hang but never said the manager recovered within ${RECOVERY_BY / 60_000} min of SIGCONT`, refs: during.map(ref) });
  // (3) problems: a manager-hung row after the alert; every sample during the freeze returns within 30s
  const alertAt = during[0]?.t;
  const probs = ix.clis.filter((c) => c.argv[0] === "status" && c.argv.includes("--problems") && c.argv.includes(SPACE));
  for (const c of probs.filter((c) => c.start >= fz.begin && c.start <= fz.end))
    if (c.end === null || c.ms > 30_000 || c.killed) v.push({ rule: "3-problems-slow", msg: `\`paw status --problems --space ${SPACE} --json\` took ${c.ms ?? "∞"}ms during the freeze (want < 30s)`, refs: [ref(c)] });
  const hungRows = probs.filter((c) => alertAt && c.start > alertAt && c.start <= fz.end && c.exit !== null).map((c) => ({ c, hung: (parseJson(c.stdout)?.problems ?? []).some((p) => p.reason === "manager-hung" && p.space === SPACE) }));
  if (alertAt && hungRows.length && !hungRows.some((r) => r.hung)) v.push({ rule: "3-no-problem-row", msg: `no \`paw status --problems\` after the alert showed a manager-hung row for ${SPACE}`, refs: hungRows.map((r) => ref(r.c)) });
  // (4) the manager is never touched: same pid+start, state T from SIGSTOP to SIGCONT, never a second one
  const before = managerTrees(sampleAt(ix, fz.begin - 1)?.procs ?? [], SPACE).map((p) => `${p.pid}:${p.start}`);
  const mgr = incarnations(ix, (p) => (p.role === "manager" && p.space === SPACE ? SPACE : null));
  for (const i of mgr.filter((i) => i.first <= fz.end + 60_000 && i.last >= fz.begin - 60_000)) {
    if (!before.includes(`${i.pid}:${i.start}`) && managerTrees(sampleAt(ix, i.first)?.procs ?? [], SPACE).some((p) => p.pid === i.pid)) v.push({ rule: "4-new-manager", msg: `a new ${SPACE} manager (pid ${i.pid}) appeared around the freeze`, refs: [`ps@${i.first}`] });
    const stopped = i.stats.filter(([t]) => t > fz.begin + 3_000 && t < fz.end - 1_000);
    if (before.includes(`${i.pid}:${i.start}`) && stopped.some(([, st]) => !st.startsWith("T"))) v.push({ rule: "4-continued", msg: `${SPACE}'s manager pid ${i.pid} left state T before the harness's SIGCONT: something signalled it`, refs: [`ps@${stopped.find(([, st]) => !st.startsWith("T"))[0]}`] });
  }
  const afterMgr = managerTrees(sampleAt(ix, fz.end + 10_000)?.procs ?? [], SPACE).map((p) => `${p.pid}:${p.start}`);
  if (before.length && afterMgr.join() !== before.join()) v.push({ rule: "4-replaced", msg: `${SPACE}'s manager ${before.join(",")} → ${afterMgr.join(",") || "gone"} across the freeze`, refs: [ref(fz)] });
  // (5) no `paw global` lives longer than 16 min
  for (const i of incarnations(ix, (p) => (p.role === "cli" && p.verb === "global" ? "global" : null))) if (i.last - i.first > 16 * 60_000) v.push({ rule: "5-global-stuck", msg: `a \`paw global\` tick (pid ${i.pid}) lived ${Math.round((i.last - i.first) / 60_000)} min`, refs: [`ps@${i.first}`] });

  // liveness: the freeze bit (a verb that needs alpha's manager did not succeed normally) and the report arrived. A dm
  // to a LIVE alpha agent no longer bites: since round 4 it needs neither the lifecycle lock nor the manager (src/dm.ts
  // dmGate) and is sent while the manager is frozen (round 4's first run: alphaDmHitFreeze false, the report on time);
  // B8's own `status --problems --space alpha` reads ask the manager, as does a dm that must wake an agent.
  const onAlpha = (c) => c.target?.[0] === SPACE || (c.argv.includes("--space") && c.argv[c.argv.indexOf("--space") + 1] === SPACE);
  const alphaVerbs = ix.clis.filter((c) => ["dm", "status"].includes(c.argv[0]) && onAlpha(c) && c.start >= fz.begin && c.start <= fz.end && c.end !== null);
  const bit = alphaVerbs.some((c) => c.exit !== 0 || c.ms > 10_000);
  const liveness = { hangReports: during.length, inboxReports: inboxDuring.length, recoveryDms: recovery.length, alphaDmHitFreeze: bit, problemsSamples: probs.length };
  return verdict("B8-hung-manager-reported-never-touched", "B8", { violations: v, liveness, livenessOk: bit && during.length >= 1 });
}
