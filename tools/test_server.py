#!/usr/bin/python3
"""Tests for the daemon spine: domain handling, mode selection, fail-closed
behaviour, and DNS capture/restore. Runs without root and without network —
allowlist and dnsguard are replaced with fakes that record what they were told.
"""
import json
import os
import shutil
import sys
import tempfile
import types
import unittest

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_TMP = tempfile.mkdtemp(prefix="iftest-")
os.environ["INTERNETFAST_BASE"] = _TMP

# --- fakes, installed before server.py is imported --------------------------
calls = []


def _fake_allowlist():
    m = types.ModuleType("allowlist")
    m.TABLE4, m.TABLE6, m.TABLE_DNS = "iffree4", "iffree6", "ifdns"
    m.fail_load = False
    m.tables = {"iffree4": [], "iffree6": [], "ifdns": []}
    m.build_ruleset = lambda mode: "# %s ruleset\nblock drop all\n" % mode
    def write_ruleset(path, mode):
        calls.append(("write_ruleset", mode))
        open(path, "w").write(m.build_ruleset(mode))
    m.write_ruleset = write_ruleset
    def load_ruleset(path, flush_states=True):
        calls.append(("load_ruleset", path, flush_states))
        return (False, "boom") if m.fail_load else (True, "")
    m.load_ruleset = load_ruleset
    def table_replace(t, ips):
        calls.append(("table_replace", t, list(ips))); m.tables[t] = list(ips)
    m.table_replace = table_replace
    def table_add(t, ips):
        calls.append(("table_add", t, list(ips)))
        m.tables[t] = m.tables.get(t, []) + [i for i in ips if i not in m.tables.get(t, [])]
    m.table_add = table_add
    m.table_list = lambda t: list(m.tables.get(t, []))
    m.syntax_check = lambda p: (True, "")
    m.pf_enabled = lambda: True
    m.healthy = True
    m.ruleset_is_ours = lambda: m.healthy
    def unload():
        calls.append(("unload",))
    m.unload = unload
    return m


def _fake_dnsguard():
    m = types.ModuleType("dnsguard")
    import socket as _s
    m.FAMILY_V4, m.FAMILY_V6 = _s.AF_INET, _s.AF_INET6
    class DNSGuard(object):
        def __init__(self, host="127.0.0.1", port=53):
            self.host, self.port = host, port
            self.allowed, self.upstreams, self.started, self.stopped = [], [], False, False
            self.on_resolved = None
        def set_allowed(self, d): self.allowed = list(d); calls.append(("set_allowed", list(d)))
        def set_upstreams(self, u):
            # Mirror the real module: an upstream pointing back at our own
            # host:port is dropped as self-referential.
            self.upstreams = [x for x in u if not (x == self.host and self.port == 53)]
            calls.append(("set_upstreams", list(self.upstreams)))
        def get_upstreams(self): return list(self.upstreams)
        def start(self): self.started = True; calls.append(("guard_start",))
        def stop(self): self.stopped = True; calls.append(("guard_stop",))
        def is_alive(self): return self.started and not self.stopped
    m.DNSGuard = DNSGuard
    return m


sys.modules["allowlist"] = _fake_allowlist()
sys.modules["dnsguard"] = _fake_dnsguard()
sys.path.insert(0, os.path.join(REPO, "payload"))
import server  # noqa: E402
import allowlist as fake_allowlist  # noqa: E402


class Base(unittest.TestCase):
    def setUp(self):
        del calls[:]
        fake_allowlist.fail_load = False
        fake_allowlist.healthy = True
        fake_allowlist.tables = {"iffree4": [], "iffree6": [], "ifdns": []}
        server.state.update({
            "locked": False, "start": 0, "end": 0, "secret": None,
            "punishThreshold": 0, "wrongTotal": 0, "wrongSinceRegen": 0,
            "regenCount": 0, "streak": 0, "cooldownUntil": 0, "lastResult": "",
            "mode": "total", "allow": [], "upstreams": [], "savedDNS": {},
            "fellBack": False,
        })
        server._guard = None
        server._forget_all()
        server._resolved_cache.update({"n": 0, "at": 0})
        # Never touch the real machine's network config from a test.
        self.ns = []
        server._networksetup = lambda *a: self.ns.append(a) or types.SimpleNamespace(
            returncode=0, stdout="127.0.0.1\n")
        server.list_network_services = lambda: ["Wi-Fi", "Ethernet"]
        server.current_resolvers = lambda: ["192.168.1.1"]
        server.capture_dns_settings = lambda: {"Wi-Fi": [], "Ethernet": ["10.0.0.1"]}
        server.seed_addresses = lambda ds: (["93.184.216.34"], ["2606:2800::1"])


