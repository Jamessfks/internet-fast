/* Ember — onboarding & first run.
 *
 * Two jobs, one component:
 *   A) FIRST RUN — a full-screen welcome. It is also the landing page for anyone
 *      arriving cold, so it carries the promise: this app counts the days you
 *      did NOT do the thing.
 *   B) ADD-A-HABIT — the same picker without the welcome, opened by
 *      window.dispatchEvent(new CustomEvent('ember:open-onboarding', {detail:{addOnly:true}})).
 *
 * Multi-select is the whole point. Duolingo lets you learn many languages; here
 * you quit many things, and each one gets its own counter.
 *
 * Back-dating rule: picking today means "right now", never local midnight.
 * Midnight would hand out up to 24 free hours, and an inflated streak is a lie
 * you have to live with for the rest of the run. Future dates are refused.
 */

import * as store from './store.js';

/* ---------- constants ---------- */

const ICON_CHOICES = ['🚫', '🎯', '⏳', '💸', '📺', '🛒', '🍬', '😤', '🛌', '🍫', '🥤', '💬'];
const DEFAULT_ICON = '🚫';
const NAME_MAX = 28;

/* ---------- small helpers ---------- */

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));
const norm = (s) => String(s).trim().toLowerCase().replace(/\s+/g, ' ');
const pad2 = (n) => String(n).padStart(2, '0');
const toISO = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** Local midnight for a YYYY-MM-DD string. Returns null if unparseable.
 *  Deliberately not `new Date(str)` — that parses as UTC and shifts the day. */
function tsFromISO(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || ''));
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], 0, 0, 0, 0);
  const t = d.getTime();
  if (!Number.isFinite(t) || d.getDate() !== +m[3]) return null;
  return t;
}

const todayISO = () => toISO(new Date());
const todayTs = () => tsFromISO(todayISO());

function daysAgoISO(n) {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - n);
  return toISO(d);
}

function prettyDate(isoStr) {
  const t = tsFromISO(isoStr);
  if (t === null) return '';
  const d = new Date(t);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, {
    month: 'short', day: 'numeric', year: sameYear ? undefined : 'numeric',
  });
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 86400)}d ${pad2(Math.floor((s % 86400) / 3600))}:${pad2(Math.floor((s % 3600) / 60))}:${pad2(s % 60)}`;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

const SVG_CHECK = '<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5 10.5l3.4 3.4L15 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const SVG_CLOSE = '<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
const SVG_LOCK = '<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><rect x="4.2" y="8.6" width="11.6" height="8.2" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M7 8.6V6.8a3 3 0 016 0v1.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

/* ============================================================ */

export function mountOnboarding(rootEl) {
  if (!rootEl) return;

  let S = null;              // session state; null when closed
  let ticker = null;
  let returnFocus = null;
  let prevOverflow = '';
  const inerted = [];

  const q = (sel) => rootEl.querySelector(sel);
  const qa = (sel) => Array.from(rootEl.querySelectorAll(sel));

  /* ---------------- session ---------------- */

  function openFlow(addOnly) {
    if (S) return;
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const existing = store.get().habits || [];
    const presetKeys = new Set(store.PRESETS.map((p) => norm(p.name)));

    S = {
      addOnly: !!addOnly,
      taken: new Set(existing.map((h) => norm(h.name))),
      picks: new Map(),      // key -> { key, name, icon, tint, custom }
      /* Habits already tracked that aren't presets still get a tile, marked
         Tracking — otherwise the grid would quietly hide half of your set. */
      customs: existing
        .filter((h) => !presetKeys.has(norm(h.name)))
        .map((h) => ({ name: h.name, icon: h.icon, tint: h.tint, custom: true })),
      when: 'now',           // 'now' | 'past'
      gdate: todayISO(),     // the date that applies to everything
      per: new Map(),        // key -> YYYY-MM-DD override
      perOpen: false,
      customOpen: false,
      icon: DEFAULT_ICON,
      t0: Date.now(),
    };

    rootEl.innerHTML = shellHTML();
    bind();
    sealPage();
    syncAll();
    startTicker();

    const dlg = q('.ob');
    if (dlg) dlg.focus({ preventScroll: true });
  }

  function closeFlow() {
    if (!S) return;
    stopTicker();
    rootEl.innerHTML = '';
    unsealPage();
    S = null;
    if (returnFocus && document.contains(returnFocus)) returnFocus.focus();
    returnFocus = null;
  }

  /* The rest of the page must not be reachable behind a modal. */
  function sealPage() {
    prevOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = 'hidden';
    Array.from(document.body.children).forEach((el) => {
      if (el === rootEl || el.contains(rootEl)) return;
      inerted.push({ el, inert: el.hasAttribute('inert'), hidden: el.getAttribute('aria-hidden') });
      el.setAttribute('inert', '');
      el.setAttribute('aria-hidden', 'true');
    });
  }

  function unsealPage() {
    document.documentElement.style.overflow = prevOverflow;
    inerted.forEach(({ el, inert, hidden }) => {
      if (!inert) el.removeAttribute('inert');
      if (hidden === null) el.removeAttribute('aria-hidden');
      else el.setAttribute('aria-hidden', hidden);
    });
    inerted.length = 0;
  }

  function startTicker() {
    const el = q('[data-tick]');
    if (!el) return;
    const paint = () => { el.textContent = fmtElapsed(Date.now() - S.t0); };
    paint();
    ticker = setInterval(paint, 1000);
  }
  function stopTicker() { if (ticker) clearInterval(ticker); ticker = null; }

  /* ---------------- markup ---------------- */

  function shellHTML() {
    return `
