/**
 * Hermetic unit check for `paw chat`'s pure `@`-mention completer (src/chat.ts → completeMention).
 * No mesh, no manager, no readline — just the [matches, substringToReplace] contract node's readline
 * expects. Isolated PAW_HOME/PAW_SPACE so real paw state is untouched. Run: pnpm check:chat
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PAW_HOME = mkdtempSync(join(tmpdir(), "paw-chat-home-"));
process.env.PAW_SPACE = "chattest";

const { completeMention, shouldFollowDm, parseChatTarget, passesFilter, presenceVisible, activityLine, elsewhereBadge } = await import("../src/chat.ts");

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const names = ["team2027-research", "web", "Telegram", "team-alpha"];

// @te → every name starting "te" (case-insensitive: team*, Telegram), sorted; substring is "@te".
{
  const [hits, sub] = completeMention("@te", names);
  assert(eq(hits, ["@team-alpha", "@team2027-research", "@Telegram"]), `@te lists all te* names sorted (got ${JSON.stringify(hits)})`);
  assert(sub === "@te", "@te → substring-to-replace is @te");
}

// @team2027- → unique → single match (readline auto-completes it).
{
  const [hits] = completeMention("@team2027-", names);
  assert(eq(hits, ["@team2027-research"]), "@team2027- → unique single match");
}

// @ (empty prefix) → ALL names, formatted + sorted.
{
  const [hits] = completeMention("@", names);
  assert(eq(hits, ["@team-alpha", "@team2027-research", "@Telegram", "@web"]), `@ lists all names sorted (got ${JSON.stringify(hits)})`);
}

// @x (no match) → [].
{
  const [hits, sub] = completeMention("@x", names);
  assert(eq(hits, []), "@x (no match) → []");
  assert(sub === "@x", "@x → substring-to-replace is @x");
}

// case-insensitive: @TE matches team*, @tel matches Telegram, and typed case is preserved in the sub.
{
  const [hits, sub] = completeMention("@TE", names);
  assert(eq(hits, ["@team-alpha", "@team2027-research", "@Telegram"]), "@TE (uppercase) matches te* case-insensitively");
  assert(sub === "@TE", "@TE → substring preserves typed case");
  const [tel] = completeMention("@tel", names);
  assert(eq(tel, ["@Telegram"]), "@tel matches @Telegram case-insensitively (candidate is capitalized)");
}

// mid-line: "hey @te" completes the trailing @te token, not the whole line.
{
  const [hits, sub] = completeMention("hey @te", names);
  assert(eq(hits, ["@team-alpha", "@team2027-research", "@Telegram"]), "mid-line 'hey @te' completes the @te token");
  assert(sub === "@te", "mid-line → substring-to-replace is just @te");
}

// a plain word (no @) → no completions, line untouched.
{
  const [hits, sub] = completeMention("hello world", names);
  assert(eq(hits, []), "plain word (no @) → no completions");
  assert(sub === "hello world", "plain word → substring is the whole line (readline no-op)");
}

// an @ that isn't at the cursor/line-end (text after it) → no completion (readline passes text up to cursor).
{
  const [hits] = completeMention("@team then more", names);
  assert(eq(hits, []), "@token followed by more text → no completion (not trailing)");
}

// de-dupe: duplicate names (roster + registry overlap) collapse to one entry.
{
  const [hits] = completeMention("@web", ["web", "web", "webhook"]);
  assert(eq(hits, ["@web", "@webhook"]), `duplicate 'web' de-duped (got ${JSON.stringify(hits)})`);
}

// ---- shouldFollowDm: an arriving DM takes the sticky target only when your hands are off ----
const base = { from: "research", curName: "queue", typed: "", held: 0, staged: 0, historical: false, ageMs: 500 };
assert(shouldFollowDm(base), "fresh DM + empty input → follow the sender");
assert(!shouldFollowDm({ ...base, typed: "hey qu" }), "mid-typing → keep the target you were typing to");
assert(shouldFollowDm({ ...base, typed: "   " }), "whitespace only isn't composition → still follows");
assert(!shouldFollowDm({ ...base, held: 1 }), "a held continuation line is a message mid-compose → no switch");
assert(!shouldFollowDm({ ...base, staged: 1 }), "staged image/paste is composed input → no switch (the misdirection bug)");
assert(!shouldFollowDm({ ...base, from: "queue" }), "sender IS the target → nothing to switch, no noise");
assert(shouldFollowDm({ ...base, from: "QUEUE", curName: "queue" }) === false, "same-target check is case-insensitive");
assert(!shouldFollowDm({ ...base, historical: true }), "backlog replay on join → never steals the target");
assert(!shouldFollowDm({ ...base, ageMs: 60_000 }), "stale redelivery (>=60s, shown age-tagged) → no switch");
assert(shouldFollowDm({ ...base, ageMs: 59_999 }), "just inside the freshness line → follows");
assert(shouldFollowDm({ ...base, curName: undefined }), "broadcast mode → an incoming DM latches a target");
assert(!shouldFollowDm({ ...base, from: "" }), "a nameless sender can't become a target");

// ---- parseChatTarget: the sigil picks the mode ----
const threw = (f: () => unknown): boolean => { try { f(); return false; } catch { return true; } };
assert(parseChatTarget(undefined).mode === "global", "no positional → global (every conversation)");
{
  const { chatTargetArg } = await import("../src/chat.ts");
  assert(chatTargetArg(undefined, false) === ".", "bare `paw chat` targets this folder, like `paw attach`");
  assert(chatTargetArg("research", false) === "research", "a given target is kept");
  assert(chatTargetArg(undefined, true) === undefined, "--all is every conversation, nothing preselected");
  assert(threw(() => chatTargetArg("research", true)), "--all with a target fails loud rather than picking one");
}
assert(parseChatTarget("evals").mode === "global", "a BARE name stays global — no existing invocation changes meaning");
assert(parseChatTarget("evals").target === "evals", "…with the agent preselected");
assert(parseChatTarget("@research").mode === "agent" && parseChatTarget("@research").target === "research", "@name → filtered to that agent, sigil stripped");
assert(parseChatTarget("#general").mode === "channel" && parseChatTarget("#general").target === "general", "#chan → channel mode, sigil stripped");
assert(parseChatTarget("~/Github/paw").mode === "global", "a path is a folder, not a sigil");
assert(parseChatTarget("paw@feature").mode === "global", "a repo@branch worktree is NOT an @-filter (the sigil must LEAD)");
assert(threw(() => parseChatTarget("@")), "a bare @ fails loud rather than silently meaning global");
assert(threw(() => parseChatTarget("#")), "a bare # fails loud too");

// ---- passesFilter: what is shown is what is marked read ----
const agentF = { kind: "agent" as const, name: "research" };
const chanF = { kind: "channel" as const, name: "team2027" };
assert(passesFilter(undefined, { kind: "dm", from: "anyone" }), "no filter → everything shows");
assert(presenceVisible(undefined, "canary"), "no filter → every presence change shows");
assert(elsewhereBadge(0) === "" && elsewhereBadge(3) === "3 elsewhere", "hidden traffic is one prompt badge, empty when nothing is hidden");
assert(presenceVisible({ kind: "agent", name: "Queue-EA" }, "queue-ea"), "agent filter: that agent's presence shows");
assert(!presenceVisible({ kind: "agent", name: "queue-ea" }, "research"), "agent filter: another agent's presence is hidden");
assert(!presenceVisible({ kind: "channel", name: "general" }, "research"), "channel filter: no agent presence");
assert(activityLine("Bash: SC=/tmp; rm -rf x\n  for j in a b") === "Bash: SC=/tmp; rm -rf x for j in a b", "multi-line activity collapses to one line");
assert(activityLine("x".repeat(150)).length === 100 && activityLine("x".repeat(150)).endsWith("…"), "long activity is cut at 100");
assert(passesFilter(agentF, { kind: "dm", from: "research" }), "agent filter: that agent's DM shows");
assert(passesFilter(agentF, { kind: "dm", from: "RESEARCH" }), "…case-insensitively");
assert(!passesFilter(agentF, { kind: "dm", from: "queue" }), "agent filter: another agent's DM is hidden (and so not marked read)");
assert(!passesFilter(agentF, { kind: "channel", channel: "general" }), "agent filter: channel traffic is hidden");
assert(!passesFilter(agentF, { kind: "anycast", from: "research" }), "agent filter: an anycast is not a DM");
assert(passesFilter(chanF, { kind: "channel", channel: "team2027" }), "channel filter: that channel shows");
assert(!passesFilter(chanF, { kind: "channel", channel: "general" }), "channel filter: another channel is hidden");
assert(!passesFilter(chanF, { kind: "dm", from: "research" }), "channel filter: DMs are hidden (they stay in `paw inbox`)");

// The cross-session ECHO rides the space tap, not the message handler, so it must be filtered by the
// same predicate — otherwise `paw chat @a` shows everything you typed to @b in another window.
assert(passesFilter(agentF, { kind: "dm", from: "research" }), "echo: your own send TO the filtered agent still shows");
assert(!passesFilter(agentF, { kind: "dm", from: "queue-ea" }), "echo: your send to ANOTHER agent is hidden in a filtered session (it can carry anything, incl. secrets)");
assert(!passesFilter(agentF, { kind: "channel", channel: "general" }), "echo: a channel post is hidden in an agent-filtered session");
assert(passesFilter(chanF, { kind: "channel", channel: "team2027" }), "echo: your own post to the filtered channel shows");
assert(passesFilter(undefined, { kind: "dm", from: "anyone" }), "echo: unfiltered sessions still show everything");

// ── views: logs · chat · messages · beads, the keys, the hint and the picker window (2026-09-23, tasks 2026-10-07) ─
{
  const { stepView, navKey, hintFor, pickerWindow, pickerOpener, logBlockVisible, showsLogs, showsChat, showsPeers, arrowRun, VIEWS, VIEW_LABEL, viewNeedsTarget, displayWidth: displayWidthOf } = await import("../src/chat-views.ts");
  assert(arrowRun("\x1b[B") === 1 && arrowRun("\x1b[A") === -1, "arrows: a single ↓/↑ is one step");
  assert(arrowRun("\x1b[B".repeat(20)) === 20, "arrows: a held ↓ read as ONE chunk is 20 steps, not typing (the collapse-to-1/1 bug)");
  assert(arrowRun("\x1b[B\x1b[A\x1b[B") === 1 && arrowRun("\x1bOB\x1bOB") === 2, "arrows: mixed runs net out; SS3 encodings count");
  assert(arrowRun("\x1b[Ba") === undefined && arrowRun("ab") === undefined && arrowRun("\x1b[D") === undefined, "arrows: anything else in the chunk is typing, not a run");
  // ↓ batched with the keys after it (2026-11-18): the arrows are split off and open the picker first, the
  // rest is its filter — in one chunk readline folded them into the line and Enter sent the filter as text.
  assert(pickerOpener("\x1b[Bother\r") === "\x1b[B" && pickerOpener("\x1b[B\x1b[Becho") === "\x1b[B\x1b[B" && pickerOpener("\x1bOBx") === "\x1bOB" && pickerOpener("\x1b[1;3Bx") === "\x1b[1;3B", "picker: a chunk STARTING with ↓ (a run, SS3, a modified ↓) yields the keys that open the picker");
  assert(pickerOpener("\x1b[Ax") === undefined && pickerOpener("\x1b[B\x1b[Ax") === undefined && pickerOpener("x\x1b[B") === undefined && pickerOpener("\x1b[Dx") === undefined, "picker: ↑, a run that nets nothing, ↓ mid-chunk, ← — none opens it");
  assert(eq(VIEWS, ["logs", "chat", "messages", "beads"]), "view: exactly four views, logs · chat · messages · beads (operator order, 2026-11-06)");
  assert(!Object.values(VIEW_LABEL).some((l) => l.includes("+")) && Object.keys(VIEW_LABEL).length === 4 && VIEW_LABEL.beads === "beads" && !Object.values(VIEW_LABEL).includes("tasks"), "view: the tasks view is labelled beads; no `logs + chat` label survives");
  assert(stepView("chat", -1) === "logs" && stepView("chat", 1) === "messages" && stepView("messages", 1) === "beads", "view: → walks logs → chat → messages → beads");
  assert(stepView("beads", -1) === "messages" && stepView("messages", -1) === "chat" && stepView("logs", 1) === "chat", "view: ← walks back the same way");
  assert(stepView("logs", -1) === "logs" && stepView("beads", 1) === "beads", "view: the ends CLAMP — a wrap would read as the key misfiring");
  const cycled: string[] = [];
  let v: import("../src/chat-views.ts").ChatView = "logs";
  for (let i = 0; i < 6; i++) { if (!cycled.includes(v)) cycled.push(v); v = stepView(v, 1); }
  assert(eq(cycled, ["logs", "chat", "messages", "beads"]), "view: stepping → from the left end visits the four views in order");
  assert(showsLogs("logs") && !showsLogs("chat") && !showsLogs("messages") && !showsLogs("beads"), "view: only logs follows the transcript");
  assert(showsChat("chat") && showsChat("messages") && !showsChat("logs") && !showsChat("beads"), "view: chat and messages print the conversation (beads is its own dashboard)");
  assert(showsPeers("messages") && !showsPeers("chat") && !showsPeers("logs") && !showsPeers("beads"), "view: only messages shows other-peer rows");
  assert(viewNeedsTarget("logs") && !viewNeedsTarget("chat") && !viewNeedsTarget("messages") && !viewNeedsTarget("beads"), "view: only logs needs a target — beads shows your own without one");

  for (const k of ["\x1b[D", "\x1bOD", "\x1b[1;3D", "\x1b[1;9D", "\x1bb"]) assert(navKey(k) === "left", `keys: ${JSON.stringify(k)} is ← (plain, Option as CSI, Cmd/super, Option as Meta)`);
  for (const k of ["\x1b[C", "\x1b[1;3C", "\x1b[1;9C", "\x1bf"]) assert(navKey(k) === "right", `keys: ${JSON.stringify(k)} is →`);
  assert(navKey("\x1b[1;3B") === "down" && navKey("\x1b[B") === "down", "keys: plain and Option+↓ both open the picker");
  assert(navKey("a") === undefined && navKey("\x1b[A") === undefined, "keys: letters and ↑ are not navigation");

  assert(hintFor({ view: "chat", picking: false, hasTarget: true, bang: false }) === "chat  │  ← logs   ↓ mention   messages →", "hint: the middle view offers both ways and names where you are");
  assert(!hintFor({ view: "logs", picking: false, hasTarget: true, bang: false }).includes("←"), "hint: at the left end there is no ←");
  assert(!hintFor({ view: "beads", picking: false, hasTarget: true, bang: false }).includes("→"), "hint: at the right end there is no →");
  assert(hintFor({ view: "chat", picking: false, hasTarget: false, bang: false }) === "chat  │  ↓ mention an agent   messages →", "hint: with no target, logs isn't offered — messages is");
  assert(hintFor({ view: "messages", picking: false, hasTarget: true, bang: false }) === "messages  │  ← chat   ↓ mention   beads →", "hint: messages sits between chat and beads");
  assert(hintFor({ view: "beads", picking: false, hasTarget: false, bang: false }) === "beads  │  ← messages   ↓ mention an agent   wheel scrolls · ctrl+o select text", "hint: beads goes back to messages, says the wheel scrolls and how to select text");
  assert(hintFor({ view: "beads", picking: false, hasTarget: true, bang: false, selectMode: true }).endsWith("ctrl+o mouse back (wheel scrolls)") && !hintFor({ view: "chat", picking: false, hasTarget: true, bang: false }).includes("ctrl+o") && !hintFor({ view: "messages", picking: false, hasTarget: true, bang: false }).includes("ctrl+o"), "hint: in select mode ctrl+o gives the wheel back; other views don't offer it");
  assert(hintFor({ view: "chat", picking: true, hasTarget: true, bang: false }).startsWith("↑↓ select"), "hint: the picker's own keys while it is open");
  {
    const base = { view: "chat" as const, picking: false, hasTarget: true, bang: false };
    const drafting = hintFor({ ...base, draft: { held: 2, pastes: 1 } });
    assert(drafting.startsWith("draft · 3 lines · 📋 1 pasted") && drafting.includes("enter sends") && drafting.includes("ctrl+u drops the draft"), "hint: mid-draft it counts the lines (held + the one being typed) and names the draft's keys");
    assert(hintFor({ ...base, draft: { held: 0, pastes: 1 } }).startsWith("📋 1 pasted") && hintFor({ ...base, draft: { held: 0, pastes: 1 } }).includes("/nopaste"), "hint: a staged paste is named on the hint row (it no longer prints a preview into the conversation)");
    assert(hintFor({ ...base, draft: { held: 0, pastes: 0 } }) === hintFor(base), "hint: no draft, the usual view hint");
  }

  // The hint row's right side: which mesh, and which machine runs the target.
  const { whereTag, hintWithTag } = await import("../src/chat-views.ts");
  const mini = { label: "ssh:mini", via: "teleport" as const, here: false };
  assert(whereTag({ space: "paw" }) === "mesh paw", "where: no target → the mesh alone");
  assert(whereTag({ space: "team2027", agent: { machine: mini } }) === "mesh team2027 · on ssh:mini", "where: the target's machine is named when something names it");
  assert(whereTag({ space: "paw", agent: {} }) === "mesh paw", "where: a target that runs nowhere → the mesh alone, no `not running` (the peer cell says offline)");
  assert(whereTag({ space: "team2027", agent: { machine: { label: "?", via: "unknown", here: false } } }) === "mesh team2027", "where: running with no evidence → nothing, never `on ?`");
  const hint = hintFor({ view: "chat", picking: false, hasTarget: true, bang: false });
  const tag = "mesh team2027 · on ssh:mini";
  const wide = hintWithTag(hint, tag, 120);
  assert(wide.left === hint && wide.tag === tag && displayWidthOf(wide.left) + wide.pad + displayWidthOf(tag) === 119, "where: at 120 cols the tag is right-aligned and the row never reaches the last column");
  const midRow = hintWithTag(hint, tag, 60);
  assert(midRow.tag === tag && midRow.left.endsWith("…") && displayWidthOf(midRow.left) + midRow.pad + displayWidthOf(tag) === 59, "where: narrower, the hint elides before the tag goes");
  const narrow = hintWithTag(hint, tag, 40);
  assert(narrow.tag === "" && displayWidthOf(narrow.left) <= 39, "where: too narrow for both → the hint keeps the row, nothing wraps");
  assert(hintWithTag(hint, "", 120).left === hint && hintWithTag(hint, "", 120).pad === 0, "where: no tag (picker / $ mode) → the plain hint");
  // Cells by priority: at 80 cols the problem cell survives and the mesh goes first; the peer next.
  const id = (x: string) => x;
  const cells = [
    { text: "✕ down 2m (connection refused)", paint: id },
    { text: "✕ 1 not sent · /retry", paint: id },
    { text: "kit ◌", paint: id },
    { text: "mesh test-ux-main · on mini", paint: id },
  ];
  assert(hintWithTag(hint, cells, 140).tag === cells.map((x) => x.text).join(" · "), "footer cells: wide enough → every cell");
  const at80 = hintWithTag(hint, cells, 80);
  assert(at80.tag === "✕ down 2m (connection refused) · ✕ 1 not sent · /retry · kit ◌" && at80.left.length >= 14, `footer cells: at 80 cols the mesh cell goes, the problem stays (got "${at80.tag}")`);
  const at60 = hintWithTag(hint, cells, 60);
  assert(at60.tag === "✕ down 2m (connection refused)", `footer cells: at 60 cols only the problem cell is left (got "${at60.tag}")`);
  assert(hintWithTag(hint, [{ text: "", paint: id }, { text: "mesh x", paint: id }], 100).tag === "mesh x", "footer cells: an empty cell (connected: no connection cell) is skipped");

  assert(JSON.stringify(pickerWindow(5, 2, 12)) === JSON.stringify({ start: 0, end: 5 }), "picker: a short list shows whole");
  assert(JSON.stringify(pickerWindow(118, 0, 12)) === JSON.stringify({ start: 0, end: 12 }), "picker: the top of a long list");
  const mid = pickerWindow(118, 60, 12);
  assert(mid.start <= 60 && 60 < mid.end && mid.end - mid.start === 12, "picker: the SELECTION stays inside the window (the bug: it scrolled off the top)");
  assert(JSON.stringify(pickerWindow(118, 117, 12)) === JSON.stringify({ start: 106, end: 118 }), "picker: the bottom clamps — no blank rows past the list");

  const reply = { kind: "reply", to: "you", text: "done" } as const;
  const wakeYou = { kind: "wake", from: "you", via: "dm" } as const;
  const tool = { kind: "tool", name: "Bash", display: "Bash", arg: "ls" } as const;
  assert([reply, wakeYou, tool].every((b) => logBlockVisible("logs", b)), "blocks: the logs view is the raw trace — everything prints");
  assert(!logBlockVisible("chat", tool) && !logBlockVisible("messages", tool) && !logBlockVisible("beads", tool), "blocks: chat, messages and beads print no transcript at all");
}

// ── history / painter / follower: the redraw model behind the views (2026-09-23) ────────────────
{
  const { LogFollower, History, Painter, entryVisible, CLEAR_ALL } = await import("../src/chat-views.ts");
  type B = import("../src/transcript.ts").Block;
  type E = import("../src/chat-views.ts").Entry;
  const render = (b: B) => (b.kind === "tool" ? `TOOL ${b.arg}` : b.kind === "reply" ? `REPLY→${b.to}` : b.kind === "wake" ? `WAKE←${b.from}` : b.kind);
  const tool = (arg: string): B => ({ kind: "tool", name: "Bash", display: "Bash", arg });

  // entryVisible — each view is a filter over one history
  const dmT: E = { kind: "chat", text: "hi", side: "peer", tight: false, from: "a" };
  const dmO: E = { kind: "chat", text: "yo", side: "peer", tight: false, from: "other" };
  const sys: E = { kind: "chat", text: "joined", side: "sys", tight: false };
  const echo: E = { kind: "echo", text: "you → a> hello" };
  const logA: E = { kind: "log", agent: "a", blocks: [tool("x")], backfill: false };
  const logB: E = { kind: "log", agent: "b", blocks: [tool("y")], backfill: false };
  const note: E = { kind: "chat", text: "(no logs for a)", side: "sys", tight: true, onlyLogs: true };
  const vis = (e: E, v: import("../src/chat-views.ts").ChatView, readable = true) => entryVisible(e, v, "a", readable);
  assert([dmT, dmO, sys, echo].every((e) => vis(e, "chat")) && !vis(logA, "chat"), "visible: chat = the conversation, no transcript");
  assert(![dmT, dmO, sys, echo, logA, { kind: "banner", text: "B" } as E].some((e) => vis(e, "beads")), "visible: beads paints from its own model — nothing from the history");
  assert([dmT, dmO, sys, echo].every((e) => vis(e, "messages")) && !vis(logA, "messages"), "visible: messages = everything chat shows…");
  const peerA: E = { kind: "peer", agent: "A", msg: { id: "p1", ts: 1, from: "a", to: "bob", text: "hi" } };
  const peerB: E = { kind: "peer", agent: "b", msg: { id: "p2", ts: 1, from: "b", to: "bob", text: "hi" } };
  const peerNote: E = { kind: "chat", text: "! not readable", side: "sys", tight: true, onlyMessages: true };
  assert(vis(peerA, "messages") && !vis(peerB, "messages"), "visible: …plus the CURRENT target's other-peer rows (case-insensitive), never another agent's");
  assert(!["logs", "chat", "beads"].some((v) => vis(peerA, v as never) || vis(peerNote, v as never)) && vis(peerNote, "messages"), "visible: other-peer rows and notes about them are the messages view's alone");
  assert(!entryVisible(peerA, "messages", undefined, true), "visible: no target, no other-peer rows");
  assert(vis(logA, "logs") && !vis(logB, "logs"), "visible: transcript blocks only for the CURRENT target");
  assert(!vis(echo, "logs"), "visible: logs hides your typed lines (the `wake from you` blocks stand for them)");
  const err: E = { kind: "chat", text: 'no peer named "nobody"', side: "sys", tight: false };
  const chan: E = { kind: "chat", text: "#general x: hi", side: "peer", tight: false };
  assert(vis(sys, "logs") && vis(err, "logs") && vis(chan, "logs"), "visible: logs KEEPS errors, receipts and channel posts — `@nobody hi` used to print nothing at all (critic, reproduced)");
  assert(vis(dmO, "logs"), "visible: logs keeps ANOTHER agent's DM — it's in no transcript of the target's, hiding it would hide mail");
  assert(!vis(dmT, "logs") && vis(dmT, "logs", false), "visible: the target's own DM shows in logs only if its transcript can't be read (else the ↩ you block is it)");
  assert(vis(note, "logs") && !vis(note, "chat"), "visible: a note about the logs stays out of the chat view");
  assert(entryVisible({ kind: "banner", text: "B\n\n" }, "logs", undefined, false) && entryVisible({ kind: "banner", text: "B\n\n" }, "chat", undefined, false), "visible: the banner shows in logs and chat");

  // Painter — the live path and a redraw must produce the SAME text
  const P = () => new Painter(render);
  const seq: E[] = [{ kind: "banner", text: "BANNER\n\n" }, echo, { kind: "chat", text: "⏳ waiting", side: "you", tight: false }, logA, dmT, { kind: "chat", text: "line1\nline2", side: "peer", tight: false }];
  const live = P();
  const liveText = seq.map((e) => live.paint(e, "chat")).join("");
  const again = P();
  assert(seq.map((e) => again.paint(e, "chat")).join("") === liveText, "painter: replaying the history reproduces the live screen exactly");
  assert(liveText.includes("\n  line2"), "painter: continuation lines keep their indent (moved from emit unchanged)");
  const none = P().paint({ kind: "log", agent: "a", blocks: [{ kind: "reply", to: "you", text: "x" }], backfill: false }, "chat");
  assert(none === "", "painter: a log batch the view filters to nothing prints NOTHING — not a stray blank line");
  const back = P().paint({ kind: "log", agent: "a", blocks: [tool("z")], backfill: true }, "logs");
  assert(back.includes("── a · earlier ──") && back.includes("TOOL z"), "painter: a backfill is labelled as earlier activity");
  const pr = P();
  pr.paint({ kind: "chat", text: "reply", side: "peer", tight: false }, "chat");
  assert(pr.paint({ kind: "chat", text: "joined", side: "sys", tight: false }, "chat") === "joined\n", "painter: after a trailing blank, a side change adds no second blank");

  // Message times (2026-11-16, "time in the gap row"): the blank row above a message carries its time
  {
    const { stampText, OVER_BLANK } = await import("../src/chat-stamp.ts");
    const { paintedRows } = await import("../src/chat-banner.ts");
    const at = (d: string) => new Date(d).getTime();
    const now = at("2026-11-16T13:30:00");
    assert(stampText(at("2026-11-15T09:41:00"), undefined, now).text === "sun 15 nov 09:41", "stamp: the first one names its day");
    assert(stampText(at("2026-11-15T09:44:00"), stampText(at("2026-11-15T09:41:00"), undefined, now).day, now).text === "09:44", "stamp: the same day again is just HH:MM");
    assert(stampText(at("2026-11-16T13:29:00"), "2026-11-15", now).text === "today 13:29", "stamp: a new day that is today says `today`");
    let bad = "";
    try { stampText(Number.NaN, undefined, now); } catch (x) { bad = (x as Error).message; }
    assert(bad.includes("finite"), "stamp: a message with no usable time fails loud, never a made-up stamp");

    const plain = (x: string) => x;
    const SP = () => new Painter(render, plain, "  ", () => false, undefined, { cols: () => 40, now: () => now });
    const strip = (x: string) => x.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
    const seqT: E[] = [
      { kind: "banner", text: "BANNER\n\n" },
      { kind: "chat", text: "devops: one", side: "peer", tight: false, ts: at("2026-11-15T09:41:00") },
      { kind: "chat", text: "devops: two", side: "peer", tight: false, ts: at("2026-11-15T09:44:00") },
      { kind: "chat", text: "◌ waiting", side: "sys", tight: true },
      { kind: "chat", text: "devops: three", side: "peer", tight: false, ts: at("2026-11-16T13:20:00") },
      { kind: "echo", text: "you → devops> 1748 is merged", ts: at("2026-11-16T13:29:00") },
      { kind: "echo", text: "you → devops> again", ts: at("2026-11-16T13:29:30") },
    ];
    const sp = SP();
    const parts = seqT.map((e) => sp.paint(e, "chat"));
    assert(parts[1]!.startsWith(OVER_BLANK) && strip(parts[1]!).startsWith("sun 15 nov 09:41\n"), "stamp: after the banner's blank, the time is drawn OVER that blank — no new row");
    assert(parts[1]!.includes("\u001b[25G"), "stamp: right-aligned by moving the cursor to its column (40 cols − 16 chars + 1), not by padding spaces");
    assert(parts[2]!.startsWith(OVER_BLANK) && strip(parts[2]!).startsWith("09:44\n"), "stamp: the next message, same day, takes the blank its predecessor left");
    assert(!parts[4]!.startsWith(OVER_BLANK) && strip(parts[4]!).startsWith("today 13:20\ndevops: three"), "stamp: after a tight line, the gap the message opens carries the time (a new day named)");
    assert(parts[5]!.startsWith(OVER_BLANK) && strip(parts[5]!).startsWith("13:29\nyou →"), "stamp: your typed line gets the blank above it");
    assert(parts[6] === "you → devops> again\n", "stamp: a typed line with no blank above gets none — readline already drew it, there is no row to use");
    const again2 = SP();
    assert(seqT.map((e) => again2.paint(e, "chat")).join("") === parts.join(""), "stamp: a redraw paints the same stamps as the live screen");
    assert(new Painter(render).paint(seqT[1]!, "chat") === "devops: one\n\n", "stamp: off (not a tty) → no stamp row at all");
    assert(paintedRows(parts[2]!, 40) === 2 && paintedRows("x\n\n", 40) === 2, "stamp: a row drawn over the blank above adds no row (the in-place loader swap erases exactly what was painted)");
    const st = SP();
    st.paint(seqT[1]!, "chat");
    const saved = st.state();
    st.paint(seqT[2]!, "chat");
    st.restore(saved);
    assert(strip(st.paint(seqT[2]!, "chat")).startsWith("09:44\n"), "stamp: restoring a saved state restores the day too (a repaint doesn't re-name the day)");

    // The draft is INPUT (2026-11-17): Enter turns it into ONE echo entry — the whole message, laid out
    // as the draft was — painted like any entry: one time over the blank its predecessor left, the rows
    // verbatim (no painter indent), the receipt tight under its last row; a redraw paints the same.
    const { draftRows, RAIL, saidRows } = await import("../src/compose-view.ts");
    const sent = draftRows("you → echoer> ", ["first line", "second line", "third and done"], [], { width: 40 }).join("\n");
    const round: E[] = [
      { kind: "banner", text: "BANNER\n\n" },
      { kind: "chat", text: "echoer: A: one\ntwo", side: "peer", tight: false, from: "echoer", ts: at("2026-11-16T13:20:00") },
      { kind: "echo", text: sent, ts: at("2026-11-16T13:21:00") },
      { kind: "chat", text: "◌ waiting for echoer…", side: "you", tight: true },
    ];
    const rp = SP();
    const painted = round.map((e) => rp.paint(e, "chat"));
    const echoPaint = painted[2]!;
    assert(echoPaint.startsWith(OVER_BLANK) && (echoPaint.match(/\u001b\[\d+G/g) ?? []).length === 1, "draft: the sent message gets ONE stamp, drawn over the blank the reply left");
    assert(strip(echoPaint) === `13:21\n${sent}\n`, "draft: its rows are painted verbatim, contiguous — head row, rail rows, last line");
    assert(painted[3] === "◌ waiting for echoer…\n", "draft: the receipt sits right under the message's last row (no gap, no stamp)");
    assert(paintedRows(echoPaint, 40) === 3, "draft: the stamp adds no row — the message's rows are all it takes");
    const replay = SP();
    assert(round.map((e) => replay.paint(e, "chat")).join("") === painted.join(""), "draft: a redraw paints the sent draft exactly as it was painted live");

    // What Enter records is the draft AS TYPED, laid out when painted — at the width then (2026-11-18:
    // stored laid out at the width it was sent at, a redraw after a resize wrapped its rows off the rail).
    let width = 60;
    const lay = (d: import("../src/chat-views.ts").SentDraft) => draftRows(d.head, d.lines, d.pastes, { width }).join("\n");
    const WP = () => new Painter(render, plain, "  ", () => false, undefined, { cols: () => width, now: () => now }, lay);
    const long = `two ${"word ".repeat(16)}end`;
    const sentE: E = { kind: "sent", draft: { head: "you → echoer> ", lines: ["one", long], pastes: [] }, ts: at("2026-11-16T13:21:00") };
    const wide = strip(WP().paint(sentE, "chat"));
    width = 30;
    const narrow = strip(WP().paint(sentE, "chat"));
    assert(wide === `you → echoer> one\n${draftRows("", ["x", long], [], { width: 60 }).slice(1).join("\n")}\n` && narrow.split("\n").slice(1, -1).every((r) => r.startsWith(RAIL)) && narrow.split("\n").length > wide.split("\n").length, "draft: a sent draft is laid out at the width it is painted at — narrower, its rows stay on the rail");
    assert(vis(sentE, "chat") && vis(sentE, "messages") && !vis(sentE, "logs"), "visible: a sent draft shows where your typed lines do");
    let unlaid = "";
    try { new Painter(render).paint(sentE, "chat"); } catch (x) { unlaid = (x as Error).message; }
    assert(unlaid.includes("needs a layout"), "draft: a painter with no layout for a sent draft fails loud, never paints it some other way");

    // A message you sent, READ BACK — the earlier block, another session's echo — is stored parsed and laid
    // out at paint time too (2026-11-18: stored laid out, after a resize its rows wrapped off the rail).
    const layOut = (o: import("../src/chat-views.ts").Outbound) => saidRows(o.header, o, { width: width - 2, rail: "│ " }).join("\n");
    const OP = () => new Painter(render, plain, "  ", () => false, undefined, undefined, lay, layOut);
    const outE: E = { kind: "outbound", header: "you (elsewhere) → echoer:", body: `one\n${long}`, blocks: [] };
    width = 60;
    const outWide = OP().paint(outE, "chat");
    width = 30;
    const outNarrow = OP().paint(outE, "chat");
    const railed = (t: string) => t.split("\n").filter(Boolean).slice(1);
    assert(outWide.startsWith("you (elsewhere) → echoer:\n  │ one\n") && railed(outNarrow).every((r) => r.startsWith("  │ ") && r.length <= 30) && railed(outNarrow).length > railed(outWide).length, "outbound: a message read back is laid out at the width it is painted at, every row on the rail");
    const histE: E = { kind: "outbound", header: "you → echoer:", body: "hi", blocks: [], historical: true, ts: 1 };
    assert(vis(outE, "chat") && vis(outE, "logs") && vis(outE, "messages") && vis(histE, "chat") && !vis(histE, "logs") && !vis(outE, "beads"), "visible: another session's send shows where a chat line of yours does; the earlier block's only in the conversation views");
    let noOut = "";
    try { new Painter(render).paint(outE, "chat"); } catch (x) { noOut = (x as Error).message; }
    assert(noOut.includes("needs a layout"), "outbound: a painter with no layout for it fails loud");
  }

  // History — conversation kept forever, only trace (log) entries bounded
  const h = new History(2);
  h.push({ kind: "banner", text: "B" });
  for (let i = 0; i < 5; i++) {
    h.push({ kind: "chat", text: `m${i}`, side: "peer", tight: true });
    h.push({ kind: "log", agent: "a", blocks: [], backfill: false, note: `l${i}` });
  }
  const kinds = h.entries.map((e) => e.kind);
  const notes = h.entries.filter((e) => e.kind === "log").map((e) => (e as { note?: string }).note);
  assert(kinds.filter((k) => k === "chat").length === 5 && kinds[0] === "banner", "history: every message and the banner kept");
  assert(notes.join() === "l3,l4", "history: only the newest trace entries kept, oldest trace dropped");

  // LogFollower — hands over RAW blocks as log entries
  const mkSrc = (history: B[]) => {
    const queue: B[][] = [];
    return { src: { blocks: (n: number) => history.slice(-n), pull: () => queue.shift() ?? [] }, queue };
  };
  const got: Array<{ agent: string; blocks: B[]; backfill: boolean }> = [];
  const errs: string[] = [];
  const a = mkSrc(Array.from({ length: 30 }, (_, i) => tool(`old${i}`)));
  const b = mkSrc([tool("b-history")]);
  const f = new LogFollower((n) => { if (n === "a") return a.src; if (n === "b") return b.src; throw new Error(`paw: ${n} isn't registered to a folder`); }, (e) => got.push(e), (n, m) => errs.push(`${n}: ${m}`), 5);
  assert(f.pump("a") === true && got.length === 1 && got[0].backfill && got[0].blocks.length === 5 && got[0].blocks[4].kind === "tool", "follow: a new target re-points (returns true) and backfills its last N blocks");
  a.queue.push([tool("n1"), tool("n2")]);
  assert(f.pump("a") === false && got.length === 2 && !got[1].backfill && got[1].blocks.length === 2, "follow: new blocks arrive as ONE entry, not re-pointed");
  f.pump("a");
  assert(got.length === 2, "follow: nothing new → no entry");
  assert(f.pump("b") === true && got[2].agent === "b" && got[2].backfill, "follow: a target change is caught lazily and reported (the caller redraws)");
  f.pump("ghost"); f.pump("ghost"); f.pump("ghost");
  assert(errs.length === 1 && errs[0] === "ghost: ghost isn't registered to a folder", "follow: an unreadable target is reported ONCE, without the `paw:` prefix");
  assert(!f.readable("ghost") && f.readable("a") && !f.readable(undefined), "follow: readable() says whether the target's trace exists — the logs view's fallback for its DMs");
  f.pump(undefined);
  assert(f.readable("ghost"), "follow: dropping the target forgets the failure, so it is retried later");

  assert(CLEAR_ALL === "\x1b[H\x1b[2J\x1b[3J", "redraw: clears the screen, THEN the scrollback (2J can push into scrollback)");

  // Critic findings, each pinned
  const g = mkSrc([tool("g0")]);
  const h2 = mkSrc([tool("h0")]);
  const got2: Array<{ agent: string; blocks: B[]; backfill: boolean }> = [];
  const f2 = new LogFollower((n) => (n === "g" ? g.src : h2.src), (e) => got2.push(e), () => {}, 5);
  f2.pump("g"); f2.pump("h");
  g.queue.push([tool("g-while-away")]);
  f2.pump("g");
  assert(got2.filter((e) => e.agent === "g" && e.backfill && !(e as { note?: string }).note).length === 1, "follow: A → B → A backfills A ONCE (it printed every line twice)");
  const last = got2[got2.length - 1] as { agent: string; blocks: B[]; backfill: boolean; note?: string };
  assert(last.agent === "g" && last.note === "while you were away" && (last.blocks[0] as { arg: string }).arg === "g-while-away", "follow: …and returning to A pulls only what it wrote while you were away, labelled");

  // A long absence is capped and says so, rather than a wall of old trace
  const k = mkSrc([tool("k0")]);
  const got3: Array<{ blocks: B[]; note?: string }> = [];
  const f3 = new LogFollower((n) => (n === "k" ? k.src : h2.src), (e) => got3.push(e), () => {}, 5);
  f3.pump("k"); f3.pump("h");
  k.queue.push(Array.from({ length: 300 }, (_, i) => tool(`k${i}`)));
  f3.pump("k");
  const away = got3[got3.length - 1];
  assert(away.blocks.length === 5 && (away.blocks[4] as { arg: string }).arg === "k299" && away.note === "while you were away · 295 older skipped (paw log for all)", "follow: 300 blocks missed → the last 5, and a label saying 295 were skipped");

  // An unreadable agent's note shows once per session, even across A → B → A
  const errs3: string[] = [];
  const f4 = new LogFollower((n) => { if (n === "bad") throw new Error("paw: nope"); return h2.src; }, () => {}, (n) => errs3.push(n), 5);
  f4.pump("bad"); f4.pump("h"); f4.pump("bad"); f4.pump("h"); f4.pump("bad");
  assert(errs3.length === 1, "follow: the '(no logs for x)' note is shown ONCE per session, not on every return");

  // "Not written YET" is retried, not a verdict for the session — the logs view of every freshly born
  // agent (seen live on the sandboxed fly/vercel, whose VM boot is slow) stayed empty for the whole chat.
  const late = mkSrc([tool("first-turn")]);
  let born = false;
  const errs5: string[] = [];
  const got5: Array<{ agent: string; blocks: B[]; backfill: boolean }> = [];
  const f5 = new LogFollower(
    (n) => {
      if (!born) throw Object.assign(new Error(`paw: "${n}" is pinned to session x but it has no transcript yet`), { retryable: true });
      return late.src;
    },
    (e) => got5.push(e),
    (n, m) => errs5.push(`${n}: ${m}`),
    5,
  );
  assert(f5.pump("fresh") === true && !f5.readable("fresh") && errs5.length === 1 && /once written/.test(errs5[0]), "follow: a not-yet transcript notes it once, says it keeps following, and reads as unreadable");
  assert(f5.pump("fresh") === false && f5.pump("fresh") === false && errs5.length === 1, "follow: …retries on each pump without a redraw or a second note");
  born = true;
  assert(f5.pump("fresh") === true && f5.readable("fresh") && got5.length === 1 && got5[0].backfill && (got5[0].blocks[0] as { arg: string }).arg === "first-turn", "follow: …and once the first turn lands it backfills it (redraw) and reads as readable");
  late.queue.push([tool("second")]);
  assert(f5.pump("fresh") === false && got5.length === 2 && !got5[1].backfill, "follow: …then follows it like any other");
}

// End to end through openAgentLog: a SANDBOXED agent (its transcripts under
// $PAW_HOME/spaces/<s>/sandbox/<n>/claude/projects, never ~/.claude) opened before its first turn.
{
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const { LogFollower } = await import("../src/chat-views.ts");
  const { openAgentLog, TranscriptNotYet } = await import("../src/log.ts");
  const home = process.env.PAW_HOME as string;
  const pin = "0f696552-ee85-41d6-b9af-2e3168190b71";
  const folder = join(home, "work", "boxed");
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(home, "spaces", "chattest", "personas"), { recursive: true });
  writeFileSync(join(home, "spaces", "chattest", "personas", "boxed.md"), `---\nname: boxed\npawCwd: ${folder}\nresume: ${pin}\nsandbox: container\n---\n`);
  let threw: unknown;
  try {
    openAgentLog("chattest", "boxed", folder);
  } catch (e) {
    threw = e;
  }
  assert(threw instanceof TranscriptNotYet && (threw as { retryable?: boolean }).retryable === true, "sandboxed log: opened before its first turn → TranscriptNotYet (retryable), not a hard failure");
  const notes: string[] = [];
  const seen: string[] = [];
  const fol = new LogFollower((n) => openAgentLog("chattest", n, folder), (e) => seen.push(...e.blocks.map((b) => JSON.stringify(b))), (n, m) => notes.push(m), 40);
  fol.pump("boxed");
  fol.pump("boxed");
  const proj = join(home, "spaces", "chattest", "sandbox", "boxed", "claude", "projects", folder.replace(/[^A-Za-z0-9_]/g, "-"));
  mkdirSync(proj, { recursive: true });
  const line = (t: string) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: t }] } }) + "\n";
  writeFileSync(join(proj, `${pin}.jsonl`), line("hello from the vm"));
  fol.pump("boxed");
  assert(notes.length === 1 && seen.some((b) => b.includes("hello from the vm")), "sandboxed log: chat's follower picks the transcript up from the sandbox claude root once it is written");
  writeFileSync(join(proj, `${pin}.jsonl`), line("hello from the vm") + line("second turn"));
  fol.pump("boxed");
  assert(seen.some((b) => b.includes("second turn")), "sandboxed log: …and keeps following it");
}
{
  const { logBlockFor, displayWidth } = await import("../src/chat-views.ts");
  const drain = "2 messages:\n[DM from you] do this\n[DM from evals] heads up:\nline two of evals";
  const inc = (t: string) => ({ kind: "incoming", text: t }) as const;
  assert((logBlockFor("logs", inc(drain)) as { text: string }).text === drain, "drain: the logs view shows the drain as-is");
  // Log spacing = paw log's: blank before each turn, a ⎿ result stays glued to its call (screenshot, 2026-09-23)
  {
    const { Painter: P2 } = await import("../src/chat-views.ts");
    const { attachesAbove } = await import("../src/log.ts");
    const r = (b: import("../src/transcript.ts").Block) => (b.kind === "tool" ? `● Bash(${b.arg})` : b.kind === "result" ? `  ⎿  ${b.lines[0]}` : "?");
    const t = (arg: string) => ({ kind: "tool", name: "Bash", display: "Bash", arg }) as const;
    const res = (x: string): import("../src/transcript.ts").Block => ({ kind: "result", lines: [x], isError: false });
    const pp = new P2(r, (x) => x, "  ", attachesAbove);
    const a = pp.paint({ kind: "log", agent: "a", blocks: [t("one"), res("ok"), t("two"), res("ok2")], backfill: false }, "logs");
    assert(a === "● Bash(one)\n  ⎿  ok\n\n● Bash(two)\n  ⎿  ok2\n", "spacing: a blank line between turns, none between a call and its ⎿ result");
    const b = pp.paint({ kind: "log", agent: "a", blocks: [t("three")], backfill: false }, "logs");
    assert(b === "\n● Bash(three)\n", "spacing: the next 1s batch still opens with its blank — the poll splits the trace, not the rhythm");
    const c2 = pp.paint({ kind: "log", agent: "a", blocks: [res("late")], backfill: false }, "logs");
    assert(c2 === "  ⎿  late\n", "spacing: a result that lands in the NEXT batch stays glued to its call");
  }
  {
    const { renderBlock } = await import("../src/log.ts");
    const plain = (x: string) => x.replace(/\x1b\[[0-9;]*m/g, "");
    const one = plain(renderBlock({ kind: "reply", to: "you", text: "done", full: "done" }));
    assert(one === "↩ you done", "dm render: a one-liner stays on the header line, NO ● bullet");
    const body = "short answer: no. " + "y".repeat(300) + "\n\n- **point** one\n- point two";
    const many = plain(renderBlock({ kind: "reply", to: "you", text: "short answer: no. yyy…", full: body }));
    assert(!many.startsWith("●") && many.startsWith("↩ you\n") && many.includes("y".repeat(300)) && !many.includes("…"), "dm render: a long DM prints in FULL under its header, like paw chat — no bullet, no cut-off");
    assert(many.includes("point one") && !many.includes("**"), "dm render: …as markdown (bullets, bold rendered)");
    assert(plain(renderBlock({ kind: "reply", to: "you", text: "gist only" })) === "↩ you gist only", "dm render: an older block with no `full` falls back to the gist");
  }
  const { fitWidth } = await import("../src/chat-views.ts");
  assert(fitWidth("日本語テキスト", 7) === "日本語…" && fitWidth("short", 20) === "short", "width: the hint is cut by display columns, not code units");
  assert(displayWidth("abc") === 3 && displayWidth("日本語") === 6 && displayWidth("🐾") === 2 && displayWidth("\x1b") === 0, "width: CJK and emoji take two columns (the hint sat on wrapped CJK input)");

}

// ── plain `paw chat` connects, never creates (operator, 2026-09-24) ─────────────────────────────────
{
  const { noAgentMessage } = await import("../src/chat.ts");
  const m = noAgentMessage("/Users/x/.paw/web/getslash.co", "@getslash.co", ["getslash-co", "evals", "queue"]);
  assert(m.includes("paw chat --fresh @getslash.co") && m.includes("did you mean @getslash-co"), "no agent: points at --fresh AND at the registered name it looks like");
  assert(noAgentMessage("/tmp/new", ".", ["evals"]).includes("`paw status` lists your agents"), "no agent: nothing close → points at paw status, no invented suggestion");
  assert(!noAgentMessage("/tmp/q", "q", ["queue", "queue-ea"]).includes("did you mean"), "no agent: a 1-2 char token suggests nothing (it would match everything)");
  const { isExplicitRepoHandle } = await import("../src/chat.ts");
  for (const t of ["github:sageox/ox", "gh:sageox/ox", "https://github.com/sageox/ox", "https://www.github.com/o/r/pull/3"])
    assert(isExplicitRepoHandle(t), `clone-and-chat: ${t} is an explicit repo handle (chat births its agent)`);
  for (const t of ["@getslash.co", "getslash.co", "web:github.com/o/r", "https://example.com/o/r", "./ox", "ox", "repo@branch"])
    assert(!isExplicitRepoHandle(t), `clone-and-chat: ${t} still needs an existing agent (or --fresh)`);
}

// AwaitTracker: one pending entry per sent message (the 2026-10-06 "message 2 looked lost" bug).
{
  const { AwaitTracker } = await import("../src/chat-awaiting.ts");

  // The reported sequence: msg1 to an idle agent, it starts working, msg2 sent mid-turn.
  const t = new AwaitTracker();
  assert(!t.sent("kit", "m1", 1000, "idle").queued, "send to an idle agent is not queued");
  assert(eq(t.presence("kit", "working").map((p) => p.id), ["m1"]), "idle→working picks up the message sent before it");
  assert(eq(t.presence("Kit", "working"), []), "an activity update inside the same turn picks nothing (case-insensitive name)");
  assert(t.sent("kit", "m2", 5000, "working").queued, "send to a working agent is queued");
  assert(t.pendingFor("kit").length === 2, "both messages pending — the second did not overwrite the first");
  assert(eq(t.presence("kit", "working"), []), "the CURRENT turn's next update does not claim the queued message");
  const r1 = t.reply("kit", undefined);
  assert(r1.answered?.id === "m1" && r1.answered.at === 1000, "a reply with no replyTo answers the OLDEST, timed from its own send");
  assert(r1.remaining === 1, "one message still pending after the first reply");
  assert(eq(t.presence("kit", "idle"), []), "going idle picks nothing");
  assert(eq(t.presence("kit", "working").map((p) => p.id), ["m2"]), "the next turn picks up the queued message");
  const r2 = t.reply("kit", undefined);
  assert(r2.answered?.id === "m2" && r2.answered.at === 5000 && r2.remaining === 0, "second reply answers m2, timed from m2's send");
  assert(t.reply("kit", undefined).answered === undefined, "an unsolicited DM answers nothing");
}
// The 2026-10-28 "(7472s)" reply: several lines over hours, one turn drains them, one reply answers all.
{
  const { AwaitTracker } = await import("../src/chat-awaiting.ts");
  const t = new AwaitTracker();
  t.sent("relay", "h1", 1_000, "working");
  t.sent("relay", "h2", 3_000_000, "working");
  t.sent("relay", "hey", 7_400_000, "idle");
  assert(eq(t.presence("relay", "working").map((p) => p.id), ["h1", "h2", "hey"]), "the turn picks up every line sent before it");
  t.sent("relay", "later", 7_401_000, "working");
  const r = t.reply("relay", undefined);
  assert(r.answered?.id === "hey" && r.answered.at === 7_400_000, "one reply answers the whole picked batch, timed from the NEWEST line");
  assert(r.remaining === 1 && t.pendingFor("relay")[0]?.id === "later", "a line queued after the turn began stays pending");
  const u = new AwaitTracker();
  u.sent("x", "a", 1, undefined);
  u.sent("x", "b", 2, undefined);
  const ru = u.reply("x", undefined);
  assert(ru.answered?.id === "b" && ru.remaining === 0, "no turn seen → a reply covers every pending line, timed from the newest");
}
{
  const { AwaitTracker } = await import("../src/chat-awaiting.ts");
  const t = new AwaitTracker();
  t.sent("a", "x1", 1, "idle");
  t.sent("a", "x2", 2, "idle");
  t.sent("b", "y1", 3, "idle");
  const r = t.reply("a", "x2");
  assert(r.answered?.id === "x2" && r.remaining === 1, "replyTo naming one of ours answers THAT message, not the oldest");
  assert(t.reply("a", "not-ours").answered?.id === "x1", "an unknown replyTo falls back to the oldest");
  assert(eq(t.presence("b", "working").map((p) => p.id), ["y1"]), "pending is per agent — a's replies never touch b's");
  t.sent("c", "z1", 1, "working");
  t.sent("c", "z2", 2, "working");
  assert(eq(t.presence("c", "waiting"), []) && eq(t.presence("c", "working").map((p) => p.id), ["z1", "z2"]), "a new turn picks up every queued message, oldest first");
  t.sent("d", "w1", 1, "idle");
  t.presence("d", "offline");
  assert(eq(t.presence("d", "working").map((p) => p.id), ["w1"]), "offline→working (a restart) also starts a turn");
}

// ── the beads view model (src/chat-tasks.ts, 2026-10-07; fullscreen 2026-11-06) ─────────────────────────────────────────
{
  const { agentBeads, beadTree, agentInfo, renderTasksView, renderTasksPanel, hitAt, SELECT_MODE_HINT, wrapAnsi, age, CLOSED_MAX } = await import("../src/chat-tasks.ts");
  const { displayWidth } = await import("../src/width.ts");
  type T = import("../src/tasks.ts").Task;
  const now = Date.parse("2026-10-07T12:00:00Z");
  const iso = (hAgo: number) => new Date(now - hAgo * 3_600_000).toISOString();
  const bead = (id: string, status: string, extra: Partial<T> = {}): T => ({ id, title: `title ${id}`, status, assignee: "kit", updatedAt: iso(1), ...extra });
  const tasks: T[] = [
    bead("o1", "open", { priority: 2, updatedAt: iso(3) }),
    bead("b1", "blocked", { updatedAt: iso(9) }),
    bead("ip1", "in_progress", { priority: 3, updatedAt: iso(48) }),
    bead("o0", "open", { priority: 1, updatedAt: iso(0.5) }),
    bead("ip0", "in_progress", { priority: 1, updatedAt: iso(5) }),
    bead("x1", "open", { assignee: "someone-else" }),
    bead("c1", "closed", { closedAt: iso(2) }),
    bead("c2", "closed", { closedAt: iso(30) }),
    bead("c3", "closed", { closedAt: iso(1) }),
    bead("c4", "closed", { closedAt: iso(3) }),
    bead("c5", "closed", { closedAt: iso(5) }),
  ];
  const order = agentBeads(tasks, "kit", now).map((t) => t.id);
  assert(eq(order.slice(0, 5), ["o0", "o1", "ip0", "b1", "ip1"]), `beads: most recently touched first, whatever the status or priority (got ${order.join(",")})`);
  assert(!order.includes("x1"), "beads: only the agent's own (assignee) beads");
  assert(eq(order.slice(5), ["c3", "c1", "c4"]) && CLOSED_MAX === 3, "beads: closed within 24h only, newest first, at most 3");
  assert(!order.includes("c2"), "beads: a bead closed 30h ago is gone");

  assert(age(now - 90_000, now) === "1m" && age(now - 5_000, now) === "now" && age(NaN, now) === "—", "age: compact, minute resolution (a seconds counter would repaint every refresh), — (not 0) when unknown");

  const red = "\x1b[31m" + "x".repeat(25) + "\x1b[39m";
  const w = wrapAnsi(red, 10);
  assert(w.length === 3 && w.every((l) => displayWidth(l) <= 10) && w[1].startsWith("\x1b[31m") && w[0].endsWith("\x1b[0m"), "wrap: by columns, styles reset at the break and reopened");

  const model = { agent: "kit", operator: "op", beads: agentBeads(tasks, "kit", now) };
  for (const height of [4, 8, 12, 20, 60]) {
    const rows = renderTasksView(model, { width: 60, height, now });
    assert(rows.length === height && rows.every((r) => displayWidth(r) <= 60), `render: fills exactly ${height} rows × 60 cols (${rows.length} rows)`);
  }
  const tall = renderTasksView(model, { width: 60, height: 60, now });
  assert(tall.filter((r) => /^[◐⊘○◌✓]/.test(r)).length === 8 && !tall.some((r) => /you →|last message|no messages between/.test(r)), "render: FULLSCREEN — every bead, and no conversation pane under them");
  assert(tall[0].startsWith("beads · kit"), "render: the title says beads");
  const short = renderTasksView(model, { width: 60, height: 6, now });
  assert(short.some((r) => r.includes("… +") && r.includes("wheel/PgDn")) && short.filter((r) => /^[◐⊘○◌✓]/.test(r)).length === 4, `render: when short the beads take every row but the title and scroll (… +N more · wheel/PgDn) (${short.join(" | ")})`);
  const glued = renderTasksView({ ...model, notice: "✓ kit picked it up — working…", status: "● working" }, { width: 60, height: 30, now });
  assert(glued.length === 30, "render: fills the height, so the bottom sits by the prompt");
  assert(glued[0].includes("● working") && /^[◐⊘○◌✓]/.test(glued[1]), "render: the title carries the live status, beads hug the top");
  assert(glued[29].includes("picked it up"), "render: the receipt is the last row, by the prompt");
  assert(glued.slice(9, 29).every((r) => r === ""), "render: blank filler between the beads and the receipt — nothing else");
  const linked = [
    bead("p1", "in_progress", { externalRef: "https://github.com/a/b/pull/7/files" }),
    bead("p2", "open", { description: "see https://github.com/a/b/pull/9 and https://github.com/a/b/issues/3" }),
    bead("p3", "open"),
  ];
  const withPr = renderTasksView({ agent: "kit", operator: "op", beads: linked }, { width: 60, height: 20, now });
  assert(withPr[1].includes("p1") && withPr[2].includes("↳ https://github.com/a/b/pull/7") && !withPr[2].includes("/files"), "render: a linked PR (external_ref) shows as a ↳ row under its bead, normalised");
  assert(withPr[3].includes("p2") && withPr[4].includes("pull/9") && withPr[5].includes("p3") && !withPr.some((r) => r.includes("issues/3")), "render: PR URLs in the description count; issue links don't");
  const tight = renderTasksView({ agent: "kit", operator: "op", beads: linked }, { width: 60, height: 5, now });
  assert(!tight.some((r) => r.includes("p2") && !tight.some((x) => x.includes("pull/9"))) && tight.some((r) => r.includes("… +")), "render: clipping keeps whole beads — never a bead without its PR row");
  // the tree: parent above its children, siblings newest first by their branch's latest change — nothing folded
  const epic = [
    ...Array.from({ length: 12 }, (_, i) => bead(`e.${i + 1}`, "open", { parent: "e", updatedAt: iso(30 - i) })),
    bead("e", "open", { updatedAt: iso(60) }),
    bead("e.7.1", "in_progress", { parent: "e.7", updatedAt: iso(2) }),
    bead("s", "open", { updatedAt: iso(50) }),
    bead("s.2", "open", { parent: "s", updatedAt: iso(35) }),
    bead("s.10", "open", { parent: "s", updatedAt: iso(36) }),
  ];
  const tree = beadTree(agentBeads(epic, "kit", now));
  const label = (r: (typeof tree)[number]) => `${r.t.id}@${r.depth}`;
  const want = ["e@0", "e.7@1", "e.7.1@2", ...[12, 11, 10, 9, 8, 6, 5, 4, 3, 2, 1].map((i) => `e.${i}@1`), "s@0", "s.2@1", "s.10@1"];
  assert(eq(tree.map(label), want), `tree: newest first by each branch's latest change — the older epic e rises above s on its fresh grandchild, e.7 above its newer siblings for the same reason (${tree.map(label).join(" ")})`);
  const tie = beadTree([bead("t.10", "open", { parent: "t" }), bead("t", "open"), bead("t.2", "open", { parent: "t" })]);
  assert(eq(tie.map(label), ["t@0", "t.2@1", "t.10@1"]), `tree: equal times fall back to natural id order (${tie.map(label).join(" ")})`);
  const treeRows = renderTasksView({ agent: "kit", operator: "op", beads: agentBeads(epic, "kit", now) }, { width: 60, height: 20, now });
  assert(treeRows.some((r) => r.startsWith("  ▾ ○ .7  ")) && treeRows.some((r) => r.startsWith("  ○ .12  ")) && !treeRows.some((r) => r.includes("more open")), "tree: a child shows its id suffix, indented; no fold rows; a parent leads with ▾");
  // folds (click mode, 2026-10-10): a folded parent hides EVERY descendant and says how many
  const eb = agentBeads(epic, "kit", now);
  const ftree = beadTree(eb, new Set(["e"]));
  assert(eq(ftree.map(label), ["e@0", "s@0", "s.2@1", "s.10@1"]) && ftree[0].folded === true && ftree[0].hidden === 13, `fold: e hides its 12 children + the grandchild (${ftree.map(label).join(" ")}, hidden ${ftree[0].hidden})`);
  const inner = beadTree(eb, new Set(["e.7"]));
  assert(inner.find((r) => r.t.id === "e.7")?.hidden === 1 && !inner.some((r) => r.t.id === "e.7.1") && inner.length === tree.length - 1, "fold: a nested parent folds only its own branch");
  const fp = renderTasksPanel({ agent: "kit", operator: "op", beads: eb }, { width: 60, height: 20, now, folded: new Set(["e"]) });
  assert(fp.rows[1].startsWith("▸ ○ e (+13)  ") && fp.rows[2].startsWith("▾ ○ s  ") && fp.rows[3].startsWith("  ○ .2  "), `fold: ▸ e (+13), ▾ on an open parent (${fp.rows.slice(1, 4).join(" | ")})`);
  assert(fp.rows.every((r) => displayWidth(r) <= 60) && fp.hits.length === fp.rows.length, "fold: rows fit; one hit slot per row");
  // the hit map: a parent's icon (twisty + glyph) only
  assert(fp.hits[1]?.id === "e" && fp.hits[2]?.id === "s" && fp.hits[3] === undefined && fp.hits[0] === undefined, "hits: parent rows carry their id, leaves and the title don't");
  assert(hitAt(fp.hits, 1, 0) === "e" && hitAt(fp.hits, 1, 2) === "e" && hitAt(fp.hits, 1, 3) === undefined && hitAt(fp.hits, 1, 10) === undefined && hitAt(fp.hits, 3, 2) === undefined && hitAt(fp.hits, 99, 0) === undefined, "hits: only the ▸/▾ and status-glyph cells resolve; the title, a leaf and off-panel don't");
  const open7 = renderTasksPanel({ agent: "kit", operator: "op", beads: eb }, { width: 60, height: 20, now });
  const r7 = open7.rows.findIndex((r) => r.startsWith("  ▾ ○ .7"));
  assert(r7 > 0 && hitAt(open7.hits, r7, 2) === "e.7" && hitAt(open7.hits, r7, 0) === undefined, "hits: a nested parent's icon sits after its indent");
  const cm = renderTasksView({ agent: "kit", operator: "op", beads: eb, selectMode: true }, { width: 200, height: 20, now });
  assert(cm[1] === SELECT_MODE_HINT && SELECT_MODE_HINT.includes("ctrl+o gives it back") && SELECT_MODE_HINT.includes("wheel doesn't scroll"), "select mode: the view says so, and how to get the wheel back");
  // scroll with folds: 10 parents × 4 children; every other folded. The pager counts PAINTED rows only.
  const fam = Array.from({ length: 10 }, (_, i) => [bead(`f${i}`, "open", { updatedAt: iso(i) }), ...Array.from({ length: 4 }, (_, k) => bead(`f${i}.${k + 1}`, "open", { parent: `f${i}` }))]).flat();
  const shut = new Set(["f0", "f2", "f4", "f6", "f8"]);
  const famBeads = agentBeads(fam, "kit", now);
  const total = beadTree(famBeads, shut).length;
  assert(total === 5 + 5 * 5, `fold scroll: 5 folded + 5 open families = 30 rows (${total})`);
  const seen = new Set<string>();
  let scroll = 0;
  let pages = 0;
  for (;;) {
    let used = -1;
    const rows = renderTasksView({ agent: "kit", operator: "op", beads: famBeads }, { width: 60, height: 12, now, scroll, folded: shut, onScroll: (x) => (used = x) });
    const shown = rows.filter((r) => /^\s*[▾▸]? ?○ (f\d|\.\d)/.test(r));
    const more = rows.find((r) => r.includes("more · wheel/PgDn"));
    const above = rows.find((r) => r.includes("above · wheel/PgUp"));
    if (above) assert(above.includes(`↑ ${used} above`), `fold scroll: "N above" is the rows above (${above.trim()} at ${used})`);
    if (more) assert(more.includes(`+${total - used - shown.length} more`), `fold scroll: "+N more" counts exactly the painted rows left (${more.trim()})`);
    for (let i = 0; i < shown.length; i++) seen.add(`${used + i}`);
    if (!more || ++pages > 20) break;
    scroll = used + shown.length;
  }
  assert(seen.size === total, `fold scroll: PgDn reaches every painted row (${seen.size}/${total})`);
  const st = { dim: (x: string) => x, green: (x: string) => x, yellow: (x: string) => x, red: (x: string) => x };
  const info = agentInfo({ live: true, mesh: "working", ctx: "152k/1M 15%", ctxShare: 0.15, inbox: "2 queued", activeMs: now - 120_000, failure: { text: "session\nlimit" } }, now, st);
  assert(info === "online · ctx 152k/1M 15% · inbox 2 queued · active 2m ago · ⚠ session limit", `info: paw status's words in one row (${info})`);
  assert(agentInfo({ live: false, mesh: "offline", ctx: "—", inbox: "—" }, now, st).startsWith("offline"), "info: an agent off the mesh says offline");
  // scrolling: 30 flat beads in a 12-row budget
  const many = Array.from({ length: 30 }, (_, i) => bead(`m${String(i).padStart(2, "0")}`, "open", { updatedAt: iso(i) }));
  const page = (scroll: number) => {
    let used = -1;
    const rows = renderTasksView({ agent: "kit", operator: "op", beads: many }, { width: 60, height: 14, now, scroll, onScroll: (s) => (used = s) });
    return { rows, used, ids: rows.filter((r) => /^○ m\d\d/.test(r)).map((r) => r.slice(2, 5)) };
  };
  const p0 = page(0);
  assert(p0.used === 0 && p0.ids[0] === "m00" && !p0.rows.some((r) => r.includes("above")) && p0.rows.some((r) => r.includes("more · wheel/PgDn")), "scroll: at the top no ↑ row, a PgDn hint below");
  const p5 = page(5);
  assert(p5.ids[0] === "m05" && p5.rows.some((r) => r.includes("↑ 5 above · wheel/PgUp")), "scroll: scrolled, the list starts at that bead under an ↑ N above row");
  const pEnd = page(999);
  assert(pEnd.ids.at(-1) === "m29" && !pEnd.rows.some((r) => r.includes("more ·")) && pEnd.used < 29 && pEnd.rows.length === 14, `scroll: past the end it clamps to a FULL last page (start ${pEnd.used})`);
  assert(page(pEnd.used + 5).used === pEnd.used, "scroll: overscroll reports the clamped start, so PgUp moves at once");
  const { scrollKey } = await import("../src/chat-views.ts");
  assert(scrollKey("\x1b[5~") === "up" && scrollKey("\x1b[6~") === "down" && scrollKey("\x1b[1;2A") === undefined, "scroll keys: PgUp/PgDn only (shift+↑ is readline history)");
  // mouse reports (src/mouse.ts): decoded and cut out, so readline never types them
  const { stripMouse, MOUSE_ON, MOUSE_OFF, SELECT_MODE_KEY } = await import("../src/mouse.ts");
  const sm = stripMouse("ab\x1b[<0;3;5M\x1b[<0;3;5mcd\x1b[<64;1;1M\x1b[<65;1;1M\x1b[<35;4;4M");
  assert(sm.rest === "abcd", `mouse: every report cut out, the typing kept (${JSON.stringify(sm.rest)})`);
  assert(eq(sm.events.map((e) => `${e.kind}${e.press ? "↓" : "↑"}@${e.col},${e.row}`), ["left↓@3,5", "left↑@3,5", "wheelUp↓@1,1", "wheelDown↓@1,1", "other↓@4,4"]), `mouse: press/release, wheel, motion decoded (${sm.events.map((e) => e.kind).join(",")})`);
  assert(stripMouse("plain \x1b[A").rest === "plain \x1b[A" && stripMouse("plain").events.length === 0, "mouse: other input passes untouched");
  assert(MOUSE_ON === "\x1b[?1000h\x1b[?1006h" && MOUSE_OFF === "\x1b[?1000l\x1b[?1006l" && SELECT_MODE_KEY === "\x0f", "mouse: SGR clicks + wheel on/off; ctrl+o toggles select mode");
  const err = renderTasksView({ agent: "kit", operator: "op", beadsError: "bd list: boom" }, { width: 60, height: 20, now });
  assert(err.some((r) => r.includes("✕ beads: bd list: boom")) && !err.some((r) => r.includes("no beads")), "render: a failed read is shown, never as 'no beads'");
  const mine = renderTasksView({ operator: "op", beads: [] }, { width: 60, height: 20, now });
  assert(mine[0].includes("yours") && mine.some((r) => r.includes("no beads assigned to op")) && mine.some((r) => r.includes("pick an agent with ↓ to see its beads")), "render: no target → the operator's own beads + how to pick an agent");
  assert(renderTasksView({ agent: "kit", operator: "op" }, { width: 60, height: 20, now }).some((r) => r.includes("reading beads")), "render: before the first read it says so");
}

// Connection state (src/conn-state.ts): cotal's per-event warnings fold into one state; only sustained
// trouble, its recovery and non-transient errors print (the team2027 `! timeout` flood, 2026-10-26).
{
  const { ConnState, attachConn, classifyEndpointError } = await import("../src/conn-state.ts");
  const { EventEmitter } = await import("node:events");
  // nats.js's TimeoutError: name "TimeoutError", message exactly "timeout" — what chat printed raw.
  const timeout = () => Object.assign(new Error("timeout"), { name: "TimeoutError" });
  const up = (s: InstanceType<typeof ConnState>, t: number) => {
    s.feed({ kind: "transport", connected: true }, t);
    return s.feed({ kind: "connection", connected: true }, t);
  };

  {
    const s = new ConnState(0);
    assert(s.phase(0) === "connecting" && s.label(0) === "◌ connecting…", "conn: starts connecting");
    assert(up(s, 500).length === 0 && s.phase(500) === "connected" && s.label(500) === "", "conn: bind → connected, nothing printed, no footer cell (the peer's ● is the only dot)");
    assert(s.report(93_000)[0] === "● connected 93s · no trouble this session", `conn: /conn while healthy is one line (got ${JSON.stringify(s.report(93_000))})`);
  }

  {
    const s = new ConnState(0);
    up(s, 0);
    const printed = s.feed({ kind: "error", error: timeout() }, 1000);
    assert(printed.length === 0, "conn: a transient timeout is NOT printed");
    assert(s.phase(1000) === "degraded" && s.label(1000) === "⚠ shaky (1 hiccup)", `conn: a timeout with the socket up → shaky (got ${s.label(1000)})`);
    assert(s.tick(15_000).length === 0 && s.phase(15_000) === "degraded", "conn: still degraded inside the window");
    assert(s.tick(21_001).length === 0 && s.phase(21_001) === "connected", "conn: a quiet window → connected again, no recovery line for an unsustained blip");
  }

  {
    // The live bug: a rebind timeout every presence TTL (6s) with the socket up.
    const s = new ConnState(0);
    up(s, 0);
    const lines = [];
    for (let t = 6000; t <= 60_000; t += 6000) lines.push(...s.feed({ kind: "error", error: timeout() }, t), ...s.tick(t + 1));
    assert(lines.length === 0 && s.phase(60_001) === "degraded", `conn: a minute of timeouts prints NOTHING — the footer shows it (got ${JSON.stringify(lines.map((l) => l.text))})`);
    for (let t = 66_000; t <= 600_000; t += 6000) lines.push(...s.feed({ kind: "error", error: timeout() }, t), ...s.tick(t + 1));
    assert(lines.length === 0 && s.phase(600_001) === "degraded", `conn: 10 minutes degraded (socket UP) prints NOTHING — degraded never reaches the transcript (got ${JSON.stringify(lines.map((l) => l.text))})`);
    const rec = s.tick(600_000 + 20_001);
    assert(rec.length === 0 && s.phase(620_001) === "connected", `conn: … nor its recovery (got ${JSON.stringify(rec)})`);
    const report = s.report(620_001).join("\n");
    assert(/100 hiccups/.test(report) && /recent: .*no answer/.test(report) && /1 shaky spell/.test(report), `conn: /conn keeps the counts, the spell and the last warnings — nothing swallowed (got ${report})`);
  }

  {
    // Repeated 2-3 minute OUTAGES (socket down). One problem line + one recovery per 10 minutes; the
    // episodes between are counted into the next line and /conn.
    const s = new ConnState(0);
    up(s, 0);
    const lines: { level: string; text: string }[] = [];
    const episode = (start: number, lenMs: number) => {
      lines.push(...s.feed({ kind: "transport", connected: false }, start));
      for (let t = start; t <= start + lenMs; t += 6000) lines.push(...s.feed({ kind: "warning", error: timeout() }, t), ...s.tick(t + 1));
      lines.push(...s.feed({ kind: "transport", connected: true }, start + lenMs + 500));
      for (let t = start + lenMs + 1000; t <= start + lenMs + 30_000; t += 1000) lines.push(...s.tick(t));
    };
    for (const start of [0, 240_000, 480_000]) episode(start, 150_000); // 0m, 4m, 8m
    const first = lines.map((l) => l.text);
    assert(lines.length === 2 && lines[0].level === "error" && lines[1].level === "recovered", `conn: three sustained episodes in 10 min → one problem + one recovery line (got ${JSON.stringify(first)})`);
    const mid = s.report(700_000).join("\n");
    assert(/3 outages/.test(mid), `conn: /conn counts the coalesced episodes (got ${mid})`);
    episode(720_000, 150_000); // 12m: the window has passed → prints again, naming the quiet ones
    const next = lines.slice(2);
    assert(next.length === 2 && /2 earlier outages in \/conn/.test(next[0].text) && next[0].text.startsWith("⚠ mesh down 2m") && next[1].text === "✓ mesh back after 3m", `conn: the next window's line names the coalesced episodes (got ${JSON.stringify(next.map((l) => l.text))})`);
  }

  {
    // An outage that begins inside the coalescing window but outlasts it still prints when the window ends.
    const s = new ConnState(0);
    up(s, 0);
    s.feed({ kind: "transport", connected: false }, 1000);
    for (let t = 1000; t <= 140_000; t += 1000) s.tick(t);
    s.feed({ kind: "transport", connected: true }, 140_000);
    s.tick(140_000);
    s.feed({ kind: "transport", connected: false }, 200_000);
    const late: string[] = [];
    for (let t = 200_000; t <= 720_000; t += 1000) late.push(...s.tick(t).map((l) => l.text));
    assert(late.length === 0, `conn: a second outage inside the window waits (got ${JSON.stringify(late)})`);
    for (let t = 720_001; t <= 760_000; t += 1000) late.push(...s.tick(t).map((l) => l.text));
    assert(late.length === 1 && /^⚠ mesh down 9m — retrying · what you send is kept$/.test(late[0]), `conn: a long outage inside the window prints once the window ends — never hidden (got ${JSON.stringify(late)})`);
  }

  {
    // cotal's presence-write-stuck escalation whose last refusal is a timeout: the same stall, folded.
    const { isPresenceStall } = await import("../src/conn-state.ts");
    const stall = () =>
      Object.assign(new Error('presence writes to bucket "cotal_presence_team2027" have failed 4 consecutive times for at least one TTL (6000ms); the presence view is not live until a write succeeds or the broker store is repaired (last refusal: timeout)'), {
        name: "PresenceWriteStuckError",
        code: "presence-write-stuck",
        transient: false,
        lastError: "timeout",
      });
    assert(isPresenceStall(stall()) && classifyEndpointError(stall()) === "transient", "conn: presence-write-stuck with last refusal `timeout` is transient");
    const s = new ConnState(0);
    up(s, 0);
    assert(s.feed({ kind: "warning", error: stall() }, 1000).length === 0 && s.phase(1000) === "degraded", "conn: … folded into degraded, not printed (the connection is UP)");
    const refused = Object.assign(new Error("presence writes … (last refusal: insufficient resources)"), { code: "presence-write-stuck", transient: false, lastError: "insufficient resources" });
    assert(s.feed({ kind: "warning", error: refused }, 2000).length === 1, "conn: presence-write-stuck with a NON-timeout refusal still prints (latched/damaged store)");
    const perm = Object.assign(new Error("presence writes … (last refusal: Permissions Violation for Publish)"), { code: "presence-write-stuck", transient: false, lastError: "Permissions Violation for Publish to $KV.x" });
    assert(classifyEndpointError(perm) === "loud", "conn: presence-write-stuck refused by permissions is loud");
    assert(/recent: .*presence writes/.test(s.report(3000).join("\n")), `conn: the folded stall is still in /conn's recent warnings (got ${s.report(3000).join(" | ")})`);
  }

  {
    // A sustained disconnect: transport drops, nats gives up, cotal rebuilds with failing attempts.
    const s = new ConnState(0);
    up(s, 0);
    s.feed({ kind: "transport", connected: false }, 1000);
    assert(s.phase(1000) === "reconnecting" && s.label(1000) === "◌ reconnecting 0s", `conn: transport down → reconnecting (got ${s.label(1000)})`);
    s.feed({ kind: "connection", connected: false }, 5000);
    const closed = s.feed({ kind: "error", error: new Error("mesh connection closed: CONNECTION_REFUSED - re-establishing") }, 5000);
    assert(closed.length === 0 && s.phase(5000) === "disconnected", "conn: terminal close → disconnected, not printed yet");
    s.feed({ kind: "warning", error: new Error("connect ECONNREFUSED 1.2.3.4:4222") }, 8000);
    // The clock runs from the FIRST sign of trouble (transport down at 1s), not from cotal's terminal close.
    assert(s.label(17_000) === "✕ down 16s (connection refused)", `conn: the label counts the outage from its start and names the failed dial in plain words (got ${s.label(17_000)})`);
    const all = [];
    for (let t = 6000; t <= 180_000; t += 1000) all.push(...s.tick(t));
    assert(all.length === 1 && all[0].text === "⚠ mesh down 2m (connection refused) — retrying · what you send is kept", `conn: a sustained disconnect prints ONCE with the reason (got ${JSON.stringify(all.map((l) => l.text))})`);
    assert(/1 try/.test(s.report(100_000)[0]!) && /1 outage, 2 hiccups/.test(s.report(100_000)[1]!), `conn: /conn during the outage: last try, tries, this session's counts (got ${s.report(100_000).join(" | ")})`);
    s.feed({ kind: "transport", connected: true }, 181_000);
    const back = s.feed({ kind: "connection", connected: true }, 181_000);
    assert(back.length === 1 && back[0].level === "recovered" && back[0].text === "✓ mesh back after 3m", `conn: rebind → one recovery line (got ${JSON.stringify(back)})`);
    assert(s.phase(181_000) === "connected" && s.label(181_000) === "", "conn: and connected — never `shaky (0 hiccups)` right after an outage");
  }

  {
    const s = new ConnState(0);
    up(s, 0);
    const auth = s.feed({ kind: "error", error: new Error("mesh connection closed: Authorization Violation - re-establishing") }, 1000);
    assert(auth.length === 1 && auth[0].level === "error" && /^✕ the mesh rejected our credentials — .*paw mesh add.*Authorization Violation/.test(auth[0].text), `conn: an auth refusal prints IMMEDIATELY, as one plain line with the fix and the raw text (got ${auth[0]?.text})`);
    const perm = s.feed({ kind: "error", error: new Error('NATS permission denied: cannot publish "x.y" - check this endpoint\'s ACLs') }, 1000);
    assert(perm.length === 1 && /permission denied/.test(perm[0].text), "conn: a permission violation prints immediately");
    assert(s.feed({ kind: "error", error: new Error('NATS permission denied: cannot publish "x.y" - check this endpoint\'s ACLs') }, 2000).length === 0, "conn: the same loud text again within 10m is counted, not reprinted");
    const unknown = s.feed({ kind: "warning", error: new Error("delivery durable bound while the plane has no ready delivery lease") }, 2000);
    assert(unknown.length === 1, "conn: an unrecognised warning is loud — fail loud by default");
    const stuck = Object.assign(new Error("presence writes to bucket have failed 4 consecutive times (last refusal: timeout)"), { transient: false });
    assert(classifyEndpointError(stuck) === "loud", "conn: a transient:false escalation without the stall's code + lastError is loud, even when its text mentions a timeout");
    const stuckErr = () => Object.assign(new Error("presence writes to bucket have failed 4 consecutive times"), { transient: false, code: "presence-write-stuck" });
    assert(s.feed({ kind: "warning", error: stuckErr() }, 2500).length === 1, "conn: presence-write-stuck with the connection UP prints (the latched-bucket fault)");
    const down = new ConnState(0);
    up(down, 0);
    down.feed({ kind: "transport", connected: false }, 1000);
    assert(down.feed({ kind: "warning", error: stuckErr() }, 4000).length === 0, "conn: presence-write-stuck during an outage is the outage restated — folded, not printed");
    down.feed({ kind: "warning", error: timeout() }, 5000);
    assert(down.label(5000) === "◌ reconnecting 4s", `conn: heartbeat timeouts while reconnecting are not counted as attempts (got ${down.label(5000)})`);
    assert(classifyEndpointError(new Error("creds refresh failed (timeout) - retrying")) === "loud", "conn: a creds refresh failure is loud (the connection dies at expiry)");
    assert(/5 errors/.test(s.report(3000).join("\n")), `conn: /conn counts the loud ones too (got ${s.report(3000).join(" | ")})`);
  }

  {
    // The live screenshot: this mac's Wi-Fi/DNS drops and nats' redial fails `getaddrinfo ENOTFOUND`.
    // A connection-state signal, never a red line: reconnecting, with the code in the footer and /conn.
    const s = new ConnState(0);
    up(s, 0);
    const dns = () => Object.assign(new Error("getaddrinfo ENOTFOUND 2027-cotal.fly.dev"), { code: "ENOTFOUND" });
    for (const [msg, code] of [["getaddrinfo ENOTFOUND 2027-cotal.fly.dev", "ENOTFOUND"], ["connect ECONNREFUSED 1.2.3.4:4222", "ECONNREFUSED"], ["read ECONNRESET", "ECONNRESET"], ["connect EHOSTUNREACH 1.2.3.4:4222", "EHOSTUNREACH"], ["connect ETIMEDOUT 1.2.3.4:4222", "ETIMEDOUT"]] as const)
      assert(classifyEndpointError(new Error(msg)) === "transient", `conn: ${code} is a transient connection signal`);
    const printed = [...s.feed({ kind: "error", error: dns() }, 1000), ...s.feed({ kind: "warning", error: dns() }, 3000)];
    assert(printed.length === 0, `conn: ENOTFOUND prints nothing (got ${JSON.stringify(printed)})`);
    assert(s.phase(3000) === "reconnecting" && s.label(3000) === "◌ reconnecting 2s (dns failed)", `conn: a failed dial with no transport event → reconnecting, reason word in the footer label (got ${s.label(3000)})`);
    assert(/\(dns failed\) — last try 0s ago, 2 tries/.test(s.report(3000)[0]!) && /recent: dns failed ×2, last 0s ago/.test(s.report(3000).join("\n")), `conn: /conn names the failed dial in plain words (got ${s.report(3000).join(" | ")})`);
    s.feed({ kind: "transport", connected: true }, 9000);
    assert(s.phase(9000) === "connected", `conn: the transport back clears the dial failure at once, and the outage's own warnings are not a shaky link (got ${s.phase(9000)})`);
    const side = new ConnState(0);
    up(side, 0);
    side.feed({ kind: "warning", error: dns() }, 1000);
    assert(side.phase(1000 + 20_001) !== "reconnecting", "conn: a dial failure with no transport event self-heals after 20s (a side dial can't pin `reconnecting`)");
    assert(classifyEndpointError(new Error("Authorization Violation")) === "loud" && classifyEndpointError(new Error("permission denied: getaddrinfo ok")) === "loud", "conn: auth/permission stay loud");
  }

  {
    // The operator's screenshot, 2026-12-07 (Fly proxy stalling TLS handshakes): nats-server's
    // "Authentication Timeout" — CONNECT not finished within auth_timeout — printed "the mesh rejected our
    // credentials … paw mesh add --force", then the mesh came back by itself 8m later. A slow link, not a refusal.
    const { isAuthRefusal } = await import("../src/conn-state.ts");
    const { reasonWord, isCredentialRefusal } = await import("../src/ux.ts");
    const natsAuthErr = (m: string) => Object.assign(new Error(m), { name: "AuthorizationError" });
    const stalls = [
      natsAuthErr("Authentication Timeout"),
      natsAuthErr("'Authentication Timeout'"),
      new Error("mesh connection closed: Authentication Timeout - re-establishing"),
      new Error("Client network socket disconnected before secure TLS connection was established"),
    ];
    for (const e of stalls) {
      assert(!isAuthRefusal(e) && classifyEndpointError(e) === "transient", `auth-timeout: \`${e.name}: ${e.message}\` is a transient stall, never a credential refusal`);
      assert(reasonWord(e.message) !== "rejected credentials", `auth-timeout: \`${e.message}\` is not worded "rejected credentials" (got ${reasonWord(e.message)})`);
    }
    assert(reasonWord("Authentication Timeout") === "no answer", "auth-timeout: the reason word is `no answer`");
    const s = new ConnState(0, { space: "team2027" });
    up(s, 0);
    const lines = [...s.feed({ kind: "error", error: new Error("mesh connection closed: Authentication Timeout - re-establishing") }, 1000), ...s.feed({ kind: "transport", connected: false }, 1000), ...s.feed({ kind: "error", error: natsAuthErr("Authentication Timeout") }, 5000)];
    assert(lines.every((l) => !/credentials|mesh add/.test(l.text)), `auth-timeout: no credential line, no \`paw mesh add\` advice (got ${JSON.stringify(lines.map((l) => l.text))})`);
    const sustained = s.tick(1000 + 2 * 60_000);
    assert(sustained.length === 1 && /^⚠ mesh team2027 down 2m \(no answer\) — retrying/.test(sustained[0].text), `auth-timeout: a long stall is the sustained "mesh <space> down" line with the reason word (got ${JSON.stringify(sustained.map((l) => l.text))})`);
    s.feed({ kind: "transport", connected: true }, 1000 + 8 * 60_000);
    const back = s.feed({ kind: "connection", connected: true }, 1000 + 8 * 60_000);
    assert(back.some((l) => l.text === "✓ mesh team2027 back after 8m"), `auth-timeout: and its recovery names the space (got ${JSON.stringify(back.map((l) => l.text))})`);
    // Real refusals stay refusals.
    for (const e of [natsAuthErr("Authorization Violation"), natsAuthErr("Account Authentication Expired"), new Error("user authentication revoked"), new Error("mesh connection closed: Authorization Violation - re-establishing"), new Error("bad jwt signature"), new Error("invalid creds")]) {
      assert(isAuthRefusal(e) && classifyEndpointError(e) === "loud" && reasonWord(e.message) === "rejected credentials", `auth-timeout: \`${e.message}\` stays a credential refusal`);
    }
    assert(isCredentialRefusal("Authorization Violation") && !isCredentialRefusal("Authentication Timeout"), "auth-timeout: isCredentialRefusal tells the two apart");
    const named = new ConnState(0, { space: "team2027" });
    up(named, 0);
    const refused = named.feed({ kind: "error", error: natsAuthErr("Authorization Violation") }, 1000);
    assert(refused.length === 1 && /^✕ the mesh team2027 rejected our credentials — .*`paw mesh add team2027 --force`/.test(refused[0].text), `auth-timeout: a real refusal names the space in its fix (got ${refused[0]?.text})`);
  }

  {
    // The same outage: the messages view's read-back / renewal failed every few seconds, one red line each.
    const { FailureFold, FOLD_REMIND_MS } = await import("../src/chat-peers.ts");
    const f = new FailureFold("messages view: reading back kit's messages with other peers after a reconnect");
    const said = [f.fail(new Error("timeout"), 0), f.fail(new Error("timeout"), 5_000), f.fail(new Error("timeout"), 60_000)].filter(Boolean);
    assert(said.length === 1 && /^✕ messages view: reading back kit's .* failing \(no answer\) — retrying/.test(said[0]!), `fold: an outage's failures are ONE line with the reason (got ${JSON.stringify(said)})`);
    assert(f.ok(8 * 60_000) === "✓ messages view: reading back kit's messages with other peers after a reconnect back after 8m (3 failed tries)", `fold: and one line when it works again`);
    assert(f.ok(9 * 60_000) === undefined, "fold: a success with no outage says nothing");
    assert(f.fail(new Error("timeout"), 10 * 60_000) !== undefined, "fold: the next outage is said again");
    const late = f.fail(new Error("timeout"), 10 * 60_000 + FOLD_REMIND_MS);
    assert(late !== undefined && /still failing after 10m — 2 tries, last: timeout/.test(late), `fold: a persistent failure is never hidden — said again every ${FOLD_REMIND_MS / 60_000}m with its count (got ${late})`);
    const src = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
    assert(!/couldn't read back \$\{agent\}'s messages/.test(src) && /foldLine\(fold\.fail\(err/.test(src) && /onRenew \}/.test(src), "fold: chat's read-back and renewal failures go through the fold");
  }

  {
    const ep = new EventEmitter();
    const sunk: string[] = [];
    let t = 0;
    const conn = attachConn(ep, () => t, (lines) => sunk.push(...lines.map((l) => l.text)));
    ep.emit("transport", { connected: true });
    ep.emit("connection", { connected: true });
    t = 1000;
    ep.emit("error", timeout()); // would throw on an EventEmitter with no "error" listener
    ep.emit("warning", timeout());
    assert(sunk.length === 0 && conn.phase(t) === "degraded", "conn: attachConn routes real endpoint events (transport/connection/warning/error) without printing transients");
  }

  {
    // Presence flap (src/presence-hold.ts): `joined` / `went offline` pairs for a live peer.
    const { PresenceHold, OFFLINE_DEBOUNCE_MS } = await import("../src/presence-hold.ts");
    const ev = (type: "join" | "offline", id = "q1") => ({ type, id, card: { name: "queue" }, status: type === "join" ? "idle" : "offline" });
    const said = (ls: { type: string; card: { name: string } }[]) => ls.map((l) => `${l.type}:${l.card.name}`);

    const h = new PresenceHold<{ name: string }>();
    h.seed([{ id: "q1", card: { name: "queue" }, status: "idle" }]);
    assert(h.feed(ev("offline"), false, 1000).length === 0, "presence: healthy offline waits out the debounce");
    assert(h.tick(false, 5000).length === 0 && h.feed(ev("join"), false, 7000).length === 0 && h.tick(false, 30_000).length === 0, "presence: one missed heartbeat (offline→join within 2×TTL) prints nothing");
    h.feed(ev("offline"), false, 40_000);
    assert(h.tick(false, 40_000 + OFFLINE_DEBOUNCE_MS - 1).length === 0, "presence: still inside the debounce");
    assert(eq(said(h.tick(false, 40_000 + OFFLINE_DEBOUNCE_MS)), ["offline:queue"]), "presence: really gone with the view live → prints ONCE");
    assert(h.tick(false, 90_000).length === 0, "presence: … and only once");
    assert(eq(said(h.feed(ev("join"), false, 100_000)), ["join:queue"]), "presence: a join with the view live prints at once");

    // Hold-and-diff while the view is quiet (degraded / stale / writes stuck).
    const q = new PresenceHold<{ name: string }>();
    q.seed([{ id: "q1", card: { name: "queue" }, status: "idle" }, { id: "k1", card: { name: "kit" }, status: "idle" }]);
    const flaps = [];
    for (let t = 0; t < 120_000; t += 30_000) flaps.push(...q.feed(ev("offline"), true, t), ...q.feed(ev("join"), true, t + 15_000), ...q.tick(true, t + 20_000));
    flaps.push(...q.feed({ type: "offline", id: "k1", card: { name: "kit" }, status: "offline" }, true, 100_000));
    flaps.push(...q.feed({ type: "join", id: "n1", card: { name: "newbie" }, status: "idle" }, true, 101_000));
    flaps.push(...q.feed({ type: "join", id: "g1", card: { name: "ghost" }, status: "idle" }, true, 102_000), ...q.feed({ type: "offline", id: "g1", card: { name: "ghost" }, status: "offline" }, true, 103_000));
    assert(flaps.length === 0 && q.heldCount() === 12, `presence: nothing prints while the view is quiet, every event held (got ${JSON.stringify(said(flaps))}, held ${q.heldCount()})`);
    const live = q.tick(false, 130_000);
    assert(eq(said(live), ["join:newbie"]), `presence: view live again → only NET changes: the flapping peer and the come-and-gone one print nothing, the new one joins (got ${JSON.stringify(said(live))})`);
    assert(eq(said(q.tick(false, 130_000 + OFFLINE_DEBOUNCE_MS)), ["offline:kit"]), "presence: the one really gone prints once, after the debounce on the live view");
    assert(q.tick(false, 200_000).length === 0, "presence: and nothing more");

    // A restart: a new id under the same name joins while the old id's departure is still inside the
    // debounce (or held) — the departure prints first, never `joined` above `went offline`.
    const r = new PresenceHold<{ name: string }>(OFFLINE_DEBOUNCE_MS, (c) => c.name);
    r.seed([{ id: "k1", card: { name: "kit" }, status: "idle" }]);
    assert(r.feed({ type: "offline", id: "k1", card: { name: "kit" }, status: "offline" }, false, 1000).length === 0, "presence: restart — the old id's offline waits");
    assert(eq(said(r.feed({ type: "join", id: "k2", card: { name: "kit" }, status: "idle" }, false, 5000)), ["offline:kit", "join:kit"]), "presence: restart — the old id leaves, THEN the new one joins");
    assert(r.tick(false, 5000 + OFFLINE_DEBOUNCE_MS).length === 0, "presence: restart — the old id's debounce never prints a second offline");
    const held = new PresenceHold<{ name: string }>(OFFLINE_DEBOUNCE_MS, (c) => c.name);
    held.seed([{ id: "k1", card: { name: "kit" }, status: "idle" }]);
    held.feed({ type: "offline", id: "k1", card: { name: "kit" }, status: "offline" }, true, 1000);
    held.feed({ type: "join", id: "k2", card: { name: "kit" }, status: "idle" }, true, 2000);
    assert(eq(said(held.tick(false, 3000)), ["offline:kit", "join:kit"]), "presence: a restart held while the view was quiet prints in order once live");
  }

  {
    const { hintWithTag } = await import("../src/chat-views.ts");
    const tag = "◌ reconnecting… · mesh team2027 (remote) · on aleks-mac-mini";
    const row = hintWithTag("chat  │  ↓ mention   logs →", tag, 100);
    assert(row.tag === tag && row.tag.startsWith("◌ reconnecting…"), "conn: the hint line's right side leads with the connection state");
  }
}

// Sends through a flaky link (src/outbox.ts + src/mesh-publish.ts): a send whose JetStream ack timed out
// printed a bare `! timeout` and the operator couldn't tell whether it went (team2027, 2026-10-27).
{
  const { Outbox, GIVE_UP_MS } = await import("../src/outbox.ts");
  const { draftDm, draftPost, publishDraft, DEDUP_WINDOW_MS } = await import("../src/mesh-publish.ts");
  const { unicastSubject, chatSubject } = await import("@cotal-ai/core");
  const timeout = () => Object.assign(new Error("timeout"), { name: "TimeoutError" });
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };

  /** A fake clock + timer wheel, and a fake broker that dedups by msgID like JetStream does. */
  const rig = (behave: (attempt: number, id: string) => "ok" | "landed-ack-lost" | "lost" | Error) => {
    let t = 0;
    let timers: { at: number; fn: () => void }[] = [];
    const stored: string[] = [];
    const attempts = new Map<string, number>();
    const events: { kind: string; label: string; transient?: boolean; error?: string }[] = [];
    const box = new Outbox<{ id: string; text: string }>({
      now: () => t,
      random: () => 0,
      schedule: (fn, ms) => {
        const tm = { at: t + ms, fn };
        timers.push(tm);
        return () => (timers = timers.filter((x) => x !== tm));
      },
      publish: async (m) => {
        const n = (attempts.get(m.id) ?? 0) + 1;
        attempts.set(m.id, n);
        const b = behave(n, m.id);
        if (b instanceof Error) throw b;
        if (b === "lost") throw timeout();
        const dup = stored.includes(m.id);
        if (!dup) stored.push(m.id);
        if (b === "landed-ack-lost") throw timeout();
        return { duplicate: dup };
      },
      onEvent: (e) => events.push({ kind: e.kind, label: e.item.label, ...(e.kind === "failed" ? { transient: e.transient, error: e.error } : {}) }),
    });
    const advance = async (ms: number) => {
      const end = t + ms;
      for (;;) {
        await settle();
        const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        t = due.at;
        timers = timers.filter((x) => x !== due);
        due.fn();
      }
      t = end;
      await settle();
    };
    return { box, stored, attempts, events, advance, now: () => t };
  };

  {
    // The first attempt LANDED but its ack timed out; the second times out too; the third acks as a
    // duplicate. Same id every time → the broker holds ONE copy. Transcript: one ◌ sending…, one ✓ sent.
    const r = rig((n) => (n === 1 ? "landed-ack-lost" : n === 2 ? "lost" : "ok"));
    const done = r.box.submit("2027-intern", { id: "m1", text: "status" });
    await r.advance(0);
    assert(eq(r.events.map((e) => e.kind), ["pending"]), `send: a transient failure marks the message pending, never a bare \`! timeout\` (got ${JSON.stringify(r.events)})`);
    assert(r.box.pending().length === 1 && r.box.failed().length === 0, "send: the message is kept while it retries");
    await r.advance(10_000);
    const item = await done;
    assert(item.state === "sent" && item.retried && item.attempts === 3 && item.duplicate === true, `send: success after transients — sent on the 3rd try, the broker saw the landed copy (got ${item.state}/${item.attempts}/${item.duplicate})`);
    assert(eq(r.events.map((e) => e.kind), ["pending", "sent"]), `send: exactly one pending and one sent event (got ${JSON.stringify(r.events.map((e) => e.kind))})`);
    assert(eq(r.stored, ["m1"]), `send: no double delivery — one stored copy across 3 attempts (got ${JSON.stringify(r.stored)})`);
  }

  {
    // Never acked: retries with backoff until the bound, then ONE failed line; /retry sends it again
    // with the SAME id, and a copy that had landed is deduped.
    let down = true;
    const r = rig((n, id) => (down ? (n === 2 ? "landed-ack-lost" : "lost") : "ok"));
    const done = r.box.submit("kit", { id: "m2", text: "create pdf one-pager" });
    await r.advance(GIVE_UP_MS + 30_000);
    const item = await done;
    const tries = r.attempts.get("m2")!;
    assert(item.state === "failed" && r.events.filter((e) => e.kind === "failed").length === 1 && r.events.find((e) => e.kind === "failed")!.transient === true, `send: gives up ONCE after the bound (got ${JSON.stringify(r.events)})`);
    assert(tries >= 6 && tries <= 15, `send: retried with backoff, not hammered (${tries} attempts in ${GIVE_UP_MS / 1000}s)`);
    assert(GIVE_UP_MS + 15_000 < DEDUP_WINDOW_MS, "send: the give-up bound (+ one ack timeout) sits inside the broker's 2m dedup window — the last retry is still deduped");
    assert(r.events.filter((e) => e.kind === "pending").length === 1, "send: one pending line per run, not one per attempt");
    assert(r.box.failed().length === 1 && r.box.pending().length === 0, "send: the failed message is kept for /retry");
    down = false;
    const again = r.box.retry();
    assert(again.length === 1 && again[0].msg.id === "m2", "send: /retry re-queues the failed message with its id");
    await r.advance(1000);
    assert(again[0].state === "sent" && again[0].duplicate === true && eq(r.stored, ["m2"]), `send: /retry after a landed-but-unacked copy → deduped, one stored copy (got ${JSON.stringify(r.stored)}, dup ${again[0].duplicate})`);
    assert(r.box.retry().length === 0, "send: nothing left to retry");
  }

  {
    // Not transient (permissions): no retries, one clear failure with the real reason.
    const r = rig(() => new Error('NATS permission denied: cannot publish "x"'));
    const item = await (async () => {
      const p = r.box.submit("kit", { id: "m3", text: "hi" });
      await r.advance(0);
      return p;
    })();
    assert(item.state === "failed" && r.attempts.get("m3") === 1 && r.events.length === 1 && r.events[0].transient === false && /permission denied/.test(r.events[0].error!), `send: a non-transient error fails at once, loud, with its reason (got ${JSON.stringify(r.events)})`);
  }

  {
    // Order: a line typed while an earlier one retries lands after it; kick() skips the backoff.
    const order: string[] = [];
    let down = true;
    const r = rig((_n, id) => {
      if (down) return "lost";
      order.push(id);
      return "ok";
    });
    void r.box.submit("kit", { id: "a", text: "first" });
    void r.box.submit("kit", { id: "b", text: "second" });
    await r.advance(3500);
    assert(r.attempts.get("b") === undefined && r.box.pending().length === 2, "send: the second message waits behind the retrying first");
    down = false;
    r.box.kick();
    await r.advance(0);
    assert(eq(order, ["a", "b"]), `send: kick() on reconnect sends at once, in order (got ${JSON.stringify(order)})`);
  }

  {
    // A reconnect while an attempt is in flight: that attempt rode the dead socket and its ack can never
    // come. kick() abandons it and re-sends at once — not after its 5s ack timeout plus a backoff.
    let hung = true;
    const r = rig(() => "ok");
    const stored: string[] = [];
    const box = new Outbox<{ id: string }>({
      now: r.now,
      schedule: () => () => {},
      publish: (m) => {
        if (hung) {
          hung = false;
          stored.push(m.id); // it even landed — the ack is what was lost
          return new Promise(() => {});
        }
        const dup = stored.includes(m.id);
        if (!dup) stored.push(m.id);
        return Promise.resolve({ duplicate: dup });
      },
      onEvent: (e) => r.events.push({ kind: e.kind, label: e.item.label }),
    });
    const done = box.submit("kit", { id: "m4" });
    await settle();
    box.kick();
    const item = await done;
    assert(item.state === "sent" && item.attempts === 2 && item.duplicate === true && eq(stored, ["m4"]), `send: kick() mid-flight abandons the attempt on the old socket and re-sends at once — deduped, one copy (got ${item.state}/${item.attempts}/${JSON.stringify(stored)})`);
    assert(eq(r.events.map((e) => e.kind), ["sent"]), `send: an abandoned attempt is not a failure — no ◌ sending… line (got ${JSON.stringify(r.events)})`);
  }

  {
    // A socket that died silently (Wi-Fi/NAT dropped the flow, no RST): nats.js PINGs every 2 min, so it
    // went unnoticed for minutes and every retry rode it to a 95s `✕ not sent` (team2027, 2026-11-04).
    const { LinkProbe, isAckTimeout } = await import("../src/link-probe.ts");
    const fakeNc = (answers: boolean) => {
      const nc = { flushes: 0, reconnects: 0, closed: false, flush: () => (nc.flushes++, answers ? Promise.resolve() : new Promise<void>(() => {})), reconnect: async () => void nc.reconnects++, isClosed: () => nc.closed };
      return nc;
    };
    let fire: (() => void)[] = [];
    const wait = () => new Promise<void>((res) => fire.push(res));
    const elapse = async () => {
      await settle();
      fire.splice(0).forEach((f) => f());
      await settle();
    };

    const dead = fakeNc(false);
    const p = new LinkProbe({ wait });
    p.endpointOptions().onConnection(dead);
    const a = p.check();
    const b = p.check();
    await elapse();
    assert((await a) === "reconnected" && (await b) === "reconnected" && dead.flushes === 1 && dead.reconnects === 1 && p.forced === 1, `probe: no PONG in time → ONE forced reconnect, concurrent checks share it (flushes ${dead.flushes}, reconnects ${dead.reconnects})`);

    const live = fakeNc(true);
    const q = new LinkProbe({ wait });
    q.endpointOptions().onConnection(live);
    const alive = q.check();
    await elapse();
    assert((await alive) === "alive" && live.reconnects === 0, "probe: a socket that answers the PING is left alone (a slow JetStream ack is not a dead link)");

    const old = fakeNc(false);
    const s = new LinkProbe({ wait });
    s.endpointOptions().onConnection(old);
    const swapped = s.check();
    await settle();
    s.endpointOptions().onConnection(fakeNc(true));
    await elapse();
    assert((await swapped) === "closed" && old.reconnects === 0, "probe: a connection replaced while the PING waited is not reconnected again");

    let threw = "";
    await new LinkProbe({ wait }).check().catch((e: Error) => (threw = e.message));
    assert(/never handed a connection/.test(threw), "probe: an endpoint built without the probe's onConnection fails LOUD");
    assert(isAckTimeout(timeout()) && !isAckTimeout(new Error("permission denied")), "probe: only an ack timeout triggers it");

    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
    assert(/\.\.\.linkProbe\.endpointOptions\(\)/.test(src) && /isAckTimeout\(err\)\) void linkProbe\.check\(\)/.test(src), "probe: chat's endpoint hands its connections to the probe, and a timed-out send runs it");
    assert(/e\.on\("transport", \(st: \{ connected: boolean \}\) => st\.connected && outboxRef\?\.kick\(\)\)/.test(src), "probe: chat kicks the outbox on the transport-up EVENT (the 1s tick misses a forced reconnect)");
  }

  {
    // The publish itself: the same subject + payload cotal's unicast/multicast use, msgID = our id.
    const published: { subject: string; data: string; msgID: string }[] = [];
    const ep = {
      space: "test",
      card: { id: "you_owner.you", name: "you" },
      // cotal ≥0.192 keeps the JetStream client on the endpoint's private `conn` state (src/mesh-publish.ts jsOf).
      conn: { js: { publish: async (subject: string, data: string, o: { msgID: string }) => (published.push({ subject, data, msgID: o.msgID }), { seq: published.length, duplicate: published.length > 1 }) } },
    };
    const m = draftDm(ep, "agent_owner.kit", "status");
    await publishDraft(ep, m);
    const ack = await publishDraft(ep, m);
    assert(published.length === 2 && published[0].msgID === m.id && published[1].msgID === m.id && published[0].data === published[1].data, "publish: a retry re-publishes the identical message under the same msgID");
    assert(published[0].subject === unicastSubject("test", "agent_owner", "kit", "you_owner", "you") && ack.duplicate, "publish: on cotal's own DM subject, and the broker's duplicate flag comes back");
    const post = draftPost(ep, "general", "hi all");
    await publishDraft(ep, post);
    assert(published[2].subject === chatSubject("test", "you_owner", "you", "general") && JSON.parse(published[2].data).channel === "general", "publish: a channel post goes on cotal's chat subject");
    let threw = "";
    try {
      await publishDraft({ space: "test", card: ep.card }, m);
    } catch (e) {
      threw = (e as Error).message;
    }
    assert(/needs a new hook/.test(threw), "publish: an endpoint without cotal's private `js` fails LOUD (a cotal bump renamed it)");
    const { classifyEndpointError } = await import("../src/conn-state.ts");
    try {
      await publishDraft({ space: "test", card: ep.card, conn: {} } as never, m);
    } catch (e) {
      threw = (e as Error).message;
    }
    assert(/reconnecting/.test(threw) && classifyEndpointError(new Error(threw)) === "transient", "publish: cotal's rebuild window (js unset) is a transient, retried failure");
  }
}

