/* Ember — data layer. Everything lives in localStorage; no accounts, no server.
 *
 * Model note: a reset never erases history. Nomo's insight is that recovery is
 * not linear, and losing months of data to one bad night is demoralising — so
 * every streak that ends is archived and the best one is kept forever.
 *
 * Lock note: the commitment lock (ported from the Internet Fast macOS app)
 * guards INFLATING or ERASING a streak — deleting a habit, back-dating a start
 * date, lifting the lock. It deliberately never guards confessing a relapse.
 * Honesty must always be the cheapest action on the page. */

const KEY = 'ember.v1';

export const MILESTONES = [1, 3, 7, 14, 21, 30, 60, 90, 100, 180, 270, 365, 500, 730, 1000];

export const PRESETS = [
  { name: 'Doomscrolling', icon: '📱', tint: '#6b9bff' },
  { name: 'Smoking',       icon: '🚬', tint: '#ff8a5c' },
  { name: 'Vaping',        icon: '💨', tint: '#7ee0d0' },
  { name: 'Alcohol',       icon: '🍺', tint: '#ffc46b' },
  { name: 'Porn',          icon: '🔞', tint: '#ff6b9d' },
  { name: 'Sugar',         icon: '🍩', tint: '#ffa8d8' },
  { name: 'Gambling',      icon: '🎰', tint: '#c48bff' },
  { name: 'Nail biting',   icon: '💅', tint: '#8fe08f' },
  { name: 'Weed',          icon: '🌿', tint: '#8fd47a' },
  { name: 'Caffeine',      icon: '☕', tint: '#d4a574' },
  { name: 'Junk food',     icon: '🍔', tint: '#ffb15c' },
  { name: 'Video games',   icon: '🎮', tint: '#9d8bff' },
];

const DAY = 86400000;

/* ---------- persistence ---------- */
const blank = () => ({ v: 1, habits: [], activeId: null, lock: null, onboarded: false });

let state = load();

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return blank();
    const d = JSON.parse(raw);
    return d && d.v === 1 ? d : blank();
  } catch { return blank(); }
}

export function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {}
  emit();
}

/* ---------- reactive ---------- */
const subs = new Set();
export function subscribe(fn) { subs.add(fn); return () => subs.delete(fn); }
function emit() { subs.forEach(fn => { try { fn(state); } catch (e) { console.error(e); } }); }

/* Cross-tab sync. Without this, two open tabs each hold their own copy of
 * `state` and every save() writes the whole object — so adding a habit in one
 * tab is silently erased by the next tick in the other. Re-read on any foreign
 * write so the losing tab catches up instead of clobbering. */
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    state = load();
    emit();
  });
}

export const get = () => state;
export const isOnboarded = () => state.onboarded && state.habits.length > 0;

/* ---------- habits ---------- */
export function addHabit({ name, icon = '🚫', tint = '#ff9d4d', startAt = Date.now() }) {
  /* Closes a bypass of the lock itself: adding a habit was ungated, and the
   * onboarding flow lets you back-date a start, so while locked you could add
   * "Smoking — three months ago" and mint a 90-day streak out of nothing. That
   * is exactly the inventing-days-you-did-not-live-through the lock exists to
   * stop. Adding stays allowed while locked — you should be able to start
   * quitting something new at any moment — but it can only start now. */
  if (isLocked() && startAt < Date.now()) startAt = Date.now();
  const h = {
    id: 'h' + Math.random().toString(36).slice(2, 9),
    name, icon, tint,
    createdAt: Date.now(),
    startAt,
    bestMs: 0,
    history: [],      // { startAt, endAt, ms, note }
    seenMilestones: [],
  };
  state.habits.push(h);
  if (!state.activeId) state.activeId = h.id;
  state.onboarded = true;
  save();
  return h;
}

export function getHabit(id) { return state.habits.find(h => h.id === id) || null; }
export function active() { return getHabit(state.activeId) || state.habits[0] || null; }
export function setActive(id) { state.activeId = id; save(); }

/** Destructive — gated by the lock. */
export function deleteHabit(id) {
  if (isLocked()) return { ok: false, reason: 'locked' };
  state.habits = state.habits.filter(h => h.id !== id);
  if (state.activeId === id) state.activeId = state.habits[0]?.id || null;
  save();
  return { ok: true };
}

/** Back-dating inflates a streak, so it is gated by the lock. */
export function setStartAt(id, ts) {
  const h = getHabit(id);
  if (!h) return { ok: false };
  if (ts < h.startAt && isLocked()) return { ok: false, reason: 'locked' };
  if (ts > Date.now()) return { ok: false, reason: 'future' };
  h.startAt = ts;
  save();
  return { ok: true };
}

/* ---------- streak maths ---------- */
export function streakMs(h, now = Date.now()) { return Math.max(0, now - h.startAt); }
export function streakDays(h, now = Date.now()) { return Math.floor(streakMs(h, now) / DAY); }

/** Whole days + the live remainder, for the ticking hero clock. */
export function breakdown(h, now = Date.now()) {
  const ms = streakMs(h, now);
  const days = Math.floor(ms / DAY);
  const rem = ms - days * DAY;
  return {
    ms, days,
    hours:   Math.floor(rem / 3600000),
    minutes: Math.floor((rem % 3600000) / 60000),
    seconds: Math.floor((rem % 60000) / 1000),
  };
}

/* Derived from history rather than trusting the cached field. relapse() keeps
 * h.bestMs up to date, but nothing enforces it, so any state that arrives by
 * another route can claim a best shorter than a run sitting in its own history
 * — which showed "41 days, best ever" directly above a listed 103-day attempt,
 * normalised every history bar against the wrong maximum, and badged two rows
 * "longest so far". Reading the record off the record cannot drift. */
