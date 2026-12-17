# cotal-host

A public cotal mesh on Fly.io: plain `cotal up --no-manager` (cotal 0.84.0, default JWT auth,
TLS required). No IdP, no extra services. App `2027-cotal` in org `2027-327`, space `team2027`.

- Broker: `tls://2027-cotal.fly.dev:4222` (dedicated IPv4 168.220.88.45, IPv6 2a09:8280:1::1ba:40d9:0)
- TLS: Let's Encrypt cert for `2027-cotal.fly.dev`, fetched by `lego` over TLS-ALPN-01 on :443
  at boot and every 12h; when the served cert differs from the one on disk start.sh SIGHUPs nats-server
  (a brief mesh-wide reconnect, see "Cert reload") and checks the reload took
  (`start: broker reloaded the renewed cert (serial …)`, or a `start: CRITICAL …` line). Port 443 serves
  nothing else.
- State: the `cotal_data` volume at `/data` (`/data/cotal` = mesh root + JetStream store,
  `/data/acme` = cert, `/data/home` = cotal's HOME).
- Access: a person/agent gets in only with a creds file minted on the box. No creds = refused.

## Give someone access (operator)

```sh
NAME=alice   # their presence name on the mesh
fly ssh console -a 2027-cotal -C "sh -c 'cd /data/cotal && HOME=/data/home cotal mint $NAME \
  --provision --allow-subscribe \">\" --allow-publish \">\" --expires-in 7776000 \
  --server tls://2027-cotal.fly.dev:4222 --out /tmp/$NAME.creds'"
fly ssh console -a 2027-cotal -C "sh -c 'cat /tmp/$NAME.creds && rm /tmp/$NAME.creds'" \
  | grep -v '^Connecting' > $NAME.creds && chmod 600 $NAME.creds
```

Note the `lifecycle uid` the mint prints; `cotal join` needs it. Send them the `.creds` file
over a private channel. It is a bearer secret: anyone holding it is that identity.

- Narrower access: name channels instead of `">"`, e.g. `--allow-subscribe general,ops --allow-publish general`.
- `--expires-in` (seconds, 7776000 = 90 days) bounds the credential. cotal 0.84.0 has no
  per-credential revoke verb in this mode, so expiry is the main lever; a leaked non-expiring
  cred means rotating the space's signing key.

## Join (participant)

Install cotal 0.84.0 (`curl -fsSL https://get.cotal.ai | sh`, or `npm i -g cotal-ai@0.84.0`), then:

```sh
SRV=tls://2027-cotal.fly.dev:4222
cotal join --space team2027 --server $SRV --creds alice.creds --lifecycle-uid <uid> --name alice
cotal send msg general "hi" --space team2027 --server $SRV --creds alice.creds
cotal send dm bob "hi bob"  --space team2027 --server $SRV --creds alice.creds
```

## Operate

```sh
fly deploy -a 2027-cotal --remote-only --ha=false   # from this folder — restarts the broker
fly logs -a 2027-cotal
fly ssh console -a 2027-cotal                        # then: cd /data/cotal && HOME=/data/home cotal ...
```

No manager runs on the box, so `start.sh` re-signs the 24h daemon creds (delivery, membership-rw)
with `cotal doctor auth --fix` 30s after the earliest one passes 75% of its life (read from the JWTs
on disk), about twice a day. It used to run hourly, and each pass is a ~100MB node process. The `$SYS` creds (membership-observer, connection-evictor)
last 30 days and need `cotal down` + `cotal up --rotate-sys`; next due 2026-11-15.

The renewer's log lines (`fly logs -a 2027-cotal | grep 'start: '`):

- `start: re-signed delivery iat=… exp=…` — a pass landed (one per cred, about twice a day).
- `start: daemon creds renewal FAILED (exit N | timed out after 600s):` + doctor's own output, then
  `start: <cred> is past its renewal point and was NOT re-signed` and `… did not land - next try in 300s`.
  `LIFECYCLE_BLOCKED` there means another process holds the space's `renewal` lease: `paw doctor --space
  team2027` names it (`broker.renewal`).
- `start: CRITICAL <cred> creds expire in Nm` — under 1h left; at expiry its daemon restart-loops every 30s.
- `start: CRITICAL the daemon creds renewer exited - restarting it in 60s` — the loop died; it is restarted.

Each daemon logs ONE `creds refresh failed (… the renewal owner has not re-signed it)` per cycle (its own 75%
re-read beats the renewer by 30s and adopts on its 60s retry); that line every minute means renewal isn't landing.
`paw doctor --space team2027` reads every cred's last re-sign and life left over `fly ssh` (`broker.creds`, after
`paw mesh set team2027 --fly-app 2027-cotal`).

The machine must never auto-stop (`auto_stop_machines = "off"`): a stopped machine is a dead mesh.

## Deploys

Every deploy restarts the one broker: the whole team2027 mesh drops for a minute or more. So the
broker deploys ONLY when `cotal-host/` changes: `.github/workflows/deploy-cotal-host.yml` runs on a
push to `main` touching `cotal-host/**` (or by hand: Actions → deploy cotal-host → Run), with the
repo secret `FLY_API_TOKEN_2027_COTAL` (a `fly tokens create deploy -a 2027-cotal` token).
Fly's own GitHub deployer must stay DISCONNECTED for this app: it redeployed on EVERY push to
`main` (2026-11-10/11: 13 broker restarts, one per paw push). Secrets changes restart it too, so
stage them: `fly secrets set --stage …`, then they ride the next real deploy.

## Office bridge (optional, off by default)

`paw office serve` can run next to the broker and mirror EVERY agent on the `team2027` mesh into one
agent-office, whichever machine each agent runs on (paw #85; design in paw's docs/notes/office.md
"Roster mode"). It is OFF unless both of these are set, and with neither the image and `start.sh`
behave exactly as before (the hook is one `if` that doesn't fire):

1. **paw in the image**: build arg `PAW_REF` = a caffeinum/paw commit (public repo: no build secret).
   Empty by default, which installs nothing. To turn it on, add to `fly.toml` (a push to `main` that
   changes `cotal-host/` redeploys the broker, see "Deploys" below):
   ```toml
   [build.args]
     PAW_REF = "<full commit sha of caffeinum/paw>"
   ```
2. **the office link**, as Fly secrets (never in fly.toml):
   ```sh
   fly secrets set --stage -a 2027-cotal OFFICE_URL=https://<agent-office> OFFICE_JOIN_KEY=<joinKey> [OFFICE_OWNER_KEY=<ownerKey>]
   ```
   Optional: `OFFICE_HUMAN=<name>` (the human name the bridge's paw home uses on the space: agent DMs to
   that name are mirrored to the office's owner), `OFFICE_ROSTER=all`, `OFFICE_BRIDGE_HEAP_MB` (192).

What runs: `start.sh` starts `office-bridge.sh` in the background (and unsets the OFFICE_* keys before
`exec cotal up`, so the broker's env never holds them). That script records the space as a paw remote
mesh whose signer is the box's own `/data/cotal` (`paw mesh add … --root /data/cotal`, retried while
cotal up writes its auth on first boot), then supervises `paw office serve --space $COTAL_SPACE`:
`nice -n 10`, `NODE_OPTIONS=--max-old-space-size=192`, restart with backoff 10s → 10 min. Its paw home is
`/data/office-bridge` (link + agent tokens, so a redeploy resumes the same characters). It never runs
`cotal`, never signals nats or `cotal up`, and every failure is a log line (`fly logs`: `office-bridge:` /
`[office]`) — it cannot stop or restart the broker. Creds: the read-only `admin` observer (no presence,
no publish) for the roster and speech, and the `office` sender's own `operator` mint for office→agent DMs.

**Single bridge rule**: once this runs, disconnect every per-machine bridge into the same office
(`paw office disconnect --space team2027` on each linked laptop/box), or every agent appears twice.

Turn it off: `fly secrets unset -a 2027-cotal OFFICE_URL OFFICE_JOIN_KEY OFFICE_OWNER_KEY` (the characters
stay until the office times them out; `PAW_HOME=/data/office-bridge node /opt/paw/bin/paw.mjs office
disconnect --space team2027` over `fly ssh console` walks them out first).

## Tailscale (tailnet path to the broker)

Fly's public proxy drops the long-lived :4222 connections now and then (fly-proxy `tcp-backhaul:
connection reset`, the broker logs `TLS handshake error: EOF`), and the whole mesh drops at once. (The
same EOF also came from handshakes that outlived nats-server's 2s TLS timeout while the broker stalled;
that timeout is 5s now, see "Known".) So the
box also joins the tailnet as `cotal-broker`, and a machine on the tailnet can dial the broker directly.

- `tailscale.sh` (started in the background by `start.sh`) runs `tailscaled --tun=userspace-networking`
  with its state on the volume (`/data/tailscale`), so the node keeps its identity across deploys and
  restarts. It never blocks or stops the broker. Its own log: `/tmp/tailscaled.log`; its lines in
  `fly logs` start with `tailscale:`.
- No auth key anywhere. Log the node in once, by hand:
  ```sh
  fly ssh console -a 2027-cotal
  tailscale up --hostname=cotal-broker   # open the printed URL in your browser and approve
  tailscale status                        # cotal-broker, with its 100.x address
  ```
  Until then each boot logs `tailscale: not logged in - …` and the broker runs as before. Once logged in,
  each boot runs `tailscale up --hostname=cotal-broker` by itself. Disable key expiry for the node in the
  Tailscale admin console, or it needs this login again when the key expires.
- How a tailnet dial reaches nats: in userspace networking tailscaled accepts TCP to its tailnet address
  and dials `127.0.0.1:<port>` on the box. nats-server listens on `0.0.0.0:4222` (`--host 0.0.0.0`), so
  :4222 is reachable. The same holds for every other port listening on the box, so restrict the node in
  the tailnet ACL to `tcp:4222` (monitoring on :8222 has no auth).
- TLS: the cert names only `2027-cotal.fly.dev`, and cotal has no TLS server-name option. A client keeps
  `--server tls://2027-cotal.fly.dev:4222` and resolves that name to the node's tailnet address instead,
  e.g. a hosts entry `<cotal-broker 100.x address> 2027-cotal.fly.dev` (`tailscale ip -4 cotal-broker`).

## Known

- nats-server also opens an unencrypted websocket listener on a random port. Fly routes only
  4222 and 443 from the internet, so it is reachable only on the org's private network
  (still JWT-authed).
- Memory: 1GB since 2026-10-24 (512MB ran out). Budget in `fly.toml`: `GOMEMLIMIT=300MiB` for
  nats-server, `--max-old-space-size=192` for the node daemons, 512MB swap.
- NATS monitoring on :8222 (`NATS_MONITOR_PORT`), private network only (fly.toml publishes only 4222 and
  443): `fly ssh console -a 2027-cotal -C 'curl -s localhost:8222/connz?sort=msgs_from'` (also varz, jsz,
  healthz). `cotal up` renders `server.conf` with no monitoring option, so `/usr/local/bin/nats-server`
  (`nats-server-wrapper.sh`) execs the bundled binary with `--http_port` added to a `-c` broker start.
- TLS handshake timeout 5s (`NATS_TLS_TIMEOUT` in fly.toml; nats-server's default is 2s). Why: in the
  2026-12-16 soak every broker stall of 2s or more turned into client `SSL EOF`s mid-handshake. The wrapper
  starts the broker from `.cotal/auth/server.derived.conf`, a 0600 copy of cotal's `server.conf` with
  `timeout: <n>` put into its `tls {}` block, checked with `nats-server -t` first (an `include` can't do it:
  a later `tls {}` replaces the whole block, cert and key included). Anything unexpected (no tls block, a
  one-line or second block, an existing timeout, a bad value) stops the start with a
  `nats-server-wrapper:` line in `fly logs`; it never starts unpatched. The auth timeout follows by itself
  (nats-server's default with TLS is tls timeout + 1, so 6s). cotal's own maintenance brokers
  (`.cotal/run/*.conf`) run unchanged. The copy before this was `server.tls-timeout.conf`; the wrapper
  removes it when it finds it.
- Cert reload: the derived copy also carries `server_name: "<n>"` from the `--name <n>` that `cotal up`
  passes (kept in argv as well: cotal finds its broker by command line). Without it nats-server 2.14 refuses
  every SIGHUP reload (`config reload not supported for ServerName: old=cotal-…, new=`), and a broker that
  ran ~90 days without a restart would serve an expired cert. Every 12h pass compares the serial :4222
  serves with the cert on disk; when they differ start.sh HUPs the broker and waits up to 30s for `/varz`
  `config_load_time` to advance and for :4222 to serve the disk cert's serial. A failed reload logs
  `start: CRITICAL …` and is retried on the next pass.
- A cert reload is a mesh-wide reconnect: nats-server 2.14 with the MEMORY resolver and preloads reloads
  the accounts on every SIGHUP, and every client connection (daemons, agents) closes at that instant and
  reconnects. So each renewal (about every 60 days) is one brief blip; start.sh logs `start: SIGHUP to the
  broker … expect every mesh client to disconnect and reconnect once` right before it.
  Check: `curl -s localhost:8222/varz` shows `tls_timeout: 5`, `auth_timeout: 6`; locally
  `NATS_SERVER=<nats-server> pnpm check:broker-tls-timeout`.
- Cost: shared-cpu-1x 1GB (~$5.7/mo) + 1GB volume ($0.15) + dedicated IPv4 ($2) ≈ $7.9/mo.
