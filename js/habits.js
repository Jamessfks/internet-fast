/* Ember — the habit manager.
 *
 * WHY THIS FILE EXISTS. The commitment lock's confirm screen promises that
 * three buttons get expensive while it runs: deleting a habit, back-dating a
 * start date, erasing everything. Only the third one was ever reachable —
 * store.deleteHabit and store.setStartAt had no call sites at all, because
 * neither surface existed. In a product whose whole claim is honesty, promising
 * three locks and shipping one is the worst possible bug. This is the other two.
 *
 * THREE RULES, in the same spirit as lock.js and relapse.js:
 *
 *   1. The store is the authority, never this file. Every refusal rendered here
 *      is the value store.js actually returned, not a guess made beforehand.
 *      isLocked() is read only to explain and to pre-empt, never to decide.
 *   2. Shortening your own streak is honest, so it is never blocked. The lock
 *      guards INFLATING a streak (moving a start date earlier) and ERASING one
 *      (deleting a habit). Moving a start date later costs you days; that is
 *      your business, locked or not, and setStartAt agrees.
 *   3. Refusals explain, they do not scold. A lock refusing you is a decision
 *      you already made doing its job. And the honest exit — logging a relapse —
 *      is offered on every screen in here, because it is never guarded.
 *
 * One honesty hazard this file has to cover for the data model: store.bestMs()
 * is derived partly from the run in progress, and nothing archives that run
 * except relapse(). So moving a start date FORWARD can silently lower your
 * best-ever, with no copy of the lost run anywhere. We refuse to let that happen
 * quietly — see recordLoss().
 *
 * Owns: #habits-root and styles/habits.css. Nothing else.
 */

import * as store from './store.js';

const DAY = 86400000, HOUR = 3600000, MIN = 60000;

const FOCUSABLE =
  'a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),' +
  'textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

/* ---------------------------------------------------------------- icons */
const I = {
  lock:  '<svg class="hb-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.4 7V5.2a3.6 3.6 0 0 1 7.2 0V7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><rect x="2.8" y="7" width="10.4" height="7" rx="2.2" fill="currentColor"/></svg>',
  flame: '<svg class="hb-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5c.8 2.4 3.2 3.1 3.2 5.9a3.2 3.2 0 1 1-6.4 0c0-1.3.7-2.1 1.2-2.7.2.6.5 1 .9 1.3C6.6 4.4 7.1 2.8 8 1.5z" fill="currentColor"/></svg>',
  heart: '<svg class="hb-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13.5S2 10.1 2 6.2A3.2 3.2 0 0 1 8 4.6a3.2 3.2 0 0 1 6 1.6c0 3.9-6 7.3-6 7.3z" fill="currentColor"/></svg>',
  check: '<svg class="hb-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.6l3.3 3.3L13 5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  back:  '<svg class="hb-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M9.8 3.4L5.2 8l4.6 4.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  x:     '<svg viewBox="0 0 16 16" aria-hidden="true" width="14" height="14"><path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  cal:   '<svg class="hb-i" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.2" y="3.6" width="11.6" height="10.2" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M2.2 6.8h11.6M5.4 2.2v2.6M10.6 2.2v2.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
  trash: '<svg class="hb-i" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.8 4.5h10.4M6.3 4.5V3.1h3.4v1.4M4.3 4.5l.6 8.4h6.2l.6-8.4M6.7 6.8v4M9.3 6.8v4" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  warn:  '<svg class="hb-i hb-i-lg" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5l6.1 11H1.9z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.5v3.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.7" r=".85" fill="currentColor"/></svg>',
};

/* ---------------------------------------------------------------- text */
const esc = (s = '') => String(s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const pad2 = (n) => String(n).padStart(2, '0');
const plural = (n, w) => `${w}${n === 1 ? '' : 's'}`;
const num = (n) => n.toLocaleString('en-US');

/** Largest whole unit, so a 3-hour run never reads "0 days". */
function big(ms) {
  ms = Math.max(0, Math.round(ms));
  const d = Math.floor(ms / DAY), h = Math.floor(ms % DAY / HOUR);
  const m = Math.floor(ms % HOUR / MIN), s = Math.floor(ms % MIN / 1000);
  if (d >= 1) return { n: d, u: plural(d, 'day') };
  if (h >= 1) return { n: h, u: plural(h, 'hour') };
  if (m >= 1) return { n: m, u: plural(m, 'minute') };
  return { n: s, u: plural(s, 'second') };
}
const dur = (ms) => { const b = big(ms); return `${num(b.n)} ${b.u}`; };
/** Adjectival form — "the 41-day record", never "the 41 days record". */
const durAdj = (ms) => { const b = big(ms); return `${num(b.n)}-${b.u.replace(/s$/, '')}`; };

const toISO = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** Local midnight for YYYY-MM-DD. Deliberately not new Date(str) — that parses
 *  as UTC and quietly shifts the day for most of the planet. */
function tsFromISO(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || ''));
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], 0, 0, 0, 0);
  const t = d.getTime();
  if (!Number.isFinite(t) || d.getDate() !== +m[3]) return null;
  return t;
}
const todayISO = () => toISO(new Date());
function daysAgoISO(n) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return toISO(d);
}
function pretty(ts) {
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric',
  });
}
const sameDay = (a, b) => {
  const x = new Date(a), y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth()
      && x.getDate() === y.getDate();
};

