# Ember — resume state

Checkpoint of an in-progress **gauntlet loop**. Everything needed to pick the
work back up in a fresh session is in this file. Nothing here is published;
this is a local checkpoint only.

---

## How to run it

```bash
python3 -m http.server 4610 --directory streak-site
```

- App: <http://localhost:4610/>
- Live progress page: <http://localhost:4610/progress.html> (polls `progress.json` every 2s)

To see the cold first-run instead of the seeded demo habit, in the browser console:

```js
localStorage.removeItem('ember.v1')
```

---

## The goal

The world's best website for quitting a bad habit. Centrepiece is a **day streak
counter**, with milestones and a humane relapse/reset flow, plus a **commitment
lock** ported from the user's macOS app *Internet Fast*: a timed lockout guarded
by a hidden number 0–99, an escalating cooldown on wrong guesses, and a scramble
that regenerates the number when someone brute-forces it. Runs entirely in the
browser — no signup, no server.

**Product inversion (user's idea):** like Duolingo, but instead of learning many
languages, you **quit many bad habits** — each one a "course" with its own streak.

## The bar

Both must be fetched live and compared directly, never from description:

| Bar | URL | For |
|---|---|---|
| **Opal** | <https://opalapp.com> | Visual craft. Apple Design Award 2025. Cinematic near-black, huge tight-tracked type (-0.045em), floating glass pill chrome, rolling odometer counters, enormous negative space, restrained palette. |
| **Duolingo** | <https://www.duolingo.com> | Streak mechanic + the **course picker rail** (icon + uppercase label + chevrons). Real measured values: rail `gap:23px`, grid `14px 1fr 14px`, flag 36×28, label 15px/700/uppercase/0.8px tracking. |

## The loop prompt (paste verbatim to resume)

```
Build the world's best website for quitting a bad habit. The centrepiece is a day streak counter for days without the habit, with milestones and a humane relapse and reset flow, plus a commitment lock ported from my macOS app: a timed lockout guarded by a hidden number from 0 to 99, an escalating cooldown on wrong guesses, and a scramble that regenerates the number when someone brute-forces it. It runs entirely in the browser, no signup and no server.

The bar is two live things. Opal at opalapp.com for visual craft, and Duolingo's streak system for the streak mechanic. Screenshot both at desktop and mobile and compare against them directly, not against a description of them.

Break this into the smallest pieces that can be improved and judged on their own. For each piece, fan out a builder and a separate critic with fresh context. The critic opens the actual output, puts it next to the bar blind with the labels stripped, says which one is better, and names the single biggest remaining gap. Then it goes back to the builder.

The critic should be a harsh critic. Praise is not useful. If ours does not win, it keeps going.

/loop on each piece until the critic picks ours blind. Do not stop before that.

Keep a live progress page updating as the work evolves so I can watch it.

Fan out subagents and ultracode.
```

The skill that generated it is installed at `.claude/skills/gauntlet-loop/SKILL.md`
(from <https://github.com/robonuggets/gauntlet-loop>).

---

## Architecture

Static, no build step, no framework, no CDN libraries. ES modules + vanilla CSS.
Deployable as plain files.

```
streak-site/
├── index.html            app shell + mount points
├── progress.html         live gauntlet progress page (polls progress.json)
├── progress.json         loop state — THE LIVE DASHBOARD DATA
├── js/
│   ├── app.js            wiring; owns 'ember:tick' 1s clock + milestone watcher
│   ├── store.js          data layer: multi-habit model + ported scramble lock
│   ├── streak.js         hero: odometer day count, flame, milestone ring
│   ├── picker.js         habit rail (Duolingo course rail)
│   ├── milestones.js     milestone ladder + 26-week heatmap + history
│   ├── relapse.js        humane relapse/reset flow
│   ├── celebrate.js      milestone celebration moment
│   ├── lock.js           commitment lock UI (hidden 0–99 + scramble)
│   └── onboarding.js     first run + add-habit
└── styles/
    ├── tokens.css        design system — SINGLE SOURCE OF COLOUR/TYPE/MOTION
    ├── shell.css         glass nav + footer
    └── {streak,picker,milestones,relapse,lock,onboarding}.css
```

**Module contract:** each piece exports `mountX(rootEl)`, subscribes via
`store.subscribe(fn)`, and ticks on the `ember:tick` window event. Pieces never
import each other — they talk through window events:
`ember:open-lock`, `ember:open-relapse`, `ember:open-onboarding {addOnly:true}`,
`ember:milestone {habit, days}`, `ember:tick`.

**Design rule:** the ember ramp (`--e-400`, `--ember-grad`, `--ember-glow`) is the
*only* warm thing on screen; all chrome stays cool, so the flame always reads as
the subject. No module may invent a colour outside `tokens.css`.

## Product decisions locked in

1. **The lock guards inflating, never confessing.** It gates deleting a habit,
   back-dating a start date, and erasing all data. Reporting a relapse is always
   free and ungated — gating honesty would make people lie to the app.
2. **A reset never erases history.** Best-ever streak and lifetime clean time
   survive every relapse and never go down (Nomo's insight: recovery is not
   linear). This is the emotional core of the relapse screen.
3. **Picking "today" as a start date means now, not local midnight** — midnight
   would hand out up to 24 free hours, and inflation is exactly what the lock exists
   to prevent.
4. **Local-only, no signup, no server** — stated honestly in the UI, including
   that clearing browser data erases everything.

## Lock arithmetic (ported from Internet Fast, implemented in `store.js`)

- Secret: uniform in `[0, 99]`, never rendered to the DOM.
- Punishment threshold `T`: uniform in `[50, 100]`, rolled fresh per lock.
- Wrong guess → escalating cooldown, `min(30, 5 × streak)` seconds.
- When misses since last scramble **exceed** `T`, the secret rerolls to a
  **guaranteed-different** value (`(old + 1 + rand(99)) % 100`) and the counter resets.
- Repeats for the whole lock, so brute-forcing all 100 numbers is impossible.

---

## State at checkpoint

Round 1. `progress.json` is the live source of truth; this is the snapshot.

| Piece | Status | Known gap |
|---|---|---|
| Streak hero | built, critic ran | Flame is one silhouette reused at 3 scales — tongues wobble but never change shape |
| Habit rail | built, critic ran | Heat gauge resolution coarse mid-range: 7d vs 30d differ by only a few px of fill |
| Onboarding | built, critic ran | Per-habit start dates buried two disclosures deep, but differing quit-dates is the *normal* multi-habit case |
| Milestones + calendar | built, not yet critiqued | — |
| Commitment lock | built, not yet critiqued | — |
| Relapse + celebrate | built, not yet critiqued | — |

Verified: all JS parses clean (`node --check`), app boots end-to-end with **zero
console errors**, no horizontal overflow at 375px or 1280px.

### Next actions on resume

1. Read `progress.json` for the authoritative status.
2. Collect any critic verdicts not yet folded in.
3. Send each losing piece back to a builder with the critic's single biggest gap.
4. Re-critique. Loop until every critic picks ours blind.
5. Not yet started: a decision on publishing (own repo + GitHub Pages) — **not
   done, and requires the user's explicit go-ahead.**
