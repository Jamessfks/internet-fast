/* Ember — milestones, calendar and history.
 *
 * Three beats, in this order, because the order is the argument:
 *
 *   1. THE LADDER — where you're going. Duolingo's insight is that a streak
 *      motivates differently depending on its length: early on it's novelty
 *      (each day is a big % gain), later it's loss aversion. So near milestones
 *      get a countdown and a progress bar, and far ones stay visible but recede
 *      — the road narrows into the distance instead of ending.
 *
 *   2. THE CALENDAR — what actually happened. Warm where clean, and warmer the
 *      deeper into a run the day sat, so a mature streak looks like a bed of
 *      coals. Relapse days aren't red, they're struck through — a mark in the
 *      record, not an error state.
 *
 *   3. THE RECORD — what you've already proved. Duolingo again: "losing your
 *      streak doesn't mean you lose the knowledge you've gained along the way."
 *      Best-ever and lifetime-clean are the Ember version of that, and they are
 *      the only numbers on this page that a relapse cannot touch.
 */

import * as store from './store.js';

const DAY = 86400000;
const WEEKS = 26;

/* ---------- the ladder ---------- */
/* Named tiers, escalating from a fire you have to shelter with both hands to
 * one that no longer needs you. */
const TIERS = {
  1:    ['Spark',     'Day one. The only one you have to start from nothing.'],
  3:    ['Kindling',  'Past the first wave. It has something to burn now.'],
  7:    ['Alight',    'A full week. This is where it stops being an experiment.'],
  14:   ['Steady',    'Two weeks. It needs less from you than it did.'],
  21:   ['Hearth',    'Three weeks. It has a place in the day now.'],
  30:   ['Forge',     'A month. Long enough to have changed something.'],
  60:   ['Furnace',   'Two months. The heat is yours, not borrowed.'],
  90:   ['Crucible',  'Ninety days. The stretch most people never see.'],
  100:  ['Beacon',    'Triple digits. Other people can see this one.'],
  180:  ['Bonfire',   'Half a year without breaking. Half a year.'],
  270:  ['Wildfire',  'Nine months. It has spread into everything else.'],
  365:  ['Solstice',  'One full turn of the year. Every season, clean.'],
  500:  ['Lodestar',  'Five hundred days. You navigate by this now.'],
  730:  ['Supernova', 'Two years. Rare air, and you are breathing it.'],
  1000: ['Everburn',  "A thousand days. It doesn't go out any more."],
};
const tierOf = (d) => TIERS[d] || [`${d} days`, ''];

/* The cut escalates in four bands: a soft coal you could hold, then a six-sided
   stone, then an eight-sided one, then a twelve-facet brilliant. Combined with
   the size ramp in CSS this is what makes a 1,000-day stone unmistakably worth
   more than a 1-day one without anyone reading a number. */
const cutOf = (i) => (i <= 2 ? 0 : i <= 6 ? 1 : i <= 10 ? 2 : 3);

/* ---------- text helpers ---------- */
const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const int = (n) => Math.round(n).toLocaleString();
const plural = (n, w) => `${int(n)} ${w}${Math.round(n) === 1 ? '' : 's'}`;

function parts(ms) {
  const d = Math.floor(ms / DAY);
  return {
    d,
    h: Math.floor((ms % DAY) / 3600000),
    m: Math.floor((ms % 3600000) / 60000),
  };
}

/** Human duration — hours only matter while the number of days is small. */
function dur(ms) {
  const { d, h, m } = parts(ms);
  if (d >= 1) return d < 7 && h ? `${plural(d, 'day')} ${h} hr` : plural(d, 'day');
  if (h >= 1) return m ? `${plural(h, 'hr')} ${m} min` : plural(h, 'hr');
  return plural(Math.max(m, 1), 'min');
}

/** Big display stat — one number, one unit, Opal-style. */
function bigStat(ms) {
  const { d, h, m } = parts(ms);
  if (d >= 1) return { n: int(d), u: d === 1 ? 'day' : 'days' };
  if (h >= 1) return { n: int(h), u: h === 1 ? 'hour' : 'hours' };
  return { n: int(m), u: m === 1 ? 'minute' : 'minutes' };
}

