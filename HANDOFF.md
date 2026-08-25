# Allowlist ban — handoff

State of the "keep a few open" feature (up to 3 domains stay reachable, everything
else cut for 24h) as of this branch. Written for whoever picks this up next.

## What is done

| Piece | File | State |
|---|---|---|
| pf ruleset + tables | `payload/allowlist.py` | Built. 74 tests. Won a blind A/B against SelfControl's allowlist ruleset. |
| DNS gatekeeper | `payload/dnsguard.py` | Built. 52 tests. One security fix applied late (see below). |
| Interface | `payload/ui.html` | Built, then rewritten after review. 41 behaviour tests. **Layout unverified — see blockers.** |
| Daemon spine | `payload/server.py` | Built. 35 tests. |
| Verification harness | `tools/leaktest.sh` | Written, dry-run only. **Never executed live.** |

Tests, all no-root and no-network:

```sh
/usr/bin/python3 tools/test_allowlist.py   # 74
/usr/bin/python3 tools/test_dnsguard.py    # 52
/usr/bin/python3 tools/test_server.py      # 35
node tools/test_ui.js                      # 41
```

## THE BIG ONE: none of this has ever run

`sudo` needs a password on the dev machine, so **not one line of this feature has
executed against a real firewall.** No ruleset has been parsed by `pfctl`, the
daemon has never been installed, no ban has ever been started. Every claim below
rests on unit tests, the `pf.conf(5)` grammar, and `strings /sbin/pfctl`.

Do these first, in this order:

1. `sudo sh tools/syntax-check.sh` — parse-only (`pfctl -n -f`), loads nothing.
   This is the go/no-go. It also answers three open questions: whether `pflog0`
   exists (the catch-all uses `log`), whether `pfctl -t ... -T add --` accepts the
   `--`, and whether `icmp-type { unreach, timex, paramprob }` parses.
2. `sudo sh tools/leaktest.sh` — 90-second live window with layered teardown.
   Read `tools/leaktest-manual.md` first; reboot, sleep and VPN cannot be scripted.
3. Only then install and try a short real ban.

## Known-unfixed findings, ranked

Each came from an adversarial review. Nothing here is speculative — the reviewers
demonstrated each one.

### dnsguard.py
- **M3 (do this first).** No concurrency ceiling: 1500 UDP datagrams produced 1500
  OS threads. On fd exhaustion `EMFILE` is classified transient, so every query
  SERVFAILs while `is_alive()` keeps returning True and the daemon never restarts
  the guard. Reachable by any local process. Fix: add `EMFILE`/`ENFILE` to
  `_FATAL_ERRNOS`, and gate worker spawn on a `BoundedSemaphore`.
