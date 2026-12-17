# Remote meshes (one paw, several brokers)

Index: [CLAUDE.md](../../CLAUDE.md)

## What it is

A space can live on a broker paw does not run — e.g. `team2027` on the JWT + TLS cotal 0.84 broker
at `tls://2027-cotal.fly.dev:4222` (`cotal up --no-manager` on Fly). The local `paw` space is
untouched: a space with no record resolves exactly as before.

- **Record** (`src/remote-mesh.ts`, `paw mesh add|rm|ls`): `$PAW_HOME/spaces/<space>/remote-mesh.json`
  = `{space, server: "tls://host:port", root, ts}`. `root` is a dir whose `.cotal/auth/auth.json` is the
  space's account **signer** (`cotal auth signer --out <file>` on the box — `cotal mint --signer` before cotal 0.100: `space` + `account.pub` +
  `account.signingSeed`). Optional `human` = your mesh name there (below). The record holds the path,
  never the signer. `mesh add` refuses non-`tls://`
  servers, the default space, a signer for another space, and a signer readable by other users.
  Offline: it dials nothing; the first ensure() proves the link.
- **Routing** (`src/server.ts`): `pawServer(space = resolveSpace())` = the record's server, else the
  local broker (`localServer()` = `PAW_SERVER` or `nats://127.0.0.1:4222`). `PAW_SERVER` names the LOCAL
  broker only. `pawCotalRoot(space)` = record root (a disagreeing `PAW_COTAL_ROOT` fails loud).
  `meshTls(space)` → `{tls: true}` for remote spaces, `{}` locally (CotalEndpoint / probeConnect);
  `natsTls(space)` → `{tls: {}}` / `{}` for a RAW nats.js `connect()` (the presence probe, the status
  INBOX listing). Every paw dial of a remote space with creds REQUIRES TLS: without the option nats.js
  only upgrades when the broker asks, so a plaintext listener at that address got CONNECT + the creds
  (the presence probe did exactly that until 2026-10-19; `check:remote` holds a fake plaintext broker).
- **ensure()** (`src/lifecycle.ts`): for a remote space it never starts a broker
  (`ensureRemoteMesh`: one credentialed, TLS-required `probeConnect` minted from the signer, with a
  named reason for each failure), skips open-mesh stream bootstrap, then starts the usual
  `cotald supervise --space <s> --server tls://…` with `cwd = record root`, so cotal's Manager reads the
  stripped signer through its SecretStore seam (`validateSpaceAuthForRead` accepts it) and mints +
  renews per-agent creds itself. cotal 0.84 allows several managers per space (per-instance leases,
  "a second manager in a second workspace root coexists"), so this works beside a manager elsewhere.
- **A manager probe proves the broker (2026-10-28).** When ensure() gets a caller's `managerProbe` on a
  remote space (`paw chat`, `paw status`, every `withEnsuredManager` command), it skips
  `ensureRemoteMesh`'s connect probe — the probe's own dial over TLS with signer creds is the proof.
  Only a probe that does NOT answer runs `ensureRemoteMesh` (connect + `diagnoseConnect`), so a dead
  broker still fails with the step-by-step reason, not a manager timeout. Paths with no manager probe
  (`needMesh` only, `restartManager`) keep the connect probe. `check:connect-diag` asserts zero dials on
  the success path and the diagnosis on the failure path.
- **Which step stalled (`src/connect-diag.ts`, 2026-10-24).** cotal's `probeConnect` reports only
  `timeout`/`unreachable`. On those two, paw re-walks the connect on its own sockets (DNS lookup, TCP,
  the plaintext NATS INFO greeting, the TLS upgrade, a TLS-first try if no INFO; 3s per step), times
  each, and names the first that failed: e.g. `TCP 26ms; then no NATS INFO greeting within 3s: …the
  broker is not serving them — stalled (overloaded or out of memory) — check \`fly status -a 2027-cotal\``,
  `the DNS lookup of … failed on this machine (getaddrinfo ENOTFOUND …)`, a refused port, an
  untrusted cert (with its code). Every step answering = the stall was past TLS (the creds' CONNECT,
  which paw can't time) or it recovered, and the text says both. Why: the team2027 outage (fly box
  out of memory, TCP fine, CONNECT silent for minutes) read as "the link is slow or the broker is
  overloaded". The 10s probe stays 10s: a stalled broker stays stalled. `check:connect-diag`.