const fDay   = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });
const fFull  = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const fMonth = new Intl.DateTimeFormat(undefined, { month: 'short' });

function shortDate(ts) {
  const d = new Date(ts);
  const s = fDay.format(d);
  return d.getFullYear() === new Date().getFullYear() ? s : `${s} ${d.getFullYear()}`;
}

/* ---------- calendar maths ---------- */
const startOfDay = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d; };
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const key = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/**
 * Every day in the window, labelled. A day is `clean` if it fell inside any run
 * (past or present) and `relapse` if a run ended on it — relapses are applied
 * last so the day a streak broke always reads as broken, even though the next
 * attempt started the same afternoon.
 */
function buildDays(h, now) {
  const today = startOfDay(now);
  const gridStart = addDays(addDays(today, -today.getDay()), -(WEEKS - 1) * 7);
  const map = new Map();

  const runs = h.history
    .map((r) => ({ from: r.startAt, to: r.endAt }))
    .concat([{ from: h.startAt, to: now }]);

  let firstTracked = h.createdAt || h.startAt;
  for (const r of runs) firstTracked = Math.min(firstTracked, r.from);

  for (const run of runs) {
    let cur = startOfDay(run.from);
    const last = startOfDay(run.to);
    let idx = 0;
    if (cur < gridStart) {                       // don't walk years of history
      idx = Math.round((gridStart - cur) / DAY);
      cur = new Date(gridStart);
    }
    while (cur <= last && cur <= today) {
      map.set(key(cur), { state: 'clean', day: idx + 1 });
      cur = addDays(cur, 1);
      idx++;
    }
  }

  for (const r of h.history) {
    const d = startOfDay(r.endAt);
    if (d >= gridStart && d <= today) map.set(key(d), { state: 'relapse', ms: r.ms });
  }

  return { map, gridStart, today, firstTracked: startOfDay(firstTracked) };
}

/**
 * Four heat bands, ranked *within the visible window* rather than against fixed
 * day counts.
 *
 * Absolute thresholds (>=30 is hottest) collapse the moment a streak runs long:
 * at 400 days unbroken every one of the 182 cells sits above every threshold,
 * so the grid renders as one flat orange block that spends 182 marks carrying a
 * single bit. Ranking by quartile guarantees the ramp is always in use, so the
 * calendar reads as texture at any streak length and a long run shows as heat
 * *building* toward today instead of a wall.
 *
 * Below four distinct depths there is nothing to rank, so it falls back to a
 * max-relative scale — which correctly renders a lone first day at full heat.
 */
function banding(depths) {
  if (!depths.length) return { band: () => 1, min: 0, max: 0 };
  const min = Math.min(...depths), max = Math.max(...depths);
  const distinct = new Set(depths).size;

  if (distinct < 4) {
    return { band: (d) => Math.min(4, Math.max(1, Math.ceil((4 * d) / max))), min, max };
  }
  const s = [...depths].sort((a, b) => a - b);
  const at = (p) => s[Math.floor((s.length - 1) * p)];
  const t = [at(0.25), at(0.5), at(0.75)];
  return {
    band: (d) => (d <= t[0] ? 1 : d <= t[1] ? 2 : d <= t[2] ? 3 : 4),
    min, max,
  };
}

/* ---------- views ---------- */

