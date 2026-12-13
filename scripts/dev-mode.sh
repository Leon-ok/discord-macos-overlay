#!/usr/bin/env bash
# Switches the installed mod between development and normal mode. Only touches
# ~/Library/Application Support/DiscordMacOverlay, so it works once install-mod.sh has been run.
#
#   ./scripts/dev-mode.sh on    load the mod straight from this repo, and enable the local dev endpoint
#   ./scripts/dev-mode.sh off   load a copy of the mod (the normal install)
#
# Quit and reopen Discord afterwards.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$HOME/Library/Application Support/DiscordMacOverlay"

if [[ ! -e "$DATA/mod" ]]; then
  echo "The mod isn't installed yet. Run ./scripts/install-mod.sh first." >&2
  exit 1
fi

case "${1:-}" in
  on)
    rm -rf "$DATA/mod"
    ln -s "$REPO/mod" "$DATA/mod"
    touch "$DATA/dev"
    echo "Development mode: Discord loads $REPO/mod, and scripts/dev.mjs can reach it."
    ;;
  off)
    rm -rf "$DATA/mod"
    cp -R "$REPO/mod" "$DATA/mod"
    find "$DATA/mod" -name .DS_Store -delete
    rm -f "$DATA/dev" "$DATA/dev-server.json"
    echo "Normal mode: Discord loads a copy of the mod from $DATA/mod."
    ;;
  *)
    echo "usage: $0 on|off" >&2
    exit 2
    ;;
esac
echo "Quit and reopen Discord to apply."
