/* ==========================================================================
   Ember — the streak hero.

   One question, answered enormously: how many days have I not done this?
   The number IS the page. It is sized to fill its column the way a poster
   headline does — width-fitted per digit count, capped only by the fold — and
   everything else is atmosphere or support underneath it.

   The fire sits BEHIND the number (glow + flame), never above it as a separate
   object, so the ornament can never out-scale the subject. Milestone progress
   is a shallow arc beneath, which costs almost no vertical space.

   Rendering strategy: the DOM is built once per structural change (habit
   swapped, or the hero goes empty). After that, every tick only writes text
   nodes and custom properties — so the flame's CSS animations never restart
   and the odometer never jitters.
   ========================================================================== */

import * as store from './store.js';

const DAY = 86400000;

/* Inter 900 tabular figures, measured in-browser at letter-spacing -.045em.
   This is what lets the hero width-fit itself instead of guessing. */
const DIGIT_EM = 0.6;

/* The arc must never read as empty right after you clear a milestone. */
const ARC_FLOOR = 0.06;

/* ---------- utilities ---------- */

const pad2 = (n) => String(n).padStart(2, '0');
const clamp01 = (n) => (n < 0 ? 0 : n > 1 ? 1 : n);

/* habit names are user input and live in localStorage — never trust them */
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

/* A log curve, so day 1, day 30 and day 365 all look like different fires.
   Linear growth would make everything under a month look identical. */
const growth = (days) => clamp01(Math.log10(Math.max(0, days) + 1) / Math.log10(366));