<div class="ob" role="dialog" aria-modal="true" aria-labelledby="ob-title" tabindex="-1" data-mode="${S.addOnly ? 'add' : 'first'}">
  <div class="ob-glow" aria-hidden="true"></div>
  <div class="ob-scroll">
    <div class="ob-shell">
      ${S.addOnly ? addHeadHTML() : heroHTML()}
      ${pickSectionHTML()}
      ${whenSectionHTML()}
      ${privacyHTML()}
    </div>
  </div>
  ${dockHTML()}
</div>`;
  }

  function heroHTML() {
    return `
<header class="ob-hero">
  <p class="label ob-eyebrow">A counter for what you don’t do</p>
  <h1 class="display ob-h1" id="ob-title">
    <span>Count the days</span>
    <span>you <em class="ob-em">didn’t</em>.</span>
  </h1>
  <p class="ob-lede">Most apps count what you got done. Ember counts what you didn’t do — one number for every habit you’re quitting, climbing for as long as you hold.</p>
  <p class="ob-tick glass">
    <span class="sr-only">A streak begun when this page loaded would already be running.</span>
    <span class="ob-tick-n mono tnum" data-tick aria-hidden="true">0d 00:00:00</span>
    <span class="ob-tick-l" aria-hidden="true">since this page loaded</span>
  </p>
  <ul class="ob-creds">
    <li>No account</li>
    <li>No server</li>
    <li>Works offline</li>
  </ul>
</header>`;
  }

  function addHeadHTML() {
    return `
<header class="ob-head">
  <button class="ob-x" type="button" data-act="close" aria-label="Close without adding anything">${SVG_CLOSE}</button>
  <p class="label ob-eyebrow">Add to your set</p>
  <h2 class="display ob-h2" id="ob-title">What else are you quitting?</h2>
  <p class="ob-lede ob-lede-sm">Every habit you pick gets its own counter. Anything you already track is marked and can’t be added twice.</p>
</header>`;
  }

  function pickSectionHTML() {
    return `
