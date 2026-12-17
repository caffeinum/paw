# cotal dependency

Moved verbatim from CLAUDE.md (2026-10-02 split). Index: [CLAUDE.md](../../CLAUDE.md)

## cotal 0.192.0

**Bumped 0.110.0 → 0.192.0 on 2026-12-03** (bead beads-mz792; operator's pick). All ten `@cotal-ai/*` deps exact
at 0.192.0, plus two new transitive packages (`@cotal-ai/owner-session`, `@cotal-ai/seat`). Published 2026-12-01:
pnpm 11's own release-age default let it through, so pnpm-workspace.yaml still carries no `minimumReleaseAgeExclude`
(the operator had approved one for exactly these packages). `@nats-io/transport-node` + `@nats-io/jetstream` are
now pinned EXACT at 3.4.0 — every 0.192 package pins 3.4.0, and a dedupe to 3.5.0 would silently un-key the patch.

**Patches.**
- `@cotal-ai/core` — DROPPED whole. The meta-validator Ajv (schema-profile.js `sharedMeta`) and the presence-watch
  consumer delete on rebind (endpoint-connection.js `retireKvWatch`, #3914) are upstream. The CONSUMER.DELETE grants
  on KV/CHKV/MEMKV/PKV stay refused upstream (provision-permissions.js, #691), but 0.192 intercepts nats.js's
  predecessor delete for a connection's OWN watch consumers when its claims lack the grant
  (`trackRequestDenials`/`ungrantedOwnWatchDelete`, #4123): no request, no broker Publish Violation; the consumer
  lingers to the 5-minute inactive threshold. `check:kv-consumer-perms` is RETIRED with the patch: it asserted the
  dropped grants and drove raw nats.js `reset()`, which goes around the interception. No paw check exercises the
  interception; the gate's live run is where a `Publish Violation` for `CONSUMER.DELETE.KV_…` would show.
- `@cotal-ai/connector-claude-code@0.192.0` — RE-PORTED. 0.192's `dist/mcp.cjs` is minified to one line, so both
  hunks are whole-line replacements (≈590KB patch; regenerate with `pnpm patch`, the replacements are
  exact-match-once). (a) the bundled transport's goodbye flush bounded to 1s; (b) PAW_BACKGROUND_PROBE: Stop,
  StopFailure AND the new interrupt-watch idle path (`endInterruptedTurn`) report `working` + `background: …`
  through `idleOrBackground`; UserPromptSubmit, a prompt-less PreToolUse turn start and SessionEnd clear it.
  (c) message times (2026-12-17; upstream 0.209 still has none): `fmtDeliveryItem` adds `sent="YYYY-MM-DD HH:MM:SS TZ"`
  (the seat's local time, from the message's `ts`) to the `[sender_id=… message_id=…]` block every `cotal_inbox`
  delivery carries, and `channelMeta` adds `sent` to the wake nudge's meta — an agent can tell seconds-old mail from
  hours-old. Omitted when `ts` is not a number.
  `structured-host.cjs` bundles the same transport; paw runs no structured seats, so it is left unpatched.
  Since the plugin channel (below) claude runs the cotal-mesh plugin from its cache, so paw lays its patched runtime
  INTO that cache before every launch (`preparePluginCache`, src/cotal-plugin.ts): the hunks reach every seat, the
  sandbox's VM cache included. Upstreaming them is still the way to drop the patch.
- `@nats-io/transport-node@3.4.0` — unchanged (3.5.0 skips the flush on stale/internal closes but still awaits an
  explicit `close()` unbounded).

**API delta paw had to follow.** `loadCotalConfig(root, trusted)` — paw passes `isTrustedProject` from
`@cotal-ai/workspace`, the manager's own predicate, so the share selection reads what the spawn reads.
`createManagerInstanceIdentity(root, space, mint)` takes a thunk. `LaunchSpec.control` is a `ControlEndpoint`
`{path, token, version}`. `probeConnect` adds `tls-unsupported` (a remote space refuses it by name).
`PresenceStatus` gains `asleep` (+ `sleep: {at}`): who/chat badges and `presenceWord` say it. The seat process is
`node … dist/seat.cjs` (it loads mcp.cjs in-process): fleet.ts matches both. The control exchange refuses
`COTAL_CONTROL_TOKEN` — fixtures use `COTAL_CONTROL_KEY` + `COTAL_CONTROL_VERSION=1` and talk through
`controlCall`; the socket must sit in an existing 0700 dir owned by the user, so a sandboxed seat's socket moved
from `/tmp/cotal-control.sock` to `/tmp/cotal-control/ctl.sock`, made by the VM command (`SANDBOX_SEAT_SH`) before it
execs claude.

**Not fixed by the bump (handed on).**
- 0.111+ refuses issued-authority stores created without `allow_msg_ttl` (IssuedStoreBeforeRetentionError) — every
  space a 0.100/0.110 manager ran (`paw`, `team2027`). The remedy (`cotal up --recreate-issued-stores <backup>` with
  every manager in the space stopped) can't run on the team2027 broker (cotal-ai 0.100.2) and invalidates every
  live generation. paw now reads both streams' `allow_msg_ttl` read-only (src/issued-stores.ts, a 60s
  stream-INFO-only cred signed per read on an authed space) and refuses BEFORE it stops a working manager:
  `restartManager`, a runtime switch and a fresh start in `ensureManagerUp` all throw `issuedStoreRefusal`; `paw
  doctor` has an `issued-stores` row (✕ when either predates retention or can't be read). Read 2026-12-03: `paw`
  (local) and `team2027` (fly) — all four streams before-retention.

  **MERGE GATE: don't merge or release the 0.192 bump while `paw doctor` shows `issued-stores` ✕ for any space the
  fleet runs.** Released onto those stores it does this to each such space:
  1. `paw restart` refuses before it stops anything, so the OLD manager and mailbox keep serving the old code.
  2. The step 0 persona pass needs those old daemons gone, so it never runs: every persona stays on `cwd:`.
  3. The new release's readCwd refuses each `cwd:` persona (LegacyCwdError), so every new-CLI / keeper / web path
     that reads one skips or refuses that agent: the agents become unaddressable from the new paw.
  4. A crashed or rebooted manager doesn't come back: the fresh start refuses too (after it migrates the personas,
     so (2)-(3) end there, but the space has no manager until the stores are recreated).

  Order: release step 0 (`cwd:` → `pawCwd:`, commits 58a5a2f through f68bcc6, on cotal 0.110) on its own first
  and `paw restart --full` each space, so the personas move under a manager that still starts. Then recreate the
  issued stores (needs the broker on cotal ≥0.111: the team2027 broker is cotal-ai 0.100.2, cotal-host/Dockerfile),
  and only then release the bump. The persona pass doesn't wait on the gate: a fresh start migrates before it
  checks the stores, and a restart with no manager running does the same.
- `agent: acp`: fixed — cotal-connector-acp 0.2.0 (59fa156) speaks 0.192's control exchange; `acpRefusal` is gone,
  `ACP_HOST_REV`/`ACP_PLUGIN_INTEGRITY` bumped, `scripts/e2e-acp.ts` ([agents.md#acp](agents.md#acp)).
- The team2027 broker stays on cotal-ai 0.100.2 (cotal-host/Dockerfile): 0.192 clients against 0.100.2 delivery
  daemons are untested; prove it in the gate.

### Spawns on an authed space: the control instrument is an issuance (2026-12-03 rollback)

Released and rolled back the same night: after `paw restart --full --space team2027` (broker on cotal 0.192, issued
stores recreated) the manager came up and every `paw start` failed with `spawn: the spawner holds no issued evidence
(SPEC 13.15), so it hands on no grant: its credential carries no issued generation (an unissued mint or a legacy rail).
This spawn asks for allowSubscribe >, allowPublish >, events …`. Since 0.111 a static manager bounds a spawn by the
SPAWNER's issued evidence (manager `seat-launch.js` `staticSpawnBound`): the caller comes off the request subject, and a
caller with no generation (the legacy `ep` rail) hands on NO grant — every paw persona asks for `allowSubscribe [">"]` +
`allowPublish [">"]`, and the claude connector arms the event plane by default, so every spawn was refused. paw's rail
(`callerFor`, src/control.ts) minted its `control-caller-privileged`/`-admin` instrument with a plain `mintCreds`: no
issuance. cotal's own CLI mints the same instrument through `mintControlInstrument` (@cotal-ai/workspace): an `issuer`
connection stages its ceiling in `KV_cotal_issued_<s>` and writes the accepted row BEFORE the material exists, the
caller carries the generation, and every request rides `ep.v1`; evidence with no source and no presence key of its own
classifies as `instrument`, which the bound exempts. paw now calls `mintControlInstrument` for both tiers on every
authed space (one extra `issuer` dial per rail; the instrument's 5-minute life is unchanged; a failed issuance throws
`paw: couldn't issue the <tier> control credential …`). Every path through `ManagerControl` gets it: `paw start`/`open`/
`restart`, the `dm`/`chat` wake, the mailbox's sleep host, revive, hangwatch, `paw web`. An open mesh is unchanged (no
static bound). The gate missed it because it ran on an OPEN broker; `scripts/e2e-authed-spawn.ts` runs every spawn path on
a sealed 0.192 broker (`cotal up --no-manager`, JWT + TLS) with no model or login (`claude` on the manager's PATH is
`scripts/fixtures/claude-seat-stub.mjs`, which runs cotal's real seat from the pinned plugin cache), plus a control: the
pre-fix unissued mint asking that manager for the same spawn is refused by name. 17/17 with the fix, 12 failures without.

The other credentials paw presents on an authed space, audited the same way: only manager SPAWN reads issued evidence
(so do `define-persona`, workflow runs and registry listings, which paw never sends). The `operator`/`admin`/`agent` mints
(dm, msg, inbox, history, who, chat's provisioned inbox, the mailbox's "you" beacon, sleep stand-ins), paw's scoped JWTs
(sleep watch/forward, chat taps, inbox lag, probes) and `ps`/`inspect`/`despawn`/`input` ride unissued exactly as
cotal's own `send`/`console` do; each was run against the sealed broker. Two other authed-space defects turned up:
- `paw web`'s company channel card seeded the channel registry with a `control-caller-privileged` cred, which holds no
  `$JS.API` row (`Permissions Violation for Publish to "$JS.API.INFO"`); it now mints `channel-writer`
  (`channelWriterCreds`, src/addressing.ts), as `cotal channel` and `cotal team` do.
- **`paw attach` on a remote space failed on 0.192** — `✗ broker at tls://… requires auth, but no credentials were
  supplied`. 0.192's attach (@cotal-ai/workspace `attach/attach-seat.js` `establishAttachSession`, pinned `--on`) and its
  seat locate (`control/seat.js` `locateSeat`, unpinned: `paw cotal attach`, or a seat another host runs) read the roster
  through the CLI's `rosterOf({space: <resolved>, server})`, which re-resolves the space BY NAME; a paw remote space isn't
  in cotal's registry (a signer-only root can't be registered), so `--space` + `--server` takes cotal's raw OPEN arm and
  the sealed broker refuses the bare connect. 0.110's attach had no such read. FIXED by a two-line hunk in paw's existing
  `@cotal-ai/workspace` patch: both reads pass the operator's own `--space`/`--server` (the flags the target itself was
  resolved from; a local space passes `--space`, so nothing changes there), which from the record root resolve the
  signer exactly as the control target did. Propose upstream (reuse the resolved target for the read). The third
  name-keyed roster read, `askManagerEp` (control/manager.js), runs only with no expected seat; both attach paths set
  one first. `scripts/e2e-authed-spawn.ts` step 3: `paw attach` and `paw cotal attach` each reach the seat stub's screen
  under a pty and detach with Ctrl-] (exit 0), the agent still live; both fail with the refusal above without the hunk.

### The plugin channel (2026-12-03)

**Personal plans (2026-12-04).** `allowedChannelPlugins` is an ORGANIZATION policy: a Pro/Max account (claude's
`oauthAccount.organizationType` `claude_max`/`claude_pro`) has none, and claude's own channel allowlist has no cotal-mesh —
`--channels plugin:cotal@cotal-mesh` shows "not on the approved channels allowlist" and drops it (seen on the mac's Max login).
`channelAdmission` (src/cotal-plugin.ts) picks `allowlist` (org policy admits the plugin → `--channels`) or `development`
(personal plan, policy not OFF → `--dangerously-load-development-channels plugin:cotal@cotal-mesh`); the connector's
`confirm` is then claude's "WARNING: Loading development channels" prompt, whose default choice the startup watch
answers with Enter. A Team org without the policy, or no account and no policy, still refuses. The `ps` mesh marker
knows the dev form. Proven 2026-12-04 on the Max login: isolated space, real seat, "Channel notifications registered"
in claude's MCP log, a DM answered. `check:launch` covers the matrix.

Every claude seat joins on the cotal plugin: `--channels plugin:cotal@cotal-mesh` (src/plugin-launch.ts), the only
launch path. cotal ≥0.145 binds the old `--dangerously-load-development-channels server:cotal` only to a server a
user-scope `cotal` MCP entry declares (global state paw never writes), and the organization admits the plugin
through `allowedChannelPlugins` with no dev prompt. What the connector does to cotal's launch:
- calls `claudeConnector.buildLaunch` WITHOUT `cwd` (its declared-server assert, and its workspace-trust replies,
  go with it — paw pre-trusts the folder itself, in the connector right before the launch);
- replaces the dev pair with `--channels plugin:cotal@cotal-mesh`, drops `--plugin-dir <node_modules connector>` (its
  hooks would run twice) and cotal's own `cotal` entry from `--mcp-config` (the plugin's `plugin:cotal:cotal` is the
  seat; it inherits claude's env — launch material, control socket, COTAL_* — exactly as cotal's entry did);
- drops `--strict-mcp-config`: claude connects NO plugin server under it. In its place the composed `--settings`
  carries `deniedMcpServers` naming every user-scope, folder-local (`~/.claude.json` projects[folder]) and project
  (each `.mcp.json` from the folder up, approved or not) server the launch's own `--mcp-config` doesn't declare
  (claude honours it from `--settings`, a project `.mcp.json` server included: verified 2026-12-03 with
  `claude -p --output-format stream-json`'s init event). A sandboxed seat denies none: its user scope is its VM's;
- merges every `--settings` (cotal's, a persona's claudeArgs file — the GitHub App identity — and paw's) into ONE
  inline value (claude keeps the last one, src/launch-settings.ts): `enabledPlugins["cotal@cotal-mesh"] = true` per
  launch (never user/local scope: it would add cotal's 11 hooks to every claude session), every other user-enabled
  plugin that ships MCP servers `false` — enabled at user, or the folder's project/local scope (artil, slack today;
  their skills go with them), `disableClaudeAiConnectors`;
- `confirm` = claude's channel notice `messages from plugin:cotal@cotal-mesh inject directly in this session` (cotal
  needs a `confirm` for its ready texts and blockers), `launchHint` dropped. The notice is NOT the proof: claude 2.1.336
  folds it under "1 more notice hidden (ctrl+o to expand)" (every seat then stored a false "never showed the channel
  registered" startupNotice), and prints it from the `--channels` flag even when it skips the server. The verdict is
  claude's own log line (src/channel-registration.ts): `Channel notifications registered` / `Channel notifications
  skipped: <why>` in its MCP log for `plugin:cotal:cotal` (`<cache>/<cwd segment>/mcp-logs-plugin-cotal-cotal/*.jsonl`;
  cache = `~/Library/Caches/claude-cli-nodejs` on macOS, `$XDG_CACHE_HOME|~/.cache/claude-cli-nodejs` on linux, a
  sandboxed seat's under its VM home). buildLaunch records where the launch logs and when; paw's manager patch
  (seat-start.js `pawChannelOutcome`) asks the connector's `channelRegistration({name, cwd})` once the startup watch
  ends `ready`/`confirmed`, and that answer decides `confirmed` vs `ready` (→ once tasks refused / the idle-wake
  startupNotice), the skip reason logged as `! <name>: claude skipped the plugin:cotal@cotal-mesh channel: <why>`
  (15s bound; no line = says so). `scripts/e2e-plugin-channel.ts` (real claude, throwaway CLAUDE_CONFIG_DIR, own
  broker): a registered seat whose screen hides the notice stores none, nor on `--resume`; an unregistered one does;
- refuses hub mode and `headless:` (the hub can't serve a seat whose command comes from the plugin's .mcp.json;
  `paw hub on` and `ensureHub` refuse too; the hub code is dormant). `scripts/e2e-hub.ts` and `scripts/e2e-headless.ts`
  are retired with them: `scripts/e2e-plugin-refusals.ts` (own broker) proves `paw hub on`, `PAW_COTAL_HUB=1` ensure()
  and a `headless: true` spawn each fail loudly and launch no claude;
- keeps cotal's workspace-trust replies OFF. With any `confirmBefore`, cotal 0.192's StartupConfirmSequence matches the
  final `confirm` as one WHOLE screen line (without it, a substring of the whole screen); claude prints the notice inside
  one ~129-char line (`Channels (experimental) messages from … · restart without --channels to stop`) that wraps in
  the seat's 120-col pane, so the watch would end `ready`, never `confirmed` (once tasks refused, idle-wake warning).
  paw's pre-trust (+ startupWatch's re-write) is the only answer; a folder whose entry a concurrent claude rewrite
  erased meets the dialog and ends at cotal's startup bound, named by startupWatch's cause.
The pin (src/cotal-plugin.ts, checked on EVERY launch and by doctor `cotal.plugin`): `PLUGIN_PINS` maps the
connector version to the Cotal.git commit its tag names (0.192.0 → 1fa7d3f8b9c3…); `~/.claude/settings.json`
`extraKnownMarketplaces["cotal-mesh"].source.ref` must be that SHA (claude then never moves the clone), so must claude's
own record (`plugins/known_marketplaces.json`: claude 2.1.336 lists no marketplace whose record differs from its
declaration — `marketplace update` then answers "not found", `add` refuses a source the declaration doesn't name), the clone's
HEAD must be it, its `claude-plugin/cotal` plugin.json version must equal the connector's, a cached copy of that
version must hold either the clone's or paw's patched runtime (anything else is refused; the launch writes paw's
— `preparePluginCache`: copies the plugin from the clone when claude has no cache yet, replaces each runtime file
still the clone's — or another paw release's patched one (it carries paw's `/* paw patch:` marker; the cache is shared and
keeps the last launch's bytes, so every release whose patches/ hunks changed finds the previous one there, which read as
foreign refused every launch and the release pre-flight, `check:plugin-cache`) — with node_modules' patched one, and throws unless all are paw's); no user-scope enable, no user `cotal`
MCP entry; an install record (`installed_plugins.json`) is optional, but one must name this version's cache dir.
`paw plugin pin` (src/commands/plugin.ts) is THE fix for every pin problem, the operator's one user-scope step: it writes the
pinned declaration (`$CLAUDE_CONFIG_DIR` honoured, paw's settings lock, other keys kept), then `claude plugin marketplace add
<url>#<sha> --scope user` (an unpinned/absent record: re-records + re-clones at the commit) or `update` (a pinned record whose
clone moved), with `CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS=300000` unless set (claude's 120s bound timed out on Cotal.git); verifies
record + HEAD, prints each change, exits 1 while any other plugin problem remains. Never enables the plugin, never touches the
cache. Idempotent (a pinned machine runs no claude). Proven 2026-12-04 on throwaway CLAUDE_CONFIG_DIRs (unpinned → pinned,
moved clone, fresh dir, rerun). Doctor `cotal.plugin` names it as its command.
Doctor also checks the org's cached `remote-settings.json` allows the plugin by an explicit `allowedChannelPlugins`
entry (no list = claude's default allowlist, which has no cotal-mesh → refused) and flags stray cache copies.
`paw claude --fg` passes the folder as `cwd` and seals again after its passthrough (`sealClaudeLaunch`): the same
channel refusals as persona claudeArgs, a passthrough `--settings` folded into paw's one.
Sandboxed seats: the clone is mounted ro at `/paw/cotal-mesh`, the VM's claude dir gets the same pinned
marketplace (`settings.json` + `plugins/known_marketplaces.json`), no `--mcp-config` reaches the VM, and
`sandboxOwnMcp: false` (strict) is refused. The mesh-seat marker in `ps` (named.ts) is `--channels
plugin:cotal@cotal-mesh`, or `--dangerously-load-development-channels server:cotal` for a seat an older release
started and a release+restart left running (adopt/relocate/sessions must never call it a hand-run claude).
Pre-flight: `paw release` (activating), `paw restart`, a runtime switch and a fresh manager start refuse while
`pluginLaunchProblems` (the pin + the org's channel policy) reports anything — the old release keeps serving — when
any live persona they cover (the space's; every space's for a release) is a claude seat (`claudeSeatPersonas`: no
`agent:` or a claude harness). A host or space of kit/hermes/acp/codex seats only gets a warning, and doctor's
`cotal.plugin` row is a warn there; each claude spawn still refuses on its own (connector `assertCotalPlugin`).
Personas (src/persona-channels.ts): a `claudeArgs` dev-channel flag naming only `server:cotal` is dropped by paw
itself (bin/paw.ts, cotald supervise, the restart's persona pass; idempotent, under the persona lock). Any other
channel (team2027's 2027-intern: `server:artil-messages`) or `--strict-mcp-config` is left as is and named every
run, by doctor `personas.channels` (✕) and at that agent's spawn: no supported path carries a second dev channel,
artil's wake is the mailbox relay (`artil link` + `artil listen on --client hermes` in the folder) — the operator's
call, before the restart. Tool names: a plugin seat's are `mcp__plugin_cotal_cotal__*`; transcript.ts `meshTool`
reads both that and pre-plugin `mcp__cotal__*`. Flag-scope enablement with no install record: proven 2026-12-03 (claude
2.1.336, `claude -p` init event): `--channels plugin:cotal@cotal-mesh` + `--settings {"enabledPlugins":{"cotal@cotal-mesh":true}}`
connects `plugin:cotal:cotal`; claude then writes a USER-scope install record itself (installPath = the version's cache dir)
that enables nothing (a plain session loads no cotal) and keeps paw's patched cache. Unproven until the gate: the VM's
claude accepting the mounted marketplace. Chaos (`chaos/`): `chaos/stub/seed-plugin.mjs` pins the marketplace in the image
from the connector's own plugin; the stub claude parses `--channels`/`--settings`, runs the seat and hooks from the cache.

### Broker cred renewal

2026-12-03, beads-mz792 step 3.

The team2027 broker (cotal-host on Fly, `up --no-manager`; `cotal-ai@0.100.2` until #164 moved it to 0.192.0, deployed
2026-12-03 ~22:40Z) renews its OWN daemon creds; no manager anywhere owns them. Checked against the 0.100.2, 0.110 and
0.192 sources (`doctor auth --json` has the same item/renewal fields in all three) — the path is the same:

| cred | where | TTL | renewed by |
|---|---|---|---|
| `delivery.creds`, `membership-rw.creds` | broker `/data/cotal/.cotal/space.<hex>/` | 24h | start.sh's renewer: `cotal doctor auth --fix` just past 75% |
| `membership-observer`, `connection-evictor` ($SYS) | broker, same dir | 30d | only `cotal up --rotate-sys` on a stopped broker (start.sh at boot / daily self-SIGTERM under 10 days) |
| agent seat creds | each manager's root (mini: `~/.cotal-team2027/root`) | 24h | that paw manager's managed renewal |
| manager `endpoint-serve` | manager root | 24h | the manager's own 75% timer |
| `cotal_manager_<s>` `lease.<id>` / `renewal` | KV, TTL 10s | 2.5s heartbeat | each manager / the renewal owner |
| `cotal_delivery_<s>` `lease.0` | KV, TTL 30s | daemon heartbeat | the delivery daemon |

- `doctor auth --fix` re-signs only rows at ≥75% (or expired), holding the space's `renewal` lease for the pass
  (`doctor:<host>:<pid>`) when the broker answers, `authority: offline` when it doesn't. It never sends `reloadCreds`:
  the daemons adopt the new file on their own 75% timer, retried every 60s, each adoption preflight-proven.
- Log lines: `creds refresh failed (… the renewal owner has not re-signed it)` (and the membership feed's `rw creds
  refresh failed`) = a daemon's 75% timer found the file unchanged. The renewer wakes 30s after that point, so ONE such
  line per daemon per ~18h cycle is EXPECTED (adopted on the 60s retry); one every 60s = the renewer is not landing.
  `the creds source returned an already-expired credential` = renewal was missed: the daemon exits 1 at exp and `up`
  restarts it every 30s (each ~100MB node) until a re-sign — the restart loop. `presence watch silent ~7s, rebound` is
  broker latency / a client flood, not creds.
- **Squat (fixed by a paw patch on `@cotal-ai/manager` 0.192, `patches/@cotal-ai__manager@0.192.0.patch`):** a manager
  whose store challenge finds the delivery daemon ABSENT (no responder + holderless `lease.0`, i.e. the daemon is down)
  counted itself eligible and CAS-took `renewal`, then re-signed nothing (no delivery creds in a remote client's store)
  and heartbeat the lease for the whole 6h pass, so the broker's own `doctor auth --fix` got `LIFECYCLE_BLOCKED`
  (swallowed by start.sh) while the daemon's creds ran out — and every later pass read "absent" again. Patched:
  "absent" is eligible only when the manager's own store holds the space's delivery creds; otherwise it releases,
  stays ineligible and logs one line. Propose upstream; re-key on every bump. The mini never held it (no
  `renewal.*.json` in its root); the MacBook could not be checked.
- 0.110's managed-seat near-miss (a pass every 6h judging "now", so seats minted just after a pass get re-signed 1–3
  min before exp and can drop off presence): fixed by 0.192's next-tick judging (credential-renewal.js:529).
- The 2026-12-02 23:20Z incident's root cause is NOT established by this; manager.log shows the step-4 client flood
  (manager endpoint timeouts), no daemon-cred failure on the mini.
- **doctor** (remote spaces, never --offline): `broker.renewal` reads `renewal` + `lease.0` with a paw-signed
  60s cred that may only `STREAM.MSG.GET` those two streams — on a self-renewing broker (record `flyApp`: a
  `--no-manager` box whose start.sh renews) a holder other than `doctor:*` fails (the squat); elsewhere a manager on the
  broker's machine owns the renewal and its holder is shown as a fact; no
  `lease.0` fails (daemon down/looping), a daemon up <10 min or not ready warns. `broker.creds` runs the box's read-only
  `cotal doctor auth --json` over `fly ssh` (needs `paw mesh set <s> --fly-app <app>`, else a warn naming it; fly
  missing/not logged in = fail): one line per cred (last re-sign, life left); a 24h cred >15 min past its renewal
  point, <1h left or expired fails; $SYS <10d warns, <3d fails. The fly read starts a ~100MB node on the 2GB box:
  on demand only. `check:broker-creds`.
- start.sh's renewer (loud failures, a 10-min bound per pass, read-back of iat/exp, CRITICAL under 1h, the renewer
  supervised) is a SEPARATE unmerged cotal-host PR (branch `feat/cotal-host-renewal`): merging to main redeploys
  the broker.

### Broker guard

2026-12-03, beads-mz792 step 4. `src/broker-guard.ts`, installed on the one nats-core copy of every paw process
(`src/broker-guard-nats.ts`, imported by bin/cotald.ts and bin/paw.ts before anything dials) and on the bundled nats.js
of every seat that carries one: paw's patch hook in `NatsConnectionImpl.connect` of claude's `dist/mcp.cjs`, codex's
`dist/host.js` + `dist/personal.js`, opencode's `dist/plugin/index.js` (runs inside opencode, bun) and hermes'
`dist/launch.js` (one patch per package, `pnpm patch`), loading the file `PAW_BROKER_GUARD` names in the seat env
(`src/broker-guard-seat.ts`: the claude connector, `paw`'s hermes wrapper, and codex/opencode re-registered by
bin/cotald.ts through `withBrokerGuard`). A sandboxed claude seat gets the guard copied into its `/paw/seat` (ro) and
`PAW_BROKER_GUARD` + the budget vars passed into the VM (src/sandbox.ts; a launch without it is refused). The acp node
host (`acpHost: ts`) imports @cotal-ai/core unbundled, so it runs under `node --import src/broker-guard-nats.ts`.

Why: the 2026-12-02 23:20Z–02:29Z team2027 outage was a client-side flood, not the broker (it never restarted, CPU and
memory fine): ~12 clients/min dropped TCP before their TLS handshake, the mini's manager logged ~40 request timeouts/min,
and it cleared when a client was restarted (likely the MacBook's team2027 manager). Nothing bounded a client: nats.js
redials every 2s (+≤1s TLS jitter) — forever on cotal's serve, session-ledger and membership connections
(`maxReconnectAttempts: -1`) — and every retry loop above it runs at a flat cadence.

What it does, per process:
- **reconnects**: every connection's `reconnectDelayHandler` is replaced: exponential with full jitter above a floor,
  uniform in [1s, min(60s, 1s·2^(n-1))]; a link that drops within 30s of connecting keeps counting (a flap backs off).
  A link that WAS up 30s+ starts its redials from the floor once: the first redial spends that stability (`okAt` is
  cleared), so a broker that stays down sees 1s, ≤2s, ≤4s … not 1s forever (the first cut re-checked an `okAt` that only
  a successful dial writes, so every redial of a long-lived link reset to 1s — worse than nats.js's 2s).
- **fresh connects**: after failed connects to a server, the next `connect()` in the process waits out the same backoff
  first — cotal's endpoint rebuild loop (its own 3s→60s equal jitter stays), lease.js, one-shot CLI retries.
- **broker not answering**: 3 timeouts in a row on subjects the broker answers itself (`$JS.`/`$KV.`/`$O.`/`$SYS.`) hold
  that connection's broker requests: nothing is sent, each fails as nats.js's own `TimeoutError` (cause names the
  guard) after its own timeout, so callers pace and classify exactly as on a real timeout. Its reply-carrying publishes
  to broker subjects (JetStream pulls) are dropped and counted (the `✓` recovery line names how many). Past each backoff
  step one probe goes: the next broker request itself, or — when only pulls are sent, as on stale-forward's tail or a
  mailbox consume — a PING round trip (`flush`, 5s) with that pull let through, so a pull-only connection recovers by
  itself once the broker answers. Any answer or a reconnect releases. A slow peer (a service subject) never holds anything.
- **hard budget**: ≤6000 asks in any 60s — `request`/`requestMany` (every JetStream API call and KV op) AND every
  `publish` that is not an answer: cotal 0.192's endpoint layer sends manager control-rail calls, hangwatch probes, the
  describe loop, casts and session-rail frames with `nc.publish` + its own reply subscription; JetStream pulls publish
  with a reply. Answers are free: `_INBOX…` replies, `$JS.ACK.` acks and cotal's endpoint reply rails
  (`cotal.<space>.ep[.v1].reply.…`, endpoint-serve's plain `nc.publish` of every answer a manager gives) — so a manager
  that served a busy fleet never spends its budget answering, and never stops answering once it has. Past it a request
  fails as an unsent timeout and a publish is DROPPED (counted, in the trip/clear lines), never thrown: publishes run in
  cotal's timers and subscription callbacks, where a throw is an uncaughtException or a swallowed rejection. A request's
  own publish counts once.
- **dials**: ≤300 in any 60s per process (`PAW_BROKER_DIALS_PER_MIN`), a cap, not a pace — each connection's redials are
  paced by its own reconnect backoff. Past it a dial WAITS for its slot in the window (queued in order) and never fails:
  a refused dial would make nats.js drop the server on a first connect or burn `maxReconnectAttempts`, and the mailbox
  (a watch connection + a stand-in endpoint per sleeper, ~33 in team2027, plus beacon, ledger, relays, one-shot
  forwards) redials all of them on a start or a blip — 30/min (the first cut) would have left sleepers unwakeable.
  Both env knobs: anything but a positive integer throws; the manager passes its values to its seats.
- **per-server fresh-connect backoff** counts only failures that mean the server is unreachable (nats.js
  `ConnectionError` — refused, reset, TLS — and `TimeoutError`); an auth/permission refusal is that credential's and
  never slows the process's other connects.
- **teardown** (2026-12-04, the chaos suite's exit 13): nats-core 3.4.0's `close()` never rejects the PINGs still
  pending (only the next dial's `resetOutbound` does), and `drain()` flushes once more after closing. A drain or
  flush on a link that is down and then gives up (`maxReconnectAttempts` spent — paw's control rails allow one
  redial) waited forever on a promise nothing held the loop for: the CLI exited 13, "unsettled top-level await",
  with no paw line. The guard wraps `ProtocolHandler.close` to reject every pong it leaves with nats.js's own
  `ClosedConnectionError`, and `flush` on a closed protocol rejects at once. The hook therefore passes
  `ClosedConnectionError` beside `TimeoutError` (all four connector patches); an install without it throws.
  paw's own teardowns (src/control.ts rails, src/human-inbox.ts) use cotal's `drainAndClose` (≤1s, ref'd timer).
  Upstream nats.js still has the bug: `check:nats-teardown` asserts the unguarded case still exits 13.
- **deadline** (2026-12-04, chaos B1 `4-budget`): a one-shot verb with a budget (`paw dm --wait-for`; bin/paw.ts
  `gateDm` → `setBrokerDeadline`, a process-global `Symbol.for("paw.brokerDeadline")`) owns its waits: a fresh
  connect's backoff never runs past it, and each dial's timeout is clamped to the time left (never below
  `DEADLINE_DIAL_FLOOR_MS` = 2s, restored after the dial). Daemons never set it. `check:dm-deadline` G1/G2.
- **link** (2026-12-07): every dial the process completes is timed per server, and a dial that times out keeps the time
  it had — `linkSeen(server)` (the last 60s; `nats://h:p` = `h:p`). A dial cut to the 2s floor on a link whose own dial
  takes 3s says nothing about the broker: `paw dm` judges a mesh step that timed out by this (src/dm-wait.ts
  `slowLinkOf`) and says "answers, but slowly", never "mesh unreachable" (messaging.md#paw-dm). `check:dm-deadline` S1-S5.
- Loud: `paw broker guard: ✕ … budget spent …` once per trip and `✓ … clears` after; `⚠ … holding this connection's
  broker requests` once per hold and `✓ … answers again` / `reconnected` after — in manager.log, the mailbox log, the
  CLI's stderr, the seat's MCP log.

Not covered: kit (Go, its own NATS client — every `agent: kit` seat and `paw hire --agent kit|grok|codex`; needs the
same backoff + budget in kit itself), the acp Rust host (`cotal-acp-host`, its own client; acp seats are refused under
0.192 anyway), the hermes gateway's python side (it talks to the guarded launcher, not the broker), and cotal's
raw-socket reachability gates (`isReachable`/`probeConnect` open a TCP socket before `connect()`, one per paw CLI
`ensure()` on a remote space).
Paw's own retry loops moved to the same backoff: stale-forward's tail (2s flat forever → 2s..60s) and its pending
re-decide tick (each held seq fetched once, a failed retry waits out its own `backoffMs` before the next — was a
`getMessage` + publish per pending DM every 2s for 30 min), dm-wait's
`retryUntil` (1s flat → backoff, bounded by its 20s budget), chat's outbox ([1,2,4,8,15]s → each rung spread to
[w, 2w], `spreadMs`).

**cotal's own retry loops** take their waits from the guard too: `installBrokerGuard` sets
`globalThis[Symbol.for("paw.brokerRetry")]` (`RETRY_HOOK`: `backoffMs(attempt)`, `spreadMs(ms)`), and paw's patches read
it at each site — and throw `paw patch: no broker guard in this process …` when it is absent (a paw process imports
src/broker-guard-nats.ts first; a seat's hook installs it on its first connect). Flat loops back off exponentially with
full jitter (1s..60s); a scheduled rung cotal already chose is spread to uniform [w, 2w], w = max(rung, 1s) — never
shorter than cotal's, only de-synchronised:
- core `endpoint-caller.js` describe re-publish: 250ms `setInterval` → `backoffMs` chain (1s, ≤2s, ≤4s … to its deadline)
- core `endpoint-credentials.js` failed creds refresh: 60s flat → `spreadMs` (60–120s)
- core `endpoint-presence.js` `rebindStalePresenceWatch` ("presence watch silent …, rebound"): once per TTL (~6s) for as
  long as the watch stays silent, on every endpoint, in step across the fleet (a rebind the broker answers never times
  out, so the guard's hold never sees it) → the next one waits `max(spreadMs(ttl), backoffMs(n))`, n = rebinds in a row
  with no presence delivery between them (`pawRebinds`; any delivery resets to 1); `presenceRebindAt` becomes the
  next-allowed time (a connection reset still zeroes it)
- the same three in every connector bundle paw runs (claude `mcp.cjs`, codex `host.js`/`personal.js`, hermes `launch.js`,
  opencode `plugin/index.js`); `structured-host.cjs` (headless, refused by paw) is not patched
- workspace `control/dial-retry.js` control dial: 1s flat ×4 → `backoffMs`; `attach/attach-seat.js` reconnect
  [1,2,5,10,30]s → spread
- manager static reconcile and run take-back [1,5,30]s, interrupted-run retry (0, 1, 5, 30, 60s ×32), credential
  renewal `boundedReconnect`, chat-session retire retry → spread
Kept as they were (already exponential with jitter or not a retry): core `EndpointReconnect` rebuild (3s→60s equal
jitter, plus the fresh-connect backoff), bearer refresh (5s→60s), presence heartbeat/sweep and the liveness lease renew
(a lease's cadence, bounded by the budget). The patches are text rewrites, regenerated on a cotal bump with `pnpm patch`
(core and workspace patches carry only this; the manager patch also the renewal-lease squat; the connector patches also
the guard hook, flush bound and Stop hook). `check:broker-backoff`: a real manager behind a counting
proxy on a private nats-server that is SIGSTOPped for 4 min (rate falls off, stays under budget, recovers after
SIGCONT) + the hermetic hold/budget/flap/dead-address cases.

**Connection names (2026-12-07).** The broker's monitoring (`/connz` on :8222, #175) showed heavy clients named only
`nats.js` behind the Fly proxy — untraceable. The guard's `ProtocolHandler.connect` wrapper now names every connection
opened without `name`: `paw:<role>@<machine>`. Role: `setConnRole` (bin/paw.ts sets the verb, so `paw status`,
`paw mailbox`, `paw web`, `paw chat`, `paw dm` are each their own) > `PAW_CONN_ROLE` (a seat's env:
`seat-claude`/`seat-codex`/`seat-opencode`/`seat-hermes`/`seat-acp`) > argv (`cotald supervise` → `manager`, `cotald <v>`
→ `cotald-<v>`, `src/hub/daemon.mjs` → `hub`, else the script name). Machine: `PAW_CONN_MACHINE`, which bin/paw.ts and
cotald `supervise` set from `machineName(space)` and every child inherits (seats, daemons) > `PAW_MACHINE` > the
hostname's first label. Parts are cleaned to `[A-Za-z0-9._-]`, ≤40 chars: a verb or script name and a machine name, never
args, paths or secrets. An explicit name — cotal's endpoints (`cotal:<agent>`, observer/conn ids) — is never touched.
Not reached: whatever the guard isn't on (kit, the acp Rust host; the hub daemon when its env lacks `PAW_BROKER_GUARD`).
`check:conn-names` (private nats-server + its monitor port).

## cotal 0.110.0

**Bumped 0.100.0 → 0.110.0 on 2026-11-19** (operator's pick). 0.110.0 was published 2026-10-27, past the
7-day min-release-age gate, so there is no `minimumReleaseAgeExclude` any more (0.100.0's went with it).
Same eleven packages (no renames), nats.js still `^3.4.0`, bundled nats-server still
`@eplightning/nats-server-*@^2.14.0`, node floor unchanged (`>=22`; the 22.10 floor arrives at 0.115.4).

**Why 0.110 and not the latest.** The operator asked for the latest (0.170.0) first; that bump is the draft
caffeinum/paw#138, whose `docs/notes/cotal-dependency.md` lists what 0.111–0.170 need before paw can take
them. In short: (1) 0.111 refuses a space whose `KV_cotal_issued_<s>`/`accepted` stores predate bounded
retention, which every space a 0.100 manager ran has (`paw`, `team2027`) — a per-space
`--recreate-issued-stores` migration with every manager stopped, which the team2027 broker (0.84) can't
run; (2) 0.145 refuses a managed claude launch unless `~/.claude.json` or the folder's `.mcp.json` declares
an MCP server `cotal`; (3) 0.165 refuses persona frontmatter `cwd:`, paw's folder key; (4) 0.169 binds a
seat's control socket only in a 0700 directory, which a sandboxed seat's VM `/tmp` is not. 0.110.0 is the
last release before (1), and none of the four is in it — proved below, not assumed.

### Persona `pawCwd:`

0.165+ refuses `cwd:` (and `worktree:`) in an agent file — "the working directory comes from the spawn request
(use --cwd)" — and the same parser is bundled in the claude/hermes/codex connectors, so a seat's MCP refuses it too.
It still keeps any unmodelled flat SCALAR key in `AgentDef.meta` (as it does `teleportedCwd:`), so paw's folder key is
now `pawCwd:`; 0.110 tolerates it (meta sweep), so the rename ships before the bump.

- **One read path:** `readCwd` (src/session.ts); every writer uses `PERSONA_CWD_KEY` (src/persona-cwd.ts).
- **Self-migration (gated):** paw rewrites `cwd:` → `pawCwd:` in every persona of a space — `personas/`,
  `personas/archived/`, `personas/replaced-by-teleport/`, `moved-to-<t>/` (+ its stamped subdirs), all of which come
  back through unarchive, restore or a move back — but ONLY once no daemon from before pawCwd reads that space
  (src/persona-cwd-gate.ts). Such a daemon (a manager, a mailbox, `paw web`: `<root>/bin/cotald.ts supervise` /
  `<root>/bin/paw.ts mailbox|web` whose root has no `src/persona-cwd.ts`, or is gone, or that started before that file
  appeared there — `paw web` runs from the checkout and keeps its loaded code across a `git pull`) reads only `cwd:`: a migrated
  persona is an orphan to it (revive skips it, a handoff answers "has no folder", addressing hands the name out) and
  its registration paths (`registerLivePeer`, `migrateRegistry`, `bindNameToFolder`) write `cwd:` back. Where it runs:
  - `paw restart` (`restartManager`): stops the space's manager AND mailbox, migrates that space, then starts the new
    ones. Refused before anything stops if an old `paw web` (with this `--space` or none) would still read it — a restart
    doesn't replace it.
  - `cotald supervise` and bin/paw.ts (every verb, and the mailbox/web daemons it starts): supervise only its own space;
    the CLI every space nobody old reads. supervise logs a pass that fails (ps unreadable, an unreadable daemon
    environment) and serves on; readCwd refuses each agent left on `cwd:`. A held space refuses only writes of
    `pawCwd:`: `setPersonaKeys` (every folder registration) throws `HeldSpaceError` naming each old pid and the command
    that ends it (`paw release && paw restart --full --space <s>`, or the web job's kickstart), and `move`/`relocate`/
    `teleport`, which write whole persona files, exit 1 while any space is held. Reads, `dm`, `status`, `chat` and the
    rest run, so the fleet's own `paw` calls keep working between `paw release` and `paw restart`. The keeper treats
    a held `global` as logged and still runs cron, the GitHub relay and the other spaces' sweeps. So pulling main under
    a live fleet rewrites nothing; `paw release && paw restart` per space does it.
  - A fresh manager start (a crash, then any ensure) beside the space's own mailbox from before pawCwd, when that
    mailbox is the only holder: ensureManagerUp stops it, migrates the space, then ensure() starts the current mailbox.
  - Only a daemon of THIS PAW_HOME holds: its `--home`, else `PAW_HOME` from its environment (`ps -E`; none = `~/.paw`),
    so a throwaway test home's old manager never holds the live one; an environment that can't be read throws.
  - Only the key name changes (value, CRLF, other lines, body byte-for-byte; mode kept; atomic rename); idempotent;
    both keys naming ONE folder → the `cwd:` line is dropped. One pass per space under `spaces/<s>/personas.lock`, which
    `setPersonaKeys` also holds, so concurrent migrators run one at a time and a writer is never overwritten; a file
    that changed under the pass is migrated again from its fresh text (another migrator's result = done).
  - An ambiguous file (two folders, or two lines of either key) is left as it is and named on stderr on every run and
    in `paw doctor` (`personas.cwd` ✕); it blocks nothing else — `readCwd` refuses that one agent. A top-level line
    only: an indented `cwd:` belongs to a nested map.
- **Leftovers:** a `cwd:` line (unmigrated, ambiguous, or an older paw's write) makes `readCwd` throw a `LegacyCwdError`
  naming the file. Every scan over many personas (`listAgents`, `loadFacts`/`folderIdentitiesIn`, relocate's and
  archive's cross-space scans, doctor's rows) reads each through `unlessRefused`: the file is named on stderr once per
  process and left out, the rest of the space still answers; revive puts the agent in `skipped`. By name it throws.
- **Teleport:** protocol `paw-teleport 3` — a v2 target reads/writes `cwd:`. A persona arriving from elsewhere
  goes through the same text migration before `pawCwd:` is set.
- **Proof (2026-12-03):** a copy of this mini's 85 personas (team2027 live + archived + replaced-by-teleport, paw
  live + moved-to-team2027): 0 load under the 0.192 `loadAgentFile` before, 85/85 after (each with `meta.pawCwd`),
  every file changed on its `cwd:` line only, a second run rewrote nothing (`PAW_PERSONA_CWD_FROM=~/.paw/spaces
  pnpm check:persona-cwd` re-runs the copy check).
- **Rollback hazard:** there is no reverse rewrite. The forward direction is gated (above); a ROLLBACK is not: a paw
  from before `pawCwd:` reads a migrated persona as an ORPHAN and its registration paths add a `cwd:` line (which this
  paw then refuses). A rollback needs a `pawCwd:` → `cwd:` rewrite first.
- **check-doctor A1:** this is a declared manager restart (`DECLARED_RESTART` in scripts/check-doctor.ts names the
  manager-graph files it changes); any other manager-graph change still fails A1.

### The four 0.170 blockers are absent at 0.110 (proof)

1. **Issued stores.** 0.110's `ensureIssuedStores` has no retention check (no `allow_msg_ttl` /
   `IssuedStoreBeforeRetentionError` in core). On a private broker: 0.100's `createEndpointStreams`, then
   0.110's, on one space → both ok, `allow_msg_ttl=false` kept. End to end (below): a copy of the live 0.100
   release booted the space and an agent, `paw down`, then this branch booted the manager on the same space
   and the agent answered.
2. **Persona `cwd:`.** No "not supported in frontmatter" in core or any connector bundle; the smoke resumes a
   0.100-written persona that carries `cwd:`.
3. **No declared `cotal` server.** No `assertChannelServerDeclared` in the claude connector; the smoke ran with
   no `cotal` entry in `~/.claude.json` and no `.mcp.json`, and an idle agent woke on a DM.
4. **Sandbox control socket.** Read, not run (no VM here): 0.110's seat MCP still takes `COTAL_CONTROL_TOKEN`
   (or the material's `controlToken`) and `server.listen(path)`s the socket with no directory check, as 0.100
   did, so `/tmp/cotal-control.sock` in the VM binds. The one private-directory check in 0.110's `mcp.cjs` is
   for cotal's own wake-feed dir (`<tmpdir>/cotal-claude-wake-<uid>`, made 0700 by cotal itself), unchanged
   since 0.100. `check:sandbox` green.

### Patches (all three kept; both cotal ones regenerated)

- **core** (meta-validator perf + KV watch CONSUMER.DELETE grants + presence-rebind delete): still needed at
  0.110 — `compileWithinBudget` builds a fresh `Ajv2020`, the agent/observer/admin/supervisor grants still omit
  the KV delete (#691), the endpoint still SENDS a refused watch delete (no local avoidance until #4123 in a
  later release) and a rebind still only `stop()`s the old watch (#3914 later). Same content; pnpm's applier
  refused the 0.100 hunks' offsets, so it was regenerated (`pnpm patch` + `patch -p1` + `pnpm patch-commit`).
- **core KV-delete hunks after "seats read presence on demand" (0.106, Cotal-AI/Cotal#4864), audited 2026-11-20:
  none is dead.** Seats no longer watch any KV: the seat endpoint in `mcp.cjs` (and the codex/hermes/opencode
  bundles) passes `watchPresence: false`, and `connectAndBind` watches channels only when `watchPresence && watchChannels`,
  so a seat binds no `oc_…` consumer on presence OR channels and reads the roster with `readPresence` (a batched
  Direct Get). The grants are still exercised by everything else that watches presence:
  - **agent** (presence + channels): paw's "you" endpoints on a REMOTE space, minted `agent` by `humanEndpointAuth`:
    `paw chat` (src/chat.ts, `watchPresence: true`), the mailbox (`watchPresence: !!creds`), `paw bind`. Each also
    watches the channel registry (watchChannels defaults true).
  - **observer/admin** (presence + channels + membership): `observerEndpoint({watchPresence: true})` (src/feed.ts) for
    `paw web`, the office daemon, teleport, `paw watch`; membership is watched by cotal's own `view`
    (`mesh-view.js`) and `channel members` (`watchMembership`), reachable as `paw cotal …`.
  - **supervisor** (presence): every manager (`manager.js`: `consume: false, watchChannels: false`, presence watched).
  - **endpoint.js rebind delete**: runs in any of the above (`rebindStalePresenceWatch`, `doWatch && !readOnce`).

  Proof (a private JWT broker, 0.110 `setupSpaceStreams`, real `CotalEndpoint`s, one stale presence key, the watch
  consumers deleted from a root conn to force nats.js's rebuild): seat shape, either grant → 0 `oc_` consumers, 0
  violations. Mailbox/chat shape (agent cred): grant minus the rows → 4 `CONSUMER.DELETE.KV_cotal_{presence,channels}`
  Publish Violations (one rebind, three channel rebuilds); patched → 0. Supervisor shape: minus → 1, patched → 0.
  Observer rebind (admin): minus → 2, patched → 0 and only the live consumer left; with the endpoint.js hunk removed
  from node_modules, 0 violations but every retired `oc_…_1` stayed on the broker (3 after 5s) — the hunk is what
  deletes them. `endpoint.stop()` itself sends no delete (the broker reaps at the inactive threshold), with or
  without the patch. Gap the patch never covered: `operator` creds also watch presence + channels (`paw who`,
  `paw dm`'s wait, `paw status`'s roster snapshot, `paw archive`'s 30-min `turnReader`) and hold no KV delete, so a
  rebind/rebuild there still logs a violation on a remote space; left as is (short-lived, upstream territory).
- **connector** (bundled-nats goodbye-flush bound + Stop-hook background report): still needed (0.110's
  `mcp.cjs` still awaits the unbounded flush; the Stop hook is paw's). Not minified at 0.110; regenerated the
  same way, same content.
- **`@nats-io/transport-node@3.4.0`**: kept (nats.js 3.5.0 fixes it; cotal 0.110 resolves 3.4.0).
- `pnpm install` from an empty node_modules applies all three; `grep -c "paw patch"`: core provision.js 6,
  endpoint.js 1, schema-profile.js 1; connector mcp.cjs 2; transport 1.

### What changed upstream that touches paw, and what paw did

- **0.109.14 `confirmBlockers`** (claude: first-run style picker, login method, bypass warning — screens the
  startup watch never answers). Runtimes refuse it without `confirm`, so `headlessLaunch` drops it with
  `confirm`/`confirmBefore`/`confirmReady` (`check:headless`).
- **A Cotal home reached through a symlink is refused** (0.101; `PERMISSION_DENIED … use the physical path`). macOS
  `tmpdir()` is under `/var` → `/private/var`, so `check:boot` and `check:prune` realpath their temp dirs.
  `~/.cotal` is physical; nothing live is affected.
- **Manager contract** revision 37 → 39: `spawn`, `turn-pending`, `run-status`, `run-ps` changed digests;
  `ps`, `inspect`, `despawn`, `attach`, `input` are byte-identical to 0.100's. `check:rail` green.
- **nkeys hazard (no paw change):** 0.110's core imports `@nats-io/nkeys/lib/codec.js` under a `^2.0.3`
  range, and nkeys 2.1.0 (2026-11-16) no longer exports that path. paw's lockfile resolves 2.0.3, so paw is
  fine; but `npm i cotal-ai@0.110.0` today resolves 2.1.0 and the CLI dies at startup with
  `ERR_PACKAGE_PATH_NOT_EXPORTED` (seen installing the e2e broker; an npm `overrides` pin fixes it). A broker
  image built from `cotal-ai@0.110.0` needs that pin.
- Audited, no change: `mintCreds` (expiry defaults unchanged; only the CLI's `auth mint` defaults to 24h now);
  `supervise` prints a deprecation line again (0.105, paw keeps it); telemetry still opt-out (0.109.4: the
  opt-out env also reaches spawned agents); #1629 self-exec guard; `--no-manager` mesh boot; the stream list
  `deleteSpace` removes (prune's mirror unchanged); spaces selected inside a project folder (0.100.2/0.105 —
  paw passes `--space`/`--server`; `e2e-remote`'s attach from a record root passes); 0.102/0.109.21's
  "stop/attach/input ask each live manager" (#4815/#4946) is user-auth only, so paw's `--on` pin for
  `paw attach` stays ([agents.md#contract-mismatch-mixed-cotal-versions-in-one-space-2026-10-28](agents.md#contract-mismatch-mixed-cotal-versions-in-one-space-2026-10-28)).

### Verification

Isolated throughout: temp PAW_HOME/COTAL_HOME/PAW_COTAL_ROOT (physical paths), `PAW_RELEASE=dev`, a private
nats-server via `PAW_SERVER`, haiku.

- `pnpm install` from an empty node_modules (no ERR_PNPM_PATCH_FAILED); `pnpm typecheck`; all 76 `check:*`:
  green except `check:doctor`'s "restart-free (A1)" pair, which compares the manager graph and package.json with
  `origin/main` and so fails on any change that needs a full restart, as a bump does. `check:chat-tty` failed
  once (item 4, a DM in the first instant of a join) while two real-agent e2e runs loaded the machine, and passed
  on the rerun. `check:rail` with `PAW_RAIL_SPAWN=1` (a real claude spawned, typed into, despawned over the
  rail), `check:loop`, `check:hub`, `check:kv-consumer-perms`, `check:nats-reconnect`, `check:sandbox` green;
  `e2e-stop-background` (the connector patch's Stop hook on the real mcp.cjs) 6/6.
- Upgrade smoke, NO bypasses: a copy of the live 0.100 release creates the space and agent `alpha` (cold DM
  reply 3s), `paw down`; this branch then cold-starts the manager on the same space and stores, resumes
  `alpha` (reply 3s), `paw status` shows it online, an idle DM wakes it (4s), a fresh folder `bravo` cold-starts
  (reply 4s); `paw chat alpha` under a real pty connects (target online in 0.5s), a typed line got alpha's
  reply, `/quit` exit 0; `paw down` + `purgeTestSpace` left nothing.
- `e2e-remote` (JWT + TLS remote broker, two "machines"): against a 0.110 broker 17 checks, 0 failures;
  against a cotal-ai **0.84** broker + its delivery daemon (team2027's shape; `E2E_ALLOW_COTAL_VERSION=1` and a
  throwaway copy exporting the signer with 0.84's `mint --signer`): 17 checks, 0 failures. The temp `cotal-ai@0.110.0`
  install needed the nkeys 2.0.3 override (see the nkeys hazard).
- NOT run: a real sandbox VM; `e2e-hub` (ran green on the 0.170 scratch tree, not re-run here); the live cutover.

### Cross-host

- **team2027 broker (cotal-ai 0.84, nats-server 2.14)**: serves 0.110 clients (`e2e-remote` above). 0.110 adds
  no broker-side requirement — no issued-store migration, no new stream a client refuses without.
- **MacBook on 0.100 + this Mac on 0.110 in one space**: the commands cotal scatters across managers (`ps`,
  attach's locate) have identical digests in 0.100 and 0.110, so no "pinned digests … do not match" between
  the two (a manager still on ≤0.84 still mismatches, as before). Each machine mints its own seats' creds with
  the same patched grants. The issued stores stay in the 0.100 shape, which both accept.

## cotal 0.100.0

**Bumped 0.84.0 → 0.100.0 on 2026-10-23** (operator-approved, inside the 7-day min-release-age window:
0.100.0 published 2026-10-23T16:16Z). `minimumReleaseAgeExclude` lists the eleven 0.100.0 packages (the ten
direct ones + transitive `@cotal-ai/seat`) by EXACT version, replacing 0.84.0's — **delete it after
2026-10-30**. Every package has a 0.100.0; nats-server (2.14.0) and the other deps are unchanged. Sixteen
releases (0.85–0.100, ~1260 commits); read from the packages' changesets. What changed, and what paw did:
- **0.85 `LaunchSpec.confirmReady`** (6e10d50): the claude connector now declares input-screen texts
  (`? for shortcuts`, `(shift+tab to cycle)`) so a seat whose claude skips the dev-channels warning
  (channels off by org policy) still starts. Every runtime REFUSES `confirmReady` without `confirm`
  ("startup choices require a final confirmation prompt"), and `headlessLaunch` dropped only `confirm` +
  `confirmBefore` — every headless agent would have been refused at spawn. It now drops `confirmReady`
  too; `check:headless` asserts it, `e2e-headless` spawns one.
- **0.100 signer export moved** (`cotal mint --signer` → `cotal auth signer --out <file>`), and the export
  refuses an `--out` inside any `.cotal/` (LIFECYCLE_BLOCKED). paw's `mesh add` / auth-required hints
  name both forms (the team2027 box still runs 0.84); `e2e-remote` and `e2e-teleport` export beside the
  root and copy in. The file format is unchanged (`e2e-remote` loads it).
- **0.9x CLI output**: `cotal --help` leads with the space state (the "lateral agent coordination" tagline
  is gone — `check:spawn-env` now asserts the usage line); attach ends with a `Detached` report instead of
  `detached from <name>`; multi-manager `cotal ps` puts the count under the `manager <id>` title.
  `e2e-remote`/`e2e-attach-local` parse both forms. paw's own code parses none of these.
- **0.95 opt-out usage telemetry** (b7acdcc, 6999190): `runCli` arms it for every command, so cotald's
  `up` and every `paw cotal <verb>` POST one event to `https://cotal.ai/v1/telemetry` (level `regular`)
  and create `~/.cotal/telemetry.json` in the OS user's dir — `COTAL_HOME` does NOT redirect it, so test
  runs leak it into the real `~/.cotal`. The one-time notice prints only to a TTY stderr. **paw changes
  nothing — operator's call**: `COTAL_TELEMETRY_DISABLED=1` (or `DO_NOT_TRACK=1`) in the daemon env, or
  `paw cotal telemetry off`. Test runs should export `COTAL_TELEMETRY_DISABLED=1`.
- **#1629 self-exec guard: unchanged.** `selfArgv`/`runsCliEntry` still admit only the `cotal-ai` package's
  own entry; there is no hook for an embedder to name its entry. Under `PAW_AUTH=1` `cotal up` still
  reports a degraded control plane, exits 1, and paw adopts the broker (re-verified on 0.84 and 0.100);
  cotal's delivery daemon still doesn't start under paw. (0.100 runs it as the hidden `__daemon-deliver`;
  `cotal deliver` is deprecated — paw invokes neither.)
- **Core meta-validator patch re-keyed and REGENERATED**: 0.100's `dist/schema-profile.js` moved the hunks
  ~70 lines, and pnpm's applier refused the 0.84 patch (`ERR_PNPM_PATCH_FAILED`; `patch -p1` applied it with
  offsets). Same content; upstream still compiles a fresh `Ajv2020` per contract. The new build-time
  `standaloneContractSource` also builds a fresh Ajv — left alone (never on a runtime path).
- **0.91 `up` seeds a default persona** (5263954): `<root>/.cotal/agents/default.md`. For the live `paw`
  space the root is `$HOME`, so the next cold boot writes `~/.cotal/agents/default.md`. paw's personas
  live in `$PAW_HOME/spaces/<s>/personas`, so nothing reads it.
- **0.87 seats outlive their manager on static-auth meshes** (aae54dd, 8fc9dca): the manager writes
  `.cotal/seat-records/<space>/<name>.json`; a successor of the same instance adopts a surviving tmux seat
  (or restarts a `supervise`d one) instead of retiring it. Open meshes record nothing (`!this.auth`), and
  macOS pty seats carry no reference. paw still despawns every agent before stopping its manager, so this
  matters only after a manager crash or a failed despawn — the seat is then taken back, not left
  unmanaged. No change.
- **0.87 history reads use per-connection `hist_<readerId>_<n>` consumers** (c06cf5b, breaking for static
  observer/admin cred FILES minted before 0.87). paw mints a fresh admin/agent cred per command from the
  current core, and its own remote readers (`chat-history`, `inbox-lag`) sign their own named consumers —
  no change. A long-lived cred file minted by 0.84 must be reminted to read history with a 0.100 client.
- Audited, no change needed: launch shape unchanged (`--mcp-config` with a `cotal` server, `--plugin-dir`,
  dev-channels; paw's `--strict-mcp-config`, `--permission-mode`, nice wrapper all still land —
  `check:launch`); 0.86 PreToolUse hook denies `cotal_*` tools from any MCP server but `cotal` /
  `plugin_cotal_cotal` (hub mode rewrites the `cotal` entry in place, so the hub passes); 0.85 numbered
  trust dialog (`check:trust` green); 0.86 spawn acceptances expire / a resubmitted ended goal is refused
  (paw never resubmits); 0.86 `supervise` signal handling (paw runs its own supervise); 0.88 presence
  `runtime` field, 0.100 manager host in presence, empty-bucket snapshots; 0.92.1 tmux `-u`; 0.92.2 bearer
  command names the resolved entry; 0.100 `--creds` without `--server` dials the registered broker (paw
  always passes `--server` for remote); 0.100 `up` refuses a group-writable root (`~` is 0750); 0.86–0.100
  `cotal setup` now installs the cotal Claude plugin user-scope and a Claude Desktop entry (paw never runs
  setup — don't run `paw cotal setup` casually either); no KV/stream config change or migration found.
- Verified (isolated: temp PAW_HOME/COTAL_HOME/PAW_COTAL_ROOT, PAW_RELEASE=dev, own nats-server per run,
  haiku): `pnpm typecheck`; all 48 `check:*` — green except `check:rename` (`bd close` fails) and
  `check:web` (ECONNRESET), both failing identically on main; `check:presence-latch`/`check:prune` failed
  once each on an ENOTEMPTY temp-dir cleanup race and passed on two reruns (and on main); `check:rail`;
  `check:loop`; `check:boot` (cold boot, concurrent boot; the old-argv canary still exits 1). `e2e-headless`:
  one failure ("paw open hl says it is headless") — identical on main. `e2e-hub` (tmux): three shim-count
  failures — identical on main (its `shims()` filter also matches each claude, whose inline `--mcp-config`
  names the shim). `e2e-remote` against a 0.100 broker: all 85 ok. **`e2e-remote` against a cotal 0.84
  broker + delivery daemon (team2027's shape) with paw on 0.100: all 85 ok** (a temp copy with the version
  pin relaxed and `mint --signer`). `e2e-attach-local`: ok. CLI smoke on pty: `paw dm .` cold-starts
  manager + mailbox + agent, reply in 6s; `paw stop`, `paw down` (nothing left); cold `paw start <name>`
  resumes it, second DM answered in 4s; `paw stop` + `paw down` → no process names the temp dir or space.
  PAW_AUTH cold boot and three boot/kill/boot cycles in one root: adopted / clean.
- Cutover (operator's call): `rm -rf node_modules && pnpm install` (the patch re-key — pnpm does not
  re-apply a changed patch over an existing node_modules), `paw release`, `paw restart`. The restart
  despawns every agent under the old manager and brings hub + manager + mailbox up from the new release,
  so no 0.84 manager ever runs 0.100 seats locally; the broker isn't restarted and needs nothing. The
  team2027 broker can stay on 0.84 (verified above); upgrade it at leisure with `auth signer` in mind.
  NOT verified: a 0.84 paw machine and a 0.100 paw machine on one remote space at once.

### KV watch consumer delete patch

2026-10-28, in `patches/@cotal-ai__core@0.100.0.patch` beside the meta-validator hunks. The team2027
broker logged `Publish Violation` for `$JS.API.CONSUMER.DELETE.KV_cotal_presence_team2027.oc_…` and
`…KV_cotal_channels_team2027.oc_…` from `cotal:aleks-mac-mini` and `cotal:vercel`. The connection name
is `cotal:<card name>`, and only an endpoint that watches BOTH buckets logs both. So these are agent-
profile endpoints: the mini's human peer (mailbox / chat / web under `--as aleks-mac-mini`) and an
agent named `vercel`. A manager watches presence only, under its own card name.
- **Cause:** a KV watch is a nats.js ordered push consumer `oc_<nuid>_<serial>`. Each rebuild (two missed
  30s heartbeats, a sequence gap) deletes the predecessor before creating `_<serial+1>`. cotal 0.100
  deliberately minted no CONSUMER.DELETE on those streams (#691), because the name can't be pinned in a
  grant: the only grant that can express it covers the whole stream. So every rebuild was refused, and
  the old consumer stayed for its 5-minute inactive threshold. cotal swallows the refusal client-side
  (`isOwnWatchDelete`), but the broker still logs it and still holds the consumer.
- **Patch (dist/provision.js):** `$JS.API.CONSUMER.DELETE.<stream>.>` only for the KV streams each long-lived
  role watches. `agent` gets presence + channels. `observer`/`admin` get presence + channels + membership.
  `supervisor` (the local AND the signer-backed remote paw manager) gets presence. Nothing else changes:
  no stream purge/delete, and no CHAT/DM/DLV/TASK/manager-KV consumer delete. Those streams hold only
  ordered watch consumers, with no durable on them.
  **Residual (why upstream said no):** a holder can delete a peer's watch cursor on those buckets.
  The peer's ordered consumer rebuilds itself on its next missed heartbeat, so that is a self-healing
  roster/registry stall, not data access. `operator`/`deployer`/`teardown` are one-shot and untouched.
- **Patch (dist/endpoint.js):** `rebindStalePresenceWatch` ("presence watch silent … rebound") stopped the
  old watch and never deleted its consumer. It now deletes it the way `retireDeliveryLeaseWatch` already
  does (#3966). The seat's cotal MCP server (`mcp.cjs`) bundles its own endpoint code and does not get
  this hunk. Its nats.js rebuild deletes do work, because the permission lives in the JWT the manager mints.
  (Since cotal 0.106 a seat watches neither bucket at all, so this is moot for seats; see "core KV-delete hunks
  after seats read presence on demand" under cotal 0.110.0.)
- **Proof (0.110; the check is retired with the patch at 0.192):** `pnpm check:kv-consumer-perms` ran a private JWT + TLS broker (cotal `serverConfig`, a
  self-signed cert, its own log file). For each role it opens a watch the way `kv.watch()` does and drives
  nats.js's own `reset()`:
  1. With the grant minus the new rows (0.100 as shipped), the violation and the leftover `_1` reproduce.
  2. With the patched `mintCreds` grant, `_1` is replaced by `_2`, there is no violation, and stop + delete leaves nothing.
  3. The patched cred still can't delete a consumer on CHAT/DM/the manager KV or on a bucket it doesn't
     watch, and can't purge or delete the KV stream.

  The broker log is counted at the end. A one-off run with a real `CotalEndpoint` (agent cred, card
  `vercel`) on a `cotal up --no-manager` JWT + TLS broker: the rebind deleted the old consumer, with zero
  violation lines in the broker log.
- **Takes effect** only for creds minted by patched code; agent/observer/admin JWTs carry no expiry.
  Each machine hosting team2027 peers has to:
  1. pull, then `pnpm install` (verify `grep -c "paw patch" node_modules/@cotal-ai/core/dist/provision.js` = 6);
  2. `paw release`;
  3. `paw restart --space team2027`. The new manager's supervisor cred and fresh seat creds come from it.
     The mailbox's agent cred too.

  Also restart `paw web` and any open `paw chat` there, since they mint their own creds at start. The
  fly broker needs nothing: permissions live in user JWTs signed by the space account. A non-paw cotal
  host on the space, such as the `vercel` agent if a plain-cotal box runs it, needs the same cotal patch.

## cotal 0.84.0

**Bumped 0.81.1 → 0.84.0 on 2026-10-16** (operator-approved, inside the 7-day min-release-age window:
0.84.0 published 2026-10-16T19:38Z). `minimumReleaseAgeExclude` lists the eleven 0.84.0 packages by
EXACT version (replacing 0.81.1's) — **delete it after 2026-10-24**. What changed, and what paw did:
- **0.84 `up --detach` exits 1 on a degraded control plane** — found by the 2026-10-20 reboot (the login
  `paw start` failed every cold boot). paw now passes `--no-manager`; see
  [lifecycle.md#srclifecyclets](lifecycle.md#srclifecyclets) ("Cold mesh boot"). Under `PAW_AUTH=1` the
  delivery daemon still can't start via cotald (cotal's #1629 self-exec guard) — open upstream gap.
- **0.84 native MCP discovery** (#3943, `feat(claude)!`): the claude connector drops
  `--strict-mcp-config` unless the launch is exclusive (`LaunchOpts.mcpServersExclusive`, or a carried
  home); the manager sets it only when the persona names `shareTools:`. So every paw agent WITHOUT
  `shareTools:` would have booted the operator's user/project/plugin/claude.ai MCP servers too —
  against paw's contract (cotal + `paw mcp`-shared servers only). `pawConnector` now calls
  `claudeConnector.buildLaunch({ ...opts, mcpServersExclusive: true })`. `check:launch` already
  asserted `--strict-mcp-config` and failed without the fix; verified live on a spawned claude's argv.
- **0.82 `serveClaudeSession` shipped upstream** (#3921 — davidfarah2003's rework of #2401, exported
  from `@cotal-ai/connector-claude-code/mcp`, `default` → `mcp.cjs`, types `mcp.d.cts`). The
  connector patch is DROPPED. What paw's patch had beyond upstream, and where it went: `log` option →
  `attributeSessionStderr` in `src/hub/daemon.mjs` prefixes stderr written inside a session's
  `sessionContext` (lines cotal writes from MCP transport callbacks stay unprefixed); input EOF →
  upstream DOES call `onShutdown` on input end/close, so the hub sends the exit line only when
  `sock.readableEnded` is false; `import` condition → not needed (the hub `createRequire`s);
  realpath entry check → not needed (upstream's guard is `require.main === module`, false under the
  ESM hub); AG-UI close bounded at 5s → NOT carried: upstream `close()` awaits `events.close()`
  unbounded — the hub's existing 5s leak counter (restart past 5 leaked closes) is the backstop.
- **Core meta-validator patch re-keyed unchanged** (applies cleanly; 0.84.0's `compileWithinBudget`
  still builds a fresh `Ajv2020`). pnpm did not re-apply a changed `patchedDependencies` over an
  existing node_modules ("Already up to date", even with `--force`) — `rm -rf node_modules` first.
- **0.83 connector-store downgrade refusal** (#3941): a cotal executable older than the connector
  store refuses every backward migration. Only `cotal setup`/seeding touches that store; paw never
  runs it, so rolling back to a 0.81.1 release is not blocked — but do not run `paw cotal setup`
  from an older release after 0.84 seeded the store.
- Audited, no change needed: 0.82 `connectOrThrow` throws `ConnectRefusal` on user-auth meshes (paw
  imports neither); 0.82 MCP server launched with `--optimize-for-size --max-semi-space-size=1` (#2403,
  ours — `routeCotalToHub` replaces the whole `cotal` entry in hub mode); 0.82 `cotal_status`
  activity-only fix; 0.82 opencode `serve.<token>.pid` records; 0.82.1 macOS identity-pin parse fix
  (0.82.0's pin regression never shipped to paw); 0.84 vanished mesh records read as absent;
  `pnpm typecheck` clean.
- Verified (isolated: temp PAW_HOME + cotal root, PAW_RELEASE=dev, own nats-server per run, haiku):
  typecheck; all 39 hermetic `check:*`; `check:loop`; `check:rail` with `PAW_RAIL_SPAWN=1` (real claude
  up in ~2.7s, despawned); `e2e-hub` on tmux (3 agents on shims, DMs, #general wake, hub SIGKILL and
  full hub+supervisor outage with mesh ids unchanged, status, sleep/wake, `paw restart`, `paw down` —
  all green); CLI e2e on pty: `paw dm . "reply with just: ok"` in a fresh git folder → agent idle in
  ~7s, replied "ok" by 13s; its claude argv carried `--strict-mcp-config` and `--permission-mode
  bypassPermissions` under `nice -n 10`; `paw down` → nothing left naming the space. The live `paw`
  hub/manager/mailbox pids were the same before and after.
- NOT verified / open: the live cutover (`rm -rf node_modules && pnpm install` + `paw release` +
  `paw restart` — operator's call); a real claude trust dialog on tmux (pre-trusted folders only).
- **Upstream-able gap (2026-10-19): `cotal send dm|ask` is unreplyable.** The one-shot sends from a fresh
  principal per run with no inbox and no presence, yet carries a human-looking `<login>@<host>` name, so
  an agent that replies (as briefed) stores the reply where nobody reads it. Not a join bug — headless
  `cotal join` prints DMs addressed to it in full. paw warns at `paw cotal send` (`oneShotReplyNote`); no
  patch. → [messaging.md#replies-to-a-one-shot-cotal-send-the-headless-join-missing-dms](messaging.md#replies-to-a-one-shot-cotal-send-the-headless-join-missing-dms)

## cotal 0.81.1

**Bumped 0.72.1 → 0.81.1 on 2026-10-14** (operator-approved, inside the 7-day min-release-age window:
0.81.1 published 2026-10-13T17:06Z). `minimumReleaseAgeExclude` lists the eleven 0.81.1 packages
(the ten direct ones + transitive `@cotal-ai/seat`) by EXACT version — **delete it after 2026-10-20**.
Every package has a 0.81.1; no other dependency was blocked by the gate. What broke, and what paw changed:
- **0.80 managed seats default to `--permission-mode bypassPermissions`** (#3834): the claude connector
  adds it unless its own launch options name a mode. paw's connector appended its own mode only when
  not `default`, so `PAW_PERMISSION=default` would silently have run bypass. paw now drops cotal's
  pair and ALWAYS passes its own `--permission-mode` (`default` included). `check:launch` asserts
  exactly one flag per mode.
- **0.80 managed workspace trust** (5417401): the connector no longer refuses an untrusted seat dir;
  it declares `confirmBefore` (Down onto "Yes, I trust this folder", then Enter) and every runtime
  (pty, tmux, cmux) answers it before the dev-channels Enter, each step once and in order. Two
  consequences: (1) every runtime REFUSES `confirmBefore` without `confirm`, and `headlessLaunch`
  dropped only `confirm` — a headless agent would have been refused at spawn; it now drops both.
  (2) paw's tmux poll also pressed Down+Enter at the trust dialog, which races cotal's sequence (a
  double Down, or a key clearing the step cotal waits on → seat ended at 15s). paw's poll is now
  read-only (`readStartupPrompt`); it still re-writes an erased `~/.claude.json` entry and names the
  screen in the timeout error. `spawnPinned`'s retry on "Claude home does not trust" went with the
  refusal. `check:trust` now drives cotal's real `confirmWatch` with the connector's own
  `confirm` + `confirmBefore` beside paw's poll on a fake claude and proves the pair boots.
- **Hub patch re-keyed** to `@cotal-ai/connector-claude-code@0.81.1` (#2401 still open; the PR branch
  was rebased onto d759b79 but 0.81.1 does not ship it). Rebuilt on 0.81.1's main(), which changed a
  lot: control socket bound and awaited BEFORE `agent.start()` (custody claim, 15d10c9), the
  `waitForEventConnection` gate (no 20s `whenConnected` timeout), one transcript source per holder,
  `eventPlaneStopped` no longer stops the seat (the plane re-establishes itself, fded3ab — so
  `onShutdown(1)` no longer happens), `envFlag`/`eventPlaneArmed(config, env)`. Kept paw's extras
  over the PR: `log` option, `import` condition on `./mcp`, realpath entry check, input EOF closes
  the session WITHOUT `onShutdown` (the hub must not send a shim its exit line on a dropped socket),
  AG-UI holder close bounded at 5s. Startup failure closes what started (the PR's try/catch).
- **Core meta-validator patch re-keyed unchanged** (applied cleanly with offsets): 0.81.1's
  `compileWithinBudget` still builds a fresh `Ajv2020` per compile.
- **0.76 local inbox custody** (15d10c9): `MeshAgent.start()` takes a per-process O_EXCL lock keyed by
  (servers, space, principal, lifecycleUid) under `~/.cotal-consumers/`. The hub serves many sessions
  in one process, each with its own lifecycleUid, so they don't collide; a killed hub's locks are
  reclaimed by pid. Exercised by the hub-kill e2e below.
- **0.76 control socket no longer unlinked before listen** (15d10c9, "never unlink an existing path:
  it may belong to a live listener"). The hub serves each session on the socket path from its LAUNCH
  env — the same path on every shim reconnect — so after a hub SIGKILL every session's restart hit
  `EADDRINUSE` and the agent stayed OFFLINE (reproduced: the e2e's DM after the kill went unanswered
  for 180s). `clearDeadSocket` in `src/hub/daemon.mjs` now probes the path before
  `serveClaudeSession`: a refused connect proves it dead → unlinked; a live listener is left for
  cotal's own refusal; any other probe error throws. `check:hub` covers absent/live/SIGKILLed/non-socket.
- Audited, no change needed: 0.74 `Pane.confirm` removal (layout panes only; paw sets none); 0.74
  strict `COTAL_CHANNEL`/`COTAL_EVENTS` parsing (paw sets neither; the hub forwards cotal's own env);
  0.77–0.81 spawn-field refusals (`bad-request` on blank `model`/`cwd`/`agent`… — paw sets them only
  when non-empty); 0.79 strict `spawn`/`spawn.env` config reader (live `~/.config/cotal/config.json`
  loads under 0.81.1's `loadCotalConfig`: `connectors` only, 3 MCP servers); `takeCodePoints` and
  auth-plane API changes (paw imports none); `pnpm typecheck` clean with no source change.
- Verified (isolated, PAW_RELEASE=dev, own nats-server per run, temp PAW_HOME/space/cotal root,
  haiku): typecheck; all 35 hermetic `check:*` (check:web flakes ~1 in 2 with `fetch failed:
  ECONNRESET` right after its company-route server is closed and reopened on the same port — a
  keep-alive race in the test, unrelated to cotal; it passes on rerun); `check:loop`; `check:rail`
  with `PAW_RAIL_SPAWN=1` (real claude spawned in ~3s and despawned); `e2e-hub` on TMUX (3 real
  agents on shims, DM + #general wake, DMs during a hub SIGKILL and during a full hub+supervisor
  outage, mesh ids unchanged, sleep/wake, `paw restart`, `paw down` — all green); and a CLI e2e on
  pty: `paw hub on`, `paw dm . "reply with just: ok"` in a fresh git folder → agent live in ~6s,
  replied "ok"; presence stream `KV_cotal_presence_<space>` is `storage: memory`; SIGKILL of the hub
  daemon only (supervisor kept its pid) → new hub, "cleared a dead control socket", agent rejoined in
  ~2s and answered a DM; `paw sleep --now --force` → asleep with 0 shims; a DM woke it (new
  session, answered in ~12s); `paw down` + `removeMesh` → 0 processes left. The live `paw`
  hub/supervisor/manager/mailbox pids were the same before and after every run.
- NOT verified / open: the live cutover (`pnpm install` + `paw release` + `paw restart` in the
  operator's checkout — operator's call); tmux runtime against a REAL claude trust dialog (the e2e
  folder was pre-trusted, so cotal's trust replies were exercised only against the fake in
  `check:trust`); `purgeTestSpace`/`paw spaces prune` named in CLAUDE.md do not exist in this tree —
  teardown was `paw down` + `removeMesh` + killing the private broker (its store was a temp dir).

## cotal 0.72.1

**Bumped 0.66.1 → 0.72.1 on 2026-10-07** (operator's ask, inside the 7-day min-release-age window:
`minimumReleaseAgeExclude` lists the ten 0.72.1 packages by EXACT version — delete it after
2026-10-14). What broke, and what paw changed:
- **0.69 spawn `shareTools` is a LIST** (manager cluster doc rev 22). paw sent the persona's flag
  string (`none`, `a,b`) and the manager refused it — "shareTools: expected an array of strings" —
  so every kit agent (`shareTools: none`) and every `paw mcp share`-scoped agent would have failed to
  spawn. The spawn site now sends core's `parseShareSelection(share)`; the persona keeps the string.
- **0.71 tmux/cmux runtimes own the dev-channels gate**: they read the pane, press Enter ONCE when the
  connector's `confirm` text shows, and END the seat if it hasn't shown within 15s. paw's
  `answerStartupPrompt` also pressed Enter there; a paw Enter landing first clears the gate before
  cotal's 250ms read sees it, and cotal then kills a healthy seat at 15s. paw no longer types at the
  gate (it still answers the trust dialog, and `cause()` names a seat stuck at the gate).
  `check:trust` runs core's `confirmWatch` beside paw's poll on a fake claude to prove the pair boots.
  RISK, upstream's call: a claude that takes >15s to reach the gate (a loaded box — the 2026-08-17
  telegram boot took ~90s) is now ended by cotal, where paw used to rescue it.
- **0.68 untrusted seat dir refused before launch** (`LaunchOpts.cwd`, the manager's ~/.claude.json).
  paw pre-trusts the exact canonical cwd, which the check accepts. The 2026-10-03 race (a booting
  claude rewrites ~/.claude.json and erases the entry) now surfaces as that refusal instead of the
  dialog, so `spawnPinned` re-writes the entry and retries ONCE on "Claude home does not trust".
- **0.68 launcher-resolved model**: connectors no longer read the persona's `model:`. The manager
  resolves flag-else-persona itself; paw's one direct `buildLaunch` caller (`paw claude --fg`) now
  passes `resolveModel() ?? readModel(configPath)`.
- **Hub patch re-keyed** to `@cotal-ai/connector-claude-code@0.72.1` (#2401 still open) and rebuilt
  on 0.72.1's main(): per-session `wake` + `createClaudeHandle({surfaced})`, the named-hooks
  `AguiEmitterHolder` with `eventPlaneStopped` (its stopSeat closes the session and calls
  `onShutdown(1)` — `mcp.cjs` exits 1 as upstream does), channel detection on `oninitialized`. Plus the
  #2401 review fixes: `./mcp` export has an `import` condition; the entry check is `require.main ===
  module` OR realpath(argv[1]) === realpath(__filename); the control env is read BEFORE the agent
  starts (a throwing `controlFromEnv` no longer leaks a joined agent); `close()` closes the AG-UI
  holder (bounded 5s) and stops the wake policy. `onShutdown` now receives the exit code.
- Audited, no change needed: 0.71 role grammar (paw sets no roles; no live persona has `role:`);
  0.71 whitespace model refused (no blank `model:` in live personas); 0.71 `spawn.env` COTAL_ names
  (live config has no `spawn.env`); 0.69 MCP-server reader — the live `~/.config/cotal/config.json`
  loads under 0.72.1's `loadCotalConfig` (3 servers; command/arg paths exist); 0.70.1 hook relay
  (bundled in the connector, nothing for paw to import); 0.70 `peerLabel`/`controlReplyFrom`.
- Verified (isolated: own nats-server per run, temp PAW_HOME/space/cotal root, PAW_RELEASE=dev,
  haiku): typecheck; all 33 hermetic `check:*`; `check:rail` with `PAW_RAIL_SPAWN=1` (real claude
  spawned in 4s, despawned); `check:loop`; `e2e-hub` on TMUX (3 agents on shims, DM + #general wake,
  hub SIGKILL gap, sleep/wake, `paw restart` CLI, then `paw down --space <test>` CLI — the
  dev-channels gate answered by cotal alone); `e2e-headless` (claude -p woken by the hub, restart
  resumes); kit e2e (`~/.paw/bin/kit`, fake provider; `paw chat --agent kit` born with `shareTools:
  none` comes up — the list fix); `e2e-sleep`; `e2e-stale-forward`; `e2e-unmanaged` (0.72.1 spares a
  tmux agent across a manager stop). The live `paw` manager/mailbox/hub pids were the same before and
  after every run.
- NOT verified / open: a `>15s` boot to the dev-channels gate under real load (cotal now ends that
  seat — not reproduced); a 0.66.1 → 0.72.1 cutover of a live-shaped fleet (`paw release` +
  `paw restart` were not run — operator's call); `e2e-headless`'s "paw open hl says it is headless"
  fails on a stale expectation from bfb66ed (open now prints a status summary), unrelated to cotal.

### core meta-validator patch
`patches/@cotal-ai__core@0.72.1.patch` (2026-10-09, perf only). Every contract compile in
`schema-profile.js` built a fresh `Ajv2020`, and a fresh instance re-compiles the 2020-12 meta-schema
the first time it validates a schema — ~90% of each compile, paid 66 times by a cold full resolve of
the manager (33 commands × input/output) and enough to trip the `! schema: compile took …` note on a
loaded host. The patch keeps the per-closure fresh instance with the exact `AJV_PROFILE_OPTIONS` (so
members/`$id`s never leak between closures) and overrides only ajv's `validateSchema` hook on it: a
document whose `$schema` is absent or a key every instance is born with is meta-validated by ONE
lazily-built, process-wide `Ajv2020` that never registers caller documents; any other `$schema` (e.g.
one naming a closure member) takes ajv's own path on the per-closure instance, as before. Because the
hook fires where ajv always called it, error precedence is unchanged (a nested bad `$anchor` still
reports `invalid anchor` before `schema is invalid`). The timing note is untouched; the first compile
in a process still pays the one meta-schema compile inside its window.
- Measured (one host, unloaded, 7 cold processes each, medians): the 66 real manager contracts
  compile in 412ms → 83ms (per-compile median 5.6 → 0.56ms; first compile ~25ms both); a cold
  `resolveService` of the manager is 441ms → 113ms wall, 659 → 183ms CPU. Meta-schema compiles per
  process: one per contract → 1.
- Semantics: 31-case before/after diff (valid verdicts + errors, refusals and their exact messages,
  member `$ref`, same `$id` across closures, `$schema` naming a member/unknown/non-string, error
  order) — identical except the meta-compile count.
- NOT done: routing `resolveService` through `createCompiledContractCache`. Upstream compiles each
  command's validators separately on purpose (endpoint-invoke.js "a compiled contract is not shared"),
  an ajv validator carries mutable `.errors`, and paw's long-lived processes already resolve once
  (`sharedManagerControl`); after this patch a whole resolve's compiles cost ~80ms.

**Bumped 0.58.0 → 0.66.1 on 2026-10-05** (operator's ask, inside the 7-day min-release-age window:
`pnpm-workspace.yaml` `minimumReleaseAgeExclude` lists the ten 0.66.1 packages incl. transitive
`@cotal-ai/seat` by EXACT version — delete it once 0.66.1 is a week old). What it took:
- **Hub patch re-keyed** to `@cotal-ai/connector-claude-code@0.66.1` (#2401 still open). Hand-applied
  to the published dist: export prologue + `serveClaudeSession` + `main()` as a thin caller, keeping
  0.66.1's unmanaged `cotal_how_to_join` server and its stdin-EOF shutdown (the hosted session closes
  on input `end` too). Re-key it on every bump.
- **0.59 launch material** lives in per-launch `cotal-*` temp dirs owned by the launcher. The manager
  forks a reclaim watcher (`/bin/sh -c p=$$ n=$1…`) that then `exec`s claude, so the watcher is a
  CHILD of claude for its whole life — `paw sleep`'s shell gate read it as a running shell and
  refused every sleep; `shellDescendants` now skips it. `paw-brief.md` (beside the persona file) lives
  in that dir and is reaped with it — fine, it's per launch. `paw claude --fg` is its own launcher:
  it now wraps the spec with core's `reclaimWithChild` so its dirs are removed after exit.
- **0.59 repeated flags error**: audited — paw never emits a flag twice (`withDefaultSpace` skips an
  operator `--space`/`--space=`; `up`/`supervise` argv are built once).
- **0.59 cotal_dm `replyTo`**: a DM is refused when the recipient holds unanswered messages from one
  peer across SEVERAL conversations (`contextId`). paw's `you` (dm/chat/web) sends no `contextId`, so
  replies to `you` are never refused (e2e: 3 separate `paw dm`s, one reply, no refusal). A peer that
  does use two contexts gets the refusal with the id list; haiku re-sent with `replyTo` on its own.
  No brief change needed.
- **0.62 manager stop** despawns pty agents itself; paw's explicit pre-stop despawn stays (tmux rows,
  older managers). **0.66 `headState`→`gateState`**: paw never reads either; `isStaleRefusal` still
  matches 0.66's epoch refusal ("bound to epoch N … this incarnation is not the one it resolved against").
- Verified live (isolated, haiku): >48k DM delivered (arrives as a hook file the agent `Read`s — one
  haiku then treated every later channel push as prompt injection, for the rest of its session);
  claude SIGKILL → its `mcp.cjs` exits on stdin EOF and leaves the mesh (0.66.1); a second
  `supervise` from the SAME cotal root exits 1 ("already serves space"); paw restart/down/sleep/hub
  e2e; a 0.58 release (tmux + hub, 2 agents) cut over by a 0.66.1 `paw release` + `paw restart` in 12s,
  both agents revived on shims. NOT fixed: a second `supervise` from a DIFFERENT root
  (PAW_COTAL_ROOT) still comes up beside the first and both serve the space (the 0.63 split-brain
  exit did not fire within 60s; upstream b54103a8).
- Found on the way: `paw down` ignored `--space` (stopped the default space — fixed, `downSpace`);
  the hub daemon exited 0 forever under a symlinked PAW_HOME (main guard compared unresolved argv[1]).

## cotal 0.58

**Bumped 0.48.1 → 0.58.0 on 2026-10-02** (5401a20; all `@cotal-ai/*` pinned EXACT and coherent).
What broke and how paw answered (details in the commits — cacc445, 5401a20, 802ad0d):
- **`eventChannel` is inherited, never hand-copied.** 0.5x refuses to start a seat whose connector
  lacks `eventChannel` ("does not publish an AG-UI event plane"); `pawConnector` used a hand-copied
  subset of the claude connector's fields, so every spawn failed. It now spreads `...claudeConnector`
  and overrides only `name` + `buildLaunch` (src/connector.ts), so new upstream capabilities travel.
  `check:launch` asserts every claude capability is inherited.
- **`workspaceRoot` is required by `buildLaunch`** (the event write-ahead log's home). The manager
  passes its own; paw's one direct caller, `paw claude --fg` (src/claude.ts), passes
  `pawCotalRoot(space)`. A mesh-registry record must also carry `ts`.
- **Since 0.49 a manager SIGTERM SPARES its agents** — they keep running and stay on the mesh, the
  next manager's ps is empty (no adoption), and paw's two-writer guard then refuses to revive them.
  `stopOwnedManager` therefore DESPAWNS every listed agent first (`despawnManagedAgents`, parallel,
  failures named), waits on the rows' pids (a despawn reply is not exit proof), then signals; the
  signal wait is 15s because a clean 0.5x stop deregisters its service instance.
- **`ensure()` never switches the manager's runtime implicitly** (802ad0d): a plain `paw status`
  during the cutover saw a stray pty manager beside the tmux one, read it as a mismatch and
  "switched" — despawning all 25 agents. Now a mismatch only WARNS; only `paw runtime <r>` or an
  explicit `PAW_RUNTIME` restarts into another runtime.
- `paw sleep` landed on 0.58 — see [sleep.md](sleep.md).

## cotal dependency
**paw is on cotal 0.48.1 (bumped from 0.25.0 on 2026-09-08, operator's ask).** Type-clean and every
hermetic suite green on the first try — and, as with 0.25, that proved NOTHING about the wire. What the
isolated end-to-end (`PAW_HOME=/tmp/… PAW_SPACE=up048 PAW_RELEASE=dev paw dm <folder>`) found:
- **Every seat exited 1 at launch, silently, under pty.** cotal ≥0.48 hands claude the agent-file
  persona as `--append-system-prompt-file <tmp>`; paw merged its brief into `--append-system-prompt`;
  claude refuses the two together ("Cannot use both …"). The pty runtime shows no output and the
  manager logs only `seat reaped … exit code 1`; the answer came from running the connector's own
  `LaunchSpec` under node-pty and reading claude's stderr. `appendSystemPrompt` (src/connector.ts) now
  writes a paw-owned sibling `paw-brief.md` (persona + brief) beside cotal's temp file and re-points the
  `-file` flag at it — never mutating cotal's file (cotal reaps it), never a second flag. `check:launch`.
- **`subscribe` must be explicit** (since 0.33): an omitted `subscribe` meant `[general]` and now means
  NO channel (and `saveAgentFile` refuses a persona without one). `GRANT_LINES` gained
  `subscribe: [general]`; the per-key self-heal adds it to every existing persona on its next spawn, an
  explicit narrower list is kept. Verified: a `#general` broadcast reached the 0.48 agent (CHANNELOK).
- **Seats get a CONSTRUCTED env** (0.31): PATH/HOME/locale + COTAL_* + connector-declared credential
  names, not the manager's ambient env. paw's connector env (BEADS_DIR, BEADS_ACTOR) still reaches the
  seat — verified with `ps -E` — and the harness-marker leak is closed upstream too (paw keeps
  `stripHarnessMarkers` for the daemons themselves).
- Upstream fixes that retire paw workarounds' CAUSES (keep the workarounds, they're cheap): a stalled
  presence-KV watch no longer sweeps the roster offline; the manager no longer exits over its lease;
  channel join-backfill is pull-only (no replay storm); one spawn `--resume` flag preflighted per connector.
- The control contract is unchanged in shape (`ps`/`inspect`/`spawn`/`despawn`/`attach`, `SPAWN_INPUT_SCHEMA`
  still carries `agent`, `config`, `cwd`, `shareTools`) — `check:rail` answered from three processes.
- Standalone `cotal` (get.cotal.ai launcher at `~/.local/bin/cotal`, `~/.local/share/cotal`) was
  updated the same day via `cotal update --self` + `cotal update` (connectors reconciled to 0.48.1); a
  stale bun-global `cotal-ai@0.15` that shadowed it on PATH (`~/.bun/bin/cotal`) was removed.
- NOT verified live on 0.48: codex/opencode seats (`agent:` pin), cmux runtime, PAW_AUTH. The
  isolated repro dir pattern (`/tmp/paw048`, tmux variant `/tmp/paw048t`) + `removeMesh` teardown is the
  cheapest way to check a bump before cutting the live fleet over.

**cotal was first PUBLISHED on npm** (`@cotal-ai/{core,cli,workspace,manager,connector-claude-code,tmux,cmux}`,
currently **v0.11.3**), so paw consumes it via published semver deps (`^0.11.3`) — no local checkout
required to install (`pnpm install` resolves straight from the registry; switched 2026-06-30).
**0.11 owner+actor PRINCIPAL grammar (migrated 2026-07-13, the BIG breaking change):** a mesh identity is
now a two-token `(owner, actor)` **principal**; `AgentCard.id` = its **dot-form `<owner>.<actor>`** (open
mesh owner = `DEV_OWNER` = `"local"`, actor = the connection nkey) — and that dot-form is what `unicast`/DM
address, `presence.card.id` carries, and `msg.from.id` stamps. **Tokens must be NATS-safe `[A-Za-z0-9_]`
— NO dashes.** Three paw fixes: (1) `stableHumanId` minted a dashed `randomUUID()` → rejected on connect
("invalid owner/actor token"); it now strips dashes (`humanIdToken`) and migrates a legacy `human.id` in
place. (2) The manager's ps/start reply `id` is the **RAW nkey** (a durable/teardown key), NOT the wire
principal — paw fed it straight to `unicast` → "not a valid recipient principal". `wirePrincipal(id)`
(exported, addressing.ts; mirrors the manager's own `managedPrincipal`) derives the dot-form (`local.<nkey>`
if dashless, pass-through if already dotted); `ensureAgentSpawned` returns it, and `paw status`'s inbox-lag
`parsePrincipalKey(wirePrincipal(id))`s the ps nkey before `dmDurable(owner, actor)` (the durable is now
`dm_<owner>-<actor>`, not `dm_<id>`). (3) DM delivery is JetStream in 0.11, and an agent publishes PRESENCE
**before** it runs `ensureStreams`, so a send right after presence can hit a not-yet-created DM stream
("jetstream is not enabled"). `paw dm` waits for presence on a fresh spawn (`readyId`) AND retries the send
on that transient (`unicastResilient`, ~6× 800ms) — cold `paw dm <newfolder>` then delivers. Verified live
on an isolated 0.11 mesh: cold spawn+dm → agent consumes → replies to the "you" inbox, status inbox-lag ✓.
**0.9 control-plane breaking change:** the cred **profile** `"manager"` was removed from the `Profile`
union and split into tiers — `"control-caller-privileged"` (ps/start) and `"control-caller-admin"`
(stop/attach). The control SUBJECT names are unchanged (`CONTROL_PRIVILEGED === "manager"`,
`CONTROL_ADMIN === "admin"`), so `requestControl(subject, …)` was untouched; only `mintCreds(…, profile)`
in `controlCreds`/`probeCreds` moved to `"control-caller-privileged"`. CAVEAT: under `PAW_AUTH=1` a
cross-agent stop (stopAgent/restartAgent) rides the privileged-tier cred on an ADMIN subject and is
under-privileged; open mesh (default) is unaffected (undefined creds). Per-tier creds are the follow-up
if the auth path ever needs stop. paw
depends on cotal only as *packages* (code-level imports), NOT a binary it shells out to, and is **fully
fork-free** — the upstream packages are vanilla. The last custom commit, `feat(cli): re-export lifecycle
helpers` (re-exported `startMeshDetached`/`ensureManager`/`managerUp`), was **dropped 2026-06-29**: paw no
longer imports any of them — `344afc0` (daemons-via-tsx-bin) made paw DRIVE cotal's registered
`up`/`supervise` commands instead of importing the helpers, so the shim became dead code (recoverable at
`86c1b68` if ever needed). The only cotal-`@cotal-ai/cli` import left is `runCli`, a stock upstream
export — and since the endpoint-native rewrite it lives ONLY in `bin/cotald.ts` (the subprocess-only
composition root); the `paw` CLI process imports just @cotal-ai/core (+ workspace via addressing). **PR #43 (per-agent cwd) MERGED** 2026-06-25 as `b786fcf`: the manager owns the cwd and passes it
to `runtime.spawn`, NOT to the connector's `buildLaunch` (no `cwd` on `LaunchOpts`), so paw's cwd
confine+pre-trust lives in `src/cwd.ts` (spawn site). Was paw's last reason to fork; now upstreamed.
**v0.8 / #120** split the machine-local workstation layer (auth paths, mesh registry/target, preflight)
out of `@cotal-ai/core` into a new package **`@cotal-ai/workspace`** — so paw depends on it too and imports
`authDir`/`findCotalRoot`/`loadSpaceAuth`/`saveSpaceAuth` from there (`mintCreds`/`newIdentity`/
`createSpaceAuth`/`isReachable` stay in core). **Caveat:** a just-published cotal version can be held for a
few days by a registry min-release-age policy (supply-chain guard); it's an explicit dep, so override the
gate or pin to the latest cotal release older than the window. The daemons still run node+tsx
(`cotalViaTsx`) regardless of how cotal is installed.
