# paw sleep — opt-in hibernation

Index: [CLAUDE.md](../../CLAUDE.md). Source of truth is the code: the header comments of
`src/sleep.ts`, `src/sleep-host.ts`, `src/sleep-state.ts` (and `scripts/probe-sleep-dm.ts`). Read those
before changing anything; this page is only a map. Commits: a34b0b1, 3f4311a, 65b4d3a (2026-10-02).

## What it is

`paw sleep [<name>…] [--after 60m | --off] [--now [--force]] [--sweep [--dry-run]] [--space s]`. **Opt-in per agent**
(`hibernate:` in the persona, set by `paw sleep <name> --after 60m`) because no automation touches a
live agent without the operator's go. The `paw global` keeper tick sweeps ONLY opted-in agents: idle
≥ the threshold (minimum 60m = the prompt-cache TTL), mesh idle, no turn in flight, inbox drained, no
open background task / Monitor in the transcript, no shell under claude, no channel beyond #general.
`global` itself never sleeps. Sleeping = **despawn the seat**; persona, registry entry and resume pin
are untouched, so a wake is the ordinary `ensureAgentSpawned` interactive `--resume` (never `claude -p`).
SIGSTOP was rejected (frees nothing, stale presence reads as dead). Every sleep/wake is logged to
`spaces/<s>/sleep.log`.

## Why a stand-in (the sleep host)

Measured on 0.48.1 and 0.58.0: every spawn mints a FRESH actor nkey and its durable starts at the
activation frontier, so a DM sent to a stopped agent is stored but never read, and a sender whose
roster lacks the name fails with "no peer". So the **mailbox daemon hosts a sleep host**
(src/sleep-host.ts): per `sleep/<name>.json` it raises a stand-in presence under the agent's name (stable
per-agent actor) and listens on both the stand-in's and the old seat's DM subjects. The first DM wakes
the agent with the stand-in STILL up (name never goes dead), then lowers it and re-publishes the backlog
to the new principal under the ORIGINAL sender (each forwarded seq recorded — no double sends).
External wakes (`paw dm`/`chat`/`start`) go through `prepareWake` in `ensureAgentSpawned`.

## Robustness rules (65b4d3a)

- A sleeping name with a live ps row (late boot, `paw claude`, `cotal spawn`) is reconciled every 15s as
  woken: stand-in lowered, backlog forwarded, record cleared; `ensureAgentSpawned`'s reuse paths hand a
  live seat's record to the host (`healSleep`).
- A failed wake is retried on a 1m→30m backoff; after `MAX_WAKE_FAILURES` it goes back to sleep with the
  error on the record (`paw status` shows it). A vanished/moved registry entry is NOT woken — dropped loudly.
- Every host tick is caught and logged — it runs inside the process that keeps "you" reachable.
- `paw stop <sleeper>` says it was asleep and is now stopped. Open mesh + REMOTE spaces (agents this machine hosts only, narrow creds — [remote-mesh.md](remote-mesh.md)); a local PAW_AUTH mesh is refused.
- ps matches `mesh` BY NAME, so a sleeping/waking agent's row reads the stand-in's presence (`offline`
  while it yields the name to a boot). The wake gate gives such a row `STARTING_GRACE_MS` before
  restarting it (2026-10-11: the host's own wake restarted the seat `paw chat @evals` had just spawned).
  `paw sleep` polls ps after the despawn and refuses to record a sleep while the seat is still listed.

## Every space, live evidence, sandboxed agents (2026-11-04)

The operator opted all 19 team2027 agents into `--after 12h`; one slept in a day. Three causes:

- **The keeper swept only its own space.** launchd runs `paw global --space paw`, and the tick swept `paw`
  alone. Now `sweepOtherSpaces` (src/sleep.ts, called from src/global.ts after the tick, like cron — even when
  global fails) sweeps every `$PAW_HOME/spaces/<s>` with an opted-in persona, each on its own
  `withManagerControl` handle, ONLY where this machine's manager for it already runs (`managerProcs`, never
  `ensure` — no mesh/manager is started to sweep). On a remote space the rail is pinned to our instance and the
  sweep skips any agent `hosting()` says is not ours. A failing space is logged, the rest continue.
