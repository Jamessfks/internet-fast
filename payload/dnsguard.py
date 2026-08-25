#!/usr/bin/python3
# -*- coding: utf-8 -*-
"""
dnsguard.py -- the DNS gatekeeper for Internet Fast's allowlist ban mode.

While an "allow" ban is running, pf default-denies every packet and the system
resolver is pointed at 127.0.0.1.  This module is what answers on that address.
It is the *only* thing on the machine that can turn a name into an address, so
it is the real enforcement point of the ban:

  * a name on the allowlist (or a subdomain of one) is forwarded to the
    resolvers we captured before the hijack, and
  * everything else gets an immediate NXDOMAIN -- no upstream call, no wait.

THE ONE ORDERING RULE
---------------------
Every A/AAAA we are about to hand a client must already be in pf's allow table
by the time the client sees it, otherwise the browser opens a connection to an
address the firewall still blocks and the "allowed" site fails intermittently.
So: `on_resolved(ips, family)` is called -- and must RETURN -- before the
response bytes are written to the socket.

This is enforced structurally rather than by discipline: `_handle_query()` is
the only thing that produces response bytes, it calls the callback itself, and
the socket write lives in its *caller*.  A response therefore cannot physically
be written until `_handle_query()` has returned, which it cannot do until the
callback has finished.  Don't move the socket write inside `_handle_query()`.

Design notes worth knowing before you edit
------------------------------------------
* Pure Python 3.9 stdlib.  No dnspython, no f-string `=`, no match, no `X | Y`
  annotations -- /usr/bin/python3 on macOS is 3.9.6 and that is the interpreter
  the root LaunchDaemon uses.
* Wire format is parsed by hand, including compression pointers, because the
  answer we get back from upstream uses them everywhere.
* Allowed queries are forwarded *verbatim* (only the transaction ID is
  swapped), and the upstream reply is returned verbatim (only the transaction
  ID is swapped back).  That is the cheapest way to be correct about EDNS0:
  whatever OPT record the client sent goes upstream untouched and whatever OPT
  record upstream sent comes back untouched.  We never rebuild an answer.
* We only allow-list addresses that hang off the CNAME chain rooted at the
  question name.  A resolver that stuffed extra A records into the answer
  cannot use us to punch arbitrary holes in the firewall.
* HTTPS/SVCB ipv4hint/ipv6hint addresses count too: Chrome and Safari query
  type 65 and will happily connect straight to a hint address, which would trip
  over the firewall exactly like a missed CNAME hop.

Interface (frozen by CONTRACT.md):
    g = DNSGuard(host="127.0.0.1", port=53)
    g.on_resolved = lambda ips, family: table_add(...)
    g.set_upstreams(["8.8.8.8", "1.1.1.1"])
    g.set_allowed(["example.com"])
    g.start() ... g.stop()

`family` is a socket address family constant -- socket.AF_INET (2) or
socket.AF_INET6 (30 on macOS) -- exported here as FAMILY_V4 / FAMILY_V6 so the
caller never has to hardcode the number.  The callback is invoked at most once
per family per query and only when there is at least one address to report.
"""

import errno
import socket
import struct
import sys
import threading
import time
import traceback

try:
    import secrets as _secrets

    def _rand16():
        return _secrets.randbits(16)
except Exception:                                          # pragma: no cover
    import random as _random

    def _rand16():
        return _random.randrange(0, 65536)


# ---- wire constants ---------------------------------------------------------
CLASS_IN = 1

TYPE_A = 1
TYPE_NS = 2
TYPE_CNAME = 5
TYPE_SOA = 6
TYPE_PTR = 12
TYPE_MX = 15
TYPE_TXT = 16
TYPE_AAAA = 28
TYPE_SRV = 33
TYPE_OPT = 41
TYPE_SVCB = 64
TYPE_HTTPS = 65
TYPE_ANY = 255

_TYPE_NAMES = {
    TYPE_A: "A", TYPE_NS: "NS", TYPE_CNAME: "CNAME", TYPE_SOA: "SOA",
    TYPE_PTR: "PTR", TYPE_MX: "MX", TYPE_TXT: "TXT", TYPE_AAAA: "AAAA",
    TYPE_SRV: "SRV", TYPE_OPT: "OPT", TYPE_SVCB: "SVCB", TYPE_HTTPS: "HTTPS",
    TYPE_ANY: "ANY",
}

RCODE_NOERROR = 0
RCODE_FORMERR = 1
RCODE_SERVFAIL = 2
RCODE_NXDOMAIN = 3
RCODE_NOTIMP = 4
RCODE_REFUSED = 5

FLAG_QR = 0x8000
FLAG_AA = 0x0400
FLAG_TC = 0x0200
FLAG_RD = 0x0100
FLAG_RA = 0x0080

FAMILY_V4 = socket.AF_INET
FAMILY_V6 = socket.AF_INET6