class TestDomains(Base):
    def test_normalizes_real_world_input(self):
        for raw, want in [
            ("Example.COM", "example.com"),
            ("https://www.example.com/some/path?q=1", "example.com"),
            ("http://example.com:8443", "example.com"),
            ("example.com.", "example.com"),
            ("  mail.google.com  ", "mail.google.com"),
            ("user@example.com", "example.com"),
        ]:
            self.assertEqual(server.normalize_domain(raw), want, raw)

    def test_rejects_non_domains(self):
        for raw in ["", "   ", "localhost", "192.168.1.1", "2606:2800::1",
                    "[::1]", "not a domain", "-bad.com", "bad-.com", "a..b",
                    "http://", None, 42, "com"]:
            self.assertIsNone(server.normalize_domain(raw), repr(raw))

    def test_www_stripped_so_it_does_not_waste_a_slot(self):
        self.assertEqual(server.clean_allow_list(["www.example.com", "example.com"]),
                         ["example.com"])

    def test_cap_and_dedupe(self):
        got = server.clean_allow_list(["a.com", "b.com", "A.com", "c.com", "d.com", "junk"])
        self.assertEqual(got, ["a.com", "b.com", "c.com"])
        self.assertLessEqual(len(got), server.MAX_ALLOW)

    def test_lookalike_domain_is_not_the_same_domain(self):
        # The suffix trap: these must stay distinct entries, never collapse.
        got = server.clean_allow_list(["example.com", "notevil-example.com"])
        self.assertEqual(got, ["example.com", "notevil-example.com"])