- **Stale task records.** Claude Code writes `api-request-blob`/`api-request` lines: copies of whole request
  bodies, old tool results included, with NO `timestamp`. `scanActivity` let a timestamp-less line through the
  "since the process started" filter, so a Monitor/Bash started (and TaskStop'd) weeks before re-opened forever
  (firegoat-cli's bbdqj945e from 10-20, mcp-intern's five). Lines without a timestamp are now skipped. Second
  belt: a Bash/Monitor task is believed only while a LIVE process backs it — a shell under the agent's claude, or a
  process it detached (stamped COTAL_NAME/COTAL_SPACE, reparented to launchd, younger than its claude — `paw
  top`/`tidy`'s attribution). No live process → "stale task record(s), ignored" in the verdict. An async
  agent/workflow runs inside claude (no process), so its record still blocks. Monitor's newer `expires in 30m`
  wording now gives it a deadline. Nothing is ever killed.
- **Sandboxed agents read as "0 live processes hold the session"** — their claude runs in the VM, invisible to
  the host's session index. The `ProcInspector` now reads a `sandbox: container` agent INSIDE its VM:
  `container exec <live id> ps -eo pid=,ppid=,etimes=,args=` → the image's claude (exactly one), its shells, and
  anything else parented to the VM's init (that dies with the container, so it blocks — e.g. fly's
  `flyctl agent`). ppid-0 processes are `container exec` sessions (port forwarder, `!cmd`), not the agent's. A VM
  that can't be read stays awake: "can't tell what is running (its VM can't be inspected: …)". Sleeping one
  reaps its container exactly like `paw stop` (`reapSandbox`, after the record is written — the seat is gone
  either way and a DM must still wake it; a container that won't go is logged and fails loud). Waking is the
  ordinary `ensureAgentSpawned` → sandbox launch (the launcher removes any leftover container of the agent first);
  the mailbox daemon's PATH has `container`.

`paw sleep --sweep --dry-run [--space s]` prints each opted-in agent's verdict and sleeps nobody (no DM-cursor
read, no ensure — a space whose manager isn't running here fails loud). Tests: check:sleep G1–G5 (hermetic,
injectable inspector/status/sleep), `scripts/e2e-sleep-spaces.ts` (two real isolated managers + one without).

## kit agents (2026-11-04)

The verdict refused every non-claude harness ("v1 reads only claude transcripts"), so a kit agent (tracepaper)
never slept. kit writes Claude Code JSONL, so `agent: kit` is now judged like claude, with kit's own evidence:

- **idle** = its transcript's mtime, from the store its persona's `storage:` names (`personaTranscriptRoots`:
  kit's `<KIT_HOME>/sessions` then claude's, or claude's alone for `storage: claude`) — the same lookup `paw log`
  / `paw status` use, so `activeMs` and the pre-despawn recheck already read the right file. Busy = presence
  alone (`liveTurn`: kit sets `working` for exactly the turn).
- **running** = the process table under its seat (`kitSessionProcs`): the ONE `kit run … --name <n> --space <s>`
  root stamped COTAL_NAME/COTAL_SPACE (kit writes no Claude Code session index, so `liveSessionProcs` can't find
  it; 0 or 2 seats → "can't tell", stays awake). kit's persistent `/bin/bash --noprofile --norc` is plumbing;
  ANY process under kit besides it (a `cmd &` from its shell tool stays a child of that bash) blocks. Detached,
  reparented processes are reported but never block (they outlive the seat), as for claude. kit has no
  Monitor/run_in_background tool, so there are no transcript task records to scan.
- **kit's own schedules** (`<PAW_HOME>/spaces/<s>/kit/<n>/schedules.json`, kit's `schedule` package) fire only
  while kit runs → armed jobs block like a Monitor (`paw cron` wakes a sleeper instead). Unreadable → "can't tell".
- **the wake must resume it**: a wake is the ordinary `ensureAgentSpawned` → kit connector with the persona's
  `agent:` pin, so the launch is `kit run … --resume <pin> [--overwrite] <kitArgs>`. `kitWakeBlocker` refuses
  the sleep when that can't happen: a persona the connector would refuse (`readKitPersona`), no transcript for the
  pin in its store (a wake would start a fresh session), no kit binary at `kitBinPath()`, or kitArgs kit's own
  parse rejects (`preflightKitArgs`). Reason: "a DM couldn't wake it back into its session: …".
- Other harnesses (codex, opencode, hermes, acp) stay awake with "harness <x> not supported yet". None is a
  drop-in: hermes/acp keep their sessions outside any transcript paw reads, codex/opencode in their own formats.

Tests: check:sleep G6 (hermetic: seat attribution, shell plumbing vs work, schedules, wake blockers, sweep);
`scripts/lean/kit/e2e-kit-sleep.ts` (real isolated manager, kit `fake:codex`: dry-run verdict, a backgrounded
`sleep` blocks `--now`, sleep → seat gone + stand-in, DM wakes it `--resume <pin>` with its kitArgs into the same
transcript).

## Stuck `.waking` and the stand-in that never yields (2026-11-05)

team2027: 2027-intern, fly and vercel read "waking" for hours, and `paw start`/`chat` failed with "still held on
the mesh … hard-pinned name already held by a live incarnation". The holder was paw's OWN stand-in.

- **Root cause: the host's tick wedged.** One await inside it (a broker call: stand-in start/setStatus, a watch,
  a backlog read) never settled, and the `ticking` guard then turned every later tick into a no-op — logging
  nothing. From ~17:31Z the team2027 host raised no stand-in (agents slept after that have no `.beacon`) and never
  yielded nor finished a paw-command wake. An external wake renamed `.json` → `.waking` (rename keeps the mtime,
  which is why the `.waking` files carry the SLEEP's timestamp), spawned against the un-yielded stand-in and
  collided; or, with no stand-in up, spawned fine but the hand-off never ran, and the next sleep wrote a `.json`
  beside the old `.waking` (fly/vercel; the re-sleep logged the old cursor). Not version skew: sleep-host.ts /
  sleep-state.ts were identical in the running release 594a832b377c and main.
- **Fix:** every host loop is a `guardedTicker` with a deadline (a wedged run is logged with the step it is stuck
  at, and the next tick runs); stand-in/watch/ps calls and each backlog read are `bounded` (a hung read no longer
  blocks the agent's read chain); one wake attempt is bounded (`WAKE_DEADLINE_MS`) and then counts as a failed
  wake on the 1m→30m backoff, back to asleep with the error after `MAX_WAKE_FAILURES`. The wake loop (yield +
  drive `.waking`) is separate from the sweep tick.
- **Yield handshake:** after the stand-in goes `offline` the host writes `sleep/<name>.yielded` (its pid);
  `ensureAgentSpawned` waits up to `STAND_IN_YIELD_MS` for it after `prepareWake` and REFUSES to spawn without it,
  naming the mailbox pid/release and `paw restart --mailbox`. A host from before the handshake (no
  `sleep-yield-ack` in its root's manager-features.json) is said out loud and the old retry path is used.
- `.json` beside `.waking` = asleep (the `.json` wins); the host folds the stale `.waking` in (earlier cursor,
  union of forwarded) and `sleepAgent` clears it when it records a sleep. `prepareWake` stamps `wakeRequestedAt`.
- **The re-sleep keeps the earlier cursor, but not over what the slept seat read live (chaos, 2026-12-05).** A wake
  that failed once (`.waking`, on the 1m backoff) then a `paw dm` that started the seat itself: the seat ran ~1 min,
  took three dms, a cron one-shot and a RECALL on its OWN subject, and was slept again before the host reconciled.
  The new record kept the first sleep's cursor with the new seat as `lastId`, so the next wake re-published all five
  ("[sent 1m ago, while you were asleep]", under new ids) — B1 `2-not-once`, B2 `1-twice`, B4 `1-twice`, B10
  `1-one-shot` on every seed. `sleepAgent` now reads the slept seat's subject between the two cursors
  (`dmSeqsBetween`) and adds those seqs to `forwarded`; the stand-in's backlog from the earlier cursor stays owed.
- **One copy per original, and a re-publish never comes back as backlog of its own (chaos round 2, B4 `4-twice`,
  2026-12-05).** After an exit-1 wake and a re-sleep that kept the old cursor, s3 got the observer's DM twice — once
  with one `[sent …, while you were asleep]` note, once with that note TWICE: the copy re-published to the seat that
  died sat on that seat's subject (the next sleep's `lastId`, so its backlog), and the forward re-sent it beside its
  original, whose `forwarded` seq a re-sleep had folded away mid-forward (and the forward then dereferenced the
  `.waking` the re-sleep removed: "Cannot read properties of undefined (reading 'name')"). Now: a re-publish's id is
  `sleepForwardId(original id, seat)` (a doubled forward to one seat is one copy, broker msgID dedup); `planSleepForward`
  sends ONE copy per original per pass — a re-publish goes only when its original isn't going, unwrapped (its note
  dropped, notes never stack); every handed-over seq AND the re-publish's own seq are recorded right after the publish
  on whichever record holds the backlog by then (`addForwarded`: the `.waking`, else the sleep record a re-sleep
  folded it into — then the wake stops, loud); a missing `.waking` at the start is a sentence, never a crash.
  check:sleep R1–R10.
- `paw restart --mailbox [--space s]` restarts only the mailbox (beacon + sleep host); no agent is touched.
- `paw status <name>` threw `no agent` for EVERY single name since #96 (the roster-only filter ran the throwing
  `selectRows` over an empty set); `wantedNames` is the non-throwing filter. `paw ps` / `paw ls` = status.

Tests: check:sleep G7 (the 2027-intern state refused before any spawn, the ack, fly/vercel folding, a wedged
tick/read cut loose, the re-sleep, status lookup, `--mailbox`).

## One watch for every sleeper, a backlog read only when owed (2026-12-08)

team2027 broker, 02:35Z (/connz via the fly agent, release 9400b4ee2ce4): 32 connections `paw:mailbox@aleks-mac-mini`,
one watch per SLEEPING agent in the mailbox's sleep host, each ~0.8 JetStream API requests/s with ~10% errors
(~27–36 req/s together). Three causes:

- **A connection per sleeper**, each with its own narrow cred.
- **A backlog poll.** Every 15s sweep re-read every sleeper's backlog, and `readFiltered` cost 7 API calls per filter:
  `jetstreamManager`'s own `$JS.API.INFO`, a delete of a consumer that wasn't there (the error, every time), the
  create, three INFOs (the consumer handle, the count, the loop's check) and the delete, plus a STREAM.INFO per read.
- **A closed watch stayed in the host's map.** Once nats.js gave up reconnecting, that sleeper could not be woken by a
  DM until the mailbox restarted, and its read threw out of the sweep, so every sleeper after it went unread.

Now (`SleepWatch` in src/sleep-dial.ts, src/sleep-host.ts):

- **ONE watch connection** for every agent stood in for (asleep or waking). Adding or removing a sleeper is a SUB or
  UNSUB on it. Remote: its cred names exactly the watched subjects (subscribe only, `tapGrants`), one connection per
  `WATCH_MAX_SLEEPERS` (64: a ~16 KB cred, far below the broker's 64 KiB control line). A sleeper the cred doesn't
  name re-dials it with the union, make-before-break: the new connection subscribes and flushes before the old one
  closes. Cred renewal works the same way, `RENEW_BEFORE_SEC` before expiry. A failed dial backs off 2s → 60s.
  A stand-in is raised only once its DMs are heard (`watching`: subscribed, on a connection that is neither closed nor
  between a `disconnect` and its `reconnect`). When the watch is not whole, sleep.log says so once, and once more when it
  is whole again. A record whose filter is not a subject (`validSubject`) is refused by name and left out — never put
  in a cred every other sleeper shares, where it would fail the union's dial for all of them.
- **No backlog poll.** A backlog is read only when one may be OWED:
  - a stand-in just came up (mail between the despawn and it);
  - a watch GAP: nats.js reconnected (a core subscription replays nothing), a client-side slow consumer dropped
    messages, a closed connection was re-dialled, or a re-dial REPLACED a connection that was down — one that said
    `disconnect` without a `reconnect` since, or can't answer a PING (`WATCH_LIVE_PROBE_MS`, 5s) once the new one is
    subscribed. That last one matters on a remote space: a new sleeper or the 23h renewal re-dials, the re-dial can win
    the race with nats.js's own reconnect, and the old connection is then closed and never says `reconnect`;
  - a wake failed back to sleep (its DM is unforwarded);
  - a DM came during a failed wake's back-off.

  At most `OWED_READS_PER_PASS` (16) are read per pass, the longest-owed first, on ONE connection (open mesh: the
  watch's own while it is connected; remote: a one-shot cred naming exactly their pinned consumers, `openReads`), with
  the stream's last seq read once per pass. The ledger is `OwedReads`: every owe is a new generation and a read clears a
  sleeper only if nobody owed it again while the read was in flight (a gap said mid-read is not wiped by that read); a
  failed read backs THAT sleeper off, 15s → 5 min, and it stays owed — one sleeper whose read always fails never holds
  back another's. A wake reads its backlog on a one-shot connection of its own (as on main: the woken agent is off the
  watch by then, and the watch's connection closes once nobody sleeps), then forwards on its one-shot forward cred.
- **`readFiltered` costs 2 API calls**: the create, whose reply carries the pending count, and the delete. Between them
  is one pull per 200 messages, and a pull is not an API call. A crashed read's leftover consumer (refused as taken,
  10148/10013, or the same start come back partly delivered) is deleted and created afresh. `dmLastSeqOn` skips the
  INFO probe.
- **The 15s ps reconcile backs off** on a manager that doesn't answer, 30s → 5 min. Each ask re-opened an issuer +
  rail pair. Every failed ask is said (with its count and the next ask) and so is the first answer after them; the
  shared handle is dropped on a failure so the next ask resolves afresh (a handle a re-registered manager no longer
  serves is not always marked stale).

Measured with `scripts/e2e-mailbox-load.ts` (30 sleepers, private authed cotal 0.192 broker, monitor `-m`), main → this
change:

| | main | now |
|---|---|---|
| `paw:mailbox` connections | 31 | 2 |
| JetStream API at rest | 32.7 req/s | 0.7 req/s |
| JetStream API errors | 4.02/s | 0.02/s |
| 3 DMs sent during a 12s cut of this machine's link | wake triggered 50s after the link returned, read 56s after | two runs: triggered 3s / 28s after, read 69s / 31s after (trigger 4–48s over four earlier runs) |
| those DMs as the woken seat read them | 3 of 3 once, 0 lost, 0 twice | 3 of 3 once, 0 lost, 0 twice |
| a DM at rest | wake 0.4s, read 6s after the send, once | wake 0.4s, read 4s after the send, once |

The cut row is reported, not an improvement. The trigger is earlier now (the watch's reconnect is a gap, read at once),
but the stand-ins' own connections may still be held by the broker guard then: in one of the two final runs the yield's
presence write timed out, the wake failed once and `retryDelayMs(1)` waited 60s, so the DMs were read later than on main
(69s against 56s); in the other the wake went through first time (31s). A wake
that fails on a link that just came back should be retried when the link answers, not after a fixed minute (open).
The e2e bounds the trigger only for liveness (D1 ≤ 90s) and the read exactly-once (D1b, E2). The 2 connections are the watch and the
mailbox's ps rail. What stays is one stand-in presence per sleeper (cotal gives
every endpoint its own connection, ~0.5 msgs/s of presence each). Tests: check:sleep W1–W12 (fake connections: one dial
for 30, no re-dial on the same set, make-before-break re-dial with no gap, reconnect and close gaps, dial back-off,
renewal, sharding 25@10 → 20/20/10 subjects) and O1–O3 (`OwedReads`). check:sleep-watch on a real nats-server: R1–R3
count API calls by /jsz and fail on main (7 calls + 1 error for an empty read, 10 for 450 messages, 6 for countOnly);
S1–S3 cover a real reconnect and a real close.

The main column of the C row (keeper connections a tick, testing.md) came from the e2e's `--keeper` mode adapted to
main's inline duties — main has no `keeperHangwatch`/`keeperOthers` to import. A woken seat is
scripts/fixtures/claude-seat-stub.mjs as `claude` (cotal's real seat, no model): it answers each DM it reads, so its
`replied <token>` lines count what the seat got — 0 is a lost DM, 2 a duplicate.

### Review fixes (same day, before merge)

Two reviews of the branch found the shared state could lose a wake. Fixed, each with a check that fails on the reviewed
head:

- a gap said while that sleeper's read was in flight was wiped by the read (`owe` skipped an owed name, the read then
  deleted it) — generations, check:sleep O4;
- one sleeper whose read always failed doubled a GLOBAL back-off every pass, holding every other owed read up to 5 min —
  per-sleeper back-off, O5;
- a re-dial that replaced a connection which was down never said the gap (above) — W13/W14, check:sleep-watch S4 on a
  real broker restart;
- open mesh: a wake's forward read rode the watch's connection, which the tick closes once the last sleeper is woken,
  and `conn()` lent a reconnecting connection — the forward dials its own again, `conn()` only while connected, W17;
- a failed flush of the replacing connection left `subs` pointing at dead subscriptions (the live ones untracked: a
  stray second wake later) — subscriptions are taken only after the flush, W15;
- one record's bad subject failed the shared dial for every sleeper — refused by name, W16;
- a reconcile ps failure was said once and its recovery never — O6;
- (src/global.ts) the hang-watch probe rode a full-surface shared handle — the tick's handle resolves only
  `ps`/`inspect`/`despawn`, check:hangwatch.

Not changed: a remote watch's cred only GROWS between re-dials (a woken sleeper's subjects stay named until the next
re-dial, ≤24h). Shrinking it would be a re-dial per wake. The process holding it is the mailbox, which holds the space's
signer and mints any cred it likes, so a narrower cred there contains a bug, not an attacker; the subscription itself is
gone at once (UNSUB), so nothing of a live agent's DMs reaches it.
