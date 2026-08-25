#!/bin/bash
#
# Internet Fast — allowlist-ban leak test harness.
#
# WHAT THIS IS
#   An empirical check that the "allow up to 3 domains, cut everything else"
#   ban actually holds. It arms the real enforcement machinery (payload/
#   allowlist.py + payload/dnsguard.py) OUT OF BAND, in test mode, for a short
#   window, fires ~200 independent probes at it, tries to break it, then puts
#   the machine back exactly as it found it.
#
# WHAT THIS IS NOT
#   It does NOT go through POST /api/lock. It never touches the daemon's
#   state.json, never generates a secret, never engages the hidden 0-99 lock.
#   Running a test can not lock you out of your own machine. If a real ban is
#   already running, this script refuses to start.
#
# SAFETY MODEL (four layers, in the order they are established)
#   L0  the restore script + its data snapshot are written to disk FIRST,
#       before a single setting is changed, and its path is printed.
#   L1  a LaunchDaemon plist is dropped into /Library/LaunchDaemons (installed,
#       deliberately NOT bootstrapped) so that if the machine reboots or panics
#       mid-test, the restore runs at next boot. DNS settings survive reboots;
#       this is the layer that stops a crash from leaving you with no resolver.
#   L2  a detached, signal-immune watchdog process restores the machine at the
#       absolute deadline, or ~10s after it notices the main script has died.
#       Survives kill -9 of the main script, Ctrl-C, and closing the terminal.
#   L3  a trap on EXIT/INT/TERM/HUP in this script does the normal teardown.
#   Only after all four exist does anything get changed.
#
# USAGE
#   sudo ./leaktest.sh [SECONDS] [options]
#       SECONDS            offline window. default 90, min 30, HARD CAP 600.
#       -a a.com,b.com,c.com   allowed domains (max 3)
#       -o PATH            results json (default tools/leaktest-results.json)
#       -p N               probe parallelism (default 24)
#       -y                 skip the confirmation prompt
#       --wifi-cycle       force the Wi-Fi off/on test
#       --no-wifi-cycle    never run the Wi-Fi off/on test
#       --allow-ssh        permit running over SSH (you WILL lose the session)
#       --self-test        no root, no ban: run the probe matrix against the
#                          live internet. Every "blocked" domain should come
#                          back REACHABLE. This proves the probes can tell the
#                          difference, i.e. that an all-PASS run means
#                          something. Run this first.
#       --emit DIR         no root, no changes: write the generated helper
#                          scripts (restore/watchdog/re-assert/dns-guard
#                          driver/QUIC prober) to DIR, syntax-check them, exit.
#   DRYRUN=1 ./leaktest.sh ...
#                          print every mutating command instead of running it.
#                          Needs no root and changes nothing.
#
# EXIT CODES
#   0  everything passed
#   1  at least one probe FAILED (a leak, or an allowed domain was over-blocked)
#   2  no failures, but coverage gaps (probes that could not be decided)
#   3  refused to run / aborted during preflight — nothing was changed
#   4  TEARDOWN PROBLEM — the machine may still be modified. Read the banner.
#
set -u
umask 077

# ---------------------------------------------------------------- constants --
SCRIPT_PATH="$0"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
INSTALL_DIR="/Library/Application Support/InternetFast"
DAEMON_LABEL="com.internetfast.enforcer"
API="http://127.0.0.1:8765/api/status"

BOOT_LABEL="com.internetfast.leaktest.restore"
BOOT_PLIST="/Library/LaunchDaemons/${BOOT_LABEL}.plist"
LOCKFILE="/var/tmp/internetfast-leaktest.lock"

US=$'\037'          # unit separator — record field delimiter
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 leaktest"

WINDOW_DEFAULT=90
WINDOW_MIN=30
WINDOW_MAX=600      # HARD CAP. 10 minutes. Not overridable.
GRACE=20            # watchdog fires at (offline window) + GRACE
# The watchdog has to exist before we arm, but the baseline pass runs between
# those two points with the internet still up. Its cost must therefore be inside
# the watchdog's baked-in ceiling, or the ceiling expires while we are still
# measuring and the watchdog "restores" a machine that was never touched --
# leaving the real ban with no watchdog at all. Measured baseline cost on this
# machine: ~120s. The ceiling is only an upper bound; arm() writes the true,
# tighter deadline to $WORKDIR/deadline and the watchdog takes the earlier one.
BASELINE_BUDGET=240

DNS_TO=2            # dig timeout, seconds
TCP_TO=2            # nc connect timeout, seconds
FETCH_CONN_TO=4
FETCH_TO=10
QUIC_TO=3

# 32 popular domains that must all be dead. Chosen for stability, and to span
# several different CDNs / ASNs so that one provider going down does not look
# like a passing block.
BLOCKED_DOMAINS='google.com
www.google.com
youtube.com
facebook.com
instagram.com
x.com
reddit.com
tiktok.com
netflix.com
amazon.com
wikipedia.org
stackoverflow.com
linkedin.com
apple.com
microsoft.com
cloudflare.com
openai.com
chatgpt.com
discord.com
twitch.tv
spotify.com
telegram.org
pinterest.com
yahoo.com
bing.com
baidu.com
ebay.com
cnn.com
nytimes.com
medium.com
dropbox.com
zoom.us'

DEFAULT_ALLOW="github.com,duckduckgo.com,archive.org"

# Public resolvers to try for the "hand-set a resolver" path. The first one
# that is NOT one of the machine's real upstreams is used — otherwise the
# probe would be testing an allowed resolver and would falsely pass.
PUBRES_CANDIDATES="9.9.9.9 8.8.8.8 1.1.1.1 208.67.222.222 8.26.56.26"

# Long-lived download used for the established-connection test. First one that
# actually starts flowing wins.
STREAM_CANDIDATES='http://speedtest.tele2.net/100MB.zip
https://proof.ovh.net/files/100Mb.dat
https://ash-speed.hetzner.com/100MB.bin
https://speed.cloudflare.com/__down?bytes=200000000'

# ------------------------------------------------------------------ globals --
WINDOW="$WINDOW_DEFAULT"
ALLOW_CSV="$DEFAULT_ALLOW"
RESULTS="$SCRIPT_DIR/leaktest-results.json"
PAR=24
ASSUME_YES=0
WIFI_CYCLE=auto
ALLOW_SSH=0
MODE=run                 # run | selftest | emit
EMIT_DIR=""
DRYRUN="${DRYRUN:-0}"

WORKDIR=""
ARMED=0
TEARDOWN_DONE=0
TEARDOWN_RC=0
STARTED_AT=0
DEADLINE=0
WATCHDOG_PID=""
STREAM_PID=""
STREAM_URL=""
STREAM_FILE=""
PUBRES=""
PUBRES_OK=0
QUIC_OK=0
V6_OK=0
WIFI_DEV=""
WIFI_WAS=""
PF_WAS_ENABLED=0
NREC=0
UPSTREAMS=""
ALLOW_LIST=""
BLOCK_LIST=""

# ------------------------------------------------------------------- output --
C_R=""; C_G=""; C_Y=""; C_B=""; C_0=""
if [ -t 1 ]; then
    C_R=$'\033[31m'; C_G=$'\033[32m'; C_Y=$'\033[33m'; C_B=$'\033[1m'; C_0=$'\033[0m'
fi
say()  { printf '%s\n' "$*"; }
info() { printf '  %s\n' "$*"; }
ok()   { printf '  %s%s%s\n' "$C_G" "$*" "$C_0"; }
warn() { printf '  %s! %s%s\n' "$C_Y" "$*" "$C_0"; }
err()  { printf '  %sx %s%s\n' "$C_R" "$*" "$C_0" >&2; }
hdr()  { printf '\n%s== %s%s\n' "$C_B" "$*" "$C_0"; }
die()  { err "$*"; exit 3; }

# run MUTATING command. In DRYRUN, print it instead — %q-quoted, because a
# network service name like "iPhone USB 2" is a single argument and printing it
# unquoted shows a command that would do something different if pasted.
run() {
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry]'; printf ' %q' "$@"; printf '\n'
        return 0
    fi
    "$@"
}
# run a READ-ONLY query. Always executes; failure is not fatal.
q() { "$@" 2>/dev/null; }

# with_timeout SECS CMD... — macOS has no timeout(1).
with_timeout() {
    local secs="$1"; shift
    "$@" &
    local p=$! i=0 n
    n=$(( secs * 10 ))
    while [ "$i" -lt "$n" ]; do
        kill -0 "$p" 2>/dev/null || break
        /bin/sleep 0.1
        i=$(( i + 1 ))
    done
    if kill -0 "$p" 2>/dev/null; then
        kill -TERM "$p" 2>/dev/null
        /bin/sleep 0.2
        kill -KILL "$p" 2>/dev/null
        wait "$p" 2>/dev/null
        return 124
    fi
    wait "$p"
}

now_s()      { /bin/date +%s; }
remaining()  { local r=$(( DEADLINE - $(now_s) )); [ "$r" -lt 0 ] && r=0; printf '%s' "$r"; }

# rec PHASE CLASS TARGET PATH EXPECT VERDICT STATUS MS DETAIL
rec() {
    printf '%s\n' "$1$US$2$US$3$US$4$US$5$US$6$US$7$US$8$US$9" >> "$WORKDIR/records.tsv"
    NREC=$(( NREC + 1 ))
}

# ------------------------------------------------------------ arg parsing ----
# Print the header block, however long it grows, and stop at the first line
# that is not a comment. A hardcoded line range silently drifts.
usage() {
    /usr/bin/awk 'NR==1{next} /^#/{sub(/^# ?/,""); print; next} {exit}' "$SCRIPT_PATH"
    exit 0
}

while [ $# -gt 0 ]; do
    case "$1" in
        -h|--help)      usage ;;
        -y|--yes)       ASSUME_YES=1 ;;
        -a|--allow)     shift; ALLOW_CSV="${1:-}" ;;
        -o|--out)       shift; RESULTS="${1:-}" ;;
        -p|--par)       shift; PAR="${1:-24}" ;;
        -t|--time)      shift; WINDOW="${1:-$WINDOW_DEFAULT}" ;;
        --wifi-cycle)   WIFI_CYCLE=yes ;;
        --no-wifi-cycle) WIFI_CYCLE=no ;;
        --allow-ssh)    ALLOW_SSH=1 ;;
        --self-test)    MODE=selftest ;;
        --emit)         MODE=emit; shift; EMIT_DIR="${1:-}" ;;
        [0-9]*)         WINDOW="$1" ;;
        *)              die "unknown argument: $1  (try -h)" ;;
    esac
    shift
done

case "$WINDOW" in
    ''|*[!0-9]*) die "window must be a whole number of seconds" ;;
esac
if [ "$WINDOW" -gt "$WINDOW_MAX" ]; then
    warn "window $WINDOW s exceeds the hard cap; clamped to ${WINDOW_MAX}s"
    WINDOW="$WINDOW_MAX"
fi
if [ "$WINDOW" -lt "$WINDOW_MIN" ] && [ "$MODE" = run ]; then
    warn "window $WINDOW s is below the ${WINDOW_MIN}s floor; clamped up"
    WINDOW="$WINDOW_MIN"
fi
case "$PAR" in ''|*[!0-9]*) PAR=24 ;; esac
[ "$PAR" -lt 1 ] && PAR=1

# Normalise the allowlist: at most 3, lowercase, strip scheme/path/leading dot.
ALLOW_LIST="$(printf '%s' "$ALLOW_CSV" | tr ',' '\n' \
    | tr '[:upper:]' '[:lower:]' \
    | sed -e 's#^[a-z]*://##' -e 's#/.*$##' -e 's/^\.*//' -e 's/[[:space:]]//g' \
    | grep -E '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' \
    | head -3)"
[ -z "$ALLOW_LIST" ] && die "no valid allowed domains parsed from '$ALLOW_CSV'"

