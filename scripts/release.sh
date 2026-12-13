#!/usr/bin/env bash
# Publishes a GitHub release for the version in mod/manifest.json, with two files:
#   Discord-Mac-Overlay.zip   the app; what people download
#   mod.zip                   the mod on its own; what the app downloads when it updates
#
#   ./scripts/release.sh
#
# Bump "version" in mod/manifest.json and commit first. Needs the GitHub CLI (gh), logged in.
# The app can only download updates while the repository is public.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$REPO/dist"
VERSION="$(plutil -extract version raw -o - "$REPO/mod/manifest.json")"
cd "$REPO"

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "Commit your changes first." >&2
  exit 1
fi
if gh release view "v$VERSION" >/dev/null 2>&1; then
  echo "v$VERSION is already released. Bump the version in mod/manifest.json." >&2
  exit 1
fi

"$REPO/scripts/build-app.sh"
find "$REPO/mod" -name .DS_Store -delete
rm -f "$DIST/Discord-Mac-Overlay.zip" "$DIST/mod.zip"
ditto -c -k --keepParent "$DIST/Discord Mac Overlay.app" "$DIST/Discord-Mac-Overlay.zip"
ditto -c -k --keepParent "$REPO/mod" "$DIST/mod.zip"

git push origin HEAD
gh release create "v$VERSION" \
  --title "Discord Mac Overlay $VERSION" \
  --target "$(git rev-parse HEAD)" \
  --notes "Download **Discord-Mac-Overlay.zip**, unzip it and open **Discord Mac Overlay**. See the README for the first-time steps.

Already installed? Open the app and click **Update**." \
  "$DIST/Discord-Mac-Overlay.zip" "$DIST/mod.zip"
