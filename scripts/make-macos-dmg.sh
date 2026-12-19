#!/usr/bin/env bash
set -euo pipefail

# Assemble a drag-to-install DMG (the .app plus an Applications shortcut).
#
# Usage: scripts/make-macos-dmg.sh <App.app> <output.dmg> <volume name>
#
# The .app inside must already be signed, notarized and stapled; the DMG itself
# is notarized again afterwards, because Gatekeeper checks the outermost
# container. The layout is built with plain files and an Applications symlink
# rather than Finder: CI has no GUI session, where the AppleScript layout only
# spins.
#
# Mirrors tools/make-macos-dmg.sh in lector.

APP="${1:?usage: make-macos-dmg.sh <app> <dmg> <volume name>}"
OUT="${2:?usage: make-macos-dmg.sh <app> <dmg> <volume name>}"
VOLNAME="${3:?usage: make-macos-dmg.sh <app> <dmg> <volume name>}"

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"

hdiutil create -volname "$VOLNAME" -srcfolder "$STAGE" -ov -format UDZO "$OUT"
echo "dmg → $OUT"