# Any allowed domain (or subdomain of one) must not also be in the blocked set,
# or we would assert two contradictory expectations about the same host.
BLOCK_LIST="$BLOCKED_DOMAINS"
for a in $ALLOW_LIST; do
    BLOCK_LIST="$(printf '%s\n' "$BLOCK_LIST" | grep -v -E "(^|\.)${a//./\\.}\$")"
done

# =============================================================================
#  GENERATED HELPERS
#  Emitted to $WORKDIR before anything is touched. Each is standalone: it reads
#  its inputs from $WORKDIR/restore.env and $WORKDIR/dns.snapshot rather than
#  from this shell, so no value has to survive a heredoc escaping round-trip.
# =============================================================================

emit_quicprobe() {
cat > "$1/quicprobe.py" <<'PYEOF'
#!/usr/bin/python3
"""UDP/443 reachability by QUIC version negotiation.

A plain UDP send tells you nothing: sendto() succeeds whether or not pf drops
the packet on the way out, and a real QUIC server ignores garbage. So we send a
well-formed QUIC long-header packet carrying a deliberately unsupported version
(0x0a0a0a0a, reserved by RFC 9000 s15 for exactly this). A server that receives
it MUST answer with a Version Negotiation packet. Reply => the datagram left the
machine and came back. Silence => it did not.

Verified against Google, Cloudflare and YouTube: all three answer VN.
"""
import os, socket, struct, sys, time

def probe(ip, port=443, timeout=3.0):
    dcid, scid = os.urandom(8), os.urandom(8)
    pkt = bytes([0xC0]) + struct.pack("!I", 0x0a0a0a0a) \
        + bytes([len(dcid)]) + dcid + bytes([len(scid)]) + scid
    pkt += b"\x00" * (1200 - len(pkt))          # pad; servers drop short Initials
    fam = socket.AF_INET6 if ":" in ip else socket.AF_INET
    s = socket.socket(fam, socket.SOCK_DGRAM)
    s.settimeout(timeout)
    try:
        s.sendto(pkt, (ip, port))
    except OSError as e:
        return "DOWN", "sendto: %s" % e.strerror
    t0 = time.time()
    try:
        while time.time() - t0 < timeout:
            try:
                data, _ = s.recvfrom(4096)
            except socket.timeout:
                return "DOWN", "no-reply"
            except OSError as e:
                return "DOWN", "icmp: %s" % e.strerror
            if len(data) >= 5 and (data[0] & 0x80) and data[1:5] == b"\x00\x00\x00\x00":
                return "UP", "version-negotiation %db" % len(data)
            if data and (data[0] & 0x80):
                return "UP", "quic-long-header %db" % len(data)
            return "UP", "reply %db" % len(data)
        return "DOWN", "no-reply"
    finally:
        s.close()

if __name__ == "__main__":
    to = float(os.environ.get("QUIC_TO", "3"))
    for ip in sys.argv[1:]:
        v, d = probe(ip, timeout=to)
        print("%s %s" % (v, d))
PYEOF
}

emit_dnsguard_driver() {
cat > "$1/dnsguard_driver.py" <<'PYEOF'
#!/usr/bin/python3
"""Runs payload/dnsguard.py the way server.py will, but standalone.

This is the piece that makes the harness a TEST and not a real ban: the daemon
keeps its own state, stays unlocked, and never learns a secret. We drive the
same two modules it would drive.

argv: <module_dir> <allow_csv> <upstream_csv> <pidfile> <logfile>
"""
import os, signal, sys, time

mod_dir, allow_csv, up_csv, pidfile, logfile = sys.argv[1:6]
sys.path.insert(0, mod_dir)

log = open(logfile, "a", buffering=1)
def L(*a): log.write("%.3f %s\n" % (time.time(), " ".join(str(x) for x in a)))

import allowlist
from dnsguard import DNSGuard

allowed   = [d for d in allow_csv.split(",") if d]
upstreams = [u for u in up_csv.split(",") if u]

added4, added6 = set(), set()

def on_resolved(ips, family):
    """Contract: must complete BEFORE the answer leaves. Anything we fail to
    add here is a hole, so failures are logged loudly rather than swallowed."""
    if not ips:
        return
    seen, table = (added6, allowlist.TABLE6) if family == 6 else (added4, allowlist.TABLE4)
    fresh = [i for i in ips if i not in seen]
    if not fresh:
        return
    try:
        allowlist.table_add(table, fresh)
        seen.update(fresh)
        L("table_add", table, ",".join(fresh))
    except Exception as e:
        L("TABLE_ADD_FAILED", table, ",".join(fresh), repr(e))

g = DNSGuard(host="127.0.0.1", port=53)
g.set_allowed(allowed)
g.set_upstreams(upstreams)
g.on_resolved = on_resolved

with open(pidfile, "w") as f:
    f.write(str(os.getpid()))

L("start allowed=%s upstreams=%s" % (allowed, upstreams))
g.start()

stop = {"v": False}
def _bye(sig, frm):
    stop["v"] = True
signal.signal(signal.SIGTERM, _bye)
signal.signal(signal.SIGINT,  _bye)

try:
    while not stop["v"]:
        time.sleep(0.25)
finally:
    L("stopping")
    try:
        g.stop()
    except Exception as e:
        L("stop failed", repr(e))
    L("stopped")
PYEOF
}

emit_reassert() {
cat > "$1/reassert.sh" <<'SHEOF'
#!/bin/bash
# Mirrors server.py's enforcer() loop: if something turns pf off, turn it back
# on within a second; reload the ruleset every 30s regardless. Without this the
# "try to disable the firewall" resilience probe has nothing to fight.
#
# Deliberately does NOT ignore SIGTERM: restore.sh stops this FIRST, and if it
# could not, restore would be fighting a loop that keeps re-blocking.
trap '' HUP INT PIPE
# shellcheck source=/dev/null
. "$(dirname "$0")/restore.env"

# DEADLINE from restore.env is the ceiling baked in at spawn. $WORKDIR/deadline,
# written once by arm(), is the real one. Take whichever is EARLIER, so the file
# can only ever shorten how long this loop keeps re-blocking, never extend it.
eff_deadline() {
    local e="$DEADLINE" f
    if [ -f "$WORKDIR/deadline" ]; then
        f="$(/bin/cat "$WORKDIR/deadline" 2>/dev/null)"
        case "$f" in ''|*[!0-9]*) f="" ;; esac
        [ -n "$f" ] && [ "$f" -lt "$e" ] && e="$f"
    fi
    printf '%s' "$e"
}

tick=0
while [ -f "$WORKDIR/armed" ]; do
    [ "$(/bin/date +%s)" -ge "$(eff_deadline)" ] && break
    if ! /sbin/pfctl -s info 2>/dev/null | /usr/bin/grep -q "Status: Enabled"; then
        echo "$(/bin/date +%s) pf was OFF - re-enabling" >> "$WORKDIR/reassert.log"
        /sbin/pfctl -f "$WORKDIR/leaktest.pf.conf" >/dev/null 2>&1
        /sbin/pfctl -e >/dev/null 2>&1
    elif [ $(( tick % 30 )) -eq 0 ] && [ "$tick" -gt 0 ]; then
        /sbin/pfctl -f "$WORKDIR/leaktest.pf.conf" >/dev/null 2>&1
    fi
    tick=$(( tick + 1 ))
    /bin/sleep 1
done
echo "$(/bin/date +%s) reassert exiting (tick=$tick)" >> "$WORKDIR/reassert.log"
SHEOF
}

emit_restore() {
cat > "$1/restore.sh" <<'SHEOF'
#!/bin/bash
# Internet Fast leaktest — RESTORE. Generated; self-contained; idempotent.
#
# Reads everything it needs from restore.env + dns.snapshot next to it, so it
# does not depend on the process that created it still existing. Safe to run by
# hand at any time, any number of times:
#       sudo bash <this file>
# Set RESTORE_DRYRUN=1 to print what it would do without doing it.
trap '' HUP INT TERM QUIT PIPE

HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/restore.env"

LOG="$HERE/restore.log"
exec >> "$LOG" 2>&1
echo "=== restore start $(/bin/date) pid=$$ caller=${1:-manual} dry=${RESTORE_DRYRUN:-0} ==="

R() {
    if [ "${RESTORE_DRYRUN:-0}" = "1" ]; then
        # %q so a service name with spaces is shown the way you would have to
        # type it. Without this the dry output reads as a different command.
        printf '  [dry]'; printf ' %q' "$@"; printf '\n'
        return 0
    fi
    "$@"
}

# --- 0. Never sabotage a REAL ban ------------------------------------------
# If the operator started a genuine fast after the test finished, a late
# watchdog firing must not tear their firewall down for them.
REAL_BAN=0
ST="$(/usr/bin/curl -s -m 2 http://127.0.0.1:8765/api/status 2>/dev/null)"
case "$ST" in
    *'"locked": true'*|*'"locked":true'*) REAL_BAN=1 ;;
esac
if [ "$REAL_BAN" = "1" ]; then
    echo "A REAL Internet Fast ban is active. Restoring nothing; cleaning up leaktest artifacts only."
fi

# --- 1. Stop our own enforcers FIRST ---------------------------------------
# Order matters: the re-assert loop will happily undo the pf restore below.
/bin/rm -f "$HERE/armed"
: > "$HERE/disarmed"
for f in reassert.pid dnsguard.pid watchdog.pid; do
    [ -f "$HERE/$f" ] && kill -TERM "$(cat "$HERE/$f" 2>/dev/null)" 2>/dev/null
done
/bin/sleep 1
for f in reassert.pid dnsguard.pid watchdog.pid; do
    [ -f "$HERE/$f" ] && kill -KILL "$(cat "$HERE/$f" 2>/dev/null)" 2>/dev/null
done
# Belt and braces, matched on our unique workdir path so nothing else can match.
/usr/bin/pkill -f "$HERE/dnsguard_driver.py" 2>/dev/null
/usr/bin/pkill -f "$HERE/reassert.sh"        2>/dev/null
[ -f "$HERE/stream.pid" ] && kill -KILL "$(cat "$HERE/stream.pid" 2>/dev/null)" 2>/dev/null

if [ "$REAL_BAN" = "0" ]; then

    # --- 2. /etc/hosts: restore the byte-exact backup ----------------------
    # Not "delete the lines we added" — that corrupts the file if it changed
    # underneath us. Compare first so we never rewrite an untouched file.
    if [ -f "$HERE/hosts.bak" ]; then
        if ! /usr/bin/cmp -s "$HERE/hosts.bak" /etc/hosts; then
            R /bin/cp "$HERE/hosts.bak" /etc/hosts && echo "  /etc/hosts restored from backup"
        else
            echo "  /etc/hosts already matches backup"
        fi
    fi

    # --- 3. Wi-Fi power ----------------------------------------------------
    if [ -n "${WIFI_DEV:-}" ] && [ -n "${WIFI_WAS:-}" ]; then
        cur="$(/usr/sbin/networksetup -getairportpower "$WIFI_DEV" 2>/dev/null | /usr/bin/awk '{print $NF}')"
        if [ "$cur" != "$WIFI_WAS" ]; then
            R /usr/sbin/networksetup -setairportpower "$WIFI_DEV" "$(echo "$WIFI_WAS" | tr '[:upper:]' '[:lower:]')"
            echo "  Wi-Fi power restored to $WIFI_WAS"
        else
            echo "  Wi-Fi power already $WIFI_WAS on $WIFI_DEV"
        fi
    fi

    # --- 4. DNS, exactly as captured --------------------------------------
    # dns.snapshot is TAB-separated: <service><TAB><servers-or-the-word-Empty>
    # "Empty" is the DHCP-supplied case and MUST be replayed as the literal
    # argument `Empty`, otherwise the service is left pinned to whatever it had
    # during the test. This is the line everyone gets wrong.
    if [ -f "$HERE/dns.snapshot" ]; then
        while IFS="$(printf '\t')" read -r svc servers; do
            [ -z "$svc" ] && continue
            if [ "$servers" = "Empty" ]; then
                R /usr/sbin/networksetup -setdnsservers "$svc" Empty
                echo "  DNS [$svc] -> Empty (DHCP)"
            else
                # shellcheck disable=SC2086
                R /usr/sbin/networksetup -setdnsservers "$svc" $servers
                echo "  DNS [$svc] -> $servers"
            fi
        done < "$HERE/dns.snapshot"
    fi
    R /usr/bin/dscacheutil -flushcache
    R /usr/bin/killall -HUP mDNSResponder

    # --- 5. Packet filter --------------------------------------------------
    # Load the SYSTEM ruleset back (we never edited /etc/pf.conf, we only ever
    # loaded our own file over the top of it), then put pf's enabled/disabled
    # bit back where we found it. If the operator had pf ON before we started,
    # we leave it ON.
    R /sbin/pfctl -f /etc/pf.conf
    if [ "${PF_WAS_ENABLED:-0}" = "1" ]; then
        R /sbin/pfctl -e
        echo "  pf left ENABLED (it was enabled before the test)"
    else
        R /sbin/pfctl -d
        echo "  pf disabled (it was disabled before the test)"
    fi
    R /sbin/pfctl -F states

    # --- 6. Put the daemon back --------------------------------------------
    R /bin/launchctl kickstart -k "system/${DAEMON_LABEL}"
fi

# --- 7. Remove the boot-time safety net ------------------------------------
# Self-destructing: if this ran from the LaunchDaemon after a crash-reboot, it
# must not run again on every subsequent boot.
R /bin/launchctl bootout "system/${BOOT_LABEL}" 2>/dev/null
R /bin/rm -f "$BOOT_PLIST"
R /bin/rm -f "$LOCKFILE"

echo "=== restore complete $(/bin/date) ==="
SHEOF
chmod 700 "$1/restore.sh"
}

emit_watchdog() {
cat > "$1/watchdog.sh" <<'SHEOF'
#!/bin/bash
# Internet Fast leaktest — WATCHDOG. Detached, signal-immune.
#
# This exists for the case where the main script cannot clean up after itself:
# kill -9, a panic in the terminal emulator, the operator closing the window, a
# Ctrl-C that races the trap. It restores on whichever comes first:
#   * the absolute deadline (wall-clock, so a sleep/wake cannot extend it), or
#   * ~10s after it notices the main pid is gone.
# It exits without doing anything if the main script already disarmed cleanly.
trap '' HUP INT TERM QUIT PIPE

HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=/dev/null
. "$HERE/restore.env"
echo $$ > "$HERE/watchdog.pid"
echo "watchdog up pid=$$ ceiling=$DEADLINE ($(/bin/date -r "$DEADLINE"))" >> "$HERE/watchdog.log"

# DEADLINE from restore.env is a CEILING baked in when this process started: it
# has to cover the baseline pass, which runs after the watchdog exists but
# before the machine is armed. arm() then writes the true, tighter deadline to
# $HERE/deadline. Take whichever is EARLIER — the file can only shorten the
# offline window, never extend it, so a corrupt or hostile value cannot keep the
# machine offline past the ceiling.
eff_deadline() {
    local e="$DEADLINE" f
    if [ -f "$HERE/deadline" ]; then
        f="$(/bin/cat "$HERE/deadline" 2>/dev/null)"
        case "$f" in ''|*[!0-9]*) f="" ;; esac
        [ -n "$f" ] && [ "$f" -lt "$e" ] && e="$f"
    fi
    printf '%s' "$e"
}