class TestLocking(Base):
    def test_allow_mode_brings_up_guard_and_hijacks_dns(self):
        server.do_lock(3600, mode="allow", allow=["example.com", "news.ycombinator.com"])
        self.assertTrue(server.state["locked"])
        self.assertEqual(server.state["mode"], "allow")
        self.assertEqual(server.state["allow"], ["example.com", "news.ycombinator.com"])
        self.assertIn(("write_ruleset", "allow"), calls)
        self.assertIn(("guard_start",), calls)
        self.assertTrue(server._guard.is_alive())
        # Resolver captured before the hijack, not after.
        self.assertEqual(server.state["upstreams"], ["192.168.1.1"])
        self.assertIn(("Wi-Fi",), [(a[1],) for a in self.ns if a[0] == "-setdnsservers"])

    def test_tables_are_populated_before_rules_load(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        names = [c[0] for c in calls]
        self.assertLess(names.index("table_replace"), names.index("load_ruleset"),
                        "rules must not load before the allow table exists, or the "
                        "allowed domains are unreachable in the gap")

    def test_upstream_resolvers_reach_both_pf_and_the_guard(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        self.assertIn(("table_replace", "ifdns", ["192.168.1.1"]), calls)
        self.assertIn(("set_upstreams", ["192.168.1.1"]), calls)

    def test_allow_mode_with_no_valid_domains_is_a_total_ban(self):
        server.do_lock(3600, mode="allow", allow=["", "nonsense", "!!!"])
        self.assertEqual(server.state["mode"], "total")
        self.assertEqual(server.state["allow"], [])
        self.assertIn(("write_ruleset", "total"), calls)
        # They typed something and got a blackout — do not present that as the
        # thing they asked for.
        self.assertTrue(server.status_dict()["fellBack"])

    def test_deliberate_empty_list_is_not_reported_as_a_fallback(self):
        # Choosing to keep nothing is a legitimate total ban, not a failure.
        server.do_lock(3600, mode="allow", allow=[])
        self.assertEqual(server.state["mode"], "total")
        self.assertFalse(server.status_dict()["fellBack"])

    def test_more_than_three_domains_are_capped(self):
        server.do_lock(3600, mode="allow",
                       allow=["a.com", "b.com", "c.com", "d.com", "e.com"])
        self.assertEqual(len(server.state["allow"]), 3)

    def test_fallback_is_reported_not_hidden(self):
        fake_allowlist.fail_load = True
        server.do_lock(3600, mode="allow", allow=["example.com"])
        self.assertTrue(server.status_dict()["fellBack"],
                        "user asked to keep domains and silently got a total ban")

    def test_successful_allow_ban_does_not_claim_a_fallback(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        self.assertFalse(server.status_dict()["fellBack"])

    def test_no_usable_resolver_means_no_allow_ban(self):
        # A machine whose only resolver is a local forwarder on 127.0.0.1:53
        # would leave the guard with nothing to forward to. Allow mode must
        # refuse rather than pretend, and the user still ends up blocked.
        server.current_resolvers = lambda: ["127.0.0.1"]
        server.do_lock(3600, mode="allow", allow=["example.com"])
        self.assertTrue(server.state["locked"])
        self.assertEqual(server.state["mode"], "total")
        self.assertTrue(server.status_dict()["fellBack"])

    def test_fails_closed_when_allowlist_setup_breaks(self):
        # The whole point: if allow mode cannot come up, the user still ends up
        # blocked. Never unblocked, never half-blocked.
        fake_allowlist.fail_load = True
        server.do_lock(3600, mode="allow", allow=["example.com"])
        self.assertTrue(server.state["locked"])
        self.assertEqual(server.state["mode"], "total")
        self.assertIn(("write_ruleset", "total"), calls)

    def test_duration_is_clamped(self):
        server.do_lock(5, mode="total")
        self.assertEqual(server.state["end"] - server.state["start"], server.MIN_DURATION)
        server.finish_unlock()
        server.do_lock(99 * 24 * 3600, mode="total")
        self.assertEqual(server.state["end"] - server.state["start"], server.MAX_DURATION)

    def test_cannot_relock_while_locked(self):
        server.do_lock(3600, mode="total")
        end = server.state["end"]
        server.do_lock(7200, mode="allow", allow=["example.com"])
        self.assertEqual(server.state["end"], end)
        self.assertEqual(server.state["mode"], "total")

    def test_state_persisted_before_enforcement(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        with open(os.path.join(_TMP, "state.json")) as f:
            on_disk = json.load(f)
        self.assertTrue(on_disk["locked"])
        self.assertEqual(on_disk["mode"], "allow")
        self.assertEqual(on_disk["allow"], ["example.com"])
        self.assertEqual(on_disk["savedDNS"], {"Wi-Fi": [], "Ethernet": ["10.0.0.1"]})


class TestTableDurability(Base):
    """A pfctl reload re-reads the table definitions out of the ruleset file.
    Anything dnsguard admitted since the ban started lives only in the daemon,
    so it has to be pushed back after every reload — otherwise the allowed
    domains break every time the enforcer re-asserts."""

    def test_reload_does_not_lose_admitted_addresses(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        # A CDN hands back a new address mid-ban.
        server._on_resolved(["203.0.113.7"], server.socket.AF_INET)
        server._on_resolved(["2001:db8::7"], server.socket.AF_INET6)
        self.assertIn("203.0.113.7", fake_allowlist.tables["iffree4"])
        # The enforcer re-asserts, which reloads the ruleset and empties tables.
        fake_allowlist.tables = {"iffree4": [], "iffree6": [], "ifdns": []}
        server._repair_allow()
        self.assertIn("203.0.113.7", fake_allowlist.tables["iffree4"],
                      "address admitted mid-ban was lost on reload")
        self.assertIn("2001:db8::7", fake_allowlist.tables["iffree6"])
        self.assertIn("93.184.216.34", fake_allowlist.tables["iffree4"],
                      "seed address was lost on reload")
        self.assertIn("192.168.1.1", fake_allowlist.tables["ifdns"],
                      "resolvers were lost on reload, so nothing can resolve")

    def test_repair_does_not_erase_a_concurrently_admitted_address(self):
        # The repair path runs while dnsguard is live. It must not use REPLACE
        # on the allow tables: the argument is computed from a snapshot taken
        # outside the lock, so an address admitted between the snapshot and the
        # write would be erased, and the browser would then be handed an
        # address pf drops. We simulate dnsguard admitting one mid-repair.
        server.do_lock(3600, mode="allow", allow=["example.com"])
        fired = []
        real_add = fake_allowlist.table_add

        def add_racing(t, ips):
            if t == "iffree4" and not fired:
                fired.append(1)
                server._on_resolved(["198.51.100.5"], server.socket.AF_INET)
            real_add(t, ips)

        fake_allowlist.table_add = add_racing
        try:
            server._repair_allow()
        finally:
            fake_allowlist.table_add = real_add
        self.assertTrue(fired, "the race was never triggered — test is vacuous")
        self.assertIn("198.51.100.5", fake_allowlist.tables["iffree4"],
                      "address admitted during the repair was erased by it")

    def test_repair_uses_add_not_replace_on_the_allow_tables(self):
        # Stated directly, so the guarantee above cannot be quietly undone.
        server.do_lock(3600, mode="allow", allow=["example.com"])
        del calls[:]
        server._repair_allow()
        replaced = [c[1] for c in calls if c[0] == "table_replace"]
        self.assertNotIn("iffree4", replaced)
        self.assertNotIn("iffree6", replaced)
        self.assertIn("ifdns", replaced, "<ifdns> must still be able to shrink")

    def test_repeat_answers_do_not_re_add(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        del calls[:]
        server._on_resolved(["203.0.113.7"], server.socket.AF_INET)
        server._on_resolved(["203.0.113.7"], server.socket.AF_INET)
        adds = [c for c in calls if c[0] == "table_add"]
        self.assertEqual(len(adds), 1, "same address admitted twice")

    def test_record_is_cleared_between_bans(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        server._on_resolved(["203.0.113.7"], server.socket.AF_INET)
        server.finish_unlock()
        server.do_lock(3600, mode="allow", allow=["other.com"])
        self.assertNotIn("203.0.113.7", fake_allowlist.tables["iffree4"],
                         "last ban's addresses carried into a new ban")


class TestEnforcerCadence(Base):
    """The enforcer used to reload the ruleset every 30 ticks, and the reload
    flushes pf's state table. That tore down every connection to the ALLOWED
    domains twice a minute for the whole ban — stalled video, dead downloads —
    while still leaving a 30-second window of unfiltered internet whenever
    something replaced our ruleset. Health is now checked every tick and a
    reload happens only when reality has diverged."""

    def test_a_healthy_ban_never_reloads_and_never_flushes(self):
        server.do_lock(86400, mode="allow", allow=["example.com"])
        del calls[:]
        for tick in range(600):           # ten minutes of a healthy ban
            server._reassert(tick)
        reloads = [c for c in calls if c[0] == "load_ruleset"]
        self.assertEqual(reloads, [],
                         "healthy ban reloaded the ruleset, which flushes "
                         "states and kills the allowed domains' connections")

    def test_a_swapped_ruleset_is_caught_within_one_tick(self):
        server.do_lock(86400, mode="allow", allow=["example.com"])
        del calls[:]
        fake_allowlist.healthy = False    # someone ran `pfctl -f /etc/pf.conf`
        server._reassert(1)               # not a multiple of 30
        reloads = [c for c in calls if c[0] == "load_ruleset"]
        self.assertEqual(len(reloads), 1, "swapped ruleset was not repaired")
        self.assertTrue(reloads[0][2],
                        "a repair must flush states: existing connections were "
                        "judged by somebody else's ruleset")

    def test_pf_switched_off_is_also_caught(self):
        server.do_lock(86400, mode="total")
        del calls[:]
        fake_allowlist.pf_enabled = lambda: False
        try:
            server._reassert(7)
            self.assertTrue([c for c in calls if c[0] == "load_ruleset"])
        finally:
            fake_allowlist.pf_enabled = lambda: True

    def test_applying_a_ban_does_flush(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        reloads = [c for c in calls if c[0] == "load_ruleset"]
        self.assertTrue(reloads and reloads[0][2],
                        "starting a ban must flush states or connections open "
                        "before the ban keep flowing straight through it")


class TestUnlocking(Base):
    def test_unlock_stops_guard_and_restores_dns(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        secret = server.state["secret"]
        del calls[:]; del self.ns[:]
        res = server.do_unlock(secret)
        self.assertTrue(res["ok"])
        self.assertFalse(server.state["locked"])
        self.assertIn(("guard_stop",), calls)
        self.assertIn(("unload",), calls)
        # Wi-Fi was on DHCP, so it must go back to "Empty", not to a literal IP.
        self.assertIn(("-setdnsservers", "Wi-Fi", "Empty"), self.ns)
        self.assertIn(("-setdnsservers", "Ethernet", "10.0.0.1"), self.ns)
        self.assertEqual(server.state["savedDNS"], {})

    def test_wrong_guess_keeps_the_ban_up(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        wrong = (server.state["secret"] + 1) % 100
        del calls[:]
        res = server.do_unlock(wrong)
        self.assertFalse(res["ok"])
        self.assertTrue(server.state["locked"])
        self.assertNotIn(("unload",), calls)
        self.assertNotIn(("guard_stop",), calls)

    def test_expiry_restores_everything(self):
        server.do_lock(60, mode="allow", allow=["example.com"])
        server.state["end"] = server.state["start"] - 1   # pretend the timer ran out
        del calls[:]
        server.finish_unlock()
        self.assertFalse(server.state["locked"])
        self.assertEqual(server.state["mode"], "total")
        self.assertIn(("guard_stop",), calls)


class TestStatus(Base):
    # The exact set of fields the daemon is allowed to expose. Adding a field
    # to status_dict() must be a deliberate act, not something that leaks in.
    EXPECTED_KEYS = {
        "installed", "locked", "start", "end", "remaining", "wrongTotal",
        "regenCount", "punishThreshold", "untilRegen", "cooldownRemaining",
        "lastResult", "mode", "allow", "allowResolved", "maxAllow", "now",
        "fellBack",
    }

    def test_status_exposes_exactly_the_expected_fields(self):
        server.do_lock(3600, mode="allow", allow=["example.com"])
        self.assertEqual(set(server.status_dict().keys()), self.EXPECTED_KEYS)

    def test_secret_never_leaves_the_daemon(self):
        # Checked over every possible secret rather than the one we happened to
        # roll: a substring test against a single random value passes by luck.
        # Substring-matching the serialised status is not a usable test: a
        # unix timestamp contains arbitrary digit pairs, so it fails at random.
        # What actually matters is that no field carries the value, which the
        # key-set test above pins exactly. Here we assert the stronger property
        # that the payload is byte-identical whatever the secret is.
        server.do_lock(3600, mode="allow", allow=["example.com"])
        server.state["secret"] = 0
        base = server.status_dict()
        for secret in range(100):
            server.state["secret"] = secret
            s = dict(server.status_dict())
            s["now"] = base["now"]          # the clock is allowed to move
            self.assertEqual(s, dict(base, now=base["now"]),
                             "status output varies with the secret")
            self.assertFalse([k for k in s if "secret" in k.lower()])

    def test_reports_mode_and_surviving_domains(self):
        server.do_lock(3600, mode="allow", allow=["example.com", "b.com"])
        fake_allowlist.tables["iffree4"] = ["1.2.3.4", "5.6.7.8"]
        fake_allowlist.tables["iffree6"] = ["2606::1"]
        s = server.status_dict()
        self.assertEqual(s["mode"], "allow")
        self.assertEqual(s["allow"], ["example.com", "b.com"])
        self.assertEqual(s["allowResolved"], 3)
        self.assertEqual(s["maxAllow"], 3)

    def test_idle_status_reveals_nothing(self):
        s = server.status_dict()
        self.assertFalse(s["locked"])
        self.assertEqual(s["allow"], [])
        self.assertEqual(s["mode"], "total")
        self.assertEqual(s["allowResolved"], 0)


class TestDNSCapture(unittest.TestCase):
    """capture/restore against networksetup's actual output shapes."""

    def setUp(self):
        self.replies = {}
        server.list_network_services = lambda: ["Wi-Fi", "Ethernet"]
        def fake_ns(*a):
            if a[0] == "-getdnsservers":
                return types.SimpleNamespace(returncode=0, stdout=self.replies.get(a[1], ""))
            return types.SimpleNamespace(returncode=0, stdout="")
        server._networksetup = fake_ns

    def test_dhcp_supplied_is_recorded_as_empty_not_as_a_sentence(self):
        # This exact sentence is what networksetup prints, and mistaking it for
        # a server address is how a tool leaves someone's DNS broken.
        self.replies["Wi-Fi"] = "There aren't any DNS Servers set on Wi-Fi.\n"
        self.replies["Ethernet"] = "8.8.8.8\n8.8.4.4\n"
        got = server.capture_dns_settings()
        self.assertEqual(got, {"Wi-Fi": [], "Ethernet": ["8.8.8.8", "8.8.4.4"]})


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2, exit=False)
    finally:
        shutil.rmtree(_TMP, ignore_errors=True)
