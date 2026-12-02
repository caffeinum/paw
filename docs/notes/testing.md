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
  but keeps the shared one, `only --all` restarts nobody and names bob, and a respawned bob gets it.
  ~2min. See [cli.md#paw-mcp](cli.md#paw-mcp).
  `scripts/check-kv-consumer-perms.ts` (`pnpm check:kv-consumer-perms`) — a private JWT + TLS broker: each
  KV-watching cotal role (agent, observer, admin, supervisor) rebuilds its watch with no Publish Violation
  and no leftover consumer under the patched core, the unpatched grant reproduces both, and the patched cred
  still cannot touch CHAT/DM/manager-KV consumers or purge a stream. ~5s. See
  [cotal-dependency.md#kv-watch-consumer-delete-patch](cotal-dependency.md#kv-watch-consumer-delete-patch).
  `scripts/e2e-echo-renewal.ts` (`COTAL_BIN=… node scripts/e2e-echo-renewal.ts`, `E2E_TTL` default 20) — a
  private JWT + TLS broker: a static paw-signed connection is cut at its cred's `exp`, while chat's `chat-echo`
  (`startEcho`, a `CotalEndpoint` with a creds SOURCE) still delivers after 2×TTL — cotal renews it, paw has no
  timer. ~60s. Verified against a cotal-ai@0.100.2 broker (team2027's).
  `scripts/check-office.ts` (`pnpm check:office`) — the agent-office bridge: mapping, link file, engine against a
  fake office; a real-office section when `PAW_OFFICE_TEST_URL` + `PAW_OFFICE_TEST_ADMIN_KEY` are set.
  `scripts/e2e-office.ts` (same env) — isolated stack + stub agents through the mailbox's bridge into a real
  local agent-office; see [office.md#tests](office.md#tests).

## chaos suite (chaos/)

A weekly, seeded chaos run of paw **as shipped** (no change to `src/` or `bin/`) in docker: one `paw-host`
container (CLI, manager, mailbox, keeper loop, stub agents, workload driver, process sampler), a pinned
`nats:2.14.7` broker (JetStream on a volume) behind a pinned `toxiproxy`, and an **independent observer**
(`@cotal-ai/core@0.110.0` from npm, dialing nats directly so toxiproxy faults never blind it). Ten behaviours
(B1 dm once-or-honest-no … B10 cron once + the tick ends), each a user-visible guarantee with a liveness
pair; `vacuous` (the pair not met) is a FAIL, `not run` (filtered, or the window too short) is never a pass.

- **The agent is a fake `claude`** (`chaos/stub/claude.mjs`, first on PATH as `/usr/local/chaos/bin/claude`):
  the manager resolves `claude` on PATH, so paw's connector, cotal's launch spec, the pty confirm gate and the
  real cotal MCP server all run unmodified around it. Its startup strings are extracted from the pinned
  connector dist at image build (the build fails if they can't be). An unknown flag exits 97 + a
  `stub.contract` event: reported as **stub out of date**, not a paw regression. Revisit on every cotal bump.
- **Oracles read only the event log** (`chaos/out/events/*.jsonl`): CLI argv/exit/stdout/stderr (incl.
  `--json`), observer messages + roster, stub receipts (`stub.recv`, written per delivery, never deduped), the
  process table (`ps` + `/proc/<pid>/environ` every 2s), and the pty screen of `paw chat` (user glyphs only:
  `✕ not sent`, `◌ sending`, reply text). Never paw's state files or logs. The one sanctioned coupling is the
  loose argv regex in `chaos/workload/proc.mjs` (`role()`), which names manager/mailbox/stub/CLI processes.
- **A distinct message** = a receipt without cotal's redelivery (`(redelivered, delivery N…)`) or repeat
  (`…may be a repeat.)`) marker: hook-delivered items carry no `message_id`, so that marker is the black-box
  line between "the same message again" (counted, failed only above 2% or >2×) and "a second message" (hard
  fail: paw's one-msg-id dedup broke).

Run locally (OrbStack/docker; `--profile local` keeps the stack under ~2.2 GB):

```sh
pnpm chaos -- --seed 123 --profile local                        # the whole suite (30m window, ~45 min wall)
pnpm chaos -- --seed 42 --minutes 7 --only B4 --profile local   # one behaviour (~15 min wall)
node chaos/run.mjs --check-only                                 # re-judge chaos/out without re-running
```

Every run prints its seed first and writes `chaos/out/` (gitignored): `plan.json` + `seed`, `events/`,
`verdicts.json`, `report.md`, `logs/<service>.log`, `paw-logs.tgz` (humans only). The stack is always torn down
(`docker compose -p chaos-<seed>-<pid>-a down -v --remove-orphans`) unless `--keep`.

- **Replay a seed:** `node chaos/run.mjs --seed <N> --duration <D> [--only …] --profile <p>` regenerates a
  byte-identical plan (`plan.mjs`, xoshiro128**: every step, fault window, stub knob and nonce is drawn up
  front; nothing random at runtime). `node chaos/run.mjs --plan out/plan.json` re-executes a saved plan exactly.
  Wall-clock interleavings still vary: `--rerun-on-fail` re-executes the same plan once and labels each failed
  behaviour `reproduced` or `not reproduced (flaky)`.
- **Durations:** the default window is **30m**, not the 20m first drafted: with B7's network-quiet window
  (to 570s), the B10 broker outage (820-895s), both B5 restarts and B4's protected wake rounds exclusive, 20m (and
  25m) left the B1 fault lane no room for every fault class (B1 then reads vacuous). B8 (hang watch: 10 calm misses over ≥10 min) and B10 (keeper
  pause + one-shot retry) need a chaos window ≥18m; shorter runs report them `not run`. B7's 6-minute recovery bound keeps restarts (B5) and
  the chats' faults (B3) out of a short run that includes B7 — use `--only` for short runs of those.
- **toxiproxy and SIGSTOP never overlap.** toxiproxy 2.12 adds/removes a toxic (or disables the proxy) only
  after interrupting every link of the proxy, and the link of a SIGSTOPped client never drains, so one stopped
  mailbox wedged the API for the rest of a run (a timeout toxic stuck in place, every later fault a 503). The
  plan keeps every toxiproxy fault out of SIGSTOP windows (`toxi`/`sigstop` Timeline tags, +20s drain), alpha (the
  space B8 freezes) dials nats directly, and B5's "mesh-mute" seats lose their MCP child to SIGKILL instead of
  SIGSTOP (the claude process keeps running, off the mesh — the #71/#104 shape). A fault the harness can't
  apply is a `fault.error` and fails the run as a harness error, never a paw verdict.
- **Add a behaviour:** add its id to `BEHAVIOURS` in `chaos/plan.mjs`, schedule its stimulus/faults in
  `makePlan` (respect the `Timeline` exclusion tags: `net`, `restart`, `chat`), give the stub a knob only if the
  stimulus needs one (keyed by `space/name` in `plan.stubs`), and write `chaos/oracles/bN.mjs`: a pure function
  of the indexed event stream returning `verdict(id, key, {violations, liveness, livenessOk})`. Register it in
  `chaos/check.mjs`. Assert only user vocabulary; prove it goes red by breaking the stub or observer, never src.
- **CI:** `.github/workflows/chaos.yml` — Sunday 04:00 UTC + `workflow_dispatch` (inputs `seed`, `minutes`);
  never on push/PR. Artifacts (`chaos/out/`) kept 30 days. A failed SCHEDULED run opens or comments on ONE open
  issue labelled `chaos` (the operator closes it).