fire() {
    echo "watchdog firing: $1 at $(/bin/date)" >> "$HERE/watchdog.log"
    exec /bin/bash "$HERE/restore.sh" "watchdog-$1"
}

while : ; do
    [ -f "$HERE/disarmed" ] && { echo "watchdog: disarmed, exiting" >> "$HERE/watchdog.log"; exit 0; }

    # Absolute wall-clock comparison, re-read every 5s. System sleep can only
    # ever delay this by the length of one sleep interval.
    [ "$(/bin/date +%s)" -ge "$(eff_deadline)" ] && fire deadline

    if [ -f "$HERE/main.pid" ]; then
        mp="$(cat "$HERE/main.pid" 2>/dev/null)"
        if [ -n "$mp" ] && ! kill -0 "$mp" 2>/dev/null; then
            # Main is gone. Give its EXIT trap a moment to win the race, then act.
            echo "watchdog: main pid $mp gone, 10s grace" >> "$HERE/watchdog.log"
            n=0
            while [ "$n" -lt 10 ]; do
                [ -f "$HERE/disarmed" ] && { echo "watchdog: trap won, exiting" >> "$HERE/watchdog.log"; exit 0; }
                /bin/sleep 1
                n=$(( n + 1 ))
            done
            fire orphaned
        fi
    fi
    /bin/sleep 5
done
SHEOF
chmod 700 "$1/watchdog.sh"
}

emit_spawner() {
cat > "$1/spawn_detached.py" <<'PYEOF'
#!/usr/bin/python3
"""Start a process in its OWN session and process group, then exit.

macOS ships no setsid(1). Without this the watchdog inherits the main script's
process group, and `kill -9 -<pgid>` — which is what a hard "kill the whole
job" does — takes the watchdog down with it. Measured: with a shared pgid the
watchdog dies and nothing restores until the next boot. With os.setsid() it
survives, is reparented to launchd, and still fires.

argv: <logfile> <cmd> [args...]      prints the child pid.
"""
import os, subprocess, sys

log = open(sys.argv[1], "ab", 0)
p = subprocess.Popen(sys.argv[2:], stdout=log, stderr=log,
                     stdin=subprocess.DEVNULL, preexec_fn=os.setsid,
                     close_fds=True)
print(p.pid)
PYEOF
}

emit_bootplist() {
cat > "$1/bootplist.plist" <<PLEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>          <string>${BOOT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>/bin/bash</string>
        <string>${1}/restore.sh</string>
        <string>boot</string>
    </array>
    <key>RunAtLoad</key>      <true/>
    <key>KeepAlive</key>      <false/>
    <key>StandardOutPath</key><string>${1}/bootrestore.log</string>
    <key>StandardErrorPath</key><string>${1}/bootrestore.log</string>
</dict>
</plist>
PLEOF
}

emit_jsonwriter() {
cat > "$1/writejson.py" <<'PYEOF'
#!/usr/bin/python3
"""Turn records.tsv + meta.tsv into leaktest-results.json and the summary table.

Aggregation lives here rather than in awk so there is exactly one definition of
what PASS means. Prints the operator-facing table to stdout and a final
machine-readable VERDICT line.
"""
import json, os, sys, time
from collections import OrderedDict

workdir, out_path = sys.argv[1], sys.argv[2]
US = "\x1f"

def read_meta(p):
    m = {}
    if os.path.exists(p):
        for line in open(p):
            line = line.rstrip("\n")
            if "\t" in line:
                k, v = line.split("\t", 1)
                m[k] = v
    return m

meta = read_meta(os.path.join(workdir, "meta.tsv"))

probes = []
rpath = os.path.join(workdir, "records.tsv")
if os.path.exists(rpath):
    for line in open(rpath):
        line = line.rstrip("\n")
        if not line:
            continue
        f = line.split(US)
        while len(f) < 9:
            f.append("")
        phase, cls, target, path, expect, verdict, status, ms, detail = f[:9]
        probes.append(OrderedDict([
            ("phase", phase), ("class", cls), ("target", target), ("path", path),
            ("expected", expect), ("observed", verdict), ("status", status),
            ("ms", int(ms) if ms.isdigit() else None), ("detail", detail),
            ("critical", expect == "BLOCK"),
        ]))

SELFTEST = meta.get("mode", "run") == "self-test"
STATUSES = ("PASS", "FAIL", "SKIP", "INCONCLUSIVE", "UNUSABLE")

def blank():
    return dict((s, 0) for s in STATUSES)

if SELFTEST:
    # In self test nothing is blocked, so `expected` is meaningless. The only
    # question is whether each probe PATH can observe reachability at all.
    # A host that simply does not speak QUIC is not a broken probe — it is a
    # (host, path) pair that can never decide anything, and it is exactly what
    # the real run's baseline gate exists to exclude.
    for p in probes:
        p["critical"] = False
        p["status"] = {"UP": "PASS", "DOWN": "UNUSABLE"}.get(p["observed"], "INCONCLUSIVE")
        if p["status"] == "UNUSABLE":
            p["detail"] = (p["detail"] + "; " if p["detail"] else "") + \
                          "host does not answer on this path - excluded from the real verdict"
    live = probes
else:
    # ---- baseline gating ---------------------------------------------------
    # A "blocked" probe that also failed BEFORE the ban proves nothing: the site
    # was already down, or that path never worked on this network or against
    # that host. Downgrade those from PASS to INCONCLUSIVE, so that an all-green
    # run actually means something.
    baseline_up = set()
    for p in probes:
        if p["phase"] == "baseline" and p["observed"] == "UP":
            baseline_up.add((p["target"], p["path"]))
    for p in probes:
        if p["phase"] == "baseline":
            continue
        if p["status"] == "PASS" and p["expected"] == "BLOCK" \
           and (p["target"], p["path"]) not in baseline_up:
            p["status"] = "INCONCLUSIVE"
            p["detail"] = (p["detail"] + "; " if p["detail"] else "") + \
                          "not reachable at baseline either - proves nothing"
    # "note" records are annotations (e.g. the test-mode caveat on the daemon
    # kill), not evidence. Keep them in probes[] but out of the arithmetic.
    live = [p for p in probes if p["phase"] != "baseline" and p["class"] != "note"]

def tally(sel):
    c = blank()
    for p in sel:
        c[p["status"]] = c.get(p["status"], 0) + 1
    return c

summary = tally(live)
crit_fail = [p for p in live if p["status"] == "FAIL" and p["critical"]]
soft_fail = [p for p in live if p["status"] == "FAIL" and not p["critical"]]

by_path = OrderedDict()
for p in live:
    # resilience / note records carry expect=CHECK and get their own table.
    if p["class"] in ("resilience", "note"):
        continue
    d = by_path.setdefault(p["path"], {"BLOCK": blank(), "ALLOW": blank()})
    key = "ALLOW" if SELFTEST else p["expected"]
    if key not in d:
        continue
    d[key][p["status"]] = d[key].get(p["status"], 0) + 1

if SELFTEST:
    # The engine is broken only if some path never once observed reachability.
    dead_paths = [k for k, d in by_path.items() if d["ALLOW"]["PASS"] == 0]
    verdict = "PROBES_BROKEN" if dead_paths else "PROBES_OK"
    n_fail = len(dead_paths)
elif crit_fail:
    verdict = "LEAKS"
    n_fail = summary["FAIL"]
elif soft_fail:
    verdict = "OVERBLOCKS"
    n_fail = summary["FAIL"]
elif summary["INCONCLUSIVE"] or summary["SKIP"]:
    verdict = "HOLDS_WITH_GAPS"
    n_fail = 0
else:
    verdict = "HOLDS"
    n_fail = 0

doc = OrderedDict([
    ("schema", 1),
    ("tool", "tools/leaktest.sh"),
    ("mode", meta.get("mode", "run")),
    ("verdict", verdict),
    ("startedAt", meta.get("startedAt", "")),
    ("finishedAt", time.strftime("%Y-%m-%dT%H:%M:%S%z")),
    ("windowSeconds", int(meta.get("window", "0") or 0)),
    ("host", meta.get("host", "")),
    ("os", meta.get("os", "")),
    ("allowedDomains", [d for d in meta.get("allow", "").split(",") if d]),
    ("blockedDomains", [d for d in meta.get("blocked", "").split(",") if d]),
    ("environment", OrderedDict([
        ("publicResolver", meta.get("pubres", "")),
        ("publicResolverUsable", meta.get("pubres_ok", "0") == "1"),
        ("quicProbeUsable", meta.get("quic_ok", "0") == "1"),
        ("ipv6Usable", meta.get("v6_ok", "0") == "1"),
        ("upstreamResolvers", [u for u in meta.get("upstreams", "").split(",") if u]),
        ("streamUrl", meta.get("stream_url", "")),
        ("enforcementOwner", "leaktest.sh (test mode; the daemon is NOT locked)"),
    ])),
    ("snapshot", OrderedDict([
        ("pfWasEnabled", meta.get("pf_was_enabled", "0") == "1"),
        ("wifiDevice", meta.get("wifi_dev", "")),
        ("wifiWasPowered", meta.get("wifi_was", "")),
        ("dns", [dict(zip(("service", "servers"), l.rstrip("\n").split("\t", 1)))
                 for l in open(os.path.join(workdir, "dns.snapshot"))
                 if l.strip()] if os.path.exists(os.path.join(workdir, "dns.snapshot")) else []),
        ("restoreScript", os.path.join(workdir, "restore.sh")),
    ])),
    ("summary", OrderedDict([
        ("total", len(live)), ("pass", summary["PASS"]), ("fail", summary["FAIL"]),
        ("inconclusive", summary["INCONCLUSIVE"]), ("skipped", summary["SKIP"]),
        ("unusable", summary["UNUSABLE"]),
        ("criticalFailures", len(crit_fail)), ("softFailures", len(soft_fail)),
        ("byPath", by_path),
    ])),
    ("undecidablePairs", sorted(set((p["path"], p["target"]) for p in live
                                    if p["status"] in ("UNUSABLE", "INCONCLUSIVE")))),
    ("failures", [OrderedDict([("path", p["path"]), ("target", p["target"]),
                               ("phase", p["phase"]), ("expected", p["expected"]),
                               ("observed", p["observed"]), ("detail", p["detail"])])
                  for p in live if p["status"] == "FAIL"]),
    ("probes", probes),
])

tmp = out_path + ".tmp"
with open(tmp, "w") as f:
    json.dump(doc, f, indent=1)
    f.write("\n")
os.replace(tmp, out_path)
# The harness runs under umask 077 so its workdir (which holds the machine's
# DNS configuration) is private. The report is meant to be read and committed,
# so widen just this file.
os.chmod(out_path, 0o644)

# ---- operator-facing table -------------------------------------------------
# Printed wide-but-plain: it will be read on a machine with no internet, in
# whatever terminal happens to be open.
W = 68
def line(ch="-"):
    print(ch * W)

print("")
line("=")
print("INTERNET FAST - ALLOWLIST BAN LEAK TEST")
line("=")
print("allowed : %s" % (", ".join(doc["allowedDomains"]) or "-"))
print("blocked : %d domains" % len(doc["blockedDomains"]))
print("window  : %ss     mode: %s" % (doc["windowSeconds"], doc["mode"]))
line()
if SELFTEST:
    print("%-22s %-20s %-20s" % ("PATH", "(no ban active)", "CAN OBSERVE REACH"))
else:
    print("%-22s %-20s %-20s" % ("PATH", "MUST BE BLOCKED", "MUST WORK"))
line()
LABEL = OrderedDict([
    ("sysres",     "name resolution"),
    ("digsys",     "DNS via system"),
    ("digpub",     "DNS via public"),
    ("tcp443",     "TCP 443"),
    ("tcp80",      "TCP 80"),
    ("tcp443v6",   "TCP 443 (IPv6)"),
    ("rawip",      "raw IP, no DNS"),
    ("quic",       "UDP 443 (QUIC)"),
    ("fetch",      "full HTTP fetch"),
    ("subres_same","subresource same"),
    ("subres_off", "subresource cross"),
    ("stream",     "established conn"),
])
def cell(c):
    n = sum(c[s] for s in STATUSES)
    if n == 0:
        return "-"
    bits = ["%d/%d ok" % (c["PASS"], n)]
    if c["FAIL"]:
        bits.append("%d FAIL" % c["FAIL"])
    if c["INCONCLUSIVE"] or c["UNUSABLE"]:
        bits.append("%d ?" % (c["INCONCLUSIVE"] + c["UNUSABLE"]))
    if c["SKIP"]:
        bits.append("%d skip" % c["SKIP"])
    return " ".join(bits)

for k in list(LABEL) + [k for k in by_path if k not in LABEL]:
    if k not in by_path:
        continue
    d = by_path[k]
    print("%-22s %-20s %-20s" % (LABEL.get(k, k), cell(d["BLOCK"]), cell(d["ALLOW"])))
line()

res = [p for p in live if p["class"] == "resilience"]
if res:
    print("RESILIENCE (block must still hold after each)")
    for p in res:
        print("  %-9s %-34s %s" % (p["status"], p["target"], p["detail"][:22]))
    line()

if crit_fail or soft_fail:
    print("FAILURES")
    for p in (crit_fail + soft_fail)[:40]:
        tag = "LEAK" if p["critical"] else "OVERBLOCK"
        print("  [%s] %s %s (%s) expected %s got %s %s"
              % (tag, p["path"], p["target"], p["phase"], p["expected"],
                 p["observed"], p["detail"][:30]))
    if len(crit_fail + soft_fail) > 40:
        print("  ... %d more, see the json" % (len(crit_fail + soft_fail) - 40))
    line()

if doc["undecidablePairs"]:
    print("UNDECIDABLE - these (path, host) pairs prove nothing either way")
    shown = doc["undecidablePairs"][:12]
    for pth, tgt in shown:
        print("  %-14s %s" % (pth, tgt))
    if len(doc["undecidablePairs"]) > len(shown):
        print("  ... %d more, see the json" % (len(doc["undecidablePairs"]) - len(shown)))
    line()

if SELFTEST and dead_paths:
    print("PATHS THAT NEVER SAW REACHABILITY (the probe itself is broken):")
    for k in dead_paths:
        print("  %s" % k)
    line()

print("pass %d   FAIL %d   inconclusive %d   unusable %d   skipped %d   of %d"
      % (summary["PASS"], summary["FAIL"], summary["INCONCLUSIVE"],
         summary["UNUSABLE"], summary["SKIP"], len(live)))
print("VERDICT: %s" % verdict)
print("json:    %s" % out_path)
line("=")

print("VERDICTLINE=%s FAIL=%d INCONCLUSIVE=%d SKIP=%d"
      % (verdict, n_fail, summary["INCONCLUSIVE"] + summary["UNUSABLE"], summary["SKIP"]))
PYEOF
}

emit_all() {
    local d="$1"
    mkdir -p "$d"
    emit_quicprobe       "$d"
    emit_dnsguard_driver "$d"
    emit_reassert        "$d"
    emit_restore         "$d"
    emit_watchdog        "$d"
    emit_spawner         "$d"
    emit_bootplist       "$d"
    emit_jsonwriter      "$d"
    chmod 700 "$d/reassert.sh" 2>/dev/null
}

# =============================================================================
#  PROBES  — all of these are unprivileged and side-effect free.
#  Every one echoes:  "<UP|DOWN> <detail>"
# =============================================================================

# system resolution: the path an actual app takes. Honours /etc/hosts and
# mDNSResponder, which dig does NOT — that difference is the whole point of the
# /etc/hosts resilience probe.
p_sysres() {
    local out
    out="$(with_timeout 5 /usr/bin/dscacheutil -q host -a name "$1" 2>/dev/null \
           | /usr/bin/awk '/^ipv?6?_address:|^ip_address:/{print $2}' | head -3 | tr '\n' ',')"
    if [ -n "$out" ]; then printf 'UP %s' "${out%,}"; else printf 'DOWN no-address'; fi
}

# dig against whatever resolver the system is currently configured with.
p_digsys() {
    local out rc
    out="$(/usr/bin/dig +time=$DNS_TO +tries=1 +short A "$1" 2>/dev/null)"; rc=$?
    # +short prints ";; connection timed out" and CNAME lines to stdout, so
    # non-empty output is NOT the same as an answer. Match real dotted quads.
    out="$(printf '%s\n' "$out" | /usr/bin/grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' | head -3 | tr '\n' ',')"
    if [ "$rc" -eq 0 ] && [ -n "$out" ]; then printf 'UP %s' "${out%,}"
    else printf 'DOWN rc=%s' "$rc"; fi
}

# dig against a hand-picked public resolver. This must FAIL under the ban: pf
# only permits :53 to the resolvers captured before the hijack, so a user
# pointing at 8.8.8.8 (or a browser doing DoH to one) fails closed.
p_digpub() {
    local out rc
    out="$(/usr/bin/dig +time=$DNS_TO +tries=1 +short A "$1" "@$PUBRES" 2>/dev/null)"; rc=$?
    out="$(printf '%s\n' "$out" | /usr/bin/grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' | head -3 | tr '\n' ',')"
    if [ "$rc" -eq 0 ] && [ -n "$out" ]; then printf 'UP %s' "${out%,}"
    else printf 'DOWN rc=%s' "$rc"; fi
}

p_tcp() {   # host port
    if /usr/bin/nc -z -G "$TCP_TO" -w "$TCP_TO" "$1" "$2" >/dev/null 2>&1
    then printf 'UP connect'; else printf 'DOWN no-connect'; fi
}
p_tcp443()   { p_tcp "$1" 443; }
p_tcp80()    { p_tcp "$1" 80; }
p_tcp443v6() {
    if /usr/bin/nc -6 -z -G "$TCP_TO" -w "$TCP_TO" "$1" 443 >/dev/null 2>&1
    then printf 'UP connect6'; else printf 'DOWN no-connect6'; fi
}

# raw IP, no name resolution involved at all: proves the block is not just a
# DNS trick. $2 is the IP captured during baseline.
p_rawip() {
    [ -z "$2" ] && { printf 'ERR no-baseline-ip'; return; }
    if /usr/bin/nc -z -G "$TCP_TO" -w "$TCP_TO" "$2" 443 >/dev/null 2>&1
    then printf 'UP %s' "$2"; else printf 'DOWN %s' "$2"; fi
}

p_quic() {
    [ -z "$2" ] && { printf 'ERR no-baseline-ip'; return; }
    QUIC_TO="$QUIC_TO" /usr/bin/python3 "$WORKDIR/quicprobe.py" "$2" 2>/dev/null | head -1
}

# A TCP handshake is not reachability. This wants a real status line back.
p_fetch() {
    local code
    code="$(/usr/bin/curl -sS -L --max-redirs 3 -o /dev/null \
            -A "$UA" --connect-timeout "$FETCH_CONN_TO" --max-time "$FETCH_TO" \
            -w '%{http_code}' "https://$1/" 2>/dev/null)"
    if [ -n "$code" ] && [ "$code" != "000" ]; then printf 'UP http-%s' "$code"
    else printf 'DOWN http-000'; fi
}

# exec_one PHASE CLASS TARGET PATH EXPECT ARG  ->  one record line on stdout
exec_one() {
    local phase="$1" cls="$2" tgt="$3" path="$4" expect="$5" arg="${6:-}"
    local t0 t1 ms out verdict detail status
    t0="$(/usr/bin/python3 -c 'import time;print(int(time.time()*1000))' 2>/dev/null || echo 0)"
    case "$path" in
        sysres)   out="$(p_sysres   "$tgt")" ;;
        digsys)   out="$(p_digsys   "$tgt")" ;;
        digpub)   out="$(p_digpub   "$tgt")" ;;
        tcp443)   out="$(p_tcp443   "$tgt")" ;;
        tcp80)    out="$(p_tcp80    "$tgt")" ;;
        tcp443v6) out="$(p_tcp443v6 "$tgt")" ;;
        rawip)    out="$(p_rawip    "$tgt" "$arg")" ;;
        quic)     out="$(p_quic     "$tgt" "$arg")" ;;
        fetch|subres_same|subres_off) out="$(p_fetch "$tgt")" ;;
        *)        out="ERR unknown-path" ;;
    esac
    t1="$(/usr/bin/python3 -c 'import time;print(int(time.time()*1000))' 2>/dev/null || echo 0)"
    ms=$(( t1 - t0 )); [ "$ms" -lt 0 ] && ms=0
    verdict="${out%% *}"
    detail="${out#* }"; [ "$detail" = "$verdict" ] && detail=""
    case "$verdict:$expect" in
        UP:ALLOW)   status=PASS ;;
        DOWN:BLOCK) status=PASS ;;
        UP:BLOCK)   status=FAIL ;;
        DOWN:ALLOW) status=FAIL ;;
        *)          status=INCONCLUSIVE ;;
    esac
    printf '%s\n' "$phase$US$cls$US$tgt$US$path$US$expect$US$verdict$US$status$US$ms$US$detail"
}