# ---- tunables ---------------------------------------------------------------
MAX_ALLOWED_DOMAINS = 3       # the ban's whole point; enforced here too
MAX_CACHE_TTL = 300           # contract: min(TTL, 300)
MIN_CACHE_TTL = 1
MAX_CACHE_ENTRIES = 2048
UPSTREAM_TIMEOUT = 2.0        # per resolver, then fail over to the next one
DEFAULT_UDP_SIZE = 512        # what a client without EDNS0 can take
OUR_EDNS_SIZE = 1232
POLL_INTERVAL = 0.25          # how often the accept/recv loops check for stop
TCP_IDLE_TIMEOUT = 8.0
MAX_TCP_MESSAGE = 65535


class DNSFormatError(Exception):
    """The bytes on the wire are not a DNS message we can make sense of."""


# =============================================================================
# name handling
# =============================================================================

def parse_name(data, offset, _max_jumps=32):
    """Decode a (possibly compressed) name.

    Returns (labels, end_offset) where end_offset is the offset just past the
    name *as it appeared at `offset`* -- i.e. past the 2-byte pointer if the
    name was compressed, which is what the caller needs to keep walking.
    """
    labels = []
    end = None
    jumps = 0
    total = 0
    n = len(data)
    while True:
        if offset < 0 or offset >= n:
            raise DNSFormatError("name runs past end of message")
        ln = data[offset]
        kind = ln & 0xC0
        if kind == 0xC0:
            if offset + 1 >= n:
                raise DNSFormatError("truncated compression pointer")
            ptr = ((ln & 0x3F) << 8) | data[offset + 1]
            if end is None:
                end = offset + 2
            jumps += 1
            if jumps > _max_jumps:
                raise DNSFormatError("compression pointer chain too long")
            # Pointers must go strictly backwards; that alone makes loops
            # impossible, which is the whole reason a malformed packet can't
            # spin a worker thread forever.
            if ptr >= offset:
                raise DNSFormatError("compression pointer does not go backwards")
            offset = ptr
            continue
        if kind != 0:
            raise DNSFormatError("reserved label type 0x%02x" % ln)
        offset += 1
        if ln == 0:
            if end is None:
                end = offset
            break
        if offset + ln > n:
            raise DNSFormatError("label runs past end of message")
        labels.append(data[offset:offset + ln])
        offset += ln
        total += ln + 1
        if total > 255:
            raise DNSFormatError("name longer than 255 bytes")
    return labels, end


def encode_name(labels):
    """Labels -> uncompressed wire name."""
    out = bytearray()
    for lab in labels:
        if not lab or len(lab) > 63:
            raise DNSFormatError("bad label length")
        out.append(len(lab))
        out += lab
    out.append(0)
    if len(out) > 255:
        raise DNSFormatError("name longer than 255 bytes")
    return bytes(out)


def labels_to_text(labels):
    """Lowercased dotted text, no trailing dot.  Root is ''."""
    try:
        return b".".join(labels).decode("ascii").lower()
    except UnicodeDecodeError:
        # Non-ASCII on the wire (should be punycode); keep it printable and
        # comparable without blowing up.
        return b".".join(labels).decode("latin-1").lower()


def text_to_labels(text):
    text = text.strip().strip(".")
    if not text:
        return []
    return [p.encode("idna") if _needs_idna(p) else p.encode("ascii")
            for p in text.split(".")]


def _needs_idna(part):
    try:
        part.encode("ascii")
        return False
    except UnicodeEncodeError:
        return True


def normalize_domain(text):
    """Normalise one allowlist entry, or return '' if it is unusable."""
    if not isinstance(text, str):
        return ""
    d = text.strip().lower()
    if d.startswith("*."):
        d = d[2:]
    d = d.strip(".")
    if not d or "/" in d or " " in d or ".." in d:
        return ""
    try:
        labels = text_to_labels(d)
    except Exception:
        return ""
    if not labels:
        return ""
    return labels_to_text(labels)


def name_matches(qname, domain):
    """True if `qname` is `domain` or a subdomain of it.

    Suffix matching happens on label boundaries, so "notevil-example.com"
    does NOT match "example.com".  This is the trap that a naive
    `qname.endswith(domain)` falls into, and it would quietly unblock the
    entire internet-shaped set of lookalike hostnames.
    """
    if not domain:
        return False
    q = qname.strip(".").lower()
    d = domain.strip(".").lower()
    return q == d or q.endswith("." + d)


# =============================================================================
# message parsing
# =============================================================================

class Record(object):
    __slots__ = ("section", "name", "rtype", "rclass", "ttl", "ttl_offset",
                 "rdlength", "rdata_offset")

    def __init__(self, section, name, rtype, rclass, ttl, ttl_offset,
                 rdlength, rdata_offset):
        self.section = section
        self.name = name
        self.rtype = rtype
        self.rclass = rclass
        self.ttl = ttl
        self.ttl_offset = ttl_offset
        self.rdlength = rdlength
        self.rdata_offset = rdata_offset


class Message(object):
    __slots__ = ("txid", "flags", "counts", "qlabels", "qname", "qtype",
                 "qclass", "records")

    def __init__(self):
        self.txid = 0
        self.flags = 0
        self.counts = (0, 0, 0, 0)
        self.qlabels = None
        self.qname = ""
        self.qtype = 0
        self.qclass = 0
        self.records = []

    # -- header helpers ----------------------------------------------------
    @property
    def opcode(self):
        return (self.flags >> 11) & 0x0F

    @property
    def rcode(self):
        return self.flags & 0x0F

    @property
    def rd(self):
        return bool(self.flags & FLAG_RD)

    @property
    def tc(self):
        return bool(self.flags & FLAG_TC)

    def opt(self):
        for rr in self.records:
            if rr.rtype == TYPE_OPT:
                return rr
        return None

    def answers(self):
        return [rr for rr in self.records if rr.section == "an"]


