# paw CLI, commands and fleet verbs

Moved verbatim from CLAUDE.md (2026-10-02 split). Index: [CLAUDE.md](../../CLAUDE.md)

## bin/paw.ts

- `bin/paw.ts` — **the endpoint-native composition root** (rewritten 2026-07-02). Imports ONLY
  @cotal-ai/core (registry + contracts) and paw's own command modules, which self-register on
  import; dispatch is paw's own (first word → registry lookup → `run`), no `runCli`, no
  @cotal-ai/cli, no @cotal-ai/manager in the CLI process — per cotal's architecture docs ("build by
  binding core's contracts, not wrapping the CLI"; implementations meet at runtime over NATS, not
  at compile time). Pre-dispatch gating keyed to PAW command names (`NEEDS_MESH`: inbox/msg/ask/
  who/history/watch; `NEEDS_MANAGER`: chat/open/attach/dm/rename/rm/status/ps/stop) runs `ensure()`
  and appends the default `--space` (plus `expandEqFlags` so `--space=x`/`--server=x` reach the
  commands' two-token parsers). No args → paw's own one-screen help. `down` → lifecycle `stop()`;
  bare `create`/`send` fail-loud with redirects (`chat --fresh` / `dm|msg|ask`); unknown command →
  one-line error, exit 1 (no silent fallthrough).
  **`--help`/`-h` on any verb (#78):** answered centrally in bin/paw.ts right after the verb's module
  loads, BEFORE the chat pre-shell, every gate and the verb's `run` — prints `verbHelp` (the registry's
  `usage`, else one built from its positionals/flags; summary; short form) and exits 0. `helpRequested`
  only counts it as a FLAG: not after `--`, not as a value-flag's value; `cotal`/`__complete` keep theirs.
  `paw help <verb>` is the same text. check:dispatch runs every verb's `--help`/`-h` through the real
  bin off a tty and asserts exit 0 + an EMPTY PAW_HOME (ensure's lock/personas would land there).
  `open`/`attach` left NEEDS_MANAGER: they ensure() themselves after `refuseCreateWithoutTty` — off a
  tty they won't CREATE an agent (an existing one still attaches/keeps its tty error).
  **Default space:** `defaultSpaceFor(verb)` (src/space.ts) — for `CALLER_SPACE_VERBS` (cron and the
  spawning verbs open/attach/chat/start/dm/claude) it's `callerSpace()`: PAW_SPACE, else the calling
  agent's COTAL_SPACE, else `paw`. A human shell has no COTAL_SPACE → unchanged. Explicit --space wins.
  **`paw cotal <cmd>` namespace:** spawns `bin/cotald.ts` as a SUBPROCESS (node+tsx via
  `cotaldViaNode`) with mesh ensured + `--space` injected — control-plane verbs (start/ps/stop/
  attach/spawn/despawn, `COTAL_NEEDS_MANAGER`) also bring the manager up. Bare `paw cotal` prints
  the passthrough hint and exits 0.
  **Lazy command loading (2026-10-24):** `src/command-modules.ts` maps every verb → the module that
  registers it; bin/paw.ts evaluates ONLY that module (`loadCommandsFor`). help, `completion`/
  `__complete` (they list the whole registry) and an unknown word load every module first, so the
  unknown-command error still names the full list; `cotal`/`down`/`create`/`send` load none. A verb
  whose entry is missing/stale still resolves via a load-all retry — slower, not broken.
  `check:dispatch` loads each entry ALONE in a fresh node and diffs the map against the full set, so
  a new command file must add its verb there. Saved ~150–250ms native on every non-help verb.
  **The `paw chat` fast path (2026-10-28):** everything above the `// FAST PATH` marker is core-free
  (`log-stamp-boot`, `dispatch.ts`, `remote-mesh.ts`, `space.ts`, and `import type` only); core,
  lifecycle, command-modules and `server.ts` are `await import`s below it. For verb `chat` (short
  forms expand first, so `paw c` too) with stdin AND stdout on a tty, bin loads `src/chat-preshell.ts`
  and paints chat's skeleton frame + puts the tty in raw mode (~25ms from process start under bun,
  ~80ms under node) before the ~200ms core import. `check:chat` walks that import graph and fails on
  any `@cotal-ai/*`/`@nats-io/*` above the marker. Every other verb behaves exactly as before.

## bin/paw.mjs

- `bin/paw.mjs` — **the package `bin`** (`package.json` `"paw": "./bin/paw.mjs"`). Tiny node
  shim: on node ≥ 22.18 it imports `bin/paw.ts` in-process (native type stripping); only an older
  node or a checkout under `node_modules` goes node → repo `tsx` → `bin/paw.ts`. **Every CLI
  launcher's node fallback should exec `node bin/paw.mjs`, never tsx** — tsx made `paw who` 4–5s and
  `paw --help` 5.4s on a loaded box (2731 module resolves) vs ~0.6s native. The global launcher
  `~/.local/bin/paw` is generated from the repo since 2026-12-01 — see [the global launcher](#the-global-launcher).
  The cotal plugin's `pawExec` (plugin/src/index.ts) runs the same launcher template (`PAW_REPO=<root>`) — see below. A clone / `pnpm paw` / PATH symlink does **not**
  need a `dist/` build (`dist/` is gitignored; pointing `bin` at it made `npx github:…` run a
  missing file). On the tsx path it fails loud if tsx isn't installed. Daemons still resolve through `daemonRoot()`,
  never through this file. Cold-start: `pnpm install && pnpm paw release && pnpm paw chat .`
  (`paw release` is still a deliberate first act — `ensure()` never snapshots behind your back).
  Test: `check:commands`.

## the global launcher

(2026-12-01) **The incident:** `~/Github/paw/node_modules` vanished (cause unknown). The hand-written
`~/.local/bin/paw` exec'd `bun bin/paw.ts`; with no node_modules bun silently AUTO-INSTALLED from its global
cache, resolved `@nats-io/nkeys` 2.1.0 instead of the lockfile's 2.0.3, and every command died on
`Cannot find module '@nats-io/nkeys/lib/codec.js'`. The daemons were fine — they run from a release.

**The launcher now lives in the repo:** `scripts/paw-launcher.sh` (template) + `scripts/install-launcher.sh`
(`sh scripts/install-launcher.sh [<dest>]`, default `~/.local/bin/paw`). The installer bakes THE CHECKOUT IT
RUNS FROM as `PAW_REPO` (realpath; `~/Github/paw` on the mac, `~/Code/caffeinum/paw` on the mini — no
guessed list), writes atomically and keeps a different old launcher as `<dest>.bak`. A shell installer, not a
`paw launcher install` verb, on purpose: it has to work exactly when paw's own dependency tree doesn't. The
template un-rendered refuses ("never installed"); `PAW_REPO` in the env still overrides the baked path (the
plugin reads the same variable; absolute or loud, as there).

**What it decides, before every command** (~4ms median over a bare `sh`→exec, measured by
check:launcher; `cmp` of two ~40KB files is the only fork — mtimes can't stand in for it: a `git checkout` back and
forth leaves an identical lock with a newer mtime):
- the checkout is healthy — `node_modules/.modules.yaml` exists (pnpm finished) and
  `node_modules/.pnpm/lock.yaml` (the lockfile pnpm installed, written byte-identical to `pnpm-lock.yaml` by
  pnpm 11 — verified on a fresh `--frozen-lockfile` install) equals `pnpm-lock.yaml` → **run the checkout**,
  silently (CLI edits stay live, as before);
- otherwise (missing, half-installed, or the lock moved under a pull/branch switch with no install) → **run the
  release the daemons run** — `PAW_RELEASE=<id>`, else the `current` pointer, the same precedence as
  `daemonRoot()` — with ONE stderr note (dim on a tty): `paw: running release <id> — the checkout's
  node_modules is missing · fix: cd <repo> && pnpm install --frozen-lockfile`. The release's own tree is
  judged the same way first;
- **fail loud, run nothing** when there's no release, the pointer dangles, the pinned release is gone or
  broken too, or `PAW_RELEASE=dev` (dev MEANS the checkout).

Why the release and not a flat refusal: it is a tree that already passed `paw release` and already runs the
manager/mailbox, so CLI and daemons speak one version, and the fleet stays operable (chat, dm, status) while
the checkout is repaired — a disk-full or a half-done install can take a while. Why not fall back silently:
CLI edits in the checkout are NOT live while the note shows, and the operator must know.

**bun never auto-installs:** every bun exec is `bun --no-install …`. Tested on bun 1.4.4, not assumed: the
flag makes a missing module a loud `Cannot find module`; it lands in `process.execArgv`, so paw's own
`process.execPath + execArgv` re-execs (problems TUI, open, chat's quit-and-open) inherit it. A repo
`bunfig.toml` (`[install] auto = "disable"`) does NOT work — bun reads bunfig from the CWD, not the script's
dir — and `bun -c <file>` treats the file as the entry (`--config=<file>` would work); hence the flag.

**From a release, the CLI knows it:** `releaseOfCode()` (src/release.ts; both `/var` and `/private/var`
spellings) names the release this process's code runs from. `paw release` refuses there (it would snapshot the
release, not the checkout), `paw release --list` says so instead of comparing "the checkout", and
`paw launchd install` refuses (it would bake a release path into the plists). `daemonRoot()` is deliberately
untouched — it is in the manager's launch closure, so changing it would make the next `paw restart` a full
one (check:doctor's A1).

**Every unattended entry point goes through it too** (a reviewer's catch, same day): the launchd jobs — the 60s
keeper tick, the fleet `paw start --boot` after a reboot, the KeepAlive `paw web` — used to bake `<node shim>
<checkout>/bin/paw.ts` into their plists, so a missing tree killed the keeper every 60s, crash-looped web and failed
the reboot's fleet boot, and a drifted one ran silently. `paw launchd install` now renders the template with the
checkout baked to `$PAW_HOME/bin/paw-launcher` (`writeJobLauncher`; a rendered copy survives a branch switch to a
commit without the template) and each plist runs `[<PAW_HOME>/bin/paw-<job>, <PAW_HOME>/bin/paw-launcher, <verb>…]`:
the job's named shim resolves node (nvm's default, or the node baked at install) and runs the launcher with it as
`PAW_LAUNCHER_NODE` — node over `bin/paw.mjs`, NEVER bun (those jobs stay node), the variable unset before the exec
so an agent's own `paw` keeps bun. The note lands in the job's log (`spaces/<s>/launchd{,-web,-global}.log`).
The cotal plugin (`cotal paw <verb>`) runs `/bin/sh <root>/scripts/paw-launcher.sh` with `PAW_REPO=<root>` (and
`PAW_LAUNCHER_NODE` when there's no `~/.bun/bin/bun`), so it gets the release fallback as well. bin/paw.ts and
`pnpm paw` (= `node bin/paw.ts`) are still unchecked — the dev's own invocation.

`cmp`/`readlink` are called by absolute path (`/usr/bin`): with `PATH=""` the template once printed `cmp: No such
file` and then a FALSE "doesn't match pnpm-lock.yaml". The installer refuses a checkout path containing `|`, `&`, `\`, `$`, a backtick or `"`
(the path sits inside `"${PAW_REPO:-…}"`, where `$(…)` would run on every launch; `renderLauncher` refuses the same),
and keeps a SYMLINKED old launcher as the link (the mini's `~/.local/bin/paw -> <checkout>/bin/paw.mjs`: a copy of
paw.mjs at `.bak` finds its root from its own path and looks for `~/.local/bin/paw.ts`).

**Operator steps, per machine** (none of this is live until done; nothing here restarts an agent):
1. `cd <checkout> && pnpm install --frozen-lockfile` if `paw doctor` shows `launcher.deps` ⚠.
2. `sh scripts/install-launcher.sh` — on the MINI this replaces the symlink to `bin/paw.mjs` (node) with the
   launcher, which prefers bun: its CLI verbs run under bun (`--no-install`) for the first time there. Roll back with
   `mv ~/.local/bin/paw.bak ~/.local/bin/paw` (the link).
3. `paw launchd install <the names doctor's launchd.launcher row prints>` — re-renders the jobs' launcher and
   rewrites the plists. It reloads the jobs: `paw web` restarts and `paw start --boot` re-runs (starts registered
   agents that are down, never restarts a live one). Until then `paw doctor` shows `launchd.launcher` ⚠ and
   `paw launchd status` names the jobs still running the checkout raw.
4. `pnpm plugin:install` where the cotal plugin is registered (`~/.config/cotal/extensions`) — the installed copy is
   a build, so neither `--no-install` nor the launcher reaches `cotal paw` until then.
After any later change to scripts/paw-launcher.sh, steps 2 and 3 again (doctor's `launcher` / `launchd.launcher`
rows say when).

**`paw doctor`** reads it back (src/launcher.ts restates the sh judgement; check:launcher holds the two to the
same answers): `launcher` = hand-written (⚠, and says when it lets bun auto-install) / older than the template
(⚠, re-run the installer) / pointing at a non-checkout (✕) / current (✓); `launcher.deps` = the baked checkout's
tree, ⚠ with `cd <repo> && pnpm install --frozen-lockfile` while paw runs the release. `launchd.launcher` = what each installed job
runs after its shim: the checkout raw (⚠, an install from before 2026-12-01) / a missing launcher (✕; the fleet's is
`launchd.fleet`'s row) / older than its template (⚠) / current (✓); its command re-creates the jobs as installed
(the fleet's names, `--space`, web's `--web-port`, `--no-web`/`--no-global` for an absent job).

Test: `check:launcher` (fake checkout + fake releases + a recording bun stub in front of the real bun:
healthy → checkout with `--no-install` and args verbatim; missing / unfinished / drifted → release + one note;
no release / dangling / broken release / dev → loud; node branch; the installer; the REAL bun refusing to
auto-install; the overhead; PATH=""; `PAW_LAUNCHER_NODE` (node, never bun, not inherited, loud when bad); the
three jobs' real argv from `fleetJob`/`webJob`/`globalJob` through `fixedShim` + `writeJobLauncher` — healthy,
missing, drifted, no release; the real chain `pawCli` bakes running `paw global --help`; the plugin's `pawExec`; the
installer over a symlink and a `$(…)` path) and check:doctor's `launcher` + `launchd` blocks.

## bin/cotald.ts

- `bin/cotald.ts` — the COTAL composition root: imports `runCli` (@cotal-ai/cli) + @cotal-ai/manager
  (self-register their commands) + paw's connector (registered as "paw" AND aliased to the manager's
  default agent type "cotal"), then dispatches argv via runCli. **Only ever a subprocess** — lifecycle
  drives the daemons (`up`, `supervise`) through it and `paw cotal …` passes raw verbs to it; the
  operator never invokes it directly. This is the only file allowed to import @cotal-ai/cli or
  @cotal-ai/manager.

## src/commands

- `src/commands/` — the native command modules (one file each, self-registering core `Command`s),
  all speaking the endpoint API directly: `stop.ts` (folder-aware positional via the registry — `resolveStopName`, shared by
  type/unstick/runtime; a folder with NO default whose one agent is an extra — a worktree opened with `--name` — resolves to
  that extra, two extras fail loud naming both (2026-11-21: `paw type /compact` from code-review's worktree said "no agent
  registered"); `--name` is the
  raw cotal-parity escape hatch that goes STRAIGHT to the manager, reaching registry-less agents like
  an auto-numbered `web-2`), `msg.ts` (multicast), `ask.ts` (anycast), `who.ts` (roster), `history.ts`
  (channelHistory / dmHistory god-view tail; positional `clear` fail-louds toward
  `paw cotal history clear --force` — paw's history only READS), `watch.ts` (ep.tap of the whole space
  until Ctrl-C; the tap handler is hardened against non-message frames — control replies carry no
  `from`, and core doesn't try/catch tap handlers, so an unguarded deref would kill the feed for good),
  `runtime.ts` (registers BOTH `runtime` + `restart`: `paw runtime` shows the sticky preference + the
  last-started `manager.runtime` marker LOCALLY, `paw runtime <r>` writes the preference then `ensure()`s
  to apply it, `paw restart [<r>]` force-bounces the manager via `restartManager` — deliberately OUT of
  bin/paw.ts's mesh/manager gating so they self-ensure AFTER writing the preference; a pre-ensure would
  boot the STALE runtime). **Restart-revival:** a manager bounce drops all agents (the manager comes up
  empty; paw's registry is paw's, not the manager's), so both `paw restart` and a `paw runtime` SWITCH
  capture the RUNNING seats FIRST (`managedRows` → `revivalPlan`: ps rows passing `psRowRunning` —
  process up, mesh presence or not; `psRowAlive` dropped off-mesh seats, 2026-10-28), then `reviveAgents`
  re-spawns exactly those from the folder→name registry after the bounce (each resumes its pinned session
  → warm). Idempotent (ensureAgentSpawned reuses a live agent), so a no-op switch doesn't churn; a
  registry-less or vanished-folder name is skipped + reported, never fabricated. This is what makes
  "restart brings everyone back without a manual dm/chat probe" true. Test: `check:commands`.

## paw mcp

- `src/commands/mcp.ts` — **`paw mcp`**: which of the operator's MCP servers paw's agents get (2026-08-12).
  A paw agent launches with **cotal's MCP server and nothing else** — the connector always emits
  `--strict-mcp-config`, dropping every ambient server, because N agents each booting a heavy helper
  eats the machine. Sharing one was possible but had NO surface. **Definitions live in cotal's own
  config** (`globalConfigPath()` = `~/.config/cotal/config.json`, `connectors.claude.mcpServers`) —
  cotal already reads that file, and a second paw-owned format for the same thing is one more place for
  the truth to disagree with itself; **the per-agent SELECTION lives in the persona** (`shareTools:`,
  read by `readShareTools` in session.ts, forwarded by `ensureAgentSpawned` as the start op's
  `shareTools`). **The key is `claude`, NOT `paw`** (`PAW_CONNECTOR`): bin/cotald.ts registers paw's
  connector under the manager's DEFAULT agent type, so cotal looks servers up there — under any other
  key the config parses, cotal reads it, and shares nothing, silently. **The plumbing was ONE missing
  line:** cotal's start op has always accepted `shareTools` (`parseShareSelection` manager-side); paw
  simply never sent it, so per-agent MCP was upstream-supported and merely unwired. **Absent
  `shareTools:` ≠ `none`:** absent ⇒ every declared server (cotal's default, and what makes `add` reach
  every agent without editing a single persona); `none` ⇒ share nothing, a real choice. **Nothing
  restarts an agent** — claude reads MCP config at startup, and bouncing someone's fleet as a side
  effect of editing config isn't a config command's call; each command names the now-stale agents and
  prints `paw restart <name>`. Verified live: added a server, scoped it to one agent, restarted, and
  read the MERGED temp config the process actually launched with (shared server + cotal's own, so mesh
  tools survive). Test: `check:mcp` (hermetic, pure helpers).
  **Opt-in servers (2026-10-28):** `paw mcp add <name> --only a,b -- <cmd|https-url>` / `paw mcp only
  <server> a,b` make a server PRIVATE to the named agents; `paw mcp only <server> --all` shares it again.
  Before, a persona without `shareTools:` got every declared server, so a server could not be private.
  **The mark lives in cotal's config, beside the definitions:** `connectors.claude.pawOptIn: [names]`.
  A paw-side file (`$PAW_HOME/mcp-optin.json`) was rejected because a lost or reset mark turns a private
  server into one EVERY agent gets, silently. In the same file the mark is written and removed in the same
  write as the server (`rm` drops both) and travels with it. It is a CONNECTOR key, not a field on the
  server entry, because that entry goes verbatim into claude's `--mcp-config`. cotal's reader validates
  only `mcpServers` under a connector and its operator/space merge spreads the rest (checked in
  `check:mcp` against cotal's own `readCotalConfigFile`/`loadCotalConfig`). **Grants live in the persona**
  as `mcpOptIn: a,b`, so they follow rename/move/teleport and stay per space. **Selection math**
  (`src/mcp-select.ts`, shared by the listing and the spawn site): `shareTools` absent ⇒ every declared
  server EXCEPT opt-in; `none` ⇒ nothing; a list ⇒ that list; then `mcpOptIn:` is added on top. **`--only`
  wins over `shareTools: none`**, because naming the agent is explicit. A `shareTools:` list that names an
  opt-in server also counts as a grant. cotal knows no opt-in (an absent selection = every declared
  server, opt-in included), so `ensureAgentSpawned` now sends an EXPLICIT list for a claude-harness agent
  once any opt-in server is declared or the agent holds a grant. It resolves the list against the same
  merged config the manager reads (`loadCotalConfig(pawCotalRoot(space))`). With no opt-in anywhere
  nothing changes: absent stays absent. A grant naming an undeclared server fails the spawn loud.
  `rm` and `only --all` strip the grant from personas in every local space so a stale grant can't break
  another space's spawn, and `unshare` can still remove a dangling one. `add` of an existing opt-in
  server without `--only` keeps it opt-in, so a re-add never widens it. `unshare` from an absent
  selection writes only the SHARED rest, because an opt-in name in `shareTools:` would be a grant.
  **Every verb now prints `paw restart <name>` for exactly the agents whose server set changed** (a
  before/after diff of the same math) and restarts nothing. **The listing is short:** `all agents (152)`,
  `all agents (152) except a, b`, or `1/152: alice` for opt-in servers. Limited selections are grouped
  by value, and names are capped at 8 with `+N more` (`--verbose` shows all). **Limits:** opt-in is
  enforced by paw's spawn site, not by cotal. A raw `paw cotal spawn` or an agent's `cotal_spawn` with no
  selection still gets every declared server. Manager-internal revival replays the list stored at
  spawn. **Takes effect** for CLI-initiated spawns at once. Daemon-initiated wakes (mailbox sleep host,
  keeper) run the release, so they need a release + restart; until then they launch an absent-selection
  agent with the opt-in server included. The connector is unchanged. E2E: `scripts/e2e-mcp-optin.ts`.
  **`paw restart <agent>` (src/commands/runtime.ts)** — there was no verb for cycling ONE agent;
  `paw restart` means the MANAGER, and the only way was `paw stop` + `paw start`. It matters exactly
  after a change an agent reads only at startup (a new MCP server, an edited persona), which is when
  bouncing the fleet is the wrong tool. Runtime names and agent names are disjoint, so the positional
  itself says which is meant; an unknown word fails loud naming both possibilities.
  **Harness swap (2026-10-20):** `paw restart <agent> --agent kit|claude [--model M] [-- <kit flags>]`
  edits the persona first (src/swap.ts — printed with the undo, persona untouched on any refusal),
  then restarts. Done BEFORE ensure(), so a refused swap never boots a manager. `parseArgs` (exported,
  `check:commands`) splits at `--`: everything after it is kit's, verbatim (bin/paw.ts already injects
  `--space` before a `--`, and the `#space` hoist stops there). `--agent`/`--model`/`--` only with an
  agent target; `--model`/`--` need `--agent`; `--` needs `--agent kit`; only kit and claude swap. Full
  rules: [kit.md#swapping-a-harness-paw-restart-agent---agent-kitclaude](kit.md#swapping-a-harness-paw-restart-agent---agent-kitclaude).

### A sandboxed agent's own servers: `paw mcp … --to <agent>` (2026-10-28)
`src/mcp-sandbox.ts` (+ the `--to` branch of `src/commands/mcp.ts`). Operator ask: "`paw mcp add` to a sandboxed
agent installs into the sandbox and enables it; also https MCPs, not only cmd."
```
paw mcp add <name> --to <agent>[#space] [--env K=V]… -- <cmd> [args…]        # stdio: cmd must exist IN the VM
paw mcp add <name> --to <agent>[#space] <https://url> [--transport http|sse] [--header 'K: V']…
paw mcp add <name> --to <agent>[#space] --json '<.mcp.json entry>'          # anything else (ws, oauth.clientId…)
paw mcp ls --to <agent>[#space]            # its servers: user scope + the folder's local scope
paw mcp rm <name> --to <agent>[#space]
  add/rm: --force (replace a same-named server), --no-restart, --now (restart even if busy)
```
- **Why a separate target.** The shared servers (cotal config, `shareTools:`/`mcpOptIn:`) never reach a VM:
  `--mcp-config` into it is cut to the cotal server, because shared servers run HOST commands with HOST
  secrets. What a VM agent can load is its own claude config — `/paw/claude` = host
  `$PAW_HOME/spaces/<s>/sandbox/<n>/claude`, whose `.claude.json` `mcpServers` is claude's USER scope. Loading
  it needs the sandboxed launch to drop `--strict-mcp-config` (the feat/sandbox-skills change; persona
  `sandboxOwnMcp: false` restores strict). A VM claude still running strict is detected after the restart
  (`ps -eo args` in the VM) and called out: "installed but not loaded".
- **Direct file write, not `container exec … claude mcp add -s user`.** It works with the VM stopped (a host
  folder), needs no exec channel, and writes the SAME shape — verified by running `claude mcp add -s user` from
  2.1.304 (the image's pin) against a throwaway `CLAUDE_CONFIG_DIR`: stdio = `{type:"stdio",command,args:[],env:{}}`
  (empty args/env included), http = `{type:"http",url[,headers]}`, sse = `{type:"sse",url}`; `--client-id`/
  `--callback-port` add `oauth:{clientId,callbackPort}` (pass via `--json`). `check:mcp-sandbox` pins those
  fixtures. Atomic (tmp + rename), 0600, every other key kept; malformed JSON fails loud and is never rewritten;
  a name clash is refused unless `--force`; `cotal` is reserved; a never-launched agent's file is created (the
  launch's seeding merges into it). Concurrency equals `claude mcp add` from a second process while the agent
  runs, and the restart is checked to have KEPT the entry (fails loud otherwise).
- **"…and enables it" = restart by default.** MCP servers load at claude start. CLAUDE.md forbids restarting a
  live agent without the operator's go — naming ONE agent in `paw mcp add … --to <agent>` is that go, and the
  output says `restarting <n> so it loads <server> (… --no-restart skips this)`. No TTY prompt (agents run paw
  too). `--no-restart` skips (and doesn't even ask the manager). A BUSY agent (paw status's judgement:
  `collectStatus` busy, or mesh `working`/`waiting`) is NOT restarted — the server is installed, the output says
  so and prints `paw restart <n>#<s>` / "re-run with --now". A stopped agent is never started: it loads the
  server at its next start. The restart is paw's own single-agent path (`restartAgent`, as `paw restart <agent>`).
- **Verification** (after a restart, add only): wait ≤90 s for the agent's container, then
  `container exec -w <folder> <id> timeout … bash -lc '/usr/local/bin/claude mcp get <name>'` → `✔ Connected` /
  `! Needs authentication` / `✘ Failed to connect` + claude's `Issue:` line. That is a SEPARATE claude process
  health-checking the config (it starts a stdio server once), the closest proxy available — claude's transcript
  carries no MCP init record, so the agent's own connection isn't readable from the host.
- **Stdio commands run IN the VM.** With the VM running, `command -v <cmd>` is checked there (read-only) and a
  miss is a warning (install it via `paw sandbox shell`; installers default into the persistent home). VM
  stopped → a note, never a guess. `--env`/`--header` VALUES are stored in plain text in the agent's claude dir
  (0600) — same trust as its home; the output names the keys, never prints values (`ls` neither).
- **Remote servers with OAuth.** claude 2.1.304 has `claude mcp login <name>` (and `--no-browser`: print the URL,
  paste the redirect back). In the VM: `paw sandbox shell <n>#<s>` → `claude mcp login <name>` → open the printed
  URL on the host; its `http://localhost:<port>/callback` redirect reaches the VM through the
  [port forwarder](sandbox.md#port-forwarding) (or use `--no-browser` and paste the redirect URL). Inside the
  agent's own TUI, `/mcp` → the server → authenticate does the same. Then `paw restart <n>#<s>`. Tokens land in
  the VM's claude store (`/paw/claude`), so they persist. NOT verified end-to-end against a real OAuth server
  in a VM yet; `claude mcp list` on a fresh config showed `! Needs authentication` for `mcp.linear.app`.
- **Host (non-sandboxed) `--to` target: refused**, naming `paw mcp add <server> --only <agent> -- …` / `paw mcp
  share <server> <agent>` — host agents' servers come from the shared config.
- **Addressing:** `--to <agent>#<space>` (and `--to=`) is hoisted by dispatch (`ADDRESS_ARGS.mcp`: only `--to`
  names an agent; server names, URL fragments, header values and the argv after `--` never do).
- **Also (shared servers):** `paw mcp add <name> <https-url>` needs no `--`; `--transport sse` and repeatable
  `--header 'K: V'` work without `--to` too; `paw mcp ls` = `list`.

### tracepaper direct (2026-10-05)
`src/tracepaper-direct.ts`: when `$PAW_HOME/spaces/<s>/tracepaper-url` holds tracepaper's MCP url (e.g.
`http://127.0.0.1:4321/mcp`), the connector rewrites each launch's `tracepaper` entry from the per-agent
stdio bridge (~17MB each) to `{type:"http", url, headers:{x-tracepaper-cwd:<persona pawCwd>}}` — the server
(≥0.10.3) picks the canvas from the folder. Cutover order: (1) a KeepAlive `tracepaper serve` ≥0.10.3 owns
the port, (2) stop the agent-hosted 0.10.0 server, (3) write the url file, (4) restart agents. Out of order,
an old server ignores the header and frames land on "default". `rm` the file to go back to bridges.
`check:tracepaper`.

## paw files

- `src/commands/files.ts` — `paw files [--limit N] [--channel c] [--path-only] [--json]`: list the
  files that file-bridge endpoints (Telegram, etc.) have shared onto the mesh. PURE OBSERVER, same
  shape as `history.ts` (HUMAN_PEER card, registerPresence/consume/watchPresence all false — never
  binds a durable consumer, never in the roster); reads `ep.channelHistory("files", …)` and keeps
  only messages carrying a `data` part with `proto === "ai.cotal.file"`. **The `#files` channel is the
  convention** (default `"files"`, a dedicated channel NOT `#general`; `--channel` overrides). **The
  feed is DECOUPLED:** each announcement carries the FileEntry (name + **ABSOLUTE** local path +
  size/mime/caption/source) INSIDE the message — no bytes cross the mesh and paw never reads the
  endpoint's stateRoot; it just prints the paths for you (or an agent) to open with a Read tool.
  Renders `<when> <name> (<size>) · <abs-path>` + caption + a dim `from <source>/<sender> · <age>`;
  `--path-only` → bare abs paths (pipe into Read/xargs), `--json` → the raw FileEntry array. The wire
  contract (the `ai.cotal.file` proto + the FileEntry type) is RE-DECLARED locally — paw imports ONLY
  @cotal-ai/core, never endpoint-core. Pure helpers `extractFileEntry`/`formatReceived`/`formatSize`
  are exported + unit-tested. In NEEDS_MESH (mesh only, NOT the manager). **Pull-first discovery:** the
  connector's mesh brief tells every agent files land on #files → `paw files` to list (or
  `cotal_join("files")` to watch live), open the printed path with Read, treat paths as DATA (Read,
  never execute). Test: `check:commands`.

## paw bind

- `src/commands/bind.ts` — `paw bind [--peer telegram]`: the SECURE way to authorize a NEW Telegram
  chat onto the mesh, replacing the insecure learn-first-chat ("first stranger to text the bot wins").
  Mints a **short-lived, one-time code OVER THE MESH** from the endpoint bridge, then the operator types
  `/bind <code>` in the chat they want to authorize. Authorization rests on "you can produce a code
  minted on the trusted side (the mesh)", NOT on "you can talk to the bot" (the bot `@username` is
  enumerable + the token semi-public). **Wire contract** (mirrored EXACTLY on the endpoint side,
  `endpoint-core/src/bind.ts`; re-declared LOCALLY here so bind imports ONLY @cotal-ai/core): a MINT
  REQUEST is a DM carrying a data part `{proto:"ai.cotal.bind-request", v:1}` the endpoint INTERCEPTS
  before its forward-to-chats path (never relayed to Telegram); the MINT RESPONSE unicasts back a DM
  with a readable text line AND `{proto:"ai.cotal.bind-code", v:1, code, ttlSec}`. **Same one path as an
  agent's `cotal_dm("telegram", <bind-request>)`** — CLI and agents share it. paw's side: connect as a
  **DISTINCT, EPHEMERAL peer** (`paw-bind`, its own random `randomUUID()`-derived minted id — NOT
  HUMAN_PEER), registerPresence:true + consume:true + watchPresence:true, resolve the `telegram` peer on
  the roster (fail loud if absent — "is the bridge running?"), unicast the bind-request, WAIT ~10s for
  the reply DM (fail loud on timeout — "old bridge without /bind support"), print the code + the
  ready-to-paste `/bind <code>` line. **Why a distinct ephemeral peer:** consume:true binds a durable
  DM consumer keyed to the peer's id; connecting under HUMAN_PEER would contend for `dm_<you>`, the
  SINGLE slot `paw inbox`/`paw chat` share (cotal allows one active consumer per durable). A random
  per-run id gives bind its OWN short-lived durable that self-retires — zero contention with "you"'s
  inbox. Pure helpers `extractBindCode` (rejects a data part missing `code`/`ttlSec` — never fabricated)
  + `formatBindOutput` are exported/unit-tested (`check:commands`). NEEDS_MESH (mesh only, no manager).
  **learn-first-chat is deprecated** to a documented dev/test-only flag (kept working, insecure);
  `--chat <id>` seeds still work. Verify: `check:commands`.

## src/dispatch.ts

- `src/dispatch.ts` — pure, unit-tested CLI routing, SHRUNK by the endpoint-native rewrite (no more
  alias table — every paw verb is a paw-owned command now; `applyAliases`/`withNamePositional`/
  `isBareDmSend` deleted with their reasons). Three helpers remain: `withDefaultSpace` (append
  `--space` as a TRAILING flag; skip only on a real operator `--space` flag — never a bare `--space`
  word in a message body), `stripCotalNamespace` (peel the `paw cotal <cmd>` prefix so bin routes the
  remainder to the cotald subprocess), and `expandEqFlags` (`--space=x`/`--server=x` → two-token form
  the commands' hand parsers read; only those two flags, positionals untouched). check:dispatch.
  `oneShotReplyNote`: `paw cotal send dm|ask` without `--creds` warns on stderr that a reply to cotal's
  one-shot sender reaches nobody → [messaging.md#replies-to-a-one-shot-cotal-send-the-headless-join-missing-dms](messaging.md#replies-to-a-one-shot-cotal-send-the-headless-join-missing-dms).

## src/names.ts

- `src/names.ts` — `HUMAN_PEER` = `"you"` (the default human name, and the UI's "me" label) and
  `humanPeer(space)` = the operator's WIRE name on a space: the remote record's `human`
  (`paw mesh add … --as` / `paw mesh set --as`), else `"you"`. Every human endpoint card and every
  agent brief uses `humanPeer(space)`. Imports only the leaf remote-mesh.ts (no cycle).
  → [remote-mesh.md#human-name](remote-mesh.md#human-name)

## paw global

- `src/global.ts` — `paw global`: bring up the **always-on GLOBAL agent** — a persistent, usually-idle
  mesh peer with FULL machine access you can DM (esp. from a bridge) to "reach the box". Name is fixed to
  `global` (NOT `telegram` — the bridge itself joins as "telegram", would collide). Rooted at a DEDICATED
  `$PAW_HOME/global` (default `~/.paw/global`) workspace, NOT `$HOME`: it still reaches everything (paw's
  usual `bypassPermissions`, no cwd confinement → Read/Bash anywhere via absolute paths), but a neutral cwd
  avoids colliding with / orphaning an agent the operator already has at `$HOME` (e.g. `/Users/aleks` was
  already `paw`). Idempotent (`ensureAgentSpawned` reuses a live one), warm/resume-pinned, and revived by
  `paw restart` (registered agent). **Fail-loud, never clobber:** if the dedicated folder is somehow mapped
  to a non-`global` name it refuses (proposes `paw rename`/`paw rm`) rather than force-renaming + orphaning.
  Self-ensures (mesh+manager), NOT in bin gating. Surfaced from a bridge via the endpoint-core `/help`
  footer (`--help-footer` / `$COTAL_TG_HELP_FOOTER` → generic `helpFooter` config) + `/switch`/`/who`.
  Exports `GLOBAL_NAME`.
- **The tick always exits (2026-10-31).** launchd starts no new StartInterval run while one is alive, so a hung
  tick silently stops cron, sleep, tidy and global's revival. The mini's tick finished its work on 2026-10-29
  00:41 but stayed alive on a handle left by a stalled team2027 broker connect, and no cron fired for 2.5 days
  (the 5am night roll missed). `paw global` now `process.exit(0)`s once its work is done, and a tick still
  running after 15 min logs `paw keeper: tick still running…` and exits 1.

## keeper unstick sweep

- `src/keeper.ts` — **the unstick sweep, riding the `paw global` keeper tick (2026-09-06).** The case:
  vibeos-landing held 6 delivered-but-unacked DMs for ~17h; every ack-wait cycle redelivered them, every
  redelivery printed a wake nudge in its TUI (the exact repeating you×4/telegram×2 pattern the operator
  screenshotted), and no turn ever drained the inbox while the mesh read a healthy idle agent. `paw
  status` said `⚠ inbox stuck`; nothing acted; `paw restart <name>` drained all six at once. Correlated
  (not proven) with claude's in-place auto-update under the running session ("✔ Update installed ·
  Restart to update" on screen). `unstickDecision` (pure, `check:status`) restarts ONLY: live + `idle`
  (its own word) + `inboxStuck` + transcript QUIET for `STUCK_MS` (10 min — the same local truth as
  `inferBusy`/the busy-guard, so a mid-turn agent is never bounced) + no `failure` (a refused turn can't
  drain either; a restart changes nothing until the cause clears) + a 30-min per-agent cooldown
  (`spaces/<s>/unstick/<name>` marker). `unstickSweep` logs the evidence to stderr before each restart.
  Wired into `globalUp` because the launchd `dev.cotal.paw-global` job is paw's one periodic heartbeat
  (60s); a sweep failure is logged, never fails the tick. Filed upstream as cotal feedback 0c3eddb2
  (asks: redelivery backoff, presence ≠ idle with ack-pending DMs, connector self-heal).

## keeper hang watch (2026-12-01)

- **This home's own human is always told (2026-12-05, chaos B8 `1-inbox-reports` on both seeds of round 2's
  validation).** The report fell due right after B10's broker outage, while the mailbox's "you" was still
  re-registering: the roster had only "observer", the mesh channel counted as landed, and `paw inbox` never got it.
  `tellHumans` now adds this home's own human peer by its wire id whether or not it is on the roster (`withOwnHuman`:
  on an open mesh `local.<human.id>` — never minted by the keeper; on an authed/remote space the newest id the peer
  ledger saw under this home's human name) — its inbox stream holds the DM while the mailbox is away. check:hangwatch.
- `src/hangwatch.ts` + `src/hang-state.ts` — **a hung manager is reported, never restarted.** The case
  (2026-11-30): team2027's manager on the mac (pid 93868, 11 days old) stopped answering its control rail at
  some point; nothing said so until `paw attach` failed with "isn't answering — paw won't start a second one".
  `paw doctor` could already tell — nobody ran it. Now the `paw global` keeper tick (60s) starts with
  `hangwatchSweep()`: for every `spaces/<s>` dir of this PAW_HOME whose manager runs HERE (`managerMatchPattern`'s
  space-exact command signature — never a recorded pid — filtered to this home by `managerOwnerHome`: the
  release path, else the process's `PAW_HOME`; a manager whose home can't be told is logged and left alone),
  one read-only probe: one `ps` on the tick's control handle for the space (10s resolve + 10s ps, remote spaces
  pinned to this machine's instance like every rail), and only on a MISS the broker (`diagnoseConnect`, 3s steps — a
  broker that doesn't answer makes the miss `unreachable`: it says nothing about the manager). Every probe races a hard
  30s cap, spaces are probed concurrently; the tick waits at most 2s for its handles to close, so it can't hang on them
  (the 2026-10-29 hung tick).
  The manager list is the hang watch's own `pgrep` + `ps` (`listManagerPids`/`ownManagers`): a listing that
  FAILED or timed out (exit ≠ 0/1, a signal, a spawn error) throws or marks the pid `unknown` — never "exited".
  A streak pid that can't be looked at skips the tick (record kept, said); a failed pgrep is the space's error
  line. Before this, one slow `ps` under swap read as "the manager is gone" (✓ notification, record deleted),
  and the same hung pid re-alerted 10 min later.
- **One control handle per space for the whole tick, and no broker probe on an answer (2026-12-08).** team2027's broker
  saw ~49 reconnects/min with its live count flat. The keeper's share, per space per tick: the hang watch's own
  `ManagerControl`, the sleep sweep's and the live record's — each an issuer + rail pair — plus the raw TCP + TLS dial
  of the broker check, which never sent CONNECT and was logged as `TLS handshake error: EOF` because the probe destroyed
  its socket the moment `secureConnect` fired. Now the three duties share `sharedManagerControl` (`keeperHangwatch`,
  `keeperOthers` in src/global.ts; closed at the tick's end), the broker is asked only when the `ps` missed, and a
  probe that got through TLS ends the session (`tls.end`, ≤500ms) before it goes. `scripts/e2e-mailbox-load.ts` phase
  C: 9 → 4 connections a tick (the handle's issuer + rail, the sleep sweep's DM-stream cursor read, its status roster
  read). check:hangwatch (a broker never dialled while `ps` answers), check:connect-diag (a real TLS nats-server logs
  no handshake error; on main every probe left one, 20 of 20).
- One sweep per space at a time: `spaces/<s>/hangwatch.lock` (src/lock.ts, NOT waited for — a concurrent
  `paw global` skips the space this tick; stale after 5 min). Records are written through a per-pid tmp file.
- `classifyMiss` (the failed `ps` reply, once the broker answered) — the restart judge's rule
  (lifecycle.md#smart-restart, src/manager-verdict.ts): **only cotal's EP_UNANSWERED marker is silence**
  (control.ts `ManagerReply.unanswered`): the `ps`, or the describe resolving it, unanswered to its deadline, or no
  responder on the manager's rails = `silent` (a redialling manager misses like that too; the streak's 10 min is far
  past its rejoin window). Without the marker: transport words (connection refused, no route, dns failed, hung up,
  reconnecting) = `unreachable`; a credential/permission refusal on the rail (`rejected credentials`:
  Authorization/Permissions Violation, expired auth) = `blind`; anything else = `unknown` — a reply the manager sent
  with an error, a contract mismatch, `not-found`, a local resolve error (paw's own `paw: …` errors named by their
  first clause), no reason at all, and a `ps` still running at the 30s cap (past its own 20s of deadlines: paw's side
  stuck). An `unknown` probe neither counts nor ends a streak and feeds the blind record. Until 2026-12-07 anything
  else was `silent`: a manager answering every probe with an error was reported hung at 10 min (review of PR #171,
  P0 gap 2's twin; `check:hangwatch` "a manager that answers with an error is never reported hung").
- State: `spaces/<s>/hangwatch.json` = the current streak of unanswered probes (pids, since, misses,
  calmMisses, last reason, load, `alertedAt`); absent = none. Any answer deletes it; another pid set starts a
  new streak; an unreachable broker, a blind probe or an `unknown` one neither counts nor ends it. Malformed → the readers
  (problems, doctor, ensure()) fail loud ("delete it to reset"); the keeper moves it aside (below).
- **When it's "hung"** (`sustained`), judged on elapsed TIME: the streak spans ≥10 min with no answer, holds
  ≥3 misses at CALM load (`HANG_MIN_PROBES`, a floor), and the probe raising it is itself calm. A probe already
  gives the manager 20s — ensure()'s own readiness window — and the span clears booting (≤60s), a restart (new
  pid) and a broker reconnect (one epoch refusal; any answer ends the streak). It used to be TEN calm probes:
  a hang that also slows the keeper (each tick pays the hung manager's timeouts, then queues on a lock) got
  fewer ticks and so postponed its own report without bound — chaos B8 (2026-12-04) saw ~8 probes in a
  14-minute freeze and no report. A miss while load1 ≥ 2×cores (pacing.ts' headroom gate) does NOT count and
  never raises the report — a live manager answers late on a starved host (load 141 on 2026-08-21, ~550 after
  the 2026-10-30 login), and a restart would deepen it — and doesn't end the streak either. Bounded: 2h with
  10 misses at ANY load is hung too, the load named.
- **Said once per streak:** the keeper's log line, and on two channels until each LANDS — a macOS
  notification (`osascript display notification`, title/body as argv; refused over ssh / outside a GUI session)
  and a **mesh report**: a DM from the peer `keeper` (sender creds like cron/github) to every human peer on the
  space's roster (`humanPeers`: live endpoint presences with no role or cotal's `operator` — the mailbox beacon
  / chat of each machine; the manager's `role: manager` endpoint, `paw-*` tools and stale records are not
  humans), 20s cap, "nobody online" = a failure. Why: the mini runs headless (its screen is an ssh-tunnelled
  VNC), so its notification and its launchd log reach nobody, and the mac's `--problems` reads only the mac's
  record; the mesh is safe to use here because a manager is only judged `silent` after the broker answered.
  Each channel's delivery is in the record (`told.desktop|mesh = {at?, tries, why?}`, written AFTER the
  `alertedAt` write, so a tick that dies mid-send never re-reports): retried every tick, the mesh only on a
  `silent` tick (the broker just answered), ≤30 tries; the first failure and the giving up are one log line
  each. A failed mesh try keeps its message id per human (`told.mesh.ids`, drafted before the publish) and the
  retry reuses it, so a try that landed but failed its ack or cap is stored once by the 2-min duplicate window
  (chaos B8 seed 123, 2026-12-05: both humans got the report, the tell failed, the next tick sent a second one). Both name `paw restart --full --space <s>` (bounces every agent there — the operator's go); the mesh
  text names the machine it runs on. From then on, while the record is fresh (≤10 min since the last probe) and names a running pid: `paw status --problems` / `paw top
  --problems` show one DEAD `manager-hung` space row (command SHOWN, never bound to a key; the hung ps is never
  waited on), `paw doctor`'s manager row adds `keeper: no answer for 14m, 12 probes, reported`, and ensure()'s
  "isn't answering" error adds the keeper's fact + the command (`keeperHangNote`). The streak's start and end
  are one log line each; the end ("answers again" / "is gone" / "was replaced by pid N") goes once to the
  channels the report reached — on the mesh to the roster's humans AND every peer the report reached (`told.mesh.to`,
  id → name, `withPeers`): chaos seed 1010885373 (round 5) had the report reach observer + you and the end, read off
  a roster that lacked the observer right after the freeze, only you (B8 `2-no-recovery`).
- **A blind watch is said too** (`spaces/<s>/hangwatch-blind.json`): `unreachable` / `blind` / `unknown` probes never count
  as misses, so a watch getting only those would say nothing forever. 2h of nothing else (a gap > 10 min — a
  sleeping laptop — restarts the count) = ONE log line + notification ("can't watch <s>'s manager: … a hang
  would go unreported until this clears"), one line when it sees again. A record that doesn't read (truncated,
  wrong shape) is moved to `<file>.corrupt-<ms>`, said once (log + notification), and the watch starts fresh.
- NEVER restarts, stops or signals anything — the keeper's auto-unstick was removed for exactly that.
- **The rest of the tick doesn't re-ask a silent manager** (2026-12-04, chaos B8): `silentSpaces` hands
  `paw global` the spaces the sweep just judged `silent`; the other-space duties (`revivePendingElsewhere`,
  `sweepOtherSpaces`, `recordLiveElsewhere`) skip them this tick with one log line naming the space and why
  (their revive list and live record stand), instead of each waiting out another resolve timeout against
  the same hung manager. Cron still runs its own honest `ensure()` (docs/notes/cron.md).
- Tests: `check:hangwatch` (streak rules, the cap against a fake manager that never answers / answers late /
  after the cap, a fake broker socket, the sweep, retried delivery, a failed ps/pgrep, two concurrent sweeps, a corrupt record, a blind watch, `humanPeers`, the readers), `check:doctor`,
  isolated e2e `scripts/e2e-hangwatch.ts` (SIGSTOPs its OWN test manager, reads the real `keeper` DM back with
  `paw inbox --json`; not in CI).

## paw start

- `src/start.ts` — `paw start [<name>…]`: **COLD-START the fleet** — ensure mesh+manager, then spawn EVERY
  registered agent (`listAgents` = folders.json defaults ∪ agents.json extras), each resuming its pinned
  session. The verb `paw restart` isn't: restart revives only the agents that were LIVE (from `ps`), so
  after a reboot / `paw down` it brings nobody back; `paw start` sources from the REGISTRY, so it works
  from truly cold (the "can't see/poke agents after a restart" case — issue #10). `paw start <name…>` =
  just those. Idempotent (a live agent reads as "already live", not re-spawned); vanished folders + spawn
  failures (e.g. two-writer guard) are reported per-agent, never fatal to the rest. Self-ensures, NOT in
  bin gating. Live-tested on an isolated mesh (2 offline-registered agents → both cold-started).
  **`paw start --boot` (2026-11-08)** is the login fleet job's mode — see
  [Every space after a reboot](#every-space-after-a-reboot-2026-11-08) below.

## spawn pacing

- `src/pacing.ts` — **spawn pacing: the anti-thundering-herd gate for fleet revival (2026-08-21).**
  The incident: a machine deep in swap (14.4/15.3GB, load 141 on 10 low-power-throttled cores) missed
  a lease renew → manager restarted → revival respawned SEVEN agents in a burst, deepening the exact
  starvation that caused the loss. The revival loops were already sequential, but on 0.25 spawn is an
  ACCEPTANCE and mesh-live lands when the connector registers presence — the heavy part of a claude
  boot (transcript resume, MCP servers) continues after, so boots overlap almost completely.
  `awaitSpawnHeadroom` waits (poll 5s) for load1 < ncpu×2 before each spawn in `reviveAgents`
  (runtime.ts), and ONCE per batch in `paw start` (then the batch spawns in parallel — 2026-10-30: the
  post-login boot at load ~550 waited 90s PER agent, ~10 min for the boot list) — BOUNDED at 90s, then spawns anyway: an agent that stays down is the
  other failure (its name is unresolvable on the roster — the wake gap). **No message is lost either
  way:** DMs to a down agent queue in its durable JetStream consumer and deliver on reconnect (the
  INBOX column); the gate only widens the not-yet-resolvable window. 0.25's lease fix held twice in
  the same log ("renew had in fact landed … keeps serving") — the burst was paw's own amplifier, now
  removed. Pure/injectable (sampler, sleep, cpus); tested in `check:commands` (10 assertions).
  NOTE: `reviveAgents` runs in the CLI process (live from the checkout), but a SELF-restart's
  detached child runs release code — cut a `paw release` for full coverage.

## paw launchd

- `src/commands/launchd.ts` — **`paw launchd install <name>… | uninstall | status` (2026-08-24):** the
  fleet + `paw web` at LOGIN. paw's daemons are lazy (first `ensure()` starts them), so after a reboot
  nothing ran until the operator typed a paw command — the 2026-08-21 reboot left the fleet down for
  hours. Two jobs, deliberately different shapes: `dev.cotal.paw` = `paw start <names> --space <s>`,
  RunAtLoad, **NO KeepAlive** (a one-shot; KeepAlive would re-run it every ThrottleInterval and re-wake
  agents the operator deliberately stopped); `dev.cotal.paw-web` = `paw web --no-open`, KeepAlive (a
  long-lived server is what KeepAlive is for). **The agent list is explicit and baked into the plist**
  — `paw start` with no names is the 28-agent herd; with no names, install captures the LIVE fleet and
  fails loud if nothing is live. Runs node over the CHECKOUT's `bin/paw.mjs` through paw's launcher
  (`$PAW_HOME/bin/paw-launcher`, since 2026-12-01 — the release when the checkout's node_modules breaks, see
  [the global launcher](#the-global-launcher); the daemons still resolve through the release), PATH written from `toolDirs()` because launchd
  gives a minimal env (`nodeBin`/`toolDirs` now exported). Logs at `spaces/<s>/launchd{,-web}.log`.
  **Named launchers (2026-10-19):** each job execs its OWN copy of the nvm shim, `$PAW_HOME/bin/paw-fleet`
  / `paw-web` / `paw-global`. macOS lists a launchd agent in System Settings → Login Items → Background
  Items under its executable's basename (`sfltool dumpbtm`: Name = basename of Executable Path), so the
  old shared `$PAW_HOME/bin/node` made all three read "node", indistinguishable from any other node job.
  Existing plists keep the old shim until `paw launchd install` is re-run. Since 2026-12-01 the shim no longer execs node itself: it
  exports the node as `PAW_LAUNCHER_NODE` and execs `/bin/sh "$@"`, `$1` being the launcher.
  bootout-then-bootstrap so a re-install replaces the running definition; install also RUNS the fleet
  job immediately (idempotent). Verified live: fleet job exited 0 under launchd ("10 already live"),
  web job running and listening on 7788 after handing over from a manual `paw web`. Pure helpers
  (`parseLaunchdArgs`, `renderPlist`, `fleetJob`, `webJob`) tested in `check:commands` (19 assertions).
  **Third job — `dev.cotal.paw-global`, the KEEPER (2026-08-26):** `paw global --space <s>` on a
  60s `StartInterval` (RunAtLoad, no KeepAlive — the command exits by design; idempotent, a healthy
  tick is one ps round-trip). WHY: `global` is the wake authority (`cotal_dm("global","wake <name>")`),
  and the fleet job runs ONCE at login, so once global exited nothing brought it back — the whole
  convention was dead and `personal` had to shell out `paw start` itself (operator screenshot,
  2026-08-26). Only global gets this: a periodic re-run of the FLEET job would re-wake agents the
  operator deliberately stopped (`renderPlist(fleet)` is asserted to carry no StartInterval).
  `--no-global` opts out. Gotcha met on install: zsh does NOT word-split `$NAMES` — passing a shell
  variable of names to `paw launchd install` bakes ONE bogus quoted name into the fleet plist; pass
  the names literally (or `${=NAMES}`).

### Every space after a reboot (2026-11-08)

**Incidents:** the mini rebooted 2026-11-07 04:07 and the mac 2026-11-01. The fleet job ran `paw start <names>
--space paw` and brought `paw` back; team2027 — a REMOTE mesh (`spaces/team2027/remote-mesh.json`, the fly broker),
never in any plist — stayed down (lizard, paw, mcpc, evals-intern) until someone noticed.

**There was no reliable "was live" record.** `restart-revive.json` exists only while a `paw restart` is unfinished;
the manager's ps dies with the machine; sleep records say who is asleep, not who was up. So:
- **The keeper writes one** (`src/boot-live.ts`): every 60s tick, `spaces/<s>/live.json` = `{space, bootAt, at,
  names}` for its own space (inside the tick's manager handle, after the sleep sweep) and for every OTHER space whose
  manager runs on this machine (`managerProcs`; never starts one; 30s ps cap per space). `names` = ps rows whose
  process runs (`psRowRunning` — the rule `paw restart` revives by), with a persona here, not asleep. On a remote space
  the rail is pinned to this machine's manager instance, so another machine's seats never appear. A ps that doesn't
  answer never overwrites the last good record.
- **The hold:** `bootAt` = this machine's boot time. A record from an EARLIER boot is not overwritten for
  `BOOT_HOLD_MS` (1h) after boot, or until the fleet job re-stamps it — the keeper ticks while the fleet job is still
  bringing agents back, and that half-empty snapshot must not become "what was live".
- **The fleet job is `paw start --boot <names…> --space <s>`** (`src/reboot.ts`): the plist's space first — its baked
  names (unchanged) ∪ its record; then every other space — its record, nothing else. Per name: recorded asleep → stays
  asleep; teleported → skipped; on a remote space the persona must be here with `machine:` = this machine's name there
  (`machineName`, src/host-stamp.ts) — another machine's or an unstamped persona is skipped and named.
- **Conservative by construction:** a space with no record starts NOTHING (never the whole registry — the herd), and
  the log names the agents hosted there with `paw start <names> --space <s>`. A `paw stop`/`paw sleep` leaves the
  record within one tick. Accepted gap: a stop in the last minute before a reboot comes back.
- **Unreachable broker:** a space whose start throws (ensure/connect) is retried after 10s/30s/60s/120s/240s (6 tries,
  ~7.5 min), each failure logged; then `✗ <space>: gave up`, the other spaces still run, every read record is
  re-stamped (names kept), and the job exits 1 naming who is down and the exact `paw start … --space` to finish.
- **Why other spaces are NOT baked into the plist:** their list changes with every hire/stop/sleep; a baked one is
  stale by the next reboot. Install still bakes only the plist space's names; the argv is the same on every run
  (idempotent). An OLD plist (no `--boot`) keeps starting only its own space until `paw launchd install` is re-run —
  `paw launchd status` warns (`fleetJobBoots`).
- Tests: `check:reboot` (record/hold/restamp, keeper spaces, planSpace, runBoot retry/give-up/stuck, the plist argv).

## src/stdout.ts

- `src/stdout.ts` — `writeOut`/`writeJson`: stdout writes that cannot be truncated by process exit.
  **The 2026-08-03 bug, surfaced by the Raycast extension:** `paw inbox --json` under **bun** with
  stdout on a **PIPE** delivered a 150 KB payload as 64900 / 97259 / 129725 bytes — a different cut
  each run, exit code 0, no error either side; the extension reported "paw returned unparseable
  output" on a body that BEGAN as valid JSON. Under node+tsx the same command was byte-correct every
  run, and switching the emitter to `writeSync(1, …)` made bun correct every run. **What is NOT
  established: the mechanism.** Minimal repros (a big `console.log` under bun with an explicit exit,
  with a natural exit, and after a socket teardown) all came out WHOLE — so "bun drops buffered stdout
  on exit" is NOT a sufficient explanation and must not be repeated as one; something about paw's real
  teardown (many sockets, JetStream consumers, timers) is needed to trigger it. A defence whose
  necessity is MEASURED, not understood. It hides easily — redirecting to a FILE writes synchronously
  and comes out whole, and `paw … | wc -c` comes out whole because a fast reader keeps the pipe
  drained; it bites only a consumer that pipes and reads at its own pace, i.e. exactly the `--json`
  paths. `writeOut` loops on partial writes (a pipe accepts only what fits — treating a short write as
  done IS the truncation) and retries EAGAIN/EINTR, letting a real EPIPE surface. Human-facing prose
  stays on console.log: a torn line is visible to a person, silently truncated JSON is not. Test:
  `check:stdout` — which asserts the PROPERTY (a 400 KB payload arrives whole through a pipe, 5×
  under bun) and honestly is NOT a reproduction of the original failure, since that needs a live mesh.

## paw tidy
`src/commands/tidy.ts` — `paw tidy [--older 1h] [--min-mb 20] [--dry-run] [<name>…]`. Built 2026-10-15 after
swap hit 23 GB: 8 agents that looked idle held dev servers, emulators, tsc runs and days-old orphans. Cotal's
`idle` only means the turn ended (hooks: UserPromptSubmit → working, Stop → idle); background bash, background
subagents and scheduled wakeups are invisible to it (upstream idea 431c9f15: presence "obligations"). Only the
agent knows whether a `next dev` is a subagent's live test or a leftover, so paw ASKS: one DM per live agent
listing its `task`/`bg` items plus orphans it detached itself (younger than its live process), above the age
and size floors. It never kills anything. Orphans of an earlier incarnation have nobody to ask — printed as a
`kill` hint like `paw top`. First manual run: 6/8 agents replied within minutes, killed 6 leftovers, and evals
correctly KEPT two dev servers its subagents were mid-test on. `pnpm check:tidy` covers selection + args.

**Keeper sweep** (`tidySweep`, same day): the 60s `paw global` tick runs it at most every 6h (stamp in
`spaces/<s>/tidy.json`), floors 2h + 100 MB, and asks about a pid ONCE — an agent is re-asked only when a NEW
process appears, so a kept dev server never earns a nag. A DM only, never a kill; failures are logged, never fail the tick.

## paw nice
`src/commands/nice.ts` + `niced()` in src/connector.ts — built 2026-10-15 when the box sat at load ~48 on 10
cores from agents' parallel `tsc`/`next build`/`bun test` while the operator's UI lagged. Every claude launch
is wrapped `/usr/bin/nice -n <n> claude …` (nice execs, so cotal's tracked pid IS claude; every tool, build
and dev server inherits). Value: persona `nice:` (0–20, 0 = no wrapper) > `PAW_NICE` > `DEFAULT_NICE` 10; a bad
value throws. `paw nice` shows WANT vs NOW per live agent; `paw nice <name> <n>` writes the persona and
renices the live tree; `--apply` renices the whole fleet to its configured values with no restart.
Gotchas: macOS `renice -n X` is an INCREMENT (the first --apply stacked +10 on already-niced builds → 20);
use the absolute `renice X -p pid`. A non-root user can lower priority but never raise it back — `paw nice
<name> 0` on a running agent only takes full effect at its next start (or `sudo renice`).

## paw doctor

(2026-11-11) `paw doctor [--fix] [--space <s> | --all] [--offline] [--verbose] [--json]` — paw's health on
THIS machine: machine rows plus one section per space under `$PAW_HOME/spaces` (paw first, then the shell's
`PAW_SPACE`, then the rest). One line per fact in ux.ts's vocabulary (`✓ ⚠ ✕`, reason words), a non-ok row
gets ONE follow-up line: `--fix: <action>` (class A), `you: <command>` (class B) or `--fix: skipped — <why>`.
Exit 0 iff no ✕ is left (after fixes); a failed fix exits 1. `--json` = `writeJson` only.

**Gating.** `doctor` is in neither NEEDS_MESH nor NEEDS_MANAGER and is in bin/paw.ts's `ALL_SPACE_VERBS`: no
`--space` is injected, so the shell's `PAW_SPACE=team2027` never narrows a machine checkup (an explicit
`--space` still does; an unknown one fails loud listing the spaces). Without `--space` it resolves no default
space at all, so an empty `PAW_SPACE` (which every other verb refuses) still gets its ✕ `env.space` row. It
starts nothing — the one exception is `ensureMailbox` as an explicit `--fix`.

**Which processes are paw's, and whose.** A daemon is matched by its ARGV, never by words its command line
contains (`daemonArgs`): argv0 is node/bun/tsx, then node flags (and their values) or a tsx cli, then
`…/bin/paw.ts mailbox --space <s> [--home <dir>]` or `…/bin/cotald.ts supervise --space <s> --server …` and
nothing else. A shell, a grep or an agent's own Bash-tool zsh naming those words is never listed and never
signalled (QA found the first cut SIGTERMing exactly those). A manager's home is the one its release lives
under (`<home>/releases/<id>/bin/cotald.ts`), else its env's `PAW_HOME` (none = `~/.paw`); a mailbox's is its
`--home`. The manager, `manager.tmpdir`, `ui`, `presence`, `agents.folder` and the mailbox fix look at THIS
home's manager only: another home's is a ⚠ fact with no command (from a test home with a `paw` space dir the
live manager reads `pid N belongs to PAW_HOME ~/.paw, not this one`, never a "restart" for the live fleet), and
no mailbox is started on a space another home's manager serves. Another home's mailbox is a ✕ conflict only
when this home runs daemons on that space too; its command is `kill <pid>` of the TEST home's mailbox (theirs
from `~/.paw`, ours from a test home) — never `paw down`, which stops the space's manager by signature,
whatever home owns it. A gone home's mailbox is only `daemons.orphan`'s row.

**Rendering.** On a tty a fact line is cut to the width (one line per fact); the line the operator acts on
(`you:`, `--fix:`), a fix's error and the footer WRAP under their head, never cut. A cut fact adds
`· --verbose shows cut lines whole` to the footer; `--verbose` prints it whole, and a row whose fact is an
error carrying its own fix (signer, container.token, node, presence refused, remote, registry, check failed)
keeps the whole message in `items`. A segment doctor can't read is left out (`pid N · release <id>`, no
"unknown runtime"); a hung manager whose log names no cause reads `isn't answering (no answer in 2s)`.

**Files.** `src/doctor.ts` (args, run, render, JSON, the verb), `src/doctor-checks.ts` (the `DoctorCtx` —
ONE `ps -axww -o pid=,ppid=,command=` snapshot, every system call and network probe injectable — and one
exported function per check id), `src/doctor-locks.ts` (lock inspection), `src/launchd-plist.ts` and
`src/signer-root.ts` (leaves moved out of `commands/launchd.ts` / `commands/mesh.ts`, which re-export them:
importing a command module would register its verb from doctor's and break check:dispatch).

**Checks** (id → source):
- machine: `disk` (statfs where $PAW_HOME lives; ✕ <2 GiB, ⚠ <10 GiB), `node` (`nodeBin`, brew = ⚠, no
  native TS = ⚠), `node-options` (`stalePreloads`), `env.space` (empty = ✕), `tmpdir` (`durableTmpPath`, A:
  mkdir/chmod 700), `release` / `release.staging` (A: `.staging-<id>-<pid>` dirs whose pid is dead — NOT
  `cleanStaging()`, which would also delete a snapshot in progress) / `release.count` (>10 ⚠) /
  `release.in-use` (a process on a release gone from disk; command by process kind), `launchd.fleet|web|global`
  (`readJobPlist`, `jobState`; shim/nvm.sh/node/bin existence; old plist without `--boot`), `registry`
  (`readMeshRegistry`; unusable record ✕), `registry.leftover` (A, gated), `daemons.orphan` (A, gated), `locks`
  (`~/.claude.json.paw-lock`, settings `.paw-lock`; A), `pins` (two personas on one resume = ✕), `cmux` (only
  when cmux is in use; `cmuxAutomation`), `container.root|apiserver|token` (only with a sandboxed persona or an
  apiserver plist; `diagnoseInstallRoot`'s own command), `worktrees` (`git worktree list --porcelain` prunable).
- per space: `broker` (`diagnoseConnect`; a local broker down with no manager is a ✓ fact), `signer` (A: chmod
  600; else `checkSignerRoot`'s message) and `name` (remote only), `manager` (wrapper/child pairs count once;
  duplicates, bun, no answer = ✕ with the log's cause + the keeper's streak for that pid ([keeper hang watch](#keeper-hang-watch-2026-12-01)); none of this home's while `live.json` names agents = ✕
  with `paw start <names>` — the problems view's own manager-down rule, `classify()` from src/problems.ts), `manager.tmpdir`, `ui` (tmux only), `mailbox` (another
  home's = ⚠ fact, or ✕ B `kill <pid>` when both homes run there; none while this home's manager runs or
  agents sleep = ⚠ A `ensureMailbox`), `presence` (local, broker up,
  manager running), `agents` (online, this home's manager answering: the problems view's own read,
  `collectProblems([s])` capped at 4× the probe cap — dead/stuck/asleep-with-mail/elsewhere/idle-bg, ✕ when any
  is dead, command `paw top --problems`; folder-gone/wake-failed/sleep-corrupt are left to `agents.folder` and
  `sleep`, which also work `--offline`; a failed read is ⚠, never ✓), `locks` (A), `agents.folder` (registry fact; live in the manager's ps = not gone),
  `frozen`, `sleep`, `chat-inboxes` (remote spaces only — a local one has none; A `sweepOrphanInboxes` capped
  8s, re-reads the ledger after: a dead chat's inbox still there = a failed fix, never a ✓), `empty` (B `rm -r`,
  never auto).

**Safety classes.** A (`--fix` runs it): touches no live agent, loses no data, is what paw would do itself on
its next use, re-validates its precondition right before acting, idempotent. B (`you:` — printed, never run):
anything that restarts/stops/despawns a manager, agent or hub; deletes operator data (personas, spaces,
releases, broker streams, worktrees); edits operator config (shell rc, cmux.json, the apiserver plist, launchd
plists); any `launchctl bootstrap|bootout|kickstart`. Every B command that would bounce agents carries
` (bounces every agent in <s> — your go)`. C: a fact only. A check that throws is `✕ check failed: <message>`,
never a skip; a row that doesn't apply is omitted. A capped probe (2.5s) says `no answer in <cap>`.

**Gating machine-wide repairs.** `registry.leftover` (drops a `~/.cotal/meshes` record) runs only when
`COTAL_HOME` is set or `PAW_HOME` is unset/`~/.paw`; `daemons.orphan` (SIGTERMs a mailbox whose `--home` dir is
gone — the ONLY signal doctor ever sends, re-matched right before) only when `PAW_HOME` is unset/`~/.paw`.
Otherwise `--fix: skipped — PAW_HOME is a test home; machine-wide repairs run from ~/.paw`: a test home's
`--fix` must never edit the operator's registry or kill real daemons.

**Restart-free.** Doctor is CLI-only and live the moment it merges. Nothing it adds is a manager-fingerprint
input (src/manager-fingerprint.ts): the files of `bin/cotald.ts`'s import graph (lock.ts, sandbox.ts,
remote-mesh.ts, session.ts, server.ts, space.ts, host-stamp.ts, gui-session.ts, cotal-root.ts, connector.ts,
names.ts, hub/*, kit.ts, …) and the launch-closure declarations of lifecycle.ts/release.ts stay byte-identical.
That is why `doctor-locks.ts` MIRRORS lock.ts's private `holderPid`/`breakIfStale` instead of exporting them
(check:doctor runs the same fixtures through `withFileLock` to keep them agreeing — doctor is stricter only in
keeping a live paw/cotal holder past the stale age), and why lifecycle.ts got NEW declarations only
(`stalePreloads`, `durableTmpPath` — a 4-line twin of `daemonTmpDir` minus the mkdir —, `cmuxAutomation`,
`lifecycleLockPath`). check:doctor's A1 test archives `git merge-base HEAD origin/main` and compares every
graph file + closure declaration + the dependency manifest.

**The frozen-copy rule (2026-11-11).** A teleported persona (`teleported:`) is a frozen copy; if its pinned
transcript here was written AFTER `teleportedAt`, one session continued on two machines (the tracepaper
incident) — `frozen` ⚠ offers `paw teleport <n>#<s> --back` or `paw adopt <folder>` (which makes
`<n>-<machine>` here). Doctor never chooses.

**Tests.** `check:doctor` (hermetic: fixture PAW_HOME/HOME/COTAL_HOME set before any import, fake ps/launchctl/
plutil/statfs/probes; every check id ok + non-ok with exact facts; lock.ts parity; every class-A fault fixed
then a second `--fix` = `fixed: []` and a byte-identical tree; the static guard — no stop/restart/despawn/prune/
delete identifier, `ctl.` only `ps(`, one `process.kill` in the orphan fix; golden render; JSON; args; A1; a CLI
smoke under `--offline` < 1.5s). `scripts/e2e-doctor.ts` (QA, the real wire): private nats-server + an isolated
space; a SIGSTOPped manager reads ✕ `isn't answering`, the command is printed and the manager is left stopped.

**Out of scope.** Stopping/restarting/despawning anything but a gone home's mailbox; deleting operator data;
editing config; per-agent health (`paw status`); remote presence/broker memory; other machines; hub, office,
telegram, kit/hermes/acp binaries, cron, foreground registry, live.json; pending-cutover detection; running
`--fix` from any job; launchd/plutil/container/cmux rows off macOS.

## paw hire

`paw hire "<task>" [--agent claude|kit|grok|codex] [--space s]` (src/hire.ts, 2026-11-24) — a new agent for one
task in one command. The operator's ask: "it is the first prompt to the agent … the agent renames itself to some
really short name that matches the task … use my words verbatim … then start working on it … we automatically
drop into the chat with that agent in only mode".

- **Birth.** An EXTRA agent at the current folder (`registerInstance`, so a folder that already has its default
  agent can hire more) under a temporary `hire-<6 hex>`; `--agent` is applied before the spawn (`applyAgentType`,
  what `paw chat --agent` uses). Default claude. `kit` = kit's defaults (provider codex), `grok` = kit
  `provider: grok` + `model: grok-4.7`, `codex` = kit `provider: codex` with kit's default model (no pinned id to
  go stale). Not `paw chat --agent codex`, which is cotal's codex connector. Argv is checked BEFORE anything boots: hire is not in NEEDS_MANAGER, it `ensure()`s
  itself after parsing, so a typo never starts daemons.
- **First message.** Sent as a DM from you (`sendAsYou`, so kit — which takes no launch prompt — gets it the same
  way): a short preamble — pick a 1–2 word kebab-case name reusing the operator's own words, run `paw rename
  <name>`, END the turn — then the task verbatim as the last thing in the message (`hireBrief`).
- **Self-rename.** `paw rename <newname>` (one argument) inside an agent renames that agent; so does naming
  yourself (`callerIs`). It can't run in the agent's own turn — the rename restarts the agent, which would kill
  the command half-way — so it does what a self-archive does: the refusals (bad/taken/same name) run in the
  turn, then a detached child (`spawnDetachedHandoff` kind `rename`, keyed by the old name, `PAW_SPACE` pinned,
  log `spaces/<s>/rename.<old>.log`) waits for the turn to END (`turnReader` + `waitForTurnEnd`), renames +
  respawns on the same pin, and DMs the agent under its new name ("you are X now — carry on"), which is when it
  starts the task. Right before anything moves it re-reads the turn: a line the operator typed during the wait
  started a new turn, and that one is waited out too (the stop would kill it). A failure after the wait is DMed
  to the agent too (it is waiting to be woken). `renameSelf`/`renameChild` take their outside reach as deps.
- **Following the rename.** Every on-disk rename (`renameAgentOnDisk`) writes `spaces/<s>/renamed.json`
  (`old → { to, at }`, src/rename-trail.ts). The trail is read and validated BEFORE the persona moves, so a
  corrupt file fails the whole rename (naming the file) instead of half of it. `paw chat` checks it every second for its current target and
  follows renames made since its process started (`performance.timeOrigin`, so an old trail out of a reused
  name never pulls a chat away); a target that is NOT registered any more follows the whole trail, so the
  command a non-tty hire printed still works after the rename (`followTarget`). A remote space isn't polled
  (its renames happen on another machine). On a follow the chooser closes: target, `--only` filter, prompt and banner switch and it says
  `↪ old is "new" now (renamed) — following it`. This works for any rename, not just a hire. Messages from
  before the rename stay under the old name, so the filtered view no longer shows them.
- **Chat.** On a tty hire runs `paw chat @<name> --only` in-process (the name re-read from the trail first);
  `--only` is chat's existing flag: the view filtered to that one agent. Off a tty it prints the command and
  exits 0.
- **Space.** Inside an agent, `rename` and `hire` act on its COTAL_SPACE when the space was only defaulted —
  via `archiveSpace` (src/archive.ts), NOT CALLER_SPACE_VERBS: src/space.ts is in the manager's import graph and
  editing it forces a full manager restart (check:doctor A1).
- **Argv.** A task starting with `-` works quoted (an argument with whitespace is the task) or after `--`.
- **`paw hire @name ["<task>"]` (2026-11-25).** Live: `paw hire @coach` made the whole "@coach" the task, and the
  agent was briefed with the task "@coach". A leading whitespace-free `@word` (before the task, not after `--`)
  is the NAME: lowercase kebab-case (`checkHireName`, else fail loud with the `--` hint), refused if taken in
  the space BEFORE anything boots, registered directly under it (no `hire-<hex>`), and the brief has no
  self-rename step (`hireBrief(task, name)`). A bare `@name` asks for the task at `hire › `. `paw hire -- "@me"`
  keeps a literal @-task; a quoted `"@x do y"` (whitespace) is the task too.
- **Self-naming brief wording (2026-11-25).** The agent ran `paw rename coach`, then checked `paw status`
  mid-turn ("the rename is queued but hasn't landed yet…") and asked "what should i coach?" in the same turn.
  The brief now says: end the turn at once with one short line; do NOT run `paw status` (the rename only
  lands after the turn ends); an unclear task's question waits for the turn that begins with the wake DM.
  `renameSelf` prints the same, and the wake DM says "ask your question now".
- **Nothing lost during the switch (2026-11-25).** Live: `me` typed at 16:23 went to `hire-da9dcc` while its
  seat was being restarted as `coach` — read by nobody; the footer said `hire-da9dcc ○ offline`. Now
  `renameSelf` writes `spaces/<s>/renaming.json` (`old → { to, at }`, src/rename-trail.ts) once the child is
  spawned; the child clears it in its `finally`, AFTER the wake DM (or the give-up DM). Chat polls it with the
  trail (1s): while it is there the footer says `old ◌ renaming to new…` (+ `◌ N waiting for new`), and lines
  to the target are HELD (`RenameHold`, announced once); when the marker is gone they go to `new` once it is
  live (the trail has the hop), or back to `old` when the rename gave up; a quit prints them. A marker older
  than 35 min (a child that died hard) is ignored. Why the chat holds instead of the child re-delivering:
  the chat is the one sender that knows a line is mid-rename, it holds before anything is sent (no
  dedupe against what the old seat already read — a line it did read started a turn the child waited out),
  and it reuses chat-away's hold-then-send shape; the child would need operator creds to read the old id's
  DM stream. Not covered: a `paw dm` to the old name in that window (the old name is still registered until
  the persona moves).
- Tests: `check:hire` (argv, harness map vs checkAgentSpec, brief, the `hireIn` flow with stubbed deps for each
  --agent), `check:rename` (trail, corrupt trail, `followTarget`, self-rename prechecks, `renameSelf` and
  `renameChild` with stubbed deps: happy path, late turn, never-ending turn, failed rename). Not covered: a kit /
  grok / codex hire end to end (whether kit's status row reports turns for the child's wait). E2E done by hand in an isolated space with a real claude: a hire
  for "make a file called shopping-list.md with three fruits" renamed itself `shopping-list`, was woken, wrote
  the file; a `paw chat @shopping-list --only` in a pty followed a rename to `fruits` and sent to it.
