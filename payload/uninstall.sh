#!/bin/sh
# Internet Fast — uninstaller. Refuses while a fast is active so it can't be
# used as a one-click escape hatch (that's what the secret number is for).
set -e

BASE="/Library/Application Support/InternetFast"
PLIST="/Library/LaunchDaemons/com.internetfast.enforcer.plist"
LABEL="com.internetfast.enforcer"

if [ -f "$BASE/state.json" ]; then
    LOCKED=$(/usr/bin/python3 -c 'import json,sys,time
try:
    d=json.load(open(sys.argv[1]))
    print(1 if (d.get("locked") and time.time() < d.get("end",0)) else 0)
except Exception:
    print(0)' "$BASE/state.json" 2>/dev/null || echo 0)
    if [ "$LOCKED" = "1" ]; then
        echo "A fast is still active — enter the secret number or wait for the timer. Not uninstalling." >&2
        exit 1
    fi
fi

launchctl bootout "system/$LABEL" 2>/dev/null || true
/sbin/pfctl -f /etc/pf.conf 2>/dev/null || true
/sbin/pfctl -d 2>/dev/null || true
rm -f "$PLIST"
rm -rf "$BASE"

echo "Internet Fast uninstalled. Internet restored."
