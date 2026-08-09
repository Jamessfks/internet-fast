# Ember — quit many things at once

**v1.0 · [Live](https://jamessfks.github.io/internet-fast/ember/) · [Complete guide](GUIDE.md)**

A website for quitting bad habits. The centrepiece is a day-streak counter for
days *without* the habit, with milestones, a humane relapse flow, and a
commitment lock ported from the [Internet Fast](../README.md) macOS app.

The premise is Duolingo inverted: **instead of learning many languages, you quit
many bad habits** — each one a "course" with its own streak, its own record, and
its own place on the rail.

Everything runs in the browser. No account, no server, no analytics, nothing
leaves the device.

```bash
python3 -m http.server 4610 --directory streak-site
```

Then open <http://localhost:4610/>. There is no build step.

---

## What it does

**The streak.** A width-fitted day count that fills ~72% of a phone screen, with
a rolling odometer, a flame behind the digits that grows with the streak, and a
milestone arc beneath. A live `HH:MM:SS` proves it is running right now.

**Many habits at once.** A rail of every habit you're quitting, each showing its
day count and a *standing gauge* — the track is that habit's personal best and
the fill is where the current run stands against it. The gauge and the number
are allowed to disagree, and that disagreement is the point: three days after
losing four hundred looks nothing like three days from a standing start.

**Milestones.** Fifteen tiers from Spark to Everburn, as objects that escalate
in size and cut (soft coal → hexagon → octagon → brilliant), plus a 26-week
heatmap and a full record of every past attempt.

**The relapse flow.** The most carefully built screen in the product. No red, no
shaming, and the permanence of your progress — best-ever and lifetime-clean,
which never reset — is stated *before* you confirm. It offers no fake "half
step", because the data model has none.

**The commitment lock.** Start a timed lockout and a hidden integer 0–99 is
generated and never shown. Guessing it is the only early exit. Wrong guesses
cost an escalating 5→30s cooldown, and a hidden threshold means that once
misses exceed it the secret **scrambles** to a different value and the counter
resets — so brute-forcing all 100 numbers is impossible.

---

## Four product rules

These are the decisions everything else follows from.

1. **The lock guards inflating, never confessing.** It gates deleting a habit,
   back-dating a start date, and erasing all data. Logging a relapse is always
   free and ungated, and the UI says so on every screen. Gating honesty would
   just teach people to lie to the app.
2. **A reset never erases history.** Best-ever and lifetime-clean survive every
   relapse and only go up. Recovery is not linear and one bad night should not
   delete months.
3. **Moving a start date *forward* is always allowed**, even while locked.
   Shortening your own streak is honest; only inflation is guarded.
4. **Never fabricate.** No invented social proof, no "half step" the store can't
   represent, and the lock states plainly what it *cannot* stop — clearing site
   data removes it, because there is no server.

---

## How it was built

This was built with a **[gauntlet loop](https://github.com/robonuggets/gauntlet-loop)**:
the work is split into pieces, and each piece gets a *builder* and a separate
*harsh critic* with fresh context. The critic opens the real reference in a
browser, puts our output beside it with the labels stripped, picks a winner, and
names the single biggest remaining gap. Losing pieces go back to the builder.

The bar was two live products, fetched and screenshotted every round, never
described from memory:

| Bar | For |
|---|---|
| [Opal](https://opalapp.com) — Apple Design Award 2025 | visual craft |
| [Duolingo](https://www.duolingo.com) | streak mechanic + course rail |

### Where it stands after four rounds

Honest scoreboard. A piece "wins" only when a blind critic picks it over the bar
at that viewport.

| Piece | Desktop | Mobile |
|---|---|---|
| Habit rail | **ours** | **ours** |
| Streak hero | **ours** | bar |
| Relapse flow | **ours** | rebuilt, unjudged |
| Milestones | bar | rebuilt, unjudged |
| Commitment lock | bar | bar |
| Onboarding | bar | bar |
| Celebration | rebuilt, unjudged | rebuilt, unjudged |

The hero went from holding 17.9% of a phone screen to **72.5%** (Opal's own
headline is 65.1%) and from losing to a habit chip 2.3:1 to leading the next
element **13.9:1**.

### What the critics caught

The critics were worth more than the builders. Things that would have shipped
silently:

- **A bypass of the commitment lock itself** — while locked, adding a habit and
  back-dating it minted a 90-day streak from nothing.
- **A published exploit** — the punishment threshold was rolled once and never
  again, so the visible "until it changes" counter leaked the cycle length. That
  turned 1-in-100 guessing into clean elimination: about 70 minutes of clicking
  broke a 30-day lock. The threshold now re-rolls on every scramble.
- **A hero that never changed** — one whole round restructured the composition
  while the number stayed byte-for-byte 56px, because the JS wrote a `--digits`
  property no CSS ever read.
- **A layout that broke for reduced-motion users** — the flame's containing
  block was the *entrance animation*; disabling motion dropped it 619px and blew
  102px of horizontal overflow.
- **A heatmap carrying one bit in 176 marks** — every cell collapsed into the
  brightest band past ~180 days. Now 44/44/44/44 across four bands.
- **Every new habit claiming a record it hadn't set** — the gauge folded the
  current run into its own track, so every gauge sat pinned full until the
  user's first relapse.

### Known trade-off at 1.0

The mobile picker grid is what won the rail its mobile verdict — all 14 chips
reachable with zero drag, where the bar has no picker at that width at all. It
also occupies ~412px of an 812px fold, which is exactly what costs the streak
hero *its* mobile verdict. Two independent critics flagged the same 400px.

The intended fix is to collapse the picker to the active habit below 640px with
an affordance that expands the grid in place. It is documented at the top of
`js/picker.js` and not yet built.

---

## Architecture

Static, no build step, no framework, no dependencies. ES modules and vanilla CSS.

```
streak-site/
├── index.html          app shell + mount points
├── progress.html       live gauntlet-loop dashboard (reads progress.json)
├── js/
│   ├── app.js          wiring; owns the 1s tick and the milestone watcher
│   ├── store.js        multi-habit model + the ported scramble lock
│   ├── streak.js       hero: odometer, flame, milestone arc
│   ├── picker.js       habit rail + standing gauge
│   ├── milestones.js   ladder, 26-week heatmap, attempt history
│   ├── relapse.js      the relapse flow
│   ├── celebrate.js    milestone celebration
│   ├── lock.js         commitment lock
│   ├── habits.js       habit manager (edit start date, delete)
│   └── onboarding.js   first run + add habit
└── styles/             tokens.css is the single source of colour, type, motion
```

Pieces never import each other. They talk through window events — `ember:tick`,
`ember:open-lock`, `ember:open-relapse`, `ember:open-habits`,
`ember:open-onboarding`, `ember:milestone` — so any one can be rebuilt without
touching the others. That independence is what let six builders work in
parallel.

**One design rule:** the ember ramp is the only warm thing on screen. All chrome
stays cool, so the flame always reads as the subject. No module may invent a
colour outside `tokens.css`.

### Lock arithmetic

- Secret: uniform in `[0, 99]`, never rendered to the DOM.
- Threshold `T`: uniform in `[50, 100]`, re-rolled on every scramble.
- Wrong guess → cooldown of `min(30, 5 × streak)` seconds.
- When misses since the last scramble **exceed** `T`, the secret rerolls to a
  guaranteed-different value, `(old + 1 + rand(99)) % 100`, and the counter
  resets.

This is a self-control tool, not adversarial security. Someone determined can
open devtools and clear localStorage. The point is to make an impulsive unlock
annoying enough that you don't.

## Licence

MIT.
