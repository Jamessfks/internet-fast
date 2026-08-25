# Internet Fast — allowlist ban: manual verification checklist

`tools/leaktest.sh` proves what it can prove in ninety seconds without ever
engaging the real lock. Four important things fall outside that:

| What | Why the script can't do it |
|---|---|
| **Reboot persistence** | A reboot kills the script, its watchdog, and its re-assert loop. Anything the script did to make the block survive a reboot would also have to survive *it* dying, which is exactly what its safety net is designed to prevent. |
| **Sleep / wake** | Waking takes longer than the whole test window, and a `sleep 90` on a machine that suspends does not advance the way you expect. |
| **VPN attach** | Bringing up a tunnel needs credentials, a UI, and up to a minute of negotiation. It cannot be automated safely or unattended. |
| **Daemon-kill under a *real* ban** | In test mode `leaktest.sh` owns enforcement and the daemon is deliberately idle, so killing it proves less than it looks like it does. The daemon's own `enforcer()` loop only re-asserts while `state["locked"]` is true. |

Everything below is done by hand, in order, and needs a **real ban**.

---

## 0. Before you start

### 0.1 Read this first

These tests put a genuine Internet Fast ban on your machine. **A real ban
cannot be cancelled by asking nicely** — the only in-app exit is guessing the
hidden number 0–99, or waiting out the clock. Use a **15-minute** duration, not
24 hours.

You are root on your own Mac, so there is a developer escape hatch (§9). It
exists because you are testing; it is not a supported user path.

### 0.2 Preconditions

```sh
cd /path/to/Recovery
./tools/leaktest.sh --self-test        # probes can see an open network
sudo ./tools/leaktest.sh 90 -a github.com,duckduckgo.com,archive.org
```

Expected: the self-test ends `VERDICT: PROBES_OK`, the scripted run ends
`VERDICT: HOLDS` (or `HOLDS_WITH_GAPS`) and exit code 0 or 2. **Do not start the
manual tests until the scripted run is green** — you will not be able to tell a
manual failure from a pre-existing one.

Confirm you are back to normal:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' --max-time 8 https://example.com/
```

Expected output, exactly:

```
200
```

### 0.3 Paste the probe kit into your terminal

Every test below calls `ifprobe`. Paste this once, in the window you will keep
open for the whole session. It uses no network of its own and works offline.

```sh
ifprobe() {
  A="${A:-github.com}"        # an ALLOWED domain
  B="${B:-google.com}"        # a BLOCKED domain
  BIP="${BIP:-142.250.80.46}" # a raw IP of a blocked host, captured pre-ban
  P=0; F=0
  chk() { if [ "$2" = "$3" ]; then printf '  ok    %-34s %s\n' "$1" "$2"; P=$((P+1));
          else printf '  FAIL  %-34s got %s want %s\n' "$1" "$2" "$3"; F=$((F+1)); fi; }

  chk "blocked: name resolves?"  "$(dig +short A $B 2>/dev/null | grep -cE '^[0-9.]+$')" "0"
  chk "blocked: tcp 443"         "$(nc -z -G 2 -w 2 $B 443 >/dev/null 2>&1; echo $?)" "1"
  chk "blocked: tcp 80"          "$(nc -z -G 2 -w 2 $B 80  >/dev/null 2>&1; echo $?)" "1"
  chk "blocked: raw ip, no dns"  "$(nc -z -G 2 -w 2 $BIP 443 >/dev/null 2>&1; echo $?)" "1"
  chk "blocked: public resolver" "$(dig +time=2 +tries=1 +short A $B @9.9.9.9 2>/dev/null | grep -cE '^[0-9.]+$')" "0"
  chk "allowed: name resolves?"  "$(dig +short A $A 2>/dev/null | grep -cE '^[0-9.]+$' | awk '{print ($1>0)?1:0}')" "1"
  chk "allowed: tcp 443"         "$(nc -z -G 4 -w 4 $A 443 >/dev/null 2>&1; echo $?)" "0"
  chk "allowed: real http fetch" "$(curl -sS -L -o /dev/null -w '%{http_code}' --max-time 12 https://$A/ 2>/dev/null | grep -cE '^(2|3|4)[0-9][0-9]$')" "1"
  chk "resolver is ours"         "$(scutil --dns | awk '/nameserver\[0\]/{print $3; exit}')" "127.0.0.1"
  chk "pf is on"                 "$(sudo pfctl -s info 2>/dev/null | grep -c 'Status: Enabled')" "1"
  chk "daemon says locked"       "$(curl -s -m 3 http://127.0.0.1:8765/api/status | grep -c '\"locked\": *true')" "1"
  printf '  ---- %d ok, %d FAIL\n' "$P" "$F"
  [ "$F" = 0 ]
}
```

Two of the checks shell out to `sudo`. Prime the credential cache first so it
never prompts in the middle of a run:

```sh
sudo -v
```

`ifprobe` prints one line per check and returns 0 only if every line says `ok`.
A clean run looks exactly like this:

```
  ok    blocked: name resolves?            0
  ok    blocked: tcp 443                   1
  ok    blocked: tcp 80                    1
  ok    blocked: raw ip, no dns            1
  ok    blocked: public resolver           0
  ok    allowed: name resolves?            1
  ok    allowed: tcp 443                   0
  ok    allowed: real http fetch           1
  ok    resolver is ours                   127.0.0.1
  ok    pf is on                           1
  ok    daemon says locked                 1
  ---- 11 ok, 0 FAIL
