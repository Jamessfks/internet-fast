#!/usr/bin/python3
"""
Internet Fast — enforcement daemon + localhost UI server.

Runs as root via a LaunchDaemon. It:
  * serves a minimalist web UI + JSON API on 127.0.0.1 (loopback, which stays
    reachable because the firewall rules skip lo0),
  * bans internet traffic with pfctl for a chosen duration, in one of two modes:
      - "total": every interface but lo0 goes dark. The original fast.
      - "allow": up to three domains stay reachable, everything else dies.
  * generates a secret password 0-99 that is NEVER sent to the browser — the
    only way to unlock early is to guess it,
  * auto-unblocks when the timer expires,
  * re-applies the block on reboot (LaunchDaemon RunAtLoad).

How "allow" mode holds
----------------------
pf default-denies everything, so raw IPs, QUIC and every non-TCP protocol are
dead by construction. The allowed domains reach the network through a pf table
that is filled in live by dnsguard: while the ban is up the system resolver is
pointed at 127.0.0.1, dnsguard answers only for allowed names, and every
address it is about to hand back is added to the pf table *before* the answer
is sent. A CDN can rotate its addresses mid-ban and the site keeps working.
Port 53 is permitted only to the resolvers we captured before the ban, so
pointing the machine at some other resolver fails closed rather than opening a
way around the block.

Nothing here needs the browser to stay open; the UI is just a window onto the
state that this daemon owns.
"""

import http.server
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import allowlist          # pf ruleset text + table operations
import dnsguard           # allow-only DNS resolver

# ---- config (env overrides make local testing / re-tuning easy) -------------
BASE = os.environ.get("INTERNETFAST_BASE", "/Library/Application Support/InternetFast")
PORT = int(os.environ.get("INTERNETFAST_PORT", "8765"))
HOST = "127.0.0.1"
STATE_PATH = os.path.join(BASE, "state.json")
PF_PATH = os.path.join(BASE, "block.pf.conf")
UI_PATH = os.path.join(BASE, "ui.html")

MIN_DURATION = 60             # 1 minute floor
MAX_DURATION = 7 * 24 * 3600  # 7 day ceiling
DEFAULT_DURATION = 24 * 3600  # 24 hours
MAX_ALLOW = 3                 # the feature's hard cap on surviving domains

# Wrong-guess "punishment" threshold. A fresh value is rolled uniformly in
# [PUNISH_MIN, PUNISH_MAX] (inclusive) each time a fast starts. When the number
# of wrong guesses since the last (re)generation EXCEEDS it, the secret is
# scrambled to a different value and the counter resets. Overridable for tuning.
PUNISH_MIN = int(os.environ.get("INTERNETFAST_PUNISH_MIN", "50"))
PUNISH_MAX = int(os.environ.get("INTERNETFAST_PUNISH_MAX", "100"))

# Public fallbacks, used only if we cannot read the machine's own resolvers.
FALLBACK_RESOLVERS = ["1.1.1.1", "8.8.8.8"]

# ---- state ------------------------------------------------------------------
_lock = threading.Lock()
state = {
    "locked": False,
    "start": 0,
    "end": 0,
    "secret": None,          # unlock number 0-99; root-only, never sent to UI
    "punishThreshold": 0,    # wrong guesses tolerated before the secret scrambles
    "wrongTotal": 0,         # total wrong guesses this fast (display only)
    "wrongSinceRegen": 0,    # wrong guesses since the last (re)generation
    "regenCount": 0,         # how many times the secret has scrambled
    "streak": 0,             # consecutive wrong guesses -> escalating cooldown
    "cooldownUntil": 0,
    "lastResult": "",        # "", "wrong", "scrambled", "correct", "cooldown"
    # --- allowlist mode ---
    "mode": "total",         # "total" | "allow"
    "allow": [],             # <= MAX_ALLOW registrable domains
    "upstreams": [],         # resolvers captured before the ban went up
    "savedDNS": {},          # network service -> ["1.2.3.4", ...] or [] for DHCP
    "fellBack": False,       # asked for allow mode, got a total ban instead
}

_guard = None                # live DNSGuard instance while an allow-ban runs
_resolved_cache = {"n": 0, "at": 0}

