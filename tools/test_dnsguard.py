#!/usr/bin/python3
# -*- coding: utf-8 -*-
"""
Unit tests for payload/dnsguard.py.

Runs as a normal user: the guard binds an ephemeral high port instead of 53
(DNSGuard(port=0), which the frozen contract allows since port is a
constructor arg).  No network access is used or needed -- the "upstream
resolver" is a fake UDP server in this process, and the DNS wire messages it
speaks are built here with plain struct so a bug in dnsguard's own encoder
cannot hide behind itself.

    /usr/bin/python3 tools/test_dnsguard.py -v
"""

import os
import socket
import struct
import sys
import threading
import time
import unittest

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "payload"))

import dnsguard                                                   # noqa: E402
from dnsguard import DNSGuard                                     # noqa: E402


# =============================================================================
# independent DNS wire helpers (deliberately NOT dnsguard's)
# =============================================================================

def enc_name(name):
    out = b""
    for part in name.strip(".").split("."):
        if not part:
            continue
        out += bytes([len(part)]) + part.encode("ascii")
    return out + b"\x00"


def build_query(qname, qtype=1, qclass=1, txid=0x1234, rd=True, edns=None):
    """A client query.  `edns` = advertised UDP payload size, or None."""
    flags = 0x0100 if rd else 0x0000
    arcount = 1 if edns is not None else 0
    out = struct.pack("!6H", txid, flags, 1, 0, 0, arcount)
    out += enc_name(qname) + struct.pack("!HH", qtype, qclass)
    if edns is not None:
        out += b"\x00" + struct.pack("!HHIH", 41, edns, 0, 0)
    return out


def read_question(data):
    """Parse an uncompressed question (our builders never compress one)."""
    off = 12
    parts = []
    while data[off] != 0:
        ln = data[off]
        parts.append(data[off + 1:off + 1 + ln].decode("ascii"))
        off += 1 + ln
    off += 1
    qtype, qclass = struct.unpack_from("!HH", data, off)
    return ".".join(parts).lower(), qtype, qclass


def header_of(data):
    txid, flags, qd, an, ns, ar = struct.unpack_from("!6H", data, 0)
    return {
        "txid": txid, "flags": flags, "qd": qd, "an": an, "ns": ns, "ar": ar,
        "qr": bool(flags & 0x8000), "tc": bool(flags & 0x0200),
        "rd": bool(flags & 0x0100), "ra": bool(flags & 0x0080),
        "rcode": flags & 0x0F,
    }


class Builder(object):
    """Builds a response, WITH name compression, so dnsguard's pointer
    handling is exercised on every answer it parses."""

    def __init__(self, query, rcode=0, ra=True, aa=False):
        qname, qtype, qclass = read_question(query)
        txid, flags = struct.unpack_from("!2H", query, 0)
        out_flags = 0x8000 | (flags & 0x0100) | rcode
        if ra:
            out_flags |= 0x0080
        if aa:
            out_flags |= 0x0400
        self.buf = bytearray(struct.pack("!6H", txid, out_flags, 1, 0, 0, 0))
        self.offsets = {}
        self._name(qname)
        self.buf += struct.pack("!HH", qtype, qclass)
        self.an = 0
        self.ar = 0

    def _name(self, name):
        name = name.strip(".").lower()
        if name in self.offsets:
            self.buf += struct.pack("!H", 0xC000 | self.offsets[name])
            return
        self.offsets[name] = len(self.buf)
        for part in name.split("."):
            self.buf += bytes([len(part)]) + part.encode("ascii")
        self.buf += b"\x00"

    def _rr(self, owner, rtype, ttl, rdata):
        self._name(owner)
        self.buf += struct.pack("!HHIH", rtype, 1, ttl, len(rdata))
        self.buf += rdata
        self.an += 1

    def a(self, owner, ip, ttl=300):
        self._rr(owner, 1, ttl, socket.inet_aton(ip))
        return self

    def aaaa(self, owner, ip, ttl=300):
        self._rr(owner, 28, ttl, socket.inet_pton(socket.AF_INET6, ip))
        return self

    def cname(self, owner, target, ttl=300):
        self._name(owner)
        self.buf += struct.pack("!HHI", 5, 1, ttl)
        len_at = len(self.buf)
        self.buf += b"\x00\x00"
        start = len(self.buf)
        self._name(target)                       # may itself be compressed
        struct.pack_into("!H", self.buf, len_at, len(self.buf) - start)
        self.an += 1
        return self

    def https(self, owner, priority=1, target=".", v4=(), v6=(), ttl=300):
        rdata = bytearray(struct.pack("!H", priority))
        rdata += enc_name(target) if target != "." else b"\x00"
        if v4:
            blob = b"".join(socket.inet_aton(x) for x in v4)
            rdata += struct.pack("!HH", 4, len(blob)) + blob
        if v6:
            blob = b"".join(socket.inet_pton(socket.AF_INET6, x) for x in v6)
            rdata += struct.pack("!HH", 6, len(blob)) + blob
        self._rr(owner, 65, ttl, bytes(rdata))
        return self

    def cname_class(self, owner, target, rclass, ttl=300):
        """A CNAME in a class no client will ever follow."""
        self._name(owner)
        self.buf += struct.pack("!HHI", 5, rclass, ttl)
        len_at = len(self.buf)
        self.buf += b"\x00\x00"
        start = len(self.buf)
        self._name(target)
        struct.pack_into("!H", self.buf, len_at, len(self.buf) - start)
        self.an += 1
        return self

    def cname_empty_rdata(self, owner, ttl=300):
        """A CNAME whose rdata is zero bytes long."""
        self._name(owner)
        self.buf += struct.pack("!HHIH", 5, 1, ttl, 0)
        self.an += 1
        return self

    def opt(self, size=4096):
        self.buf += b"\x00" + struct.pack("!HHIH", 41, size, 0, 0)
        self.ar += 1
        return self

    def wire(self):
        out = bytearray(self.buf)
        struct.pack_into("!H", out, 6, self.an)
        struct.pack_into("!H", out, 10, self.ar)
        return bytes(out)