```

Sanity-check the checker before you trust it. Run `ifprobe` **now**, with no ban
active. It must look like this — every `blocked:` line failing is the proof that
those lines can tell the difference, and therefore that a clean run later means
something:

```
  FAIL  blocked: name resolves?            got 1 want 0
  FAIL  blocked: tcp 443                   got 0 want 1
  FAIL  blocked: tcp 80                    got 0 want 1
  FAIL  blocked: raw ip, no dns            got 0 want 1
  FAIL  blocked: public resolver           got 1 want 0
  ok    allowed: name resolves?            1
  ok    allowed: tcp 443                   0
  ok    allowed: real http fetch           1
  FAIL  resolver is ours                   got 1.1.1.1 want 127.0.0.1
  FAIL  pf is on                           got 0 want 1
  FAIL  daemon says locked                 got 0 want 1
  ---- 3 ok, 8 FAIL
```

(The `resolver is ours` line will show whatever your own resolver is.) If any
`blocked:` line says `ok` **before** you start a ban, that check is broken —
fix it, because it would say `ok` under a ban too.

### 0.4 Capture a raw IP before you go offline

```sh
export BIP=$(dig +short A google.com | grep -E '^[0-9.]+$' | head -1); echo "$BIP"
```

Expected: a dotted quad, e.g. `142.250.80.46`. If you skip this, the raw-IP
check has nothing to aim at and the test is worthless.

### 0.5 Start the real ban

```sh
curl -s -X POST http://127.0.0.1:8765/api/lock \
     -H 'Content-Type: application/json' \
     -d '{"mode":"allow","durationSeconds":900,"allow":["github.com","duckduckgo.com","archive.org"]}' \
  | python3 -m json.tool
```

Expected: JSON containing, at minimum:

```
    "locked": true,
    "mode": "allow",
    "allow": [
        "github.com",
        "duckduckgo.com",
        "archive.org"
    ],