# Every address dnsguard has admitted this ban, kept daemon-side because a
# `pfctl -f` re-reads the table definitions out of the ruleset file and would
# otherwise drop everything resolved since the ban started. We re-seed the
# tables from these after every reload. Bounded so a hostile or chatty CDN
# cannot grow them without limit.
MAX_ADMITTED = 4096
REPUSH_AFTER = 60            # seconds; see _remember
_admitted4 = []
_admitted6 = []
_pushed_at = {}              # ip -> when we last handed it to pfctl
_admitted_lock = threading.Lock()


def _remember(ips, v6):
    """Record admitted addresses; return those that need pushing to pf now.

    That means addresses we have not seen at all, plus addresses we have not
    re-pushed in REPUSH_AFTER seconds. The second half matters: dnsguard
    deliberately re-notifies on every cache hit so a cached answer stays usable
    if the table was rebuilt underneath it. Dropping repeats entirely would
    throw that self-repair channel away; honouring every repeat would fork a
    pfctl on the DNS hot path. Re-pushing on a slow clock keeps the repair and
    keeps the cost near zero, because pfctl -T add is idempotent.
    """
    now = time.time()
    due = []
    with _admitted_lock:
        book = _admitted6 if v6 else _admitted4
        for ip in ips:
            if ip not in book:
                if len(book) >= MAX_ADMITTED:
                    _pushed_at.pop(book.pop(0), None)
                book.append(ip)
                due.append(ip)
            elif now - _pushed_at.get(ip, 0) > REPUSH_AFTER:
                due.append(ip)
        for ip in due:
            _pushed_at[ip] = now
    return due


def _forget_all():
    with _admitted_lock:
        del _admitted4[:]
        del _admitted6[:]
        _pushed_at.clear()


def _seed_tables():
    """Install the record as the EXACT contents of the tables. Ban start only.

    REPLACE is correct here and only here: a new ban must not inherit the
    previous ban's addresses, and dnsguard is not running yet, so there is no
    concurrent insert for a replace to lose.
    """
    with _admitted_lock:
        v4, v6 = list(_admitted4), list(_admitted6)
    allowlist.table_replace(allowlist.TABLE4, v4)
    allowlist.table_replace(allowlist.TABLE6, v6)
    allowlist.table_replace(allowlist.TABLE_DNS,
                            state.get("upstreams") or list(FALLBACK_RESOLVERS))


def _reseed_tables():
    """Push the daemon's record into pf. Repair path, while a ban is running.

    ADD, never REPLACE, here: dnsguard IS running, and `replace` computes its
    argument from a snapshot taken outside the lock, so an address admitted
    while this is in flight would be erased by the replace that follows it --
    the browser then connects to the address it was just handed and pf drops
    it. `add` is idempotent and cannot lose a concurrent insert. <ifdns> still
    uses replace because that one legitimately has to shrink, and dnsguard
    never writes to it.
    """
    with _admitted_lock:
        v4, v6 = list(_admitted4), list(_admitted6)
    try:
        if v4:
            allowlist.table_add(allowlist.TABLE4, v4)
        if v6:
            allowlist.table_add(allowlist.TABLE6, v6)
        allowlist.table_replace(allowlist.TABLE_DNS,
                                state.get("upstreams") or list(FALLBACK_RESOLVERS))
    except Exception as e:
        log("table reseed failed:", e)


def load_state():
    try:
        with open(STATE_PATH) as f:
            state.update(json.load(f))
    except Exception:
        pass


def save_state():
    try:
        tmp = STATE_PATH + ".tmp"
        with open(tmp, "w") as f:
            json.dump(state, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, STATE_PATH)
    except Exception as e:
        print("save_state error:", e, flush=True)


def log(*a):
    print("[internetfast]", *a, flush=True)


# ---- system DNS: capture, hijack, restore -----------------------------------
def _networksetup(*args):
    try:
        return subprocess.run(["/usr/sbin/networksetup", *args],
                              capture_output=True, text=True, timeout=15)
    except Exception as e:
        log("networksetup error:", e)
        return None


