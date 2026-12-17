#!/bin/sh
# Get/renew a Let's Encrypt cert for the broker hostname (TLS-ALPN-01 on :443), then run the mesh.
set -eu
: "${PUBLIC_HOST:?}" "${COTAL_SPACE:?}"
ACME=/data/acme
CERT="$ACME/certificates/$PUBLIC_HOST.crt"
KEY="$ACME/certificates/$PUBLIC_HOST.key"
mkdir -p "$HOME" /data/cotal "$ACME"

lego run --path "$ACME" --accept-tos --tls --domains "$PUBLIC_HOST"

# cotal's local daemons dial the broker by the cert's name; keep that dial on the box.
grep -q " $PUBLIC_HOST\$" /etc/hosts || echo "127.0.0.1 $PUBLIC_HOST" >> /etc/hosts
# Tailscale (README "Tailscale"): a tailnet path to :4222 past Fly's proxy. Background only; it never
# blocks or stops the broker, and logs one line saying how to log in when it isn't yet.
/usr/local/bin/tailscale.sh &
# Process records from the previous boot point at pids of a dead container.
rm -f /data/cotal/.cotal/*.pid /data/cotal/.cotal/*.pid.identity
# cotal >= 0.100: the root's maintenance lock names the previous container's pid, which a fresh boot
# can recycle (then `up` refuses LIFECYCLE_BLOCKED). Nothing else in this container holds it yet.
rm -f /data/cotal/.cotal/maintenance/lock.json /data/cotal/.cotal/maintenance/lock-reaper.json

# Renew twice a day. Every pass then compares the serial the broker serves on :4222 with the cert on disk,
# and when they differ SIGHUPs nats-server so it re-reads cert_file/key_file, then proves it took: /varz
# config_load_time must advance and :4222 must serve the disk cert's serial. Comparing serials (not "did
# lego change the file") retries a failed reload on the next pass. A reload that doesn't take (it used to
# be refused for good: "config reload not supported for ServerName", see nats-server-wrapper.sh) leaves
# the old cert served until it expires, so every failure is logged as CRITICAL.
# >>> cert reload (scripts/check-broker-tls-timeout.ts runs this block)
NATS_PID_FILE=/data/cotal/.cotal/nats.pid
BROKER_PORT=4222
RELOAD_WAIT_S=30
config_load_time() {
  curl -fsS "http://127.0.0.1:${NATS_MONITOR_PORT:?}/varz" |
    node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const t = JSON.parse(s).config_load_time; if (!t) process.exit(1); console.log(t); });'
}
cert_serial() {   # the serial of the cert file
  node -e 'console.log(new (require("node:crypto").X509Certificate)(require("node:fs").readFileSync(process.argv[1])).serialNumber)' "$CERT"
}
served_serial() {   # the serial the broker serves (INFO first, then the TLS upgrade, then a clean TLS close)
  node -e '
    const net = require("node:net"), tls = require("node:tls");
    const fail = (m) => { console.error(m); process.exit(1); };
    setTimeout(() => fail("timed out"), 10000);
    const sock = net.connect(Number(process.argv[2]), "127.0.0.1").once("error", (e) => fail(e.message));
    sock.once("data", (d) => {
      if (!d.toString().startsWith("INFO ")) fail("no INFO from the broker");
      let serial;
      const t = tls.connect({ socket: sock, servername: process.argv[1], rejectUnauthorized: false });
      t.once("secureConnect", () => { serial = t.getPeerX509Certificate().serialNumber; t.end(); });
      t.once("error", (e) => fail(e.message));
      t.once("close", () => serial ? (console.log(serial), process.exit(0)) : fail("closed before the TLS handshake finished"));
    });' "$PUBLIC_HOST" "$BROKER_PORT"
}
reload_broker_cert() {   # <the disk cert's serial>
  want=$1
  pid=$(cat "$NATS_PID_FILE") || { echo "start: CRITICAL no broker pid in $NATS_PID_FILE - the renewed cert is NOT loaded, retrying next pass" >&2; return 1; }
  before=$(config_load_time) || { echo "start: CRITICAL can't read config_load_time from /varz - the renewed cert is NOT loaded, retrying next pass" >&2; return 1; }
  echo "start: SIGHUP to the broker (pid $pid) to load cert serial $want - expect every mesh client to disconnect and reconnect once" >&2
  kill -HUP "$pid" || { echo "start: CRITICAL kill -HUP $pid failed - the renewed cert is NOT loaded, retrying next pass" >&2; return 1; }
  waited=0
  while [ "$waited" -lt "$RELOAD_WAIT_S" ]; do
    sleep 1; waited=$((waited + 1))
    now=$(config_load_time) || continue
    [ "$now" != "$before" ] || continue
    served=$(served_serial) || { echo "start: CRITICAL the broker reloaded but its served cert can't be read" >&2; return 1; }
    if [ "$served" = "$want" ]; then
      echo "start: broker reloaded the renewed cert (serial $want, config_load_time $now)" >&2; return 0
    fi
    echo "start: CRITICAL the broker reloaded but serves serial $served, not the renewed $want - retrying next pass" >&2; return 1
  done
  echo "start: CRITICAL the broker did NOT reload after SIGHUP (config_load_time still $before after ${RELOAD_WAIT_S}s; nats-server's 'Failed to reload' line says why) - it serves the old cert, retrying next pass" >&2
  return 1
}
cert_pass() {   # renew, then make the broker serve the cert on disk
  lego run --path "$ACME" --accept-tos --tls --domains "$PUBLIC_HOST" || echo "start: cert renewal failed" >&2
  want=$(cert_serial) || { echo "start: CRITICAL can't read the cert $CERT" >&2; return 1; }
  served=$(served_serial) || { echo "start: CRITICAL can't read the cert the broker serves on :$BROKER_PORT" >&2; return 1; }
  [ "$served" != "$want" ] || return 0
  echo "start: the broker serves serial $served, $CERT is $want - reloading" >&2
  reload_broker_cert "$want"
}
# <<< cert reload
( while sleep 43200; do
    cert_pass || :
  done ) &

# No manager runs here, so nothing else renews the daemon creds (delivery, membership-rw: 24h TTL).
# doctor --fix re-signs a cred only once it is past 75% of its life, and the daemons re-read the file at
# that same 75% point (then every 60s until it changes). A fixed cadence must stay well under 25% of the
# TTL (6h) or a renewal can land at expiry, and each pass is a ~100MB node process. So wake just past
# the earliest renewal point, read from the JWTs on disk: about two passes a day, each a minute after due.
# Each daemon therefore logs ONE "creds refresh failed (... the renewal owner has not re-signed it)" per
# cycle, adopted on its 60s retry; that line repeating every minute means the renewal is not landing.
CREDS_DIR=/data/cotal/.cotal/space.$(printf %s "$COTAL_SPACE" | od -An -tx1 | tr -d ' \n')
RENEW_PASS_S=600   # a pass that hangs (a flooded broker) must not stall the renewer until the creds expire
RENEW_OUT=/tmp/daemon-creds-renewal.out
cred_times() {   # "<iat> <exp>" of a creds file's JWT
  jwt=$(sed -n '/BEGIN NATS USER JWT/{n;p;q;}' "$1")
  p=$(printf %s "$jwt" | cut -d. -f2 | tr '_-' '/+')
  while [ $(( ${#p} % 4 )) -ne 0 ]; do p="$p="; done
  claims=$(printf %s "$p" | base64 -d 2>/dev/null)
  iat=$(printf %s "$claims" | sed -n 's/.*"iat":\([0-9]*\).*/\1/p')
  exp=$(printf %s "$claims" | sed -n 's/.*"exp":\([0-9]*\).*/\1/p')
  [ -n "$iat" ] && [ -n "$exp" ] || { echo "start: can't read iat/exp from $1" >&2; return 1; }
  echo "$iat $exp"
}
renew_at() {
  t=$(cred_times "$1") || return 1
  iat=${t% *}; exp=${t#* }
  echo $(( iat + (exp - iat) * 3 / 4 ))
}
next_renewal() {
  a=$(renew_at "$CREDS_DIR/delivery.creds") && b=$(renew_at "$CREDS_DIR/membership-rw.creds") || return 1
  [ "$a" -lt "$b" ] && echo "$a" || echo "$b"
}
# After a pass, one line per daemon cred: re-signed, or past its renewal point and NOT re-signed (returns 1).
check_cred() {   # <kind> <iat before the pass>
  t=$(cred_times "$CREDS_DIR/$1.creds") || return 1
  iat=${t% *}; exp=${t#* }; now=$(date +%s); rc=0
  if [ "$iat" != "$2" ]; then
    echo "start: re-signed $1 iat=$iat exp=$exp" >&2
  elif [ "$now" -ge $(( iat + (exp - iat) * 3 / 4 )) ]; then
    echo "start: $1 is past its renewal point and was NOT re-signed (iat=$iat exp=$exp)" >&2; rc=1
  fi
  [ $(( exp - now )) -ge 3600 ] || echo "start: CRITICAL $1 creds expire in $(( (exp - now) / 60 ))m - its daemon restart-loops at expiry" >&2
  return $rc
}
renew_pass() {
  before_d=$(cred_times "$CREDS_DIR/delivery.creds") || before_d=unreadable
  before_m=$(cred_times "$CREDS_DIR/membership-rw.creds") || before_m=unreadable
  if timeout -k 30 "$RENEW_PASS_S" sh -c 'cd /data/cotal && exec cotal doctor auth --space "$COTAL_SPACE" --fix' >"$RENEW_OUT" 2>&1; then
    rc=0
  else
    rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    [ "$rc" -eq 124 ] && why="timed out after ${RENEW_PASS_S}s" || why="exit $rc"
    echo "start: daemon creds renewal FAILED ($why):" >&2
    sed 's/^/start:   /' "$RENEW_OUT" >&2
  fi
  landed=0
  check_cred delivery "${before_d% *}" || landed=1
  check_cred membership-rw "${before_m% *}" || landed=1
  [ "$landed" -eq 0 ] || echo "start: daemon creds renewal did not land - next try in 300s" >&2
}
renewer() {
  sleep 120   # at boot the creds are read before cotal up has rewritten delivery.creds
  while :; do
    if due=$(next_renewal); then
      wait_s=$(( due - $(date +%s) + 30 ))
      [ "$wait_s" -ge 300 ] || wait_s=300   # a pass that did not renew must not respawn node every minute
    else
      echo "start: can't place the next daemon creds renewal - renewing hourly until it can" >&2
      wait_s=3600
    fi
    sleep "$wait_s"
    renew_pass
  done
}
# Nothing else renews these creds, so a renewer that dies is restarted here, loudly, never left dead.
( while :; do
    ( renewer ) || :
    echo "start: CRITICAL the daemon creds renewer exited - restarting it in 60s" >&2
    sleep 60
  done ) &

# The $SYS creds (membership-observer, connection-evictor) live 30 days and only a STOPPED broker can
# re-mint them (`cotal up --rotate-sys`; agents, creds and data survive). So: rotate at boot when they
# are close, and restart the machine daily-checked when they get close while running.
ROTATE_DAYS=10
ROTATE_FLAG=/data/cotal/.rotate-sys-now   # touch it + restart the machine to force a rotation
sys_days_left() {
  # cotal >= 0.100 prints a table; read the structured form (expiresAt = unix seconds).
  exp=$(cd /data/cotal && cotal doctor auth --space "$COTAL_SPACE" --json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const sys = JSON.parse(s).result.items.filter((i) => i.kind === "membership-observer" || i.kind === "connection-evictor");
      if (sys.length !== 2) process.exit(1);
      console.log(Math.min(...sys.map((i) => i.expiresAt)));
    });')
  [ -n "$exp" ] || { echo "start: can't read the \$SYS creds expiry from cotal doctor auth --json" >&2; return 1; }
  echo $(( (exp - $(date +%s)) / 86400 ))
}
ROTATE=""
if [ -e "$ROTATE_FLAG" ]; then
  ROTATE="--rotate-sys"; rm -f "$ROTATE_FLAG"; echo "start: rotating \$SYS creds (forced by $ROTATE_FLAG)" >&2
elif left=$(sys_days_left) && [ "$left" -lt "$ROTATE_DAYS" ]; then
  ROTATE="--rotate-sys"; echo "start: rotating \$SYS creds ($left days left)" >&2
fi
MAIN=$$   # exec below keeps this pid: it becomes cotal up
( while sleep 86400; do
    if left=$(sys_days_left) && [ "$left" -lt "$ROTATE_DAYS" ]; then
      echo "start: \$SYS creds expire in $left days - restarting to rotate them" >&2
      kill -TERM "$MAIN"; exit 0
    fi
  done ) &

# Optional agent-office bridge (README "Office bridge"): only when OFFICE_URL / OFFICE_JOIN_KEY are set,
# as its own supervised background process. Unset (the default) = nothing here runs.
if [ -n "${OFFICE_URL:-}" ] || [ -n "${OFFICE_JOIN_KEY:-}" ]; then
  /usr/local/bin/office-bridge.sh &
  unset OFFICE_URL OFFICE_JOIN_KEY OFFICE_OWNER_KEY OFFICE_VIEW_KEY   # the broker's own env never holds the office keys
fi

# Since 0.111 the issued-authority stores need bounded retention, and stores made earlier are refused.
# The first boot on 0.111+ backs them up and recreates them, once (every paw manager of the space must be
# stopped with its seats first; every earlier generation refuses afterwards). The marker is written
# before exec so a crash-restart never repeats it; touch RECREATE_FLAG + restart to force another one.
RECREATE=""
RECREATE_DONE=/data/cotal/.issued-stores-recreated
RECREATE_FLAG=/data/cotal/.recreate-issued-now
if [ ! -e "$RECREATE_DONE" ] || [ -e "$RECREATE_FLAG" ]; then
  RECREATE="--recreate-issued-stores /data/cotal/issued-backup-$(date +%Y%m%d%H%M%S)"
  rm -f "$RECREATE_FLAG"; date -u > "$RECREATE_DONE"
  echo "start: recreating the issued-authority stores ($RECREATE)" >&2
fi

echo "start: nats monitoring on :${NATS_MONITOR_PORT:?} (private network only; fly ssh console -C 'curl -s localhost:${NATS_MONITOR_PORT}/varz')" >&2

cd /data/cotal
# --foreground: since cotal 0.100 `up` detaches by default and exits 0, which ends the container.
exec cotal up $ROTATE $RECREATE --foreground --no-manager --space "$COTAL_SPACE" \
  --server "tls://$PUBLIC_HOST:4222" --host 0.0.0.0 \
  --store-dir /data/cotal/.cotal/nats \
  --tls-cert "$CERT" --tls-key "$KEY"