def parse_message(data, questions_only=False):
    """Parse a DNS message.  Raises DNSFormatError on anything we can't trust."""
    if len(data) < 12:
        raise DNSFormatError("shorter than a DNS header")
    txid, flags, qd, an, ns, ar = struct.unpack_from("!6H", data, 0)
    msg = Message()
    msg.txid = txid
    msg.flags = flags
    msg.counts = (qd, an, ns, ar)

    off = 12
    if qd == 0:
        raise DNSFormatError("no question")
    if qd != 1:
        # Nothing in the wild sends more than one question and the semantics
        # are undefined; treat it as malformed rather than guessing.
        raise DNSFormatError("qdcount=%d" % qd)
    labels, off = parse_name(data, off)
    if off + 4 > len(data):
        raise DNSFormatError("truncated question")
    msg.qlabels = labels
    msg.qname = labels_to_text(labels)
    msg.qtype, msg.qclass = struct.unpack_from("!HH", data, off)
    off += 4

    if questions_only and an == 0 and ns == 0 and ar == 0:
        return msg

    for section, count in (("an", an), ("ns", ns), ("ar", ar)):
        for _ in range(count):
            if off >= len(data):
                raise DNSFormatError("truncated %s section" % section)
            rname, off = parse_name(data, off)
            if off + 10 > len(data):
                raise DNSFormatError("truncated RR header")
            rtype, rclass, ttl, rdlength = struct.unpack_from("!HHIH", data, off)
            ttl_offset = off + 4
            off += 10
            if off + rdlength > len(data):
                raise DNSFormatError("rdata runs past end of message")
            msg.records.append(Record(section, labels_to_text(rname), rtype,
                                      rclass, ttl, ttl_offset, rdlength, off))
            off += rdlength
    return msg


def edns_udp_size(msg):
    """Client's advertised UDP payload size (OPT class field), or 512."""
    rr = msg.opt()
    if rr is None:
        return DEFAULT_UDP_SIZE
    # RFC 6891: values below 512 are meaningless; clamp rather than believe it.
    return max(DEFAULT_UDP_SIZE, min(rr.rclass, MAX_TCP_MESSAGE))


def edns_do_bit(msg):
    rr = msg.opt()
    if rr is None:
        return False
    return bool(rr.ttl & 0x8000)


# =============================================================================
# response construction
# =============================================================================

def build_response(msg, rcode, include_opt=None, tc=False):
    """A question-only response: header + echoed question (+ OPT if asked).

    Used for NXDOMAIN / SERVFAIL / truncation hints.  The question is
    re-encoded from the parsed labels instead of copied byte-for-byte: if the
    client compressed its question name (legal, if bizarre) a raw copy would
    leave a pointer into bytes we never wrote.
    """
    if include_opt is None:
        include_opt = msg.opt() is not None

    flags = FLAG_QR | FLAG_RA | (rcode & 0x0F)
    if msg.flags & FLAG_RD:          # RD is echoed from the query, always
        flags |= FLAG_RD
    if tc:
        flags |= FLAG_TC

    arcount = 1 if include_opt else 0
    out = bytearray(struct.pack("!6H", msg.txid, flags, 1, 0, 0, arcount))
    out += encode_name(msg.qlabels or [])
    out += struct.pack("!HH", msg.qtype, msg.qclass)
    if include_opt:
        # root name, TYPE=OPT, CLASS=our payload size, TTL=ext-rcode|ver|flags.
        # DO is deliberately cleared: we are not returning DNSSEC material, and
        # claiming DO while sending none is worse than admitting we don't.
        out += b"\x00" + struct.pack("!HHIH", TYPE_OPT, OUR_EDNS_SIZE, 0, 0)
    return bytes(out)


def _header_only_error(data, rcode):
    """Best-effort error reply for a packet too broken to parse a question from."""
    if len(data) < 12:
        return None
    txid, flags = struct.unpack_from("!2H", data, 0)
    if flags & FLAG_QR:              # it was a response; never reply to those
        return None
    out_flags = FLAG_QR | (flags & FLAG_RD) | FLAG_RA | (rcode & 0x0F)
    out_flags |= (flags & 0x7800)    # preserve opcode
    return struct.pack("!6H", txid, out_flags, 0, 0, 0, 0)


def patch_txid(wire, txid):
    buf = bytearray(wire)
    struct.pack_into("!H", buf, 0, txid)
    return bytes(buf)


# =============================================================================
# answer inspection
# =============================================================================