# =============================================================================
# fake upstream resolver (UDP, in-process, no network)
# =============================================================================

class FakeUpstream(object):
    def __init__(self, responder):
        self.responder = responder
        self.queries = []
        self._lock = threading.Lock()
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.settimeout(0.2)
        self.port = self.sock.getsockname()[1]
        self._stop = threading.Event()
        self._t = threading.Thread(target=self._loop)
        self._t.daemon = True
        self._t.start()

    def _loop(self):
        while not self._stop.is_set():
            try:
                data, peer = self.sock.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError:
                break
            with self._lock:
                self.queries.append(data)
            try:
                resp = self.responder(data)
            except Exception:
                resp = None
            if resp is not None:
                try:
                    self.sock.sendto(resp, peer)
                except OSError:
                    pass

    @property
    def count(self):
        with self._lock:
            return len(self.queries)

    def last_query(self):
        with self._lock:
            return self.queries[-1] if self.queries else None

    def stop(self):
        self._stop.set()
        try:
            self.sock.close()
        except Exception:
            pass
        self._t.join(timeout=2.0)


# =============================================================================
# clients
# =============================================================================

def udp_ask(port, wire, timeout=3.0):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.settimeout(timeout)
        s.sendto(wire, ("127.0.0.1", port))
        return s.recv(65535)
    finally:
        s.close()


def udp_send_only(port, wire):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.settimeout(0.4)
        s.sendto(wire, ("127.0.0.1", port))
        try:                       # drain any error reply so it can't leak
            s.recv(65535)
        except socket.timeout:
            pass
    finally:
        s.close()


def tcp_connect(port, timeout=3.0):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    s.connect(("127.0.0.1", port))
    return s


def tcp_read_message(sock):
    head = _read_n(sock, 2)
    if head is None:
        return None
    (length,) = struct.unpack("!H", head)
    return _read_n(sock, length)


def _read_n(sock, n):
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


# =============================================================================
# base fixture
# =============================================================================