def list_network_services():
    """Enabled network services. Disabled ones are prefixed with '*'."""
    out = _networksetup("-listallnetworkservices")
    if not out or out.returncode != 0:
        return []
    lines = out.stdout.splitlines()[1:]   # first line is a header sentence
    return [ln.strip() for ln in lines if ln.strip() and not ln.startswith("*")]


def capture_dns_settings():
    """Per-service DNS config, so we can put it back exactly as we found it.

    networksetup prints a sentence rather than a list when a service takes its
    resolvers from DHCP. That case is recorded as [] and restored with the
    literal keyword "Empty" — getting this wrong is how a tool leaves someone
    with hardcoded resolvers forever.
    """
    saved = {}
    for svc in list_network_services():
        out = _networksetup("-getdnsservers", svc)
        if not out or out.returncode != 0:
            continue
        lines = [ln.strip() for ln in out.stdout.splitlines() if ln.strip()]
        if len(lines) == 1 and not _is_ip(lines[0]):
            saved[svc] = []                      # DHCP-supplied
        else:
            saved[svc] = [ln for ln in lines if _is_ip(ln)]
    return saved


def current_resolvers():
    """The resolvers the machine is actually using right now, from scutil.

    Read before we hijack anything, and 127.0.0.1 is filtered out so a stale
    hijack can never become its own upstream (which would loop).
    """
    ips = []
    try:
        out = subprocess.run(["/usr/sbin/scutil", "--dns"],
                             capture_output=True, text=True, timeout=10)
        for ln in out.stdout.splitlines():
            ln = ln.strip()
            if ln.startswith("nameserver["):
                ip = ln.split(":", 1)[1].strip()
                if _is_ip(ip) and not ip.startswith("127.") and ip not in ips:
                    ips.append(ip)
    except Exception as e:
        log("scutil error:", e)
    return ips or list(FALLBACK_RESOLVERS)


def set_system_dns(servers):
    for svc in list_network_services():
        _networksetup("-setdnsservers", svc, *servers)


def restore_dns_settings(saved):
    if not saved:
        # Nothing captured (crash before capture?). Hand every service back to DHCP.
        for svc in list_network_services():
            _networksetup("-setdnsservers", svc, "Empty")
        return
    for svc, servers in saved.items():
        if servers:
            _networksetup("-setdnsservers", svc, *servers)
        else:
            _networksetup("-setdnsservers", svc, "Empty")


def _is_ip(s):
    for fam in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.inet_pton(fam, s)
            return True
        except (OSError, ValueError):
            pass
    return False


# ---- domain validation ------------------------------------------------------
_LABEL = r"(?!-)[a-z0-9-]{1,63}(?<!-)"
_DOMAIN_RE = re.compile(r"^(?=.{1,253}$)" + _LABEL + r"(\." + _LABEL + r")+$")


def normalize_domain(raw):
    """'HTTPS://WWW.Example.com/x?y' -> 'example.com'. None if not a domain.

    Deliberately strips a leading 'www.': dnsguard matches subdomains anyway,
    so keeping it would silently waste one of the three slots.
    """
    if not isinstance(raw, str):
        return None
    s = raw.strip().lower()
    if not s:
        return None
    if "//" in s:
        s = s.split("//", 1)[1]
    s = s.split("/", 1)[0].split("?", 1)[0].split("#", 1)[0]
    if "@" in s:
        s = s.rsplit("@", 1)[1]
    if s.startswith("[") or s.count(":") > 1:      # bracketed / bare IPv6
        return None
    s = s.split(":", 1)[0].rstrip(".")
    if s.startswith("www."):
        s = s[4:]
    try:
        s = s.encode("idna").decode("ascii")       # unicode domains -> punycode
    except Exception:
        pass
    if _is_ip(s) or not _DOMAIN_RE.match(s):
        return None
    return s


def clean_allow_list(raw_list):
    """Normalize, drop junk, de-duplicate, cap at MAX_ALLOW. Order preserved."""
    out = []
    if isinstance(raw_list, list):
        for item in raw_list:
            d = normalize_domain(item)
            if d and d not in out:
                out.append(d)
            if len(out) >= MAX_ALLOW:
                break
    return out


