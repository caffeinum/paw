#!/bin/sh
# Installed as /usr/local/bin/nats-server by the Dockerfile (see the comment there).
#
# Every `-c <conf>` start gets --http_port (monitoring). cotal's own broker config (.cotal/auth/server.conf
# or .cotal/server-open.conf) runs from a derived copy (<name>.derived.conf next to it, 0600: it names the key):
# - `timeout: $NATS_TLS_TIMEOUT` put into its top-level tls block (nats-server's default is 2s). An `include`
#   cannot do this: a later `tls {}` replaces the whole block, dropping cert_file/key_file.
# - `server_name: "<n>"` when cotal passes `--name <n>`. nats-server refuses a SIGHUP reload whose config
#   file has no server_name while argv set one ("config reload not supported for ServerName"), so without
#   it the cert-renewal HUP in start.sh never loads a renewed cert. --name stays in argv too: cotal finds
#   its broker processes by their command line.
# The copy must pass `nats-server -t`; anything unexpected stops the start. Other configs (cotal's loopback
# maintenance brokers under .cotal/run, which it reloads with SIGHUP) run unchanged.
set -eu
bundled=@BUNDLED_NATS_SERVER@

fail() {
  echo "nats-server-wrapper: $*; not starting the broker" >&2
  exit 1
}

conf=""
configs=0
name=""
names=0
prev=""
for arg in "$@"; do
  if [ "$prev" = "-c" ]; then
    conf=$arg
    configs=$((configs + 1))
  elif [ "$prev" = "--name" ]; then
    name=$arg
    names=$((names + 1))
  elif [ "$arg" != "--name" ] && echo "$arg" | grep -Eq '^--?(n|name|server_name)(=.*)?$'; then
    name_form=$arg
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
[ -z "${name_form:-}" ] || fail "server name given as '$name_form'; only '--name <n>' is mirrored into the derived config"
[ "$prev" != "--name" ] || fail "--name is the last argument, with no name after it"
[ "$names" -le 1 ] || fail "$names --name options given, expected at most one"
if [ "$names" -eq 1 ]; then
  echo "$name" | grep -Eqx '[A-Za-z0-9._-]+' || fail "server name '$name' is not [A-Za-z0-9._-]+"
  ! grep -Eq '^[[:space:]]*server_name[[:space:]]*[:=]' "$conf" || fail "$conf already sets server_name; refusing to override it with --name $name"
fi

# Exactly one top-level `tls {` line opening a multi-line block, with no timeout of its own.
opens=$(grep -Ec '^tls[[:space:]]*:?[[:space:]]*\{[[:space:]]*$' "$conf" || true)
keys=$(grep -Ec '^tls([[:space:]]|:|\{|$)' "$conf" || true)
[ "$opens" -eq 1 ] && [ "$keys" -eq 1 ] ||
  fail "expected one top-level multi-line 'tls {' block in $conf, found $keys tls key(s) and $opens block opener(s)"

dir=$(dirname "$conf")
base=$(basename "$conf" .conf)
derived="$dir/$base.derived.conf"
tmp=$(mktemp "$dir/.derived.XXXXXX") || fail "cannot create a temp file in $dir"
trap 'rm -f "$tmp"' EXIT
chmod 0600 "$tmp"

awk -v t="$timeout" -v name="$name" '
  NR == 1 && name != "" { print "server_name: \"" name "\"" }
  /^tls[[:space:]]*:?[[:space:]]*\{[[:space:]]*$/ { print; print "  timeout: " t; inblock = 1; inserted++; next }
  inblock && /^[[:space:]]*timeout[[:space:]]*[:=]/ { clash = 1 }
  inblock && /\{[[:space:]]*$/ { clash = 1 }
  inblock && /^[[:space:]]*\}[[:space:]]*$/ { inblock = 0; closed++ }
  { print }
  END { exit !(inserted == 1 && closed == 1 && !clash) }
' "$conf" > "$tmp" || fail "could not insert 'timeout: $timeout' into the tls block of $conf (unclosed or nested block, or it already sets a timeout)"

[ "$(grep -cx "  timeout: $timeout" "$tmp")" -eq 1 ] || fail "the derived config does not carry exactly one 'timeout: $timeout'"
if [ -n "$name" ]; then
  [ "$(grep -c '^[[:space:]]*server_name' "$tmp")" -eq 1 ] && grep -qx "server_name: \"$name\"" "$tmp" ||
    fail "the derived config does not carry exactly one 'server_name: \"$name\"'"
fi
"$bundled" -t -c "$tmp" >&2 || fail "nats-server rejected the derived config (from $conf)"
[ ! -d "$derived" ] || fail "$derived is a directory, expected the derived config file"
mv -f "$tmp" "$derived"
trap - EXIT
# Before the derived copy carried the server name it was <name>.tls-timeout.conf; nothing reads that any more.
stale="$dir/$base.tls-timeout.conf"
if [ -e "$stale" ]; then
  rm -f "$stale" || fail "cannot remove the stale $stale"
  echo "nats-server-wrapper: removed the stale $stale" >&2
fi

n=$#
prev=""
for arg in "$@"; do
  if [ "$prev" = "-c" ]; then set -- "$@" "$derived"; else set -- "$@" "$arg"; fi
  prev=$arg
done
shift "$n"
echo "nats-server-wrapper: tls timeout ${timeout}s${name:+, server_name $name} via $derived" >&2
exec "$bundled" "$@" --http_port "${NATS_MONITOR_PORT:?}"
