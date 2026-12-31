/* Liquid glass press for the welcome, login, and signup pages. */
(function () {
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let held = null;
  function place(el, lens, x, y) {
    const r = el.getBoundingClientRect();
    lens.style.setProperty('--lx', (x - r.left) + 'px');
    lens.style.setProperty('--ly', (y - r.top) + 'px');
  }
  function release() {
    if (!held) return;
    const { el, lens } = held; held = null;
    el.classList.remove('lg-press'); void el.offsetWidth; el.classList.add('lg-release');
    setTimeout(() => el.classList.remove('lg-release'), 720);
    lens.classList.add('out'); setTimeout(() => lens.remove(), 720);
  }
  document.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('button, a.primary, a.secondary');
    if (!el || el.disabled || reduce) return;
    release();
    if (navigator.vibrate && matchMedia('(pointer: coarse)').matches) { try { navigator.vibrate(5); } catch (err) {} }
    el.classList.add('has-lens');
    const r = el.getBoundingClientRect();
    const lens = document.createElement('span');
    lens.className = 'lens';
    lens.style.setProperty('--d', Math.round(Math.min(150, Math.max(46, Math.min(r.width, r.height) * 1.5))) + 'px');
    el.appendChild(lens);
    place(el, lens, e.clientX, e.clientY);
    requestAnimationFrame(() => lens.classList.add('in'));
    el.classList.add('lg-press');
    held = { el, lens };
  }, { passive: true });
  document.addEventListener('pointermove', (e) => { if (held) place(held.el, held.lens, e.clientX, e.clientY); }, { passive: true });
  ['pointerup', 'pointercancel'].forEach((t) => document.addEventListener(t, release, { passive: true }));
})();
