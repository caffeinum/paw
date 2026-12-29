# paw web

Moved verbatim from CLAUDE.md (2026-10-02 split). Index: [CLAUDE.md](../../CLAUDE.md)

## paw web

- `src/web.ts` + `web/app/` — **`paw web`**: the mesh in a browser, LOCALHOST only (added 2026-08-06,
  built by three agents: dev-web the daemon, pm-web the acceptance checks, paw-folder the client).
  `paw web [--port 7788] [--space s] [--no-open]` — **7788 because cotal web owns 7799**, and a busy port
  THROWS rather than picking another (auto-increment is the failure that looks like success: you open the
  port you asked for and debug this morning's stale daemon). Serves `GET /api/status` · `/api/inbox` ·
  `/api/trace/<name>` · `POST /api/dm` · `POST /api/read` and a `/ws` pushing `{type:"message"|"status"}`.
  **WHY IT EXISTS rather than `cotal web`:** cotal web cannot see paw-local state (per-folder agents,
  sessions, the shared cursor) or an agent's TRACE — the claude transcript lives on disk and never crosses
  the mesh. **Security (no token, operator's call):** loopback bind + EXACT-match Origin (a `startsWith`
  passes `127.0.0.1:7788.evil.example`, ours-in-the-path and ours-as-userinfo) + a **Host** check, which is
  what actually stops DNS rebinding. **The server owns unread** — over the WHOLE conversation, not the
  page slice, or the count changes with every `limit` a caller passes; `dir !== "out"` (not `=== "in"`,
  because the inbox-only shape omits `dir` and everything in it is by definition addressed to you).
  `POST /api/read {ts}` is the CLEAR half — without it the badge only ever counts up, since the cursor
  advances when a paw surface DISPLAYS a message and a browser isn't one. `ts` is what was displayed, not
  `Date.now()`, and the client only marks when the tab is **visible and focused** — rendering happens in a
  background tab too, and silently-cleared mail is worse than a stuck badge. **The hand-rolled WebSocket
  framing is where the bugs were:** 27 assertions found a control frame >125 bytes truncating its length
  and desynchronising the stream (RFC 6455 §5.5). The pong is the assertion in those tests — a misparse
  leaves the stream misaligned rather than erroring. Tests: `check:web` (hermetic; it
  points PAW_HOME at a temp dir because `/api/read` WRITES the shared cursor).
  **`/invite @agent` (composer slash-command, 2026-08-06)** — `POST /api/invite {channel, names}` DMs
  each agent asking it to `cotal_join` the channel you're viewing, then posts `invited @a, @b to this
  channel`. It is a **REQUEST, not an admin action, and the surface must not pretend otherwise**: cotal
  has no "add someone else to a channel" — membership is the agent's OWN act — so paw can only ask, and
  the channel line is what makes the ask visible even if the agent never acts on it. Only agents
  actually REACHED are announced (naming an un-DM-able one would claim something that didn't happen);
  one failure never aborts the rest; the DMs go SEQUENTIALLY because each may spawn a sleeping agent.
  The parse (`web/app/commands.js`, tested) is client-side since it decides command-vs-message, matches
  only at the START of a line (so "use /invite to add someone" still sends as a message), and REPORTS a
  token that can't name an agent rather than dropping it (`/invite @a @b!` must not read as though @b
  was asked). In a DM it stays an ordinary message — there's no channel to invite anyone to. **Caveat
  that WILL bite: an agent's ACL is minted at SPAWN**, so an agent already running from before the
  channel-grant fix refuses the join until restarted (observed live; the agent diagnosed itself:
  "ACL is baked at spawn"). Verified live end-to-end into a brand-new channel.
  **Drafts, conversation stepping, and the unread divider (`web/app/conversation.js`, 2026-08-07).**
  **Drafts are PER (space, target)** — there is ONE textarea, so nothing scoped them and a half-typed
  line stayed in the box on switch, i.e. one global draft following you around (that's how a message for
  one agent gets sent to the next one you open). Persisted in localStorage, because the point of keeping
  what you typed is that it survives the reload you most want it back after; keyed by SPACE too, since
  two spaces share a browser origin. **Staged images move with the draft but are NOT persisted** —
  unscoped they'd attach to whatever you opened next, but a persisted staged path would promise a file
  cmux may have reaped (the failure images.ts stages around). Cleared when the draft becomes a message,
  NOT on a failed send (that text lives on in the retryable pending row). **The restore waits for the
  first inbox read**: the key needs the space, which only that read reveals — restoring in `readUrl`
  reads the wrong key, comes back empty, and leaves the draft on disk with no way to reach it.
  **Option-↑/↓ steps conversations** in the sidebar's own order AND filter (`orderTargets` — a keyboard
  order that disagrees with the visible one makes the selection look like it jumps at random). CLAMPED,
  never wrapped (in a 40-agent list a wrap is indistinguishable from a glitch); a focus filtered out from
  under you starts from the top rather than doing nothing. Bound on the DOCUMENT so it works with the
  cursor in the composer, `preventDefault` because macOS otherwise moves the caret by paragraph.
  **The "new" divider** marks where you left off. `firstUnreadTs` is computed ONCE when the conversation
  is opened and FROZEN: the cursor advances as messages are displayed, so a live one would slide away
  while you were still looking for your place. Only INBOUND messages open the run (your own send would
  put the line above your own words); CHANNELS are excluded because unread is tracked against the DM
  cursor and there is no channel equivalent — a divider there would be unsupported. The scroll-to-divider
  is ONE-SHOT (scrolling on every poll is the bug that made reading older messages impossible). Test:
  `check:web`; all three verified in a real browser.
  **`!cmd` in the composer (2026-08-13)** — `POST /api/bash {agent, command}` runs a shell command in the
  FOCUSED AGENT'S folder (`folderForName`; an unregistered name fails loud rather than defaulting to
  some directory), then **DMs the agent the command AND its output** (`bashMessage`, a fenced console
  transcript). Handing it over IS the feature: `!git log -5` becomes the agent's context, so the next
  question is grounded in what the repo says. Stated plainly: **this is arbitrary code execution
  reachable from a page.** It's consistent because `paw web` ALREADY exposes `/api/dm` against agents
  running `bypassPermissions` — directness, not new capability — and inherits the same and only
  defences (loopback + exact Origin + Host). NOT a boundary. Only a LEADING `!` counts (`src/bash.ts`
  `parseBang`, mirrored client-side in `web/app/bash.js`), so prose containing one never runs; the
  command goes through a SHELL on purpose (pipes are most of why you'd type it), so nothing may ever be
  assembled from anything but what the operator typed. 60s timeout, 256KB output cap, and `code` is
  read as a NUMBER only (a spawn failure sets it to a STRING like ETIMEDOUT, which would render as
  "exit ETIMEDOUT"). The result returns even when the DM fails, so a command whose delivery breaks
  isn't also lost to the operator. Test: `check:web`. A SANDBOXED agent's command runs in its VM (`runBang`, src/sandbox-exec.ts —
  [sandbox.md](sandbox.md#cmd-and-a-shell-in-the-vm-srcsandbox-exects)); its VM down → 400 with the reason, never a host run.
  **A rebuild waits for your text selection (`selectionInside`/`pendingRender`, 2026-08-19)** —
  `renderMessages` writes `innerHTML`, which destroys every node in the list and takes the operator's
  SELECTION with it. The relative stamps ("3m ago") change on their own, so a poll eventually produces
  different HTML through no action of yours: selections vanished every 15–30s while reading. A rebuild
  now POSTPONES while a non-collapsed selection sits inside `#msgs`, and runs the moment it clears
  (`selectionchange`); a SEND bypasses it, because your own message is your action, not a poll.
  **Two mistakes worth keeping, both mine, both caught only by using it:** (1) I first paired this with
  a "skip if the HTML is identical" MEMO, which broke the list outright — the empty-state branch writes
  `#msgs` without touching the memo, so the two desync and every later render is skipped against a DOM
  that no longer matches (a cache of what the DOM holds must be invalidated by EVERY writer, and this
  function is not the only one). (2) The `selectionchange` listener must clear `pendingRender` BEFORE
  calling `render()`: render rebuilds the sidebar, which perturbs the selection and re-fires the event —
  with the flag still set that is an infinite loop, and it froze the tab. Verified live: a selection
  held 20s across ~10 poll ticks with **0** rebuilds, then 7 rebuilds the instant it was released.
  NOTE the underlying cost this only mitigates — the list is **300 rows / ~420KB of HTML rebuilt
  wholesale**; the real fix is incremental rendering or a smaller Activity window.
  **Quote reply, clickable names, and timestamp-jump (`web/app/quote.js`, 2026-08-19)** — three ways to
  act on a message you are looking at, all missing until now. **Quote reply:** select text in a message
  → a button follows the SELECTION (fixed-position, where you finished dragging) → the text lands in
  the composer markdown-quoted, ABOVE any draft you had, with a blank line under it and the caret
  below. **Every line is quoted INCLUDING blanks** — a bare blank line ENDS a markdown quote block, so
  a half-quoted paragraph renders as quote-then-body and silently attributes the rest to YOU; that is
  the one way this can misrepresent who said what. Leading indentation survives (in a code block it IS
  the meaning). **`mouseup`, not `selectionchange`** (the latter fires per character and the button
  would chase the cursor mid-drag), deferred a tick (at mouseup the selection isn't yet what the
  browser will report), and the handler IGNORES events from the button itself — otherwise its own
  mouseup re-creates the button after the click hid it. `hideQuote` removes EVERY `.quotebtn` in the
  DOM rather than the one the closure holds: the tracked reference can be reassigned between create and
  hide, and the orphan floats over the page acting on a selection you can no longer see. **Names and
  the `→` chip open that conversation** (only when the name is a known agent — an unresolved id has no
  conversation to open). **The timestamp jumps to that message**: it was already the row's most precise
  handle and did nothing. A pending jump **OWNS the scroll for that render** — the follow-to-bottom
  logic runs later in `renderMessages` and would otherwise throw you back to the newest message with
  the row still flashing three screens away, which reads as a half-working click. The flash is held in
  STATE (`flashTs`), not as a class on the node, because the 2s poll rebuilds every row. In Activity,
  quoting also OPENS the quoted message's conversation — there is no composer to quote into there.
  **The jump TOP-aligns, it does not centre (`jumpScrollTop`)** — centring was wrong in a way that looks
  like a different bug entirely: an agent message is routinely TALLER than the viewport (measured live:
  2357px in a 553px list), so centring starts it above the top of the list and the operator reports
  "ignores header size" — the header overlaps nothing, the message simply began off-screen. When you
  jump to a message you want its BEGINNING, so it top-aligns and gives back whatever headroom is spare:
  a short message shows some of the conversation above it for context, a tall one gets a 12px margin
  and starts at its first line. Both clamps matter — uncapped, a short message would land halfway down
  the screen. Test: `check:web` (21 assertions incl. the taller-than-viewport case); all verified in a
  real browser.
  **The PRs section (`web/app/prs.js`, `/api/prs`, `prInfoForWorktrees`, 2026-08-19)** — what the RUNNING agents
  currently have open on GitHub, in one place. Different question from the roster ("who is here"): a
  fleet that mostly writes code is really working on a handful of PRs, and the only way to see one was
  to focus an agent and read its header. **LIVE agents only** — that's what "active agents' cwds" means,
  and a stopped agent's branch isn't work in progress; including 40 of them turns a decoration into a
  rate limit. **Cost is the whole design constraint:** since 2026-12-13 (beads-bx3mx) it is ONE GraphQL
  query per REPO per 60s (`prInfoForWorktrees` → `repoPrs`: every open PR + the 50 most recently
  updated, head-commit rollup `state` only — cost 2), matched to each worktree's branch locally
  (`pickBranchPr`: own head over a fork's, open over closed, newest); a detached worktree or an
  off-GitHub repo asks nothing; failures are cached too. Before, it was a `gh pr view` per worktree
  (`prInfoMany`): firegoat-ai/evals had ~190 worktrees, one `paw web` burned ~44 points/min and the
  shared caffeinum token hit 5000/5000 two hours running. `shouldRefetch` refuses to run on the 2s
  message poll or while the section is folded shut. `prInfo` gained `headRefName`→`branch` (the PR's OWN branch, not
  the folder's current one — a worktree can be checked out elsewhere), `additions`/`deletions`, and
  `rollupChecks`: **any failure dominates, then pending, and an UNRECOGNISED conclusion is pending —
  never claimed as pass.** No checks configured is `undefined` and renders NOTHING, distinct from a
  spinner that never resolves; an unknown diff size renders nothing rather than a false `+0 −0` (zero
  itself is a real answer and shows). Two lines because a PR carries two kinds of fact — what it is
  (status · #number · title · checks) and where it came from (agent · branch · ±) — and one line makes
  the branch truncate and take the title with it; the whole row is one link to GitHub. Sorted by number
  DESC (the number IS the chronology). Verified live against the real daemon and real `gh` data.
  Test: `check:web` (21 assertions).
  **Every worktree, not just the agent's folder (2026-08-27):** `expandAgentWorktrees` (web.ts, pure
  over injected git fns, tested) turns each live agent's folder into ALL worktrees of its repo
  (`gitToplevel` + `listWorktrees` from src/worktree.ts — superconductor's and claude's worktree dirs
  are plain `git worktree`s and show up); a non-repo folder contributes nothing; a worktree reached
  through two agents is one target. The first sweep found 25 PRs of which 12 were merged/closed on
  dead worktrees, hence `keepSidebarPr`: sibling-worktree PRs only while OPEN (drafts included), the
  agent's OWN folder in any state. 13 open across evals + canary-env-52 after the filter.
  **Channel unread (`Channels.stamps`/`activity`, `/api/channel-unread`, `paw.chseen.<space>`, 2026-09-03)** —
  channel rows light up (bold + count) like agent rows. The DM cursor is ONE number for the inbox with
  no channel equivalent, so a channel keeps its own client-side "last seen" stamp per space
  (`loadSeen`/`saveSeen`/`markSeen`, forward-only, corrupt ⇒ nothing seen ⇒ everything unread — too
  much mail, never hidden mail). The SERVER counts: the tracker records every message stamp per channel
  (the one-time backlog scan + the tap, deduped, capped at FETCH_CAP) and `POST /api/channel-unread
  {seen}` answers `{channel: {latest, unread}}` = stamps strictly after `seen[channel]` (never looked
  ⇒ everything counts). A channel is marked seen only when it is the FOCUSED view AND the tab is
  visible+focused — the same `lookedAt` rule DMs use — up to the newest message on screen; the client
  polls the count on every status tick and on a channel `message` socket frame, skipping a tick while
  one is in flight; a daemon without the route leaves the last counts standing rather than flashing to
  zero. Test: `check:web` (both sides).
  **Search (`src/search.ts`, `/api/search`, 2026-09-03)** — the sidebar box FILTERS as you type (as
  before) and **Enter SEARCHES**: two tiers because they cost differently. `scope=messages` = the DM
  conversation the daemon already holds (`searchEntries`, an outgoing hit opens the agent it went TO)
  plus every channel's backlog (`channelMessages`); `scope=transcripts` = the agents' claude jsonl:
  `rg -i -F` finds candidate LINES (one record each), only those are parsed, and a hit is kept only when
  the record's human-readable TEXT (`recordText` — user/assistant text blocks, never tool JSON) contains
  the query; one 12s budget across agents (`agents=` narrows it — the client passes the filter box's
  matches), per-file cap 20, `truncated` reported rather than silently cut. Results are a view in the
  message pane (`SEARCH = "~search"` sentinel, `?at=search&q=`; composer hidden); a DM/channel hit
  opens the conversation and `jumpTo`s the message, a transcript hit opens that agent's trace (no
  in-trace jump yet). Measured live: 122MB + 369MB transcripts searched in 0.3s. Test: `check:web`.
  **Channel header** says `N seen here` (or `everyone subscribes` for #general) instead of the roster
  count that read as "71 agents" on a brand-new channel; an unfolded channel also carries a
  `+ add agent…` row that runs the same `/invite` request (paw can only ASK; joining is the agent's act).
  **The Village tab (`web/app/village.js` + `Village` in web.ts + `/api/village`, 2026-09-09)** — a map of
  the fleet. Iterated with the operator through 5 tracepaper mocks (A grid / B city-blocks / C transit-
  lines-by-owner / D nested-folder-areas / E folder-tree-metro); **E is the shipped design**: the FOLDER
  TREE is the map. A grey orthogonal backbone IS the filesystem — `~` → `Github`/`.superconductor`/`.paw`,
  `Github` → `team2027`/`caffeinum`, each folder → its repos, each repo → the agents living in it — so you
  trace any agent home by walking the line to the root (`buildTree` compresses lone agent-less chains like
  `.claude/worktrees` into one hop; `segmentsFor` maps a folder to its chain, a cotal_spawn peer with no
  folder lives under `· workers`; "you" is a leaf off the root). DM traffic is drawn as STEPPY orange
  rails on the RIGHT (operator: "steppy too") — orthogonal like the backbone, never diagonal, staggered
  lanes, weight = message count. Grouping by REPOSITORY/folder, NOT by owner-type (the C mistake the
  operator corrected: "should not group by type, it should group by repository"). **Edges are REAL**: the
  `Village` tracker rides the same whole-space `ep.tap` and counts DMs `from.name → to` once BOTH ends
  resolve to a name (never a raw id); live-accumulated (paw has no historical agent↔agent store), `last`-
  lines seeded from `Conversation` history for the hover card. Station colours = live/busy/off; a hollow
  ring + dot = interchange (talks across repos or to you, `crossRepo`). Station label is `name · branch`
  (`stationLabel`, from `row.git.branch` already on `/api/status`; worktrees get ⑂) so two checkouts
  of the same repo don't look identical. Shows the living map (live +
  currently-talking); a silent sleeper is hidden but `placement()` keeps its localStorage slot so it
  returns where it was (persistent locations — a new agent is APPENDED). A view like Tasks/Board:
  `VILLAGE = "~village"`, `?at=village`, one sidebar row, composer hidden. Verified headless (real folder
  tree, path compression, status, 0 JS errors). Tests: `check:web` (Village tracker server-side; buildTree/
  segmentsFor/crossRepo/placement client-side).

  **The Office tab (2026-10-31)** — the space's agent-office, embedded: an iframe of the office's own
  viewer from `GET /api/office`, or an empty state with the exact `paw office connect` command. The
  mirroring is the mailbox daemon's bridge, not paw web. `OFFICE = "~office"`, `?at=office`, sidebar row,
  palette entry, composer hidden. (The first cut, a paw-side three.js renderer with vendored three r186,
  was removed for this.) → [office.md](office.md). Test: `check:web` "office embed".

  **Channels are agent FOLDERS (`web/app/channels.js`, 2026-09-03)** — each channel row carries a ▸
  that unfolds the agents in it: click the channel = message the channel, click an agent beneath it =
  DM that agent (`focusAgent`); the chevron stops propagation so unfolding is never "open". WHERE
  MEMBERSHIP COMES FROM, stated honestly: on an OPEN mesh cotal has no membership registry paw can
  read — `ep.channelMembers()` and `ep.readMembership()` both answer EMPTY (probed live: the members KV
  is manager-written on authed meshes, the feed needs the delivery daemon). So the server's `Channels`
  tracker keeps `authors` = who has been SEEN posting per channel (the tap, plus a ONE-TIME backlog scan
  per channel on the roster tick — a failed scan is retried, never marked done, because "nobody here"
  would be a claim), exposed as `channelMembers` on `/api/status`; the client rule (`channelMembersFor`)
  lists those authors, marks non-roster authors (a human, an endpoint) as `nonagent` (shown, not
  clickable), and lists the WHOLE roster for #general since every paw persona subscribes to it. Open
  state is per space in localStorage (`paw.chopen.<space>`; corrupt ⇒ nothing open). Verified headless
  (playwright, computed style): unfold → names, click agent → `?at=<agent>`, click channel → `→ #ch`,
  survives reload. Test: `check:web`.
  **Foldable sidebar sections (`applyFolds`/`toggleFold`, 2026-08-19)** — Channels · Agents · Archived
  each fold from their header, and the fold is PERSISTED per space (a fold you must redo on every
  reload is a setting that fights you). The header became a control, so it looks like one: pointer,
  hover, `user-select:none`, and a chevron pointing the way the click will go. The row COUNT appears
  only while a section is FOLDED — open, the rows are right there and a number is noise; folded, it is
  the only thing saying what's hidden. `applyFolds` runs on every render (driven from state, never from
  the DOM's current classes) so a fold survives the 2s poll rebuilding the rows underneath it. Archived
  is its OWN foldable section rather than a toggle inside Agents, and its header is `hidden` when
  nothing is filed. A corrupt fold value reads as NOTHING folded — same direction as everywhere else,
  because a section silently shut looks like data that has gone missing. Verified in a real browser:
  fold, chevron, count-when-folded, survives a poll, persists, and unarchiving from inside the Archived
  section returns the agent to Agents.
  **Archiving agents out of the sidebar (`web/app/archive.js`, 2026-08-19)** — this space has 56+
  agents and most are finished work, so the list you navigate by had stopped being navigable. The
  operator's rule IS the design: **archived stays archived until that agent SAYS something** — an
  inbound message un-files it automatically, which is what separates this from a hide-list you must
  remember to prune. State is `name → archived-AT ms`, NOT a set: a set can only answer "is this
  hidden", while the wake rule needs "has anything arrived SINCE", and with a set the very message that
  un-archived an agent would re-archive it on the next poll. **Your own send never un-archives** (that
  is you talking to something you filed away; otherwise clearing a backlog un-files everything you just
  tidied). Two rows are never hidden: the **FOCUSED** agent (the view must exist in the list that
  navigates it — so archiving the OPEN conversation also leaves it, or the button reads as broken) and
  anything matching a **SEARCH** (a search that won't find what you typed is worse than an untidy
  list). Corrupt storage reads as EMPTY — a glitch must show too many agents, never hide one. Client-
  side per space like drafts/read-state: a view preference for THIS surface, never a fact about the
  mesh. The prune runs inside `renderAgents` (every 2s) and only WRITES when something actually woke.
  Verified in a real browser, both directions: archived-before-the-message came back into the list and
  out of storage, archived-after stayed put. **Un-archiving is not instant** — it fires on the first
  poll after the message reaches the client, a few seconds. Test: `check:web` (14 assertions).
  **Who an outgoing message went TO, in Activity (`recipientLabel`, 2026-08-19)** — Activity is every
  conversation at once, and an outgoing row said only "you", so the one fact a mixed feed cannot
  recover was which agent you said it to (inbound rows never had the problem — they carry `from`).
  Rendered as a chip in the header's existing tag slot (empty until now for outgoing; inbound shows
  `AGENT`), and **only in Activity** — in a focused conversation the answer IS the view, so the chip
  would be noise on every row. The recipient is an ID on the wire and paw resolves it to a name only if
  that id has ever appeared as a SENDER, so the label must render both: a roster name renders whole, an
  unresolved id is SHORTENED to its actor (`UB5BWUNB…`) and never dressed up as a name — a truncated id
  can still be matched against `paw status`, whereas a guessed name is a false claim about who you
  talked to. Grouping is keyed on (dir, recipient) too, so two consecutive sends to DIFFERENT agents
  don't merge into one block under a single avatar — which is precisely the confusion being fixed.
  Test: `check:web`; verified in a real browser against the live daemon (client files are read
  per-request, so a reload picks up client changes with no restart — unlike routes).
  **The browser owns its OWN unread cursor (`web.cursor` / `WEB_CURSOR`, 2026-08-19)** — every TERMINAL
  surface advances the shared `inbox.cursor` as a side effect of PRINTING a DM (that's what makes one
  unread state span `paw inbox` and `paw chat`), so a `paw chat` left running in another window walks
  it past the newest message within seconds and a browser reading it can only ever report **0 unread**.
  Reported live with the cause correctly guessed ("maybe cause i have paw chat running") and CONFIRMED
  before fixing: `paw chat .` live as pid 44377, shared cursor 40s old. The shared cursor answers "have
  I seen this ANYWHERE"; a GUI needs "what have I shown YOU", and only one of those may be moved by a
  process in another window. **Raycast reached this exact conclusion first** (`src/read-state.ts`) and
  its notes here warned about it — the web was wired to the shared cursor anyway. Two deliberate
  asymmetries: marking read in the browser advances **BOTH** cursors ("I have read these" is true
  everywhere; "the browser displayed these" is only true here), and `webCursor()` **SEEDS** from the
  shared one on first use, because a fresh file reads 0 and would light the ENTIRE history as unread —
  a wrong answer with a badge on it, not an honest "don't know yet". `cursor.ts` takes a `which` name
  (default `inbox`) so a display-only surface can keep its own. Verified live: a new DM lit `unread: 1`
  and STAYED lit while the shared cursor advanced past it.
  **Never size the composer from a HIDDEN measurement (`autogrow`, 2026-08-19)** — the real cause of
  "input field does not work". Activity hides the composer outright (`.main.nofocus .comp{display:none}`)
  and a hidden element measures `scrollHeight` 0, so writing that back PINS the textarea to
  `height: 0px`. `switchDraft` → `autogrow` runs from `focusTarget` BEFORE `render()` reveals the
  composer, which is exactly that case: switching from Activity to an agent left a ZERO-height box the
  operator could neither see nor click into, and nothing re-measures on its own so it stayed collapsed.
  The SECOND switch looked fine because the composer was already visible by then — hence the decisive
  clue, "only the first switch is broken". Fix is two-sided: `autogrow` returns early when
  `offsetParent === null` (a measurement taken while hidden is never persisted), and `focusTarget`
  re-runs it AFTER `render()` so a restored multi-line draft gets its true height. Verified in a real
  browser: first switch 22px + focused + typing visible, a 3-line draft 66px and still 66px when
  switched back to.
  **The caret follows the conversation you pick (`focusComposer`, 2026-08-19)** — choosing an agent
  revealed the composer but left focus on `BODY`, so you typed and nothing appeared and the box read as
  BROKEN when it was merely unfocused ("input field does not work", reported live). Worst coming FROM
  Activity, which has no composer at all (`.main.nofocus .comp{display:none}`), so the box is newly
  revealed and the operator has no reason to suspect it needs a click. Focused in `focusTarget` — a
  DELIBERATE switch — and never in `render()`, which runs on every 2s poll and would yank the caret out
  of whatever you were mid-way through typing. Skipped when the caret is in ANOTHER input: the sidebar
  search is a text field and Option-↑/↓ steps conversations while you are still in it, so grabbing focus
  there would break filtering to fix typing. Verified in a real browser on all three: click from
  Activity → caret in the composer, a half-typed line survives the poll, and a step from the search box
  keeps the caret in the search box.
  **`web/app/pending.js` — retiring an optimistic send (2026-08-06).** A send is put on screen
  immediately and held in `state.pending` (NOT `state.messages`, which the next read REPLACES wholesale —
  a row pushed there vanishes on reload, and silently disappearing is worse than a duplicate), then
  retired when the server echoes it back. The trap: **the two destinations echo in different SHAPES, in
  different ARRAYS.** A DM comes back into `state.messages` directed (`dir:"out"` + `to`); a channel post
  comes back into `state.channelMessages` as `{from:"you", channel, text, ts}` — no direction, no
  recipient. The single `dir === "out"` test therefore NEVER matched a channel post, and `loadChannel`
  didn't reconcile at all, so every channel post rendered TWICE: the real message plus a pending row
  stuck at `sending…` that no reload cleared (reported live). Identity is (destination, exact text) since
  `Entry` carries no wire id. Split into its own module + `.d.ts` so the predicate is asserted directly —
  including what must NOT retire a row: another agent's identical post, an inbound DM with the same text,
  and a FAILED send (the operator's only handle to retry it).

## follows the record

`paw web` reads its space's dial facts ONCE — the TLS server-name pins in src/broker-guard-nats.ts at import, the
record's server and signer root (its creds are minted from `root`) in `web()` — so after `paw mesh add <space> … --force`
(to a tailnet IP with `--tls-servername`, another `--root`, or a rollback) and `paw restart
--full --space <space>`, every `paw web` of that space kept dialing the old server until its launchd job was
kickstarted, and nothing said so.

src/web-record-watch.ts (`followDialRecord`, started in `web()` before ensure()/any dial): the baseline is the record
broker-guard-nats read at import (`recordsAtStart`, the same read the pins came from — a change between import and
`web()` counts on the first tick). Every 5s one `stat` of `spaces/<s>/remote-mesh.json` (inode + mtime + size;
re-parsed only when that moves) and a compare of the DIAL facts — `server`, `tlsServername`, `root`, and local ⇔ remote (a record added or removed). `human`, `flyApp`, `ts` never trigger. On a change:
- **under the launchd web job** (`XPC_SERVICE_NAME` = `dev.cotal.paw-web` or `dev.cotal.paw-web.<space>`; launchd sets it
  for every job, children inherit it, so old plists need no re-install): ONE line `paw web: <s>'s remote record changed
  how it dials (<old> → <new>) — exiting so launchd restarts it on the new record`, exit 75; KeepAlive brings it back on
  the new record.
- **in a terminal:** nothing would bring it back, and exiting would take the page the operator is looking at down, so it
  keeps serving and prints a loud `✕ … this process still dials the OLD broker; restart paw web` once per distinct
  change (`✓ … back to what this process dials` after a rollback to the start).

**What the relaunch does before `paw restart --full`.** The restarted web runs `ensure()` on the new record like any
paw CLI command would: on the SAME broker it adopts the running manager. With a DIFFERENT
broker the restarted web job waits on a manager that isn't there yet and launchd retries it about every 30s until `paw
restart --full --space <s>` brings the manager over — expected, and loud in `launchd-web.log`.

**An unreadable record** (parse error, or a stat error such as EACCES) counts as a change and is never a crash: the line
names the file, the error and the fix (`paw mesh add <s> … --force` / `paw mesh rm <s>`). In a terminal the process keeps
serving on the record it started with. Under launchd it exits, and every relaunch fails loud (the record is read before
anything dials) — **`paw web` is down until the record is fixed**; that is deliberate (fail loud over dialing a guess).

Why a poll and not `paw restart --full` reaching for web daemons: the record is the one thing every switch/rollback
writes, so the daemon follows it whichever command changed it, with no process matching; one stat per 5s is free.
`check:web-record` (hermetic: dial facts incl. root vs other fields, the label test, in-process and real child
processes — the job exits 75, the terminal one stays and says so — malformed, removed and EACCES records, the
import-time baseline, and the hook sits before ensure()).

## follows the code

The launchd web job runs from the checkout, and `git pull` changes the checkout under it. The page is read from disk per
request; the server's routes were loaded at start. A job up for 19 days (2026-12) therefore served the new client from the
old server: `/m` fell through to the single-page fallback and showed the desktop page, and nothing said so.

src/web-code-watch.ts (`followCode`, started in `web()` beside `followDialRecord`): the baseline is the checkout's commit,
read by src/code-start.ts, which bin/paw.ts loads for `paw web` before the web graph (~700ms on a loaded machine): a pull
during that load costs one extra restart instead of a stale server. (Only bin/paw.ts's own static imports load earlier.) Every 5s it stats HEAD, its branch's loose ref and packed-refs, and re-reads them only when one
moved (linked worktrees through `.git` → `commondir`; branch switches and detached HEADs included). It never spawns git per
tick. When HEAD is on another commit:
- it waits until HEAD has stood still for 5s with no rebase, merge, cherry-pick, revert or bisect unfinished (one that
  holds it back for 10 min is said once);
- ONE `git diff-tree` per new commit compares baseline and HEAD over `bin/ src/ web/ pnpm-lock.yaml`. Nothing there
  changed (docs, scripts, raycast, package.json scripts) ⇒ nothing happens. Uncommitted edits never trigger;
- **under the launchd web job** (`underWebJob`): ONE line `paw web: <checkout> moved <old> → <new> — exiting so launchd
  restarts it on the new code`, exit 75;
- **in a terminal:** one loud `✕ … still runs the OLD code; restart paw web`, not repeated per commit, and it keeps
  serving (`✓ … is back to the code this process runs` when HEAD returns).

**node_modules off the lockfile** (`treeProblem` in src/launcher.ts, the launcher's own rule): a restart now would bring up
the current release, maybe older, or nothing. So it keeps serving, prints one line naming `pnpm install
--frozen-lockfile`, and acts once the tree has been healthy for a settle.

**Uncommitted edits hold the job's exit.** The relaunch loads the working tree, not the commit, so a commit made while
someone else is mid-edit would restart into their half edit. While a tracked file in those paths differs from HEAD
(`git status`, asked every 30s) it keeps serving and prints one line naming the file; a checkout left dirty stays on the
old code until the edits are committed or discarded. Untracked files don't hold it. Not covered: a restart for any other
reason (a crash, a reboot, the record watch) still loads whatever is on disk, with HEAD as its baseline.

**A running `!cmd` holds it too** (`/api/bash`, bounded by its own timeout): `!git pull && pnpm build` keeps its output and
result. Other requests in flight are cut off, and the record watch doesn't wait.

**The label is read once.** `web()` takes `underWebJob()`, then deletes `XPC_SERVICE_NAME` from its env: a `paw web`
started from a `!cmd`, or by a daemon this job's ensure() started, would otherwise exit 75 with nothing to restart it.

**No loop:** the relaunched process takes the commit it starts on as its baseline, so one move is at most one restart. A
commit whose code can't start does take `paw web` down (launchd retries, the log says why).

**A release is not followed.** With no `.git` at the code's root there is nothing to compare: a release is immutable, client
and server from one snapshot, so the mismatch above can't happen. The cost: a web job the launcher started from a release
(checkout broken at that moment) stays on it until it is restarted.

**A git failure** (unreadable refs, a baseline commit git no longer has, no git on PATH) is one line per streak, never
fatal; a failed diff is asked again every minute. An unreadable HEAD at start is said once and not followed.

The module is imported by src/web.ts only, so it stays out of the manager fingerprint: changing it never restarts an agent.
`check:web-code` (hermetic: real temp repos, a linked worktree, packed refs, held rebase, lockfile, uncommitted edits, `!cmd`, git failures, real
child processes, the fingerprint).

## participant credentials (#142)

- `paw web` is cotal's `admin` observer, minted from the space signer (`observerEndpoint` →
  `humanEndpointAuth(space, "admin")`), so its DMs, anycast and membership are real. paw never runs on a
  participant credential (cotal's `agent` role + a lifecycle uid, what `cotal join --creds … --lifecycle-uid …`
  uses). `paw web --creds …` / `--lifecycle-uid …` is refused in `parseArgs` with one actionable line
  (`PARTICIPANT_CREDS_REFUSAL`: admin observer from the signer via `paw mesh add`, keep the `cotal join`
  session or ask for the signer), never echoing the path. `paw web --server <non-local>` (tls://, a
  non-loopback nats://, …) on a space with no remote record, another broker than a recorded space's, or two
  `--server` flags are refused by bin/paw.ts's gate (`serverFlagFor`) before ensure() boots anything — it
  used to start local daemons for the space and then dial the remote broker with local creds.
- No participant view: the manager, roster, send and invite need the signer, and a participant view next
  to a live join would split its `dm_` durable or share its `chathist_` consumer name. `cotal web` (0.110:
  `cotal service start web --creds`) is upstream and still reads admin-shaped subjects with any credential.
  → [remote-mesh.md#participant-credentials-142](remote-mesh.md#participant-credentials-142)

## node re-exec

- **`paw web` RE-EXECS ITSELF UNDER NODE when the CLI is bun (`reexecUnderNode`, 2026-08-19)** — paw's
  rule was always "the CLI may run under bun, the DAEMONS must be node+tsx", written for node-pty's
  ioctl. `paw web` is a long-lived daemon started through that same CLI, so it inherited bun and hit a
  SECOND incompatibility: **bun's `node:http` server never emits `upgrade`**, so the WebSocket handshake
  gets NO REPLY — not a 403, not a close, nothing. Measured side by side on identical code: bun answers
  nothing (the client sits on `connecting…` forever), node returns `101 Switching Protocols` instantly.
  Without the socket the browser falls back to its 2s poll, which browsers throttle hard in a BACKGROUND
  tab — so mail appeared to arrive "only on start", which is exactly how it was reported. `web()` now
  hands the whole command to `pawViaNode` (now exported) and becomes a passthrough — stdio inherited,
  exit code forwarded, SIGINT/TERM/HUP forwarded so Ctrl-C stops the child rather than orphaning it.
  Re-exec rather than refuse: the operator asked for a server, and "run it a different way" is paw's job.
  Done BEFORE `ensure()` so nothing runs twice. Verified live through the real bun launcher: a bun parent
  with a node child, `101` on the handshake, `status` frames arriving, socket staying open. Test:
  `check:spawn-env` (the node branch must NOT fork; the bun branch is unreachable from node and was
  verified live).

## companies (/new, /company/<slug>) — as built 2026-10-03

- Spec + look: [company-spec.md](company-spec.md) §0 (IA, scope) and S1–S9 (the "Simple" look,
  [company-simple-views.html](company-simple-views.html)). Storage is ONLY bd + cotal: a company = one
  epic labelled `company:<slug>` (inherited by every child) with the roster in `metadata.org` (does NOT
  inherit), lead = assignee, mission = description; one channel `#slug` (registry card + /invite +
  kickoff brief). Milestones = epics directly under the company epic. "On you" = open beads assigned to
  the operator (`PAW_OPERATOR`, else the OS login) or waiting on one via a `blocks` dep — straight from
  `bd list --json`'s `dependencies`, no extra call.
- Server: `src/company.ts` (pure), `src/company-service.ts` (bd/mesh behind injected deps; ops
  `issue-create` with ONE DM nudge, never to the operator, and `retry-channel`), `src/dialog.ts` (an
  agent's DMs both ways incl. agent↔agent + its #slug posts — its OWN store; the human-scoped
  `Conversation` admitter is untouched). Routes `GET/POST /api/companies`, `GET/POST
  /api/company/<slug>`, `GET /api/dialog/<agent>?channel=`.
- Client: inside the existing shell. `state.co` is a LOCATION; `state.focus` stays "whose chat/trace":
  home focuses the lead, so the 400px lead chat at ≥1100px is paw's real `#msgs` + composer
  (`.main.cohome`); Dialog renders `/api/dialog` through `renderMessages` (rows `→ to` / `#slug`, never
  marks your inbox read); Trace is `renderTrace` unchanged. `#company` paints home/tasks//new and only
  the bead panel over Dialog/Trace (`.co-overlay-only`, pointer-events none); `#cobar` is the
  breadcrumb + Tasks·Dialog·Trace tabs. Paths `/company/<slug>[/<agent>[/dialog|/trace]]`, `?bead=`,
  `?view=`; pushState so Back walks the levels. The asset URL is ABSOLUTE (`/app.js`) or /company/x 404s it.
- Tests: `check:web` (model, dialog, routes over a fake service). `scripts/e2e-company.ts` = the full
  loop on an isolated stack (own nats, PAW_HOME, space, cotal root, `PAW_BEADS_DIR` temp db, two haiku
  agents); `PAW_E2E_HOLD=1` keeps it up for `scripts/e2e-company-ui.py` (system Chrome via
  `channel="chrome"` — playwright 1.29 has no bundled browser here), which asserts computed style.
- Gotcha hit: `#company button { color:inherit }` beat `.co-btn`'s colour and the Comment button
  rendered black-on-black; the browser check now asserts the label colour differs from its fill.

## idle cost (2026-10-19)

- **The loops park at 0 clients.** The roster collect (10s) and the DM reconcile (30s) are `pausableLoop`s
  (src/feed.ts): the first websocket wakes both (one immediate tick each), the last one leaving parks them.
  The tap stays live while parked; the wake-up reconcile closes any gap. A poll-only reader still gets fresh
  data: `/api/status` and `/api/inbox` (`WebDeps.freshen`) refresh on demand when the parked data is older
  than one tick. Sockets end on the client's FIN — node's http server is allowHalfOpen, so a closed tab
  otherwise stayed counted until a later write failed.
- **The reconcile is incremental** (`DmWindow`, src/feed.ts): the first read is the full `dmHistory(FETCH_CAP)`,
  later ones read 64 rows and widen ×4 until the page's oldest id is one already held. A short page is the
  stream's whole content; reaching the cap is the old full read. cotal exposes no stream sequence publicly,
  so message ids are the cursor. `readConversation` and the window share `conversationEntries`.
- **Manager reconnects back off** (`Backoff`): 10s → 20s → … → 5min, reset on success; the failure note
  rides the stale rows meanwhile (was: a re-resolve every 10s, 11k failures in one log).
- **One retry before a tick fails** (`retryOnce`): a failed roster read drops the shared handle and
  tries once more right away. Only a second failure shows the note and starts the backoff. On team2027
  (manager reached through fly) a warm `ps` took 31ms–1.25s, median 250ms, but a single network stall
  past the 4s budget used to flash "roster refresh failed" and push the next attempt out 10s+
  (2026-11-09).
- Not done: `collectStatus` still runs `gitInfoMany` for every folder on each web tick (git subprocesses,
  not counted in the web process's own CPU).

## Phone (tailnet)

`/m` is a phone chat (agent list → one conversation) served by the same `paw web`,
reached from an iPhone through `tailscale serve`, which terminates HTTPS on the machine's MagicDNS name
and proxies to the loopback bind. Opt-in; without the setting (or the flags) nothing about loopback changes.

### Setup

1. Turn the phone path on for the space: `paw web phone on [--space s]`. With no flags it reads both
   values from `tailscale status --json` — this machine's MagicDNS name (`Self.DNSName`) and the login of
   the user who owns it — and fails loud if tailscale is missing, not running, logged out, or the machine
   is a tagged device (then pass `--login`). `--host <mini>.<tailnet>.ts.net` / `--login <login>` set
   either value by hand. It writes `spaces/<s>/web-phone.json` (`{host, login}`, 0600) and prints the serve
   command for step 2 (`--port N` if your paw web is not on 7788). `paw web phone` shows the setting,
   `paw web phone off` removes it; the login is shown masked (`o***@e***`), never in full.
   Restart `paw web` (or its launchd job) to pick a change up.
   - `paw web` reads the file at start — so the launchd job (`paw launchd install`, `webJob`) needs no extra
     args and a re-install keeps the phone path. A file with another mode than 600 or a malformed one stops
     `paw web` with the reason, never a silent loopback-only start.
   - `--tailnet-host` + `--tailnet-login` on `paw web` still work and WIN over the file (a startup line says
     so). Both flags or neither; a bare hostname only (no scheme, no port).
2. Expose it on the tailnet: `tailscale serve --bg --https=443 http://127.0.0.1:<port>`.
   Do NOT use Funnel — Funnel traffic carries no `Tailscale-User-Login`, so paw refuses it anyway.
3. On the phone (signed in to the same tailnet as that login) open `https://<mini>.<tailnet>.ts.net/m`.
4. Share → Add to Home Screen. It opens standalone (`manifest.webmanifest`, start_url `/m`).

### Who gets in (`gate`, src/web.ts)

- **Host = the tailnet host** → must carry `Tailscale-User-Login` EQUAL to the configured login (missing =
  403, another login = 403), and an Origin, if any, of exactly `https://<host>`. serve sets that header
  from the WireGuard identity of a user-owned device and drops a client-sent copy; a tagged device or
  Funnel gets none → refused. Same rule on the `/ws` upgrade.
- **Host = loopback** → as before, EXCEPT a request carrying proxy headers (`X-Forwarded-*`,
  `Forwarded`, `Tailscale-User-*`, `Tailscale-Headers-Info`) is refused, option or not. serve keeps the
  client's Host, so without this a tailnet peer sending `Host: 127.0.0.1:<port>` through serve would be
  treated as loopback and get `!cmd`. No legitimate local client sends those headers.
- Anything else → 403 as before. Bind stays 127.0.0.1.
- Residual (unchanged): a LOCAL process can forge the login header — but it already reaches loopback
  with everything.

### Routes on the tailnet host — an ALLOWLIST (`tailnetRefusal`)

A route added later is OFF on the tailnet until someone adds it here. Loopback behaviour is unchanged.

| route | tailnet | why |
|---|---|---|
| `GET /api/status` | allowed, **without `channels`/`channelMembers`** | the agent list + status dots |
| `GET /api/inbox` | allowed | the conversation |
| `POST /api/dm` | allowed, **by name only** | the send; `byName` so a folder path/handle can't spawn a new agent; DMing a sleeping registered agent wakes it, as any DM does; optional `id` (both clients send one): one id = one message (`SendOnce`, 10 min), so a retry after a timeout never sends twice |
| `POST /api/read` | allowed | clears unread (forward-only cursor) |
| `POST /api/upload` | allowed | the photo button (images only, size cap, generated name) |
| `GET /api/file` | allowed | still only paths in your own conversation (or uploaded here) |
| `GET /api/push/key` | allowed | the VAPID PUBLIC key (never the private one) |
| `POST /api/push/subscribe` | allowed, **push-service endpoints only** | the phone's PushSubscription; an endpoint off Apple/Google/Mozilla/Microsoft's push hosts is 400 (the daemon POSTs to it) |
| `POST /api/push/unsubscribe` | allowed | `{endpoint}` |
| `POST /api/bash` | **403, own reason** | `!cmd` = arbitrary shell |
| `POST /api/invite` | 403 | DMs agents on your behalf in bulk; channel admin |
| `/api/companies`, `/api/company/*` | 403 | creates companies / spawns agents (lifecycle) |
| `GET /api/beads`, `GET /api/beads/<id>` | allowed, **GET only** (any other method 405) | the Beads tab: the feed + one bead's card; reads only (`bd list`/`export`/`show`/`comments`), the id must match `BEAD_ID` (never a flag); a bd failure is 502 with bd's words, never an empty feed |
| `/api/tasks` | 403 | writes the machine's beads db |
| `/api/trace/*` | 403 | reads agents' transcripts (tool output = file contents) |
| `/api/dialog/*` | 403 | agent↔agent DMs, not your conversation |
| `/api/search` | 403 | transcript search reads files |
| `/api/office` | 403 | carries the office viewer key |
| `/api/prs`, `/api/pr/*`, `/api/pr-info` | 403 | gh network calls on the shared token; not needed |
| `/api/channel/*` (GET/POST), `/api/channel-unread` | 403 | channels are not in the phone UI |
| `/ws` | allowed, **DMs + status only** | a tailnet socket gets no channel posts and no channel list in status frames (`forTailnet`), matching the http side; the client may send ≤1KB JSON text frames: `{type:"ping"}` (answered `{type:"pong"}`) and `{type:"presence", chat, visible}` (push suppression) |
| `/api/village` | 403 | not needed |
| anything new | 403 | allowlist |
| static (`/m`, `/m.js`, `/sw.js`, `/manifest.webmanifest`, icons, …) | allowed | no secrets in the bundle; `/` redirects to `/m` |

### Client (`web/app/m.html`, `m.js`, `m-model.js`)

No build, vanilla modules like the rest; reuses `md.js`, `read-state.js` (per-message read overlay —
the cursor is one number for the whole inbox) and `pending.js` (optimistic rows retired by the echo).
Optimistic send with a pending/failed state (tap to retry), live `/ws` frames, reconnect + `/api/inbox`
re-read on every `/ws` open and on `visibilitychange`/`focus`/`pageshow` (the tail never replays a gap;
iOS kills the socket in the background). One re-read at a time (a resume fires all three events).

Liveness: iOS freezes a backgrounded page and drops its TCP silently, and the socket can still read OPEN
on resume. So a page hidden for >5s drops its socket and dials again on resume, and while visible it sends
`{type:"ping"}` every 25s — no `{type:"pong"}` within 10s = a dead socket, reconnect. (A browser cannot
send a WS ping frame, hence the text frame; `readClientFrames` hands ≤1KB unfragmented text frames to the
server.) Every request has a timeout (15s, uploads 60s), so a send on a dead link turns into the failed
state instead of `Sending…` forever.

Usability: the screens are sized to the VISUAL viewport (`--vvh`/`--vvtop` from `visualViewport`) because
iOS ignores `interactive-widget=resizes-content` — the keyboard would otherwise cover the composer or
scroll the header away; the page is put back at 0 when the keyboard closes. Send keeps the keyboard up
(pointerdown is cancelled on the button). Opening a chat lands on its newest message. `#msgs` is patched
item by item (keyed by message), so a new message doesn't re-download every image above it; the list is
re-rendered only when its HTML changes (a 10s status frame used to eat taps). Per-chat drafts: text in
localStorage (`paw.m.draft.<name>`), staged photos in memory. "Loading…" until the first read (never a
false "No agents yet."). Errors in words (`plainError`: "dev isn't on this space", "No connection", "Not
allowed from this device"; the raw text in `title`); the chat header shows connecting…/offline; a banner
under the list header while paw can't be reached. A failed bubble stays blue with a red "!" and a 44px
"Tap to retry" row; "Delivered" under your last message while it is the newest; a typing bubble while the
agent is working (`busy`); the tail only on the last bubble of a run, a wider gap where the speaker
changes. Photo upload errors stay on the chip (no `alert()`). Left-edge swipe = back. App icon badge =
the unread count (`setAppBadge`). A pending send is stamped with the newest identical send
already shown (`priorEcho`), so resending "ok" isn't retired by the earlier "ok"; a failed send always
returns to the screen. Photos are
re-encoded on the phone to a ≤2048px JPEG, uploaded, then sent with the `📷 [Image #N] <path>` convention.
Safe-area insets, `viewport-fit=cover`, dark mode via `prefers-color-scheme`, ≥44px tap targets.
Pure parts (status dot, threads, previews, grouping) in `m-model.js`, tested in `check:web-tailnet`.

### A slow send is not a failed send (2026-12-28)

"it's a no" showed twice: delivered, and in red as "Not delivered". The POST's answer took >15s, `/m` gave up and called it
failed, and a failed row was never retired by its own echo. Now `/m` waits 45s, a timeout reads "No answer yet, it may
have been sent", a failed DM whose echo arrives goes away (`after` keeps an earlier identical send from counting), and a
retry carries the same `id`. The slowness: every start read 466 channels' backlogs one by one (~20 broker requests
each, ~9300) and spent the broker guard's budget for minutes; `BacklogScan` now reads the newest
10,000 messages over all channels in one background read, once, and waits 5 min after a failure. NOT the whole stream:
cotal pulls ~8 messages per request, so 39.6k messages failed on the budget and restarted every tick (shipped for 5
minutes the same day). A channel's older authors/unread are noted when it is opened.

### Beads tab (2026-12-17)

Design (restyled 2026-12-28, Linear-like; the iOS inset lists and tiles are gone): one flat list on a quiet
background, system type 14px (Inter when installed — no web font, the phone may be offline), hairlines, a 14px
status ring per row (`ringOf`: dashed orange = needs you, half orange = in progress, indigo check = done, red with a
bar = blocked, even under Needs you), indigo the only accent. The chats list, the bead card and the chat's palette
share the tokens at the top of `m.html`. Columns stop at 960px. `/m`'s list screen has a Chats | Beads segment
(`#/beads`); the Beads badge = unseen needs-you rows.

- **Rows**: Needs you / In progress / Done today (folded), all `beadRow`: ring, one-line title, the agent as a
  pill (hidden under 560px, where the opened row's Message button names it), age. `rowTitle` writes "Decide:" only when the title
  lacks it, never "Asks". Unseen = an indigo dot.
- **A tap opens the row in place** (`state.expanded`; button `aria-expanded`, the body is its sibling): the
  description as one short paragraph (`excerpt`; the whole text is behind Open), the newest 3 comments one line each
  (`timeline`), open blockers (`waitsFor`), an https external ref, Open (`#/b/<id>`) and Message (`#/c/<agent>`). Feed data shows at once,
  `loadCard` fills in the rest. It marks the bead seen as opening the card does. A poll re-reads an opened row with newer
  activity but does NOT mark it seen (it may be scrolled away): the dot stays until the next tap.
- `patchBeads` morphs `#beads` in place (keyed by `data-k`) instead of replacing innerHTML: the 60s poll keeps focus,
  the open agent picker and the scroll position (by hand: iOS has no scroll anchoring). The anchor is the first row below
  the sticky header whose `data-at` (activityAt) did not change — one with new activity is re-sorted to the top and would
  drag the reader along. The opened row's blocks are keyed and have no whitespace between them, so the card's arrival
  never replaces or moves the Open/Message buttons under a finger.
- **Chat**: same tokens and left edge; incoming messages are flat text, yours a quiet outlined box (no iOS bubbles). The
  textarea stays 16px or iOS zooms on focus. An agent without an emoji shows only its presence dot.

- **Feed** (`GET /api/beads`, `src/beads-feed.ts` `buildFeed`, pure): `listFeedTasks()` (open + 7 days closed,
  two `bd list`s, NO per-bead `bd show`/PR enrichment — `listTasks()` ran ~45 shows per cold read; single-flight,
  15s cache; NOT `listTasksSWR`, which swallows a failed refresh) + `allComments()` (one `bd export`). The closed
  read fails loudly: only bd's "unknown flag: --closed-after" (an older bd) reads as no closed beads, a dolt
  lock is a 502 (it used to be a 200 with "Done today 0"; `listTasks` shares the rule). Each bd read times out
  at 20s and the route answers 502 at 40s (`BEADS_DEADLINE_MS`), under the phone's 45s. An unreadable
  updated_at/created_at is a 502 naming the bead, not a crashed render. activityAt =
  max(updated_at, newest comment). Needs you = open, not deferred, and (assigned to the operator
  (`operatorName()`), or a `decision` type / "Decide:"/"Approve:" title, or blocked with no open bd blocker,
  or waiting on one of the operator's open asks), with activity ≤7 days (older asks stay in bd, off the phone). Active now = in_progress/blocked, not needs-you, activity ≤72h.
  Done = closed ≤7 days. Each list sorted by activity (done by closed_at), capped at 200, with real totals.
- **Card** (`GET /api/beads/<id>`, `beadCard`): `bd show` + `listComments`; EVERY comment, ascending by time;
  labels without `cf:*`; parent split from the deps. Messages = description (filed the bead), each comment,
  the close reason. "Message <agent>" opens the existing chat (`#/c/<agent>`). Read-only.
- **Client**: first paint from `localStorage` (`paw.m.beads.feed`), then a re-read (on load, on the tab, on
  resume, every 60s while visible). Seen-state `paw.m.beads.seen` = `{since, beads: {id: {at, n}}}`; the FIRST feed a
  phone loads is the baseline: `since` = its time, so a bead with no entry is seen up to then — the feed sends
  200 of ~500 needs-you rows, and without `since` each row sliding into the 200 when a newer one closed read as
  new (the phantom badge). Opening a card marks it seen, then again at the card's own activityAt once it loads
  (never backwards). Entries for beads off the feed that `since` covers are pruned; at most 1000 others kept.
  The card's up/down arrows walk only the rows on screen (folded sections folded, Done only when open). A
  failed read shows a red row naming bd's error above the last good feed and its age. Needs you folds to 5
  ("Show all N" in the group header), In progress to 5 (same; the All agents select filters it), Done today folds to its header.
- Checks: `check:web` (buildFeed sort/needs-you/7d/decision type/done order/cap + total/newest by time/bd's
  count, card complete + ascending, m-model rings + their words, titles, excerpt, timeline, blockers, badge incl. the past-the-cap phantom, markSeen, pruneSeen, `ago`,
  bad time → throw), `check:web-tailnet` (stub `bd` on PATH: 502 on exit 1 and on the closed read alone, an
  old bd → 200 with Done empty, no `bd show` from the feed, GET only, argv log has no write verb, `/api/tasks`
  still 403). Each assertion was proven against a mutant (allowlist /api/tasks, POST accepted, catch → [],
  updated_at-only sort, blocked clause dropped, 7d filter dropped, `.slice(-5)`, reversed, badge over all rows).
- Known gap: on the live db needs-you is ~500 (≈420 open beads are assigned to the operator); the badge
  stays honest through the seen baseline, but the list is long.

### Push

An agent's DM to you rings the phone even with the app closed. Web Push, hand-rolled on node:crypto
(`src/push.ts`: RFC 8291 aes128gcm + RFC 8292 VAPID, no dependency — `check:web-push` reproduces RFC 8291's
worked example byte for byte).

Setup (iOS 16.4+, the Home Screen app only — Safari tabs have no PushManager):
1. Open the installed app. A row at the top of the list says **Turn on notifications** — tap it (iOS
   asks only from a tap) and Allow. **Not now** hides the row for good on that phone (localStorage); the
   way back is iOS Settings → Notifications after a fresh install of the Home Screen app.
2. That's it: the app subscribes and posts the subscription to `/api/push/subscribe`. On every launch
   with permission granted it checks its subscription against the server's key and re-subscribes if it
   is missing or was made for another key (Safari does not fire `pushsubscriptionchange`).

Server side:
- Only the `paw web` started with `--tailnet-host` sends (a second `paw web` on the same space has no
  pusher, so no double buzz). Without it the push routes answer 501.
- `spaces/<s>/push/` (0700): `vapid.json` (the keypair, made on first use by temp file + hard link so two
  daemons can't race) and `subscriptions.json` (≤10, deduped by endpoint, written atomically under a
  lock). Both 0600; any other mode is REFUSED loudly, never repaired. The private key is never printed.
  Rotate: delete `vapid.json` and restart paw web — every phone re-subscribes on its next launch.
- VAPID `sub` = `https://<tailnet host>` (Apple refuses a missing one with BadJwtToken; no email).
- What rings: the live tap only (never a history re-read), an inbound DM to you (`dir: "in"`) — never your
  own sends, channel posts or agent↔agent traffic (the conversation store doesn't hold those), deduped by
  message key (a tap can deliver twice). Payload `{agent, preview ≤120 chars (m-model preview: a photo is
  "📷 Photo"), unread, url: "/m#/c/<agent>"}`; headers TTL 1 day, Urgency high, Topic = the agent (≤32
  base64url chars — an offline phone gets each agent's newest, not a backlog).
- Suppression: `/m` sends `{type:"presence", chat, visible}` on every route change, visibility change,
  socket open and ping. A push for agent X is dropped only while some socket reported X on a visible page
  within the last 40s (`PRESENCE_FRESH_MS`) — a zombie socket from a backgrounded phone must not mute it.
- Responses: 404/410 → that subscription is removed (logged); 413 → once more with a 40-char preview;
  429 → once more after Retry-After (≤5 min); anything else → a red log line with status + the service's
  reason, never the endpoint (a bearer URL).

Client (`web/app/sw.js`, scope `/`): every push shows a notification (iOS revokes subscriptions whose
pushes show nothing), tag `paw-<agent>` (one per agent, replaced), and sets the app badge from `unread`.
Tapping it focuses the open app and routes to the chat, or opens `/m#/c/<agent>`. The service worker also
keeps the `/m` shell (network first, cached copy only when paw is unreachable), so a launch with no
connection shows the app saying "offline" instead of Safari's error page; `/api/*` and `/ws` are never
touched by it.

Untested here: a real iPhone receiving a push from Apple's service. The encryption is pinned to the RFC
vector, the JWT verifies, and `scripts/e2e-web-push.ts` runs the whole path against a local stand-in.

### Not in this PR (follow-ups)

- `--tailnet-*` in the launchd web plist (`paw launchd`) — today the flags are passed by hand.
- `apple-mobile-web-app-status-bar-style: black-translucent` (header under the status bar): left at
  `default` — on iOS black-translucent draws WHITE status-bar text, unreadable over the light header;
  needs a device check per scheme first.

Test: `check:web-tailnet` (flags, the gate, every refused route vs loopback incl. the push routes, /ws
Origin + login, /m + manifest + icon + sw.js, the model incl. runPositions/plainError, m.js wiring),
`check:web-push` (RFC 8291 vector, VAPID JWT, 0600 files + refused modes, endpoint allowlist, which DMs
ring, presence suppression + expiry, 404/410 pruning, ping/pong, the routes), and the isolated
`scripts/e2e-web-push.ts` (own nats-server, real `paw web --tailnet-host`, a fake agent seat DMs you →
the stand-in push service gets one decryptable request):
`PAW_HOME=$(mktemp -d) PAW_SPACE=pushe2e-$$ PAW_RELEASE=dev PAW_COTAL_ROOT=$(mktemp -d) node scripts/e2e-web-push.ts`.
