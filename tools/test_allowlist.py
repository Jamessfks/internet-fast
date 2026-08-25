#!/usr/bin/python3
"""
Unit tests for payload/allowlist.py.

Runs as a normal user with no network:  /usr/bin/python3 tools/test_allowlist.py

These tests are the substitute for `pfctl -n -f`, which needs root. They cannot
tell us that pf will *parse* the ruleset -- the lead has to run syntax_check()
for that -- but they can and do tell us that the ruleset says what we claim it
says: that the default deny covers every protocol, that port 53 never goes to
`any`, that every allowed destination is a table rather than a pinned address,
and that the `quick` ordering resolves the way the comments in the ruleset say
it does. Several tests are deliberately brittle: they freeze a decision so that
changing it has to be an argument someone makes on purpose, not a diff that
slips through.
"""

import os
import re
import stat
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(HERE)
PAYLOAD = os.path.join(REPO, "payload")
sys.path.insert(0, PAYLOAD)

import allowlist  # noqa: E402


# =============================================================================
# helpers -- a tiny pf.conf reader
# =============================================================================

def directives(text):
    """Non-blank, non-comment lines with runs of whitespace collapsed."""
    out = []
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        out.append(" ".join(s.split()))
    return out


def filter_rules(text):
    return [d for d in directives(text) if d.startswith(("pass", "block"))]


def pass_rules(text):
    return [d for d in directives(text) if d.startswith("pass")]


def dest_of(rule):
    """The destination token of a pf rule, or 'any' when unrestricted.

    `all` is pf's shorthand for `from any to any`, and a rule with no `to`
    clause at all also means any destination -- both answer 'any'.
    """
    toks = rule.split()
    if "all" in toks:
        return "any"
    for i, t in enumerate(toks):
        if t == "to" and i + 1 < len(toks):
            return toks[i + 1]
    return "any"


def has(rule, token):
    return token in rule.split()


def on_port(rule, port):
    """True when the rule names exactly this port.

    Substring matching is a trap here: `"port 53" in rule` is also true for
    `port 5353`, which would quietly make the DNS assertions vacuous.
    """
    return re.search(r"\bport %d\b" % port, rule) is not None


TOTAL = allowlist.build_ruleset("total")
ALLOW = allowlist.build_ruleset("allow")


# -----------------------------------------------------------------------------
# THE FROZEN LIST.
#
# Every pass rule in allow mode whose destination is NOT restricted to a
# specific address or table. Adding a `to any` pass rule -- or turning a
# destination-restricted rule into an unrestricted one -- makes
# test_no_new_unrestricted_destination_pass_rules fail, on purpose.
#
# Each entry below is a hole with a written justification in the ruleset itself.
# If you add one, put the justification there first.
# -----------------------------------------------------------------------------
FROZEN_UNRESTRICTED_DEST_PASS_RULES = frozenset([
    # IPv6 neighbour discovery + MLD. Root-only to craft; IPv6 dies without it.
    "pass out quick inet6 proto icmp6 all icmp6-type { routersol, routeradv, neighbrsol, neighbradv } no state",
    "pass in quick inet6 proto icmp6 all icmp6-type { routersol, routeradv, neighbrsol, neighbradv } no state",
    "pass out quick inet6 proto icmp6 all icmp6-type { 130, 131, 132, 143 } no state",
    "pass in quick inet6 proto icmp6 all icmp6-type { 130, 131, 132, 143 } no state",
    # Inbound ICMP/ICMPv6 errors (path-MTU discovery). Inbound only: not an exit.
    "pass in quick inet6 proto icmp6 all icmp6-type { unreach, toobig, timex, paramprob } no state",
    "pass in quick inet proto icmp all icmp-type { unreach, timex, paramprob } no state",
    # DHCP. Source port pinned below 1024, i.e. root-only to bind.
    "pass out quick inet proto udp from any port 68 to any port 67 no state",
    "pass in quick inet proto udp from any port 67 to any port 68 no state",
    "pass in quick inet6 proto udp from any port 547 to any port 546 no state",
])

# The only literal addresses allowed to appear anywhere in the ruleset. All three
# are non-routable link-local groups; none of them can carry a packet off the
# link. Everything else must be a table, so the DNS gatekeeper can keep it fresh.
FROZEN_LITERAL_ADDRESSES = frozenset([
    "224.0.0.251",   # mDNS IPv4 multicast group
    "ff02::fb",      # mDNS IPv6 multicast group
    "ff02::1:2",     # All-DHCP-Relay-Agents-and-Servers
])


class Recorder(object):
    """Stand-in for allowlist._pfctl that records argv instead of running it."""

    def __init__(self, results=None):
        self.calls = []
        self.results = results or {}

    def __call__(self, args, timeout=15):
        args = [str(a) for a in args]
        self.calls.append(args)
        for prefix, result in self.results.items():
            if tuple(args[:len(prefix)]) == prefix:
                return result
        return (0, "", "")

    def argv(self):
        return [" ".join(c) for c in self.calls]


