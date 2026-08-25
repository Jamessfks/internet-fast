#!/bin/sh
# Build "Internet Fast.app" — a tiny launcher that opens the localhost UI and
# self-installs the enforcement daemon on first run.
set -e

ROOT="$(cd "$(dirname "$0")" && pwd)"
APP="$ROOT/Internet Fast.app"

rm -rf "$APP"
/usr/bin/osacompile -o "$APP" "$ROOT/src/launcher.applescript"

RES="$APP/Contents/Resources"
cp "$ROOT/payload/server.py"                    "$RES/"
cp "$ROOT/payload/allowlist.py"                 "$RES/"
cp "$ROOT/payload/dnsguard.py"                  "$RES/"
cp "$ROOT/payload/ui.html"                      "$RES/"
cp "$ROOT/payload/block.pf.conf"                "$RES/"
cp "$ROOT/payload/com.internetfast.enforcer.plist" "$RES/"
cp "$ROOT/payload/install.sh"                   "$RES/"
cp "$ROOT/payload/uninstall.sh"                 "$RES/"
chmod +x "$RES/install.sh" "$RES/uninstall.sh"

# A friendlier Info.plist name.
/usr/bin/defaults write "$APP/Contents/Info" CFBundleName "Internet Fast" 2>/dev/null || true

echo "Built: $APP"
echo "Double-click it (or run: open \"$APP\") to start."
