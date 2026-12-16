#!/bin/sh
# Expose an installed periscope release to coding agents on this machine:
#   - a `periscope` command on PATH: $PERISCOPE_BIN_DIR (default ~/.local/bin)/periscope, a small
#     wrapper that runs <base>/current/packages/cli/src/periscope.ts;
#   - the periscope-local-auditor skill, as a symlink to <base>/current/skills/periscope-local-auditor,
#     in the user skills dir of each harness found here: Claude Code (${CLAUDE_CONFIG_DIR:-~/.claude}/skills),
#     Codex (${CODEX_HOME:-~/.codex}/skills), Antigravity (~/.gemini/config/skills).
# Both point at `current`, so they follow every release swap. Idempotent. Never replaces a file or link
# it did not create: those are reported and left alone. Called by install-local.sh (unless
# --no-agent-tools).
#
#   scripts/install-agent-tools.sh <install-base>       (e.g. ~/.local/share/periscope)
set -eu
[ $# -eq 1 ] || { echo "usage: $0 <install-base>" >&2; exit 2; }
base=${1%/}
cur="$base/current"
marker="# periscope-managed:"
skill=periscope-local-auditor

# Single-quote a string for sh.
sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
skip() { echo "agent tools: skipped $1 ($2)" >&2; }

# --- `periscope` on PATH ---------------------------------------------------------------------------
bindir=${PERISCOPE_BIN_DIR:-$HOME/.local/bin}
bin="$bindir/periscope"
if [ -L "$bin" ] || { [ -e "$bin" ] && ! grep -qF "$marker" "$bin"; }; then
  skip "$bin" "exists and was not written by periscope"
else
  mkdir -p "$bindir"
  node_bin=$(command -v node || true)
  tmp="$bin.tmp.$$"
  {
    echo '#!/bin/sh'
    echo "$marker written by periscope scripts/install-agent-tools.sh; runs the installed release."
    echo "node=$(sq "${node_bin:-node}")"
    echo '[ -x "$node" ] || node=node'
    echo "exec \"\$node\" --disable-warning=ExperimentalWarning $(sq "$cur/packages/cli/src/periscope.ts") \"\$@\""
  } >"$tmp"
  chmod 755 "$tmp"
  mv -f "$tmp" "$bin"
  echo "agent tools: $bin"
  case ":${PATH:-}:" in
    *":$bindir:"*) ;;
    *) echo "agent tools: note: $bindir is not on PATH" >&2 ;;
  esac
fi

# --- periscope-local-auditor skill -----------------------------------------------------------------
target="$cur/skills/$skill"
[ -f "$target/SKILL.md" ] || echo "agent tools: note: the current release has no $skill skill yet; links will resolve once it does" >&2
for pair in \
  "Claude Code|${CLAUDE_CONFIG_DIR:-$HOME/.claude}" \
  "Codex|${CODEX_HOME:-$HOME/.codex}" \
  "Antigravity|$HOME/.gemini/config"; do
  name=${pair%%|*}
  home=${pair#*|}
  [ -d "$home" ] || continue # harness not installed here
  link="$home/skills/$skill"
  if [ -L "$link" ]; then
    old=$(readlink "$link")
    if [ "$old" = "$target" ]; then
      echo "agent tools: $name skill $link (unchanged)"
      continue
    fi
    case "$old" in
      "$base"/*) ;; # an earlier periscope link: replace it
      *) skip "$link" "links to $old"; continue ;;
    esac
  elif [ -e "$link" ]; then
    skip "$link" "exists and was not created by periscope"
    continue
  fi
  mkdir -p "$home/skills"
  ln -sfn "$target" "$link.new.$$"
  mv -T "$link.new.$$" "$link"
  echo "agent tools: $name skill $link"
done