def _svcb_hint_addresses(data, rr):
    """ipv4hint / ipv6hint out of an HTTPS or SVCB record's params."""
    v4, v6 = [], []
    end = rr.rdata_offset + rr.rdlength
    off = rr.rdata_offset + 2                       # skip SvcPriority
    if off > end:
        return v4, v6
    try:
        _target, off = parse_name(data, off)
        while off + 4 <= end:
            key, ln = struct.unpack_from("!HH", data, off)
            off += 4
            if off + ln > end:
                break
            val = data[off:off + ln]
            off += ln
            if key == 4 and ln % 4 == 0:            # ipv4hint
                for i in range(0, ln, 4):
                    v4.append(socket.inet_ntop(socket.AF_INET, val[i:i + 4]))
            elif key == 6 and ln % 16 == 0:         # ipv6hint
                for i in range(0, ln, 16):
                    v6.append(socket.inet_ntop(socket.AF_INET6, val[i:i + 16]))
    except Exception:
        # A weird SVCB record must not cost us the whole answer.
        pass
    return v4, v6


def collect_addresses(data, msg, root=None):
    """Every address the client could plausibly connect to, in answer order.

    We walk the CNAME chain from the question name and only accept records
    whose owner is on that chain.  An upstream that appended unrelated A
    records (compromised resolver, or just a chatty one) cannot use us to add
    arbitrary addresses to the firewall's allow table.
    """
    answers = msg.answers()
    # Root the chain at the name the CLIENT asked for, never at the question
    # echoed back by the upstream: a reply carrying a different question would
    # otherwise relocate the whole chain and admit addresses for a name nobody
    # requested.
    chain = set([root if root is not None else msg.qname])
    changed = True
    while changed:                                  # CNAMEs may be out of order
        changed = False
        for rr in answers:
            # rclass MUST be checked here and not only on the address records
            # below. Without it a CHAOS/NONE/ANY-class CNAME -- which no client
            # will ever follow, and which needs no valid IN-class counterpart --
            # extends the chain, and the IN-class A record hanging off it is
            # then admitted to the firewall's allow table. One smuggled address
            # is all-port egress for the rest of the ban.
            if (rr.rtype == TYPE_CNAME and rr.rclass == CLASS_IN
                    and rr.name in chain):
                try:
                    target, tend = parse_name(data, rr.rdata_offset)
                except DNSFormatError:
                    continue
                # The target must fill the rdata exactly. parse_name does not
                # know about rdlength, so a zero-length CNAME rdata would
                # otherwise read whatever record happens to follow and borrow
                # its owner name as the chain target.
                if tend != rr.rdata_offset + rr.rdlength:
                    continue
                t = labels_to_text(target)
                if t not in chain:
                    chain.add(t)
                    changed = True

    v4, v6 = [], []
    for rr in answers:
        if rr.name not in chain or rr.rclass != CLASS_IN:
            continue
        if rr.rtype == TYPE_A and rr.rdlength == 4:
            v4.append(socket.inet_ntop(
                socket.AF_INET, data[rr.rdata_offset:rr.rdata_offset + 4]))
        elif rr.rtype == TYPE_AAAA and rr.rdlength == 16:
            v6.append(socket.inet_ntop(
                socket.AF_INET6, data[rr.rdata_offset:rr.rdata_offset + 16]))
        elif rr.rtype in (TYPE_HTTPS, TYPE_SVCB):
            h4, h6 = _svcb_hint_addresses(data, rr)
            v4.extend(h4)
            v6.extend(h6)
    return _dedupe(v4), _dedupe(v6)


def _dedupe(seq):
    seen = set()
    out = []
    for x in seq:
        if x not in seen:
            seen.add(x)
            out.append(x)
    return out


def _cacheable_ttl(msg):
    """min(smallest answer TTL, 300), or None if this answer must not be cached."""
    if msg.rcode != RCODE_NOERROR:
        return None
    if getattr(msg, "tc", False):
        # A truncated datagram is a partial answer. Caching it means the TCP
        # retry is served the same truncated bytes from cache -- TC over TCP,
        # which is meaningless -- and the allowed domain stays dead until the
        # entry expires.
        return None
    answers = msg.answers()
    if not answers:
        return None
    ttls = [rr.ttl for rr in answers if rr.rtype != TYPE_OPT]
    if not ttls:
        return None
    return max(MIN_CACHE_TTL, min(min(ttls), MAX_CACHE_TTL))


def _ttl_patch_points(msg):
    """(offset, original_ttl) for every non-OPT RR, so cache hits can age them."""
    return [(rr.ttl_offset, rr.ttl) for rr in msg.records if rr.rtype != TYPE_OPT]


# =============================================================================
# upstream
# =============================================================================

def _split_server(entry):
    """Accept '1.1.1.1', '1.1.1.1#53', '1.1.1.1:53', ('1.1.1.1', 53), '::1'."""
    if isinstance(entry, (tuple, list)) and len(entry) == 2:
        return str(entry[0]), int(entry[1])
    s = str(entry).strip()
    if "#" in s:
        host, _, port = s.rpartition("#")
        return host, int(port)
    if s.count(":") == 1 and not s.startswith("["):
        host, _, port = s.rpartition(":")
        if port.isdigit():
            return host, int(port)
    if s.startswith("[") and "]" in s:
        host, _, rest = s[1:].partition("]")
        if rest.startswith(":") and rest[1:].isdigit():
            return host, int(rest[1:])
        return host, 53
    return s, 53


def _family_of(host):
    return socket.AF_INET6 if ":" in host else socket.AF_INET