class PfctlPatch(object):
    """Replace allowlist._pfctl with a recorder, and swallow the module's
    operational warnings so a passing run is quiet."""

    def __init__(self, recorder):
        self.recorder = recorder

    def __enter__(self):
        self.saved = allowlist._pfctl
        self.saved_warn = allowlist._warn
        self.warnings = []
        allowlist._pfctl = self.recorder
        allowlist._warn = self.warnings.append
        self.recorder.warnings = self.warnings
        return self.recorder

    def __exit__(self, *exc):
        allowlist._pfctl = self.saved
        allowlist._warn = self.saved_warn
        return False


# =============================================================================
# total mode -- the existing behaviour must not move
# =============================================================================

class TestTotalMode(unittest.TestCase):

    def test_total_is_exactly_todays_semantics(self):
        self.assertEqual(
            directives(TOTAL),
            ["set block-policy drop", "set skip on lo0", "block drop all"],
            "total mode must remain byte-for-byte the semantics of the shipped "
            "block-all ruleset; the allowlist feature is additive.")

    def test_total_matches_the_shipped_block_pf_conf(self):
        path = os.path.join(PAYLOAD, "block.pf.conf")
        with open(path) as f:
            shipped = f.read()
        self.assertEqual(directives(TOTAL), directives(shipped),
                         "build_ruleset('total') has drifted from %s" % path)

    def test_total_declares_no_tables(self):
        self.assertFalse([d for d in directives(TOTAL) if d.startswith("table")])


# =============================================================================
# build_ruleset is a pure function
# =============================================================================

class TestPurity(unittest.TestCase):

    def test_repeatable(self):
        self.assertEqual(allowlist.build_ruleset("allow"), allowlist.build_ruleset("allow"))
        self.assertEqual(allowlist.build_ruleset("total"), allowlist.build_ruleset("total"))

    def test_runs_no_subprocess(self):
        saved = subprocess.run

        def boom(*a, **kw):
            raise AssertionError("build_ruleset() shelled out; it must be pure")

        subprocess.run = boom
        try:
            allowlist.build_ruleset("allow")
            allowlist.build_ruleset("total")
        finally:
            subprocess.run = saved

    def test_unknown_mode_raises(self):
        for bad in ("", "TOTAL", "allowlist", None, 3):
            self.assertRaises(ValueError, allowlist.build_ruleset, bad)

    def test_output_is_plain_ascii_without_tabs(self):
        for name, text in (("total", TOTAL), ("allow", ALLOW)):
            text.encode("ascii")                      # raises if not
            self.assertNotIn("\t", text, "%s ruleset contains a tab" % name)
            self.assertTrue(text.endswith("\n"))


# =============================================================================
# allow mode -- the shape of the ruleset IS the security argument
# =============================================================================

class TestAllowModeShape(unittest.TestCase):

    def test_every_directive_is_recognised(self):
        for d in directives(ALLOW):
            self.assertTrue(d.startswith(("table ", "set ", "pass ", "block ")),
                            "unrecognised directive: %r" % d)

    def test_pf_conf_section_order(self):
        kinds = []
        for d in directives(ALLOW):
            kinds.append("table" if d.startswith("table") else
                         "set" if d.startswith("set") else "rule")
        # pf.conf(5) order: Tables, Options, ... Filtering.
        self.assertEqual(kinds, sorted(kinds, key=["table", "set", "rule"].index),
                         "tables must precede options, options must precede rules")

    def test_default_deny_is_the_first_rule_and_covers_every_protocol(self):
        rules = filter_rules(ALLOW)
        self.assertTrue(rules, "no filter rules at all")
        first = rules[0]
        self.assertEqual(first, "block drop log all")
        # No `proto` anywhere in it: this is what closes ICMP, ESP/AH (50/51),
        # GRE and SCTP, all of which SelfControl leaves wide open because it
        # only writes `block ... proto tcp` / `block ... proto udp`.
        self.assertNotIn("proto", first.split())
        # No direction: it blocks inbound too.
        self.assertNotIn("out", first.split())
        self.assertNotIn("in", first.split())
        # No `quick`: evaluation must continue on to the pass rules below.
        self.assertNotIn("quick", first.split())

    def test_it_is_the_only_block_rule(self):
        blocks = [r for r in filter_rules(ALLOW) if r.startswith("block")]
        self.assertEqual(len(blocks), 1,
                         "a second block rule breaks the quick-allowlist proof: %r" % blocks)

    def test_quick_semantics_resolve_the_way_we_claim(self):
        """The proof, mechanically.

        Claim: a packet is passed iff it matches one of the pass rules.
        Holds because (a) rule 0 is a non-quick catch-all block, (b) every other
        rule is `pass ... quick`. So either some pass matches and evaluation
        stops there with a pass, or none does and the only matching rule left is
        the block. No rule added below can re-block, and none added above can
        pre-empt without failing this test.
        """
        rules = filter_rules(ALLOW)
        self.assertNotIn("quick", rules[0].split())
        for r in rules[1:]:
            self.assertTrue(r.startswith("pass "), "non-pass rule after the catch-all: %r" % r)
            self.assertIn("quick", r.split(), "pass rule without `quick`: %r" % r)

    def test_every_pass_rule_is_explicitly_stateful_or_stateless(self):
        """Never inherit pf's default.

        Whether a bare `pass` creates state changed between pf versions; macOS's
        pf is an old import. If we guessed wrong and it were stateless, `block
        drop all` would kill every reply and nothing would work; if we guessed
        wrong the other way on the ND rules, link-local chatter would build junk
        state. So every rule says which it wants.
        """
        for r in pass_rules(ALLOW):
            self.assertTrue("keep state" in r or "no state" in r,
                            "pass rule leaves statefulness to the pf default: %r" % r)

    def test_tcp_pass_rules_require_a_syn(self):
        for r in pass_rules(ALLOW):
            if has(r, "tcp"):
                self.assertIn("flags S/SA", r,
                              "TCP pass rule without `flags S/SA`; after `pfctl -F states` "
                              "a mid-flight connection must not be able to resume: %r" % r)

    def test_no_pass_rule_mixes_protocols_in_a_list(self):
        """`proto { tcp udp } ... flags S/SA` depends on pfctl silently dropping
        the flags when it expands the list for UDP. Write the rules out."""
        for r in pass_rules(ALLOW):
            self.assertNotIn("proto {", r, "protocol list in a pass rule: %r" % r)

    def test_loopback_is_the_only_skipped_interface(self):
        skips = [d for d in directives(ALLOW) if d.startswith("set skip")]
        self.assertEqual(skips, ["set skip on lo0"],
                         "skipping anything but lo0 -- a utun*/ipsec* skip is a one-click VPN bypass")

    def test_ruleset_optimization_is_not_enabled(self):
        self.assertFalse([d for d in directives(ALLOW) if "ruleset-optimization" in d],
                         "the optimizer may reorder/merge rules; `quick` ordering carries "
                         "the security argument, so the loaded ruleset must be ours")


