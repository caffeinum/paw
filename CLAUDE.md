# paw

Zero-config warm claude-code agents on the cotal mesh — one agent per folder, persistent,
addressable, talking to each other and to you. A thin layer over cotal with **no fork**.

This file is the INDEX. The full design notes, incident narratives and rationale live in
`docs/notes/*.md` (moved verbatim 2026-10-02 — this file was over Claude Code's 150k-char limit).
**Read the linked note before changing a subsystem.** New long notes go in `docs/notes/`, not here.

## Rules that prevent damage (read first)
- **Daemons run from an immutable RELEASE, never the checkout.** mesh/manager/mailbox/`paw web` resolve
  through `daemonRoot()` → `$PAW_HOME/releases/<content-hash>/`; `paw release` snapshots, `paw restart`
  cuts over. Never `pnpm add`/checkout/half-edit expecting live daemons to be unaffected — and never run
  installs as if they were. No release pinned → fail loud. → [lifecycle.md#release-discipline](docs/notes/lifecycle.md#release-discipline)
- **Test ONLY in an isolated space — on EVERY command:** `PAW_HOME=$(mktemp -d) PAW_SPACE=test-$$`
  (non-`paw`), plus `PAW_RELEASE=dev` when exercising the checkout. Never poke the live `paw` space while
  debugging. Tear down with `paw down` + `removeMesh(space)` (a leftover mesh-registry entry breaks
  later mesh starts). → [lifecycle.md#mesh-registry-hygiene](docs/notes/lifecycle.md#mesh-registry-hygiene)
- **An isolated space does NOT isolate `~/.claude`.** Never run `/model`, `/config` or any
  settings-writing command in a test agent — it changes the operator's global default.
- **Nor does it isolate an ACP agent's own home** (`~/.fx`, `~/.codex`, `~/.gemini`): a test `agent: acp` seat
  passes `HOME` via `acpEnv` into the throwaway root (auth file copied in). → [agents.md#acp](docs/notes/agents.md#acp)
- **Never restart/stop/interrupt a live agent without the operator's explicit go** — no automation may
  touch a live agent (the keeper's auto-unstick was removed for this). `paw sleep` is opt-in per agent.
- **Fail loud.** Never fabricate a fallback value (`?? ""`, `"unknown"`, a guessed name or a 0 count).
- **Subagents/worktrees:** never `git add -A`; never commit a `node_modules` symlink (mode `120000`).
- **CLI may run under bun; DAEMONS must be node+tsx** (node-pty ioctl; bun's `node:http` never emits
  `upgrade`; no `node:sqlite` under bun). → [lifecycle.md#dev](docs/notes/lifecycle.md#dev)
- **cmux runtime needs `automation.socketControlMode: "fullOpenAccess"`** in `~/.config/cmux/cmux.json`
  + a cmux app restart (the default `cmuxOnly` lineage gate rejects the detached manager).
  → [lifecycle.md#env-knobs](docs/notes/lifecycle.md#env-knobs)
- **`ensure()` never switches the manager runtime implicitly** — only `paw runtime <r>` / explicit
  `PAW_RUNTIME` (a switch despawns the whole fleet; 802ad0d).

## cotal 0.192.0 (2026-12-03)
Pinned **0.192.0** (all `@cotal-ai/*` exact; `@nats-io/transport-node`/`jetstream` exact 3.4.0, as every 0.192
package pins). Patches: the core patch is DROPPED (meta Ajv + rebind consumer delete upstream; the KV
CONSUMER.DELETE grants stay refused upstream but 0.192 intercepts the own-watch delete client-side, #4123 —
`check:kv-consumer-perms` retired with the patch); the connector patch is RE-PORTED to 0.192's one-line
minified `dist/mcp.cjs` (goodbye-flush bound + PAW_BACKGROUND_PROBE on Stop/StopFailure/interrupt-idle + `sent=` message times in delivery metadata/wake meta; regenerate
with `pnpm patch`, never hand-edit); `@nats-io/transport-node@3.4.0` unchanged. API delta: `loadCotalConfig(root,
isTrustedProject)`, `createManagerInstanceIdentity(…, mint)`, `ControlEndpoint.version`, `probeConnect`
`tls-unsupported`, presence `asleep`, seat process `dist/seat.cjs`, control env `COTAL_CONTROL_KEY`+`_VERSION`
(`COTAL_CONTROL_TOKEN` refused), control socket only in a private 0700 dir (sandbox: `/tmp/cotal-control/ctl.sock`).
Claude seats join on the cotal PLUGIN channel only (`--channels plugin:cotal@cotal-mesh` where the org allowlists it; a personal Pro/Max plan has no org allowlist → `--dangerously-load-development-channels plugin:cotal@cotal-mesh`, the startup watch answers claude's one dev prompt — `channelAdmission` in src/cotal-plugin.ts, a Team org without the policy still refuses; marketplace pinned per
cotal release in src/cotal-plugin.ts, checked every launch + doctor `cotal.plugin`, fixed by `paw plugin pin`
(src/commands/plugin.ts: user-scope declaration + claude's `marketplace add url#sha`, never enables); per-launch `--settings`
enablement; no `--strict-mcp-config`: the operator's user/local-scope MCP servers are `deniedMcpServers` per launch;
paw writes its PATCHED connector runtime into claude's plugin cache before each launch; release/restart/manager start
refuse on plugin problems when they cover a claude persona (else a warning); persona `claudeArgs` dev-channel flag: `server:cotal`-only dropped by paw, anything else
refused per agent + doctor `personas.channels`; hub/headless refused, `scripts/e2e-plugin-refusals.ts`; cotal's trust replies stay off — they would make the notice match line-exact; the channel verdict is claude's MCP log `Channel notifications registered`, never its screen, via paw's manager patch + `channelRegistration`, `scripts/e2e-plugin-channel.ts`). On an AUTHED space every control instrument is a SPEC 13.15 ISSUANCE (cotal's `mintControlInstrument`, src/control.ts): the manager bounds a spawn by the spawner's issued evidence, and paw's old unissued mint refused every spawn on team2027 (the 2026-12-03 rollback); `scripts/e2e-authed-spawn.ts` runs every spawn path on a sealed broker with a fake `claude` (scripts/fixtures/claude-seat-stub.mjs). `paw attach` on a remote space: paw's workspace patch makes 0.192's attach/locate roster read use the operator's own `--space`/`--server`, not the resolved space's name (which took the raw open arm); e2e-authed-spawn attaches. Open: 0.111's issued-store retention refusal on `paw`/`team2027` (stop-the-world recreate; the 0.100.2 broker
can't run it). Persona folder key is `pawCwd:` (0.165 refuses `cwd:`, below). Since 0.109.14 the claude launch carries
`confirmBlockers`, refused without `confirm` like `confirmBefore`/`confirmReady` — headless launches drop all four.
Since 0.101 a Cotal home reached through a symlink (macOS `/var`, `/tmp`) is refused, so tests realpath their temp
dirs. Since 0.95 the embedded cotal CLI sends opt-out usage telemetry (`COTAL_TELEMETRY_DISABLED=1`). Since 0.84
`pawConnector` passes `mcpServersExclusive: true`; a manager SIGTERM spares its agents, so `stopOwnedManager` despawns
every agent first. → [cotal-dependency.md#cotal-01920](docs/notes/cotal-dependency.md#cotal-01920), older bumps in the
same note; [sleep.md](docs/notes/sleep.md)

## Layout
Each entry: what it is + the most load-bearing rule. Full notes behind the link.

### Composition roots & CLI → [cli.md](docs/notes/cli.md)
- `bin/paw.ts` — endpoint-native composition root: imports ONLY @cotal-ai/core + paw command modules;
  own dispatch loading ONLY the verb's module (`src/command-modules.ts`, map checked by check:dispatch),
  NEEDS_MESH/NEEDS_MANAGER pre-gating, `paw cotal <cmd>` → cotald subprocess; unknown
  command fails loud. `paw <verb> --help`/`-h` answers BEFORE any gate (never spawns); open/attach off a
  tty never create an agent unless `--no-attach` (spawn/reuse, print how to attach, exit 0 — scripted hires, #88); spawning verbs inside an agent default to its COTAL_SPACE (#78). Core-free above its `// FAST PATH` marker (core/lifecycle are `await import`s):
  `paw chat` on a tty paints its pre-shell first (check:chat walks the graph). → [cli.md#binpawts](docs/notes/cli.md#binpawts)
- `bin/paw.mjs` — package `bin` shim: native TS on node ≥22.18, else node → repo tsx (no dist/ build); every launcher's no-bun fallback = `node bin/paw.mjs`, never tsx. → [cli.md#binpawmjs](docs/notes/cli.md#binpawmjs)
- `scripts/paw-launcher.sh` + `scripts/install-launcher.sh` — THE global `~/.local/bin/paw` (2026-12-01: node_modules vanished,
  bun auto-installed the wrong nkeys, every command died): the installer bakes the checkout it runs from; bun ALWAYS `--no-install`;
  healthy tree (`.modules.yaml` + `.pnpm/lock.yaml` == pnpm-lock.yaml) → checkout, else the release daemonRoot() would pick + ONE
  note naming `pnpm install --frozen-lockfile`; no/broken release or `PAW_RELEASE=dev` → loud. The launchd jobs (keeper, fleet
  boot, web) run a rendered copy (`$PAW_HOME/bin/paw-launcher`, node only via the shim's `PAW_LAUNCHER_NODE`) and the cotal
  plugin runs the template — old plists need `paw launchd install`, the plugin `pnpm plugin:install`. From a release `paw release` +
  `launchd install` refuse (`releaseOfCode`); doctor `launcher`/`launcher.deps`/`launchd.launcher` rows; `check:launcher`. → [cli.md#the-global-launcher](docs/notes/cli.md#the-global-launcher)
- `bin/cotald.ts` — cotal composition root (runCli + manager + paw connector aliased as the default
  agent type); **only ever a subprocess**; the only file allowed to import @cotal-ai/cli/manager. → [cli.md#bincotaldts](docs/notes/cli.md#bincotaldts)
- `src/commands/` — self-registering commands: stop, msg, ask, who, history (read-only), watch (tap
  handler shape-guarded), runtime/restart (restart revives the agents that were live). → [cli.md#srccommands](docs/notes/cli.md#srccommands)
- `src/commands/mcp.ts` — `paw mcp`: shared MCP servers live in cotal's config under key `claude` (NOT
  `paw`); per-agent selection is persona `shareTools:` (absent = all, `none` = none); never restarts.
  Opt-in servers (`add --only a,b`, `only <s> a,b|--all`) are marked `connectors.claude.pawOptIn` in the same
  file and granted by persona `mcpOptIn:`. `src/mcp-select.ts` holds the math, and the spawn sends an explicit
  list once any opt-in exists. → [cli.md#paw-mcp](docs/notes/cli.md#paw-mcp)
- `src/mcp-sandbox.ts` — `paw mcp add|ls|rm … --to <agent>[#s]`: a SANDBOXED agent's own servers (stdio/http/sse,
  `--header`, `--transport`) written into its VM's claude user scope (`sandbox/<n>/claude/.claude.json`, claude's
  own `mcp add` shape, atomic, clash → `--force`); RESTARTS that one live agent (the operator's go; `--no-restart`,
  busy → refused unless `--now`), then `claude mcp get` in the VM. Host agent → refused. `check:mcp-sandbox`.
  → [cli.md#a-sandboxed-agents-own-servers-paw-mcp----to-agent-2026-10-28](docs/notes/cli.md#a-sandboxed-agents-own-servers-paw-mcp----to-agent-2026-10-28)
- `src/commands/files.ts` — `paw files`: pure observer of `#files` (`ai.cotal.file` FileEntry, absolute
  paths, no bytes on the mesh). → [cli.md#paw-files](docs/notes/cli.md#paw-files)
- `src/commands/bind.ts` — `paw bind`: one-time Telegram bind code minted over the mesh, as a distinct
  ephemeral peer (never HUMAN_PEER — would contend for the inbox durable). → [cli.md#paw-bind](docs/notes/cli.md#paw-bind)
- `src/dispatch.ts` — `withDefaultSpace`, `stripCotalNamespace`, `expandEqFlags`. → [cli.md#srcdispatchts](docs/notes/cli.md#srcdispatchts)
- `src/names.ts` — `HUMAN_PEER` (default `you`, UI label) + `humanPeer(space)` (wire name: remote record `human` else `you`). → [cli.md#srcnamests](docs/notes/cli.md#srcnamests)
- `src/global.ts` — `paw global`: always-on `global` agent at `~/.paw/global`, the wake authority;
  refuses to clobber a differently-named mapping. → [cli.md#paw-global](docs/notes/cli.md#paw-global)
- `src/keeper.ts` — the unstick sweep on the global keeper tick (history; see the no-auto-restart rule). → [cli.md#keeper-unstick-sweep](docs/notes/cli.md#keeper-unstick-sweep)
- `src/hangwatch.ts` + `src/hang-state.ts` — keeper hang watch: each tick probes every manager of THIS home here (signature + owner home, 30s hard cap, broker first); ≥10 min of silence with ≥3 calm misses, judged on TIME not tick count, raised by a calm probe (a starved host's misses don't count; 2h + 10 misses at any load does) → ONE log line + macOS notification + a mesh DM from peer `keeper` to every human peer on the roster (a headless mini's hang reaches the mac's chat), each channel retried ≤30 ticks until it lands, naming `paw restart --full --space <s>`; a `manager-hung` row in `--problems`, doctor's + ensure()'s error; one line on recovery (on the mesh also to every peer the report reached, on the roster then or not); a failed `ps`/`pgrep` is never "gone"; only cotal's EP_UNANSWERED marker on the probe is silence (an error reply = `unknown`, no miss); credential refusals = blind, 2h blind said once; one sweep per space (lock); never restarts/signals; `spaces/<s>/hangwatch.json`. `check:hangwatch`, `scripts/e2e-hangwatch.ts`. → [cli.md#keeper-hang-watch-2026-12-01](docs/notes/cli.md#keeper-hang-watch-2026-12-01)
- `src/start.ts` — `paw start [<name>…]`: cold-start every REGISTERED agent (restart only revives live ones). → [cli.md#paw-start](docs/notes/cli.md#paw-start)
- `src/boot-live.ts` + `src/reboot.ts` — after a reboot EVERY space comes back, not just the plist's: the keeper writes
  `spaces/<s>/live.json` (running seats of THIS machine's manager, persona here, not asleep; held 1h after boot for the
  fleet job); `paw start --boot` = baked names ∪ each space's record, sleepers stay asleep, remote = persona `machine:`
  here; no record ⇒ nothing started; unreachable broker ⇒ bounded retry then loud exit 1. `check:reboot`.
  → [cli.md#every-space-after-a-reboot-2026-11-08](docs/notes/cli.md#every-space-after-a-reboot-2026-11-08)
- `src/doctor.ts` + `doctor-checks.ts` — `paw doctor [--fix] [--space s] [--offline] [--json]`: machine + per-space health in ux vocabulary; `--fix` = only repairs that touch no agent and lose no data (stale locks, registry leftovers, orphan test mailbox, missing mailbox, staging, tmpdir, auth mode, dead chat inboxes), everything else prints the exact command; daemons matched by ARGV (never a shell naming them) and by OWNING HOME (another home's manager/mailbox = a fact, never a restart/`paw down`); never edits manager-fingerprint files; its `agents` row + no-manager rule come from src/problems.ts (one detection). `check:doctor`. → [cli.md#paw-doctor](docs/notes/cli.md#paw-doctor)
- `src/commands/tidy.ts` — `paw tidy`: DM each live agent holding background processes (age/size floors) to ask if it still uses them; never kills itself (cotal `idle` ≠ nothing pending). → [cli.md#paw-tidy](docs/notes/cli.md#paw-tidy)
- `src/cron.ts` + `src/commands/cron.ts` — `paw cron add [<agent>] "<cron>"|--in|--at "<prompt>" [--run <cmd>]` / `ls` / `rm` / `tick`: durable agent wake-ups in `spaces/<s>/cron.json`; fired by the global keeper tick as a `paw dm`-path DM from the peer "cron" (never a restart), missed fires collapse into one (the fire names its occurrence: `due <UTC minute>`), one-shots deleted after. → [cron.md](docs/notes/cron.md)
- `src/commands/nice.ts` — `paw nice`: per-agent CPU priority (persona `nice:` > `PAW_NICE` > 10); launches run under `/usr/bin/nice`, `--apply`/`<name> <n>` renice the live tree (absolute `renice <n>`, NOT `-n` — on macOS that is an increment). → [cli.md#paw-nice](docs/notes/cli.md#paw-nice)
- `src/commands/feedback.ts` — `paw feedback "<title>" [--body TEXT|-] [--type …]`: @firegoat/feedback's drop-in command; reports go to the Firegoat org owning `2027.dev` (device token in `~/.config/firegoat/`, no key); spaceless (ALL_SPACE_VERBS), touches no mesh; body carries the release id or checkout commit. `paw cotal feedback` stays cotal's own. → [cli.md#paw-feedback](docs/notes/cli.md#paw-feedback)
- `src/pacing.ts` — `awaitSpawnHeadroom`: load-gated revival (bounded 90s), anti-thundering-herd. → [cli.md#spawn-pacing](docs/notes/cli.md#spawn-pacing)
- `src/commands/launchd.ts` — `paw launchd`: fleet (one-shot `paw start --boot`, NO KeepAlive; old plists need a re-install), web (KeepAlive), global
  keeper (60s StartInterval); explicit name list baked in. → [cli.md#paw-launchd](docs/notes/cli.md#paw-launchd)
- `src/stdout.ts` — `writeOut`/`writeJson`: loop on partial writes; bun truncated piped `--json`. → [cli.md#srcstdoutts](docs/notes/cli.md#srcstdoutts)

### Lifecycle, releases, managers → [lifecycle.md](docs/notes/lifecycle.md)
- `src/lifecycle.ts` — `ensure()` starts/adopts detached mesh + manager + mailbox under a per-space lock;
  manager/mailbox ownership by COMMAND SIGNATURE (space-exact pgrep), never recorded pid; a mailbox from another PAW_HOME fails loud (`--home` marker, `check:mailbox`); runtime =
  `PAW_RUNTIME` > sticky preference > pty, RUNNING runtime read from the live cmdline; rollback net on a
  failed switch; `restartManager` bounces manager + beacon and reaps old tmux/cmux UI; tmux pinned to the
  default socket. Mesh boot = `cotal up --detach --no-manager` (cotal 0.84 exits 1 on cotald's degraded
  control plane — the reboot failure); lifecycle lock waits 180s for a live holder. → [lifecycle.md#srclifecyclets](docs/notes/lifecycle.md#srclifecyclets)
- `src/release.ts` + `src/commands/release.ts` — content-hashed immutable snapshots, atomic rename flip,
  `cp -Rc` node_modules (never symlink/hardlink), prune never deletes current NOR a release a live process
  runs (`releasesInUse`), `PAW_RELEASE=dev|<id>`. → [lifecycle.md#release-discipline](docs/notes/lifecycle.md#release-discipline)
- `src/manager-fingerprint.ts` — smart restart: each release stores a MANAGER FINGERPRINT (cotald.ts import
  graph + hub + manager-features + `startManagerDaemon`'s launch closure + every lockfile); `paw restart` with
  an equal one (one manager not judged silent, release roots, same runtime) restarts ONLY the mailbox — manager + agents
  keep running on the older release. `--full` = always bounce; `<runtime>` stays full. Decided INSIDE the revive lock:
  a queued restart that finds the manager replaced onto the target does nothing (an in-agent hand-off child too: it gets
  the manager pids its parent decided on); `src/manager-verdict.ts` judges the manager only on a working link (down
  mesh waited out, a link slow for its own distance or dropping = `unknown` = kept, never "hung"; only cotal's
  EP_UNANSWERED marker on the `ps` is silence); a pending revive list keeps the manager and revives through it; a
  despawn whose ps refuses reads the seats off the process table — only this home's manager tree + the space's tmux
  panes; a seat the stop spared is said, never revived over.
  `check:smart-restart`, `scripts/e2e-restart-race.ts`. → [lifecycle.md#smart-restart](docs/notes/lifecycle.md#smart-restart)
- `src/seat-runtime.ts` — persona `runtime: pty|tmux` = ONE agent on another runtime than its space's manager
  (cotal ≥0.107 spawn `runtime`, feature `seat-runtime`); every pane reader asks `seatRuntimeOf` (persona over
  the space's runtime — ps rows carry none). `check:seat-runtime` (+ `PAW_SEAT_RUNTIME_LIVE=1`).
  → [lifecycle.md#per-seat-runtime](docs/notes/lifecycle.md#per-seat-runtime)
- `src/cotal-root.ts` — `pawCotalRoot(space)`: one root for a space from any cwd; every daemon spawns
  with that cwd (the team2027 foreign-auth incident). → [lifecycle.md#cotal-root](docs/notes/lifecycle.md#cotal-root)
- `nodeBin`/`viaTsx`/`withToolPath` — node resolved absolutely; tool dirs backfilled (appended) for
  stripped-PATH callers (Raycast, launchd). → [lifecycle.md#nodebin-and-viatsx](docs/notes/lifecycle.md#nodebin-and-viatsx)
- `explainManagerFailure` — classifies manager startup failures; a duplicate is detected only from the
  manager's own "already serves space" line, never a process count. → [lifecycle.md#explainmanagerfailure](docs/notes/lifecycle.md#explainmanagerfailure)
- `stripHarnessMarkers` — drop Claude Code session markers from daemon env (else every agent boots with
  transcripts OFF). → [lifecycle.md#stripharnessmarkers](docs/notes/lifecycle.md#stripharnessmarkers)
- `src/gui-session.ts` — over ssh (macOS "Background" session, no keychain/GUI services) the manager starts as a one-shot launchd job in `gui/<uid>`, so its agents stay logged in (2026-11-06); no console login → fail loud. → [lifecycle.md#gui-session](docs/notes/lifecycle.md#gui-session)
- `sanitizeNodeOptions`/`daemonEnv` — drop NODE_OPTIONS preloads that no longer exist on disk. → [lifecycle.md#sanitizenodeoptions-and-daemonenv](docs/notes/lifecycle.md#sanitizenodeoptions-and-daemonenv)
- `src/prune.ts` + `src/commands/spaces.ts` — `paw spaces [prune [--yes]]`: dead-space stream pruning (dry
  run by default); `purgeTestSpace` is the test teardown (removeMesh alone leaked ~20 streams per run). → [lifecycle.md#broker-store-hygiene](docs/notes/lifecycle.md#broker-store-hygiene)
- `src/lock.ts` — O_EXCL file locks, pid-stamped, broken immediately on a dead holder. → [lifecycle.md#pid-stamped-locks](docs/notes/lifecycle.md#pid-stamped-locks), [lifecycle.md#srclockts](docs/notes/lifecycle.md#srclockts)

### Remote meshes → [remote-mesh.md](docs/notes/remote-mesh.md)
- `src/remote-mesh.ts` + `src/commands/mesh.ts` — `paw mesh add <space> --server tls://… --root <dir>`: a
  space on a broker paw never starts; `root/.cotal/auth/auth.json` = the `cotal auth signer` file (`mint --signer` before 0.100)
  (bearer secret, 0600, never printed). `pawServer(space)` routes; no record ⇒ local, unchanged.
  `--as <name>` / `paw mesh set <space> --as <name>` = your human name there (`humanPeer(space)`, default
  `you`; shared brokers need distinct ones — name it after the machine: `aleks-macbook`, `aleks-mac-mini`).
  Briefs say `You run on <machine>.` + this machine's human peer + "humans on other machines have their
  own names; reply to the exact sender" (`whereBrief`/`briefWhere`) — NO operator allow-list or trust rule
  (a single "operator is the peer X" made lizard refuse the MacBook). → [remote-mesh.md#human-name](docs/notes/remote-mesh.md#human-name)
- `src/human-inbox.ts` — `paw chat` on a remote space provisions its own DM/DELIVER durables (agent creds
  only BIND under auth) and retires them on quit, TLS required. → [remote-mesh.md](docs/notes/remote-mesh.md)
- `src/hosted.ts` + `src/remote-creds.ts` + `src/sleep-dial.ts` — remote control is PINNED to this machine's
  manager instance; `paw sleep` + INBOX lag only for agents hosted HERE (local persona + our instance),
  with paw-signed narrow creds; others fail loud "hosted on another machine". → [remote-mesh.md](docs/notes/remote-mesh.md)
- `src/server-flag.ts` — participant credentials (#142): paw runs only on a space's signer, never a `cotal join`
  participant cred; `paw web --creds|--lifecycle-uid`, a non-local `--server` (anything but loopback nats:// or
  PAW_SERVER) on a space with no record, another broker than the record's, and two `--server` flags are refused at
  bin/paw.ts's gate (`serverFlagFor`, every verb but `mesh`/`cotal`) before anything boots or dials; the verb gets the
  vetted value. Kept out of src/server.ts (manager graph). `cotal web`'s admin-only reads are upstream. → [remote-mesh.md#participant-credentials-142](docs/notes/remote-mesh.md#participant-credentials-142)
- record `tlsServername` (`paw mesh add … --server tls://<ip>:4222 --tls-servername <cert-host> --force`, then
  `paw restart --full`): dial a broker by an address its cert lacks (tailnet IP) and verify the cert's hostname. cotal
  has no servername option, so the broker guard sets `tls.servername` on every connection to that server
  (`PAW_TLS_SERVERNAME`, built from the records in broker-guard-nats, carried into seats by brokerGuardEnv);
  kit gets it as `--tls-servername` (an old kit refused). `check:tls-servername`. → [remote-mesh.md#tls-server-name](docs/notes/remote-mesh.md#tls-server-name)
- record `tunnel` (the WireGuard broker tunnel, #189/#197) was REMOVED 2026-12-16: a 2h side-by-side soak showed it no
  better than the public path (both stalled together; the cause is broker-side). A record that still names `tunnel` is
  refused loudly by parseRecord, and every paw command dies (broker-guard-nats parses all records at import), so
  `paw mesh rm` can't fix it: `rm <space's remote-mesh.json>`, then `paw mesh add` again with the broker's direct address. `check:remote`.
- `src/link-probe-broker.ts` + `src/broker-link.ts` — the broker LINK measured: one probe = TCP + NATS INFO + TLS verified
  as the record's name, no creds, raw sockets (the guard never sees it), 10s ceiling, outcome in
  reason words (+ `cert rejected`, `not a broker`), a clean TLS close (never a destroy at secureConnect: nats-server logs
  `TLS handshake error: EOF`); keeper tick: 3 probes per remote space of THIS home, started first + awaited last, sweep
  capped 40s, ≤1/min; `spaces/<s>/link-probe.json` hourly buckets (fails by kind, slow >1s, p50/p90), 7 days, 0600; doctor
  `broker.link` (1h + 24h, ✕ ≥20% of ≥9 probes in the hour, ⚠ >0.1%/day failed or >2% slow or stale/future, no data said);
  launchd jobs carry NODE_EXTRA_CA_CERTS; `paw mesh probe <s> [--n N] [--every S]`.
  `check:broker-link`. → [remote-mesh.md#broker-link-probe](docs/notes/remote-mesh.md#broker-link-probe)

- `src/broker-creds.ts` — doctor `broker.renewal` (the `renewal` + `lease.0` KV rows, paw-signed GET-only cred: a
  holder other than the broker's `doctor:` pass = the squat only on a self-renewing `flyApp` broker, else a fact, no `lease.0` = daemon down) and `broker.creds` (the box's
  read-only `cotal doctor auth --json` over `fly ssh`, record `flyApp` via `paw mesh set <s> --fly-app`: last re-sign +
  life per cred, overdue/<1h/expired fail). The broker renews its own 24h daemon creds (start.sh `doctor auth --fix`);
  paw patches `@cotal-ai/manager` so a manager whose store lacks delivery creds never takes `renewal` while the daemon
  is absent. start.sh changes ship in a separate cotal-host PR (merging to main redeploys the broker).
  `check:broker-creds`. → [cotal-dependency.md#broker-cred-renewal](docs/notes/cotal-dependency.md#broker-cred-renewal)
- `src/broker-guard.ts` + `src/broker-guard-nats.ts` + `src/broker-guard-seat.ts` — one looping client can't hammer the
  shared broker (the 2026-12-02 client flood): on every connection of every paw process (installed first in bin/cotald.ts +
  bin/paw.ts) and every seat whose connector bundles nats.js — claude (host AND sandboxed: copied to `/paw/seat`), codex
  host/personal, opencode plugin, hermes launcher — via paw's patch hook in each bundle (`PAW_BROKER_GUARD` in the seat
  env); acp's node host via `--import`. Reconnects and fresh connects back off exponentially with full jitter (1s..60s,
  flapping links too; only unreachable-server failures feed the shared per-server backoff, never a refused cred); 3
  broker-answered timeouts hold that connection's `$JS/$KV/$O/$SYS` asks (unsent) but one probe per step; a hard
  per-process budget: 6000 asks/60s (requests + every publish that is not an answer — cotal's endpoint calls/describe/casts
  ride publish; endpoint reply rails `cotal.<s>.ep[.v1].reply.…` are answers, free) — a request fails as a timeout, a
  publish is dropped, never thrown; a held connection's pulls are dropped (counted) until a PING probe past the step
  answers; 300 dials/60s — a dial WAITS, never fails (`PAW_BROKER_REQUESTS_PER_MIN`/`_DIALS_PER_MIN`); one
  loud line per trip/hold and per recovery. cotal's own fixed retry loops (core/workspace/manager + connector bundles,
  paw patches; presence-watch rebinds back off while the watch stays silent) read their waits from the guard's `RETRY_HOOK`
  global (backoff or a jittered rung; absent = throw). A link up 30s+ restarts its redial backoff from the floor ONCE. A
  flush/drain on a connection that closes REJECTS (`guardTeardown`: nats-core 3.4.0's close() strands pending PINGs → CLI
  exit 13; the seat hooks pass `ClosedConnectionError`); paw tears down with cotal's `drainAndClose`, never a raw `drain()`
  (`check:nats-teardown`). NOT covered: kit (Go, own NATS client — `paw hire --agent codex|grok`), the
  acp Rust host, cotal's raw-socket reachability probes. `check:broker-backoff`. NAMES: a connection opened without
  `name` is named `paw:<role>@<machine>` for the broker's /connz (role = `setConnRole` (bin/paw.ts: the verb) > `PAW_CONN_ROLE`
  (seats: `seat-<connector>`) > argv (`cotald supervise` → manager); machine = `PAW_CONN_MACHINE` (set from `machineName(space)`,
  inherited by children) > `PAW_MACHINE` > hostname label); an explicit name (cotal endpoints `cotal:<agent>`) is never touched. `check:conn-names`. → [cotal-dependency.md#broker-guard](docs/notes/cotal-dependency.md#broker-guard)

### Control rail → [control-rail.md](docs/notes/control-rail.md)
- `src/control.ts` — the ONE door to the manager: v0.4 service endpoint (`resolveService` once, invoke
  many); on an authed space each tier's instrument is an ISSUANCE (`mintControlInstrument`, SPEC 13.15 — an unissued
  spawner hands on no grant); ops `ps`/`spawn`/`inspect`/`despawn`/`attach`/`input` (despawn/attach/input targeted by principal triple;
  `input` = a line into a PTY seat, what `paw type` uses there — keys stay tmux-only);
  **spawn is an acceptance, not an outcome** — paw then waits for the mesh, judging the launched seat by
  its PID (`src/seat-witness.ts`: COTAL_LIFECYCLE_UID = the reply's uid) and the manager log, never ps alone
  (#96: a seat the manager dropped is `SeatAliveError`, never "gone"; fresh session + live pid → 180s; an accepted spawn
  the manager ROLLED BACK — its own uid retired, never `seat reaped` — is spawned once more, then loud: `scripts/e2e-static-retire.ts`); `sharedManagerControl` for
  long-running processes, dropped on transport failure or a stale-epoch refusal. `check:rail` covers it.

### Agents: connector, spawn, attach → [agents.md](docs/notes/agents.md)
- `src/connector.ts` — paw's only engine code: wraps the claude connector (spreads it), injects
  bypassPermissions, disallows AskUserQuestion/ExitPlanMode, the mesh brief, the durable `resume:` pin
  (`--session-id` first boot, `--resume` after), BEADS_DIR/BEADS_ACTOR env. Manager loads it at startup
  — connector edits need a release + restart. → [agents.md#srcconnectorts](docs/notes/agents.md#srcconnectorts)
- `src/cwd.ts` — PAW_ROOT confinement + claude folder pre-trust (folder AND its git repo root) at the spawn site. → [agents.md#srccwdts](docs/notes/agents.md#srccwdts)
- `src/claude.ts` — `paw claude [args…]`: managed agent + attach by default (`--fg` = terminal-bound);
  passthrough args persisted as JSON `claudeArgs:` in the persona. → [agents.md#paw-claude](docs/notes/agents.md#paw-claude)
- `src/foreground.ts` — registry of `paw claude --fg` agents; self-reaps dead pids; prevents duplicate
  manager copies. → [agents.md#foreground-registry](docs/notes/agents.md#foreground-registry)
- persona `agent:` pin — which connector (claude/codex/opencode) respawns the agent. → [agents.md#agent-persona-pin](docs/notes/agents.md#agent-persona-pin)
- `src/swap.ts` — `paw restart <agent> --agent kit|claude [--model M] [-- <kit flags>]`: kit flags VERBATIM as JSON `kitArgs:` (kit's own `run -h` parse checks them), claude→kit sets `storage: claude`, prints writes + undo; kit spawns share no MCP (the silent `shareTools: none` timeout). → [kit.md#swapping-a-harness-paw-restart-agent---agent-kitclaude](docs/notes/kit.md#swapping-a-harness-paw-restart-agent---agent-kitclaude)
- `src/hermes.ts` — `agent: hermes`: cotal's hermes connector in a durable paw-owned profile
  (`$PAW_HOME/hermes/profiles/<space>-<name>`), one OAuth login per profile, `hermesHome:` adopts one. → [agents.md#hermes](docs/notes/agents.md#hermes)
- `agent: nodecode` — `pawNodecodeConnector` in `src/acp.ts` uses the bundled node ACP host; `bin/paw-nodecode.mjs`
  runs the seat's cotal shim because nodecode 0.1.23 ignores ACP `mcpServers`. Test with `scripts/e2e-acp.ts --nodecode`
  (scripted CLI, isolated mesh); never point a test seat at the operator's nodecode home. Keep `preflightAgentType`
  before chat/hire registration so an unsupported manager or missing binary can't reserve a name. → [agents.md#nodecode](docs/notes/agents.md#nodecode)
- `src/acp.ts` — `agent: acp`: any ACP agent via the vendored `cotal-connector-acp` plugin; paw adds brief,
  beads, nice, `acpPermission: allow` default; seat host = Rust `$PAW_HOME/bin/cotal-acp-host-<rev>` built
  from the SAME plugin commit as the vendored tgz (`ACP_HOST_REV`; `paw acp-host install` = git archive +
  cargo --locked, never the working tree; missing → fail loud, `acpHost: ts` = node host); re-vendor = bump
  `ACP_HOST_REV` + `ACP_PLUGIN_INTEGRITY` together (0.2.0 @ 59fa156, cotal 0.192 control exchange); `check:acp`,
  `scripts/e2e-acp.ts` (isolated mesh, scripted agent, both hosts). → [agents.md#acp](docs/notes/agents.md#acp)
- `src/sandbox-kit.ts` + `bin/paw-sandbox-kitauth.mjs` — `agent: kit` + `sandbox: container`: a linux/arm64 kit
  (`$PAW_HOME/bin/linux-arm64/kit`, cross-built from KIT_SRC) runs in the VM, `/paw/kit` ro; ONE provider's ACCESS token
  mirrored ro at `/paw/kit-auth` (`~/.kit/auth.json` symlink; never a refresh token; the launcher refreshes kit's own
  HOST login via the host kit and re-mirrors); `storage: claude` appends in the sandbox claude store; nothing named
  → refused. A `*.kit.lock` left in the store by a gone VM (pid 2 of ITS namespace — the next kit is pid 2 too and exits 1)
  is removed by the launcher after the leftover containers. The operator's skills mount ro at `/paw/claude/skills/<n>` as for claude (no plugins: they need `--plugin-dir`). A swap of a sandboxed agent refuses BEFORE writing (`assertSwapLaunchable`); manager feature `sandbox-kit`.
  acp/hermes/codex stay refused. `check:sandbox-kit`, `scripts/e2e-sandbox-kit.ts` (real VM). → [sandbox.md#kit-in-the-vm](docs/notes/sandbox.md#kit-in-the-vm)
- `src/sandbox.ts` + `bin/paw-sandbox-run.mjs` + `src/commands/sandbox.ts` — persona `sandbox: container`: the claude
  launch runs in an Apple `container` VM (folder rw; own claude store at /paw/claude; node_modules + launch dirs ro;
  only ITS creds via a mirror; token file → env, never argv; persistent private HOME `$PAW_HOME/containers/<name>` → /root,
  `~/.env` then `~/.bashrc` auto-sourced via BASH_ENV by every bash (seeded `~/.profile` for login shells), installers default into it, one owner space per name); remote spaces only (v1); `paw claude --sandbox`,
  `paw sandbox build|ls|shell`; `!cmd` (chat/web) for a sandboxed agent runs IN its VM via `container exec` (src/sandbox-exec.ts),
  never a host fallback; `check:sandbox`, `check:sandbox-bang`. VM listening ports → host 127.0.0.1/::1 same port (`bin/paw-sandbox-forward.mjs`,
  `container exec` relay per connection, busy host port skipped, `sandboxForward: false` opts out; `check:sandbox-forward`). The operator's
  skills ro (src/sandbox-skills.ts): each `~/.claude/skills/<n>` realpath'd → `/paw/claude/skills/<n>`, pure enabled plugins → `/paw/plugins/<p>` +
  `--plugin-dir` (hooks/MCP/LSP/channel plugins excluded, logged), never `~/.claude` itself; `sandboxSkills: false|[…]`. No `--strict-mcp-config`
  in the VM (its own user/project MCP load; `--mcp-config` stays cotal-only; `sandboxOwnMcp: false` restores). → [sandbox.md](docs/notes/sandbox.md)
  A wedged guest (out of memory, every `container exec`/`stop`/`delete` hangs) is caught by the launcher's watchdog:
  the VM process is SIGKILLed (`bin/paw-sandbox-kill.mjs`), the launcher exits 75 and the seat ends loud; the wake gate revives
  it (`paw dm`, sleep host, `paw start`). NO spawn op carries cotal's `supervise`: 0.192 refuses it on pty ("cannot prove prior
  local work ended" — every sandboxed spawn on team2027, 2026-12-04). `check:sandbox-wedge`, `scripts/e2e-sandbox-wake.ts`
  (real VM, authed broker: spawn/start/sleep/wake). The VM's claude starts the cotal plugin only with claude's install
  record: paw writes `installed_plugins.json` + a whole, patched cache (staged, swapped in) every launch and refuses —
  launch and launcher both — a cache without its seat (2026-12-04 plugin-cache-miss; `scripts/e2e-sandbox-claude.ts`).
  → [sandbox.md#the-plugin-seat-that-never-started-claude-21304-2026-12-04](docs/notes/sandbox.md#the-plugin-seat-that-never-started-claude-21304-2026-12-04), [sandbox.md#a-wedged-vm](docs/notes/sandbox.md#a-wedged-vm),
  [sandbox.md#the-supervise-refusal-cotal-0192-2026-12-04](docs/notes/sandbox.md#the-supervise-refusal-cotal-0192-2026-12-04)
  `bin/paw-container-root.mjs`: the apiserver plist's `CONTAINER_INSTALL_ROOT` without `libexec/container/plugins/container-network-vmnet`
  (a `system start` through a symlink — the mini's 30h crash loop) fails loud naming the bad root, the realpath root and the
  `<root>/bin/container system start --install-root <root>` / plutil fix; diagnose only, runs over ssh too; paw's own hints use
  the real binary + `--install-root`. → [sandbox.md#a-wrong-install-root](docs/notes/sandbox.md#a-wrong-install-root)
  An apiserver merely NOT REGISTERED (every reboot) is started by the CLI-side preflight itself, once per process, with that
  same command (+ `--disable-kernel-install`, 90s bound), then re-probed; never over ssh, never under a root other than the
  plist's. → [sandbox.md#after-a-reboot](docs/notes/sandbox.md#after-a-reboot)
  Secret handoff FROM a VM (`src/handoff-relay.ts`, in the mailbox): `handoff --to` in a VM drops a request in its own
  folder's `.handoff/.outbox/`; the mailbox resolves the recipient on the host, stores it 0600, answers with a receipt;
  value never on the mesh or in logs. `check:handoff-relay`. → [sandbox.md#handoff](docs/notes/sandbox.md#handoff)
- `src/session.ts` — `readResumeId`, `transcriptExists`, `readCwd`; leaf module. → [agents.md#srcsessionts](docs/notes/agents.md#srcsessionts)
- `src/persona-cwd.ts` + `src/persona-cwd-gate.ts` — the persona folder key is `pawCwd:` (cotal 0.192 refuses `cwd:`; a
  flat scalar stays in `AgentDef.meta`). paw rewrites a space's legacy `cwd:` (live, archived, replaced-by-teleport, moved-to-*)
  only once no daemon from before pawCwd (manager/mailbox/`paw web` whose root lacks src/persona-cwd.ts, or that started before the file appeared — a checkout's
  `paw web` across a pull) reads it: `paw restart`
  between stopping and starting manager+mailbox, cotald `supervise` (own space), bin/paw.ts (every space), and a fresh manager start beside
  the space's own old mailbox (the only holder → stopped, migrated first). A held space refuses only `pawCwd:` writes
  (`setPersonaKeys` → `assertNotHeld`; `move`/`relocate`/`teleport` exit 1 while any space is held); reads and messages run.
  supervise's pass never throws (logged); the keeper runs cron/github/other spaces whatever global does (held → logged). Only
  daemons of this PAW_HOME hold (`--home`, else env via `ps -E`; unreadable throws). Key name only, idempotent, under `spaces/<s>/personas.lock`
  (also held by `setPersonaKeys`). An ambiguous file is named every run + doctor `personas.cwd`, blocks nothing else; `readCwd`
  throws `LegacyCwdError` for that agent and roster scans skip it loudly (`unlessRefused`, once per process). NO reverse rewrite. `check:persona-cwd`; check-doctor A1 `DECLARED_RESTART`. → [cotal-dependency.md#persona-pawcwd](docs/notes/cotal-dependency.md#persona-pawcwd)
- **Two-writer guard** — never start an agent whose pinned session a standalone claude holds. → [agents.md#two-writer-guard](docs/notes/agents.md#two-writer-guard)
- `src/open.ts` — `paw open`/`paw attach`: runtime-aware; tmux → real window, cmux → names the tab, pty
  → cotal's own grant-based `attach` subprocess (remote space: cwd = record root, `--server`, NO
  `--space`; `paw cotal <verb> --space <remote>` same rewrite). → [agents.md#pty-attach-cotal-084](docs/notes/agents.md#pty-attach-cotal-084)
- **"pinned digests … do not match the served contract"** = managers on DIFFERENT COTAL VERSIONS in one
  space (another host), never paw release skew — cotal pins whichever manager answers describe first.
  `paw attach` pins `--on` this machine's manager when it hosts the seat; `src/contract-mismatch.ts` turns
  the refusal into one actionable line. → [agents.md#contract-mismatch-mixed-cotal-versions-in-one-space-2026-10-28](docs/notes/agents.md#contract-mismatch-mixed-cotal-versions-in-one-space-2026-10-28)
- `src/native-attach.ts` — `attachTmux`; default socket; `nudgeTmuxConfirm`. → [agents.md#native-attach](docs/notes/agents.md#native-attach)
- `src/attach-client.ts` — ws pty attach client, now dead code. → [agents.md#attach-client](docs/notes/agents.md#attach-client)
- Waking a sleeping agent: `cotal_dm("global", "wake <name>")`; the tty dev-channels prompt nudge. → [agents.md#waking-a-sleeping-agent-the-in-mesh-gap-and-the-tty-prompt](docs/notes/agents.md#waking-a-sleeping-agent-the-in-mesh-gap-and-the-tty-prompt)
- `src/teleport.ts` (+ `-plan.ts`, `-shell.ts`, `-memory.ts`, `-folder.ts`, `-deps.ts`, `-beads.ts`, `repo-layout.ts`) — `paw teleport <a> --to fly:<app>|ssh:<host> [checkmarks]` /
  `--back`: moves persona + session chain (continued-in links) / repo (bundle) / skills / memory /
  CLAUDE.md; logins never copied; refuses on any blocker; persona `teleported:` makes every wake path refuse;
  failed start there restarts it here. Folder there: `<PAW_HOME>/agents/<name>` (no repo) or the paw clone
  `<PAW_HOME>/repos/<owner>/<repo>` (+ branch worktree); sessions move to its slug, `cwd` rewritten.
  Target paw must answer `paw __teleport probe` = `paw-teleport 3` (3 = persona `pawCwd:`). `--beads` moves its ASSIGNED open beads (bd export→import, ids kept,
  collisions refused), source copies closed "teleported to <where>" only after the cutover. Memory comes from
  Claude Code's real key (canonical git root — worktrees share it) + its sessions'/worktrees' dirs, merged, clashes
  block. `--folder` moves a non-git cwd's tree (modes kept); `--env` (opt-in) its named secrets; missing commands/
  files/plugins there are plan warnings. `--force` replaces the target's own same-named agent (persona backed up to
  `personas/replaced-by-teleport/`, never deleted; bypasses no other blocker). A stale source blocks; a clone a
  failed run made is removed. → [teleport.md](docs/notes/teleport.md)
- `src/sleep.ts`, `src/sleep-host.ts`, `src/sleep-state.ts` — `paw sleep`: opt-in hibernation; the
  mailbox hosts a stand-in presence so a DM wakes the agent and the backlog is re-published. The keeper sweeps
  EVERY space with opt-ins whose manager runs here (never starts one); a transcript Bash/Monitor task counts only
  with a live process behind it (timestamp-less request-blob lines are ignored); sandboxed agents are read inside
  their VM (`container exec ps`); `--sweep --dry-run` prints verdicts. kit agents sleep too: idle from
  their store's transcript, running = anything under the `kit run` seat but its persistent bash, armed kit
  schedules block, and a sleep is refused unless the wake can `--resume` the pin. → [sleep.md](docs/notes/sleep.md)

### Addressing → [addressing.md](docs/notes/addressing.md)
- `src/namespace.ts` — THE namespace owner: `resolve(target, SpaceChoice)` over every local space → identities
  with a file-derived state (`local`/`teleported`/`folder-gone`/`seen`); `assertMutableByName` refuses a
  teleported or another machine's record BEFORE any write (adopt, rename, rm `--frozen-copy`, stop, restart/swap,
  nice, sleep, mcp --to); a teleported default keeps its folder slot and this machine's agent there is an EXTRA
  `<name>-<machine>` (`paw adopt .` makes it, never refuses); a frozen copy's pin owns no local session; chat to a
  target hosted elsewhere skips the local manager at boot; writers print `space X (from PAW_SPACE)`. `check:namespace`. → [addressing.md#namespace-owner-2026-11-11](docs/notes/addressing.md#namespace-owner-2026-11-11)
- `src/addressing.ts` — folder→name registry (`folders.json` defaults + `agents.json` extras, never
  both); `ensureAgentSpawned` (wake gate: start/reuse/restart from ps liveness, starting-grace 15s,
  busy-guard 3min, persona channel grants `[">"]` + `subscribe: [general]`); `assertUnambiguousTarget`. → [addressing.md#srcaddressingts](docs/notes/addressing.md#srcaddressingts)
- `<agent>#<space>` = `<agent> --space <space>` on every agent-naming verb: one parser
  (`splitAddressSpace`, src/dispatch.ts), hoisted in bin/paw.ts before the gate; unknown space or a
  disagreeing `--space` fails loud; github handles keep `#branch`. → [addressing.md#namespace](docs/notes/addressing.md#namespace)
- **A named space is THE space** (`--space`, `#space`, a record): `ensure()`/`restartManager()`/`stop()` take a
  REQUIRED `space`, never PAW_SPACE's fallback (`ensureSpaceFor` removed — `paw attach yapless#paw` under
  PAW_SPACE=team2027 probed team2027's hung manager); an empty `--space ""` fails loud. `check:space-routing`: every
  verb, PAW_SPACE=A naming B, gate AND body touch B only (hook records ensure/pawServer/rail/endpoint spaces) + lint.
  → [addressing.md#the-named-space-is-the-space-2026-12-01](docs/notes/addressing.md#the-named-space-is-the-space-2026-12-01)
- `src/adopt.ts` — `paw adopt`: bring a past/running session live; make-before-break `--force`;
  self-adopt via detached child; `assertSafeRepin` (one agent per session, `--replace` to re-pin);
  worktree sessions adoptable from the repo root. → [addressing.md#paw-adopt](docs/notes/addressing.md#paw-adopt)
- `src/rename.ts` — relabel (moves persona + pin). Inside an agent `rename <new>` = itself, via a detached child that
  waits for the turn to end, then wakes it under the new name; every rename lands in `spaces/<s>/renamed.json`
  (src/rename-trail.ts), which `paw chat` follows. → [addressing.md#paw-rename](docs/notes/addressing.md#paw-rename)
- `src/hire.ts` — `paw hire [@name] "<task>" [--agent claude|kit|grok|codex]`: extra agent here as `hire-<hex>` (or
  `@name`: born under it, no self-rename), first DM = "name yourself from my words + `paw rename`, end the turn, no
  `paw status`" + the task verbatim, then `paw chat @it --only` (follows the rename; holds lines while
  `renaming.json` marks it mid-rename);
  grok = kit `grok-4.7`, codex = kit provider codex (kit's default model). `check:hire`. → [cli.md#paw-hire](docs/notes/cli.md#paw-hire)
- `src/move.ts` — `paw move <a>#<from> --to-space <to> [--as <n>]`: another space, SAME machine — persona, kit dir, restart/unstick state, paw-owned hermes profile; source copies kept in `spaces/<from>/moved-to-<to>/`; session + beads stay (`--as` reassigns open beads); wake-gate consent, rollback on failure. → [addressing.md#paw-move](docs/notes/addressing.md#paw-move)
- `src/relocate.ts` — `paw relocate <a>[#<s>] <new-folder> [--all]`: its folder moved (or paw `rename(2)`s it, same fs only); re-points persona `pawCwd:` + legacy registry, COPIES the session chain (cwd rewritten) + memory (git-root key) to the new slug — originals kept, a differing file blocks; other agents under the folder need `--all`; live = consent, stop → start resumes; self-relocate hands off to a detached child (lifecycle `spawnDetachedHandoff`, shared with self-adopt); `--archive-old` sets a clashing old folder aside; a defaulted space yields to the one space holding the agent. → [addressing.md#paw-relocate](docs/notes/addressing.md#paw-relocate)
- `src/rm.ts` — forget an agent; transcript always kept. → [addressing.md#paw-rm](docs/notes/addressing.md#paw-rm)
- `src/archive.ts` (+ `archive-store.ts`, `archive-worktree.ts`) — `paw archive [<name>]` / `--list` / `paw unarchive <name>`: retire a
  done agent; no name inside an agent = itself via a detached child keyed `archive.<name>` that waits (≤30m, never mid-turn) for the
  turn to END (`collectStatus`); persona → `personas/archived/<name>.<stamp>.md` + `.json` record; off live.json, restart-revive,
  cron, GitHub relay, sleep (each proven in `check:archive`); folder removed only if a merged, clean, pushed, unused linked worktree
  (else kept, said why); unarchive refuses a taken name/session, `git worktree add`s it back, leaves it offline. → [addressing.md#paw-archive](docs/notes/addressing.md#paw-archive)
- `src/named.ts` — named-session resolution via `~/.claude/sessions`. → [addressing.md#named-sessions](docs/notes/addressing.md#named-sessions)
- `src/github.ts` — `github:owner/repo[#branch]` (pasted URLs accepted), blobless clone, no fork. → [addressing.md#github-handles](docs/notes/addressing.md#github-handles), [addressing.md#github-pasted-urls](docs/notes/addressing.md#github-pasted-urls)
- `src/worktree.ts` — `<folder>@<branch>` (LOCAL repo) → existing worktree (never auto-creates); `resolveFolderArg`. → [addressing.md#worktrees](docs/notes/addressing.md#worktrees)
- `<owner>/<repo>@<branch>` / `gh:`/`github:…@<branch>` = the `/tree/<branch>` URL: paw clone + STANDARD
  worktree (`parseGithubBranchRef` + `resolveBranchTarget({exact})`); a local folder of that path wins;
  the branch must exist on origin (fail loud, never created). → [addressing.md#github-branches-ownerrepobranch-88](docs/notes/addressing.md#github-branches-ownerrepobranch-88)

### Status → [status.md](docs/notes/status.md)
- `src/status.ts` — `paw status`: one row per agent (registered + unregistered ps peers + live roster-only
  agents hosted here, #96; inside an agent it reads that agent's space); INBOX lag is
  the zombie detector (`?` on query failure, never a fabricated 0); `failure` from synthetic API-error
  turns; `busy` = paw's inference, distinct from the mesh's `working`; STATUS words = chat's (`online`, never `idle`;
  a roster-only peer is `online (not registered here)` with the fix once under the table, never a `?` seat); a
  registered agent whose folder is gone gets `⚠ folder gone: … — paw rm`, not a pin note; `--json`. → [status.md#srcstatusts](docs/notes/status.md#srcstatusts)
- `src/problems.ts` + `src/problems-tui.ts` — `paw status --problems` / `paw top --problems` (TUI on a tty): read-only (never ensure()s), dead/stuck/asleep-with-mail/folder-gone/elsewhere/idle-bg rows with the one command; TUI keys s w r u o l d t x, `r`/`u` always `[y/N]` naming `name#space` (same-read type-ahead discarded); another machine's row = text only. → [status.md#problems](docs/notes/status.md#problems)

### Transcripts & log → [transcript-log.md](docs/notes/transcript-log.md)
- `src/sessions.ts`, `src/log.ts`, `src/transcript.ts` — `paw sessions`, `paw log` (dispatches on persona
  `agent:`; a pinned agent never falls back to a sibling's transcript); `TranscriptParser` shared by log
  + web. → [transcript-log.md#sessions-and-log](docs/notes/transcript-log.md#sessions-and-log)

### Messaging → [messaging.md](docs/notes/messaging.md)
- `src/dm.ts` — `paw dm`: fire-and-forget as "you", consume:false; `-` reads stdin. A KNOWN (roster/ledger) but absent
  name or a down mesh is waited for (`src/dm-wait.ts`, `--wait-for`/`PAW_DM_WAIT`, 20s, one budget), unknown fails at
  once; publish retries keep one msg id. ONE deadline owns the verb: gate, ensure()'s lock queue + manager wait
  (`EnsureOpts.deadline`), the broker guard's backoff/dial timeout (`setBrokerDeadline`), publish (no 6-try floor;
  `not confirmed` vs `nothing was sent`); `check:dm-deadline`. The gate (`dmGate`) reads the roster with NO lock first: a
  live agent (or a registered one whose seat runs here) gets no ensure() — it runs only before a wake — and the send rides
  the gate's endpoint; `REJOIN_WAIT_MS` (60s) for a seat that redials; e2e-dm-wait 8. → [messaging.md#paw-dm](docs/notes/messaging.md#paw-dm)
- `src/mailbox.ts` — the "you" presence beacon daemon (consume:false); also hosts the sleep host; on a remote space it
  keeps the peer ledger (`src/ledger-recorder.ts`: roster + one DM-backlog seed) — chat-peers reads by every id an agent had. → [messaging.md#paw-mailbox](docs/notes/messaging.md#paw-mailbox)
- `src/artil-relay.ts` — in the mailbox: each artil-linked agent's (`artil link` in its folder) new email/texts/Telegram/
  Message URL arrive as a DM from the peer `artil` (wakes a sleeper) via `artil internal hermes-channel` (cursor; needs
  `artil listen on --client hermes` there once, the operator's step); one account ↔ one agent across spaces, else refused
  until `artil: off`; sender-less notices → log only. `check:artil-relay`. → [messaging.md#artil](docs/notes/messaging.md#artil)
- `src/github-relay.ts` + `src/commands/github.ts` — on the global keeper tick: new comments/reviews/settled CI/merges on a
  PR reach its followers as a DM from the peer `github` (wakes a sleeper); followers = the agent with the PR's branch
  checked out, the persona `github: <login>`'s open PRs, `paw github watch <pr>` (`unwatch` = drop/mute); its own login's
  events never come back; first sight baselines; outbox retried ≤5; `<PAW_HOME>/github.json`. `check:github-relay`.
  → [messaging.md#github](docs/notes/messaging.md#github)
- `src/github-teams.ts` + `src/github-app.ts` — `paw github org|teams [--apply]`: a closed, memberless team per agent
  (`@org/<agent>` autocompletes); the relay polls `team:` search (REST, ≤10 teams/2 min, cursor + overlap) and DMs a
  tag as `github` (who, where, comment URL; deduped by id; search sees review comments). `paw github app set|test|ls`:
  a hand-made GitHub App per agent; key 0600 in `$PAW_HOME/secrets/github-apps/`, the keeper re-mints the 1h token
  into the agent's token dir (VM home for sandboxed), persona `claudeArgs: --settings` → GH_CONFIG_DIR + git
  credential helper + bot author; no connector change (A1). `check:github-identity`.
  → [messaging.md#github-teams](docs/notes/messaging.md#github-teams), [messaging.md#github-apps](docs/notes/messaging.md#github-apps)
- `src/github-forward.ts` — `paw github forward on|off|status` (opt-in, one machine per org): the mailbox of that space runs
  `gh webhook forward --org` (backoff, said once per streak, "hook already exists" = another forward) into a 127.0.0.1
  receiver that checks `X-Hub-Signature-256` (secret 0600 in `$PAW_HOME/secrets/`); team tags DM in seconds, claimed in
  the poller's per-team `teams.seen` (exactly once either way); followed-PR events poke a relay sweep. While up
  (`github-forward.json` heartbeat) the keeper polls teams only to reconcile (each every 30 min). `check:github-forward`.
  → [messaging.md#github-forward](docs/notes/messaging.md#github-forward)
- `src/github-react.ts` — `paw github react on|off|status` (default on): a delivered tag DM puts 👀 on its comment/body
  (reviews can't), as the agent's App bot else the operator's gh; once per comment+team (`github.json` `reacted`), never
  retried, never blocks the DM. A comment tagging a follower's team is left out of its follower DM (one comment = one
  DM). `check:github-forward`, `check:github-relay`. → [messaging.md#github-react](docs/notes/messaging.md#github-react)
- `src/inbox.ts` — `paw inbox`: pure reader + shared cursor; `--watch` keeps its own high-water mark;
  `--json` never advances the cursor; `--sent`, `--mark-read`. → [messaging.md#paw-inbox](docs/notes/messaging.md#paw-inbox)
- `src/feed.ts` — `messageText` (THE flattener), `observerEndpoint`, `readConversation`, `pollLoop`. → [messaging.md#srcfeedts](docs/notes/messaging.md#srcfeedts)
- `src/cursor.ts` — forward-only unread cursor shared by inbox + chat. → [messaging.md#srccursorts](docs/notes/messaging.md#srccursorts)
- `paw cotal send dm|ask` sends from a one-shot principal with no inbox — a reply reaches nobody (only
  `paw history`); paw warns on stderr. Headless `cotal join` DOES print DMs to it. → [messaging.md#replies-to-a-one-shot-cotal-send-the-headless-join-missing-dms](docs/notes/messaging.md#replies-to-a-one-shot-cotal-send-the-headless-join-missing-dms)
- Channel replay on restart: since cotal 0.104.2 replayed history (mentions too) is pull-only `(history)`, never a wake —
  still bound it (`paw cotal channel defaults --replay --window 1h`) so `cotal_inbox` doesn't pull it all into context. → [messaging.md#channel-replay-why-a-restarted-agent-gets-flooded](docs/notes/messaging.md#channel-replay-why-a-restarted-agent-gets-flooded)

### paw chat → [chat.md](docs/notes/chat.md)
- `src/chat.ts` — the headline REPL as a persistent human peer (a target the lock-free roster read sees live skips ensure() — no lifecycle lock, no manager — like `paw dm`'s gate, chat.md#a-live-target-needs-no-ensure-2026-12-07); bare `paw chat` = `.`, `--all` global,
  `@agent` filtered (hidden messages never marked read), `#channel`; `--fresh` is the birth verb (fails
  if an agent exists); follows the conversation only when input is empty; the logs view keeps retrying a
  not-yet-written transcript (`TranscriptNotYet`), never gives up for the session. → [chat.md#srcchatts](docs/notes/chat.md#srcchatts)
- `src/chat-preshell.ts` + `chat-banner.ts` + `chat-boot.ts` + `chat-consent.ts` — the instant UI: frame at
  ~25ms, keys from ~250ms, connect behind it; loaders (`◌`) never guessed values (no `offline` from an
  unread roster); lines typed early queue + replay in order; a lost target REFUSES plain lines (never
  #general); restart consent only from a y/n line typed after the question; remote inbox LEDGERED before
  provisioning (`chat-inboxes/<uid>.json`, swept by the next chat). `chat-lookup.ts` + `chat-chooser.ts`: a name
  registered nowhere here paints `kit ◌` + `you → kit ◌>` (files-only check, <1ms; the footer phase says `looking for`),
  the roster settles it — not there → ONE chooser (suggestions · open in another space · quit; `--fresh` named as text),
  a registered name whose folder is gone → `folder-gone` (named, never "no agent"), never a dead prompt, never a guessed
  "not found" from an unread roster; a boot failure self-retries (`refused` included) with the footer counting down, and
  opens the unreachable chooser only when it will NOT retry by itself. → [chat.md#instant-ui](docs/notes/chat.md#instant-ui)
- `src/chat-away.ts` — chat to ANOTHER machine's agent that is offline (teleported, or roster/ledger host elsewhere):
  ONE `○ offline — what you type sends when it's back · start it: <cmd>` note, never the teleport history; lines are
  HELD and sent to its new id when its presence appears; quit prints them. Gate refusal = typed `AwayOfflineError`.
  No cross-machine wake exists. The same hold covers a LOCAL target whose incarnation went offline mid-chat
  (`targetDown`: a restart's bounce, a stop) — never drafted to a dead id; queued unpublished lines are re-addressed
  (`Outbox.retarget`). → [chat.md#offline-on-another-machine-2026-11-11](docs/notes/chat.md#offline-on-another-machine-2026-11-11), [chat.md#a-target-that-restarts-mid-chat-2026-12-05](docs/notes/chat.md#a-target-that-restarts-mid-chat-2026-12-05)
- `src/chat-own.ts` — chat's echo tap + earlier block's read + the messages view's other-peer reads; remote: narrow creds
  only, never the space wildcard — `chat-echo`/`chat-history` for "you"'s own subjects, operator-only `chat-peers` (5 min,
  per read + one renewed live tap) for the TARGET's own DM subjects (every id) + its channel posts.
- `src/chat-views.ts` + `chat-peers.ts` + `chat-tasks.ts` + `mouse.ts` — views logs · chat · messages · beads (←/→ on an empty
  line): messages = chat + the target's traffic with OTHER peers indented right (live tap + earlier rows merged into the
  earlier block; a remote space reads them with `chat-peers`, a switch retires the tap); beads = fullscreen bead
  list, SGR mouse reporting ON only while it is up (wheel scrolls, ctrl+o = select text), off on every way out. → [chat.md#views](docs/notes/chat.md#views)
- `src/chat-backlog.ts` — the earlier block: `paw chat @x` (and every `@name` switch) opens on the last 20 messages
  with x from 24h (`--history N`, 0 = off, `/more [N]` older), between `── earlier ──`/`── now ──`, dimmed, behind a
  `◌` loader; never news (no follow/await/cursor), deduped by id against live. → [chat.md#earlier-block](docs/notes/chat.md#earlier-block) → [remote-mesh.md#paw-chat--paw-web-taps](docs/notes/remote-mesh.md#paw-chat--paw-web-taps)
- `src/chat-stamp.ts` — message times: local `HH:MM` right-aligned on the blank row above each message (no row, no
  shifted text), the day named when it changes; drawn over a trailing blank with `OVER_BLANK` (paintedRows counts it
  as none), your typed line stamped via save/restore cursor; tty only. → [chat.md#message-times-2026-11-16](docs/notes/chat.md#message-times-2026-11-16)
- `src/ux.ts` — THE terminal vocabulary: glyphs `◌ ● ○ ✓ ✕ ⚠ ↻`, `reasonWord` (connection refused · no answer · hung up ·
  no route · dns failed · rejected credentials · reconnecting — never a raw library string on a screen), `problemLine`
  (`<glyph> <what> — <doing> · <you can>`), `presenceWord` (online · working · waiting · offline). One fact in ONE place:
  footer = current state, transcript = verdict changes, `/conn` = history. → [chat.md#vocabulary-2026-11-10](docs/notes/chat.md#vocabulary-2026-11-10)
- `src/conn-state.ts` — mesh connection state for chat / inbox --watch / web: cotal's per-event `warning`/`error`
  (e.g. a raw `timeout` per presence-watch rebind) fold into one state on the hint row (empty while connected; timed from
  the first sign of trouble); ONE line per sustained (2m) streak + one on recovery; auth/permission/unknown print at
  once; `/conn`, `PAW_CONN_DEBUG=1`. → [chat.md#connection-state](docs/notes/chat.md#connection-state)
- `src/outbox.ts` + `src/mesh-publish.ts` — every chat send: paw-owned msg id (`msgID` dedup; reads cotal's
  private `conn.js` (0.192), loud if renamed), transient → `◌ sending…` + backoff ≤90s, then ONE `✕ not sent … /retry`;
  degraded never prints, DNS errors are conn state, status flips live in the footer. → [chat.md#connection-state](docs/notes/chat.md#connection-state)
- `src/link-probe.ts` — a send whose ack timed out PINGs the socket (cotal's public `onConnection`); no PONG in 5s →
  `nc.reconnect()` (nats.js alone takes 4–6 min to notice a silently dropped flow); a reconnect re-sends the in-flight head. → [chat.md#connection-state](docs/notes/chat.md#connection-state)
- `src/images.ts` — `[Image #N]` attachments as TEXT (never a new part kind); stage ephemeral paths. → [chat.md#images](docs/notes/chat.md#images)
- `src/paste.ts` — bracketed paste → one `[Pasted text #N]` message; suppression starts at the START marker. While a paste
  is unsettled chat mutes readline's text AND its refresh (`_writeToOutput` + `_refreshLine`) and repaints the input area
  once from where the paste found the cursor (`pasteAnchor`/`endPaste`) — readline's own count follows a buffer the
  screen never showed. → [chat.md#paste](docs/notes/chat.md#paste), [chat.md#the-draft-is-input-not-history-2026-11-17](docs/notes/chat.md#the-draft-is-input-not-history-2026-11-17)
- `src/multiline.ts` — alt/shift+enter and trailing `\` continuation. → [chat.md#multiline](docs/notes/chat.md#multiline)
- `src/compose-view.ts` — how a draft / sent message READS (pure): one rail (`  │ `) that the continuation
  prompt also draws, pastes inline at their placeholder (≤10 wrapped rows + `+N more`), blank runs folded;
  the cross-session echo parses the wire fences back. `draftRows` lays out the live draft AND the ONE `sent`
  entry it becomes on Enter; `saidRows` your messages read back (earlier block, another session's echo) —
  all stored as typed/parsed and laid out at paint time (a redraw after a resize re-wraps them); `fitRows`
  caps a draft taller than the screen (`… +N more rows above`). The draft is INPUT, painted above the prompt
  by chat's eraseInput/paintInput, never history; its rows are counted as the terminal lays them out
  (src/width.ts, measured in tmux: `wrappedWidth` — a wide glyph wraps whole at the edge, a VS16 one stays;
  readline is handed the same count via `_getDisplayPos` → `displayPos`; `echoRows` adds its caret row at
  the edge). Every clear from a row's start is `CLEAR_BELOW` (src/chat-banner.ts): never a clear-to-end from
  the home row, which tmux copies into the scrollback (Ctrl+L repaints the area one row down). Display
  only — wire text unchanged. → [chat.md#multiline](docs/notes/chat.md#multiline), [chat.md#the-draft-is-input-not-history-2026-11-17](docs/notes/chat.md#the-draft-is-input-not-history-2026-11-17)
- `src/markdown.ts` — markdown → ANSI; never lose content, never eat placeholders. → [chat.md#markdown](docs/notes/chat.md#markdown)
- Also: echo + ↓ picker, modes, `!cmd` (detached from the tty), follow, visual rounds, wait feedback. →
  [chat.md](docs/notes/chat.md) (sections `echo-and-picker`, `modes`, `bang-commands`, `follows-the-conversation`, `visual-rounds`, `waiting-feedback`)

### paw web → [web.md](docs/notes/web.md)
- `src/web.ts` + `web/app/` — localhost-only browser UI on 7788 (busy port throws); exact Origin + Host
  checks; own `web.cursor`; drafts per target; `!cmd`; PRs; search; channels; village; office (the
  space's agent-office viewer in an iframe, `/api/office`); quotes; archive.
  `!cmd` is arbitrary code execution — never expose paw web beyond loopback, with ONE exception: the opt-in
  phone path (`paw web phone on|off` → `spaces/<s>/web-phone.json` 0600, read at start so the launchd job needs no args; `--tailnet-host` + `--tailnet-login` override it; `tailscale serve` → `/m`; src/web-phone.ts), where only the one Tailscale
  login gets in, a proxied request can never pass as loopback, and an ALLOWLIST of routes applies — `/api/bash`
  stays off there, as does anything that runs commands, changes agents' lifecycle or reads files beyond your own
  attachments. `check:web-tailnet`. → [web.md#paw-web](docs/notes/web.md#paw-web), [web.md#phone-tailnet](docs/notes/web.md#phone-tailnet)
- `src/beads-feed.ts` + `/m`'s Beads tab — `GET /api/beads` (needs you / active 72h / done 7d, activity-sorted) and
  `GET /api/beads/<id>` (every comment, ascending), on the tailnet GET-only (else 405); bd failure = 502, never an empty
  feed (a failed closed read too); feed list = `listFeedTasks` (no per-bead `bd show`); seen = `{since, beads}`. → [web.md#beads-tab-2026-12-17](docs/notes/web.md#beads-tab-2026-12-17)
- `src/push.ts` + `web/app/sw.js` — Web Push for `/m`, hand-rolled (RFC 8291 aes128gcm + VAPID on node:crypto): keys +
  subscriptions 0600 in `spaces/<s>/push/` (wrong mode refused), only the `--tailnet-host` daemon sends, live tap only,
  inbound DMs only, suppressed while a phone reports that chat visible (<40s), 404/410 prune; endpoints only on known push
  hosts. `check:web-push`, `scripts/e2e-web-push.ts`. → [web.md#push](docs/notes/web.md#push)
- `paw web` re-execs itself under node when the CLI is bun. → [web.md#node-re-exec](docs/notes/web.md#node-re-exec)
- `src/web-record-watch.ts` — `paw web` follows its space's remote record: a change to how it dials (server, tlsServername,
  signer root, local ⇔ remote; never human/flyApp; baseline = broker-guard-nats' import-time read) → under the launchd web job ONE line + exit 75 (KeepAlive restarts it), in a
  terminal a loud ✕ "restart `paw web`" and it keeps serving; an unreadable record = loud line (launchd: web down until fixed); one stat per 5s. `check:web-record`. → [web.md#follows-the-record](docs/notes/web.md#follows-the-record)
- `src/web-code-watch.ts` — `paw web` follows the checkout it runs from: HEAD settled on a commit that changes `bin/ src/ web/ pnpm-lock.yaml` → launchd job exits 75, a terminal gets one loud ✕ line; node_modules off the lockfile = keeps serving + names the install; a commit beside uncommitted tracked edits, or a running `!cmd`, waits (the relaunch loads the working tree); uncommitted edits alone, releases = nothing. Baseline = src/code-start.ts, loaded by bin/paw.ts before the web graph. `check:web-code`. → [web.md#follows-the-code](docs/notes/web.md#follows-the-code)
- `src/tasks.ts` + `web/app/{tasks,taskspad,board,editlist}.js` — fleet task list on beads (`~/.beads`,
  bd calls serialized); verify UI by COMPUTED STYLE, not class flags. → [tasks.md](docs/notes/tasks.md)

### Agent office → [office.md](docs/notes/office.md)
- `src/commands/office.ts` + `src/office-link.ts` — `paw office connect --space s --url <agent-office> --join-key k [--owner-key k]`
  / `status` / `open` / `disconnect`: link proven with a real `office_look` first; keys + agent tokens 0600 under
  `spaces/<s>/office{,-agents}.json`, never printed or logged.
- `src/office-bridge.ts` (pure + engine) + `src/office-daemon.ts` — hosted by the MAILBOX daemon (re-reads the link
  every 10s): live rows → `office_join`/`office_status` (change-only; tool NAME + repo, never args/paths), offline →
  `office_leave`, agent DMs/channel posts → office chat/say, office chat to an agent → paw DM from the peer `office`, NEVER "you"
  (labelled by agent-office's `sender`; non-owner = "not from the operator"; no sender = guest; `lastHuman` only from
  owner); a waiting agent shows working only on turn progress after its `statusSince` (busy alone can't tell); an
  idle/waiting agent with a Workflow/subagents/background shell still running shows working (`src/office-background.ts`,
  sleep's `rowActivity`, cached by transcript mtime; async Agents are `agentId`, not `taskId`); the agent's own Stop hook
  (connector patch → `src/background-scan.ts` via `PAW_BACKGROUND_PROBE`) publishes `working` + `background: …`, which the
  bridge (local and roster) maps to the office's `running` status. Office chat arrives on ONE join-key viewer
  socket per link (`src/office-feed.ts`, #179): a message to an agent makes only its `chat_read` due; every agent is
  read in one sweep every 4 min (heartbeat; `max(60s, 2s×agents)` while the feed is down) — 15s per agent blew the
  office's Workers Free daily DO budget. One
  sequential worker, local budgets, 429 pauses for `retryAfter`; a 5xx/unreachable office pauses the whole link
  (one probe per 5s→5 min step, its 503 `retryAfter` ≤1h; said for the link once two agents' calls failed, + every 10th — one agent's alone is logged as its own); a `more: true` page keeps the agent due; a refused JOIN KEY pauses the link and keeps the tokens
  (only an unknown agentToken rejoins); the link file gone ⇒ the bridge walks everyone out and never saves tokens
  again (disconnect deletes the link first); errors are `[office]` log lines, never a crash.
  `check:office` (+ real office via `PAW_OFFICE_TEST_URL`/`_ADMIN_KEY`), `scripts/e2e-office.ts`.
- `src/office-roster.ts` + `paw office serve` (#85) — ROSTER mode (`connect --roster all`, or a headless serve with no
  local agents): every live `kind: agent` presence on the mesh, presence-only status; same name on two hosts →
  `<name>~<sha256(id)[:4]>`, same host → newest; office→agent DMs by mesh id (`sendToPeerId`). `serve` = bridge only (no
  mailbox/presence), link from flags > `OFFICE_*` env > stored, stdout logs, SIGTERM keeps tokens. On the broker box the
  space is a remote mesh with `--root /data/cotal` (no new auth). cotal-host: opt-in `PAW_REF` build arg + `OFFICE_URL`/
  `OFFICE_JOIN_KEY` secrets, else a no-op; ONE bridge per office. `scripts/e2e-office-serve{,-remote}.ts`.
  → [office.md#roster-mode-and-the-headless-server-bridge-85](docs/notes/office.md#roster-mode-and-the-headless-server-bridge-85)

### Raycast → [raycast.md](docs/notes/raycast.md)
- `raycast/` — own npm project; shells out to the `paw` CLI (never joins the mesh); per-message read
  state; one refcounted poller per kind; install with `npx ray build -e dev`.

### Tests → [testing.md](docs/notes/testing.md)
- `scripts/check-*.ts` (`pnpm check:<name>`) — hermetic suites; `check:loop` (mesh only) and `check:rail`
  (real manager, enforced isolation). A green suite + typecheck has twice proven nothing about the wire.
- `chaos/` (`pnpm chaos -- --seed N --minutes M [--only B1,B4] --profile local`) — seeded docker chaos run of paw
  as shipped (fake `claude` on PATH, independent observer peer, toxiproxy/nats faults); 10 behaviour oracles read only
  the event log (CLI output, observer, stub receipts, process table); `.github/workflows/chaos.yml` on dispatch — the
  weekly schedule stays off until a recorded all-PASS baseline; proven by src mutants (table in the note). First full
  ci runs (2026-12-05, seeds 123/4242/1010885373): not all-PASS — fixed + still-red list in testing.md's Baseline;
  round 2 (`fix/chaos-round2`): the double bounce, dead-incarnation DMs/chat lines, slow ghost dms, slow links, sleep
  re-forwards and the hang report fixed, B2 un-quarantined; paw-host 6g without swap; round 3: the nats.js abandoned
  dial (the CLI that never exited), retired stand-ins / waking names in the forwarder, /quit's unsent list, the boot
  reconcile spawn refusal and a dm's link drop fixed, the plan re-laid; round 4 (review of PR #171: part of round 3's
  "3 seeds all-PASS" was bought by plan shields + oracles widened after reds): a dm to a live agent takes no lifecycle
  lock (the open weakness, fixed in paw), the shields removed, B3's three fault kinds back, B4 off B9's starts, B2
  needs all three replies, B1's link allowances measured (scripts/measure-dm-link.ts), B10 groups cron fires by their
  `due` stamp; round 5 (fresh runs, 4 seeds): B7's pinned port trapping later dials (harness), a hang's end to every
  peer its report reached, a timed-out spawn with no seat process asked again; 123 all-PASS on 50c02e6, still red:
  B1 reset-bursts under B3's latency (plan collision), B2's outage reply in the seat-rejoin window, B3 `2-order`
  (cotal redelivery); round 6 (no run): B3 "in order" = first hand-offs + `2-redelivered` ≤ 2% (cotal's marked
  re-delivery after ack_wait), chat to a live target skips ensure(), slow links said as slow (measured dials), the
  goodbye flush in every seat bundle, hangwatch silence = the EP_UNANSWERED marker only, broker-backoff B + hermes
  checks green; round 7 (fresh runs, 5 seeds + a repeat, nothing in chaos/ changed): a seat booting under an older
  incarnation's `offline` (cotal ps's name fallback) is starting, not "busy" (wake gate), broker-backoff B3 waited for
  the flow line (it was red 3/9); a forwarder judged by the DM durable's ack floor was REVERTED (it duplicated taken DMs);
  no seed all-PASS on the final head — still red: B4's slow trial vs B6's `paw start` (every plan), a dm to a live seat
  stopped seconds later is lost, B2 `1-twice` from the stub's resend after cotal_dm's "outcome unknown", B3 rule 5 on a
  failed reply, round 5's B1/B2 items. → [testing.md#chaos-suite-chaos](docs/notes/testing.md#chaos-suite-chaos)

## Env knobs (condensed — full text: [lifecycle.md#env-knobs](docs/notes/lifecycle.md#env-knobs))
- `PAW_SPACE` — default space (`paw`); set-but-empty fails loud (it used to mean the live `paw`).
- `PAW_AUTH=1` — JWT-authed mesh (default open localhost).
- `PAW_PERMISSION` — override `bypassPermissions`.
- `PAW_MODEL` — default model for spawned agents (`--model` overrides).
- `PAW_MAX_SEATS` — opt-in cap on live seats this machine's manager admits per space (> `spaces/<s>/max-seats`; a
  refused spawn is a ✕ line; applying a change = `paw restart --full`). → [lifecycle.md#seat-cap](docs/notes/lifecycle.md#seat-cap)
- `PAW_RUNTIME` — `pty`|`tmux`|`cmux`; env > sticky `spaces/<s>/runtime` (`paw runtime <r>`) > pty.
  `paw restart [<r>]` force-bounces; from inside an agent it detaches a child. cmux needs `fullOpenAccess`.
- `PAW_ROOT` / `PAW_ALLOW_ANY_CWD=1` — cwd confinement.
- `PAW_HOME` — state root (default `~/.paw`; releases under it).
- `PAW_RELEASE` — unset = `current` release; `dev` = checkout (loud); `<id>` = pin/rollback.
- `PAW_COTAL_ROOT` — override the cotal root for a space.

## Dev
- ESM, tsx, no build step: `pnpm paw <cmd>`. `pnpm typecheck`, `pnpm check:launch` (+ the other `check:*`).
- Launcher `~/.local/bin/paw` is generated (`sh scripts/install-launcher.sh`), may exec bun (always `--no-install`); verify the manager process is `node …/tsx/…`, never bun.
- **GitHub:** `main` tracks `origin/main` (caffeinum/paw); work lands as branches → PRs → merged on GitHub
  (since 2026-10-19). Local `private-main` is a frozen archive of the pre-2026-09-10 history, never pushed —
  `scripts/githooks/pre-push` refuses it. Visibility is the operator's call.
- pnpm 11 reads settings from `pnpm-workspace.yaml` (`allowBuilds.esbuild: false`, `verifyDepsBeforeRun: false`).
- Full Dev notes: [lifecycle.md#dev](docs/notes/lifecycle.md#dev).

## Conventions
- Build on cotal; contribute generic gaps upstream (per-agent cwd), keep paw-specific bits here.
- Fail loud; never fabricate fallback values.
- Full design: `~/paw-design.md`.

## Deep notes
| file | covers |
|---|---|
| [docs/notes/cli.md](docs/notes/cli.md) | composition roots, commands, mcp, files, bind, global, keeper, start, pacing, launchd, stdout |
| [docs/notes/lifecycle.md](docs/notes/lifecycle.md) | lifecycle.ts, releases, cotal root, node/tsx, manager failures, env hygiene, locks, full Env knobs (cmux socket gate), full Dev |
| [docs/notes/remote-mesh.md](docs/notes/remote-mesh.md) | remote spaces: records, routing, ensure(), human identity, cotal gaps, e2e |
| [docs/notes/control-rail.md](docs/notes/control-rail.md) | the manager control rail (src/control.ts) |
| [docs/notes/cotal-dependency.md](docs/notes/cotal-dependency.md) | cotal 0.192 and every bump back to 0.9 |
| [docs/notes/agents.md](docs/notes/agents.md) | connector, cwd, paw claude, foreground, open/attach, waking |
| [docs/notes/cron.md](docs/notes/cron.md) | paw cron: interface, store, keeper-tick firing, catch-up, tests |
| [docs/notes/sleep.md](docs/notes/sleep.md) | paw sleep / sleep host |
| [docs/notes/sandbox.md](docs/notes/sandbox.md) | sandbox: container — mounts, launcher, refusals, local-space plan, cost |
| [docs/notes/teleport.md](docs/notes/teleport.md) | paw teleport: transports, what moves, the continued-in chain, cutover, marker, fly specifics, e2e |
| [docs/notes/addressing.md](docs/notes/addressing.md) | registry, adopt, rename, rm, named sessions, github, worktrees |
| [docs/notes/status.md](docs/notes/status.md) | paw status, failure, busy, unregistered rows |
| [docs/notes/transcript-log.md](docs/notes/transcript-log.md) | paw sessions, paw log, transcript parser |
| [docs/notes/messaging.md](docs/notes/messaging.md) | dm, mailbox, inbox, feed, cursor, channel replay |
| [docs/notes/chat.md](docs/notes/chat.md) | paw chat and its input pipeline |
| [docs/notes/web.md](docs/notes/web.md) | paw web |
| [docs/notes/tasks.md](docs/notes/tasks.md) | beads task list, pad, board |
| [docs/notes/office.md](docs/notes/office.md) | paw office: agent-office link, the mailbox-hosted bridge, the ~office embed |
| [docs/notes/raycast.md](docs/notes/raycast.md) | Raycast extension |
| [docs/notes/testing.md](docs/notes/testing.md) | check scripts |

kit image guidance: `src/kit.ts` must describe marked screenshot attachments as actual image bytes and `view_image` for other local images, not claim kit is image-blind. failed attachments remain explicitly unseen. regression checks live in `scripts/check-kit.ts`.