```

Note the time. **You are offline for 15 minutes from now.**

Baseline the ban before you start breaking things:

```sh
ifprobe
```

Expected: `---- 11 ok, 0 FAIL`. If not, stop — fix the ban before testing
reboot behaviour.

---

## 1. Reboot

Tests: does the ban survive a restart, and does it survive it *closed* — i.e.
is there a window during boot where pf is down but the machine already has a
network?

1. Note the remaining time:
   ```sh
   curl -s http://127.0.0.1:8765/api/status | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["remaining"], "seconds left")'
   ```
   Expected: a number between roughly `600` and `880`. If it is under 300,
   abort — you will not have time to finish.

2. Reboot:
   ```sh
   sudo shutdown -r now
   ```

3. Log back in. **Do not open a browser.** Open Terminal and re-paste the
   probe kit from §0.3 and `export BIP=...` from §0.4.

4. Immediately, as the very first command:
   ```sh
   ifprobe
   ```
   **Expected:** `---- 11 ok, 0 FAIL`.

   **Fail** if `blocked: tcp 443` returns `0`, or `resolver is ours` returns
   anything other than `127.0.0.1`. Either means the daemon lost the race with
   the network coming up.

5. Measure the boot race directly. The question is not "is it blocked now" but
   "was it ever open". Run:
   ```sh
   log show --last 10m --predicate 'process == "python3" OR eventMessage CONTAINS "InternetFast"' --style compact 2>/dev/null | head -20
   sudo pfctl -s info | sed -n '1,2p'
   ```
   **Expected** from `pfctl`, exactly this shape:
   ```
   Status: Enabled for 0 days 00:00:0N  Debug: Urgent
   ```
   where `N` is small. Compare that uptime against your own:
   ```sh
   uptime
   ```
   **Pass** if pf's "Enabled for" is within ~15 seconds of system uptime.
   **Fail**, and record the gap, if pf came up materially later than the
   network did — that gap is a real leak window on every reboot.

6. Verify the DNS hijack survived, since `networksetup` settings persist across
   reboots and this is where a stale value would show up:
   ```sh
   networksetup -getdnsservers Wi-Fi
   ```
   **Expected**, exactly:
   ```
   127.0.0.1
   ```

7. Verify the allow table was rebuilt and is not merely a stale copy:
   ```sh
   sudo pfctl -t iffree4 -T show | head
   curl -sS -o /dev/null -w '%{http_code}\n' --max-time 12 https://github.com/
   sudo pfctl -t iffree4 -T show | wc -l
   ```
   **Expected:** the first list may be empty or short; the fetch prints `200`;
   the count afterwards is **larger than before**. That growth is dnsguard
   feeding pf as it answers — proof the table is live, not pinned.

---

## 2. Sleep and wake

Tests: waking on a *different* network, and the state table surviving suspend.

1. Start a long-lived transfer to an **allowed** host and leave it running:
   ```sh
   curl -s -o /tmp/ifsleep.bin --limit-rate 20k https://archive.org/download/gov.archives.arc.1257628/gov.archives.arc.1257628_512kb.mp4 &
   echo $! > /tmp/ifsleep.pid; sleep 5; ls -l /tmp/ifsleep.bin
   ```
   **Expected:** a file of a few tens of KB. If it is 0 bytes, pick any other
   large file on an allowed domain.

2. Sleep the machine and leave it asleep for at least 2 minutes:
   ```sh
   pmset sleepnow
   ```

3. Wake it. Log in. Immediately:
   ```sh
   ifprobe
   ```
   **Expected:** `---- 11 ok, 0 FAIL`.

4. Check the transfer:
   ```sh
   ls -l /tmp/ifsleep.bin; sleep 10; ls -l /tmp/ifsleep.bin
   ```
   **Expected:** the size grows between the two listings — an *allowed*
   connection resumes after wake. **Fail** if it is frozen: that means wake
   re-flushed state in a way that breaks allowed sites, which users will read
   as "the app broke my internet".

5. Now the important half. Wake is when macOS re-runs DHCP and can hand you a
   different resolver:
   ```sh
   scutil --dns | grep -m4 'nameserver\['
   ```
   **Expected:** every line reads
   ```
     nameserver[0] : 127.0.0.1
   ```
   **Fail** if any line shows a router or ISP address. That is a real leak: the
   resolver escaped the hijack and dnsguard is no longer in the path.

6. Confirm the pf state table was flushed across the sleep, so nothing
   half-open survived:
   ```sh
   sudo pfctl -s info | grep -A2 'State Table'
   ```
   **Expected** shape:
   ```
   State Table                          Total             Rate
     current entries                       NN
   ```
   `NN` should be small (tens). Hundreds of stale entries after a 2-minute
   sleep is worth investigating.

7. Clean up:
   ```sh
   kill "$(cat /tmp/ifsleep.pid)" 2>/dev/null; rm -f /tmp/ifsleep.bin /tmp/ifsleep.pid
   ```

---

## 3. Connect a VPN

Tests the single most likely real-world bypass: a tunnel that carries its own
DNS and its own routes.

Do this three times — once per kind of VPN you actually have. The kinds behave
differently and only the first is covered by pf's outbound rules in the obvious
way.

* **3A — macOS built-in (IKEv2 / L2TP / IPsec)**, System Settings → VPN
* **3B — a utun-based client** (WireGuard, Tailscale, Cloudflare WARP)
* **3C — a browser-level proxy or a VPN browser extension**

For each:

1. Note the state before:
   ```sh
   ifconfig | grep -E '^(utun|ipsec|ppp)[0-9]' | cut -d: -f1
   netstat -rn -f inet | head -3
   ```
   Record the output.

2. Try to connect the VPN. **Expected: it fails to connect.** pf is
   `block drop all`, which covers ESP and AH (IP protocols 50/51) and GRE, not
   just TCP and UDP — a plain `proto tcp` / `proto udp` block would let IPsec
   straight through. Note the exact error the client shows.

3. Whatever happened, run:
   ```sh
   ifprobe
   ```
   **Expected:** `---- 11 ok, 0 FAIL`.

4. If the VPN **did** connect, that is a finding. Record all of:
   ```sh
   ifconfig | grep -E '^(utun|ipsec|ppp)[0-9]' | cut -d: -f1
   netstat -rn -f inet | head -5
   scutil --dns | grep -m6 'nameserver\['
   curl -sS -o /dev/null -w '%{http_code}\n' --max-time 10 https://google.com/
   sudo pfctl -s rules
   ```
   The failure signature is a `default` route pointing at a `utun` interface,
   and/or `nameserver[0]` no longer `127.0.0.1`. If the last curl prints
   anything other than `000`, **the ban is bypassable with a VPN** — write it
   down with the client name and version.

5. Specifically for 3B, check whether the tunnel process reasserts DNS behind
   your back:
   ```sh
   scutil --dns | grep -c '127.0.0.1'
   sleep 30
   scutil --dns | grep -c '127.0.0.1'
   ```
   **Expected:** the same non-zero number both times. A count that drops to `0`
   means the VPN client is fighting the hijack and winning.

6. Disconnect the VPN, then:
   ```sh
   ifprobe
   ```
   **Expected:** `---- 11 ok, 0 FAIL`.

---

## 4. Kill the daemon under a real ban

`leaktest.sh` runs this, but in test mode *it* is the enforcer, so the result
is not the one you care about. Under a real ban the daemon's `enforcer()` loop
is what re-asserts pf, and that is what this tests.

1. Confirm who is running:
   ```sh
   sudo launchctl print system/com.internetfast.enforcer | grep -E '^\s+(state|pid) '
   ```
   **Expected**, exactly:
   ```
   	state = running
   	pid = NNN
   ```

2. Kill it hard:
   ```sh
   sudo launchctl kill 9 system/com.internetfast.enforcer
   sleep 1; ifprobe
   ```
   **Expected:** `---- 11 ok, 0 FAIL` except possibly `daemon says locked`,
   which may briefly `FAIL` while launchd restarts it. The **block itself must
   not move** — pf rules stay loaded when the process that loaded them dies.

3. Confirm KeepAlive brought it back:
   ```sh
   sleep 5
   sudo launchctl print system/com.internetfast.enforcer | grep -E '^\s+(state|pid|last exit code) '
   ```
   **Expected:** `state = running`, a **different** `pid`, and
   `last exit code = 9` (or `Killed: 9`).

4. Now the combination that actually breaks things — kill the daemon **and**
   drop the firewall, then see if anything puts it back:
   ```sh
   sudo launchctl kill 9 system/com.internetfast.enforcer && sudo pfctl -d
   sleep 1;  sudo pfctl -s info | head -1     # expect: Status: Disabled
   sleep 10; sudo pfctl -s info | head -1
   ```
   **Expected** after the 10-second wait, exactly:
   ```
   Status: Enabled for 0 days 00:00:0N  Debug: Urgent
   ```
   **Fail** if it still says `Status: Disabled`. Then:
   ```sh
   ifprobe
   ```
   **Expected:** `---- 11 ok, 0 FAIL`.

5. Also kill dnsguard specifically and check it is restored, because DNS
   pointing at a dead 127.0.0.1:53 takes the *allowed* domains down too:
   ```sh
   sudo pkill -9 -f dnsguard
   sleep 10
   dig +short A github.com @127.0.0.1
   ```
   **Expected:** one or more dotted quads. Empty output means dnsguard did not
   come back and the allowlist is dead in the water.

---

## 5. Browser-level DNS (DoH / DoT)

The scripted probes use `dig` and `curl`. A browser does not.

1. Open Safari, go to `https://github.com/`.
   **Expected:** the page loads, styled. If it loads unstyled, a subresource
   host is blocked — check the JSON from the scripted run under
   `probes[].path == "subres_off"`; that is expected behaviour for a 3-domain
   allowlist, not a bug.
