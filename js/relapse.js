/* Ember — relapse + reset flow.
 *
 * The most delicate screen in the product. Someone has just done the single
 * most honest thing available to them, and the interface has to treat that as
 * strength, not confession. Three rules hold this file together:
 *
 *   1. Never gated. The commitment lock guards everything that could inflate or
 *      erase a streak; it deliberately never guards the truth. Nothing in here
 *      calls isLocked() to decide anything — only to reassure.
 *   2. Never shaming. No red, no "failed", no scoreboard. Red reads as
 *      punishment and this is not a punishment.
 *   3. Never a lie. store.bestMs() and store.lifetimeMs() are provably
 *      unchanged by a reset, so the promise "these two numbers read exactly the
 *      same afterwards" is literally true. There is no half-step in the data
 *      model, so we do not invent one in the UI — we say so instead.
 */

import * as store from './store.js';

const DAY = 86400000, HOUR = 3600000, MIN = 60000;

/* Tier names are duplicated in celebrate.js on purpose: the two overlays are
   independent modules and neither should be able to break the other. */
const TIERS = {
  1:'First Light', 3:'Kindling', 7:'Ember', 14:'Steady Flame', 21:'Second Nature',
  30:'Hearth', 60:'Forge', 90:'Crucible', 100:'Century', 180:'Beacon',
  270:'Lighthouse', 365:'Solstice', 500:'Wildfire', 730:'Second Solstice', 1000:'Everburn',
};