<section class="ob-sec" aria-labelledby="ob-pick-h">
  <p class="label ob-step">Step 1 — Choose</p>
  ${S.addOnly ? '' : '<h2 class="ob-h3" id="ob-pick-h">Pick everything you’re done with.</h2>'}
  <p class="ob-note"${S.addOnly ? ' id="ob-pick-h"' : ''}>As many as you want — quitting several things at once is the normal case${S.addOnly ? '' : '. You can add more later'}.</p>

  <div class="ob-grid" role="group" aria-label="Habits to quit" data-grid>${tilesHTML()}</div>

  <button class="ob-add" type="button" data-act="custom-toggle" aria-expanded="false" aria-controls="ob-custom">
    <span class="ob-add-ico" aria-hidden="true">+</span>
    <span>Something else</span>
  </button>

  <div class="ob-panel" id="ob-custom" data-custom hidden>
    <div class="ob-field">
      <label class="label" for="ob-custom-name">What are you quitting?</label>
      <div class="ob-inline">
        <input class="ob-input" id="ob-custom-name" type="text" maxlength="${NAME_MAX}"
               autocomplete="off" autocapitalize="sentences" spellcheck="false"
               placeholder="Energy drinks" data-custom-name>
        <button class="btn btn-ghost ob-inline-btn" type="button" data-act="custom-add">Add</button>
      </div>
    </div>
    <div class="ob-field">
      <span class="label" id="ob-icon-label">Pick an icon</span>
      <div class="ob-icons" role="radiogroup" aria-labelledby="ob-icon-label" data-icons>
        ${ICON_CHOICES.map((ic, i) => `
        <button type="button" role="radio" aria-checked="${ic === S.icon}" tabindex="${ic === S.icon ? '0' : '-1'}"
                data-icon="${esc(ic)}" aria-label="Icon ${i + 1} of ${ICON_CHOICES.length}">${esc(ic)}</button>`).join('')}
      </div>
    </div>
  </div>
</section>`;
  }

  function tilesHTML() {
    const items = store.PRESETS.concat(S.customs);
    const tiles = items.map((p) => {
      const key = norm(p.name);
      const isTaken = S.taken.has(key);
      const on = S.picks.has(key);
      const tint = p.tint ? ` style="--tint:${esc(p.tint)}"` : '';
      return `
<div class="ob-cell">
  <button class="ob-tile" type="button" data-key="${esc(key)}"
          aria-pressed="${on}"${isTaken ? ' aria-disabled="true"' : ''}>
    <span class="ob-ico" aria-hidden="true"${tint}>${esc(p.icon)}</span>
    <span class="ob-name">${esc(p.name)}</span>
    ${isTaken
      ? '<span class="ob-tag">Tracking</span>'
      : `<span class="ob-check" aria-hidden="true">${SVG_CHECK}</span>`}
  </button>
</div>`;
    }).join('');

    return tiles;
  }

  function whenSectionHTML() {
    const today = todayISO();
    return `
<section class="ob-sec" aria-labelledby="ob-when-h">
  <p class="label ob-step">Step 2 — Start the clock</p>
  <h2 class="ob-h3" id="ob-when-h">When did you stop?</h2>

  <div class="ob-seg" role="radiogroup" aria-labelledby="ob-when-h" data-when>
    <button type="button" role="radio" aria-checked="true"  tabindex="0"  data-when-opt="now">Right now</button>
    <button type="button" role="radio" aria-checked="false" tabindex="-1" data-when-opt="past">I already quit a while ago</button>
  </div>

  <div class="ob-when-body" data-when-body hidden>
    <div class="ob-panel ob-panel-when">
      <div class="ob-field">
        <label class="label" for="ob-date">The day you last did it</label>
        <input class="ob-input ob-date" id="ob-date" type="date" max="${today}" value="${today}" data-gdate>
        <div class="ob-quick">
          <button type="button" data-quick="1">Yesterday</button>
          <button type="button" data-quick="7">A week ago</button>
          <button type="button" data-quick="30">A month ago</button>
          <button type="button" data-quick="90">Three months ago</button>
        </div>
        <p class="ob-hint">Choosing today starts the count now — no free hours, so the number stays honest.</p>
      </div>

      <button class="ob-disclose" type="button" data-act="per-toggle" aria-expanded="false" aria-controls="ob-per">
        <span class="ob-caret" aria-hidden="true">›</span> Use a different date for each
      </button>
      <div class="ob-per" id="ob-per" data-per hidden></div>
    </div>
  </div>
</section>`;
  }

  function privacyHTML() {
    return `
<p class="ob-privacy">
  <span class="ob-privacy-ico" aria-hidden="true">${SVG_LOCK}</span>
  <span>Everything you enter stays in this browser, on this device. There is no account and no server, so nothing is sent anywhere and nobody else can read it. Clearing your browser data, or opening this in a private window, erases it for good.</span>
</p>`;
  }

  function dockHTML() {
    return `