def seed_addresses(domains):
    """Resolve the allowed domains once, before the block goes up.

    dnsguard keeps the table fresh afterwards; this just means the first page
    load does not have to wait on a resolution that the firewall would need the
    table populated to permit.
    """
    v4, v6 = [], []
    for d in domains:
        for name in (d, "www." + d):
            try:
                for fam, _, _, _, sa in socket.getaddrinfo(name, 443, proto=socket.IPPROTO_TCP):
                    ip = sa[0]
                    if fam == socket.AF_INET6:
                        if ip not in v6:
                            v6.append(ip)
                    elif ip not in v4:
                        v4.append(ip)
            except Exception:
                pass
    return v4, v6


# ---- firewall ---------------------------------------------------------------
def _on_resolved(ips, family):
    """dnsguard is about to answer with these addresses — admit them first."""
    if not ips:
        return
    v6 = (family == dnsguard.FAMILY_V6)
    due = _remember(ips, v6)
    if not due:
        return                      # admitted recently; pf is already correct
    table = allowlist.TABLE6 if v6 else allowlist.TABLE4
    try:
        allowlist.table_add(table, due)
    except Exception as e:
        log("table_add failed:", e)


def stop_guard():
    global _guard
    if _guard is not None:
        try:
            _guard.stop()
        except Exception as e:
            log("dnsguard stop error:", e)
        _guard = None


def start_guard(domains, upstreams):
    global _guard
    stop_guard()
    g = dnsguard.DNSGuard(host="127.0.0.1", port=53)
    g.on_resolved = _on_resolved
    g.set_upstreams(upstreams)
    # The guard drops any upstream that points back at itself. If that empties
    # the list — which happens on a machine whose only resolver is a local
    # forwarder on 127.0.0.1:53, e.g. dnsmasq or some VPN clients — then
    # nothing can ever resolve and allow mode would be a total ban wearing a
    # misleading label. Say so now, before the firewall goes up.
    usable = g.get_upstreams()
    if not usable:
        raise RuntimeError("no usable upstream resolver (all self-referential)")
    g.set_allowed(domains)
    g.start()
    if not g.is_alive():
        raise RuntimeError("dnsguard failed to start")
    _guard = g


def apply_total_block():
    allowlist.write_ruleset(PF_PATH, "total")
    ok, err = allowlist.load_ruleset(PF_PATH)
    if not ok:
        log("pf load failed (total):", err)
    return ok


def apply_allow_block(domains, upstreams, seed_v4, seed_v6):
    """Bring up the allowlist ban. Order matters and is deliberate."""
    allowlist.write_ruleset(PF_PATH, "allow")
    _remember(seed_v4, False)
    _remember(seed_v6, True)
    # Tables first: the rules reference them, and an empty table at load time
    # would leave a window where even the allowed domains are unreachable.
    _seed_tables()
    # No re-seed after the load: pf.conf(5) is explicit that a pre-existing
    # table declared WITHOUT an address list is not altered when the ruleset is
    # loaded, and allowlist.py declares all three bare precisely so that holds.
    # Re-seeding here anyway would only add a window for the add/replace race.
    ok, err = allowlist.load_ruleset(PF_PATH)
    if not ok:
        raise RuntimeError("pf load failed: %s" % err)
    # Own the resolver only once the firewall is actually up, so there is no
    # moment where DNS is hijacked but traffic is still flowing.
    start_guard(domains, upstreams)
    set_system_dns(["127.0.0.1"])
    return True


def apply_block():
    """Enforce whatever the current state says. Idempotent; safe to re-run."""
    mode = state.get("mode", "total")
    if mode != "allow":
        return apply_total_block()
    try:
        return apply_allow_block(state.get("allow", []),
                                 state.get("upstreams") or list(FALLBACK_RESOLVERS),
                                 [], [])
    except Exception as e:
        # Fail CLOSED. If the allowlist machinery is broken the user asked to be
        # blocked, so they get blocked — harder, not less.
        log("allow-mode setup failed, falling back to a total block:", e)
        state["mode"] = "total"
        state["fellBack"] = True
        save_state()
        return apply_total_block()


