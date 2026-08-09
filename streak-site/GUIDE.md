# Ember — the complete guide

**Live: <https://jamessfks.github.io/internet-fast/ember/>**

Everything about using Ember, how each mechanic actually behaves, what it can
and cannot do, and how to keep developing it.

---

## Contents

1. [Getting started](#1-getting-started)
2. [The streak](#2-the-streak)
3. [Tracking many habits](#3-tracking-many-habits)
4. [The standing gauge](#4-the-standing-gauge)
5. [Milestones, calendar and record](#5-milestones-calendar-and-record)
6. [Relapsing](#6-relapsing)
7. [The commitment lock](#7-the-commitment-lock)
8. [Managing habits](#8-managing-habits)
9. [Your data](#9-your-data)
10. [Troubleshooting](#10-troubleshooting)
11. [Developing it further](#11-developing-it-further)

---

## 1. Getting started

### Use it

Open <https://jamessfks.github.io/internet-fast/ember/>. That is the whole
install. There is no account, no download and no configuration.

### Run it locally

```bash
git clone https://github.com/Jamessfks/internet-fast.git
cd internet-fast
python3 -m http.server 4610 --directory streak-site
```

Open <http://localhost:4610/>. There is no build step and no dependencies — it
is ES modules and vanilla CSS served as static files. Any static server works;
opening `index.html` directly as a `file://` URL will **not** work, because ES
modules require an HTTP origin.

### First run

You'll be asked to pick what you're quitting. Pick **as many as you want** —
that's the entire premise. Twelve presets are offered (doomscrolling, smoking,
vaping, alcohol, porn, sugar, gambling, nail biting, weed, caffeine, junk food,
video games) plus a free-text option with a choice of icon.

Then set when each streak began:

- **Right now** — the default. The clock starts the moment you finish.
- **I already quit a while ago** — pick a past date. Useful if you're switching
  from another tracker.

Picking today means **now**, not midnight. Midnight would hand you up to 24
hours you didn't earn, and inflation is exactly what this app is careful about.
Future dates are refused.

---

## 2. The streak

The hero answers one question as loudly as possible: **how many days have I not
done this?**

- The **number** is the largest thing on the page by design — it fills about
  72% of a phone screen's width and leads the next-largest element roughly
  14:1 on desktop. It resizes itself to the digit count, so `1200` is as much
  of a poster as `24`.
- The **odometer** rolls each digit when the count changes.
- The **flame** behind the digits grows with the streak: day 1 is a small,
  dim coal; a year is a tall bright flame with rising embers.
- The **live clock** (`+HH:MM:SS`) proves the count is running right now, not a
  number someone typed in.
- The **arc** beneath shows progress to your next milestone. It never renders
  empty — crossing a milestone would otherwise reset your visible progress to
  zero on the best day you've had.

### Time zones and travel

The streak is stored as an absolute timestamp, so it counts real elapsed time.
Flying across time zones does not add or remove days. Day boundaries are
computed in your device's local time.

---

## 3. Tracking many habits

Every habit is a separate streak with its own record and history. Switch between
them on the rail near the top.

- **Desktop** — a horizontal rail on a uniform pitch. Chevrons appear only when
  there is somewhere to scroll.
- **Mobile** — a wrapped grid, so every habit is on screen with no dragging.
- **Keyboard** — the rail is one tab stop. Arrow keys move between chips,
  `Home`/`End` jump to the ends, `Enter` or `Space` selects. Arrowing moves
  focus without changing your selection.

Add more at any time with **+ Add habit**. There's no limit; it's been verified
with 14.

> **Known trade-off at 1.0.** On mobile the grid takes about 412px of the first
> screen, which pushes the streak number down. It's a deliberate compromise —
> reachability beat compactness in blind testing — and the intended fix is
> documented in [§11](#11-developing-it-further).

---

## 4. The standing gauge

Each chip carries a thin vertical bar. It is **not** a second copy of the day
count. It answers a different question: *how does this run compare to the best
you've ever done at this habit?*

- The **track** is your personal best for that habit.
- The **fill** is where the current run stands against it.
- The **cap line** at the top is the record itself. It lights when you reach it.

This is why the gauge and the number are allowed to disagree, and that
disagreement is the point:

| Situation | Number | Gauge |
|---|---|---|
| 3 days, after losing a 400-day run | `3 days` | almost empty, marked **fragile** |
| 3 days, first ever attempt | `3 days` | hatched — **no record yet** |
| 95 days, and it's your best ever | `95 days` | full, cap line lit — **record** |
| 9 days against a 120-day best | `9 days` | ~19% — **fragile** |

A habit you've never relapsed on shows a **hatched, unlit** track, because you
have nothing to be measured against yet. It is not a failure state; it just
isn't a record.

Hover or focus a chip for the same information in words.

---

## 5. Milestones, calendar and record

Scroll past the hero.

### The ladder

Fifteen tiers, each a physical object that escalates in size and cut — a soft
coal at the bottom, then hexagons, octagons, and finally faceted brilliants:

`Spark (1) · Kindling (3) · Alight (7) · Steady (14) · Hearth (21) · Forge (30)
· Furnace (60) · Crucible (90) · Beacon (100) · Bonfire (180) · Wildfire (270)
· Solstice (365) · Lodestar (500) · Supernova (730) · Everburn (1000)`

Rungs you haven't reached still show at their full size, so the road visibly
widens ahead of you. Crossing one triggers a full-screen celebration; it
auto-dismisses after a few seconds, pauses if you hover it, and stops the
countdown entirely if you interact. `Escape` or a click closes it.

If you're owed several at once — say you back-dated a habit by a year — you get
**one** celebration for the highest, with the rest listed beneath it.

### The calendar

The last 26 weeks, one cell per day. Warmth indicates how deep into a run each
day was, ranked against the days currently in view, so the scale is always in
use rather than saturating. Relapse days are **struck through, not red** — a
mark in the record, not an error.

### The record

Two numbers that **never go down**, no matter how many times you reset:

- **Best ever** — your longest run at this habit.
- **Lifetime clean** — every clean day you've accumulated, across all attempts.

Below them, every past attempt with its length, dates and any note you left.
It's framed as evidence of effort, because that is what it is.

---

## 6. Relapsing

Press **I relapsed** on the hero.

**This is never gated, never penalised and never delayed** — not by the
commitment lock, not by anything. Honesty is deliberately the cheapest action in
the entire product. An app that punishes you for telling the truth just teaches
you to lie to it, and then the numbers mean nothing.

Before you confirm you'll see exactly what happens:

- **What resets:** the current streak, to zero.
- **What you keep, permanently:** your best-ever and lifetime-clean totals.
  They read *exactly the same* after you confirm. If the run you're ending is
  your longest yet, confirming is what writes it in as your record.

You can add an optional note about what happened. It's stored on the device with
the rest of your data and it's never required — leaving it blank is a complete
answer.

There is no half-step, and the app says so rather than inventing one. If you're
not sure, close the dialog: nothing changes and your streak keeps running.

---

## 7. The commitment lock

Ported from the Internet Fast macOS app. Press **Commitment lock** in the nav.

### How it works

1. Choose a duration — 1 day, 3 days, 1 week, 30 days, or a custom 1–365.
2. Confirm. A random integer **0–99** is generated and **never shown to you**.
3. While it runs, three actions are guarded (see below).
4. It lifts by itself when the timer ends — or early, if you guess the number.

### The guessing game

- A wrong guess costs an escalating cooldown: 5s, 10s, 15s… capped at 30s.
- A hidden threshold — a random integer in **[50, 100]** — governs a punishment.
  Once your wrong guesses **exceed** it, the secret **scrambles** to a
  guaranteed-different value and your progress resets.
- **The threshold re-rolls on every scramble.** This matters: with a fixed
  threshold, the visible "guesses until it changes" counter published the cycle
  length, which turned 1-in-100 guessing into methodical elimination — about 70
  minutes of clicking would break a 30-day lock. Re-rolling keeps the counter
  honest about the cycle you're in while telling you nothing about the next one.

The maths, precisely:

```
secret     ~ uniform{0..99}                 never rendered to the DOM
threshold  ~ uniform{50..100}               re-rolled on every scramble
cooldown   = min(30, 5 × consecutive misses) seconds
scramble   ⟺ misses_since_last_scramble > threshold
new secret = (old + 1 + uniform{0..98}) mod 100   ⟹ always different
```

### What it guards

| Action | While locked |
|---|---|
| Delete a habit | **blocked** |
| Move a start date **earlier** (inflating) | **blocked** |
| Add a habit with a past start date | **forced to start now** |
| Erase all data | **blocked** |
| Move a start date **later** (shortening) | allowed — it costs you days |
| **Log a relapse** | **always allowed** |

### What it cannot do

It is a self-control tool, not adversarial security. Stated plainly because the
app states it plainly:

- **Clearing your browser's site data removes it.** There is no server and no
  account, so it genuinely cannot stop you.
- Anyone who opens developer tools can read or delete the stored state.

The goal is to make an impulsive unlock annoying enough that you don't bother —
not to make it impossible.

---

## 8. Managing habits

Press **Habits** in the nav. For each habit you can:

- **Change the start date** — for correcting a mistake, or recording that you
  actually quit earlier than you first entered. Moving it *earlier* is guarded
  by the lock; moving it *later* is always allowed. Future dates are refused.
- **Delete it** — permanently, including every past attempt and its record.
  This asks for a deliberate confirmation that states exactly what is lost, and
  it's guarded by the lock.

Deleting the habit you're currently viewing moves you to another one.

---

## 9. Your data

### Where it lives

In your browser's `localStorage`, under the key `ember.v1`, on that device and
that browser only. There is **no** server, account, sync, telemetry or
analytics. Nothing about your habits is transmitted anywhere.

Consequences worth understanding:

- A different browser, or a different device, is a different set of streaks.
- Private/incognito windows discard everything on close.
- Clearing site data erases your streaks permanently. There is no recovery.
- Multiple tabs stay in sync; a change in one is picked up by the others.

### Back it up

Open the browser console on the Ember page and run:

```js
copy(localStorage.getItem('ember.v1'))
```

That puts a JSON backup on your clipboard. Paste it somewhere safe. To restore
it, on any device:

```js
localStorage.setItem('ember.v1', '<paste the JSON here>'); location.reload()
```

### Erase everything

Use **Erase all data** in the footer. It's guarded while a commitment lock is
running.

---

## 10. Troubleshooting

**The page is blank.** You are almost certainly opening `index.html` as a
`file://` URL. ES modules need an HTTP origin — serve the folder instead.

**My streak vanished.** Check you're on the same browser and profile, not in a
private window, and that site data wasn't cleared. Without a backup there is no
recovery; this is the direct cost of having no server.

**The countdown looks frozen.** Background tabs are throttled by the browser.
The stored timestamps are absolute, so nothing is lost — the display catches up
when the tab is focused.

**A milestone didn't celebrate.** Celebrations fire once per milestone per run.
If you crossed several at once you get one for the highest, with the others
listed beneath.

**I want out of a lock and I can't guess it.** Wait for the timer, or clear the
site data — which also erases your streaks. That trade is the whole mechanic.

---

## 11. Developing it further

### The method

This was built with a [gauntlet loop](https://github.com/robonuggets/gauntlet-loop),
installed in this repo at `.claude/skills/gauntlet-loop/`. Each piece gets a
**builder** and a separate **harsh critic** with fresh context. The critic opens
the real reference in a browser, puts our output beside it with labels stripped,
picks a winner, and names the single biggest remaining gap. Losing pieces go
back to the builder. The loop exits when the critic picks ours blind.

The bar is two live products, re-fetched every round, never described from
memory: **[Opal](https://opalapp.com)** for visual craft and
**[Duolingo](https://www.duolingo.com)** for the streak mechanic and course rail.

`progress.html` is the live dashboard the loop wrote to while it ran. It reads
`progress.json`.

### Where it stands

A piece "wins" only when a blind critic picks it over the bar at that viewport.

| Piece | Desktop | Mobile |
|---|---|---|
| Habit rail | **ours** | **ours** |
| Streak hero | **ours** | bar |
| Relapse flow | **ours** | rebuilt, unjudged |
| Milestones | bar | rebuilt, unjudged |
| Commitment lock | bar | bar |
| Onboarding | bar | rebuilt, unjudged |
| Celebration | rebuilt, unjudged | rebuilt, unjudged |

### The queue, in priority order

1. **Collapse the mobile picker.** The highest-value item. The grid is what won
   the rail its mobile verdict and is also what costs the hero its mobile
   verdict — ~412px of an 812px fold, flagged by two independent critics. Fix:
   below 640px show only the active habit (~80px) with an affordance that
   expands the grid in place. Every habit must stay reachable; that is what beat
   the bar. Specified at the top of `js/picker.js`.
2. **Get the hero's cost line above the fold.** "Protect your 24d — a relapse
   right now takes all of it" is good copy sitting 125–245px below where anyone
   sees it. Loss aversion nobody reads does no work.
3. **Re-critique the four rebuilt pieces** — milestones, relapse, celebration,
   onboarding. All were rebuilt after their last judging and none has been
   re-judged.
4. **The lock's remaining bugs.** A correct guess submitted during a cooldown is
   rejected *and* wipes the field. The input sanitiser silently coerces `-5`→`5`
   and `150`→`15`, each costing a real cooldown.
5. **The top four milestone gems** differ mainly by size, not cut — the
   escalation is weakest where the rarest rewards are.

### Rules for contributors

- **`styles/tokens.css` is the only source of colour, type, spacing and motion.**
  No module may invent a colour.
- **The ember ramp is the only warm thing on screen.** Chrome stays cool so the
  flame always reads as the subject.
- **Modules never import each other.** They talk through window events —
  `ember:tick`, `ember:open-lock`, `ember:open-relapse`, `ember:open-habits`,
  `ember:open-onboarding`, `ember:milestone`. That independence is what let six
  builders work in parallel without collisions.
- **Habit names and icons are user input.** Always `textContent`, never
  `innerHTML`.
- No frameworks, no build step, no CDN dependencies.
- Everything must work at 320px, 375px and 1280px, and under
  `prefers-reduced-motion`.

### Two testing traps that cost real time

Both produced false bug reports during development. If you automate any
browser testing here, read these first.

1. **A backgrounded tab pauses CSS transitions**, freezing them at their *start*
   values. A gauge that is actually full measures as empty. Before measuring any
   animated end-state, kill motion first:

   ```js
   const s = document.createElement('style');
   s.textContent = '*{transition:none!important;animation:none!important}';
   document.head.appendChild(s);
   void document.body.offsetWidth;
   ```

2. **Verify seeded state in the same call as the measurement.** If anything else
   is writing `ember.v1` concurrently, a reading taken in a separate call may
   describe a state that no longer exists.

### A note on where the value came from

The critics were worth considerably more than the builders. Every one of these
would have shipped silently: a bypass that let you mint a 90-day streak while
locked; a published exploit that broke a 30-day lock in ~70 minutes; an entire
round that restructured the hero while the number stayed byte-for-byte identical
because the JS wrote a property no CSS read; a layout that dropped the flame
619px for reduced-motion users; a heatmap spending 176 marks to carry one bit;
and every new habit claiming a record it had not set.

If you continue this, keep the critic separate, keep it harsh, and make it
compare against something real.