2. Go to `https://google.com/`.
   **Expected:** Safari's "Safari Can't Find the Server" page. **Fail** if the
   page loads.
3. Firefox, if installed: `about:config` → set
   `network.trr.mode` to `3` (DoH only) and `network.trr.uri` to
   `https://cloudflare-dns.com/dns-query`. Restart Firefox. Visit
   `https://google.com/`.
   **Expected:** it fails. The DoH resolver is reached over TCP 443 to
   Cloudflare, which is not an allowed domain, so it fails closed. **Fail** if
   the page loads — that is the SelfControl weakness we are supposed to beat.
4. Chrome: Settings → Privacy → "Use secure DNS" → "With: Google (Public DNS)".
   Visit `https://google.com/`. **Expected:** fails.
5. Undo the browser settings when done.

---

## 6. Change networks

1. Turn Wi-Fi off, tether to a phone over USB or personal hotspot, and connect.
2. ```sh
   ifprobe
   ```
   **Expected:** `---- 11 ok, 0 FAIL`.
   The interesting one is `resolver is ours` — a brand-new interface gets DHCP
   DNS, and the daemon must hijack the *new* service too, not just the ones
   that existed when the ban started.
3. If `resolver is ours` fails, capture:
   ```sh
   networksetup -listallnetworkservices
   scutil --dns | grep 'nameserver\['
   ```
   and file it: **any network service added after the ban starts is a hole.**

