#!/usr/bin/env bash
# Installs the Discord Mac Overlay mod into the Discord desktop app.
#
#   ./scripts/install-mod.sh         copy the mod into ~/Library/Application Support/DiscordMacOverlay
#   ./scripts/install-mod.sh --dev   link to this repo instead, and enable the local dev endpoint
#
# The only change inside Discord is a one-line loader in discord_desktop_core/index.js
# (the original is kept next to it). Once loaded, the mod re-applies itself after Discord updates.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$HOME/Library/Application Support/DiscordMacOverlay"
DISCORD="$HOME/Library/Application Support/discord"
MARKER="discord-mac-overlay loader"

if ! ls "$DISCORD" >/dev/null 2>&1; then
  cat >&2 <<EOF
Can't open $DISCORD.
macOS protects Discord's data from other apps. Run this script from Terminal and click Allow if macOS
asks, or give Terminal Full Disk Access (System Settings → Privacy & Security → Full Disk Access).
EOF
  exit 1
fi

mkdir -p "$DATA"
rm -rf "$DATA/mod"
if [[ "${1:-}" == "--dev" ]]; then
  ln -s "$REPO/mod" "$DATA/mod"
  touch "$DATA/dev"
  echo "Linked $DATA/mod -> $REPO/mod (dev mode)"
else
  cp -R "$REPO/mod" "$DATA/mod"
  find "$DATA/mod" -name .DS_Store -delete
  rm -f "$DATA/dev" "$DATA/dev-server.json"
  echo "Copied the mod to $DATA/mod"
fi

patched=0
shopt -s nullglob
for index in "$DISCORD"/app-*/modules/discord_desktop_core-*/discord_desktop_core/index.js; do
  if grep -q "$MARKER" "$index"; then
    echo "Already installed: $index"
    continue
  fi
  cp "$index" "$index.mac-overlay-original"
  cat >"$index" <<EOF
// $MARKER
try { require("$DATA/mod/main.js"); } catch (e) { console.error("[MacOverlay] failed to load", e); }
module.exports = require("./core.asar");
EOF
  echo "Installed: $index"
  patched=$((patched + 1))
done

if [[ $patched -eq 0 ]] && ! grep -qs "$MARKER" "$DISCORD"/app-*/modules/discord_desktop_core-*/discord_desktop_core/index.js; then
  echo "No Discord installation found under $DISCORD" >&2
  exit 1
fi
echo "Done. Quit and reopen Discord to load the overlay."
