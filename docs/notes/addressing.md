# Addressing: registry, adopt, rm, rename, worktrees, github

Moved verbatim from CLAUDE.md (2026-10-02 split). Index: [CLAUDE.md](../../CLAUDE.md)

## src/addressing.ts

- `src/addressing.ts` — folder→agent addressing. The mesh carries an agent's NAME but not its cwd
  (neither presence/roster nor `ps` expose it), so paw owns a per-space folder→name registry under
  `~/.paw/spaces/<space>/folders.json` (basename, collision-qualified with a path hash so two
  folders never share one agent). Plus `ensureAgentSpawned` (ps→spawn through `src/control.ts`),
  `ensurePersonaFile`, `controlCreds` (now only `paw status`'s JetStream read — see the control-rail
  section), `waitForPeerId`, and a stable per-space human id (`human.id`, for open-mesh reply
  redelivery).
  **Multi-instance (`agents.json` extras side-table):** N claude agents per folder. `folders.json`
  (`Record<folder, defaultName>`) holds each folder's DEFAULT agent — **UNCHANGED**, still one name per
  folder; `agents.json` (NEW, `Record<extraName, folder>`) holds ONLY the EXTRAS (2nd+ instances). An
  agent lives in EXACTLY one file — default in folders.json, extra in agents.json, NEVER both → nothing
  to sync → cannot desync; an absent `agents.json` (every existing 1:1 install) → `{}`, byte-identical
  to today. `--name <n>` on `paw chat`/`dm`/`open` spawns/addresses an extra at a FOLDER target
  (`registerInstance(space, folder, name)` writes agents.json under the SAME lock as folders.json,
  fail-loud if `name` cleans to empty or is already taken by any default/extra); no `--name` → the
  folder's default, unchanged. **Bare folder addressing (`paw chat .` / `paw attach .` / `paw dm .`)
  hits the DEFAULT when one exists** — extras stay opt-in via `--name`. **No default + exactly one extra
  → that extra** (`resolveFolderAgent`): `cd ~/paw-opencode && paw chat .` reaches `opencode1` (agent:
  opencode), it does NOT mint a sibling claude in folders.json. Several extras and no default → fail
  loud. `ensureAgentSpawned` already forwards persona `agent:` so the extra respawns as itself. Test:
  `check:addressing`. Global name-uniqueness is preserved across
  `Object.values(folders.json) ∪ Object.keys(agents.json)`: `folderToName`/`setFolderName`'s `taken` set
  now unions agents.json keys, `folderForName` falls back to `readAgentIndex(space)[name]` (resolves both
  a default and an extra), `listAgents`/`agentNamesForFolder` union the extras, `removeAgentName` drops an
  extra (leaving the default; `removeFolder` still drops a folder's default). Worktrees (`repo@branch`)
  stay the answer for parallel agents in SEPARATE dirs — this is specifically the SAME dir. New exports:
  `readAgentIndex`/`writeAgentIndex`, `registerInstance`, `agentNamesForFolder`, `resolveFolderAgent`, `removeAgentName`. Test:
  `check:addressing` (+ `check:concurrency` for the N-way `registerInstance` race).
  **Wake gate (`spawnAction`/`psRowAlive`, pure + unit-tested):** `ensureAgentSpawned` decides
  start | reuse | **restart** from the manager's ps ROW LIVENESS (`status`/`mesh`), not mere
  name-in-list. A crash/bounce leaves an agent LISTED but dead on the mesh (`status:"running",
  mesh:"offline"` — a process alive but its mesh link gone); the old gate reused any listed name, so
  `paw dm`/`paw chat` could neither wake it (skipped as "already running") nor reach it (not consuming)
  → timeout. Now a listed-but-dead row (`mesh:"offline"` or `status:"exited"`) → **restart** (ADMIN
  stop the zombie, then start fresh/resumed); `"absent"` (mid-start) counts as alive so a legit boot
  isn't killed — **but that is BOUNDED at the spawn site (`STARTING_GRACE_MS`, 2026-08-12)**: a boot
  that FAILS sits at `starting…` forever, so every wake path reused it and timed out — `paw chat
  research` said "isn't reachable on the mesh" against an agent listed as starting for THIRTEEN HOURS,
  and the suggested `paw down` wouldn't clear it either (the manager relists it on the way back up).
  The one state meaning "wait" was the one state nothing could recover from. `ensureAgentSpawned` now
  `waitForMeshLive`s an `absent` row for 15s and, failing that, RESTARTS it. The pure gate stays
  permissive (killing a live boot only costs a resume; the alternative cost 13h of unreachability). `paw status` uses the same `psRowAlive` so it agrees with `paw ps` (previously it marked
  any listed name "live", disagreeing).
  **Busy-guard (2026-08-27):** the restart branch used to despawn SILENTLY, and it fired on agents
  that were merely BUSY — a claude deep in a deploy/test run lags its presence, reads `mesh:"offline"`,
  and the next `paw dm`/`/api/dm` killed it mid-command ("my deploy got killed right after an inbound
  DM", research + queue-ea; queue release v119 stuck at `running` was this). `restartDespiteOffline`
  (pure, `check:addressing`) refuses the restart when the pinned transcript was written within
  `BUSY_GUARD_MS` (3 min) — the same local truth `inferBusy` uses; the DM simply waits in the durable.
  Every restart now logs its EVIDENCE (ps status/mesh + transcript age) to stderr, so the next kill
  is attributable in one grep instead of a week of symptom reports. Verified the counter-hypothesis
  with harbor: a 194s FOREGROUND command survived three mid-run DM deliveries untouched — DM delivery
  does not interrupt tools at the claude layer. SCOPE: this covers queue-ea's class (operator DM →
  despawn). research's dead `run_in_background` watchers were NOT this (its session context was
  continuous — no respawn happened). MEASURED cause, 2026-08-27, in this session: **the claude harness
  reaps a turn's `run_in_background` Bash tasks when that TURN ENDS** — a heartbeat task armed at a
  quiet moment beat at 10:47:44/10:47:54 and was dead by 10:48:04, the moment the turn closed, with no
  DM in flight and a 600s timeout untouched. The `status: killed` notice surfaces at the NEXT wake,
  which under dense DMs is always a DM's UserPromptSubmit — hence the false correlation. Monitor
  watches are session-scoped and survive. The brief now tells agents so. Two traps worth keeping (research's
  words): "the timestamp on a `killed` notification is the next wake, not the death" — notification
  times alone build the wrong model; and the respawn-vs-reap discriminator is whether the session's
  CONTEXT survived (a respawn destroys it, a reap doesn't). cotal's tmux
  runtime also exposes `interrupt()` = Ctrl-C into the pane, but nothing in the manager calls it.
  Side-find filed upstream (cotal feedback 80f52a2c): one DM to a mid-turn agent is delivered
  repeatedly (3× in 194s; 37× to a sleeping agent) — unacked-DM redelivery re-fires the wake nudge. Refined by research's controlled capture (addendum filed): an IDLE recipient with current
  presence gets exactly one delivery and it WAKES a turn (UserPromptSubmit) — redelivery is specific
  to recipients that can't ack promptly (mid-turn / asleep). RETRACTED same hour (research, correctly): a
  failed cotal_dm to paw-folder (`no peer "paw-folder"`) looked like presence lag on a healthy idle
  agent, but paw-folder's INSTANCE ID changed between research's two messages — the send landed in a
  reconnect/restart gap where there genuinely was no peer, i.e. the resolver was right. "Recently
  active" (`ACTIVE 14s`) does not mean "continuously alive". The busy-guard stands on queue-ea's
  killed deploys and v119 alone; do not cite the roster flake. Reproduced live: killing an agent's connector (mesh drops,
  process lives) makes the zombie; `paw dm` then restarts it back to idle, old proc reaped.
  **Spawn contract (cotal ≥ the v0.7 line):** the manager REQUIRES a persona file to start an agent
  (a bare name → `.cotal/agents/<name>.md` that must exist — no silent default-ACL fallback). paw,
  which addresses by folder, auto-generates a minimal ephemeral persona at
  `~/.paw/spaces/<space>/personas/<name>.md` (its `name:` is the agent's mesh identity) and spawns
  via `--config <abs>`. `ensureAgentSpawned` also forwards cotal's per-agent `--model` override.
  **Channel grants (`GRANT_LINES`/`withChannelGrants`, 2026-08-06):** that minimal persona now declares
  `allowSubscribe: [">"]` + `allowPublish: [">"]`. cotal's defaults are tight ON PURPOSE — an omitted
  `allowSubscribe` means "read exactly what you `subscribe` to" (itself defaulting to `[general]`) and
  an omitted `allowPublish` is a hard DENY (publishing is the dangerous capability, so it must be
  declared) — and paw declared NEITHER, so every paw agent could read only #general and post to NO
  channel: `cotal_join("team2027")` failed with "not within this agent's read ACL", and the whole
  channels surface (`paw web`, `cotal_send`) was inert for paw-spawned agents. `>` matches every channel
  (`channelInAllow`); it's the honest grant HERE because a channel ACL isn't a boundary in paw — agents
  already run `bypassPermissions` with full machine access and can read any channel through the CLI
  regardless of their mesh cred — and a narrower list isn't knowable, since channels are created at
  runtime. **`subscribe` is deliberately LEFT at `[general]`:** the ACL says what an agent MAY read,
  joining stays its own runtime act (`cotal_join`), so permission doesn't mean being woken by every
  channel in the space. **Quoting is load-bearing** — a bare `>` is YAML's folded-block indicator (the
  frontmatter is parsed as real YAML), so it must be written `[">"]`; `[>]` is a parse error. Existing
  personas SELF-HEAL on their next spawn (`ensurePersonaFile` upgrades write-if-absent PER KEY, so a
  persona that already states its own scope is never widened) — which means an ALREADY-LIVE agent keeps
  the old ACL until it restarts, since the cred is minted at launch. Test: `check:addressing`.
  **Ambiguity guard:** `assertUnambiguousTarget(space, target)` fail-louds when a BARE positional is BOTH
  a registered agent name AND the basename of a DIFFERENT folder in the cwd (the `paw log .`/`paw log
  <name>` wrong-session class). Exempts sigil-carrying targets (`.`, `./x`, `/x`, `~…`, `github:`,
  `<repo>@<branch>`). Called by chat/dm/open/log/rm/rename/adopt/sessions right after the space resolves.
  Tested hermetically in `check:addressing`.

