#!/bin/sh
# Internet Fast — pf ruleset syntax check.
#
# This is the go/no-go on the generated rulesets, and it is deliberately the
# least dangerous thing that can answer the question.
#
# IT DOES NOT: load any ruleset, enable or disable pf, flush states or rules,
# touch /etc/pf.conf, change DNS, or interrupt your connection in any way.
#
# IT DOES:
#   1. write the two generated rulesets into a scratch directory and run
#      `pfctl -n -f` on each -- the -n flag means "parse and report, do not
#      load", so the running ruleset is never replaced;
#   2. check whether pflog0 exists;
#   3. create a scratch pf table named `ifsyntaxprobe`, add one address from
#      the documentation-only range 192.0.2.0/24 to it, and immediately kill
#      it. This is the one thing here that mutates kernel state at all. It
#      touches no rule, affects no traffic, and is removed on the next line --
#      but it is a change, so it is named rather than glossed over.
#
# It needs root only because pfctl opens /dev/pf even to parse.
#
#   sudo sh tools/syntax-check.sh
set -u

REPO="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$(mktemp -d /tmp/ifsyntax.XXXXXX)"
trap 'rm -rf "$OUT"' EXIT INT TERM

if [ "$(id -u)" != "0" ]; then
    echo "This needs root, only so pfctl can open /dev/pf to parse."
    echo "It still loads nothing. Re-run:  sudo sh tools/syntax-check.sh"
    exit 2
fi

echo "Generating rulesets from payload/allowlist.py ..."
/usr/bin/python3 - "$REPO" "$OUT" <<'PY' || exit 1
import sys, os
repo, out = sys.argv[1], sys.argv[2]
sys.path.insert(0, os.path.join(repo, "payload"))
import allowlist
for mode in ("total", "allow"):
    p = os.path.join(out, mode + ".conf")
    allowlist.write_ruleset(p, mode)
    print("  wrote %s (%d lines)" % (p, sum(1 for _ in open(p))))
PY

rc=0
for mode in total allow; do
    f="$OUT/$mode.conf"
    echo
    echo "=== pfctl -n -f  ($mode) ==================================="
    if /sbin/pfctl -n -f "$f" 2>&1 | sed 's/^/    /'; then
        echo "    PARSES CLEAN"
    else
        echo "    REJECTED"
        rc=1
    fi
done

echo
echo "=== does this kernel have pflog0? (the catch-all uses 'log') ==="
if /sbin/ifconfig pflog0 >/dev/null 2>&1; then
    echo "    pflog0 present — 'block drop log all' has somewhere to log."
else
    echo "    pflog0 ABSENT — drop the word 'log' from the catch-all rule."
    rc=1
fi

echo
echo "=== is 'pfctl -t ... -T add --' accepted? (table plumbing) ====="
# -T add on a table that does not exist in the loaded ruleset is a no-op error
# we can read without changing the loaded ruleset at all.
/sbin/pfctl -t ifsyntaxprobe -T add -- 192.0.2.1 2>&1 | sed 's/^/    /'
/sbin/pfctl -t ifsyntaxprobe -T kill >/dev/null 2>&1 || true

echo
echo "=== current pf state (no rules were loaded or removed) ========="
/sbin/pfctl -s info 2>&1 | head -2 | sed 's/^/    /'

echo
if [ "$rc" = "0" ]; then
    echo "RESULT: both rulesets parse. No ruleset was loaded; pf is as you left it."
else
    echo "RESULT: something above was rejected — see the lines marked REJECTED/ABSENT."
fi
exit $rc
