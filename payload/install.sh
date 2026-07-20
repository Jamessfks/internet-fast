#!/bin/sh
# Internet Fast — installer. Runs as root (invoked with administrator
# privileges). Copies the daemon into place and loads it. Idempotent:
# re-running it safely reinstalls / restarts the daemon.
set -e

BASE="/Library/Application Support/InternetFast"
PLIST="/Library/LaunchDaemons/com.internetfast.enforcer.plist"
LABEL="com.internetfast.enforcer"
SRC="$(cd "$(dirname "$0")" && pwd)"

mkdir -p "$BASE"

cp "$SRC/server.py"       "$BASE/server.py"
cp "$SRC/block.pf.conf"   "$BASE/block.pf.conf"
cp "$SRC/com.internetfast.enforcer.plist" "$PLIST"

chown root:wheel "$BASE/server.py" "$BASE/block.pf.conf" "$PLIST"
chmod 755 "$BASE/server.py"
chmod 644 "$BASE/block.pf.conf" "$PLIST"
# Protect state (holds the secret number) from the logged-in user.
[ -f "$BASE/state.json" ] && chmod 600 "$BASE/state.json" || true

# (Re)load the daemon. bootout first so a fresh copy is picked up.
launchctl bootout "system/$LABEL" 2>/dev/null || true
launchctl bootstrap system "$PLIST"
launchctl enable "system/$LABEL" 2>/dev/null || true

echo "Internet Fast installed and running."
