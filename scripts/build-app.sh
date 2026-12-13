#!/usr/bin/env bash
# Builds "dist/Discord Mac Overlay.app": the app that installs, updates and uninstalls the mod.
# The mod in mod/ is bundled inside it, so it also works offline.
#
#   ./scripts/build-app.sh
#
# Signs with the first Developer ID or Apple Development certificate in your keychain (or set
# CODESIGN_IDENTITY), otherwise ad hoc. Updates come from the GitHub releases of the repository in
# the "origin" remote (or set OVERLAY_REPOSITORY=owner/name).
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
APP="$REPO/dist/Discord Mac Overlay.app"
VERSION="$(plutil -extract version raw -o - "$REPO/mod/manifest.json")"

if [[ -z "${OVERLAY_REPOSITORY:-}" ]]; then
  remote="$(git -C "$REPO" remote get-url origin 2>/dev/null || true)"
  OVERLAY_REPOSITORY="$(sed -nE 's#^(https://github\.com/|git@github\.com:)([^/]+/[^/.]+)(\.git)?/?$#\2#p' <<<"$remote")"
fi

echo "Building Discord Mac Overlay $VERSION (updates from: ${OVERLAY_REPOSITORY:-nowhere})"
cd "$REPO/installer"
swift build -c release --arch arm64 --arch x86_64 >/dev/null
BINARY="$(swift build -c release --arch arm64 --arch x86_64 --show-bin-path)/OverlayInstaller"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$BINARY" "$APP/Contents/MacOS/Discord Mac Overlay"
sed -e "s/__VERSION__/$VERSION/g" -e "s#__REPOSITORY__#${OVERLAY_REPOSITORY:-}#g" Info.plist >"$APP/Contents/Info.plist"
cp AppIcon.icns "$APP/Contents/Resources/AppIcon.icns"
cp -R "$REPO/mod" "$APP/Contents/Resources/mod"
find "$APP" -name .DS_Store -delete

identity="${CODESIGN_IDENTITY:-}"
if [[ -z "$identity" ]]; then
  identity="$(security find-identity -v -p codesigning | sed -nE 's/.*"(Developer ID Application: [^"]+)".*/\1/p' | head -1)"
  [[ -n "$identity" ]] || identity="$(security find-identity -v -p codesigning | sed -nE 's/.*"(Apple Development: [^"]+)".*/\1/p' | head -1)"
  [[ -n "$identity" ]] || identity="-"
fi
codesign --force --sign "$identity" --timestamp=none "$APP"
echo "Built $APP (signed: $([[ "$identity" == "-" ]] && echo "ad hoc" || echo "$identity"))"