## presence latch guard

- **`refuseOnPresenceLatch` (src/addressing.ts) + `probePresenceWrites` (src/presence-health.ts), 2026-10-14.**
  A disk-full broker latched `cotal_presence_paw` (every put unanswered; streams/consumers fine; only a
  broker restart clears it, cotal #1356). Every agent read offline, the busy guard passed (idle
  transcript), and `paw chat @evals` RESTARTED evals into a seat that could never register → spawn
  timeout, evals dead. Now `ensureAgentSpawned` (before the restart/despawn branch AND before a cold
  start) and `restartAgent` (before it stops anything) probe the store: one put of a non-JSON value under
  `$KV.cotal_presence_<space>.paw-probe-<hex>` (watchers drop non-JSON) + a filtered purge. Only a
  TIMEOUT (3s, `PRESENCE_PROBE_MS`) is a latch → throw "presence store isn't accepting writes … nothing
  was stopped or started; restart the mesh broker". No-responders = no bucket yet (fine); any other error
  (e.g. auth grants) is said on stderr and the gate proceeds as before. Healthy cost ~3–4 ms; it runs only
  on start/restart paths, never on reuse. `paw status` runs the same probe concurrently and leads its
  errors with the latch. Reproduced for real once on a 4 MB ramdisk filled to 100% (nats-server 2.14.7:
  "Critical write error: no space left on device"; still latched after freeing space). Test:
  `check:presence-latch` (private nats-server; a swallowing subscriber stands in for the latch).
- **Under auth (PAW_AUTH, remote spaces) the probe has its OWN cred, 2026-10-28.** It used to run with
  paw's control creds (`control-caller-privileged`, no `$KV`/`$JS` grant): the broker refused the put at
  once, so detection was OFF on every authed space and `paw start`/`move`/`status` printed a multi-line
  ⚠ AUTH-GAP block every time (team2027). Now each probe draws a fresh key `paw-probe-<hex>` and
  `presenceProbeCreds` (src/remote-creds.ts) signs a 60s in-memory user with the space's account signer
  whose ONLY grant is `pub $KV.cotal_presence_<space>.paw-probe-<hex>` (+ its own `_INBOX_<id>.>`). NATS
  wildcards are whole-token, so a `paw-probe-*` prefix grant is impossible — hence one cred per key. The
  cleanup on that path is a KV purge (`KV-Operation: PURGE` + `Nats-Rollup: sub` on the same subject) —
  a stream purge would need `$JS.API.STREAM.PURGE` on the WHOLE presence stream. The marker that stays
  ages out with the bucket's max_age (6s); cotal's watcher maps a PURGE of an unknown key to a no-op
  `markOffline`. The open-mesh path is unchanged (no cred, filtered stream purge). A `not-permitted` probe
  (signer not honoured) is now ONE line (`probeRefusedLine`) and still never blocks a wake. Test:
  `check:presence-latch` boots an operator-mode JWT broker (cotal `serverConfig`) and proves ok / purge
  marker only / latched / control creds refused / the cred can't touch another key or purge the stream.

## booting ≠ failed, plane-wide offline, spawn-lock wait (2026-10-14)

- **`starting` outcome.** On the readiness timeout `ensureAgentSpawned` re-reads ps: a running process
  not parked at a prompt (`startupWatch().stuck()`) returns `{spawned:true, id, starting:true}` instead of
  throwing; it throws only when the row is gone/`exited`, ps can't answer, or a prompt needs a human. A
  row found at `starting…` (`absent`) whose process runs and whose transcript was written within
  `BUSY_GUARD_MS` (`seatBooting` — a `--resume` boot appends before it registers) is left alone the same
  way (no restart); one that wrote nothing still restarts after `STARTING_GRACE_MS` (the 13-hour bound).
  Callers: `paw dm` waits for its presence and sends to that id, never the allocated principal (see
  "a starting seat has no inbox yet" below), chat/start/global say "still starting", the sleep host keeps the stand-in + backlog and re-asks the gate next tick (no failure counted).
- **`presencePlaneSuspect`.** The `global` loop: launchd's 60s `paw global` tick restarted it 562× (log:
  `status=running mesh=offline`, transcript 183–187s old — just past the busy guard, because each restart's
  own `--resume` boot refreshed the mtime). Every time global went offline, 14–28 other agents went
  offline in the same minute (manager.log "seat offline … process running") — the presence plane, not
  global; the new seat couldn't register either → 60s timeout → repeat. Now a running-but-offline row is
  NOT restarted when more than half of the other running seats read offline too (needs ≥2 others).
- **`SPAWN_LOCK_OPTS`.** `spawn.<name>.lock` waiters (ensureAgentSpawned + `paw claude --fg`) wait
  `SPAWN_LOCK_HOLD_MS` (~278s, summed from the waits a holder makes) and a LIVE holder's lock isn't aged
  out sooner (the generic 60s stale age could break a live mid-spawn holder). Dead pid → broken at once.
  Test: `check:wake-gate`.

## lone non-registering seat: restart backoff + "needs a human" cap (2026-10-14)

- **`src/restart-history.ts`.** A single seat whose process runs but never registers (healthy fleet, so
  `presencePlaneSuspect` doesn't fire) was restarted on every wake once its boot went quiet (~every 3 min:
  the launchd `paw global` tick, the sleep host's retry, any dm/chat), each restart killing its work. Now
  every AUTOMATIC restart of a running-but-not-live row (offline, or `absent` past the grace) is recorded
  in `$PAW_HOME/spaces/<s>/restarts/<name>.json` (`{restarts:[ms…], stuck?:ms}`). `restartVerdict` (pure):
  first restart immediate; the next waits 5m·2^(n-1) (5/10/20/40m) — a wake inside the backoff returns
  `{starting:true, id}` (a sender waits for its presence first) and says so on stderr; after `RESTART_CAP` (4)
  restarts within `RESTART_WINDOW_MS` (2h) and the last one's backoff, the seat is marked **stuck** (sticky):
  no more automatic restarts, and NO message is dropped silently — the gate returns
  `{starting:true, stuck:"⚠ <name> is stuck — restarted N× … needs a human", id}` and logs the evidence
  (ps row, transcript age, `startupWatch` cause — a tmux prompt it's parked on) to stderr. `stuckWarning`
  is what callers print: dm (`readyId`) sends only if the seat joins within `LIVE_AGENT_MS`, else exits 1
  with the warning + "the DM was NOT sent" + the retry command; chat keeps the line (2026-12-04 — it used to
  queue to the allocated principal, which an open-mesh seat that never connected has no inbox for);
  `paw global` prints the warning (exit 0); the sleep host keeps stand-in + backlog and logs it; `paw start`
  (nothing to queue) lists the stuck seats and exits non-zero. `paw status` notes `⚠ stuck … needs a human`. The record is deleted when the gate sees the seat live (reuse, or a spawn
  that reached the mesh) or on an operator `restartAgent`. Exited rows (process gone) are not budgeted.
  Corrupt record → throws (delete it). Test: `check:wake-gate` (fix 4).

## retirement-reserved name: bounded re-drive (2026-10-21)
A despawn starts cotal's retirement teardown (footprint + standing-authority revoke + auth-side
retirement) and the name stays reserved until it completes. A spawn right behind it (the wake gate's
zombie restart, `paw restart`) is refused with a structured `ai.cotal.ep.lifecycle-blocked` detail
(`blockedOp=retirement remedy=retry`); `replyOf` (src/control.ts) now keeps it as `ManagerReply.blocked`.
`spawnPinned` re-drives such a refusal (cotal: retrying re-drives the teardown) with backoff (500ms→1s since 2026-11-24, below) for
`RETIREMENT_RETRY_MS` (45s), printing ONE "waiting for cotal to finish retiring…" line. Exhausted →
`retirementRefusal`: says the agent is offline by paw's own stop, names a timing-out broker link when the
`(last attempt: …)` clause says timeout (team2027 2026-10-21: "membership inventory incomplete (timeout)"),
one `paw start <name> --space <s>`, cotal's raw facts on one dim line. Any other refusal is not retried.
CLI-side only (ensureAgentSpawned runs in the caller) — live without a release. check:wake-gate fix 5.

### restart races the retirement (2026-11-24)
team2027 manager.log, `paw restart` / `--agent` swaps: despawn → refused (+0.3s) → `static retirement X:
retired 1 issuance(s)` (+1.5s) → refused again → spawn lands only on the next 2s/4s/8s backoff tick. The hold
clear itself logs nothing on cotal 0.110's static path (`driveStaticRetirement`; only `retirementsPending`, a
count, reaches status), so the spawn retry IS the only observation of "retirement finished". The re-drive now
polls 500ms → ×1.5 → 1s cap (`RETIREMENT_STEP_MS`/`RETIREMENT_STEP_MAX_MS`), same 45s bound, same loud
`retirementRefusal`; a broker that times the teardown out (`static retirement X (…): timeout`) still takes
the full bound — that one is the broker, not paw.
- **Accepted, then retired before launch** (vercel 23:36): the spawn after two refusals was ACCEPTED, then the
  manager tore the new lifecycle down 21s later — `static retirement vercel: no credential-ledger row was ever
  released under uid <new uid>` — and no launcher line ran. `seatRetirement` (src/manager-log.ts) only knew the
  `retired N issuance(s) bound to uid` shape, so paw waited out the readiness budget and said "the manager
  logged nothing". It now matches any `static retirement <name>: …uid <uid>` line, and when the spawn followed a
  retirement refusal (`raced`) and the new seat was retired with no pid ever seen, ensureAgentSpawned spawns it
  ONCE more, saying so; a second such outcome throws, quoting the manager's line. That re-drive's spawnPinned
  gets `REDRIVE_RETIRE_MS` (10s) of reservation retries and no held-name window (the manager already logged the
  uid's final teardown; no process ever held the name). `SPAWN_LOCK_HOLD_MS` gains `RETIREMENT_REDRIVE_MS` =
  attempt 1's readiness wait (`SPAWN_READY_MS` + one witness read: the retirement line can land anywhere in it,
  ~23s for vercel) + those 10s + a spawn call → 578s, under the sleep host's 600s wake deadline (doctor's
  `SPAWN_LOCK_STALE_MS` follows). check:wake-gate walks the worst holder as a timeline, independent of the
  constant's addends, and asserts the wake-deadline margin ("retirement race", "spawn lands", "lock:").