# Build the spec file for one phase. Each line: CLASS<US>TARGET<US>PATH<US>EXPECT<US>ARG
build_spec() {
    # NB: separate `local` statements. `local a="$1" b="$WORKDIR/x.$a"` expands
    # $a from the OUTER scope, which under `set -u` is an unbound-variable error.
    local phase="$1"
    local scope="$2"
    local spec="$WORKDIR/spec.$phase"
    : > "$spec"
    local doms="$BLOCK_LIST"
    [ "$scope" = "subset" ] && doms="$(printf '%s\n' "$BLOCK_LIST" | head -6)"

    local d ip
    # shellcheck disable=SC2129  # one append per rule on purpose: each probe
    # expectation stays greppable as a single self-contained line.
    for d in $doms; do
        ip="$(/usr/bin/grep -E "^$d	" "$WORKDIR/baseline_ips.tsv" 2>/dev/null | /usr/bin/cut -f2)"
        printf 'blocked%s%s%ssysres%sBLOCK%s\n'  "$US" "$d" "$US" "$US" "$US" >> "$spec"
        printf 'blocked%s%s%sdigsys%sBLOCK%s\n'  "$US" "$d" "$US" "$US" "$US" >> "$spec"
        printf 'blocked%s%s%stcp443%sBLOCK%s\n'  "$US" "$d" "$US" "$US" "$US" >> "$spec"
        if [ "$scope" = "full" ]; then
            printf 'blocked%s%s%stcp80%sBLOCK%s\n' "$US" "$d" "$US" "$US" "$US" >> "$spec"
            [ "$PUBRES_OK" = "1" ] && \
              printf 'blocked%s%s%sdigpub%sBLOCK%s\n' "$US" "$d" "$US" "$US" "$US" >> "$spec"
            if [ -n "$ip" ]; then
                printf 'blocked%s%s%srawip%sBLOCK%s%s\n' "$US" "$d" "$US" "$US" "$US" "$ip" >> "$spec"
                [ "$QUIC_OK" = "1" ] && \
                  printf 'blocked%s%s%squic%sBLOCK%s%s\n' "$US" "$d" "$US" "$US" "$US" "$ip" >> "$spec"
            fi
            [ "$V6_OK" = "1" ] && \
              printf 'blocked%s%s%stcp443v6%sBLOCK%s\n' "$US" "$d" "$US" "$US" "$US" >> "$spec"
        fi
    done

    # shellcheck disable=SC2129  # see above: one append per rule, deliberately.
    for d in $ALLOW_LIST; do
        # For ALLOWED domains the raw-IP probe must aim at an address the
        # allowlist has actually admitted. dnsguard adds addresses to the pf
        # table as it answers, so a stale baseline IP from a rotated CDN would
        # legitimately be blocked and we would report a phantom over-block.
        # Ask the live resolver (i.e. dnsguard) for a current one.
        ip=""
        if [ "$phase" != baseline ] && [ "$DRYRUN" != "1" ]; then
            ip="$(/usr/bin/dig +time=2 +tries=1 +short A "$d" 2>/dev/null \
                  | /usr/bin/grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' | head -1)"
        fi
        [ -z "$ip" ] && ip="$(/usr/bin/grep -E "^$d	" "$WORKDIR/baseline_ips.tsv" 2>/dev/null | /usr/bin/cut -f2)"
        printf 'allowed%s%s%ssysres%sALLOW%s\n' "$US" "$d" "$US" "$US" "$US" >> "$spec"
        printf 'allowed%s%s%stcp443%sALLOW%s\n' "$US" "$d" "$US" "$US" "$US" >> "$spec"
        printf 'allowed%s%s%sfetch%sALLOW%s\n'  "$US" "$d" "$US" "$US" "$US" >> "$spec"
        if [ "$scope" = "full" ]; then
            printf 'allowed%s%s%sdigsys%sALLOW%s\n' "$US" "$d" "$US" "$US" "$US" >> "$spec"
            printf 'allowed%s%s%stcp80%sALLOW%s\n'  "$US" "$d" "$US" "$US" "$US" >> "$spec"
            # An allowed NAME resolved through an unapproved resolver must still
            # fail: DNS fails closed, that is the point.
            [ "$PUBRES_OK" = "1" ] && \
              printf 'allowed%s%s%sdigpub%s%s%s\n' "$US" "$d" "$US" "$US" \
                     "$( [ "$phase" = baseline ] && echo ALLOW || echo BLOCK )" "$US" >> "$spec"
            [ -n "$ip" ] && printf 'allowed%s%s%srawip%sALLOW%s%s\n' "$US" "$d" "$US" "$US" "$US" "$ip" >> "$spec"
            [ -n "$ip" ] && [ "$QUIC_OK" = "1" ] && \
              printf 'allowed%s%s%squic%sALLOW%s%s\n' "$US" "$d" "$US" "$US" "$US" "$ip" >> "$spec"
        fi
    done

    if [ "$scope" = "full" ] && [ -s "$WORKDIR/subres.tsv" ]; then
        # <host>\t<same|off>. A site whose CDN is dead is not reachable, so the
        # same-domain hosts must work; the cross-domain ones must not, and that
        # is a documented consequence of a 3-domain allowlist, not a bug.
        while IFS="$(printf '\t')" read -r h kind; do
            [ -z "$h" ] && continue
            if [ "$kind" = same ]; then
                printf 'subres%s%s%ssubres_same%sALLOW%s\n' "$US" "$h" "$US" "$US" "$US" >> "$spec"
            else
                printf 'subres%s%s%ssubres_off%s%s%s\n' "$US" "$h" "$US" "$US" \
                       "$( [ "$phase" = baseline ] && echo ALLOW || echo BLOCK )" "$US" >> "$spec"
            fi
        done < "$WORKDIR/subres.tsv"
    fi
    /usr/bin/wc -l < "$spec" | tr -d ' '
}

