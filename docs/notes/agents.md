# Agents: connector, spawn, attach, waking

Moved verbatim from CLAUDE.md (2026-10-02 split). Index: [CLAUDE.md](../../CLAUDE.md)

## src/connector.ts

- `src/connector.ts` — paw's only engine code. Wraps `claudeConnector.buildLaunch` from
  @cotal-ai/connector-claude-code and injects: `--permission-mode bypassPermissions`
  (PAW_PERMISSION overrides; "default" emits no flag), `--disallowedTools AskUserQuestion,ExitPlanMode`
  (so a warm agent can't hang on a terminal prompt), the mesh brief (merged into
  `--append-system-prompt`; it says which machine the agent runs on and this machine's human peer,
  and that humans on other machines have their own peer names — see [remote-mesh.md#human-name](remote-mesh.md#human-name)), and optional
  a durable session pin from an agent file's `resume:` frontmatter. **Durability:** every persona is
  minted with a stable `resume: <uuid>` at birth (`ensurePersonaFile`); the connector emits
  `--session-id <id>` on FIRST boot (no transcript under `~/.claude/projects/*/<id>.jsonl` yet) and
  `--resume <id>` thereafter — so an agent keeps its context across ANY restart. A pinless persona
  cold-starts a fresh, amnesiac session each launch (the paw-reset bug of 2026-06-26). `paw chat --fresh`
  cold-starts a fresh session and REFUSES if an agent already exists for the folder (resume is
  `paw chat`/`paw adopt`; reset is `paw rm` then `paw chat --fresh`); `paw chat`/`dm`/`open` ensure-live
  and resume the pin for warm continuity, and are now the way to recover a crashed warm agent. The manager
  loads this connector at startup (tsx = no hot-reload), so connector changes need a manager restart;
  a half-applied state (new pinned personas + old manager) boot-fails (`--resume` on a missing id).
  Pure composition; no cotal edits. Every claude seat joins on the cotal PLUGIN channel
  (`--channels plugin:cotal@cotal-mesh`, one merged `--settings` enabling the plugin per launch, no
  `--strict-mcp-config`, hub/headless refused) — [cotal-dependency.md#the-plugin-channel-2026-12-03](cotal-dependency.md#the-plugin-channel-2026-12-03).
  **NOTE:** it no longer handles cwd — as of cotal #43 the manager owns the working directory
  (`runtime.spawn(name, spec, cwd)`); the connector never sees it. cwd confinement + folder pre-trust
  moved to `src/cwd.ts`, applied at the spawn site.

### "the cotal tools disconnected" (2026-10-24) — the MCP server was fine

Two team2027 agents hosted here (mcp-intern after `paw teleport --to ssh:mini`, evals-intern after
resuming from a usage limit) told the operator their cotal tools had disconnected and stopped replying,
while still receiving DMs. Evidence, not a guess: each seat's `node mcp.cjs` was alive and connected
(`~/Library/Caches/claude-cli-nodejs/<slug>/mcp-logs-cotal/*.jsonl`: "MCP ready", no errors; mcp-intern
later called `cotal_dm` successfully dozens of times in the SAME process), and neither had even TRIED a
cotal call. The trigger was Claude Code's first-turn tool-delta reminder on the resumed transcript:
`45 deferred tools are no longer available (MCP server disconnected): mcp__cotal__* (4), …`. Both
sessions had lived in the open `paw` space, where cotal offers `cotal_spawn`/`cotal_run`/`cotal_persona`/
`cotal_personas`; on an authed mesh those four are gated by persona `capabilities: [spawn]`/`[run]`, so a
team2027 seat lacks them, and the agents read the glob as ALL their cotal tools. Fix: the claude brief's
`COTAL_TOOLS_NOTICE_BRIEF` (src/brief.ts) says what that notice means and to try the call. Running agents
only get it on their next launch (connector → release + manager restart, then a per-agent restart).

The broker-drop theory was also tested and refuted: `scripts/e2e-mcp-reconnect.ts` SIGKILLs a private
broker under cotal 0.100's real `mcp.cjs` for longer than its 60s reconnect backoff cap — the process
stays up, `tools/list` keeps the same tool set, a send is a tool error, and the seat rejoins on its own
once the broker is back (cotal's `superviseConnection` → `reestablishLoop`, forever, until stdin ends).
`paw top` now also flags the failure that WOULD look like this: a claude seat whose cotal MCP child
(`mcp.cjs` or the hub shim) is gone, past a 60s boot grace — `⚠ no cotal mcp`, hint `paw restart <name>`
(printed, never run). Presence is the manager's, so such a seat still shows on the roster.

## src/cwd.ts

- `src/cwd.ts` — `confineAndTrustCwd(cwd)`: PAW_ROOT confinement (out-of-root throws unless
  `PAW_ALLOW_ANY_CWD=1`) + Claude folder pre-trust (writes `hasTrustDialogAccepted`/onboarding into
  `~/.claude.json`, creating it if absent, under an adjacent lock; in-root only). Called by
  `ensureAgentSpawned` just before the manager spawn, returns the CANONICAL cwd to pass through (so the
  dir claude runs in matches the trust key). Moved out of the connector when cotal #43 gave the
  manager the cwd.
- **External CLAUDE.md imports (2026-11-13).** Claude Code's other folder dialog, "Allow external
  CLAUDE.md file imports?", shows when a loaded CLAUDE.md imports a file OUTSIDE the folder and the project
  has neither `hasClaudeMdExternalIncludesApproved` nor `hasClaudeMdExternalIncludesWarningShown` (checked in
  the claude binary: the check returns false when either is set). cotal's startup watch answers only trust
  + dev-channels, so the seat is SIGTERMed at 15s ("prompt "WARNING: Loading development channels" did not
  appear"). queue#team2027, relocated to a monorepo subfolder whose root CLAUDE.md imports `@apps/web/…`,
  failed every start. `pretrustFolder` now also sets `hasClaudeMdExternalIncludesWarningShown: true`, never
  `Approved`: claude skips those imports and starts. An operator's approval is left as it is; entries
  trusted earlier are completed at their next spawn. `isFolderTrusted` (the race re-check) still reads
  trust only. **The flag's key is the canonical git root** (main checkout for a worktree), not the folder:
  claude files project settings under `fX(xv(cwd) ?? cwd)` and looks trust up per folder and its parents.
  #129 set it on `evals/apps/queue` while claude read `evals`, and queue still died; `claudeProjectKey`
  (`git rev-parse --git-common-dir`) now picks the key. `check:trust` IMPORTS + IMPORTS root.
- **Repo-root trust (2026-12-14).** Claude Code 2.1.347 shows "This folder is part of the repository at:
  <root> … Yes, I trust this folder and its repository" (default "No, continue without trusting the
  repository") when the folder is trusted but its repo root is not. Nothing answers it: queue
  (`evals/apps/queue`) died at cotal's 15s startup check 267× ("prompt … did not appear within 15000ms. Last
  visible lines: This folder is part of the repository at …"). Operator's call: `pretrustFolder` now writes the
  full trusted entry (trust + onboarding + imports-shown) on BOTH the folder and `claudeProjectKey(folder)`;
  an agent at the root or outside git still gets its one entry. **Tradeoff, accepted:** claude looks trust up
  per folder and its parents, so this trusts the whole repo — every folder in it, anything added later, and
  the root's settings/hooks. Bounded by confinement: a root outside paw's policy (`pawTrustedFolder`: PAW_ROOT
  or paw-managed) throws at pre-trust instead of trusting past PAW_ROOT. `isFolderTrusted` (the readiness
  re-check in `startupWatch`) requires both entries, so a racing claude that erases only the root's gets it
  re-written. `classifyStartupScreen` already reads the new prompt as `trust` (`/Yes, I trust this folder/`);
  nobody answers trust dialogs any more (cotal's trust replies are off), so there is nothing to extend there.
  Sandboxed seats (`seedSandboxClaude`) keep the folder entry only: the VM mounts nothing above the folder,
  so its claude sees no enclosing repo. `check:trust` REPO.

## bypass consent

- `src/bypass-consent.ts` — `ensureBypassConsent()`: pre-accepts Claude Code's one-time "Bypass
  Permissions mode" dialog (default "No, exit") by writing `skipDangerousModePermissionPrompt: true`
  into claude's USER settings, `$CLAUDE_CONFIG_DIR/settings.json` (else `~/.claude/settings.json`) —
  idempotent, lock + atomic rename, other keys and file mode kept, malformed JSON refused loud.
  Verified in the claude 2.1.304 binary: the dialog's accept handler is
  `updateSettings("userSettings",{skipDangerousModePermissionPrompt:true})`, and the dialog renders
  only while no user/local/flag/policy settings carry it; `bypassPermissionsModeAccepted` in
  `~/.claude.json` is a legacy key claude migrates into that flag. Called beside `confineAndTrustCwd`
  in `ensureAgentSpawned` (claude harness, when `--permission-mode` + persona `claudeArgs` resolve to
  bypass) and in `paw claude --fg`. Without it the first agent on a fresh Mac died: cotal's startup
  watch answers only the trust dialog + dev-channels gate, timed out after 15s and SIGTERMed the seat
  (caffeinum/paw#1). `permissionMode()` (PAW_PERMISSION) lives here now; the connector imports it.
- `src/manager-log.ts` — `seatDiagnostic(log, name, fromOffset)`: the spawn records manager.log's
  size before asking for the seat; when the seat is gone it reads back the manager's own
  `seat reaped: <name> (…); diagnostic: …` (or `<name> exited on launch …; diagnostic: …`) appended
  after that offset and puts it in the "never reached the mesh — its process is gone" error, so
  `paw dm` names the cause instead of just the death. `check:bypass-consent` covers both.

## paw claude

- `src/claude.ts` — **claude with its own flags, brought onto the mesh.** `paw claude [claude-args…]`
  **spawns a MANAGED agent** (warm, survives the terminal) and **attaches** — the same destination as
  `paw adopt`, reached with claude's own flags instead of a session id. **`--fg`/`--foreground`** keeps
  the ORIGINAL behaviour: exec the REAL `claude` in the operator's CURRENT terminal (`spawn` with
  `stdio:"inherit"` — your real tty), mesh-wired (cotal MCP + presence + brief) but **dying with the
  terminal** (Ctrl-C / closed tab). **WHY managed became the default (2026-08-05, operator's call):** a
  foreground claude's mesh peer dies with the window, so a teammate that DMs it an hour later is talking
  to nobody — the warm, addressable agent is the whole reason paw exists, so the terminal-bound one is
  now the opt-in. `--no-attach` spawns without attaching.
  **Passthrough flags are PERSISTED, not passed once** — `claudeArgs:` in the persona frontmatter
  (written by `pinClaudeArgs` in adopt.ts, read by `readClaudeArgs` in session.ts, replayed by the
  connector on EVERY launch), because otherwise a restart/reboot silently relaunches a DIFFERENT claude
  than the operator asked for. Stored as a **JSON array**: an arg can contain spaces
  (`--append-system-prompt "be terse"`) and re-splitting a flattened string is the quoting bug this path
  exists to avoid; a malformed value **THROWS** rather than launching without the operator's flags.
  Appended LAST in the connector so an operator flag beats paw's default for the same flag. Session
  flags are deliberately NOT stored (the durable `resume:` pin owns the conversation — two sources for
  it is how two writers land on one transcript). A live agent whose flags/session CHANGED is
  `restartAgent`ed rather than attached to (flags are read only at launch); an unchanged bare
  `paw claude` just ensures + attaches, so it never bounces a warm agent for nothing.
  **Two-zone arg parse (`peelArgs`, pure/unit-tested):** LEADING `--space`/`--name`/`--fg`/`--no-attach`
  (+ `--space=`/`--name=` and a literal `--` terminator) are paw's; the first token that isn't one of those begins the
  claude PASSTHROUGH, forwarded VERBATIM. No folder positional — the folder is ALWAYS `canonicalDir(".")`
  (the cwd), name = `--name` ?? `folderToName`. Flow: (a) **dedup, fail-loud** — refuse if a live
  foreground entry OR a live manager ps row already owns the name (`paw open`/`paw stop` first); (b) derive
  the durable pin from the operator's own session flags (`deriveSessionIntent`/`deriveSessionId`:
  `--continue`/`-c` → `latestSession`; `--resume <id|name>` → that session; bare `--resume`/`-r` or fresh →
  no pin) and `pinSession` it (shared with adopt); (c) `ensure({needMesh,needManager})`; (d)
  `pawConnector.buildLaunch({…, servers:server, model:resolveModel()})`; (e) **`stripSessionFlags`** drops
  paw's connector-injected `--resume`/`--session-id`/`--fork-session` so the operator's OWN session control
  wins (`finalArgs = stripSessionFlags(spec.args) ++ claudeArgs`); (f) `confineAndTrustCwd`; (g)
  `registerForeground`; (h) spawn; (i) forward SIGTERM/SIGHUP, `unregisterForeground` on exit,
  `process.exit(code)`. **CAVEAT:** it carries paw's connector opinions — `bypassPermissions` +
  `--disallowedTools AskUserQuestion,ExitPlanMode` (set `PAW_PERMISSION` to change). `bin/paw.ts` routes it
  through a **dedicated early branch** (peer of `cotal`, BEFORE NEEDS_* gating + `withDefaultSpace` — a
  trailing `--space` would leak into the passthrough; claude.ts self-ensures). Test: `check:foreground`.

## foreground registry

- `src/foreground.ts` — the per-space **foreground-agent registry** backing `paw claude`'s visibility:
  one JSON file per agent (`ForegroundEntry {name,folder,pid,startedAt,sessionId?,argv}`) under
  `~/.paw/spaces/<space>/foreground/<name>.json` (ONE file per agent → concurrent launches never contend,
  no lock). `registerForeground`/`readForeground`/`listForeground`/`unregisterForeground` (atomic
  tmp+rename); reads **SELF-REAP dead pids** via a signal-0 probe (mirrors named.ts) — a `paw claude` dies
  with its terminal, so a stale entry never masquerades as live. Load-bearing everywhere paw could spawn a
  DUPLICATE: `ensureAgentSpawned` returns `{spawned:false}` at its VERY TOP for a live foreground name (so
  dm/chat/open/adopt/rename/revival address the live roster instead of racing a manager copy); `paw open`
  prints "runs as a foreground claude in another terminal (pid …)" and skips the ws-pty attach; `paw
  stop`/`paw rm` SIGTERM the pid + unregister (manager stopAgent is a no-op for it); `paw status` renders a
  registered-but-ps-absent foreground agent LIVE with runtime **`fg`**, pulling its mesh status + card.id
  from the ROSTER (so inbox-lag/zombie detection still works). Pure/hermetic-tested (`check:foreground`).

## agent persona pin

- **`agent:` persona pin → which CONNECTOR respawns an agent (`readAgentType`, src/session.ts, 2026-09-01):**
  every paw wake/revival path (`paw start`, `paw restart` revival, `paw dm`/`chat` wake, adopt) spawns
  through `ensureAgentSpawned`, which used to send NO `agent` — so the manager's default (paw's claude
  connector) booted, and a codex/opencode agent spawned via `paw cotal spawn --agent …` would come back
  from any restart as a CLAUDE named codex1. The persona's frontmatter `agent: codex|opencode` is now
  forwarded as the spawn op's `agent` (cotal 0.25 `SPAWN_INPUT_SCHEMA` accepts it), so the harness is
  durable in the same file as the name/pin. Absent ⇒ default claude, unchanged. Verified live: `paw
  start codex1` → `codex1 codex · tmux`. `agent: kit` (the lean Go harness on codex/grok) is the same mechanism with a
  paw-side connector — see [kit.md](kit.md). An EXISTING agent switches between claude and kit with
  `paw restart <agent> --agent kit [--model M] [-- <kit flags>]` / `--agent claude` (src/swap.ts):
  kit flags persist verbatim as JSON `kitArgs:` (mirroring `claudeArgs:`), claude → kit needs the pin
  and sets `storage: claude` so the claude transcript keeps growing in place, every write is printed
  with its undo — [kit.md#swapping-a-harness-paw-restart-agent---agent-kitclaude](kit.md#swapping-a-harness-paw-restart-agent---agent-kitclaude). Non-claude agents are still NOT in the launchd fleet list on
  purpose (booting them at login spends codex/grok sessions — the operator's call). Test: `check:mcp`.

## hermes

- **`agent: hermes` (src/hermes.ts, src/hermes-profile.ts, 2026-10-09):** cotal's own
  `@cotal-ai/connector-hermes@0.72.1`, registered in cotald and REPLACED by a paw wrapper (like claude).
  cotal's launcher owns the seat: it joins the mesh, then runs `uv run --project <pkg> hermes gateway run`
  (hermes-agent from PyPI, range >=0.18,<0.22 — resolves to 0.19.0; the operator's own `hermes` CLI is
  NOT used) with an in-gateway cotal plugin (platform adapter + hooks + cotal_* tools). A reply to a DM
  goes back to the sender on its own. paw spawns it `events: false` (as kit and acp; `spawnsWithoutEvents`,
  src/addressing.ts). Until the 0.192 bump that was forced — the connector had no AG-UI event plane, and an armed spawn on
  one without it was refused; 0.192's connector-hermes declares `eventChannel` and the manager arms it unless the spawn
  says `events: false`. paw keeps it off: it reads hermes by presence alone and e2e-hermes proved the harness with the
  plane off; arming it is its own change, with a live run. (`check:hermes` asserted the connector had no plane and went
  red on the bump; it now pins paw's choice.)
- **Persona:** `agent: hermes`, `model: grok-4.7`, `provider: xai-oauth` (Hermes' provider id; required),
  optional `baseUrl:` (custom endpoint), `shareTools: none` (its tools come from the plugin). `paw chat
  <folder> --agent hermes --provider xai-oauth --model grok-4.7` births one. `PAW_MODEL` (a claude
  name) never applies to it.
- **Its own durable profile.** cotal's default is a disposable tmp profile deleted on every stop; paw
  instead runs each agent in `$PAW_HOME/hermes/profiles/<space>-<name>` via cotal's adopt mode
  (`COTAL_HERMES_ADOPT_HOME`). Hermes reads that as profile `<space>-<name>` of root `$PAW_HOME/hermes`, so
  its launchd label (`ai.hermes.gateway-<p>`), auth store and sessions never touch `~/.hermes`. paw
  REGENERATES config.yaml (model/provider/base_url, plugin + platform on, approvals off = bypass parity,
  `terminal.cwd` = the agent folder) and SOUL.md (persona body + paw brief) every launch; sessions,
  memories and auth.json are Hermes' and survive restarts/reboots (e2e: the MARK-ONE session is still
  listed after stop + start). The launcher gets a frontmatter-only copy of the persona (adopt mode refuses
  a body). Venv: `$PAW_HOME/hermes/venv` (`UV_PROJECT_ENVIRONMENT`, never inside a release). TMPDIR:
  `/tmp/paw-hermes-<uid>/<digest>` — the bridge socket name is 58 bytes and macOS caps socket paths at
  104, so `/var/folders/…` fails with a bare EINVAL; leftover `cotal-launch-*` there are wiped per launch.
- **OAuth = one login per profile, on purpose.** A login provider (`xai-oauth`, `openai-codex`, `nous`,
  …) refuses to launch until the profile has a credential, printing the command:
  `HERMES_HOME=<profile> ~/.paw/hermes/venv/bin/hermes auth add xai-oauth` (or the `uv run` form before
  the venv exists). Not shared with `~/.hermes`: hermes 0.19 reads a global credential as a fallback but
  writes a refreshed (rotated) token only to the profile, which would strand the other copy.
- **`hermesHome: /abs/profile`** runs the agent in an EXISTING Hermes profile (the hand-made seat's
  `~/.hermes/profiles/mesh`): paw writes nothing there but cotal's `plugins/cotal`; that profile's
  config.yaml must enable plugin + platform and picks the model, so `model:`/`provider:`/`baseUrl:` beside
  it are refused. Hermes is a singleton per profile — never run a paw agent on a profile another gateway
  (e.g. tmux `hermes-seat`) is using.
- **status / log / wake:** busy = presence only (no transcript; hooks set working/idle); the SESSION cell
  reads `(hermes)`. `paw log` fails loud naming the profile's `logs/` and `state.db`. Wake, `paw start`,
  restart revival and launchd fleet revival are the normal `ensureAgentSpawned` path.
- Tests: `check:hermes` (hermetic), `scripts/e2e-hermes.ts` (isolated mesh, fake OpenAI-compatible model:
  start → status → DM reply → stop → start → DM reply → log refusal).

## nodecode

`paw chat --agent nodecode` creates or targets a nodecode agent here. To add one alongside an existing
agent, use `paw hire @scout "review this folder" --agent nodecode`. Sign in and set the model in nodecode;
paw refuses `--model` and `--provider`. Both the CLI and manager need `nodecode` on PATH. The manager must
have the `nodecode` feature (release and restart an older manager). No `paw acp-host install` is needed.

- The persona pins `agent: nodecode`, `shareTools: none`, not a binary path. `pawNodecodeConnector` uses
  the bundled node ACP host, a fresh `nodecode acp` session per boot and presence for status. As for ACP,
  permission requests default to allow. This runs with the operator's nodecode account, not a sandbox.
- nodecode 0.1.23 accepts but ignores ACP `mcpServers`. `bin/paw-nodecode.mjs` starts the host's cotal
  stdio shim instead, strips the server config before forwarding `session/new`, and adds a `curl` example
  to each prompt. Plain text doesn't send a reply: the agent calls `cotal_dm` through the seat's Unix
  socket. The socket is inside a private temporary directory, removed on stop. No per-agent env in a
  shared nodecode process is required. This is not isolation from other processes running as the same user.
- `check:acp` covers launch. `node scripts/e2e-acp.ts --nodecode` (same isolated env as the ACP test)
  uses a scripted executable to check a DM round trip and shutdown without a model call.

## acp

**cotal 0.192 (2026-12-03).** The vendored plugin is `cotal-connector-acp` 0.2.0, packed at 59fa156 (the squash merge
of its cotal 0.192 PR #1; `npm pack` there reproduces the lock's integrity). It mints a versioned control endpoint
(`ControlEndpoint.version`, `COTAL_CONTROL_KEY`/`_VERSION` in launch material, the socket in a private 0700
`cotal-ctl-*` dir) and returns its `artifacts`; its node and Rust hosts speak 0.192's control exchange, so the
pre-0.192 `acpRefusal` is gone. paw's wrapper spreads the plugin's spec (control + artifacts kept through
`niced()`) and reads everything it adds BEFORE the plugin mints them, so a paw-side throw leaves no artifact
behind; the `acpHost: ts` shape check discards them (`discardLaunchArtifacts`) before it throws.

`agent: acp` runs any Agent Client Protocol agent (fx acp, codex-acp, gemini, goose) through the standalone
plugin `cotal-connector-acp` (~/Github/caffeinum/cotal-connector-acp), vendored as
`vendor/cotal-connector-acp-<v>.tgz` (a file: dep keeps releases immutable; re-pack + `pnpm update
cotal-connector-acp` after a plugin change). `bin/cotald.ts` unregisters the plugin's vanilla `acp` and
registers `pawAcpConnector` (`src/acp.ts`), which spreads it and adds only:
- the paw brief as `COTAL_ACP_INSTRUCTIONS` (it rides the first prompt; ACP has no system prompt);
- `BEADS_DIR`/`BEADS_ACTOR`, and `niced()` from the persona's `nice:`;
- `acpPermission: allow` unless the persona or the spawn names one (the plugin has no default; paw is bypass).
- the seat host (`src/acp-host.ts`): **the Rust host by default**, at `$PAW_HOME/bin/cotal-acp-host-<rev12>`
  (cotal-connector-acp `native/rust`, built on cotal-rs; ~6 MB RSS live vs 57–145 MB for the node host).
  **Pinned:** `ACP_HOST_REV` is the plugin commit the vendored tgz was packed from, and the host is built from
  that same commit — the two share an env/launch contract (native/WIRE.md) with no handshake, so paw never
  pairs them across commits. `paw acp-host install` `git archive`s `native/rust` at that rev out of
  `$COTAL_ACP_REPO` (default ~/Github/caffeinum/cotal-connector-acp — its working tree, dirty or not, is never
  built) and runs `cargo build --release --locked` on it (`CARGO_NET_GIT_FETCH_WITH_CLI=true`: cotal-rs is a private git dep) (a rev whose Cargo.lock is stale fails there, loud),
  then installs atomically; live seats keep their binary until they restart. The rev is in the file name: a
  re-vendor fails loud until its host is installed, and a release rollback still finds its own older host.
  `ACP_PLUGIN_INTEGRITY` is the tgz's pnpm-lock integrity — check:acp fails a re-pack that didn't bump the
  pair. `paw acp-host` shows it (same executable-file test as the spawn gate). A missing binary **fails loud at
  spawn** with that command (CLI side in `ensureAgentSpawned`, and again in the manager's `buildLaunch`) —
  never a silent node fallback. Persona `acpHost: /abs/host` names another native host; `acpHost: ts` is
  the explicit node host (paw shadows it with launch option `host = node`, then adds the plugin's
  `dist/host.js` — the plugin itself accepts only an absolute executable). A spawn `--opt host=` wins.
No TMPDIR override: the control socket and launch material are made in the manager's `buildLaunch`, so the
seat's TMPDIR never mattered, and an override also stopped the seat from removing its launch-material dir.

Persona: `agent: acp`, `acpCommand: '["/abs/fx","acp"]'` (quoted JSON), optional `acpEnv:` /
`acpPermission:` / `acpHost:`. Spawned `events: false`, `shareTools: none`; `paw status` reads presence alone.
`--agent acp` refuses `--model` (the model goes in `acpCommand`) and refuses to birth a persona that has no
`acpCommand:` yet. Only claude harnesses get the `~/.claude.json` folder pre-trust (`confineCwdOnly` otherwise),
both at the spawn site and in `startupWatch`'s boot-time re-write (codex/opencode get neither; check:trust).

**An isolated space does not isolate the ACP agent's own home.** fx writes `~/.fx/sessions`, history and
usage, and bills the operator's account, whatever PAW_HOME says. In a test, pass `HOME` through `acpEnv`
pointing into the throwaway root, with only the auth file copied in (fx: `~/.fx/grok-auth.json`; check its
`expires_at_ms` is well ahead so fx does not refresh the copy). Keep the test PAW_HOME SHORT (`mktemp -d
/tmp/pw.XXXX`): a scratchpad-deep one pushes `hub.sock` past the 103-byte unix-socket limit and `paw status`
refuses. Live-verified 2026-10-16 on a private nats-server (`PAW_SERVER`): fx acp (grok) answered a `paw dm`,
`paw status`/`paw who` showed it idle, host = the Rust binary at ~6 MB RSS under nice 10.
2026-10-17, after the host pin: `paw acp-host install` built 1b8048a from a git archive (2.6 MB binary, ~1.5 min
cold); a scripted ACP agent (the plugin's test/fake-acp-agent.mjs) came up idle on it (7 MB RSS, nice 10) and
received a `paw dm` as its session/prompt. fx was not re-run: the grok access token had expired, and refreshing
a throwaway copy could rotate the operator's refresh token.
2026-12-03, cotal 0.192: `paw acp-host install` built 59fa156 into a throwaway PAW_HOME (2.7 MB, ~22 s; cotal-rs
fetched over ssh via a per-command `GIT_CONFIG_*` `url.ssh://git@github.com/.insteadOf=https://github.com/`, since
github.com https is blocked here). `scripts/e2e-acp.ts` (isolated nats-server, scripted ACP agent) passed: Rust host
up idle under cotal's artifact watcher + nice, a DM as session/prompt with paw's brief, `paw stop` through the
control exchange (host gone, control dir removed), revive + DM, then `acpHost: ts` start/DM/stop. No real ACP agent
(fx, codex-acp) is installed on the mini, so none was run.

## src/session.ts

- `src/session.ts` — leaf module shared by connector (launch), spawn site (guard), and status:
  `readResumeId` (parse a persona's `resume:` pin) + `transcriptExists` (does `~/.claude/projects/*/<id>.jsonl`
  exist → resume vs first-boot-create). Kept separate so `addressing.ts` needn't import the connector.

## two-writer guard

- **Two-writer guard:** `ensureAgentSpawned` (and `adopt`) refuse to start an agent whose pinned
  session a standalone claude is holding (`foreignWriters` in `src/named.ts` = live non-mesh procs on
  that id) — resuming it would put two writers on one transcript and corrupt it. This is why `paw chat
  --fresh` no longer silently resumes a human's own live session (the `aleks` incident, 2026-06-26).
  A MESH holder running as the same name (env `COTAL_NAME`) is the agent itself, alive outside the
  manager — reused, not refused. See [addressing.md#unmanaged-agents](addressing.md#unmanaged-agents).
- **Startup classifier:** `classifyStartupScreen` returns `ready` for claude's idle input box + mode
  footer (`isIdleInput`, judged on the LAST lines only — older pane text can hold a dialog's leftover
  "Enter to confirm"), so `paw start` no longer logs an idle claude as an "unrecognised prompt".

## paw open

- `src/open.ts` — `paw open [folder|name|repo@branch]`: resolve the folder's agent (spawn if absent)
  then attach — **runtime-aware** (branches on the `manager.runtime` marker via `readRuntimeMarker`),
  because the manager only serves a pty session for `pty` agents (tmux/cmux are watched natively, their
  `attach` op throws by design): **pty** → runs **cotal's own `attach`** (pinned `--on` this machine's
  manager when it hosts the seat on a remote space — [contract mismatch](#contract-mismatch-mixed-cotal-versions-in-one-space-2026-10-28)) (`bin/cotald.ts attach`, a
  subprocess with the tty inherited; Ctrl-] detaches, the agent keeps running) — see
  [pty attach](#pty-attach-cotal-084); **tmux** → spawn
  then `attachTmux` (src/native-attach.ts) drops you into the agent's real window; **cmux** → prints
  the tab to switch to in the cmux app (no terminal takeover). Falls back to a
  live **agent name** if the arg isn't a folder (mirrors chat) — so `paw open <session-named-agent>`
  works. Prints the per-runtime lifecycle on attach. Registers **both `open` and `attach`** (same run —
  `paw attach <name>` is the documented wake verb, formerly a dispatch alias).

### pty attach (cotal 0.84)

From cotal 0.25 to paw's 2026-10-19 fix `paw attach` THREW for every pty agent: the manager's `attach`
op returns a signed §13.6 session GRANT (`ATTACH_OUTPUT_SCHEMA` = `{grant}`, no `ws://` URL), redeemed
over the mesh, and paw had no redeemer. cotal's CLI has one (`attachSeat` in
`@cotal-ai/cli/dist/commands/agents.js`), and `attachSessionMaterial` picks the redemption by the
RESOLVED mesh mode: `open` → a bare connection (cotal #1205, fixed by 0.84 — the "needs the local
space seed" refusal paw's old message quoted was this bug); `auth` → a `session-caller` cred minted
from the resolved root's space auth (a stripped `cotal mint --signer` file is enough: `loadSpaceAuth`
returns it as-is); `user` → bearer redeem; unrecorded → refused. Before the grant, `locateSeat`
scatters a `ps` over EVERY manager instance in the space and pins the call (`--on`) to the one hosting
the seat, so an agent another machine's manager runs attaches too. paw therefore just runs cotal's
`attach` from where cotal resolves the right material — `cotalAttachInvocation(space, name)`:

| space | invocation (cwd) | status |
|---|---|---|
| local, open (default) | `attach --name n --space s --server <local>` (cwd `pawCotalRoot`) | works — registry entry `open` → bare redeem (`scripts/e2e-attach-local.ts`: isolated `cotal up --open`, real claude) |
| local, `PAW_AUTH=1` | same; the registry entry is `auth` → seed under the root | routed through cotal's standard seed arm; NOT verified live (paw's own PAW_AUTH ensure dies earlier on 0.84: presence-KV consumer-create permission) |
| remote (`paw mesh add`) | `attach --name n --server <record>` with NO `--space` (cwd = record root) | works on 0.192 with paw's `@cotal-ai/workspace` patch (attach and `locateSeat` read the roster with the operator's own flags, not the resolved space's name, which took the raw open arm); `scripts/e2e-authed-spawn.ts` step 3 attaches pinned (`paw attach`) and unpinned (`paw cotal attach`) on a sealed broker — [cotal-dependency.md](cotal-dependency.md#spawns-on-an-authed-space-the-control-instrument-is-an-issuance-2026-12-03-rollback) |
| remote, agent on another machine's manager | same | works — cotal pins the hosting instance (e2e-remote 4b, two manager instances) |
| unregistered local space (paw never ran `cotal up` for it, e.g. a hand-started `PAW_SERVER` broker) | — | paw refuses up front (`findMesh` empty): cotal would take its sealed arm and refuse for want of a seed; the message names why + `paw chat` / `paw log -f` / `paw runtime tmux` |

Why no `--space` on a remote space: cotal's registry doesn't hold paw's remote spaces (`cotal meshes
add --mode auth` refuses a signer-only root), so `--space <s>` + `--server` takes cotal's raw OPEN arm
(bare connect; the attach then dies on the authed broker) and `--space` alone is "no mesh named …";
`--server` alone from the record root resolves `localTarget(root)` → the signer, mode `auth`, space
named by the signer. A raw `--creds` file can never work for control verbs (no endpoint-caller triple
— the instrument must be minted per call). The same rewrite (`remoteCotalArgv`, src/dispatch.ts)
backs `paw cotal <verb> --space <remote>`: it ensures THAT space, drops `--space`/`--server`/`--creds`
(saying so for `--creds`), adds the record's server and runs from the record root. Off a tty `paw
attach` refuses (points at `paw log -f`). `check:remote` covers the argv/cwd + cotal's resolution of a
signer root; `scripts/e2e-remote.ts` (remote) and `scripts/e2e-attach-local.ts` (local open) drive a real attach
under node-pty (`COTAL_BIN=<cotal-ai@0.84.0>/dist/cotal.js node scripts/e2e-…`).

### contract mismatch (mixed cotal versions in one space, 2026-10-28)

`paw attach evals-intern#team2027` failed with `could not establish where "evals-intern" is … 2 refused
the read rather than answering (fp7em3…: pinned digests …/89813c… do not match the served contract
…/3b805c…)`, and `paw cotal ps --space team2027` said "manager fp7em3… serves a different ps contract"
— fp7em3 being THIS machine's manager, hosting the seat. **Not paw release skew** (that was the first
guess): the manager contract digests are cotal's static cluster document, so every paw release on cotal
0.100.0 serves ps output `3b805c…` (revision 37) and every release on 0.81–0.84 serves `89813c…`
(revision 27) — checked across all of `~/.paw/releases/*`; the running 0f2edb and current f43e6c
releases are byte-identical there. The CLI's own code doesn't pin anything either: a scattered read
(`ps`, attach's `locateSeat`) `describe`s the endpoint on the CLASS route, takes the digests of
WHICHEVER manager answers first (`resolveService`), and sends them to every instance; an instance on
another version refuses (SPEC 13.7). team2027 has a manager on another host (`3tmx3c…`, no seats) still
on cotal ≤0.84, so ps/attach flip per call: measured 4 runs, 2 with this Mac + the MacBook refused, 2
with 3tmx refused. `paw restart` here cannot fix it; that host has to upgrade (or be deregistered if dead).

paw's own rail never hits it: on a remote space `ManagerControl` pins describe AND commands to this
machine's instance (`pinFor`, src/control.ts), so `paw status`/`top`/spawn/stop only ever talk to a
manager that agrees with itself. What changed:
- `paw attach` (`attachPty`): `localSeatPin` asks this machine's manager (pinned `inspect`) whether it
  hosts the seat; if so `cotal attach` gets `--on <this instance>`, which skips cotal's scatter (the
  pinned describe is answered by that manager alone — `ps --on fp7em3…` answered 4/4 live). A seat on
  another host still goes through cotal's locate.
- cotal's stderr is teed (`src/cotal-tee.ts`: stdin/stdout stay inherited, so the tty and colour are
  untouched) for `paw attach` and `paw cotal ps|slots|inspect|attach|stop|input`; a mismatch is followed
  by ONE paw line (`contractMismatchHint`, src/contract-mismatch.ts) saying which side is odd, that a
  local restart won't help, and what will. On a LOCAL space (one manager by construction) it says a
  leftover manager is answering and `paw restart --space <s>` leaves one.
Test: `check:contract-mismatch` (the live texts, the pin decision, the `--on` argv, the tee).

**Re-checked at cotal 0.110 (2026-11-19): keep `localSeatPin` and the hint.** cotal 0.102 (#4815) and
0.109.21 (#4946) "ask each live manager instead of the exchange" live ONLY on the user-auth arm:
`locateSeat` (`@cotal-ai/cli/dist/commands/agents.js` ~L204) asks each manager pinned (`askYourManagers`)
only after `resolveControlTarget` throws the exchange's `N live remote manager candidates` refusal
(`severalLive`, `lib/manager-choice.js` L10/L240), which only a `user` mesh produces. paw's meshes are
`open` (local) or `auth` (a remote record root resolves through `localTarget` → `mode: auth`,
`@cotal-ai/workspace/dist/mesh-target.js`), so `cotal attach|stop|input` without `--on` still take the
0.100 path: `scatterManager` → `askManagerScatterEp` (`lib/control.js` L580) → a CLASS `resolveService`
(no instanceId) and every instance gets the first answerer's digests. What 0.110 changed on that path is
`locateSeatIn`: a refusing instance makes the locate `unknown` and a name held on two managers is
`several`, both now an `AgentManagerUnsettled` — a manager QUESTION on a tty (`pickManager`), a refusal
off one — where 0.100 picked the first host. `localSeatPin`'s `--on` skips all of it for a seat this
machine hosts. Mixed paw releases on 0.100 + 0.110 don't mismatch (`ps` digest identical); a ≤0.84
manager still does. paw's own rail (`pinFor`, src/control.ts: despawn/input/inspect for `paw stop`/
`paw type`) is a POLICY pin — never act on another machine's seat — not a locate, so cotal's change
doesn't touch it either.

## native attach

- `src/native-attach.ts` — `attachTmux(space, name)` + `tmuxSession(space)` (= `cotal-<space>`): the
  tmux-runtime attach. Selects `<session>:<name>` (fail-loud if the window's gone), then
  `switch-client` when already inside tmux (attach-session can't nest) else `attach-session`. On the
  attach-session (plain-shell) path it STRIPS `TMUX_TMPDIR` so it hits the same STANDARD default socket
  the manager is pinned to (see lifecycle `defaultTmuxEnv`); the inside/switch-client path keeps ambient
  env (it needs the operator's real client on that default server). cmux is
  deliberately absent — its agents are GUI-app tabs paw can't take a terminal over.

## attach client

- `src/attach-client.ts` — DEAD CODE since cotal 0.25 (pty attach is cotal's own `attach` now — see
  [pty attach](#pty-attach-cotal-084)). Was paw's ws pty attach client (wire port of the manager's non-exported
  attach-client; framing byte-identical: binary = keystrokes, text `r:<cols>,<rows>` = resize,
  Ctrl-] = detach, full tty restore incl. alt-screen wheel→PageUp/Down translation). Uses node's
  global WebSocket (hence `engines.node >= 22`). Exports `attachTo(wsUrl)`.

## Waking a sleeping agent (the in-mesh gap, and the tty prompt)

**Agent→agent DMs cannot wake anyone.** `cotal_dm` resolves a NAME through the roster, and a stopped
agent isn't on it, so the send fails at resolution: `Couldn't DM: no peer "queue" in space "paw"`.
**Nothing is queued** and the payload is lost — the sender re-composes it later. Verified first-hand by
`research`, three times (2026-08-17); it cost 5 minutes for `noninteractive`, ~100 for `queue`, and
`canary-env-52` never came up. Agents knew exactly what was wrong and could only escalate to a human.

**The convention (in the connector brief since 7d4a26b):** `cotal_dm("global", "wake <name>")`.
`global` is always on (hence always addressable) and paw's CLI is what actually spawns agents, so this
keeps host-launch authority in ONE place instead of granting `spawn` to all 54 personas — cotal's own
docs call that grant host-launch authority, not "add a teammate". **The verb is NARROW because global
said so on review:** the first draft was `run: paw start <name>`, and it objected that `run: <string>`
normalises routing arbitrary commands through the one process with full host access ("today `paw
start`, tomorrow `run: rm -rf`"). `wake <name>` = one intent, one mapping. The brief tells global —
which reads the same brief — to validate the name against `paw status` and refuse anything else.

**The tty-prompt trap (`answerStartupPrompt`, src/native-attach.ts; was `nudgeTmuxConfirm`).** claude's
`--dangerously-load-development-channels` prints a one-time confirmation. cotal's tmux runtime clears
it (`scheduleConfirm`, gated on the claude connector's `spec.confirm`, which paw preserves via
`{...spec, args}`) — **but only at 1s…5s after the window opens.** A cold claude on a loaded machine
reaches the prompt well after that, so every Enter lands BEFORE the question exists and the agent then
waits at it indefinitely with no mesh presence. `cotal-endpoint-telegram` hung ~90s until a human
pressed Enter, and this is the likeliest explanation for an agent stuck at `starting…`. paw therefore
nudges Enter again on every poll of `waitForMeshLive` during `STARTING_GRACE_MS` — the window where the
prompt actually appears. tmux only (pty clears its own; cmux windows aren't paw's to type into),
best-effort, never throws: a missing window is not a spawn failure.

**The trust race, and why the nudge now READS the window (2026-10-03, `startupWatch` in
src/addressing.ts, test `check:trust`).** paw pre-trusts a folder in `~/.claude.json` just before the
spawn, under its own lock — but claude rewrites that file without the lock, and a claude booting just
before erased the next agent's fresh entry (lost update; 3 of 5 isolated hub e2e runs, entry verified
missing). The new claude then showed its trust dialog, whose DEFAULT is "No, exit", and the blind
Enter picked it: against a real claude that is `exit 1`, before MCP — the agent simply vanished
(tmux), or sat at the dialog as `starting…` forever (pty, where nothing types). Now, every readiness
poll: (a) re-checks the trust entry and re-writes it if gone — any runtime, saves any claude that
hasn't read the file yet; (b) on tmux, captures the pane first: Enter ONLY at the dev-channels gate;
at the trust dialog, "Yes, I trust this folder" (cursor moved, one key per send) ONLY for a folder
paw's own policy trusts (`pawTrustedFolder` — the `confineAndTrustCwd` rule), after re-writing the
entry; anything else gets nothing, and an unrecognised prompt is logged with its last lines; (c) the
readiness-timeout error names what was seen (erased entry / a dialog paw won't answer / the prompt).
Verified against a real claude in a private tmux server: blind Enter → exit 1; the new answer → idle.
Live check (read-only, 2026-10-03): 121 of 129 registered folders trusted; the rest are deleted
worktrees, opencode1, and one extant worktree agent. So established agents rarely hit it — FIRST
boots of new folders while another claude writes the file do. Upstream ask for pty: docs/notes/
upstream-trust-hook.md (drafted, not filed).

**Since cotal 0.81.1 paw types at NEITHER prompt (`readStartupPrompt`).** cotal 0.80's claude connector
declares the trust replies as `confirmBefore` on every managed launch, and every runtime (pty, tmux,
cmux) answers them — Down onto "Yes, I trust this folder" once "❯ No, exit" is stable on two reads,
then Enter — before its dev-channels Enter, each step once and in order. A paw Down/Enter beside it
races that sequence (a second Down, or a key that clears the step cotal is waiting for, and the seat is
ended at 15s), so (b) above is now read-only: paw names the screen for `cause()` and still re-writes
an erased trust entry (a). The 0.68 "Claude home does not trust" refusal is gone upstream, and with it
`spawnPinned`'s retry. Headless launches drop `confirmBefore` and (since cotal 0.85) `confirmReady`
with `confirm` (runtimes refuse either without it). → [cotal-dependency.md#cotal-0811](cotal-dependency.md#cotal-0811),
[cotal-dependency.md#cotal-01000](cotal-dependency.md#cotal-01000)
