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
cp "$SRC/allowlist.py"    "$BASE/allowlist.py"
cp "$SRC/dnsguard.py"     "$BASE/dnsguard.py"
cp "$SRC/ui.html"         "$BASE/ui.html"
cp "$SRC/block.pf.conf"   "$BASE/block.pf.conf"
cp "$SRC/com.internetfast.enforcer.plist" "$PLIST"

# Everything the root daemon imports must be root-owned and not writable by the
# logged-in user: these run with full privileges, and allowlist.py decides what
# the firewall permits.
chown root:wheel "$BASE/server.py" "$BASE/allowlist.py" "$BASE/dnsguard.py" \
                 "$BASE/ui.html" "$BASE/block.pf.conf" "$PLIST"
chmod 755 "$BASE/server.py"
chmod 644 "$BASE/allowlist.py" "$BASE/dnsguard.py" "$BASE/ui.html" \
          "$BASE/block.pf.conf" "$PLIST"
# Protect state (holds the secret number) from the logged-in user.
[ -f "$BASE/state.json" ] && chmod 600 "$BASE/state.json" || true

# (Re)load the daemon. bootout first so a fresh copy is picked up.
launchctl bootout "system/$LABEL" 2>/dev/null || true
launchctl bootstrap system "$PLIST"
launchctl enable "system/$LABEL" 2>/dev/null || true

echo "Internet Fast installed and running."