- **"you"** on a remote space (`humanEndpointAuth`, src/addressing.ts): under auth an endpoint's id is
  its cred's nkey, so paw persists ONE human nkey (`spaces/<s>/human.nkey.json`, 0600) and mints it per
  role, mirroring cotal: `agent` (+ a fresh lifecycle uid) for the mailbox presence, `operator` to send
  and read the roster (`cotal send`), `admin` to read DM/channel history (`cotal console`). Local spaces
  keep `controlCreds`. Its NAME is per space — see [human name](#human-name).
- **`paw chat`** (`openHumanInbox`, src/human-inbox.ts): chat is the one CONSUMING "you". Under auth an
  agent cred may only BIND its `dm_<owner>-<actor>-<uid>` / `dlv_…` durables; creating them is a
  `provisioner` act its launcher does (the manager for agents, `cotal spawn` for a foreground one).
  Nobody launched "you", so until 2026-10-19 chat bound a durable for a fresh uid no one had created
  and died with cotal's bare "consumer not found". Now chat does what `cotal spawn` does: per run, a
  fresh lifecycle uid → `provisionAgentDurables` under the signer → an `agent` cred for that uid
  (channel grant `>`, like a persona) → bind; on quit it retires the footprint (DM + DELIVER durables,
  read-ACL row, channel member rows) with a target-pinned `deprovisioner` cred over a TLS-REQUIRED dial
  (cotal's `deprovisionAgent` dials `tls: false`). A SIGKILLed chat leaves that one footprint behind
  (authed durables have no inactive threshold) — same class as a crashed `cotal spawn`. A bind failure
  is reworded by `describeInboxBindFailure`. e2e-remote drives chat over piped stdin and counts "you"'s
  durables before / during / after.
- **Seats** (`remoteTlsEnv`, src/connector.ts): cotal's launch env is an allowlist without the CA knobs;
  a remote space's seats get `NODE_EXTRA_CA_CERTS` / `SSL_CERT_FILE` through `envAllow` when set.
  `remoteSeatTls` adds `COTAL_TLS=1` to the seat env: the seat's cotal MCP reads its transport from that
  env var alone (the launch material carries servers + creds, no TLS flag) and nothing in cotal's
  launch sets it, so seats dialled `tls://` with `tls: false`. pawConnector (claude) only — kit /
  hermes / acp seats on a remote space get neither knob yet. The hub passes `COTAL_*` through.
- **CLI**: `pawServer(space)` is threaded through every command. The bin gate and the self-ensuring
  commands (status, chat, stop, rm, rename, teleport) ensure the space the command names, local or remote —
  never PAW_SPACE's (`ensureSpaceFor` removed 2026-12-01, [addressing.md](addressing.md#the-named-space-is-the-space-2026-12-01)).
- **One space per agent**: `assertOneSpace` (ensureAgentSpawned, adopt) refuses a session another
  space's persona pins, when either side is remote.

- **One manager per machine, pinned** (`pinFor`, src/control.ts): cotal 0.84 lets every machine run its
  own manager on the same remote space. Unpinned, describe + every command ride the class queue, so
  `ps`/`spawn`/`despawn` from this machine could land on ANOTHER machine's manager (and `paw down` could
  have despawned its agents). A remote space's control rail is pinned to THIS machine's manager instance
  (`loadManagerInstanceIdentity(root, space)`, persisted by cotal under the record root) with cotal's
  `--on` grant rows (`instancePinnedInstrumentCapabilities`); before that manager ever registered,
  control fails loud instead of reaching a foreign one. Local spaces keep the class route.
- **Hosted here** (src/hosted.ts): an agent is this machine's iff its persona is in this
  `$PAW_HOME/spaces/<s>/personas/` AND its ps row's `instanceId` is the local manager's. Only such an
  agent may be slept, stood in for, or have a stand-in identity minted; anything else that is live on
  the roster fails loud: `"<name>" is hosted on another machine`.
- **Narrow creds** (src/remote-creds.ts): paw signs its own user JWTs with the space signer, one
  allow-list per job, each with an expiry:
  - `inbox-lag` — pub `$JS.API.CONSUMER.INFO.DM_<s>.*` + its `_INBOX_<id>.>`; cached
    `spaces/<s>/creds/inbox-lag.creds` (0600, 24h, re-signed with <1h left).
  - `sleep-watch` (per sleeping agent, memory only, 24h, renewed in place) — sub the stand-in's + old
    seat's DM subjects; consumer CREATE/INFO/MSG.NEXT/DELETE pinned to `pawsl_<hash>_<host|cli><i>` names
    AND their filter (a stream-wide MSG.NEXT could drain an agent's durable); `STREAM.INFO DM_<s>`.
  - `sleep-forward` (per wake, 5 min) — pub ONLY `inst.<woken seat>.<sender>` for the backlog's senders.
  - `dm-cursor` (per `paw sleep`, 5 min) — `STREAM.INFO DM_<s>` only.
  - `chat-echo` (per `paw chat`, memory only, 24h; a `CotalEndpoint` whose `creds` is a source, so cotal re-signs it at
    75% of its life and moves the connection onto it — no paw timer, 2026-11-19) — sub ONLY "you"'s
    own outbound DM subject `inst.*.*.<o>.<you>`; publishes nothing.
  - `chat-history` (per tasks-view seed and per earlier-block read — chat open, `@name` switch, `/more`; 5 min) — DMs to and from "you" through two name- and
    filter-pinned consumers (`pawch_<hash>_<i>`), the `sleep-watch` read shape without the live sub.
  - `chat-peers` (the messages view, operator-only, 5 min) — the SELECTED agent's own traffic, for each of
    its ids `<o>.<a>` (live + stale from the ledger, ≤16, newest first): `cotal.<s>.inst.<o>.<a>.>` (to it),
    `cotal.<s>.inst.*.*.<o>.<a>` (from it), `cotal.<s>.chat.<o>.<a>.>` (its own channel posts). Read cred,
    signed per read (open/switch, `/reconnect`/gap read-back): one name+filter-pinned consumer per filter
    (`pawcp_<hash>_<i>`, DM or CHAT stream), no subscribe. Tap cred: subscribe to those subjects only,
    publishes nothing, re-signed 90s before expiry onto a new connection opened before the old closes.
  - the stand-in presence — cotal's own `agent` mint for a persisted stand-in nkey
    (`sleep/<name>.standin.nkey`, 0600), never the agent's seat identity.
- **Who renews what (2026-11-19, cotal 0.110):** cotal renews only connections a `CotalEndpoint` owns whose
  `creds` (or user-mode `bearer`) is a FUNCTION — a creds source is re-signed at a fixed 75% of its life,
  proved on a throwaway connection, then `nc.reconnect()`; the jittered 50–80% point (#4795) is the
  bearer/callout path and the issuer plane only. A raw `connect()` paw dials itself gets nothing (the broker
  cuts it at `exp`: "User Authentication Expired"). An endpoint with `registerPresence/consume/watchPresence:
  false` runs fine on paw's narrow sub-only cred, so `chat-echo` is one (no paw timer). `chat-peers`' tap
  stays paw's: each renewal re-reads the ledger, so it changes nkey AND subjects, which the endpoint's
  identity pin refuses. sleep-watch / inbox-lag re-sign per use; the rest are one-shot. `armRenewal` is
  exported from core if a paw loop ever wants cotal's jittered point. Test: `scripts/e2e-echo-renewal.ts`.
- **INBOX lag**: per hosted seat, `consumers.info(DM_<s>, dm_<owner>-<actor>-<lifecycleUid>)` (all three
  from our ps row) with the `inbox-lag` cred and its scoped `inboxPrefix` (the old listing used the
  default `_INBOX.` → `Permissions Violation for Subscription to "_INBOX.<…>.*"`, and `CONSUMER.LIST` is
  in no narrow grant). Roster-only peers on a remote space are never claimed (`—`).
- **paw sleep / the sleep host**: on. The mailbox's host dials with the creds above; the sleep record
  pins `instanceId`, and the host drops (loudly, `sleep.log`) any record not slept by this machine's
  instance or whose persona is not here. Backlog reads are one named, filter-pinned consumer per subject.
## Human name

A shared broker sees every operator's mailbox, and they were all `you` (team2027 showed two; a DM to
`you` was ambiguous). The record's optional `human` names you on that space:

    paw mesh add team2027 --server tls://2027-cotal.fly.dev:4222 --root <dir> --as aleks-mac-mini
    paw mesh set team2027 --as aleks-mac-mini     # existing record; `--as you` resets
    paw mesh set team2027 --as aleks-macbook      # the same operator's MacBook
    paw restart --space team2027                  # running mailbox + agents pick it up (operator's call)

- **Resolution:** `humanPeer(space)` (src/names.ts) = record `human`, else `"you"`. No record ⇒ `"you"`,
  so local spaces and old records are unchanged. **No env override** on purpose: the detached mailbox,
  the manager that writes briefs and every CLI call must agree; a per-shell `PAW_HUMAN` would split them.
- **Validation:** `checkHumanName` — `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` (a strict subset of cotal's
  `assertValidName`). Bad `--as` refused; a bad `human` in a record fails loud on read, never falls back.
- **Convention: name a human peer after the machine it chats from** (`aleks-macbook`, `aleks-mac-mini`).
  The same person on two machines is two peers; the name says who is writing and from where.
- **Uses:** the card name of every human endpoint (mailbox beacon, dm, msg, ask, chat, inbox/history/
  watch/files observers, who) and the briefs. PR/website persona briefs defer to the mesh brief.
- **What the briefs say** (`whereBrief` in src/brief.ts, filled by `briefWhere(space)` in src/names.ts at
  spawn; claude/kit/hermes/acp): `You run on <machine>.` (`machineName(space)` = the persona's
  `machine:` stamp: `PAW_MACHINE` > record `human` > hostname label), then that humans reach it from a
  peer usually named after their machine — `"<human>"` is the one on this machine, a human on another
  machine has its own name — so the sender tells who and from where; reply to that exact sender. There is
  **no operator allow-list and no trust rule on purpose** (2026-11-10): the old wording "a human operator
  is the peer `aleks-mac-mini`" made lizard refuse the same operator's DM from the MacBook (`you`) as
  "can't verify who you are". Briefs name only this machine's human — a list of every human peer in the
  space was not cheap (no record of other machines' names) and would have been another allow-list.
- **Not changed (single-name, by design or out of scope):** the office bridge routes an agent's DM to the
  office owner only when it is addressed to THIS machine's human (`speechFor` `humanName`) — the roster-mode
  fly bridge's record names its own human; the chat messages view shows an agent's DMs with another
  machine's human as other-peer traffic (correct: a different endpoint); the mailbox beacon, inbox
  durables and unread cursor are per machine; `lastHuman` is the office's own owner key, not a mesh name.
  The beads `-a aleks` assignee (`operatorName()`) is the OS login, not a peer name.
- **Identity is the nkey, not the name:** the DM inbox durable (`dlv_<id>`), unread cursor and
  `human.nkey.json` are untouched by a rename, so nothing is orphaned. UI labels for your own messages
  (web village/pending, dialog, feed `from`) stay `"you"` — perspective, not identity.
- `paw mesh ls` prints `as <name>`; `--force` re-add keeps an earlier `human` unless `--as` replaces it.

## The broker's Fly app

    paw mesh set team2027 --fly-app 2027-cotal    # also `paw mesh add … --fly-app`; `--force` keeps a recorded one

The record's optional `flyApp` names the Fly app running the space's broker, so `paw doctor` can read the broker's
OWN daemon creds there (`broker.creds`: `cotal doctor auth --json` over `fly ssh`). Never derived from the server's
hostname. Without it doctor says so (⚠ + the command). → [cotal-dependency.md#broker-cred-renewal](cotal-dependency.md#broker-cred-renewal)

## TLS server name

Dial a broker at an address its certificate does not name — a tailnet IP in front of a broker whose only
certificate is its public hostname's — and still verify that certificate:

**Before switching, know who can't follow.** Sandboxed seats follow a tunnel (gateway + VM loopback relays) and kit
seats verify the name themselves (`kit run --tls-servername`), so nobody is refused for the pin itself — but a kit binary
built before that flag is: `paw mesh add --tls-servername …` lists every kit persona whose kit (host, or the linux one
in the VM) lacks it, on stderr, with the rebuild. See [Sandboxed and kit seats](#sandboxed-and-kit-seats).

    root=$(jq -r .root ~/.paw/spaces/<space>/remote-mesh.json)
    paw mesh add <space> --server tls://<tailnet-ip>:4222 --tls-servername <cert-hostname> --root "$root" --force
    paw restart --full --space <space>      # running daemons and seats keep the old dial until restarted
                                            # (`paw web`: its launchd job restarts itself within ~5s of the
                                            # record change; a terminal one prints ✕ — rerun it. web.md#follows-the-record)

    # back to the public hostname
    paw mesh add <space> --server tls://<cert-hostname>:4222 --root "$root" --force
    paw restart --full --space <space>

**Why paw has to:** cotal 0.192 (through 0.206, the newest) builds every TLS block itself — `tls: {}` from
`authOpts`/`standaloneConnectOpts`, `tls: { host: <ip> }` from `dialerFor`'s `withDialedTlsHost` when the server is
an IP — and has no option for a server name, so Node checks the certificate against the IP (as `localhost` when no
host is set) and refuses a hostname-only certificate. nats.js takes `tls.servername` and Node verifies against it.

**How:** the record's optional `tlsServername` (`paw mesh add --tls-servername`; a DNS name, never an IP; a re-add
without it drops it — it belongs to the server). Every paw process (bin/paw.ts, bin/cotald.ts → manager, mailbox,
`supervise`, `paw web`, the keeper, acp's `--import`) builds `PAW_TLS_SERVERNAME=tls://host:port=name[,…]` from the
records in src/broker-guard-nats.ts before anything dials; brokerGuardEnv carries it into every seat's env (claude,
sandboxed claude, codex, opencode, hermes). The broker guard's `ProtocolHandler.connect` wrapper — the one point every
NATS connection of every nats-core copy passes, paw's raw `natsTls` dials and cotal's internal ones alike — sets
`tls.servername` on a connection to a pinned server (`pinTlsServername`). Keyed by host:port, so other spaces in the
same process are untouched. Fail loud: an env entry that isn't `tls://host:port=name`, a pinned server dialed with
`tls: null`, a connection asking for another servername, a server list mixing two names. The connect diagnosis
(src/connect-diag.ts) verifies the same name. kit (Go, its own NATS client) gets the name as `--tls-servername` on its
argv (kit ≥ the cotal-go `Config.TLSServerName` change) — a kit binary without the flag is refused at launch, naming the
rebuild. `check:tls-servername` (real TLS broker, cert for a hostname only, dialed at 127.0.0.1; plus the no-pin
control) and `check:kit`.

## WireGuard tunnel

Reach a space's broker over a private WireGuard network instead of its public address — e.g. team2027 over Fly's 6PN,
skipping Fly's edge proxy, whose TCP resets dropped every seat at once hundreds of times a day while the broker was
healthy. Userspace only: no tun device, no root, no Tailscale.

    root=$(jq -r .root ~/.paw/spaces/<space>/remote-mesh.json)
    paw mesh add <space> --server tls://127.0.0.1:<port> --tls-servername <cert-hostname> \
      --wg-config <wg-quick conf, 0600> --wg-target <app>.internal:4222 --root "$root" --force
    paw restart --full --space <space>     # starts the tunnel, then every daemon and seat dials 127.0.0.1:<port>
    paw doctor --space <space>             # broker.tunnel: answers, TLS verified as <cert-hostname>
    # paw web (launchd) restarts itself within ~5s of the record change — its ensure() starts/swaps the tunnel then,
    # before your restart (as any paw command's would); a foreground one says ✕ — rerun it (web.md#follows-the-record)

    # back to the public address (the full restart also stops the tunnel)
    paw mesh add <space> --server tls://<cert-hostname>:4222 --root "$root" --force
    paw restart --full --space <space>

**The setting** is the record's optional `tunnel: {wgConfig, target}` (src/broker-tunnel-spec.ts). `wgConfig` is an
absolute path to a wg-quick style config (`[Interface]` PrivateKey/Address/DNS, `[Peer]` PublicKey/AllowedIPs/Endpoint;
for Fly: `fly wireguard create <org> <region> <peer>`); `target` the broker's private `host:port` (a `.internal` name
resolves inside the tunnel through the config's `DNS`). A tunnel requires the server to be its own local end
`tls://127.0.0.1:<port>` and a `tlsServername` (#187, [TLS server name](#tls-server-name)) — the broker's certificate
never names 127.0.0.1, and every connection still verifies it. The config holds a private key: `mesh add`, ensure() and
doctor refuse one that isn't a regular file owned by you at 0600 (with the `chmod 600`); paw never reads, copies or
prints it — wireproxy gets its PATH (`WGConfig =` in the generated `spaces/<s>/broker-tunnel/wireproxy.conf`, 0600).
wireproxy itself echoes a MALFORMED key in its fatal error (`invalid base64 string: <key>`, `key should be 32 bytes:
<key>`) and the loop re-runs it every ≤30s, so its output reaches `tunnel.log` (created and kept 0600) only through a
line-buffered sed redactor (the supervisor's filter): anything after those errors and every base64/hex run of 20+ chars
becomes `<redacted>`. Tails paw shows (ensure's error, `paw mesh log <space> [-n N]`, which doctor points at) pass the
same rules — never `tail` the log raw. A re-add without `--wg-*` drops the tunnel (it belongs to the server).

**The client** is wireproxy (github.com/windtf/wireproxy, a checksum-verified release binary): `PAW_WIREPROXY`, else
`wireproxy` on PATH / `~/.local/bin`. Missing → fail loud.

**Supervision** — paw's one supervisor loop, the hub's (src/supervisor.ts): `/bin/sh -c <loop> paw-broker-tunnel
wireproxy -s -c <conf>`, owned by COMMAND SIGNATURE (the generated config's path, under this PAW_HOME — an isolated home
never sees the live tunnel). A wireproxy that exits is restarted with backoff (1s doubling to 30s, reset after a minute
up) and one `[paw-broker-tunnel] <time> wireproxy exited <rc>` line in `spaces/<s>/broker-tunnel/tunnel.log`. Started:
- by `ensure()` and `restartManager` before anything dials the space (the manager probe included); a running tunnel
  with the current config is adopted, one with an older config is restarted onto the new; a start waits ≤20s for a
  verified greeting, else fails loud with the redacted log tail (the loop keeps retrying); the port held by anything else
  → refused, naming it;
- by the keeper tick (`paw global`, first duty — every later one may dial through it), for each tunneled space whose
  daemons run here: a missing supervisor is started again; a running wireproxy that carries no broker INFO for 3 ticks
  in a row is killed (its loop restarts it) — loud in tunnel.log and the keeper's stderr. A space that is down is left
  alone.
Stopped by `paw down` and by a full restart of a space whose record no longer names a tunnel — never by a plain
ensure() (running daemons may still dial it until they restart).

**Health:** doctor `broker.tunnel` — the client binary, the config's mode/owner, this home's supervisor + wireproxy,
restarts in the last hour (≥3 = ⚠), and online one probe: TCP to the local end, the broker's plaintext INFO (wireproxy
accepts TCP locally whatever the far side does — only INFO proves the tunnel carries), then a TLS handshake verified as
`tlsServername`. The `broker` row's connect diagnosis runs through the tunnel too.

**One peer, one client.** Two wireproxies on one peer key fight over the endpoint and both degrade, so a start is refused
while any other wireproxy of this user (another PAW_HOME's, a test's, a hand-run one) runs a config that is, or names in
`WGConfig =`, the same WireGuard config — matched on that field only, nothing else of a config is read. Each machine
(and each home that runs a tunnel) needs its own peer.

**Not covered:** agents-host is not tunneled (follow-up); `kit-view` (paw open on a kit agent) still dials without the
server name. Sandboxed and kit seats: next section.

Tests: `check:broker-tunnel` (record rules, flag pairing, mode check, generated config, redaction; then a fake
wireproxy + a fake TLS broker: start, adopt, kill → restart, config change → restart, 3 dead ticks → restart, sweep
restarts a dead loop, busy port, bad mode, no binary, stop). `scripts/e2e-broker-tunnel.ts` (`E2E_WG_CONFIG=…
E2E_WG_TARGET=… E2E_TLS_SERVERNAME=…`): a real peer and broker, isolated home and test space — no creds there, so it
proves the transport: verified TLS 10/10, a wrong name refused, doctor's rows, SIGKILL → restarted. It refuses to run while
ANY wireproxy of this user runs (once a live space is tunneled on that peer, it would degrade it), and SIGINT/SIGTERM/
SIGHUP, a closed stdout or a crash still stop its tunnel.

## Sandboxed and kit seats

A tunneled space runs every kind of seat (2026-12-16, the follow-up to #189, which refused both):

**Sandboxed seats (claude and kit in a VM).** The tunnel's local end is the HOST's 127.0.0.1:<P>; a VM's 127.0.0.1 is its
own, and nothing forwarded host loopback into a VM (bin/paw-sandbox-forward.mjs only goes the other way). The one host
address every VM reaches is the vmnet gateway (`container network inspect default` → `status.ipv4Gateway`, 192.168.64.1
by default). Two relays, nothing rewritten — the seat keeps dialing the record's `tls://127.0.0.1:<P>` (the material's
`servers`, the `PAW_TLS_SERVERNAME` key, kit's `--server`) and verifies the broker's certificate end to end; the relays
only move ciphertext:
- **Gateway relay** (bin/paw-tunnel-gateway.mjs) — one per tunneled space, under the same supervisor loop as wireproxy
  (`paw-tunnel-gateway`, signature `--gateway-for <the tunnel's wireproxy.conf>`, output in tunnel.log), started and
  adopted with the tunnel (ensure, restartManager, the keeper sweep restarts a missing one — under the space's
  start.lock, like ensure's start), stopped with it; adopted only on the tunnel's `--port` (one left on an old port is
  stopped and started fresh). `paw mesh rm` refuses while it runs. Only on a machine with Apple's `container`. Listens
  on `<gateway>:<P>`, never a wildcard (it checks its listener's own address and refuses to serve otherwise); pipes to
  `127.0.0.1:<P>`; drops any
  source outside the VM subnet (`status.ipv4Subnet`; the host forwards IP, so a LAN peer could route to the gateway
  address), logged once per source. The bridge exists only while some VM runs and vmnet may move: it binds when the
  gateway address is on an interface, closes when it leaves, re-reads the network while it is missing, never exits for
  it. State in `broker-tunnel/gateway.json`; doctor `broker.tunnel.gateway` (listening / waiting for the bridge = ✓ /
  not running or failing = ✕).
- **VM loopback relay** (bin/paw-vm-loopback.mjs, copied into the launch's read-only `/paw/seat`) — the seat's shell
  (src/sandbox.ts `sandboxSeatSh`, claude AND kit: a tunneled kit seat now runs through `/bin/sh -c` too) starts it
  detached under the image's `/usr/local/bin/node` before it execs the seat, inside a POSIX-sh keeper loop
  (`loopbackKeeperSh`) that respawns it whenever it exits (an agent's `pkill node`) with backoff 1s doubling to 30s
  (reset after a 30s life), one line per respawn in `/tmp/paw-vm-loopback.log`; it listens on the VM's 127.0.0.1:<P>
  and pipes to the VM's default gateway (from `/proc/net/route`). The shell waits ≤10s for it and REFUSES to start the
  seat without it (its log on stderr) — never a seat that can't reach its broker. `paw sleep` reads the relay and its
  keeper as plumbing (`vmPlumbing`), never the agent's detached work.
- **The forwarder never takes <P>** (`--no-forward <P>` on the launcher): the VM's relay listens on it, and forwarding it
  back to the host's 127.0.0.1:<P> while wireproxy restarts would loop the tunnel's end into the VM and keep wireproxy
  off its own port — every host seat dark.
Untunneled spaces are unchanged (same seat shell, kit still runs directly). Rejected: a second wireproxy BindAddress on
the gateway (a missing bridge or a moved IP fails the bind and kills the tunnel for every seat; no source ACL; an IP
change means a wireproxy restart); the tunnel inside each VM (a peer per VM, a private key in the VM); rewriting the
seat's dial address to `<gateway>:<P>` (copies and rewrites the material — control token included — the pin key and
kit's argv).

**kit seats (host and VM).** kit's NATS client (cotal-go) verified the dialed host only. cotal-go `Config.TLSServerName`
(needs a `tls://` server; `nats.Secure` with that ServerName, system roots + SSL_CERT_FILE/DIR unchanged) and kit
`run --tls-servername` (also `bridge`) carry it; paw passes the record's `tlsServername` as `--tls-servername`
(src/kit.ts — paw's to set, refused in `kitArgs:`). A kit that predates the flag is refused at launch, naming the
rebuild: the host kit by its `run -h`, the linux kit (it can't run on the Mac) by the flag's name in the static binary.
`paw mesh add --tls-servername` lists those personas (`tlsStrandedPersonas`).

**Switching a live space** (team2027): the tunnel flip is a full restart, which relaunches every seat onto the new
record — so everything it needs must already be in place:
1. merge cotal-go `TLSServerName`, then kit `--tls-servername` (kit builds against `../cotal-go`);
2. rebuild BOTH kits from that kit commit: the host one (`$PAW_HOME/bin/kit`, the `~/.local/bin/kit` target) and the
   linux one (`$PAW_HOME/bin/linux-arm64/kit`, `CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build`) — `paw mesh add
   --tls-servername …` must then list nobody;
3. `paw release` this paw (the manager builds the launches and runs the launcher);
4. the `paw mesh add … --wg-config … --wg-target … --force` flip, then `paw restart --full --space <space>`; doctor:
   `broker.tunnel` answers, `broker.tunnel.gateway` listening on the vmnet gateway.

Tests: `check:tunnel-seats` (the relays: network parse, subnet ACL, bind/close/rebind with the bridge, the VM relay's
gateway, the forwarder's exclusion, sleep's plumbing), `check:sandbox` / `check:sandbox-kit` (the seat shell, the relay in
the seat dir, `--no-forward`, the shell refusing a seat whose relay never listened — run for real on the host),
`check:kit` (`--tls-servername`, the flag probes), `check:broker-tunnel` (B12/B13: the gateway relay supervised beside
the tunnel, restarted by the sweep, stopped with it). `scripts/e2e-tunnel-seats.ts`: part A, a real VM and manager on a
full-auth throwaway broker whose cert names only `broker.test` (+ its gateway IP), through a stand-in wireproxy: a
sandboxed kit seat answers DMs over the relays (its VM connection goes to `<gateway>:<P>`, never the broker), TLS inside
the VM verified as broker.test and refused as another name, forwards.json never lists <P>, a killed tunnel client is
restarted and the seat answers again; part B (`E2E_WG_CONFIG=… E2E_WG_TARGET=… E2E_TLS_SERVERNAME=…`), the real
WireGuard tunnel to the real broker: the host kit and the linux kit in a VM get the broker's AUTHORIZATION refusal (no
creds) — TLS verified as its hostname — and an x509 refusal as another name; node in the VM gets INFO + an authorized
TLS handshake through its 127.0.0.1:<P>. Not exercised end to end: a source outside the VM subnet (unit-tested), a
bridge torn down and recreated (unit-tested; live VMs kept it up), a sandboxed CLAUDE seat over the relays (same seat
shell; its mesh dial is unchanged since #187).
## Broker link probe

Is the network path to a remote broker healthy? Before this, a guess: on 2026-12-16 a hand-run soak (1726 handshakes,
every 5s for 2.5h, to the public team2027 broker) saw 4 fail — 2 SSL EOF, 2 timeouts — and 42 over 1s: the Fly edge
proxy cutting connections while the broker itself was fine. Now the keeper measures it all the time and doctor says
the number.

**One probe** (src/link-probe-broker.ts — not src/link-probe.ts, which is chat's PING on an open connection): DNS,
TCP, the broker's plaintext NATS `INFO` line, the TLS upgrade verified as the record's `tlsServername` else the URL host,
close. No CONNECT, no credentials. Raw node sockets, never nats.js, so the broker guard neither counts nor trips on
it. A tunneled space probes `tls://127.0.0.1:<port>` — what its seats dial. A private CA comes from
`NODE_EXTRA_CA_CERTS` (or `SSL_CERT_FILE`); the keeper is a launchd job, so `paw launchd install` bakes the shell's
values into every job's env (src/commands/launchd.ts `jobEnv`) — reinstall after setting one, else the keeper's probes
read `cert rejected` while the seats work. Hard ceiling 10s for the whole probe. The ms is the handshake's; the probe
then closes CLEANLY — `end()` (close_notify) and waits ≤ 2s for the broker's close — never a destroy at
`secureConnect`: that drops the client's TLS 1.3 Finished and nats-server logs `[ERR] TLS handshake error: EOF` for
every probe, the very line a real Fly EOF leaves. Outcome: `ok` + ms, or one of
`connection refused` · `hung up` (closed after INFO / during TLS — the Fly EOF) · `no answer` (nothing within the
ceiling) · `no route` · `dns failed` · `cert rejected` (verification refused the cert: wrong name, untrusted CA) ·
`not a broker` (no INFO, or a broker that offers no TLS); the raw step + code stays in the detail.

**The keeper** (src/broker-link.ts `linkProbeSweep`, on the `paw global` tick: started right after the tunnels and
awaited at the very end, so no other duty waits on it): every REMOTE space whose manager or mailbox of THIS home runs
here (doctor's row uses the same test) gets 3 probes 2s apart; spaces in parallel; a probe whose 10s ceiling doesn't
fit before the sweep's 40s cap is never started, so a dead broker can't stretch the tick. At most one sweep per space
per 50s (`lastSweepAt`, claimed under `link-probe.json.lock` — the async lock, never an event-loop block), so a
hand-run `paw global` can't double it; a stamp in the FUTURE (the clock moved back) doesn't block. Local spaces and remote spaces nobody here runs are not probed. Failures go to the keeper's stderr, one line
per space.

**The record** `spaces/<s>/link-probe.json` (0600, tmp + rename): per UTC hour `count`, `fails` by kind, `slow` (> 1s),
`p50`/`p90` and the hour's ok-latencies (`okMs`, ≤ 180 an hour) so a day's percentiles are exact; 7 days kept. A record
re-pointed at another server starts a fresh history.

**Doctor `broker.link`** (every remote space, a file read — `--offline` too):
`tls://… · 1h: 0/360 failed, p50 150ms, p90 190ms · 24h: 4/4320 failed (2 hung up, 2 no answer), 42 slow >1s, p50 …`.
Windows are hour buckets overlapping the window, so "1h" is the current + previous hour, "24h" 24–25h.
- ✕ the last hour has ≥ 9 probes (three sweeps: a fresh record's first sweep with one bad probe is 33%, not broken)
  and ≥ 20% failed — the link is broken now;
- ⚠ over 24h > 0.1% failed or > 2% slow (the soak: 0.23% / 2.4% → ⚠ — expect team2027's row to sit at ⚠ while the Fly
  edge behaves like that day: that is the number made visible, not noise); or the newest probe is > 15 min old, or
  stamped in the future (the clock moved back), while the space runs here (the keeper stopped probing); or no record
  at all while it runs here (no data, said so — `paw launchd install`);
- ✓ otherwise; a space nothing here runs says "no probes — nothing of this machine runs the space", never a 0, and its
  stale numbers are shown but never warned on.
Failures on THIS side count too: a laptop waking from sleep or off Wi-Fi probes into `dns failed` / `no route` /
`no answer` like a broken edge would, and they land in the same 24h rate (a MacBook may sit at ⚠ for a day after a bad
network). They are not split out: a probe can't tell a local resolver from a gone DNS record, or a local route from
the edge's, and dropping them would hide real trouble. Read the kinds in the row.
A non-✓ row names `paw mesh probe <s> --n 20`.

**On demand:** `paw mesh probe <space> [--n N] [--every S]` (default 10 × 1s) — one line per handshake, then the
same summary; Ctrl-C ends early — it cuts the `--every` gap short (a probe in flight ends within its ceiling), a second
Ctrl-C prints the summary so far and exits — and records nothing. Replaces the ad-hoc soak.py.

`check:broker-link`: fake brokers on 127.0.0.1 (good INFO+TLS with its cert trusted via NODE_EXTRA_CA_CERTS in a child,
EOF after INFO, silent, a cert for another name, not NATS, INFO without TLS, a refused port, a failing lookup; the good
one untrusted without the CA; the good one SEES a completed handshake and a clean close, and a real `nats-server` with
TLS, when installed, logs no `TLS handshake error`), bucket math, retention, windows (future buckets out), thresholds
(the 9-probe floor, a future stamp stale, an unused space's old numbers ok), the doctor row (another home's mailbox
isn't "runs here"), 0600 + atomic write, the sweep: the cap (fake clock and a real dead broker), one sweep a minute, a
future stamp still sweeps, a `used` that throws is one space's line, only spaces run here; `paw mesh probe` ended by one
SIGINT inside a 60s gap; the tick awaiting the sweep last; jobs carrying NODE_EXTRA_CA_CERTS. A 90s watchdog turns a
hang into a failure. 13 mutants (each review finding's fix reverted, plus the old floor/ownership) all fail it.

## Attach

`paw attach <agent> --space <remote>` (= `paw attach <agent>#<remote>`) works for pty agents, including
one another machine's manager hosts: paw runs cotal's `attach` from the record root with `--server
<record>` and no `--space`, so cotal mints the one-shot instrument + the `session-caller` cred from the
signer and pins the session to the hosting manager instance. `paw cotal <verb> --space <remote>` gets
the same rewrite (and drops a `--creds`, which cotal's control calls refuse). Ctrl-] detaches; the agent
keeps running. Details + per-space-type table: [agents.md#pty-attach-cotal-084](agents.md#pty-attach-cotal-084).
The gate still ensures THIS machine's manager on the space first (as for every NEEDS_MANAGER verb), and
the runtime branch reads THIS machine's runtime marker — an agent in another machine's tmux/cmux can't
be attached from here (no grant-based attach for those runtimes).

**Another machine's agent, no persona here (2026-11-24).** `paw attach agent-scan` on the mini (PAW_SPACE=team2027)
said `no agent "agent-scan" in space team2027` while agent-scan ran on aleks-macbook and `paw chat @agent-scan`
knew it: attach's no-persona guard (src/open.ts) only looked for a persona in another LOCAL space. Now
`seatElsewhere` (src/hosted.ts) answers first — the teleport marker, else the peer ledger's newest
host-carrying sighting (`readLedgerHosts`, the mailbox keeps it) when that host isn't this one — and attach says
`paw: agent-scan runs on aleks-macbook — attach there (\`paw attach agent-scan\` on that machine); from here
\`paw chat @agent-scan\` messages it over the mesh`, checked in `open()` BEFORE this machine's manager is ensured.
A ledger name with no host says the mesh has seen it but not where (never a guessed machine); a name unknown
everywhere still says `no agent`. Same lookup in `paw log <name>` (`no logs for "x" here — logs live on <m>`) and
`liveSeatRuntime` (`paw type` / `paw unstick`). `check:namespace` covers it.

## paw chat / paw web taps

`paw chat` tapped the whole space (`cotal.<s>.>`) to mirror what another chat session sent; chat's
`agent` cred allows no such subscription, so on team2027 every chat printed
`Permissions Violation for Subscription to "cotal.team2027.>"` (2026-10-19). Neither job needs the
space (src/chat-own.ts): the channel half taps `chat.<o>.<you>.>` on chat's own connection (inside the
agent cred's `chat.*.*.>`), the DM half `inst.*.*.<o>.<you>` with the `chat-echo` cred; the tasks
view's last-exchange seed (`dmHistory`, a DM consumer the agent cred may not create) reads "you"'s
own conversation with `chat-history`. Another agent's mail only in the messages view, with `chat-peers` (below). `paw web` holds cotal's `admin`
observer cred (its village/dialog views read every DM by design), whose `sub.allow` enumerates
`chat.>`/`inst.>`/`svc.>` and excludes the space wildcard, so on a remote space it taps those three
(`webTapSubjects`). Local spaces keep the space-wide tap. e2e-remote drives two chat sessions (DM +
#general echo, /who, /ps, `@name`), the tasks + logs views under a pty, and `paw web`, and fails on
any permission line.

A CLI checkout from before that fix still prints it: chat's CLI runs from the checkout `paw` links to
(`~/.local/bin/paw` → the repo's `bin/paw.mjs`), not from a release, so the operator's
`paw chat @evals --space team2027` on 2026-10-19 hit it from a checkout at ae8e088 (chat.ts:1017
`ep.tap(handler)`, no subject = `cotal.<s>.>`). `check:remote` now fails if any `src/chat*.ts` calls
`ep.tap` outside chat-own.ts or if `tapOwnSends` places a tap without a subject on a remote space.

**The messages view's other-peer rows on a remote space (2026-11-06, operator's go).** Another agent's
mail, so none of chat's own creds (`agent`, `chat-echo`, `chat-history`) read it, and the `admin` observer
behind `paw history`/`paw web` is space-wide. chat-own signs the narrow `chat-peers` cred above instead,
from the space signer the operator already holds (the `chat-history` path) — in the chat process only; no
agent holds or can mint it (`check:remote` fails if any other src module names it). Grants, per agent id
`<o>.<a>` — never `cotal.<s>.>`, never a plane wildcard, never admin:

    sub   cotal.<s>.inst.<o>.<a>.>          DMs to the agent        (tap cred only)
          cotal.<s>.inst.*.*.<o>.<a>        DMs from the agent
          cotal.<s>.chat.<o>.<a>.>          the agent's channel posts
    pub   $JS.API.INFO, $JS.API.STREAM.INFO.{DM,CHAT}_<s>
          $JS.API.CONSUMER.{CREATE.<stream>.<name>.<filter>, INFO|MSG.NEXT|DELETE.<stream>.<name>}
                                            one pinned consumer per filter above (read cred only)

- **Earlier rows** (`readPeerTraffic`): a fresh read cred per read — chat open/switch into the messages
  view, the read-back after a gap — 5 minutes, consumers named per read.
- **Live** (`tapAgentTraffic`): ONE tap, on the current target, over its own TLS-required connection. A
  switch retires it (cred + connection); switching back reads the time it was off back. Renewal re-reads the
  agent's ids, so a restarted agent's new id is tapped within ≤4 min (the read-back covers the rest). A
  drop/reconnect of the tap's connection is read back like an endpoint gap.
- **Channels:** sender-scoped (`chat.<o>.<a>.>` puts the sender before the channel), so the agent's posts
  on ANY channel are covered without a space wildcard. Anycasts (`svc.<role>.<o>.<a>`, a work-queue stream)
  are not read on a remote space.
- **Ids come from paw's peer ledger — kept on remote spaces since the team2027 miss (2026-11-06).** The
  read is scoped by id, and an agent gets a new principal on every respawn. The ledger's only writer was
  the stale-id forwarder, which is off under auth, so on team2027 the ledger held nothing and chat read
  vercel's LIVE id only: `(no messages between vercel and other peers in the last 24h)` while `paw history`
  showed vercel ↔ evals-intern on its previous id (the filters, stream, start seq and ts parse were all
  right — 310 rows once the ids were known). Now the mailbox keeps the ledger on a remote space too
  (`src/ledger-recorder.ts`): the roster it watches, plus a one-time seed of the DM backlog's sender
  (id, name) pairs at start — the `admin` read `paw history` does, ids and names only, nothing stored but
  the ledger. Takes effect on the mailbox's next start (`paw restart --space <s>`, operator's call). Until
  the ledger names an earlier id, the view says so in yellow under the summary (`remoteNoPastIdsNote`)
  instead of an empty view that looks complete.
- A failed sign/dial/read is a red line in the view (`! couldn't load kit's messages with other peers: …`,
  `! messages view: couldn't tap …`), never a silent empty view. An agent with >16 ids gets a yellow note
  naming how many of its oldest aren't read — only when one of those was last seen inside the view's window. Live team2027 is untested (hermetic `check:remote`/`check:chat`
  with the real signer code and a faked dial). cotal feature request filed for a first-class scoped observer
  (`paw cotal feedback`). [chat.md#views](chat.md#views)

**`!cmd` for another machine's agent:** `!cmd` (chat and web) runs in the agent's registered folder on
THIS machine; an agent hosted elsewhere has none, and the old `no registered folder for "evals" —
\`paw status\` lists them` pointed at a status that only lists this machine's agents. On a remote space,
no persona here ⇒ `"evals" is hosted on another machine (<card meta.host>) — !cmd runs only for agents
hosted here` (`bangNoFolder`, src/hosted.ts; the host only when the card reports one — cotal's claude
connector doesn't). Never remote execution. e2e-remote drives `paw chat @<machine 2's agent>` from
machine 1: DM round-trip, `!pwd` gives that line, no permission line.

## Participant credentials (#142)

#142 ran `cotal web --space S --server tls://host:4222 --creds participant.creds` beside a live
`cotal join … --creds … --lifecycle-uid …`. A participant credential is cotal's `agent` role paired with
a lifecycle uid. The dashboard said "god-view - DMs + anycast visible", then every read was denied: the
`chat.>`/`inst.>`/`svc.>` taps, the membership KV watch, and the aggregate `CONSUMER.CREATE.CHAT_<s>`
history read. The cred allows only `chat.*.*.>` and the single-filter
`chathist_<owner>-<actor>-<lifecycleUid>` reader.

- **paw's remote meshes are signer-only.** `paw mesh add` needs the account signer
  (`checkSignerRoot`), and every role paw uses is minted from it. `paw web` holds cotal's `admin` observer,
  so its DM/anycast/membership scope is real, and no paw surface ever runs on a participant credential.
- **Refused up front, before anything boots or dials:**
  - `paw web --creds …` / `--lifecycle-uid …` (and the `=` forms) get one line saying paw web mints the
    admin observer from the signer, that a participant cred reads only its own channels and history, and
    to keep the `cotal join` session or ask for the signer (`PARTICIPANT_CREDS_REFUSAL`, src/web.ts). It
    never echoes the path.
  - A remote `--server` for a space with NO record used to fall through as local: ensure() booted a local
    mesh, manager and mailbox for the space, then the command dialled the remote URL with local creds and
    no TLS requirement. Now bin/paw.ts's gate runs `serverFlagFor(space, --server)` (src/server-flag.ts)
    for every verb but `mesh` (which writes the record) and `cotal` (own branch), then hands the verb the
    value it returned in place of the flag (`withServer`), so the verb dials exactly what was checked.
    - An unrecorded space takes only a local broker: a loopback `nats://` URL (localhost, 127.x, [::1]) or
      PAW_SERVER as given. Anything else (tls://, a non-loopback nats://, a bare host:port, ws(s)://) is
      refused, naming `paw mesh add <s> --server tls://… --root <dir>` and why a participant cred can't run paw.
    - A recorded space takes only its record's server, the host compared case-insensitively and without a
      trailing dot (WHATWG URL keeps a `tls:` host as typed); the verb gets the record's spelling.
    - More than one `--server` (before `--`) is refused (`explicitServer`): every verb parser keeps the LAST,
      so vetting the first let `--server <ok> --server <other>` dial the other.
    - A flag with userinfo (`user:pass@`, `token@`) is refused without echoing it; the other refusals show
      only its scheme and host:port, and the suggested `paw mesh add` carries the canonical `tls://host:port`
      (or a `tls://host:port` placeholder), never the raw flag.
    It lives outside src/server.ts on purpose: server.ts is in the manager's import graph, and editing it
    moves the manager fingerprint (`check:doctor` A1).
  - A root whose `.cotal/auth` holds only a participant `.creds` gets `checkSignerRoot`'s "no signer"
    error, which now says a participant `.creds` is not a signer (`paw mesh add` and `paw doctor` share it).
- **Why there is no participant mode in paw.** Roster (control-rail instrument creds), send-as-you, the
  manager, channel create and invite all need the signer, so almost nothing of paw web would be left.
  The two reads a participant view could add are unsafe beside the live join:
  - binding its `dm_<id>` durable would split that session's DMs between two pull fetchers;
  - reusing its lifecycle uid shares the fixed `chathist_` name. The legacy join/recall reader deletes and
    recreates that consumer, and core's `channelHistoryPage` only detects that, it doesn't fence it.
- **`cotal web` is upstream.** In cotal 0.110 the command is retired (the ext loader refuses it); the
  dashboard is `cotal service start web --creds <file>`, with the same admin-shaped reads: an `admin`
  connect, the membership watch, the three plane taps and the aggregate dmHistory/channelHistory. Only the
  god-view banner is skipped in service mode. Neither version accepts `--lifecycle-uid`. The ask for cotal:
  detect a non-observer credential and refuse before serving, or a participant mode that taps the granted
  channels, reads history with `channelHistoryPage`, labels its scope honestly and reports DMs, anycast
  and membership as unavailable once. paw has no `@cotal-ai/web` dependency (it comes through
  `cotal ext add`), so a pnpm patch can't reach it.
- Tests: `check:remote` (the `serverFlagFor` matrix, including host case, userinfo never echoed and every
  non-local spelling; `explicitServer` refusing two flags and `withServer`; a participant cred minted
  offline from a throwaway account dropped into a root, asserting the refusal's own sentence; `paw web`/
  `paw chat` with a tls://, a non-loopback nats:// or two `--server` flags on an unrecorded space exit 1 with
  nothing under PAW_HOME/COTAL_HOME naming the space and no process started; `paw mesh add` still passes
  the gate; a recorded space refuses another broker and a second flag), `check:web` (the
  `--creds`/`--lifecycle-uid` refusals, path never echoed).

## Off on a remote space

The stale-id forwarder (re-publishes ANY peer's DM under its sender — no narrow grant for that; the peer
ledger it used to be the only writer of is kept by `src/ledger-recorder.ts` instead) and
`paw spaces` (reads the local broker only). Presence-latch detection is ON since 2026-10-28 (a paw-signed
one-key `presence-probe` cred — [addressing.md#presence-latch-guard](addressing.md#presence-latch-guard)).

## cotal gaps found

- `--no-manager` broker: the delivery daemon's `delivery.creds` are standing-renewable (24h) with
  renewal owner = a manager on the SAME store. A remote paw manager is not that owner (it logs "not
  the daemon-credential renewal owner"), so on a broker-only box nothing renews them.
- Many manager-internal dials pass `tls: false` ("not yet wired to a recorded transport"): the
  connection still upgrades because the broker requires TLS, but nothing REQUIRES it.
  The Manager takes no transport option at all (paw's `cotald supervise` cannot pass one), so this
  stays cotal's to fix; paw's own dials and the seats require TLS.
- Seat launch env drops `NODE_EXTRA_CA_CERTS` and never sets `COTAL_TLS` (paw adds both, above).
- An authed consuming endpoint whose durable was never provisioned fails `pump()` with the raw
  JetStream "consumer not found" — no durable name, no hint that a provisioner must pre-create it
  (the register-only path has a full "lifecycle proof failed" message; the consume path has none).
- `cotal meshes add --mode auth` wants a fully composing trust root, so a signer-only root can't be
  registered in cotal's own registry — paw keeps its own record. Consequence: cotal verbs can't name
  the space (`--space` + `--server` on an unregistered space = cotal's raw OPEN arm, a bare connect),
  so paw runs them from the record root with `--server` only (`remoteCotalArgv`).
- A raw `--creds` control call is refused ("no endpoint-caller triple … cannot mint one") — by design,
  but the message doesn't say that `--server` from the root holding the signer is the working form.

## Test

`scripts/e2e-authed-spawn.ts` (`COTAL_BIN=<cotal-ai@0.192.0>/dist/cotal.js node scripts/e2e-authed-spawn.ts`, ~40s, no
model, no login) is the spawn gate for a sealed broker: every spawn path (`open`, `start`, the dm wake, the sleep host's
wake, both restarts), `paw attach` and `paw cotal attach` under a pty (the seat's screen, then Ctrl-]), plus hangwatch and `paw web` on a JWT+TLS `cotal up --no-manager` broker, `claude` on the manager's
PATH being scripts/fixtures/claude-seat-stub.mjs (cotal's real seat from the pinned plugin cache), and a control proving
the manager refuses an unissued spawner there. `E2E_COTAL_MESH_CLONE=<clone at the pin>` skips the ssh fetch.

`scripts/check-remote.ts` (`pnpm check:remote`, hermetic unit checks) and `scripts/e2e-remote.ts`
(`COTAL_BIN=<cotal-ai@0.100.0>/dist/cotal.js node scripts/e2e-remote.ts`). The e2e asserts only
USER-VISIBLE behavior (~16 checks, rewritten 2026-11-18 from ~83 that pinned internals — echo rendering,
status JSON fields, process signatures — and broke on harmless changes): a private `cotal up --no-manager`
JWT + TLS broker with a self-signed cert + `auth signer`; `paw mesh add` joins (refuses a 0644 signer),
no CA → fails loud naming TLS trust and starts nothing; a DM to a folder spawns a real haiku agent and its
reply reaches `paw inbox`; a `paw msg general` post reaches the agent (it answers the code word by DM);
`paw attach` under node-pty streams claude's TUI and Ctrl-] exits 0; after `paw restart` DMs and channel
posts still work; a SECOND machine (own PAW_HOME + root + signer copy + its own manager, driven through
paw's library with NO mailbox — on one host a second home's ensure() trips the one-"you"-mailbox-per-space
guard) runs its agent, machine 1 DMs it, the two agents DM each other, `paw sleep` across machines is
refused both ways; `paw sleep --now` then a raw DM by name wakes the agent and is delivered; teardown
(`cotal down --yes`, which newer cotal requires off a tty) leaves no process naming either space.
`E2E_ALLOW_COTAL_VERSION=1` runs the BROKER on another cotal on purpose (paw's clients stay pinned) — the
broker-upgrade question. `E2E_HUMAN=<name>` joins with `--as <name>`. PAW_SPACE is a decoy local space and
PAW_SERVER a dead port, so any path that ignores `--space` fails instead of touching the live mesh. The
cotal-ai package must be installed OUTSIDE the repo; run with `COTAL_SKIP_CONNECTOR_SEED=1` (the script
sets it) or cotal touches the operator's `~/.config/cotal` seed store.