/* ---------- text helpers ---------- */
const esc = (s = '') => String(s).replace(/[&<>"']/g, c =>
  ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
const pad2 = n => String(n).padStart(2, '0');
const plural = (n, w) => `${w}${n === 1 ? '' : 's'}`;

/** Largest whole unit + a quiet remainder — big numbers need one loud unit. */
function big(ms) {
  ms = Math.max(0, Math.round(ms));
  const d = Math.floor(ms / DAY), h = Math.floor(ms % DAY / HOUR);
  const m = Math.floor(ms % HOUR / MIN), s = Math.floor(ms % MIN / 1000);
  if (d >= 1) return { n: d, u: plural(d, 'day'),
                       extra: [h ? `${h}h` : '', m ? `${m}m` : ''].filter(Boolean).join(' ') };
  if (h >= 1) return { n: h, u: plural(h, 'hour'),   extra: m ? `${m}m` : '' };
  if (m >= 1) return { n: m, u: plural(m, 'minute'), extra: '' };
  return        { n: s, u: plural(s, 'second'), extra: '' };
}
/** Inline form: "38 days, 4h 12m". */
function inline(ms) {
  const b = big(ms);
  return `${b.n.toLocaleString('en-US')} ${b.u}${b.extra ? `, ${b.extra}` : ''}`;
}
function clock(b) {
  return (b.days ? `${b.days}d ` : '') + `${pad2(b.hours)}:${pad2(b.minutes)}:${pad2(b.seconds)}`;
}

/* ---------- module state ---------- */
let root = null;
let habit = null;
let view = 'confirm';         // 'confirm' | 'after'
let opener = null;
let noteDraft = '';           // survives an accidental dismissal
let savedNote = '';
let els = {};
let mounted = false;

const isOpen = () => !!(root && root.firstElementChild);

/* ---------- mount ---------- */
export function mountRelapse(rootEl) {
  if (!rootEl || mounted) return;
  root = rootEl;
  mounted = true;

  window.addEventListener('ember:open-relapse', e => open(e && e.detail));
  window.addEventListener('ember:tick', refresh);
  window.addEventListener('resize', overflowHint);
  /* Any store write (including our own relapse) refreshes the live numbers but
     never rebuilds the DOM — rebuilding would eat what they are typing. */
  store.subscribe(refresh);
}

function open(detail) {
  if (isOpen()) { focusPanel(); return; }
  const id = detail && (detail.habitId || detail.id);
  const h = (id && store.getHabit && store.getHabit(id)) || store.active();
  if (!h) return;

  /* a draft belongs to the run it was written about, not to the next habit */
  if (habit && habit.id !== h.id) noteDraft = '';
  habit = h;
  view = 'confirm';
  savedNote = '';
  const ae = document.activeElement;
  opener = (ae instanceof HTMLElement && ae !== document.body) ? ae : null;
  lockScroll(true);
  render();
}

function close() {
  if (!isOpen()) return;
  root.innerHTML = '';
  els = {};
  lockScroll(false);
  if (opener && document.contains(opener)) opener.focus();
  opener = null;
  window.dispatchEvent(new CustomEvent('ember:relapse-closed'));
}

/* ---------- render ---------- */
function render() {
  root.innerHTML = view === 'confirm' ? confirmView() : afterView();
  const scrim = root.firstElementChild;
  const panel = scrim.querySelector('.rl-panel');

  els = {
    scrim, panel,
    body:  scrim.querySelector('.rl-body'),
    now:   scrim.querySelector('[data-live="now"]'),
    now2:  scrim.querySelector('[data-live="now2"]'),
    best:  scrim.querySelector('[data-live="best"]'),
    life:  scrim.querySelector('[data-live="life"]'),
    tick:  scrim.querySelector('[data-live="clock"]'),
    live:  scrim.querySelector('[data-live="say"]'),
    count: scrim.querySelector('.rl-count'),
    note:  scrim.querySelector('#rl-note'),
  };

  scrim.addEventListener('click', onScrimClick);
  scrim.addEventListener('keydown', onKeydown);
  if (els.note) {
    els.note.value = noteDraft;
    countNote();
    els.note.addEventListener('input', () => { noteDraft = els.note.value; countNote(); });
  }

  focusPanel();

  if (els.body) {
    els.body.addEventListener('scroll', overflowHint, { passive: true });
    const det = scrim.querySelector('.rl-notewrap');
    if (det) det.addEventListener('toggle', () => { overflowHint(); revealNote(det); });
    overflowHint();
  }

  /* Announce the aftermath a beat after the region exists, so the live region
     actually fires instead of being swallowed by the initial insertion. */
  if (view === 'after' && els.live) {
    const said = els.live.dataset.say;
    setTimeout(() => { if (els.live) els.live.textContent = said; }, 140);
  }
}

function confirmView() {
  const h = habit;
  const cur   = store.breakdown(h).ms;
  const best  = store.bestMs(h);
  const life  = store.lifetimeMs(h);
  const runs  = Math.max(0, store.attempts(h) - 1);
  /* Only worth saying once there is a real run behind it — telling someone
     their 10-minute streak is a personal best would be a joke at their expense. */
  const isBestNow = cur >= DAY && cur >= best;
  const bB = big(best), bL = big(life);

  return `
  <div class="rl-scrim" data-view="confirm">
    <div class="rl-panel glass" role="dialog" aria-modal="true"
         aria-labelledby="rl-title" aria-describedby="rl-lede" tabindex="-1">

      <button class="rl-x" type="button" data-act="close" aria-label="Close — nothing changes">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none"
             stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
          <path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>

      <div class="rl-body">
        <div class="rl-intro">
          <p class="rl-eyebrow label"><span class="rl-ico" aria-hidden="true">${esc(h.icon || '•')}</span>${esc(h.name)}</p>
          <h2 id="rl-title" class="rl-title display">Starting over is not starting from nothing.</h2>
          <p id="rl-lede" class="rl-lede">You came here to tell the truth about a hard stretch. Most people skip that part.<span class="rl-lede-x"> Here is exactly what it changes.</span></p>
        </div>

        <section class="rl-block rl-reset" aria-labelledby="rl-reset-h">
          <p class="label" id="rl-reset-h">What resets</p>
          <p class="rl-reset-row">
            <span class="rl-from tnum" data-live="now">${esc(inline(cur))}</span>
            <span class="rl-arrow" aria-hidden="true">
              <svg viewBox="0 0 34 8" width="34" height="8" fill="none" stroke="currentColor"
                   stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
                <path d="M0 4h30M27 1l3.4 3-3.4 3"/></svg>
            </span>
            <span class="rl-to tnum">0<span class="sr-only"> days</span></span>
          </p>
          <p class="rl-note-line">A new streak starts the moment you confirm. This one thing, and nothing else.</p>
        </section>

        <section class="rl-block rl-keep" aria-labelledby="rl-keep-h">
          <p class="label rl-keep-h" id="rl-keep-h">What you keep <span class="rl-perm">permanent</span></p>
          <div class="rl-keep-grid">
            <div class="rl-stat">
              <span class="rl-stat-n display tnum" data-live="best">${bB.n.toLocaleString('en-US')}</span>
              <span class="rl-stat-u">${bB.u}</span>
              <span class="rl-stat-l">Longest streak ever</span>
            </div>
            <div class="rl-stat">
              <span class="rl-stat-n display tnum" data-live="life">${bL.n.toLocaleString('en-US')}</span>
              <span class="rl-stat-u">${bL.u}</span>
              <span class="rl-stat-l">Total time clean, all runs</span>
            </div>
          </div>
          <p class="rl-keep-note">Both numbers read <em>exactly the same</em> after you confirm. Nothing you have already done gets taken back.</p>
          ${isBestNow ? `<p class="rl-keep-best">This run is your longest yet — confirming is what writes it in as your best ever.</p>` : ''}
          <p class="rl-keep-sub">${runs > 0
            ? `Your ${runs} finished ${plural(runs, 'run')} ${runs === 1 ? 'stays' : 'stay'} in your history — Ember deletes none of them.`
            : `This becomes the first run kept in your history — Ember deletes none of them.`}</p>
        </section>

        <details class="rl-block rl-notewrap"${noteDraft ? ' open' : ''}>
          <summary class="rl-note-lab">What happened? <span>optional</span>
            <svg class="rl-chev" viewBox="0 0 16 16" width="13" height="13" fill="none" aria-hidden="true"
                 stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
              <path d="M4 6l4 4 4-4"/></svg>
          </summary>
          <textarea id="rl-note" class="rl-note" rows="3" maxlength="280" spellcheck="true"
            aria-label="What happened? Optional note saved with this run."
            placeholder="Only if it helps. A trigger, a time of day, a feeling."></textarea>
          <p class="rl-note-help"><span class="rl-count tnum" aria-hidden="true">0/280</span>Saved with this run, on this device, for you alone. Leaving it blank is a complete answer.</p>
        </details>

        <div class="rl-fine">
          <p class="rl-truth">Ember only records full resets — there is no half-step, and we will not invent one. If you are not sure, close this: nothing changes and your streak keeps running.</p>
          ${store.isLocked() ? `<p class="rl-lock">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor"
                 stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
              <rect x="4.5" y="11" width="15" height="9" rx="2.2"/><path d="M8 11V7.5a4 4 0 0 1 7.7-1.5"/></svg>
            Your commitment lock is running. It never applies here — being honest is never locked.</p>` : ''}
        </div>
      </div>

      <div class="rl-actions">
        <p class="rl-consent">Confirming ends this streak at <b class="tnum" data-live="now2">${esc(inline(cur))}</b> and starts a new one from zero. Nothing else changes.</p>
        <button class="btn btn-primary rl-go" type="button" data-act="confirm">Reset and start again</button>
        <button class="btn btn-ghost rl-not" type="button" data-act="close">Not now</button>
      </div>
    </div>
  </div>`;
}

function afterView() {
  const h = habit;
  const b = store.breakdown(h);
  const best = store.bestMs(h), life = store.lifetimeMs(h);
  const run = store.attempts(h);
  const nm = store.nextMilestone(h);
  const next = nm.next || 1;
  const tier = TIERS[next] || '';
  const round = ms => { const b = big(ms); return `${b.n.toLocaleString('en-US')} ${b.u}`; };

  const say = `Streak reset. A new streak for ${h.name} starts now. Your longest streak, ${inline(best)}, and your total time clean, ${inline(life)}, are unchanged. Next milestone: ${next} ${plural(next, 'day')}.`;

  return `
  <div class="rl-scrim" data-view="after">
    <div class="rl-panel glass rl-panel-after" role="dialog" aria-modal="true"
         aria-labelledby="rl-title2" tabindex="-1">

      <button class="rl-x" type="button" data-act="close" aria-label="Close">
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none"
             stroke="currentColor" stroke-width="1.7" stroke-linecap="round">
          <path d="M6 6l12 12M18 6L6 18"/></svg>
      </button>

      <div class="rl-body rl-after">
        <p class="sr-only" data-live="say" aria-live="polite" data-say="${esc(say)}"></p>

        <div class="rl-relight" aria-hidden="true">
          <span class="rl-relight-glow"></span>
          <svg viewBox="0 0 32 32" width="34" height="34">
            <path d="M16 4c1.6 4.8 6.4 6.2 6.4 11.7a6.4 6.4 0 1 1-12.8 0c0-2.6 1.3-4.1 2.4-5.4.3 1.2 1 2.1 1.9 2.6C13.2 10 14.2 6.6 16 4z" fill="url(#rlFlame)"/>
            <defs><linearGradient id="rlFlame" x1="16" y1="4" x2="16" y2="22" gradientUnits="userSpaceOnUse">
              <stop stop-color="#ffc46b"/><stop offset="1" stop-color="#f2560a"/></linearGradient></defs>
          </svg>
        </div>

        <p class="rl-eyebrow label">New streak · ${esc(h.name)}</p>
        <h2 id="rl-title2" class="rl-title display">You have already started again.</h2>

        <p class="rl-clock mono tnum" data-live="clock">${clock(b)}</p>
        <p class="rl-clock-l">clean, starting now · run ${run}</p>

        <ul class="rl-kept">
          <li><span class="rl-tick" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 4.6"/></svg>
            </span><span class="rl-kept-l">Longest streak</span>
            <b class="tnum">${esc(round(best))}</b><i>unchanged</i></li>
          <li><span class="rl-tick" aria-hidden="true">
              <svg viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor"
                   stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 4.6"/></svg>
            </span><span class="rl-kept-l">Total time clean</span>
            <b class="tnum">${esc(round(life))}</b><i>unchanged</i></li>
        </ul>

        <div class="rl-next">
          <p class="label">The next smallest thing</p>
          <p class="rl-next-v"><b class="display tnum">${next}</b><span class="rl-next-u">${plural(next, 'day')}</span>${tier ? `<span class="rl-next-t">${esc(tier)}</span>` : ''}</p>
          <p class="rl-next-n">About ${next * 24} hours from now. That is the entire job. Nothing past it is yours to carry yet.</p>
        </div>

        ${savedNote ? `<p class="rl-saved">Your note is saved with this run.</p>` : ''}
      </div>

      <div class="rl-actions">
        <button class="btn btn-primary" type="button" data-act="close">Done</button>
      </div>
    </div>
  </div>`;
}

/* ---------- live numbers (never rebuilds the DOM) ---------- */
function refresh() {
  if (!isOpen() || !habit) return;
  if (view === 'confirm') {
    const cur = store.breakdown(habit).ms;
    if (els.now)  els.now.textContent = inline(cur);
    if (els.now2) els.now2.textContent = inline(cur);
    const bB = big(store.bestMs(habit)), bL = big(store.lifetimeMs(habit));
    if (els.best) els.best.textContent = bB.n.toLocaleString('en-US');
    if (els.life) els.life.textContent = bL.n.toLocaleString('en-US');
  } else {
    if (els.tick) els.tick.textContent = clock(store.breakdown(habit));
  }
}

function countNote() {
  if (els.count && els.note) els.count.textContent = `${els.note.value.length}/280`;
}

/** Marks the panel while content remains below the fold, so the cut fades. */
function overflowHint() {
  const b = els.body, p = els.panel;
  if (!b || !p || !isOpen()) return;
  const more = b.scrollHeight - b.scrollTop - b.clientHeight > 4;
  if (more) p.dataset.more = '1'; else delete p.dataset.more;
}

/** Opening the note must never push its own privacy line out of sight. */
function revealNote(det) {
  const b = els.body;
  if (!b || !det.open) return;
  requestAnimationFrame(() => {
    const over = det.getBoundingClientRect().bottom - b.getBoundingClientRect().bottom;
    if (over > 0) b.scrollTop += over + 12;
    overflowHint();
  });
}

/* ---------- interaction ---------- */
function onScrimClick(e) {
  const act = e.target.closest('[data-act]');
  if (act) {
    if (act.dataset.act === 'close') close();
    if (act.dataset.act === 'confirm') confirmReset();
    return;
  }
  /* Clicking the backdrop closes; the note draft survives, so a stray click
     never costs anyone their words. */
  if (e.target === els.scrim) close();
}

function onKeydown(e) {
  if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
  if (e.key !== 'Tab') return;
  const f = focusables();
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && (document.activeElement === first || document.activeElement === els.panel)) {
    e.preventDefault(); last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault(); first.focus();
  }
}

function confirmReset() {
  const note = (els.note ? els.note.value : '').trim().slice(0, 280);
  const res = store.relapse(habit.id, note);
  if (!res || !res.ok) return;
  savedNote = note;
  noteDraft = '';
  view = 'after';
  render();                     // the store's own emit already fired; this wins
  window.dispatchEvent(new CustomEvent('ember:relapsed', {
    detail: { habit, lostMs: res.lostMs, wasBest: !!res.wasBest, note },
  }));
}

/* ---------- plumbing ---------- */
function focusables() {
  return Array.from(els.panel.querySelectorAll(
    'button:not([disabled]), summary, textarea, input, a[href], [tabindex]:not([tabindex="-1"])'
  )).filter(el => el.offsetParent !== null || el === document.activeElement);
}
function focusPanel() {
  if (els.panel) els.panel.focus({ preventScroll: true });
}

let scrollY = 0;
function lockScroll(on) {
  const b = document.body;
  if (on) {
    scrollY = window.scrollY;
    b.dataset.rlLock = '1';
    b.style.position = 'fixed';
    b.style.top = `-${scrollY}px`;
    b.style.width = '100%';
  } else if (b.dataset.rlLock) {
    delete b.dataset.rlLock;
    b.style.position = '';
    b.style.top = '';
    b.style.width = '';
    window.scrollTo(0, scrollY);
  }
}