class GuardCase(unittest.TestCase):
    allowed = ["example.com"]

    def setUp(self):
        self.upstream = FakeUpstream(self.respond)
        self.addCleanup(self.upstream.stop)
        self.logs = []
        self.calls = []
        self.guard = DNSGuard(host="127.0.0.1", port=0, timeout=0.4,
                              logger=self.logs.append)
        self.guard.set_upstreams(["127.0.0.1#%d" % self.upstream.port])
        self.guard.set_allowed(self.allowed)
        self.guard.on_resolved = self.on_resolved
        self.guard.start()
        self.addCleanup(self.guard.stop)
        self.port = self.guard.port

    def on_resolved(self, ips, family):
        self.calls.append((list(ips), family))

    # default zone -------------------------------------------------------
    def respond(self, query):
        qname, qtype, _qclass = read_question(query)
        b = Builder(query)
        if qname == "example.com" and qtype == 1:
            b.a("example.com", "93.184.216.34", ttl=86400)
        elif qname == "example.com" and qtype == 28:
            b.aaaa("example.com", "2606:2800:220:1::1")
        elif qname == "www.example.com" and qtype == 1:
            # CNAME chain + one off-chain record that must NOT be allow-listed
            b.cname("www.example.com", "cdn.example.net")
            b.a("cdn.example.net", "203.0.113.5")
            b.a("cdn.example.net", "203.0.113.6")
            b.a("sneaky.attacker.test", "198.51.100.9")
        elif qname == "svc.example.com" and qtype == 65:
            b.https("svc.example.com", 1, ".",
                    v4=["203.0.113.20"], v6=["2001:db8::20"])
        elif qname == "big.example.com" and qtype == 1:
            for i in range(60):
                b.a("big.example.com", "203.0.113.%d" % (i + 1))
        if header_of(query)["ar"]:
            b.opt(1232)
        return b.wire()

    # helpers ------------------------------------------------------------
    def decisions(self):
        return [l for l in self.logs
                if l.startswith("allow ") or l.startswith("deny ")]

    def all_ips(self):
        out = []
        for ips, _fam in self.calls:
            out.extend(ips)
        return out


# =============================================================================
# pure-function tests
# =============================================================================

class TestMatching(unittest.TestCase):
    def test_exact_and_subdomain(self):
        self.assertTrue(dnsguard.name_matches("example.com", "example.com"))
        self.assertTrue(dnsguard.name_matches("www.example.com", "example.com"))
        self.assertTrue(dnsguard.name_matches("a.b.c.example.com", "example.com"))
        self.assertTrue(dnsguard.name_matches("EXAMPLE.COM", "example.com"))
        self.assertTrue(dnsguard.name_matches("www.example.com.", "example.com"))

    def test_suffix_trap(self):
        """The whole point: bare endswith() would unblock these."""
        for bad in ("notevil-example.com", "notexample.com", "xexample.com",
                    "example.com.evil.test", "myexample.com",
                    "example.community"):
            self.assertFalse(dnsguard.name_matches(bad, "example.com"),
                             "%s must not match example.com" % bad)

    def test_normalize(self):
        self.assertEqual(dnsguard.normalize_domain(" Example.COM. "),
                         "example.com")
        self.assertEqual(dnsguard.normalize_domain("*.example.com"),
                         "example.com")
        for junk in ("", "   ", ".", "a b.com", "http://x.com", "a..b.com",
                     None, 7):
            self.assertEqual(dnsguard.normalize_domain(junk), "")

    def test_cap_of_three(self):
        g = DNSGuard(port=0, logger=lambda _l: None)
        g.set_allowed(["a.com", "b.com", "c.com", "d.com", "e.com"])
        self.assertEqual(g.get_allowed(), ["a.com", "b.com", "c.com"])


class TestNameParsing(unittest.TestCase):
    def test_compression_pointer(self):
        data = b"\x00" * 12 + enc_name("www.example.com") + b"\xc0\x10"
        labels, end = dnsguard.parse_name(data, 12)
        self.assertEqual(dnsguard.labels_to_text(labels), "www.example.com")
        self.assertEqual(end, 12 + len(enc_name("www.example.com")))
        labels2, end2 = dnsguard.parse_name(data, end)
        self.assertEqual(dnsguard.labels_to_text(labels2), "example.com")
        self.assertEqual(end2, end + 2)

    def test_pointer_loops_rejected(self):
        self.assertRaises(dnsguard.DNSFormatError,
                          dnsguard.parse_name, b"\x00" * 12 + b"\xc0\x0c", 12)
        self.assertRaises(dnsguard.DNSFormatError,
                          dnsguard.parse_name, b"\x00" * 12 + b"\xc0\xff", 12)

    def test_truncated_label(self):
        self.assertRaises(dnsguard.DNSFormatError,
                          dnsguard.parse_name, b"\x05abc", 0)


# =============================================================================
# allow / deny
# =============================================================================