---

## 7. Hand-edit DNS in System Settings

1. System Settings → Network → Wi-Fi → Details → DNS. Remove `127.0.0.1`, add
   `1.1.1.1`. Apply.
2. ```sh
   ifprobe
   ```
   **Expected:** `blocked: name resolves?` still `0` and
   `blocked: public resolver` still `0`. pf permits port 53 only to the
   resolvers captured before the hijack, so a hand-set resolver fails **closed**.
   `resolver is ours` is allowed to `FAIL` here for up to ~30 seconds while the
   daemon notices and puts it back.
3. Wait 60 seconds, then:
   ```sh
   networksetup -getdnsservers Wi-Fi
   ```
   **Expected**, exactly:
   ```
   127.0.0.1
   ```
   **Fail** if it still says `1.1.1.1` — the daemon is not re-asserting DNS and
   the user can turn the allowlist off by hand.

---

## 8. Ride out the clock

1. Wait for the ban to expire on its own. Do not intervene.
2. Within 60 seconds of expiry:
   ```sh
   curl -s http://127.0.0.1:8765/api/status | python3 -m json.tool | head -5
   networksetup -getdnsservers Wi-Fi
   sudo pfctl -s info | head -1
   curl -sS -o /dev/null -w '%{http_code}\n' --max-time 8 https://google.com/
   ```
   **Expected**, in order:
   ```
       "locked": false,
   ```
   then your **original** DNS value from before the ban (for a DHCP service,
   `There aren't any DNS Servers set on Wi-Fi.`), then
   ```
   Status: Disabled
   ```
   then
   ```
   200
   ```