/** "24d 6h" / "6h 12m" / "42m" — the size of what is on the line. */
function shortDur(ms) {
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m`;
}

/** Compact form for the quiet stats: "1y 76d" / "41d" / "9h". */
function statDur(ms) {
  const d = Math.floor(ms / DAY);
  if (d >= 365) { const y = Math.floor(d / 365); return `${y}y ${d - y * 365}d`; }
  if (d >= 1) return `${d}d`;
  const h = Math.floor(ms / 3600000);
  return h >= 1 ? `${h}h` : `${Math.floor(ms / 60000)}m`;
}

const ordinal = (n) => {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
};

/** Show the year as soon as the streak crosses a calendar year, otherwise a
 *  two-year-old streak reads "since Apr 26" and looks like it started this
 *  spring — which quietly throws away the thing that makes it expensive. */
function dateLabel(ts) {
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, sameYear
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
}

/* ==========================================================================
   Rolling odometer — Opal's signature move.

   Each digit is a 1em window over a 10em strip of 0–9. Moving a digit is a
   single translate of an exact multiple of 10% of the strip, so the glyphs
   always land on the same sub-pixel position they started on: no jitter, no
   drift, no relayout. Digits that did not change are never touched.
   ========================================================================== */

const strip3d = (d) => `translate3d(0,${-10 * Number(d)}%,0)`;

function makeOdometer(host) {
  const cells = [];
  let cur = null;

  function makeCell() {
    const cell = document.createElement('span');
    cell.className = 'od-d';
    const strip = document.createElement('span');
    strip.className = 'od-strip';
    for (let i = 0; i < 10; i++) {
      const g = document.createElement('span');
      g.className = 'od-g';
      g.textContent = String(i);
      strip.appendChild(g);
    }
    cell.appendChild(strip);
    return { cell, strip };
  }

  function set(value) {
    const next = String(value);
    if (next === cur) return next.length;

    const first = cur === null;
    /* align on the least significant digit so 9 → 10 and 41 → 0 both read right */
    const from = first
      ? '0'.repeat(next.length)
      : cur.padStart(next.length, '0').slice(-next.length);

    if (first || cur.length !== next.length) {
      host.textContent = '';
      cells.length = 0;
      for (let i = 0; i < next.length; i++) {
        const c = makeCell();
        cells.push(c);
        host.appendChild(c.cell);
      }
    }
    cur = next;

    /* seed at the previous value with transitions suppressed … */
    for (let i = 0; i < cells.length; i++) {
      cells[i].strip.style.transition = 'none';
      cells[i].strip.style.transform = strip3d(from[i]);
    }
    void host.offsetWidth;                       /* … flush, so the roll is real … */

    /* … then roll. On first paint every wheel spins up from zero and the
       higher orders settle last; afterwards the ones place leads and the
       carry cascades leftwards, the way a mechanical counter behaves. */
    const n = cells.length;
    for (let i = 0; i < n; i++) {
      const s = cells[i].strip;
      s.style.transition = '';
      s.style.transitionDuration = (first ? 760 + i * 150 : 620) + 'ms';
      s.style.transitionDelay = (first ? 0 : (n - 1 - i) * 45) + 'ms';
      s.style.transform = strip3d(next[i]);
    }
    return n;
  }

  return { set };
}

/* ==========================================================================
   Markup
   ========================================================================== */

/* One path, drawn three times at three scales about its own base — that is
   what gives a flame its nested, hotter-in-the-middle look. */
function flameSVG() {
  return `
  <svg class="fl" viewBox="0 0 64 96" aria-hidden="true" focusable="false">
    <defs>
      <path id="em-fl-p" d="M32 4 C30 20 42 26 46 40 C50 52 52 60 52 66 C52 80 43 90 32 90
                            C21 90 12 80 12 66 C12 60 14 52 18 40 C22 26 34 20 32 4 Z"/>
      <linearGradient id="em-fg1" x1="32" y1="4" x2="32" y2="90" gradientUnits="userSpaceOnUse">
        <stop class="em-f1a" offset="0"/><stop class="em-f1b" offset=".5"/><stop class="em-f1c" offset="1"/>
      </linearGradient>
      <linearGradient id="em-fg2" x1="32" y1="4" x2="32" y2="90" gradientUnits="userSpaceOnUse">
        <stop class="em-f2a" offset="0"/><stop class="em-f2b" offset=".45"/><stop class="em-f2c" offset="1"/>
      </linearGradient>
      <linearGradient id="em-fg3" x1="32" y1="4" x2="32" y2="90" gradientUnits="userSpaceOnUse">
        <stop class="em-f3a" offset="0"/><stop class="em-f3b" offset=".4"/><stop class="em-f3c" offset="1"/>
      </linearGradient>
      <radialGradient id="em-coal-g" cx=".5" cy=".5" r=".5">
        <stop class="em-ca" offset="0"/><stop class="em-cb" offset=".5"/><stop class="em-cc" offset="1"/>
      </radialGradient>
    </defs>
    <use class="fl-outer" href="#em-fl-p" fill="url(#em-fg1)"/>
    <use class="fl-mid"   href="#em-fl-p" fill="url(#em-fg2)"/>
    <use class="fl-core"  href="#em-fl-p" fill="url(#em-fg3)"/>
    <ellipse class="fl-coal" cx="32" cy="88" rx="20" ry="6" fill="url(#em-coal-g)"/>
    <circle class="fl-spark s1" cx="30" cy="46" r="1.8"/>
    <circle class="fl-spark s2" cx="38" cy="52" r="1.3"/>
    <circle class="fl-spark s3" cx="26" cy="40" r="1.05"/>
  </svg>`;
}

/* A shallow gauge sweep. A full ring would need vertical room the fold does
   not have, and at this type size it would compete with the number. */
const ARC_D = 'M 16 38 Q 168 4 320 38';

function arcSVG() {
  return `
  <svg class="st-arc" viewBox="0 0 336 48" aria-hidden="true" focusable="false"
       preserveAspectRatio="xMidYMid meet">
    <defs>
      <linearGradient id="em-arc-g" x1="16" y1="0" x2="320" y2="0" gradientUnits="userSpaceOnUse">
        <stop class="em-rg0" offset="0"/><stop class="em-rg1" offset=".55"/><stop class="em-rg2" offset="1"/>
      </linearGradient>
    </defs>
    <path class="st-arc-track" d="${ARC_D}" pathLength="100"/>
    <path class="st-arc-fill" data-r="arcpath" d="${ARC_D}" pathLength="100"/>
    <g class="st-arc-head" data-r="archead"><circle cx="0" cy="0" r="4.2"/></g>
  </svg>`;
}

function stageHTML() {
  return `
  <div class="st-stage">
    <div class="st-aura" aria-hidden="true"></div>
    <div class="st-flame" aria-hidden="true">${flameSVG()}</div>
    <div class="st-count">
      <span class="sr-only" data-r="a11y" aria-live="polite" aria-atomic="true"></span>
      <div class="od" data-r="od" aria-hidden="true"></div>
    </div>
  </div>`;
}

function heroHTML(h) {
  return `
  <div class="wrap">
    <div class="st" data-r="st">

      <p class="st-eyebrow">
        ${h.icon ? `<span class="st-eyebrow-icon" aria-hidden="true">${esc(h.icon)}</span>` : ''}
        <span>${esc(h.name)}</span>
        <span class="st-eyebrow-sep" aria-hidden="true">&middot;</span>
        <span class="st-eyebrow-since" data-r="since"></span>
      </p>

      ${stageHTML()}

      <div class="st-meta">
        <p class="st-unit" data-r="unit" aria-hidden="true"></p>
        <p class="st-clock glass" data-r="clock" aria-hidden="true">
          <span class="st-clock-plus">+</span><span data-r="hh">00</span><span
          class="st-clock-c">:</span><span data-r="mm">00</span><span
          class="st-clock-c">:</span><span data-r="ss">00</span>
        </p>
      </div>

      <div class="st-goal">
        ${arcSVG()}
        <p class="st-goal-line" data-r="goal"></p>
        <p class="st-goal-cost" data-r="cost"></p>
      </div>

      <div class="st-actions">
        <button type="button" class="btn btn-ghost st-btn" data-act="relapse"
                aria-label="I relapsed — reset the ${esc(h.name)} streak and keep the record">
          I relapsed
        </button>
        <button type="button" class="btn btn-primary st-btn st-btn-lock" data-act="lock"
                data-r="lockbtn" data-locked="0" aria-label="Open the commitment lock"><span
          class="st-lock-dot" aria-hidden="true"></span><span data-r="locklabel">Lock it in</span></button>
      </div>
      <p class="st-note">
        Confessing is free and never punished — your history and best streak are kept.
      </p>

      <dl class="st-stats">
        <div class="st-stat"><dt>Best streak</dt><dd data-r="best">—</dd></div>
        <div class="st-stat"><dt>Lifetime clean</dt><dd data-r="life">—</dd></div>
        <div class="st-stat"><dt>Attempt</dt><dd data-r="try">—</dd></div>
      </dl>

    </div>
  </div>`;
}

function emptyHTML() {
  return `
  <div class="wrap">
    <div class="st st-empty" data-r="st">
      <div class="st-stage is-dormant">
        <div class="st-aura" aria-hidden="true"></div>
        <div class="st-flame" aria-hidden="true">${flameSVG()}</div>
      </div>
      <h2 class="st-empty-h display">Nothing burning yet.</h2>
      <p class="st-empty-p">
        Name one thing you want to stop doing. The count starts the second you
        commit, and it does not stop until you say it did.
      </p>
      <button type="button" class="btn btn-primary st-btn" data-act="start">
        Choose a habit
      </button>
    </div>
  </div>`;
}

/* ==========================================================================
   Mount
   ========================================================================== */

export function mountStreak(rootEl) {
  if (!rootEl) return;

  let refs = null;        /* cached nodes, rebuilt only on structural change */
  let od = null;
  let sig = '';           /* structural signature */
  let arcLen = 0;
  let lastDays = -1;
  let lastDigits = 0;
  let lastGoal = '';
  let lastCost = '';
  let lastLock = '';
  let lastP = -1;

  /* delegated once, so it survives every rebuild */
  rootEl.addEventListener('click', onClick);
  window.addEventListener('ember:tick', tick);
  store.subscribe(render);
  render();

  /* ---------- events ---------- */

  function onClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn || !rootEl.contains(btn)) return;

    switch (btn.dataset.act) {
      case 'relapse':
        window.dispatchEvent(new CustomEvent('ember:open-relapse', {
          detail: { habit: store.active() },
        }));
        break;
      case 'lock':
        window.dispatchEvent(new CustomEvent('ember:open-lock'));
        break;
      case 'start':
        window.dispatchEvent(new CustomEvent('ember:open-onboarding'));
        document.getElementById('picker')
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        break;
    }
  }

  /* ---------- build ---------- */

  function render() {
    const h = store.active();
    const next = h ? 'h:' + h.id : 'empty';
    if (next !== sig) { sig = next; build(h); }
    if (h) { paintSlow(h); tick(); }
  }

  function build(h) {
    lastDays = -1; lastDigits = 0; lastGoal = ''; lastCost = ''; lastLock = ''; lastP = -1;
    rootEl.innerHTML = h ? heroHTML(h) : emptyHTML();

    const q = (sel) => rootEl.querySelector(sel);
    refs = {
      st: q('[data-r="st"]'),
      stage: q('.st-stage'),
      od: q('[data-r="od"]'),
      a11y: q('[data-r="a11y"]'),
      since: q('[data-r="since"]'),
      unit: q('[data-r="unit"]'),
      hh: q('[data-r="hh"]'), mm: q('[data-r="mm"]'), ss: q('[data-r="ss"]'),
      arcPath: q('[data-r="arcpath"]'), arcHead: q('[data-r="archead"]'),
      goal: q('[data-r="goal"]'), cost: q('[data-r="cost"]'),
      lockbtn: q('[data-r="lockbtn"]'), locklabel: q('[data-r="locklabel"]'),
      best: q('[data-r="best"]'), life: q('[data-r="life"]'), try: q('[data-r="try"]'),
    };
    od = refs.od ? makeOdometer(refs.od) : null;
    if (h && refs.since) refs.since.textContent = 'since ' + dateLabel(h.startAt);

    /* Force a first style pass so the opening transitions — arc filling,
       flame growing, wheels spinning up — actually animate from zero. */
    void rootEl.offsetWidth;
    try { arcLen = refs.arcPath ? refs.arcPath.getTotalLength() : 0; } catch { arcLen = 0; }
  }

  /* ---------- store-driven, cheap ---------- */

  function paintSlow(h) {
    if (!refs || !refs.best) return;
    const nowMs = store.breakdown(h).ms;
    const best = store.bestMs(h);
    const live = best <= nowMs + 2000;          /* the record is the run in progress */

    refs.best.innerHTML = esc(statDur(best)) +
      (live ? '<span class="st-live">now</span>' : '');
    refs.life.textContent = statDur(store.lifetimeMs(h));
    refs.try.textContent = ordinal(store.attempts(h));
    if (refs.since) refs.since.textContent = 'since ' + dateLabel(h.startAt);
  }

  /* ---------- once a second ---------- */

  function tick() {
    if (!refs || !refs.hh) return;
    const h = store.active();
    if (!h) return;

    const b = store.breakdown(h);
    refs.hh.textContent = pad2(b.hours);
    refs.mm.textContent = pad2(b.minutes);
    refs.ss.textContent = pad2(b.seconds);

    const m = store.nextMilestone(h);

    /* the arc creeps continuously rather than jumping once a day */
    const span = m.next === null ? 0 : m.next - m.prev;
    const raw = span > 0 ? clamp01((b.ms / DAY - m.prev) / span) : 1;
    /* Floored, because clearing a milestone must never look like losing one:
       at exactly day 365 the raw progress to 500 is zero, and an empty arc
       would read as "you have nothing" on your best day. */
    const p = Math.max(raw, ARC_FLOOR);
    if (Math.abs(p - lastP) > 0.0004) {
      lastP = p;
      refs.st.style.setProperty('--p', p.toFixed(5));
      placeArcHead(p);
    }

    if (b.days !== lastDays) { lastDays = b.days; onDayChange(h, b, m); }

    /* text that changes slowly — assigned only when it actually differs */
    const goal = goalHTML(m, b, raw);
    if (goal !== lastGoal) { lastGoal = goal; refs.goal.innerHTML = goal; }

    const cost = costHTML(b);
    if (cost !== lastCost) { lastCost = cost; refs.cost.innerHTML = cost; }

    paintLock();
  }

  /** Ride the ember dot along the real curve rather than faking an angle. */
  function placeArcHead(p) {
    if (!refs.arcHead || !arcLen) return;
    try {
      const pt = refs.arcPath.getPointAtLength(arcLen * p);
      refs.arcHead.style.transform =
        `translate(${pt.x.toFixed(2)}px, ${pt.y.toFixed(2)}px)`;
    } catch { /* path not measurable yet */ }
  }

  /* ---------- once a day: the moment worth animating ---------- */

  function onDayChange(h, b, m) {
    const digits = od ? od.set(b.days) : String(b.days).length;

    /* the number width-fits itself, so the hero fills its column at any
       digit count instead of shrinking to a widget at 2 digits */
    if (digits !== lastDigits) {
      lastDigits = digits;
      refs.st.style.setProperty('--digits', String(digits));
    }

    refs.unit.textContent =
      `${b.days === 1 ? 'day' : 'days'} without ${h.name}`;
    refs.a11y.textContent =
      `${b.days} ${b.days === 1 ? 'day' : 'days'} and ${b.hours} ` +
      `${b.hours === 1 ? 'hour' : 'hours'} without ${h.name}.`;

    const g = growth(b.days);
    refs.st.style.setProperty('--grow', g.toFixed(4));
    refs.stage.dataset.tier = b.days >= 30 ? '3' : b.days >= 7 ? '2' : b.days >= 2 ? '1' : '0';

    paintSlow(h);
  }

  /* ---------- copy ----------
     Duolingo hands you ownership on day three, not day three hundred, so the
     streak is yours to lose from the very first line. */

  function goalHTML(m, b, raw) {
    if (m.next === null) return 'Every milestone cleared. <b>Keep going.</b>';

    /* "1 day to your 1-day mark" is nonsense — the first day gets its own line */
    if (m.next === 1) {
      const left = DAY - b.ms;
      const hh = Math.floor(left / 3600000);
      const mm = Math.floor((left % 3600000) / 60000);
      return `Your <b>first full day</b> lands in ${hh ? hh + 'h ' : ''}${mm}m.`;
    }

    /* just cleared one — say so, instead of quietly resetting to "0 progress" */
    if (m.prev > 0 && raw < 0.02) {
      return `<b>${m.prev} ${m.prev === 1 ? 'day' : 'days'}</b> cleared. ` +
             `<b>${m.daysLeft} more</b> to your <b>${m.next}-day</b> mark.`;
    }

    return `<b>${m.daysLeft} ${m.daysLeft === 1 ? 'day' : 'days'}</b> ` +
           `to your <b>${m.next}-day</b> mark.`;
  }

  function costHTML(b) {
    if (b.ms < 60000) return 'Nothing on the line yet — the clock just started.';
    return `Protect your <b>${shortDur(b.ms)}</b> — a relapse right now takes all of it.`;
  }

  /* ---------- the lock button mirrors the lock ---------- */

  function paintLock() {
    if (!refs.lockbtn) return;
    const l = store.lockStatus();
    /* the dot node is never replaced, so its pulse is never restarted */
    const label = l.active ? `Locked · ${shortDur(l.remaining)}` : 'Lock it in';
    if (label === lastLock) return;
    lastLock = label;
    refs.locklabel.textContent = label;
    refs.lockbtn.dataset.locked = l.active ? '1' : '0';
    refs.lockbtn.setAttribute(
      'aria-label',
      l.active
        ? `Commitment lock is running, ${shortDur(l.remaining)} left. Open it.`
        : 'Open the commitment lock',
    );
  }
}
