#!/bin/sh
# Install a COMMITTED revision of periscope as a local release, so the daemon and the hooks
# never run code from the working tree (editing the repo can't break them).
#
#   scripts/install-local.sh [git-ref] [--restart] [--no-agent-tools]     (default ref: HEAD)
#
# Layout (override the base with PERISCOPE_INSTALL_DIR):
#   ~/.local/share/periscope/releases/<sha>/   one per revision (npm ci --omit=dev)
#   ~/.local/share/periscope/current           symlink, swapped atomically
# Point the daemon unit and the hook commands at .../current/packages/cli/src/periscope.ts
# (see README "Dev machines"). Hooks start a new process per event, so they pick up a swap
# immediately; the daemon needs --restart (or `systemctl --user restart periscope-daemon`).
# Then scripts/install-agent-tools.sh gives local agents a `periscope` command (~/.local/bin) and the
# periscope-local-auditor skill in each harness found here, both following `current`.
# --no-agent-tools skips that step.
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd)
base=${PERISCOPE_INSTALL_DIR:-$HOME/.local/share/periscope}
ref=HEAD
restart=0
agent_tools=1
for a in "$@"; do
  case "$a" in
    --restart) restart=1 ;;
    --no-agent-tools) agent_tools=0 ;;
    -*) echo "unknown option $a" >&2; exit 2 ;;
    *) ref=$a ;;
  esac
done
sha=$(git -C "$repo" rev-parse --short=12 "$ref^{commit}")
rel="$base/releases/$sha"
mkdir -p "$base/releases"
if [ ! -d "$rel" ]; then
  tmp="$rel.tmp.$$"
  rm -rf "$tmp"
  mkdir -p "$tmp"
  git -C "$repo" archive "$sha" | tar -x -C "$tmp"
  (cd "$tmp" && npm ci --omit=dev --no-audit --no-fund --silent)
  mv "$tmp" "$rel"
fi
ln -sfn "$rel" "$base/current.new"
mv -T "$base/current.new" "$base/current"
echo "periscope $sha -> $base/current"
# Keep the current release and the two most recent others.
cur=$(readlink "$base/current")
ls -1dt "$base"/releases/*/ 2>/dev/null | sed 's:/$::' | grep -vxF "$cur" | tail -n +3 | while read -r old; do rm -rf "$old"; done
if [ "$agent_tools" = 1 ]; then
  "$repo/scripts/install-agent-tools.sh" "$base" || echo "agent tools step failed; the release itself is installed" >&2
fi
if [ "$restart" = 1 ] && systemctl --user cat periscope-daemon >/dev/null 2>&1; then
  systemctl --user restart periscope-daemon
  echo "restarted periscope-daemon"
fi