- **M1.** `collect_addresses` harvests only the ANSWER section, but the whole
  upstream message is forwarded. Addresses in ADDITIONAL (MX/SRV glue, and the
  SVCB/HTTPS TargetName's A/AAAA, which browsers do use) reach the client without
  being admitted to the pf table — the exact intermittent failure the ordering
  invariant exists to prevent. Fails closed, but visible.
- **M4.** `_CacheEntry.qname_len` is written and never read; computing it trips an
  off-by-one against `parse_name` for names totalling exactly 255 bytes, raising
  FORMERR *after* `on_resolved` already opened the firewall. Delete the field.
- Minors: `Message.opt()` scans all sections (a query with OPT in ANSWER drives the
  cache key and response size); log injection via `\n` in a label forges lines in
  the ban's only audit record; `labels_to_text` flattens label boundaries so one
  wire label `b"www.example.com"` aliases onto the dotted name; listener death and
  socket leak on thread exhaustion; cache is 2048 × up to 64 KB ≈ 128 MB worst case.

### allowlist.py
- **Test gap, and it is the important one.** `dest_of()` in `tools/test_allowlist.py`
  takes the token after the first `to`, and the frozen-hole test only inspects
  rules whose destination is literally `any`. Four mutations open the firewall and
  pass all 74 tests: `to { <iffree4> any }`; `to !<iffree4>` (inverts the allowlist
  into a denylist); a new `pass ... to <ifdns> port 443`; and dropping the direction
  keyword (making a pass rule bidirectional, which also slips past
  `test_no_inbound_connections_are_accepted`). Fix: make `dest_of` raise on anything
  ambiguous, and freeze the complete pass-rule list as a golden set.
- **`unload()` disables pf unconditionally.** Someone running their own pf firewall,
  Internet Sharing, or a pf-based VPN ends a fast with their firewall silently off.
  Capture pf's pre-ban state and restore it.
- **Two comments overstate the file.** The mDNS rules claim to cost "nothing
  measurable", but 5353 is above 1024 with an unrestricted source port, so an
  unprivileged process plus a second machine on the same Wi-Fi is a duplex tunnel.
  The `<ifdns>` rule is a UDP channel to a public resolver whenever the captured
  resolver is public (our fallback guarantees it) — classic tunnelling territory.
  Both holes are acceptable; the claims around them are not. Fix the wording and the
  test docstring that says "no unrestricted egress path reachable by an unprivileged
  process".
- Minors: `_pfctl`'s 15 s timeout sits on the DNS hot path via `table_add`, where a
  stall holds a DNS answer for 15 s; `table_add` cannot report failure to dnsguard,
  so the ordering invariant can void silently; `_clean_ips` accepts multicast,
  broadcast, link-local and RFC1918 addresses arriving in unauthenticated upstream
  DNS answers; `write_ruleset` chmods after create and follows symlinks;
  `syntax_check()` is exported and called by nothing; there may be a fragment
  reassembly gap (no `scrub`) dropping fragmented inbound replies.

### ui.html
- **Never verified in a browser after the rewrite.** The round-two changes (stale
  state, fellBack banner, reordered panes, collapsed idle timer, new CSS) are
  covered by `tools/test_ui.js` for behaviour, but no screenshot, no fold
  measurement, no contrast check has been run against the current file. The
  reviewer measured the commit button below the fold at both 1280x800 and 375x812
  *before* the reorder; re-measure.
- **It lost its blind comparison and has not been re-judged.** A reviewer picked
  SelfControl over it, on the grounds that ours asserts states it has not verified.
  The four critical findings behind that verdict are fixed; the rematch never ran.
- Minors: IPs, CIDR and `localhost` are rejected outright with no "allow local
  networks" escape, so a router or local dev server is unreachable for the duration;
  `wrongTotal` and `untilRegen` run on different clocks after a scramble; no per-row
  clear button; `role="tab"` without arrow-key handling.
- **Deliberately not done:** a reviewer wanted the wrong-guess counters and the
  threshold line deleted, arguing they invite grinding and that printing the
  randomised threshold destroys its deterrent value. That is the app's existing
  documented design ("full, honest counters") and out of scope for this feature.
  Worth deciding separately — the arithmetic in that review is sound.

### server.py
- The ban's end is wall-clock, so admin rights plus `date` ends it early. A
  monotonic-clock defence was considered and rejected: macOS cannot distinguish a
  six-hour sleep from a six-hour clock change, so every version risked holding the
  user *past* the duration they agreed to. Documented in the README instead.

## One design decision worth re-reading before changing anything

The enforcer checks health every second but reloads the ruleset **only when reality
has diverged** (`allowlist.ruleset_is_ours()`). An earlier version reloaded blindly
every 30 seconds, and because `load_ruleset()` flushes the pf state table, that tore
down every connection to the allowed domains twice a minute for the whole ban. If
you reintroduce a periodic reload, pass `flush_states=False`.

Likewise `_reseed_tables()` uses `table_add`, never `table_replace`, because it runs
while dnsguard is live and a replace computed from a snapshot loses concurrent
inserts. `_seed_tables()` (ban start, guard not yet running) is the one place
replace is correct.

## The verification harness (`tools/leaktest.sh`)

Landed after the main commit. 2237 lines, `bash -n` and shellcheck clean, with a
full dry-run trace in `tools/leaktest-results.dryrun.json`. **Never executed as
root**, like everything else here.

Two modes need no root and are worth running first:

```sh
sh tools/leaktest.sh --self-test    # runs the probe matrix against the open
                                    # internet; every "blocked" host SHOULD be
                                    # reachable, so it proves the probes work
sh tools/leaktest.sh --emit DIR     # writes the generated helpers for review
```

Design points that matter if you change it:

- It **cannot engage the 0-99 lock.** It imports `allowlist.py` and `dnsguard.py`
  directly and drives pf itself, never calling `POST /api/lock`, so a test can
  never leave you locked out. It refuses to run if a real ban is up, checked
  against both the API and `state.json`.
- Teardown is four layers established before the first mutation: an on-disk
  `restore.sh`, a LaunchDaemon plist installed-but-not-bootstrapped (the only
  layer covering a reboot, which matters because DNS settings persist across one
  while pf does not), a detached watchdog in its own session, and a trap.
  Watchdog testing found a real hole — `kill -9 -<pgid>` killed it and nothing
  restored — fixed with `os.setsid()` and retested.
- The self-test caught a trap worth knowing about: **14 of 35 probe hosts do not
  speak QUIC at all**, so a UDP/443 probe would have scored them PASS under a ban
  for the wrong reason. They are excluded explicitly.
- The off-path DNS probe picks its public resolver at runtime rather than
  hardcoding one, because this machine has Wi-Fi DNS hand-set to `1.1.1.1` — which
  is an *allowed* upstream during a ban and would have passed for the wrong reason.

Before a live run, note:

1. **The installed daemon is still pre-feature.** `/api/status` has no `mode`
   field. Reinstall before testing anything real.
2. Tailscale and a VPN service are present on this machine; both will drop and may
   need reconnecting afterwards.
3. It refuses to run if foreign pf anchors are present (Little Snitch, Murus).
4. Over SSH you will lose the session at `pfctl -F states`; it refuses without
   `--allow-ssh`.
5. No IPv6 on this machine, so v6 coverage is gated to skipped rather than
   reported as green.
6. In test mode the harness owns enforcement, so the daemon-kill probe proves less
   than it appears to. `tools/leaktest-manual.md` re-tests it properly under a real
   ban, along with reboot, sleep/wake and VPN.