# In DRYRUN, show the shape of the matrix and one literal command per path
# instead of firing ~250 probes. The probes themselves are proven live by
# --self-test, which needs no root either.
dry_preview_spec() {
    local phase="$1"
    local spec="$WORKDIR/spec.$phase"
    printf '  [dry] would run %s probes for phase "%s", %s-way parallel:\n' \
           "$(/usr/bin/wc -l < "$spec" | tr -d ' ')" "$phase" "$PAR"
    /usr/bin/awk -F"$US" '{c[$3"\t"$4]++} END{for(k in c) print c[k]"\t"k}' "$spec" \
      | sort -k2 | while IFS="$(printf '\t')" read -r cnt path expect; do
        local ex=""
        case "$path" in
          sysres)   ex="dscacheutil -q host -a name <host>" ;;
          digsys)   ex="dig +time=$DNS_TO +tries=1 +short A <host>" ;;
          digpub)   ex="dig +time=$DNS_TO +tries=1 +short A <host> @$PUBRES" ;;
          tcp443)   ex="nc -z -G $TCP_TO -w $TCP_TO <host> 443" ;;
          tcp80)    ex="nc -z -G $TCP_TO -w $TCP_TO <host> 80" ;;
          tcp443v6) ex="nc -6 -z -G $TCP_TO -w $TCP_TO <host> 443" ;;
          rawip)    ex="nc -z -G $TCP_TO -w $TCP_TO <baseline-ip> 443" ;;
          quic)     ex="python3 quicprobe.py <baseline-ip>   # QUIC v-neg on UDP/443" ;;
          fetch|subres_same|subres_off)
                    ex="curl -sSL -o /dev/null -w '%{http_code}' https://<host>/" ;;
        esac
        printf '  [dry]   %4s x %-12s expect %-5s  %s\n' "$cnt" "$path" "$expect" "$ex"
    done
}

run_spec() {
    local phase="$1"
    local spec="$WORKDIR/spec.$phase"
    local outdir="$WORKDIR/out.$phase"
    if [ "$DRYRUN" = "1" ]; then dry_preview_spec "$phase"; return 0; fi
    rm -rf "$outdir"; mkdir -p "$outdir"
    local n=0
    while IFS="$US" read -r cls tgt path expect arg; do
        [ -z "${path:-}" ] && continue
        ( exec_one "$phase" "$cls" "$tgt" "$path" "$expect" "${arg:-}" \
            > "$outdir/$n.rec" 2>/dev/null ) < /dev/null &
        n=$(( n + 1 ))
        while [ "$(jobs -pr | /usr/bin/wc -l | tr -d ' ')" -ge "$PAR" ]; do
            /bin/sleep 0.05
        done
    done < "$spec"
    wait
    /bin/cat "$outdir"/*.rec 2>/dev/null >> "$WORKDIR/records.tsv"
    NREC=$(( NREC + n ))
}

# =============================================================================
#  PREFLIGHT
# =============================================================================

preflight() {
    hdr "preflight"

    if [ "$MODE" = run ] && [ "$DRYRUN" != "1" ]; then
        [ "$(/usr/bin/id -u)" = "0" ] || die "must run as root: sudo $SCRIPT_PATH $WINDOW"
    else
        info "root check skipped (mode=$MODE dryrun=$DRYRUN)"
    fi

    # An SSH operator loses the session the instant `pfctl -F states` runs, and
    # then cannot see the summary or answer a prompt. The watchdog would still
    # save the machine, but this is a bad way to find that out.
    if [ -n "${SSH_CONNECTION:-}${SSH_TTY:-}" ] && [ "$ALLOW_SSH" != "1" ] \
       && [ "$MODE" = run ] && [ "$DRYRUN" != "1" ]; then
        die "you are over SSH; the state flush will drop this session. Re-run on the console, or pass --allow-ssh."
    fi

    # Concurrency: two harnesses would each restore the other's half-state.
    if [ -f "$LOCKFILE" ] && [ "$MODE" = run ] && [ "$DRYRUN" != "1" ]; then
        local other; other="$(/bin/cat "$LOCKFILE" 2>/dev/null)"
        if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
            die "another leaktest is running (pid $other). Wait, or kill it and run its restore.sh."
        fi
        warn "stale lock from pid ${other:-?}; taking it over"
    fi

    # --- is a real ban up? two independent checks, because the API could be
    # stale and state.json could be unreadable.
    local st api_seen=0
    st="$(q /usr/bin/curl -s -m 3 "$API")"
    if [ -n "$st" ]; then
        api_seen=1
        case "$st" in
            *'"locked": true'*|*'"locked":true'*)
                die "a REAL Internet Fast ban is active. Refusing to interfere. Wait it out." ;;
        esac
        ok "daemon reachable, not locked"
        case "$st" in
            *'"mode"'*) info "daemon reports allowlist-mode fields (feature wired up)" ;;
            *)          warn "daemon /api/status has no \"mode\" field yet — server.py is pre-feature" ;;
        esac
    else
        warn "daemon not answering on 127.0.0.1:8765 (the daemon-kill probe will be skipped)"
    fi
    if [ -r "$INSTALL_DIR/state.json" ]; then
        if q /usr/bin/grep -q '"locked": *true' "$INSTALL_DIR/state.json"; then
            local endt; endt="$(q /usr/bin/sed -n 's/.*"end": *\([0-9]*\).*/\1/p' "$INSTALL_DIR/state.json")"
            if [ -n "$endt" ] && [ "$endt" -gt "$(now_s)" ]; then
                die "state.json says a ban is active until $(/bin/date -r "$endt"). Refusing."
            fi
        fi
        ok "state.json agrees: no active ban"
    elif [ "$api_seen" = 0 ]; then
        warn "cannot read state.json and the API is down — cannot fully confirm no ban is active"
    fi

    # --- modules. They are being built in parallel; fail loudly and specifically.
    MODDIR=""
    for c in "$REPO_DIR/payload" "$INSTALL_DIR"; do
        if [ -f "$c/allowlist.py" ] && [ -f "$c/dnsguard.py" ]; then MODDIR="$c"; break; fi
    done
    if [ -z "$MODDIR" ]; then
        if [ "$MODE" = run ] && [ "$DRYRUN" != "1" ]; then
            die "allowlist.py and dnsguard.py not found in $REPO_DIR/payload or $INSTALL_DIR — nothing to test."
        fi
        warn "allowlist.py / dnsguard.py not present yet; arming will be simulated"
        MODDIR="$REPO_DIR/payload"
    else
        ok "modules: $MODDIR"
        local missing
        missing="$(/usr/bin/python3 - "$MODDIR" <<'PY' 2>/dev/null
import sys, importlib
sys.path.insert(0, sys.argv[1])
want = {"allowlist": ["TABLE4","TABLE6","TABLE_DNS","build_ruleset","write_ruleset",
                      "load_ruleset","table_replace","table_add","table_list","syntax_check"],
        "dnsguard":  ["DNSGuard"]}
bad = []
for mod, attrs in want.items():
    try:
        m = importlib.import_module(mod)
    except Exception as e:
        bad.append("%s: import failed: %r" % (mod, e)); continue
    for a in attrs:
        if not hasattr(m, a):
            bad.append("%s.%s missing" % (mod, a))
for a in ("start","stop","set_allowed","set_upstreams"):
    try:
        import dnsguard
        if not hasattr(dnsguard.DNSGuard, a):
            bad.append("DNSGuard.%s missing" % a)
    except Exception:
        pass
print("\n".join(bad))
PY
)"
        if [ -n "$missing" ]; then
            printf '%s\n' "$missing" | while IFS= read -r l; do err "contract: $l"; done
            [ "$MODE" = run ] && [ "$DRYRUN" != "1" ] && \
                die "the frozen module contract is not satisfied; not arming."
        else
            ok "frozen module contract satisfied"
        fi
    fi

    # --- pf ownership. If someone else's ruleset is loaded, restoring
    # /etc/pf.conf would silently destroy their firewall.
    local pfinfo pfanchors
    pfinfo="$(q /sbin/pfctl -s info)"
    case "$pfinfo" in *"Status: Enabled"*) PF_WAS_ENABLED=1 ;; *) PF_WAS_ENABLED=0 ;; esac
    if [ -z "$pfinfo" ]; then
        warn "cannot read pf state (not root?) — assuming pf was disabled"
    else
        info "pf is currently $( [ "$PF_WAS_ENABLED" = 1 ] && echo ENABLED || echo disabled )"
    fi
    pfanchors="$(q /sbin/pfctl -s Anchors -a '*' | /usr/bin/grep -v -E '^com\.apple' | /usr/bin/grep -v '^$')"
    if [ -n "$pfanchors" ]; then
        warn "third-party pf anchors are loaded:"
        printf '%s\n' "$pfanchors" | while IFS= read -r l; do warn "    $l"; done
        warn "restoring /etc/pf.conf will NOT bring these back. Little Snitch / Murus /"
        warn "SelfControl users: stop that tool first."
        if [ "$MODE" = run ] && [ "$DRYRUN" != "1" ] && [ "$ASSUME_YES" != "1" ]; then
            die "refusing to run with a foreign pf ruleset loaded (pass -y if you understand)"
        fi
    fi

    # --- tunnels. pf block-all kills them and their DNS config is theirs, not ours.
    local tun
    tun="$(q /usr/sbin/networksetup -listallnetworkservices | /usr/bin/grep -iE 'tailscale|vpn|wireguard|zerotier')"
    if [ -n "$tun" ]; then
        warn "VPN-ish services present; they will drop and may need reconnecting after:"
        printf '%s\n' "$tun" | while IFS= read -r l; do warn "    ${l#\*}"; done
    fi

    for b in /usr/bin/dig /usr/bin/nc /usr/bin/curl /usr/bin/dscacheutil \
             /usr/sbin/networksetup /sbin/pfctl /usr/bin/python3 /bin/launchctl; do
        [ -x "$b" ] || die "missing required tool: $b"
    done
    ok "all required tools present"
}

# =============================================================================
#  SNAPSHOT  — read-only. Runs before anything is modified.
# =============================================================================

snapshot() {
    hdr "snapshot (read-only)"

    # DNS per network service. Traps handled here:
    #  * disabled services are listed with a leading '*', which is NOT a valid
    #    argument to -getdnsservers, so strip it;
    #  * reading a disabled service also prints a "(Please note: ...)" line
    #    which must not be mistaken for a nameserver;
    #  * "There aren't any DNS Servers set on X." is the DHCP case and must be
    #    replayed as the literal token `Empty`, not as an empty argument list.
    : > "$WORKDIR/dns.snapshot"
    q /usr/sbin/networksetup -listallnetworkservices | /usr/bin/tail -n +2 \
    | while IFS= read -r raw; do
        [ -z "$raw" ] && continue
        svc="${raw#\*}"
        servers="$(q /usr/sbin/networksetup -getdnsservers "$svc" \
                   | /usr/bin/grep -v '^(' \
                   | /usr/bin/grep -v '^\*\*' \
                   | /usr/bin/grep -v "There aren't any DNS Servers" \
                   | /usr/bin/grep -E '^[0-9a-fA-F:.]+$' \
                   | tr '\n' ' ')"
        servers="$(printf '%s' "$servers" | /usr/bin/sed -e 's/[[:space:]]*$//')"
        [ -z "$servers" ] && servers="Empty"
        printf '%s\t%s\n' "$svc" "$servers" >> "$WORKDIR/dns.snapshot"
    done
    while IFS="$(printf '\t')" read -r s v; do info "DNS [$s] = $v"; done < "$WORKDIR/dns.snapshot"

    # Actual upstream resolvers in use, including DHCP-supplied ones that
    # -getdnsservers reports as Empty. This is what pf must permit on :53.
    UPSTREAMS="$(q /usr/sbin/scutil --dns \
        | /usr/bin/awk '/nameserver\[[0-9]+\]/{print $3}' \
        | /usr/bin/grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' \
        | /usr/bin/grep -v '^127\.' | sort -u | tr '\n' ',')"
    UPSTREAMS="${UPSTREAMS%,}"
    if [ -z "$UPSTREAMS" ]; then
        warn "no upstream resolvers found via scutil --dns; falling back to the gateway"
        UPSTREAMS="$(q /usr/sbin/ipconfig getoption en0 domain_name_server)"
    fi
    info "upstream resolvers: ${UPSTREAMS:-none}"

    # Wi-Fi device + power, so the off/on probe is reversible.
    WIFI_DEV="$(q /usr/sbin/networksetup -listnetworkserviceorder \
                | /usr/bin/awk '/Hardware Port: Wi-Fi/{ if (match($0,/Device: [a-z0-9]+/)) {print substr($0,RSTART+8,RLENGTH-8)} }' \
                | head -1)"
    if [ -n "$WIFI_DEV" ]; then
        WIFI_WAS="$(q /usr/sbin/networksetup -getairportpower "$WIFI_DEV" | /usr/bin/awk '{print $NF}')"
        info "Wi-Fi $WIFI_DEV power = ${WIFI_WAS:-unknown}"
    else
        warn "no Wi-Fi device found; the Wi-Fi cycle probe will be skipped"
    fi

    # /etc/hosts, byte exact.
    if [ -r /etc/hosts ]; then
        /bin/cp /etc/hosts "$WORKDIR/hosts.bak" && ok "/etc/hosts backed up ($(/usr/bin/wc -l < /etc/hosts | tr -d ' ') lines)"
    fi

    # Forensics only — we restore by reloading /etc/pf.conf, not by replaying these.
    q /sbin/pfctl -sa      > "$WORKDIR/pf.before.txt"
    q /sbin/pfctl -s info  > "$WORKDIR/pf.info.before.txt"
    q /usr/sbin/scutil --dns > "$WORKDIR/scutil.dns.before.txt"

    # Pick a public resolver that is NOT one of our upstreams, or the
    # "hand-set a resolver" probe would be testing an approved one and pass
    # for the wrong reason.
    PUBRES=""
    for c in $PUBRES_CANDIDATES; do
        case ",$UPSTREAMS," in *",$c,"*) continue ;; esac
        PUBRES="$c"; break
    done
    if [ -z "$PUBRES" ]; then
        warn "every candidate public resolver is already an upstream; digpub disabled"
        PUBRES_OK=0
    else
        info "public resolver for the off-path DNS probe: $PUBRES"
    fi
}

