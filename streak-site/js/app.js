/* Ember — wiring. Each piece owns one mount point and subscribes to the store
 * itself, so pieces can be rebuilt independently without touching each other. */

import * as store from './store.js';
import { mountPicker }     from './picker.js';
import { mountStreak }     from './streak.js';
import { mountMilestones } from './milestones.js';
import { mountRelapse }    from './relapse.js';
import { mountLock }       from './lock.js';
import { mountOnboarding } from './onboarding.js';
import { mountCelebrate }  from './celebrate.js';
import { mountHabits }     from './habits.js';

const $ = (id) => document.getElementById(id);

mountPicker($('picker'));
mountStreak($('streak'));
mountMilestones($('milestones'));
mountRelapse($('relapse-root'));
mountLock($('lock-root'));
mountOnboarding($('onboarding-root'));
mountCelebrate($('celebrate-root'));
mountHabits($('habits-root'));

/* nav actions reflect lock state */
function renderNav() {
  const l = store.lockStatus();
  const habits = store.get().habits.length
    ? `<button class="nav-ghost" data-act="habits">Habits</button>` : '';
  $('navActions').innerHTML = habits + (l.active
    ? `<button class="nav-lock is-on" data-act="lock" title="A commitment lock is running">
         <span class="nav-lock-dot"></span>Locked</button>`
    : `<button class="nav-lock" data-act="lock">Commitment lock</button>`);
}
$('navActions').addEventListener('click', (e) => {
  if (e.target.closest('[data-act="lock"]'))   window.dispatchEvent(new CustomEvent('ember:open-lock'));
  if (e.target.closest('[data-act="habits"]')) window.dispatchEvent(new CustomEvent('ember:open-habits'));
});

/* erasing everything is destructive, so the lock guards it too */
$('resetAll').addEventListener('click', () => {
  if (store.isLocked()) {
    window.dispatchEvent(new CustomEvent('ember:open-lock', { detail: { blocked: 'erase' } }));
    return;
  }
  if (confirm('Erase every habit, streak and record on this device? This cannot be undone.')) {
    store.resetAll();
    location.reload();
  }
});

store.subscribe(renderNav);
renderNav();

/* one shared clock so every piece ticks on the same frame */
setInterval(() => window.dispatchEvent(new CustomEvent('ember:tick')), 1000);

/* Celebrate the moment a milestone lands.
 * Drain every unseen milestone in one tick rather than one per second: a
 * back-dated habit can be owed fifteen at once, and dripping them made the
 * user wait ~15s while writing to localStorage on every beat. celebrate.js
 * coalesces whatever arrives inside its quiet window into a single takeover,
 * so emitting the whole backlog together is both faster and quieter. */
setInterval(() => {
  const h = store.active();
  if (!h) return;
  for (let i = 0; i < store.MILESTONES.length; i++) {
    const m = store.popUnseenMilestone(h);
    if (m === null) break;
    window.dispatchEvent(new CustomEvent('ember:milestone', { detail: { habit: h, days: m } }));
  }
}, 1000);