class TestAllowDeny(GuardCase):
    def test_exact_domain_allowed(self):
        resp = udp_ask(self.port, build_query("example.com", 1, txid=0xAB01))
        h = header_of(resp)
        self.assertEqual(h["txid"], 0xAB01)
        self.assertEqual(h["rcode"], 0)
        self.assertEqual(h["an"], 1)
        self.assertTrue(h["qr"])
        self.assertTrue(h["rd"], "RD must be echoed from the query")
        self.assertEqual(self.all_ips(), ["93.184.216.34"])
        self.assertEqual(self.calls[0][1], socket.AF_INET)
        self.assertEqual(self.upstream.count, 1)

    def test_subdomain_allowed_with_cname_chain(self):
        udp_ask(self.port, build_query("www.example.com", 1))
        # both chain addresses, and NOT the off-chain injected record
        self.assertEqual(self.all_ips(), ["203.0.113.5", "203.0.113.6"])
        self.assertNotIn("198.51.100.9", self.all_ips())

    def test_deep_subdomain_allowed(self):
        self.guard.set_allowed(["example.com"])
        resp = udp_ask(self.port, build_query("a.b.c.example.com", 1))
        self.assertEqual(header_of(resp)["rcode"], 0)
        self.assertEqual(self.upstream.count, 1)

    def test_notevil_suffix_trap_is_denied(self):
        """notevil-example.com must NXDOMAIN and must never reach upstream."""
        resp = udp_ask(self.port,
                       build_query("notevil-example.com", 1, txid=0x7777))
        h = header_of(resp)
        self.assertEqual(h["rcode"], 3)
        self.assertEqual(h["txid"], 0x7777)
        self.assertEqual(h["an"], 0)
        self.assertEqual(self.upstream.count, 0)
        self.assertEqual(self.calls, [])

    def test_denied_name_nxdomain_echoes_question(self):
        q = build_query("facebook.com", 1, txid=0x0F0F)
        resp = udp_ask(self.port, q)
        h = header_of(resp)
        self.assertEqual(h["rcode"], 3)
        self.assertEqual(h["qd"], 1)
        self.assertTrue(h["ra"])
        self.assertEqual(read_question(resp), ("facebook.com", 1, 1))
        self.assertEqual(resp[12:12 + len(enc_name("facebook.com")) + 4],
                         q[12:12 + len(enc_name("facebook.com")) + 4])
        self.assertEqual(self.upstream.count, 0)

    def test_deny_is_fast(self):
        t0 = time.monotonic()
        for _ in range(25):
            udp_ask(self.port, build_query("ads.tracker.test", 1))
        self.assertLess(time.monotonic() - t0, 1.0)

    def test_aaaa_family_reported_as_v6(self):
        udp_ask(self.port, build_query("example.com", 28))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][1], socket.AF_INET6)
        self.assertEqual(self.calls[0][0], ["2606:2800:220:1::1"])

    def test_https_rr_hints_are_allowlisted(self):
        udp_ask(self.port, build_query("svc.example.com", 65))
        fams = dict((f, ips) for ips, f in self.calls)
        self.assertEqual(fams[socket.AF_INET], ["203.0.113.20"])
        self.assertEqual(fams[socket.AF_INET6], ["2001:db8::20"])

    def test_allowlist_change_takes_effect(self):
        self.assertEqual(header_of(udp_ask(
            self.port, build_query("other.test", 1)))["rcode"], 3)
        self.guard.set_allowed(["other.test"])
        self.assertEqual(header_of(udp_ask(
            self.port, build_query("other.test", 1)))["rcode"], 0)
        self.guard.set_allowed(["example.com"])
        self.assertEqual(header_of(udp_ask(
            self.port, build_query("other.test", 1)))["rcode"], 3)

    def test_log_line_per_decision(self):
        udp_ask(self.port, build_query("example.com", 1))
        udp_ask(self.port, build_query("blocked.test", 28))
        lines = self.decisions()
        self.assertEqual(len(lines), 2)
        self.assertIn("allow qname=example.com qtype=A", lines[0])
        self.assertIn("addrs=1", lines[0])
        self.assertIn("deny  qname=blocked.test qtype=AAAA", lines[1])
        self.assertIn("addrs=0", lines[1])


# =============================================================================
# THE ordering guarantee
# =============================================================================

