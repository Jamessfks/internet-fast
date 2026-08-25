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

# Allowlist mode points the machine's resolver at 127.0.0.1 for the duration of
# a ban. The daemon puts it back when the ban ends, but if it was killed at a
# bad moment nobody else will — so hand any service still aimed at us back to
# DHCP. Services with real resolvers of their own are left alone.
/usr/sbin/networksetup -listallnetworkservices 2>/dev/null | tail -n +2 | \
while IFS= read -r svc; do
    case "$svc" in \**) continue ;; esac
    if /usr/sbin/networksetup -getdnsservers "$svc" 2>/dev/null | grep -qx "127.0.0.1"; then
        /usr/sbin/networksetup -setdnsservers "$svc" Empty 2>/dev/null || true
        echo "Restored DNS on $svc."
    fi
done
rm -f "$PLIST"
rm -rf "$BASE"

echo "Internet Fast uninstalled. Internet restored."
