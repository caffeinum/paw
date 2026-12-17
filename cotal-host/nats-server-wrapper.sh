#!/bin/sh
# Installed as /usr/local/bin/nats-server by the Dockerfile (see the comment there).
#
# Every `-c <conf>` start gets --http_port (monitoring). cotal's own broker config (.cotal/auth/server.conf
# or .cotal/server-open.conf) runs from a copy with `timeout: $NATS_TLS_TIMEOUT` put into its top-level tls
# block (nats-server's default is 2s). An `include` cannot do this: a later `tls {}` replaces the whole
# block, dropping cert_file/key_file. The copy sits next to the original (0600, it names the key) and must
# pass `nats-server -t`; anything unexpected stops the start. Other configs (cotal's loopback maintenance
# brokers under .cotal/run, which it reloads with SIGHUP) run unchanged.
set -eu
bundled=@BUNDLED_NATS_SERVER@

fail() {
  echo "nats-server-wrapper: $*; not starting the broker" >&2
  exit 1
}

conf=""
configs=0
prev=""
for arg in "$@"; do
  if [ "$prev" = "-c" ]; then
    conf=$arg
    configs=$((configs + 1))
  fi
  prev=$arg
done
[ "$prev" = "-c" ] && fail "-c is the last argument, with no config file after it"
[ "$configs" -eq 0 ] && exec "$bundled" "$@"
[ "$configs" -eq 1 ] || fail "$configs -c options given, expected one"
case $conf in
  */.cotal/auth/server.conf | */.cotal/server-open.conf) ;;
  *) exec "$bundled" "$@" --http_port "${NATS_MONITOR_PORT:?}" ;;
esac

timeout=${NATS_TLS_TIMEOUT:-5}
echo "$timeout" | grep -Eqx '[0-9]+(\.[0-9]+)?' || fail "NATS_TLS_TIMEOUT must be a number of seconds, got '$timeout'"
awk -v t="$timeout" 'BEGIN { exit !(t + 0 > 0) }' || fail "NATS_TLS_TIMEOUT must be above 0, got '$timeout'"
[ -r "$conf" ] || fail "cannot read the config $conf"

# Exactly one top-level `tls {` line opening a multi-line block, with no timeout of its own.
opens=$(grep -Ec '^tls[[:space:]]*:?[[:space:]]*\{[[:space:]]*$' "$conf" || true)
keys=$(grep -Ec '^tls([[:space:]]|:|\{|$)' "$conf" || true)
[ "$opens" -eq 1 ] && [ "$keys" -eq 1 ] ||
  fail "expected one top-level multi-line 'tls {' block in $conf, found $keys tls key(s) and $opens block opener(s)"

dir=$(dirname "$conf")
derived="$dir/$(basename "$conf" .conf).tls-timeout.conf"
tmp=$(mktemp "$dir/.tls-timeout.XXXXXX") || fail "cannot create a temp file in $dir"
trap 'rm -f "$tmp"' EXIT
chmod 0600 "$tmp"

awk -v t="$timeout" '
  /^tls[[:space:]]*:?[[:space:]]*\{[[:space:]]*$/ { print; print "  timeout: " t; inblock = 1; inserted++; next }
  inblock && /^[[:space:]]*timeout[[:space:]]*[:=]/ { clash = 1 }
  inblock && /\{[[:space:]]*$/ { clash = 1 }
  inblock && /^[[:space:]]*\}[[:space:]]*$/ { inblock = 0; closed++ }
  { print }
  END { exit !(inserted == 1 && closed == 1 && !clash) }
' "$conf" > "$tmp" || fail "could not insert 'timeout: $timeout' into the tls block of $conf (unclosed or nested block, or it already sets a timeout)"

[ "$(grep -cx "  timeout: $timeout" "$tmp")" -eq 1 ] || fail "the derived config does not carry exactly one 'timeout: $timeout'"
"$bundled" -t -c "$tmp" >&2 || fail "nats-server rejected the derived config (from $conf)"
[ ! -d "$derived" ] || fail "$derived is a directory, expected the derived config file"
mv -f "$tmp" "$derived"
trap - EXIT

n=$#
prev=""
for arg in "$@"; do
  if [ "$prev" = "-c" ]; then set -- "$@" "$derived"; else set -- "$@" "$arg"; fi
  prev=$arg
done
shift "$n"
echo "nats-server-wrapper: tls timeout ${timeout}s via $derived" >&2
exec "$bundled" "$@" --http_port "${NATS_MONITOR_PORT:?}"