function clockText(ms) {
  const t = Math.max(0, ms);
  const d = Math.floor(t / DAY);
  const h = Math.floor((t % DAY) / HOUR), m = Math.floor((t % HOUR) / MIN), s = Math.floor((t % MIN) / 1000);
  return (d > 0 ? `${d}d ` : '') + `${pad2(h)}:${pad2(m)}:${pad2(s)}`;
}
function clockWords(ms) {
  const t = Math.max(0, ms);
  const d = Math.floor(t / DAY), h = Math.floor((t % DAY) / HOUR), m = Math.floor((t % HOUR) / MIN);
  const bits = [];
  if (d) bits.push(`${d} ${plural(d, 'day')}`);
  if (h) bits.push(`${h} ${plural(h, 'hour')}`);
  bits.push(`${m} ${plural(m, 'minute')}`);
  return bits.join(', ');
}

/** The habit's own colour as "r,g,b", so CSS can hold it at low alpha. */
function tintRgb(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return '255,157,77';
  let s = m[1];
  if (s.length === 3) s = s[0] + s[0] + s[1] + s[1] + s[2] + s[2];
  const n = parseInt(s, 16);
  return `${(n >> 16) & 255},${(n >> 8) & 255},${n & 255}`;
}

/* The best-ever that would survive if the run in progress vanished. store.bestMs
 * folds the live run in, so this is the only way to tell whether the record is
 * currently being *held* by a run that a forward move would erase. */
function recordedBest(h) {
  const inHistory = (h.history || []).reduce((m, r) => Math.max(m, r.ms || 0), 0);
  return Math.max(h.bestMs || 0, inHistory);
}

/* ---------------------------------------------------------------- state */
let root = null, scrim = null, sheet = null, mounted = false;
let isOpen = false, opener = null;
let view = 'list';           // 'list' | 'date' | 'delete'
let targetId = null;
let draftISO = '';
let ack = false;
let msg = null;              // { tone:'good'|'bad'|'warn'|'mute', text }
let writing = false;         // re-entrancy guard around our own store writes
let refs = {};
let selfTick = null, nudgeTimer = null, msgTimer = null;
let lastPreviewKey = '';
let scrollY = 0;

const target = () => (targetId ? store.getHabit(targetId) : null);

/* ================================================================== mount */
export function mountHabits(rootEl) {
  if (mounted) return;
  root = rootEl || document.body;
  mounted = true;

  scrim = document.createElement('div');
  scrim.className = 'hb-scrim';
  scrim.hidden = true;
  scrim.innerHTML =
    '<div class="hb-sheet" role="dialog" aria-modal="true" aria-labelledby="hb-title" ' +
    'aria-describedby="hb-sub" tabindex="-1"></div>';
  sheet = scrim.querySelector('.hb-sheet');
  root.appendChild(scrim);

  scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) close(); });
  scrim.addEventListener('keydown', onKeydown);
  sheet.addEventListener('click', onClick);
  sheet.addEventListener('input', onInput);
  sheet.addEventListener('change', onInput);
  sheet.addEventListener('animationend', (e) => {
    if (e.animationName === 'hb-nudge') sheet.classList.remove('is-nudged');
  });

  window.addEventListener('ember:open-habits', () => open());
  window.addEventListener('ember:tick', paint);
  store.subscribe(onStore);
}

/* ================================================================== open/close */
function open() {
  if (isOpen) { sheet.focus(); return; }
  const ae = document.activeElement;
  opener = (ae instanceof HTMLElement && ae !== document.body) ? ae : null;

  isOpen = true;
  view = 'list';
  targetId = null;
  ack = false;
  msg = null;
  scrim.hidden = false;
  lockScroll(true);
  render();
  sheet.focus();

  clearInterval(selfTick);
  selfTick = setInterval(paint, 1000);
}

