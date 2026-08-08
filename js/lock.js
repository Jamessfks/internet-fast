/* Ember — the commitment lock.
 *
 * Ported from the Internet Fast macOS app. A hidden integer 0–99 is generated
 * when the lock starts and is never rendered. Guessing it is the only early
 * exit. Wrong guesses cool down 5s → 30s, and once wrong guesses pass a hidden
 * threshold the number scrambles to a guaranteed-different value and the count
 * resets — so the 100 possibilities can never be walked.
 *
 * All of that arithmetic lives in store.js. This file only ever calls
 * startLock / attemptUnlock / lockStatus / isLocked. It deliberately never
 * touches store.get().lock, because that object holds the secret.
 *
 * PRODUCT RULE: the lock guards INFLATING or ERASING a streak — deleting a
 * habit, back-dating a start date, wiping the device. It never guards
 * confessing a relapse. Honesty stays the cheapest action on the page, and the
 * copy in here says so out loud in every state.
 */

import * as store from './store.js';

const DAY = 86400000;

const DURATIONS = [
  { label: '1 day',   note: 'Get through tonight',   ms: DAY },
  { label: '3 days',  note: 'The usual wobble',      ms: 3 * DAY },
  { label: '1 week',  note: 'Past the worst of it',  ms: 7 * DAY },
  { label: '30 days', note: 'A real commitment',     ms: 30 * DAY },
];

/* why the user was bounced here, when another module tells us */
const BLOCKED = {
  delete: {
    title: 'Deleting that habit is locked.',
    body: 'Deleting a habit deletes its history with it — the fastest way to make a bad number disappear. That is the thing you locked.',
  },
  backdate: {
    title: 'Back-dating that start date is locked.',
    body: 'Moving a start date earlier invents days you did not live through. That is the thing you locked.',
  },
  erase: {
    title: 'Erasing everything is locked.',
    body: 'That button wipes every habit, streak and record on this device. That is the thing you locked.',
  },
};

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),' +
  'textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/* ---------- icons ---------- */
const I = {
  lock: '<svg class="lk-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.4 7V5.2a3.6 3.6 0 0 1 7.2 0V7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><rect x="2.8" y="7" width="10.4" height="7" rx="2.2" fill="currentColor"/></svg>',
  flame: '<svg class="lk-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5c.8 2.4 3.2 3.1 3.2 5.9a3.2 3.2 0 1 1-6.4 0c0-1.3.7-2.1 1.2-2.7.2.6.5 1 .9 1.3C6.6 4.4 7.1 2.8 8 1.5z" fill="currentColor"/></svg>',
  scramble: '<svg class="lk-i lk-i-lg" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 8a5.5 5.5 0 0 1 9.4-3.9M13.5 8a5.5 5.5 0 0 1-9.4 3.9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M11.4 1.6v2.8h-2.8M4.6 14.4v-2.8h2.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  heart: '<svg class="lk-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13.5S2 10.1 2 6.2A3.2 3.2 0 0 1 8 4.6a3.2 3.2 0 0 1 6 1.6c0 3.9-6 7.3-6 7.3z" fill="currentColor"/></svg>',
  x: '<svg viewBox="0 0 16 16" aria-hidden="true" width="14" height="14"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
};

/* ---------- module state ---------- */
let root = null, scrim = null, sheet = null;
let isOpen = false, opener = null;
let view = 'idle';              // idle | confirm | active | released | expired
let blockedKey = null;
let pickIdx = 1;                // index into DURATIONS, or the string 'custom'
let customDays = 14;
let msg = null;                 // { tone:'good'|'bad'|'warn'|'mute', text }
let alertText = '';             // the scramble banner
let guarding = false;           // re-entrancy guard around store writes
let cdTotal = 30000;            // last known cooldown length, for the drain bar
let selfTick = null, releaseTimer = null, nudgeTimer = null;
let refs = {};

