/**
 * Smoke check for `paw status` (the merged ps+status view): the pure formatter (status/runtime/cwd/
 * session/last-active + durability + two-writer rendering), the `meshStatus` + `ago` helpers, and the
 * `foreignWriters` detector that backs both status and the spawn/adopt two-writer guard. Isolated temp
 * HOME for the index scan; pure/no daemons. Run: pnpm check:status
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "paw-status-home-"));
process.env.HOME = home;

const { formatStatus, meshStatus, ago, inboxText, inboxStuck, contextText, contextShare, planColumns, elideLeft, elideRight, statusTargets, selectRows } = await import("../src/status.ts");
type InboxState = import("../src/status.ts").InboxState;
const { foreignWriters } = await import("../src/named.ts");

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}

// ---- meshStatus: manager ps row → display status ----
assert(meshStatus(undefined).text === "offline" && meshStatus(undefined).live === false, "not listed → offline");
assert(meshStatus({ name: "x", mesh: "absent" }).text === "starting", "mesh:absent → starting (mid-boot)");
assert(meshStatus({ name: "x", mesh: "absent" }).live === true, "starting counts as live");
assert(meshStatus({ name: "x", mesh: "offline", status: "running" }).text === "offline", "mesh:offline → offline");
assert(meshStatus({ name: "x", mesh: "idle", status: "running" }).text === "idle", "mesh:idle → idle");
assert(meshStatus({ name: "x", mesh: "offline", status: "exited" }).live === false, "exited + offline → not live");
assert(meshStatus({ name: "x", mesh: "idle", status: "exited" }).live === true, "exited but heartbeating idle → LIVE (the manager lost its terminal, not the agent)");

// ---- ago: relative time (now injected) ----
const NOW = 1_000_000_000_000;
assert(ago(undefined, NOW) === "—", "no timestamp → em-dash");
assert(ago(NOW - 5_000, NOW) === "5s", "5s ago");
assert(ago(NOW - 120_000, NOW) === "2m", "2m ago");
assert(ago(NOW - 3 * 3600_000, NOW) === "3h", "3h ago");
assert(ago(NOW - 2 * 86400_000, NOW) === "2d", "2d ago");

// ---- inboxText / inboxStuck: DM-consumer lag rendering + the zombie detector ----
const lag = (queued: number, unread: number): InboxState => ({ kind: "lag", queued, unread });
assert(inboxText({ kind: "none" }) === "—", "no consumer → em-dash (legit never-connected state)");
assert(inboxText({ kind: "error" }) === "?", "failed query → ? (never a fabricated 0)");
assert(inboxText(lag(0, 0)) === "✓", "0 queued / 0 unread → ✓");
assert(inboxText(lag(3, 0)) === "3 queued", "pending-only → N queued");
assert(inboxText(lag(0, 2)) === "2 unread", "ack-pending-only → N unread");
assert(inboxText(lag(1, 2)) === "1 queued, 2 unread", "both → queued, unread");

// ---- contextText / contextShare: how full the window is, and when a share may be claimed ----
assert(contextText(undefined) === "—", "no usage read → em-dash (unknown, never a zero-filled bar)");
assert(contextText({ tokens: 152_009, ts: NOW }) === "152k", "tokens alone when the window is unknown — no fabricated percentage");
assert(contextText({ tokens: 928_258, ts: NOW, limit: 1_000_000, limitFrom: "observed" }) === "928k/1M 93%", "tokens, window and share once the window is proved");
assert(contextText({ tokens: 150_000, ts: NOW, limit: 200_000, limitFrom: "autocompact" }) === "150k/200k 75%", "a 200k window renders in k, not a rounded M");
assert(contextShare({ tokens: 152_009, ts: NOW }) === undefined, "no window → no share, so nothing can colour it as a warning");
assert(contextShare({ tokens: 500_000, ts: NOW, limit: 1_000_000 }) === 0.5, "share is tokens/limit");

const stuckBase = { name: "z", folder: "/z", mesh: "idle", live: true, runtime: undefined, pin: "p", sessionName: undefined, durable: true, activeMs: NOW, conflictPids: [] as number[] };
assert(inboxStuck({ ...stuckBase, inbox: lag(0, 1) }), "live + unread → stuck (the zombie signature)");
assert(inboxStuck({ ...stuckBase, inbox: lag(1, 0) }), "live + queued-undelivered → stuck (deaf consumer)");
assert(!inboxStuck({ ...stuckBase, inbox: lag(0, 0) }), "live + drained → not stuck");
assert(!inboxStuck({ ...stuckBase, live: false, mesh: "offline", inbox: lag(0, 3) }), "offline with backlog → not the zombie case");
assert(!inboxStuck({ ...stuckBase, inbox: { kind: "error" } }), "query error → rendered ?, not claimed stuck");
assert(!inboxStuck({ ...stuckBase, inbox: { kind: "none" } }), "no consumer → not stuck");
// A turn IN FLIGHT holds its own message unacked — the healthy state, not the zombie.
assert(!inboxStuck({ ...stuckBase, busy: true, inbox: lag(0, 1) }), "busy (paw's inference) + unread → the turn in flight, not stuck");
assert(!inboxStuck({ ...stuckBase, mesh: "working", inbox: lag(0, 1) }), "working (agent's own claim) + unread → not stuck");
assert(!inboxStuck({ ...stuckBase, busy: true, inbox: lag(3, 0) }), "busy + queued → drains when the turn ends");
assert(inboxStuck({ ...stuckBase, busy: false, inbox: lag(0, 1) }), "idle + unread → STILL the zombie signature the detector exists for");

// ---- planColumns / elide: fitting the table to the terminal (reported unreadable, 2026-09-17) ----
{
  const nat = { name: 26, status: 7, host: 7, rt: 7, cwd: 58, sess: 30, inbox: 5, ctx: 11, active: 6 };
  const wide = planColumns(nat, 200);
  assert(wide.showRt && wide.showSess && wide.cwd === 58, "plan: everything fits at 200 cols — nothing is dropped for its own sake");
  assert(planColumns(nat, 170).showRt === false && planColumns(nat, 170).showSess === true, "plan: RUNTIME goes first (every cell reads `tmux` — a column that never varies says nothing)");
  assert(planColumns(nat, 120).showSess === false, "plan: SESSION goes second (it usually echoes NAME)");
  const tight = planColumns(nat, 100);
  assert(tight.cwd < 58 && tight.cwd >= 18, "plan: CWD is elided next, never below a legible floor");
  assert(planColumns(nat, 70).name < 26, "plan: NAME shrinks only once the path has nothing left to give");
  for (const width of [70, 90, 100, 120, 160, 200]) {
    const p = planColumns(nat, width);
    const used = p.name + p.status + p.host + 2 + (p.showRt ? p.rt + 2 : 0) + p.cwd + (p.showSess ? p.sess + 2 : 0) + p.inbox + p.ctx + p.active + 10;
    assert(used <= width || width < 80, `plan: the row fits in ${width} cols (used ${used})`);
  }
  assert(planColumns(nat, 100, { wide: true }).showRt, "plan: --wide keeps every column at any width");
  assert(planColumns(nat, Number.POSITIVE_INFINITY).showSess, "plan: a pipe has no width — nothing is elided for a reader that is grepping");
  const path = "~/.superconductor/worktrees/evals/sc-entangled-fluxon-080a";
  const cut = elideLeft(path, 30);
  assert(cut.length === 30 && cut.startsWith("…") && path.endsWith(cut.slice(1)), "elideLeft keeps the TAIL — every worktree shares the head, so the end is what identifies it");
  assert(elideLeft("~/Github/paw", 30) === "~/Github/paw", "elideLeft leaves a path that already fits alone");
  assert(elideRight("fix-verifier-retry-connect-unavailable", 20).endsWith("…") && elideRight("short", 20) === "short", "elideRight keeps the start, and leaves a short value alone");
}

// ---- statusTargets / selectRows: `paw status <name|folder>…` (it printed all 118 rows, 2026-09-18) ----
{
  assert(JSON.stringify(statusTargets(["canary-env-52", "--space", "paw"])) === '["canary-env-52"]', "targets: a name is kept, the injected --space and its value are not");
  assert(JSON.stringify(statusTargets(["--json", "a", "--wide", "b"])) === '["a","b"]', "targets: flags around positionals are skipped");
  let threw = "";
  try { statusTargets(["--nope"]); } catch (e) { threw = (e as Error).message; }
  assert(threw.includes('unknown flag "--nope"'), "targets: an unknown flag fails loud instead of being ignored with everything else");

  const roster = [{ name: "canary-env-52" }, { name: "evals" }, { name: "canary-env-gog-e2e" }, { name: "queue" }];
  const none = () => ({ folder: "/x", names: [] as string[] });
  assert(selectRows(roster, [], none).length === 4, "select: no target → the whole roster, as before");
  assert(selectRows(roster, ["canary-env-52"], none).map((r) => r.name).join() === "canary-env-52", "select: a name narrows to exactly that agent");
  assert(selectRows(roster, ["queue", "evals"], none).map((r) => r.name).join() === "evals,queue", "select: several names keep the ROSTER's order (live first), not the argv order");
  const here = (t: string) => ({ folder: "/repo", names: t === "." ? ["evals", "queue"] : [] });
  assert(selectRows(roster, ["."], here).map((r) => r.name).join() === "evals,queue", "select: `.` is every agent registered to this folder — default and extras");
  let typo = "";
  try { selectRows(roster, ["canary-env"], none); } catch (e) { typo = (e as Error).message; }
  assert(typo.includes('no agent "canary-env"') && typo.includes('"canary-env-52"') && typo.includes('"canary-env-gog-e2e"'), "select: a near-miss fails loud and names what it might have meant");
  let bare = "";
  try { selectRows(roster, ["zzz"], none); } catch (e) { bare = (e as Error).message; }
  assert(bare.includes('no agent "zzz"') && !bare.includes("did you mean") && bare.includes("statuses: live"), "select: nothing close → a plain refusal that lists the status words, no invented suggestion");
  let empty = "";
  try { selectRows(roster, ["./nowhere"], (t) => ({ folder: "/nowhere", names: [] })); } catch (e) { empty = (e as Error).message; }
  assert(empty.includes("no agent registered for /nowhere"), "select: a folder with no agent fails loud (status never mints one — it's a read)");
}

// ---- selectRows by STATE: `paw status live|busy|idle|offline|…` ----
{
  const none = () => ({ folder: "/x", names: [] as string[] });
  const rows = [
    { name: "a", live: true, mesh: "idle", busy: true },   // idle presence, but mid-turn → shown busy
    { name: "b", live: true, mesh: "working", busy: false }, // the agent's own claim
    { name: "c", live: true, mesh: "idle", busy: false },
    { name: "d", live: true, mesh: "starting", busy: false },
    { name: "e", live: false, mesh: "offline", busy: false },
  ];
  const pick = (...t: string[]) => selectRows(rows, t, none).map((r) => r.name).join();
  assert(pick("live") === "a,b,c,d", "state: live = everything not offline");
  assert(pick("offline") === "e", "state: offline");
  assert(pick("busy") === "a,b", "state: busy covers paw's inference AND the agent's own `working`");
  assert(pick("working") === "a,b", "state: `working` is a synonym, not a subtly different state");
  assert(pick("idle") === "c", "state: idle excludes an agent whose presence says idle but is mid-turn — matches what STATUS shows");
  assert(pick("starting") === "d", "state: starting");
  assert(pick("busy", "starting") === "a,b,d", "state: several states union");
  const here = (t: string) => ({ folder: "/r", names: t === "." ? ["a", "c", "e"] : [] });
  assert(selectRows(rows, ["busy", "."], here).map((r) => r.name).join() === "a", "state × folder INTERSECT: `paw status busy .` is the busy agents here, not busy ∪ here");
  assert(selectRows(rows, ["live", "e"], none).length === 0, "state × name intersect: an offline agent named with `live` shows nothing — the two selectors agree or nothing does");
  let clash = "";
  try { selectRows([...rows, { name: "live", live: true, mesh: "idle" }], ["live"], none); } catch (e) { clash = (e as Error).message; }
  assert(clash.includes("both an agent and a status"), "state: an agent NAMED like a status is refused, never silently resolved one way");
}

// ---- formatStatus: the unified table ----
assert(formatStatus([], NOW) === "(no agents registered)", "empty → friendly message");

const base = { sessionName: undefined as string | undefined, runtime: undefined as "pty" | "tmux" | "cmux" | undefined, inbox: lag(0, 0) };
const out = formatStatus(
  [
    { ...base, name: "paw", host: { label: "aleks-macbook", via: "manager", here: true }, folder: "/home/u/p", mesh: "idle", live: true, runtime: "cmux", pin: "abcd1234-aaaa", durable: true, activeMs: NOW - 120_000, conflictPids: [] },
    { ...base, name: "foo", folder: tmpdir(), mesh: "offline", live: false, pin: undefined, durable: false, activeMs: undefined, conflictPids: [], inbox: { kind: "none" } },
    { ...base, name: "lost", folder: "/definitely/gone/folder", mesh: "offline", live: false, pin: "ffff0000-aaaa", durable: true, activeMs: undefined, conflictPids: [], inbox: { kind: "none" } },
    { ...base, name: "new", folder: "/n", mesh: "starting", live: true, runtime: "cmux", pin: "11112222-bbbb", durable: false, activeMs: NOW - 5_000, conflictPids: [] },
    { ...base, name: "bar", host: { label: "ssh:mini", via: "teleport", here: false }, folder: "/b", mesh: "idle", live: true, runtime: "cmux", pin: "99998888-cccc", sessionName: "research", durable: true, activeMs: NOW - 3600_000, conflictPids: [50812] },
  ],
  NOW,
);
assert(/NAME\s+STATUS\s+MACHINE\s+RUNTIME\s+CWD\s+SESSION\s+INBOX\s+CTX\s+ACTIVE/.test(out), "header row present (incl. INBOX + CTX)");
assert(/^paw\s+online\s+aleks-macbook\s+cmux\s+\S+\s+abcd1234…\s+✓\s+—\s+2m$/m.test(out), "live durable agent → status (online, the one word every surface uses) + runtime + short id + ✓ inbox + unknown ctx + active, no note");
assert(/^lost\s+offline\s+—\s+—\s+\S+\s+ffff0000…\s+—\s+—\s+—\s+⚠ folder gone: \/definitely\/gone\/folder — `paw rm lost`, or restore it$/m.test(out) && out.includes("1 folder(s) missing"), "a registered agent whose folder is gone says so (the one fact that matters), and the footer counts it");
assert(/^foo\s+offline\s+—\s+—\s+\S+\s+—\s+—\s+—\s+—\s+⚠ no pin/m.test(out), "pinless offline → runtime — + inbox — + ctx — + no-pin warning");
{
  const g = formatStatus([{ ...base, name: "g", folder: "/g", mesh: "idle", live: true, runtime: "tmux", durable: false, conflictPids: [], harness: "opencode" }], NOW);
  assert(g.indexOf("no pin") === -1 && !/fresh/.test(g), "pinless opencode → no claude-pin or claude-fresh note");
}
assert(/^new\s+starting\s+—\s+cmux\s+\S+\s+11112222…\s+✓\s+—\s+5s\s+fresh/m.test(out), "pinned-but-no-transcript live → starting + fresh");
assert(/^bar\s+online\s+ssh:mini\s+cmux\s+\S+\s+"research"\s+✓\s+—\s+1h\s+⚠ two writers \(pid 50812\)/m.test(out), "named session shown; conflict warns with pid");
assert(out.includes("⚠ 1 two-writer conflict(s), 1 folder(s) missing, 1 unpinned"), "footer summarizes conflicts + missing folders + unpinned");
assert(
  formatStatus([{ ...base, name: "ok", folder: "/o", mesh: "idle", live: true, runtime: "pty", pin: "x", durable: true, activeMs: NOW, conflictPids: [] }], NOW).indexOf("⚠") === -1,
  "all-healthy → no warning footer",
);

// ---- formatStatus: the zombie row (the 2026-07-12 team2027-research incident shape) ----
const zombieOut = formatStatus(
  [
    { ...base, name: "research", folder: "/r", mesh: "idle", live: true, runtime: "pty", pin: "aaaa1111-bbbb", durable: true, activeMs: NOW - 7200_000, conflictPids: [], inbox: lag(1, 1) },
    { ...base, name: "erragent", folder: "/e", mesh: "idle", live: true, runtime: "pty", pin: "cccc2222-dddd", durable: true, activeMs: NOW - 60_000, conflictPids: [], inbox: { kind: "error" } },
  ],
  NOW,
);
assert(/^research\s+online\s+—\s+pty\s+\S+\s+aaaa1111…\s+1 queued, 1 unread\s+—\s+2h\s+⚠ inbox stuck — 1 queued, 1 unread, agent not consuming$/m.test(zombieOut), "idle zombie → lag in INBOX + stuck warning");
assert(/^erragent\s+online\s+—\s+pty\s+\S+\s+cccc2222…\s+\?\s+—\s+1m$/m.test(zombieOut), "query error → ? in INBOX, no fabricated health, no stuck claim");
assert(zombieOut.includes("⚠ 1 stuck inbox(es)"), "footer counts stuck inboxes");

// ---- foreignWriters: standalone (non-mesh) live procs holding a session ----
const idx = join(home, ".claude", "sessions");
mkdirSync(idx, { recursive: true });
const SID = "deadbeef-1111-2222-3333-444455556666";
// our own pid is alive and not a mesh agent (no --channels plugin:cotal@cotal-mesh) → foreign
writeFileSync(join(idx, "self.json"), JSON.stringify({ sessionId: SID, cwd: home, pid: process.pid }));
// a long-dead pid for the same session → excluded
writeFileSync(join(idx, "dead.json"), JSON.stringify({ sessionId: SID, cwd: home, pid: 2147480000 }));
// an unrelated session → never matches
writeFileSync(join(idx, "other.json"), JSON.stringify({ sessionId: "ffffffff-0000", cwd: home, pid: process.pid }));

const fw = foreignWriters(SID);
assert(fw.some((p) => p.pid === process.pid), "detects the live standalone holder (our own pid)");
assert(!fw.some((p) => p.pid === 2147480000), "excludes the dead pid");
assert(foreignWriters("no-such-session").length === 0, "unknown session → no writers");

// inferBusy — paw's own "mid-turn" guess, which exists because the mesh publishes `working` only on
// UserPromptSubmit and a DM-woken turn never submits one.
const { inferBusy } = await import("../src/status.ts");
const BUSY_NOW = 1_000_000;
assert(inferBusy("idle", true, BUSY_NOW - 2_000, BUSY_NOW), "a live idle agent whose transcript moved 2s ago reads BUSY");
assert(!inferBusy("idle", true, BUSY_NOW - 60_000, BUSY_NOW), "a transcript untouched for a minute is not busy");
assert(!inferBusy("idle", false, BUSY_NOW - 2_000, BUSY_NOW), "an OFFLINE agent is never busy, however fresh its transcript");
assert(!inferBusy("working", true, BUSY_NOW - 2_000, BUSY_NOW), "the agent's OWN `working` wins — never overwritten by the guess");
assert(!inferBusy("waiting", true, BUSY_NOW - 2_000, BUSY_NOW), "`waiting` (blocked on input) likewise wins");
assert(!inferBusy("idle", true, undefined, BUSY_NOW), "no transcript mtime → no inference, never a fabricated one");
assert(!inferBusy("idle", true, BUSY_NOW + 5_000, BUSY_NOW), "an mtime in the FUTURE (clock skew) is not evidence — not busy");

// ---- liveTurn vs the process holding the session: a turn never outlives its process ----
{
  const { liveTurn, sessionStartedAt } = await import("../src/status.ts");
  const { turnState, turnOfProcess } = await import("../src/transcript.ts");
  const j = (o: object) => JSON.stringify(o);
  const OLD = "2026-10-23T16:39:17.431Z"; // the old process's last message
  const START = Date.parse("2026-10-23T17:49:41.055Z"); // the resumed process's start (claude's session index)
  const LATER = "2026-10-23T17:55:00.000Z";
  const closed = [
    j({ type: "user", timestamp: "2026-10-23T16:30:00.000Z", message: { role: "user", content: "do it" } }),
    j({ type: "assistant", timestamp: "2026-10-23T16:31:00.000Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }),
    j({ type: "system", subtype: "turn_duration", timestamp: "2026-10-23T16:31:01.000Z" }),
  ];
  // The queue/harbor shape, measured 2026-10-23: a task-notification written as the old process died, never
  // answered, then only the resumed process's metadata lines (no timestamps on most of them).
  const notification = j({ type: "user", timestamp: OLD, message: { role: "user", content: "<task-notification>\n<status>stopped</status>\n<summary>Background shell command didn't finish before the previous session ended</summary>\n</task-notification>" } });
  const resumedMeta = [
    j({ type: "attachment", timestamp: "2026-10-23T16:39:17.482Z" }),
    j({ type: "bridge-session" }), j({ type: "cost-state" }), j({ type: "last-prompt" }), j({ type: "permission-mode" }),
    j({ type: "pr-link", timestamp: "2026-10-23T17:49:33.876Z" }), j({ type: "cost-state" }), j({ type: "bridge-session" }),
  ];
  const stale = [...closed, notification, ...resumedMeta].join("\n");
  const readOf = (tail: string) => ({ mtimeMs: Date.now(), turn: () => turnState(tail) });

  assert(turnState(stale).inFlight === true && turnState(stale).lastMsgMs === Date.parse(OLD), "turnState: the unanswered notification alone reads as in flight, stamped with its own time (the bug's cause)");
  assert(liveTurn(readOf(stale), "idle", undefined, START).busy === false, "liveTurn: an unanswered turn from BEFORE the process started is not busy (stale-busy fix)");
  assert(liveTurn(readOf(stale), "idle", undefined, undefined).busy === true, "liveTurn: no process start known → the transcript inference stands (no claim made up)");

  const live = [...closed, j({ type: "user", timestamp: LATER, message: { role: "user", content: "new DM" } }), j({ type: "attachment", timestamp: LATER })].join("\n");
  assert(liveTurn(readOf(live), "idle", undefined, START).busy === true, "liveTurn: a prompt written AFTER the process started is a real turn in flight → busy");

  const hungTs = "2026-10-23T18:00:00.000Z";
  const hung = [
    ...closed,
    j({ type: "user", timestamp: LATER, message: { role: "user", content: "run it" } }),
    j({ type: "assistant", timestamp: hungTs, message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_H", name: "Bash", input: { command: "sleep 9999" } }] } }),
    j({ type: "queue-operation", operation: "enqueue", timestamp: "2026-10-23T18:30:00.000Z" }),
  ].join("\n");
  const hungTurn = liveTurn(readOf(hung), "idle", undefined, START);
  assert(hungTurn.busy === true && hungTurn.tool?.id === "toolu_H" && hungTurn.tool.startedMs === Date.parse(hungTs), "liveTurn: a hung tool in the CURRENT process is still busy and reported with its start (in tool Xm)");

  const deadTool = [...closed, j({ type: "user", timestamp: "2026-10-23T16:35:00.000Z", message: { role: "user", content: "run it" } }), j({ type: "assistant", timestamp: OLD, message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_D", name: "Bash", input: { command: "sleep 9999" } }] } }), ...resumedMeta].join("\n");
  const deadTurn = liveTurn(readOf(deadTool), "idle", undefined, START);
  assert(deadTurn.busy === false && deadTurn.tool === undefined, "liveTurn: a tool_use left by a DEAD process is neither busy nor a hung tool");
  assert(liveTurn(readOf(deadTool), "working", undefined, START).tool === undefined, "liveTurn: presence `working` still wins, but never with a dead process's tool attached");

  assert(turnOfProcess({ inFlight: true }, START)?.inFlight === true, "turnOfProcess: no message timestamp → the state stands");
  assert(turnOfProcess({ inFlight: false, lastMsgMs: 0 }, START)?.inFlight === false, "turnOfProcess: a closed turn stays closed");
  assert(turnOfProcess(undefined, START) === undefined, "turnOfProcess: no state → no state");

  assert(sessionStartedAt([]) === undefined, "sessionStartedAt: no live holder → no claim");
  assert(sessionStartedAt([{ startedAt: 5 }, { startedAt: undefined }]) === undefined, "sessionStartedAt: a holder with no recorded start → no claim");
  assert(sessionStartedAt([{ startedAt: 9 }, { startedAt: 5 }]) === 5, "sessionStartedAt: several holders → the EARLIEST (any of them may own the turn)");
}

// ---- compaction after a finished turn is not a turn (same process; PR #32 covered a dead one) ----
{
  const { liveTurn } = await import("../src/status.ts");
  const { turnState } = await import("../src/transcript.ts");
  const j = (o: object) => JSON.stringify(o);
  const START = Date.parse("2026-10-24T09:00:00.000Z"); // the process started long BEFORE: turnOfProcess can't help
  const readOf = (tail: string) => ({ mtimeMs: Date.now(), turn: () => turnState(tail) });
  // mcp-intern's real tail, 2026-10-24 (record shapes verbatim, content trimmed): a closed turn, then ~55 min
  // later claude's IDLE compaction — compact_boundary, the isCompactSummary user record, attachments, an
  // informational "Compacted while idle…" system line, metadata. No assistant record after it, ever.
  const closed = [
    j({ type: "user", timestamp: "2026-10-24T13:16:36.657Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_C", content: "…" }] } }),
    j({ type: "assistant", timestamp: "2026-10-24T13:16:41.740Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Coverage has started." }] } }),
    j({ type: "attachment", timestamp: "2026-10-24T13:16:41.830Z" }),
    j({ type: "system", subtype: "stop_hook_summary", timestamp: "2026-10-24T13:16:41.832Z" }),
    j({ type: "system", subtype: "turn_duration", isMeta: false, timestamp: "2026-10-24T13:16:41.834Z" }),
    j({ type: "last-prompt" }), j({ type: "mode" }), j({ type: "permission-mode" }), j({ type: "atis-latch" }),
    j({ type: "pr-link", timestamp: "2026-10-24T14:11:30.513Z" }), j({ type: "frame-link", timestamp: "2026-10-24T14:11:30.513Z" }), j({ type: "bridge-session" }),
  ];
  const compaction = [
    j({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", isMeta: false, timestamp: "2026-10-24T14:11:30.513Z", level: "info", compactMetadata: { trigger: "auto", preTokens: 232903 } }),
    j({ type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: "2026-10-24T14:11:30.512Z", message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n…" } }),
    ...Array.from({ length: 16 }, () => j({ type: "attachment", timestamp: "2026-10-24T14:11:30.715Z" })),
    j({ type: "system", subtype: "informational", content: 'Compacted while idle, before the prompt cache expired · turn off with "idleCompaction": false in settings.json', isMeta: false, timestamp: "2026-10-24T14:11:31.051Z", level: "notice" }),
    j({ type: "last-prompt" }), j({ type: "mode" }), j({ type: "permission-mode" }), j({ type: "atis-latch" }),
    j({ type: "pr-link", timestamp: "2026-10-24T14:11:31.175Z" }), j({ type: "frame-link", timestamp: "2026-10-24T14:11:31.175Z" }), j({ type: "bridge-session" }),
  ];
  const idleCompacted = [...closed, ...compaction].join("\n");
  assert(turnState(idleCompacted).inFlight === false, "turnState: an idle compaction after a closed turn is not a turn in flight (compact-busy fix)");
  assert(liveTurn(readOf(idleCompacted), "idle", undefined, START).busy === false, "liveTurn: the SAME process compacting after its turn closed → not busy");
  // A 64KB tail can start AFTER the turn close (both live tails were ~170-200KB past it): no claim, so the
  // caller widens — never a fabricated `in flight` from the summary alone.
  assert(turnState(compaction.join("\n")).inFlight === undefined, "turnState: a tail holding only the compaction → cannot tell (caller widens), not in flight");

  // A cotal DM after the compaction: claude writes the channel injection isMeta, origin.kind "channel" (shape
  // from evals-intern) — it opens a turn, so until the assistant answers the agent IS busy.
  const dmLater = "2026-10-24T14:30:00.000Z";
  const channelDm = j({ type: "user", isMeta: true, origin: { kind: "channel", server: "cotal" }, timestamp: dmLater, message: { role: "user", content: '<channel source="cotal" kind="dm" from="aleks">\nping\n</channel>' } });
  const dmAfter = [...closed, ...compaction, channelDm, j({ type: "attachment", timestamp: dmLater })].join("\n");
  const dmState = turnState(dmAfter);
  assert(dmState.inFlight === true && dmState.lastMsgMs === Date.parse(dmLater), "turnState: a channel DM after the compaction opens a turn → in flight, stamped with the DM's time");
  assert(liveTurn(readOf(dmAfter), "idle", undefined, START).busy === true, "liveTurn: a DM written after the compaction in the current process → busy");
  const promptAfter = [...closed, ...compaction, j({ type: "user", timestamp: dmLater, message: { role: "user", content: "next task" } })].join("\n");
  assert(liveTurn(readOf(promptAfter), "idle", undefined, START).busy === true, "liveTurn: a typed prompt after the compaction → busy");
  const notifAfter = [...closed, ...compaction, j({ type: "user", origin: { kind: "task-notification" }, timestamp: dmLater, message: { role: "user", content: "<task-notification>\n<status>completed</status>\n</task-notification>" } })].join("\n");
  assert(turnState(notifAfter).inFlight === true, "turnState: a task-notification after the compaction still opens a turn");
  const answered = [...closed, ...compaction, channelDm, j({ type: "assistant", timestamp: "2026-10-24T14:30:05.000Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "pong" }] } })].join("\n");
  assert(turnState(answered).inFlight === false, "turnState: the DM answered → closed again");

  // Auto-compaction MID-turn: the summary lands after a tool_result and the turn carries on — still running.
  const midTurn = [
    ...closed,
    j({ type: "user", timestamp: "2026-10-24T14:00:00.000Z", message: { role: "user", content: "big job" } }),
    j({ type: "assistant", timestamp: "2026-10-24T14:00:01.000Z", message: { role: "assistant", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_M", name: "Bash", input: { command: "make" } }] } }),
    j({ type: "user", timestamp: "2026-10-24T14:00:09.000Z", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_M", content: "…" }] } }),
    ...compaction.slice(0, 2),
  ].join("\n");
  assert(turnState(midTurn).inFlight === true, "turnState: a compaction in the MIDDLE of a turn (after a tool_result) still reads as running");

  // Manual /compact (evals-intern, 2026-09-30): caveat(isMeta) · `<command-name>/compact` · `<local-command-stdout>
  // Compacted…`, with boundary + summary before them in the file. A local command never reaches the model.
  const manual = [
    ...closed,
    j({ type: "system", subtype: "compact_boundary", content: "Conversation compacted", timestamp: "2026-10-24T14:11:30.513Z" }),
    j({ type: "user", isCompactSummary: true, isVisibleInTranscriptOnly: true, timestamp: "2026-10-24T14:11:30.512Z", message: { role: "user", content: "This session is being continued from a previous conversation that ran out of context." } }),
    j({ type: "user", isMeta: true, timestamp: "2026-10-24T14:09:00.000Z", message: { role: "user", content: "<local-command-caveat>Caveat: The messages below were generated by the user while running local commands.</local-command-caveat>" } }),
    j({ type: "user", timestamp: "2026-10-24T14:09:00.000Z", message: { role: "user", content: "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>" } }),
    j({ type: "user", timestamp: "2026-10-24T14:11:30.600Z", message: { role: "user", content: "<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>" } }),
    j({ type: "last-prompt" }), j({ type: "pr-link", timestamp: "2026-10-24T14:11:30.700Z" }),
  ].join("\n");
  assert(turnState(manual).inFlight === false, "turnState: a manual /compact after a closed turn is not a turn in flight");
  const promptCommand = [...closed, j({ type: "user", timestamp: dmLater, message: { role: "user", content: "<command-message>dream</command-message>\n<command-name>/dream</command-name>" } })].join("\n");
  assert(turnState(promptCommand).inFlight === true, "turnState: a prompt-type slash command (no local output) still opens a turn");
}

// ---- resume-time "didn't finish before the previous session ended" notices are not a turn ----
{
  const { liveTurn } = await import("../src/status.ts");
  const { turnState } = await import("../src/transcript.ts");
  const j = (o: object) => JSON.stringify(o);
  const START = Date.parse("2026-10-27T05:05:17.000Z"); // harbor's resumed claude process start
  const readOf = (tail: string) => ({ mtimeMs: Date.now(), turn: () => turnState(tail) });
  const notice = (status: string, summary: string) =>
    `<task-notification>\n<task-id>b5yhrgxkw</task-id>\n<tool-use-id>toolu_01A</tool-use-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;
  const STALE = notice("stopped", "Background shell command didn't finish before the previous session ended");
  // harbor's real tail, 2026-10-27 (record shapes verbatim, content trimmed): a closed turn from the OLD process,
  // its metadata, then — 26s after the new process started — queue-operation enqueue/dequeue and the
  // `queueTranscriptOnly` user record, then bridge-session. No assistant record ever followed.
  const closed = [
    j({ type: "assistant", timestamp: "2026-10-27T04:34:40.000Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } }),
    j({ type: "system", subtype: "stop_hook_summary", timestamp: "2026-10-27T04:34:43.629Z" }),
    j({ type: "system", subtype: "turn_duration", isMeta: false, durationMs: 257228, timestamp: "2026-10-27T04:34:43.632Z" }),
    j({ type: "bridge-session" }), j({ type: "cost-state" }), j({ type: "last-prompt" }), j({ type: "cost-state" }),
  ];
  const T = "2026-10-27T05:05:43.631Z";
  const resumeNotice = [
    j({ type: "queue-operation", operation: "enqueue", timestamp: "2026-10-27T05:05:37.734Z", content: notice("killed", 'Background command "Push fix" was stopped') }),
    j({ type: "tools-used", tools: ["Bash"] }),
    j({ type: "queue-operation", operation: "enqueue", timestamp: "2026-10-27T05:05:43.601Z", content: STALE }),
    j({ type: "queue-operation", operation: "dequeue", timestamp: "2026-10-27T05:05:43.629Z" }),
    j({ type: "user", promptId: "p1", timestamp: T, message: { role: "user", content: STALE }, permissionMode: "bypassPermissions", origin: { kind: "task-notification" }, promptSource: "system", queueSkipAttachments: true, queueTranscriptOnly: true }),
    j({ type: "bridge-session" }),
  ];
  const harbor = [...closed, ...resumeNotice].join("\n");
  assert(turnState(harbor).inFlight === false, "turnState: a resume-time queueTranscriptOnly notice after a closed turn is not a turn in flight (harbor fix)");
  assert(liveTurn(readOf(harbor), "idle", undefined, START).busy === false, "liveTurn: the notice written AFTER the process start still isn't busy");
  assert(turnState(resumeNotice.join("\n")).inFlight === undefined, "turnState: a tail holding only the notice → cannot tell (caller widens), not in flight");

  // Negative: a task that finished in THIS process is delivered as a real prompt (no queueTranscriptOnly) and
  // opens a turn — busy until the assistant answers.
  const doneTs = "2026-10-27T05:20:00.000Z";
  const completed = j({ type: "user", timestamp: doneTs, message: { role: "user", content: notice("completed", 'Background command "make" completed (exit code 0)') }, origin: { kind: "task-notification" }, promptSource: "system" });
  const realDone = [...closed, ...resumeNotice, completed].join("\n");
  assert(turnState(realDone).inFlight === true && turnState(realDone).lastMsgMs === Date.parse(doneTs), "turnState: a completed task-notification in the current process still opens a turn");
  assert(liveTurn(readOf(realDone), "idle", undefined, START).busy === true, "liveTurn: that completed notification → busy");
  // Negative: a stopped/killed notice WITHOUT the flag (a task killed in this process) is a real prompt too.
  const killedNow = [...closed, j({ type: "user", timestamp: doneTs, message: { role: "user", content: notice("killed", 'Background command "make" was stopped') }, origin: { kind: "task-notification" }, promptSource: "system" })].join("\n");
  assert(turnState(killedNow).inFlight === true, "turnState: a killed notification without queueTranscriptOnly still opens a turn");
  const answered = [...closed, ...resumeNotice, completed, j({ type: "assistant", timestamp: "2026-10-27T05:20:05.000Z", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] } })].join("\n");
  assert(turnState(answered).inFlight === false, "turnState: the completed notification answered → closed");
}

// ---- hung tool: status rendering + the keeper's Esc decision ----
{
  const { hungTool, toolLabel, HUNG_TOOL_SHOW_MS } = await import("../src/status.ts");
  const { toolUnstickDecision, parseToolThreshold, TOOL_UNSTICK_COOLDOWN_MS, UNSTICK_TOOL_DEFAULT_MIN } = await import("../src/unstick.ts");
  const now = 50_000_000;
  const tool = { id: "toolu_A", name: "Bash", summary: "for j in a b c; do fly ssh console -a queue -C 'cat /data/jobs/result.json'; done", startedMs: now - 51 * 60_000 };
  const row = { name: "queue-ea", folder: "/q", mesh: "idle", live: true, runtime: "tmux" as const, pin: "p", durable: true, activeMs: now - 5_000, busy: true, conflictPids: [] as number[], inbox: lag(0, 6), tool };
  assert(hungTool(row, now) === 51 * 60_000, "hungTool: a live agent 51m inside one call → its age");
  assert(hungTool({ ...row, tool: { ...tool, startedMs: now - 60_000 } }, now) === undefined, "hungTool: a 1-minute tool is normal work, not called out");
  assert(hungTool({ ...row, live: false }, now) === undefined, "hungTool: offline → no claim");
  assert(hungTool({ ...row, tool: { ...tool, startedMs: undefined } }, now) === undefined, "hungTool: unknown start → no claim");
  assert(hungTool({ ...row, tool: { ...tool, startedMs: now + 60_000 } }, now) === undefined, "hungTool: a start in the future (clock skew) is not evidence");
  assert(HUNG_TOOL_SHOW_MS === 5 * 60_000, "hungTool: shown after 5 minutes");
  const label = toolLabel(tool);
  assert(label.startsWith("Bash: for j in a b c") && label.length <= "Bash: ".length + 60, "toolLabel: tool + the first ~60 chars of the command");
  const out = formatStatus([row], now);
  assert(/queue-ea\s+in tool 51m/.test(out), "status: a hung tool renders `in tool 51m` in STATUS, not `busy`");
  assert(out.includes("⚠ tool running 51m (Bash: for j in a b c") && out.includes("paw unstick queue-ea"), "status: the note names the tool, its age, the command, and the fix");
  assert(!out.includes("inbox stuck"), "status: a hung tool is not mislabelled a deaf inbox");
  assert(out.includes("1 agent(s) inside a long-running tool"), "status: the footer counts hung tools");
  assert(/queue-ea\s+busy/.test(formatStatus([{ ...row, tool: { ...tool, startedMs: now - 30_000 } }], now)), "status: a short tool still reads busy");

  const T = 30 * 60_000;
  const d = (r: object, last?: number, th: number | "off" = T) => toolUnstickDecision({ ...row, ...r } as never, now, last, th === "off" ? undefined : th);
  assert(d({}).interrupt && /Bash for 51m/.test(d({}).reason), "keeper: live tmux agent 51m inside Bash, threshold 30m → Esc, with the evidence");
  assert(!d({ live: false }).interrupt, "keeper: offline → never");
  assert(!d({ runtime: "pty" }).interrupt && !d({ runtime: "cmux" }).interrupt && !d({ runtime: "fg" }).interrupt, "keeper: not tmux → no pane to send Esc to");
  assert(!d({ tool: undefined }).interrupt, "keeper: no tool in flight → nothing to interrupt");
  assert(!d({ tool: { ...tool, startedMs: now - 29 * 60_000 } }).interrupt, "keeper: below the threshold → wait");
  assert(!d({ tool: { ...tool, startedMs: undefined } }).interrupt, "keeper: unknown start → no claim, no Esc");
  assert(!d({ tool: { ...tool, name: "Task" } }).interrupt && !d({ tool: { ...tool, name: "Agent" } }).interrupt, "keeper: a subagent call is left alone");
  assert(!d({}, now - TOOL_UNSTICK_COOLDOWN_MS + 1).interrupt, "keeper: inside the cooldown → wait");
  assert(d({}, now - TOOL_UNSTICK_COOLDOWN_MS - 1).interrupt, "keeper: past the cooldown → eligible again");
  assert(!d({}, undefined, "off").interrupt, "keeper: disabled threshold → never");
  assert(!d({ mesh: "waiting" }).interrupt, "keeper: waiting on a prompt → never Esc (it would reject the call)");
  const { paneShowsPrompt, resumePrompt } = await import("../src/unstick.ts");
  assert(paneShowsPrompt(" Bash command\n rm -rf x\n Do you want to proceed?\n ❯ 1. Yes\n   2. No\n"), "pane: a permission dialog is a prompt");
  assert(!paneShowsPrompt("⏺ Running…\n❯ \n  ⏵⏵ bypass permissions on"), "pane: a running tool is not a prompt");
  assert(/interrupted/.test(resumePrompt("Bash", 31)) && /inbox/.test(resumePrompt("Bash", 31)), "resume: tells the agent what happened and to read its inbox");

  assert(parseToolThreshold(undefined) === UNSTICK_TOOL_DEFAULT_MIN * 60_000 && UNSTICK_TOOL_DEFAULT_MIN === 30, "PAW_UNSTICK_TOOL_MIN: unset → 30 minutes");
  assert(parseToolThreshold("") === 30 * 60_000, "PAW_UNSTICK_TOOL_MIN: blank → default");
  assert(parseToolThreshold("0") === undefined && parseToolThreshold("off") === undefined && parseToolThreshold("OFF") === undefined, "PAW_UNSTICK_TOOL_MIN: 0/off → disabled");
  assert(parseToolThreshold("45") === 45 * 60_000 && parseToolThreshold("0.5") === 30_000, "PAW_UNSTICK_TOOL_MIN: minutes → ms");
  let threw = false;
  try { parseToolThreshold("30m"); } catch { threw = true; }
  assert(threw, "PAW_UNSTICK_TOOL_MIN: garbage throws — a typo never silently disables or arms it");
  threw = false;
  try { parseToolThreshold("-5"); } catch { threw = true; }
  assert(threw, "PAW_UNSTICK_TOOL_MIN: negative throws");
}

// ---- the batched readers behind collectStatus give the SAME answers as their one-at-a-time originals ----
{
  const { transcriptTails, inboxLag } = await import("../src/status.ts");
  const { tailRead } = await import("../src/transcript.ts");
  const { transcriptPath, transcriptPaths } = await import("../src/session.ts");
  const { liveSessionProcs, liveSessionProcsMany } = await import("../src/named.ts");
  const { dmDurable, newIdentity, parsePrincipalKey } = await import("@cotal-ai/core");
  const { wirePrincipal } = await import("../src/addressing.ts");

  // transcriptTails: one 128KB read, sliced — byte-for-byte tailRead(64K) and tailRead(128K), including a
  // multibyte character straddling either cut and files shorter than each window.
  const tdir = mkdtempSync(join(tmpdir(), "paw-status-tails-"));
  const line = (i: number) => JSON.stringify({ i, text: `é—${"x".repeat(i % 97)}🐾` }) + "\n";
  for (const [label, n] of [["tiny", 3], ["between 64K and 128K", 900], ["over 128K", 4000]] as const) {
    const f = join(tdir, `${n}.jsonl`);
    writeFileSync(f, Array.from({ length: n }, (_, i) => line(i)).join(""));
    const t = transcriptTails(f);
    assert(t.small === tailRead(f, 64 * 1024) && t.context === tailRead(f, 128 * 1024), `transcriptTails = tailRead(64K)/tailRead(128K) — ${label}`);
  }

  // transcriptPaths: the first project dir (readdir order) holding <id>.jsonl, as transcriptPath — for the
  // per-id path (≤4 ids) and the one-listing path (more), with a duplicate and a missing id.
  const projects = join(home, ".claude", "projects");
  for (const d of ["-a", "-b", "-c"]) mkdirSync(join(projects, d), { recursive: true });
  writeFileSync(join(projects, "not-a-dir"), "");
  const ids = ["s1", "s2", "s3", "s4", "s5", "dup"];
  writeFileSync(join(projects, "-a", "s1.jsonl"), "");
  writeFileSync(join(projects, "-b", "s2.jsonl"), "");
  writeFileSync(join(projects, "-c", "s3.jsonl"), "");
  writeFileSync(join(projects, "-a", "dup.jsonl"), "");
  writeFileSync(join(projects, "-c", "dup.jsonl"), "");
  const one = (xs: string[]) => new Map(xs.flatMap((id) => (transcriptPath(id) ? [[id, transcriptPath(id)!] as const] : [])));
  const same = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
  assert(same(transcriptPaths(ids), one(ids)), "transcriptPaths (one listing) = transcriptPath per id — first dir wins, missing ids absent");
  assert(same(transcriptPaths(["dup", "s9"]), one(["dup", "s9"])), "transcriptPaths (few ids) = transcriptPath per id");
  // The listing cache must see a session file created or removed after the first listing.
  writeFileSync(join(projects, "-b", "s4.jsonl"), "");
  mkdirSync(join(projects, "-d"));
  writeFileSync(join(projects, "-d", "s5.jsonl"), "");
  assert(same(transcriptPaths(ids), one(ids)) && transcriptPaths(ids).has("s4") && transcriptPaths(ids).has("s5"), "transcriptPaths (cached listings) sees a NEW session file and a NEW project dir");
  rmSync(join(projects, "-a", "dup.jsonl"));
  assert(transcriptPaths(ids).get("dup") === join(projects, "-c", "dup.jsonl"), "transcriptPaths (cached listings) sees a REMOVED session file");

  // personaValue's frontmatter cache: a rewrite — even to the same size — is read, never the old answer.
  const { personaValue } = await import("../src/session.ts");
  const persona = join(tdir, "p.md");
  writeFileSync(persona, "---\nname: a\nresume: 1111\n---\nbody\n");
  assert(personaValue(persona, "resume") === "1111", "personaValue reads a key");
  assert(personaValue(persona, "resume") === "1111", "personaValue: a second read (cached) gives the same answer");
  writeFileSync(persona, "---\nname: a\nresume: 2222\n---\nbody\n");
  assert(personaValue(persona, "resume") === "2222", "personaValue: a same-size rewrite is seen (the mtime moved)");
  writeFileSync(persona, "---\nname: a\n---\n");
  assert(personaValue(persona, "resume") === undefined, "personaValue: a removed key is gone");
  rmSync(persona);
  let threw = false;
  try {
    personaValue(persona, "resume");
  } catch (e) {
    threw = /ENOENT/.test((e as Error).message);
  }
  assert(threw, "personaValue: a deleted persona still throws the read error (no stale cached answer)");

  // liveSessionProcsMany: same procs as liveSessionProcs for each session (the index written above).
  const many = await liveSessionProcsMany([SID, "no-such-session"]);
  const strip = (ps: { pid: number; mesh: boolean }[]) => JSON.stringify(ps.map((p) => [p.pid, p.mesh]).sort());
  assert(strip(many.get(SID)!) === strip(liveSessionProcs(SID)), "liveSessionProcsMany = liveSessionProcs (live holder, non-mesh, dead pid excluded)");
  assert(many.get("no-such-session")!.length === 0, "liveSessionProcsMany: an unknown session has no procs");

  // inboxLag: one DM-consumer listing → per-agent lag, with the old per-agent rules.
  const id = newIdentity().id;
  const p = parsePrincipalKey(wirePrincipal(id))!;
  const durable = dmDurable(p.owner, p.actor, "b".repeat(26));
  const agents = [{ name: "a", id }, { name: "bad", id: "x.y.z" }];
  let errs: string[] = [];
  let m = inboxLag({ kind: "ok", consumers: [{ name: "dm_other-x", num_pending: 9, num_ack_pending: 9 }, { name: durable, num_pending: 2, num_ack_pending: 1 }] }, "nats://x", agents, errs);
  assert(JSON.stringify(m.get("a")) === JSON.stringify({ kind: "lag", queued: 2, unread: 1 }), "inboxLag: the agent's own durable (by principal prefix) gives its lag");
  assert(m.get("bad")!.kind === "error" && errs.some((e) => e.includes('"bad"')), "inboxLag: an unparseable principal is an error, said on stderr");
  m = inboxLag({ kind: "ok", consumers: [] }, "nats://x", [agents[0]], (errs = []));
  assert(m.get("a")!.kind === "none" && errs.length === 0, "inboxLag: no consumer → none (never connected), not an error");
  m = inboxLag({ kind: "no-stream" }, "nats://x", [agents[0]], (errs = []));
  assert(m.get("a")!.kind === "none" && errs.length === 0, "inboxLag: no DM stream yet → none");
  m = inboxLag({ kind: "failed", message: "boom" }, "nats://x", [agents[0]], (errs = []));
  assert(m.get("a")!.kind === "error" && errs.length === 1 && errs[0].includes("boom"), "inboxLag: a failed listing → ? per agent with the cause, never a fabricated 0");
  m = inboxLag({ kind: "unreachable", message: "refused" }, "nats://x", agents, (errs = []));
  assert([...m.values()].every((s) => s.kind === "error") && errs.length === 1, "inboxLag: JetStream unreachable → every agent ?, one message");
  m = inboxLag({ kind: "unreachable", message: "refused" }, "nats://x", [], (errs = []));
  assert(m.size === 0 && errs.length === 0, "inboxLag: no agent needing a lag → no error reported");
}

// ---- MACHINE: where an agent runs, from evidence only (src/hosted.ts machineOf) ----
{
  const H = await import("../src/hosted.ts");
  const S = await import("../src/status.ts");
  const L = { host: "aleks-macbook.local", name: "aleks-macbook" };
  const m = (o: Partial<Parameters<typeof H.machineOf>[0]>) => H.machineOf({ running: true, local: L, ...o });
  const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  assert(H.machineLabel("aleks-macbook.local") === "aleks-macbook" && H.machineLabel("mini") === "mini", "machineLabel: the first DNS label");
  let threw = false;
  try { H.machineLabel("  "); } catch { threw = true; }
  assert(threw, "machineLabel: an empty hostname throws, never a made-up label");
  // The three team2027 hosts: this mac, the mini, the fly agents box (hostname = an opaque machine id).
  assert(eq(m({ card: { host: "aleks-mac-mini.local", machine: "aleks-mac-mini" }, managedHere: true }), { label: "aleks-mac-mini", via: "mesh", here: false }), "machine: the card's claim wins over every local inference (the mini)");
  assert(eq(m({ card: { host: "683e51da039598", machine: "fly-agents" } }), { label: "fly-agents", via: "mesh", here: false }), "machine: the fly box shows its NAME, not its opaque hostname");
  assert(eq(m({ card: { host: "aleks-mac-mini.local" } }), { label: "aleks-mac-mini", via: "mesh", here: false }), "machine: a card with only meta.host → its first label");
  assert(m({ card: { host: L.host, machine: "aleks-macbook" } })!.here === true, "machine: a card naming THIS host is here");
  assert(eq(m({ teleportedTo: "ssh:mini", running: false }), { label: "ssh:mini", via: "teleport", here: false }), "machine: a teleported agent shows its target even when not live — it lives there");
  assert(eq(m({ teleportedTo: "fly:2027-agents" }), { label: "fly:2027-agents", via: "teleport", here: false }), "machine: a fly teleport target");
  assert(eq(m({ managedHere: true }), { label: "aleks-macbook", via: "manager", here: true }), "machine: in this manager's ps → this machine, by its name");
  assert(m({ foreground: true })!.via === "foreground", "machine: a live --fg process → this machine");
  assert(m({ localSpaceHere: true })!.via === "local-space", "machine: a registered agent on a local space → this machine");
  assert(eq(m({}), { label: "?", via: "unknown", here: false }), "machine: running with no evidence → ? (never a guessed name)");
  assert(m({ running: false, managedHere: true }) === undefined, "machine: not running and not teleported → none (it runs nowhere)");
  assert(eq(H.machineOfCard({ meta: { host: "h", machine: "fly-agents", cwd: "/x" } }), { host: "h", machine: "fly-agents" }) && H.machineOfCard({ meta: { host: "" } }) === undefined && H.machineOfCard(undefined) === undefined, "machineOfCard: reads meta.host/meta.machine, an empty value is no claim");

  // machineName: PAW_MACHINE > the remote record's --as name > the hostname's first label.
  const { machineName } = await import("../src/host-stamp.ts");
  const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
  const savedHome = process.env.PAW_HOME;
  process.env.PAW_HOME = join(home, ".paw-machine");
  mkdirSync(join(process.env.PAW_HOME, "spaces", "mtest"), { recursive: true });
  assert(machineName("mtest", "aleks-macbook.local") === "aleks-macbook", "machineName: no record → the hostname's first label");
  writeRemoteMesh({ space: "mtest", server: "tls://127.0.0.1:14999", root: home, human: "fly-agents", ts: new Date().toISOString() });
  assert(machineName("mtest", "683e51da039598") === "fly-agents", "machineName: the record's --as name (the fly box) beats an opaque hostname");
  writeRemoteMesh({ space: "mtest", server: "tls://127.0.0.1:14999", root: home, human: "you", ts: new Date().toISOString() });
  assert(machineName("mtest", "aleks-macbook.local") === "aleks-macbook", "machineName: the default `you` is not a machine name");
  process.env.PAW_MACHINE = "mac";
  assert(machineName("mtest", "aleks-macbook.local") === "mac", "machineName: PAW_MACHINE wins");
  delete process.env.PAW_MACHINE;
  if (savedHome === undefined) delete process.env.PAW_HOME;
  else process.env.PAW_HOME = savedHome;

  const t = S.formatStatus(
    [
      { name: "away", host: { label: "ssh:mini", via: "teleport", here: false }, folder: "/a", mesh: "idle", live: true, durable: false, conflictPids: [], inbox: { kind: "none" } },
      { name: "lost", host: { label: "?", via: "unknown", here: false }, folder: "/l", mesh: "idle", live: true, durable: false, conflictPids: [], inbox: { kind: "none" } },
    ],
    Date.now(),
    Number.POSITIVE_INFINITY,
  );
  assert(/^away\s+\S+\s+ssh:mini\s/m.test(t) && /^lost\s+\S+\s+\?\s/m.test(t), "status: MACHINE renders the target and an explicit ?");
  const line = S.formatMeshLine({ space: "team2027", remote: true, server: "tls://mesh.example:4222", machine: "aleks-macbook" });
  assert(line.includes("team2027") && line.includes("remote broker tls://mesh.example:4222") && line.includes("aleks-macbook"), "status: the mesh line names the space, its broker and this machine");
  assert(S.formatMeshLine({ space: "paw", remote: false, server: "nats://127.0.0.1:4222", machine: "aleks-macbook" }).includes("local broker"), "status: a local space says local broker");

  // stampHost: persona host:/machine: → the card's meta (cotal sweeps unmodelled keys into meta).
  const { stampHost } = await import("../src/host-stamp.ts");
  const { loadAgentFile } = await import("@cotal-ai/core");
  const pf = join(home, "stamp.md");
  const st = { host: "aleks-macbook.local", machine: "aleks-macbook" };
  writeFileSync(pf, "---\nname: s\nlaunchOptions:\n  host: /bin/acp\nhost: old-box\nmachine: old\n---\nbody\n");
  stampHost(pf, st);
  const after = readFileSync(pf, "utf8");
  assert(after.includes("  host: /bin/acp") && !after.includes("old-box") && !after.includes("machine: old") && after.endsWith("---\nbody\n"), "stampHost: replaces the top-level keys only, keeps a nested host: and the body");
  const meta = loadAgentFile(pf).meta;
  assert(meta?.host === st.host && meta?.machine === st.machine, "stampHost: cotal's loader puts both on the card's meta");
  const mtime = statSync(pf).mtimeMs;
  stampHost(pf, st);
  assert(statSync(pf).mtimeMs === mtime, "stampHost: already right → no write");
  writeFileSync(pf, "no frontmatter\n");
  threw = false;
  try { stampHost(pf, st); } catch { threw = true; }
  assert(threw, "stampHost: a persona without frontmatter fails loud");
}

// #96: a live AGENT on the roster that no table here knows (the manager dropped it after launching it,
// or paw never registered its name) still gets a row — on a remote space only when this machine runs it.
{
  const { liveUnlistedAgents } = await import("../src/roster.ts");
  const now = Date.now();
  const p = (name: string, o: { kind?: string; status?: string; age?: number; host?: string } = {}) =>
    ({ card: { id: `local.${name.toUpperCase()}`, name, kind: o.kind ?? "agent", meta: { host: o.host ?? "Aleks-Mac-Mini.local", connector: "claude" } }, status: o.status ?? "idle", ts: now - (o.age ?? 1000) }) as never;
  const roster = [p("canary"), p("canary-env"), p("queue"), p("you", { kind: "endpoint" }), p("stale", { age: 60_000 }), p("gone", { status: "offline" }), p("evals", { host: "fly-box" })];
  const local = { host: "Aleks-Mac-Mini.local", name: "aleks-mac-mini" };
  const known = new Set(["canary-env", "queue"]);
  const remote = liveUnlistedAgents("team2027", roster, known, { remote: true, local }, now);
  assert([...remote.keys()].join() === "canary", `roster-only: a live unknown agent hosted HERE gets a row; known, endpoints, stale, offline and other machines' don't (${[...remote.keys()].join()})`);
  assert(remote.get("canary")?.harness === "claude" && remote.get("canary")?.id === "local.CANARY", "roster-only: carries the card's harness and principal");
  const localSpace = liveUnlistedAgents("paw", roster, known, { remote: false, local }, now);
  assert([...localSpace.keys()].sort().join() === "canary,evals", "roster-only: on a local space every live unknown agent counts");
  const row = { name: "canary", host: { label: "aleks-mac-mini", via: "mesh" as const, here: true }, folder: "", mesh: "idle", live: true, durable: false, conflictPids: [], inbox: { kind: "none" as const }, busy: false, unmanaged: true, unregistered: { agent: "claude", via: "roster" as const }, harness: "claude" };
  const out = formatStatus([row as never], now);
  assert(out.includes("canary") && out.includes("online (not registered here)") && !/unregistered|seat|persona/.test(out) && /1 online agent isn't registered on this machine — `paw adopt <folder>` registers one/.test(out), `roster-only: one row saying online (not registered here), the fix once at the bottom (${out.split("\n").find((l) => l.includes("canary"))?.trim()})`);
}

// ---- problems: classify ----
{
  const P = await import("../src/problems.ts");
  type AS = import("../src/status.ts").AgentStatus;
  type SI = import("../src/problems.ts").SpaceInput;
  const N = 1_800_000_000_000;
  const M = 60_000;
  const H = 3_600_000;
  const here = { label: "aleks-macbook", via: "manager" as const, here: true };
  const row = (name: string, o: Partial<AS> = {}): AS => ({ name, space: "paw", folder: join(home, "w", name), mesh: "idle", live: true, durable: true, conflictPids: [], inbox: { kind: "none" }, busy: false, host: here, ...o });
  const off = (name: string, o: Partial<AS> = {}): AS => row(name, { live: false, mesh: "offline", host: undefined, ...o });
  const input = (rows: AS[], o: Partial<SI> = {}): SI => ({ space: "paw", machine: "aleks-macbook", managerDown: false, rows, sleep: new Map(), wedges: new Map(), asks: [], gone: new Set(), ownedHere: () => true, ...o });
  const one = (r: AS, o: Partial<SI> = {}) => {
    const ps = P.classify(input([r], o), N);
    return ps.length === 1 ? ps[0]! : undefined;
  };
  const keys = (p: { actions: Array<{ key?: string; here: boolean }> } | undefined) => (p?.actions ?? []).filter((a) => a.key && a.here).map((a) => a.key).join("");
  const liveRec = (names: string[], atMs = N - 12 * M) => ({ space: "paw", bootAt: 0, at: new Date(atMs).toISOString(), names });

  // manager-down: one space row, s lists exactly the recorded names
  {
    const ps = P.classify(input([], { space: "team2027", managerDown: true, live: { ...liveRec(["lizard", "mcpc", "paw", "evals-intern", "x"]), space: "team2027" } }), N);
    const p = ps[0];
    assert(ps.length === 1 && p?.reason === "manager-down" && p.group === "dead" && p.name === "team2027", "manager-down: one space-level row");
    assert(p?.fact === "manager not running on this machine — live.json lists 5: lizard, mcpc, paw, evals-intern +1", `manager-down FACT (${p?.fact})`);
    assert(P.sinceText(p!, N) === "was live 12m", "manager-down FOR: was live <ago>");
    assert(JSON.stringify(p?.actions.find((a) => a.key === "s")?.argv) === JSON.stringify(["start", "lizard", "mcpc", "paw", "evals-intern", "x", "--space", "team2027"]), "manager-down: s argv lists exactly the recorded names");
    assert(p?.row === undefined && keys(p) === "s", "manager-down: no row, only s");
    assert(P.classify(input([], { managerDown: true, live: liveRec([]) }), N).length === 0, "manager-down: an empty record is no row");
    assert(P.classify(input([], { live: liveRec(["a", "b"]) }), N).length === 0, "manager-down: a RUNNING manager with zero rows and a non-empty live.json is no row (only the pgrep verdict says down)");
  }
  // restart-stuck
  {
    const p = one(off("canary", { stuck: { since: N - 2 * H, restarts: 4 } }));
    assert(p?.reason === "restart-stuck" && p.fact === "wake gate gave up — restarted 4× without reaching the mesh" && P.sinceText(p, N) === "since 2h", "restart-stuck: FACT and FOR");
    assert(p?.primary?.cmd === "paw restart canary --space paw" && keys(p).includes("s") && keys(p).includes("r"), "restart-stuck: DO restart, s and r bound");
  }
  // seat-exited
  {
    const p = one(off("vibeos-mcp", { seat: "exited", activeMs: N - 3 * H }));
    assert(p?.reason === "seat-exited" && p.fact === "seat exited — the manager lists it, nothing runs" && P.sinceText(p, N) === "last active 3h", "seat-exited: FACT and FOR");
    assert(p?.primary?.cmd === "paw start vibeos-mcp --space paw" && !keys(p).includes("o"), "seat-exited: DO start, o never bound (nothing to attach to)");
    assert(P.sinceText(one(off("y", { seat: "exited", activeMs: undefined }))!, N) === "—", "seat-exited: no transcript → FOR —");
    assert(one(off("z", { seat: "exited", mesh: "asleep" }))?.reason !== "seat-exited", "seat-exited: an asleep agent is not dead");
  }
  // live-record
  {
    const p = one(off("hermes", { activeMs: N - 5 * H }), { live: liveRec(["hermes"], N - M) });
    assert(p?.reason === "live-record" && p.fact === "not running — live.json says it was up" && P.sinceText(p, N) === "was live 1m", "live-record: FACT and FOR");
    assert(one(off("hermes", { mesh: "asleep" }), { live: liveRec(["hermes"]) }) === undefined, "live-record: asleep → not dead");
    assert(one(off("hermes", { elsewhere: { how: "teleported", where: "ssh:mini" } }), { live: liveRec(["hermes"]) })?.reason === "offline-elsewhere", "live-record: elsewhere → not live-record");
    assert(one(off("hermes"), { live: liveRec(["hermes"]), gone: new Set(["hermes"]) })?.reason === "folder-gone", "live-record: a gone folder is folder-gone");
    assert(one(row("hermes"), { live: liveRec(["hermes"]) }) === undefined, "live-record: a live agent in the record is fine");
  }
  // hung-tool (+ precedence)
  {
    const tool = { id: "toolu_1", name: "Bash", summary: "fly ssh console -a q", startedMs: N - 47 * M };
    const p = one(row("queue", { busy: true, tool }));
    assert(p?.reason === "hung-tool" && p.group === "stuck" && p.fact === "tool running — Bash: fly ssh console -a q" && P.sinceText(p, N) === "47m", "hung-tool: FACT and FOR (bare age)");
    const u = p?.actions.find((a) => a.key === "u");
    assert(p?.primary?.key === "u" && u?.confirm === true && u.class === "disruptive", "hung-tool: DO unstick, confirm, disruptive");
    assert(one(row("queue", { busy: true, tool: { ...tool, startedMs: N - 20 * M } })) === undefined, "hung-tool: under 30m is not a problem");
    const both = one(row("queue", { busy: false, tool, inbox: { kind: "lag", queued: 2, unread: 0 } }));
    assert(both?.reason === "hung-tool" && JSON.stringify(both.also) === JSON.stringify(["inbox"]), "precedence: hung-tool wins, inbox goes to also");
  }
  // failure
  {
    const p = one(row("evals-reviewer", { failure: { text: "You've hit your limit · resets 1am (Europe/Lisbon)", ts: N - 25 * M } }));
    assert(p?.reason === "failure" && p.fact === "limit — resets 1am" && P.sinceText(p, N) === "25m", `failure: FACT and FOR (${p?.fact})`);
    assert(p?.primary?.cmd === "paw log evals-reviewer --space paw --tail 40", "failure: DO is the log");
    assert(one(off("evals-reviewer", { failure: { text: "limit", ts: N } })) === undefined, "failure: only for a live agent");
  }
  // off-mesh
  {
    const p = one(off("drift", { seat: "off-mesh", activeMs: N - H }));
    assert(p?.reason === "off-mesh" && p.fact === "process running, off the mesh — not reachable by DM" && P.sinceText(p, N) === "last active 1h", "off-mesh: FACT and FOR");
    assert(!keys(p).includes("s") && keys(p).includes("r"), "off-mesh: s unbound, r bound");
  }
  // inbox
  {
    const p = one(row("research", { inbox: { kind: "lag", queued: 3, unread: 0 }, activeMs: N - 2 * H }));
    assert(p?.reason === "inbox" && p.fact === "inbox stuck — 3 queued, not consuming" && P.sinceText(p, N) === "quiet 2h", "inbox: FACT and FOR");
    assert(p?.primary?.cmd === "paw restart research --space paw", "inbox: DO says restart (text only in the one-shot)");
    assert(one(row("research", { busy: true, inbox: { kind: "lag", queued: 0, unread: 1 } })) === undefined, "inbox: a working agent's unread is its turn, not a problem");
  }
  // wedged + launcher.log parsing
  {
    const iso = (ms: number) => new Date(ms).toISOString();
    const log = [
      `${iso(N - 3 * H)} [12] watchdog: lizard is WEDGED — 3 probes in a row failed`.slice(10), // the partial first line of a tail read
      `${iso(N - 30 * H)} [12] watchdog: lizard is WEDGED — old`,
      `${iso(N - 2 * H)} [12] watchdog: lizard is WEDGED — 3 probes`,
      `${iso(N - 5 * M)} [13] watchdog: lizard is WEDGED — 3 probes`,
      `${iso(N - M)} [13] watchdog: probe ok`,
      `${iso(N - M)} [paw] mounted skills`,
    ].join("\n");
    const w = P.wedgesIn(log, N, true);
    assert(w?.count === 2 && w.last === N - 5 * M, `wedgesIn: in-window WEDGED lines only (truncated first, old, non-WEDGED skipped) (${JSON.stringify(w)})`);
    assert(P.wedgesIn(log.split("\n").slice(2).join("\n"), N, false)?.count === 2 && P.wedgesIn(`${iso(N - H)} [1] watchdog: x is WEDGED`, N, false)?.count === 1, "wedgesIn: an untruncated read counts its first line");
    assert(P.wedgesIn(`${iso(N - 30 * H)} [1] watchdog: x is WEDGED`, N, false) === undefined, "wedgesIn: nothing in 24h → none");
    const p = one(row("lizard"), { wedges: new Map([["lizard", { count: 2, last: N - 5 * M, persona: join(home, ".paw", "spaces", "paw", "personas", "lizard.md") }]]) });
    assert(p?.reason === "wedged" && p.fact === "sandbox VM wedged 2× in 24h — out of memory? raise sandboxMemory" && P.sinceText(p, N) === "last 5m", "wedged: FACT and FOR");
    assert(p?.primary?.class === "shown" && p.primary.cmd === "edit sandboxMemory in ~/.paw/spaces/paw/personas/lizard.md, then r", `wedged: shown action names the persona (${p?.primary?.cmd})`);
  }
  // quiet-turn
  {
    const p = one(row("harbor", { busy: true, activeMs: N - 14 * M }));
    assert(p?.reason === "quiet-turn" && p.fact === "mid-turn, transcript quiet — no tool running" && P.sinceText(p, N) === "quiet 14m" && p.primary?.key === "o", "quiet-turn: FACT, FOR, DO attach");
    assert(one(row("harbor", { busy: true, activeMs: N - 5 * M })) === undefined, "quiet-turn: under 10m is fine");
    assert(one(row("harbor", { busy: true, mesh: "waiting", activeMs: N - 50 * M })) === undefined, "quiet-turn: an agent waiting on a human is not quiet");
  }
  // asleep group
  {
    const wf = one(off("tracepaper", { mesh: "wake failed" }), { sleep: new Map([["tracepaper", { since: N - 26 * H, failures: 3, lastError: "timeout waiting for seat" }]]) });
    assert(wf?.reason === "wake-failed" && wf.fact === "wake failed (3×): no answer" && P.sinceText(wf, N) === "asleep 1d" && wf.primary?.key === "w", `wake-failed: FACT/FOR/DO (${wf?.fact})`);
    const slow = one(off("x", { mesh: "waking" }), { sleep: new Map([["x", { since: N - H, wakeRequestedAt: N - 3 * M }]]) });
    assert(slow?.reason === "waking-slow" && P.sinceText(slow, N) === "3m" && slow.primary?.cmd === "paw restart --mailbox --space paw" && slow.primary.class === "shown", "waking-slow: FOR bare, shown mailbox restart");
    assert(one(off("x", { mesh: "waking" }), { sleep: new Map([["x", { since: N - H, wakeRequestedAt: N - M }]]) }) === undefined, "waking: under 2m is fine");
    const bl = one(off("vibeos-yc", { mesh: "asleep" }), { sleep: new Map([["vibeos-yc", { since: N - 6 * H, backlog: 2 }]]) });
    assert(bl?.reason === "backlog" && bl.fact === "asleep, 2 DMs waiting — not woken" && bl.backlog === 2 && P.sinceText(bl, N) === "asleep 6h", "backlog: FACT, count, FOR");
    assert(JSON.stringify(bl?.actions.find((a) => a.key === "w")?.argv) === JSON.stringify(["start", "vibeos-yc", "--space", "paw"]), "backlog: w = paw start");
    assert(one(off("a", { mesh: "asleep" }), { sleep: new Map([["a", { since: N, backlog: 1 }]]) })?.fact === "asleep, 1 DM waiting — not woken", "backlog: 1 DM singular");
    assert(one(off("a", { mesh: "asleep" }), { sleep: new Map([["a", { since: N, backlog: 0 }]]) }) === undefined, "backlog: 0 waiting → no row");
    assert(one(off("a", { mesh: "asleep" }), { sleep: new Map([["a", { since: N, backlog: "error" }]]) }) === undefined, "backlog: a failed read → no row");
    const sc = one(off("b", { mesh: "sleep record corrupt" }));
    assert(sc?.reason === "sleep-corrupt" && sc.fact === "sleep record unreadable — spaces/paw/sleep/b.json" && sc.since === undefined && P.sinceText(sc, N) === "—", "sleep-corrupt: FACT, no since");
  }
  // folder-gone, elsewhere, idle-bg
  {
    const fg = one(off("sc-entangled", { folder: join(home, "Github", "sc"), activeMs: N - 9 * 86_400_000 }), { gone: new Set(["sc-entangled"]) });
    assert(fg?.reason === "folder-gone" && fg.fact === "folder gone: ~/Github/sc" && P.sinceText(fg, N) === "last active 9d", "folder-gone: FACT and FOR");
    assert(fg?.primary?.cmd === "paw rm sc-entangled --space paw" && fg.primary.class === "shown" && !keys(fg).includes("r"), "folder-gone: rm shown, r never bound");
    const el = one(off("lizard", { space: "team2027", host: { label: "ssh:mini", via: "teleport", here: false }, elsewhere: { how: "teleported", where: "ssh:mini", cwd: "/x" } }), { space: "team2027" });
    assert(el?.reason === "offline-elsewhere" && el.fact === "offline there — /x (teleported)" && P.sinceText(el, N) === "—", `elsewhere: FACT (${el?.fact})`);
    assert(keys(el) === "d" && P.doText(el!) === "on ssh:mini: paw start lizard --space team2027" && !el!.actions.some((a) => a.key === "r"), "elsewhere: only d bound, DO names the machine, no r");
    const items = [
      { pid: 1, kind: "task" as const, label: "pnpm dev", ageMs: 3 * H, mem: 1000, ports: [3000], pids: [1] },
      { pid: 2, kind: "bg" as const, label: "ugrep", ageMs: 3 * H, mem: 400, ports: [], pids: [2] },
      { pid: 3, kind: "bg" as const, label: "vite", ageMs: 3 * H, mem: 10, ports: [], pids: [3] },
    ];
    const ib = one(row("vibeos-app", { activeMs: N - 5 * H }), { asks: [{ agent: "vibeos-app", items, text: "" }] });
    assert(ib?.reason === "idle-bg" && ib.fact === "idle, holds 3 background procs 1.4G: pnpm dev :3000, ugrep +1" && P.sinceText(ib, N) === "idle 5h" && ib.primary?.key === "t", `idle-bg: FACT/FOR/DO (${ib?.fact})`);
    const un = one(row("vibeos-app", { activeMs: N - 5 * H }), { asks: [{ agent: "vibeos-app", items: [{ ...items[0]!, mem: undefined }], text: "" }] });
    assert(un?.fact === "idle, holds 1 background proc —: pnpm dev :3000", `idle-bg: unmeasured memory is —, never 0 (${un?.fact})`);
    assert(one(row("vibeos-app", { activeMs: N - 10 * M }), { asks: [{ agent: "vibeos-app", items, text: "" }] }) === undefined, "idle-bg: active in the last hour → not a problem");
  }
  // unregistered peers are never problems; WHERE; runsHere
  {
    assert(one(off("peer", { seat: "exited", unregistered: {} })) === undefined, "unregistered rows are never problems");
    const p = one(off("a", { seat: "exited" }));
    assert(p?.where?.label === "aleks-macbook" && p.where.here, "WHERE: a persona this machine owns → this machine");
    assert(one(off("a", { seat: "exited" }), { ownedHere: () => false })?.where === undefined, "WHERE: nothing names a machine → absent (—), never ?");
    const q = one(row("a", { failure: { text: "api error 500", ts: N }, host: { label: "?", via: "unknown", here: false } }));
    assert(q?.where?.label === "?", "WHERE: ? only when machineOf says unknown for a running agent");
    const rem = one(row("lizard", { space: "team2027", inbox: { kind: "lag", queued: 1, unread: 0 }, host: { label: "aleks-mac-mini", via: "mesh", here: false } }), { space: "team2027", ownedHere: () => false });
    assert(rem?.where?.label === "aleks-mac-mini" && keys(rem) === "d" && P.doText(rem!) === "on aleks-mac-mini: paw restart lizard --space team2027", "runsHere: another machine's live agent — only d, DO names that machine");
    assert(P.runsHere(row("a"), () => false) && !P.runsHere(off("a"), () => false) && P.runsHere(off("a"), () => true), "runsHere: host.here, else ownedHere");
  }
  // sort: group order, oldest first, no since last, then name
  {
    const ps = P.sortProblems(P.classify(input([off("b", { seat: "exited", activeMs: N - H }), off("a", { seat: "exited", activeMs: N - 2 * H }), off("c", { seat: "exited" }), row("q", { busy: true, activeMs: N - 20 * M })]), N));
    assert(ps.map((p) => p.name).join(",") === "a,b,c,q", `sort: dead oldest-first, no since last, then stuck (${ps.map((p) => p.name)})`);
  }
  // render + JSON
  {
    const report = {
      now: N,
      machine: "aleks-macbook",
      spaces: [
        { space: "paw", remote: false, server: "nats://127.0.0.1:4222", read: "ok" as const },
        { space: "team2027", remote: true, server: "tls://2027-cotal.fly.dev:4222", read: "manager-down" as const },
      ],
      notRead: ["team2028"],
      problems: P.sortProblems([
        ...P.classify(input([off("vibeos-mcp", { seat: "exited", activeMs: N - 3 * H }), row("queue", { busy: true, tool: { id: "toolu_1", name: "Bash", summary: "fly ssh console -a q", startedMs: N - 47 * M } }), off("sc", { mesh: "sleep record corrupt" })]), N),
        ...P.classify(input([], { space: "team2027", managerDown: true, live: { ...liveRec(["lizard"]), space: "team2027" } }), N),
      ]),
      errors: [] as string[],
    };
    const wide = P.renderProblems(report, { width: 160, now: N, tty: false });
    const lines = wide.split("\n");
    assert(lines[0] === "problems on aleks-macbook · paw (local broker) · team2027 (remote broker tls://2027-cotal.fly.dev:4222) · 4 need attention", `render: header (${lines[0]})`);
    assert(lines.includes("DEAD 2") && lines.includes("STUCK 1") && lines.includes("ASLEEP WITH MAIL 1") && !lines.some((l) => l.startsWith("IDLE")), "render: group headers with counts, empty groups omitted");
    assert(lines.some((l) => /^✕ team2027 \(space\)\s+aleks-macbook\s+manager not running.*was live 12m\s+paw start lizard --space team2027$/.test(l)), "render 160: the space row with its DO inline");
    assert(lines.some((l) => /^⚠ queue#paw\s+aleks-macbook\s+tool running — Bash: fly ssh console -a q\s+47m\s+paw unstick queue --space paw$/.test(l)), "render 160: a row reads glyph · name#space · WHERE · FACT · FOR · DO");
    assert(!wide.includes("↳") && !wide.includes("\x1b"), "render 160: no ↳ line, no escape codes off a tty");
    assert(lines.at(-1) === "not read: team2028 (no manager here, nothing recorded live)", "render: the not-read line");
    const narrow = P.renderProblems(report, { width: 90, now: N, tty: false }).split("\n");
    assert(narrow[0] === "problems on aleks-macbook · paw · team2027 · 4 need attention", `render 90: the header drops the broker detail (${narrow[0]})`);
    const n60 = P.renderProblems(report, { width: 60, now: N, tty: false }).split("\n");
    assert(n60.every((l) => l.length <= 60 || l.startsWith("not read") || l.startsWith("  ↳")), `render 60: header and rows fit (${n60.filter((l) => l.length > 60).join(" | ")})`);
    assert(narrow.includes("  ↳ paw unstick queue --space paw") && narrow.every((l) => l.length <= 90 || l.startsWith("not read") || l.startsWith("  ↳")), `render 90: DO on a ↳ line, rows fit the width (${narrow.filter((l) => l.length > 90).join(" | ")})`);
    assert(narrow.some((l) => l.includes("vibeos-mcp#paw")) && narrow.some((l) => l.includes("queue#paw")), "render 90: names never elided");
    assert(P.renderProblems(report, { width: 160, now: N, tty: true }).includes("\x1b[31m✕\x1b[0m"), "render tty: the glyph carries the colour");
    const none = P.renderProblems({ ...report, problems: [] }, { width: 160, now: N, tty: false });
    assert(none === "✓ nothing needs attention — paw, team2027 read on aleks-macbook\nnot read: team2028 (no manager here, nothing recorded live)", `render: the nothing line (${none})`);
    const failedRead = P.renderProblems({ ...report, problems: [], spaces: [report.spaces[0]!, { ...report.spaces[1]!, read: "error" as const, error: "no answer" }], notRead: [] }, { width: 160, now: N, tty: false });
    assert(failedRead === "nothing needs attention in paw · 1 couldn't be read", `render: a failed read is never a ✓ (${failedRead})`);
    const nothing = P.renderProblems({ ...report, problems: [], spaces: [], notRead: ["nosuch"] }, { width: 160, now: N, tty: false });
    assert(nothing === "nothing read on aleks-macbook\nnot read: nosuch (no manager here, nothing recorded live)", `render: nothing read is never a ✓ (${nothing})`);
    const j = JSON.parse(JSON.stringify(P.problemsJson(report))) as { spaces: Array<Record<string, unknown>>; problems: Array<Record<string, unknown>>; notRead: string[]; errors: string[] };
    const md = j.problems.find((p) => p.reason === "manager-down")!;
    const q = j.problems.find((p) => p.name === "queue")!;
    const sc = j.problems.find((p) => p.name === "sc")!;
    assert(j.spaces[1]!.read === "manager-down" && !("server" in j.spaces[0]!) && j.notRead[0] === "team2028" && Array.isArray(j.errors), "json: spaces/notRead/errors shape");
    assert(!("row" in md) && (q.row as { name: string }).name === "queue" && !("primary" in q), "json: row verbatim, absent for the space row; no primary key");
    assert(!("since" in sc) && !("backlog" in q) && (q.actions as Array<{ key: string; cmd: string; confirm?: boolean }>).some((a) => a.key === "u" && a.cmd === "paw unstick queue --space paw" && a.confirm), "json: since absent without evidence, backlog only on backlog rows, actions carry key/cmd/confirm");
  }
  // collectProblems: read failures, backlog failures, not read — never a guess
  {
    const fakeStatus = (rows: AS[]) => async () => ({ rows, errors: [] as string[] });
    const fleet = async () => ({ agents: {}, orphans: [], other: [], machine: { load: 0, cores: 1 }, measured: true });
    type CD = import("../src/problems.ts").CollectDeps;
    const deps = (o: Partial<CD>): Partial<CD> => ({
      now: () => N,
      managerUp: () => true,
      hang: () => undefined,
      liveRecord: () => undefined,
      status: fakeStatus([]),
      fleet,
      sleepFacts: () => ({ rec: { name: "a", folder: "/a", since: N - H, cursorSeq: 1, reason: "idle" }, facts: { since: N - H } }),
      backlog: async () => 2,
      wedge: () => undefined,
      ownedHere: () => true,
      folderGone: () => false,
      remote: () => false,
      server: () => "nats://x",
      machine: () => "aleks-macbook",
      ...o,
    });
    let r = await P.collectProblems(["paw"], deps({ status: fakeStatus([off("a", { mesh: "asleep" })]) }));
    assert(r.problems.length === 1 && r.problems[0]!.reason === "backlog" && r.problems[0]!.backlog === 2 && r.spaces[0]!.read === "ok", "collect: an asleep agent with 2 waiting DMs → backlog row");
    r = await P.collectProblems(["paw"], deps({ status: fakeStatus([off("a", { mesh: "asleep" })]), backlog: async () => { throw new Error("ECONNREFUSED 127.0.0.1"); } }));
    assert(r.problems.length === 0 && r.errors.length === 1 && r.errors[0] === "paw: couldn't count a#paw's waiting DMs (connection refused)" && r.spaces[0]!.read === "ok", `collect: a failed backlog read → one error, no row, space still read (${r.errors[0]})`);
    r = await P.collectProblems(["paw"], deps({ status: fakeStatus([off("a", { mesh: "asleep" })]), backlog: async () => "skip" }));
    assert(r.problems.length === 0 && r.errors.length === 0, "collect: another machine's asleep agent is not counted, not an error");
    r = await P.collectProblems(["paw", "x", "y"], deps({
      managerUp: (s) => s === "paw",
      liveRecord: (s) => (s === "x" ? { ...liveRec(["k"]), space: "x" } : undefined),
      status: async () => { throw new Error("paw: manager isn't answering (timeout)"); },
    }));
    assert(r.spaces.find((s) => s.space === "paw")?.read === "error" && r.spaces.find((s) => s.space === "paw")?.error === "no answer", "collect: a failed space read is an error with its reason word");
    assert(r.spaces.find((s) => s.space === "x")?.read === "manager-down" && r.problems.some((p) => p.reason === "manager-down" && p.space === "x"), "collect: manager down + a record → manager-down");
    assert(JSON.stringify(r.notRead) === JSON.stringify(["y"]), "collect: no manager, no record → not read, never guessed at");
    assert(P.spaceErrorLine(r.spaces.find((s) => s.space === "paw")!) === "✕ paw — couldn't read (no answer)", "collect: the stderr line is a problemLine");
    r = await P.collectProblems(["paw"], deps({ status: async () => { throw new Error(`paw: restart history /h/.paw/spaces/paw/restarts/a.json is not JSON (Unexpected token 'b', "{bad" is not valid JSON) — delete it to reset "a"'s restart budget`); } }));
    assert(r.spaces[0]!.error === `restart history /h/.paw/spaces/paw/restarts/a.json is not JSON — delete it to reset "a"'s restart budget`, `collect: paw's own error keeps its sentence, drops "paw:" and the library detail (${r.spaces[0]!.error})`);
    assert(P.spaceErrorLine(r.spaces[0]!) === `✕ paw — couldn't read: restart history /h/.paw/spaces/paw/restarts/a.json is not JSON — delete it to reset "a"'s restart budget`, "collect: a paw error reads after a colon, a reason word in parentheses");
    assert(P.errorText("paw: x (a (nested) b) failed") === "x failed" && P.errorText("connect ECONNREFUSED 127.0.0.1:4222") === "connection refused", "errorText: nested parentheses dropped; connection errors are reason words");
    r = await P.collectProblems(["paw"], deps({ managerUp: () => true, liveRecord: () => ({ ...liveRec(["a", "b"]), space: "paw" }), status: fakeStatus([]) }));
    assert(r.problems.length === 0 && r.spaces[0]!.read === "ok", "collect: manager up, no rows, live.json lists names → no manager-down row");
    assert(JSON.stringify(P.problemSpaces("paw", "default", () => ["paw", "team2027"])) === JSON.stringify(["paw", "team2027"]) && JSON.stringify(P.problemSpaces("test-1", "env", () => ["paw"])) === JSON.stringify(["test-1"]), "problemSpaces: defaulted → every space dir; chosen → that one");
  }
  // arg parsing: --problems takes only [--json] [--space s]
  {
    const throws = (f: () => unknown) => {
      try {
        f();
        return false;
      } catch (e) {
        return (e as Error).message === "paw: --problems takes only [--json] [--space s]";
      }
    };
    assert(JSON.stringify(P.parseProblemsArgs(["--problems", "--json", "--space", "x"])) === JSON.stringify({ json: true, space: "x" }), "args: --problems --json --space");
    assert(throws(() => P.parseProblemsArgs(["--problems", "queue"])) && throws(() => P.parseProblemsArgs(["--problems", "--wide"])) && throws(() => P.parseProblemsArgs(["--problems", "busy"])), "args: --problems with a target, a state word or --wide fails loud");
    const { parseTopArgs } = await import("../src/commands/top.ts");
    assert(parseTopArgs(["--problems", "--json"]).problems && throws(() => parseTopArgs(["--problems", "--sort", "cpu"])) && throws(() => parseTopArgs(["--problems", "-v"])) && throws(() => parseTopArgs(["--problems", "queue"])), "args: top --problems with --sort/-v/a name fails loud");
    assert(statusTargets(["--problems", "--space", "x"]).length === 0, "args: statusTargets accepts --problems");
  }
  // seat: derived by collectStatus from the manager's ps row (psRowRunning), absent otherwise
  {
    const { collectStatus } = await import("../src/status.ts");
    const saved = process.env.PAW_HOME;
    process.env.PAW_HOME = join(home, ".paw-seat");
    const pdir = join(process.env.PAW_HOME, "spaces", "seatx", "personas");
    mkdirSync(pdir, { recursive: true });
    for (const n of ["ex", "om", "ok", "unlisted"]) {
      mkdirSync(join(home, "seat", n), { recursive: true });
      writeFileSync(join(pdir, `${n}.md`), `---\nname: ${n}\npawCwd: ${join(home, "seat", n)}\n---\n`);
    }
    const ps = new Map([
      ["ex", { name: "ex", status: "exited", mesh: "offline" }],
      ["om", { name: "om", status: "running", mesh: "offline" }],
      ["ok", { name: "ok", status: "running", mesh: "idle" }],
    ]);
    const { rows } = await collectStatus("seatx", undefined, { ps: ps as never, roster: () => [], git: false });
    const seat = (n: string) => rows.find((r) => r.name === n)?.seat;
    assert(seat("ex") === "exited" && seat("om") === "off-mesh" && seat("ok") === undefined && seat("unlisted") === undefined, `seat: exited / off-mesh / absent for live and unlisted (${rows.map((r) => `${r.name}=${r.seat}`)})`);
    if (saved === undefined) delete process.env.PAW_HOME;
    else process.env.PAW_HOME = saved;
  }
  console.log("✓ problems: classify");
}



// ---- keeper: unstickDecision (src/keeper.ts) — restart only an idle agent that never drains its inbox ----
{
  const { unstickDecision, STUCK_MS, UNSTICK_COOLDOWN_MS } = await import("../src/keeper.ts");
  const now = 10_000_000;
  const quiet = now - STUCK_MS - 1;
  const base = { name: "a", folder: "/x", mesh: "idle", live: true, durable: true, conflictPids: [], inbox: { kind: "lag", queued: 0, unread: 6 }, activeMs: quiet } as any;
  assert(unstickDecision(base, now, undefined).restart, "live + idle + unread + quiet transcript → restart");
  assert(!unstickDecision({ ...base, activeMs: now - 30_000 }, now, undefined).restart, "a transcript written 30s ago may be mid-turn → never restart");
  assert(!unstickDecision({ ...base, mesh: "working" }, now, undefined).restart, "an agent that says working is not stuck");
  assert(!unstickDecision({ ...base, busy: true }, now, undefined).restart, "a turn still in flight (hung tool) is never restarted, however quiet");
  assert(!unstickDecision({ ...base, live: false, mesh: "offline" }, now, undefined).restart, "offline is the wake gate's job, not the keeper's");
  assert(!unstickDecision({ ...base, inbox: { kind: "lag", queued: 0, unread: 0 } }, now, undefined).restart, "nothing waiting → nothing to unstick");
  assert(!unstickDecision({ ...base, inbox: { kind: "error" } }, now, undefined).restart, "an unknown inbox is not evidence");
  assert(!unstickDecision({ ...base, failure: { text: "You've hit your session limit", ts: quiet } }, now, undefined).restart, "a refused turn can't drain either — restarting changes nothing");
  assert(!unstickDecision({ ...base, activeMs: undefined }, now, undefined).restart, "no transcript activity known → no inference");
  assert(!unstickDecision(base, now, now - UNSTICK_COOLDOWN_MS + 1).restart, "inside the cooldown → wait");
  assert(unstickDecision(base, now, now - UNSTICK_COOLDOWN_MS - 1).restart, "past the cooldown → eligible again");
  assert(/6 unread/.test(unstickDecision(base, now, undefined).reason), "the reason carries the evidence");
  
// An agent the manager lists but paw never registered (cotal_spawn) gets a row with no folder and an honest note.
{
  const unreg = {
    name: "gpt-6_2", host: { label: "aleks-macbook", via: "manager" as const, here: true }, folder: "", mesh: "idle", live: true, runtime: "tmux" as const, durable: false, conflictPids: [], inbox: { kind: "none" as const }, busy: false, unregistered: { agent: "codex" },
  };
  const out = formatStatus([unreg as never], Date.now());
  assert(out.includes("gpt-6_2") && out.includes("not registered here (codex) — `paw restart` registers + revives it"), "status: an unregistered manager-listed agent renders with its harness and a note");
  assert(/gpt-6_2\s+online\s+aleks-macbook\s+tmux\s+—/.test(out), "status: an unregistered agent shows — for CWD, never a fabricated folder");
}

console.log("✓ keeper unstickDecision");
}

// SESSION column (2026-11-24): `"skills-28"` on claude, `07d2c3c5…` on kit for the SAME session. The
// "skills-28" was claude's DERIVED per-process name (`nameSource: "derived"`, skills-55 after the next
// restart), and kit has no claude process to derive one. Only a human-given name counts now.
{
  const { nameForSession } = await import("../src/named.ts");
  const { sessionRef } = await import("../src/status.ts");
  const pin = "07d2c3c5-d65f-4f98-aaa4-1455113bbd17";
  const derived = [{ sessionId: pin, cwd: "/x", name: "skills-28", nameSource: "derived", pid: 1 }];
  const user = [{ sessionId: pin, cwd: "/x", name: "research", nameSource: "user", pid: 1 }];
  const legacy = [{ sessionId: pin, cwd: "/x", name: "research", pid: 1 }];
  assert(nameForSession(pin, derived) === undefined, "session: claude's derived per-process name is not the session's name");
  assert(nameForSession(pin, user) === "research" && nameForSession(pin, legacy) === "research", "session: a /rename (or a pre-nameSource index) still names it");
  const claudeRow = sessionRef({ pin, harness: undefined, sessionName: nameForSession(pin, derived) });
  const kitRow = sessionRef({ pin, harness: "kit", sessionName: nameForSession(pin, []) });
  assert(claudeRow === kitRow && kitRow === "07d2c3c5…", `session: the same session reads the same on claude and on kit (${claudeRow} / ${kitRow})`);
}

// ---- kit seats that took their mail (2026-11-24: "inbox stuck — N unread, agent not consuming" on kit
// agents that answered every DM). kit double-acks at turn end; a failed ack leaves the message held, so
// num_ack_pending stays up. Its transcript written at/after the last delivery is the proof it took it.
{
  const { kitTookIt, deliveredAt } = await import("../src/status.ts");
  const T = 1_795_565_000_000;
  const kit = { name: "vercel", folder: "/v", mesh: "idle", live: true, runtime: "pty" as const, pin: "p", sessionName: undefined, durable: true, conflictPids: [] as number[], harness: "kit" };
  const held = { kind: "lag" as const, queued: 0, unread: 2, deliveredAt: T };
  assert(kitTookIt({ ...kit, inbox: held, activeMs: T + 1500 }) && !inboxStuck({ ...kit, inbox: held, activeMs: T + 1500 }), "kit: unread, transcript written after the last delivery → it took them, not stuck");
  assert(inboxStuck({ ...kit, inbox: held, activeMs: T - 60_000 }), "kit: nothing written since the delivery → STILL the zombie signature");
  assert(inboxStuck({ ...kit, inbox: { ...held, queued: 1 }, activeMs: T + 1500 }), "kit: something undelivered (queued) → not consuming, whatever the transcript says");
  assert(inboxStuck({ ...kit, inbox: { kind: "lag", queued: 0, unread: 2 }, activeMs: T + 1500 }), "kit: no delivery time from the broker → no evidence, the old rule");
  assert(inboxStuck({ ...kit, inbox: held, activeMs: undefined }), "kit: no transcript → no evidence, the old rule");
  assert(inboxStuck({ ...kit, harness: undefined, inbox: held, activeMs: T + 1500 }), "claude: unread on an idle seat stays stuck (its connector acks without waiting)");
  const note = formatStatus([{ ...kit, inbox: held, activeMs: T + 1500, busy: false } as never], T + 5000);
  assert(!note.includes("inbox stuck") && note.includes("2 unread"), "kit: the row shows its 2 unread but no stuck warning");
  assert(deliveredAt({ delivered: { last_active: "2026-11-24T23:51:07.225Z" } }) === Date.parse("2026-11-24T23:51:07.225Z"), "deliveredAt: the server's RFC3339 last_active");
  assert(deliveredAt({ delivered: { last_active: 123 } }) === undefined && deliveredAt({}) === undefined && deliveredAt({ delivered: { last_active: "0001-01-01T00:00:00Z" } }) === undefined, "deliveredAt: absent / not a time / never → undefined, never a guess");
}

// ---- the inbox-lag read's held connection (src/status.ts LagLink). paw web's roster tick and the mailbox's office bridge
// collect every 10s; each collect dialled and closed its own lag connection — 6 a minute per process, a steady share of
// the ~49 reconnects/min the team2027 broker saw with its live count flat (2026-12-08).
{
  const { LagLink } = await import("../src/status.ts");
  const { RENEW_BEFORE_SEC } = await import("../src/remote-creds.ts");
  const fakeCreds = (expSec?: number) =>
    `-----BEGIN NATS USER JWT-----\nx.${Buffer.from(JSON.stringify(expSec === undefined ? {} : { exp: expSec })).toString("base64url")}.y\n------END NATS USER JWT------\n`;
  type FakeConn = { closed: boolean; closes: number; isClosed(): boolean; close(): Promise<void> };
  const conns: FakeConn[] = [];
  let exp: number | undefined;
  let creds: string | undefined;
  const link = new LagLink("lagcheck", "nats://127.0.0.1:1", {
    dial: async () => {
      const c: FakeConn = { closed: false, closes: 0, isClosed: () => c.closed, close: async () => void ((c.closed = true), c.closes++) };
      conns.push(c);
      return c as never;
    },
    creds: async () => creds,
  });
  creds = undefined; // an open mesh: no cred, nothing to renew
  const first = await Promise.all([link.conn(), link.conn(), link.conn()]);
  for (let i = 0; i < 30; i++) await link.conn();
  assert(link.dials === 1 && first.every((c) => c === first[0]), `LagLink: 33 collects (3 at once) → ONE connection (${link.dials} dials)`);
  conns[0]!.closed = true; // nats.js gave up reconnecting
  const second = await link.conn();
  assert(link.dials === 2 && second === (conns[1] as never), "LagLink: a connection that closed under it is dialled again on the next collect");
  const now = Math.floor(Date.now() / 1000);
  exp = now + RENEW_BEFORE_SEC + 600;
  creds = fakeCreds(exp);
  await link.close(); // a fresh link under a cred with an expiry
  let threw = "";
  await link.conn().catch((e: Error) => (threw = e.message));
  assert(conns[1]!.closes === 1 && /closed/.test(threw), "LagLink: close() closes the held connection, and a closed link refuses to dial");
  const renew = new LagLink("lagcheck", "nats://127.0.0.1:1", {
    dial: async () => {
      const c: FakeConn = { closed: false, closes: 0, isClosed: () => c.closed, close: async () => void ((c.closed = true), c.closes++) };
      conns.push(c);
      return c as never;
    },
    creds: async () => creds,
  });
  const a = (await renew.conn()) as unknown as FakeConn;
  const b = (await renew.conn()) as unknown as FakeConn;
  assert(renew.dials === 1 && a === b, "LagLink: a cred with time left is used again");
  creds = fakeCreds(now + RENEW_BEFORE_SEC - 1);
  await renew.close();
  const near = new LagLink("lagcheck", "nats://127.0.0.1:1", {
    dial: async () => {
      const c: FakeConn = { closed: false, closes: 0, isClosed: () => c.closed, close: async () => void ((c.closed = true), c.closes++) };
      conns.push(c);
      return c as never;
    },
    creds: async () => creds,
  });
  const old = (await near.conn()) as unknown as FakeConn;
  creds = fakeCreds(now + 7200);
  const fresh = (await near.conn()) as unknown as FakeConn;
  await new Promise((r) => setTimeout(r, 0));
  assert(near.dials === 2 && fresh !== old && old.closes === 1 && !fresh.closed, "LagLink: a cred inside RENEW_BEFORE_SEC of its expiry is re-signed and re-dialled, the old connection closed after");
  await near.close();
}

// Last: every block above (the keeper's and the SESSION one ran after this check and could not fail it).
if (failures > 0) {
  console.error(`\n${failures} paw status check(s) failed`);
  process.exit(1);
}
console.log("\nall paw status checks passed 🐾");