function close() {
  if (!isOpen) return;
  isOpen = false;
  scrim.hidden = true;
  sheet.innerHTML = '';
  lockScroll(false);
  clearInterval(selfTick); selfTick = null;
  clearTimeout(msgTimer); msgTimer = null;
  refs = {}; msg = null; targetId = null; ack = false; view = 'list';
  if (opener && document.contains(opener)) opener.focus();
  opener = null;
}

/* Overflow on <body> alone, rather than relapse.js's position:fixed trick — the
 * two sheets can never be open together, and this one never has to survive a
 * soft keyboard, so the cheap version is the right one. */
function lockScroll(on) {
  if (on) {
    scrollY = window.scrollY;
    document.body.classList.add('hb-open');
  } else if (document.body.classList.contains('hb-open')) {
    document.body.classList.remove('hb-open');
    window.scrollTo(0, scrollY);
  }
}

function nudge() {
  sheet.classList.remove('is-nudged');
  void sheet.offsetWidth;
  sheet.classList.add('is-nudged');
  clearTimeout(nudgeTimer);
  nudgeTimer = setTimeout(() => sheet.classList.remove('is-nudged'), 800);
}

/* ================================================================== events */
function onKeydown(e) {
  if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
  if (e.key !== 'Tab') return;

  const items = [...sheet.querySelectorAll(FOCUSABLE)]
    .filter(n => n.offsetParent !== null && n.tabIndex >= 0);
  if (!items.length) { e.preventDefault(); sheet.focus(); return; }
  const first = items[0], last = items[items.length - 1];
  const at = document.activeElement;
  if (e.shiftKey && (at === first || at === sheet)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (at === last || at === sheet)) { e.preventDefault(); first.focus(); }
}

function onClick(e) {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const a = btn.dataset.act;
  const id = btn.dataset.id || targetId;

  if (a === 'close')    return close();
  if (a === 'list')     return goList();
  if (a === 'date')     return goDetail('date', id);
  if (a === 'delete')   return goDetail('delete', id);
  if (a === 'save')     return doSave();
  if (a === 'confirm')  return doDelete();
  if (a === 'quick')    return setDraft(daysAgoISO(Number(btn.dataset.quick) || 0));
  if (a === 'openlock') { close(); window.dispatchEvent(new CustomEvent('ember:open-lock')); return; }
  if (a === 'relapse')  { const h = store.getHabit(id); close();
                          window.dispatchEvent(new CustomEvent('ember:open-relapse',
                            { detail: { habitId: h ? h.id : undefined } })); return; }
  if (a === 'onboard')  { close(); window.dispatchEvent(new CustomEvent('ember:open-onboarding')); return; }
}

function onInput(e) {
  if (refs.date && e.target === refs.date) setDraft(e.target.value, true);
  if (refs.ackbox && e.target === refs.ackbox) {
    ack = !!e.target.checked;
    if (refs.go) refs.go.disabled = !ack;
  }
}

/* Any store write repaints, but only a change that this sheet actually shows
 * rebuilds it. app.js writes to the store every second while a milestone
 * backlog drains, and a rebuild on each of those would eat the date field
 * mid-edit and throw focus to <body>. */
function signature() {
  const s = store.get();
  return (s.habits || []).map(h =>
    `${h.id}~${h.name}~${h.icon}~${h.tint}~${h.startAt}~${h.bestMs}~${(h.history || []).length}`
  ).join('|') + `#${s.activeId}#${store.isLocked() ? 1 : 0}#${view}`;
}
let sig = '';

function onStore() {
  if (!isOpen || writing) return;
  if ((view === 'date' || view === 'delete') && !target()) { goList(); return; }
  const next = signature();
  if (next === sig) { paint(); return; }
  render();
}

/* ================================================================== navigation */
function goList(keepMsg) {
  view = 'list';
  targetId = null;
  ack = false;
  if (!keepMsg) msg = null;
  render();
  sheet.focus();
}

function goDetail(next, id) {
  const h = store.getHabit(id);
  if (!h) return;
  view = next;
  targetId = h.id;
  ack = false;
  msg = null;
  draftISO = toISO(new Date(h.startAt));
  lastPreviewKey = '';
  render();
  sheet.focus();
}

function setDraft(value, fromInput) {
  draftISO = value;
  if (refs.date && !fromInput) refs.date.value = value;
  if (msg && msg.tone !== 'good') { msg = null; applyMsg(); }
  paint();
}