/** "tomorrow" / "in 6 days" — never "1 days", never "tomorrow away". */
const when = (n) => (n <= 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${int(n)} days`);

function ladder(h, now) {
  const days = store.streakDays(h, now);
  const reached = store.reachedMilestones(h, now);
  const { next, prev, daysLeft } = store.nextMilestone(h, now);
  const all = store.MILESTONES;

  /* store.nextMilestone rounds to whole days, which leaves the bar sitting at a
     dead 0% for the whole of day one. The bar uses the real elapsed fraction so
     it is never empty while you're actually holding on. */
  const elapsed = Math.max(0, now - h.startAt) / DAY;
  const progress = next === null ? 1
    : Math.min(1, Math.max(0, (elapsed - prev) / (next - prev)));

  /* The road only talks where you're standing: the stone you just passed and
     the one you're walking to. Everything else is a number and a name. */
  const last = reached.length ? reached[reached.length - 1] : null;

  const rungs = all.map((m, i) => {
    const [name, line] = tierOf(m);
    const lit = m <= days;
    const isNext = m === next;
    const cls = (lit ? 'is-lit' : isNext ? 'is-next' : 'is-far')
      + (m === last ? ' is-latest' : '');

    /* Every state is spelled out in visible text as well as in the stone.
       The hidden line only adds what the visible text can't say on its own. */
    let meta, state = '';
    if (lit) {
      meta = `<span class="rung-meta-s tnum">earned ${esc(shortDate(h.startAt + m * DAY))}</span>`;
    } else if (isNext) {
      state = 'Next milestone.';
      meta = daysLeft <= 1
        ? `<span class="rung-meta-n">tomorrow</span>`
        : `<span class="rung-meta-n tnum">${int(daysLeft)} days</span><span class="rung-meta-s">to go</span>`;
    } else {
      meta = `<span class="rung-meta-s tnum">in ${plural(m - days, 'day')}</span>`;
    }

    const show = isNext || m === last;
    /* --i drives the size ramp, data-cut the shape and the number of facets.
       The stone carries the tier; the digits live in the text column, so a
       thousand-day stone can't be mistaken for a one-day stone at a glance. */
    return `
      <li class="rung ${cls}" style="--i:${i}">
        <span class="gem" data-cut="${cutOf(i)}" aria-hidden="true"><span class="gem-body"></span></span>
        <span class="rung-body">
          <span class="rung-name">${esc(name)}</span>
          <span class="rung-days tnum">${plural(m, 'day')}</span>
          ${show && line ? `<span class="rung-line">${esc(line)}</span>` : ''}
          ${state ? `<span class="sr-only">${esc(state)}</span>` : ''}
        </span>
        <span class="rung-meta">${meta}</span>
        ${isNext ? `
        <span class="rung-prog" aria-hidden="true"><i style="width:${Math.max(1.5, progress * 100).toFixed(1)}%"></i></span>
        <span class="rung-prog-t">${prev
          ? `${plural(days - prev, 'day')} past ${esc(tierOf(prev)[0])} · `
          : ''}${Math.round(progress * 100)}% of the way there</span>` : ''}
      </li>`;
  }).join('');

  const done = reached.length;
  const summary = next === null
    ? 'Every stone lit. There is no ladder left — just the day in front of you.'
    : done === 0
      ? `The first one, ${esc(tierOf(next)[0])}, is ${when(daysLeft)}.`
      : `${done} of ${all.length} lit. ${esc(tierOf(next)[0])} ${when(daysLeft)}.`;

  return `
    <section class="blk blk-ladder" aria-labelledby="ms-ladder-h">
      <header class="blk-h">
        <p class="label">The ladder</p>
        <h3 class="blk-t" id="ms-ladder-h">Milestones</h3>
        <p class="blk-s">${summary}</p>
      </header>
      <ol class="ladder" role="list">${rungs}</ol>
    </section>`;
}

function heatmap(h, now) {
  const { map, gridStart, today, firstTracked } = buildDays(h, now);

  /* rank the depths that are actually on screen before drawing anything */
  const depths = [];
  for (const rec of map.values()) if (rec.state === 'clean') depths.push(rec.day);
  const scale = banding(depths);

  let cells = '';
  let clean = 0, breaks = 0;
  for (let c = 0; c < WEEKS; c++) {
    for (let r = 0; r < 7; r++) {
      const d = addDays(gridStart, c * 7 + r);
      const label = fFull.format(d);
      if (d > today) {
        cells += `<li class="cell is-future" aria-hidden="true"></li>`;
        continue;
      }
      const rec = map.get(key(d));
      if (!rec) {
        const before = d < firstTracked;
        cells += `<li class="cell is-empty" title="${esc(label)} — ${before ? 'before you started tracking' : 'no record'}" aria-label="${esc(label)}, ${before ? 'before tracking' : 'no record'}"></li>`;
      } else if (rec.state === 'relapse') {
        breaks++;
        const held = esc(dur(rec.ms));
        cells += `<li class="cell is-relapse" title="${esc(label)} — a streak ended here after ${held}. You started again the same day." aria-label="${esc(label)}, restart after ${held}"></li>`;
      } else {
        clean++;
        cells += `<li class="cell is-clean l${scale.band(rec.day)}" title="${esc(label)} — clean, day ${rec.day}" aria-label="${esc(label)}, clean, day ${rec.day}"></li>`;
      }
    }
  }

  /* One label per month, skipped when the previous one is too close to clear it.
     Labels in the last few columns hang leftwards so nothing can push the grid
     wider than its container — that overflow is what breaks this on a phone. */
  let months = '', lastM = -1, lastCol = -9;
  for (let c = 0; c < WEEKS; c++) {
    const d = addDays(gridStart, c * 7);
    if (d.getMonth() !== lastM) {
      if (c - lastCol >= 3) {
        const end = c >= WEEKS - 4 ? ' at-end' : '';
        months += `<li class="hm-m${end}" style="grid-column:${c + 1}">${esc(fMonth.format(d))}</li>`;
        lastCol = c;
      }
      lastM = d.getMonth();
    }
  }

  const wd = ['', 'M', '', 'W', '', 'F', ''].map((l) => `<li>${l}</li>`).join('');

  return `
    <section class="blk blk-heat" aria-labelledby="ms-heat-h">
      <header class="blk-h">
        <p class="label">Last ${WEEKS} weeks</p>
        <h3 class="blk-t" id="ms-heat-h">Day by day</h3>
        <p class="blk-s tnum">${plural(clean, 'clean day')}${breaks ? ` · ${plural(breaks, 'restart')}` : ' · nothing broken'}</p>
      </header>

      <div class="heat-scroll">
        <div class="heat-body">
          <ul class="heat-wd" aria-hidden="true">${wd}</ul>
          <ul class="heat-mo" aria-hidden="true">${months}</ul>
          <ul class="heat-grid" role="list">${cells}</ul>
        </div>
      </div>

      <ul class="heat-key" role="list">
        <li class="heat-key-scale">
          <i class="cell is-clean l1"></i><i class="cell is-clean l2"></i><i class="cell is-clean l3"></i><i class="cell is-clean l4"></i>
          <span>shallower to deeper into a run${clean
            ? ` — <span class="tnum">day ${int(scale.min)} to day ${int(scale.max)}</span> in view`
            : ''}</span></li>
        <li class="heat-key-item"><i class="cell is-relapse"></i><span>a restart</span></li>
        <li class="heat-key-item"><i class="cell is-empty"></i><span>not tracked</span></li>
      </ul>
    </section>`;
}

function record(h, now, expanded) {
  const best = store.bestMs(h);          // always via the store, never h.bestMs
  const life = store.lifetimeMs(h);
  const tries = store.attempts(h);
  const cur = Math.max(0, now - h.startAt);

  const B = bigStat(best), L = bigStat(life);

  /* number attempts in the order they happened, list them newest first */
  const past = h.history
    .slice()
    .sort((a, b) => a.startAt - b.startAt)
    .map((r, i) => ({ ...r, n: i + 1 }))
    .reverse();

  /* Exactly one row may wear the crown. Picking the single longest attempt by
     index — rather than testing each row against `best` — means a tie, or a
     stored bestMs that disagrees with history, still badges one row and not
     two. */
  let crown = -1, longestPast = -1;
  past.forEach((r, i) => { if (r.ms > longestPast) { longestPast = r.ms; crown = i; } });
  const currentIsBest = cur >= longestPast;

  /* Normalise against everything in play, so no bar can exceed its track even
     if the stored record is stale. */
  const top = Math.max(best, cur, longestPast, 1);
  /* every attempt gets a visible sliver — none of them was nothing */
  const bar = (ms) => Math.min(100, Math.max(2, Math.round((ms / top) * 100)));

  const running = `
    <li class="att is-live">
      <p class="att-top">
        <span class="att-len tnum">${esc(dur(cur))}</span>
        <span class="att-tag">Running now</span>
      </p>
      <span class="att-track" aria-hidden="true"><i style="width:${bar(cur)}%"></i></span>
      <p class="att-when tnum">${esc(shortDate(h.startAt))} → today</p>
      ${currentIsBest && past.length ? `<p class="att-note att-note-best">This is the longest you have ever gone.</p>` : ''}
    </li>`;

  const LIMIT = 4;
  const shown = expanded ? past : past.slice(0, LIMIT);
  const items = shown.map((r, j) => {           // shown is a prefix of past
    const isCrown = j === crown && !currentIsBest;
    return `
    <li class="att${isCrown ? ' is-best' : ''}">
      <p class="att-top">
        <span class="att-len tnum">${esc(dur(r.ms))}</span>
        ${isCrown ? `<span class="att-tag att-tag-quiet">Longest so far</span>` : `<span class="att-n tnum">attempt ${r.n}</span>`}
      </p>
      <span class="att-track" aria-hidden="true"><i style="width:${bar(r.ms)}%"></i></span>
      <p class="att-when tnum">${esc(shortDate(r.startAt))} → ${esc(shortDate(r.endAt))}</p>
      ${r.note ? `<p class="att-note">${esc(r.note)}</p>` : ''}
    </li>`;
  }).join('');

  const more = past.length > LIMIT
    ? `<button class="att-more" type="button" data-act="more" aria-expanded="${expanded}">
         ${expanded ? 'Show fewer' : `Show all ${past.length} earlier attempts`}
       </button>`
    : '';

  const empty = past.length === 0
    ? `<p class="att-empty">This is your first run. When it ends — and it might — it gets written down here as
       time you banked, not time you lost. Nothing below this line ever goes backwards.</p>`
    : '';

  return `
    <section class="blk blk-record" aria-labelledby="ms-record-h">
      <header class="blk-h">
        <p class="label">The record</p>
        <h3 class="blk-t" id="ms-record-h">Everything you've already done</h3>
      </header>

      <div class="stats">
        <div class="stat stat-hero">
          <p class="stat-n display tnum">${B.n}</p>
          <p class="stat-u">${B.u} — best ever</p>
        </div>
        <div class="stat">
          <p class="stat-n display tnum">${L.n}</p>
          <p class="stat-u">${L.u} — clean, all time</p>
        </div>
        <div class="stat">
          <p class="stat-n display tnum">${int(tries)}</p>
          <p class="stat-u">${tries === 1 ? 'attempt' : 'attempts'} — this one included</p>
        </div>
      </div>

      <p class="stats-note">
        A relapse resets the counter at the top of this page. It has never taken a single day
        off these two. They only go up.
      </p>

      ${empty}
      <ol class="atts" role="list">${running}${items}</ol>
      ${more}
    </section>`;
}

function view(h, now, expanded) {
  return `
    <div class="ms">
      <header class="ms-head">
        <p class="label">Milestones &amp; history</p>
        <h2 class="ms-t display">The road ahead, and every step already behind you.</h2>
      </header>
      <div class="ms-grid">
        ${ladder(h, now)}
        <div class="ms-col">
          ${heatmap(h, now)}
          ${record(h, now, expanded)}
        </div>
      </div>
    </div>`;
}

/* ---------- mount ---------- */
export function mountMilestones(rootEl) {
  if (!rootEl) return;

  let expanded = false;
  let sig = '';

  rootEl.addEventListener('click', (e) => {
    if (!e.target.closest('[data-act="more"]')) return;
    expanded = !expanded;
    draw(true);
    const b = rootEl.querySelector('[data-act="more"]');
    if (b) b.focus();
  });

  function draw(force) {
    const h = store.active();
    if (!h) { rootEl.innerHTML = ''; sig = ''; return; }

    const now = Date.now();
    const next = [h.id, store.streakDays(h, now), h.history.length,
                  Math.floor(store.bestMs(h) / DAY), expanded,
                  key(startOfDay(now))].join('|');
    if (!force && next === sig) return;
    sig = next;

    const old = rootEl.querySelector('.heat-scroll');
    const left = old ? old.scrollLeft : null;

    rootEl.innerHTML = view(h, now, expanded);

    /* if the calendar has to scroll, it opens on the most recent weeks */
    const fresh = rootEl.querySelector('.heat-scroll');
    if (fresh && fresh.scrollWidth > fresh.clientWidth) {
      fresh.scrollLeft = left === null ? fresh.scrollWidth : left;
    }
  }

  store.subscribe(() => draw(true));
  window.addEventListener('ember:tick', () => draw(false));
  draw(true);
}
