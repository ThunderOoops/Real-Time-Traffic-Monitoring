/* Shared helpers, one consistent SVG icon set, toasts and picker modal. */
(function () {
  'use strict';

  const ICONS = {
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2.5M12 19.5V22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M2 12h2.5M19.5 12H22M4.9 19.1l1.8-1.8M17.3 6.7l1.8-1.8"/>',
    moon: '<path d="M20.5 14.2A8.5 8.5 0 1 1 9.8 3.5a7 7 0 0 0 10.7 10.7Z"/>',
    pulse: '<path d="M3 12h4l2.2-6 4 12 2.3-6H21"/>',
    route: '<circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="6" r="2.2"/><path d="M8.2 18H14a3.5 3.5 0 0 0 0-7h-4a3.5 3.5 0 0 1 0-7h5.8"/>',
    compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>',
    heap: '<circle cx="12" cy="5" r="2.2"/><circle cx="6" cy="12" r="2.2"/><circle cx="18" cy="12" r="2.2"/><circle cx="6" cy="19" r="2.2"/><circle cx="18" cy="19" r="2.2"/><path d="M10.6 6.6 7.4 10.4M13.4 6.6l3.2 3.8M6 14.2v2.6M18 14.2v2.6"/>',
    warning: '<path d="M12 3.8 2.8 19.5h18.4z"/><path d="M12 9.5v4.5M12 17.2h.01"/>',
    closure: '<circle cx="12" cy="12" r="9"/><path d="m5.7 5.7 12.6 12.6"/>',
    roadwork: '<path d="M12 3.5 5.5 20h13z"/><path d="M9.2 12.5h5.6M7.8 16.5h8.4"/>',
    event: '<circle cx="9" cy="8" r="3.2"/><path d="M2.8 20a6.2 6.2 0 0 1 12.4 0"/><circle cx="17" cy="9" r="2.6"/><path d="M16.5 14.2a5.4 5.4 0 0 1 4.7 5.3"/>',
    flag: '<path d="M5 21V4M5 4.5h11.5l-2 3.8 2 3.7H5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    minus: '<path d="M5 12h14"/>',
    swap: '<path d="M8 4 4.5 7.5 8 11M4.5 7.5H19M16 13l3.5 3.5L16 20M19.5 16.5H5"/>',
    locate: '<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
    play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="6.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none"/>',
    next: '<path d="M6 5.5v13l9-6.5z" fill="currentColor" stroke="none"/><path d="M18 5.5v13"/>',
    prev: '<path d="M18 5.5v13l-9-6.5z" fill="currentColor" stroke="none"/><path d="M6 5.5v13"/>',
    restart: '<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3L4.5 8.8"/><path d="M4.5 4.5v4.3h4.3"/>',
    car: '<path d="M4.5 17h15M6 17v2M18 17v2M4 17v-4.2l2-5A1.7 1.7 0 0 1 7.6 6.8h8.8a1.7 1.7 0 0 1 1.6 1L20 12.8V17z"/><circle cx="7.6" cy="14" r="1"/><circle cx="16.4" cy="14" r="1"/>',
    cube: '<path d="M12 2.8 20 7v10l-8 4.2L4 17V7z"/><path d="M4 7l8 4.2L20 7M12 11.2v10"/>',
    trash: '<path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7M10 11v5M14 11v5"/>',
    refresh: '<path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.5"/><path d="M20 4v4.5h-4.5"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.6h.01"/>',
    down: '<path d="m6 9.5 6 6 6-6"/>',
    right: '<path d="m9.5 6 6 6-6 6"/>',
    up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    arrowUp: '<path d="M12 19V5M6 11l6-6 6 6"/>',
    arrowDown: '<path d="M12 5v14M6 13l6 6 6-6"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    fuel: '<path d="M12 3.2c3.2 3.8 5.6 6.7 5.6 9.6a5.6 5.6 0 0 1-11.2 0c0-2.9 2.4-5.8 5.6-9.6z"/><path d="M9.4 13.4a2.7 2.7 0 0 0 2.4 2.7"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    wifioff: '<path d="M4 4l16 16M8.5 15.5a5 5 0 0 1 7 0M5.5 12.2a10 10 0 0 1 4.8-2.6M18.5 12.2a10 10 0 0 0-2.1-1.5M2.5 8.8a15 15 0 0 1 4-2.6M12 19.2h.01"/>',
    external: '<path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
    shield: '<path d="M12 3 5 6v5.5c0 4.2 2.9 7.6 7 9.5 4.1-1.9 7-5.3 7-9.5V6z"/><path d="m9 12 2.2 2.2L15.2 10"/>',
    pin: '<path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11z"/><circle cx="12" cy="10" r="2.4"/>',
    expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
    logout: '<path d="M10 4H5v16h5M15 8l4 4-4 4M19 12H9"/>',
    lock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/>',
    straight: '<path d="M12 20V4M6 10l6-6 6 6"/>',
    'turn-left': '<path d="M6 20v-8a4 4 0 0 1 4-4h8M14 4l4 4-4 4"/>',
    'turn-right': '<path d="M18 20v-8a4 4 0 0 0-4-4H6M10 4 6 8l4 4"/>',
    uturn: '<path d="M8 20V11a4 4 0 0 1 8 0v6M12 17l4-4 4 4"/>',
    depart: '<circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="8.5"/>',
    arrive: '<path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11z"/><circle cx="12" cy="10" r="2.4"/>',
    layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
    road: '<path d="M7 20 10 4M17 20 14 4M12 5v3M12 11v3M12 17v2"/>',
    people: '<circle cx="9" cy="8" r="3.2"/><path d="M2.8 20a6.2 6.2 0 0 1 12.4 0"/><circle cx="17" cy="9" r="2.6"/><path d="M16.5 14.2a5.4 5.4 0 0 1 4.7 5.3"/>',
    ac: '<path d="M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9"/>',
    bolt: '<path d="M13 3 5.5 13.5H11L10 21l7.5-10.5H12z"/>',
  };

  function icon(name, size = 18, cls = '') {
    const p = ICONS[name] || ICONS.info;
    return `<svg class="ic ${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  }

  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const round = (v, d = 0) => { const k = 10 ** d; return Math.round(v * k) / k; };

  function fmtClock(ts) {
    try { return new Date(ts).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true }); }
    catch { return new Date(ts).toLocaleTimeString(); }
  }
  function fmtSeconds(n) {
    if (n < 5) return 'just now';
    if (n < 60) return n + 's ago';
    if (n < 3600) return Math.floor(n / 60) + 'm ago';
    return Math.floor(n / 3600) + 'h ago';
  }
  function timeAgo(ts) {
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 10) return 'just now';
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    return Math.floor(s / 3600) + ' hr ago';
  }
  function fmtDuration(minutes) {
    const m = Math.round(minutes);
    if (m < 60) return m + ' min';
    const h = Math.floor(m / 60), r = m % 60;
    return r ? `${h} hr ${r} min` : `${h} hr`;
  }
  function store(key, val) {
    try {
      if (val === undefined) { const v = localStorage.getItem(key); return v === null ? null : v; }
      if (val === null) localStorage.removeItem(key); else localStorage.setItem(key, String(val));
    } catch { return null; }
  }

  // Toast messages
  function toast(message, opts = {}) {
    const root = $('toasts');
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast' + (opts.tone === 'accent' ? ' accent' : '');
    el.setAttribute('role', 'status');
    el.innerHTML = (opts.icon ? icon(opts.icon, 16) : '') + `<span>${esc(message)}</span>`;
    root.append(el);
    requestAnimationFrame(() => el.classList.add('show'));
    setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => el.remove(), 320);
    }, opts.ms || 4200);
  }

  // Modal picker used for choosing stops, roads and algorithm endpoints
  let pickerState = null;
  function openPicker({ title, items, placeholder = 'Search…', onPick, emptyText = 'Nothing matches.' }) {
    closePicker();
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `
      <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="modal-head">
          <h3>${esc(title)}</h3>
          <button class="icon-btn" data-close aria-label="Close">${icon('close', 18)}</button>
        </div>
        <div class="modal-search">
          ${icon('search', 17)}
          <input type="text" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false" aria-label="${esc(placeholder)}">
        </div>
        <div class="picker-list" role="listbox"></div>
      </div>`;
    document.body.append(wrap);
    const input = wrap.querySelector('input');
    const list = wrap.querySelector('.picker-list');
    const close = () => closePicker();
    pickerState = { wrap, close };

    let shown = items.slice(0, 80);
    function render() {
      const q = input.value.trim().toLowerCase();
      const filtered = q ? items.filter(it => it.search.includes(q)) : items;
      shown = filtered.slice(0, 80);
      if (!shown.length) {
        list.innerHTML = `<div class="empty-inline">${icon('info', 18)}<span>${esc(emptyText)}</span></div>`;
        return;
      }
      list.innerHTML = shown.map((it, i) => `
        <button class="picker-item" role="option" data-i="${i}">
          <span class="picker-ic">${icon(it.icon || 'pin', 17)}</span>
          <span class="picker-text"><b>${esc(it.title)}</b>${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span>
        </button>`).join('') + (filtered.length > 80 ? `<div class="picker-more">Showing 80 of ${filtered.length}. Type to narrow the list.</div>` : '');
    }
    list.addEventListener('click', e => {
      const b = e.target.closest('.picker-item');
      if (!b) return;
      const it = shown[+b.dataset.i];
      close();
      onPick(it);
    });
    input.addEventListener('input', render);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); if (shown.length) { const it = shown[0]; close(); onPick(it); } }
      if (e.key === 'Escape') close();
      if (e.key === 'ArrowDown') { e.preventDefault(); const first = list.querySelector('.picker-item'); if (first) first.focus(); }
    });
    wrap.addEventListener('click', e => { if (e.target === wrap) close(); });
    wrap.querySelector('[data-close]').addEventListener('click', close);
    render();
    setTimeout(() => input.focus(), 30);
  }
  function closePicker() {
    if (!pickerState) return;
    pickerState.wrap.remove();
    pickerState = null;
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closePicker(); });

  window.UI = { icon, $, esc, clamp, debounce, round, fmtClock, fmtSeconds, timeAgo, fmtDuration, store, toast, openPicker, closePicker };
})();