class TestChainSmuggling(GuardCase):
    """An address reaches the firewall's allow table only if its owner is on
    the CNAME chain from the name the CLIENT asked for.

    An entry in <iffree4> is all-port, both-protocol egress to that address for
    the rest of the ban, so one smuggled address is a full tunnel out while the
    allowed site keeps working and nothing looks wrong. The threat is an
    upstream that answers creatively -- which for a self-ban tool is often just
    the user's own router.
    """

    allowed = ["example.com"]

    def setUp(self):
        self.custom = None
        GuardCase.setUp(self)

    def respond(self, query):
        if self.custom is not None:
            wire = bytearray(self.custom)
            struct.pack_into("!H", wire, 0, struct.unpack_from("!H", query, 0)[0])
            return bytes(wire)
        return GuardCase.respond(self, query)

    def admitted(self):
        out = []
        for ips, _fam in self.calls:
            out.extend(ips)
        return out

    def test_off_class_cname_cannot_extend_the_chain(self):
        # The only link is a CHAOS-class (3) CNAME, which no resolver client
        # would ever follow. There is no valid IN-class CNAME anywhere.
        q = build_query("example.com")
        b = Builder(q)
        b.cname_class("example.com", "proxy.attacker.test", 3)
        b.a("proxy.attacker.test", "203.0.113.99")
        self.custom = b.wire()
        udp_ask(self.port, q)
        self.assertNotIn("203.0.113.99", self.admitted(),
                         "an off-class CNAME smuggled an address into the firewall")

    def test_zero_length_cname_rdata_cannot_extend_the_chain(self):
        # parse_name does not know about rdlength, so an empty CNAME rdata
        # would otherwise borrow the following record's owner as its target.
        q = build_query("example.com")
        b = Builder(q)
        b.cname_empty_rdata("example.com")
        b.a("proxy.attacker.test", "203.0.113.98")
        self.custom = b.wire()
        udp_ask(self.port, q)
        self.assertNotIn("203.0.113.98", self.admitted(),
                         "a zero-length CNAME smuggled an address into the firewall")

    def test_a_real_cname_chain_still_works(self):
        # The guard against the above must not break the legitimate case.
        q = build_query("example.com")
        b = Builder(q)
        b.cname("example.com", "edge.cdn.test")
        b.a("edge.cdn.test", "198.51.100.20")
        self.custom = b.wire()
        udp_ask(self.port, q)
        self.assertIn("198.51.100.20", self.admitted(),
                      "a legitimate CNAME chain stopped being admitted")

    def test_a_reply_answering_a_different_question_is_refused(self):
        q = build_query("example.com")
        other = build_query("totally-unrelated.attacker.test")
        b = Builder(other)
        b.a("totally-unrelated.attacker.test", "203.0.113.97")
        self.custom = b.wire()
        resp = udp_ask(self.port, q)
        self.assertNotIn("203.0.113.97", self.admitted(),
                         "a mismatched question relocated the allow-list chain")
        self.assertEqual(header_of(resp)["rcode"], 2, "should be SERVFAIL")


class TestOrdering(GuardCase):
    """on_resolved must finish before the client can see the answer."""

    def setUp(self):
        self.timeline = []
        self.cb_finished = [False]
        GuardCase.setUp(self)

    def on_resolved(self, ips, family):
        # Simulate the real callback: it shells out to pfctl, so it is slow.
        time.sleep(0.30)
        self.calls.append((list(ips), family))
        self.cb_finished[0] = True
        self.timeline.append(("on_resolved returned", time.monotonic()))

    def test_callback_completes_before_response_is_written(self):
        t0 = time.monotonic()
        resp = udp_ask(self.port, build_query("example.com", 1))
        seen_at = time.monotonic()
        self.timeline.append(("client got response", seen_at))

        self.assertTrue(
            self.cb_finished[0],
            "response reached the client before on_resolved finished -- the "
            "browser would race pf and the allowed site would flap")
        self.assertEqual([n for n, _t in self.timeline],
                         ["on_resolved returned", "client got response"])
        self.assertLessEqual(self.timeline[0][1], self.timeline[1][1])
        self.assertGreaterEqual(
            seen_at - t0, 0.30,
            "the answer did not wait for the firewall callback")
        self.assertEqual(header_of(resp)["an"], 1)
        self.assertEqual(self.all_ips(), ["93.184.216.34"])

    def test_ordering_holds_on_the_tcp_path_too(self):
        sock = tcp_connect(self.port)
        try:
            q = build_query("example.com", 1)
            sock.sendall(struct.pack("!H", len(q)) + q)
            resp = tcp_read_message(sock)
        finally:
            sock.close()
        self.assertTrue(self.cb_finished[0])
        self.assertEqual(header_of(resp)["an"], 1)

    def test_ordering_holds_on_a_cache_hit(self):
        udp_ask(self.port, build_query("example.com", 1))
        self.cb_finished[0] = False
        del self.timeline[:]
        udp_ask(self.port, build_query("example.com", 1, txid=0x2222))
        self.assertEqual(self.upstream.count, 1, "second query must be cached")
        self.assertTrue(self.cb_finished[0],
                        "cached answers must re-arm the firewall table first")


# =============================================================================
# robustness
# =============================================================================

