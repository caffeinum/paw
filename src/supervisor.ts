/**
 * paw's ONE way to keep a per-space helper process alive: a POSIX shell loop (~1MB, no runtime of its own to crash)
 * that restarts the command whenever it exits. Backoff doubles to 30s while it keeps dying young and resets after a
 * run of a minute, so a command that cannot start costs one attempt per 30s rather than a spin; every exit is one
 * loud log line. `$@` is the command line, so the shell's own argv carries it and one pgrep signature finds (and
 * `paw down` kills) both the loop and its child. If the loop itself dies, the owner's ensure path (every paw command,
 * the 60s keeper tick) starts it again.
 *
 * Users: the cotal hub (src/lifecycle.ts ensureHub) and the broker tunnel (src/broker-tunnel.ts).
 * Chosen over launchd KeepAlive: per space (an isolated test space gets its own and leaves no login item behind),
 * portable, and restarting in seconds rather than at launchd's 10s throttle.
 */
export function supervisorScript(tag: string, what: string, filter?: string): string {
  // `filter`: a command every line of the child's stdout+stderr passes through before the log (a redactor); pipefail
  // (where the shell has it) keeps the child's own exit code for the exit line.
  const run = filter ? `"$@" 2>&1 | ${filter}` : `"$@"`;
  return `${filter ? "(set -o pipefail) 2>/dev/null && set -o pipefail\n" : ""}d=1
while :; do
  t=$(date +%s)
  ${run}
  rc=$?
  echo "[${tag}] $(date -u +%FT%TZ) ${what} exited $rc — restarting in \${d}s"
  [ $(( $(date +%s) - t )) -ge 60 ] && d=1
  sleep "$d"
  d=$(( d * 2 )); [ "$d" -gt 30 ] && d=30
done`;
}