/* ---------- helpers ---------- */
const el = (html) => {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};
const pad = (n) => String(n).padStart(2, '0');
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function parts(ms) {
  const t = Math.max(0, ms);
  return {
    d: Math.floor(t / DAY),
    h: Math.floor((t % DAY) / 3600000),
    m: Math.floor((t % 3600000) / 60000),
    s: Math.floor((t % 60000) / 1000),
  };
}
function clockHTML(ms) {
  const p = parts(ms);
  const hms = `${pad(p.h)}:${pad(p.m)}:${pad(p.s)}`;
  return (p.d > 0 ? `<span class="lk-days">${p.d}<i>d</i></span>` : '') + `<span>${hms}</span>`;
}
function clockLabel(ms) {
  const p = parts(ms);
  const bits = [];
  if (p.d) bits.push(`${p.d} day${p.d === 1 ? '' : 's'}`);
  if (p.h) bits.push(`${p.h} hour${p.h === 1 ? '' : 's'}`);
  bits.push(`${p.m} minute${p.m === 1 ? '' : 's'}`);
  return bits.join(', ') + ' remaining';
}
const stamp = (t) => new Date(t).toLocaleString(undefined, {
  weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
});

const chosenMs = () =>
  pickIdx === 'custom' ? clamp(Math.round(customDays) || 1, 1, 365) * DAY : DURATIONS[pickIdx].ms;
const chosenLabel = () => {
  if (pickIdx !== 'custom') return DURATIONS[pickIdx].label;
  const d = clamp(Math.round(customDays) || 1, 1, 365);
  return `${d} day${d === 1 ? '' : 's'}`;
};

/* ================================================================== mount */
export function mountLock(rootEl) {
  root = rootEl || document.body;

  scrim = el(`
    <div class="lk-scrim" hidden>
      <div class="lk-sheet glass" role="dialog" aria-modal="true"
           aria-labelledby="lk-title" aria-describedby="lk-sub" tabindex="-1"></div>
    </div>`);
  sheet = scrim.querySelector('.lk-sheet');
  root.appendChild(scrim);

  scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) requestClose(); });
  scrim.addEventListener('keydown', onKeydown);
  /* if you are still reading the release screen, stop trying to close it on you */
  sheet.addEventListener('pointerdown', holdRelease);
  sheet.addEventListener('keydown', holdRelease);
  sheet.addEventListener('click', onClick);
  sheet.addEventListener('input', onInput);
  sheet.addEventListener('submit', onSubmit);
  sheet.addEventListener('animationend', (e) => {
    if (e.animationName === 'lk-nudge')  sheet.classList.remove('is-nudged');
    // must be dropped, or its fill-mode keeps overriding the sheet's own shadow
    if (e.animationName === 'lk-scram')  sheet.classList.remove('is-scrambled');
  });

  window.addEventListener('ember:open-lock', (e) => openSheet(e.detail || {}));
  window.addEventListener('ember:tick', paint);
  store.subscribe(onStore);
}