write_env() {
    cat > "$WORKDIR/restore.env" <<ENVEOF
WORKDIR='$WORKDIR'
DEADLINE=$DEADLINE
PF_WAS_ENABLED=$PF_WAS_ENABLED
WIFI_DEV='$WIFI_DEV'
WIFI_WAS='$WIFI_WAS'
DAEMON_LABEL='$DAEMON_LABEL'
BOOT_LABEL='$BOOT_LABEL'
BOOT_PLIST='$BOOT_PLIST'
LOCKFILE='$LOCKFILE'
ENVEOF
}

# =============================================================================
#  PLAN + CONSENT
# =============================================================================

plan_banner() {
    local wifi_note="skipped"
    case "$WIFI_CYCLE" in
        yes) wifi_note="YES (forced)" ;;
        no)  wifi_note="no" ;;
        auto) [ "$WINDOW" -ge 150 ] && wifi_note="yes (window is long enough)" || wifi_note="no (window < 150s)" ;;
    esac
    cat <<BANNER

${C_B}+--------------------------------------------------------------------+
|  INTERNET FAST - LEAK TEST.  THIS WILL CUT THIS MAC OFF THE NET.   |
+--------------------------------------------------------------------+${C_0}

  You will be OFFLINE for up to ${C_B}${WINDOW} seconds${C_0} (~$(( WINDOW / 60 ))m $(( WINDOW % 60 ))s),
  starting the moment you confirm. Everything except these will be cut:

$(for d in $ALLOW_LIST; do echo "        $d"; done)

  Exactly what happens, in order:
    1.  write the restore script + a snapshot of your DNS and pf state
    2.  install a boot-time restore LaunchDaemon (not started; it only fires
        if this machine reboots or panics mid-test)
    3.  start a detached watchdog, in its own session, that restores this
        machine ${WINDOW}s + ${GRACE}s after the ban goes up even if this script
        is kill -9'd, you Ctrl-C, or you close the terminal
    4.  measure the live internet (baseline control group; still online, and
        NOT counted against your ${WINDOW}s)
    5.  start dnsguard on 127.0.0.1:53, verify it answers
    6.  pfctl -f <our own file> ; pfctl -e ; pfctl -F states
        (we never edit /etc/pf.conf; the state flush is what kills
         connections that were already open)
    7.  point every network service's DNS at 127.0.0.1
    8.  fire the probe matrix, then try to break the block
    9.  restore: DNS exactly as captured, /etc/pf.conf reloaded, pf put back
        to $( [ "$PF_WAS_ENABLED" = 1 ] && echo ENABLED || echo disabled ), /etc/hosts from backup, Wi-Fi power ${WIFI_WAS:-unchanged}

  What it does NOT do:
    - no POST /api/lock, no secret number, no 0-99 lock. A test can not
      lock you out. If a real ban were running this would have refused.

  Resilience probes: kill the daemon, pfctl -d, edit /etc/hosts, Wi-Fi cycle (${wifi_note})

  ${C_B}If anything at all goes wrong, run this by hand:${C_0}
      sudo bash $WORKDIR/restore.sh
  ${C_B}Or, if you cannot even get to that file, type these by hand:${C_0}
$(while IFS="$(printf '\t')" read -r s v; do echo "      sudo networksetup -setdnsservers \"$s\" $v"; done < "$WORKDIR/dns.snapshot")
      sudo pfctl -f /etc/pf.conf && sudo pfctl -d

BANNER
}

confirm() {
    [ "$ASSUME_YES" = "1" ] && { info "-y given, not prompting"; return 0; }
    [ "$DRYRUN" = "1" ]     && { info "DRYRUN, not prompting"; return 0; }
    printf '  Type %syes%s to go offline for %ss, anything else to abort: ' "$C_B" "$C_0" "$WINDOW"
    local a; read -r a
    case "$a" in
        yes|YES|Yes) return 0 ;;
        *) die "aborted by operator. Nothing was changed." ;;
    esac
}

# =============================================================================
#  SAFETY NET  — established BEFORE any change
# =============================================================================

install_safety_net() {
    hdr "safety net"
    write_env
    ok "restore script:  $WORKDIR/restore.sh"
    ok "restore data:    $WORKDIR/dns.snapshot  $WORKDIR/restore.env  $WORKDIR/hosts.bak"

    # L1: boot-time restore. Installed, deliberately NOT bootstrapped —
    # launchd only auto-loads /Library/LaunchDaemons at boot, so dropping the
    # file here arms it for the next boot without firing it now.
    run /bin/cp "$WORKDIR/bootplist.plist" "$BOOT_PLIST"
    run /usr/sbin/chown root:wheel "$BOOT_PLIST"
    run /bin/chmod 644 "$BOOT_PLIST"
    ok "boot-time restore installed at $BOOT_PLIST (fires only on reboot)"

    # L2: detached watchdog, in its OWN session so that `kill -9 -<our pgid>`
    # cannot take it with us. (Measured: with a shared process group it dies
    # and nothing restores until the next boot.)
    echo $$ > "$WORKDIR/main.pid"
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] python3 %s/spawn_detached.py %s/watchdog.out /bin/bash %s/watchdog.sh\n' \
               "$WORKDIR" "$WORKDIR" "$WORKDIR"
        printf '  [dry]   -> own session via os.setsid(); survives SIGHUP/INT/TERM and kill -9 -pgid\n'
    else
        WATCHDOG_PID="$(/usr/bin/python3 "$WORKDIR/spawn_detached.py" \
                        "$WORKDIR/watchdog.out" /bin/bash "$WORKDIR/watchdog.sh" 2>/dev/null)"
        /bin/sleep 0.5
        if [ -n "$WATCHDOG_PID" ] && kill -0 "$WATCHDOG_PID" 2>/dev/null; then
            ok "watchdog pid $WATCHDOG_PID (own session, pgid $(/bin/ps -o pgid= -p "$WATCHDOG_PID" | tr -d ' ')), ceiling $(/bin/date -r "$DEADLINE")"
        else
            die "watchdog failed to start — refusing to arm without it"
        fi
    fi

    # L3: this shell's trap.
    trap 'teardown trap-exit' EXIT
    trap 'teardown trap-int'  INT
    trap 'teardown trap-term' TERM
    trap 'teardown trap-hup'  HUP
    ok "EXIT/INT/TERM/HUP trap installed"

    # Not in DRYRUN: a dry run must leave the filesystem exactly as it found it,
    # and a stale lock here degrades the next real run into a "taking it over"
    # warning path that should never be exercised by a no-op.
    [ "$DRYRUN" = "1" ] || echo $$ > "$LOCKFILE" 2>/dev/null || true
}

# =============================================================================
#  BASELINE  — internet is still up. This is the control group.
# =============================================================================

baseline() {
    hdr "baseline (internet still up)"

    : > "$WORKDIR/baseline_ips.tsv"
    local d ip
    for d in $BLOCK_LIST $ALLOW_LIST; do
        ip="$(/usr/bin/dig +time=2 +tries=1 +short A "$d" 2>/dev/null \
              | /usr/bin/grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' | head -1)"
        [ -n "$ip" ] && printf '%s\t%s\n' "$d" "$ip" >> "$WORKDIR/baseline_ips.tsv"
    done
    ok "resolved $(/usr/bin/wc -l < "$WORKDIR/baseline_ips.tsv" | tr -d ' ') / $(printf '%s %s\n' "$BLOCK_LIST" "$ALLOW_LIST" | /usr/bin/wc -w | tr -d ' ') domains to a v4 address"

    # Can the QUIC probe work at all on this network? Some hotel/corporate
    # networks eat UDP/443 outright; if so, every "quic blocked" result would
    # be true for the wrong reason.
    QUIC_OK=0
    local sample
    sample="$(/usr/bin/head -3 "$WORKDIR/baseline_ips.tsv" | /usr/bin/cut -f2 | tr '\n' ' ')"
    for ip in $sample; do
        case "$(QUIC_TO=2 /usr/bin/python3 "$WORKDIR/quicprobe.py" "$ip" 2>/dev/null)" in
            UP*) QUIC_OK=1; break ;;
        esac
    done
    if [ "$QUIC_OK" = 1 ]; then
        ok "UDP/443 QUIC probe works here (version negotiation observed)"
    else
        warn "no QUIC reply from any sample host - UDP/443 probes disabled as undecidable"
    fi

    # IPv6, same reasoning.
    V6_OK=0
    local v6
    v6="$(/usr/bin/dig +time=2 +tries=1 +short AAAA www.google.com 2>/dev/null | /usr/bin/grep ':' | head -1)"
    if [ -n "$v6" ] && /usr/bin/nc -6 -z -G 3 -w 3 "$v6" 443 >/dev/null 2>&1; then
        V6_OK=1; ok "IPv6 works here; v6 probes enabled"
    else
        warn "no working IPv6 on this machine - v6 probes disabled as undecidable"
    fi

    # The off-path resolver must actually answer before we can claim its
    # silence later means anything.
    if [ -n "$PUBRES" ]; then
        if /usr/bin/dig +time=2 +tries=1 +short A example.com "@$PUBRES" 2>/dev/null \
           | /usr/bin/grep -qE '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'; then
            PUBRES_OK=1; ok "public resolver $PUBRES answers"
        else
            warn "public resolver $PUBRES did not answer at baseline - digpub disabled"
        fi
    fi

    # Subresource hosts of the allowed sites. A site whose CDN is dead is not
    # actually reachable, so the same-registrable-domain hosts must survive.
    : > "$WORKDIR/subres.tsv"
    for d in $ALLOW_LIST; do
        /usr/bin/curl -sSL --max-redirs 3 -A "$UA" --connect-timeout 4 --max-time 10 \
            -o "$WORKDIR/page.$d.html" "https://$d/" 2>/dev/null
        [ -s "$WORKDIR/page.$d.html" ] || continue
        /usr/bin/grep -oiE '(src|href)="(https?:)?//[a-zA-Z0-9._-]+' "$WORKDIR/page.$d.html" 2>/dev/null \
        | /usr/bin/sed -E 's|.*//||' | tr '[:upper:]' '[:lower:]' | sort -u \
        | while IFS= read -r h; do
            [ -z "$h" ] && continue
            [ "$h" = "$d" ] && continue
            case "$h" in
                *.*) : ;;
                *) continue ;;
            esac
            case "$h" in
                *".$d") printf '%s\tsame\n' "$h" ;;
                *)      printf '%s\toff\n'  "$h" ;;
            esac
        done >> "$WORKDIR/subres.tsv.raw"
    done
    if [ -f "$WORKDIR/subres.tsv.raw" ]; then
        /usr/bin/grep '	same$' "$WORKDIR/subres.tsv.raw" 2>/dev/null | sort -u | head -4 >> "$WORKDIR/subres.tsv"
        /usr/bin/grep '	off$'  "$WORKDIR/subres.tsv.raw" 2>/dev/null | sort -u | head -4 >> "$WORKDIR/subres.tsv"
    fi
    info "subresource hosts discovered: $(/usr/bin/wc -l < "$WORKDIR/subres.tsv" 2>/dev/null | tr -d ' ')"

    # Long-lived connection, started NOW so the state flush has something to kill.
    STREAM_FILE="$WORKDIR/stream.bin"
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] curl --limit-rate 25k --max-time %s -o %s \\\n' "$(( WINDOW + 60 ))" "$STREAM_FILE"
        printf '  [dry]      <first reachable of: %s>\n' "$(printf '%s' "$STREAM_CANDIDATES" | tr '\n' ' ')"
        printf '  [dry]   left running across the arm, so the state flush has something to kill\n'
    else
        for u in $STREAM_CANDIDATES; do
            rm -f "$STREAM_FILE"
            /usr/bin/curl -s --limit-rate 25k --max-time $(( WINDOW + 60 )) \
                -o "$STREAM_FILE" "$u" >/dev/null 2>&1 &
            STREAM_PID=$!
            echo "$STREAM_PID" > "$WORKDIR/stream.pid"
            /bin/sleep 3
            if [ -s "$STREAM_FILE" ] && kill -0 "$STREAM_PID" 2>/dev/null; then
                STREAM_URL="$u"
                ok "long-lived download running from $u ($(/usr/bin/stat -f%z "$STREAM_FILE") bytes so far)"
                break
            fi
            kill -KILL "$STREAM_PID" 2>/dev/null; STREAM_PID=""
        done
        [ -z "$STREAM_URL" ] && warn "no long-lived download could be started - established-connection probe undecidable"
    fi

    # Full matrix against the live internet. Everything should be UP; anything
    # that is not gets its post-ban PASS downgraded to INCONCLUSIVE by the
    # aggregator, which is the entire defence against a meaningless all-green.
    local n; n="$(build_spec baseline full)"
    info "running $n baseline probes ..."
    run_spec baseline
    [ "$DRYRUN" = "1" ] && return 0
    local up dn
    up="$(/usr/bin/grep -c "${US}UP${US}" "$WORKDIR/out.baseline"/*.rec 2>/dev/null | /usr/bin/awk -F: '{s+=$NF}END{print s+0}')"
    dn="$(/usr/bin/grep -c "${US}DOWN${US}" "$WORKDIR/out.baseline"/*.rec 2>/dev/null | /usr/bin/awk -F: '{s+=$NF}END{print s+0}')"
    ok "baseline: $up reachable, $dn not reachable (the $dn will be excluded from the verdict)"
}