- **Accepted, then rolled back by the manager** (team2027 2026-12-03 22:44 after `paw restart --full`: agent-browser,
  beads-d9yzp, devops, qa, release-manager, ux; 2026-12-05 22:40: release-manager). manager.log said only `static
  retirement <n>: retired 1 issuance(s) bound to uid <U>`, U being the uid the manager had just ACCEPTED — no `seat
  reaped` for U, no `static reconcile terminal` (the boot reconcile had completed minutes before, so it is NOT a
  reconcile/spawn race), and paw said "accepted … never reached the mesh within 23s … the manager retired it". Cause, in
  cotal 0.192's `seat-start.js`: after the acceptance the spawn still runs broker operations — the provisioning mint
  (withIssuer/withProvisioner) and, after the seat is launched, the `active` CAS on a FRESH `lifecycle-executor` connection
  (`maxReconnectAttempts: 0`). When one throws — on team2027 a broker that stopped answering (a stalled TLS dial waits out
  nats' 20s connect timeout: launch 22:43:51 → retirement 22:44:14; 12-05 22:40:35 is the instant paw's broker guard
  held a connection's requests) — the spawn's `finally` runs the "orphaned spawn" rollback: the exact-op static terminal
  on U. The seat never entered the manager's table, so freeSlot (the only `seat reaped` writer) never ran, and the
  error went only to the spawn goal's terminal, which paw does not read. A manual `paw start` worked because nothing
  was wrong with the agent. Since the vercel re-drive needed a retirement refusal first (`raced`) and no pid ever seen,
  it never applied. Now the re-drive keys on the rollback itself: THIS uid retired (`seatRetirement`), never reaped
  (`seatReaped`, src/manager-log.ts), no ps row, no live pid, and the budget never grew past `SPAWN_READY_MS` → one
  more spawn, said with the manager's line; a second rollback in a row is loud ("the manager never ran the seat … its
  reason is in the spawn goal"). A uid that WAS reaped (it ran and exited) is a launch failure and is not re-driven; a
  live pid is still `SeatAliveError` (#96). Reproduced on demand by `scripts/e2e-static-retire.ts`: an authed broker
  behind a TLS-terminating proxy that stalls the activation-CAS executor of one agent (the 2nd `lifecycle-executor`
  CONNECT for its new uid) — unfixed paw prints the incident's exact "within 23s … the manager retired it"; check:wake-gate
  "rolled back". Upstream: the silent rollback and the CAS-after-launch fragility are cotal's (report draft in the PR).
- **A manager still reconciling at boot** (chaos 4242 round 3b, 2026-12-05): a `paw restart --full` under B5's
  latency/timeout toxics brought up a manager that registered its service (so it answered the readiness ps) but
  refused every spawn with cotal's `unavailable`, `not-executed` "the manager is still reconciling accepted goals at
  boot; retry shortly (SPEC 13.6)" — paw read it as final: revived 0/14, and three `--wait-for 120` dms failed at once.
  spawnPinned now re-sends a spawn refused that way every 2s for `BOOT_RECONCILE_WAIT_MS` (20s; matched on cotal's
  wording, `isBootReconcileRefusal`); `SPAWN_LOCK_HOLD_MS` gains it → 598s, still under the 600s wake deadline.
  check:wake-gate "boot reconcile". (That manager then died of a startup timeout; the next one came up 108s later
  and the pending-revive list brought the fleet back — the restart's exit 1 was honest.)

## restarting a live process needs consent (2026-10-23)
- The gate's zombie restart (running process, off the mesh, transcript stale) killed live agents with
  nobody's go (`paw chat @2027-intern --space team2027`), against the repo rule. Now, right before that
  despawn, `ensureAgentSpawned` asks `opts.restartLive` (`RestartConsent`): `"allow"` restarts; a function
  is asked ONE line — `2027-intern looks stuck (off the mesh, silent 3h22m). restart it? [y/N] ` — and
  restarts only on y; absent = refuse. A refusal returns the stuck-shaped outcome (`{starting, stuck, id}`):
  nothing stopped, a dm says NOT sent unless the seat joins (readyId), and the headline names the command —
  `⚠ 2027-intern looks stuck (…) — NOT restarted without your go: \`paw restart 2027-intern#team2027\``.
  No restart is recorded in the backoff history. A dead/exited process or an absent agent respawns as before.
- Who passes what: `cliRestartConsent(flag)` = `--restart` ⇒ allow, else stdin+stderr on a tty ⇒ ask,
  else none. chat (startup; REPL `@name` only with `--restart` — readline owns the tty there), dm (via
  `sendAsYou`'s `restartLive`), open/attach (tty ask). Refuse: web, tidy, sleep host (mailbox), `paw global`
  keeper, `paw start`, runtime revive (now lists a refused agent as skipped). Allow: `restartAgent`
  (`paw restart`/optimize/adopt — the explicit verb) and teleport's start-here.
- `busy` outcome: the busy guard's NOT-restarting return now says `busy: true`; chat's unreachable error
  (`unreachableHint`) suggests waiting or `paw restart <name>#<space>` — never `paw down`, which tears down
  the whole space's mesh + manager for one agent. Test: `check:wake-gate` fix 6 + hint.

## unmanaged agents

- **An agent alive outside the current manager is REUSED, never duplicated (2026-10-05).** cotal ≥0.49
  spares a stopped manager's agents and the next manager does not adopt them (re-verified on 0.66.1 with
  the tmux runtime: SIGTERM the manager → claude keeps running, a fresh manager's ps is empty). The wake
  gate used to decide liveness from ps alone, so `paw chat @evals` tried to start a second evals and the
  two-writer guard refused with a misleading "`evals_2`-style duplicate" hint. Now, when ps lacks the
  name, `findUnmanagedAgent` asks two witnesses — the presence roster (`src/roster.ts`: live status +
  heartbeat < `ROSTER_FRESH_MS`, `paw sleep` stand-ins excluded) and a mesh process holding the name's
  pin whose env says `COTAL_NAME=<name>`/`COTAL_SPACE=<space>` (`meshIdentity`, `ps -E`). Either ⇒
  `{spawned:false, unmanaged:true, id}` and one dim line: `<name> is running but not managed by the
  current manager — talking to it directly; paw restart <name> re-adopts it`.
- `restartAgent` makes that note true: a name not in ps but held by its own mesh process gets that
  process SIGTERMed (operator-invoked only — `paw restart <name>`, adopt, `paw claude`), then a normal
  spawn with `reuseUnmanaged: false` (a just-stopped copy can still look live for seconds).
- When paw still refuses, `twoWriterRefusal` says it plainly: a standalone claude → `paw adopt "<cwd>"
  --resume <pin> --force`; a REAL duplicate (another COTAL_NAME on the pin) is named, and `paw stop <dup>`
  only when ps lists it, else `kill <pid>`; no invented `_2` hint.
- E2E: `scripts/e2e-unmanaged.ts` (own nats, real haiku agent, kill manager only → dm/chat reach it
  without a spawn → status `live (unmanaged)` → `paw restart <name>` re-adopts).

## paw adopt

- `src/adopt.ts` — `paw adopt [folder] [--resume <id|name>] [--name <n>] [--no-start] [--no-attach]` (`--session` aliases `--resume`):
  bring a PAST **or running** claude session back as a LIVE paw agent, **one step**. With no `--resume`,
  auto-picks the folder's NEWEST session via `latestSession` — **including one a live claude holds**. The
  two-writer guard then REFUSES + proposes `--force` (a takeover) when that newest session is live, rather
  than silently skipping to an OLDER session and leaving the running claude behind (the confusing "adopt
  succeeded but nothing was taken over" case — 2026-07-09). This EXPLICIT refuse-and-propose replaced the
  old `latestUnconflictedSession` silent-skip: `paw adopt ~` now surfaces "your live session is here —
  `--force` to take it over" instead of quietly mis-pinning an older one (which is still safe against the
  original `aleks` home-folder mis-pin, just louder). An
  explicit `--resume <id|name>` is honored exactly (the two-writer guard still warns/refuses there).
  Resolves under `~/.claude/projects/<encoded-cwd>/` — `--resume` accepts a transcript
  id OR a **named session** (`claude --session-name`/`/rename`), resolved name→id via `src/named.ts`,
  and VERIFIES the transcript's recorded
  `cwd` matches (the project-dir encoding is lossy; rejects a session-id with `../`), upserts
  `resume: <id>` into the folder's persona (CRLF-safe, never clobbers a frontmatter-free body), then
  `ensure()`s the mesh+manager and brings it live — but only **`restartAgent`** (stop + respawn) when
  the resume pin actually CHANGED; re-adopting the SAME session uses `ensureAgentSpawned` (no-op if live)
  so it doesn't churn the agent or leave ghost presence entries. The agent is **named after the session
  if it's named** (`/rename` → `folderToName(space, folder, sessionName)`), else the folder basename
  (first registration wins). A session id recorded under a different worktree → an error naming the
  owning folder (`locateSession`). `--no-start` keeps it pin-only/local (no mesh, no spawn). The connector's
  `resume:` injection makes the spawn launch with `--resume`, so it rejoins the mesh with full history.
  **Two-writers guard:** before starting, `liveSessionProcs` (src/named.ts) checks the
  `~/.claude/sessions` index for a LIVE process holding that session id; if one is a standalone `claude`
  TUI (no `--dangerously-load-development-channels` in its command line — paw's own mesh agents carry it
  and are excluded) adopt REFUSES with a `kill <pid>` hint, since two writers on one transcript corrupt
  it. **`--force` / `paw adopt .` is a MAKE-BEFORE-BREAK takeover, not a kill-first bypass:** it brings the
  new mesh agent up and CONFIRMS its mesh link is live via the manager's `ps` (`waitForMeshLive` —
  src/addressing.ts, NOT `waitForPeerId`: the control endpoint is `watchPresence:false` so its roster is
  always empty; `op:start` already blocks until the agent registers, so the confirm returns in ~ms),
  lifting the two-writer guard via `allowForeignWriter` for the brief overlap between the new agent
  connecting and the holder dying — THEN SIGTERMs the holder(s) (wait ~8s, SIGKILL any straggler), so a
  failed spawn NEVER strands the operator with a dead session (on a confirm TIMEOUT it stops the
  just-spawned agent first, so the holder stays the sole writer). Before the inline kill it re-checks
  `isSelfAncestor` on the live holders and REFUSES to SIGTERM a process it's running inside (a `ps`
  false-negative could otherwise slip a self-held session past the early self-detection). Residual: if the
  adopted name has QUEUED DMs the new agent may take a turn inside the (seconds-long) overlap — an accepted
  tradeoff; in the self case the old claude is idle (blocked on this very command).
  **Self-adopt (`paw adopt .` from INSIDE the very claude that holds the session, 2026-07-13):** killing
  your own ancestor mid-command would kill the adopt, so when the holder is a process ANCESTOR
  (`selfSessionProc`/`isSelfAncestor`, src/named.ts) adopt hands the takeover to a DETACHED child
  (`spawnDetachedAdopt` — reparented to launchd, `COTAL_*` stripped, `PAW_ADOPT_INFLIGHT=1`, runs the
  synchronous `--force --no-attach` takeover, then `finishDetachedAdopt` drops the pidfile) that outlives
  the old claude — **no `--force` needed** (adopting the session you typed the command in is unambiguous).
  Guarded by an `adopt.pid` in-flight file (`adoptInFlight` — no stacking a second takeover) + an
  `adopt.log`, mirroring `paw restart`'s self-detach (macOS has no `setsid` → node-detached spawn). A
  NON-self takeover (`--force` from another terminal) runs the same make-before-break INLINE and, on a real
  TTY, **auto-attaches in place** via `attachResolved` (src/open.ts) unless `--no-attach`. **`--name <n>`**
  overrides the agent name (sanitized via `sanitizeAdoptName`; fail-loud if it sanitizes empty), winning
  over the session's `/rename` name. `--no-start` only warns. (paw can't stop the reverse — a `claude -r`
  you launch AFTER adopting — that's outside paw; the adopted agent's mesh name is the **folder** name
  unless `--name`/a named session sets it.) Test: `check:adopt` (self-ancestor/sanitize/parseArgs/in-flight).
  **One agent per session, and no silent re-pin (`assertSafeRepin`, 2026-09-14):** the operator ran
  `paw adopt --resume 159777dd . ` meaning "add an agent" — it re-pinned the folder's DEFAULT (`evals`
  lost its session, only a `note —` line said so), a second try with `--name arena-tier-list` pinned the
  SAME session again, and a manager-numbered `evals_2` ended up running `--resume 159777dd` beside
  `arena-tier-list`: two live writers on one transcript. The two-writer guard never saw it because both
  holders were MESH agents, which it excludes by design. Now, checked BEFORE the name is registered (a
  refusal leaves no half-made agent): (1) a session any OTHER persona in the space already pins is
  refused, `--name`/`--replace`/`--force` included; (2) an EXPLICIT `--resume` that would change an
  existing default's pin needs **`--replace`** (the refusal names both `--name <new>` and `--replace`);
  a bare `paw adopt .` keeps its re-pin-to-latest behaviour; (3) re-adopting a session an agent of THIS
  folder already runs targets that agent instead of minting an extra named after the session. Also: a
  transcript STORED under another project dir (claude started in a worktree, then cd'd — evals'
  eb587d4d lives under `…evals--claude-worktrees-feat-runtime-config-fingerprint`) but RECORDING this
  folder's cwd is now found (`locateSession` returns the dir); "not found" there had broken adopt's own
  undo hint, which now includes `--replace`. Verified live against the real registry (refusals left
  folders.json/agents.json/personas byte-identical).
  **A WORKTREE session is adoptable FROM THE REPO ROOT (`sameRepoWorktree`, 2026-09-14):** `paw sessions`
  run at the root is repo-aware and lists every worktree's sessions, but adopt refused those same ids
  ("belongs to <worktree>, not <root>") — the operator's point: "worktree sessions should be adoptable
  from the repo root, we were supposed to make worktrees invisible". An explicit `--resume <id>` whose
  recorded cwd is a worktree of the TARGET's repo (`git worktree list` from its toplevel, both
  directions) now retargets the adopt to that worktree, announcing it; the agent still registers to the
  WORKTREE's folder (that is where its cwd is). An unrelated project is still refused, naming its folder.
  The post-adopt hint names the AGENT (`paw chat <name>`), not `.` — from the root `.` is a different
  folder, and a folder target reaches that folder's DEFAULT, not the extra just adopted.

