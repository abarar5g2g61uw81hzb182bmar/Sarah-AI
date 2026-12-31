/* Sarah UI layer: motion, feedback, and menu wiring. No backend calls of its own except saving the theme through the existing /api/settings route. */
(function () {
  const $ = (id) => document.getElementById(id);
  const body = document.body;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const coarse = matchMedia('(pointer: coarse)').matches;

  /* ---------- Toasts replace browser alerts ---------- */
  function toast(message) {
    const box = $('toasts');
    if (!box) return;
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = String(message);
    box.appendChild(t);
    requestAnimationFrame(() => t.classList.add('in'));
    const life = Math.min(6000, 2200 + String(message).length * 40);
    setTimeout(() => { t.classList.remove('in'); t.classList.add('out'); setTimeout(() => t.remove(), 420); }, life);
  }
  window.alert = toast;

  /* ---------- Liquid glass press: squish, a lens that follows the finger, jelly release ---------- */
  const pressSel = 'button, .chip, .trow, .tool, .seg b, .chips b';
  let held = null;
  function place(el, lens, x, y) {
    const r = el.getBoundingClientRect();
    const lx = x - r.left, ly = y - r.top;
    el.style.setProperty('--mx', lx + 'px'); el.style.setProperty('--my', ly + 'px');
    if (lens) { lens.style.setProperty('--lx', lx + 'px'); lens.style.setProperty('--ly', ly + 'px'); }
  }
  function release(cancelled) {
    if (!held) return;
    const { el, lens } = held;
    held = null;
    el.classList.remove('lg-press');
    if (!reduce) {
      el.classList.remove('lg-release'); void el.offsetWidth; el.classList.add('lg-release');
      setTimeout(() => el.classList.remove('lg-release'), 720);
    }
    if (lens) { lens.classList.add('out'); setTimeout(() => lens.remove(), 720); }
  }
  document.addEventListener('pointerdown', (e) => {
    const el = e.target.closest(pressSel);
    if (!el || el.disabled) return;
    release();
    if (navigator.vibrate && coarse) { try { navigator.vibrate(5); } catch (err) { /* ignore */ } }
    if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
    el.classList.add('has-lens');
    let lens = null;
    if (!reduce) {
      const r = el.getBoundingClientRect();
      lens = document.createElement('span');
      lens.className = 'lens';
      lens.style.setProperty('--d', Math.round(Math.min(150, Math.max(46, Math.min(r.width, r.height) * 1.5))) + 'px');
      el.appendChild(lens);
      requestAnimationFrame(() => lens.classList.add('in'));
    }
    place(el, lens, e.clientX, e.clientY);
    el.classList.remove('lg-release');
    el.classList.add('lg-press');
    held = { el, lens };
  }, { passive: true });
  document.addEventListener('pointermove', (e) => {
    if (held) place(held.el, held.lens, e.clientX, e.clientY);
  }, { passive: true });
  ['pointerup', 'pointercancel', 'dragstart'].forEach((t) => document.addEventListener(t, () => release(), { passive: true }));
  window.addEventListener('blur', () => release());

  /* ---------- Composer ---------- */
  const input = $('input');
  const form = $('ask');
  function fit() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 160) + 'px';
    form.classList.toggle('has-text', input.value.trim().length > 0);
  }
  input.addEventListener('input', fit);
  input.addEventListener('focus', () => form.classList.add('focus'));
  input.addEventListener('blur', () => form.classList.remove('focus'));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.isComposing) {
      e.preventDefault();
      if (input.value.trim()) form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true }));
    }
  });
  form.addEventListener('submit', () => setTimeout(fit, 0));
  $('sendBtn').addEventListener('click', (e) => {
    if (!input.value.trim()) { e.preventDefault(); $('mic').click(); }
  });
  $('cClear').addEventListener('click', () => { input.value = ''; fit(); input.focus(); });
  $('cAttach').addEventListener('click', () => $('files').click());
  $('cImage').addEventListener('click', () => $('images').click());
  $('cWeb').addEventListener('click', () => $('webToggle').click());
  $('cMic').addEventListener('click', () => $('mic').click());
  document.querySelectorAll('#suggest .chip').forEach((chip) => {
    chip.addEventListener('click', () => { input.value = chip.dataset.prompt; fit(); input.focus(); input.setSelectionRange(input.value.length, input.value.length); });
  });

  /* ---------- Segmented controls mirror the native selects ---------- */
  document.querySelectorAll('[data-for]').forEach((host) => {
    const select = $(host.dataset.for);
    [...select.options].forEach((opt) => {
      const b = document.createElement('b');
      b.textContent = opt.textContent;
      b.dataset.value = opt.value;
      b.tabIndex = 0;
      b.setAttribute('role', 'button');
      const pick = () => {
        select.value = opt.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        paintSegs();
      };
      b.addEventListener('click', pick);
      b.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
      host.appendChild(b);
    });
  });
  function paintSegs() {
    document.querySelectorAll('[data-for]').forEach((host) => {
      const select = $(host.dataset.for);
      [...host.children].forEach((b) => b.classList.toggle('on', b.dataset.value === select.value));
      if (host.classList.contains('seg')) {
        const on = host.querySelector('.on');
        if (on) {
          const x = on.offsetLeft + 'px';
          if (host.style.getPropertyValue('--x') && host.style.getPropertyValue('--x') !== x) {
            host.classList.remove('moving'); void host.offsetWidth; host.classList.add('moving');
          }
          host.style.setProperty('--x', x); host.style.setProperty('--w', on.offsetWidth + 'px');
        }
      }
    });
  }

  /* ---------- Theme ---------- */
  $('darkToggle').addEventListener('change', async (e) => {
    if (typeof prefs === 'undefined') return;
    prefs.theme = e.target.checked ? 'dark' : 'light';
    paintModes();
    try {
      const headers = { 'Content-Type': 'application/json' };
      const token = localStorage.getItem('sarah-token');
      if (token) headers.Authorization = 'Bearer ' + token;
      await fetch('/api/settings', { method: 'POST', credentials: 'include', headers, body: JSON.stringify({ settings: prefs }) });
    } catch (err) { /* offline is fine, theme still applies */ }
  });

  /* ---------- Menu ---------- */
  const nav = $('nav');
  new MutationObserver(() => {
    const open = nav.classList.contains('open');
    body.classList.toggle('menu-open', open);
    $('menuBtn').setAttribute('aria-expanded', String(open));
    if (open) requestAnimationFrame(paintSegs);
  }).observe(nav, { attributes: true, attributeFilter: ['class'] });
  $('navClose').addEventListener('click', () => closeMenu());
  // Actions inside the drawer close it after they run, so the result is visible.
  nav.addEventListener('click', (e) => {
    const b = e.target.closest('#toolsBtn, .list button, .mini-grid button');
    if (!b || b.id === 'boardBtn') return;
    setTimeout(() => closeMenu(), 0);
  });
  $('boardClose').addEventListener('click', () => { if (!nav.classList.contains('open')) $('scrim').classList.remove('show'); });
  $('boardX').addEventListener('click', () => $('boardClose').click());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && typeof closeMenu === 'function') closeMenu(); });

  // Swipe right to close the drawer or history sheet.
  let sx = 0, sy = 0, swiping = null;
  document.addEventListener('touchstart', (e) => {
    swiping = e.target.closest('.side.open');
    if (!swiping) return;
    sx = e.touches[0].clientX; sy = e.touches[0].clientY;
  }, { passive: true });
  document.addEventListener('touchmove', (e) => {
    if (!swiping) return;
    const dx = e.touches[0].clientX - sx, dy = Math.abs(e.touches[0].clientY - sy);
    if (dx > 0 && dx > dy) { swiping.style.transition = 'none'; swiping.style.transform = 'translateX(' + dx + 'px)'; }
  }, { passive: true });
  document.addEventListener('touchend', (e) => {
    if (!swiping) return;
    const dx = e.changedTouches[0].clientX - sx;
    swiping.style.transition = ''; swiping.style.transform = '';
    if (dx > 80 && typeof closeMenu === 'function') closeMenu();
    swiping = null;
  });

  // Credit meter follows the existing "N% used" text.
  const credit = $('credit');
  new MutationObserver(() => {
    const n = Math.max(0, Math.min(100, parseInt(credit.textContent, 10) || 0));
    $('creditBar').style.width = n + '%';
    $('creditBar').classList.toggle('hot', n >= 80);
  }).observe(credit, { childList: true, characterData: true, subtree: true });

  /* ---------- Header ---------- */
  const names = { chat: '', brain: 'My Brain', tutor: 'AI Tutor', notes: 'Study Notes', practice: 'Quiz & Practice', exam: 'Exam Prep', plan: 'Study Planner', lab: 'Math & Science Lab', voice: 'Voice Learning', progress: 'Performance', career: 'Career Guidance', tools: 'All Tools', settings: 'Settings', home: 'Home' };
  $('backBtn').addEventListener('click', () => tab('chat'));
  $('logoBtn').addEventListener('click', () => tab('chat'));

  /* ---------- 3D orb: pointer and tilt parallax ---------- */
  const orb = $('orb');
  let tx = 0, ty = 0, cx = 0, cy = 0, raf = 0;
  function loop() {
    cx += (tx - cx) * 0.08; cy += (ty - cy) * 0.08;
    orb.style.setProperty('--rx', (cy * -14).toFixed(2) + 'deg');
    orb.style.setProperty('--ry', (cx * 14).toFixed(2) + 'deg');
    orb.style.setProperty('--gx', (35 + cx * 14).toFixed(1) + '%');
    orb.style.setProperty('--gy', (28 + cy * 14).toFixed(1) + '%');
    raf = (Math.abs(tx - cx) + Math.abs(ty - cy) > 0.001) ? requestAnimationFrame(loop) : 0;
  }
  function aim(x, y) { tx = Math.max(-1, Math.min(1, x)); ty = Math.max(-1, Math.min(1, y)); if (!raf) raf = requestAnimationFrame(loop); }
  if (!reduce) {
    window.addEventListener('pointermove', (e) => {
      const r = orb.getBoundingClientRect();
      if (!r.width) return;
      aim((e.clientX - (r.left + r.width / 2)) / (window.innerWidth / 2), (e.clientY - (r.top + r.height / 2)) / (window.innerHeight / 2));
    }, { passive: true });
    window.addEventListener('deviceorientation', (e) => {
      if (e.gamma == null) return;
      aim(e.gamma / 35, (e.beta - 45) / 35);
    }, { passive: true });
    $('orbStage').addEventListener('pointerdown', () => { orb.classList.remove('poke'); void orb.offsetWidth; orb.classList.add('poke'); });
  }

  /* ---------- Hooks used by the app script ---------- */
  window.SarahUI = {
    onTab(name) {
      body.classList.toggle('in-panel', name !== 'chat');
      $('panelTitle').textContent = names[name] || (name[0].toUpperCase() + name.slice(1));
      const panel = $(name);
      if (panel && name !== 'chat') {
        panel.scrollTop = 0;
        panel.classList.remove('enter'); void panel.offsetWidth; panel.classList.add('enter');
      }
    },
    sync() {
      if (typeof prefs === 'undefined') return;
      const dark = prefs.theme === 'dark';
      $('darkToggle').checked = dark;
      const meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.content = dark ? '#000000' : '#f4f4f4';
      paintSegs();
    },
    profile(user, who) {
      const name = (user && user.fullName) || who || 'Student';
      $('pName').textContent = name;
      $('pEmail').textContent = (user && user.email) || 'Your Personal Study Companion';
      $('pAvatar').textContent = (name.trim()[0] || 'S').toUpperCase();
      this.sync();
    }
  };

  window.addEventListener('resize', () => requestAnimationFrame(paintSegs));
  fit();
})();