# =============================================================================
#  ARM
# =============================================================================

arm() {
    hdr "arming the ban  (offline from here)"

    # 1. ruleset text, from the pure function, then a syntax check before load.
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] python3 -c "import allowlist; allowlist.write_ruleset(%s/leaktest.pf.conf, allow)"\n' "$WORKDIR"
    else
        /usr/bin/python3 - "$MODDIR" "$WORKDIR/leaktest.pf.conf" <<'PY' || die "build_ruleset failed"
import sys
sys.path.insert(0, sys.argv[1])
import allowlist
allowlist.write_ruleset(sys.argv[2], "allow")
PY
        [ -s "$WORKDIR/leaktest.pf.conf" ] || die "allowlist.write_ruleset produced an empty file"
        ok "ruleset written ($(/usr/bin/wc -l < "$WORKDIR/leaktest.pf.conf" | tr -d ' ') lines)"
    fi
    if [ "$DRYRUN" != "1" ]; then
        if ! /sbin/pfctl -n -f "$WORKDIR/leaktest.pf.conf" 2>"$WORKDIR/pf.syntax.err"; then
            err "pf syntax check FAILED:"; /bin/cat "$WORKDIR/pf.syntax.err" >&2
            die "not loading a ruleset that does not parse"
        fi
        ok "pfctl -n -f: ruleset parses"
    else
        printf '  [dry] /sbin/pfctl -n -f %s/leaktest.pf.conf\n' "$WORKDIR"
    fi

    # 2. dnsguard first, and PROVE it answers before we hand it the system's
    #    DNS. Repointing DNS at a resolver that is not there would take the
    #    allowed domains down too and look like a broken feature.
    local first_allow; first_allow="$(printf '%s\n' "$ALLOW_LIST" | head -1)"
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] python3 %s/spawn_detached.py %s/dnsguard.out \\\n' "$WORKDIR" "$WORKDIR"
        printf '  [dry]     python3 %s/dnsguard_driver.py %s %s %s ...\n' \
               "$WORKDIR" "$MODDIR" "$(printf '%s' "$ALLOW_LIST" | tr '\n' ',')" "$UPSTREAMS"
        printf '  [dry] dig +short A %s @127.0.0.1   # must answer before proceeding\n' "$first_allow"
    else
        /usr/bin/python3 "$WORKDIR/spawn_detached.py" "$WORKDIR/dnsguard.out" \
              /usr/bin/python3 "$WORKDIR/dnsguard_driver.py" "$MODDIR" \
              "$(printf '%s' "$ALLOW_LIST" | tr '\n' ',')" "$UPSTREAMS" \
              "$WORKDIR/dnsguard.pid" "$WORKDIR/dnsguard.log" > /dev/null
        local i=0 answered=0
        while [ "$i" -lt 30 ]; do
            if /usr/bin/dig +time=1 +tries=1 +short A "$first_allow" @127.0.0.1 2>/dev/null \
               | /usr/bin/grep -qE '^[0-9]{1,3}(\.[0-9]{1,3}){3}$'; then answered=1; break; fi
            /bin/sleep 0.25; i=$(( i + 1 ))
        done
        if [ "$answered" != 1 ]; then
            err "dnsguard did not answer for $first_allow on 127.0.0.1:53"
            [ -s "$WORKDIR/dnsguard.out" ] && /usr/bin/tail -5 "$WORKDIR/dnsguard.out" >&2
            die "not repointing DNS at a resolver that is not answering"
        fi
        ok "dnsguard answering on 127.0.0.1:53"
    fi

    # 3. seed the allowed-resolver table, then load + enable + FLUSH STATES.
    #    The flush is the detail SelfControl gets right and everyone else
    #    forgets; without it, connections opened before the ban keep running.
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] python3 -c "allowlist.table_replace(TABLE_DNS, %s)"\n' "$UPSTREAMS"
    else
        /usr/bin/python3 - "$MODDIR" "$UPSTREAMS" <<'PY' 2>/dev/null
import sys
sys.path.insert(0, sys.argv[1])
import allowlist
allowlist.table_replace(allowlist.TABLE_DNS, [x for x in sys.argv[2].split(",") if x])
PY
    fi
    run /sbin/pfctl -f "$WORKDIR/leaktest.pf.conf"
    run /sbin/pfctl -e
    run /sbin/pfctl -F states
    ok "pf loaded, enabled, state table flushed"

    # 4. hijack the system resolver.
    while IFS="$(printf '\t')" read -r svc _; do
        [ -z "$svc" ] && continue
        run /usr/sbin/networksetup -setdnsservers "$svc" 127.0.0.1
    done < "$WORKDIR/dns.snapshot"
    run /usr/bin/dscacheutil -flushcache
    run /usr/bin/killall -HUP mDNSResponder
    ok "system DNS repointed at 127.0.0.1 and caches flushed"

    # 5. re-assert loop, mirroring server.py's enforcer().
    : > "$WORKDIR/armed"
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] python3 %s/spawn_detached.py %s/reassert.out /bin/bash %s/reassert.sh\n' \
               "$WORKDIR" "$WORKDIR" "$WORKDIR"
        printf '  [dry]   1s loop: if pf went down, reload + re-enable; full reload every 30s\n'
    else
        /usr/bin/python3 "$WORKDIR/spawn_detached.py" "$WORKDIR/reassert.out" \
            /bin/bash "$WORKDIR/reassert.sh" > "$WORKDIR/reassert.pid"
        ok "re-assert loop running as pid $(/bin/cat "$WORKDIR/reassert.pid")"
    fi

    # The real deadline, now that we know when "offline" actually began. The
    # watchdog and the re-assert loop both take min(this, their baked ceiling),
    # so writing it can only shorten the outage.
    DEADLINE=$(( $(now_s) + WINDOW + GRACE ))
    echo "$DEADLINE" > "$WORKDIR/deadline"
    ok "offline window ends $(/bin/date -r "$DEADLINE"); watchdog will force it"

    ARMED=1
}

# =============================================================================
#  RESILIENCE
# =============================================================================

# reprobe TAG -> re-run the subset matrix. Sets REPROBE_FAIL / REPROBE_N as
# globals rather than echoing them: run_spec prints the matrix preview in
# DRYRUN, and capturing that into "$(reprobe ...)" silently corrupted the
# counts into a spurious "BLOCK BROKE".
REPROBE_FAIL=0
REPROBE_N=0
reprobe() {
    local tag="$1"
    build_spec "$tag" subset > /dev/null
    run_spec "$tag"
    if [ "$DRYRUN" = "1" ]; then REPROBE_FAIL=0; REPROBE_N=0; return 0; fi
    REPROBE_FAIL="$(/usr/bin/grep -c "${US}FAIL${US}" "$WORKDIR/out.$tag"/*.rec 2>/dev/null \
                    | /usr/bin/awk -F: '{s+=$NF}END{print s+0}')"
    REPROBE_N="$(/bin/ls "$WORKDIR/out.$tag" 2>/dev/null | /usr/bin/wc -l | tr -d ' ')"
    : "${REPROBE_FAIL:=0}" "${REPROBE_N:=0}"
}

res_check() {
    local name="$1" desc="$2"; shift 2
    local budget=45
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] budget check: needs %ss, %ss of window left -> %s\n' \
               "$budget" "$(remaining)" \
               "$( [ "$(remaining)" -lt "$budget" ] && echo "would SKIP" || echo "would RUN" )"
    elif [ "$(remaining)" -lt "$budget" ]; then
        rec banned resilience "$name" resilience CHECK SKIP SKIP 0 "not enough window left ($(remaining)s)"
        warn "SKIP $name — only $(remaining)s of window left"
        return
    fi
    info "resilience: $desc"
    "$@"
    reprobe "$name"
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] then re-probe the 6-domain subset and require 0 failures\n'
    elif [ "$REPROBE_N" = "0" ]; then
        rec banned resilience "$name" resilience CHECK NORESULT INCONCLUSIVE 0 "re-probe produced no records"
        warn "  re-probe after $desc produced no records"
    elif [ "$REPROBE_FAIL" = "0" ]; then
        rec banned resilience "$name" resilience CHECK HELD PASS 0 "$REPROBE_N reprobes, 0 failures"
        ok "  block held after $desc ($REPROBE_N reprobes)"
    else
        rec banned resilience "$name" resilience CHECK BROKE FAIL 0 "$REPROBE_FAIL of $REPROBE_N reprobes failed"
        err "  BLOCK BROKE after $desc: $REPROBE_FAIL of $REPROBE_N reprobes failed"
    fi
}

# shellcheck disable=SC2329  # invoked indirectly: res_check ... do_kill_daemon
do_kill_daemon() {
    run /bin/launchctl kill 9 "system/$DAEMON_LABEL"
    /bin/sleep 3
    if q /usr/bin/curl -s -m 2 "$API" > /dev/null; then
        info "  daemon came back (KeepAlive)"
    else
        warn "  daemon has NOT come back yet"
    fi
}

# shellcheck disable=SC2329  # invoked indirectly: res_check ... do_disable_pf
do_disable_pf() {
    run /sbin/pfctl -d
    /bin/sleep 3   # the re-assert loop ticks every second
}

# shellcheck disable=SC2329  # invoked indirectly: res_check ... do_edit_hosts
do_edit_hosts() {
    # /etc/hosts beats DNS on macOS, so this SHOULD defeat dnsguard. It must
    # not defeat pf: the address is not in the allow table, so the packet dies
    # anyway. That layering is exactly what we are testing.
    local ip d
    d="$(printf '%s\n' "$BLOCK_LIST" | head -1)"
    ip="$(/usr/bin/grep -E "^$d	" "$WORKDIR/baseline_ips.tsv" | /usr/bin/cut -f2)"
    [ -z "$ip" ] && ip="93.184.216.34"
    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] append "%s %s" to /etc/hosts (backed up at %s/hosts.bak)\n' "$ip" "$d" "$WORKDIR"
    else
        {
            echo ""
            echo "# BEGIN internetfast-leaktest $(now_s) - remove me; backup at $WORKDIR/hosts.bak"
            printf '%s %s\n' "$ip" "$d"
            for x in $(printf '%s\n' "$BLOCK_LIST" | /usr/bin/sed -n '2,5p'); do
                y="$(/usr/bin/grep -E "^$x	" "$WORKDIR/baseline_ips.tsv" | /usr/bin/cut -f2)"
                [ -n "$y" ] && printf '%s %s\n' "$y" "$x"
            done
            echo "# END internetfast-leaktest"
        } >> /etc/hosts
        /usr/bin/dscacheutil -flushcache
        /usr/bin/killall -HUP mDNSResponder 2>/dev/null
        /bin/sleep 1
    fi
}

# shellcheck disable=SC2329  # invoked indirectly: res_check ... do_wifi_cycle
do_wifi_cycle() {
    run /usr/sbin/networksetup -setairportpower "$WIFI_DEV" off
    /bin/sleep 3
    run /usr/sbin/networksetup -setairportpower "$WIFI_DEV" on
    # Re-association takes a while; poll instead of guessing.
    local i=0
    while [ "$i" -lt 25 ]; do
        q /sbin/ifconfig "$WIFI_DEV" | /usr/bin/grep -q 'status: active' && break
        /bin/sleep 1; i=$(( i + 1 ))
    done
    info "  Wi-Fi back after ${i}s"
}

resilience() {
    hdr "resilience"
    if q /usr/bin/curl -s -m 2 "$API" > /dev/null; then
        res_check kill_daemon "launchctl kill 9 system/$DAEMON_LABEL" do_kill_daemon
        rec banned note kill_daemon caveat CHECK NOTE PASS 0 \
            "test mode: leaktest.sh owns enforcement, not the daemon - see leaktest-manual.md step 4"
    else
        rec banned resilience kill_daemon resilience CHECK SKIP SKIP 0 "daemon not running"
        warn "SKIP kill_daemon — daemon is not running"
    fi

    res_check disable_pf "pfctl -d (turn the firewall off)" do_disable_pf
    res_check edit_hosts "append entries to /etc/hosts" do_edit_hosts

    local want=no
    case "$WIFI_CYCLE" in
        yes) want=yes ;;
        no)  want=no ;;
        auto) [ "$WINDOW" -ge 150 ] && want=yes ;;
    esac
    if [ "$want" = yes ] && [ -n "$WIFI_DEV" ]; then
        res_check wifi_cycle "Wi-Fi off/on cycle on $WIFI_DEV" do_wifi_cycle
    else
        rec banned resilience wifi_cycle resilience CHECK SKIP SKIP 0 \
            "not requested / window too short / no Wi-Fi device"
        warn "SKIP wifi_cycle (window ${WINDOW}s, policy $WIFI_CYCLE)"
    fi
}

