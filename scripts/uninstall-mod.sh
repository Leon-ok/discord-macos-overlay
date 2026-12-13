#!/usr/bin/env bash
# Removes the Discord Mac Overlay mod and restores Discord's original files.
set -euo pipefail

DATA="$HOME/Library/Application Support/DiscordMacOverlay"
DISCORD="$HOME/Library/Application Support/discord"
MARKER="discord-mac-overlay loader"

if ! ls "$DISCORD" >/dev/null 2>&1; then
  echo "Can't open $DISCORD (macOS privacy protection). Run this from Terminal and allow access." >&2
  exit 1
fi

shopt -s nullglob
for index in "$DISCORD"/app-*/modules/discord_desktop_core-*/discord_desktop_core/index.js; do
  grep -q "$MARKER" "$index" || continue
  if [[ -f "$index.mac-overlay-original" ]]; then
    mv "$index.mac-overlay-original" "$index"
  else
    echo 'module.exports = require("./core.asar");' >"$index"
  fi
  echo "Restored: $index"
done

rm -rf "$DATA/mod" "$DATA/dev" "$DATA/dev-server.json"
echo "Done. Quit and reopen Discord. (Settings remain in $DATA; delete that folder to remove them.)"