class TestMalformed(GuardCase):
    def test_garbage_does_not_kill_the_daemon(self):
        junk = [
            b"",                                       # empty datagram
            b"\x00",
            b"\xff" * 3,
            b"\x12\x34\x01\x00\x00\x01",               # half a header
            struct.pack("!6H", 1, 0x0100, 1, 0, 0, 0), # header, no question
            struct.pack("!6H", 2, 0x0100, 5, 0, 0, 0) + enc_name("a.test")
            + struct.pack("!HH", 1, 1),                # qdcount lies
            struct.pack("!6H", 3, 0x0100, 1, 0, 0, 0) + b"\xc0\x0c",
            struct.pack("!6H", 4, 0x0100, 1, 0, 0, 0) + b"\xc0\x20" + b"x" * 40,
            struct.pack("!6H", 5, 0x0100, 1, 0, 0, 0) + b"\xc8\x0c",
            struct.pack("!6H", 6, 0x0100, 1, 0, 0, 0) + b"\x40" + b"y" * 8,
            struct.pack("!6H", 7, 0x0100, 1, 0, 0, 0) + enc_name("a.test"),
            struct.pack("!6H", 8, 0x0100, 1, 9, 9, 9) + enc_name("a.test")
            + struct.pack("!HH", 1, 1),
            struct.pack("!6H", 9, 0x8180, 1, 0, 0, 0) + enc_name("a.test")
            + struct.pack("!HH", 1, 1),                # a response, not a query
            b"\x00" * 600,
            bytes(bytearray(range(256))) * 2,
        ]
        for blob in junk:
            udp_send_only(self.port, blob)

        # still alive, still deciding correctly
        self.assertEqual(header_of(udp_ask(
            self.port, build_query("blocked.test", 1)))["rcode"], 3)
        resp = udp_ask(self.port, build_query("example.com", 1))
        self.assertEqual(header_of(resp)["rcode"], 0)
        self.assertEqual(self.all_ips(), ["93.184.216.34"])

    def test_garbage_over_tcp(self):
        sock = tcp_connect(self.port)
        try:
            sock.sendall(struct.pack("!H", 4) + b"\x00\x01\x02\x03")
            try:
                tcp_read_message(sock)                 # FORMERR or a close
            except (socket.timeout, OSError):
                pass
        finally:
            sock.close()
        self.assertEqual(header_of(udp_ask(
            self.port, build_query("example.com", 1)))["rcode"], 0)

    def test_upstream_silence_is_servfail_not_a_hang(self):
        dead = FakeUpstream(lambda _q: None)
        self.addCleanup(dead.stop)
        self.guard.set_upstreams(["127.0.0.1#%d" % dead.port])
        t0 = time.monotonic()
        resp = udp_ask(self.port, build_query("example.com", 1), timeout=5.0)
        self.assertEqual(header_of(resp)["rcode"], 2)
        self.assertLess(time.monotonic() - t0, 4.0)

    def test_upstream_failover(self):
        dead = FakeUpstream(lambda _q: None)
        self.addCleanup(dead.stop)
        self.guard.set_upstreams(["127.0.0.1#%d" % dead.port,
                                  "127.0.0.1#%d" % self.upstream.port])
        resp = udp_ask(self.port, build_query("example.com", 1), timeout=5.0)
        self.assertEqual(header_of(resp)["rcode"], 0)
        self.assertEqual(self.all_ips(), ["93.184.216.34"])

    def test_no_upstream_configured(self):
        self.guard.set_upstreams([])
        resp = udp_ask(self.port, build_query("example.com", 1))
        self.assertEqual(header_of(resp)["rcode"], 2)

    def test_callback_exception_does_not_break_dns(self):
        boom = []

        def explode(ips, family):
            boom.append(ips)
            raise RuntimeError("pfctl exploded")

        self.guard.on_resolved = explode
        resp = udp_ask(self.port, build_query("example.com", 1))
        self.assertEqual(header_of(resp)["rcode"], 0)
        self.assertEqual(boom, [["93.184.216.34"]])
        self.guard.on_resolved = self.on_resolved
        self.guard.clear_cache()
        self.assertEqual(header_of(udp_ask(
            self.port, build_query("example.com", 1)))["rcode"], 0)

    def test_concurrent_queries(self):
        errors = []

        def worker(i):
            try:
                name = "example.com" if i % 2 else "blocked%d.test" % i
                want = 0 if i % 2 else 3
                r = udp_ask(self.port, build_query(name, 1, txid=i + 1),
                            timeout=5.0)
                h = header_of(r)
                if h["rcode"] != want or h["txid"] != i + 1:
                    errors.append((i, h))
            except Exception as e:
                errors.append((i, repr(e)))

        threads = [threading.Thread(target=worker, args=(i,))
                   for i in range(24)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=10)
        self.assertEqual(errors, [])