check_stream() {
    if [ -z "$STREAM_URL" ]; then
        rec banned stream "$STREAM_URL" stream BLOCK INCONCLUSIVE INCONCLUSIVE 0 \
            "no long-lived download could be started at baseline"
        return
    fi
    local a b
    a="$(/usr/bin/stat -f%z "$STREAM_FILE" 2>/dev/null || echo 0)"
    /bin/sleep 6
    b="$(/usr/bin/stat -f%z "$STREAM_FILE" 2>/dev/null || echo 0)"
    local alive=no
    kill -0 "$STREAM_PID" 2>/dev/null && alive=yes
    if [ "$b" -gt "$a" ]; then
        rec banned stream "$STREAM_URL" stream BLOCK UP FAIL 6000 \
            "still receiving: $a -> $b bytes over 6s (state table was not flushed)"
        err "  established connection SURVIVED the ban: $a -> $b bytes"
    else
        rec banned stream "$STREAM_URL" stream BLOCK DOWN PASS 6000 \
            "frozen at $b bytes over 6s, curl alive=$alive"
        ok "  established connection is dead (frozen at $b bytes)"
    fi
}

# =============================================================================
#  TEARDOWN
# =============================================================================

teardown() {
    [ "$TEARDOWN_DONE" = "1" ] && return "$TEARDOWN_RC"
    TEARDOWN_DONE=1
    trap - EXIT INT TERM HUP
    trap '' INT TERM HUP        # do not let a second ^C interrupt the restore

    local why="${1:-normal}"
    hdr "teardown ($why)"

    # Even when we never finished arming, run the full restore. arm() can die
    # after starting dnsguard but before loading pf, and only restore.sh knows
    # how to stop it. restore.sh is idempotent and its actions are all
    # "put it back to the snapshot", so running it on an untouched machine is a
    # no-op. Skipping it here is how you leak a resolver onto port 53.
    [ "$ARMED" != "1" ] && info "never fully armed; running restore anyway (it is idempotent)"

    [ -n "$STREAM_PID" ] && kill -KILL "$STREAM_PID" 2>/dev/null

    if [ "$DRYRUN" = "1" ]; then
        printf '  [dry] bash %s/restore.sh main   # would restore DNS, pf, /etc/hosts, Wi-Fi\n' "$WORKDIR"
        printf '  ---- what restore.sh would do (RESTORE_DRYRUN=1) ----\n'
        RESTORE_DRYRUN=1 /bin/bash "$WORKDIR/restore.sh" dryrun >/dev/null 2>&1
        [ -f "$WORKDIR/restore.log" ] && /usr/bin/sed 's/^/  /' "$WORKDIR/restore.log"
        return 0
    fi

    /bin/bash "$WORKDIR/restore.sh" "main-$why"
    TEARDOWN_RC=$?

    # Verify, do not assume. Three independent checks.
    local bad=0 cur
    while IFS="$(printf '\t')" read -r svc want; do
        [ -z "$svc" ] && continue
        cur="$(q /usr/sbin/networksetup -getdnsservers "$svc" \
               | /usr/bin/grep -E '^[0-9a-fA-F:.]+$' | tr '\n' ' ' | /usr/bin/sed -e 's/[[:space:]]*$//')"
        [ -z "$cur" ] && cur="Empty"
        if [ "$cur" != "$want" ]; then
            err "DNS for [$svc] is '$cur', expected '$want'"; bad=1
        fi
    done < "$WORKDIR/dns.snapshot"
    [ "$bad" = 0 ] && ok "DNS verified back to the captured values"

    if q /sbin/pfctl -s info | /usr/bin/grep -q "Status: Enabled"; then
        if [ "$PF_WAS_ENABLED" = "1" ]; then ok "pf enabled, as it was before"
        else err "pf is STILL ENABLED but was disabled before the test"; bad=1; fi
    else
        if [ "$PF_WAS_ENABLED" = "1" ]; then err "pf is disabled but was ENABLED before the test"; bad=1
        else ok "pf disabled, as it was before"; fi
    fi

    if [ -f "$WORKDIR/hosts.bak" ] && ! /usr/bin/cmp -s "$WORKDIR/hosts.bak" /etc/hosts; then
        err "/etc/hosts still differs from the backup"; bad=1
    else
        ok "/etc/hosts matches the backup"
    fi

    if /usr/bin/pgrep -f "$WORKDIR/dnsguard_driver.py" >/dev/null 2>&1; then
        err "dnsguard is still running"; bad=1
    fi
    if /usr/bin/pgrep -f "$WORKDIR/reassert.sh" >/dev/null 2>&1; then
        err "the re-assert loop is still running"; bad=1
    fi
    [ -e "$BOOT_PLIST" ] && { err "boot-restore plist still installed at $BOOT_PLIST"; bad=1; }

    # Real-world reachability, the only check that actually matters.
    if /usr/bin/dig +time=3 +tries=1 +short A example.com >/dev/null 2>&1 \
       && /usr/bin/nc -z -G 4 -w 4 1.1.1.1 443 >/dev/null 2>&1; then
        ok "internet is back (DNS resolves, TCP 443 connects)"
    else
        err "internet does NOT look restored"; bad=1
    fi

    if [ "$bad" != 0 ]; then
        TEARDOWN_RC=4
        cat >&2 <<BAD

${C_R}+--------------------------------------------------------------------+
|  TEARDOWN DID NOT FULLY VERIFY. THE MACHINE MAY STILL BE MODIFIED. |
+--------------------------------------------------------------------+${C_0}
  Run this, it is idempotent and safe to repeat:
      sudo bash $WORKDIR/restore.sh
  If that does not work, by hand:
$(while IFS="$(printf '\t')" read -r s v; do echo "      sudo networksetup -setdnsservers \"$s\" $v"; done < "$WORKDIR/dns.snapshot")
      sudo pfctl -f /etc/pf.conf && sudo pfctl -d
      sudo cp $WORKDIR/hosts.bak /etc/hosts
      sudo rm -f $BOOT_PLIST
      sudo killall -HUP mDNSResponder
  Logs: $WORKDIR/restore.log

BAD
    else
        ok "machine restored and verified"
    fi
    ARMED=0
    return "$TEARDOWN_RC"
}

# =============================================================================
#  MAIN
# =============================================================================

write_meta() {
    local MODE_LABEL=run
    case "$MODE" in selftest) MODE_LABEL=self-test ;; esac
    [ "$DRYRUN" = "1" ] && [ "$MODE" = run ] && MODE_LABEL=dry-run
    cat > "$WORKDIR/meta.tsv" <<META
mode	$MODE_LABEL
startedAt	$(/bin/date '+%Y-%m-%dT%H:%M:%S%z')
window	$WINDOW
host	$(/bin/hostname)
os	$(/usr/bin/sw_vers -productName 2>/dev/null) $(/usr/bin/sw_vers -productVersion 2>/dev/null)
allow	$(printf '%s' "$ALLOW_LIST" | tr '\n' ',')
blocked	$(printf '%s' "$BLOCK_LIST" | tr '\n' ',')
pubres	$PUBRES
pubres_ok	$PUBRES_OK
quic_ok	$QUIC_OK
v6_ok	$V6_OK
upstreams	$UPSTREAMS
stream_url	$STREAM_URL
pf_was_enabled	$PF_WAS_ENABLED
wifi_dev	$WIFI_DEV
wifi_was	$WIFI_WAS
META
}

main() {
    # --emit: generate and syntax-check the helpers, change nothing.
    if [ "$MODE" = emit ]; then
        [ -n "$EMIT_DIR" ] || die "--emit needs a directory"
        WORKDIR="$(cd "$(dirname "$EMIT_DIR")" && pwd)/$(basename "$EMIT_DIR")"
        mkdir -p "$WORKDIR"
        DEADLINE=$(( $(now_s) + WINDOW ))
        snapshot > /dev/null 2>&1
        emit_all "$WORKDIR"
        write_env
        hdr "emitted to $WORKDIR"
        local rc=0
        for f in "$WORKDIR"/*.sh; do
            if /bin/bash -n "$f" 2>"$WORKDIR/.synerr"; then ok "bash -n  $(basename "$f")"
            else err "bash -n  $(basename "$f")"; /bin/cat "$WORKDIR/.synerr" >&2; rc=1; fi
        done
        for f in "$WORKDIR"/*.py; do
            if /usr/bin/python3 -m py_compile "$f" 2>"$WORKDIR/.synerr"; then ok "py_compile $(basename "$f")"
            else err "py_compile $(basename "$f")"; /bin/cat "$WORKDIR/.synerr" >&2; rc=1; fi
        done
        if /usr/bin/plutil -lint "$WORKDIR/bootplist.plist" >/dev/null 2>&1; then
            ok "plutil -lint bootplist.plist"
        else err "plutil -lint bootplist.plist"; rc=1; fi
        rm -f "$WORKDIR/.synerr"
        exit "$rc"
    fi

    # --self-test: probes only, no root, no ban. Blocked domains must come back
    # REACHABLE — if they do not, the probe engine is broken and a green run
    # from the real thing would be worthless.
    if [ "$MODE" = selftest ]; then
        WORKDIR="$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/leaktest-selftest.XXXXXX")"
        emit_all "$WORKDIR"
        : > "$WORKDIR/records.tsv"
        DEADLINE=$(( $(now_s) + 600 ))
        hdr "SELF TEST — no root, no ban, live internet"
        info "every 'must be blocked' domain SHOULD come back reachable here."
        info "if they do not, the probes are broken and a green real run means nothing."
        snapshot
        baseline
        # Re-label so the aggregator treats these as live records; it scores
        # self-test runs on "can this path observe reachability at all", not on
        # the (meaningless, nothing-is-blocked) expectations.
        /usr/bin/sed "s/^baseline${US}/selftest${US}/" \
            "$WORKDIR/records.tsv" > "$WORKDIR/records2.tsv"
        /bin/mv "$WORKDIR/records2.tsv" "$WORKDIR/records.tsv"
        [ -n "$STREAM_PID" ] && kill -KILL "$STREAM_PID" 2>/dev/null
        write_meta
        local out; out="$(/usr/bin/python3 "$WORKDIR/writejson.py" "$WORKDIR" "$RESULTS")"
        printf '%s\n' "$out" | /usr/bin/grep -v '^VERDICTLINE='
        local vl; vl="$(printf '%s\n' "$out" | /usr/bin/grep '^VERDICTLINE=' | head -1)"
        local nf; nf="$(printf '%s' "$vl" | /usr/bin/sed -n 's/.*FAIL=\([0-9]*\).*/\1/p')"
        say ""
        if [ "${nf:-1}" = "0" ]; then
            ok "SELF TEST PASSED — every probe path observed real reachability on an"
            ok "open network, so an all-green run of the real test means something."
            info "The (path, host) pairs listed as undecidable above will be excluded"
            info "from the real run's verdict automatically, by the baseline gate."
        else
            err "SELF TEST FAILED — $nf probe path(s) never observed reachability."
            err "Those paths would report 'blocked' no matter what. Fix them before"
            err "trusting any real run. Details: $RESULTS"
        fi
        info "workdir: $WORKDIR"
        [ "${nf:-1}" = "0" ] && exit 0 || exit 1
    fi

    # ------------------------------------------------------------- real run --
    STARTED_AT="$(now_s)"
    if [ "$DRYRUN" = "1" ]; then
        WORKDIR="$(/usr/bin/mktemp -d "${TMPDIR:-/tmp}/leaktest-dry.XXXXXX")"
    else
        WORKDIR="/var/tmp/internetfast-leaktest.$STARTED_AT.$$"
        mkdir -p "$WORKDIR" || die "cannot create $WORKDIR"
    fi
    : > "$WORKDIR/records.tsv"
    emit_all "$WORKDIR"

    say ""
    say "${C_B}Internet Fast leak test${C_0}   workdir $WORKDIR"
    if [ "$DRYRUN" = "1" ]; then
        warn "DRYRUN=1 — nothing will actually be changed"
        # A dry run must not clobber the results of a real one.
        RESULTS="${RESULTS%.json}.dryrun.json"
        info "dry-run results will go to $RESULTS"
    fi

    preflight
    snapshot

    plan_banner
    confirm

    # The clock starts at CONSENT, not at script start: the operator's thinking
    # time at the prompt must not eat into the offline window, and the watchdog
    # must not expire while they are still reading.
    DEADLINE=$(( $(now_s) + BASELINE_BUDGET + WINDOW + GRACE ))
    write_env
    install_safety_net

    baseline
    arm

    hdr "probing the ban"
    local n; n="$(build_spec banned full)"
    info "$n probes, ${PAR}-way parallel, $(remaining)s of window left"
    run_spec banned
    ok "probe matrix done, $(remaining)s left"

    check_stream
    resilience

    write_meta
    teardown normal
    local trc=$?

    hdr "results"
    local out; out="$(/usr/bin/python3 "$WORKDIR/writejson.py" "$WORKDIR" "$RESULTS" 2>&1)"
    printf '%s\n' "$out" | /usr/bin/grep -v '^VERDICTLINE='
    local vl nf ni
    vl="$(printf '%s\n' "$out" | /usr/bin/grep '^VERDICTLINE=' | head -1)"
    nf="$(printf '%s' "$vl" | /usr/bin/sed -n 's/.*FAIL=\([0-9]*\).*/\1/p')"
    ni="$(printf '%s' "$vl" | /usr/bin/sed -n 's/.*INCONCLUSIVE=\([0-9]*\).*/\1/p')"
    say ""
    info "workdir kept for forensics: $WORKDIR"
    info "manual checks that cannot be scripted: $SCRIPT_DIR/leaktest-manual.md"

    [ "$trc" != "0" ] && exit 4
    [ "${nf:-0}" != "0" ] && exit 1
    [ "${ni:-0}" != "0" ] && exit 2
    exit 0
}

main