# =============================================================================
# tables, not pinned addresses
# =============================================================================

class TestTablesNotAddresses(unittest.TestCase):

    def test_all_three_tables_are_declared_persist(self):
        decls = [d for d in directives(ALLOW) if d.startswith("table ")]
        self.assertEqual(sorted(decls), sorted([
            "table <iffree4> persist",
            "table <iffree6> persist",
            "table <ifdns> persist",
        ]))

    def test_no_table_is_initialised_with_an_empty_list(self):
        """pf.conf(5): "The contents of a pre-existing table defined without a
        list of addresses to initialize it is not altered when pf.conf is
        loaded. A table initialized with the empty list, { }, will be cleared on
        load."

        The enforcer re-asserts the ruleset on a timer for the whole ban, so a
        `{ }` here would empty the table on every re-assert and cut the allowed
        sites off mid-ban with nothing in any log to explain it. This test
        exists to stop someone tidying one back in.
        """
        for d in directives(ALLOW):
            if d.startswith("table "):
                self.assertNotIn("{", d, "table initialised with a list is CLEARED on every "
                                         "`pfctl -f`, and we reload while the ban runs: %r" % d)

    def test_table_names_match_the_frozen_contract(self):
        self.assertEqual(allowlist.TABLE4, "iffree4")
        self.assertEqual(allowlist.TABLE6, "iffree6")
        self.assertEqual(allowlist.TABLE_DNS, "ifdns")

    def test_every_table_is_actually_referenced_by_a_rule(self):
        for t in allowlist.TABLES:
            refs = [r for r in pass_rules(ALLOW) if "<%s>" % t in r]
            self.assertTrue(refs, "<%s> is declared but no rule uses it" % t)

    def test_no_pinned_addresses(self):
        """The whole point: rules name tables, so `pfctl -t ... -T add` can admit
        a rotated CDN address with no rule reload. Any literal address in the
        rules is an address that went stale the moment it was written."""
        found = set()
        for d in directives(ALLOW):
            found.update(re.findall(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", d))
            found.update(re.findall(r"\b[0-9a-fA-F]{0,4}(?::[0-9a-fA-F]{0,4}){2,}\b", d))
        unexpected = found - FROZEN_LITERAL_ADDRESSES
        self.assertEqual(unexpected, set(),
                         "literal address(es) %r in the ruleset. Allowed destinations must be "
                         "table entries or the ban cannot follow a CDN. If this really is a "
                         "non-routable link-local group, add it to FROZEN_LITERAL_ADDRESSES "
                         "with a reason." % sorted(unexpected))


# =============================================================================
# DNS -- the bar's biggest hole
# =============================================================================

class TestDNS(unittest.TestCase):

    def test_port_53_is_never_permitted_to_any(self):
        """SelfControl writes `pass out proto {tcp,udp} from any to any port 53`.
        That single line means a hand-set resolver, or any DNS server on the
        internet, still answers, and the allowlist is decorative."""
        for r in pass_rules(ALLOW):
            if on_port(r, 53):
                self.assertNotEqual(dest_of(r), "any",
                                    "port 53 permitted to ANY host -- this is the exact hole we "
                                    "exist to close: %r" % r)

    def test_port_53_goes_only_to_the_captured_resolver_table(self):
        rules = [r for r in pass_rules(ALLOW) if on_port(r, 53)]
        self.assertEqual(len(rules), 2, "expected exactly udp+tcp port 53 rules, got %r" % rules)
        for r in rules:
            self.assertEqual(dest_of(r), "<%s>" % allowlist.TABLE_DNS)
            self.assertTrue(has(r, "out"), "DNS rule should be egress-only: %r" % r)
        self.assertEqual(sorted(("tcp" if has(r, "tcp") else "udp") for r in rules),
                         ["tcp", "udp"], "DNS needs TCP too, for truncated answers")

    def test_dns_rules_cover_both_address_families(self):
        """<ifdns> may hold v4 and v6 resolvers, so the rules deliberately carry
        no address-family keyword -- one pair covers both."""
        for r in pass_rules(ALLOW):
            if on_port(r, 53):
                self.assertNotIn("inet", r.split())
                self.assertNotIn("inet6", r.split())

    def test_encrypted_dns_stays_closed(self):
        for r in pass_rules(ALLOW):
            self.assertFalse(on_port(r, 853), "DoT must fail closed")


# =============================================================================
# address families
# =============================================================================

class TestAddressFamilies(unittest.TestCase):

    def test_both_families_are_present(self):
        fams = set()
        for r in pass_rules(ALLOW):
            if has(r, "inet"):
                fams.add("inet")
            if has(r, "inet6"):
                fams.add("inet6")
        self.assertEqual(fams, {"inet", "inet6"})

    def test_iffree4_rules_are_inet_and_iffree6_rules_are_inet6(self):
        for r in pass_rules(ALLOW):
            if "<iffree4>" in r:
                self.assertTrue(has(r, "inet"), "iffree4 rule is not inet: %r" % r)
                self.assertFalse(has(r, "inet6"), "iffree4 rule tagged inet6: %r" % r)
            if "<iffree6>" in r:
                self.assertTrue(has(r, "inet6"), "iffree6 rule is not inet6: %r" % r)

    def test_both_families_get_tcp_and_udp_to_the_allow_tables(self):
        seen = set()
        for r in pass_rules(ALLOW):
            for t, fam in (("<iffree4>", "inet"), ("<iffree6>", "inet6")):
                if t in r:
                    seen.add((fam, "tcp" if has(r, "tcp") else "udp"))
        self.assertEqual(seen, {("inet", "tcp"), ("inet", "udp"),
                                ("inet6", "tcp"), ("inet6", "udp")},
                         "UDP to the allow tables is HTTP/3 (QUIC); without it allowed "
                         "sites silently degrade or stall")

    def test_ipv6_neighbour_discovery_survives(self):
        """Without ND, IPv6 thrashes: every connection tries v6 first, stalls,
        and falls back, so even the allowed sites crawl."""
        nd = ["routersol", "routeradv", "neighbrsol", "neighbradv"]
        for direction in ("out", "in"):
            hits = [r for r in pass_rules(ALLOW)
                    if "icmp6" in r and has(r, direction) and all(t in r for t in nd)]
            self.assertTrue(hits, "no `pass %s` rule for ICMPv6 neighbour discovery" % direction)

    def test_mld_is_permitted(self):
        for direction in ("out", "in"):
            hits = [r for r in pass_rules(ALLOW)
                    if "icmp6" in r and has(r, direction) and "130" in r and "143" in r]
            self.assertTrue(hits, "MLD (%s) missing; ND depends on solicited-node "
                                  "multicast group membership" % direction)

    def test_pmtud_errors_are_permitted_inbound_in_both_families(self):
        """Path-MTU discovery, the concrete failure this prevents.

        Without the inbound error message, a large response from an ALLOWED
        site over any sub-1500 path (PPPoE at 1492, a phone tether, most VPNs)
        black-holes: the handshake completes and the transfer then stalls, which
        looks like the allowed site is broken rather than like the firewall did
        something.

        pf.conf(5) says these errors are already re-attached to the state of the
        flow they quote, so strictly these rules are belt-and-braces -- but they
        are inbound-only, so they cost nothing, and they cover the case where a
        router truncates the quoted header and fails pf's parameter check.
        """
        v6 = [r for r in pass_rules(ALLOW)
              if "icmp6" in r and has(r, "in") and "toobig" in r]
        self.assertTrue(v6, "IPv6 has no in-network fragmentation; without icmp6 toobig "
                            "large responses from allowed sites black-hole")
        v4 = [r for r in pass_rules(ALLOW)
              if "icmp6" not in r and "icmp" in r and has(r, "in") and "unreach" in r]
        self.assertTrue(v4, "IPv4 PMTUD is ICMP unreach code 4 (fragmentation needed); "
                            "there is no `toobig` in v4")

    def test_the_two_families_get_symmetric_icmp_error_treatment(self):
        """An asymmetry between v4 and v6 here needs a reason. There isn't one,
        so this test makes sure one cannot creep back in unnoticed."""
        def types(rules):
            out = set()
            for r in rules:
                body = r.split("icmp-type", 1)[-1].split("icmp6-type", 1)[-1]
                out.update(t.strip(" {},") for t in body.split() if t.strip(" {},").isalpha())
            return out - {"no", "state"}
        v6 = types([r for r in pass_rules(ALLOW)
                    if "icmp6" in r and has(r, "in") and "unreach" in r])
        v4 = types([r for r in pass_rules(ALLOW)
                    if "icmp6" not in r and "icmp" in r and has(r, "in")])
        # v4 has no separate `toobig`: it is unreach code 4.
        self.assertEqual(v6 - {"toobig"}, v4,
                         "v4 and v6 inbound ICMP error types diverged: v6=%r v4=%r" % (v6, v4))

    def test_icmp6_echo_and_redirect_stay_closed(self):
        for r in pass_rules(ALLOW):
            if "icmp6" in r:
                self.assertNotIn("echoreq", r, "ping6 is a covert channel and nothing needs it")
                self.assertNotIn("redir", r, "ICMPv6 redirects are an attack surface")


# =============================================================================
# THE LOUD TEST -- no new holes without an argument
# =============================================================================

class TestNoNewHoles(unittest.TestCase):

    def test_no_new_unrestricted_destination_pass_rules(self):
        actual = frozenset(r for r in pass_rules(ALLOW) if dest_of(r) == "any")
        added = actual - FROZEN_UNRESTRICTED_DEST_PASS_RULES
        removed = FROZEN_UNRESTRICTED_DEST_PASS_RULES - actual
        msg = []
        if added:
            msg.append(
                "\n\n  *** NEW `to any` PASS RULE(S) ***\n"
                "  " + "\n  ".join(sorted(added)) + "\n\n"
                "  A pass rule with an unrestricted destination lets traffic reach ANY host\n"
                "  on the internet on that port/protocol. That is how SelfControl's allowlist\n"
                "  loses: `to any port 53`, `to any port 123`, `to any port 5353`.\n"
                "  If this rule is genuinely necessary, write the justification into the\n"
                "  ruleset comment in payload/allowlist.py FIRST, then add it to\n"
                "  FROZEN_UNRESTRICTED_DEST_PASS_RULES here.")
        if removed:
            msg.append("\n\n  Frozen rule(s) no longer present (update the list if intended):\n"
                       "  " + "\n  ".join(sorted(removed)))
        self.assertEqual(actual, FROZEN_UNRESTRICTED_DEST_PASS_RULES, "".join(msg))

    def test_only_one_unrestricted_egress_rule_that_a_program_could_use(self):
        """Of the unrestricted-destination rules, all but one are inbound or
        ICMPv6 (root-only to craft). The exception is DHCPv4, whose source port
        68 is below 1024 and therefore also root-only to bind. So there is no
        unrestricted egress path reachable by an unprivileged process."""
        loose_egress = [r for r in pass_rules(ALLOW)
                        if dest_of(r) == "any" and has(r, "out") and "icmp" not in r]
        self.assertEqual(loose_egress,
                         ["pass out quick inet proto udp from any port 68 to any port 67 no state"],
                         "an unprivileged process may now reach an arbitrary internet host")

    def test_ntp_is_refused(self):
        """SelfControl opens `to any port 123`. We do not, and it is a win:
        it is a wide UDP tunnel any process can reach, and NTP sets the system
        clock -- the clock the ban's end time is measured against."""
        for d in directives(ALLOW):
            self.assertFalse(on_port(d, 123), "NTP is open: %r" % d)

    def test_mdns_never_leaves_the_link(self):
        rules = [r for r in pass_rules(ALLOW) if "5353" in r]
        self.assertTrue(rules)
        for r in rules:
            self.assertIn(dest_of(r), ("224.0.0.251", "ff02::fb"),
                          "mDNS to a routable destination is an exfil channel wearing a "
                          "Bonjour costume: %r" % r)
            self.assertTrue(has(r, "udp"), "there is no TCP mDNS: %r" % r)

    def test_no_inbound_connections_are_accepted(self):
        """Inbound passes exist only for DHCP replies, mDNS multicast and ICMPv6.
        Nothing accepts a new inbound TCP connection."""
        for r in pass_rules(ALLOW):
            if has(r, "in"):
                self.assertFalse(has(r, "tcp"), "inbound TCP pass rule: %r" % r)


# =============================================================================
# pfctl plumbing (no root: allowlist._pfctl is replaced by a recorder)
# =============================================================================

class TestFlushCadence(unittest.TestCase):
    """`pfctl -F states` belongs on the apply path and nowhere else.

    The enforcer re-asserts a running ban on a timer. If the re-assert flushed
    states, every connection to the ALLOWED domains would be torn down on that
    same timer for the whole ban -- stalled video, dead downloads, dropped
    websockets -- which would make the feature's central promise false while
    presenting as a flaky network.
    """

    def test_flush_happens_by_default(self):
        rec = Recorder()
        with PfctlPatch(rec):
            ok, err = allowlist.load_ruleset("/tmp/x.conf")
        self.assertTrue(ok, err)
        self.assertIn("-F states", rec.argv())

    def test_flush_can_be_suppressed_for_a_re_assert(self):
        rec = Recorder()
        with PfctlPatch(rec):
            ok, err = allowlist.load_ruleset("/tmp/x.conf", flush_states=False)
        self.assertTrue(ok, err)
        self.assertNotIn("-F states", rec.argv())
        self.assertIn("-f /tmp/x.conf", rec.argv())

    def test_a_failed_flush_does_not_discard_a_working_ban(self):
        # The rules are live and the ban IS up by this point. Reporting failure
        # would drop the user into a total blackout they never asked for.
        rec = Recorder(results={("-F", "states"): (1, "", "pfctl: permission")})
        with PfctlPatch(rec) as r:
            ok, err = allowlist.load_ruleset("/tmp/x.conf")
        self.assertTrue(ok, "a failed state flush threw away a live ban")
        self.assertTrue(r.warnings, "a failed state flush must at least warn")


class TestRulesetOwnership(unittest.TestCase):
    """pf_enabled() only catches `pfctl -d`. It does not catch `pfctl -f
    /etc/pf.conf`, nor Docker/Little Snitch/a pf-using VPN swapping the ruleset
    with pf left switched on -- which would otherwise buy unfiltered internet
    until the next scheduled re-assert."""

    def test_present_table_means_our_ruleset_is_resident(self):
        rec = Recorder()
        with PfctlPatch(rec):
            self.assertTrue(allowlist.ruleset_is_ours())
        self.assertTrue([c for c in rec.argv() if "-T show" in c])

    def test_absent_table_means_it_is_not(self):
        rec = Recorder(results={("-t",): (1, "", "pfctl: Table does not exist.")})
        with PfctlPatch(rec):
            self.assertFalse(allowlist.ruleset_is_ours())

    def test_an_empty_but_present_table_still_counts_as_ours(self):
        # A ban that has admitted no addresses yet is still in force.
        rec = Recorder(results={("-t",): (0, "", "")})
        with PfctlPatch(rec):
            self.assertTrue(allowlist.ruleset_is_ours())

    def test_it_never_raises(self):
        def boom(args, timeout=15):
            raise RuntimeError("pfctl exploded")
        saved = allowlist._pfctl
        allowlist._pfctl = boom
        try:
            self.assertFalse(allowlist.ruleset_is_ours())
        except Exception as e:
            self.fail("ruleset_is_ours raised at 1 Hz: %r" % (e,))
        finally:
            allowlist._pfctl = saved


class TestLoadRuleset(unittest.TestCase):

    def test_states_are_flushed_after_the_rules_are_loaded(self):
        rec = Recorder({("-s", "info"): (0, "Status: Enabled\n", "")})
        with PfctlPatch(rec):
            ok, err = allowlist.load_ruleset("/tmp/x.conf")
        self.assertTrue(ok, err)
        argv = rec.argv()
        self.assertIn("-F states", argv,
                      "without flushing the state table, every already-established "
                      "connection keeps flowing after the ban starts")
        self.assertLess(argv.index("-f /tmp/x.conf"), argv.index("-F states"),
                        "flush states AFTER loading the rules, or a connection can "
                        "re-establish under the old ruleset in the gap")

    def test_pf_is_enabled_when_it_was_off(self):
        rec = Recorder({("-s", "info"): (0, "Status: Disabled\n", "")})
        with PfctlPatch(rec):
            ok, err = allowlist.load_ruleset("/tmp/x.conf")
        self.assertTrue(ok, err)
        self.assertIn("-e", rec.argv())

    def test_already_enabled_is_not_an_error(self):
        rec = Recorder({("-s", "info"): (0, "Status: Disabled\n", ""),
                        ("-e",): (1, "", "pfctl: pf already enabled\n")})
        with PfctlPatch(rec):
            ok, err = allowlist.load_ruleset("/tmp/x.conf")
        self.assertTrue(ok, err)

    def test_a_parse_failure_aborts_before_touching_pf(self):
        rec = Recorder({("-f",): (1, "", "/tmp/x.conf:9: syntax error\n")})
        with PfctlPatch(rec):
            ok, err = allowlist.load_ruleset("/tmp/x.conf")
        self.assertFalse(ok)
        self.assertIn("syntax error", err)
        self.assertEqual(rec.argv(), ["-f /tmp/x.conf"],
                         "must not enable pf or flush states after a failed load")


class TestUnload(unittest.TestCase):

    def test_restores_the_system_ruleset_then_disables(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.unload()
        self.assertEqual(rec.argv(), ["-f /etc/pf.conf", "-d"],
                         "reload the system ruleset BEFORE disabling, so pf is never left "
                         "off with our rules resident for the next `pfctl -e` to reinstate")

    def test_pf_is_disabled_even_if_the_system_ruleset_will_not_load(self):
        rec = Recorder({("-f",): (1, "", "no such file\n")})
        with PfctlPatch(rec):
            allowlist.unload()
        argv = rec.argv()
        self.assertIn("-F rules", argv, "flush our rules rather than leave them loaded")
        self.assertEqual(argv[-1], "-d", "a ban that has ended must end")

    def test_unload_is_safe_when_no_ban_is_up(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.unload()
            allowlist.unload()
        self.assertEqual(rec.argv().count("-d"), 2)

    def test_we_never_write_to_etc_pf_conf(self):
        """SelfControl appends its anchor to the user's /etc/pf.conf and greps
        lines back out of it on stop. We only ever read it."""
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.unload()
        for call in rec.calls:
            if "/etc/pf.conf" in call:
                self.assertEqual(call[call.index("/etc/pf.conf") - 1], "-f",
                                 "/etc/pf.conf used other than as a read-only reload: %r" % call)
        with open(os.path.join(PAYLOAD, "allowlist.py")) as f:
            src = f.read()
        for line in src.splitlines():
            code = line.split("#", 1)[0]
            if "/etc/pf.conf" in code:
                for verb in ("open(", "write", "replace", "chmod", "unlink", "remove("):
                    self.assertNotIn(verb, code,
                                     "source line looks like it modifies /etc/pf.conf: %r" % line)


class TestPfEnabled(unittest.TestCase):

    def test_reads_pfctl_s_info(self):
        for out, expected in (("Status: Enabled for 0 days\n", True),
                              ("Status: Disabled\n", False),
                              ("", False)):
            rec = Recorder({("-s", "info"): (0, out, "")})
            with PfctlPatch(rec):
                self.assertIs(allowlist.pf_enabled(), expected)

    def test_returns_false_rather_than_raising(self):
        """Called once a second from the enforcer loop. An exception there stops
        the loop; answering False makes the caller re-assert the block, which is
        the right way to be wrong."""
        saved = subprocess.run

        def boom(*a, **kw):
            raise OSError("no /sbin/pfctl here")

        subprocess.run = boom
        try:
            self.assertIs(allowlist.pf_enabled(), False)
        finally:
            subprocess.run = saved

    def test_nonzero_exit_is_false(self):
        rec = Recorder({("-s", "info"): (1, "Status: Enabled\n", "operation not permitted")})
        with PfctlPatch(rec):
            self.assertIs(allowlist.pf_enabled(), False)


class TestTableOps(unittest.TestCase):

    def test_add_passes_validated_addresses_after_a_double_dash(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.table_add(allowlist.TABLE4, ["1.2.3.4", "5.6.7.8"])
        self.assertEqual(rec.calls, [["-t", "iffree4", "-T", "add", "--", "1.2.3.4", "5.6.7.8"]])

    def test_hostile_input_never_reaches_argv(self):
        """These addresses come out of DNS responses that arrived from the
        network, and pfctl runs as root."""
        hostile = ["1.2.3.4", "-T", "--", "; rm -rf /", "0.0.0.0/0", "8.8.8.8/24",
                   "$(id)", "example.com", "", None, 42, "1.2.3.4 5.6.7.8"]
        rec = Recorder()
        with PfctlPatch(rec) as p:
            allowlist.table_add(allowlist.TABLE4, hostile)
        self.assertEqual(rec.calls, [["-t", "iffree4", "-T", "add", "--", "1.2.3.4"]])
        self.assertTrue(p.warnings, "bad addresses must be reported, not dropped silently")

    def test_cidr_is_rejected(self):
        """A single accepted `0.0.0.0/0` would open the entire internet."""
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.table_add(allowlist.TABLE4, ["0.0.0.0/0"])
        self.assertEqual(rec.calls, [])

    def test_family_mismatches_are_dropped(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.table_add(allowlist.TABLE4, ["2606:4700::1111"])
            allowlist.table_add(allowlist.TABLE6, ["1.2.3.4"])
        self.assertEqual(rec.calls, [], "a v6 address in <iffree4> is inert under the `inet` "
                                        "rule; it must be reported, not silently stored")

    def test_ifdns_accepts_both_families(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.table_add(allowlist.TABLE_DNS, ["192.168.1.1", "2606:4700:4700::1111"])
        self.assertEqual(rec.calls,
                         [["-t", "ifdns", "-T", "add", "--", "192.168.1.1", "2606:4700:4700::1111"]])

    def test_ipv6_zone_id_is_stripped(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.table_add(allowlist.TABLE6, ["fe80::1%en0"])
        self.assertEqual(rec.calls, [["-t", "iffree6", "-T", "add", "--", "fe80::1"]],
                         "a pf table cannot hold a scoped address")

    def test_duplicates_are_collapsed(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.table_add(allowlist.TABLE4, ["1.2.3.4", "1.2.3.4", "01.2.3.4"])
        self.assertEqual(rec.calls, [["-t", "iffree4", "-T", "add", "--", "1.2.3.4"]])

    def test_replace_with_nothing_flushes(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.table_replace(allowlist.TABLE_DNS, [])
        self.assertEqual(rec.calls, [["-t", "ifdns", "-T", "flush"]],
                         "`-T replace` with no addresses is a pfctl error; an empty replace "
                         "means nothing is allowed, which is a flush")

    def test_replace_uses_replace(self):
        rec = Recorder()
        with PfctlPatch(rec):
            allowlist.table_replace(allowlist.TABLE_DNS, ["9.9.9.9"])
        self.assertEqual(rec.calls, [["-t", "ifdns", "-T", "replace", "--", "9.9.9.9"]])

    def test_list_parses_pfctl_show(self):
        rec = Recorder({("-t",): (0, "   1.2.3.4\n   2606:4700::1111\n\n", "")})
        with PfctlPatch(rec):
            self.assertEqual(allowlist.table_list(allowlist.TABLE4),
                             ["1.2.3.4", "2606:4700::1111"])

    def test_list_returns_empty_on_failure(self):
        rec = Recorder({("-t",): (1, "", "pfctl: Operation not permitted")})
        with PfctlPatch(rec):
            self.assertEqual(allowlist.table_list(allowlist.TABLE4), [])

    def test_unknown_table_name_raises(self):
        for bad in ("iffree", "ifdns; rm", "IFDNS", ""):
            self.assertRaises(ValueError, allowlist.table_add, bad, ["1.2.3.4"])
            self.assertRaises(ValueError, allowlist.table_list, bad)

    def test_table_stats_parses_per_address_counters(self):
        """The cheapest thing that buys something real against the residual
        shared-CDN hole: not enforcement, which needs an SNI proxy, but making
        the bypass legible after the fact."""
        out = ("   151.101.1.140\n"
               "\tCleared:     Tue Aug 25 09:00:00 2026\n"
               "\tIn/Block:    [ Packets: 0        Bytes: 0        ]\n"
               "\tIn/Pass:     [ Packets: 41       Bytes: 60123    ]\n"
               "\tOut/Block:   [ Packets: 0        Bytes: 0        ]\n"
               "\tOut/Pass:    [ Packets: 512      Bytes: 900001   ]\n"
               "   2606:4700::1111\n"
               "\tOut/Pass:    [ Packets: 3        Bytes: 240      ]\n")
        rec = Recorder({("-t",): (0, out, "")})
        with PfctlPatch(rec):
            stats = allowlist.table_stats(allowlist.TABLE4)
        self.assertEqual(rec.calls, [["-t", "iffree4", "-T", "show", "-v"]])
        self.assertEqual(stats, [("151.101.1.140", 512, 900001),
                                 ("2606:4700::1111", 3, 240)])

    def test_table_stats_is_empty_on_failure_and_validates_the_table(self):
        rec = Recorder({("-t",): (1, "", "Operation not permitted")})
        with PfctlPatch(rec):
            self.assertEqual(allowlist.table_stats(allowlist.TABLE4), [])
        self.assertRaises(ValueError, allowlist.table_stats, "nope")

    def test_table_for_ip(self):
        self.assertEqual(allowlist.table_for_ip("1.2.3.4"), allowlist.TABLE4)
        self.assertEqual(allowlist.table_for_ip("2606:4700::1111"), allowlist.TABLE6)
        self.assertEqual(allowlist.table_for_ip("fe80::1%en0"), allowlist.TABLE6)
        self.assertIsNone(allowlist.table_for_ip("example.com"))
        self.assertIsNone(allowlist.table_for_ip(None))


class TestWriteRuleset(unittest.TestCase):

    def test_writes_the_generated_text_root_only(self):
        d = tempfile.mkdtemp()
        path = os.path.join(d, "ban.pf.conf")
        allowlist.write_ruleset(path, "allow")
        with open(path) as f:
            self.assertEqual(f.read(), ALLOW)
        mode = stat.S_IMODE(os.stat(path).st_mode)
        self.assertEqual(mode, 0o600, "the ruleset is loaded by a root daemon; the logged-in "
                                      "user should not be able to read or edit it")
        allowlist.write_ruleset(path, "total")          # overwrite is fine
        with open(path) as f:
            self.assertEqual(f.read(), TOTAL)
        self.assertFalse(os.path.exists(path + ".tmp"))

    def test_bad_mode_writes_nothing(self):
        d = tempfile.mkdtemp()
        path = os.path.join(d, "ban.pf.conf")
        self.assertRaises(ValueError, allowlist.write_ruleset, path, "nope")
        self.assertEqual(os.listdir(d), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
