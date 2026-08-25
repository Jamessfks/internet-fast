# Internet Fast 🧘

**🌐 Landing page: https://jamessfks.github.io/internet-fast/**

> **Also in this repo: [Ember](streak-site/) — the web companion.** A no-signup
> site that counts the days you didn't break, for as many bad habits as you're
> quitting at once. It ports this app's commitment lock — the timed lockout, the
> hidden 0–99 number, the scramble — into the browser, where it guards your
> streak instead of your internet.

A minimalist macOS app that **bans the entire computer's internet** for a set
time (default 24 hours) to help break screen-time habits. The interface is a
tiny localhost website that shows the time remaining.

There are two ways to start one:

- **Cut everything.** Every interface but loopback goes dark. The original fast.
- **Keep a few open.** Name up to **three** domains that stay reachable and
  everything else on the machine goes dark for 24 hours. For the moment you can
  feel coming — when you know the next hour is a bad one and you want the
  decision made now, while you are still the one making it — but you still need
  your email, or your work, or one thing that isn't negotiable.

Both are guarded by the same hidden number. There is no early exit that isn't
guessing it.

The only way to unlock early is to guess a **secret random number (0–99)** that
is generated when you start and never shown to you. Wrong guesses trigger an
escalating cooldown. Otherwise, just wait out the clock — the internet comes
back automatically.

### The "scramble" punishment

To stop patient brute-forcing, each fast rolls a hidden **punishment threshold**
— a uniform random integer in **[50, 100]** (fresh every fast). The exact rule:

- Every wrong guess increments a "misses since last scramble" counter.
- The guess that pushes that counter **past** the threshold `T` (i.e. the
  `T+1`-th miss) **scrambles the secret** to a new value that is *guaranteed
  different* from the old one, resets the miss counter to 0, and shows a message.
- This repeats for the whole fast, so there is no way to grind through all 100
  numbers — cross the line and you start over against a new number.

The interface shows full, honest counters: total wrong guesses, how many misses
remain until the next scramble, and how many times you've been scrambled.
Threshold and secret both live only in the root-owned state file.

Tune the range with the `INTERNETFAST_PUNISH_MIN` / `INTERNETFAST_PUNISH_MAX`
environment variables (defaults 50 / 100).

## How it works

- A small **root LaunchDaemon** (`com.internetfast.enforcer`) does the real
  work: it blocks all traffic with `pfctl` (loopback is skipped, so the
  localhost UI keeps working), holds the secret number, auto-unblocks at
  expiry, and re-applies the block after a reboot.
- The daemon also serves the UI at **http://localhost:8765**.
- `Internet Fast.app` is a thin launcher that opens that page and, on first
  run, installs the daemon (one admin-password prompt).

Because the secret number lives in a root-owned file and enforcement runs as
root, you can't undo it by quitting the app, editing a file, or rebooting.
It's friction by design.

What the daemon is made of, all stdlib Python and all root-owned:

| File | Job |
|---|---|
| `payload/server.py` | State, timer, the hidden number, the API, and re-asserting reality once a second. |
| `payload/allowlist.py` | Generates the `pf` ruleset for both modes and drives `pfctl`. `build_ruleset()` is a pure function, so the rules are unit-tested without root. |
| `payload/dnsguard.py` | The allow-only resolver. Answers for permitted names, `NXDOMAIN` for the rest, and admits addresses to the firewall before answering. |
| `payload/ui.html` | The whole interface, self-contained — it has to render with the internet off. |

Tests live in `tools/` and run with no root and no network:

```sh
/usr/bin/python3 tools/test_allowlist.py
/usr/bin/python3 tools/test_dnsguard.py
/usr/bin/python3 tools/test_server.py
```

`tools/syntax-check.sh` is the one root step worth running after a change: it
runs `pfctl -n -f` on both generated rulesets without loading either.

### How "keep a few open" works

Allowlisting by IP address does not survive contact with the modern web: a CDN
rotates its addresses and the site you allowed goes dark mid-ban with no way to
repair it. So this works the other way round — it **owns DNS for the duration**:

1. `pf` default-denies everything: every protocol, both address families, both
   directions. Raw addresses, QUIC, ICMP, IPsec and GRE are all dead by
   construction, not by enumeration.
