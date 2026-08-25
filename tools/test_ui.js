/* Behaviour tests for payload/ui.html.
 *
 * The interface is verified in a browser for layout, but the findings that
 * mattered were behavioural: a screen that claims a ban is up when the POST
 * failed, that keeps counting down after the daemon dies, and that shows a
 * total blackout as though the user asked for it. Those are logic, so they get
 * a test that reruns instead of a screenshot that does not.
 *
 *   node tools/test_ui.js
 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'payload', 'ui.html'), 'utf8');
const JS = HTML.slice(HTML.indexOf('<script>') + 8, HTML.indexOf('</script>'));
const IDS = [...HTML.matchAll(/id="([^"]+)"/g)].map(m => m[1]);

let failures = 0, passes = 0;
function ok(cond, what) {
  if (cond) { passes++; console.log('  ok   ' + what); }
  else { failures++; console.log('  FAIL ' + what); }
}
function section(t) { console.log('\n' + t); }

function makeEl(id) {
  const el = {
    id, _text: '', innerHTML: '', className: '', value: '', disabled: false,
    style: {}, dataset: {}, children: [], onclick: null,
    _cls: new Set(),
    classList: {
      add: (...c) => c.forEach(x => el._cls.add(x)),
      remove: (...c) => c.forEach(x => el._cls.delete(x)),
      contains: c => el._cls.has(c),
      toggle: (c, on) => { if (on === undefined) on = !el._cls.has(c);
                           on ? el._cls.add(c) : el._cls.delete(c); return on; },
    },
    appendChild(c) { el.children.push(c); return c; },
    setAttribute(k, v) { el[k] = v; },
    addEventListener() {},
    focus() {},
  };
  Object.defineProperty(el, 'textContent', {
    get() { return el._text; },
    set(v) { el._text = String(v); el.children = []; },
  });
  Object.defineProperty(el, 'className', {
    get() { return [...el._cls].join(' '); },
    set(v) { el._cls = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  return el;
}

function newDom() {
  const els = {};
  for (const id of IDS) els[id] = makeEl(id);
  // <select> needs a selected option with readable text
  for (const sel of ['duration', 'durationAllow']) {
    els[sel].value = '86400';
    els[sel].selectedOptions = [{ textContent: '24 hours' }];
  }
  return els;
}

/* Load ui.html's script into a sandbox with a stub DOM. */
function load(opts) {
  opts = opts || {};
  const els = newDom();
  const body = makeEl('body');
  const log = { msgs: [], fetches: [] };
  const ctx = {
    console,
    document: {
      getElementById: id => els[id] || (els[id] = makeEl(id)),
      createElement: () => makeEl('created'),
      body,
    },
    window: {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,          // no background tick inside a test
    Date, URL, Math, JSON, String, Number, Boolean, Array, Object, RegExp, isNaN,
    Promise, Set, Map,
    confirm: () => (opts.confirm === undefined ? true : opts.confirm),
    fetch: async (p, init) => {
      log.fetches.push({ path: p, body: init && init.body ? JSON.parse(init.body) : null });
      if (opts.fetchImpl) return opts.fetchImpl(p, init, log);
      return { json: async () => (opts.status || { installed: true, locked: false }) };
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(JS, ctx);
  return { ctx, els, body, log };
}

const IDLE = { installed: true, locked: false, mode: 'total', allow: [],
               allowResolved: 0, maxAllow: 3, fellBack: false, remaining: 0,
               wrongTotal: 0, regenCount: 0, punishThreshold: 0, untilRegen: 0,
               cooldownRemaining: 0, lastResult: '', now: 0, start: 0, end: 0 };
const lockedStatus = o => Object.assign({}, IDLE, { locked: true, remaining: 3600 }, o);

/* ------------------------------------------------------------------ C1 */
section('C1  a fallback must never be presented as what the user asked for');
{
  const { ctx, els } = load({});
  ctx.render(lockedStatus({ mode: 'total', allow: [], fellBack: true }));
  const banner = els.scramble;
  ok(banner.style.display === 'block', 'the fallback raises a banner');
  ok(/failed/i.test(banner.textContent) && /total blackout/i.test(banner.textContent),
     'the banner says keeping the sites open failed');
  ok(/did not work|not reachable|nothing is reachable/i.test(els.subline.textContent),
     'the subline does not read as a chosen total ban');
  ok(!/Only what you named/i.test(els.subline.textContent + banner.textContent),
     'nothing on screen claims the named sites survived');
}
{
  const { ctx, els } = load({});
  ctx.render(lockedStatus({ mode: 'allow', allow: ['a.com'], fellBack: false }));
  ok(els.scramble.style.display !== 'block', 'a healthy allow-ban raises no banner');
}

/* ------------------------------------------------------------------ C2 */
section('C2  a failed commit must never leave the screen claiming a ban is up');
(async () => {
  {
    const { ctx, els } = load({ fetchImpl: async () => { throw new Error('connection refused'); } });
    await ctx.commit({ mode: 'total', durationSeconds: 3600, allow: [] });
    ok(/could not reach/i.test(els.msg.textContent), 'it says it could not reach the blocker');
    ok(/nothing was started/i.test(els.msg.textContent), 'it says nothing was started');
    ok(!/^Locked/i.test(els.msg.textContent), 'it does not say "Locked"');
    ok(els.msg.classList.contains('err'), 'the message is styled as an error');
  }
  {
    // POST succeeds, but the daemon did not actually lock.
    const { ctx, els } = load({ fetchImpl: async () => ({ json: async () => IDLE }) });
    await ctx.commit({ mode: 'allow', durationSeconds: 3600, allow: ['a.com'] });
    ok(/did not start/i.test(els.msg.textContent), 'a non-locked result is reported as failure');
    ok(/Nothing is blocked/i.test(els.msg.textContent), 'it states plainly that nothing is blocked');
  }
  {
    // The confirmation must describe the RESPONSE, not the request we sent.
    const st = lockedStatus({ mode: 'total', allow: [], fellBack: true });
    const { ctx, els } = load({ fetchImpl: async () => ({ json: async () => st }) });
    await ctx.commit({ mode: 'allow', durationSeconds: 3600, allow: ['mail.google.com'] });
    ok(!/Only mail\.google\.com/i.test(els.msg.textContent),
       'it does not report our request as fact when the daemon fell back');
    ok(/failed/i.test(els.msg.textContent), 'it reports the fallback');
  }
  {
    const st = lockedStatus({ mode: 'allow', allow: ['mail.google.com'] });
    const { ctx, els } = load({ fetchImpl: async () => ({ json: async () => st }) });
    await ctx.commit({ mode: 'allow', durationSeconds: 3600, allow: ['mail.google.com'] });
    ok(/mail\.google\.com/.test(els.msg.textContent) && els.msg.classList.contains('ok'),
       'a real allow-ban is confirmed from the response');
  }

  /* ---------------------------------------------------------------- C3 */
  section('C3  losing contact must stop the screen asserting');
  {
    const { ctx, els, body } = load({ fetchImpl: async () => { throw new Error('daemon gone'); } });
    ctx.render(lockedStatus({ mode: 'allow', allow: ['a.com'], allowResolved: 17 }));
    ok(!els.timer.classList.contains('frozen'), 'the timer runs while contact holds');
    await ctx.refresh();
    ok(body.classList.contains('stale'), 'the body is marked stale');
    ok(els.timer.classList.contains('frozen'), 'the countdown is frozen');
    ok(els.liveRow.style.display === 'none', 'the permitted-address row is hidden');
    ok(/lost contact/i.test(els.scramble.textContent), 'it says contact was lost');
    ok(els.scramble.style.display === 'block', 'and says it somewhere unmissable');
    ok(/not responding/i.test(els.statuspill.innerHTML), 'the pill reports it too');
  }
  {
    // and it must recover
    let dead = true;
    const { ctx, els, body } = load({
      fetchImpl: async () => { if (dead) throw new Error('x');
                               return { json: async () => lockedStatus({}) }; } });
    await ctx.refresh();
    dead = false;
    await ctx.refresh();
    ok(!body.classList.contains('stale'), 'stale clears when the daemon returns');
    ok(!els.timer.classList.contains('frozen'), 'the countdown resumes');
  }

  /* ---------------------------------------------------------------- C4 */
  section('C4  the "stays up" promise must be qualified');
  {
    const { ctx, els } = load({});
    els.d0.value = 'mail.google.com';
    ctx.paintDomains();
    const partial = els.ledgerPartial.children.map(c => c.innerHTML).join(' ');
    ok(els.ledgerPartial.children.length > 0, 'the qualifying section is populated');
    ok(/images, scripts and sign-in|other domains/i.test(partial),
       'it names third-party resources as the reason pages break');
    ok(/rarely enough/i.test(partial), 'it says three names is rarely enough');
    ok(/cannot add anything once this starts/i.test(partial),
       'it says the list cannot be changed later');
  }

  /* -------------------------------------------------------------- M4/M7 */
  section('M4/M7  duplicates and international domains');
  {
    const { ctx, els } = load({});
    els.d0.value = 'mail.google.com';
    els.d2.value = 'mail.google.com';
    const r = ctx.paintDomains();
    ok(r.broken === 0, 'a duplicate does not block the commit');
    ok(els.startAllowBtn.disabled === false, 'the button stays armed');
    ok(/already covered/i.test(els.dn2.textContent), 'the duplicate is explained quietly');
    ok(r.list.length === 1, 'it is sent once');
  }
  {
    const { ctx } = load({});
    ok(ctx.normalizeDomain('HTTPS://WWW.Example.com/x?y=1') === 'example.com', 'url paste');
    ok(ctx.normalizeDomain('user:pw@example.com:8443') === 'example.com', 'userinfo + port');
    ok(ctx.isDomain('notevil-example.com') && ctx.isDomain('example.com'),
       'lookalikes are separate domains');
    ok(!ctx.isDomain('localhost') && !ctx.isDomain('192.168.1.1'), 'non-domains rejected');
  }

  /* ---------------------------------------------------------------- M5 */
  section('M5  a cancelled confirm must not look like a broken app');
  {
    const { ctx, els } = load({ confirm: false });
    await els.startBtn.onclick();
    ok(/cancelled/i.test(els.msg.textContent), 'cancelling says so');
    ok(!/Locking/i.test(els.msg.textContent), 'it does not leave "Locking…" on screen');
  }

  /* ---------------------------------------------------------------- M6 */
  section('M6  the address count must not pose as proof of protection');
  {
    const { ctx, els } = load({});
    ctx.render(lockedStatus({ mode: 'allow', allow: ['a.com'], allowResolved: 17 }));
    ok(/currently permitted/i.test(els.liveText.textContent), 'it says what it is');
    ok(!/cleared through the firewall/i.test(els.liveText.textContent),
       'it no longer implies blocked traffic was measured');
  }

  /* ---------------------------------------------------------------- m2 */
  section('m2  a wall-clock end time');
  {
    const { ctx } = load({});
    ok(/^Ends at .+(today|tomorrow|day)/.test(ctx.endsAt(86400)), 'endsAt reads as a clock time');
    ok(ctx.endsAt(0) === '', 'no end time when there is no ban');
  }

  console.log('\n' + (failures ? 'FAILED' : 'OK') + ' — ' + passes + ' passed, ' + failures + ' failed');
  process.exit(failures ? 1 : 0);
})();