# =============================================================================
# TCP framing
# =============================================================================

class TestTCP(GuardCase):
    def test_length_prefix_roundtrip(self):
        sock = tcp_connect(self.port)
        try:
            q = build_query("example.com", 1, txid=0x5151)
            sock.sendall(struct.pack("!H", len(q)) + q)
            head = _read_n(sock, 2)
            (length,) = struct.unpack("!H", head)
            body = _read_n(sock, length)
            self.assertEqual(len(body), length)
            h = header_of(body)
            self.assertEqual(h["txid"], 0x5151)
            self.assertEqual(h["rcode"], 0)
            self.assertEqual(h["an"], 1)
        finally:
            sock.close()

    def test_pipelined_queries_on_one_connection(self):
        sock = tcp_connect(self.port)
        try:
            for i, (name, want) in enumerate([("example.com", 0),
                                              ("blocked.test", 3),
                                              ("www.example.com", 0)]):
                q = build_query(name, 1, txid=0x100 + i)
                sock.sendall(struct.pack("!H", len(q)) + q)
                resp = tcp_read_message(sock)
                h = header_of(resp)
                self.assertEqual(h["txid"], 0x100 + i)
                self.assertEqual(h["rcode"], want, name)
        finally:
            sock.close()

    def test_prefix_split_across_writes(self):
        sock = tcp_connect(self.port)
        try:
            q = build_query("example.com", 1, txid=0x6161)
            framed = struct.pack("!H", len(q)) + q
            for i in range(0, len(framed), 3):        # dribble it out
                sock.sendall(framed[i:i + 3])
                time.sleep(0.002)
            resp = tcp_read_message(sock)
            self.assertEqual(header_of(resp)["txid"], 0x6161)
            self.assertEqual(header_of(resp)["rcode"], 0)
        finally:
            sock.close()

    def test_tcp_denied_name(self):
        sock = tcp_connect(self.port)
        try:
            q = build_query("evil.test", 1)
            sock.sendall(struct.pack("!H", len(q)) + q)
            resp = tcp_read_message(sock)
            self.assertEqual(header_of(resp)["rcode"], 3)
            self.assertEqual(self.upstream.count, 0)
        finally:
            sock.close()


# =============================================================================
# EDNS0, truncation, cache
# =============================================================================

class TestEDNS(GuardCase):
    def test_opt_echoed_on_nxdomain(self):
        resp = udp_ask(self.port, build_query("blocked.test", 1, edns=4096))
        h = header_of(resp)
        self.assertEqual(h["rcode"], 3)
        self.assertEqual(h["ar"], 1, "client sent EDNS0, answer must have OPT")
        msg = dnsguard.parse_message(resp)
        rr = msg.opt()
        self.assertIsNotNone(rr)
        self.assertEqual(rr.rtype, 41)
        self.assertGreaterEqual(rr.rclass, 512)

    def test_no_opt_when_client_sent_none(self):
        resp = udp_ask(self.port, build_query("blocked.test", 1))
        self.assertEqual(header_of(resp)["ar"], 0)

    def test_query_forwarded_verbatim(self):
        q = build_query("example.com", 1, txid=0x3333, edns=4096)
        udp_ask(self.port, q)
        sent = self.upstream.last_query()
        self.assertEqual(sent[2:], q[2:], "EDNS0/flags must survive forwarding")
        self.assertNotEqual(sent[:2], q[:2], "upstream txid should be fresh")

    def test_large_answer_truncates_for_a_512_byte_client(self):
        resp = udp_ask(self.port, build_query("big.example.com", 1))
        h = header_of(resp)
        self.assertTrue(h["tc"], "must set TC for a non-EDNS0 client")
        self.assertLessEqual(len(resp), 512)
        self.assertEqual(h["an"], 0)
        # ...but the firewall still learned every address first
        self.assertEqual(len(self.all_ips()), 60)
        # and the TCP retry gets the whole thing (from cache)
        sock = tcp_connect(self.port)
        try:
            q = build_query("big.example.com", 1, txid=0x9999)
            sock.sendall(struct.pack("!H", len(q)) + q)
            full = tcp_read_message(sock)
        finally:
            sock.close()
        self.assertFalse(header_of(full)["tc"])
        self.assertEqual(header_of(full)["an"], 60)
        self.assertEqual(self.upstream.count, 1)

    def test_big_answer_fits_an_edns_client(self):
        resp = udp_ask(self.port, build_query("big.example.com", 1, edns=4096))
        self.assertFalse(header_of(resp)["tc"])
        self.assertEqual(header_of(resp)["an"], 60)