// Status flips live in the footer, not the transcript (team2027, 2026-10-27).
{
  const { peerStatusTag } = await import("../src/chat.ts");
  const roster = (st: string) => [
    { card: { id: "me", name: "you" }, status: "idle" },
    { card: { id: "old", name: "2027-intern" }, status: "offline" },
    { card: { id: "new", name: "2027-intern" }, status: st },
    { card: { id: "k", name: "kit" }, status: "working" },
  ];
  const flips = ["idle", "working", "idle", "working", "idle"].map((st) => peerStatusTag("2027-intern", roster(st), "me")!.text);
  assert(eq(flips, ["2027-intern ● online", "2027-intern ● working", "2027-intern ● online", "2027-intern ● working", "2027-intern ● online"]), `footer: the target's live status, flip by flip, over a stale offline record (got ${JSON.stringify(flips)})`);
  assert(peerStatusTag("ghost", roster("idle"), "me")!.text === "ghost ○ offline", "footer: a target with no record reads offline");
  assert(peerStatusTag("ghost", roster("idle"), "me", () => true, { connected: true, absent: true })!.text === "ghost ✕ not found", "footer: a name the roster never had is NOT FOUND, never offline");
  assert(peerStatusTag("sleepy", roster("idle"), "me", () => true, { connected: true, absent: "folder gone" })!.text === "sleepy ✕ folder gone", "footer: a registered agent whose folder is gone says that, not \"not found\"");
  assert(peerStatusTag("2027-intern", roster("idle"), "me", () => true, { connected: false })!.text === "2027-intern ◌", "footer: a roster read over a link that is down now says nothing about the agent — a loader, never a green dot");
  assert(peerStatusTag(undefined, roster("working"), "me")!.text === "2027-intern, kit working", "footer: all-chat mode summarises who is working");
  assert(peerStatusTag(undefined, roster("working"), "me", (n) => n === "kit")!.text === "kit working", "footer: … only peers the session's filter shows");
  assert(peerStatusTag(undefined, roster("idle").map((p) => ({ ...p, status: "idle" })), "me") === undefined, "footer: nobody working → nothing");
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  const handler = src.slice(src.indexOf('const onPresence = '), src.indexOf("// Tab-complete `@name` mentions"));
  assert(handler.length > 0 && !/statusBadge\(ev\.presence\.status\)/.test(handler) && /setReceipt\(/.test(handler), "footer: the presence handler only updates the receipt slot — no line per status flip");
}

// Startup runs ensure() beside the inbox + endpoint; a failure anywhere releases what the others got.
{
  const { concurrentStartup } = await import("../src/chat-startup.ts");
  const { CHAT_STARTUP_COMMANDS } = await import("../src/chat.ts");
  const tick = () => new Promise((r) => setTimeout(r, 5));
  /** One scripted startup: which step fails, and when ensure() signals the mesh. Returns the event log. */
  async function run(o: {
    ensureFails?: "before" | "after";
    inboxFails?: boolean;
    epFails?: boolean;
    noSignal?: boolean;
    releaseFails?: boolean;
    abortAt?: "beforeMeshUp" | "midProvision" | "betweenInboxAndEndpoint" | "afterEndpoint";
  }) {
    const log: string[] = [];
    let error: string | undefined;
    let errorName: string | undefined;
    let got: unknown;
    const ac = new AbortController();
    try {
      const r = await concurrentStartup<string, string>({
        signal: ac.signal,
        ensure: async (meshUp) => {
          log.push("ensure:start");
          await tick();
          if (o.abortAt === "beforeMeshUp") ac.abort();
          if (o.ensureFails === "before") throw new Error("ensure boom");
          if (!o.noSignal) meshUp();
          await tick(); // the manager + mailbox steps, while the chain runs
          await tick();
          log.push("ensure:end");
          if (o.ensureFails === "after") throw new Error("ensure boom");
        },
        prepareInbox: async () => {
          log.push("inbox:prepare");
          return {
            release: async () => {
              log.push("inbox:release");
              if (o.releaseFails) throw new Error("release boom");
            },
            provision: async () => {
              log.push("inbox:provision");
              if (o.abortAt === "midProvision") ac.abort();
              await tick();
              if (o.inboxFails) throw new Error("inbox boom");
              if (o.abortAt === "betweenInboxAndEndpoint") ac.abort();
              log.push("inbox:provisioned");
              return "INBOX";
            },
          };
        },
        startEndpoint: async (i) => {
          log.push(`ep:start:${i}`);
          await tick();
          if (o.epFails) throw new Error("ep boom");
          if (o.abortAt === "afterEndpoint") ac.abort();
          return "EP";
        },
        stopEndpoint: async (e) => void log.push(`ep:stop:${e}`),
        report: (m) => log.push(`report:${m}`),
        onPhase: (p) => log.push(`phase:${p}`),
      });
      got = { inbox: r.inbox, endpoint: r.endpoint };
    } catch (e) {
      error = (e as Error).message;
      errorName = (e as Error).name;
    }
    return { log, error, errorName, got };
  }
  const count = (log: string[], x: string) => log.filter((l) => l === x).length;
  {
    const r = await run({});
    assert(eq(r.got, { inbox: "INBOX", endpoint: "EP" }) && r.error === undefined, "startup: all ok → the inbox and the endpoint, nothing released");
    assert(r.log.indexOf("inbox:provision") < r.log.indexOf("ensure:end"), `startup: the inbox opens WHILE ensure() is still running (${r.log.join(" ")})`);
    assert(!r.log.some((l) => /release|stop/.test(l)), "startup: …and a success releases nothing");
    assert(r.log.indexOf("inbox:prepare") < r.log.indexOf("inbox:provision"), "startup: the inbox's release is registered (prepare) before provisioning dials");
    assert(eq(r.log.filter((l) => l.startsWith("phase:")), ["phase:inbox", "phase:endpoint"]), "startup: onPhase names the slow step (inbox, then endpoint)");
  }
  {
    const r = await run({ ensureFails: "before" });
    assert(r.error === "ensure boom" && eq(r.log, ["ensure:start"]), `startup: ensure() fails before the mesh is up → nothing opened, its error thrown (${r.log.join(" ")})`);
  }
  {
    const r = await run({ ensureFails: "after" });
    assert(r.error === "ensure boom", "startup: ensure() fails after the chain started → ensure's error is the one thrown");
    assert(r.log.includes("ep:stop:EP") && r.log.includes("inbox:release"), `startup: …and the endpoint is stopped and the inbox retired (${r.log.join(" ")})`);
    assert(r.log.indexOf("ep:stop:EP") < r.log.indexOf("inbox:release"), "startup: …endpoint first, then its inbox durables");
  }
  {
    const r = await run({ epFails: true });
    assert(r.error === "ep boom" && r.log.includes("inbox:release") && !r.log.some((l) => l.startsWith("ep:stop")), `startup: the endpoint fails → the inbox is retired, the endpoint never counted as acquired (${r.log.join(" ")})`);
  }
  {
    const r = await run({ inboxFails: true });
    assert(r.error === "inbox boom" && count(r.log, "inbox:release") === 1 && !r.log.some((l) => /stop|ep:start/.test(l)), `startup: provisioning fails → its error, and whatever it half-made is retired once (${r.log.join(" ")})`);
  }
  {
    const r = await run({ ensureFails: "after", epFails: true });
    assert(r.error === "ensure boom" && r.log.includes("inbox:release"), "startup: both fail → ensure's error (it names the cause), the inbox still retired");
  }
  {
    const r = await run({ ensureFails: "after", releaseFails: true });
    assert(r.error === "ensure boom" && r.log.some((l) => /^report:✕ couldn't retire this attempt's inbox: release boom/.test(l)), `startup: a failed release is reported, never swallowed, never replaces the cause (${r.log.join(" ")})`);
  }
  {
    const r = await run({ noSignal: true });
    assert(eq(r.got, { inbox: "INBOX", endpoint: "EP" }) && r.log.indexOf("inbox:provision") > r.log.indexOf("ensure:end"), "startup: an ensure() that never signals still opens the chain once it resolves");
  }
  // The quit-during-startup matrix: nothing in flight is interrupted, each release runs once, no
  // endpoint is started after the abort, and the caller gets an AbortError.
  {
    const r = await run({ abortAt: "beforeMeshUp" });
    assert(r.errorName === "AbortError" && !r.log.some((l) => /inbox|ep:/.test(l)), `abort before the mesh is up → the chain never starts (${r.log.join(" ")})`);
  }
  {
    const r = await run({ abortAt: "midProvision" });
    assert(r.errorName === "AbortError" && r.log.includes("inbox:provisioned") && count(r.log, "inbox:release") === 1 && !r.log.some((l) => l.startsWith("ep:")), `abort mid-provision → provisioning settles, no endpoint, released once (${r.log.join(" ")})`);
  }
  {
    const r = await run({ abortAt: "betweenInboxAndEndpoint" });
    assert(r.errorName === "AbortError" && !r.log.some((l) => l.startsWith("ep:")) && count(r.log, "inbox:release") === 1, `abort between inbox and endpoint → startEndpoint skipped, inbox released once (${r.log.join(" ")})`);
  }
  {
    const r = await run({ abortAt: "afterEndpoint" });
    assert(r.errorName === "AbortError" && count(r.log, "ep:stop:EP") === 1 && count(r.log, "inbox:release") === 1, `abort after the endpoint → endpoint stopped and inbox released, once each (${r.log.join(" ")})`);
  }
  {
    const r = await run({ abortAt: "midProvision", releaseFails: true });
    assert(r.errorName === "AbortError" && r.log.some((l) => /^report:✕ couldn't retire this attempt's inbox: release boom/.test(l)), "abort + a failing release → the failure is reported, the abort is what's thrown");
  }
  // The narrowed startup resolve must hold every command the wake gate sends on that handle.
  assert(eq([...CHAT_STARTUP_COMMANDS].sort(), ["despawn", "inspect", "ps", "spawn"]), "startup: the chat control resolves ps/spawn/inspect/despawn");
  const { readFileSync } = await import("node:fs");
  const addressing = readFileSync(new URL("../src/addressing.ts", import.meta.url), "utf8");
  const sent = new Set([...addressing.matchAll(/\bctl\.(\w+)\(/g)].map((m) => m[1]));
  const outside = [...sent].filter((op) => !(CHAT_STARTUP_COMMANDS as readonly string[]).includes(op));
  assert(outside.length === 0, `startup: every ctl.<op> addressing.ts sends is in the narrowed set (outside: ${outside.join(", ") || "none"})`);
}

// ── instant UI: the pure half (src/chat-boot.ts, src/chat-banner.ts, src/chat-consent.ts) ──────────
{
  const { lineNeedsMesh, DeferredQueue, bootLabel, slotText, loading, ok, failed, bootRetry, bootFailure } = await import("../src/chat-boot.ts");
  {
    // Operator, 2026-11-13: on a hotspot the chat line was node's raw TLS sentence.
    const tls = "Client network socket disconnected before secure TLS connection was established";
    const f = bootFailure("team2027", tls);
    assert(f.why === "can't reach team2027 (hung up)" && f.trace === tls, `bootFailure: a TLS handshake cut is "hung up", raw text kept for /conn (got ${JSON.stringify(f)})`);
    assert(bootRetry(tls, 1) === 5_000, "bootRetry: a TLS handshake cut retries by itself");
    const d = bootFailure("s", "paw: can't reach s …", { at: "h:4222", word: "no answer", hint: "the broker didn't answer", trace: "tcp ok · tls stalled" });
    assert(d.why === "can't reach s at h:4222 (no answer)" && d.trace === "the broker didn't answer · tcp ok · tls stalled", "bootFailure: a diagnosed connect keeps its where + word");
    const u = bootFailure("s", "paw: no agent named bob\nmore detail");
    assert(u.why === "no agent named bob" && u.trace === "more detail", "bootFailure: text no reason word fits stays as it is");
  }
  // A failed connect retries by itself when the network may answer next time (operator, 2026-11-10).
  const brokerDrop = 'paw: remote mesh "team2027" at tls://x:4222: the connect failed. … the peer closed the connection before any NATS INFO greeting';
  assert(bootRetry("timeout", 1) === 5_000 && bootRetry("timeout", 2) === 10_000 && bootRetry("timeout", 3) === 20_000, "bootRetry: a timeout retries at 5s, then doubles");
  assert(bootRetry("timeout", 9) === 60_000, "bootRetry: the wait is capped at 60s");
  assert(bootRetry(brokerDrop, 1) === 5_000 && bootRetry("error connecting - node provided an undefined error", 1) === 5_000 && bootRetry("getaddrinfo ENOTFOUND x", 1) === 5_000, "bootRetry: a dropped connect, a socket error and DNS retry");
  assert(bootRetry("Authorization Violation", 1) === undefined && bootRetry("permission denied for subscribe after timeout", 1) === undefined, "bootRetry: auth and permission never retry, even when the text mentions a timeout");
  assert(bootRetry("paw: no agent named bob", 1) === undefined, "bootRetry: an error that is not a network blip waits for /reconnect");
  assert(bootRetry("Authentication Timeout", 1) === 5_000 && bootRetry("AuthorizationError: Authentication Timeout", 1) === 5_000, "bootRetry: nats' Authentication Timeout is a stalled handshake — it retries");
  const local = ["/imgs", "/noimg", "/paste", "/nopaste", "/help", "/quit", "/exit", "quit", "exit", "/conn", "/reconnect", " /QUIT "];
  const mesh = ["hi", "@bob hi", "@bob", "#general hi", "!ls", "/who", "/ps", "/retry", "/dm bob hi", "exit now"];
  assert(local.every((l) => !lineNeedsMesh(l)), `lineNeedsMesh: local commands run at once (${local.filter((l) => lineNeedsMesh(l)).join(", ") || "all"})`);
  assert(mesh.every((l) => lineNeedsMesh(l)), `lineNeedsMesh: sends, names, channels, !cmd and other /cmds wait (${mesh.filter((l) => !lineNeedsMesh(l)).join(", ") || "all"})`);

  const q = new DeferredQueue<string, string>();
  q.push({ text: "one", pending: ["img1"], pastes: [], bang: false, at: 1 });
  q.push({ text: "@bob two", pending: [], pastes: ["p1"], stagedFor: "kit", bang: false, at: 2 });
  q.push({ text: "ls -la", pending: [], pastes: [], bang: true, at: 3 });
  assert(q.count === 3 && eq(q.unsentLines(), ["one", "@bob two", "!ls -la"]), "DeferredQueue: counts, and unsentLines is the full text (a `!` line keeps its `!`)");
  const drained = q.drain();
  assert(eq(drained.map((d) => d.text), ["one", "@bob two", "ls -la"]) && q.count === 0, "DeferredQueue: drain is FIFO and empties the queue");
  assert(eq(drained[0]!.pending, ["img1"]) && eq(drained[1]!.pastes, ["p1"]) && drained[1]!.stagedFor === "kit", "DeferredQueue: each line keeps the attachments staged for it");
  {
    // Replay takes ONE line at a time: a line queued while an earlier one is still running lands behind
    // it (never ahead), and whatever is left is still there for a quit to list.
    const r = new DeferredQueue<string, string>();
    r.push({ text: "a", pending: [], pastes: [], bang: false, at: 1 });
    r.push({ text: "b", pending: [], pastes: [], bang: false, at: 2 });
    const order: string[] = [];
    for (let it = r.shift(); it; it = r.shift()) {
      order.push(it.text);
      if (it.text === "a") r.push({ text: "typed during a", pending: [], pastes: [], bang: false, at: 3 });
      if (it.text === "b") assert(eq(r.unsentLines(), ["typed during a"]), "DeferredQueue: mid-replay, the not-yet-run lines are still listed for a quit");
    }
    assert(eq(order, ["a", "b", "typed during a"]) && r.count === 0, "DeferredQueue: shift-replay keeps typed order, including lines queued during the replay");
  }

  // Replay semantics, modelled on chat's handler: typed-time `@name` switches for the lines after it.
  {
    let target = "kit";
    const sent: string[] = [];
    for (const line of ["plain", "@bob x", "plain again"]) {
      if (line.startsWith("@")) {
        const [to, ...rest] = line.slice(1).split(" ");
        target = to!;
        if (rest.length) sent.push(`${target}:${rest.join(" ")}`);
      } else sent.push(`${target}:${line}`);
    }
    assert(eq(sent, ["kit:plain", "bob:x", "bob:plain again"]), `replay [plain, @bob x, plain] → kit, bob, bob (got ${sent.join(", ")})`);
  }

  const st = { dim: (s: string) => `<d>${s}</d>`, red: (s: string) => `<r>${s}</r>` };
  assert(slotText(loading(), String, st) === "<d>◌</d>" && slotText(ok(5), (v) => `v${v}`, st) === "v5" && slotText(failed("down"), String, st) === "<r>✕ down</r>", "slotText: loader / value / red ✕");
  assert(bootLabel("mesh", 2300) === "◌ starting mesh 2s" && bootLabel("inbox", 0) === "◌ opening inbox 0s" && bootLabel("endpoint", 999) === "◌ connecting 0s", "bootLabel: what is loading, with seconds counting up");
  assert(bootLabel("agent", 4000, "kit") === "◌ waking kit 4s" && bootLabel("roster", 1000, "kit") === "◌ looking for kit 1s", "bootLabel: the agent steps name it");
  assert(bootLabel("failed", 0).startsWith("✕ not connected") && bootLabel("ready", 0) === "", "bootLabel: failed says how out; ready says nothing");
  const { failedLabel } = await import("../src/chat-boot.ts");
  assert(failedLabel(35_000, { attempt: 3, inMs: 20_000 }) === "✕ unreachable 35s · retry 3 in 20s" && failedLabel(5_000) === "✕ unreachable 5s · /reconnect", "failedLabel: the footer counts the outage and the next self-retry; without one it names /reconnect");
  assert(bootRetry("connect ECONNREFUSED 127.0.0.1:4222", 1) === 5_000 && bootRetry("paw: can't reach x at tls://h:1 — connection refused: nothing listens there", 1) === 5_000, "bootRetry: a refused connect (broker down) retries like a hung-up one — same situation, same behaviour");
  assert(bootRetry("paw: the mesh x rejected our credentials — …", 1) === undefined, "bootRetry: rejected credentials never retry");
}

{
  const { peerStatusTag, shouldFollowDm } = await import("../src/chat.ts");
  assert(eq(peerStatusTag("kit", undefined, undefined), { text: "kit ◌", status: "loading" }), "footer: an unread roster → the target is LOADING, never offline");
  assert(peerStatusTag(undefined, undefined, undefined) === undefined, "footer: an unread roster with no target says nothing");
  const base = { from: "evals", curName: "research", typed: "", held: 0, staged: 0, historical: false, ageMs: 1000 };
  assert(shouldFollowDm(base) && !shouldFollowDm({ ...base, holding: true }), "follow: a DM never retargets while queued lines wait to replay (holding)");
}

{
  const { renderBanner, paintedRows, canRepaintInPlace, PLAIN } = await import("../src/chat-banner.ts");
  const { loading, ok, failed } = await import("../src/chat-boot.ts");
  const agent = (o: Record<string, unknown> = {}) => ({ mode: "agent" as const, space: "s", remote: true, agent: "kit", where: "", status: loading<string>(), machine: loading<string | undefined>(), info: loading<{ model: string; context: string } | undefined>(), only: false, bang: true, ...o });
  const loadingText = renderBanner(agent(), PLAIN);
  const rows = (t: string) => t.split("\n").filter((l) => l.trim());
  assert(/^     kit · mesh s \(remote\)$/m.test(loadingText) && !/◌|model|context|status:/.test(loadingText), `banner: identity only while loading — the prompt carries the loader; nothing unknown gets a row (got ${JSON.stringify(loadingText)})`);
  assert(rows(loadingText).length === 3, `banner: 3 rows while loading — title, agent · mesh, keys hint (got ${rows(loadingText).length})`);
  assert(!/offline|this machine|reusing|not running|idle|working/.test(loadingText), "banner: a loading banner fabricates nothing (no offline / this machine / status words)");
  const okText = renderBanner(agent({ status: ok(undefined), machine: ok("mini"), info: ok({ model: "opus", context: "12k" }) }), PLAIN);
  assert(/kit · mesh s \(remote\) · on mini/.test(okText) && /model opus · context 12k/.test(okText) && !okText.includes("◌"), `banner: loaded fields show their values, no loader left (got ${JSON.stringify(okText)})`);
  const noInfo = renderBanner(agent({ status: ok("x"), machine: ok(undefined), info: ok(undefined) }), PLAIN);
  assert(!/model|· on/.test(noInfo) && /^     x$/m.test(noInfo), "banner: ok(undefined) machine/info omit the row; a status note is one dim row");
  const errText = renderBanner(agent({ status: failed("not in s"), machine: ok(undefined), info: failed("transcript unreadable") }), PLAIN);
  assert(/kit ✕ not in s · mesh s/.test(errText) && /✕ model: transcript unreadable/.test(errText), `banner: a failed field says ✕ and why, on the agent row (got ${JSON.stringify(errText)})`);
  const all = renderBanner({ mode: "all", space: "s", remote: false, room: "general", roster: loading() }, PLAIN);
  assert(/◌/.test(all) && !/no agents live yet/.test(all), "banner (--all): loading roster ≠ empty roster");
  assert(/2 live: a · b/.test(renderBanner({ mode: "all", space: "s", remote: false, room: "general", roster: ok(["a", "b"]) }, PLAIN)), "banner (--all): the live list once read");
  assert(/#ops · subscribed/.test(renderBanner({ mode: "channel", space: "s", remote: false, room: "ops" }, PLAIN)), "banner (#channel): names the channel");
  assert(/only kit · other agents' DMs stay in paw inbox/.test(renderBanner(agent({ only: true }), PLAIN)), "banner (@name): says it is filtered, in one dim row");
  assert(/\? keys · @name switches · \/quit/.test(okText) && !/drag an image|alt\+enter/.test(okText), "banner: the help block is behind `?`, not on every open");
  const { HELP_LINES } = await import("../src/chat-banner.ts");
  assert(HELP_LINES.some((l) => l.includes("end a line with \\)")) && !HELP_LINES.some((l) => l.includes("\\\\")), "help: a single `\\` continues a line, and the hint shows one backslash");

  assert(paintedRows("a\nb\n\n", 80) === 3, "paintedRows: lines + the blank one, cursor below");
  assert(paintedRows(`${"x".repeat(100)}\n`, 80) === 2 && paintedRows(`${"x".repeat(100)}\n`, 40) === 3 && paintedRows(`${"x".repeat(100)}\n`, 20) === 5, "paintedRows: a long line counts every row it wraps onto (80/40/20 cols)");
  assert(paintedRows(`${"🐾".repeat(30)}\n`, 40) === 2, "paintedRows: emoji are two columns wide");
  assert(paintedRows(`${"x".repeat(80)}\n`, 80) === 1, "paintedRows: a line exactly the width is one row");
  const can = { bannerIsLast: true, resizedSince: false, tty: true, chatView: true, picking: false, pasting: false, bannerRows: 20, promptRows: 2, screenRows: 40 };
  assert(canRepaintInPlace(can), "repaint in place: the banner is last, fits, nothing open");
  assert(!canRepaintInPlace({ ...can, bannerIsLast: false }) && !canRepaintInPlace({ ...can, resizedSince: true }) && !canRepaintInPlace({ ...can, screenRows: 22 }), "repaint in place: not after another entry, a resize, or when too tall");
  assert(!canRepaintInPlace({ ...can, picking: true }) && !canRepaintInPlace({ ...can, pasting: true }) && !canRepaintInPlace({ ...can, chatView: false }), "repaint in place: not with the picker/paste open or in another view");
}

{
  const { consentAnswer, PendingConsent, ARM_MS } = await import("../src/chat-consent.ts");
  const armed = 1000;
  assert(consentAnswer({ text: "y", startedAt: armed - 200, pasted: false, replay: false }, armed) === "message", "consent: a `y` started before the question was armed is a message");
  assert(consentAnswer({ text: "y", startedAt: armed + 100, pasted: true, replay: false }, armed) === "message", "consent: a pasted `y` never answers");
  assert(consentAnswer({ text: "yes", startedAt: armed + 100, pasted: false, replay: true }, armed) === "message", "consent: a replayed line never answers");
  assert(consentAnswer({ text: "y", startedAt: undefined, pasted: false, replay: false }, armed) === "message", "consent: a line with no known first key never answers");
  assert(consentAnswer({ text: " Yes ", startedAt: armed + 1, pasted: false, replay: false }, armed) === "yes", "consent: y/yes typed after arming → yes");
  assert(["n", "No", "", "  "].every((t) => consentAnswer({ text: t, startedAt: armed + 1, pasted: false, replay: false }, armed) === "no"), "consent: n/no/an empty Enter typed after arming → no");
  assert(consentAnswer({ text: "lo there", startedAt: armed + 1, pasted: false, replay: false }, armed) === "message" && consentAnswer({ text: "nah", startedAt: armed + 1, pasted: false, replay: false }, armed) === "message", "consent: any other line is a MESSAGE, never swallowed as no");
  let now = 0;
  const events: string[] = [];
  const host = {
    ask: (q: string, p: string) => events.push(`ask:${q}|${p}`),
    done: () => events.push("done"),
    now: () => now,
  };
  const pc = new PendingConsent(host);
  const answer = pc.consent("kit looks stuck (off the mesh). restart it? [y/N] ");
  assert(pc.open && /restart kit\? \[y\/N\]> /.test(events[0]!) && pc.prompt === "restart kit? [y/N]> ", "consent: asking sets the restart prompt, and exposes it while open (no draft is touched)");
  assert(!pc.offer({ text: "y", startedAt: 100, pasted: false, replay: false }), `consent: \`y\` at +100ms (< ${ARM_MS}ms) is not an answer — it stays a message`);
  assert(!pc.offer({ text: "hello there", startedAt: 400, pasted: false, replay: false }) && pc.open, "consent: an ordinary line after arming stays a message and the question stays open");
  assert(pc.open && pc.offer({ text: "y", startedAt: 400, pasted: false, replay: false }), "consent: `y` at +400ms answers");
  assert((await answer) === true && !pc.open && pc.prompt === undefined && events.includes("done"), "consent: …yes, and the prompt is released");
  const second = pc.consent("kit looks stuck. restart it? [y/N] ");
  pc.cancel();
  assert((await second) === false && !pc.open, "consent: quit/close answers no");
}

{
  const { lexChatArgs } = await import("../src/chat-preshell.ts");
  assert(eq(lexChatArgs(["@kit", "--space", "team2027"], "/x/repo"), { space: "team2027", label: "kit", mode: "agent", only: true }), "preshell lex: @name → filtered agent, --space read");
  assert(eq(lexChatArgs([], "/x/repo"), { label: "repo", mode: "agent", only: false }), "preshell lex: bare → this folder's basename");
  assert(eq(lexChatArgs(["--model", "opus", "."], "/x/repo"), { label: "repo", mode: "agent", only: false }), "preshell lex: a flag's value is never the target");
  assert(eq(lexChatArgs(["--space=team2027", "echoer"], "/x/repo"), { space: "team2027", label: "echoer", mode: "agent", only: false }), "preshell lex: --space=X is --space X (never the default space's frame)");
  assert(eq(lexChatArgs(["--model=opus", "@kit"], "/x/repo"), { label: "kit", mode: "agent", only: true }), "preshell lex: --flag=value is skipped whole");
  assert(lexChatArgs(["--all"], "/x").mode === "all" && lexChatArgs(["#ops"], "/x").label === "ops", "preshell lex: --all, #channel");
}

// ── is the target there? the files first, then the roster (src/chat-lookup.ts, src/chat-chooser.ts) ──
{
  const { mkdirSync, writeFileSync, mkdtempSync: mk } = await import("node:fs");
  const { checkChatTarget, localAgentFolder, otherSpaceHits, suggestNames, editDistance } = await import("../src/chat-lookup.ts");
  const { notFoundChooser, unreachableChooser, folderGoneChooser, chooserKey, renderChooser } = await import("../src/chat-chooser.ts");
  const { PLAIN } = await import("../src/chat-banner.ts");
  const home = mk(join(tmpdir(), "paw-lookup-"));
  const work = mk(join(tmpdir(), "paw-lookup-cwd-"));
  const persona = (space: string, name: string, cwd?: string) => {
    mkdirSync(join(home, "spaces", space, "personas"), { recursive: true });
    writeFileSync(join(home, "spaces", space, "personas", `${name}.md`), `---\nname: ${name}\n${cwd ? `pawCwd: ${cwd}\n` : ""}---\n`);
  };
  mkdirSync(join(work, "harbor"), { recursive: true });
  mkdirSync(join(work, "afolder"), { recursive: true });
  persona("lk", "harbor", join(work, "harbor"));
  persona("lk", "queue", join(work, "harbor"));
  persona("lk", "gone", join(work, "nowhere"));
  persona("lk", "orphan");
  writeFileSync(join(home, "spaces", "lk", "registry.v2"), "x\n");
  persona("other", "evals-intern", join(work, "harbor"));
  mkdirSync(join(home, "spaces", "remote2"), { recursive: true });
  writeFileSync(join(home, "spaces", "remote2", "peers.json"), JSON.stringify({ "id-1": { name: "fleet-bot", first: 1, last: 2 } }));

  // fast path: local-known paints the normal prompt; an unregistered name is "unknown" (looking…)
  assert(eq(checkChatTarget(["@harbor"], work, home, "lk"), { kind: "known", name: "harbor" }), "lookup: @name registered here (folder exists) → known");
  assert(eq(checkChatTarget(["@harbr"], work, home, "lk"), { kind: "unknown", name: "harbr" }), "lookup: an unregistered @name → unknown (the frame says it is looking)");
  assert(eq(checkChatTarget(["harbr", "--space", "lk"], work, home, "lk"), { kind: "unknown", name: "harbr" }), "lookup: a bare unregistered name → unknown");
  assert(eq(checkChatTarget(["@gone"], work, home, "lk"), { kind: "folder-gone", name: "gone", folder: join(work, "nowhere") }) && checkChatTarget(["@orphan"], work, home, "lk").kind === "unknown", "lookup: a persona with a missing folder is 'folder-gone' (named, never 'no agent'); no cwd: is unknown");
  assert(checkChatTarget(["afolder"], work, home, "lk").kind === "other" && checkChatTarget(["."], work, home, "lk").kind === "other" && checkChatTarget([], work, home, "lk").kind === "other", "lookup: a folder / . / no target is chat.ts's to resolve");
  for (const argv of [["--all"], ["#ops"], ["@x", "--fresh"], ["x", "--name", "y"], ["x", "--agent", "kit"], ["@getslash.co"], ["github:o/r"]])
    assert(checkChatTarget(argv, work, home, "lk").kind === "other", `lookup: ${argv.join(" ")} → painted as before`);
  // legacy (unmigrated) registry is read, never migrated
  mkdirSync(join(home, "spaces", "legacy"), { recursive: true });
  writeFileSync(join(home, "spaces", "legacy", "folders.json"), JSON.stringify({ [join(work, "harbor")]: "old-default" }));
  writeFileSync(join(home, "spaces", "legacy", "agents.json"), JSON.stringify({ "old-extra": join(work, "harbor") }));
  assert(localAgentFolder(home, "legacy", "old-default") === join(work, "harbor") && localAgentFolder(home, "legacy", "old-extra") === join(work, "harbor"), "lookup: an unmigrated folders.json/agents.json still counts");
  writeFileSync(join(home, "spaces", "legacy", "agents.json"), "{nope");
  let threw = "";
  try {
    localAgentFolder(home, "legacy", "nobody");
  } catch (e) {
    threw = (e as Error).message;
  }
  assert(/agents\.json is corrupt/.test(threw), "lookup: a corrupt legacy registry fails loud (the pre-shell then paints today's frame)");
  // speed: the fast path is ~ms, nowhere near the 100ms budget
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) checkChatTarget(["@harbr"], work, home, "lk");
  const per = (performance.now() - t0) / 100;
  assert(per < 10, `lookup: the files-only check takes ${per.toFixed(3)}ms (budget 100ms)`);

  // suggestions: same-modulo-punctuation, prefix, substring, then a typo or two
  const pool = ["harbor", "harbor-ea", "queue", "queue-ea", "getslash-co", "evals", "web"];
  assert(eq(suggestNames("harbr", pool), ["harbor", "harbor-ea"]), `suggest: a dropped letter → harbor first (${suggestNames("harbr", pool).join(",")})`);
  assert(eq(suggestNames("qeueu", pool), ["queue", "queue-ea"]), "suggest: a transposition is one edit (the exact-length hit first)");
  assert(eq(suggestNames("queue", pool), ["queue", "queue-ea"]), "suggest: exact, then the prefix");
  assert(eq(suggestNames("getslash.co", pool), ["getslash-co"]), "suggest: punctuation-insensitive");
  assert(eq(suggestNames("q", pool), []) && eq(suggestNames("zzzzzz", pool), []), "suggest: a 1-2 char token or nothing close → nothing");
  assert(editDistance("abc", "acb") === 1 && editDistance("kitten", "sitting") === 3, "suggest: OSA distance");

  // another space: a persona there, or a peer on its mesh's ledger
  assert(eq(otherSpaceHits(home, "evals-intern", "lk"), [{ space: "other", how: "registered" }]), "elsewhere: a persona in another local space");
  assert(eq(otherSpaceHits(home, "fleet-bot", "lk"), [{ space: "remote2", how: "seen" }]), "elsewhere: a peer seen on another space's mesh (peers.json)");
  assert(eq(otherSpaceHits(home, "harbor", "lk"), []) && eq(otherSpaceHits(home, "harbor", "other"), [{ space: "lk", how: "registered" }]), "elsewhere: the current space is excluded");

  // the chooser
  const ch = notFoundChooser({ name: "harbr", space: "lk", suggestions: ["harbor"], elsewhere: [{ space: "other", how: "registered" }] });
  assert(eq(ch.options.map((o) => o.choice.kind), ["space", "switch", "quit"]), "chooser: the same name in another space, then suggestions, then quit (no mode switch inside a typo fix)");
  assert(ch.options.every((o) => !/fresh|create/i.test(o.label)), "chooser: no option creates an agent");
  const rows = renderChooser(ch, PLAIN);
  assert(/^✕ no agent harbr in lk — it's in other$/.test(rows[0]!) && rows.some((r) => /▸ 1 open harbr in other$/.test(r)) && rows.some((r) => /2 harbor$/.test(r)) && /^    ↑↓ enter · esc quits · paw chat --fresh <folder> makes a new agent$/.test(rows.at(-1)!), `chooser: says what is wrong once, marks the selection, one key line naming --fresh as text only (got ${JSON.stringify(rows)})`);
  assert(!rows.some((r) => /any other key|@harbor/.test(r)), "chooser: bare names, and nothing about keys that just pass through");
  assert(chooserKey(ch, "\x1b[B").sel === 1 && chooserKey(ch, "\x1b[A").sel === 2 && chooserKey({ ...ch, sel: 2 }, "\x1b[B").sel === 0, "chooser keys: ↓/↑ move and wrap");
  assert(eq(chooserKey(ch, "\r").pick, { kind: "space", name: "harbr", space: "other" }) && eq(chooserKey({ ...ch, sel: 1 }, "\r").pick, { kind: "switch", name: "harbor" }), "chooser keys: Enter picks the selection");
  const typo = notFoundChooser({ name: "harbr", space: "lk", suggestions: ["harbor"], elsewhere: [] });
  assert(typo.title[0] === "✕ no agent harbr in lk — did you mean:" && typo.options[0]!.label === "harbor", "chooser: nothing elsewhere → the near-miss heads the list");
  assert(eq(chooserKey(ch, "3").pick, { kind: "quit" }) && chooserKey(ch, "9").pick === undefined, "chooser keys: a number picks that row; one past the end does nothing");
  assert(eq(chooserKey(ch, "\x1b").pick, { kind: "quit" }) && eq(chooserKey(ch, "\x03").pick, { kind: "quit" }), "chooser keys: Esc and Ctrl-C quit");
  assert(chooserKey(ch, "@").pass === true && chooserKey(ch, "h").pass === true && chooserKey(ch, "\x15").pass === true, "chooser keys: anything else closes it and reaches the input");
  const none = notFoundChooser({ name: "zz9", space: "lk", suggestions: [], elsewhere: [] });
  assert(!/did you mean/.test(none.title[0]!) && eq(none.options.map((o) => o.choice.kind), ["quit"]), "chooser: nothing close → no invented suggestion");
  const un = unreachableChooser({ name: "harbr", space: "lk" });
  assert(un.title[0] === "✕ not connected — can't check harbr in lk" && eq(un.options.map((o) => o.choice.kind), ["retry", "quit"]) && !/--fresh/.test(renderChooser(un, PLAIN).at(-1)!), "chooser: an unread roster says it couldn't check — never 'not found', no --fresh hint on a dead mesh");
  const gone = folderGoneChooser({ name: "sleepy", folder: "/tmp/gone" });
  assert(gone.title[0] === "✕ sleepy is registered here but its folder is gone: /tmp/gone" && /paw rm sleepy/.test(gone.title[1]!) && eq(gone.options.map((o) => o.choice.kind), ["quit"]), "chooser: a registered agent whose folder is gone names the folder and the fix");
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
}

// ── the chooser is wired: settle on the roster, refuse queued lines, open after the replay ──────────
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  const boot = src.slice(src.indexOf("async function boot(): Promise<void> {"), src.indexOf("// ── one way out"));
  assert(boot.indexOf("await replayDeferred();") < boot.indexOf("presentLookup();"), "chat: queued lines are refused (kept) BEFORE the chooser opens — never sent to a choice");
  const settle = src.slice(src.indexOf("async function settleLookup("), src.indexOf("function presentLookup("));
  assert(settle.indexOf('lookup = "unreachable"') < settle.indexOf('lookup = "absent"') && /if \(!rosterSeen\)/.test(settle), "chat: an unread roster is 'unreachable', checked before 'absent'");
  assert(/if \(chooser && chooserTakes\(/.test(src), "chat: the chooser takes its keys before readline sees them");
}

// ── the remote inbox's cleanup ledger (src/human-inbox.ts) ───────────────────────────────────────
{
  const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
  const { writeLedger, readLedger, sweepOrphanInboxes, inboxLedgerDir } = await import("../src/human-inbox.ts");
  const { existsSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const space = "ledgertest";
  writeRemoteMesh({ space, server: "tls://127.0.0.1:9", root: process.env.PAW_HOME as string, ts: new Date().toISOString() });
  writeLedger(space, "uiddead", { pid: 999_999, server: "tls://127.0.0.1:9", channels: ["ops"], startedAt: 1 });
  writeLedger(space, "uidlive", { pid: 4242, server: "tls://127.0.0.1:9", channels: [], startedAt: 2 });
  writeLedger(space, "uidmine", { pid: process.pid, server: "tls://127.0.0.1:9", channels: [], startedAt: 3 });
  assert(eq(readLedger(space).map((l) => l.uid).sort(), ["uiddead", "uidlive", "uidmine"]), "ledger: entries are written atomically and read back");
  const retired: string[] = [];
  const r = await sweepOrphanInboxes(space, (pid) => pid === 4242, async (_s, server, uid, channels) => {
    retired.push(`${uid}@${server}#${channels.join(",")}`);
    const { rmSync } = await import("node:fs");
    rmSync(join(inboxLedgerDir(space), `${uid}.json`));
  });
  assert(eq(retired, ["uiddead@tls://127.0.0.1:9#ops"]) && eq(r.retired, ["uiddead"]) && eq(r.skipped.sort(), ["uidlive", "uidmine"]), "sweep: a dead pid's inbox is retired (its server + channels); a live one and our own are skipped");
  assert(!existsSync(join(inboxLedgerDir(space), "uiddead.json")) && existsSync(join(inboxLedgerDir(space), "uidlive.json")), "sweep: the retired entry leaves the ledger, the live one stays");
  writeLedger(space, "uidbroken", { pid: 999_998, server: "tls://127.0.0.1:9", channels: [], startedAt: 4 });
  let threw = "";
  await sweepOrphanInboxes(space, () => false, async (_s, _v, uid) => {
    if (uid === "uidbroken") throw new Error("broker down");
  }).catch((e: Error) => (threw = e.message));
  assert(/uidbroken: broker down/.test(threw) && existsSync(join(inboxLedgerDir(space), "uidbroken.json")), "sweep: a failed retire is thrown (never swallowed) and its entry kept for the next sweep");
  // The release exists before provisioning dials: the ledger write precedes `provision` in prepareHumanInbox.
  const hi = readFileSync(new URL("../src/human-inbox.ts", import.meta.url), "utf8");
  const prep = hi.slice(hi.indexOf("  const lifecycleUid = mintLifecycleUid();", hi.indexOf("export async function prepareHumanInbox")));
  assert(prep.indexOf("writeLedger(space, lifecycleUid") < prep.indexOf("provision: async"), "prepare: the ledger entry is written before provisioning can start");
  const local = await sweepOrphanInboxes("nosuchremote", () => false, async () => {
    throw new Error("must not run");
  });
  assert(eq(local, { retired: [], skipped: [] }), "sweep: a local (open-mesh) space has nothing to retire");
}

// ── structure guards ─────────────────────────────────────────────────────────────────────────────
{
  const { readFileSync } = await import("node:fs");
  const { dirname, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const src = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  const code = src
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*|\/\*\*)/.test(l))
    .join("\n");
  // Every endpoint read goes through roster()/needEp(): a bare `ep.` would crash (or lie) before connect.
  const bare = [...code.matchAll(/(?<![\w.])ep\.(\w+)/g)].map((m) => m[1]);
  const allowed = new Set(["getRoster", "presenceView", "presenceWriteFailure", "stop", "card"]);
  const outside = bare.filter((m) => !allowed.has(m!));
  assert(outside.length === 0, `chat: no bare ep.<x> outside the guarded helpers (found: ${outside.join(", ") || "none"})`);
  // …and the few direct reads left are the guarded helpers themselves: roster(), the presence-quiet
  // predicate, the first-read latch and /conn (each checks `ep` first). A new one must be added here
  // on purpose.
  const direct = [...code.matchAll(/(?<![\w.])ep\.(getRoster|presenceView|presenceWriteFailure)\(/g)].length;
  assert(direct === 6, `chat: direct endpoint reads stay inside the guarded helpers (6 expected, found ${direct})`);
  // Listeners before the endpoint connects: every e.on/e.tap in startEndpoint precedes startResilient(e).
  const se = src.slice(src.indexOf("const startEndpoint = async"), src.indexOf("await startResilient(e);"));
  // An open restart question owns the prompt: every prompt goes through promptFor(), which shows it.
  const setPrompts = [...src.matchAll(/setPrompt\(([^)]*\)?)\)/g)].map((m) => m[1]);
  assert(setPrompts.length > 0 && setPrompts.every((a) => a === "promptFor()"), `chat: every setPrompt goes through promptFor() (found: ${[...new Set(setPrompts)].join(", ")})`);
  assert(/const promptFor = \(\): string => \{\s*(\/\/[^\n]*\n\s*)*if \(consent\.prompt\) return/.test(src), "chat: promptFor() returns the restart question first while it is open");
  // While the queue replays, every non-quit line joins it, and a DM can't retarget it.
  assert(/\(replaying && !quits\)/.test(src) && /holding = !ready \|\| replaying \|\|/.test(src), "chat: lines typed during the replay queue behind it; a DM mid-replay doesn't move the target");
  // A failed or stopped endpoint is forgotten whole — /reconnect never trusts a dead endpoint's roster.
  const drop = src.slice(src.indexOf("const dropEndpoint = (): void => {"), src.indexOf("const startEndpoint = async"));
  assert(/rosterSeen = false/.test(drop) && /ep = undefined/.test(drop) && /me = undefined/.test(drop) && /peerHold = new PresenceHold/.test(drop) && /if \(ep === x\.ep\) dropEndpoint\(\)/.test(src), "chat: stopping a startup endpoint resets ep/conn/me/rosterSeen/peerHold");
  // Banner deltas are skipped on redraw (the repainted banner already says them).
  assert(/e\.kind === "chat" && e\.bannerDelta && bannerEntry\) continue/.test(src), "chat: a redraw doesn't repeat banner field lines under the banner that now shows them");
  // The pre-shell arms its restore (exit + signals) first, then goes raw — so a Ctrl-C is a byte, never a
  // SIGINT that kills it between the two — and only then turns bracketed paste on, before the frame.
  const pre = readFileSync(new URL("../src/chat-preshell.ts", import.meta.url), "utf8");
  const paint = pre.slice(pre.indexOf("export function paintPreshell"));
  const [armAt, rawAt, pasteAt, frameAt] = ["holdTerminal();", "setRawMode(true)", "write(ENABLE_BRACKETED_PASTE)", "write(text + prompt)"].map((k) => paint.indexOf(k));
  assert(armAt > 0 && armAt < rawAt && rawAt < pasteAt && pasteAt < frameAt && /if \(pasteOn\) writeSync\(1, DISABLE_BRACKETED_PASTE\)/.test(pre) && /process\.on\("exit", restoreTerminal\)/.test(pre) && /"SIGINT", "SIGTERM", "SIGHUP"/.test(pre), "preshell: restore armed (exit + signals), then raw, then bracketed paste on — before the first key can be read, off on every way out");
  assert(/e\.on\("message", onMessage\)/.test(se) && /e\.on\("presence", onPresence\)/.test(se) && /tapOwnSubject\(e,/.test(se) && /attachConn\(e,/.test(se), "chat: message/presence/tap/conn listeners are attached BEFORE startResilient");
  // The plain-line branch never falls back to the room while a target is set.
  const plain = src.slice(src.indexOf("} else if (curName) {\n        // The sticky target."), src.indexOf("/** Run the queued lines"));
  assert(/✕ not sent to/.test(plain) && /sendPost\(room/.test(plain) && plain.indexOf("✕ not sent to") < plain.indexOf("sendPost(room"), "chat: a target that can't be reached refuses the line — #room only with no target");

  // Core-free first frame: walk the static import graph of the pre-shell, the banner, and bin/paw.ts above
  // its fast path. Any @cotal-ai/* there costs the ~200ms the pre-shell exists to hide.
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const importsOf = (file: string, text = readFileSync(file, "utf8")): string[] =>
    [...text.matchAll(/^import\s+(?!type\b)(?:[^"';]*?from\s+)?["']([^"']+)["']/gm)].map((m) => m[1]!);
  const walk = (entry: string, text?: string): string[] => {
    const seen = new Set<string>();
    const bad: string[] = [];
    const visit = (file: string, t?: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const spec of importsOf(file, t)) {
        if (spec.startsWith("@cotal-ai/") || spec.startsWith("@nats-io/")) bad.push(`${file.slice(root.length + 1)} → ${spec}`);
        else if (spec.startsWith(".")) visit(resolve(dirname(file), spec));
      }
    };
    visit(entry, text);
    return bad;
  };
  for (const f of ["src/chat-preshell.ts", "src/chat-banner.ts", "src/chat-boot.ts", "src/chat-consent.ts", "src/chat-lookup.ts", "src/chat-chooser.ts"]) {
    const bad = walk(resolve(root, f));
    assert(bad.length === 0, `core-free: ${f}'s import graph has no @cotal-ai/* (${bad.join(", ") || "clean"})`);
  }
  const bin = readFileSync(resolve(root, "bin/paw.ts"), "utf8");
  const above = bin.slice(0, bin.indexOf("// FAST PATH"));
  const binBad = walk(resolve(root, "bin/paw.ts"), above);
  assert(above.length > 0 && binBad.length === 0, `core-free: bin/paw.ts above the fast path imports no @cotal-ai/* (${binBad.join(", ") || "clean"})`);
  const { SHORT_FORMS } = await import("../src/dispatch.ts");
  assert(SHORT_FORMS.c === "chat" && /cmd === "chat" && process\.stdin\.isTTY && process\.stdout\.isTTY/.test(bin) && bin.indexOf("expandShortForm(raw[0])") < bin.indexOf("// FAST PATH"), "fast path: `paw c` reaches it too (short forms expand first)");
}

// The earlier block (src/chat-backlog.ts): what was said with the target before this chat.
{
  const { backlogSize, moreCount, withAgent, pickBacklog, earlierDivider, nothingEarlier, moreInsertAt, BACKLOG_DEFAULT, BACKLOG_WINDOW_MS } = await import("../src/chat-backlog.ts");
  const { entryVisible, History } = await import("../src/chat-views.ts");
  const { parseArgs } = await import("../src/chat.ts");
  const { CHAT_VALUE_FLAGS } = await import("../src/chat-lookup.ts");
  type FE = import("../src/feed.ts").Entry;
  const NOW = 1_800_000_000_000;
  const H = 3_600_000;
  const msg = (id: string, dir: "in" | "out", who: string, agoH: number, text = id): FE =>
    dir === "in" ? { id, from: who, text, ts: NOW - agoH * H, dir } : { id, from: "you", to: who, text, ts: NOW - agoH * H, dir };
  const conv: FE[] = [
    msg("a1", "out", "kit", 50),
    msg("a2", "in", "kit", 49),
    msg("b1", "in", "queue", 3),
    msg("a3", "out", "kit", 2),
    msg("a4", "in", "Kit", 1),
    msg("a5", "out", "UKITID", 0.5), // a recipient the stream couldn't name: matched by the target's id
    msg("a6", "in", "kit", 0.1),
  ];
  const none = (): boolean => false;
  const ids = (p: { entries: FE[] }) => p.entries.map((e) => e.id).join(",");

  assert(eq(backlogSize(undefined), { limit: BACKLOG_DEFAULT, windowMs: BACKLOG_WINDOW_MS }) && BACKLOG_DEFAULT === 20 && BACKLOG_WINDOW_MS === 24 * H, "backlog: default = last 20 within 24h");
  assert(eq(backlogSize("50"), { limit: 50 }) && eq(backlogSize("0"), { limit: 0 }), "backlog: --history N = last N, no window; 0 = off");
  for (const bad of ["-1", "x", "2.5", ""]) {
    let threw = false;
    try {
      backlogSize(bad);
    } catch {
      threw = true;
    }
    assert(threw, `backlog: --history ${JSON.stringify(bad)} fails loud`);
  }
  assert(moreCount("") === 20 && moreCount(" 5") === 5, "backlog: /more = 20, /more 5 = 5");
  {
    let threw = false;
    try {
      moreCount(" 0");
    } catch {
      threw = true;
    }
    assert(threw, "backlog: /more 0 fails loud");
  }
  assert(parseArgs(["@kit", "--history", "5"]).history === "5" && parseArgs(["@kit", "--history", "5"]).target === "@kit", "backlog: --history takes a value (never the target)");
  assert(CHAT_VALUE_FLAGS.has("--history"), "backlog: the pre-shell lexes --history N as a flag + value (its N is not the target)");

  assert(withAgent(msg("x", "in", "KIT", 1), "kit") && withAgent(msg("x", "out", "kit", 1), "Kit") && !withAgent(msg("x", "in", "queue", 1), "kit"), "backlog: both directions, case-insensitive, other agents out");
  assert(!withAgent(msg("x", "out", "UKITID", 1), "kit") && withAgent(msg("x", "out", "UKITID", 1), "kit", new Set(["UKITID"])), "backlog: an unnamed recipient counts only by the target's own id");

  const def = pickBacklog(conv, "kit", { ...backlogSize(undefined), now: NOW, shown: none, ids: new Set(["UKITID"]) });
  assert(ids(def) === "a3,a4,a5,a6" && def.older === 2, `backlog: default keeps the last 24h only, oldest first, and counts what is older (${ids(def)} · older ${def.older})`);
  const two = pickBacklog(conv, "kit", { limit: 2, now: NOW, shown: none });
  assert(ids(two) === "a4,a6" && two.older === 3, `backlog: --history 2 = the last two, no window (${ids(two)} · older ${two.older})`);
  const dedup = pickBacklog(conv, "kit", { limit: 10, now: NOW, shown: (id) => id === "a6" || id === "a3" });
  assert(ids(dedup) === "a1,a2,a4", `backlog: anything already on screen (live, sent, an earlier block) is skipped (${ids(dedup)})`);
  const more = pickBacklog(conv, "kit", { limit: 1, now: NOW, shown: none, before: conv[3]!.ts });
  assert(ids(more) === "a2" && more.older === 1, `backlog: /more reaches back past the oldest shown (${ids(more)})`);
  assert(pickBacklog(conv, "kit", { limit: 0, now: NOW, shown: () => { throw new Error("read"); } }).entries.length === 0, "backlog: --history 0 picks nothing (reads nothing)");
  {
    let threw = false;
    try {
      pickBacklog([{ from: "kit", text: "no id", ts: NOW, dir: "in" }], "kit", { limit: 5, now: NOW, shown: none });
    } catch (e) {
      threw = /no id/.test((e as Error).message);
    }
    assert(threw, "backlog: a row without an id fails loud (can't be deduped against live)");
  }
  assert(earlierDivider("kit", 3, 5, true) === "── earlier with kit · 3 messages in the last 24h · 5 older · /more ──", "backlog: the divider says count, span and how to reach further");
  assert(earlierDivider("kit", 1, 0, false) === "── earlier with kit · 1 message ──", "backlog: …singular, no window, nothing older");
  assert(/2 older · \/more/.test(nothingEarlier("kit", 2)) && nothingEarlier("kit", 0) === "(no earlier messages with kit)", "backlog: an empty block says so (never a silent blank)");

  type E = import("../src/chat-views.ts").Entry;
  const hist: E = { kind: "chat", text: "old", side: "peer", tight: false, historical: true };
  assert(entryVisible(hist, "chat", "kit", true) && !entryVisible(hist, "logs", "kit", true) && !entryVisible(hist, "logs", "kit", false) && !entryVisible(hist, "beads", "kit", true) && entryVisible(hist, "messages", "kit", true), "backlog: earlier entries show in the chat and messages views only");
  const h = new History();
  const a: E = { kind: "banner", text: "b\n" };
  const loader: E = { kind: "chat", text: "◌", side: "sys", tight: true, historical: true };
  const live: E = { kind: "chat", text: "live", side: "peer", tight: false };
  h.push(a);
  h.push(loader);
  h.push(live);
  const div: E = { kind: "chat", text: "── earlier ──", side: "sys", tight: true, historical: true };
  h.replace(loader, [div, hist]);
  assert(eq(h.entries.map((e) => ("text" in e ? e.text : e.kind)), ["b\n", "── earlier ──", "old", "live"]), "backlog: the block takes its loader's place — above anything that arrived live meanwhile");
  const older: E = { kind: "chat", text: "older", side: "you", tight: false, historical: true };
  h.insertAt(moreInsertAt(h.entries, (e) => e === div)!, [older]);
  assert(eq(h.entries.map((e) => ("text" in e ? e.text : e.kind)), ["b\n", "── earlier ──", "older", "old", "live"]), "backlog: /more puts older messages right under the agent's divider");
  assert(moreInsertAt(h.entries, () => false) === undefined, "backlog: no divider yet → /more starts a block of its own");

  // History is never news: the earlier block is read from the DM stream through chat-own.ts and placed
  // directly — it never goes through onMessage, so it can't follow, time a reply, or mark anything read.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  const body = src.slice(src.indexOf("function loadBacklog("), src.indexOf("\n  }\n", src.indexOf("function loadBacklog(")));
  assert(body.length > 200 && /readOwnConversation\(ep, space, server\)/.test(body), "backlog: chat reads it through chat-own.ts readOwnConversation (narrow creds on a remote space)");
  assert(!/advanceCursor|shouldFollowDm|awaiting\.|curName =|curId =|filter =/.test(body), "backlog: loading it never marks read, follows, answers an await or moves the target");
}

// ── the messages view's other-peer rows (src/chat-peers.ts, 2026-11-06) ──────────────────────────
{
  const { classifyPeer, peerIndent, peerRows, pickPeers, peerSummary, mergeByTs } = await import("../src/chat-peers.ts");
  const { displayWidth } = await import("../src/width.ts");
  const names = new Map([["K1", "kit"], ["K0", "kit"], ["B1", "bob"], ["ME", "you"]]);
  const o = { agent: "kit", agentIds: new Set(["K1", "K0"]), me: "ME", nameOf: (id: string) => names.get(id) };
  const m = (x: object) => ({ id: "m", ts: 1, ...x });
  assert(eq(classifyPeer(m({ from: { id: "K1", name: "kit" }, to: "B1" }), o), { from: "kit", to: "bob" }), "peers: kit → bob is other-peer traffic, recipient named from its id");
  assert(eq(classifyPeer(m({ from: { id: "B1", name: "bob" }, to: "K0" }), o), { from: "bob", to: "kit" }), "peers: bob → kit's OLD id still counts (every id it had)");
  assert(classifyPeer(m({ from: { id: "K1", name: "kit" }, channel: "events.local.K1" }), o) === undefined, "peers: the agent's events.* channel (ag-ui machine frames) is never shown as a message");
  assert(eq(classifyPeer(m({ from: { id: "C1", name: "cron" }, to: "K1" }), o), { from: "cron", to: "kit" }) && eq(classifyPeer(m({ from: { id: "O1", name: "office" }, to: "K1" }), o), { from: "office", to: "kit" }), "peers: cron and office DMs to kit count");
  assert(eq(classifyPeer(m({ from: { id: "K1", name: "kit" }, channel: "general" }), o), { from: "kit", to: "#general" }), "peers: kit's channel post counts, labelled #channel");
  assert(classifyPeer(m({ from: { id: "B1", name: "bob" }, channel: "general" }), o) === undefined, "peers: someone else's channel post is not kit's traffic");
  assert(classifyPeer(m({ from: { id: "K1", name: "kit" }, to: "ME" }), o) === undefined && classifyPeer(m({ from: { id: "ME", name: "you" }, to: "K1" }), o) === undefined, "peers: anything with you in it is the chat view's, not this");
  assert(classifyPeer(m({ from: { id: "B1", name: "bob" }, to: "X9" }), o) === undefined, "peers: bob → someone else is none of kit's business");
  assert(eq(classifyPeer(m({ from: { id: "K1", name: "kit" }, to: "ZZZZZZZZZZZZ" }), o), { from: "kit", to: "ZZZZZZZZ" }), "peers: an unnamed recipient stays its id (short) — never a guessed name");
  assert(classifyPeer({ from: { id: "K1", name: "kit" }, to: "B1" }, o) === undefined, "peers: a frame without an id is not placed");

  assert(peerIndent(80) === 4 && peerIndent(200) === 4 && peerIndent(10) === 4, "peers: indent = a fixed 4-column shift at every width");
  const plain = { dim: (x: string) => `<${x}>`, md: (t: string) => t.split("\n"), strip: (x: string) => x };
  const one = peerRows({ id: "1", ts: 1, from: "kit", to: "bob", text: "lgtm" }, { cols: 80, age: " (2m ago)", ...plain });
  assert(eq(one, [`<${" ".repeat(4)}kit → bob (2m ago): lgtm>`]), `peers: a short message is one row, indented right, dimmed (${JSON.stringify(one)})`);
  const multi = peerRows({ id: "2", ts: 1, from: "bob", to: "kit", text: "line one\nline two" }, { cols: 80, age: "", ...plain });
  assert(eq(multi, [`<${" ".repeat(4)}bob → kit:>`, `<${" ".repeat(6)}line one>`, `<${" ".repeat(6)}line two>`]), "peers: a multi-line body goes under the label, indented further");
  const wrapped = peerRows({ id: "3", ts: 1, from: "kit", to: "bob", text: "x".repeat(300) }, { cols: 60, age: "", ...plain, dim: (x: string) => x });
  assert(wrapped.length > 3 && wrapped.every((r) => displayWidth(r) <= 59 && r.startsWith(" ".repeat(4))), "peers: long rows wrap inside the indent and never reach the last column");
  // Drawn like a chat message (operator, 2026-11-10): agent tags in the label, words never split, the
  // label row's continuation hangs under the body pad, a bullet's continuation keeps its indent.
  const words = "started a Fable subagent reviewing the ownership check before any write and the data flow end to end";
  const tagged = peerRows({ id: "4", ts: 1, from: "kit", to: "bob", text: words }, { cols: 50, age: "", ...plain, dim: (x: string) => x, tag: (n: string) => `🐈 ${n}` });
  assert(tagged[0]!.startsWith("    🐈 kit → 🐈 bob: started"), `peers: the label carries the agents' tags like a chat header (${tagged[0]})`);
  assert(tagged.every((r) => displayWidth(r) <= 49) && tagged.slice(1).every((r) => r.startsWith("      ") && !r.startsWith("       ")), `peers: label-row continuations hang under the body pad (${JSON.stringify(tagged)})`);
  assert(tagged.map((r) => r.trim()).join(" ") === `🐈 kit → 🐈 bob: ${words}`, `peers: wrapping breaks between words, never inside one (${JSON.stringify(tagged)})`);
  const chan = peerRows({ id: "5", ts: 1, from: "kit", to: "#general", text: "hi" }, { cols: 80, age: "", ...plain, dim: (x: string) => x, tag: (n: string) => `🐈 ${n}` });
  assert(chan[0] === "    🐈 kit → #general: hi", `peers: a #channel recipient is not tagged (${chan[0]})`);
  const bullets = peerRows({ id: "6", ts: 1, from: "kit", to: "bob", text: `verdict:\n• blocker: ${words}` }, { cols: 50, age: "", ...plain, dim: (x: string) => x });
  assert(bullets[1] === "      verdict:" && bullets[2] === "      • blocker: started a Fable subagent" && bullets.slice(3).every((r) => r.startsWith("        ") && !r.startsWith("         ") && displayWidth(r) <= 49), `peers: a wrapped list item hangs under its text (${JSON.stringify(bullets)})`);

  const msgs = [10, 20, 30, 40].map((ts) => ({ id: `p${ts}`, ts, from: "kit", to: "bob", text: `t${ts}` }));
  const pk = pickPeers(msgs, { limit: 2, now: 45, windowMs: 30, shown: (id) => id === "p40" });
  assert(eq(pk.entries.map((e) => e.id), ["p20", "p30"]) && pk.older === 1, "peers: sized like the earlier block — last N within the window, minus what is on screen");
  assert(pickPeers(msgs, { limit: 0, now: 45, shown: () => false }).entries.length === 0, "peers: --history 0 loads none");
  assert(peerSummary("kit", 2, 1, true) === "── 2 messages between kit and other peers in the last 24h, indented right · 1 older not shown ──" && peerSummary("kit", 0, 0, true) === "(no messages between kit and other peers in the last 24h)", "peers: the summary says how many, and says so when there are none");

  type R = { t: string; ts?: number };
  const rows: R[] = [{ t: "banner" }, { t: "div" }, { t: "a", ts: 10 }, { t: "b", ts: 30 }, { t: "now" }, { t: "live" }];
  const merged = mergeByTs(rows, 2, 4, [{ t: "P25", ts: 25 }, { t: "P5", ts: 5 }, { t: "P99", ts: 99 }], (e) => e.ts);
  assert(eq(merged.map((e) => e.t), ["banner", "div", "P5", "a", "P25", "b", "P99", "now", "live"]), "peers: other-peer history merges by time between the earlier block's rows, before ── now ──");

  // Remote space (2026-11-06, operator's go): READ, through the operator-only `chat-peers` cred scoped
  // to the target's own subjects (check:remote asserts its grants) — no refusal, no `admin`, no dmHistory.
  const { readFileSync } = await import("node:fs");
  const own = readFileSync(new URL("../src/chat-own.ts", import.meta.url), "utf8");
  assert(!/aren't readable with this chat's credentials/.test(own), "peers: the remote refusal is gone");
  {
    const { createSpaceAuth, stripSpaceAuth, newIdentity } = await import("@cotal-ai/core");
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
    const rsp = "chattest-remote";
    const sroot = mkdtempSync(join(tmpdir(), "paw-chat-signer-"));
    mkdirSync(join(sroot, ".cotal", "auth"), { recursive: true });
    writeFileSync(join(sroot, ".cotal", "auth", "auth.json"), JSON.stringify(stripSpaceAuth(await createSpaceAuth(rsp))), { mode: 0o600 });
    writeRemoteMesh({ space: rsp, server: "tls://127.0.0.1:9", root: sroot, ts: new Date().toISOString() });
    const ownMod = await import("../src/chat-own.ts");
    const { signScopedCreds } = await import("../src/remote-creds.ts");
    const labels: string[] = [];
    let dmHistoryCalls = 0;
    const deps = {
      sign: (async (...a: Parameters<typeof signScopedCreds>) => (labels.push(a[1]), signScopedCreds(...a))) as typeof signScopedCreds,
      connect: (async () => {
        throw new Error("fake dial");
      }) as unknown as import("../src/chat-own.ts").PeerDeps["connect"],
    };
    const rEp = { card: { id: "local.UME" }, dmHistory: async () => (dmHistoryCalls++, []) } as unknown as Parameters<typeof ownMod.readPeerTraffic>[0];
    const kitId = `local.${newIdentity().id}`;
    const res = await ownMod.readPeerTraffic(rEp, rsp, "tls://127.0.0.1:9", "kit", new Set([kitId]), () => undefined, { deps }).then(() => "resolved", (e: Error) => e.message);
    assert(res === "fake dial" && eq(labels, ["chat-peers"]) && dmHistoryCalls === 0, `peers: a remote read signs a chat-peers cred and dials — never refuses, never the endpoint's dmHistory (${res}, ${labels.join(",")})`);
    const none = await ownMod.readPeerTraffic(rEp, rsp, "tls://127.0.0.1:9", "ghost", new Set(), () => undefined, { deps }).then(() => "resolved", (e: Error) => e.message);
    assert(/no mesh id is known for ghost/.test(none), `peers: a remote agent with no known id fails loud — ${none}`);
    rmSync(sroot, { recursive: true, force: true });
  }
  const tap = own.slice(own.indexOf("export function tapPeerTraffic("));
  assert(/if \(isRemoteSpace\(space\)\) return false;/.test(tap.slice(0, tap.indexOf("\n}\n"))), "peers: no space-wide tap on a remote space (the narrow tapAgentTraffic does it)");
  const chatSrc = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  const ens = chatSrc.slice(chatSrc.indexOf("function ensurePeers("), chatSrc.indexOf("\n  }\n", chatSrc.indexOf("function ensurePeers(")));
  assert(/if \(!showsPeers\(view\) \|\| !curName \|\| !interactive \|\| !ep\) return;/.test(ens) && /ensurePeerTap\(\)/.test(ens) && !/advanceCursor|shouldFollowDm|awaiting\.|curName =|curId =/.test(ens), "peers: remote reads too (keeping the live tap on the target); never marks read, follows, answers an await or moves the target");
  const ept = chatSrc.slice(chatSrc.indexOf("function ensurePeerTap("), chatSrc.indexOf("function retirePeerTap("));
  assert(/if \(peerTap\) retirePeerTap\(\)/.test(ept) && /catchUpPeers\(offAt - PEER_GAP_SLACK_MS, \[agent\]\)/.test(ept), "peers: a remote switch retires the old agent's tap, and coming back reads the time it was off back");
  assert(/retirePeerTap\(\);\n\s+await ep\?\.stop\(\)/.test(chatSrc), "peers: quitting retires the remote tap");
  assert(!/remotePeersNote/.test(chatSrc), "peers: no 'not readable' note on a remote chat any more");
  assert(/const noPast = remoteSpace && !Object\.values\(cachedLedger\(space\)\)/.test(ens) && /remoteNoPastIdsNote\(agent, space\)/.test(ens), "peers: a remote read with none of the agent's earlier ids known says so loudly (team2027: empty view while history had rows)");

  // Review fixes (2026-11-06).
  // Stale-id forwards: paw's forwarder re-sends a DM to an agent's dead id as a second copy (same
  // sender, id = forwardId(orig, live id)). Both copies are the agent's traffic — show one.
  const { forwardId } = await import("../src/forward-mark.ts");
  const { dropPairedPeerForwards, isPeerForwardOf } = await import("../src/chat-peers.ts");
  const orig = { id: "o1", ts: 5, from: "bob", to: "kit", text: "hi", fromId: "B1", toId: "K0" };
  const fwd = { id: forwardId("o1", "K1"), ts: 5, from: "bob", to: "kit", text: "hi", fromId: "B1", toId: "K1", forwardOf: "K0" };
  assert(isPeerForwardOf(fwd, orig) && !isPeerForwardOf({ ...fwd, id: "x" }, orig) && !isPeerForwardOf(fwd, { ...orig, toId: "K9" }), "peers: a forward pairs with its original exactly by id, never by text");
  assert(eq(dropPairedPeerForwards([orig, fwd]).map((m) => m.id), ["o1"]) && dropPairedPeerForwards([fwd]).length === 1, "peers: history drops a paired forward, keeps an unpaired one");
  const { peerMsg } = await import("../src/chat-own.ts");
  const fwdWire = { id: fwd.id, ts: 5, from: { id: "B1", name: "bob" }, to: "K1", parts: [{ kind: "text", text: `[paw: forwarded — this DM was sent to your previous instance (K0); reply to the sender as usual]` }, { kind: "text", text: "hi" }] };
  const pm = peerMsg(fwdWire as never, { from: "bob", to: "kit" });
  assert(pm.text === "hi" && pm.forwardOf === "K0" && pm.toId === "K1" && pm.fromId === "B1", "peers: a forward's row shows what the sender wrote, the note dropped, with the ids it pairs by");
  // Laid out at PAINT time: the same entry re-lays out at a new width (a resize redraws it).
  let width = 120;
  const lay = (p: import("../src/chat-peers.ts").PeerMsg) => peerRows(p, { cols: width, age: "", dim: (x: string) => x, md: (t: string) => [t], strip: (x: string) => x }).join("\n");
  const { Painter: PeerPainter } = await import("../src/chat-views.ts");
  const pp = new PeerPainter(() => "", (x) => x, "  ", () => false, lay);
  const longPeer: import("../src/chat-views.ts").Entry = { kind: "peer", agent: "kit", msg: { id: "w", ts: 1, from: "kit", to: "bob", text: "y".repeat(150) } };
  const wide = pp.paint(longPeer, "messages");
  width = 60;
  const narrow = pp.paint(longPeer, "messages");
  assert(narrow.split("\n").filter(Boolean).every((l: string) => l.length <= 59 && l.startsWith(" ".repeat(peerIndent(60)))) && wide !== narrow, "peers: a peer row is laid out at the width when painted — narrowing never overflows the indent");
  // Exact dedup: a channel post the tap placed is swapped for onMessage's line, never shown twice.
  assert(/if \(!swapPeerRowFor\(m\.id, line\)\) show\(line\)/.test(chatSrc), "peers: onMessage's channel line replaces a tapped row of the same id");
  // Tracked agents keep capturing; a tap gap is read back.
  assert(/for \(const agent of agents\.values\(\)\)/.test(chatSrc) && /catchUpPeers\(since\)/.test(chatSrc), "peers: every tracked agent is captured, target or not, and a tap gap is read back");
  // ctrl+z gives the terminal back before stopping.
  const tstp = chatSrc.slice(chatSrc.indexOf('r.on("SIGTSTP"'));
  assert(tstp.indexOf("MOUSE_OFF") < tstp.indexOf('process.kill(process.pid, "SIGSTOP")') && tstp.indexOf("MOUSE_OFF") > 0, "views: ctrl+z turns mouse reporting off before the process stops");
}

// An agent on ANOTHER machine that is offline (operator, 2026-11-11: "why do i need to see this error? i
// know it was teleported, i am trying to chat with it"): one short note, lines held until it is back.
{
  const { awayOfflineNote, heldLine, heldCell, backLine, HeldForReturn, ledgerHost } = await import("../src/chat-away.ts");
  const { AwayOfflineError, awayFromMark } = await import("../src/addressing.ts");
  const t = { name: "2027-intern", where: "ssh:mini", start: "ssh mini paw start 2027-intern --space team2027" };
  const note = awayOfflineNote(t);
  assert(note === "○ offline — what you type sends when it's back · start it: ssh mini paw start 2027-intern --space team2027", `away: the note is ONE problemLine with the exact start command (got ${note})`);
  assert(!/teleport|--back/.test(note), "away: the note never retells the teleport");
  assert(awayOfflineNote({ name: "x", where: "mini" }) === "○ offline — what you type sends when it's back · start it on mini", "away: no known transport → names the host, never a guessed command");
  assert(heldLine("2027-intern") === "◌ queued — sends when 2027-intern is back" && heldCell(2, "kit") === "◌ 2 waiting for kit", "away: queued line + footer cell wording");
  assert(backLine("kit", 0) === "kit is back" && /sending 2 lines/.test(backLine("kit", 2)) && /sending the line/.test(backLine("kit", 1)), "away: the back line counts what it sends");
  const h = new HeldForReturn();
  assert(h.hold("Kit", "one") === true && h.hold("kit", "two") === false && h.hold("bob", "b1") === true, "away: the queued line is said once per agent per absence");
  assert(h.count() === 3 && h.count("KIT") === 2, "away: held lines are counted per agent, case-insensitively");
  assert(eq(h.drain("kit"), ["one", "two"]) && eq(h.all(), [{ to: "bob", text: "b1" }]), "away: drain hands back that agent's lines in typed order, others stay");
  assert(h.hold("kit", "three") === true, "away: a new absence says its queued line again");
  const now = 10 * 24 * 3600_000;
  const ledger = { a: { name: "kit", first: 0, last: now - 1000, host: "Alekss-Mac-Mini.local" }, b: { name: "kit", first: 0, last: now - 5000, host: "old-box" }, c: { name: "Kit", first: 0, last: now - 8 * 24 * 3600_000, host: "ancient" }, d: { name: "bob", first: 0, last: now - 10 } };
  assert(ledgerHost(ledger, "KIT", now, 7 * 24 * 3600_000) === "Alekss-Mac-Mini.local", "away: the ledger's newest sighting in the window names the host");
  assert(ledgerHost(ledger, "bob", now, 7 * 24 * 3600_000) === undefined && ledgerHost(ledger, "nobody", now, 7 * 24 * 3600_000) === undefined, "away: a sighting without a host (or none) names no machine");
  const err = new AwayOfflineError("2027-intern", "team2027", { to: "ssh:mini", at: "2026-10-24T08:56:07.077Z" });
  assert(err instanceof Error && err.agent === "2027-intern" && err.where === "ssh:mini" && err.start === "ssh mini paw start 2027-intern --space team2027", "away: the gate's teleported refusal carries where + the start command as fields");
  assert(/was teleported to ssh:mini/.test(err.message) && /ssh mini paw start/.test(err.message), "away: CLI verbs still print the full refusal (dm/adopt/restart unchanged)");
  assert(eq(awayFromMark("x", "s", { to: "origin" }), { where: "the machine it came from", start: undefined }), "away: a marker paw can't dial has no start command");
  // chat wiring (source pins — the flow itself runs in check:chat-tty 23)
  const chatSrc = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  assert(/e instanceof AwayOfflineError\) targetAway =/.test(chatSrc), "away: chat reads the gate's typed refusal instead of printing it");
  assert(/heldAway\.hold\(curName, flush\(text, curName\)\)/.test(chatSrc), "away: a plain line to an offline away target is held, not refused");
  assert(/for \(const text of lines\) sendDm\(card\.name, card\.id, text\)/.test(chatSrc), "away: held lines go to the NEW id when it comes back");
  assert(/offline — was waiting for it/.test(chatSrc), "away: a quit prints held lines in full");
}

// chaos round 2, B3 `2-order` (seeds 123 and 4242): a THIS-machine target whose incarnation went offline mid-chat (a
// restart's bounce). Lines drafted to its dead id were re-sent by the forwarder in batches AFTER lines typed once the
// new incarnation joined. Now: held while it is down, flushed first; queued lines that never published re-addressed.
{
  const { targetDown, heldLine, PRESENCE_TTL_MS } = await import("../src/chat-away.ts");
  const { Outbox } = await import("../src/outbox.ts");
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  const now = 1_000_000;
  assert(targetDown({ status: "offline", ts: now - 100 }, true, now), "restart: an offline record (a despawn) is down");
  assert(targetDown({ status: "idle", ts: now - PRESENCE_TTL_MS - 1 }, true, now), "restart: no beat for a whole presence TTL on a current view (killed) is down");
  assert(!targetDown({ status: "idle", ts: now - PRESENCE_TTL_MS - 1 }, false, now), "restart: …but not on a view that is itself behind (the mesh dropped under chat)");
  assert(!targetDown({ status: "idle", ts: now - 1500 }, true, now) && !targetDown({ status: "working", ts: now - 100 }, true, now), "restart: a beating record is up");
  assert(!targetDown({ status: "asleep", ts: now - 60_000 }, true, now), "restart: asleep is not down — a DM is what wakes it");
  assert(!targetDown(undefined, true, now), "restart: no record says nothing (the lost/away paths decide)");
  assert(heldLine("s1", "paw start s1#beta") === "◌ queued — sends when s1 is back · start it: paw start s1#beta", "restart: a held line to a stopped local agent says how to start it");

  // Outbox.retarget: the queued lines move in place under their own ids; the head in flight stays.
  const sentTo: string[] = [];
  let release: (() => void) | undefined;
  const box = new Outbox<{ id: string; to: string }>({
    schedule: () => () => {},
    publish: (m) => {
      sentTo.push(`${m.id}>${m.to}`);
      return m.id === "a" ? new Promise<void>((res) => (release = res)) : Promise.resolve();
    },
    onEvent: () => {},
  });
  const a = box.submit("s1", { id: "a", to: "old" });
  const b = box.submit("s1", { id: "b", to: "old" });
  const c2 = box.submit("s1", { id: "c", to: "old" });
  await settle();
  const moved = box.retarget((m) => (m.to === "old" ? { ...m, to: "new" } : undefined));
  release!();
  await Promise.all([a, b, c2]);
  assert(moved === 2 && eq(sentTo, ["a>old", "b>new", "c>new"]), `restart: retarget re-addresses the queued lines in place, never the head in flight (got ${moved}, ${JSON.stringify(sentTo)})`);
  // s123 round 2: L67 had already been tried (a timed-out publish to the old id) and was retrying when the new incarnation
  // joined; left on the old id it landed there and arrived, forwarded, after L68. A retried head moves too, same id.
  {
    const tried: string[] = [];
    let fail = true;
    let wake: (() => void) | undefined;
    const box2 = new Outbox<{ id: string; to: string }>({
      schedule: (fn) => ((wake = fn), () => {}),
      random: () => 0,
      publish: (m) => {
        tried.push(`${m.id}>${m.to}`);
        if (fail) {
          fail = false;
          return Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }));
        }
        return Promise.resolve();
      },
      onEvent: () => {},
    });
    const p1 = box2.submit("s1", { id: "L67", to: "old" });
    await settle();
    const n = box2.retarget((m) => (m.to === "old" ? { ...m, to: "new" } : undefined));
    wake!();
    await p1;
    assert(n === 1 && eq(tried, ["L67>old", "L67>new"]), `restart: a line retrying after a timed-out attempt is re-addressed too, under its own id (got ${n}, ${JSON.stringify(tried)})`);
  }
  // Outbox.close (1010885373 round 3, B3 `4-unsent-arrived`): /quit listed 28 lines as not sent, then the link came back
  // during the teardown and the outbox sent them. After close nothing more goes; the head in flight is waited for.
  {
    const tried: string[] = [];
    let wake: (() => void) | undefined;
    let release: (() => void) | undefined;
    const box3 = new Outbox<{ id: string }>({
      schedule: (fn) => ((wake = fn), () => {}),
      random: () => 0,
      publish: (m) => {
        tried.push(m.id);
        return m.id === "L1" && tried.length === 1 ? Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" })) : new Promise<void>((res) => (release = res));
      },
      onEvent: () => {},
    });
    void box3.submit("s1", { id: "L1" });
    void box3.submit("s1", { id: "L2" });
    await settle();
    const inFlight = await box3.close(1000);
    wake?.();
    await settle();
    assert(inFlight === undefined && eq(tried, ["L1"]) && box3.pending().length === 2, `quit: a closed outbox attempts nothing more — its backoff never fires (tried ${JSON.stringify(tried)}, pending ${box3.pending().length})`);
    assert(box3.pending()[0].published === true, "quit: a line whose attempt timed out is marked published — it may have landed, never listed as not sent");
    // the head in flight: close waits for it, and reports it when it is still in flight after the wait
    const box4 = new Outbox<{ id: string }>({ schedule: (fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); }, publish: () => new Promise<void>((res) => (release = res)), onEvent: () => {} });
    void box4.submit("s1", { id: "A" });
    void box4.submit("s1", { id: "B" });
    await settle();
    const still = await box4.close(20);
    assert(still?.msg.id === "A", "quit: close reports the head still in flight when its wait ends");
    release!();
    await settle();
    assert(box4.pending().length === 1 && box4.pending()[0].msg.id === "B", "quit: the in-flight head that then lands settles; the line behind it never goes");
  }
  const chatSrc = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  assert(/const inFlight = await outbox\.close\(QUIT_INFLIGHT_MS\);\s*printUnsent\(draft, inFlight\);/.test(chatSrc), "quit: the outbox stops before chat lists what it did not send");
  assert(/targetDown\(findPeer\(curName\)[\s\S]{0,700}heldAway\.hold\(curName, flush\(text, curName\)\)/.test(chatSrc), "restart: a line to a target that is down is HELD, never drafted to the dead id");
  assert(/card\.id !== curId\) \{\s*curId = card\.id;\s*retargetQueued\(card\);/.test(chatSrc), "restart: a new incarnation re-addresses the lines still queued to the old one");
  assert(/msg: \{ \.\.\.o\.msg, to: card\.id \}/.test(chatSrc), "restart: a re-addressed line keeps its msg id (a landed earlier attempt makes it the broker's duplicate, never a second copy)");
  assert(/retargetQueued\(card\);\s*if \(curName\?\.toLowerCase\(\) === card\.name\.toLowerCase\(\)\) curId = card\.id;[\s\S]{0,300}for \(const text of lines\) sendDm/.test(chatSrc), "restart: cameBack re-addresses the queue, then flushes what was held — before any later line");
  assert(/away \|\| heldAway\.count\(curName\) \? findPeer\(curName\)/.test(chatSrc), "restart: a missed presence event flushes the held lines before the next typed line");
  assert(/sort\(\(a, b\) => b\.ts - a\.ts\);\s*return peers\.find\(\(p\) => presenceIsLive\(p\.status\)\)/.test(chatSrc), "restart: findPeer takes the NEWEST live record (a killed copy reads live beside its successor)");
}

// ── the draft is INPUT, not history (2026-11-17): source pins — the screens run in check:chat-draft ──
{
  const src = readFileSync(new URL("../src/chat.ts", import.meta.url), "utf8");
  /** The body of the chat()-level function that starts with `head` (up to its closing brace). */
  const fn = (head: string): string => {
    const at = src.indexOf(head);
    if (at < 0) throw new Error(`check:chat: ${head} is gone from src/chat.ts`);
    return src.slice(at, Math.min(...["\n  };\n", "\n  }\n"].map((end) => src.indexOf(end, at)).filter((i) => i >= 0)));
  };
  assert(!/heldEntries/.test(src), "draft: no held rows kept in the history to splice back out (heldEntries is gone)");
  for (const head of ["const holdLines = (", "const unholdLines = (", "function paintDraft("]) {
    const body = fn(head);
    assert(body.length > 100 && !/\bemit(Rows)?\(|\bshow\(|history\./.test(body), `draft: ${head.replace(/[ =(]+$/, "").replace(/^(const|function) /, "")} never prints into, or edits, the conversation`);
  }
  const line = fn("async function onLine(");
  assert((line.match(/history\.push\(/g) ?? []).length === 1 && /\{ kind: "sent", draft, ts: at \}/.test(line), "draft: Enter pushes ONE entry for the whole message (the draft as typed, laid out when painted)");
  assert(/settleDraft\(echoed, sent\)/.test(line) && /holdLines\(\[cont\.text\], echoed\)/.test(line), "draft: Enter and `\\` both hand readline's echo to the erase (no row shown twice)");
  assert(/if \(rl && !closing && process\.stdout\.isTTY && !eraseInput\(\)\) return redraw\(\);[\s\S]{0,80}process\.stdout\.write\(text\);[\s\S]{0,40}paintInput\(\);/.test(fn("function show(")), "draft: every entry is written above the whole input area, which is painted back under it — on a tty only (piped output carries no cursor moves)");
  const stage = fn("const stagePaste = (");
  assert(stage.indexOf("rl.setPrompt(promptFor())") > 0 && stage.indexOf("rl.setPrompt(promptFor())") < stage.indexOf("rl.write(`${prefix}") && stage.indexOf("rl.write(`${prefix}") < stage.indexOf("endPaste()") && !/repaintInput|drawHint|prompt\(/.test(stage), "draft: a staged paste sets its badge prompt and placeholder while readline is still muted, and the settle paints them once (badge drawn, caret after the text)");
  // The ONLY writers that move the cursor above the prompt: the input area's erase, the overlays' own
  // erase/draw, the hint row, and quitting. Anything else would land between the draft's rows.
  const movers = [...src.matchAll(/readline\.(moveCursor|clearScreenDown)\(process\.stdout/g)].map((m) => {
    const before = src.slice(0, m.index);
    const owner = [...before.matchAll(/(?:function (\w+)\(|const (\w+) = (?:async )?\()/g)].pop();
    return owner?.[1] ?? owner?.[2] ?? "?";
  });
  const allowed = new Set(["eraseInput", "erasePicker", "drawPicker", "eraseChooser", "drawChooser", "drawHint", "shutdown"]);
  assert(movers.length > 0 && movers.every((o) => allowed.has(o)), `draft: cursor moves above the prompt only in ${[...allowed].join(", ")} (found: ${[...new Set(movers)].join(", ")})`);

  // Round 2 (a real-terminal tester + a reviewer, 2026-11-17): each a screen seen wrong, pinned here.
  assert(/echoRows\(echoed, /.test(fn("const holdLines = (")) && /eraseInput\(0, echoRows\(echoed, cols\)\)/.test(fn("function settleDraft(")) && !/paintedRows\(`\$\{echoed\}/.test(src), "draft: readline's echo of a `\\` or last line is counted as readline lays it out (an exact-width line takes its caret row too)");
  assert(line.search(/\/\^\\\/\(quit\|exit\)\$\/i\.test\(rawLine\.trim\(\)\)/) > 0 && line.search(/\/\^\\\/\(quit\|exit\)\$\/i\.test\(rawLine/) < line.indexOf("joinLines(held, raw)"), "draft: `/quit` on the rail is tested on the last line alone, BEFORE the held lines join it (it quit nothing and was sent)");
  const quit = fn("async function shutdown(");
  assert(quit.indexOf("eraseInput(0, cursorRow)") > 0 && quit.indexOf("if (o) o.erase();") > 0 && quit.indexOf("if (o) o.erase();") < quit.indexOf("closing = true") && quit.indexOf("eraseInput(0, cursorRow)") < quit.indexOf("closing = true") && /rl && !picking \? rl\.line : ""/.test(quit), "draft: quitting erases the input area (an open picker too) BEFORE `closing` stands the overlays down, and the picker's `@` is no line of the draft");
  assert(/process\.env\.TERM !== "dumb" && typeof \(r as unknown as ReadlineRows\)\.prevRows/.test(src), "draft: the prevRows guard only runs where prompt() refreshes (TERM=dumb keeps no count — chat crashed at startup)");
  assert(!/pickerSize\(\) \+ 3/.test(src) && /height: pickerHeight/.test(src) && /if \(held\.length\) return repaintInput\(\{ change: close \}\)/.test(fn("const closePicker = (")) && /if \(held\.length\) return repaintInput\(\{ change: open \}\)/.test(fn("const openPicker = (")), "draft: the picker takes the rows it really draws out of the draft's room, and opening/closing it re-fits the draft");
  assert(/drawnDraft\.rows > draftRoom\(\)\) return repaintInput\(\)/.test(src) && /Math\.max\(drawnDraft\.tallest, inputRows\(cursorRow\)\)/.test(fn("function eraseInput(")), "draft: an area that outgrew the screen since its paint is never erased by count (its top scrolled away), and a growing line re-caps the draft first");
  assert(/held\.length && !bang && targetPrompt\(\) !== draftHead\) \{\s*draftHead = targetPrompt\(\);\s*if \(!pasting\(\)\) repaintInput\(\);/.test(fn("const syncPrompt = (")), "draft: a draft begun during the boot gets its head prompt again once the phase moves on (no `◌` frozen into it)");
  assert(/raw === "\\x0c" && view !== "beads"\) \{\s*eraseInput\(\);\s*setImmediate\(\(\) => \{[\s\S]{0,80}readline\.cursorTo\(process\.stdout, 0, 0\);\s*process\.stdout\.write\("\\x1b\[2K\\n\\x1b\[J"\)/.test(src), "draft: Ctrl+L takes the draft off before readline's clear, and paints it back one row down — no erase from the home row (tmux copies a whole-screen clear into the scrollback)");

  // Round 3 (a real-terminal tester + a reviewer, 2026-11-18): the screens run in check:chat-draft X–AF.
  const pasteListener = src.slice(src.indexOf("const wasPasting = scanner.pasting;"), src.indexOf("A modified Enter = newline, not send."));
  assert(/rlInternal\._refreshLine = \(\) => \{\s*if \(pasting\(\)\) return;/.test(src) && /rlInternal\._writeToOutput = \(str: string\) => \{\s*if \(pasting\(\)\) return;/.test(src), "paste: readline's refresh (its cursor moves) is muted with its text — a wrapped paste climbed and cleared rows nothing counted");
  assert(pasteListener.indexOf("pasteAnchor = rl.getCursorPos().rows") > 0 && pasteListener.indexOf("pasteAnchor = rl.getCursorPos().rows") < pasteListener.indexOf("if (!wasPasting && scanner.pasting)") && /scanner\.pasting \|\| payloads\.length\)\) pasteAnchor/.test(pasteListener), "paste: where the input stood is noted as the paste opens, before readline folds the chunk in — a one-chunk paste included (it was written raw)");
  assert(!/rl\.prompt\(true\)/.test(pasteListener) && /setImmediate\(endPaste\)/.test(pasteListener) && /repaintInput\(at === undefined \? \{ change: refilter \} : \{ cursorRow: at, change: refilter \}\)/.test(fn("const endPaste = (")), "paste: both ways a paste ends (typed text, placeholder) settle through ONE repaint counted from where the paste found the cursor");
  assert(/function drawHint\(\): void \{[\s\S]{0,240}pasting\(\)\) return;/.test(src) && /function noteInputRows\(\): void \{\s*if \(drawnDraft && !pasting\(\)\)/.test(src), "paste: nothing measures or draws by readline's buffer while the screen still shows the input as the paste found it");
  const tab = src.slice(src.indexOf("tabInternal._tabComplete = (again: boolean) =>"), src.indexOf("r.on(\"line\", (line) => void onLine(line));"));
  assert(/tabComplete\(false\);/.test(tab) && /if \(hits\.length > 1\) emit\(/.test(tab), "completion: readline only completes; a second Tab's candidates are a note above the input area, never readline's list under the prompt (inside the area, over the hint row)");
  assert(line.indexOf("const pick = mention === undefined ?") > 0 && line.indexOf("const pick = mention === undefined ?") < line.indexOf("picking = false;") && line.indexOf("if (pickOverDraft) return pickUnderDraft(") < line.indexOf("joinLines(held, raw)"), "picker: Enter in the picker over a draft picks the marked agent and keeps the draft — never sent with the filter as its last line");
  const pickDraft = fn("async function pickUnderDraft(");
  assert(/handleLine\(`@\$\{pick\}`, \{\}\)/.test(pickDraft) && !/history\.push|sendDm|joinLines/.test(pickDraft) && /deferred\.push\(\{ text: `@\$\{pick\}`, pending: \[\], pastes: \[\]/.test(pickDraft), "picker: the pick is an `@name` switch (queued without the draft's attachments before the mesh is up), nothing else");
  assert(/raw === "!" && !consent\.open && !replaying && !held\.length\)/.test(src), "bang: `!` on a draft's rail is text of the message, never command mode (Enter ran the draft as a shell script)");
  assert(/\{ head: headOfDraft\(\), lines: joinLines\(held, rawLine\)\.trim\(\)\.split\("\\n"\), pastes: \[\.\.\.stage\(\)\.pastes\] \}/.test(line), "draft: the sent block is laid out from the lines the send keeps — no empty rail row the message doesn't have");
  assert(/composeMessage\(composePastes\(joinLines\(held, rl && !picking \? rl\.line : ""\)\.trim\(\), st\.pastes\), st\.pending\)/.test(quit), "quit: the unsent draft is composed as Enter sends it — a staged paste's text too, not only its placeholder");
  assert(/if \(!eraseInput\(0, cursorRow\)\) redrawHistory\(\);/.test(quit) && !/paintInput/.test(fn("function redrawHistory(")), "quit: a draft whose top can't be found by counting (a resize not yet relaid out) goes with a history repaint, never left above the unsent copy");
  assert(!/writeOut/.test(fn("async function onChoice(")) && quit.indexOf("execAfterQuit.note") > quit.indexOf("printUnsent(draft)"), "quit: the chooser's `→ opening … in <space>` is said after the input area is gone (written before, the erase took it and left draft rows)");
  assert(/else if \(next\[0\]\) receiptSlot = slot;/.test(fn("const setReceipt = (")), "receipt: one printed over keeps its text in the history — a redraw shows what the screen showed there, not the next message's state above that message");

  // Round 4 (the same two on round 3, 2026-11-18): the screens run in check:chat-draft AI–AQ.
  assert(/typeBack\(text\)/.test(fn("const giveBack = (")) && /text kept \(↑ to recall\)`\)\);\s*giveBack\(curName, text\);/.test(src) && !/rl!?\.write\(text\)/.test(src) && /if \(lines\.length > 1\) holdLines\(lines\.slice\(0, -1\)\);\s*rl!\.write\(lines\[lines\.length - 1\]!\)/.test(fn("const typeBack = (")), "refusal: a refused line goes back through giveBack → typeBack — a multi-line one as the draft it was, never a \"\\n\" into readline (it is Enter there)");
  const { CLEAR_BELOW } = await import("../src/chat-banner.ts");
  const preshell = readFileSync(new URL("../src/chat-preshell.ts", import.meta.url), "utf8");
  assert(CLEAR_BELOW === "\x1b7\x1b[2K\x1b[1B\x1b[0J\x1b8" && ["function eraseInput(", "const erasePicker = (", "const drawPicker = (", "const eraseChooser = (", "const drawChooser = ("].every((h) => /process\.stdout\.write\(CLEAR_BELOW\)/.test(fn(h)) && !/clearScreenDown/.test(fn(h))) && /process\.stdout\.write\(CLEAR_BELOW\)/.test(preshell) && !/clearScreenDown/.test(preshell), "home row: the input area, the overlays and the pre-shell clear their first row as a LINE and the rest from the row under it — never a clear-to-end from the home row (tmux copies the screen into the scrollback for that)");
  assert(/const mention = picking \? \/\^@\(\[A-Za-z0-9_-\]\*\)\$\/\.exec\(rawLine\)\?\.\[1\] : undefined;/.test(line) && /pickerHits\(mention\)\[mention === pickFilter \? picked : 0\]/.test(line) && /const pickOverDraft = mention !== undefined && held\.length > 0;/.test(line), "picker: Enter picks only for a bare `@filter`, read from the line itself (typed with Enter in one chunk, it beat the re-filter and the text after the mention was dropped)");
  assert(/name === f \? 0 : name\.startsWith\(f\) \? 1 : 2/.test(fn("const pickerHits = (")), "picker: the agent a filter names exactly is listed (and marked) first, then prefixes, then the rest");
  assert(/rl\.write\(null, \{ ctrl: true, name: "u" \}\);\s*rl\.write\(null, \{ ctrl: true, name: "k" \}\);\s*closePicker\(\);/.test(fn("const dismissPicker = (")) && /if \(raw === ESC\) return void setImmediate\(dismissPicker\);/.test(src), "picker: Esc takes the `@filter` it wrote with it — nothing of the picker is sent as text");
  assert(/if \(!overPickerRows\) stampTypedLine\(echo\);/.test(line) && /const claimSide = \(\): void => \{\s*painter\.lastSide = "you";/.test(line) && /if \(\(!draft \|\| sent\) && !empty\) claimSide\(\);/.test(line), "line: no time over the picker's rows left above a line, and a draft with nothing in it (erased whole) leaves the painter as it was");
  assert(/const empty = !draft && !typed;/.test(line) && /if \(empty\) claimSide\(\);\s*return;/.test(line) && /if \(empty && rl!\.terminal && view !== "beads"\) process\.stdout\.write\(`\\u001b\[\$\{echoRows\(echoed, process\.stdout\.columns \|\| 80\)\}A\\r`\);\s*rl!\.prompt\(\);/.test(line), "line: an empty Enter climbs back over the line readline echoed and redraws the prompt there — no stacked empty prompts, the painter untouched (the restart question's empty \"no\" stays on screen); check:chat-draft BA");

  // Round 5 (2026-11-18, the round-4 verify): the screens run in check:chat-draft AR–AY.
  assert(!/railMessage\(/.test(fn("const historyEntry = (")) && /kind: "outbound"/.test(fn("const historyEntry = (")) && /show\(\{ kind: "outbound", header, \.\.\.parseComposed\(body\), ts: msg\.ts \}\)/.test(src), "outbound: the earlier block's rows of yours and another session's send are stored parsed, laid out when painted (never laid out once at the width then)");
  assert(/rl\.line === "" \? pickerOpener\(text\) : undefined;/.test(src) && /setImmediate\(\(\) => process\.stdin\.emit\("data", typeof chunk === "string" \? rest/.test(src), "picker: ↓ batched with the keys after it is split off, so the picker opens before the rest (its filter) reaches readline");
  const ctrlU = src.slice(src.indexOf('raw === "\\x15") {'), src.indexOf("// Ctrl+L: readline clears"));
  assert(ctrlU.indexOf("st.pastes.splice(0)") > 0 && ctrlU.indexOf("st.pending.splice(0)") > 0 && ctrlU.indexOf("st.pastes.splice(0)") < ctrlU.indexOf("unholdLines(n)"), "draft: Ctrl+U clearing the draft drops what was staged for it (pastes, images) before the prompt is reset — kept, the next line sent them unseen");
  assert(/emitRows\(strayPastes\(body, pastes, viewOpts\(\)\)\)/.test(fn("const flush = (")), "paste: a staged paste no line mentions is shown under the message it goes out with");
  assert(/if \(!rl\.terminal \|\| rl\.line !== "" \|\| held\.length\) \{\s*keptUnsent\.push/.test(fn("const giveBack = (")) && /rl\.terminal && rl\.line === "" && !held\.length/.test(src), "pipe: off a terminal a refused line is kept for the quit, never typed back (readline glued it to the next line; a multi-line one crashed it)");
  assert(/raw === "\\x0c" && view !== "beads"\) \{/.test(src) && !/held\.length && raw === "\\x0c"/.test(src), "Ctrl+L: with or without a draft, the input area is painted back one row down — readline's later refreshes never clear from the home row");
  assert(/posInternal\._getDisplayPos = \(s: string\) => displayPos\(s, posInternal\.columns\)/.test(src), "width: readline lays its line out by the terminal's count (VS16/ZWJ emoji): its refresh and caret agree with the screen");
  assert(/rows\.map\(\(r\) => fitPainted\(r, cols\)\)/.test(fn("const drawPicker = (")), "picker: each row is cut to one terminal row, so its height (what the draft leaves room for) is what it draws");
  const at = fn("async function handleLine(");
  const atName = at.slice(at.indexOf('} else if (text.startsWith("@")) {'), at.indexOf("} else if (parseBang(text) !== undefined)"));
  assert((atName.match(/syncPrompt\(\);/g) ?? []).length === 3 && !/rl!\.setPrompt\(promptFor\(\)\)/.test(atName) && !/syncPrompt/.test(fn("async function pickUnderDraft(")), "draft: every `@name` switch re-heads a draft (the chooser's pick, the picker's, a replayed one) — it kept naming the old target");
  assert(!/Enter needs no interception/.test(src), "picker: the comment says how Enter picks now");
}

rmSync(process.env.PAW_HOME as string, { recursive: true, force: true });

if (failures > 0) {
  console.error(`\n${failures} paw chat check(s) failed`);
  process.exit(1);
}
console.log("\nall paw chat checks passed 🐾");