## paw rename

- `src/rename.ts` — `paw rename <folder|name> <newname>`: relabel an agent — the set is chat --fresh = new,
  adopt = resume, **rename = relabel**. `renameAgentOnDisk` (pure, unit-tested) renames the folders.json
  entry (`setFolderName`) and MOVES the persona file (resume pin + body kept, `name:` frontmatter
  rewritten to match), so the agent keeps its session. Fails loud on a no-op, an empty/invalid name, an
  unmapped target, or a name already held by a DIFFERENT folder (it pre-checks `folderForName` because
  `setFolderName` would otherwise silently hash-qualify). The first arg resolves as a known agent NAME
  (reverse lookup), a `<repo>@<branch>` worktree, or a folder path. If the agent is LIVE it's retired
  under the old name (`stopAgent`) and respawned under the new one (`ensureAgentSpawned`, resumes via
  the moved pin); if not live, only the on-disk state changes. In NEEDS_MANAGER. Test: `check:rename`.
  Its open beads, company rosters and **cron jobs** follow the new name (`moveCronJobs`, 2026-11-12). A name
  with no `--space`/`#space`/PAW_SPACE that isn't in the default space but is in exactly one other local
  space uses that space, with a note (`defaultedSpace`, shared with relocate); two spaces → fail loud with
  both commands.
  **Self-rename (2026-11-24):** inside an agent, `paw rename <newname>` (or naming yourself) hands off to a detached
  child that waits for the turn to end, then renames + respawns + DMs it under the new name; every rename is
  recorded in `spaces/<s>/renamed.json`, which `paw chat` follows. While one is queued, `spaces/<s>/renaming.json`
  marks it: chat shows `◌ renaming to <new>…` and holds lines until the new name is live (2026-11-25).
  → [cli.md#paw-hire](cli.md#paw-hire)

## paw move

- `src/move.ts` — `paw move <agent>[#<from>] --to-space <to> [--as <newname>] [--keep-beads] [--dry-run]
  [--yes]`: move an agent to ANOTHER SPACE on THIS machine (teleport is the other axis: same space,
  another box). Replaces the hand recipe used twice for paw → team2027 (stop, cp persona, back the old
  one up under `moved-to-<to>/`, cp the kit dir, start). `<agent>#<from>` hoists like every agent verb
  (`ADDRESS_ARGS.move`); `--to-space` takes a bare space name, which must be known (a local space dir or
  a `paw mesh add` record).
- **Moves** (`moveItems`): `personas/<name>.md` (pin + body kept, `name:` rewritten on `--as`),
  `kit/<name>/` (system.md + schedules), `restarts/<name>.json`, `unstick/<name>`, `unstick-tool/<name>`,
  and a paw-owned hermes profile `$PAW_HOME/hermes/profiles/<from>-<name>` → `<to>-<new>` (renamed, not
  copied: it holds the login; an adopted `hermesHome:` is the operator's and stays put). The source copies
  go to `spaces/<from>/moved-to-<to>/` (persona at its root, the rest at their relative paths) — never
  deleted; a second move to the same space uses a stamped subdir, so a backup is never overwritten.
- **Stays, on purpose:** the session/transcript (keyed by the folder, which doesn't change) and the beads
  (one machine-wide db, assigned by name). On `--as` its OPEN beads and company rosters follow the new name
  (`reassignOpenTasks` + `renameInCompanies`, exactly as `paw rename`; `--keep-beads` opts out).
  `teleport-beads.ts` is NOT reused: it moves beads between two dbs over a transport, and here there is one
  db. Also left: `headless/<name>/` (runtime pipes, recreated per launch), `spawn.<name>.lock`, sleep
  stand-in keys (an identity on the SOURCE mesh), DMs still queued on the source mesh, and space-wide
  files that merely mention the name (peers.json, tidy.json, stale-forward.json, cursors, images, the
  legacy folders.json/agents.json the personas replaced at registry.v2). The login fleet job is not
  rewritten (it is one space's list) — the plan notes it when it names the agent.
- **Refuses** (`moveBlockers`, each with its fix): unknown/same target space, the name taken in the target
  (any persona there — `--as`), the target's DEFAULT agent for the same folder (two defaults would make
  the folder ambiguous; an extra may join), an existing target path, an orphan persona (no `pawCwd:`), a
  `teleported:` marker, a foreground `paw claude`, a sleeping/waking agent, a two-writer conflict (any
  process on its session that is not its own managed seat in the source), a live seat the manager here
  doesn't own, the new name already present on a REMOTE target's mesh, and — without `--yes` — a running
  agent whose transcript was written < 10 min ago (`MOVE_BUSY_MS`).
- **Consent:** the wake-gate rule (#28): a tty asks `[y/N]` (saying it will stop + restart it when it
  runs), no tty refuses, `--yes` approves. `--dry-run` prints the plan and stops.
- **Cutover** (`applyMove`, stop/start injected): stop in the source and wait for the session to be let go
  (still held → restart it there, nothing moved) → write the target (`wx`/`errorOnExist`, under both
  spaces' registry locks) → rename the source copies into the backup → start in the target ONLY if it ran.
  Any failure undoes every disk step in reverse, stops a half-started target copy and restarts it in the
  source. Test: `check:move` (plan text, backup, every refusal, hermes, rollback, `--as` beads on a temp db).
- `paw teleport` on a space only this machine serves now points at `paw move … --to-space <remote>` first.

## paw relocate

- `src/relocate.ts` — `paw relocate <agent>[#<space>] <new-folder> [--all] [--archive-old] [--dry-run] [--yes]` (2026-10-28):
  the agent's FOLDER moved (or should move) on disk; the agent follows it. Incident: `skills` ran in
  `~/Github/team2027/2027-skills`; the operator ran `mv 2027-skills skills`; its `cwd:` was gone, so it
  couldn't come back, and its transcript sat under `-Users-aleks-Github-team2027-2027-skills`. (`paw rename`
  relabels the agent; `paw move` changes its space; relocate changes its folder.)
- **Two shapes, read from the disk:** old there + new absent → paw MOVES it with one `rename(2)` (a parent
  that doesn't exist or another filesystem refuses — never copy+delete; `mv` it yourself, then rerun to
  re-point); old gone + new there → the operator already moved it: re-point only. Both or neither present,
  the same folder, or a folder inside itself → refused. The new folder is `~`-expanded, resolved against the
  cwd and real-pathed as far as it exists.
- **What follows:** the persona's `pawCwd:` (only that line; other persona lines that still name the old path —
  `claudeArgs --add-dir`, `acpCommand` — are listed, not rewritten); legacy `folders.json`/`agents.json`
  entries in every local space (read only before `registry.v2`, kept true anyway); the session chain
  (teleport's `sessionChain`: continued-in predecessors + successors, `<id>.jsonl` + the `<id>/` sidecar —
  subagents, tool results) COPIED into the new folder's project dir in each transcript root (claude's, and
  kit's store per `storage:`), with `cwd` fields rewritten by teleport's `rewriteCwdText` (a cwd under the
  folder keeps its place; message text untouched); the auto-memory, merged into the dir the NEW folder is
  keyed by (`claudeMemoryBase`: canonical git root — a repo root that moves takes its memory key with it,
  plus Claude Code worktree slugs' older memory; a subfolder of a repo that stays keeps its key, "memory
  stays"). `memoryManifest` gained an optional `base` for when the old folder is already gone.
- **Originals stay** in the old project dirs as the backup (said in the plan and the result). A transcript
  copy that already exists identical is skipped; a DIFFERENT file at the destination (transcript or memory)
  blocks — never overwritten; only dream's `.last-dream` takes the newer stamp. Same id in two project dirs:
  `transcriptPath`/`transcriptPaths` now return the NEWEST copy within a root (was readdir order), so paw's
  readers follow the copy the agent appends to. Verified live (claude 2.1.312, 2026-10-28): `--resume <id>` from the new
  folder appends to the new dir's copy, stamped with the new cwd; the original does not grow.
- **Other agents** whose `pawCwd:` is the old folder or under it, in ANY local space, are listed and refused;
  `--all` takes them along (each keeps its place inside the folder). Session strangers (two writers), an
  unmanaged seat, a teleported/foreground/sleeping agent refuse as in `paw move`; a running agent whose
  transcript was written < 10 min ago needs `--yes`.
- **Consent + cutover** (`applyRelocate`, stop/start injected): plan first; a tty asks `[y/N]` (naming who
  will be stopped and started), no tty refuses, `--yes` approves, `--dry-run` stops after the plan. Stop every
  running mover and wait for its session to be let go → re-plan (the transcript grew while it ran) → `mv` →
  copies (`wx`/`COPYFILE_EXCL`) → personas (under the registry lock) + legacy files → start whoever ran, in
  the new folder; it resumes its pin. Any failure undoes every step in reverse (folder moved back, copies and
  the dirs paw created removed, personas restored byte-for-byte) and starts them again where they were.
- **Said, not done:** `~/.claude.json` per-folder settings (`mcpServers`, `allowedTools`, …) are noted, not
  copied (claude writes that file without a lock); a moved git checkout with linked worktrees (or a moved
  linked worktree) gets the `git -C <new> worktree repair` hint.
- **Self-relocate, `--archive-old`, space pick, links (2026-11-04, canary-env's feedback):**
  - An agent relocating ITSELF (`COTAL_NAME`/`COTAL_SPACE` of a running mover, or an ancestor process holding
    its session — `callerIsMover`) can't run the cutover inline: the stop kills the command. Every check
    (disk + live blockers, consent) runs in the CALLER, then `spawnDetachedHandoff(space, "relocate", …)` (the
    generalized self-adopt machinery in lifecycle.ts: `<kind>.pid` under a lock, `<kind>.log`, COTAL_* stripped,
    `PAW_RELOCATE_INFLIGHT=1`) runs `paw relocate … --yes`; the caller prints "THIS session ends and resumes in
    <new folder>" + the log path. The child waits `SELF_HANDOFF_GRACE_MS` (5s, so the tool result lands), cuts
    over, then DMs each caller-mover (`PAW_RELOCATE_WAKE`) "relocated … resume" — or "failed … see relocate.log"
    after a rollback — and drops the pidfile. The caller's own fresh transcript doesn't count as "busy".
  - `--archive-old`: both folders exist → rename the OLD one to `<folder>.archived` (`.archived.2`, …) and
    re-point to the new one. Still never merges; the blocked message names the flag. Rolled back like a move.
  - Space: `relocate` is a caller-space verb (src/space.ts). A DEFAULTED space (no `#space`/`--space`/PAW_SPACE —
    `noteSpaceChosen` in bin/paw.ts) that lacks the agent gives way to the ONE local space that has it (said on
    stderr); several, or a chosen space → fail loud printing each exact `paw relocate <a>#<s> <folder>`.
  - relocate ensures the manager with `quietForeignManager`: it stops/starts on whatever manager already runs
    the agent, so "adopting an existing manager paw doesn't own — its runtime may not be …" doesn't apply.
  - Plan notes for links that break (`linkNotes`): absolute symlinks inside the folder into it (`.git`,
    `node_modules` skipped, 20k-entry cap said), symlinks beside it and in `$HOME` pointing at it, and each
    linked git worktree by path (+ `worktree repair`). Said, never fixed — paw can't see every link on disk.
- `paw rename <word> …` where the word is neither an agent nor a folder here used to die on
  `ENOENT: lstat '…/2027-skills'`; it now says `no agent named "2027-skills"` and, when a registered agent's
  folder by that basename is gone, points at `paw relocate <agent> <new-folder>` (`noAgentNamed`, src/rename.ts).
- Tests: `check:relocate` (temp HOME + PAW_HOME: the incident, paw-moves, every refusal, `--all` across
  spaces, memory clash + git-root keys, rollback, the rename message) and `scripts/e2e-relocate.ts` (own
  nats, real haiku agent: learns a word, folder moved by hand, `relocate --yes`, same session id in the new
  folder, still knows the word; then paw moves it again; new copy grows, backup doesn't).

## paw rm

- `src/rm.ts` — `paw rm <name|folder|repo@branch|github:owner/repo>`: **forget** an agent — the set is
  chat --fresh = new, adopt = resume, rename = relabel, **rm = forget**. Stops it if live (`stopAgent`), drops
  its folders.json mapping (`removeFolder` in addressing — locked RMW), and deletes its persona. The
  claude **transcript is ALWAYS kept** (it's the conversation; prints a `paw adopt --resume <id>` revive
  hint). `resolveRemoval` (exported, unit-tested) resolves the target three ways with NO spawn/clone: a
  registered agent NAME (`folderForName`), a folder/worktree/`github:` handle mapped in the registry
  (a github handle → its clone dir via `repoDir`, never fetched), or an **orphaned persona** (a
  `personas/<name>.md` with no mapping left — e.g. after a folder was re-registered under a new name).
  Fails loud if the target matches none. In NEEDS_MANAGER (to stop a live agent; no-op if offline).
  Test: `check:rm`. Pairs with the always-new birth semantics: `paw rm` then `paw chat --fresh` for a
  clean reset.
- **Run by an agent on itself** (`scripts/e2e-archive.ts` part A, 2026-11-20, pty runtime — what the live spaces run;
  three runs): the guess was that the stop kills the command before it deletes the persona. Refuted: the seat is
  reaped (`seat reaped: rm-self … this manager stopped it`) in the same second the command prints `✓ removed …
  persona deleted` and exits 0 — the Bash child outlives the reap. What it does do is stop the agent inside its own
  turn, keep nothing to restore from, and leave its folder, cron jobs and GitHub watches; an agent retiring itself
  uses `paw archive` (below). tmux/cmux runtimes were not measured.

## paw archive

- `src/archive.ts` (+ `archive-store.ts`, `archive-worktree.ts`) — `paw archive [<name|folder>] [--keep-worktree]
  [--now]`, `paw archive --list`, `paw unarchive <name>` (2026-11-20): **retire** an agent whose task is done — the
  `/hire` flow's last step (a bead agent owns its task through PR, merge and a prod check, then archives itself).
  rm = forget; archive = retire, with everything kept to bring it back.
- **Self vs outside.** No name inside an agent = itself (`COTAL_NAME`/`COTAL_SPACE`, else the registered agent whose
  pinned session an ancestor process holds — `selfIn`/`callerIs`; an agent of another space is told to name
  itself). Self: every refusal runs in the caller, which prints "archived once THIS turn ends — the reply you write
  now is your last" + a PREVIEW of the folder verdict (so it can still push/clean), then `spawnDetachedHandoff(space,
  "archive", …, {key: name, cwd: $PAW_HOME})` — keyed per agent (`archive.<name>.pid|log`: two agents may retire at
  once; the HandoffKind helpers gained `key` + `cwd`), cwd outside the folder it may remove. `--now` on yourself is
  refused. From outside (a shell, or another agent such as the hirer) archive runs inline.
- **Space.** A defaulted space yields to the caller's `COTAL_SPACE` (`archiveSpace`); `--space`/`#space`/PAW_SPACE
  stand. Done in archive.ts, NOT by adding the verbs to `CALLER_SPACE_VERBS`: src/space.ts is in the manager's
  import graph, and touching it makes the release need a full restart (check:doctor's A1 caught it).
- **The wait.** The child (and an outside archive without `--now`) waits until the turn has ENDED: `collectStatus`'s
  row over ONE presence watch for the whole wait (a fresh observer per poll leaves KV consumers behind — beads-eic),
  i.e. presence `idle` and not `busy` (the transcript's turn markers; kit/hermes/acp by presence). Ended must hold
  `IDLE_SETTLE_MS` (8s); a `paw restart` in flight counts as not ended; bound `IDLE_WAIT_MS` (30m). Past it nothing
  is stopped or archived; the child DMs the agent "gave up" and logs it. Never a stop mid-turn.
- **Retire** (`retire`, injectable deps): drop it from `restart-revive.json` BEFORE the stop's ensure() (an ensure
  that brings the manager up revives that list) → stop (`stopAgent`, or SIGTERM + unregister a foreground `paw
  claude`; sandbox reaped) → wait ≤30s for its session to be let go → under the registry lock the persona MOVES to
  `spaces/<s>/personas/archived/<name>.<stamp>.md` beside `<name>.<stamp>.json` (at, by, folder, extra, harness,
  session, transcript path, stopped, worktree verdict, what came off the revival paths). The persona IS the
  registration (its `pawCwd:` is the folder mapping), so this alone unregisters it; every personas-dir reader lists
  top-level `*.md` only. The transcript is never touched.
- **Nothing brings it back by itself** (each proven in `check:archive`):
  - `live.json` — the name is dropped (`dropFromLiveRecord`); the keeper only re-records names with a persona.
    `paw start --boot` therefore never wants it; a fleet plist that BAKES the name skips it as "not registered"
    (said in the archive output — after an unarchive the plist would start it at login again).
  - `restart-revive.json` — dropped (`dropFromReviveList`; a leftover name would make the next revive fail loud).
    An archive is refused while a `paw restart` is in flight.
  - cron — its jobs move into the record (`takeCronJobs`); a stray fire would be `unfireable` (not registered).
  - GitHub relay — its watches + mutes move into the record; its follower rows and queued DMs are dropped under the
    sweep lock (`forgetAgent`); branch/author follows read registered personas.
  - sleep — its sleep record is cleared (a DM to a stand-in can't wake it; the host's wake also checks
    `agentRecord`).
  - office — nothing to do: the bridge walks a row-less agent out and forgets its token on its next pass.
  - keeper revive paths, `paw start [<name>]`, DM/chat wakes, the artil relay, `paw status` — all read registered
    personas; there is none. `paw restart` revives only what ps shows running.
  - refused: a teleported / another machine's record (`assertMutableByName`), a persona `machine:`-stamped for another
    machine on a remote space, and the keeper's own `global` (its tick re-creates it every minute).
- **The folder** (`judgeWorktree`) is removed only when ALL hold, else kept with every failing rule said: a LINKED git
  worktree at its root (never a main checkout, a subfolder, a non-git folder; not `locked`); `git status --porcelain`
  clean apart from untracked `node_modules` (a symlinked one shows as untracked; ignored files are git's business —
  `git worktree remove` takes them too); HEAD in `origin/<default>` (origin/HEAD, else `ls-remote --symref`; fetched
  first, best-effort) OR exactly the `headRefOid` of a merged PR of its branch (`gh pr list --head <b> --state
  merged`; the branch name alone never counts); nothing unpushed (`rev-list HEAD --not --remotes` empty, or HEAD is
  that merged PR's head — GitHub has it though it deleted the branch); no live process with its cwd in it (`lsof -d
  cwd`, after ≤15s for the stopped agent's processes to leave); no registered agent in any space with its folder
  there or below. Removal = `git worktree remove [--force only for node_modules]` + `git worktree prune`, branch kept;
  the record keeps main checkout, branch, head and a node_modules link target. `--keep-worktree` skips it.
- **`paw unarchive <name>`** restores the NEWEST archive of that name; refused (nothing changed) when the name is
  taken now, another machine runs it on the mesh, its session is pinned by another persona now (two writers), or its
  folder has another default agent now. A folder paw removed is put back with `git worktree add <path> <branch>`
  (detached: `--detach <head>`) + the node_modules link; a deleted branch or a folder removed by hand fails loud with
  the exact command. Persona back under the registry lock; the record moves to `archived/restored/`. Left OFFLINE:
  cron jobs and GitHub watches stay in the record (said), so nothing schedules it; `paw start <name>` / a chat
  resumes its pinned session.
- Tests: `check:archive` (hermetic: args, self/outside/child, the wait + bound, every folder rule on real git repos
  with a local bare origin and a faked gh, every revival path, unarchive and its refusals) and `scripts/e2e-archive.ts`
  (own nats, real haiku agents in merged worktrees: A = self-`rm`, B = self-archive as the last step, restart / start /
  start --boot / keeper tick don't revive it, C = unarchive + start resumes the session, still knows a word).

## named sessions

- `src/named.ts` — named-session resolution. `claude --session-name`/`/rename` write the human name into
  `~/.claude/sessions/<pid>.json` (the transcript file stays UUID-named), so `resolveNamedSession(folder,
  name)` scans that index for a `{name, cwd===folder}` match (most-recent wins) and `namesForFolder`
  maps id→name for the listing. Read-only; tolerates partial index files.

## github handles

- `src/github.ts` — github-handle addressing: `github:owner/repo[#branch]` (branch delim is `#`, not
  `@`) adopts a REMOTE repo by cloning it ONCE (blobless `gh repo clone … -- --filter=blob:none`, the
  upstream directly — **no fork**) into `<PAW_HOME or ~/.paw>/repos/<owner>/<repo>` and resolving to
  that folder. Idempotent (an existing `.git` checkout is reused, never re-cloned); a `#branch` is
  checked out, **CREATED if missing** (local → checkout, remote-tracking → checkout, else `checkout -b`).
  All sync (execFileSync) since `resolveFolderArg` is sync. `parseGithubHandle`/`ghCloneArgs` are pure
  + unit-tested; owner/repo validated against GitHub's charset (also blocks traversal/argv injection),
  unsafe branches (`..`, leading `/`, control chars) rejected. Fails loud if `gh` is missing or the
  clone fails (points at `gh auth status`). Test: `check:github`.

## github pasted URLs

- `src/github.ts` accepts a PASTED URL under the `github:` sigil (2026-08-24):
  `github:https://github.com/o/r`, `github:github.com/o/r/`, `github:git@github.com:o/r.git` all peel
  to `o/r` (+ `#branch` kept) — the old error `invalid owner "https:"` was true and useless.

## worktrees

- `src/worktree.ts` — worktree addressing: `<folder>@<branch>` (a LOCAL repo; `<owner>/<repo>@<branch>` is the
  GitHub form below) resolves (via `git worktree list`) to the
  folder of the worktree that has `<branch>` checked out. **Strict v1: resolves an existing worktree,
  fails loud if the branch/worktree is missing (never auto-creates).** `resolveFolderArg(target)` is
  the shared entry point used by chat/open/adopt/dm — it now resolves `github:owner/repo[#branch]`
  (clone via `src/github.ts`) first, then a `<repo>@<branch>` worktree, else a plain folder.
  `paw sessions <repo>` is repo-aware: lists every worktree + the claude transcripts inside each;
  `paw sessions <repo>@<branch>` shows just that worktree.

## github branches: `<owner>/<repo>@<branch>` (#88)

- `<owner>/<repo>@<branch>`, `gh:<owner>/<repo>@<branch>` and `github:<owner>/<repo>@<branch>` resolve
  EXACTLY like `https://github.com/<owner>/<repo>/tree/<branch>`: reuse (or blobless-clone) the paw clone,
  then add or reuse the STANDARD worktree `<repo>.worktrees/<repo>-<branch slug>` (src/repo-layout.ts) via
  `resolveBranchTarget(…, { exact: true })` in src/address.ts. The parser is `parseGithubBranchRef`
  (src/github.ts). Before #88, `paw open firegoat-ai/evals@feat/x` fell into the LOCAL worktree resolver
  and failed `"firegoat-ai/evals" is not a git repository`; an agent then hand-made a worktree at a path
  that looked like a separate repo.
- **Disambiguation:** a bare `<x>/<y>@<branch>` is GitHub only when `<x>/<y>` is exactly one slash, the
  owner is a GitHub name, and `<x>/<y>` is NOT a local path from the cwd. A local folder always wins
  (`<folder>@<branch>` = an EXISTING worktree of that local repo, unchanged, never creates). `./x@b`,
  `~/x@b`, `/abs@b`, `a/b/c@b`, `repo@b` stay local. `github:o/r#branch` (the `#` form) is unchanged —
  it checks the branch out in the shared clone and may create it; `gh:o/r@b` USED to mean that too and
  now means the per-branch worktree.
- **Never creates a branch:** the branch must exist on ORIGIN (`refs/remotes/origin/<b>`; a miss fetches
  just that ref, so a branch pushed after the clone works) — a missing one fails loud naming it, and a
  local-only head in the paw clone is refused too. An existing standard worktree is reused WITHOUT
  touching the network (a warm agent keeps its handle after the branch is deleted on origin). A branch
  already checked out elsewhere (the clone's own default branch) resolves to that checkout — git never
  checks one branch out twice; `o/r@main` is the clone itself (kind `repo`). The `/tree/` URL path gets
  the same reuse plus a one-shot `git fetch origin` retry on a miss.
- Non-minting verbs (adopt/rename/sessions via `resolveExistingFolderArg`, rm) find the worktree paw
  made, never clone/fetch; none yet → "`paw open o/r@b` creates it". A `<folder>@<branch>` on a
  non-repo names the GitHub forms in its error. `paw help open` lists every form.
- Test: `check:addressing` (parse table, every form → the same worktree as the URL, stale-clone fetch,
  missing/local-only branch refusals, local-folder precedence — a local bare repo is "origin", the paw
  clone pre-made so gh is never called), `check:dispatch` (the real CLI fails loud before any agent).

## name#space

- **`<agent>#<space>` = `<agent> --space <space>`** (2026-10-19), everywhere an agent is named:
  `paw chat @2027-intern#team2027`, `paw dm 2027-intern#team2027 "hi"`, `paw log intern#team2027`.
  ONE parser, `splitAddressSpace` in `src/dispatch.ts`; `hoistAddressSpace(cmd, args)` runs in
  `bin/paw.ts` BEFORE the mesh/manager gate and the default `--space` injection, so a remote space's
  broker/manager is the one ensured. Which argv slots are addresses lives in `ADDRESS_ARGS` (per
  command: value-taking flags to skip, positional slots, `--name` values) — a message body is never
  read (`paw dm a "see #12"` is safe). Covered: chat, dm, open/attach, log, sessions, stop (+`--name`),
  rm, rename (both slots), adopt (+`--name`), status, start, sleep, inbox, restart, unstick, type
  (`@name#space` only — a bare first word may be the text; a bare `name#space` + text fails loud
  asking for `@`), nice, persona, optimize, top, tidy, launchd install, ask (role), msg/history
  (`#chan#space`), claude (`--name n#space`; `--space` is inserted FIRST since claude's parser stops at
  the first claude arg). Not covered (they name no agent): who, files, watch, bind, web, global, mesh,
  spaces, hub, runtime, release, mcp, acp-host, completion, `paw cotal …`.
- **Rules.** Split on the LAST `#`. The space must exist — the current or default space, a dir under
  `$PAW_HOME/spaces/`, or a `paw mesh add` record — else fail loud listing the known ones. Several
  addresses on one line must agree; an explicit `--space` that disagrees fails loud (`paw won't
  pick`); an agreeing one is fine. Agent names (`sanitizeAgentName`: `[A-Za-z0-9_-]`) and space names
  (`checkSpaceName`) cannot contain `#`, so a second `#` in a name fails loud.
- **Precedence** (first match wins): no `#` → untouched; `http(s)://…`/`web:…` → untouched (fragment);
  `github:`/`gh:` → the FIRST `#` (gh's `@`) is the BRANCH as before, so `github:o/r#team2027` is
  branch `team2027`; a later `#<known space>` (`github:o/r#main#team2027`) fails loud, because a
  branch may contain `#` — use `--space` with handles; bare `#chan` → channel, `#chan#space` → that
  channel on `space`; an EXISTING path containing `#` → that folder, unless its suffix is also a known
  space (fails loud: both readings are real); else name/folder/`repo@branch` + space
  (`paw@feat#team2027` = the `paw@feat` worktree's agent on team2027).
- **One-space surfaces.** chat's REPL (`@name#space`, `/dm name#space`, `#chan#space`) and paw web
  (`/api/dm`, `/api/bash`, invites/company DMs via the same `dm`) are bound to one space's endpoint:
  `sameSpaceAddress` strips a matching `#space` and says, in red / a 400, when it names another space
  — never re-routes silently.
- **zsh.** `#` mid-word is literal in default zsh and bash. Under `setopt extendedglob`, `#` is a glob
  operator (`x#` = zero or more x) — quote the address then: `paw dm 'intern#team2027' hi`.
- Test: `check:hash-space` (parser precedence, each family's hoisted argv through its own exported
  parser, and every address verb through the real CLI failing loud before any mesh).

## the named space is the space (2026-12-01)

Incident: `paw attach yapless#paw` with `PAW_SPACE=team2027` (the operator's ~/.zshrc, permanently) probed
team2027's hung manager — bin/paw.ts's gate and src/open.ts passed the space to `ensure()` only when it was
REMOTE (`...(isRemoteSpace(space) ? { space } : {})`), so a LOCAL named space fell back to PAW_SPACE (fixed
in ce8b901). The sweep after it found the same fallback in seven more places; all now act on the named space:
- `ensure()` / `restartManager()` / `stop()` (src/lifecycle.ts) take a REQUIRED `space` — no resolveSpace()
  default left to fall into; `ensureManagerOn(ctl)` / `withEnsuredManager(space, …)` ensure `ctl`'s own
  space. `ensureSpaceFor` (= "the `--space` when remote, else the current space") is gone: status, chat, stop,
  rm, rename, teleport's stop/start each ensured PAW_SPACE's manager for a local `--space`.
- `paw cotal <verb> --space <local>` ensures that space (it ensured PAW_SPACE's unless the named one was remote).
- `resolveAddress(target, space)` / `resolveFolderArg(target, space)`: a bare dotted word (`getslash.co`) is
  looked up among the COMMAND's space's agents, never PAW_SPACE's (chat/open/dm).
- chat's pre-shell paints the space chat itself will default to (`defaultSpaceFor("chat")`, the gate's rule),
  and `paw __complete` offers the `--space` the line names (`completionSpace`).
- `paw release` refuses a shim-less snapshot when hub mode is on in ANY space here, not only PAW_SPACE's.
- `paw cron --run`: the command runs with `PAW_SPACE` = the job's space, so its own bare `paw …` acts there.
- Kept on purpose: `pawServer(space = resolveSpace())` / `isRemoteSpace` keep their default (src/server.ts is
  in the manager fingerprint) but no caller may use it; display-only `space === resolveSpace() ? name :
  name#space` hints; prune's keep-list; the known-space list `#space` validates against.
- Every detached paw child (restart, adopt/relocate/archive/rename hand-offs, wake DMs, `paw log -f`, the problems
  TUI's actions, teleport's remote `paw …`, the mailbox daemon) already carries `--space`; COTAL_* is stripped there.
- An EMPTY `--space` (`--space ""`, `--space=`, `--space "$S"` with S unset, a trailing `--space`) fails loud
  (`explicitSpace` / `downSpace`: "--space needs a space name"). It used to read as "not named": the gate
  ensured PAW_SPACE while the verb kept `--space ''` (status/stop then ensured a space named '').
- `check:space-routing` makes it un-regressable: every verb in src/command-modules.ts (+ `cotal`, `down`) is a
  case or a reasoned exemption, every NEEDS_MESH/NEEDS_MANAGER verb must be an "ensure" case; the REAL CLI runs
  each under `PAW_SPACE=A` naming B (local and a remote record), each in a fresh fixture home, with
  `scripts/space-routing-hook.mjs`, a module-load hook that records the space of every
  `ensure`/`restartManager`/`stop`, `pawServer(space)`, `ManagerControl` and `new CotalEndpoint`. The FIRST
  `ensure` returns without booting, so the verb's BODY runs past the gate (its dials hit a dead port); later
  ensures and every restart/stop throw. Any other space fails; a run killed at its 90s bound fails; a verb
  that names no daemon must exit 0 or with its declared refusal. Then a lint over src/+bin/: every
  `ensure({…})` names `space` (never inline `resolveSpace()`/`callerSpace()`/`defaultSpaceFor()`), no bare
  `pawServer()`/`isRemoteSpace()`, no `ensureSpaceFor`. Mutation-tested: the incident's fallback in the gate,
  open.ts or status.ts fails 16 cases; the NEEDS_MESH gate ensuring `resolveSpace()` via a variable (past the
  lint) fails 10; `spaceArg ?? resolveSpace()` → `resolveSpace()` in who/dm/inbox (a verb body dropping its
  space past a correct gate) fails 6.
- Rollout: all CLI-side. The manager fingerprint is unchanged (a `paw restart` after a release would bounce
  only the mailbox, and nothing here needs it); the keeper's launchd job runs the checkout's bin/paw.ts, so
  the `paw cron --run` PAW_SPACE fix is live on merge. Another machine's CLI gets it from its own checkout
  (`git pull` there — the mini's is `~/Code/caffeinum/paw`; no restart).

## namespace owner (2026-11-11)

`src/namespace.ts` is the one answer to "which agent is this, in which space, and does it run HERE?".
Incident: `PAW_SPACE=team2027` in `~/.zshrc` routed `paw adopt .` (tracepaper folder on the MacBook) into
team2027, whose TELEPORTED persona still had `cwd:` = that folder. adopt re-pinned the frozen copy to an
18-day-old local transcript (newest by mtime) and printed "already live" for the mini's seat; `paw rename
tracepaper#paw` then said "add --space team2027", which would have split the identity.

- State model, files only (sync, read-only, never `personaFilePath` which mkdirs): `Where` = `local` |
  `teleported{to,at,cwd}` | `folder-gone` | `seen` (remote space, ledger name, no persona here = another
  machine's). `resolve(target, SpaceChoice)` walks EVERY local space; `moved-to-*` copies and orphan
  personas are never identities.
- `SpaceChoice{space, how}` (src/space.ts): `flag` | `address` (`#space`) | `env` (`PAW_SPACE`) | `caller` |
  `default`. bin/paw.ts records it (`noteSpaceChoice`); writing verbs print `paw: space X (from PAW_SPACE)`
  when the env picked it; chat's banner appends `· from PAW_SPACE`. `spaceWasChosen()` = not default/caller
  (PAW_SPACE never auto-yields — keeps test isolation).
- `assertMutableHere` / `assertMutableByName`: every writing verb refuses a teleported / seen identity BEFORE
  any write — adopt, rename, rm (`--frozen-copy` is the explicit "forget this machine's copy"), stop,
  restart/swap, nice, sleep, `mcp --to`. teleport itself never calls it.
- Folder ownership: `lookupOwnedFolderName` skips teleported personas (used by folderToName, setFolderName,
  bindNameToFolder, adopt). A teleported default KEEPS the folder's default slot (`teleport --back` restores
  it); this machine's agent beside it is an EXTRA — `setFolderName`/`folderToName` register one there, never a
  second default. `lookupFolderName` / `resolveFolderAgent`: own default → beside a frozen default, the ONE
  local extra → the frozen copy when it is all there is (talk verbs message it). `agentNamesForFolder`: own
  default, extras, frozen copy last. `claimName` fails loud only on a teleported persona of the SAME folder;
  another folder's frozen copy is just a taken name (hash-suffixed, `tracepaper-e2c5a7`).
- adopt (operator, 2026-11-11: PAW_SPACE=team2027 is intended, "it should have never conflicted"): `paw adopt .`
  beside a frozen default (no `--name`, no local agent on the session, session unnamed or named like the copy)
  makes a NEW local EXTRA `<name>-<machine>` (`localNameFor`: the space's human name / PAW_MACHINE / hostname,
  minus a `<user>-` prefix — `aleks-macbook` → `tracepaper-macbook`; taken → fail loud naming `--name`) and says
  `✓ adopted "tracepaper-macbook" ← session 2ac38184 (new agent on this machine; "tracepaper" in team2027 runs on
  ssh:mini)`. The frozen copy is never touched; `--name <its name>` is refused. Self-adopt runs the same guards in
  the parent before the detached hand-off. Case C: a bare adopt never swaps an existing pin to the newest
  transcript by mtime (`--resume <id> --replace`); a pick a LIVE claude holds (`pickSession`) is the take-over
  flow and passes. A teleported persona's `resume:` owns NO local session (`pinOwnsSession`: its live session
  runs on the other machine; `teleport --back` brings back that side's pin + chain) — the incident's stale pin
  on the mac's 2ac38184 no longer blocks adopting it. A new name another HOST runs on a shared mesh is refused:
  `heldOnMesh` = the peer ledger's newest host-carrying sighting (`peers.json` entries carry the card's
  `meta.host` since 2026-11-11) is another host's; a sighting without a host is only a note (the ledger holds
  this machine's own agents too — `paw rm foo; paw adopt <foo's folder>` works).
- `paw rm --frozen-copy` on a LOCAL record fails loud before anything is stopped or deleted.
- `paw chat` to a target hosted elsewhere (teleported copy here, or a remote space's agent with no persona
  here — `bootNeedsManager`) boots on mesh + mailbox only; this machine's manager is ensured lazily by the
  first wake / `/ps`. A hung local manager no longer holds such a chat on "isn't answering … retrying".
- `ensureAgentSpawned`'s teleported branch returns `{spawned:false, id, elsewhere}`; adopt / restart print
  `runs on X — not started here`, never "already live".
- `elsewhereHint` says where a non-local record runs (`paw chat @n#s` messages it) instead of "add --space";
  a LOCAL record in another space still leads (`add --space lab`), a frozen copy is mentioned after it.
- `paw move a b` → hint for `paw rename a b` / `--as b`. `paw chat .` on a folder whose agent isn't this
  machine's adds `this folder has no agent on this machine — session X here (18d ago) isn't running …` (reads
  only the chosen space, and nothing when a local agent owns the folder).
- Not migrated yet: dm/log gone-folder checks, open.ts's inline scan + chat-lookup `otherSpaceHits` (still
  their own walks), relocate's own yield, status cross-space rows, relocate's legacy folders.json writes,
  mesh-side pin reconciliation with the other machine's copy (out of scope).
- `check:namespace` (fixture replica of the incident; persona bytes unchanged on every refusal).

## a starting seat has no inbox yet: send only to a seat seen live (2026-12-04)

- **The false claim.** Every `starting`/`stuck` outcome said "messages wait in its durable inbox", and
  `readyId` published to the allocated principal after 8s. On an OPEN mesh (paw's default) no DM durable
  exists for a seat until it connects: cotal's manager pre-creates one only under auth (`seat-start.js`
  `else if (this.auth)` → `provisionAgent`); an open seat creates its own on connect (`ensureDmDurable`),
  and a NEW lifecycle uid captures the DM stream's `last_seq` and delivers from frontier+1. So the DM stored
  before the seat joined was acked (`paw dm` exit 0) and never delivered — chaos B4 round 0 `slow`,
  `1-exit0-lost`.
- **Now.** `readyId` (src/dm.ts) sends only to a seat seen LIVE on the roster — presence is the proof, since
  cotal binds a seat's consumers before it publishes presence. `starting`: waits `STARTING_JOIN_MS` (the
  rest of the fresh-session window, `FIRST_SPAWN_READY_MS - SPAWN_READY_MS` = 120s), saying so on stderr;
  `stuck` (cap or refused restart): `LIVE_AGENT_MS`. Not live → `NotJoinedError`; `sendAsYou` rethrows it
  with `notJoinedMessage` — "… the DM was NOT sent … retry once it's live: paw dm <name>#<space> '<text>'".
  The id sent to is the live presence id, never the allocated one. chat does the same: its startup waits the
  same window and otherwise marks the target unreachable (lines kept, sent once it joins); `@name` no longer
  queues a stuck seat's line to its principal. `stuckWarning` lost its `queued` flag (nothing queues now).
- **Cost.** Under PAW_AUTH the pre-created durable made queue-while-starting safe; that path now waits too.
  The upstream fix is cotal pre-creating the open-mode DM durable at spawn; then the principal is an address
  at once. Worst case for B4's never-join seat: ~60s lock + 15s grace + 120s ≈ 195s, under `WAKE_NO_MS` 240s.
  Test: `check:wake-gate` (fix 1b: never joins → NOT sent; joins → the live id; stuck + refused restart).