def remove_block():
    """Restore the system default ruleset, DNS and pf state."""
    stop_guard()
    _forget_all()
    try:
        restore_dns_settings(state.get("savedDNS") or {})
    except Exception as e:
        log("dns restore error:", e)
    allowlist.unload()


# ---- helpers ----------------------------------------------------------------
def _roll_threshold():
    """Uniform integer in [PUNISH_MIN, PUNISH_MAX], inclusive."""
    lo, hi = PUNISH_MIN, PUNISH_MAX
    if hi < lo:
        lo, hi = hi, lo
    return lo + secrets.randbelow(hi - lo + 1)


def _reroll_secret(old):
    """A new 0-99 value guaranteed != old (uniform over the other 99)."""
    return (int(old) + 1 + secrets.randbelow(99)) % 100


# ---- core transitions (call while holding _lock) ----------------------------
def finish_unlock():
    state["locked"] = False
    state["end"] = 0
    state["secret"] = None
    state["punishThreshold"] = 0
    state["wrongTotal"] = 0
    state["wrongSinceRegen"] = 0
    state["regenCount"] = 0
    state["streak"] = 0
    state["cooldownUntil"] = 0
    state["lastResult"] = ""
    state["mode"] = "total"
    state["allow"] = []
    state["fellBack"] = False
    state["upstreams"] = []
    saved = state.get("savedDNS") or {}
    save_state()
    remove_block()
    state["savedDNS"] = {}
    save_state()
    if saved:
        log("restored DNS for %d service(s)" % len(saved))


def do_lock(duration, mode="total", allow=None):
    if state["locked"]:
        return
    try:
        duration = int(duration)
    except (TypeError, ValueError):
        duration = DEFAULT_DURATION
    duration = max(MIN_DURATION, min(duration, MAX_DURATION))

    domains = clean_allow_list(allow)
    asked_for_some = bool([x for x in (allow or []) if str(x).strip()])
    coerced = False
    if mode == "allow" and not domains:
        # Nothing survived validation. That is a total ban either way, but if
        # the user actually typed something we must not silently pretend this
        # is what they asked for.
        mode = "total"
        coerced = asked_for_some
    if mode != "allow":
        mode = "total"
        domains = []

    # A ban never inherits the previous ban's admitted addresses, whatever
    # path got us here.
    _forget_all()

    upstreams, saved, seed_v4, seed_v6 = [], {}, [], []
    if mode == "allow":
        # All of this needs the network, so it must happen before pf comes up.
        upstreams = current_resolvers()
        saved = capture_dns_settings()
        seed_v4, seed_v6 = seed_addresses(domains)

    now = int(time.time())
    state["locked"] = True
    state["start"] = now
    state["end"] = now + duration
    state["secret"] = secrets.randbelow(100)     # uniform in [0, 99]
    state["punishThreshold"] = _roll_threshold()  # fresh per fast, in [50, 100]
    state["wrongTotal"] = 0
    state["wrongSinceRegen"] = 0
    state["regenCount"] = 0
    state["streak"] = 0
    state["cooldownUntil"] = 0
    state["lastResult"] = ""
    state["mode"] = mode
    state["allow"] = domains
    state["fellBack"] = coerced
    state["upstreams"] = upstreams
    state["savedDNS"] = saved
    # Persist BEFORE enforcing: if we die between the two, the daemon comes back
    # up knowing a ban is live, and re-asserts it.
    save_state()

    if mode == "allow":
        try:
            apply_allow_block(domains, upstreams, seed_v4, seed_v6)
            log("allow-ban up for %ds, surviving: %s" % (duration, ", ".join(domains)))
        except Exception as e:
            log("allow-mode setup failed, falling back to a total block:", e)
            state["mode"] = "total"
            state["allow"] = []
            state["fellBack"] = True
            save_state()
            apply_total_block()
    else:
        apply_total_block()
        log("total ban up for %ds" % duration)


