#!/bin/sh
# Install the global `paw` launcher: scripts/paw-launcher.sh with THIS checkout baked in as PAW_REPO
# (so it is right on every machine — ~/Github/paw on the mac, ~/Code/caffeinum/paw on the mini —
# without a guessed list). Needs nothing but sh: it must work exactly when paw's own dependency tree
# doesn't. The replaced launcher is kept beside it as <dest>.bak.
#
#   sh scripts/install-launcher.sh [<dest>]     default: ~/.local/bin/paw
set -eu
HERE=$(cd "$(dirname "$0")" && pwd -P)
REPO=$(cd "$HERE/.." && pwd -P)
DEST=${1:-$HOME/.local/bin/paw}
[ -f "$REPO/bin/paw.ts" ] || { echo "install-launcher: $REPO is not a paw checkout (no bin/paw.ts)" >&2; exit 1; }
# | & \ would break the sed below; $ ` " would be EVALUATED by sh on every launch (the path sits in "${…:-…}").
case "$REPO" in *'|'*|*'&'*|*'\'*|*'$'*|*'`'*|*'"'*) echo "install-launcher: can't bake a checkout path containing | & \\ \$ \` or \": $REPO" >&2; exit 1 ;; esac
mkdir -p "$(dirname "$DEST")"
TMP="$DEST.tmp.$$"
trap 'rm -f "$TMP"' EXIT
sed "s|@PAW_REPO@|$REPO|" "$HERE/paw-launcher.sh" > "$TMP"
grep -q "@PAW_REPO@" "$TMP" && { echo "install-launcher: the checkout path was not baked into $TMP" >&2; exit 1; }
chmod 755 "$TMP"
# A symlinked launcher (the mini's: -> <checkout>/bin/paw.mjs, which finds its root from its OWN path) is kept as
# the LINK — a copy of paw.mjs at .bak would look for ~/.local/bin/paw.ts. mv below replaces the link, not its target.
if [ -L "$DEST" ]; then
  OLD=$(readlink "$DEST")
  rm -f "$DEST.bak"
  ln -s "$OLD" "$DEST.bak"
  echo "kept the old launcher (a symlink to $OLD) as $DEST.bak"
elif [ -e "$DEST" ] && ! cmp -s "$TMP" "$DEST"; then cp -p "$DEST" "$DEST.bak"; echo "kept the old launcher as $DEST.bak"; fi
mv -f "$TMP" "$DEST"
trap - EXIT
echo "installed $DEST → $REPO"