/* ================================================================== actions */
function doSave() {
  const h = target();
  if (!h) return goList();

  const t = tsFromISO(draftISO);
  if (t === null) {
    setMsg('warn', 'That date is not readable. Pick one from the calendar.');
    if (refs.date) refs.date.focus();
    return;
  }
  if (sameDay(t, h.startAt)) {
    setMsg('mute', 'That is the day it already starts from, so nothing changed.');
    return;
  }

  const earlier = t < h.startAt;
  writing = true;
  const r = store.setStartAt(h.id, t);
  writing = false;

  if (r && r.ok) {
    msg = {
      tone: 'good',
      text: `${h.name} now counts from ${pretty(t)} — ${dur(store.streakMs(h))} clean. `
          + (earlier
              ? 'Those days were already yours; the number just says so now.'
              : 'Nothing else about this habit changed.'),
    };
    goList(true);
    return;
  }

  const reason = r && r.reason;
  if (reason === 'locked') {
    const s = store.lockStatus();
    setMsg('bad',
      'Moving a start date earlier is one of the three things your commitment lock guards, '
      + 'so it refused this. Your start date is exactly as it was. The lock lifts on its own in '
      + `${clockWords(s.remaining)} — or the moment you guess the hidden number.`);
    nudge();
    return;
  }
  if (reason === 'future') {
    setMsg('bad',
      'That day has not happened yet, so there is nothing to count from. A start date can be '
      + 'today or earlier — never later. That one holds whether a lock is running or not.');
    nudge();
    return;
  }
  setMsg('bad', 'That habit is no longer here, so there was nothing to change.');
}

function doDelete() {
  const h = target();
  if (!h) return goList();
  if (!ack) { setMsg('warn', 'Tick the box first — this one should take two deliberate actions.'); return; }

  const name = h.name;
  const list = store.get().habits;
  const idx = list.findIndex(x => x.id === h.id);
  const wasActive = store.get().activeId === h.id;

  writing = true;
  const r = store.deleteHabit(h.id);
  /* deleteHabit re-points a deleted active habit at habits[0]. Landing on the
   * neighbour that took its place is less disorienting than being thrown back
   * to the top of the rail, so nudge it one step further. */
  if (r && r.ok && wasActive) {
    const left = store.get().habits;
    const nb = left[Math.min(Math.max(0, idx), left.length - 1)];
    if (nb && store.get().activeId !== nb.id) store.setActive(nb.id);
  }
  writing = false;

  if (r && r.ok) {
    const n = store.get().habits.length;
    msg = {
      tone: 'good',
      text: n
        ? `${name} is gone, along with its history. ${n} ${plural(n, 'habit')} still tracked.`
        : `${name} is gone, along with its history. Nothing is being tracked now.`,
    };
    goList(true);
    return;
  }

  if (r && r.reason === 'locked') {
    const s = store.lockStatus();
    setMsg('bad',
      `${name} is still here — the commitment lock refused the delete, which is what you asked it to do. `
      + `It lifts on its own in ${clockWords(s.remaining)}, or early if you guess the hidden number.`);
    nudge();
    return;
  }
  setMsg('bad', 'That habit is no longer here, so there was nothing to delete.');
}

/* ================================================================== messages */
function setMsg(tone, text) { msg = { tone, text }; applyMsg(); }
function applyMsg() {
  if (!refs.msg) return;
  refs.msg.className = 'hb-msg' + (msg ? ` is-${msg.tone}` : '');
  refs.msg.textContent = msg ? msg.text : '';
}

/* ================================================================== render */
function render() {
  const hadFocus = sheet.contains(document.activeElement);
  const html = view === 'date' ? viewDate() : view === 'delete' ? viewDelete() : viewList();
  sheet.innerHTML = html;
  sig = signature();
  fillUserText();

  refs = {
    body:   sheet.querySelector('.hb-body'),
    msg:    sheet.querySelector('.hb-msg'),
    date:   sheet.querySelector('.hb-date'),
    ackbox: sheet.querySelector('.hb-ackbox'),
    go:     sheet.querySelector('.hb-go'),
    prev:   sheet.querySelector('.hb-preview'),
    clock:  sheet.querySelector('[data-hb="clock"]'),
  };
  if (refs.date) refs.date.value = draftISO;
  if (refs.ackbox) refs.ackbox.checked = ack;
  lastPreviewKey = '';
  paint();

  /* Rebuilding under a focused control drops focus to <body>, which is outside
   * the scrim — and the Tab trap is a scrim listener, so the trap would be gone
   * with it. Put focus back on the dialog itself. */
  if (hadFocus && !sheet.contains(document.activeElement)) sheet.focus();

  /* A live region that was inserted in this same frame is usually swallowed.
   * Let the region exist first, then speak into it. */
  clearTimeout(msgTimer);
  if (msg) msgTimer = setTimeout(applyMsg, 140); else applyMsg();
}