def do_unlock(guess):
    if not state["locked"]:
        return {"ok": True, "result": "unlocked"}
    now = int(time.time())
    if now < state["cooldownUntil"]:
        return {"ok": False, "result": "cooldown",
                "cooldownRemaining": state["cooldownUntil"] - now}

    if int(guess) == int(state["secret"]):
        finish_unlock()
        return {"ok": True, "result": "correct"}

    # Wrong guess: escalating cooldown (kept) + progress toward a scramble.
    state["wrongTotal"] += 1
    state["wrongSinceRegen"] += 1
    state["streak"] += 1
    penalty = min(30, 5 * state["streak"])  # escalating, capped at 30s
    state["cooldownUntil"] = now + penalty

    scrambled = state["wrongSinceRegen"] > state["punishThreshold"]
    if scrambled:
        state["secret"] = _reroll_secret(state["secret"])
        state["wrongSinceRegen"] = 0
        state["regenCount"] += 1
        state["lastResult"] = "scrambled"
    else:
        state["lastResult"] = "wrong"
    save_state()
    return {"ok": False,
            "result": "scrambled" if scrambled else "wrong",
            "scrambled": scrambled,
            "cooldownRemaining": penalty}


def resolved_count():
    """How many addresses the firewall is currently admitting. Cached: the UI
    polls once a second and shelling out to pfctl that often is silly."""
    now = time.time()
    if now - _resolved_cache["at"] < 5:
        return _resolved_cache["n"]
    n = 0
    try:
        n = len(allowlist.table_list(allowlist.TABLE4)) + \
            len(allowlist.table_list(allowlist.TABLE6))
    except Exception:
        pass
    _resolved_cache["n"] = n
    _resolved_cache["at"] = now
    return n


def status_dict():
    now = int(time.time())
    active = state["locked"] and state["end"] > now
    threshold = int(state.get("punishThreshold", 0))
    since = int(state.get("wrongSinceRegen", 0))
    mode = state.get("mode", "total")
    return {
        "installed": True,
        "locked": active,
        "start": state["start"],
        "end": state["end"],
        "remaining": max(0, state["end"] - now) if active else 0,
        "wrongTotal": int(state.get("wrongTotal", 0)),
        "regenCount": int(state.get("regenCount", 0)),
        "punishThreshold": threshold if active else 0,
        # Wrong guesses remaining before the next scramble (strict "more than").
        "untilRegen": max(0, threshold + 1 - since) if active else 0,
        "cooldownRemaining": max(0, state["cooldownUntil"] - now),
        "lastResult": state["lastResult"],
        "mode": mode if active else "total",
        "allow": list(state.get("allow", [])) if active else [],
        "allowResolved": resolved_count() if (active and mode == "allow") else 0,
        "maxAllow": MAX_ALLOW,
        # True when the user asked to keep some domains but the machinery could
        # not deliver that, so they got a total ban. The UI must not silently
        # show "total" as though that is what was requested.
        "fellBack": bool(state.get("fellBack")) if active else False,
        "now": now,
    }


# ---- background enforcement -------------------------------------------------
def enforcer():
    tick = 0
    while True:
        try:
            with _lock:
                now = int(time.time())
                if state["locked"]:
                    if now >= state["end"]:
                        finish_unlock()
                    else:
                        _reassert(tick)
        except Exception as e:
            log("enforcer error:", e)
        tick += 1
        time.sleep(1)


def _reassert(tick):
    """Put reality back the way the state says it should be. Runs every second.

    Health is checked at 1 Hz and a reload happens ONLY when reality has
    actually diverged. The previous design reloaded blindly every 30 seconds,
    which was worse in both directions: it flushed the pf state table on that
    same clock -- tearing down every connection to the allowed domains twice a
    minute, all day -- while still leaving a 30-second window of unfiltered
    internet whenever something replaced our ruleset.

    `ruleset_is_ours()` closes that window: `pf_enabled()` alone only catches
    `pfctl -d`, not `pfctl -f /etc/pf.conf`, and not Docker, Little Snitch,
    Internet Sharing or a pf-using VPN swapping the ruleset with pf left on.
    """
    healthy = allowlist.pf_enabled() and allowlist.ruleset_is_ours()
    mode = state.get("mode")

    if not healthy:
        # Our rules are gone or pf is off. Whatever connections exist now were
        # judged by somebody else's ruleset, so this repair DOES flush states.
        log("ruleset not in force — repairing")
        if mode == "allow":
            _repair_allow()
        else:
            apply_total_block()
        return

    if mode == "allow":
        _reassert_allow_light()
        if tick % 30 == 0:
            _check_resolver()