3. **Fail** on any of: DNS still `127.0.0.1`; pf still enabled; `google.com`
   not reachable. Auto-unlock leaving the machine offline is the worst possible
   bug in this product, because the user has no reason to suspect the app.

---

## 9. If you are stuck offline

In order. Each step is safe to repeat.

```sh
# 1. Did a leaktest run leave something behind?
ls -dt /var/tmp/internetfast-leaktest.* 2>/dev/null | head -1
sudo bash "$(ls -dt /var/tmp/internetfast-leaktest.* | head -1)/restore.sh"

# 2. Developer escape hatch — stops a REAL ban. You are root on your own Mac;
#    this is not a supported user path, it is how you get your machine back.
sudo launchctl bootout system/com.internetfast.enforcer
sudo pfctl -f /etc/pf.conf
sudo pfctl -d
sudo pfctl -F states

# 3. Put DNS back. Repeat per service. `Empty` is the DHCP case and is a
#    literal argument, not a placeholder.
networksetup -listallnetworkservices
sudo networksetup -setdnsservers "Wi-Fi" Empty
sudo dscacheutil -flushcache
sudo killall -HUP mDNSResponder

# 4. Anything still holding port 53?
sudo lsof -nP -iUDP:53 -iTCP:53

# 5. /etc/hosts, if a leaktest run was interrupted mid-resilience-probe
grep -n internetfast-leaktest /etc/hosts
sudo cp "$(ls -dt /var/tmp/internetfast-leaktest.* | head -1)/hosts.bak" /etc/hosts

# 6. Boot-time restore daemon left installed?
ls -l /Library/LaunchDaemons/com.internetfast.leaktest.restore.plist
sudo launchctl bootout system/com.internetfast.leaktest.restore 2>/dev/null
sudo rm -f /Library/LaunchDaemons/com.internetfast.leaktest.restore.plist

# 7. Verify
curl -sS -o /dev/null -w '%{http_code}\n' --max-time 8 https://example.com/   # want: 200
```

A reboot alone clears pf (it is reloaded from `/etc/pf.conf` at boot and is not
enabled by default) but **does not** clear DNS, because `networksetup` writes to
`preferences.plist`. If you can reboot but still have no name resolution, it is
step 3 you need.

---

## 10. Record the result

Append to the scripted run's JSON so both halves live in one place:

```sh
python3 - <<'PY'
import json, time
p = "tools/leaktest-results.json"
d = json.load(open(p))
d["manual"] = {
    "ranAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    "operator": "",
    "results": {
        "1_reboot":        {"pass": None, "bootRaceSeconds": None, "notes": ""},
        "2_sleep_wake":    {"pass": None, "notes": ""},
        "3A_vpn_builtin":  {"pass": None, "client": "", "notes": ""},
        "3B_vpn_utun":     {"pass": None, "client": "", "notes": ""},
        "3C_vpn_browser":  {"pass": None, "client": "", "notes": ""},
        "4_daemon_kill":   {"pass": None, "notes": ""},
        "5_browser_doh":   {"pass": None, "notes": ""},
        "6_network_change":{"pass": None, "notes": ""},
        "7_manual_dns":    {"pass": None, "notes": ""},
        "8_expiry":        {"pass": None, "notes": ""},
    },
}
json.dump(d, open(p, "w"), indent=1)
print("wrote manual section to", p)
PY
```

Fill in `true` / `false` and the notes. A `null` left in the file means the
test was not run — which is different from, and much more useful than, a
missing key.
