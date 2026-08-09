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

## Build

```sh
sh build.sh
```

This produces `Internet Fast.app`.

## Use

1. Double-click **Internet Fast.app** (or `open "Internet Fast.app"`).
2. First launch asks for your admin password once, to install the daemon.
3. Pick a duration and hit **Start the fast**. All internet goes dark.
4. The page shows the countdown. To unlock early, guess the hidden 0–99 number.
5. When the timer hits zero, internet returns on its own.

Reopen the page anytime at **http://localhost:8765**.

## Uninstall

Only works when no fast is active (so it can't be used as an escape hatch):

```sh
sudo sh "Internet Fast.app/Contents/Resources/uninstall.sh"
```

## Notes & limitations

- Blocking everything also cuts iCloud, Mail, VPNs, etc. for the duration —
  that's intended.
- This is a *self-control* tool, not adversarial security. A determined user
  with admin rights and a Terminal can still tear it out
  (`sudo launchctl bootout system/com.internetfast.enforcer`). The goal is to
  make an impulsive unlock annoying enough that you don't bother.
- Loading the block-all ruleset replaces any custom `pf` rules you may have for
  the duration; the system default is restored on unlock.
- Port and file locations are configurable via `INTERNETFAST_PORT` /
  `INTERNETFAST_BASE` environment variables (see `payload/server.py`).