def _reassert_allow_light():
    """Per-tick allow-mode checks that do not shell out to pfctl."""
    global _guard
    if _guard is None or not _guard.is_alive():
        log("dnsguard died — restarting")
        try:
            start_guard(state.get("allow", []),
                        state.get("upstreams") or list(FALLBACK_RESOLVERS))
        except Exception as e:
            log("dnsguard restart failed:", e)


def _check_resolver():
    """Put the resolver back if something moved it.

    This matters as much as the firewall check, but for the opposite reason:
    changing DNS back does not open the internet (pf still blocks :53 to
    anyone but our captured upstreams, so it fails closed) -- it breaks the
    ALLOWED domains. Left alone it would look like the ban malfunctioning.
    """
    for svc in list_network_services():
        out = _networksetup("-getdnsservers", svc)
        if out and out.returncode == 0 and "127.0.0.1" not in out.stdout:
            log("resolver changed on %r — putting it back" % svc)
            _networksetup("-setdnsservers", svc, "127.0.0.1")


def _repair_allow():
    """Full allow-mode repair, used only when the ruleset is not in force."""
    _reassert_allow_light()
    allowlist.write_ruleset(PF_PATH, "allow")
    ok, err = allowlist.load_ruleset(PF_PATH, flush_states=True)
    if not ok:
        log("pf reload failed:", err)
    _reseed_tables()
    _check_resolver()


# ---- HTTP -------------------------------------------------------------------
def read_ui():
    try:
        with open(UI_PATH, "rb") as f:
            return f.read()
    except Exception as e:
        log("ui.html missing:", e)
        return (b"<!doctype html><meta charset=utf-8>"
                b"<body style='font:15px -apple-system;background:#0a0d16;color:#e8ecf5;"
                b"padding:40px'>Internet Fast is running, but its interface file is "
                b"missing. The ban itself is unaffected.</body>")


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = "InternetFast"

    def _send(self, code, body, ctype="application/json"):
        data = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(data)
        except Exception:
            pass

    def _body(self):
        length = int(self.headers.get("Content-Length", "0") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            return json.loads(raw or b"{}")
        except Exception:
            return {}

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/", "/index.html"):
            self._send(200, read_ui(), "text/html; charset=utf-8")
        elif path == "/api/status":
            with _lock:
                self._send(200, json.dumps(status_dict()))
        else:
            self._send(404, json.dumps({"error": "not found"}))

    def do_POST(self):
        path = urlparse(self.path).path
        body = self._body()
        if path == "/api/lock":
            mode = body.get("mode", "total")
            with _lock:
                do_lock(body.get("durationSeconds", DEFAULT_DURATION),
                        mode=mode, allow=body.get("allow"))
                self._send(200, json.dumps(status_dict()))
        elif path == "/api/validate":
            # Lets the UI show the same verdict the daemon would reach, so the
            # cap and the parsing rules can never drift between the two.
            with _lock:
                self._send(200, json.dumps({
                    "allow": clean_allow_list(body.get("allow")),
                    "maxAllow": MAX_ALLOW}))
        elif path == "/api/unlock":
            guess = body.get("guess", None)
            if guess is None or not str(guess).isdigit() or not (0 <= int(guess) <= 99):
                self._send(400, json.dumps({"ok": False, "result": "invalid"}))
                return
            with _lock:
                result = do_unlock(int(guess))
                result["status"] = status_dict()
            self._send(200, json.dumps(result))
        else:
            self._send(404, json.dumps({"error": "not found"}))

    def log_message(self, *args):
        pass  # keep the launchd log quiet


def main():
    try:
        os.makedirs(BASE, exist_ok=True)
    except Exception:
        pass
    load_state()
    # On startup (incl. reboot): re-assert reality.
    now = int(time.time())
    if state["locked"] and now < state["end"]:
        apply_block()
    elif state["locked"]:
        finish_unlock()

    threading.Thread(target=enforcer, daemon=True).start()
    httpd = http.server.ThreadingHTTPServer((HOST, PORT), Handler)
    print("InternetFast serving on http://%s:%d" % (HOST, PORT), flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
