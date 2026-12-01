#!/bin/sh
# paw — the global launcher (~/.local/bin/paw). Generated from scripts/paw-launcher.sh by
# scripts/install-launcher.sh, which bakes in the checkout below; edit the template, not this copy.
#
# The CLI runs from the CHECKOUT while its dependency tree is the one pnpm-lock.yaml names, so CLI
# edits stay live. When node_modules is missing or no longer matches the lockfile it runs from the
# release the daemons run from (the CURRENT one, or PAW_RELEASE=<id>) with one note naming the fix;
# with no usable release it fails loud. bun always gets --no-install: with no node_modules it would
# otherwise fetch whatever version its global cache holds (2026-12-01: nkeys 2.1.0 for the lock's
# 2.0.3, and every command died). Never tsx (cli.md#binpawmjs).
#
# The launchd jobs (`paw launchd install`: the keeper tick, the fleet boot, `paw web`) and the cotal plugin run
# a copy of this same file, so they get the same judgement. A job's shim sets PAW_LAUNCHER_NODE (absolute): node
# over bin/paw.mjs, never bun — those jobs stay on node. cmp/readlink are called by absolute path: a caller with
# an empty PATH must get the real verdict, not a false "doesn't match".
PAW_REPO="${PAW_REPO:-@PAW_REPO@}"
case "$PAW_REPO" in
  @*@) echo "paw: this launcher was never installed — run \`sh scripts/install-launcher.sh\` in the paw checkout" >&2; exit 1 ;;
  /*) ;;
  *) echo "paw: PAW_REPO must be an absolute path, got \"$PAW_REPO\"" >&2; exit 1 ;;
esac
[ -f "$PAW_REPO/bin/paw.ts" ] || { echo "paw: $PAW_REPO is not a paw checkout (no bin/paw.ts) — set PAW_REPO, or re-run scripts/install-launcher.sh from the checkout's new home" >&2; exit 1; }

# A tree is healthy when pnpm finished installing it (.modules.yaml) and the lockfile it installed
# (.pnpm/lock.yaml, which pnpm writes byte-identical to pnpm-lock.yaml) is the one the tree asks for.
# Sets PROBLEM (empty = healthy) without a subshell: this runs before every command.
tree_problem() {
  PROBLEM=
  if [ ! -f "$1/node_modules/.modules.yaml" ] || [ ! -f "$1/node_modules/.pnpm/lock.yaml" ]; then
    PROBLEM="node_modules is missing"
  elif ! /usr/bin/cmp -s "$1/pnpm-lock.yaml" "$1/node_modules/.pnpm/lock.yaml"; then
    PROBLEM="node_modules doesn't match pnpm-lock.yaml"
  fi
}

ROOT="$PAW_REPO"
tree_problem "$PAW_REPO"
if [ -n "$PROBLEM" ]; then
  WHY=$PROBLEM
  FIX="cd $PAW_REPO && pnpm install --frozen-lockfile"
  RELEASES="${PAW_HOME:-$HOME/.paw}/releases"
  case "${PAW_RELEASE:-}" in
    dev) echo "paw: PAW_RELEASE=dev runs the checkout, but $PAW_REPO's $PROBLEM — fix: $FIX" >&2; exit 1 ;;
    "") ID=$(/usr/bin/readlink "$RELEASES/current" 2>/dev/null) || { echo "paw: $PAW_REPO's $PROBLEM and no release is pinned in $RELEASES to run instead — fix: $FIX" >&2; exit 1; }
        ID=${ID%/}; ID=${ID##*/} ;;
    *) ID=$PAW_RELEASE ;;
  esac
  ROOT="$RELEASES/$ID"
  [ -f "$ROOT/bin/paw.ts" ] || { echo "paw: $PAW_REPO's $PROBLEM and release $ID isn't on disk at $ROOT — fix: $FIX" >&2; exit 1; }
  tree_problem "$ROOT"
  [ -z "$PROBLEM" ] || { echo "paw: $PAW_REPO's $WHY, and release $ID's $PROBLEM too — fix: $FIX" >&2; exit 1; }
  if [ -t 2 ]; then DIM=$(printf '\033[2m'); OFF=$(printf '\033[0m'); else DIM=; OFF=; fi
  echo "${DIM}paw: running release $ID — the checkout's $WHY · fix: $FIX${OFF}" >&2
fi

if [ -n "${PAW_LAUNCHER_NODE:-}" ]; then
  JOB_NODE=$PAW_LAUNCHER_NODE
  unset PAW_LAUNCHER_NODE # the job's choice, not its children's: an agent's own `paw` keeps bun
  case "$JOB_NODE" in
    /*) [ -x "$JOB_NODE" ] || { echo "paw: PAW_LAUNCHER_NODE=$JOB_NODE is not an executable (a launchd job's shim or the cotal plugin set it — re-run \`paw launchd install\` / \`pnpm plugin:install\`)" >&2; exit 1; } ;;
    *) echo "paw: PAW_LAUNCHER_NODE must be an absolute path, got \"$JOB_NODE\"" >&2; exit 1 ;;
  esac
  exec "$JOB_NODE" "$ROOT/bin/paw.mjs" "$@"
fi
if [ -x "$HOME/.bun/bin/bun" ]; then exec "$HOME/.bun/bin/bun" --no-install "$ROOT/bin/paw.ts" "$@"; fi
if command -v bun >/dev/null 2>&1; then exec bun --no-install "$ROOT/bin/paw.ts" "$@"; fi
NODE=$(command -v node 2>/dev/null)
if [ -z "$NODE" ]; then for n in "$HOME"/.nvm/versions/node/*/bin/node; do [ -x "$n" ] && NODE=$n; done; fi
[ -n "$NODE" ] || { echo "paw: neither bun nor node found (PATH=$PATH) — install bun, or node >= 22.18 via nvm" >&2; exit 1; }
exec "$NODE" "$ROOT/bin/paw.mjs" "$@"