2. Before the firewall goes up, the daemon captures whatever resolvers the
   machine is already using, then points the system resolver at `127.0.0.1`.
3. A small resolver in the daemon answers **only** for your allowed domains and
   their subdomains, and returns `NXDOMAIN` instantly for everything else — so a
   blocked site fails in the time it takes to press Enter, rather than hanging.
4. Every address it is about to answer with is added to the firewall's allow
   table **before the answer is sent**. A CDN can move mid-ban and the allowed
   site simply keeps working.
5. Port 53 is permitted only to those captured resolvers. Pointing the machine
   at `1.1.1.1`, or a browser trying DNS-over-HTTPS, fails **closed** — blocked,
   not quietly routed around.

If any of that cannot be brought up, the ban falls back to cutting everything.
You asked to be blocked; a failure makes you more blocked, never less, and the
interface says so rather than showing a total blackout as though you chose it.

## Build

```sh
sh build.sh
```

This produces `Internet Fast.app`.

## Use

1. Double-click **Internet Fast.app** (or `open "Internet Fast.app"`).
2. First launch asks for your admin password once, to install the daemon.
3. Pick a duration, then either **Cut everything**, or **Keep a few open** and
   name up to three domains. The screen lists exactly what survives and what
   dies before you commit.
4. The page shows the countdown. To unlock early, guess the hidden 0–99 number.
5. When the timer hits zero, internet returns on its own.

Reopen the page anytime at **http://localhost:8765**.

## Uninstall

Only works when no fast is active (so it can't be used as an escape hatch):

```sh
sudo sh "Internet Fast.app/Contents/Resources/uninstall.sh"
```

## Notes & limitations

### Allowlist mode is a DNS boundary, not a network boundary

Allowlist mode works by owning DNS. Names you did not allow return `NXDOMAIN`,
and the firewall only admits addresses that were answered for names you did.

So the enforced boundary is the **name**. It holds for everything that resolves
names the normal way — every browser tab, every app. It does not hold against a
client that skips the resolver and dials an address directly:

```
curl --resolve other.example:443:<an-allowed-address> https://other.example
chrome --host-resolver-rules="MAP * <an-allowed-address>"
```

Because large sites share CDN edges, an address admitted for a site you allowed
may also answer for other sites behind the same edge. Both commands are
preinstalled and need no privileges.

We are not going to pretend otherwise. Closing this would mean inspecting the
TLS SNI of every connection through a local proxy — which Encrypted Client Hello
is making unreliable anyway, and which does not stop a client that simply lies.
Internet Fast is a commitment device, not a containment system: it is built to
beat the reflex to open a tab, not a person with a terminal and a reason. Anyone
willing to type either of those commands can also just run `sudo pfctl -d`.

Practical note: allowlisting a site behind a large shared CDN admits a wider set
of addresses than allowlisting a small self-hosted one. Allowing a Google
property for work is the widest case of all, since Google's front end also
fronts YouTube.

### The clock is wall-clock

The ban ends at a wall-clock time. Network time is refused for the duration
(NTP is blocked, deliberately — a machine that accepts time from the network is
a machine whose 24-hour ban can be argued down), but anyone with admin rights
can still set the clock forward and end a ban early.

There is no good fix. macOS gives no way to distinguish "the machine slept for
six hours" from "the clock moved six hours", so every defence we could design
risked holding you *past* the duration you actually agreed to. Trapping someone
longer than they consented to is worse than the hole, so the hole stays.

### Other

- Blocking everything also cuts iCloud, Mail, VPNs, etc. for the duration —
  that's intended. In allowlist mode the same is true of everything except the
  domains you named.
- While an allowlist ban is active the system resolver is set to `127.0.0.1`.
  It is restored when the ban ends; `uninstall.sh` also hands it back if the
  daemon was killed at a bad moment.
- This is a *self-control* tool, not adversarial security. A determined user
  with admin rights and a Terminal can still tear it out
  (`sudo launchctl bootout system/com.internetfast.enforcer`). The goal is to
  make an impulsive unlock annoying enough that you don't bother.
- Loading the block-all ruleset replaces any custom `pf` rules you may have for
  the duration; the system default is restored on unlock.
- Port and file locations are configurable via `INTERNETFAST_PORT` /
  `INTERNETFAST_BASE` environment variables (see `payload/server.py`).