/* ================================================================== open/close */
function openSheet(detail) {
  if (!isOpen) {
    opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  const key = detail && detail.blocked;
  blockedKey = BLOCKED[key] ? key : null;

  isOpen = true;
  msg = null;
  alertText = '';
  view = store.isLocked() ? 'active' : 'idle';

  scrim.hidden = false;
  document.body.classList.add('lk-open');
  render();
  sheet.focus();

  clearInterval(selfTick);
  selfTick = setInterval(paint, 1000);   // keeps ticking even if the page clock is not running
}

function requestClose() {
  const s = store.lockStatus();
  if (s.active && s.cooldownRemaining > 0) {
    const n = Math.ceil(s.cooldownRemaining / 1000);
    setMsg('bad', `Cooldown running. This closes again in ${n}s — and the cooldown keeps counting whether it is open or not.`, true);
    nudge();
    return;
  }
  closeSheet();
}

function closeSheet() {
  if (!isOpen) return;
  isOpen = false;
  scrim.hidden = true;
  document.body.classList.remove('lk-open');
  clearInterval(selfTick); selfTick = null;
  clearTimeout(releaseTimer); releaseTimer = null;
  blockedKey = null; msg = null; alertText = '';
  refs = {};
  if (opener && document.contains(opener)) opener.focus();
  opener = null;
}

function holdRelease() {
  if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
}

function nudge() {
  sheet.classList.remove('is-nudged');
  void sheet.offsetWidth;
  sheet.classList.add('is-nudged');
  clearTimeout(nudgeTimer);
  nudgeTimer = setTimeout(() => sheet.classList.remove('is-nudged'), 700);
}

/* ================================================================== events */
function onKeydown(e) {
  if (e.key === 'Escape') { e.stopPropagation(); requestClose(); return; }

  if (e.key === 'Tab') {
    // tabIndex >= 0 matters: the duration radios use roving tabindex, so most of
    // them match the selector while not actually being tab stops.
    const items = [...sheet.querySelectorAll(FOCUSABLE)]
      .filter(n => n.offsetParent !== null && n.tabIndex >= 0);
    if (!items.length) { e.preventDefault(); sheet.focus(); return; }
    const first = items[0], last = items[items.length - 1];
    const at = document.activeElement;
    if (e.shiftKey && (at === first || at === sheet)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first.focus(); }
    return;
  }

  // radiogroup arrow navigation
  const radio = e.target.closest && e.target.closest('[role="radio"]');
  if (radio && ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
    e.preventDefault();
    const all = [...sheet.querySelectorAll('[role="radio"]')];
    const i = all.indexOf(radio);
    const fwd = e.key === 'ArrowRight' || e.key === 'ArrowDown';
    let next = e.key === 'Home' ? 0
      : e.key === 'End' ? all.length - 1
      : (i + (fwd ? 1 : -1) + all.length) % all.length;
    choose(all[next].dataset.pick);
    const target = sheet.querySelector(`[role="radio"][data-pick="${all[next].dataset.pick}"]`);
    if (target) target.focus();
  }
}

function onClick(e) {
  const act = e.target.closest('[data-act]');
  if (!act) return;
  const a = act.dataset.act;

  if (a === 'close')   return requestClose();
  if (a === 'arm')     { view = 'confirm'; msg = null; render(); return; }
  if (a === 'back')    { view = 'idle'; msg = null; render(); return; }
  if (a === 'start')   return doStart();
  if (a === 'relapse') return goRelapse();
  if (a === 'pick')    { choose(act.dataset.pick); if (act.dataset.pick === 'custom' && refs.custom) refs.custom.focus(); return; }
  if (a === 'done')    return closeSheet();
}

function onInput(e) {
  if (e.target === refs.custom) {
    const v = parseInt(e.target.value, 10);
    customDays = Number.isFinite(v) ? clamp(v, 1, 365) : 1;
    if (pickIdx !== 'custom') choose('custom');
    paint();
  }
  if (e.target === refs.input) {
    const clean = e.target.value.replace(/\D/g, '').slice(0, 2);
    if (clean !== e.target.value) e.target.value = clean;
  }
}

function onSubmit(e) {
  e.preventDefault();
  if (e.target === refs.form) doGuess();
}

function onStore() {
  if (!isOpen || guarding) return;
  const locked = store.isLocked();
  if (view === 'active' && !locked) { view = 'expired'; render(); return; }
  if (view !== 'active' && locked)  { view = 'active';  render(); return; }
  paint();
}

function choose(pick) {
  pickIdx = pick === 'custom' ? 'custom' : Number(pick);
  paint();
}

/* ================================================================== actions */
function doStart() {
  guarding = true;
  const r = store.startLock(chosenMs());
  guarding = false;
  view = 'active';
  msg = r.ok
    ? { tone: 'good', text: 'Locked. The number exists now, and nobody — including this page — will ever show it to you.' }
    : { tone: 'warn', text: 'A lock was already running.' };
  render();
  if (refs.input) refs.input.focus();
}

function doGuess() {
  if (!refs.input) return;
  const raw = refs.input.value.trim();
  if (!/^\d{1,2}$/.test(raw)) {
    setMsg('warn', 'One whole number between 0 and 99.');
    refs.input.focus();
    return;
  }
  const n = Number(raw);

  guarding = true;
  const r = store.attemptUnlock(n);
  guarding = false;

  if (r.result === 'correct') {
    clearInterval(selfTick); selfTick = null;
    view = 'released';
    msg = null; alertText = '';
    render();
    // dismisses itself, unless the user is still reading it
    releaseTimer = setTimeout(() => { if (view === 'released') closeSheet(); }, 7000);
    return;
  }

  refs.input.value = '';

  if (r.result === 'cooldown') {
    setMsg('bad', `Still cooling down — ${Math.ceil((r.cooldownRemaining || 0) / 1000)}s.`);
    return;
  }
  if (r.result === 'invalid') {
    setMsg('warn', 'One whole number between 0 and 99.');
    return;
  }

  cdTotal = Math.max(1000, r.cooldownRemaining || 5000);

  if (r.result === 'scrambled') {
    alertText = 'Every value you have ruled out is worthless now, and your count is back to zero.';
    if (refs.alert) refs.alert.classList.remove('is-on');   // so the banner replays if it fires twice
    sheet.classList.remove('is-scrambled');
    void sheet.offsetWidth;
    sheet.classList.add('is-scrambled');
    setMsg('bad', `${n} was wrong — and it was one too many.`);
  } else {
    alertText = '';
    sheet.classList.remove('is-scrambled');
    setMsg('bad', `${n} is not it.`);
  }

  // the guess button is about to go disabled; keep focus somewhere real
  refs.input.focus();
  if (refs.cdBar) {
    refs.cdBar.style.transition = 'none';
    refs.cdBar.style.width = '100%';
    void refs.cdBar.offsetWidth;
    refs.cdBar.style.transition = '';
  }
  paint();
}

/* Honesty is never gated. If relapse.js is listening it opens its own sheet;
 * if it is not mounted yet, we still get out of the user's way. */
function goRelapse() {
  closeSheet();
  window.dispatchEvent(new CustomEvent('ember:open-relapse'));
}

/* whileCooling messages describe the cooldown itself, so they expire with it */
function setMsg(tone, text, whileCooling = false) {
  msg = { tone, text, whileCooling };
  if (refs.msg) {
    refs.msg.textContent = text;
    refs.msg.className = `lk-msg is-${tone}`;
  }
  paint();
}

/* ================================================================== render */
function render() {
  sheet.innerHTML =
    view === 'idle'     ? viewIdle()
    : view === 'confirm'  ? viewConfirm()
    : view === 'active'   ? viewActive()
    : view === 'released' ? viewReleased()
    : viewExpired();

  refs = {
    body:   sheet.querySelector('.lk-body'),
    msg:    sheet.querySelector('.lk-msg'),
    alert:  sheet.querySelector('.lk-alert'),
    form:   sheet.querySelector('.lk-form'),
    input:  sheet.querySelector('.lk-input'),
    guess:  sheet.querySelector('.lk-guess'),
    cdBar:  sheet.querySelector('.lk-cd-bar'),
    clock:  sheet.querySelector('.lk-clock'),
    close:  sheet.querySelector('.lk-close'),
    custom: sheet.querySelector('.lk-custom'),
    ends:   sheet.querySelector('.lk-ends'),
    stats:  {
      wrong:   sheet.querySelector('[data-stat="wrong"]'),
      until:   sheet.querySelector('[data-stat="until"]'),
      regen:   sheet.querySelector('[data-stat="regen"]'),
    },
    futile: sheet.querySelector('.lk-futile'),
  };
  paint();
}

function header(kind) {
  const dot = kind === 'locked'
    ? `<span class="lk-dot" aria-hidden="true"></span>`
    : `<span class="lk-eyebrow-i" aria-hidden="true">${I.flame}</span>`;
  const word = kind === 'locked' ? 'Locked' : 'Commitment lock';
  return `
    <header class="lk-head">
      <p class="label lk-eyebrow">${dot}${word}</p>
      <button class="lk-close" data-act="close" type="button" aria-label="Close">${I.x}</button>
    </header>`;
}

const honestyFull = () => `
  <div class="lk-honest">
    <span class="lk-honest-i" aria-hidden="true">${I.heart}</span>
    <div>
      <p class="lk-honest-t">Telling the truth is never locked.</p>
      <p>Logging a relapse stays one tap away the whole time — no guess, no cooldown, no penalty, no shame. The lock only guards the buttons that let you <em>fake</em> a streak, never the one that ends it honestly.</p>
    </div>
  </div>`;

const honestyShort = () => `
  <div class="lk-honest is-compact">
    <span class="lk-honest-i" aria-hidden="true">${I.heart}</span>
    <div>
      <p class="lk-honest-t">Relapsing is still free.</p>
      <p>The lock never stands between you and the truth. It only guards the buttons that fake a streak.</p>
      <button class="lk-link" data-act="relapse" type="button">Log a relapse instead</button>
    </div>
  </div>`;

/* ---------- idle ---------- */
function viewIdle() {
  const opts = DURATIONS.map((d, i) => `
    <button class="lk-pick" type="button" role="radio" data-act="pick" data-pick="${i}"
            aria-checked="false" tabindex="-1">
      <span class="lk-pick-l">${d.label}</span>
      <span class="lk-pick-n">${d.note}</span>
    </button>`).join('');

  return `
    ${header('idle')}
    <div class="lk-body">
      <h2 class="display lk-title" id="lk-title">Decide now.<br>Not at 2am.</h2>
      <p class="lk-sub" id="lk-sub">While it runs, three buttons in Ember get expensive — so 2am you has to get past the you reading this now.</p>

      <ul class="lk-guards">
        <li><span class="lk-guards-i" aria-hidden="true">${I.lock}</span><span><b>Deleting a habit</b> — the fastest way to make a bad number disappear.</span></li>
        <li><span class="lk-guards-i" aria-hidden="true">${I.lock}</span><span><b>Back-dating a start date</b> — inventing days you did not live through.</span></li>
        <li><span class="lk-guards-i" aria-hidden="true">${I.lock}</span><span><b>Erasing all data</b> — the nuclear version of both.</span></li>
      </ul>

      <div class="lk-section">
        <p class="label">How long</p>
        <div class="lk-picks" role="radiogroup" aria-label="Lock duration">
          ${opts}
          <button class="lk-pick lk-pick-custom" type="button" role="radio" data-act="pick" data-pick="custom"
                  aria-checked="false" tabindex="-1">
            <span class="lk-pick-l">Custom</span>
            <span class="lk-pick-n">You pick the days</span>
          </button>
        </div>
        <div class="lk-customrow" hidden>
          <label for="lk-custom-days">Days</label>
          <input class="lk-custom mono tnum" id="lk-custom-days" type="text" inputmode="numeric"
                 size="3" maxlength="3" autocomplete="off" value="14" aria-describedby="lk-ends">
          <span class="lk-customhint">1 – 365</span>
        </div>
        <p class="lk-ends mono" id="lk-ends"></p>
      </div>

      ${honestyFull()}

      <p class="lk-msg is-mute" role="status" aria-live="polite" aria-atomic="true"></p>
    </div>
    <footer class="lk-foot">
      <button class="btn btn-primary lk-cta" data-act="arm" type="button">Start the lock</button>
      <button class="btn btn-ghost" data-act="close" type="button">Not now</button>
    </footer>`;
}

/* ---------- confirm ---------- */
function viewConfirm() {
  return `
    ${header('idle')}
    <div class="lk-body">
      <h2 class="display lk-title lk-title-sm" id="lk-title">Read this once.<br>Then it is real.</h2>
      <p class="lk-sub" id="lk-sub">You are about to lock the destructive buttons for <b class="lk-warm">${chosenLabel()}</b>, until <b class="lk-warm">${stamp(Date.now() + chosenMs())}</b>.</p>

      <ul class="lk-terms">
        <li><b>Refreshing will not lift it.</b> Neither will closing the tab, opening a new one, or coming back tomorrow in a different window. It is written to this browser's storage, not to memory.</li>
        <li><b>A number 0–99 is generated the moment you press the button.</b> It is never shown to you, never printed on this page, never hinted at. Guessing it is the only early exit.</li>
        <li><b>Wrong guesses cost time.</b> 5 seconds, then 10, 15, 20, 25, then 30 seconds each, for as long as you keep going.</li>
        <li><b>You cannot outlast it by guessing.</b> After a hidden number of wrong guesses — rolled fresh for this lock, somewhere between 50 and 100, and never shown — the secret changes to a different value and your count resets. Everything you eliminated becomes worthless.</li>
        <li><b>Clearing this browser's site data does remove it.</b> Ember has no server and no account, so it genuinely cannot stop you. What it can do is make sure that is a deliberate trip into browser settings rather than a 2am reflex.</li>
      </ul>

      ${honestyFull()}
      <p class="lk-msg is-mute" role="status" aria-live="polite" aria-atomic="true"></p>
    </div>
    <footer class="lk-foot">
      <button class="btn btn-primary lk-cta" data-act="start" type="button">Lock it for ${chosenLabel()}</button>
      <button class="btn btn-ghost" data-act="back" type="button">Back</button>
    </footer>`;
}

/* ---------- active ---------- */
function viewActive() {
  const b = blockedKey ? BLOCKED[blockedKey] : null;
  const banner = b ? `
    <div class="lk-blocked" role="note">
      <span aria-hidden="true">${I.lock}</span>
      <div><p class="lk-blocked-t">${b.title}</p><p>${b.body}</p></div>
    </div>` : '';

  const described = b
    ? `${b.title} ${b.body}`
    : 'A commitment lock is running. It lifts on its own when the countdown ends, or early if you guess the hidden number between 0 and 99.';

  return `
    ${header('locked')}
    <div class="lk-body">
      <h2 class="sr-only" id="lk-title">Commitment lock — running</h2>
      <p class="sr-only" id="lk-sub">${described}</p>
      ${banner}

      <div class="lk-count">
        <p class="label">Lifts on its own in</p>
        <p class="lk-clock mono tnum display" aria-live="off"></p>
        <p class="lk-ends mono"></p>
      </div>

      <div class="lk-alert-slot"><div class="lk-alert" role="alert" aria-live="assertive"></div></div>

      <div class="lk-section">
        <p class="label">Or guess the number</p>
        <p class="lk-hint">One whole number, 0 to 99. It was generated when you started this and has never been shown.</p>
        <form class="lk-form" novalidate>
          <input class="lk-input mono tnum" type="text" inputmode="numeric" autocomplete="off"
                 size="2" maxlength="2" placeholder="––" aria-label="Your guess, 0 to 99" enterkeyhint="go">
          <button class="btn btn-primary lk-guess" type="submit">
            <span class="lk-guess-t">Guess</span>
            <span class="lk-cd-bar" aria-hidden="true"></span>
          </button>
        </form>
        <p class="lk-msg is-mute" role="status" aria-live="polite" aria-atomic="true"></p>
      </div>

      <div class="lk-stats">
        <div class="lk-stat"><span class="lk-stat-n mono tnum" data-stat="wrong">0</span><span class="lk-stat-l">Wrong guesses</span></div>
        <div class="lk-stat"><span class="lk-stat-n mono tnum" data-stat="until">0</span><span class="lk-stat-l">Until it changes</span></div>
        <div class="lk-stat"><span class="lk-stat-n mono tnum" data-stat="regen">0</span><span class="lk-stat-l">Times it changed</span></div>
      </div>
      <p class="lk-futile"></p>

      ${honestyShort()}

      <p class="lk-fine">Ember has no server and cannot stop you clearing this browser's data. It can only make sure that is a decision instead of a reflex.</p>
    </div>`;
}

/* ---------- released ---------- */
function viewReleased() {
  return `
    ${header('idle')}
    <div class="lk-flare" aria-hidden="true"></div>
    <div class="lk-body lk-end">
      <h2 class="display lk-title lk-open-t" id="lk-title">Unlocked.</h2>
      <p class="lk-sub" id="lk-sub">You found it. The lock is gone and the destructive buttons are live again.</p>
      <p class="lk-fine lk-center">Which does not mean you have to use them. Nothing has been deleted yet.</p>
    </div>
    <footer class="lk-foot">
      <button class="btn btn-ghost" data-act="done" type="button">Done</button>
    </footer>`;
}

/* ---------- expired ---------- */
function viewExpired() {
  return `
    ${header('idle')}
    <div class="lk-flare" aria-hidden="true"></div>
    <div class="lk-body lk-end">
      <h2 class="display lk-title lk-open-t" id="lk-title">Time served.</h2>
      <p class="lk-sub" id="lk-sub">The lock ran out on its own. You never needed the number.</p>
      <p class="lk-fine lk-center">You can set another one whenever the next 2am shows up.</p>
    </div>
    <footer class="lk-foot">
      <button class="btn btn-primary lk-cta" data-act="back" type="button">Set another lock</button>
      <button class="btn btn-ghost" data-act="done" type="button">Close</button>
    </footer>`;
}

/* ================================================================== paint */
/* Everything that changes every second lives here. render() rebuilds the DOM,
 * paint() only patches it — otherwise a tick would eat whatever is being typed. */
function paint() {
  if (!isOpen) return;

  if (view === 'idle') {
    const all = [...sheet.querySelectorAll('[role="radio"]')];
    all.forEach((btn) => {
      const on = String(pickIdx) === btn.dataset.pick;
      btn.setAttribute('aria-checked', on ? 'true' : 'false');
      btn.classList.toggle('is-on', on);
      btn.tabIndex = on ? 0 : -1;
    });
    if (!all.some(b => b.tabIndex === 0) && all[0]) all[0].tabIndex = 0;

    const row = sheet.querySelector('.lk-customrow');
    if (row) row.hidden = pickIdx !== 'custom';
    if (refs.custom && document.activeElement !== refs.custom) refs.custom.value = String(customDays);
    if (refs.ends) refs.ends.textContent = `Ends ${stamp(Date.now() + chosenMs())} · ${chosenLabel()}`;
    const cta = sheet.querySelector('.lk-cta');
    if (cta) cta.textContent = `Start the lock · ${chosenLabel()}`;
    return;
  }

  if (view !== 'active') return;

  const s = store.lockStatus();
  if (!s.active) return;   // onStore will flip the view

  if (refs.clock) {
    refs.clock.innerHTML = clockHTML(s.remaining);
    refs.clock.setAttribute('aria-label', clockLabel(s.remaining));
  }
  if (refs.ends) refs.ends.textContent = `Lifts ${stamp(s.endAt)}`;

  if (refs.stats.wrong) refs.stats.wrong.textContent = s.wrongTotal;
  if (refs.stats.until) refs.stats.until.textContent = s.untilScramble;
  if (refs.stats.regen) refs.stats.regen.textContent = s.regenCount;

  if (refs.futile) {
    refs.futile.textContent = s.untilScramble <= 100
      ? `${s.untilScramble} guesses left, 100 numbers to try. The arithmetic never closes.`
      : `${s.untilScramble} guesses left against 100 numbers — and roughly ${Math.round(s.untilScramble * 30 / 60)} minutes of cooldown to spend them.`;
  }

  if (refs.alert) {
    const showing = refs.alert.classList.contains('is-on');
    if (alertText && !showing) {
      refs.alert.innerHTML =
        `<span class="lk-alert-i" aria-hidden="true">${I.scramble}</span>` +
        `<div><p class="lk-alert-e">Scrambled</p>` +
        `<p class="lk-alert-t">The number just changed.</p><p>${alertText}</p></div>`;
      refs.alert.classList.add('is-on');
    } else if (!alertText && showing) {
      refs.alert.textContent = '';
      refs.alert.classList.remove('is-on');
    }
  }

  const cooling = s.cooldownRemaining > 0;
  if (!cooling && msg && msg.whileCooling) {
    msg = null;
    if (refs.msg) { refs.msg.textContent = ''; refs.msg.className = 'lk-msg is-mute'; }
  }
  if (refs.guess) {
    refs.guess.disabled = cooling;
    const t = refs.guess.querySelector('.lk-guess-t');
    if (t) t.textContent = cooling ? `Wait ${Math.ceil(s.cooldownRemaining / 1000)}s` : 'Guess';
  }
  if (refs.cdBar) {
    refs.cdBar.style.width = cooling ? `${clamp((s.cooldownRemaining / cdTotal) * 100, 0, 100)}%` : '0%';
  }
  if (refs.close) {
    refs.close.disabled = cooling;
    refs.close.setAttribute('aria-label', cooling
      ? `Locked open for ${Math.ceil(s.cooldownRemaining / 1000)} more seconds`
      : 'Close');
  }
  sheet.classList.toggle('is-cooling', cooling);
}