def udp_exchange(host, port, wire, timeout):
    """One UDP round trip.  Returns response bytes, or None on timeout."""
    sock = socket.socket(_family_of(host), socket.SOCK_DGRAM)
    try:
        sock.settimeout(timeout)
        sock.connect((host, port))
        sock.send(wire)
        want = struct.unpack_from("!H", wire, 0)[0]
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                return None
            sock.settimeout(left)
            try:
                resp = sock.recv(MAX_TCP_MESSAGE)
            except socket.timeout:
                return None
            if len(resp) >= 12 and struct.unpack_from("!H", resp, 0)[0] == want:
                return resp
            # Wrong transaction ID: some other datagram. Keep waiting.
    finally:
        sock.close()


def tcp_exchange(host, port, wire, timeout):
    """One TCP round trip, 2-byte length prefix in both directions."""
    sock = socket.socket(_family_of(host), socket.SOCK_STREAM)
    try:
        sock.settimeout(timeout)
        sock.connect((host, port))
        sock.sendall(struct.pack("!H", len(wire)) + wire)
        head = _recv_exactly(sock, 2)
        if head is None:
            return None
        (length,) = struct.unpack("!H", head)
        return _recv_exactly(sock, length)
    finally:
        sock.close()


def _recv_exactly(sock, count):
    buf = b""
    while len(buf) < count:
        chunk = sock.recv(count - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


# =============================================================================
# the guard
# =============================================================================

class _CacheEntry(object):
    __slots__ = ("wire", "expires", "stored", "v4", "v6", "patches", "qname_len")

    def __init__(self, wire, expires, stored, v4, v6, patches, qname_len):
        self.wire = wire
        self.expires = expires
        self.stored = stored
        self.v4 = v4
        self.v6 = v6
        self.patches = patches
        self.qname_len = qname_len


class DNSGuard(object):
    """Authoritative-ish resolver for the duration of an allowlist ban."""

    def __init__(self, host="127.0.0.1", port=53, on_resolved=None,
                 upstreams=None, allowed=None, timeout=UPSTREAM_TIMEOUT,
                 logger=None):
        self.host = host
        self._requested_port = int(port)
        self.port = int(port)          # replaced with the real port after bind
        self.timeout = float(timeout)

        # LEAD wires this to allowlist.table_add.  Called (and awaited) before
        # any response leaves this process.  See the module docstring.
        self.on_resolved = on_resolved

        self._logger = logger
        self._lock = threading.Lock()
        self._allowed = []
        self._upstreams = []
        self._cache = {}
        self._stop = threading.Event()
        self._threads = []
        self._udp_sock = None
        self._tcp_sock = None
        self._running = False

        if allowed:
            self.set_allowed(allowed)
        if upstreams:
            self.set_upstreams(upstreams)

    # -- configuration -----------------------------------------------------
    def set_allowed(self, domains):
        """<=3 registrable domains.  Domain itself + any subdomain resolve."""
        clean = []
        for d in (domains or []):
            n = normalize_domain(d)
            if n and n not in clean:
                clean.append(n)
        if len(clean) > MAX_ALLOWED_DOMAINS:
            # server.py enforces the cap too; if something slipped past it we
            # fail *closed* (drop the extras) rather than widen the ban.
            self._log("warn  too many allow domains (%d), keeping first %d"
                      % (len(clean), MAX_ALLOWED_DOMAINS))
            clean = clean[:MAX_ALLOWED_DOMAINS]
        with self._lock:
            self._allowed = clean
            self._cache.clear()        # old answers must not outlive the list
        self._log("config allow=%s" % (",".join(clean) or "-"))

    def get_allowed(self):
        with self._lock:
            return list(self._allowed)

    def set_upstreams(self, resolvers):
        """Resolvers captured BEFORE the system resolver was repointed at us.

        Not /etc/resolv.conf: macOS does not consult that file for resolution.
        The daemon repoints DNS through `networksetup`, which is the mechanism
        that actually takes effect.
        """
        clean = []
        for r in (resolvers or []):
            try:
                host, port = _split_server(r)
            except Exception:
                continue
            if not host or host in ("0.0.0.0", "::"):
                continue
            if (host, port) == (self.host, self.port) or \
               (host in ("127.0.0.1", "::1", "localhost") and port == self.port):
                # Forwarding to our own listener is an infinite loop. Other
                # loopback resolvers (a local dnsmasq on :5353, say) are fine
                # and are exactly what a captured resolver list may contain.
                continue
            if (host, port) not in clean:
                clean.append((host, port))
        with self._lock:
            self._upstreams = clean
            self._cache.clear()
        self._log("config upstreams=%s"
                  % (",".join("%s#%d" % hp for hp in clean) or "-"))

    def get_upstreams(self):
        with self._lock:
            return list(self._upstreams)

    def clear_cache(self):
        with self._lock:
            self._cache.clear()

    # -- lifecycle ---------------------------------------------------------
    def start(self):
        if self._running:
            return
        self._stop.clear()
        self._bind()
        self._running = True
        self._spawn(self._udp_loop, "dnsguard-udp")
        self._spawn(self._tcp_loop, "dnsguard-tcp")
        self._log("listen %s:%d udp+tcp" % (self.host, self.port))

    def stop(self):
        self._stop.set()
        for sock in (self._udp_sock, self._tcp_sock):
            if sock is not None:
                try:
                    sock.close()
                except Exception:
                    pass
        self._udp_sock = None
        self._tcp_sock = None
        for t in self._threads:
            if t is not threading.current_thread():
                t.join(timeout=3.0)
        self._threads = []
        self._running = False
        self._log("stopped")

    def is_alive(self):
        """True only if this guard can still answer queries.  (Amendment 1.)

        server.py polls this once a second for the whole ban and restarts us if
        it goes False, so it must be cheap, must never raise, and must never
        say True after stop().  A guard that died quietly while still claiming
        to be alive means allowed domains stop resolving and the machine just
        looks broken -- so every failure mode here answers False.
        """
        try:
            if not self._running or self._stop.is_set():
                return False
            for sock in (self._udp_sock, self._tcp_sock):
                if sock is None or sock.fileno() < 0:
                    return False
            threads = self._threads
            if not threads:
                return False
            for t in threads:
                if not t.is_alive():
                    return False
            return True
        except Exception:
            return False

    def _spawn(self, target, name):
        t = threading.Thread(target=target, name=name)
        t.daemon = True
        t.start()
        self._threads.append(t)
        return t

    def _bind(self):
        """Bind TCP first: with port 0 it hands us a port we can then reuse for
        UDP, which is what makes the unit tests able to run without root."""
        last = None
        for _attempt in range(8):
            tcp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            tcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                tcp.bind((self.host, self._requested_port))
                port = tcp.getsockname()[1]
                udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
                udp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                try:
                    udp.bind((self.host, port))
                except OSError as e:
                    udp.close()
                    tcp.close()
                    last = e
                    if self._requested_port != 0:
                        raise
                    continue           # ephemeral collision; try another port
                tcp.listen(64)
                tcp.settimeout(POLL_INTERVAL)
                udp.settimeout(POLL_INTERVAL)
                self._tcp_sock = tcp
                self._udp_sock = udp
                self.port = port
                return
            except OSError as e:
                try:
                    tcp.close()
                except Exception:
                    pass
                last = e
                if self._requested_port != 0:
                    raise
        raise last if last else OSError("could not bind dnsguard sockets")

    # -- listener loops ----------------------------------------------------
    _FATAL_ERRNOS = (errno.EBADF, errno.ENOTSOCK)

    def _loop_should_stop(self, sock, exc):
        """Distinguish 'stop() closed our socket' from a transient blip.

        Behind a default-deny firewall the machine generates a lot of ICMP
        unreachables, and a transient recvfrom/accept error must NOT end the
        listener -- that would silently take DNS down for the rest of the ban.
        """
        if self._stop.is_set():
            return True
        try:
            if sock is None or sock.fileno() < 0:
                return True
        except Exception:
            return True
        if getattr(exc, "errno", None) in self._FATAL_ERRNOS:
            return True
        self._log("warn  transient listener error: %s" % exc)
        time.sleep(0.05)                               # don't spin hot
        return False

    def _udp_loop(self):
        sock = self._udp_sock
        while not self._stop.is_set():
            try:
                data, peer = sock.recvfrom(MAX_TCP_MESSAGE)
            except socket.timeout:
                continue
            except OSError as e:
                if self._loop_should_stop(sock, e):
                    break
                continue
            self._spawn_worker(self._serve_udp, sock, data, peer)

    def _serve_udp(self, sock, data, peer):
        resp = self._safe_handle(data, "udp")
        if resp is None:
            return
        resp = self._fit_udp(resp, data)
        try:
            # THE WRITE.  Everything on_resolved needed to do already happened
            # inside _safe_handle(); nothing below this line may be moved above
            # it, and no address may reach a client before pf knows about it.
            sock.sendto(resp, peer)
        except OSError:
            pass

    def _tcp_loop(self):
        sock = self._tcp_sock
        while not self._stop.is_set():
            try:
                conn, peer = sock.accept()
            except socket.timeout:
                continue
            except OSError as e:
                if self._loop_should_stop(sock, e):
                    break
                continue
            self._spawn_worker(self._serve_tcp, conn, peer)

    def _serve_tcp(self, conn, peer):
        try:
            conn.settimeout(TCP_IDLE_TIMEOUT)
            while not self._stop.is_set():
                head = _recv_exactly(conn, 2)          # 2-byte length prefix
                if head is None:
                    return
                (length,) = struct.unpack("!H", head)
                if length == 0:
                    return
                body = _recv_exactly(conn, length)
                if body is None:
                    return
                resp = self._safe_handle(body, "tcp")
                if resp is None:
                    return
                # TCP has no 512-byte problem, so never truncate here.
                conn.sendall(struct.pack("!H", len(resp)) + resp)
        except (socket.timeout, OSError):
            pass
        except Exception:
            self._log_exc("tcp connection")
        finally:
            try:
                conn.close()
            except Exception:
                pass

    def _spawn_worker(self, fn, *args):
        t = threading.Thread(target=self._worker_wrapper, args=(fn,) + args)
        t.daemon = True
        t.start()

    def _worker_wrapper(self, fn, *args):
        try:
            fn(*args)
        except Exception:
            # A single bad query must never take the daemon down: if it did,
            # the machine would sit behind a default-deny firewall with nothing
            # answering DNS at all.
            self._log_exc("worker")

    # -- query handling ----------------------------------------------------
    def _safe_handle(self, data, proto):
        try:
            return self._handle_query(data, proto)
        except DNSFormatError as e:
            self._log("drop  proto=%s len=%d reason=%s" % (proto, len(data), e))
            return _header_only_error(data, RCODE_FORMERR)
        except Exception:
            self._log_exc("handler")
            return _header_only_error(data, RCODE_SERVFAIL)

    def _handle_query(self, data, proto):
        """Produce the response bytes for one query.

        INVARIANT: this returns only after on_resolved() has completed for
        every address in the answer.  The socket write happens in the caller.
        """
        msg = parse_message(data, questions_only=True)
        if msg.flags & FLAG_QR:
            raise DNSFormatError("QR set: this is a response, not a query")
        if msg.opcode != 0:
            self._log("deny  qname=%s qtype=OPCODE%d proto=%s addrs=0 (notimp)"
                      % (msg.qname or ".", msg.opcode, proto))
            return build_response(msg, RCODE_NOTIMP)

        qtype_name = _TYPE_NAMES.get(msg.qtype, "TYPE%d" % msg.qtype)
        domain = None
        if msg.qclass == CLASS_IN:
            for d in self.get_allowed():
                if name_matches(msg.qname, d):
                    domain = d
                    break

        if domain is None:
            # Fast path.  No upstream call, no lock held, no waiting: an
            # NXDOMAIN a browser gets in a microsecond is the difference
            # between "the internet is off" and "the internet is broken".
            # We deliberately omit an SOA, so clients don't negative-cache and
            # an allowlist change takes effect on the very next query.
            self._log("deny  qname=%s qtype=%s proto=%s addrs=0"
                      % (msg.qname or ".", qtype_name, proto))
            return build_response(msg, RCODE_NXDOMAIN)

        key = (msg.qname, msg.qtype, msg.qclass,
               msg.opt() is not None, edns_do_bit(msg))
        hit = self._cache_get(key)
        if hit is not None:
            wire, v4, v6 = hit
            # Re-add on every hit: the pf table gets rebuilt (ban restart,
            # ruleset reload) and a cached answer must still be usable.
            self._notify(v4, v6)
            self._log("allow qname=%s qtype=%s proto=%s addrs=%d src=cache"
                      % (msg.qname, qtype_name, proto, len(v4) + len(v6)))
            return self._fixup_cached(wire, msg)

        upstream = self._ask_upstream(data, msg)
        if upstream is None:
            self._log("allow qname=%s qtype=%s proto=%s addrs=0 src=upstream "
                      "rcode=SERVFAIL" % (msg.qname, qtype_name, proto))
            return build_response(msg, RCODE_SERVFAIL)

        try:
            rmsg = parse_message(upstream)
            # A reply whose question section does not match ours is not an
            # answer to us. Accepting one would hand the client a NOERROR for
            # a name it never asked about, and seed the allow-list chain from
            # a name of the upstream's choosing.
            if (rmsg.qname, rmsg.qtype, rmsg.qclass) != (msg.qname, msg.qtype, msg.qclass):
                self._log("deny  qname=%s qtype=%s proto=%s addrs=0 "
                          "reason=question-mismatch" % (msg.qname, msg.qtype, proto))
                return build_response(msg, RCODE_SERVFAIL)
            v4, v6 = collect_addresses(upstream, rmsg, root=msg.qname)
        except DNSFormatError as e:
            self._log("allow qname=%s qtype=%s proto=%s addrs=0 "
                      "src=upstream rcode=SERVFAIL reason=%s"
                      % (msg.qname, qtype_name, proto, e))
            return build_response(msg, RCODE_SERVFAIL)

        # ---------------------------------------------------------------
        # ORDERING: the firewall learns the addresses here, and _notify does
        # not return until on_resolved has finished. Only then do we hand the
        # bytes back to the caller for writing. Reversing these two lines
        # reintroduces the race where the browser connects to an address pf
        # still drops, and the allowed site fails maybe-one-time-in-three.
        # ---------------------------------------------------------------
        self._notify(v4, v6)

        self._cache_put(key, upstream, rmsg, v4, v6)
        self._log("allow qname=%s qtype=%s proto=%s addrs=%d src=upstream "
                  "rcode=%d" % (msg.qname, qtype_name, proto,
                                len(v4) + len(v6), rmsg.rcode))
        return patch_txid(upstream, msg.txid)

    def _notify(self, v4, v6):
        """Hand addresses to the firewall and WAIT for it.

        A failure here is logged and swallowed: the callback blowing up must
        not kill DNS for the whole machine.  The failure mode is fail-closed
        anyway -- the address just isn't in the table, so the connection is
        dropped exactly like every other blocked address.
        """
        cb = self.on_resolved
        if cb is None:
            return
        for ips, family in ((v4, FAMILY_V4), (v6, FAMILY_V6)):
            if not ips:
                continue
            try:
                cb(list(ips), family)
            except Exception:
                self._log_exc("on_resolved")

    # -- upstream ----------------------------------------------------------
    def _ask_upstream(self, data, msg):
        """Forward the client's query verbatim (new txid) with failover.

        Verbatim matters: the client's EDNS0 OPT -- payload size, DO bit,
        cookies -- travels untouched, and the reply comes back untouched too.
        """
        servers = self.get_upstreams()
        if not servers:
            self._log("warn  no upstream resolvers configured")
            return None
        query = patch_txid(data, _rand16())
        for host, port in servers:
            try:
                resp = udp_exchange(host, port, query, self.timeout)
            except OSError:
                resp = None
            except Exception:
                self._log_exc("upstream udp %s" % host)
                resp = None
            if resp is not None and len(resp) >= 12:
                flags = struct.unpack_from("!H", resp, 2)[0]
                if flags & FLAG_TC:
                    # Truncated: we need the full answer to harvest every
                    # address, so retry the same resolver over TCP.
                    try:
                        full = tcp_exchange(host, port, query, self.timeout)
                    except Exception:
                        full = None
                    if full is not None and len(full) >= 12:
                        return full
                return resp
            try:
                resp = tcp_exchange(host, port, query, self.timeout)
            except Exception:
                resp = None
            if resp is not None and len(resp) >= 12:
                return resp
            self._log("warn  upstream %s#%d did not answer" % (host, port))
        return None

    # -- cache -------------------------------------------------------------
    def _cache_get(self, key):
        now = time.monotonic()
        with self._lock:
            ent = self._cache.get(key)
            if ent is None:
                return None
            if ent.expires <= now:
                self._cache.pop(key, None)
                return None
            age = int(now - ent.stored)
            buf = bytearray(ent.wire)
            for off, ttl in ent.patches:               # age the TTLs down
                struct.pack_into("!I", buf, off, max(1, ttl - age))
            return bytes(buf), list(ent.v4), list(ent.v6)

    def _cache_put(self, key, wire, rmsg, v4, v6):
        ttl = _cacheable_ttl(rmsg)
        if ttl is None:
            return
        now = time.monotonic()
        ent = _CacheEntry(wire, now + ttl, now, list(v4), list(v6),
                          _ttl_patch_points(rmsg),
                          len(encode_name(rmsg.qlabels or [])))
        with self._lock:
            if len(self._cache) >= MAX_CACHE_ENTRIES:
                for k in [k for k, v in self._cache.items() if v.expires <= now]:
                    self._cache.pop(k, None)
                if len(self._cache) >= MAX_CACHE_ENTRIES:
                    self._cache.clear()
            self._cache[key] = ent

    def _fixup_cached(self, wire, msg):
        """Re-stamp a cached response for this particular client."""
        out = bytearray(patch_txid(wire, msg.txid))
        # RD is echoed from the query, not from whoever populated the cache.
        flags = struct.unpack_from("!H", out, 2)[0]
        flags = (flags & ~FLAG_RD) | (msg.flags & FLAG_RD)
        struct.pack_into("!H", out, 2, flags)
        # Names are case-insensitive but some stubs compare the echoed question
        # byte-for-byte; the encoding length is identical, so overwrite it.
        try:
            qwire = encode_name(msg.qlabels or [])
            if bytes(out[12:12 + len(qwire)]).lower() == qwire.lower():
                out[12:12 + len(qwire)] = qwire
        except DNSFormatError:
            pass
        return bytes(out)

    # -- UDP sizing --------------------------------------------------------
    def _fit_udp(self, resp, request):
        """Set TC and strip the body if the client can't take the datagram."""
        try:
            req = parse_message(request, questions_only=True)
        except DNSFormatError:
            return resp
        limit = edns_udp_size(req)
        if len(resp) <= limit:
            return resp
        self._log("warn  truncating %d-byte answer for %s (limit %d)"
                  % (len(resp), req.qname, limit))
        return build_response(req, RCODE_NOERROR, tc=True)

    # -- logging -----------------------------------------------------------
    def _log(self, line):
        if self._logger is not None:
            try:
                self._logger(line)
                return
            except Exception:
                pass
        # launchd captures stdout; one line per decision, greppable.
        print("[dnsguard] " + line, flush=True)

    def _log_exc(self, where):
        self._log("error in %s: %s" % (where, traceback.format_exc()
                                       .strip().replace("\n", " | ")))


# =============================================================================
# manual smoke test:  sudo /usr/bin/python3 dnsguard.py 8.8.8.8 example.com
# =============================================================================
def _main(argv):
    if len(argv) < 3:
        print("usage: dnsguard.py <upstream> <allowed-domain> [more...] "
              "[--port N]")
        return 2
    args = list(argv[1:])
    port = 53
    if "--port" in args:
        i = args.index("--port")
        port = int(args[i + 1])
        del args[i:i + 2]
    guard = DNSGuard(port=port)
    guard.set_upstreams([args[0]])
    guard.set_allowed(args[1:])
    guard.on_resolved = lambda ips, fam: print(
        "[dnsguard] would allow-table %s family=%s" % (ips, fam), flush=True)
    guard.start()
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass
    finally:
        guard.stop()
    return 0


if __name__ == "__main__":
    sys.exit(_main(sys.argv))
