# Check scripts

Moved verbatim from CLAUDE.md (2026-10-02 split). Index: [CLAUDE.md](../../CLAUDE.md)

## check scripts

- `scripts/check-launch.ts` (`pnpm check:launch`) — connector smoke checks.
  `scripts/check-launcher.ts` (`pnpm check:launcher`) — the global launcher (scripts/paw-launcher.sh +
  install-launcher.sh) on fake checkouts/releases under a temp HOME: healthy → checkout, broken/drifted
  node_modules → release + one note, no release → loud, real bun `--no-install` never fetches, overhead budget;
  the launchd jobs' argv (shim → rendered launcher → node) and the cotal plugin's `pawExec` through the same judgement.
  No daemons. → [cli.md#the-global-launcher](cli.md#the-global-launcher)
  `scripts/check-addressing.ts` (`pnpm check:addressing`) — name/registry/collision/model + the
  ambiguity guard (`assertUnambiguousTarget`: name-vs-folder collision throws, sigils exempt), no daemons.
  `scripts/check-adopt.ts` (`pnpm check:adopt`) — session discovery + cwd-verify + persona resume upsert.
  `scripts/check-concurrency.ts` (`pnpm check:concurrency`) — N processes race the folder→name registry
  (the lock keeps names distinct + all persisted).
  `scripts/check-dispatch.ts` (`pnpm check:dispatch`) — --space injection (operator --space/-= form
  respected; trailing body-word not mistaken), `stripCotalNamespace`, `expandEqFlags`
  (--space=/--server= expansion, positionals untouched), + all 7 native commands self-register.
  `scripts/check-hash-space.ts` (`pnpm check:hash-space`) — `<agent>#<space>`: parser precedence,
  per-command hoisting through each command's own parser, every address verb via the real CLI.
  `scripts/check-space-routing.ts` (`pnpm check:space-routing`) — under PAW_SPACE=A every verb naming space B
  (local + remote record) ensures/probes/dials B only (real CLI + `scripts/space-routing-hook.mjs`: the first
  ensure passes without booting so the verb body runs; every ensure/pawServer/ManagerControl/CotalEndpoint
  space recorded), an empty `--space ""` refused, every verb classified, + a lint: every `ensure({…})` names
  its space, never as an inline resolveSpace(). Hermetic, nothing boots (dials hit a dead port).
  `scripts/check-nats-teardown.ts` (`pnpm check:nats-teardown`, ~17s) — a fake NATS speaker per child process,
  link dropped (or PINGs left unanswered), torn down 0/50/900ms in: with the broker guard a raw `drain()`/`flush()`
  rejects ClosedConnectionError and the process exits 0, cotal's `drainAndClose` settles within 2s, and without the
  guard the same cases still exit 13 (if that turns green, nats.js fixed it upstream — re-check the guard); a guard
  install missing ClosedConnectionError (a connector hook not re-ported) throws. Re-run on every nats bump.
  `scripts/check-plugin-cache.ts` (`pnpm check:plugin-cache`) — claude's shared cotal plugin cache after a release whose
  connector patch changed: another paw release's patched bundle (paw's marker) is no doctor problem and is rewritten at
  launch, a bundle that is neither paw's nor the clone's still refuses, the clone's own is rewritten. Throwaway config dir.
  `scripts/check-commands.ts` (`pnpm check:commands`) — the native commands' registration
  (summary/usage present) + pure helpers (formatPs, resolveStopName, stripChannel, formatWhen,
  idNames, renderTap, formatWho) under a temp PAW_HOME; hermetic, no daemons.
  `scripts/check-worktree.ts` (`pnpm check:worktree`) — builds a temp repo+worktree; parse/list/resolve
  `<repo>@<branch>`, fail-loud on missing branch/worktree.
  `scripts/check-images.ts` (`pnpm check:images`) — the attachment helpers: the tokenizer against all
  three drag/quote conventions with REAL files whose names contain spaces, absolute-only resolution
  (+ `file://`/`~`), `hasProse` (the path-only-line regression), ephemeral BOUNDARY matching, staging
  copy-vs-in-place (and that a staged copy survives the original being reaped), and `composeMessage`.
  Hermetic; its non-ephemeral fixture lives beside the repo, NOT under tmpdir() (which is itself
  ephemeral — that would test the wrong staging branch).
  `scripts/check-github.ts` (`pnpm check:github`) — parse `github:owner/repo[#branch]` + fail-loud on
  malformed/unsafe; pure `ghCloneArgs`; `ensureBranch` against a pre-created local repo (hermetic, no clone).
  `scripts/check-rm.ts` (`pnpm check:rm`) — `removeFolder` (registry RMW + idempotent) and `resolveRemoval`
  by name / folder / orphaned-persona, fail-loud on an unknown target (hermetic, no daemons).
  `scripts/check-archive.ts` (`pnpm check:archive`) — `paw archive`/`unarchive`: args, self vs outside vs the
  detached child, the idle wait + its bound (fake clock), every worktree-safety rule on real git repos (local bare
  origin, gh faked, a real `lsof`), retire against every revival path (live.json, revive list, cron, GitHub relay,
  sleep, office, `paw start --boot`), unarchive + each refusal, the CLI. Temp HOME + PAW_HOME, no daemons, no network.
  `scripts/e2e-archive.ts` — real haiku agents on an own nats-server: self-`rm` measured, self-archive as the last
  step, nothing revives it, unarchive + start resumes the session. Needs a SHORT PAW_HOME (`mktemp -d /tmp/pah.XXXX`:
  the hub socket path must fit 103 bytes).
  `scripts/check-foreground.ts` (`pnpm check:foreground`) — the foreground registry (register/read/list +
  stale-pid self-reap), the `ensureAgentSpawned` reuse-guard ({spawned:false} for a live foreground name),
  and `paw claude`'s pure helpers (`peelArgs`, `deriveSessionIntent`, `stripSessionFlags`); hermetic, no daemons.
  `scripts/check-smart-restart.ts` (`pnpm check:smart-restart`) — the manager fingerprint against a COPY
  of this checkout (what it covers, which edits move it and which don't, fail-loud cases), `planRestart`'s
  every full-restart reason, `releaseIdOfRoot`, prune sparing an in-use release, `restart --full` parse. Hermetic.
  `scripts/check-release.ts` (`pnpm check:release`) — the release discipline against a tiny FAKE checkout
  under a temp PAW_HOME: id determinism + lockfile sensitivity, snapshot completeness, node_modules is a
  clone (inode differs) and never a symlink, immutability under a checkout edit AND a node_modules
  rewrite, daemon argv resolving through the release and NOT moving when the checkout does, the pgrep
  ownership patterns against release-dir argv, cross-process flip atomicity (a real child hammering
  readlink while the parent flips), prune keeping the current release, and the arg parse. Hermetic.
  `scripts/check-loop.ts` (`pnpm check:loop`) — boots an isolated mesh and proves the human↔agent
  reply loop closes (persistent peer addressable + reply lands); self-tears-down. **It does NOT start a
  manager** (`ensure({needMesh:true})`, no `needManager`) and makes NO control call — which is precisely
  why it stayed green through a completely dead control rail. That gap is `check:rail`'s job.
  `scripts/check-rail.ts` (`pnpm check:rail`) — **the control-rail check**: `ensure({needMesh,
  needManager})`, let the manager settle, then call `ps` from THREE SEPARATE PROCESSES (own connection,
  own `resolveService`, nothing warm inherited) — the shape of every real paw invocation and the one
  that was never tested. Also asserts a refusal comes back as a refusal PROMPTLY (`inspect`/`despawn` of
  an unknown name), since the dead rail's symptom was silence, not error. `PAW_RAIL_SPAWN=1` adds a REAL
  claude spawn + despawn (off by default: an API session and ~a minute, but it is the only stage that
  exercises a manager holding state). **Isolation is ENFORCED, not documented** — it refuses to run
  without a non-default `PAW_HOME` and a `PAW_SPACE` that isn't `paw`, because it starts a real manager;
  and it `removeMesh(space)`es on teardown (the check:loop landmine).
  `scripts/check-prune.ts` (`pnpm check:prune`) — `paw spaces prune` against a PRIVATE nats-server
  (random port, temp store, temp PAW_HOME + COTAL_HOME): seeds real spaces with cotal's
  `setupSpaceStreams` and proves the plan keeps paw / the current space / --keep / a registered mesh /
  a space a running process names / a recently active space / a collision space, leaves a foreign
  stream alone, that executing deletes exactly the dead spaces' streams, that the CLI dry run deletes
  nothing, and `purgeTestSpace` (refuses paw and a busy space; deletes streams + registry entry).
  `scripts/check-boot.ts` (`pnpm check:boot`) — a COLD local mesh boot on a PRIVATE port (temp
  PAW_HOME, COTAL_HOME, PAW_COTAL_ROOT; its nats-servers are killed by temp-dir signature): `meshUpArgs`
  carries `--no-manager`; a canary that the OLD argv still makes cotald's `up` exit 1 ("control plane
  degraded"); `bootLocalMesh` from cold exits clean and adopts mesh.pid; two processes booting one
  cold broker at once BOTH succeed (fails without the adopt fallback — `.cotal` EEXIST); the lifecycle
  lock waits out a 90s-old LIVE holder, announces the wait once, and a timeout names the holder. ~20s.
  `scripts/check-teleport.ts` (`pnpm check:teleport`) — hermetic (temp HOME + PAW_HOME): teleport's args,
  transports, checklist, the continued-in chain on fixture transcripts, manifest, dirty-repo refusal, probe
  parse + blockers, plan, persona marker + the wake-gate refusal, and its pack/unpack/repo scripts run for
  real between two temp HOMEs. `scripts/e2e-teleport.ts` (`COTAL_BIN=… node scripts/e2e-teleport.ts`) —
  the real `ssh:` transport into a Docker container running this checkout's paw on a private JWT+TLS broker;
  see [teleport.md#tests](teleport.md#tests).
  `scripts/check-move.ts` (`pnpm check:move`) — hermetic (temp HOME + PAW_HOME + PAW_BEADS_DIR): `paw move`'s
  args and `#space` hoist, plan text, every refusal, the cutover + `moved-to-<to>/` backup (stamped on a
  second move), a hermes profile following it, rollback (failed target start, unreleased session), and
  `--as` bead reassignment on a temp beads db. Stop/start are fakes — no mesh.
  `scripts/e2e-mcp-reconnect.ts` (`NATS_SERVER=<nats-server> OUTAGE_S=90 node scripts/e2e-mcp-reconnect.ts`)
  — cotal's real `mcp.cjs` over stdio on a PRIVATE broker that it SIGKILLs and restarts: the server survives
  the outage with its tool set intact and rejoins by itself (open mesh — not JWT renewal); see
  [agents.md](agents.md#the-cotal-tools-disconnected-2026-10-24--the-mcp-server-was-fine). ~2min.
  `scripts/e2e-mcp-optin.ts` (`PAW_HOME=$(mktemp -d) PAW_SPACE=test-$$ PAW_RELEASE=dev PAW_COTAL_ROOT=$(mktemp -d)
  node scripts/e2e-mcp-optin.ts`) — opt-in MCP servers on two REAL haiku claudes. It uses a throwaway cotal
  config (`XDG_CONFIG_HOME` is set inside the script, which refuses to run unless `globalConfigPath()`
  lands in it). It reads the `--mcp-config` each claude launched with, found by its COTAL_NAME. Probe
  servers record which claude listed their tools. Proves: alice (`--only`) has the server, bob doesn't
  but keeps the shared one, `only --all` restarts nobody and names bob, and a respawned bob gets it. Every
  launch carries `--channels plugin:cotal@cotal-mesh` and no `cotal` entry in its `--mcp-config` (the plugin's
  server is the seat). ~2min. See [cli.md#paw-mcp](cli.md#paw-mcp).
  `scripts/e2e-plugin-refusals.ts` (`PAW_HOME=/tmp/<short> PAW_SPACE=refusal-test-<n> PAW_RELEASE=dev PAW_COTAL_ROOT=<tmp>`,
  own nats-server) — `paw hub on`, `PAW_COTAL_HUB=1` ensure() and a `headless: true` spawn each fail loudly, no claude
  launched. Replaces the retired e2e-hub / e2e-headless.
  `scripts/e2e-echo-renewal.ts` (`COTAL_BIN=… node scripts/e2e-echo-renewal.ts`, `E2E_TTL` default 20) — a
  private JWT + TLS broker: a static paw-signed connection is cut at its cred's `exp`, while chat's `chat-echo`
  (`startEcho`, a `CotalEndpoint` with a creds SOURCE) still delivers after 2×TTL — cotal renews it, paw has no
  timer. ~60s. Verified against a cotal-ai@0.100.2 broker (team2027's).
  `scripts/e2e-mailbox-load.ts` (`COTAL_BIN=<cotal-ai@<repo's cotal>>/dist/cotal.js node scripts/e2e-mailbox-load.ts`,
  ~9 min) — what ONE machine's paw costs a shared broker, read from a private AUTHED cotal broker's own monitor (`-m`:
  /connz, /connz?state=closed, /jsz): 30 sleepers + 3 `paw chat`-shaped "you"s + `paw web` with a tab open and its dialog
  polled every 4s over a 3000-DM + 600-post backlog. A at rest (mailbox connections, JS API req/s and errors, closes a
  minute), B the dialog view (the web observer's msgs/s), C the keeper's other-space duties (connections a tick), D this
  machine's link cut for 12s through a TCP proxy while 3 DMs to a sleeper land (its wake still triggered within 90s of
  the link's return — liveness only, the guard's jittered redial spreads it; the woken seat reads each DM exactly once;
  every stand-in back once; never two "you"s for one process), E a DM to a sleeper at rest (wake ≤ 15s, read once). B
  adds 20 DMs + 5 posts every 3rd poll, so the incremental window reads new traffic. The woken seats are
  scripts/fixtures/claude-seat-stub.mjs as `claude` (the cotal-mesh marketplace at paw's pin: `E2E_COTAL_MESH_CLONE`
  or ssh, as e2e:authed-spawn); its `replied <token>` lines count lost and duplicated DMs. Main: 6 of 15 fail (31
  mailbox connections at rest and 30 after the cut, 32.7 JS API req/s with 4.0 errors/s, 46.2 dialog msgs/s, 9
  connections a keeper tick — C on main ran a `--keeper` mode adapted to main's inline duties). `E2E_REPORT=<file>` keeps
  the numbers for a before/after. Isolated: own brokers, PAW_HOME/COTAL_HOME/HOME, a decoy PAW_SPACE, PAW_SERVER a
  private plain nats-server, never 127.0.0.1:4222. → [sleep.md](sleep.md#one-watch-for-every-sleeper-a-backlog-read-only-when-owed-2026-12-08)
  `scripts/check-sleep-watch.ts` (`pnpm check:sleep-watch`) — the sleep host's broker calls counted by a private
  nats-server's /jsz (a backlog read = 2 JetStream API calls and no error; main: 7 + 1 error), exact reads past a
  crashed read's leftover consumer, and its one watch across a real reconnect and a real close.
  `scripts/check-office.ts` (`pnpm check:office`) — the agent-office bridge: mapping, link file, engine against a
  fake office; a real-office section when `PAW_OFFICE_TEST_URL` + `PAW_OFFICE_TEST_ADMIN_KEY` are set.
  `scripts/e2e-office.ts` (same env) — isolated stack + stub agents through the mailbox's bridge into a real
  local agent-office; see [office.md#tests](office.md#tests).

## chaos suite (chaos/)

A seeded chaos run of paw **as shipped** (no change to `src/` or `bin/`) in docker: one `paw-host`
container (CLI, manager, mailbox, keeper loop, stub agents, workload driver, process sampler), a digest-pinned
`nats:2.14.7` broker (JetStream on a volume) behind a digest-pinned `toxiproxy`, and an **independent observer**
(`@cotal-ai/core@0.110.0` from npm, dialing nats directly so toxiproxy faults never blind it). Ten behaviours
(B1 dm once-or-honest-no … B10 cron once + the tick ends), each a user-visible guarantee with a liveness
pair; `vacuous` (the pair not met) is a FAIL, `not run` (filtered, or the window too short) is never a pass —
and in a full `--profile ci` run (no `--only`) a behaviour the plan could not schedule is a FAIL.

- **The agent is a fake `claude`** (`chaos/stub/claude.mjs`, first on PATH as `/usr/local/chaos/bin/claude`):
  the manager resolves `claude` on PATH, so paw's connector, cotal's launch spec, the pty confirm gate and the
  real cotal MCP server all run unmodified around it. Its startup strings are extracted from the pinned
  connector dist at image build (the build fails if they can't be). An unknown flag exits 97 + a
  `stub.contract` event: reported as **stub out of date**, not a paw regression. Revisit on every cotal bump.
- **Oracles read only the event log** (`chaos/out/events/*.jsonl`): CLI argv/exit/stdout/stderr (incl.
  `--json`), observer messages + roster, stub receipts (`stub.recv`, written per delivery, never deduped), the
  process table (`ps` + `/proc/<pid>/environ` every 2s), and the pty screen of `paw chat` (user glyphs only:
  `✕ not sent`, `◌ sending`, reply text). Never paw's state files or logs. Two sanctioned couplings:
  `chaos/workload/proc.mjs` `role()` (a loose argv regex naming manager/mailbox/stub/CLI processes — guarded:
  if it recognises a manager per space or beta's mailbox in < 80% of samples, every behaviour fails as
  `harness-blind`, and a planned signal that matches no process is a `fault.error`), and
  `chaos/oracles/vocab.mjs` (the refusal vocabulary below).
- **A drained event loop is always red** (`0-loop-drained`, chaos/check.mjs, across every behaviour): a `cli.end`
  with exit 13 or node's "unsettled top-level await" warning is a violation of the step's behaviour (of every
  behaviour that ran, for a setup step). Such a CLI printed no paw line and may already have printed a `✓`; before
  this rule only B1 `3-no-reason` / B5 `2-unnamed` caught it, by accident (a reason-less stderr).
- **"Once"** (`lib.notOnce`, used by every oracle that claims it): ONE distinct message (a receipt without cotal's
  `(redelivered, delivery N…)` / `…may be a repeat.)` marker), plus at most ONE more copy that carries the marker —
  cotal's hand-off to the agent is at-least-once and re-injects (marked) what it could not confirm. A second
  unmarked copy, or a third copy of any kind, fails. B1 also bounds the run-wide re-delivery rate at 2%.
- **"In order"** (B3 rule 2, 2026-12-07) is the order of the FIRST hand-offs — each line's first receipt without cotal's
  re-delivery marker — read with the "once" accommodation: cotal hands a line over first in stream order (the order paw
  published it in), and a hand-off lost on the way (the seat's link black-holed under it, a consumer rebuilt mid-fetch)
  is re-delivered after the DM durable's ack_wait (60s, cotal core `dmDurableConfig`: explicit ack, no
  `max_ack_pending`) and MARKED to the agent (`(broker redelivery, delivery 2: prior model handoff unknown)`), so it lands
  after lines typed later. That line is not placed in the order; `2-redelivered` bounds such lines at B1's 2% of a
  session's delivered lines (`REDELIVERY_RATE_BOUND`, lib.mjs), so a seat that loses first hand-offs systematically fails
  even when the late copies arrive in order (the old rule passed that). A line paw publishes late still arrives
  unmarked, out of order: `2-order`. Evidence and the decision: Round 6 below; `pnpm check:chaos-b3`.
- **A refusal says why** (`vocab.mjs`): a non-zero exit must use a refusal word (`not sent`, `nothing was sent`,
  `not confirmed`, `unreachable`, `offline`, `isn't answering`, `no agent`, `unknown`, `never reached the mesh`,
  `did not come up`, `process is gone`, `first-run`, `blocker`, `log in`) AND name the agent or the
  mesh/space/manager. That is the CLI's contract; rewording within it stays green. A crash trace or a bare
  `exit 1` does not pass.
- **What may end a live agent** (B6, process table): `restart --full`, `restart <agent>`, `stop`, `sleep`, an
  injected kill. `paw start` and a wake (a dm to an agent with no process, the observer's DM to a sleeper, a keeper
  tick) only START one — the copy a wake started may fail on its own. A smart `paw restart` keeps every agent
  unless it PRINTS `restarting the manager — <why>`; it is held to what it printed. (Until 2026-12-05 the bursts'
  concurrent smart restarts always found the manager "not answering" — a stale verdict from one `ps` taken before
  any lock — and bounced it twice. Since round 2 they decide inside the revive lock on a manager judged only over a
  working link (lifecycle.md#smart-restart): a burst keeps the manager, one that meets B10's outage waits it out.)
  An end of a SIGSTOPped stub by such a verb is that verb's, not a "replacement" (rule 4).

Run locally (OrbStack/docker; `--profile local` keeps the stack under ~2.2 GB; `--profile ci` is the weekly fleet,
~7.4 GB of limits — paw-host 6g with NO swap (`memswap_limit` = the limit: pressure is a loud `harness-oom`, never a
silent thrash) and 3.5 CPUs; `verdicts.json` reports `pawHostPressure` — anon/swap peaks, major faults, `memory.max`
events, seconds of CPU throttling):

```sh
pnpm chaos -- --seed 123 --profile local                         # every behaviour (30m window, ~45 min wall)
pnpm chaos -- --seed 42 --minutes 11 --only B4 --profile local   # one behaviour (B4's minimum; ~20 min wall)
node chaos/run.mjs --check-only --out <dir>                      # re-judge a saved run in ~1s (no docker)
```

**Minimum `--minutes` per behaviour** (with `--only`; the plan says `not run: …` below it), and the wall time it
costs — chaos + settle, plus ~2-3 min setup and the image build (~1 min cached, ~8 cold). **No live run is
under ~8 minutes**; for a sub-2-minute answer re-judge a saved out dir with `--check-only` (oracle changes), or
re-execute its exact plan with `--plan <dir>/plan.json --no-build` (same code, see Replay).

| behaviour | min `--minutes` | chaos + settle |
|---|---|---|
| B2 replies in my inbox once · B9 named space · B6 nothing touches a live agent · B7 link drop self-heals · B5 restart revives | 4 | 6.5 (B9) · 6.8 (B2) · 8.3 (B6) · 11.8 (B7) · 12 (B5) |
| B3 chat lines once, in order | 5 | 7.5 |
| B1 dm once or honest no | 7 | 9.5 |
| B4 wake honest, single, continuing | 11 | 16 |
| B8 hung manager reported · B10 cron once, tick ends | 18 | 23.8 (B8) · 26 (B10) |

Every run prints its seed first and writes `chaos/out/` (gitignored): `plan.json` (+ `provenance`) + `seed`,
`events/`, `verdicts.json`, `report.md`, `logs/<service>.log`, `paw-logs.tgz` (humans only). The stack is always
torn down (`docker compose -p chaos-<seed>-<pid>-a down -v --remove-orphans`) unless `--keep`. The table and
`report.md` give a count per rule (`1-twice ×6, 1-exit0-lost ×2`) before the sample lines.

- **Replay:** `node chaos/run.mjs --seed <N> --duration <D> [--only …] --profile <p>` regenerates a
  byte-identical PLAN (`plan.mjs`, xoshiro128**: every step, fault window, stub knob and nonce is drawn up
  front; nothing random at runtime) — a CI seed replays only with `--profile ci` (local builds a smaller fleet
  and so a different plan). A plan is not the run: `plan.json.provenance` records the git sha, a dirty flag, the
  cotal version and both image ids, and `node chaos/run.mjs --plan <dir>/plan.json` REFUSES other code (check
  out that sha, or `--force-code`) and warns when only the image ids differ. The artifact's `plan.json` is the
  source of truth. Wall-clock interleavings still vary: `--rerun-on-fail` re-executes the same plan once and
  labels each failed behaviour `reproduced` or `not reproduced (flaky)` — never for a harness error.
- **Durations:** the default window is **30m**: with B7's network-quiet window (to 570s), the B10 broker outage
  (820-895s), both B5 restarts and B4's protected wake rounds exclusive, 20m (and 25m) left the B1 fault lane no
  room for every fault class. At 30m ~1 seed in 120 still can't fit B1's reset-bursts — a full ci run then FAILS
  `not-planned` (loud; pick another seed), never quietly skips. B7's 6-minute recovery bound keeps restarts (B5)
  and the chats' faults (B3) out of a short run that includes B7 — use `--only` for short runs of those.
- **toxiproxy and SIGSTOP never overlap.** toxiproxy 2.12 adds/removes a toxic (or disables the proxy) only
  after interrupting every link of the proxy, and the link of a SIGSTOPped client never drains, so one stopped
  mailbox wedged the API for the rest of a run (a timeout toxic stuck in place, every later fault a 503). The
  plan keeps every toxiproxy fault out of SIGSTOP windows (`toxi`/`sigstop` Timeline tags, +20s drain), alpha (the
  space B8 freezes) dials nats directly, and B5's "mesh-mute" seats lose their MCP child to SIGKILL instead of
  SIGSTOP (the claude process keeps running, off the mesh — the #71/#104 shape). A fault the harness can't
  apply is a `fault.error` and fails the run as a harness error, never a paw verdict. Faults no oracle reads
  (`partition`, the 4s toxic) are labelled `noise`.
- **Setup is not under test:** setup verbs run with `PAW_SPACE` = the space they name, so a named-space
  regression turns B9 red instead of aborting every behaviour with "the chaos window never started".
- **Add a behaviour:** add its id to `BEHAVIOURS` in `chaos/plan.mjs`, schedule its stimulus/faults in
  `makePlan` (respect the `Timeline` exclusion tags: `net`, `restart`, `chat`), give the stub a knob only if the
  stimulus needs one (keyed by `space/name` in `plan.stubs`), and write `chaos/oracles/bN.mjs`: a pure function
  of the indexed event stream returning `verdict(id, key, {violations, liveness, livenessOk})`. Register it in
  `chaos/check.mjs`. Assert only user vocabulary. Then PROVE it: add a src mutant to the table below and show it
  goes red (and the unmutated head stays green) — the suite's evidence is mutants of the shipped code, judged
  by an unchanged harness.
- **Mutation recipe** (re-run the table on every cotal bump): `git worktree add --detach $(mktemp -d)/wt <sha>`;
  make ONE edit in `src/`/`bin/` there (never in `chaos/`); from that worktree run
  `CHAOS_PAW_IMAGE=paw-chaos-paw:mut-<name> CHAOS_OBSERVER_IMAGE=paw-chaos-observer:mut-<name> node chaos/run.mjs
  --seed <N> --only <B> --minutes <min> --profile local --out <dir>` (own tags, so `:local` isn't clobbered); run
  the SAME command from the unmutated head as the baseline; then `docker compose ls -a | grep chaos-` must be empty,
  `docker image rm` the mutant tags, `git worktree remove --force` the worktree.

| mutant | edit | `--only` / `--minutes` | expected red | last result |
|---|---|---|---|---|
| link-cut | `src/dm.ts` `unicastResilient` returns on a transient publish error | B1 / 8 | B1 `1-lost` | red 2026-12-02 (seed 123) |
| stale-link | unbounded stale-link goodbye flush (connector reconnect patch) | B7 / 6 | B7 `1-canary-silent` | red 2026-12-02 (seed 4242) |
| dup-manager | `src/lifecycle.ts` `ensureManagerUp`: drop the running-manager check | B6,B9 / 6 | B6 `1-untouched-agent-ended`, B7 `3-restarted`, B9 `2-touched-alpha` | red 2026-12-02 (seed 4242) |
| space-fallback | `src/dispatch.ts` `hoistAddressSpace`: `dm` drops `#space` (PAW_SPACE wins) — the gate only; setup unaffected | B9 / 4 | B9 `3-waited-on-alpha` (`1-wrong-space` when alpha answers) | red 2026-12-02 (seed 4242): `3-waited-on-alpha ×2` + vacuous |
| dm-loss | `src/dm.ts` `unicastResilient`: 1 in 4 sends exit 0 unpublished | B1 / 7 | B1 `1-lost` | red 2026-12-02 (seed 4242): `1-lost ×27` |
| dm-dup | `src/dm.ts`: publish twice under two ids | B4 / 11 | B4 `1-twice`, B9 `1-twice` | B4 red (review run); B9 rule added after, not re-run |
| rail-hang | manager control rail never answers, presence alive | B4,B8 / 18 | B8 (needs the rail-only hang shape — not built) | B4 vacuous, B6/B7/B9 red (review run) |
| close-strands-flush | `src/broker-guard.ts`: drop the `guardTeardown(P, …)` call, and `src/control.ts` back to raw `nc.drain().catch(() => nc.close())` | B1,B5 / 8 | `check:nats-teardown` T1/T2 (red 2026-12-04, guard line alone: 7 ✕, exit 13); chaos `0-loop-drained`, B1 `3-no-reason`, B5 `2-unnamed` | hermetic red 2026-12-04; chaos not yet run |
| gate-raw | `src/lifecycle.ts` `streamCheckFailure` returns the raw error, and `meshRefusal` back to "auth-mode mismatch" for any failure | B9 / 4, B1 / 8 | `check:dm` (red 2026-12-04: 2 ✕ for the stream check alone); chaos B9 `4-alpha-unnamed`, B1 `3-no-reason` | hermetic red 2026-12-04; chaos not yet run |
| dm-floor | `src/dm.ts` `unicastResilient`: `more` back to `tries < 6 \|\| left > 0`; `src/broker-guard.ts` without the `untilDeadline()` clamps; `src/lifecycle.ts` `withLock` back to `maxWaitMs: LIFECYCLE_LOCK_HOLD_MS` | B1 / 8 | `check:dm-deadline` (red 2026-12-04: U1/U2 for the floor, G1/G2 for the guard, L1 for the lock — each alone); chaos B1 `4-budget` | hermetic red 2026-12-04; chaos not yet run |
| restart-plan-before-lock | `src/commands/runtime.ts` plans before `withReviveLock` and `planRestart` reads one `ps` as the verdict (= 8fdf8c3) | B6,B10,B3 / 30 ci | `scripts/e2e-restart-race.ts`: both restarts across an 8s outage bounced, a SIGSTOPped manager bounced twice | e2e red 2026-12-05 on 8fdf8c3 (6 ✕), green after |
| forward-stale-live | `src/stale-forward.ts` settles "recipient is live" on a live-status record, `src/dm.ts` sends to it (= 8fdf8c3) | B4 / 11 | e2e-dm-wait 3b: exit 0 in 357ms to a seat SIGKILLed 1.5s earlier; check:stale-forward | e2e red 2026-12-05 on 8fdf8c3 |
| chat-draft-dead-id | `src/chat.ts` drafts to the dead id while its target restarts (= 8fdf8c3) | B3 / 5 | check:chat-tty 24: the lines reached the new incarnation `[paw: forwarded …]` from the dead id | e2e red 2026-12-05 on 8fdf8c3 |
| dm-unknown-behind-lock | bin/paw.ts' gate ensures (lock + manager wait) before looking a never-seen name up (= 8fdf8c3) | B1 / 7 | e2e-dm-wait 5b: 21.6s and "busy" behind a held lifecycle lock | e2e red 2026-12-05 on 8fdf8c3 |
| slow-link-dead | `ensureMesh`'s 1s INFO probe, a fixed 1.5s readiness resolve (= 8fdf8c3) | — (no oracle) | `scripts/e2e-slow-link.ts`: "mesh unreachable" in 1.3s through a 1.5s link | e2e red 2026-12-05 on 8fdf8c3 |
| untried | no-reconnect (revert the connector reconnect hunk / transport-node pin) → B7; inbox `--json` advances the cursor → B2 `2-json-moved-cursor`; chat outbox re-sends its head under a fresh id → B3 `3-twice`; restart skips a mesh-muted seat → B5 `1-not-revived`; hang watch reports every tick / never → B8; cron fires twice on concurrent ticks / doesn't collapse → B10 | B7 4 · B2 4 · B3 5 · B5 4 · B8/B10 18 | as named | not yet run |

- **Baseline:** the weekly schedule is OFF (`.github/workflows/chaos.yml`) until the unmutated head has a recorded
  all-PASS at the CI config — `node chaos/run.mjs --profile ci --minutes 30` on ≥ 3 seeds (e.g. 123, 4242, random)
  — with anything red fixed or explicitly quarantined here. Latest clean short run (head 97423e8, seed 4242,
  `--minutes 6 --profile local`, 2026-12-02): B2/B6/B7 PASS, B9 FAIL on a real defect (below); B1/B3/B4/B5/B8/B10
  not run at 6m. Known red on the unmutated head — paw defects the suite found, not harness noise:
  - FIXED on `fix/chaos-known-reds` (chaos re-run pending): `paw dm twin --wait-for 20` started 1s before the
    broker stopped printed only `connection refused` and gave up in 1.3s (B9 `4-alpha-unnamed`; under B1 it is
    `3-no-reason`): `ensureSpaceStreams`' raw nats `connect` threw a ConnectionError the dm gate doesn't wait on.
    A transient failure there, and in `ensureMesh`'s connect probe (which read any failure after a passing INFO
    probe as an "auth-mode mismatch"), is now a `MeshUnreachableError` naming the space; only an auth refusal keeps
    the auth-mode line. The wait and expiry lines name the space and say a reason word, never the library text.
    `pnpm check:dm` (incl. a dial to a dead port) and `e2e-dm-wait` step 7 prove it.
  - FIXED on `fix/chaos-known-reds` (chaos re-run pending): `paw dm` / `paw restart` exiting **13** with only
    node's "unsettled top-level await" warning (B1 `3-no-reason`, B5 `2-unnamed`): the CLI's event loop drained
    mid-await. nats-core 3.4.0's `close()` never rejects pending PINGs and `drain()` flushes once more after it,
    so a control rail (`maxReconnectAttempts: 0`) drained while its link was down never settled. The broker guard
    now rejects them (`guardTeardown`), paw's raw drains are cotal's bounded `drainAndClose`;
    `pnpm check:nats-teardown` reproduces the exit 13 unguarded and proves both. Now judged as `0-loop-drained`.
  - FIXED on `fix/chaos-known-reds` (chaos re-run pending): `--wait-for 25` dms giving up after 86-89s (B1
    `4-budget`): no deadline owned the verb — the lifecycle lock queue (480s), a running manager's readiness (20s),
    the publish loop's 6-try floor and the broker guard's fresh-connect backoff/dial timeout each had their own
    bound. Now `paw dm`'s one deadline owns all four (messaging.md#paw-dm); a publish with no ack says `not
    confirmed` (added to the refusal vocabulary) or `nothing was sent`. `pnpm check:dm-deadline` + e2e-dm-wait step 8.
  - FIXED on `fix/chaos-known-reds` (chaos re-run pending): B4 round 0 `slow` boot `1-exit0-lost` (also seen with
    the dm mutants, so a baseline failure, not a catch): a dm to a seat still starting was published to its
    allocated principal, but an open-mesh seat creates its DM durable only on connect, from the stream's frontier,
    so the stored DM was acked (exit 0) and never delivered. `readyId` now sends only to a seat seen live (waits
    the rest of the 180s boot window), else NOT sent with the retry command (addressing.md). `pnpm check:wake-gate`.
  - B3 `2-order` (seen once in the 25m seed-123 run; its out dir is gone, so NOT attributed). Two paths reorder
    what arrives: (a) a line chat gave up on (`✕ not sent`) and the driver `/retry`d goes out again at the back of
    the outbox queue, behind newer lines — the header's "unless chat said ✕ not sent", which rule 2 did not
    honour: it now leaves such lines out (a `✕ not sent` verdict, then a `chat.retry`, between the line's typing
    and its first receipt); (b) cotal's receiving side: a consumer rebuilt mid-fetch drops the fetched copies
    unacked (`endpoint-consumers.js` pump, `if (this.conn.nc !== nc) break`) and the `dm_` durable, with no
    `max_ack_pending`, lets newer lines overtake them until ack_wait (60s) redelivers — cotal-only (nak them, or
    `max_ack_pending: 1`). A 2-order now names the side ("first receipt is a cotal re-delivery"); if (b), quarantine.
  - FIXED on `fix/chaos-known-reds` (B8 + B10 PASS, `--only B8,B10 --minutes 18 --seed 123 --profile local`,
    2026-12-04: hang report at 11m, CRON-R back 0.4s after the pause; traced from the seed-123 plan): B8
    no hang report and B10 `2-not-resumed` (CRON-R not back within 150s of the keeper pause ending), one root —
    the keeper tick is serial and slow. (a) The hang watch counted TICKS: a streak was hung after 10 calm probes,
    and a hang that also slows the keeper (two 10s resolves against the frozen manager per tick, a lifecycle-lock
    queue, the 3-min keeper pause and the broker outage inside the freeze) got ~8 probes in 14 min. Now ≥10 min of
    silence with a floor of 3 calm misses, raised by a calm probe (cli.md#keeper-hang-watch-2026-12-01);
    `check:hangwatch` adds the slow-keeper shape and goes red on the 10-count rule. (b) Cron fired last, after
    global's ensure() and every other space's sweeps, so the first fire after the pause slid into the 820s broker
    outage. It now runs first, beside the hang watch (`check:cron` pins the order). (c) The other-space sweeps skip
    a space the hang watch just judged silent (`silentSpaces`), so the tick stops re-timing-out on it. Two harness
    bugs hid the verdict: the stub took cotal 0.192's `(unverified name)` sender marker as the name (every fire
    read as not "from cron"; stub replies went to a name nobody has — `fromVerified` now), and the driver began
    the keeper pause only after the 30s gap (634s, 146s long → B10 vacuous); it now starts on time or right
    after a tick running across it, and lasts its planned length. The B8/B10 mutants are still untried.
  - **First full ci runs, 2026-12-05** (`--profile ci --minutes 30`, seeds 123, 4242 and 1010885373, the three run
    side by side on one OrbStack VM, 16 GB / 18 CPUs; paw-host sat AT its 3 GiB ci limit in every run
    (`pawHostMemPeakMiB` 2971-3072 — ANON memory, not page cache: round 2's cgroup sampling read 4-80 MiB of file
    cache; 3196-5340 cgroup `memory.max` reclaim events, no OOM kill — the 3g cap swapped silently) —
    reclaim pressure is a candidate cause for the untriaged reds below). NOT an all-PASS: the schedule
    stays off. Round 1 (head 129ea43, the fixes above on main ed2e5f6): B6/B7/B9 PASS everywhere, everything else
    red somewhere. Round 3 (head 8aa5293, re-judged with the B5 oracle fix 59dbebc): B4/B6/B7/B8/B9/B10 PASS on
    123 and 4242, B5 PASS on 123/4242 after the re-judge; B1, B2, B3 still red; 1010885373 red on B1/B2/B4/B5/B6/B10.
    Paw defects found and FIXED on this branch (one commit each):
    - the re-sleep re-forwarded what the slept seat had read live (`sleepAgent` + `dmSeqsBetween`, sleep.md) —
      every duplicate in round 1: B1 `2-not-once`, B2 `1-twice`, B4 `1-twice`, B10 `1-one-shot`;
    - a `--wait-for` dm gave up at readyId's fixed 8s/20s, and a failed resolve (a spawn the manager didn't answer)
      printed `failed to start agent "s7" (timeout)` with no "not sent" (messaging.md) — B1 `4-budget`, B1/B4 `no-reason`;
    - `paw restart --full` died on a raw `timeout` from an 8s broker restart right after stopping the manager,
      leaving no manager (`restartThroughMeshBlip`, lifecycle.md) — B5 `2-no-recovery` on every seed;
    - the hang watch re-sent its mesh report under new ids after a try that had landed (`told.mesh.ids`, cli.md) —
      B8 two reports;
    - `restartMailbox` ran outside the lifecycle lock: two smart restarts left two mailboxes (lifecycle.md) — B2
      `5-two-mailboxes`.
    Harness fixes: the screen with `✕ not sent` is logged before the /retry it caused (B3 rule 2); B5 judges
    revival on the last roster reading that saw the space (the B10 outage now falls inside r1's bound) and counts a
    recovery from no manager as a replacement; a SIGSTOPped mailbox ended by a restart/stop of its space ends the
    fault (`endedBy`) instead of failing the run.
    STILL RED, not fixed (evidence in the PR):
    - [round 2: FIXED] B1 `4-unknown-slow` (every seed, PAW DESIGN): a dm to a never-seen name queues on the lifecycle lock and the
      mesh wait (`ensure()` with needManager) before it resolves the name, 17-25s. The fix is a gate that skips
      ensure() for a bare name registered nowhere here (the roster decides) — not done, it changes `paw dm`'s gate.
    - B1 `4-budget` residue (4242 round 2: 45s and 5s): the wake path (`ensureAgentSpawned`, the manager control
      calls) is still outside dm's deadline — the open item above, B4's.
    - [round 2: un-quarantined, PASS on both seeds of its first validation] B2 vacuous, QUARANTINED: liveness `repliesSentInBrokerOutageAndRead` is 0 on every seed. The stub's reply 4s
      into the outage is refused by cotal 0.192's `cotal_dm` ("timeout publishing to …", ok:false, 10s) and the
      stub never retries, so no reply is ever sent across the outage. Needs the stub to retry as an agent would
      (and the rule to count the first attempt's time), or cotal's tool to wait out a broker restart.
    - [round 2: traced and FIXED — chat drafted to a restarted target's dead id] B3 `2-order` (123, 4242 round 3, sending side): a line chat had just marked `✕ not sent … (paw)` (0.5s after
      a /retry, no retry of its own) arrived 14s later, after newer lines — chat's outbox resent a line it said
      was not sent, out of order. Not traced further.
    - [round 2: FIXED] B4 `1-exit0-lost` / `4-lost`, B1 `1-lost` (1010885373): a dm to a seat SIGKILLed 2s earlier exits 0 —
      its presence still read live — and the message sits on the dead seat's subject; the stale-id forwarder
      skips DMs whose recipient "was alive when it was sent". Not fixed.
    - [round 2: FIXED] B8 `1-inbox-reports` 0 (1010885373 round 1 only): the report went out while "you"'s presence was still
      re-establishing after the B10 outage; the keeper tells only humans on the roster.
    - [round 2: triaged — the double bounce + plan collisions on s2; fixed] 1010885373 round 3: B6 `4-stopped-stub-replaced`, B10 `2-not-resumed`, B5 `1-no-answer` (one RECALL) —
      untriaged. 4242 round 2: one r1 restart took 203s (all 14 live at 52s, the CLI exited only when the B10
      outage cut its connection) — untriaged, not seen again in round 3.
    - [round 2: FIXED — `fault.target-gone`] Harness: s123 round 3 failed as a harness error on a planned mailbox SIGKILL that found no mailbox (a
      restart had it down); the same `endedBy` treatment for a kill is not built.
  - **Round 2 (`fix/chaos-round2`, 2026-12-05)** — the triage of the list above, then two validation rounds. Paw
    defects FIXED (one commit each; every one has a check, and the e2e named goes red on 8fdf8c3 — the mutant table):
    - the double bounce (P0, every seed): smart restarts decide inside the revive lock on a manager judged only over a
      working link (lifecycle.md#smart-restart) — a queued restart that finds the manager replaced does nothing, a down
      or slow link is `unknown` (kept, said), a redialling manager gets the 80s rejoin window, a pending revive list
      keeps the manager, a despawn whose ps refuses reads the seats off the process table; `e2e-restart-race`;
    - B4 `1-exit0-lost`/`4-lost` (and the forwarder side of B1 `1-lost`): `paw dm` never exits 0 to a seat whose
      heartbeat is overdue and that cotal ages out, and the forwarder settles "live" only on a heartbeat after the DM
      (messaging.md); `e2e-dm-wait` 3b;
    - B3 `2-order`: chat holds lines while its target's incarnation is down and re-addresses what is still queued,
      same msg ids (chat.md#a-target-that-restarts-mid-chat-2026-12-05); `check:chat-tty` 24;
    - B1 `4-unknown-slow`: a never-seen bare name is answered from the roster before the lifecycle lock; e2e-dm-wait 5b;
    - B4 `4-twice` (race): the sleep host forwards one copy per original and records each re-publish's own seq
      (sleep.md); check:sleep R1-R10;
    - slow links (item 10, no oracle): `ensureMesh` probes with 5s, the running-manager wait measures the link and fits
      its probe to it, a slow link is said as one (lifecycle.md); `e2e-slow-link`;
    - B8 `1-inbox-reports`: the hang report always reaches this home's own human (cli.md#keeper-hang-watch-2026-12-01).
    Harness: B2 UN-QUARANTINED — its three replies have their own stimuli (lane `b2`, a timed reply inside each
    mailbox-stop, planned replies retried for 2 min like an agent with `calledAt` = the first attempt), mailbox faults
    start 60s+ after a B6 burst; B1 `4-unknown-slow` is excused by the broker faults a dm met, not its wording, with 4
    link delays more under a latency toxic; B6 rule 4 exempts a stopped stub ended by a verb that may end it; a planned
    mailbox kill that finds none, ended by the previous kill or a restart/stop, is `fault.target-gone`; B6's explicit
    restart is of twin and its busy turns stay off B10's cron agents and B5's probes; the link-cut dm has
    `--wait-for 45` (the trial only "passed" by the exit0-lost bug); paw-host 6g, no swap, 3.5 CPUs, `pawHostPressure`.
    **Round 2 runs** (`--profile ci --minutes 30`, two stacks side by side on the OrbStack VM, 15.7 GiB / 18 CPUs;
    images tagged `r2`/`r2b`, not `:local`):
    - first, head 8e44098 (the triage's paw fixes + harness; before the slow-link, rejoin, own-human, retarget-by-id
      and plan-placement commits) — 1010885373: B2/B3/B6/B7/B9/B10 PASS, B1 vacuous (proxy-disable delivery, link-cut),
      B4 vacuous (never-join said no), B5 FAIL (r1 pushed to 945s took 319s), B8 FAIL (inbox report); 123: B2/B6/B7/
      B9/B10 PASS, B1 `4-unknown-slow` ×1, B3 `2-order` ×1 (a line retrying to the old id), B4 `5-dead-shown-live` ×1,
      B5 `1-not-revived` ×2, B8. The 840s burst inside B10's outage bounced ONCE (a redialling manager read "silent"
      at 21s) and the queued restart did nothing — no double bounce. Memory: anon peak 3579/3871 MiB, no swap, no
      `memory.max` event, 166/192s throttled.
    - second, head 336bc23 (everything but the last two commits) — 4242: B2/B3/B4/B6/B7/B8/B9/B10 PASS, B1 FAIL
      `3-no-reason` ×2 (the slow-link refusal lacked a vocabulary word — fixed in 136ce31), B5 FAIL (below); 123:
      B2/B4/B6/B7/B8/B9/B10 PASS, B1 `3-no-reason` ×3 (same) + `4-unknown-slow` ×1 (21.2s, the read's cap — 9a0b1c1),
      B3 `5-reply-unseen` ×1 (below), B5 FAIL (below). The 840s burst kept the manager (no bounce at all). Memory: anon
      peak 4146/3989 MiB, no swap, no `memory.max` event, 257/231s throttled. Not an all-PASS: the schedule stays off.
    STILL OPEN after round 2:
    - [round 3: FIXED — the nats.js abandoned dial] B5 `1-no-reading` + `1-not-revived` (both seeds, round 2b): r1's `paw restart --full` printed `brought back
      14/14` but its process lived on until 820.1s — the instant B10's outage stopped nats — so a connection it opened
      was never closed (round 1's "4242 round 2: r1 took 203s" was this). The oracle judges from the CLI's end, so the
      after-reading predates it and the roster window meets the outage; the agents were live at 666-668s. Leak not
      found yet: run that restart in a private stack under `why-is-node-running`.
    - [round 3: FIXED — placement redesign] B4 never-join "said no" (vacuous on 1010885373): the woken never-join seat holds 125s, paw's honest join wait for
      a fresh session with a live pid is 60s + 120s, so the cleanup stop and recovery wake satisfy the dm. Holding the
      variant past the wait made 109/300 plans unschedulable — the trial needs a placement redesign.
    - [round 3: harness — the forced dm waits 120s, the class keeps off bursts and B10's aftermath] B1 `delivered-during-proxy-disable` (seed-dependent): after a 45s outage the manager and every client redial on
      the broker guard's backoff (up to 60s), so a dm started inside the window rarely lands within its 20s budget.
    - B3 `5-reply-unseen` (123 round 2b): a reply sent during B1's 45s proxy-disable never reached a chat that was still
      reconnecting (the same backoff) when it quit 50s later.
    - [round 3: an oracle race in 123 round 3a — the stub booted 0.1s before the read; 2a not re-checked] B4 `5-dead-shown-live` (123 round 2a): `paw status` read s3 live 25s after its stub was SIGKILLed, and dms then
      sent at once — consistent with the stub's MCP seat outliving its claude; not confirmed.
    - P3: a restart drops DMs a busy seat received but never handed to its agent (the forwarder skips "alive when
      sent"); B1 `1-lost` race (item 9): no dedicated test (it needs real seats) — item 1 removes the trigger.
    - On 8fdf8c3 too, unrelated: check:space-routing (`plugin` unclassified), check:chat's draft re-head assertion,
      check:broker-backoff part B.
  - **Round 3 (`fix/chaos-round2` continued, 2026-12-05)** — validation of round 2's head, two fix rounds, a final run.
    Paw defects FIXED (one commit each, each with a check that fails on the code before it):
    - the abandoned nats.js dial (c899529): nats-core's `dial()` races `transport.connect()` against the connect
      timeout, and `NodeTransport._closed()` returned early for a connection that never finished, so a dial whose TCP
      connect or INFO greeting hung (toxiproxy's `timeout` toxic) kept its socket — and the CLI's event loop — until the
      peer hung up. That was round 2's open B5 leak: `paw restart --full` printed `brought back 14/14` and lived 200s
      on. Both patched copies (transport-node, the connector's mcp.cjs) now destroy what the unfinished transport
      opened (sandbox.md#mesh-reconnect); check:nats-reconnect;
    - a DM to a retired sleep stand-in (1c90e22): skipped as "the sleep host's" after the wake, read by nobody (B4
      `4-lost`, 4242); and a waking name's DM to an incarnation the sleep host doesn't read (9a2cacb, B4 `4-lost`,
      4242 3c) — messaging.md; check:stale-forward;
    - `/quit` listed lines as `not sent` and the outbox sent 27 of them during the teardown (2d79507, B3
      `4-unsent-arrived` ×28, 1010885373): `Outbox.close`, published lines listed as `unconfirmed` (chat.md); check:chat;
    - a spawn refused "still reconciling accepted goals at boot; retry shortly" was final (5e775ed): `paw restart
      --full` revived 0/14 (4242 3b); spawnPinned retries it 20s (addressing.md); check:wake-gate;
    - a `--wait-for 25` dm gave up at 7.8s / 10.9s when the wake's first ps met a reset link or a closed control
      connection (fa7e217, d76a139, B1 `4-budget`): the resolve is re-run within the budget (`isManagerLinkDrop`,
      messaging.md); check:dm-deadline R4.
    Harness/oracle fixes (B-rule wording unchanged unless said): B4 never-join holds past paw's honest no (+205s, one dm,
    shielded through its wait), trials placed first-fit, failing variants' cleanup + recovery reserved (b4rec) and the
    recovery dm `--wait-for 120`; B10's aftermath (905-1035s, the 840s burst's restarts hold the lock) binds every lane
    fault; proxy-disable's second forced dm waits 120s and the class keeps off B6 bursts; B2's outage-reply dm waits
    35s with its 45s lead clear; B3 gets one short chat fault (sliding, in the aftermath); B10's one-shot goes to s2
    (out of B4's pool); B5's failure outage is 240s (150s was waited out — exit 0, the failure path never ran). Oracles:
    B10 two-in-a-minute excuses a slow link (a late fire, not a second one); B4 dead-shown-live needs the agent dead
    through the read; B5 revival = live in any roster reading of the bound; B9 `paw start` budget adds B4's sabotaged
    boots; B1 4-budget allows 4 link delays and an unknown name's read 6 (paw's own 16s cap read as slow); B3 doesn't
    judge `unconfirmed` lines as unsent; the stub parses cotal 0.192's `(broker redelivery, delivery N: …)`; B1's forced
    dms have their own lane (b1f); never-join's cleanup + recovery run after its dm has answered (driver group). Plans:
    15/300 seeded plans can't schedule B1 (6 of them B2) — was 0 before round 3: the 30-min window is over-subscribed
    by B4's longer trials, the aftermath and the burst clearances.
    **Round 3 runs** (`--profile ci --minutes 30`, two stacks side by side, 15.7 GiB / 18 CPUs; images `r3*`):
    - 3a, head 1608922 (round 2's head as handed over): 123 — B2/B3/B6-B10 PASS; B1 vacuous (no dm could deliver in
      reset-bursts/proxy-disable: B6's 840s burst restarts held the lock through 1028s), B4 `5-dead-shown-live` (oracle
      race), B5 `1-not-revived` (oracle read the last roster, inside B10's outage). 4242 — B3/B6-B9 PASS; B1, B2 vacuous
      (same lock), B4 `4-lost` (retired stand-in), B5 `1-no-reading` (the leak: r1 lived 203s), B10 `2-two-in-a-minute`
      (a late fire under a slow link).
    - 3b, paw c899529 (nats fix) + never-join plan: 1010885373 — B2/B4/B5/B6/B7/B8/B10 PASS (B5 and B4's never-join
      green for the first time); B1 vacuous, B3 `4-unsent-arrived` ×28 (quit), B9 `3-beta-hung` (108s: B4's sabotaged
      boots under `paw start`). 455188487 (new random seed) — the same B9, B1 vacuous, harness error (s3 down for a
      SIGKILL: its never-join recovery met another trial's nats-restart).
    - 3c, 2d79507: 1010885373 — everything PASS but B5 vacuous (the 150s failure outage was waited out); 455188487 —
      B4 `1-slow-no` 246s, B10 `1-one-shot` (one-shot on s3 inside B4); 123 — B1 `4-budget` 40.3s, B2 vacuous; 4242 —
      B5 `2-no-recovery` (boot-reconcile refusal), B10 one-shot, B1/B3 vacuous, harness error.
    - 3d/3e, 3d52ede/0d3a55d: 123 — B1/B2 vacuous (a mailbox kill inside the aftermath; the forced dm queued 51-61s in
      the b1 lane), rest PASS; 4242 — B4 `4-lost` (waking-name forwarder) on 3d, then **ALL PASS on 0d3a55d**.
    - fdac015: **4242 ALL PASS**; 123 B2 vacuous (outage reply met the lock after a reset-bursts); 1010885373 B1 `4-budget`
      7.8s (link drop under the wake's ps) + B3 `2-order` (L65 redelivered past newer lines, see below); 455188487 B3
      `2-order` (same), B1 `4-unknown-slow` 15.4s, B4 vacuous (never-join's dm queued on the aftermath's lock).
    - **final**, d262343 (1010885373, 455188487) and 9c5695b (123, 4242), image r3g: **123 ALL PASS**; **1010885373 and
      455188487 ALL PASS** once re-judged with 9c5695b's B1 oracle (the only change between the two heads: they first
      read B1 `4-unknown-slow` at 15.1s/16.0s against the old 15.0s bound — paw's answer was right, at its own 16s read
      cap); 4242 B1 `4-budget` 10.9s (a closed control connection — fixed in d76a139) and
      `delivered-during-proxy-disable` false (the 120s dm met the lock again), every other behaviour PASS.
      Re-run on **d76a139** (image r3h): **123 ALL PASS again** (exit 0); 4242 every behaviour PASS but B1 vacuous
      (`delivered-during-reset-bursts` — no dm forced into the 18s reset burst landed), no violation anywhere.
      **3 seeds all-PASS: 123 (twice), 1010885373, 455188487** — the bar for the weekly schedule; it is NOT enabled here.
      Memory: anon peak 3472-4234 MiB of 6g, no swap, no `memory.max` event, 135-197s CPU-throttled per run.
    STILL OPEN after round 3:
    - B1 `delivered-during-proxy-disable` / B2's outage reply (seed-dependent): after an outage the manager redials at the
      broker guard's backoff (up to 60s) and restarts/ticks queue on beta's lifecycle lock, so a dm in or right after a
      network fault meets "space beta is busy". The plan's clearances (aftermath, bursts, leads) cost schedulability;
      the real fix is paw-side: a dm to a live agent shouldn't need the lifecycle lock or the manager.
    - B3 `2-order`, receiving side (fdac015, two seeds): a seat lost L65's first delivery during B3's 20s timeout toxic and
      cotal redelivered it after ack_wait, past 30-40 newer lines — at-least-once redelivery reorders; not paw's to fix in
      the chat client.
    - 15/300 seeded plans can't schedule B1 at 30 min.
    - On 8fdf8c3 too, unrelated: check:space-routing (`plugin` unclassified), check:chat's draft re-head assertion,
      check:broker-backoff part B.
  - **Round 4 (`fix/chaos-round2`, review of PR #171, 2026-12-05)** — two independent reviews found the paw fixes mostly
    real but the restart P0 with gaps, a forwarder hold that never cleared, and part of round 3's green BOUGHT: plan
    changes moved faults off the one weakness left open (a dm meeting "space beta is busy" behind the lifecycle lock while
    the manager redials after an outage), and four oracle bounds were widened right after a red by more than the miss.
    The "3 seeds all-PASS" was mixed heads, re-judged with an oracle tuned on the same output, on the tuning seeds — not
    the bar. Round 4 fixes paw, puts the faults back, and re-derives the bounds (one commit each, each with a check that
    fails on the code before it):
    - restart (lifecycle.md#smart-restart): the in-agent hand-off child decides against the manager pids its parent
      decided on (an operator restart in the 1-2s gap bounced the fleet, the child bounced it again); only cotal's
      EP_UNANSWERED marker on the `ps` is silence (a manager that answered with an error was bounced after 20s); the
      ps-refused witness reads only this home's manager tree and the space's tmux panes (a dev server left by a stopped
      agent was revived as a seat), and a seat the stop spared is said, not revived over; slow links are slow for their
      own distance (a remote manager was never judged), ensure()'s link check is bounded, the judge rides one control
      handle on a backoff (~300 connections per rejoin window → ~40);
    - the forwarder re-reads the live roster before each decision (a heartbeat refresh emits no `roster` event: a DM to
      a live agent was held up to 30 min in a quiet space), and two of the recipient's own beats settle a skewed hold;
    - **the open weakness, fixed in paw**: a dm to a live agent (or a registered one whose seat runs here, redialling)
      takes no lifecycle lock and no manager (messaging.md#paw-dm, `dmGate`) — ensure() is deferred to a wake; cron fires
      likewise; e2e-dm-wait 8 sends to a live agent in 0.3s behind a held lock and a frozen manager (13s "busy" before);
    - every seat-side nats bundle destroys an abandoned dial (finding 8, pre-existing);
    - cron fires name their occurrence (`due <UTC minute>`), which B10 groups by.
    Plan (chaos/plan.mjs; seeds 1-300 + 123/4242/1010885373/455188487, ci, 30m — the review's own counts reproduced
    first): B10's aftermath takes lane faults again (0 → 1.95 per plan; main 2.25), the lane starts at ~904s (was
    ~1350s); proxy-disable may meet a burst again; B2's outage-reply dm runs on the default 20s and its lead keeps only
    stimulus validity (no other hard outage in it); B3's chat faults slide in a seeded order, as many as fit (one 20s
    timeout at 905s in every seed → 2 per plan: reset-bursts 148, latency 156, timeout 304 of 304; chat1 sits in B7's
    network-quiet window, fault-free as on main); B4's sabotaged trials keep off B9's `paw start` (304/304 overlaps →
    0); B2 runs only with a mailbox kill, a stop AND a nats-down (64 plans had no stop). Every behaviour planned in
    301/304 (B1 289 → 304, B2 298 → 301; the 3 left can't fit a mailbox-stop and fail as not-planned).
    Oracles: B1 4-budget back to 25-40s and 4-unknown-slow = 5s + 8 × the toxic's mean delay + 3σ of its jitter — both
    from scripts/measure-dm-link.ts (a fixed downstream delay of 0/0.5/1/1.5s: a never-seen name answers in 0.25s +
    8.06 link delays; a --wait-for 25 dm ends 0.4/0.8/9.0/2.6s past its budget, inside the 15s at every delay); the
    unknown-name excuse only for an outage no read gets through (nats-down, proxy-disable, timeout toxic) in progress
    when the dm began, a reset-burst gets one period of slack, and a never-seen name that waited on the lifecycle lock is
    `4-unknown-busy` whatever it met; B10 groups recurring fires by their due stamp (no outage or latency windows); B9's
    `paw start` allowance is the longest sabotaged boot, not their sum (and the plan keeps them apart); B2 needs all
    three replies. Kept as the review marked them legit: 9e22114 (B5), f6a0ea3 (B4), ce7fae1 (B6), 2d79507's B3 split,
    1f53da9, 8e44098, f14f6ea, 71b6c15/336bc23, 59c9ef8/f3d3843, df748aa, d262343, the b1f/b2 lanes, f9466c2/672f43a, the
    120s proxy-disable dm. Re-judging round 3's saved runs with these oracles: 123/4242's old-gate lock waits show as
    `4-unknown-busy`, 123's 40.3s as `4-budget`, 455188487 B2 vacuous (its plan had no stop), and every B10 as
    `2-no-due` (made before the stamp).
    **Round 4 run** (head 457ed3f, image r4, seed 20261205 — never used in tuning; its aftermath carries a
    proxy-disable and a reset-burst; live verdicts, exit 0): B1 PASS (every class delivered — proxy-disable inside the
    aftermath — link-cut crossed, 295/335 delivered, 0 redeliveries, no violation), B2 PASS (all three replies), B3 PASS
    (delivered in a chat fault), B5, B6, B7, B9 PASS, B10 PASS (fires grouped by their due stamp); B4 vacuous
    (slowBootDelivered=false), B8 vacuous (alphaDmHitFreeze=false), and a harness error (B6's stub-stop drew s3 while B4's
    slow trial had it stopped). Six dms right after B10's outage still printed "space beta is busy": not the old queue —
    a seat that ran but hadn't rejoined the mesh was waited for the whole budget, and the deferred ensure() then answered
    at the deadline. Fixed after the run, one commit each: such a wait says the seat didn't rejoin (NOT sent); B4's slow
    trial met the manager's own spawn timeout in the aftermath (it booted s3 14s later) — such a spawn is now waited out
    as starting; B8's freeze bit is a verb that needs alpha's manager (a dm to a live alpha agent no longer touches it —
    paw got better, the proxy went stale); the stub-stop never draws an agent B4 holds down. Re-judged with that B8 bit:
    B8 PASS (live verdict: vacuous); B4 and the harness error need a re-run.
    STILL OPEN after round 4:
    - the honest bar (one head, one oracle, live verdicts, ≥3 seeds never used in tuning, repeats of one seed for flake)
      is not met: one live run, on 457ed3f (before the four post-run fixes); no run of the old paw on the new plan
      (the weakness's red is shown by e2e-dm-wait 8 on c73ac34 and by re-judging round 3's runs: 4-unknown-busy);
    - under a ≥1s link a dm that needs ensure() can fail ensure()'s mesh step with `no answer` and say `mesh unreachable`
      for a mesh that is only slow (scripts/measure-dm-link.ts, L=1000ms); `paw chat`'s startup still runs ensure()
      before anything, so a chat started behind a held lock waits on it;
    - codex/hermes/opencode bundles lack the bounded goodbye flush (sandbox.md#mesh-reconnect);
    - hangwatch's `classifyMiss` still reads an unrecognised `ps` failure as a silent miss (it only reports, after
      10 min);
    - B3 `2-order` receiving side (cotal at-least-once redelivery), as in round 3;
    - red here, not round 4's: check:broker-backoff part B (listed red on 8fdf8c3 above) and check:hermes' "no AG-UI
      event plane" (it reads connector-hermes' dist/index.js, which no patch touches).
  - **Round 5 (`fix/chaos-round2`, 2026-12-05)** — `node chaos/run.mjs --profile ci --minutes 30` run FRESH on round 4's
    head feaebaf (image r5, live verdicts, no re-judging) on 123, 4242, 1010885373 and a new random seed 1841650604
    (never used for tuning), two stacks side by side (15.7 GiB / 18 CPUs; anon peak 3558-4080 MiB of 6g, no swap, no
    `memory.max` event, 139-292s CPU-throttled per run). No oracle widened, no fault moved. Fixed, one commit each:
    - harness (2025a3b): B7's pinned-flow rules matched the canary's local PORT and stayed for the whole run; the
      canaries drop those sockets ~30s into the DROP, and the kernel handed the port to a later dial — 123's `paw inbox
      --space beta` at +550s drew c2's old port 41084 (toxiproxy accepted 41070, then nothing until 41088 5s later) and
      read `mesh unreachable` with no fault on the path. The rules now come off once the pinned pid holds no socket on
      that port (`iptables.unpin`); the old flow stays dead as long as the seat keeps it;
    - oracle (215186f): B7's heal read counted `paw inbox --space alpha` reads for beta's reply (a "missing" reply from
      reads that could never hold it) — such a run is now vacuous, still a FAIL;
    - paw (80a4fe8): a hang's END went to the roster's humans at that moment; 1010885373's report reached observer + you,
      the end only you (B8 `2-no-recovery`). The end now also goes to every peer the report reached (`told.mesh.to`,
      cli.md#keeper-hang-watch-2026-12-01); check:hangwatch;
    - paw (50c02e6): 504408a waited out a spawn the manager answered `timeout` as one still starting, but the manager
      gives that reply for a spawn it REFUSED too (manager.log `spawn request … for persona "s3" refused (error):
      timeout`, its connection held by the broker guard after a timeout toxic): 123's B4 slow trial waited 120s for a
      seat that never existed (vacuous). No join and no seat process within `SPAWN_REASK_MS` (20s) → the wake gate asks
      once more (messaging.md#paw-dm); check:dm. 123's next run took that path and delivered.
    **Round 5 runs** (live verdicts; `vac` = vacuous = FAIL):

    | seed | feaebaf (r5), fresh | reruns |
    |---|---|---|
    | 123 | B7 `2-reply-not-in-inbox` (the harness port, above); 9 PASS | 215186f (r5b): B7 PASS, B4 vac (the refused spawn, above), 9 PASS; **50c02e6 (r5d): ALL PASS, exit 0** |
    | 4242 | B3 `2-order` (L96, first receipt a cotal re-delivery after the 965s timeout toxic); 9 PASS | not re-run (no fix applies) |
    | 1010885373 | B1 vac (`delivered-during-reset-bursts`), B2 vac (outage reply), B8 `2-no-recovery`; 7 PASS | 80a4fe8 (r5c): B8 PASS, B2 PASS, B1 vac again; 9 PASS |
    | 1841650604 (new) | B2 vac (outage reply), B3 `2-order` (L114, a cotal re-delivery); 8 PASS | 80a4fe8 (r5c), a repeat: the same two, 8 PASS |

    STILL OPEN after round 5 (left red, nothing moved or widened):
    - B1 `delivered-during-reset-bursts` on 1010885373 (both runs): its only reset-burst window (905-923s) carries B3's
      3.76±0.5s latency toxic (905-945s), right after B10's 75s outage. A roster read is ~8 link delays (measure-dm-link),
      ~30s at 3.76s, so no 20s dm can finish: both forced dms and the B2 outage-reply dm at 910s said `mesh unreachable
      — did not come back within 20s` (one with the guard's "answered none of the last 3 broker requests"). A plan
      collision (round 4 let B3's faults slide into the aftermath, "as many as fit"), not paw; the fix is the plan's
      (keep a chat latency off B1's only reset-burst window, or give B1 a second one) — not done here, it moves faults;
    - B2's outage reply (1841650604 both runs, 1010885373's first): the reply dm is planned 40s before the nats-down at
      950s, i.e. 15s after B10's 75s outage ends. s1 runs but is off the mesh until 945-950s (it redials on the broker
      guard's backoff, capped at 60s with full jitter, after a 75s outage), so the dm honestly says `"s1" runs … but
      didn't rejoin the mesh within 17-19s — NOT sent`, and no reply is sent during the outage. Round 3's 45s clear lead
      + 35s wait were the shield for exactly this; with it gone B2 is vacuous on 2 of 4 seeds. Seat rejoin after a long
      outage is the guard's designed pacing; making a seat rejoin faster is a broker-guard design change, not made here;
    - B3 `2-order` receiving side (4242, 1841650604 both runs): a line typed inside a chat timeout toxic lost its first
      delivery and cotal redelivered it after ack_wait past 30-40 newer lines — as rounds 3/4;
    - the bar: 123 is the only seed all-PASS on the final paw code (50c02e6), on its third run; 1010885373/1841650604's
      reruns were on 80a4fe8 (no dm re-ask; B4 passed there anyway); 4242 ran only on feaebaf. The four-seed table is
      NOT all-PASS, and the weekly schedule stays off;
    - unchanged from round 4: the ≥1s-link ensure() wording, `paw chat`'s startup ensure(), the codex/hermes/opencode
      goodbye flush, hangwatch's `classifyMiss`, check:broker-backoff part B, check:hermes.
  - **Round 6 (`fix/chaos-round3`, 2026-12-07)** — the open list above, one commit each, each with a check that fails on
    2f530d7 (main after round 5). No chaos run was made in this round: nothing here claims the bar.
    - B3 `2-order` receiving side — DECIDED: the oracle demanded what cotal's semantics can't give and paw never promised,
      so the RULE was corrected (not widened). Evidence from the saved round-5 runs: in each failing session exactly one
      line (of 130-144) has no unmarked receipt; it was typed ~1s into a `timeout` toxic, its only receipt is delivery 2
      exactly 60.0s after it was typed — the DM durable's ack_wait (cotal `dmDurableConfig`: explicit ack, no
      `max_ack_pending`, so newer lines flow while it waits) — and every other first hand-off is in typed order. paw's
      ordering promises are chat's sends (chat.md); holding every later line up to ack_wait at the seat to reorder is a
      latency cotal deliberately doesn't pay. Rule 2 now orders the first hand-offs; `2-redelivered` bounds lines with no
      first hand-off at 2% of a session (B1's re-delivery bound; measured 0-0.77% over the 8 saved round-5 runs) and also
      fails systematic loss that arrives in order, which the old rule passed. "In order" bullet above; check:chaos-b3.
    - `paw chat` to a live target skips ensure() (chat.md#a-live-target-needs-no-ensure-2026-12-07): check:chat-tty 25 —
      lock held + manager SIGSTOPped, the line arrives in ~0.36s by name and by registered folder (2f530d7: not in 15s).
    - a slow link is said as one (messaging.md#paw-dm): the broker guard times its dials (`linkSeen`), a mesh step that
      timed out is judged by them (`slowLinkOf`); ensure()'s manager wait with no time left says it never asked.
      check:dm-deadline S1-S5, e2e-slow-link step 3 (1000/1500ms; 2f530d7: "mesh unreachable … (no answer)" and "isn't
      answering (it had 0s)").
    - the bounded goodbye flush in every seat bundle (codex host + personal, hermes launch, opencode plugin, the claude
      connector's structured-host): check:nats-reconnect runs each bundle's own `_closed` (2f530d7: never returned).
    - hangwatch `classifyMiss`: only cotal's EP_UNANSWERED marker is silence; an error reply is `unknown` (no miss, the
      blind record). check:hangwatch (2f530d7: an error-answering manager reported hung at 10m); e2e-hangwatch passes on a
      private broker (it lacked the broker guard every paw process installs, and the old rule read that error as silence).
    - check:broker-backoff part B (the check process lacked the broker guard; part A now runs in its own process) and
      check:hermes (cotal 0.192's connector-hermes HAS an event plane; the check now pins paw's `events: false` choice,
      `spawnsWithoutEvents`) pass. Bounds unchanged.
    STILL OPEN after round 6: the honest bar (one head, live verdicts, ≥3 seeds never used in tuning, repeats) — no run;
    B1 `delivered-during-reset-bursts` on 1010885373 and B2's outage reply (round 5's plan collision and the broker guard's
    seat-rejoin pacing); red on 2f530d7 and untouched here: check:chat's draft re-head assertion, check:space-routing
    (`plugin` unclassified + two remote/unreachable dm cases), check:acp "a local space's seat gets no CA env added".
  - **Round 7 (`fix/chaos-round3`, 2026-12-07)** — FRESH `node chaos/run.mjs --profile ci --minutes 30` runs, live verdicts,
    nothing re-judged, two stacks side by side (OrbStack VM 15.7 GiB / 18 CPUs). Nothing in `chaos/` changed: no oracle, no
    plan, no fault moved. Heads: 8d991be (round 6, image r6); dcfb3f0 (image r6b) = the final head c68f69e by tree (`git
    diff dcfb3f0 c68f69e` is empty: c68f69e reverts 94c421d; 123 and 1605893231 ran with HEAD at dcfb3f0, the rest at
    c68f69e, one image); 94c421d (image r6c, reverted). Fixed, one commit each:
    - paw (e7c5f1b): cotal's ps falls back to a NAME match when a seat has no presence record of its own
      (`presenceIdentityVerified: false`), so a seat booting after a stop read the stopped incarnation's `offline` and the
      wake gate called it "busy, not a zombie; NOT restarting (the message waits in its inbox)", waited 8s and said NOT
      sent (123 on 8d991be, B4's slow trial: B6's `paw start` had launched s3 82s before, it joined 22s later). That
      `offline` now reads `absent` in the gate (`ownPresenceRow`) — a recent transcript = starting, the dm waits for the
      join; the seat's OWN offline is unchanged (busy). check:wake-gate. On the wire: 123 on r6c met the same boot through
      the gate, said "still starting … a message is sent once it joins" and delivered;
    - check (dcfb3f0): round 6 called check:broker-backoff part B green; it was red in 3 of 9 runs on 8d991be. B3 read the
      manager log the instant the control rail answered `ps` after SIGCONT, but the guard held another connection, which
      logs "✓ … reconnected" on its own redial (watched past a failure: 2s after SIGCONT, ps at 0s). It now waits up to
      what the guard allows a held connection (`CAP_MS` + one 20s dial); 3/3 green since, the line 3, 7 and 15s after SIGCONT.
    - tried and REVERTED (94c421d → c68f69e): the forwarder judging a DM to a live seat by the seat's DM durable's ack
      floor. A floor is contiguous, so a DM the seat took reads "untaken" while an earlier one is unacked: 123 on r6c, s2
      took three B1 dms at 1722s, the forwarder forwarded them again when s2 restarted (~2018s) — B1 `2-not-once` ×3,
      B2 `1-twice` ×3, B10 `2-two-in-a-minute`. 4242 on the same head was all-PASS, which does not make up for that.
    **Round 7 runs** (`vac` = vacuous = FAIL):

    | seed | 8d991be (r6) | final head (r6b, = c68f69e) | 94c421d (r6c, reverted) |
    |---|---|---|---|
    | 123 | B2 `1-twice`, B4 vac (slow, gate "busy"); 8 PASS | B4 vac (slow, B6 `start`); 9 PASS | B1/B2/B10 duplicates (the forwarder above); 7 PASS |
    | 4242 | B4 `1-exit0-lost` ×2 + `4-lost`; 9 PASS | B3 `5-reply-unseen`; 9 PASS | ALL PASS |
    | 1010885373 | B1 vac (reset-bursts), B2 vac (outage reply); 8 PASS | B1 vac, B2 vac; 8 PASS | — |
    | 1841650604 | B2 vac (outage reply); 9 PASS | B2 vac (outage reply); 9 PASS | — |
    | 1605893231 (new) | — | B1 vac (reset-bursts), B2 vac (outage reply), B4 vac (slow, B6 `start`); 7 PASS | — |
    | 123, repeat | — | B2 `1-twice` (the stub's resend, below); B4 PASS this time; 9 PASS | — |

    STILL OPEN after round 7 (left red, nothing moved or widened; the bar is not met and the weekly schedule stays off):
    - B4's slow trial meets B6's burst at 1020s in EVERY plan (seeds 1-300 + the five here: the trial within 95s before or 170s after a burst `start`; 995-1016s in the
      runs here): the burst's
      `paw start` boots the agent the trial holds down. When a dm then meets that boot on the lock-free gate, paw says
      `"s3" runs (pid N) but isn't on the mesh — waiting up to 20s for it to rejoin` and NOT sent within its budget, so
      `slowBootDelivered` is unmet (123 r6b, 1605893231); when it meets the wake gate it waits as for a starting seat and
      delivers (123/4242 r6c). Two parts: a plan collision (B9's same collision was planned apart in round 4; B6's bursts
      every 3 min can't be dodged by placement — the burst would have to leave out `start` while a sabotaged trial holds,
      which takes stimulus from B6: needs a decision), and a paw inconsistency — the lock-free gate calls a seat that has
      never joined "redialling" and gives it the budget, the wake gate gives the same seat `STARTING_JOIN_MS`;
    - a dm to a LIVE seat that is stopped seconds later is lost (4242 on 8d991be, B4 `1-exit0-lost` ×2 + `4-lost`: `paw stop
      s3` waited 14s on the lifecycle lock, the dms went to the still-live s3 and exited 0, the stop deprovisioned its
      inbox with them untaken 4-9s later). The forwarder settles such a DM on the recipient's next heartbeat; the right
      evidence is the seat's per-message hand-off, which a consumer's ack floor doesn't give (the reverted attempt above);
    - B2 `1-twice` (123 on 8d991be and the r6b repeat, the same reply both times): s1's outage reply failed its first try with cotal_dm's `timeout publishing … The send
      outcome is unknown … Check before resending`, the stub resent (f14f6ea: it retries like an agent), and both were
      stored. Not paw: two sends, two ids. Making the stub not resend would make B2's outage reply unreachable — every
      outage-crossing reply in these runs first failed with exactly that error. A resend that reused the message id would
      be deduped by JetStream; that is cotal_dm's to offer;
    - B3 `5-reply-unseen` (4242 r6b): s1's reply `re:L69` was sent at 985s as B3's timeout toxic ended and cotal_dm said
      `timeout publishing … outcome unknown` (`stub.send ok: false`). Rule 5 demands every reply the stub sent, not only the
      ones whose send succeeded (B2 rule 1 counts only `s.ok`). An oracle question, not changed here;
    - B1 `delivered-during-reset-bursts` (1010885373, 1605893231): the only reset-burst window (905-923s) sits under B3's
      latency toxic (905-945s) — round 5's plan collision; the dms say the link is slow (round 6's wording);
    - B2's outage reply (1010885373, 1841650604, 1605893231): s1 off the mesh after B10's outage (the broker guard's
      seat-rejoin pacing) or the slow link above — round 5's item;
    - unchanged from round 6: check:chat's draft re-head assertion, check:space-routing, check:acp's CA env case.
- **CI:** `.github/workflows/chaos.yml` — `workflow_dispatch` (inputs `seed`, `minutes`); never on push/PR.
  Actions pinned by commit SHA, checkout without persisted credentials, the chaos job `contents: read` only; a
  separate `report` job (`issues: write`, runs no repo code) opens or comments on ONE issue labelled `chaos` when a
  SCHEDULED run fails, is cancelled or times out (job 150 min; the run step 120, so teardown/upload still run).
  Artifacts (`chaos/out/`) kept 30 days.