/* Names and icons are user input and never touch innerHTML — the markup ships
 * empty placeholders and they are filled as text nodes here. */
function fillUserText() {
  sheet.querySelectorAll('[data-hname]').forEach((n) => {
    const h = store.getHabit(n.dataset.hname);
    n.textContent = h ? h.name : '';
  });
  sheet.querySelectorAll('[data-hicon]').forEach((n) => {
    const h = store.getHabit(n.dataset.hicon);
    n.textContent = h ? (h.icon || '•') : '•';
  });
  sheet.querySelectorAll('[data-alabel]').forEach((n) => {
    const h = store.getHabit(n.dataset.id);
    if (h) n.setAttribute('aria-label', n.dataset.alabel.replace('%s', h.name));
  });
}

function head(kind, backLabel) {
  /* the label collapses to the chevron alone at 320px, so the name lives on the
     button itself rather than in the text node */
  const left = backLabel
    ? `<button class="hb-back" type="button" data-act="list" aria-label="Back to ${esc(backLabel).toLowerCase()}"
               >${I.back}<span aria-hidden="true">${esc(backLabel)}</span></button>`
    : `<p class="label hb-eyebrow">${
        kind === 'locked'
          ? '<span class="hb-dot" aria-hidden="true"></span>Your habits · locked'
          : `<span class="hb-eyebrow-i" aria-hidden="true">${I.flame}</span>Your habits`}</p>`;
  return `<header class="hb-head">${left}
    <button class="hb-close" type="button" data-act="close" aria-label="Close">${I.x}</button>
  </header>`;
}

/* ---------------------------------------------------------------- lock panel */
/* Shown at the top of the list whenever a lock is running: what is guarded right
 * now, what is not, and the fact that honesty is in the second list. */
function lockPanel() {
  return `
  <div class="hb-lock" role="note">
    <div class="hb-lock-top">
      <span class="hb-lock-i" aria-hidden="true">${I.lock}</span>
      <div class="hb-lock-h">
        <p class="hb-lock-t">A commitment lock is running.</p>
        <p class="hb-lock-c mono tnum" data-hb="clock"></p>
      </div>
    </div>
    <ul class="hb-guards">
      <li class="is-off"><span aria-hidden="true">${I.lock}</span><span><b>Deleting a habit</b> — it takes the record with it.</span></li>
      <li class="is-off"><span aria-hidden="true">${I.lock}</span><span><b>Moving a start date earlier</b> — days you did not live through.</span></li>
      <li class="is-on"><span aria-hidden="true">${I.check}</span><span><b>Moving a start date later</b> — shortening your own streak costs you, so it stays open.</span></li>
      <li class="is-on"><span aria-hidden="true">${I.heart}</span><span><b>Logging a relapse</b> — telling the truth is never locked, and never will be.</span></li>
    </ul>
    <p class="hb-lock-n">It lifts on its own when the countdown ends, or early if you guess the hidden number.
      <button class="hb-link" type="button" data-act="openlock">Open the lock</button>
    </p>
  </div>`;
}

