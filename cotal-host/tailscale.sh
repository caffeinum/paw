#!/bin/sh
# Tailscale next to the broker (README "Tailscale"): a tailnet path to :4222 that skips Fly's proxy.
# start.sh runs this in the background. It never touches nats or `cotal up`, nothing waits on it, and
# every failure is a log line. No auth key: the node is logged in once by hand, and its identity lives
# on the volume (/data/tailscale), so it survives redeploys and restarts.
# userspace-networking: inbound tailnet TCP to this node is dialed on to 127.0.0.1:<port>, where
# nats-server (`--host 0.0.0.0`) accepts it on 4222.
set -u
log() { echo "tailscale: $*" >&2; }

TS_HOSTNAME=cotal-broker
STATE_DIR=/data/tailscale
SOCK=/var/run/tailscale/tailscaled.sock   # the tailscale CLI's default, so `tailscale ...` needs no --socket
LOG=/tmp/tailscaled.log
mkdir -p "$STATE_DIR" "${SOCK%/*}" && chmod 700 "$STATE_DIR"

# tailscaled is chatty; its own log stays in $LOG (the previous run's in $LOG.1), not in fly logs.
( backoff=5
  while :; do
    [ -f "$LOG" ] && mv -f "$LOG" "$LOG.1"
    started=$(date +%s)
    GOMEMLIMIT=96MiB nice -n 5 tailscaled --tun=userspace-networking \
      --state="$STATE_DIR/tailscaled.state" --statedir="$STATE_DIR" --socket="$SOCK" >"$LOG" 2>&1
    code=$?
    [ $(( $(date +%s) - started )) -lt 300 ] || backoff=5
    log "tailscaled exited ($code) - restarting in ${backoff}s (its log: $LOG.1)"
    sleep "$backoff"
    backoff=$(( backoff * 2 )); [ "$backoff" -le 300 ] || backoff=300
  done ) &

backend_state() {
  tailscale status --json 2>/dev/null | sed -n 's/^ *"BackendState": *"\([A-Za-z]*\)".*/\1/p' | head -n 1
}
state=""
tries=0
while :; do
  state=$(backend_state)
  case "$state" in ""|NoState) ;; *) break ;; esac
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || { log "tailscaled did not answer in 60s - no tailnet path this boot (its log: $LOG)"; wait; exit 0; }
  sleep 2
done

case "$state" in
  NeedsLogin)
    log "not logged in - the broker runs without the tailnet path. Log in once: fly ssh console, then" \
      "tailscale up --hostname=$TS_HOSTNAME and open the printed URL (README \"Tailscale\")" ;;
  NeedsMachineAuth)
    log "logged in, waiting for an admin to approve the machine in the Tailscale admin console" ;;
  *)
    if out=$(tailscale up --hostname="$TS_HOSTNAME" --timeout=60s 2>&1); then
      log "up as $TS_HOSTNAME ($(tailscale ip -4 2>/dev/null | head -n 1))"
    else
      log "tailscale up failed (state was $state): $out"
    fi ;;
esac
wait