<div class="ob-dock glass">
  <div class="ob-dock-in">
    <p class="ob-summary" data-summary>Nothing picked yet</p>
    <div class="ob-dock-actions">
      ${S.addOnly ? '<button class="btn btn-ghost" type="button" data-act="close">Cancel</button>' : ''}
      <button class="btn btn-primary ob-go" type="button" data-act="go" aria-disabled="true" data-go>${S.addOnly ? 'Add' : 'Start counting'}</button>
    </div>
  </div>
  <p class="ob-err" data-err role="status" aria-live="polite"></p>
</div>`;
  }

  function perRowsHTML() {
    if (!S.picks.size) return '<p class="ob-hint ob-hint-empty">Pick something above first.</p>';
    const today = todayISO();
    return Array.from(S.picks.values()).map((p, i) => {
      const tint = p.tint ? ` style="--tint:${esc(p.tint)}"` : '';
      const val = S.per.get(p.key) || S.gdate;
      const id = `ob-per-${i}`;        // positional, so no name can collide with another
      return `
<div class="ob-row">
  <span class="ob-row-ico" aria-hidden="true"${tint}>${esc(p.icon)}</span>
  <label class="ob-row-name" for="${id}">${esc(p.name)}</label>
  <input class="ob-input ob-date ob-row-date" type="date" max="${today}" value="${esc(val)}"
         id="${id}" data-per-date="${esc(p.key)}">
