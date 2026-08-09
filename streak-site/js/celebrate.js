/* Ember — milestone celebration.
 *
 * Duolingo makes a milestone an event; Opal makes it look expensive. This is
 * the overlap: a full-bleed takeover, the ember flaring, one enormous number,
 * and a name for what was earned. Hand-rolled CSS/SVG only — no images, no
 * libraries, no confetti.
 *
 * Two behaviours worth knowing:
 *  - Coalescing. app.js pops one unseen milestone per second, so a browser
 *    opening an already-long streak would otherwise fire fifteen takeovers in a
 *    row. Events are collected until they stop arriving, then the highest one
 *    is celebrated and the rest are listed quietly beneath it.
 *  - It never traps. Auto-dismiss after a few seconds, or click, or Escape, or
 *    the button. The countdown pauses on hover and is cancelled outright the
 *    moment anyone touches a key or moves focus in — nothing gets yanked away
 *    from someone who is actually reading it.
 */

import * as store from './store.js';

export const TIERS = {
  1:'First Light', 3:'Kindling', 7:'Ember', 14:'Steady Flame', 21:'Second Nature',
  30:'Hearth', 60:'Forge', 90:'Crucible', 100:'Century', 180:'Beacon',
  270:'Lighthouse', 365:'Solstice', 500:'Wildfire', 730:'Second Solstice', 1000:'Everburn',
};

const LINES = {
  1:'One full day. This is the one everything else is built on.',
  3:'Three days. The part people quit during is behind you.',
  7:'A week of days you chose on purpose.',
  14:'Two weeks. It is starting to cost you less.',
  21:'Three weeks. This is the stretch where it stops being a fight.',
  30:'A month. Long enough that it is now part of who you are.',
  60:'Two months. The old version of this would have ended by now.',
  90:'Ninety days. By any measure, this is a different life.',
  100:'One hundred days. Written down, kept, yours.',
  180:'Half a year. You can see it from a distance now.',
  270:'Nine months. Longer than most things people start.',
  365:'A year. Every single day of it was a decision.',
  500:'Five hundred days. There is no luck left in this number.',
  730:'Two years. Whatever this was, you outlasted it.',
  1000:'One thousand days.',
};

const DISMISS_MS   = 7000;
const COALESCE_WIN = 1500;   /* > app.js's 1s pop interval, so a drain collapses */
const COALESCE_CAP = 20000;  /* safety valve if events never stop arriving       */

const reduced = () =>
  !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