/* ---------------------------------------------------------------- list */
function viewList() {
  const habits = store.get().habits || [];
  const locked = store.isLocked();

  if (!habits.length) {
    return `${head('idle')}
      <div class="hb-body hb-empty">
        <h2 class="display hb-title" id="hb-title">Nothing tracked.</h2>
        <p class="hb-sub" id="hb-sub">Ember is empty. That is a perfectly fine place to be — and there is
          nothing here to manage until you start counting something.</p>
        <p class="hb-msg" role="status" aria-live="polite" aria-atomic="true"></p>
      </div>
      <footer class="hb-foot">
        <button class="btn btn-primary" type="button" data-act="onboard">Start tracking something</button>
        <button class="btn btn-ghost" type="button" data-act="close">Close</button>
      </footer>`;
  }

  const rows = habits.map((h) => {
    const id = esc(h.id);
    const cur = Math.max(0, Date.now() - h.startAt);
    const best = store.bestMs(h);
    const tries = store.attempts(h);
    const isRecord = best <= cur + 2000;
    const active = store.get().activeId === h.id;
    return `
    <li class="hb-row${active ? ' is-active' : ''}" style="--tint:${esc(tintRgb(h.tint))}">
      <span class="hb-ico" aria-hidden="true" data-hicon="${id}"></span>
      <div class="hb-meat">
        <p class="hb-nameline">
          <span class="hb-name" data-hname="${id}"></span>${
            active ? '<span class="hb-badge">Showing</span>' : ''}
        </p>
        <p class="hb-stats">
          <span class="hb-stat"><b class="tnum" data-hb="cur" data-id="${id}">${esc(dur(cur))}</b> clean</span>
          <span class="hb-stat">best <b class="tnum" data-hb="best" data-id="${id}">${esc(dur(best))}</b>${
            isRecord ? '<i class="hb-now">now</i>' : ''}</span>
          ${tries > 1 ? `<span class="hb-stat hb-quiet">${tries} attempts</span>` : ''}
        </p>
      </div>
      <div class="hb-acts">
        <button class="hb-act" type="button" data-act="date" data-id="${id}"
                data-alabel="Change the start date for %s">${I.cal}<span>Start date</span></button>
        <button class="hb-act hb-act-del${locked ? ' is-guarded' : ''}" type="button" data-act="delete" data-id="${id}"
                data-alabel="Delete %s">${I.trash}<span>Delete</span></button>
      </div>
    </li>`;
  }).join('');

  const n = habits.length;
  return `${head(locked ? 'locked' : 'idle')}
    <div class="hb-body">
      <h2 class="display hb-title" id="hb-title">Your habits.</h2>
      <p class="hb-sub" id="hb-sub">${n} tracked. Change when a streak started, or delete one for good —
        the two actions your commitment lock exists to guard.</p>
      ${locked ? lockPanel() : ''}
      <ul class="hb-list">${rows}</ul>
      <p class="hb-msg" role="status" aria-live="polite" aria-atomic="true"></p>
      <p class="hb-fine">All of this lives in this browser and nowhere else. There is no server copy,
        so deleting a habit here deletes the only one there is.</p>
    </div>
    <footer class="hb-foot">
      <button class="btn btn-ghost" type="button" data-act="close">Done</button>
    </footer>`;
}

/* ---------------------------------------------------------------- who */
function whoLine(h) {
  return `<p class="hb-who" style="--tint:${esc(tintRgb(h.tint))}">
    <span class="hb-ico" aria-hidden="true" data-hicon="${esc(h.id)}"></span>
    <span class="hb-who-n" data-hname="${esc(h.id)}"></span>
  </p>`;
}

/* ---------------------------------------------------------------- date */
function viewDate() {
  const h = target();
  if (!h) return viewList();
  const cur = Math.max(0, Date.now() - h.startAt);

  const quicks = [[0, 'Today'], [1, 'Yesterday'], [7, 'A week ago'], [30, 'A month ago']]
    .map(([d, l]) => `<button type="button" data-act="quick" data-quick="${d}">${esc(l)}</button>`).join('');

  return `${head('idle', 'All habits')}
    <div class="hb-body">
      ${whoLine(h)}
      <h2 class="display hb-title hb-title-sm" id="hb-title">When did this<br>streak start?</h2>
      <p class="hb-sub" id="hb-sub">Counting from <b class="hb-warm">${esc(pretty(h.startAt))}</b> —
        ${esc(dur(cur))} ago.</p>

      <div class="hb-field">
        <label class="label" for="hb-date">New start date</label>
        <input class="hb-input hb-date" id="hb-date" type="date" max="${esc(todayISO())}"
               value="${esc(draftISO)}" aria-describedby="hb-prev">
        <div class="hb-quick">${quicks}</div>
      </div>

      <div class="hb-preview" id="hb-prev"></div>

      <p class="hb-msg" role="status" aria-live="polite" aria-atomic="true"></p>

      <p class="hb-fine">Ember counts in whole days, so picking the day the streak already starts from
        changes nothing at all.</p>
    </div>
    <footer class="hb-foot">
      <button class="btn btn-primary hb-go" type="button" data-act="save">Save the new start date</button>
      <button class="btn btn-ghost" type="button" data-act="list">Cancel</button>
    </footer>`;
}