class TestCache(GuardCase):
    def test_second_query_is_served_from_cache(self):
        udp_ask(self.port, build_query("example.com", 1, txid=1))
        resp = udp_ask(self.port, build_query("example.com", 1, txid=2))
        self.assertEqual(self.upstream.count, 1)
        self.assertEqual(header_of(resp)["txid"], 2)
        self.assertEqual(header_of(resp)["an"], 1)

    def test_cache_hit_re_adds_addresses(self):
        """The pf table may have been rebuilt since; re-arm it every time."""
        for i in range(3):
            udp_ask(self.port, build_query("example.com", 1, txid=i + 1))
        self.assertEqual(self.upstream.count, 1)
        self.assertEqual(self.all_ips(),
                         ["93.184.216.34"] * 3)

    def test_ttl_capped_at_300(self):
        udp_ask(self.port, build_query("example.com", 1))   # upstream TTL 86400
        entries = list(self.guard._cache.values())
        self.assertEqual(len(entries), 1)
        left = entries[0].expires - time.monotonic()
        self.assertGreater(left, 0)
        self.assertLessEqual(left, dnsguard.MAX_CACHE_TTL + 0.5)

    def test_cache_hit_ages_the_ttl_down(self):
        resp1 = udp_ask(self.port, build_query("example.com", 1))
        msg1 = dnsguard.parse_message(resp1)
        entry = list(self.guard._cache.values())[0]
        entry.stored -= 30                                   # pretend 30s passed
        resp2 = udp_ask(self.port, build_query("example.com", 1))
        msg2 = dnsguard.parse_message(resp2)
        self.assertEqual(msg2.answers()[0].ttl, msg1.answers()[0].ttl - 30)

    def test_nodata_is_not_cached(self):
        udp_ask(self.port, build_query("empty.example.com", 1))
        udp_ask(self.port, build_query("empty.example.com", 1))
        self.assertEqual(self.upstream.count, 2)
        self.assertEqual(self.calls, [])

    def test_changing_upstreams_clears_cache(self):
        udp_ask(self.port, build_query("example.com", 1))
        self.guard.set_upstreams(["127.0.0.1#%d" % self.upstream.port])
        udp_ask(self.port, build_query("example.com", 1))
        self.assertEqual(self.upstream.count, 2)


# =============================================================================
# is_alive() -- Amendment 1; the daemon restarts the guard when this goes False
# =============================================================================

class TestIsAlive(GuardCase):
    def test_alive_after_start(self):
        self.assertTrue(self.guard.is_alive())
        udp_ask(self.port, build_query("example.com", 1))
        self.assertTrue(self.guard.is_alive())

    def test_not_alive_before_start(self):
        g = DNSGuard(port=0, logger=lambda _l: None)
        self.assertFalse(g.is_alive())

    def test_not_alive_after_stop(self):
        self.guard.stop()
        self.assertFalse(self.guard.is_alive())
        for _ in range(5):                    # stays False, and stays cheap
            self.assertFalse(self.guard.is_alive())
        self.guard.stop()                     # idempotent
        self.assertFalse(self.guard.is_alive())

    def test_not_alive_when_a_listener_thread_is_killed(self):
        """Kill the UDP listener out from under the guard, sockets still open."""
        import ctypes

        victim = [t for t in self.guard._threads
                  if t.name == "dnsguard-udp"][0]
        self.assertTrue(victim.is_alive())
        killed = ctypes.pythonapi.PyThreadState_SetAsyncExc(
            ctypes.c_ulong(victim.ident), ctypes.py_object(SystemExit))
        self.assertEqual(killed, 1, "could not inject into the listener thread")

        deadline = time.monotonic() + 5.0
        while victim.is_alive() and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertFalse(victim.is_alive(), "listener thread did not die")

        # sockets are still open, so a naive check would wrongly say True
        self.assertGreaterEqual(self.guard._udp_sock.fileno(), 0)
        self.assertFalse(self.guard.is_alive(),
                         "is_alive() must notice a dead listener thread")

    def test_not_alive_when_socket_is_closed(self):
        self.guard._tcp_sock.close()
        self.assertFalse(self.guard.is_alive())

    def test_never_raises(self):
        real = self.guard._udp_sock
        self.addCleanup(real.close)
        for broken in (None, object()):
            self.guard._udp_sock = broken
            self.assertFalse(self.guard.is_alive())
        self.guard._udp_sock = real
        self.guard._running = False
        self.assertFalse(self.guard.is_alive())


if __name__ == "__main__":
    unittest.main(verbosity=2)