const esc = (s = '') => String(s).replace(/[&<>"']/g, c =>
  ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

const LADDER = Object.keys(TIERS).map(Number).sort((a, b) => a - b);

function tierFor(days) {
  if (TIERS[days]) return TIERS[days];
  const below = LADDER.filter(k => k <= days).pop();
  return below ? TIERS[below] : 'Milestone';
}
/** Derived from the same ladder as the number on screen, so the two can never
 *  contradict each other the way a live streak lookup could. */
const nextAfter = days => LADDER.find(k => k > days) ?? null;

/* ---------- module state ---------- */
let root = null, mounted = false;
let pending = [], pendingHabit = null, capAt = 0, waitId = null;
const shownFor = new Map();   // habitId -> highest milestone celebrated so far
let showing = null;           // { days, habit, also[] }
let opener = null;
let scrim = null, panel = null;
let dismissId = null, dismissLeft = 0, dismissAt = 0, engaged = false;
let selfFocus = false;        // our own focus() must not count as engagement
let countRaf = null, countSafety = null;

/* ---------- mount ---------- */
export function mountCelebrate(rootEl) {
  if (!rootEl || mounted) return;
  root = rootEl;
  mounted = true;

  window.addEventListener('ember:milestone', onMilestone);
  window.addEventListener('ember:relapse-closed', () => flush());
  store.subscribe(() => {
    /* A reset while a celebration is on screen makes it a lie — drop it. */
    if (showing && store.streakDays(showing.habit) < showing.days) dismiss();
    /* …and a reset re-arms that habit's milestones, so forget what it was shown. */
    shownFor.forEach((days, id) => {
      const h = store.getHabit ? store.getHabit(id) : null;
      if (h && store.streakDays(h) < days) shownFor.delete(id);
    });
  });
}

function onMilestone(e) {
  const d = Number(e && e.detail && e.detail.days);
  if (!Number.isFinite(d) || d <= 0) return;
  const h = (e.detail && e.detail.habit) || store.active();
  if (!h) return;
  if (d <= (shownFor.get(h.id) || 0)) return;   // never replay something smaller
  /* Two habits crossing milestones in the same window must not be merged. */
  if (pendingHabit && pendingHabit.id !== h.id) { pending = []; capAt = 0; }
  pendingHabit = h;
  if (!pending.includes(d)) pending.push(d);
  schedule();
}

function schedule() {
  const now = Date.now();
  if (!capAt) capAt = now + COALESCE_CAP;
  clearTimeout(waitId);
  waitId = setTimeout(flush, Math.max(0, Math.min(COALESCE_WIN, capAt - now)));
}

function flush() {
  if (!pending.length) return;
  /* Wait out the relapse dialog — that screen must never be interrupted. */
  if (showing || document.querySelector('.rl-scrim')) {
    clearTimeout(waitId);
    waitId = setTimeout(flush, 500);
    return;
  }
  const habit = pendingHabit || store.active();
  /* Only celebrate what is still true. If the streak was reset while we were
     coalescing, the milestone no longer exists and showing it would be a lie. */
  const have = habit ? store.streakDays(habit) : 0;
  const all = pending.filter(d => d <= have).sort((a, b) => a - b);
  pending = []; capAt = 0; clearTimeout(waitId);
  if (!habit || !all.length) return;
  const days = all[all.length - 1];
  shownFor.set(habit.id, days);
  show(days, habit, all.slice(0, -1));
}

/* ---------- the moment ---------- */
function show(days, habit, also) {
  if (!habit || !root) return;
  showing = { days, habit, also };
  engaged = false;
  const ae = document.activeElement;
  opener = (ae instanceof HTMLElement && ae !== document.body) ? ae : null;

  const tier = tierFor(days);
  const line = LINES[days] || 'Days you did not break.';
  const nxt = nextAfter(days);
  const label = `Milestone reached. ${days} ${days === 1 ? 'day' : 'days'} without ${habit.name}. ${tier}.`;

  root.innerHTML = `
  <div class="cel-scrim" role="dialog" aria-modal="true" aria-labelledby="cel-label">
    <p id="cel-label" class="sr-only">${esc(label)}</p>

    <div class="cel-stage" style="--digits:${String(days).length}">
      <div class="cel-head">
        <div class="cel-rays" aria-hidden="true"></div>
        <div class="cel-particles" aria-hidden="true"></div>

        <div class="cel-medal" aria-hidden="true">
          <span class="cel-ring"></span><span class="cel-ring"></span><span class="cel-ring"></span>
          <span class="cel-core"></span>
          <svg class="cel-flame" viewBox="0 0 32 32" width="48" height="48">
            <path d="M16 4c1.6 4.8 6.4 6.2 6.4 11.7a6.4 6.4 0 1 1-12.8 0c0-2.6 1.3-4.1 2.4-5.4.3 1.2 1 2.1 1.9 2.6C13.2 10 14.2 6.6 16 4z" fill="url(#celFlame)"/>
            <defs><linearGradient id="celFlame" x1="16" y1="4" x2="16" y2="24" gradientUnits="userSpaceOnUse">
              <stop stop-color="#fff3e4"/><stop offset=".45" stop-color="#ffc46b"/><stop offset="1" stop-color="#f2560a"/>
            </linearGradient></defs>
          </svg>
        </div>

        <p class="cel-tier label">${esc(tier)}</p>
        <p class="cel-num display tnum" aria-hidden="true"><span class="cel-n">${days}</span></p>
        <p class="cel-unit">${days === 1 ? 'day' : 'days'} without ${esc(habit.name)}</p>
        <p class="cel-line">${esc(line)}</p>
        ${also.length ? `<p class="cel-also">Also passed: ${also.join(' · ')}</p>` : ''}
      </div>

      <div class="cel-foot">
        <button class="btn btn-ghost cel-done" type="button">Keep going</button>
        ${nxt ? `<p class="cel-next">Next: ${nxt} days</p>` : `<p class="cel-next">Every milestone, passed.</p>`}
        <span class="cel-timer" aria-hidden="true"><i style="animation-duration:${DISMISS_MS}ms"></i></span>
      </div>
    </div>
  </div>`;

  scrim = root.firstElementChild;
  panel = scrim;
  lockScroll(true);

  if (!reduced()) {
    particles(scrim.querySelector('.cel-particles'));
    countUp(scrim.querySelector('.cel-n'), days);
  }

  scrim.addEventListener('click', dismiss);
  scrim.addEventListener('keydown', onKeydown);
  scrim.addEventListener('focusin', engage);
  /* hover pauses only over the content — the scrim is the whole viewport, and
     the countdown should not stall just because a cursor exists */
  const stage = scrim.querySelector('.cel-stage');
  stage.addEventListener('pointerenter', pause);
  stage.addEventListener('pointerleave', resume);

  const done = scrim.querySelector('.cel-done');
  if (done) { selfFocus = true; done.focus({ preventScroll: true }); selfFocus = false; }

  dismissLeft = DISMISS_MS;
  resume();
}

function dismiss() {
  if (!showing) return;
  clearTimeout(dismissId); dismissId = null;
  cancelAnimationFrame(countRaf); clearTimeout(countSafety);
  const el = scrim;
  showing = null; scrim = null; panel = null;
  lockScroll(false);

  if (el) {
    el.classList.add('is-out');
    /* the moment it is dismissed it stops being interactive, so a throttled
       cleanup timer can never leave an invisible sheet swallowing clicks */
    el.style.pointerEvents = 'none';
    const gone = () => { if (root && !showing) root.innerHTML = ''; };
    if (reduced()) gone(); else setTimeout(gone, 260);
  }
  if (opener && document.contains(opener)) opener.focus();
  opener = null;

  if (pending.length) schedule();
}

/* ---------- auto-dismiss with a conscience ---------- */
function pause() {
  if (!showing || engaged) return;
  clearTimeout(dismissId); dismissId = null;
  dismissLeft = Math.max(0, dismissAt - Date.now());
  if (scrim) scrim.classList.add('is-held');
}
function resume() {
  if (!showing || engaged) return;
  clearTimeout(dismissId);
  dismissAt = Date.now() + dismissLeft;
  dismissId = setTimeout(dismiss, dismissLeft);
  if (scrim) scrim.classList.remove('is-held');
}
/** Someone is actually using this — stop the clock for good. */
function engage() {
  if (!showing || selfFocus) return;
  engaged = true;
  clearTimeout(dismissId); dismissId = null;
  if (scrim) scrim.classList.add('is-held');
}

function onKeydown(e) {
  if (e.key === 'Escape') { e.stopPropagation(); dismiss(); return; }
  engage();
  if (e.key !== 'Tab') return;
  const f = Array.from(panel.querySelectorAll('button:not([disabled])'));
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

/* ---------- scroll lock ---------- */
/* A full-bleed takeover that lets the page slide around underneath on touch
   stops feeling like a moment. Mirrors relapse.js; the two can never overlap,
   because a queued celebration waits for an open relapse dialog. */
let scrollY = 0;
function lockScroll(on) {
  const b = document.body;
  if (on) {
    if (b.dataset.celLock) return;
    scrollY = window.scrollY;
    b.dataset.celLock = '1';
    b.style.position = 'fixed';
    b.style.top = `-${scrollY}px`;
    b.style.width = '100%';
  } else if (b.dataset.celLock) {
    delete b.dataset.celLock;
    b.style.position = '';
    b.style.top = '';
    b.style.width = '';
    window.scrollTo(0, scrollY);
  }
}

/* ---------- hand-rolled sparks ---------- */
function particles(host) {
  if (!host) return;
  const N = window.innerWidth < 560 ? 14 : 22;
  let html = '';
  for (let i = 0; i < N; i++) {
    const a = (Math.PI * 2 * i) / N + Math.random() * 0.5;
    const dist = 90 + Math.random() * 190;
    const x = Math.cos(a) * dist;
    const y = Math.sin(a) * dist * 0.72 - 60 - Math.random() * 90;
    html += `<i style="--x:${x.toFixed(0)}px;--y:${y.toFixed(0)}px;` +
            `--s:${(2 + Math.random() * 3).toFixed(1)}px;` +
            `--dur:${(2400 + Math.random() * 2200).toFixed(0)}ms;` +
            `--delay:${(Math.random() * 2600).toFixed(0)}ms"></i>`;
  }
  host.innerHTML = html;
}

/* ---------- odometer ---------- */
function countUp(el, target) {
  if (!el || target < 3) return;
  const dur = 900;
  let t0 = null;
  const step = (t) => {
    if (t0 === null) t0 = t;             // start on the first real frame
    const p = Math.min(1, (t - t0) / dur);
    const e = 1 - Math.pow(1 - p, 3);
    el.textContent = Math.round(target * e).toLocaleString('en-US');
    if (p < 1) countRaf = requestAnimationFrame(step);
    else el.textContent = target.toLocaleString('en-US');
  };
  /* The markup already holds the final number and we never zero it up front:
     if rAF is throttled (background tab) the number simply never animates
     instead of freezing on a wrong value. */
  countRaf = requestAnimationFrame(step);
  countSafety = setTimeout(() => { el.textContent = target.toLocaleString('en-US'); }, dur + 120);
}
