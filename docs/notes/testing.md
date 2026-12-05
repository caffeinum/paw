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
- **A refusal says why** (`vocab.mjs`): a non-zero exit must use a refusal word (`not sent`, `nothing was sent`,
  `not confirmed`, `unreachable`, `offline`, `isn't answering`, `no agent`, `unknown`, `never reached the mesh`,
  `did not come up`, `process is gone`, `first-run`, `blocker`, `log in`) AND name the agent or the
  mesh/space/manager. That is the CLI's contract; rewording within it stays green. A crash trace or a bare
  `exit 1` does not pass.
- **What may end a live agent** (B6, process table): `restart --full`, `restart <agent>`, `stop`, `sleep`, an
  injected kill. `paw start` and a wake (a dm to an agent with no process, the observer's DM to a sleeper, a keeper
  tick) only START one — the copy a wake started may fail on its own. A smart `paw restart` keeps every agent
  unless it PRINTS `restarting the manager — <why>`; it is held to what it printed. (In this stack the bursts'
  concurrent smart restarts always find the manager not answering and say so — no run here exercises the
  keep-manager path; a test of it would need a burst-free window.)

Run locally (OrbStack/docker; `--profile local` keeps the stack under ~2.2 GB; `--profile ci` is the weekly fleet,
~4.4 GB of limits):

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
    (`pawHostMemPeakMiB` 2971-3072, page cache included; 3196-5340 cgroup `memory.max` reclaim events, no OOM kill) —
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
    - B1 `4-unknown-slow` (every seed, PAW DESIGN): a dm to a never-seen name queues on the lifecycle lock and the
      mesh wait (`ensure()` with needManager) before it resolves the name, 17-25s. The fix is a gate that skips
      ensure() for a bare name registered nowhere here (the roster decides) — not done, it changes `paw dm`'s gate.
    - B1 `4-budget` residue (4242 round 2: 45s and 5s): the wake path (`ensureAgentSpawned`, the manager control
      calls) is still outside dm's deadline — the open item above, B4's.
    - B2 vacuous, QUARANTINED: liveness `repliesSentInBrokerOutageAndRead` is 0 on every seed. The stub's reply 4s
      into the outage is refused by cotal 0.192's `cotal_dm` ("timeout publishing to …", ok:false, 10s) and the
      stub never retries, so no reply is ever sent across the outage. Needs the stub to retry as an agent would
      (and the rule to count the first attempt's time), or cotal's tool to wait out a broker restart.
    - B3 `2-order` (123, 4242 round 3, sending side): a line chat had just marked `✕ not sent … (paw)` (0.5s after
      a /retry, no retry of its own) arrived 14s later, after newer lines — chat's outbox resent a line it said
      was not sent, out of order. Not traced further.
    - B4 `1-exit0-lost` / `4-lost`, B1 `1-lost` (1010885373): a dm to a seat SIGKILLed 2s earlier exits 0 —
      its presence still read live — and the message sits on the dead seat's subject; the stale-id forwarder
      skips DMs whose recipient "was alive when it was sent". Not fixed.
    - B8 `1-inbox-reports` 0 (1010885373 round 1 only): the report went out while "you"'s presence was still
      re-establishing after the B10 outage; the keeper tells only humans on the roster.
    - 1010885373 round 3: B6 `4-stopped-stub-replaced`, B10 `2-not-resumed`, B5 `1-no-answer` (one RECALL) —
      untriaged. 4242 round 2: one r1 restart took 203s (all 14 live at 52s, the CLI exited only when the B10
      outage cut its connection) — untriaged, not seen again in round 3.
    - Harness: s123 round 3 failed as a harness error on a planned mailbox SIGKILL that found no mailbox (a
      restart had it down); the same `endedBy` treatment for a kill is not built.
- **CI:** `.github/workflows/chaos.yml` — `workflow_dispatch` (inputs `seed`, `minutes`); never on push/PR.
  Actions pinned by commit SHA, checkout without persisted credentials, the chaos job `contents: read` only; a
  separate `report` job (`issues: write`, runs no repo code) opens or comments on ONE issue labelled `chaos` when a
  SCHEDULED run fails, is cancelled or times out (job 150 min; the run step 120, so teardown/upload still run).
  Artifacts (`chaos/out/`) kept 30 days.