export function bestMs(h) {
  const inHistory = h.history.reduce((m, r) => Math.max(m, r.ms || 0), 0);
  return Math.max(h.bestMs || 0, inHistory, streakMs(h));
}

/** Next milestone and progress toward it — the loss-aversion engine. */
export function nextMilestone(h, now = Date.now()) {
  const d = streakDays(h, now);
  const next = MILESTONES.find(m => m > d) ?? null;
  const prev = [...MILESTONES].reverse().find(m => m <= d) ?? 0;
  if (next === null) return { next: null, prev, progress: 1, daysLeft: 0 };
  const span = next - prev;
  return {
    next, prev,
    progress: span > 0 ? (d - prev) / span : 0,
    daysLeft: next - d,
  };
}

export function reachedMilestones(h, now = Date.now()) {
  const d = streakDays(h, now);
  return MILESTONES.filter(m => m <= d);
}

/** Fires once per newly-crossed milestone, for the celebration. */
export function popUnseenMilestone(h, now = Date.now()) {
  const reached = reachedMilestones(h, now);
  const unseen = reached.find(m => !h.seenMilestones.includes(m));
  if (unseen === undefined) return null;
  h.seenMilestones.push(unseen);
  save();
  return unseen;
}

/* ---------- relapse: never gated, never punished ---------- */
export function relapse(id, note = '') {
  const h = getHabit(id);
  if (!h) return { ok: false };
  const ms = streakMs(h);
  h.bestMs = Math.max(h.bestMs, ms);
  h.history.push({ startAt: h.startAt, endAt: Date.now(), ms, note });
  h.startAt = Date.now();
  h.seenMilestones = [];
  save();
  return { ok: true, lostMs: ms, wasBest: ms >= h.bestMs };
}

/** Total time clean across every attempt — the number that never goes down. */
export function lifetimeMs(h) {
  return h.history.reduce((a, r) => a + r.ms, 0) + streakMs(h);
}
export function attempts(h) { return h.history.length + 1; }

/* ---------- commitment lock (ported scramble mechanic) ---------- */
const PUNISH_MIN = 50, PUNISH_MAX = 100;

const randInt = (n) => {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
};
const rollThreshold = () => PUNISH_MIN + randInt(PUNISH_MAX - PUNISH_MIN + 1);
/** Uniform over the other 99 values, so a scramble always changes something. */
const reroll = (old) => (old + 1 + randInt(99)) % 100;

export function isLocked() {
  const l = state.lock;
  return !!(l && l.active && Date.now() < l.endAt);
}

export function lockStatus() {
  const l = state.lock;
  const now = Date.now();
  const on = isLocked();
  return {
    active: on,
    endAt: on ? l.endAt : 0,
    remaining: on ? l.endAt - now : 0,
    wrongTotal: on ? l.wrongTotal : 0,
    regenCount: on ? l.regenCount : 0,
    threshold: on ? l.threshold : 0,
    untilScramble: on ? Math.max(0, l.threshold + 1 - l.wrongSince) : 0,
    cooldownRemaining: on ? Math.max(0, l.cooldownUntil - now) : 0,
  };
}

export function startLock(durationMs) {
  if (isLocked()) return { ok: false, reason: 'already' };
  state.lock = {
    active: true,
    startAt: Date.now(),
    endAt: Date.now() + durationMs,
    secret: randInt(100),          // 0–99, never rendered
    threshold: rollThreshold(),    // fresh per lock, uniform in [50,100]
    wrongTotal: 0,
    wrongSince: 0,
    regenCount: 0,
    streak: 0,
    cooldownUntil: 0,
  };
  save();
  return { ok: true };
}

export function endLock() { state.lock = null; save(); }

/** Guess the hidden number. Wrong guesses cool down and, past the threshold,
 *  scramble the secret to a guaranteed-different value. */
export function attemptUnlock(guess) {
  if (!isLocked()) return { ok: true, result: 'unlocked' };
  const l = state.lock, now = Date.now();
  if (now < l.cooldownUntil) {
    return { ok: false, result: 'cooldown', cooldownRemaining: l.cooldownUntil - now };
  }
  const g = Number(guess);
  if (!Number.isInteger(g) || g < 0 || g > 99) return { ok: false, result: 'invalid' };

  if (g === l.secret) { endLock(); return { ok: true, result: 'correct' }; }

  l.wrongTotal++; l.wrongSince++; l.streak++;
  const penalty = Math.min(30, 5 * l.streak) * 1000;
  l.cooldownUntil = now + penalty;

  const scrambled = l.wrongSince > l.threshold;
  if (scrambled) {
    l.secret = reroll(l.secret);
    l.wrongSince = 0;
    l.regenCount++;
    /* Re-roll the threshold too. Held constant, the displayed "until it
     * changes" published the cycle length for the whole lock, which is what
     * makes optimal play possible: you can trust your eliminated set and run
     * clean elimination instead of guessing at 1/100. Re-rolled, the counter
     * stays honest about the cycle you are in and tells you nothing about the
     * next one. */
    l.threshold = rollThreshold();
  }
  save();
  return {
    ok: false,
    result: scrambled ? 'scrambled' : 'wrong',
    scrambled,
    cooldownRemaining: penalty,
  };
}

/* auto-expire the lock so the UI flips the moment it runs out */
setInterval(() => { if (state.lock?.active && Date.now() >= state.lock.endAt) endLock(); }, 1000);

export function resetAll() { state = blank(); save(); }
