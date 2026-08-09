/* Ember — habit manager.
 *
 * PLACEHOLDER. A builder is replacing this file wholesale with the real
 * surface: edit a habit's start date and delete a habit, both behind the
 * commitment lock. It exists right now only so that `app.js`'s import graph
 * resolves — without it the module fails to load and the entire page renders
 * blank, which would silently poison every other agent testing the app.
 *
 * Safe to overwrite completely. Nothing else imports from here except
 * app.js, which needs exactly one named export: mountHabits(rootEl). */

export function mountHabits(rootEl) {
  if (!rootEl) return;
  window.addEventListener('ember:open-habits', () => {
    console.info('[ember] habit manager not built yet');
  });
}