/** The whole consequence of the pending edit, recomputed as they pick. */
function paintPreview() {
  const h = target();
  if (!h || !refs.prev) return;

  const t = tsFromISO(draftISO);
  const locked = store.isLocked();
  const key = `${draftISO}|${locked}|${h.startAt}`;
  if (key === lastPreviewKey) return;
  lastPreviewKey = key;

  const setGo = (label, off) => {
    if (!refs.go) return;
    refs.go.textContent = label;
    refs.go.disabled = !!off;
  };

  if (t === null) {
    refs.prev.className = 'hb-preview is-warn';
    refs.prev.innerHTML = `<span class="hb-prev-i" aria-hidden="true">${I.warn}</span>
      <div><p>Pick a date from the calendar — that one cannot be read.</p></div>`;
    setGo('Save the new start date', true);
    return;
  }

  if (sameDay(t, h.startAt)) {
    refs.prev.className = 'hb-preview is-mute';
    refs.prev.innerHTML = `<span class="hb-prev-i" aria-hidden="true">${I.check}</span>
      <div><p>That is the day this streak already starts from. Nothing to save.</p></div>`;
    setGo('Nothing to change', true);
    return;
  }

  if (t > Date.now()) {
    refs.prev.className = 'hb-preview is-bad';
    refs.prev.innerHTML = `<span class="hb-prev-i" aria-hidden="true">${I.warn}</span>
      <div><p class="hb-prev-t">That day has not happened yet.</p>
      <p>A start date can be today or earlier. This one will be refused — lock or no lock.</p></div>`;
    setGo('Save the new start date', false);
    return;
  }

  const curMs = Math.max(0, Date.now() - h.startAt);
  const newMs = Math.max(0, Date.now() - t);
  const earlier = t < h.startAt;
  const deltaDays = Math.abs(Math.round((h.startAt - t) / DAY));

  if (earlier) {
    const blocked = locked;
    refs.prev.className = 'hb-preview ' + (blocked ? 'is-bad' : 'is-warn');
    refs.prev.innerHTML = `
      <span class="hb-prev-i" aria-hidden="true">${blocked ? I.lock : I.warn}</span>
      <div>
        <p class="hb-prev-t">Moving the start ${deltaDays} ${plural(deltaDays, 'day')} earlier.</p>
        <p class="hb-swap"><b class="tnum">${esc(dur(curMs))}</b>
          <span class="hb-arrow" aria-hidden="true">→</span>
          <b class="tnum hb-swap-to">${esc(dur(newMs))}</b></p>
        <p>${blocked
          ? 'Your commitment lock guards this exactly. Saving will be refused and your start date will '
            + 'stay where it is — that is the whole point of the lock you set.'
          : 'This adds days to your streak that have already gone by. Worth being sure they were clean ones.'}</p>
      </div>`;
    setGo('Save the new start date', false);
    return;
  }

  /* Forward: allowed while locked, and honest — but it can cost a record. */
  const loss = recordLoss(h, newMs);
  refs.prev.className = 'hb-preview ' + (loss ? 'is-warn' : 'is-ok');
  refs.prev.innerHTML = `
    <span class="hb-prev-i" aria-hidden="true">${loss ? I.warn : I.check}</span>
    <div>
      <p class="hb-prev-t">Moving the start ${deltaDays} ${plural(deltaDays, 'day')} later.</p>
      <p class="hb-swap"><b class="tnum">${esc(dur(curMs))}</b>
        <span class="hb-arrow" aria-hidden="true">→</span>
        <b class="tnum hb-swap-to">${esc(dur(newMs))}</b></p>
      <p>You are taking days off your own count, so this is never locked — not even now.</p>
      ${loss ? `
      <div class="hb-costs">
        <p class="hb-costs-t">This also lowers your best ever.</p>
        <p>Your record of <b>${esc(dur(loss.was))}</b> <em>is</em> this run — nothing in your history is
          longer, and Ember keeps no other copy of it. Shortening the run shortens the record with it,
          down to <b>${esc(dur(loss.now))}</b>.</p>
        <p>If the streak genuinely ended, logging a relapse is the honest version of this: it starts a new
          count from zero and keeps ${esc(dur(loss.was))} as your record forever.</p>
        <button class="hb-link" type="button" data-act="relapse" data-id="${esc(h.id)}">Log a relapse instead</button>
      </div>` : ''}
    </div>`;
  setGo('Save the new start date', false);
}

/** Would this new length pull the personal best down with it? */
function recordLoss(h, newMs) {
  const was = store.bestMs(h);
  const now = Math.max(recordedBest(h), newMs);
  return now < was - 1000 ? { was, now } : null;
}