</div>`;
    }).join('') + '<p class="ob-hint">Rows you leave alone use the date above.</p>';
  }

  /* ---------------- sync ---------------- */

  function syncAll() {
    syncSummary();
    if (S.perOpen) syncPer();
  }

  function effectiveISO(key) {
    return S.per.get(key) || S.gdate;
  }

  /** Start timestamp for one pick. Today (or anything later) means "now". */
  function startAtFor(key) {
    if (S.when === 'now') return Date.now();
    const t = tsFromISO(effectiveISO(key));
    if (t === null) return Date.now();
    return t >= todayTs() ? Date.now() : t;
  }

  function syncSummary() {
    const n = S.picks.size;
    const sum = q('[data-summary]');
    const go = q('[data-go]');
    if (go) {
      go.setAttribute('aria-disabled', String(n === 0));
      go.textContent = S.addOnly
        ? (n > 1 ? `Add ${n} habits` : 'Add habit')
        : 'Start counting';
    }
    if (!sum) return;

    if (n === 0) { sum.textContent = 'Nothing picked yet'; return; }
    const head = plural(n, 'habit', 'habits') + ' picked';
    if (S.when === 'now') { sum.textContent = `${head} — the count starts the moment you tap`; return; }

    const dates = new Set(Array.from(S.picks.keys()).map(effectiveISO));
    sum.textContent = dates.size > 1
      ? `${head} — mixed start dates`
      : `${head} — counting from ${prettyDate(effectiveISO(S.picks.keys().next().value)) || 'the date above'}`;
  }

  function syncPer() {
    const box = q('[data-per]');
    if (box) box.innerHTML = perRowsHTML();
  }

  function say(msg) {
    const el = q('[data-err]');
    if (!el) return;
    el.textContent = msg || '';
    el.classList.toggle('is-on', !!msg);
  }

  /* ---------------- actions ---------------- */

  function toggleTile(btn) {
    const key = btn.getAttribute('data-key');
    if (!key) return;
    if (btn.getAttribute('aria-disabled') === 'true') {
      say('You already track that one. Its counter is still running.');
      return;
    }
    const all = store.PRESETS.concat(S.customs);
    const item = all.find((p) => norm(p.name) === key);
    if (!item) return;

    if (S.picks.has(key)) {
      S.picks.delete(key);
      S.per.delete(key);
      btn.setAttribute('aria-pressed', 'false');
    } else {
      S.picks.set(key, { key, name: item.name, icon: item.icon, tint: item.tint || null, custom: !!item.custom });
      btn.setAttribute('aria-pressed', 'true');
      say('');
    }
    syncAll();
  }

  function openCustom(open) {
    S.customOpen = open;
    const panel = q('[data-custom]');
    const btn = q('.ob-add');
    if (panel) panel.hidden = !open;
    if (btn) btn.setAttribute('aria-expanded', String(open));
    if (open) {
      const input = q('[data-custom-name]');
      if (input) input.focus();
    }
  }

  function addCustom() {
    const input = q('[data-custom-name]');
    if (!input) return;
    const raw = input.value.trim().replace(/\s+/g, ' ').slice(0, NAME_MAX);
    if (!raw) { input.setAttribute('aria-invalid', 'true'); say('Give it a name first.'); input.focus(); return; }

    const key = norm(raw);
    if (S.taken.has(key)) {
      const existing = (store.get().habits || []).find((h) => norm(h.name) === key);
      say(`You already track “${existing ? existing.name : raw}”. Its counter is still running.`);
      input.focus();
      return;
    }
    if (store.PRESETS.concat(S.customs).some((p) => norm(p.name) === key)) {
      say(`“${raw}” is already in the list — it’s selected for you.`);
      if (!S.picks.has(key)) {
        const item = store.PRESETS.concat(S.customs).find((p) => norm(p.name) === key);
        S.picks.set(key, { key, name: item.name, icon: item.icon, tint: item.tint || null, custom: !!item.custom });
        redrawGrid();
        syncAll();
      }
      input.value = '';
      input.focus();
      return;
    }

    const item = { name: raw, icon: S.icon || DEFAULT_ICON, tint: null, custom: true };
    S.customs.push(item);
    S.picks.set(key, { key, name: item.name, icon: item.icon, tint: null, custom: true });
    input.value = '';
    input.removeAttribute('aria-invalid');
    say('');
    redrawGrid();
    syncAll();

    const fresh = q(`.ob-tile[data-key="${cssEsc(key)}"]`);
    if (fresh) fresh.focus();
  }

  function cssEsc(v) {
    return (window.CSS && CSS.escape) ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&');
  }

  function redrawGrid() {
    const grid = q('[data-grid]');
    if (grid) grid.innerHTML = tilesHTML();
  }

  function setWhen(mode) {
    S.when = mode;
    qa('[data-when-opt]').forEach((b) => {
      const on = b.getAttribute('data-when-opt') === mode;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    const body = q('[data-when-body]');
    if (body) body.hidden = mode !== 'past';
    say('');
    syncAll();
  }

  function setGlobalDate(value, { fromQuick = false } = {}) {
    const input = q('[data-gdate]');
    const t = tsFromISO(value);
    if (t === null) {
      if (input) input.setAttribute('aria-invalid', 'true');
      say('That date is not readable. Pick one from the calendar.');
      return;
    }
    if (t > todayTs()) {
      if (input) input.setAttribute('aria-invalid', 'true');
      say('You cannot quit in the future. Pick today or earlier.');
      return;
    }
    if (input) input.removeAttribute('aria-invalid');
    S.gdate = value;
    if (fromQuick && input) input.value = value;
    say('');
    syncAll();
  }

  function setPerDate(key, value, input) {
    const t = tsFromISO(value);
    if (t === null || t > todayTs()) {
      input.setAttribute('aria-invalid', 'true');
      say(t === null
        ? 'That date is not readable. Pick one from the calendar.'
        : 'You cannot quit in the future. Pick today or earlier.');
      return;
    }
    input.removeAttribute('aria-invalid');
    S.per.set(key, value);
    say('');
    syncSummary();
  }

  function togglePer(open) {
    S.perOpen = open;
    const btn = q('[data-act="per-toggle"]');
    const box = q('[data-per]');
    if (btn) btn.setAttribute('aria-expanded', String(open));
    if (box) { box.hidden = !open; if (open) syncPer(); }
  }

  function submit() {
    if (!S.picks.size) {
      say(S.addOnly ? 'Pick at least one habit to add.' : 'Pick at least one thing you’re quitting.');
      const first = q('.ob-tile');
      if (first) first.focus();
      return;
    }
    if (S.when === 'past') {
      /* A rejected value stays in the field but never reaches the model, so the
         field and the model would disagree. Refuse until the field is fixed. */
      const stale = q('.ob-date[aria-invalid="true"]');
      if (stale) {
        say('One of the dates is in the future or unreadable. Fix it before you start.');
        stale.focus();
        return;
      }
      const bad = Array.from(S.picks.keys()).find((k) => {
        const t = tsFromISO(effectiveISO(k));
        return t === null || t > todayTs();
      });
      if (bad) {
        say('One of the dates is in the future or unreadable. Fix it before you start.');
        const input = q(`[data-per-date="${cssEsc(bad)}"]`) || q('[data-gdate]');
        if (input) input.focus();
        return;
      }
    }

    let made = 0;
    Array.from(S.picks.values()).forEach((p) => {
      if (S.taken.has(p.key)) return;
      const payload = { name: p.name, icon: p.icon, startAt: startAtFor(p.key) };
      if (p.tint) payload.tint = p.tint;      // customs fall back to the store's ember default
      store.addHabit(payload);
      made++;
    });

    if (!made) { say('Those are all tracked already.'); return; }
    closeFlow();
  }

  /* ---------------- events ---------------- */

  function bind() {
    const dlg = q('.ob');
    if (!dlg) return;

    dlg.addEventListener('click', (e) => {
      const tile = e.target.closest('.ob-tile[data-key]');
      if (tile) { toggleTile(tile); return; }

      const act = e.target.closest('[data-act]');
      if (act) {
        switch (act.getAttribute('data-act')) {
          case 'close':          if (S.addOnly) closeFlow(); return;
          case 'custom-toggle':  openCustom(!S.customOpen); return;
          case 'custom-add':     addCustom(); return;
          case 'per-toggle':     togglePer(!S.perOpen); return;
          case 'go':             submit(); return;
        }
      }

      const icon = e.target.closest('[data-icon]');
      if (icon) {
        S.icon = icon.getAttribute('data-icon');
        qa('[data-icon]').forEach((b) => {
          const on = b === icon;
          b.setAttribute('aria-checked', String(on));
          b.tabIndex = on ? 0 : -1;
        });
        return;
      }

      const when = e.target.closest('[data-when-opt]');
      if (when) { setWhen(when.getAttribute('data-when-opt')); return; }

      const quick = e.target.closest('[data-quick]');
      if (quick) { setGlobalDate(daysAgoISO(+quick.getAttribute('data-quick')), { fromQuick: true }); return; }
    });

    dlg.addEventListener('input', (e) => {
      if (e.target.matches('[data-custom-name]')) {
        e.target.removeAttribute('aria-invalid');
        say('');
      }
    });

    dlg.addEventListener('change', (e) => {
      if (e.target.matches('[data-gdate]')) { setGlobalDate(e.target.value); return; }
      const per = e.target.getAttribute && e.target.getAttribute('data-per-date');
      if (per) setPerDate(per, e.target.value, e.target);
    });

    dlg.addEventListener('keydown', (e) => {
      /* Enter in the custom name field adds it rather than doing nothing. */
      if (e.key === 'Enter' && e.target.matches('[data-custom-name]')) {
        e.preventDefault(); addCustom(); return;
      }

      /* Escape is only an exit from the add-only variant. First run is the
         product's front door and there is nothing behind it. */
      if (e.key === 'Escape') {
        if (S.addOnly) { e.preventDefault(); closeFlow(); }
        return;
      }

      if (e.key === 'Tab') { trapTab(e, dlg); return; }

      const group = e.target.closest('[role="radiogroup"]');
      if (group) roveRadio(e, group);
    });
  }

  function roveRadio(e, group) {
    const opts = Array.from(group.querySelectorAll('[role="radio"]'));
    const i = opts.indexOf(document.activeElement);
    if (i < 0) return;
    let j = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % opts.length;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + opts.length) % opts.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = opts.length - 1;
    if (j === null) return;
    e.preventDefault();
    opts[j].focus();
    opts[j].click();
  }

  function trapTab(e, dlg) {
    const focusables = Array.from(dlg.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]'
    )).filter((el) => el.tabIndex >= 0 && (el.offsetWidth || el.offsetHeight));
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === dlg)) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  }

  /* ---------------- entry points ---------------- */

  window.addEventListener('ember:open-onboarding', (e) => {
    openFlow(!!(e.detail && e.detail.addOnly));
  });

  if (!store.isOnboarded()) openFlow(false);
}