/* ---------------------------------------------------------------- delete */
function viewDelete() {
  const h = target();
  if (!h) return viewList();

  const cur = Math.max(0, Date.now() - h.startAt);
  const best = store.bestMs(h);
  const tries = store.attempts(h);
  const past = (h.history || []).length;
  const life = store.lifetimeMs(h);
  const notes = (h.history || []).filter(r => r.note && r.note.trim()).length;
  const locked = store.isLocked();

  const loss = `
    <ul class="hb-loss">
      <li><b class="tnum">${esc(dur(cur))}</b><span>the streak running right now</span></li>
      <li><b class="tnum">${esc(dur(best))}</b><span>your longest run — the record for this habit</span></li>
      <li><b class="tnum">${tries} ${plural(tries, 'attempt')}</b><span>${
        past
          ? `${past} finished ${plural(past, 'run')}${
              notes ? `, and the ${notes === 1 ? 'note' : `${notes} notes`} you wrote with ${past === 1 ? 'it' : 'them'}` : ''}`
          : 'this one, and any you log after it'}</span></li>
      <li><b class="tnum">${esc(dur(life))}</b><span>total time clean across every attempt</span></li>
    </ul>`;

  const guarded = `
    <div class="hb-lock hb-lock-flat" role="note">
      <div class="hb-lock-top">
        <span class="hb-lock-i" aria-hidden="true">${I.lock}</span>
        <div class="hb-lock-h">
          <p class="hb-lock-t">Your commitment lock is holding this one.</p>
          <p class="hb-lock-c mono tnum" data-hb="clock"></p>
        </div>
      </div>
      <p class="hb-lock-n">Deleting a habit is one of the three things you locked, so there is no delete
        button on this screen while it runs. That is not a judgement of you — it is the decision you already
        made, doing exactly the job you gave it. It lifts on its own when the countdown ends, or early if
        you guess the hidden number.</p>
    </div>`;

  const foot = locked
    ? `<footer class="hb-foot">
         <button class="btn btn-primary" type="button" data-act="openlock">Open the commitment lock</button>
         <button class="btn btn-ghost" type="button" data-act="list">Back</button>
       </footer>`
    : `<footer class="hb-foot hb-foot-col">
         <label class="hb-ack" for="hb-ack">
           <input class="hb-ackbox" id="hb-ack" type="checkbox">
           <span class="hb-ackmark" aria-hidden="true">${I.check}</span>
           <span class="hb-acktext">I understand this erases the ${esc(durAdj(best))} record and all
             ${tries} ${plural(tries, 'attempt')}, and that nothing here can be undone.</span>
         </label>
         <div class="hb-foot-row">
           <button class="btn hb-danger hb-go" type="button" data-act="confirm" disabled>Delete for good</button>
           <button class="btn btn-ghost" type="button" data-act="list">Keep it</button>
         </div>
       </footer>`;

  return `${head('idle', 'All habits')}
    <div class="hb-body">
      ${whoLine(h)}
      <h2 class="display hb-title hb-title-sm" id="hb-title">Delete this habit?</h2>
      <p class="hb-sub" id="hb-sub">Not just the number on the front page. Everything Ember knows about it,
        permanently, with no undo and no backup anywhere:</p>

      ${loss}
      ${locked ? guarded : ''}

      <div class="hb-alt">
        <span class="hb-alt-i" aria-hidden="true">${I.heart}</span>
        <div>
          <p class="hb-alt-t">Wanting the count at zero is not the same as wanting the record gone.</p>
          <p>Logging a relapse sets the streak back to zero and keeps all four numbers above — it is never
            locked, and it never costs you anything you have already earned.</p>
          <button class="hb-link" type="button" data-act="relapse" data-id="${esc(h.id)}">Log a relapse instead</button>
        </div>
      </div>

      <p class="hb-msg" role="status" aria-live="polite" aria-atomic="true"></p>
    </div>
    ${foot}`;
}

/* ================================================================== paint */
/* Patches everything that moves. render() rebuilds; paint() must never touch a
 * field being typed into, so it only writes numbers, the countdown and the
 * preview — and the preview only when the pending edit actually changed. */
function paint() {
  if (!isOpen) return;

  if (refs.clock) {
    const s = store.lockStatus();
    if (s.active) {
      refs.clock.textContent = `Lifts in ${clockText(s.remaining)}`;
      refs.clock.setAttribute('aria-label', `Lifts in ${clockWords(s.remaining)}`);
    } else {
      refs.clock.textContent = 'Lifting now.';
    }
  }

  if (view === 'list') {
    sheet.querySelectorAll('[data-hb="cur"]').forEach((n) => {
      const h = store.getHabit(n.dataset.id);
      if (h) n.textContent = dur(Math.max(0, Date.now() - h.startAt));
    });
    sheet.querySelectorAll('[data-hb="best"]').forEach((n) => {
      const h = store.getHabit(n.dataset.id);
      if (h) n.textContent = dur(store.bestMs(h));
    });
    return;
  }

  if (view === 'date') paintPreview();
}
