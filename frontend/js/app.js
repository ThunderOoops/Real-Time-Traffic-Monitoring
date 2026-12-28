/* Main app controller: live traffic, routing, incidents, search, visualiser, 3D hookup. */
(function () {
  'use strict';
  const { icon, esc, clamp, debounce, round, fmtClock, fmtSeconds, timeAgo, fmtDuration, store, toast, openPicker } = window.UI;
  const $ = id => document.getElementById(id);

  const CLASS_LABEL = { motorway: 'Expressway', trunk: 'Highway', primary: 'Main road', secondary: 'Arterial road' };
  const INC_LABEL = { accident: 'Accident', closure: 'Road closure', roadwork: 'Roadwork', event: 'Event' };
  const INC_ICON = { accident: 'warning', closure: 'closure', roadwork: 'roadwork', event: 'event' };
  const SPEEDS = { motorway: 80, trunk: 60, primary: 50, secondary: 42 };
  const TH = { slow: 0.35, heavy: 0.60 };
  const ACCENT = '#0A84FF';

  const S = {
    network: null,
    traffic: null,
    history: [],
    histMinutes: 30,
    online: false,
    lastEventAt: 0,
    es: null,
    effective: null,
    localIncidents: [],
    route: null,
    routeIndex: 0,
    routeParams: null,
    routeLoading: false,
    routeError: null,
    lastRouteAt: 0,
    lastRouteCong: null,
    stops: [0, 1],
    tab: 'live',
    emergency: false,
    optimizeOrder: false,
    fuel: { vehicle: '', mileage: '', passengers: 1, ac: false, price: 107, calibration: null },
    sim: { edgeId: null, type: 'accident', severity: 0.8 },
    algo: { result: null, kind: 'dijkstra', from: 0, to: 1, index: 0, playing: false, speed: 2, timer: null, loading: false, compare: null },
    searchTimer: null,
    searchSeq: 0,
    searchResults: [],
    searchActive: -1,
    theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
    booted: false,
  };
  window.AppState = S;

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                      */
  /* ------------------------------------------------------------------ */
  async function api(path, opts) {
    const r = await fetch(path, opts);
    let body = null;
    try { body = await r.json(); } catch {}
    if (!r.ok) throw new Error((body && body.error) || `Request failed (${r.status})`);
    return body;
  }
  const post = (path, data) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
  const edges = () => S.network.edges;
  const nodes = () => S.network.nodes;
  const edgeName = id => (edges()[id] && edges()[id].name) || 'Road';
  const nodeName = i => (nodes()[i] && nodes()[i][2]) || 'Junction';
  const levelClass = lv => ['clear', 'slow', 'heavy', 'closed'][lv] || 'clear';
  const levelColor = lv => ['var(--t-clear)', 'var(--t-slow)', 'var(--t-heavy)', 'var(--t-closed)'][lv] || 'var(--t-clear)';
  function activeIncidents() {
    const g = S.traffic && S.traffic.incidents ? S.traffic.incidents : [];
    return [...g, ...S.localIncidents];
  }
  function nearestNode(lat, lng) {
    let best = 0, bd = Infinity;
    const ns = nodes();
    for (let i = 0; i < ns.length; i++) {
      const d = (ns[i][0] - lat) ** 2 + ((ns[i][1] - lng) * 0.954) ** 2;
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }
  function nearestLocality(lat, lng, maxKm = 3) {
    if (!S.network.localities) return null;
    let best = null, bd = maxKm;
    for (const l of S.network.localities) {
      if (l[3] !== 'locality' && l[3] !== 'town' && l[3] !== 'neighbourhood') continue;
      const dLat = (l[1] - lat) * 111, dLon = (l[2] - lng) * 101;
      const d = Math.sqrt(dLat * dLat + dLon * dLon);
      if (d < bd) { bd = d; best = l[0]; }
    }
    return best;
  }
  function edgeMid(e) {
    const s = e.shape, i = Math.floor((s.length - 1) / 2);
    return [(s[i][0] + (s[i + 1] || s[i])[0]) / 2, (s[i][1] + (s[i + 1] || s[i])[1]) / 2];
  }

  /* ------------------------------------------------------------------ */
  /* Theme                                                              */
  /* ------------------------------------------------------------------ */
  function applyTheme(theme, silent) {
    S.theme = theme;
    document.documentElement.dataset.theme = theme;
    store('tr_theme', theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', theme === 'dark' ? '#141416' : '#f2f2f7');
    $('themeBtn').innerHTML = icon(theme === 'dark' ? 'sun' : 'moon', 19);
    $('themeBtn').title = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
    if (MapView.map) MapView.setTheme(theme);
    if (window.View3D && View3D.isOpen()) View3D.setTheme(theme);
    if (!silent) renderChart();
  }

  /* ------------------------------------------------------------------ */
  /* Live traffic state                                                 */
  /* ------------------------------------------------------------------ */
  function computeTrend() {
    if (!S.effective) return { trend: 'new', delta: 0 };
    const now = Date.now(), avg = S.effective.avg;
    let ref = null;
    for (const p of S.history) if (p[0] <= now - 48000) ref = p[1];
    if (ref === null) return { trend: 'new', delta: 0 };
    const delta = round(avg - ref, 1);
    return { trend: delta >= 1.5 ? 'up' : delta <= -1.5 ? 'down' : 'flat', delta };
  }

  function recomputeEffective() {
    const base = S.traffic;
    if (!base || !S.network) return;
    const E = edges().length;
    const c = new Float32Array(E);
    for (let i = 0; i < E; i++) c[i] = base.c[i] || 0;
    const closed = new Set(base.summary.closedIds || []);
    const boost = new Float32Array(E);
    for (const inc of S.localIncidents) {
      if (!edges()[inc.edgeId]) continue;
      if (inc.type === 'closure') { closed.add(inc.edgeId); continue; }
      boost[inc.edgeId] += inc.severity * (inc.type === 'accident' ? 0.33 : inc.type === 'event' ? 0.26 : 0.16);
    }
    const level = new Uint8Array(E);
    let sum = 0, open = 0, heavy = 0, slow = 0, clear = 0;
    for (let i = 0; i < E; i++) {
      const v = clamp(c[i] + boost[i], 0.02, 0.99);
      c[i] = v;
      if (closed.has(i)) { level[i] = 3; continue; }
      level[i] = v >= TH.heavy ? 2 : v >= TH.slow ? 1 : 0;
      sum += v; open++;
      if (level[i] === 2) heavy++; else if (level[i] === 1) slow++; else clear++;
    }
    let top;
    if (!S.localIncidents.length && base.summary && Array.isArray(base.summary.top)) {
      top = base.summary.top.filter(id => !closed.has(id));
    } else {
      const arr = [];
      for (let i = 0; i < E; i++) if (!closed.has(i)) arr.push([c[i] * 1000 + Math.min(edges()[i].km, 5), i]);
      arr.sort((a, b) => b[0] - a[0]);
      top = arr.slice(0, 6).map(x => x[1]);
    }
    S.effective = {
      c, level, closed, closedIds: [...closed], top,
      avg: open ? (sum / open) * 100 : 0, heavy, slow, clear, open,
      localCount: S.localIncidents.length,
    };
  }

  function onTraffic(snap) {
    if (!snap || !Array.isArray(snap.c)) return;
    S.traffic = snap;
    S.lastEventAt = Date.now();
    if (!S.online) setOnline(true);
    recomputeEffective();
    MapView.setTraffic(S.effective);
    MapView.setIncidentMarkers(activeIncidents());
    updateLive();
    if (S.tab === 'live') { renderTopRoads(); renderAlerts(); renderChart(); }
    if (window.View3D && View3D.isOpen()) View3D.onTraffic(S.effective);
    if (S.route) checkRouteAuto();
    updateClockUI();
  }

  function onHistory(data) {
    if (!data) return;
    if (Array.isArray(data.points)) {
      S.history = data.points.slice(-2500);
    } else if (Array.isArray(data.point)) {
      S.history.push(data.point);
      if (S.history.length > 2500) S.history.shift();
    } else return;
    renderChart();
  }

  async function fetchHistory(minutes) {
    try {
      const d = await api('/api/history?minutes=' + minutes);
      if (Array.isArray(d.points)) { S.history = d.points; renderChart(); }
    } catch { /* chart simply shows what arrived over SSE */ }
  }

  function setOnline(online) {
    S.online = online;
    MapView.setLive(online);
    const pill = $('statusPill');
    pill.classList.toggle('offline', !online);
    $('statusDot').classList.toggle('offline', !online);
    $('statusText').textContent = online ? 'Live · Simulated' : (S.lastEventAt ? 'Offline' : 'Connecting…');
    const op = $('offlinePill');
    if (online) op.hidden = true;
    else {
      op.hidden = false;
      op.innerHTML = `${icon('wifioff', 16)}<span>${S.lastEventAt ? 'Offline — showing last data from ' + fmtClock(S.lastEventAt) : 'Cannot reach the live traffic feed.'}</span><button id="retrySse" type="button">Retry</button>`;
      const b = $('retrySse');
      if (b) b.onclick = restartSSE;
    }
    updateClockUI();
  }

  function connectSSE() {
    if (S.es) { try { S.es.close(); } catch {} }
    if (typeof EventSource === 'undefined') { setOnline(false); return; }
    const es = new EventSource('/api/stream');
    S.es = es;
    es.addEventListener('open', () => setOnline(true));
    es.addEventListener('error', () => setOnline(false));
    es.addEventListener('traffic', ev => { try { onTraffic(JSON.parse(ev.data)); } catch (e) { console.warn('bad traffic event', e); } });
    es.addEventListener('history', ev => { try { onHistory(JSON.parse(ev.data)); } catch {} });
    es.addEventListener('reset', () => {
      S.route = null; S.routeParams = null; S.routeError = null; S.lastRouteCong = null;
      MapView.clearRoutes();
      S.history = [];
      renderRouteResult();
      toast('The demo was reset by the admin', { icon: 'refresh' });
    });
  }
  function restartSSE() {
    toast('Reconnecting to the live feed…', { icon: 'refresh', ms: 1800 });
    connectSSE();
  }

  function updateClockUI() {
    const now = Date.now();
    if (S.lastEventAt && S.online && now - S.lastEventAt > 9000) setOnline(false);
    const up = $('updatedText');
    if (up) {
      if (!S.lastEventAt) up.textContent = 'Connecting…';
      else if (S.online) up.textContent = `Updated ${fmtClock(S.lastEventAt)} · ${fmtSeconds(Math.round((now - S.lastEventAt) / 1000))}`;
      else up.textContent = `Offline · last data ${fmtClock(S.lastEventAt)}`;
    }
    const op = $('offlinePill');
    if (op && !op.hidden) {
      const sp = op.querySelector('span');
      if (sp && S.lastEventAt) sp.textContent = `Offline — showing last data from ${fmtClock(S.lastEventAt)} (${fmtSeconds(Math.round((now - S.lastEventAt) / 1000))})`;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Tabs                                                               */
  /* ------------------------------------------------------------------ */
  const TABS = [
    ['live', 'Live', 'pulse'],
    ['route', 'Route', 'route'],
    ['explore', 'Explore', 'compass'],
    ['algo', 'Algo', 'heap'],
  ];
  function renderTabs() {
    $('tabs').innerHTML = TABS.map(([id, label, ic]) =>
      `<button role="tab" data-tab="${id}" class="${id === S.tab ? 'on' : ''}" aria-selected="${id === S.tab}">${icon(ic, 15)}<span class="tab-label">${label}</span></button>`).join('');
    $('tabs').querySelectorAll('button').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  }
  function switchTab(tab) {
    S.tab = tab;
    document.querySelectorAll('#tabs button').forEach(b => {
      const on = b.dataset.tab === tab;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('on', p.id === 'tab-' + tab));
    if (tab === 'live') { renderTopRoads(); renderAlerts(); renderChart(); updateLocalList(); }
    if (tab === 'algo') { drawAlgoDefaults(); }
    else if (S.algo.playing) pauseAlgo();
    if (tab !== 'algo') MapView.clearAlgo();
    if (S.mobile && tab !== 'live') expandSheet('mid');
    if (S.mobile) $('panelBody').scrollTop = 0;
  }

  /* ------------------------------------------------------------------ */
  /* Live tab                                                           */
  /* ------------------------------------------------------------------ */
  function renderLiveTab() {
    $('tab-live').innerHTML = `
      <div class="card live-hero">
        <div class="hero-top">
          <span class="eyebrow">Average congestion</span>
          <span class="trend-chip" id="trendChip">${icon('minus', 13)}<span id="trendText">Live</span></span>
        </div>
        <div class="hero-num"><span id="avgVal">–</span><span class="pct">%</span></div>
        <div class="hero-sub" id="rushLine">Connecting to the live feed…</div>
        <div class="dist-bar" aria-hidden="true"><i class="heavy" id="barHeavy"></i><i class="slow" id="barSlow"></i><i class="clear" id="barClear"></i></div>
        <div class="dist-legend">
          <span><i class="dot heavy"></i><b id="lgHeavy">–</b> heavy</span>
          <span><i class="dot slow"></i><b id="lgSlow">–</b> slow</span>
          <span><i class="dot clear"></i><b id="lgClear">–</b> clear</span>
        </div>
      </div>
      <div class="stat-grid">
        <div class="stat"><i class="dot heavy"></i><b id="stHeavy">–</b><span>Heavy</span></div>
        <div class="stat"><i class="dot slow"></i><b id="stSlow">–</b><span>Slow</span></div>
        <div class="stat"><i class="dot clear"></i><b id="stClear">–</b><span>Clear</span></div>
        <div class="stat"><i class="dot closed"></i><b id="stClosed">–</b><span>Closed</span></div>
      </div>
      <div class="card chart-card">
        <div class="card-head">
          <h3>Congestion history</h3>
          <div class="seg small" id="histRange">
            <button data-min="30" class="on" type="button">30m</button>
            <button data-min="120" type="button">2h</button>
            <button data-min="360" type="button">6h</button>
          </div>
        </div>
        <div class="chart-wrap"><svg id="histChart" viewBox="0 0 340 110" preserveAspectRatio="none" role="img" aria-label="Average congestion over time"></svg></div>
        <div class="chart-foot"><span id="chartFootLeft">Last 30 minutes</span><span>Average congestion (%)</span></div>
      </div>
      <div class="sec-head"><h3>Most congested roads</h3><span class="sec-note" title="Ranked on the server with a max-heap built on our own binary heap">max-heap ranked</span></div>
      <div class="top-list" id="topRoads"></div>
      <div class="sec-head"><h3>Incidents &amp; alerts</h3><span class="sec-note" id="alertCount">0 active</span></div>
      <div class="alert-list" id="alerts"></div>
      <div class="card sim-card">
        <button class="sim-toggle" id="simToggle" aria-expanded="false" type="button">
          <span class="sum-left">${icon('layers', 17)} Simulate an incident <span class="badge">Only you</span></span>
          <span class="chev" id="simChev">${icon('down', 16)}</span>
        </button>
        <div class="sim-body" id="simBody" hidden>
          <p class="hint">Add a local accident, roadwork or closure. Only your map, stats and routes change. Other users see normal city traffic.</p>
          <button class="select-btn placeholder" id="simRoadBtn" type="button">
            <span class="sb-ic">${icon('road', 17)}</span><span class="sb-name">Choose a road…</span><span class="sb-hint">${icon('down', 15)}</span>
          </button>
          <div class="seg" id="simType">
            <button data-type="accident" class="on" type="button">Accident</button>
            <button data-type="roadwork" type="button">Roadwork</button>
            <button data-type="closure" type="button">Closure</button>
          </div>
          <label class="field"><span>Severity <b id="simSevVal">80%</b></span><input type="range" id="simSeverity" min="10" max="100" step="5" value="80"></label>
          <button class="btn primary wide" id="simAdd" type="button">Add to my view</button>
          <div class="local-list" id="localList"></div>
          <button class="btn ghost wide" id="simClear" type="button">Clear my simulated incidents</button>
        </div>
      </div>`;

    // history range
    $('histRange').addEventListener('click', e => {
      const b = e.target.closest('button[data-min]');
      if (!b) return;
      S.histMinutes = Number(b.dataset.min);
      $('histRange').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      $('chartFootLeft').textContent = 'Last ' + (S.histMinutes === 30 ? '30 minutes' : S.histMinutes === 120 ? '2 hours' : '6 hours');
      fetchHistory(S.histMinutes);
    });
    // top roads
    $('topRoads').addEventListener('click', e => {
      const b = e.target.closest('[data-edge]');
      if (!b) return;
      focusEdge(Number(b.dataset.edge));
    });
    // alerts
    $('alerts').addEventListener('click', e => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      if (b.dataset.act === 'view') focusEdge(Number(b.dataset.edge));
      if (b.dataset.act === 'remove') removeLocalIncident(b.dataset.id);
    });
    // simulator
    $('simToggle').addEventListener('click', () => {
      const body = $('simBody');
      body.hidden = !body.hidden;
      $('simToggle').setAttribute('aria-expanded', String(!body.hidden));
      $('simChev').classList.toggle('open', !body.hidden);
    });
    $('simRoadBtn').addEventListener('click', () => {
      const items = roadPickerItems();
      openPicker({
        title: 'Choose a road', placeholder: 'Search road names…', items,
        onPick: it => {
          S.sim.edgeId = it.edgeId;
          const btn = $('simRoadBtn');
          btn.classList.remove('placeholder');
          btn.querySelector('.sb-name').textContent = it.title;
          btn.querySelector('.sb-ic').innerHTML = icon('road', 17);
        },
      });
    });
    $('simType').addEventListener('click', e => {
      const b = e.target.closest('button[data-type]');
      if (!b) return;
      S.sim.type = b.dataset.type;
      $('simType').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
    });
    $('simSeverity').addEventListener('input', e => {
      S.sim.severity = Number(e.target.value) / 100;
      $('simSevVal').textContent = e.target.value + '%';
    });
    $('simAdd').addEventListener('click', () => {
      if (S.sim.edgeId === null) { toast('Choose a road first', { icon: 'info' }); return; }
      addLocalIncident(S.sim.type, S.sim.edgeId, S.sim.severity);
      toast(`${INC_LABEL[S.sim.type]} added to your view: ${edgeName(S.sim.edgeId)}`, { icon: INC_ICON[S.sim.type] });
    });
    $('simClear').addEventListener('click', clearLocalIncidents);
    updateLive();
    updateLocalList();
  }

  function updateLive() {
    const e = S.effective;
    if (!e) return;
    const avgEl = $('avgVal');
    if (!avgEl) return;
    avgEl.textContent = Math.round(e.avg);
    $('stHeavy').textContent = e.heavy;
    $('stSlow').textContent = e.slow;
    $('stClear').textContent = e.clear;
    $('stClosed').textContent = e.closed.size;
    $('lgHeavy').textContent = e.heavy;
    $('lgSlow').textContent = e.slow;
    $('lgClear').textContent = e.clear;
    const total = Math.max(1, e.heavy + e.slow + e.clear);
    $('barHeavy').style.width = (e.heavy / total * 100) + '%';
    $('barSlow').style.width = (e.slow / total * 100) + '%';
    $('barClear').style.width = (e.clear / total * 100) + '%';
    const t = computeTrend();
    const chip = $('trendChip');
    if (chip) {
      chip.className = 'trend-chip ' + t.trend;
      chip.innerHTML = icon(t.trend === 'up' ? 'arrowUp' : t.trend === 'down' ? 'arrowDown' : 'minus', 13) +
        `<span id="trendText">${t.trend === 'new' ? 'Live' : t.delta === 0 ? 'Steady' : `${t.delta > 0 ? '+' : ''}${t.delta} pts/min`}</span>`;
    }
    const rush = $('rushLine');
    if (rush) {
      if (!S.online) rush.textContent = S.lastEventAt ? `Offline — showing last data from ${fmtClock(S.lastEventAt)}` : 'Waiting for the live feed…';
      else {
        const base = (S.traffic && S.traffic.summary && S.traffic.summary.rush) || 'Simulated traffic';
        const parts = [base];
        parts.push(e.closed.size ? `${e.closed.size} road${e.closed.size > 1 ? 's' : ''} closed` : 'no closures');
        if (e.localCount) parts.push(`${e.localCount} local simulation${e.localCount > 1 ? 's' : ''}`);
        rush.textContent = parts.join(' · ');
      }
    }
  }

  function renderTopRoads() {
    const host = $('topRoads');
    if (!host || !S.effective) return;
    const top = S.effective.top || [];
    if (!top.length) { host.innerHTML = `<div class="empty-inline">${icon('check', 18)}<span>No open roads to rank right now.</span></div>`; return; }
    host.innerHTML = top.map((id, i) => {
      const e = edges()[id];
      if (!e) return '';
      const lv = S.effective.level[id];
      const pct = Math.round(S.effective.c[id] * 100);
      return `<button class="top-item" data-edge="${id}" type="button" title="Fly to ${esc(e.name)}">
        <span class="top-rank">${i + 1}</span>
        <span class="top-main">
          <span class="top-name">${esc(e.name)}</span>
          <span class="top-sub">${esc(CLASS_LABEL[e.hw] || 'Road')} · ${e.km} km · ${Math.round(SPEEDS[e.hw] * (1 - 0.72 * S.effective.c[id]))} km/h</span>
          <span class="top-bar"><i style="width:${pct}%;background:${levelColor(lv)}"></i></span>
        </span>
        <span class="top-pct" style="color:${levelColor(lv)}">${pct}%</span>
        <span class="top-chev">${icon('right', 15)}</span>
      </button>`;
    }).join('');
  }

  function renderAlerts() {
    const host = $('alerts');
    if (!host) return;
    const list = activeIncidents();
    const cnt = $('alertCount');
    if (cnt) cnt.textContent = list.length ? `${list.length} active` : 'None';
    if (!list.length) {
      host.innerHTML = `<div class="empty-inline">${icon('check', 18)}<span>No incidents. Roads are running normally.</span></div>`;
      return;
    }
    host.innerHTML = list.map(inc => {
      const local = inc.scope === 'local';
      const e = edges()[inc.edgeId];
      let meta = `${Math.round((inc.severity || 0.8) * 100)}% severity · ${local ? 'Only your view' : 'City-wide'}`;
      if (!local && inc.expiresAt) meta += ` · expires ${fmtClock(inc.expiresAt)}`;
      if (inc.note) meta += ` · ${esc(inc.note)}`;
      return `<div class="alert-item">
        <span class="alert-ic ${local ? 'local' : ''}">${icon(INC_ICON[inc.type] || 'warning', 16)}</span>
        <div class="alert-main">
          <div class="alert-title">${esc(INC_LABEL[inc.type] || 'Incident')} · ${esc(e ? e.name : 'Road')}${local ? ' <span class="badge">You</span>' : ''}</div>
          <div class="alert-meta">${meta}${local ? '' : ' · ' + timeAgo(inc.startedAt || Date.now())}</div>
        </div>
        <div class="alert-actions">
          <button type="button" data-act="view" data-edge="${inc.edgeId}" title="Show on map" aria-label="Show on map">${icon('pin', 15)}</button>
          ${local ? `<button type="button" class="alert-text-btn" data-act="remove" data-id="${esc(inc.id)}">Remove</button>` : ''}
        </div>
      </div>`;
    }).join('');
  }

  function renderChart() {
    const svg = $('histChart');
    if (!svg) return;
    const now = Date.now();
    const win = S.histMinutes * 60000;
    const from = now - win;
    const pts = S.history.filter(p => p[0] >= from - 1500).map(p => [p[0], p[1]]);
    if (S.effective && S.online) pts.push([now, S.effective.avg]);
    if (pts.length < 2) {
      svg.innerHTML = `<text x="170" y="62" text-anchor="middle" fill="var(--mute)" font-size="11.5">Gathering live history…</text>`;
      return;
    }
    const W = 340, H = 110, padT = 8, padB = 4;
    const x = t => 1 + ((t - from) / win) * (W - 2);
    const y = v => padT + (1 - clamp(v, 0, 100) / 100) * (H - padT - padB);
    let line = '';
    pts.forEach((p, i) => { line += `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`; });
    const area = `${line}L${x(pts[pts.length - 1][0]).toFixed(1)},${H}L${x(pts[0][0]).toFixed(1)},${H}Z`;
    const grids = [25, 50, 75].map(v => `<line x1="0" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)" stroke-width="1" vector-effect="non-scaling-stroke"/>`).join('');
    const ticks = [0.25, 0.5, 0.75].map(f => `<line x1="${(W * f).toFixed(0)}" x2="${(W * f).toFixed(0)}" y1="0" y2="${H}" stroke="var(--line)" stroke-width="1" stroke-dasharray="2 4" vector-effect="non-scaling-stroke"/>`).join('');
    const last = pts[pts.length - 1];
    svg.innerHTML = `${grids}${ticks}
      <path d="${area}" fill="${ACCENT}" opacity="0.12"/>
      <path d="${line}" fill="none" stroke="${ACCENT}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
      <circle cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="6" fill="${ACCENT}" opacity="0.18"/>
      <circle cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="3" fill="${ACCENT}" stroke="var(--surface-solid)" stroke-width="1.5" vector-effect="non-scaling-stroke"/>`;
  }

  /* ------------------------------------------------------------------ */
  /* Local (per-user) incident simulator                                */
  /* ------------------------------------------------------------------ */
  function addLocalIncident(type, edgeId, severity) {
    if (S.localIncidents.length >= 30) { toast('You already have 30 simulated incidents.', { icon: 'info' }); return; }
    const id = 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    S.localIncidents.push({ id, type, edgeId, severity: clamp(severity || 0.8, 0.1, 1), scope: 'local', startedAt: Date.now() });
    localChanged();
  }
  function removeLocalIncident(id) {
    const i = S.localIncidents.findIndex(x => x.id === id);
    if (i < 0) return;
    const removed = S.localIncidents.splice(i, 1)[0];
    toast(`Removed ${INC_LABEL[removed.type].toLowerCase()} from your view`, { icon: 'check', ms: 2200 });
    localChanged();
  }
  function clearLocalIncidents() {
    if (!S.localIncidents.length) { toast('No simulated incidents to clear.', { icon: 'info', ms: 2000 }); return; }
    S.localIncidents = [];
    localChanged();
    toast('Cleared your simulated incidents', { icon: 'check', ms: 2400 });
  }
  function localChanged() {
    if (!S.traffic) return;
    recomputeEffective();
    MapView.setTraffic(S.effective);
    MapView.setIncidentMarkers(activeIncidents());
    updateLive();
    if (S.tab === 'live') { renderTopRoads(); renderAlerts(); renderChart(); }
    updateLocalList();
    if (window.View3D && View3D.isOpen()) View3D.onTraffic(S.effective);
    if (S.route) {
      const p = getRouteParams();
      S.routeParams = p;
      requestRoute(p, { auto: true, reason: 'local' });
    }
  }
  function updateLocalList() {
    const host = $('localList');
    if (!host) return;
    host.innerHTML = S.localIncidents.map(inc => `<div class="local-item">
      ${icon(INC_ICON[inc.type] || 'warning', 15)}
      <span><b>${esc(INC_LABEL[inc.type])}</b> · ${esc(edgeName(inc.edgeId))}</span>
      <button type="button" data-remove-local="${esc(inc.id)}" aria-label="Remove simulated incident" title="Remove">${icon('close', 14)}</button>
    </div>`).join('');
    if (!host._bound) {
      host._bound = true;
      host.addEventListener('click', e => {
        const b = e.target.closest('[data-remove-local]');
        if (b) removeLocalIncident(b.dataset.removeLocal);
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* Route tab: stops, pickers, fuel form                               */
  /* ------------------------------------------------------------------ */
  const STEP_ICON = { depart: 'depart', straight: 'straight', right: 'turn-right', 'slight-right': 'turn-right', left: 'turn-left', 'slight-left': 'turn-left', uturn: 'uturn', arrive: 'arrive' };

  function placePickerItems() {
    const out = [], seen = new Set();
    const ns = nodes();
    const add = (title, sub, node, ic, search) => {
      const k = title.toLowerCase() + '|' + node;
      if (seen.has(k) || node == null || !ns[node]) return;
      seen.add(k);
      out.push({ title, sub, node, icon: ic, search: (search || title + ' ' + (sub || '')).toLowerCase() });
    };
    (S.network.places || []).forEach(p => add(p.name, (p.kind ? p.kind[0].toUpperCase() + p.kind.slice(1) : 'Place') + ' · Hyderabad', p.node, 'flag'));
    (S.network.localities || []).forEach(l => { if (l[3] === 'locality' || l[3] === 'town') add(l[0], (l[3] === 'town' ? 'Town' : 'Area') + ' · Hyderabad', l[4], 'compass'); });
    ns.forEach((n, i) => add(n[2], (n[3] || 'Junction') + ' · junction', i, 'pin', n[2] + ' ' + (n[3] || '')));
    return out;
  }
  function roadPickerItems() {
    const seen = new Set(), out = [];
    edges().forEach(e => {
      if (!e.name || seen.has(e.name)) return;
      seen.add(e.name);
      out.push({ title: e.name, sub: (CLASS_LABEL[e.hw] || 'Road') + ' · ' + e.km + ' km', edgeId: e.id, icon: 'road', search: e.name.toLowerCase() });
    });
    return out.sort((a, b) => a.title.localeCompare(b.title));
  }

  function currentFuelRequest() {
    const f = S.fuel, raw = String(f.mileage == null ? '' : f.mileage).trim();
    const m = Number(raw), hasMileage = raw !== '' && Number.isFinite(m);
    if (!f.vehicle && !hasMileage) return null;
    const out = { passengers: Number(f.passengers) || 1, ac: !!f.ac, fuelPrice: Number(f.price) || 107 };
    if (hasMileage) out.mileage = clamp(m, 1, 150); else out.vehicle = f.vehicle;
    if (f.calibration) out.calibration = f.calibration;
    return out;
  }
  function getRouteParams() {
    const p = { stops: S.stops.slice() };
    if (S.emergency) p.emergency = true;
    if (S.optimizeOrder && S.stops.length > 3) p.optimizeOrder = true;
    const f = currentFuelRequest();
    if (f) p.fuel = f;
    if (S.localIncidents.length) p.localIncidents = S.localIncidents.map(x => ({ type: x.type, edgeId: x.edgeId, severity: x.severity }));
    return p;
  }
  function saveFuel() {
    store('tr_fuel', JSON.stringify({ vehicle: S.fuel.vehicle, mileage: S.fuel.mileage, passengers: S.fuel.passengers, ac: S.fuel.ac, price: S.fuel.price }));
    store('tr_fuel_cal', S.fuel.calibration || null);
  }
  function updateFuelUI() {
    const st = $('fuelState');
    if (!st) return;
    const on = !!currentFuelRequest();
    st.textContent = on ? 'On' : 'Off';
    st.classList.toggle('on', on);
    const sel = $('fuelVehicle'); if (sel) sel.value = S.fuel.vehicle || '';
    const mEl = $('fuelMileage'); if (mEl && document.activeElement !== mEl) mEl.value = S.fuel.mileage || '';
    const ps = $('fuelPassengers'); if (ps) ps.value = String(Number(S.fuel.passengers) || 1);
    const ac = $('fuelAc'); if (ac) ac.checked = !!S.fuel.ac;
    const pr = $('fuelPrice'); if (pr && document.activeElement !== pr) pr.value = String(S.fuel.price || 107);
    const note = $('calibNote');
    if (note) {
      const c = S.fuel.calibration;
      note.textContent = c ? `Calibrated: fuel use ×${round(c, 2)} (${c > 1 ? '+' : ''}${Math.round((c - 1) * 100)}%).` : 'Enter the km/l you really get, then Apply. We adjust the estimate.';
    }
  }
  const refreshRoute = debounce(() => { if (S.route || S.routeParams) requestRoute(getRouteParams(), { auto: !!S.route }); }, 320);
  function optionsChanged() { refreshRoute(); }
  function stopsChanged() { MapView.setEndpoints(S.stops); renderStops(); if (S.stops.length >= 2) requestRoute(getRouteParams()); }
  function fuelEdited() { saveFuel(); updateFuelUI(); optionsChanged(); }

  function openStopPicker(i) {
    openPicker({
      title: i === 0 ? 'Choose start' : i === S.stops.length - 1 ? 'Choose destination' : `Choose stop ${i}`,
      placeholder: 'Search areas, landmarks or junctions…', items: placePickerItems(),
      onPick: it => {
        S.stops[i] = it.node;
        renderStops(); MapView.setEndpoints(S.stops);
        const n = nodes()[it.node];
        if (n) MapView.flyToPlace(n[0], n[1], 14.2);
        requestRoute(getRouteParams());
      },
    });
  }
  function addStop() {
    if (S.stops.length >= 6) { toast('You can add up to 6 stops.', { icon: 'info' }); return; }
    const a = nodes()[S.stops[0]], b = nodes()[S.stops[S.stops.length - 1]];
    const lat = (a[0] + b[0]) / 2, lng = (a[1] + b[1]) / 2;
    let best = nearestNode(lat, lng), bd = Infinity;
    if (S.stops.includes(best)) {
      const ns = nodes();
      for (let i = 0; i < ns.length; i++) {
        if (S.stops.includes(i)) continue;
        const d = (ns[i][0] - lat) ** 2 + ((ns[i][1] - lng) * 0.954) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
    }
    S.stops.splice(S.stops.length - 1, 0, best);
    renderStops(); MapView.setEndpoints(S.stops);
    requestRoute(getRouteParams());
    openStopPicker(S.stops.length - 2);
  }
  function swapStops() {
    if (S.stops.length < 2) return;
    S.stops.reverse();
    stopsChanged();
  }

  function renderStops() {
    const host = $('stopsList');
    if (!host) return;
    const n = S.stops.length, ns = nodes();
    host.innerHTML = S.stops.map((nodeId, i) => {
      const nd = ns[nodeId] || [];
      const label = i === 0 ? 'Start' : i === n - 1 ? 'Destination' : `Stop ${i}`;
      const dot = i === 0 ? 'start' : i === n - 1 ? 'end' : '';
      return `<div class="stop-row">
        <span class="stop-rail"><span class="stop-dot ${dot}"></span>${i < n - 1 ? '<span class="stop-line"></span>' : ''}</span>
        <button class="stop-pick" type="button" data-stop="${i}"><small>${label}</small><b>${esc(nd[2] || 'Choose place')}</b><span>${esc(nd[3] || 'Junction')}</span></button>
        ${i > 0 && i < n - 1 ? `<button class="stop-remove" type="button" data-remove-stop="${i}" aria-label="Remove stop" title="Remove stop">${icon('close', 15)}</button>` : ''}
      </div>`;
    }).join('');
    const go = $('goBtn');
    if (go) {
      go.classList.toggle('loading', S.routeLoading);
      go.innerHTML = S.routeLoading ? `<span class="btn-spin"></span> Finding route…` : `${icon('route', 17)} Get directions`;
    }
  }

  function renderRouteTab() {
    const vehicles = S.network.vehicles || {};
    const vehOpts = Object.keys(vehicles).map(v => `<option value="${esc(v)}">${esc(v)} · ${vehicles[v]} km/l</option>`).join('');
    const passOpts = [1, 2, 3, 4, 5, 6].map(p => `<option value="${p}">${p}</option>`).join('');
    $('tab-route').innerHTML = `
      <div class="card">
        <div class="stops-list" id="stopsList"></div>
        <div class="chip-row" style="margin-bottom:0">
          <button class="chip-btn" id="stopAdd" type="button">${icon('plus', 14)} Add stop</button>
          <button class="chip-btn" id="stopSwap" type="button">${icon('swap', 14)} Reverse</button>
        </div>
      </div>
      <div class="card opt-card">
        <label class="switch-row"><span class="switch-text"><b>Emergency priority</b><small>Response vehicles pass congestion faster. For ambulances and fire engines.</small></span><input class="switch" type="checkbox" id="optEmergency"></label>
        <label class="switch-row"><span class="switch-text"><b>Optimize stop order</b><small>Reorder 4 to 6 stops to cut total travel time.</small></span><input class="switch" type="checkbox" id="optOrder"></label>
      </div>
      <div class="card fuel-card">
        <button class="fuel-toggle" id="fuelToggle" type="button" aria-expanded="false" aria-controls="fuelBody">
          <span class="sum-left">${icon('fuel', 17)} Fuel &amp; cost estimate <span class="badge">Optional</span></span>
          <span style="display:inline-flex;align-items:center;gap:7px"><span class="fuel-state" id="fuelState">Off</span><span class="chev" id="fuelChev">${icon('down', 15)}</span></span>
        </button>
        <div class="fuel-body" id="fuelBody" hidden>
          <label class="field"><span>Vehicle</span><select id="fuelVehicle"><option value="">Choose a vehicle…</option>${vehOpts}</select></label>
          <div class="two">
            <label class="field"><span>Or your own mileage (km/l)</span><input type="number" id="fuelMileage" min="1" max="150" step="0.5" inputmode="decimal" placeholder="e.g. 15"></label>
            <div class="switch-wrap"><label class="switch-row" style="width:100%"><span class="switch-text"><b>AC on</b><small>Cars only</small></span><input class="switch" type="checkbox" id="fuelAc"></label></div>
          </div>
          <div class="two">
            <label class="field"><span>Passengers</span><select id="fuelPassengers">${passOpts}</select></label>
            <label class="field"><span>Petrol price (₹/litre)</span><input type="number" id="fuelPrice" min="20" max="500" step="1" inputmode="decimal"></label>
          </div>
          <details class="calib" id="calibDetails"><summary>Calibrate to your real mileage</summary>
            <div class="row"><input type="number" id="calibMileage" min="1" max="150" step="0.5" inputmode="decimal" placeholder="Your real km/l" aria-label="Your real mileage in km per litre"><button class="btn soft" id="calibApply" type="button">Apply</button><button class="btn ghost" id="calibReset" type="button">Reset</button></div>
            <p class="hint" id="calibNote" style="margin:0"></p>
          </details>
          <p class="hint" style="margin:9px 0 0">Estimate only. It uses typical mileage and live traffic speed. Real use changes with driving style, fuel type and AC.</p>
        </div>
      </div>
      <button class="btn primary wide big-btn" id="goBtn" type="button">${icon('route', 17)} Get directions</button>
      <div class="route-result" id="routeResult"></div>`;

    $('stopsList').addEventListener('click', e => {
      const rm = e.target.closest('[data-remove-stop]');
      if (rm) { if (S.stops.length > 2) { S.stops.splice(Number(rm.dataset.removeStop), 1); stopsChanged(); } return; }
      const pick = e.target.closest('[data-stop]');
      if (pick) openStopPicker(Number(pick.dataset.stop));
    });
    $('stopAdd').addEventListener('click', addStop);
    $('stopSwap').addEventListener('click', swapStops);
    $('optEmergency').addEventListener('change', e => { S.emergency = e.target.checked; optionsChanged(); });
    $('optOrder').addEventListener('change', e => { S.optimizeOrder = e.target.checked; optionsChanged(); });
    $('goBtn').addEventListener('click', () => requestRoute(getRouteParams()));
    $('fuelToggle').addEventListener('click', () => {
      const b = $('fuelBody'); b.hidden = !b.hidden;
      $('fuelToggle').setAttribute('aria-expanded', String(!b.hidden));
      $('fuelChev').classList.toggle('open', !b.hidden);
    });
    $('fuelVehicle').addEventListener('change', e => { S.fuel.vehicle = e.target.value; if (e.target.value) { S.fuel.mileage = ''; S.fuel.calibration = null; } fuelEdited(); });
    $('fuelMileage').addEventListener('input', e => { const v = e.target.value.trim(); S.fuel.mileage = v; if (v !== '' && Number(v) > 0) { S.fuel.vehicle = ''; S.fuel.calibration = null; } fuelEdited(); });
    $('fuelPassengers').addEventListener('change', e => { S.fuel.passengers = Number(e.target.value) || 1; fuelEdited(); });
    $('fuelPrice').addEventListener('input', e => { S.fuel.price = Number(e.target.value) || 107; fuelEdited(); });
    $('fuelAc').addEventListener('change', e => { S.fuel.ac = e.target.checked; fuelEdited(); });
    $('calibApply').addEventListener('click', () => {
      const actual = Number($('calibMileage').value);
      if (!(actual >= 1 && actual <= 150)) { toast('Enter your real mileage between 1 and 150 km/l.', { icon: 'info' }); return; }
      let rated = null;
      const raw = String(S.fuel.mileage == null ? '' : S.fuel.mileage).trim();
      if (raw !== '' && Number(raw) > 0) rated = Number(raw);
      else if (S.fuel.vehicle) rated = vehicles[S.fuel.vehicle];
      if (!rated) { toast('Choose a vehicle or enter its mileage first.', { icon: 'info' }); return; }
      const factor = clamp(rated / actual, 0.6, 1.6);
      S.fuel.calibration = round(factor, 2);
      fuelEdited();
      toast(`Estimate adjusted by ${factor >= 1 ? '+' : ''}${Math.round((factor - 1) * 100)}%`, { icon: 'check' });
    });
    $('calibReset').addEventListener('click', () => {
      S.fuel.calibration = null; $('calibMileage').value = ''; fuelEdited();
      toast('Calibration removed', { icon: 'check', ms: 2000 });
    });
    const host = $('routeResult');
    host.addEventListener('click', e => {
      const card = e.target.closest('[data-route]');
      if (card) { selectRoute(Number(card.dataset.route)); return; }
      if (e.target.closest('#driveBtn')) { open3D(); return; }
      if (e.target.closest('#stepsToggle')) { S.stepsOpen = !(S.stepsOpen !== false); renderRouteResult(); return; }
      if (e.target.closest('[data-route-retry]')) { requestRoute(getRouteParams()); return; }
      const step = e.target.closest('[data-step]');
      if (step && S.route) {
        const r = S.route.routes[clamp(S.routeIndex, 0, S.route.routes.length - 1)];
        const st = r && r.steps[Number(step.dataset.step)];
        if (st && st.at) { MapView.closePopup(); MapView.focusPoint(st.at[1], st.at[0], 15.5); if (S.mobile) expandSheet('peek'); }
      }
    });
    renderStops();
    updateFuelUI();
    renderRouteResult();
  }

  /* ------------------------------------------------------------------ */
  /* Route request, result and live ETA                                 */
  /* ------------------------------------------------------------------ */
  async function requestRoute(params, opts = {}) {
    if (!params || params.stops.length < 2 || params.stops.some(s => s == null)) return;
    const seq = (S.routeSeq = (S.routeSeq || 0) + 1);
    S.routeLoading = true; S.routeError = null;
    if (opts.auto) { const live = $('etaLive'); if (live) live.classList.add('updating'); }
    else renderRouteResult();
    renderStops();
    try {
      const res = await post('/api/route', params);
      if (seq !== S.routeSeq) return;
      S.route = res; S.routeParams = params; S.routeIndex = 0; S.routeLoading = false;
      S.lastRouteAt = Date.now();
      S.lastRouteCong = S.effective ? Float32Array.from(S.effective.c) : null;
      if (res.optimized && res.stops) S.stops = res.stops.slice();
      renderStops(); MapView.setEndpoints(S.stops); MapView.setRoutes(res.routes, 0);
      renderRouteResult();
      if (!opts.auto) MapView.fitRoute(res.routes[0]);
      if (window.View3D && View3D.isOpen()) View3D.onRoute(res, 0);
      if (opts.open3d) open3DNow();
    } catch (e) {
      if (seq !== S.routeSeq) return;
      S.routeLoading = false; S.route = null; S.routeError = (e && e.message) || 'Could not find a route.';
      MapView.clearRoutes(); renderStops(); renderRouteResult();
    }
  }
  function selectRoute(i) {
    if (!S.route || !S.route.routes[i]) return;
    S.routeIndex = i;
    MapView.setRoutes(S.route.routes, i);
    renderRouteResult();
    if (window.View3D && View3D.isOpen()) View3D.onRoute(S.route, i);
  }
  function checkRouteAuto() {
    if (!S.route || !S.routeParams || !S.effective || S.routeLoading) return;
    const r = S.route.routes[clamp(S.routeIndex, 0, S.route.routes.length - 1)];
    const prev = S.lastRouteCong;
    if (!r || !prev || !prev.length) return;
    let sum = 0, n = 0;
    for (const id of r.edges) { sum += Math.abs((S.effective.c[id] || 0) - (prev[id] || 0)); n++; }
    if (!n || sum / n < 0.035) return;
    if (Date.now() - S.lastRouteAt < 5000) return;
    clearTimeout(S.routeAutoTimer);
    S.routeAutoTimer = setTimeout(() => { if (S.route && S.routeParams && !S.routeLoading) requestRoute(getRouteParams(), { auto: true }); }, 500);
  }

  function renderRouteResult() {
    const host = $('routeResult');
    if (!host) return;
    if (S.routeError) {
      host.innerHTML = `<div class="error-box">${icon('warning', 18)}<div><b>No route found</b><span>${esc(S.routeError)}</span><br><button class="btn soft" type="button" data-route-retry>${icon('refresh', 15)} Try again</button></div></div>`;
      return;
    }
    if (!S.route) {
      host.innerHTML = S.routeLoading
        ? `<div class="skel-card"><span class="skel-line sk w40"></span><span class="skel-line sk w85"></span><span class="skel-line sk w65"></span></div><div class="skel-card"><span class="skel-line sk w65"></span><span class="skel-line sk w40"></span></div>`
        : `<div class="empty-box">${icon('route', 26)}<b>Plan your trip</b><span class="small">Pick a start and destination, then tap Get directions. Routes use live simulated traffic.</span></div>`;
      return;
    }
    const res = S.route, routes = res.routes || [];
    if (!routes.length) { host.innerHTML = `<div class="empty-box">${icon('warning', 24)}<b>No routes</b><span class="small">Change a stop or clear a closure.</span></div>`; return; }
    const idx = clamp(S.routeIndex, 0, routes.length - 1), r = routes[idx], updating = S.routeLoading;
    const fuelReq = res.fuelRequested && !res.fuelAvailable;
    const cards = routes.map((rt, i) => `<button class="route-card ${i === idx ? 'on' : ''}" type="button" data-route="${i}">
        <span class="rc-top"><span class="rc-label">${esc(rt.label)}${i === 0 ? ' · Recommended' : ''}</span><span class="rc-km">${rt.km} km</span><span class="rc-time">${fmtDuration(rt.minutes)}</span></span>
        <span class="rc-summary">${esc(rt.summary || '')}</span>
        ${rt.fuel ? `<span class="rc-fuel">${icon('fuel', 13)} ${rt.fuel.litres} L · ₹${rt.fuel.cost} (est. range ${rt.fuel.rangeLitres[0]}–${rt.fuel.rangeLitres[1]} L)</span>` : i === 0 && res.fuelRequested && rt.delayMinutes === null ? '' : ''}
      </button>`).join('');
    const meta = [];
    if (res.optimized) meta.push(`<span>Stop order optimized${res.savedMinutes ? `: saved <b>${res.savedMinutes} min</b>` : ''}.</span>`);
    if (S.emergency) meta.push('<span><b>Emergency priority</b> is on. Times are lower than normal traffic.</span>');
    if (res.localIncidents) meta.push(`<span><b>${res.localIncidents}</b> simulated incident${res.localIncidents > 1 ? 's' : ''} from your view are included.</span>`);
    if (fuelReq) meta.push('<span>Fuel estimate is off. Choose a vehicle or mileage in <b>Fuel &amp; cost estimate</b> to see it.</span>');
    if (S.routeError === null && S.lastRouteAt) meta.push(`<span>Route calculated at <b>${fmtClock(S.lastRouteAt)}</b>. It recalculates when traffic changes.</span>`);
    const f = r.fuel;
    const fuelBlock = f ? `<div class="route-meta"><span>${icon('fuel', 13)} <b>${f.litres} L</b> estimate (range ${f.rangeLitres[0]}–${f.rangeLitres[1]} L) · <b>₹${f.cost}</b> (range ₹${f.rangeCost[0]}–₹${f.rangeCost[1]})</span><span>${esc(f.label)} · ${f.mileage} km/l${f.calibrated ? ' · calibrated' : ''} · ${f.passengers} rider${f.passengers > 1 ? 's' : ''} · ${f.ac ? (f.acApplied ? 'AC on' : 'AC not applied to two-wheelers') : 'AC off'} · petrol ₹${f.fuelPrice}/L · estimate</span></div>` : '';
    const steps = r.steps || [], showSteps = S.stepsOpen !== false;
    const stepsHtml = showSteps ? `<div class="card steps-card"><div class="steps-list">${steps.map((s, i) => `<button class="step ${s.type === 'arrive' ? 'arrive' : ''}" type="button" data-step="${i}"><span class="step-ic">${icon(STEP_ICON[s.type] || 'straight', 16)}</span><div style="flex:1;min-width:0"><div class="step-text">${esc(s.instruction)}</div><div class="step-meta">${s.type === 'arrive' ? 'Destination' : `${s.km ? s.km + ' km · ' : ''}${s.minutes || 1} min`}</div></div></button>`).join('')}</div></div>` : '';
    host.innerHTML = `<div class="eta-head">
        <div><div class="eta-big">${fmtDuration(r.minutes)}</div><div class="eta-sub">${r.km} km · ${r.delayMinutes > 0 ? `+${r.delayMinutes} min traffic delay` : 'No traffic delay'}${S.emergency ? ' · emergency' : ''}</div></div>
        <span class="eta-live ${updating ? 'updating' : ''}" id="etaLive"><span class="live-dot"></span>${updating ? 'Updating' : 'Live ETA'}</span>
      </div>
      <div class="route-cards">${cards}</div>
      ${fuelBlock}
      <div class="route-meta">${meta.join('')}</div>
      <div class="route-actions"><button class="btn primary" id="driveBtn" type="button">${icon('cube', 17)} Drive in 3D</button><button class="btn ghost" id="stepsToggle" type="button">${icon('layers', 16)} ${showSteps ? 'Hide steps' : `Steps (${steps.length})`}</button></div>
      ${stepsHtml}`;
  }

  /* ------------------------------------------------------------------ */
  /* Map popups: roads, places, incidents                               */
  /* ------------------------------------------------------------------ */
  function fallbackOther(node) {
    const ns = nodes();
    const p = (S.network.places || []).find(x => x.node !== node);
    if (p) return p.node;
    return node === 0 ? Math.min(1, ns.length - 1) : 0;
  }
  function setEndpointFrom(kind, node) {
    if (kind === 'from') {
      const to = S.stops[S.stops.length - 1] !== node ? S.stops[S.stops.length - 1] : (S.stops[0] !== node ? S.stops[0] : fallbackOther(node));
      S.stops = [node, to];
    } else {
      const from = S.stops[0] !== node ? S.stops[0] : (S.stops[S.stops.length - 1] !== node ? S.stops[S.stops.length - 1] : fallbackOther(node));
      S.stops = [from, node];
    }
    clearTimeout(S.routeAutoTimer);
    switchTab('route');
    MapView.setEndpoints(S.stops); renderStops();
    requestRoute(getRouteParams());
  }
  function showPlacePopup(lat, lng, name, sub, node) {
    const nd = nodes()[node] || [];
    const dom = document.createElement('div');
    dom.innerHTML = `<span class="pop-title">${esc(name)}</span><span class="pop-sub">${esc(sub || 'Hyderabad')}</span>
      <div class="pop-row">${icon('pin', 14)}<span>Nearest junction: <b>${esc(nd[2] || 'Junction')}</b>${nd[3] ? ' · ' + esc(nd[3]) : ''}</span></div>
      <div class="pop-actions"><button type="button" class="primary" data-pop="from">Directions from here</button><button type="button" data-pop="to">To here</button></div>`;
    dom.addEventListener('click', e => {
      const b = e.target.closest('[data-pop]');
      if (!b) return;
      MapView.closePopup();
      setEndpointFrom(b.dataset.pop, node);
    });
    MapView.showPopup(lat, lng, dom);
  }
  function showRoadPopup(edgeId, lat, lng) {
    const e = edges()[edgeId];
    if (!e) return;
    const eff = S.effective, lv = eff ? eff.level[edgeId] : 0, c = eff ? (eff.c[edgeId] || 0) : 0;
    const lvl = ['Clear', 'Slow', 'Heavy', 'Closed'][lv];
    const speed = lv === 3 ? 0 : Math.max(5, Math.round((SPEEDS[e.hw] || 45) * (1 - 0.72 * c)));
    const incs = activeIncidents().filter(x => x.edgeId === edgeId);
    const a = nodes()[e.a], b = nodes()[e.b];
    const da = (a[0] - lat) ** 2 + ((a[1] - lng) * 0.954) ** 2, db = (b[0] - lat) ** 2 + ((b[1] - lng) * 0.954) ** 2;
    const node = da <= db ? e.a : e.b;
    const dom = document.createElement('div');
    dom.innerHTML = `<span class="pop-title">${esc(e.name || 'Road')}</span>
      <span class="pop-sub">${esc(CLASS_LABEL[e.hw] || 'Road')}${e.ref ? ' · ' + esc(e.ref) : ''} · ${e.km} km${e.oneway ? ' · one way' : ''}</span>
      <div class="pop-row"><i class="dot level-${lv}"></i><span><b>${lvl}</b> traffic · ${Math.round(c * 100)}% congested${lv === 3 ? '' : ` · ~${speed} km/h`}</span></div>
      ${incs.length ? `<div class="pop-note">${esc(incs.map(x => `${INC_LABEL[x.type] || 'Incident'}${x.note ? ' — ' + x.note : ''}${x.scope === 'local' ? ' (you)' : ''}`).join(' · '))}</div>` : ''}
      <div class="pop-actions"><button type="button" class="primary" data-pop="from">Directions from here</button><button type="button" data-pop="to">To here</button><button type="button" data-pop="sim">Simulate</button></div>`;
    dom.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-pop]');
      if (!btn) return;
      const act = btn.dataset.pop;
      MapView.closePopup();
      if (act === 'sim') openSimulatorFor(edgeId); else setEndpointFrom(act, node);
    });
    MapView.showPopup(lat, lng, dom);
  }
  function showIncidentPopup(inc, lat, lng) {
    const e = edges()[inc.edgeId], local = inc.scope === 'local';
    let meta = `${Math.round((inc.severity || 0.8) * 100)}% severity · ${local ? 'only your view' : 'city-wide'}`;
    if (!local && inc.expiresAt) meta += ` · ends ${fmtClock(inc.expiresAt)}`;
    const dom = document.createElement('div');
    dom.innerHTML = `<span class="pop-title">${esc(INC_LABEL[inc.type] || 'Incident')} · ${esc(e ? e.name : 'Road')}</span>
      <span class="pop-sub">${meta}${inc.note ? ' · ' + esc(inc.note) : ''}</span>
      <div class="pop-actions"><button type="button" class="primary" data-pop="show">Show road</button>${local ? '<button type="button" data-pop="remove">Remove mine</button>' : ''}</div>`;
    dom.addEventListener('click', ev => {
      const b = ev.target.closest('[data-pop]');
      if (!b) return;
      MapView.closePopup();
      if (b.dataset.pop === 'remove') { removeLocalIncident(inc.id); return; }
      focusEdge(inc.edgeId);
    });
    MapView.showPopup(lat, lng, dom);
  }
  function focusEdge(edgeId) {
    if (!edges()[edgeId]) return;
    MapView.flyToEdge(edgeId);
    if (S.mobile) expandSheet('peek');
  }
  function openSimulatorFor(edgeId) {
    S.sim.edgeId = edgeId;
    switchTab('live');
    const body = $('simBody');
    if (body && body.hidden) { body.hidden = false; $('simToggle').setAttribute('aria-expanded', 'true'); $('simChev').classList.add('open'); }
    const btn = $('simRoadBtn');
    if (btn) {
      btn.classList.remove('placeholder');
      btn.querySelector('.sb-name').textContent = edgeName(edgeId);
      btn.querySelector('.sb-ic').innerHTML = icon('road', 17);
    }
    if (S.mobile) expandSheet('mid');
    toast(`Road chosen: ${edgeName(edgeId)}. Pick a type and add it.`, { icon: 'info' });
  }

  /* ------------------------------------------------------------------ */
  /* 3D drive view                                                      */
  /* ------------------------------------------------------------------ */
  function open3D() {
    if (!window.View3D) { toast('The 3D view is not available.', { icon: 'info' }); return; }
    if (S.route && S.route.routes && S.route.routes.length) { open3DNow(); return; }
    toast('Finding a route to drive…', { icon: 'cube', ms: 1800 });
    requestRoute(getRouteParams(), { open3d: true });
  }
  function open3DNow() {
    if (!window.View3D || !S.route) return;
    MapView.setSuspended(true);
    View3D.open({
      route: S.route, routeIndex: S.routeIndex, net: S.network, effective: S.effective, theme: S.theme,
      onClose: () => { MapView.setSuspended(false); MapView.resize(); },
    });
  }

  /* ------------------------------------------------------------------ */
  /* Explore tab                                                        */
  /* ------------------------------------------------------------------ */
  const AREA_CHIPS = ['HITEC City', 'Charminar', 'Secunderabad', 'Gachibowli', 'Ameerpet', 'Kukatpally', 'LB Nagar', 'Mehdipatnam'];
  const placeIcon = kind => /landmark|monument|fort|temple|mosque|museum/i.test(kind || '') ? 'flag' : /market|shop/i.test(kind || '') ? 'pin' : /station|transit/i.test(kind || '') ? 'route' : 'compass';
  function findPlace(name) {
    const q = name.toLowerCase();
    const ps = S.network.places || [];
    const p = ps.find(x => x.name.toLowerCase() === q) || ps.find(x => x.name.toLowerCase().includes(q));
    if (p) return { name: p.name, sub: (p.kind ? p.kind[0].toUpperCase() + p.kind.slice(1) : 'Place') + ' · Hyderabad', lat: p.lat, lon: p.lon, node: p.node };
    const l = (S.network.localities || []).find(x => (x[3] === 'locality' || x[3] === 'town') && x[0].toLowerCase() === q) || (S.network.localities || []).find(x => x[0].toLowerCase() === q);
    if (l) return { name: l[0], sub: 'Area · Hyderabad', lat: l[1], lon: l[2], node: l[4] };
    return null;
  }
  function goToPlace(pl) {
    if (!pl) return;
    const node = pl.node != null ? pl.node : nearestNode(pl.lat, pl.lon);
    MapView.flyToPlace(pl.lat, pl.lon, 15.2);
    MapView.setPlaceMarker(pl.lat, pl.lon, pl.name);
    showPlacePopup(pl.lat, pl.lon, pl.name, pl.sub, node);
    if (S.mobile) expandSheet('peek');
  }
  function renderExploreTab() {
    const places = S.network.places || [];
    const host = $('tab-explore');
    host.innerHTML = `
      <div class="algo-head"><h3>Explore Hyderabad</h3><p class="hint">Tap a landmark or an area to fly there, then see live traffic around it.</p></div>
      <div class="chip-row" id="areaChips">${AREA_CHIPS.map(a => `<button class="chip-btn" type="button" data-area="${esc(a)}">${esc(a)}</button>`).join('')}</div>
      <div class="sec-head"><h3>Popular places</h3><span class="sec-note">${places.length} places</span></div>
      <div class="place-list">${places.map((p, i) => `<button class="place-item" type="button" data-place="${i}"><span class="place-ic">${icon(placeIcon(p.kind), 17)}</span><span class="place-text"><b>${esc(p.name)}</b><small>${esc(p.kind || 'Place')} · Hyderabad</small></span>${icon('right', 15)}</button>`).join('')}</div>
      <div class="tip-card">${icon('info', 16)}<span>Tap any road on the map to see live traffic, speed and incidents. Tap empty ground to see the nearest area.</span></div>`;
    host.addEventListener('click', e => {
      const chip = e.target.closest('[data-area]');
      if (chip) { const pl = findPlace(chip.dataset.area); if (pl) goToPlace(pl); else toast('That area is not in the map data.', { icon: 'info' }); return; }
      const item = e.target.closest('[data-place]');
      if (item) {
        const p = places[Number(item.dataset.place)];
        if (p) goToPlace({ name: p.name, sub: (p.kind ? p.kind[0].toUpperCase() + p.kind.slice(1) : 'Place') + ' · Hyderabad', lat: p.lat, lon: p.lon, node: p.node });
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* Algorithm visualiser                                              */
  /* ------------------------------------------------------------------ */
  const ALGO_SPEEDS = [0.5, 1, 2, 4];
  function updateAlgoButtons() {
    const set = (id, node) => { const b = $(id); if (!b) return; b.querySelector('.sb-name').textContent = nodeName(node); b.classList.remove('placeholder'); };
    set('algoFrom', S.algo.from); set('algoTo', S.algo.to);
  }
  function renderAlgoTab() {
    $('tab-algo').innerHTML = `
      <div class="algo-head"><h3>Dijkstra vs A* visualiser</h3><p class="hint">Watch the min-heap scan real Hyderabad roads, one popped junction at a time. A* adds a straight-line distance hint to reach the goal faster.</p></div>
      <div class="algo-picks">
        <div class="field"><span>From</span><button class="select-btn" id="algoFrom" type="button"><span class="sb-ic">${icon('depart', 16)}</span><span class="sb-name">…</span><span class="sb-hint">${icon('down', 14)}</span></button></div>
        <div class="field"><span>To</span><button class="select-btn" id="algoTo" type="button"><span class="sb-ic">${icon('flag', 16)}</span><span class="sb-name">…</span><span class="sb-hint">${icon('down', 14)}</span></button></div>
      </div>
      <div class="algo-row">
        <div class="seg" id="algoKind"><button type="button" data-kind="dijkstra" class="on">Dijkstra</button><button type="button" data-kind="astar">A*</button></div>
        <button class="btn primary" id="algoRun" type="button">${icon('play', 15)} Run</button>
      </div>
      <div id="algoBody"></div>`;
    const pick = which => openPicker({
      title: which === 'from' ? 'Visualiser start' : 'Visualiser destination', placeholder: 'Search areas, landmarks or junctions…', items: placePickerItems(),
      onPick: it => {
        S.algo[which] = it.node; updateAlgoButtons();
        if (S.algo.result) runAlgo();
        if (which === 'from' && S.tab === 'algo') { const n = nodes()[it.node]; MapView.flyToPlace(n[0], n[1], 12.6); }
      },
    });
    $('algoFrom').addEventListener('click', () => pick('from'));
    $('algoTo').addEventListener('click', () => pick('to'));
    $('algoKind').addEventListener('click', e => {
      const b = e.target.closest('[data-kind]');
      if (!b || b.dataset.kind === S.algo.kind) return;
      S.algo.kind = b.dataset.kind;
      $('algoKind').querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      if (S.algo.result || S.algo.error) runAlgo();
    });
    $('algoRun').addEventListener('click', runAlgo);
    $('algoBody').addEventListener('click', e => {
      if (e.target.closest('[data-algo-retry]')) { runAlgo(); return; }
      if (e.target.closest('#algoPlay')) { if (S.algo.playing) pauseAlgo(); else playAlgo(); return; }
      if (e.target.closest('#algoPrev')) { pauseAlgo(); algoJump(-1); return; }
      if (e.target.closest('#algoNext')) { pauseAlgo(); algoJump(1); return; }
      if (e.target.closest('#algoRestart')) { pauseAlgo(); S.algo.index = 0; updateAlgoStep(); return; }
      if (e.target.closest('#algoSpeed')) {
        const i = ALGO_SPEEDS.indexOf(S.algo.speed);
        S.algo.speed = ALGO_SPEEDS[(i + 1) % ALGO_SPEEDS.length];
        updateAlgoPlayBtn();
        if (S.algo.playing) playAlgo();
        return;
      }
      const rel = e.target.closest('[data-focus-node]');
      if (rel) { const n = nodes()[Number(rel.dataset.focusNode)]; if (n) MapView.focusPoint(n[0], n[1], 13.6); }
    });
    $('algoBody').addEventListener('input', e => {
      if (e.target.id === 'algoSlider') { pauseAlgo(); S.algo.index = Number(e.target.value) || 0; updateAlgoStep(); }
    });
  }
  function algoJump(d) {
    const a = S.algo; if (!a.result || !a.result.steps || !a.result.steps.length) return;
    a.index = clamp(a.index + d, 0, a.result.steps.length - 1);
    updateAlgoStep();
  }
  function drawAlgoDefaults() {
    if (!S.algo._drawn) { S.algo._drawn = true; updateAlgoButtons(); renderAlgoBody(); }
    if (S.algo.result && S.algo.result.steps && S.algo.result.steps.length) MapView.setAlgo(S.algo.result, S.algo.index);
  }
  function renderAlgoBody() {
    const host = $('algoBody');
    if (!host) return;
    const a = S.algo;
    if (a.loading) {
      host.innerHTML = `<div class="skel-card"><span class="skel-line sk w40"></span><span class="skel-line sk w85"></span></div><div class="skel-card"><span class="skel-line sk w65"></span><span class="skel-line sk w40"></span></div>`;
      return;
    }
    if (a.error) {
      host.innerHTML = `<div class="error-box">${icon('warning', 18)}<div><b>Visualiser could not run</b><span>${esc(a.error)}</span><br><button class="btn soft" type="button" data-algo-retry>${icon('refresh', 15)} Try again</button></div></div>`;
      return;
    }
    const res = a.result;
    if (!res) {
      host.innerHTML = `<div class="empty-box">${icon('heap', 28)}<b>Ready to run</b><span class="small">Pick two places and press Run. The map shows visited junctions, the heap and the final path.</span></div>`;
      return;
    }
    if (!res.steps || !res.steps.length) {
      host.innerHTML = `<div class="empty-box">${icon('warning', 26)}<b>No path found</b><span class="small">A closure may cut off one of the places. Clear a closure or pick another place.</span></div>`;
      MapView.setAlgo(res, 0);
      return;
    }
    const n = res.steps.length;
    host.innerHTML = `
      <div class="algo-stats">
        <div class="stat-sm"><b>${res.visited}</b><span>Junctions visited</span></div>
        <div class="stat-sm"><b>${res.found ? fmtDuration(res.minutes) : '—'}</b><span>Travel time</span></div>
        <div class="stat-sm"><b>${res.found ? res.km + ' km' : '—'}</b><span>Distance</span></div>
      </div>
      <div class="card algo-now" id="algoNow"></div>
      <div class="algo-controls">
        <button class="abtn" id="algoPrev" type="button" title="Previous step" aria-label="Previous step">${icon('prev', 15)}</button>
        <button class="abtn play" id="algoPlay" type="button" title="Play" aria-label="Play or pause">${icon('play', 16)}</button>
        <button class="abtn" id="algoNext" type="button" title="Next step" aria-label="Next step">${icon('next', 15)}</button>
        <button class="abtn" id="algoRestart" type="button" title="Restart" aria-label="Restart">${icon('restart', 15)}</button>
        <input type="range" id="algoSlider" min="0" max="${Math.max(0, n - 1)}" step="1" value="${clamp(a.index, 0, n - 1)}" aria-label="Step">
        <span class="algo-step-count" id="algoCount">1 / ${n}</span>
      </div>
      <div class="algo-row" style="margin-top:10px">
        <button class="chip-btn" id="algoSpeed" type="button" title="Playback speed">${icon('bolt', 13)} <span>${a.speed}×</span></button>
        <span class="sec-note" style="margin-left:auto">${n >= 240 ? 'Trace stops at the 240th popped junction' : 'Full trace'}</span>
      </div>
      <div class="sec-head"><h3>Min-heap priority queue</h3><span class="sec-note" id="algoHeapNote"></span></div>
      <div class="card heap-card" id="algoHeap"></div>
      <div class="sec-head"><h3>Relaxed neighbours</h3><span class="sec-note">edges from this junction</span></div>
      <div class="card" id="algoRelax"></div>
      <div class="sec-head"><h3>Compared with the other algorithm</h3></div>
      <div class="card" id="algoCompare"></div>`;
    a.index = clamp(a.index, 0, n - 1);
    updateAlgoStep();
  }
  function updateAlgoStep() {
    const a = S.algo, res = a.result;
    if (!res || !res.steps || !res.steps.length) return;
    const n = res.steps.length;
    a.index = clamp(a.index, 0, n - 1);
    const i = a.index, st = res.steps[i];
    MapView.setAlgo(res, i);
    const now = $('algoNow');
    if (!now) return;
    const relax = st.relax || [], pushed = relax.filter(r => r[3]).length;
    now.innerHTML = `<div class="now-title"><span class="dot-mark"></span>${st.done ? 'Destination reached' : 'Popped'} ${esc(nodeName(st.u))}</div>
      <p>${st.done ? `The shortest path to <b>${esc(nodeName(st.u))}</b> is final.` : `Smallest key in the heap: <b>${st.key}</b>${a.kind === 'astar' ? ` (g = ${st.g} + straight-line estimate)` : ` (g = ${st.g} min from the start)`}.`} ${relax.length ? `Checked <b>${relax.length}</b> neighbour${relax.length > 1 ? 's' : ''}; improved <b>${pushed}</b>.` : 'No open neighbours to check.'}</p>`;
    const slider = $('algoSlider');
    if (slider && document.activeElement !== slider) slider.value = String(i);
    const cnt = $('algoCount'); if (cnt) cnt.textContent = `${i + 1} / ${n}`;
    const heapHost = $('algoHeap'), note = $('algoHeapNote');
    if (note) note.textContent = `size ${st.heapSize}${st.heapSize > (st.heap || []).length ? ` · top ${(st.heap || []).length} shown` : ''}`;
    const heap = st.heap || [];
    if (heapHost) {
      heapHost.innerHTML = heap.length
        ? `<div class="heap-tree">${[heap.slice(0, 1), heap.slice(1, 3), heap.slice(3, 7), heap.slice(7, 12)].filter(l => l.length).map((lv, li) => `<div class="heap-level">${lv.map(([node, key], k) => `<span class="heap-chip ${li === 0 && k === 0 ? 'min' : ''}"><b>${esc(nodeName(node))}</b><i>${key}</i></span>`).join('')}</div>`).join('')}</div>${st.heapSize > heap.length ? `<div class="heap-more">+${st.heapSize - heap.length} more in the heap</div>` : ''}`
        : `<div class="empty-inline">${icon('check', 17)}<span>Heap is empty.</span></div>`;
    }
    const rl = $('algoRelax');
    if (rl) rl.innerHTML = relax.length
      ? `<div class="relax-list">${relax.slice(0, 14).map(([v, edgeId, nd, wasPushed]) => `<div class="relax-row"><span class="tag ${wasPushed ? 'push' : ''}">${wasPushed ? 'push' : 'skip'}</span><b>${esc(nodeName(v))}</b><span>via ${esc(edgeName(edgeId))} → ${nd} min</span></div>`).join('')}${relax.length > 14 ? `<div class="heap-more">+${relax.length - 14} more</div>` : ''}</div>`
      : `<div class="empty-inline">${icon('info', 17)}<span>No neighbours to relax.</span></div>`;
    const cmp = $('algoCompare');
    if (cmp) {
      const c = res.comparison || {}, dv = c.dijkstraVisited || 0, av = c.astarVisited || 0;
      const bestD = dv <= av, bestA = av < dv;
      const ms = v => v == null ? '—' : v + ' ms';
      cmp.innerHTML = `<div class="compare-table">
        <div class="compare-row ${bestD ? 'best' : ''}"><span>Dijkstra · junctions visited</span><b>${dv}${bestD ? ' · best' : ''}</b></div>
        <div class="compare-row ${bestA ? 'best' : ''}"><span>A* · junctions visited</span><b>${av}${bestA ? ' · best' : ''}</b></div>
        <div class="compare-row"><span>Dijkstra · search time</span><b>${ms(c.dijkstraMs)}</b></div>
        <div class="compare-row"><span>A* · search time</span><b>${ms(c.astarMs)}</b></div>
      </div><p class="hint" style="margin:8px 0 0">A* uses straight-line distance to the goal as a heuristic, so it checks fewer junctions. Run each algorithm once to fill both times. Both find the same fastest route.</p>`;
    }
    updateAlgoPlayBtn();
  }
  function updateAlgoPlayBtn() {
    const b = $('algoPlay');
    if (b) b.innerHTML = icon(S.algo.playing ? 'pause' : 'play', 16);
    const sp = document.querySelector('#algoSpeed span');
    if (sp) sp.textContent = S.algo.speed + '×';
  }
  function pauseAlgo() {
    const a = S.algo;
    a.playing = false;
    if (a.timer) { clearInterval(a.timer); a.timer = null; }
    updateAlgoPlayBtn();
  }
  function playAlgo() {
    const a = S.algo, res = a.result;
    if (!res || !res.steps || res.steps.length < 2) return;
    pauseAlgo();
    if (a.index >= res.steps.length - 1) { a.index = 0; updateAlgoStep(); }
    a.playing = true;
    a.timer = setInterval(() => {
      if (!S.algo.playing || !S.algo.result) return;
      const last = S.algo.result.steps.length - 1;
      if (S.algo.index >= last) { pauseAlgo(); return; }
      S.algo.index++;
      updateAlgoStep();
      if (S.algo.index >= last) pauseAlgo();
    }, Math.max(60, Math.round(650 / (a.speed || 2))));
    updateAlgoPlayBtn();
  }
  async function runAlgo() {
    const a = S.algo;
    if (a.from === a.to) { toast('Pick two different places for the visualiser.', { icon: 'info' }); return; }
    pauseAlgo();
    a.loading = true; a.error = null;
    renderAlgoBody();
    const seq = (a.seq = (a.seq || 0) + 1);
    try {
      const body = { from: a.from, to: a.to, algorithm: a.kind };
      if (S.localIncidents.length) body.localIncidents = S.localIncidents.map(x => ({ type: x.type, edgeId: x.edgeId, severity: x.severity }));
      const res = await post('/api/visualise', body);
      if (seq !== a.seq) return;
      a.result = res; a.index = 0; a.loading = false;
      renderAlgoBody();
      if (res.path && res.path.length > 1) MapView.fitRoute({ shape: res.path });
    } catch (e) {
      if (seq !== a.seq) return;
      a.loading = false; a.error = (e && e.message) || 'Could not run the visualiser.'; a.result = null;
      renderAlgoBody();
    }
  }

  /* ------------------------------------------------------------------ */
  /* Search                                                             */
  /* ------------------------------------------------------------------ */
  function wireSearch() {
    const input = $('searchInput'), clearBtn = $('searchClear'), res = $('searchResults');
    $('searchIcon').innerHTML = icon('search', 18);
    clearBtn.innerHTML = icon('close', 15);
    let timer = null, seq = 0;
    const highlight = () => {
      res.querySelectorAll('.sr-item').forEach((el, i) => el.classList.toggle('active', i === S.searchActive));
      const act = res.querySelector('.sr-item.active');
      if (act && act.scrollIntoView) act.scrollIntoView({ block: 'nearest' });
    };
    const renderItems = (items, note) => {
      S.searchResults = items;
      S.searchActive = -1;
      res.hidden = false;
      if (!items.length) { res.innerHTML = `<div class="sr-foot">${esc(note || 'No matches in Hyderabad. Try an area like Gachibowli or a road like Inner Ring Road.')}</div>`; return; }
      res.innerHTML = items.map((r, i) => `<button class="sr-item" type="button" data-sr="${i}">
        <span class="sr-ic">${icon(r.edgeId != null ? 'road' : r.kind === 'place' ? 'flag' : 'pin', 16)}</span>
        <span class="sr-text"><b>${esc(r.name)}</b><small>${esc(r.detail || 'Hyderabad')}</small></span>
        <span class="sr-src">${r.edgeId != null ? 'Road' : r.source === 'nominatim' ? 'OSM' : 'Local'}</span>
      </button>`).join('') + (note ? `<div class="sr-foot">${esc(note)}</div>` : '');
    };
    const doSearch = async q => {
      const my = ++seq;
      res.hidden = false;
      res.innerHTML = `<div class="sr-skel"><i class="sk"></i><div><span class="sk" style="width:62%"></span><span class="sk" style="width:38%"></span></div></div><div class="sr-skel"><i class="sk"></i><div><span class="sk" style="width:52%"></span><span class="sk" style="width:30%"></span></div></div>`;
      S.searchResults = [];
      try {
        const d = await api('/api/search?q=' + encodeURIComponent(q));
        if (my !== seq) return;
        const items = (d && d.results) || [];
        renderItems(items, d && d.remoteError && !items.length ? 'Online place search is not reachable right now. Local roads and areas still work.' : '');
      } catch (e) {
        if (my !== seq) return;
        renderItems([], 'Search is not available. Check your connection and try again.');
      }
    };
    const pick = r => {
      res.hidden = true; S.searchActive = -1;
      input.value = r.name; clearBtn.hidden = false; input.blur();
      const node = r.node != null ? r.node : nearestNode(r.lat, r.lon);
      if (r.edgeId != null) {
        MapView.flyToPlace(r.lat, r.lon, 15.4);
        MapView.setPlaceMarker(r.lat, r.lon, r.name);
        showRoadPopup(r.edgeId, r.lat, r.lon);
      } else {
        MapView.flyToPlace(r.lat, r.lon, 15.2);
        MapView.setPlaceMarker(r.lat, r.lon, r.name);
        showPlacePopup(r.lat, r.lon, r.name, r.detail || 'Hyderabad', node);
      }
      if (S.mobile) expandSheet('peek');
    };
    input.addEventListener('input', () => {
      clearBtn.hidden = !input.value; S.searchActive = -1;
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) { res.hidden = true; S.searchResults = []; seq++; return; }
      timer = setTimeout(() => doSearch(q), 180);
    });
    input.addEventListener('focus', () => { if (input.value.trim().length >= 2) { doSearch(input.value.trim()); } });
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') { res.hidden = true; input.blur(); return; }
      if (res.hidden || !S.searchResults.length) {
        if (e.key === 'Enter' && input.value.trim().length >= 2) { e.preventDefault(); doSearch(input.value.trim()); }
        return;
      }
      if (e.key === 'ArrowDown') { e.preventDefault(); S.searchActive = (S.searchActive + 1) % S.searchResults.length; highlight(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); S.searchActive = (S.searchActive - 1 + S.searchResults.length) % S.searchResults.length; highlight(); }
      else if (e.key === 'Enter') { e.preventDefault(); const it = S.searchResults[S.searchActive >= 0 ? S.searchActive : 0]; if (it) pick(it); }
    });
    clearBtn.addEventListener('click', () => { input.value = ''; clearBtn.hidden = true; res.hidden = true; S.searchResults = []; seq++; input.focus(); });
    res.addEventListener('click', e => {
      const b = e.target.closest('[data-sr]');
      if (b) { const it = S.searchResults[Number(b.dataset.sr)]; if (it) pick(it); }
    });
    document.addEventListener('click', e => { if (!e.target.closest('#searchShell')) res.hidden = true; });
  }

  /* ------------------------------------------------------------------ */
  /* Mobile bottom sheet and map padding                                */
  /* ------------------------------------------------------------------ */
  const SHEET = { peek: 172, mid: 0.46, full: 0.88 };
  function sheetPx(state) {
    const h = window.innerHeight, s = state || S.sheet || 'peek';
    if (s === 'full') return Math.round(h * SHEET.full);
    if (s === 'mid') return Math.round(h * SHEET.mid);
    return Math.min(SHEET.peek, Math.round(h * 0.3));
  }
  function setSheet(state) {
    if (!S.mobile) return;
    S.sheet = state || 'mid';
    const px = sheetPx(S.sheet);
    const root = document.documentElement;
    root.style.setProperty('--sheet-vis', px + 'px');
    root.style.setProperty('--sheet-cover', px + 'px');
  }
  function expandSheet(state) { if (S.mobile) setSheet(state || 'mid'); }
  function updateMobileFlag() {
    const m = window.innerWidth <= 800, root = document.documentElement;
    const was = !!S.mobile;
    S.mobile = m;
    if (!m) {
      root.style.setProperty('--sheet-vis', '0px'); root.style.setProperty('--sheet-cover', '0px');
      const p = $('panel'); if (p) p.classList.remove('dragging');
    } else if (!was || S.sheet) setSheet(S.sheet || 'peek');
  }
  function wireSheet() {
    const handle = $('sheetHandle'), panel = $('panel');
    if (!handle || !panel) return;
    let drag = null, moved = false;
    const apply = px => {
      document.documentElement.style.setProperty('--sheet-vis', px + 'px');
      document.documentElement.style.setProperty('--sheet-cover', px + 'px');
    };
    handle.addEventListener('pointerdown', e => {
      if (!S.mobile) return;
      drag = { startY: e.clientY, startPx: sheetPx(), lastY: e.clientY, lastT: performance.now(), v: 0, px: null };
      moved = false;
      panel.classList.add('dragging');
      try { handle.setPointerCapture(e.pointerId); } catch {}
      e.preventDefault();
    });
    handle.addEventListener('pointermove', e => {
      if (!drag) return;
      const dy = e.clientY - drag.startY;
      if (Math.abs(dy) > 4) moved = true;
      const h = window.innerHeight;
      const px = clamp(drag.startPx - dy, Math.min(SHEET.peek, Math.round(h * 0.3)), Math.round(h * SHEET.full));
      drag.px = px;
      const now = performance.now();
      drag.v = (drag.lastY - e.clientY) / Math.max(1, now - drag.lastT);
      drag.lastY = e.clientY; drag.lastT = now;
      apply(px);
    });
    const end = () => {
      if (!drag) return;
      const d = drag; drag = null;
      panel.classList.remove('dragging');
      if (!moved) { setSheet(S.sheet === 'peek' ? 'mid' : 'peek'); return; }
      const h = window.innerHeight, px = d.px == null ? d.startPx : d.px;
      let target;
      if (Math.abs(d.v) > 0.6) target = d.v > 0 ? (px > h * 0.56 ? 'mid' : 'peek') : (px > h * 0.6 ? 'full' : 'mid');
      else target = [['peek', sheetPx('peek')], ['mid', sheetPx('mid')], ['full', sheetPx('full')]].reduce((a, b) => Math.abs(b[1] - px) < Math.abs(a[1] - px) ? b : a)[0];
      setSheet(target);
    };
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  }
  function getPadding(extra) {
    const h = window.innerHeight;
    let base;
    if (S.mobile) {
      const top = 76;
      let bottom = Math.min(sheetPx(S.sheet), Math.max(60, h - top - 150));
      base = { top, bottom: bottom + 24, left: 16, right: 58 };
    } else base = { top: 88, bottom: 56, left: 430, right: 64 };
    return extra ? { top: base.top + (extra.top || 0), bottom: base.bottom + (extra.bottom || 0), left: base.left + (extra.left || 0), right: base.right + (extra.right || 0) } : base;
  }

  /* ------------------------------------------------------------------ */
  /* Controls, boot                                                     */
  /* ------------------------------------------------------------------ */
  function wireControls() {
    $('zoomIn').addEventListener('click', () => MapView.map && MapView.map.zoomIn({ duration: 220 }));
    $('zoomOut').addEventListener('click', () => MapView.map && MapView.map.zoomOut({ duration: 220 }));
    $('fitBtn').addEventListener('click', () => { MapView.closePopup(); MapView.fitCity(); if (S.mobile) expandSheet('peek'); });
    $('open3dBtn').addEventListener('click', open3D);
    $('themeBtn').innerHTML = icon(S.theme === 'dark' ? 'sun' : 'moon', 19);
    $('themeBtn').title = S.theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
    $('themeBtn').addEventListener('click', () => applyTheme(S.theme === 'dark' ? 'light' : 'dark'));
    window.addEventListener('resize', debounce(() => { updateMobileFlag(); MapView.resize(); if (S.tab === 'live') renderChart(); }, 140));
    window.addEventListener('online', restartSSE);
    window.addEventListener('offline', () => setOnline(false));
    document.addEventListener('keydown', e => {
      if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '')) {
        e.preventDefault(); $('searchInput').focus();
      }
    });
  }
  function setDefaultStops() {
    const ps = S.network.places || [], ns = nodes();
    const find = names => { for (const nm of names) { const p = ps.find(x => x.name.toLowerCase().includes(nm)); if (p) return p.node; } return null; };
    let a = find(['charminar', 'golconda', 'koti']), b = find(['hitec', 'gachibowli', 'madhapur']);
    if (a == null) a = 0;
    if (b == null || b === a) b = a === 0 ? Math.min(1, ns.length - 1) : 0;
    S.stops = [a, b];
    S.algo.from = a; S.algo.to = b;
    S.algo._drawn = false;
  }
  function hideBoot() {
    const ov = $('bootOverlay');
    if (!ov) return;
    ov.classList.add('hide');
    setTimeout(() => { const o = $('bootOverlay'); if (o) o.remove(); }, 420);
  }
  function bootFail(err) {
    console.error('Boot failed:', err);
    const card = $('bootCard');
    if (!card) return;
    card.classList.add('error');
    card.innerHTML = `<b>The app could not load</b><span>${esc((err && err.message) || 'Check your connection and reload the page.')}</span><button class="btn primary" type="button" id="bootRetry">Reload</button>`;
    const b = $('bootRetry');
    if (b) b.addEventListener('click', () => location.reload());
  }
  async function boot() {
    updateMobileFlag();
    wireSheet();
    $('open3dBtn').innerHTML = icon('cube', 19);
    $('zoomIn').innerHTML = icon('plus', 20);
    $('zoomOut').innerHTML = icon('minus', 20);
    $('fitBtn').innerHTML = icon('locate', 19);
    try { const saved = JSON.parse(store('tr_fuel') || 'null'); if (saved && typeof saved === 'object') S.fuel = { ...S.fuel, ...saved, calibration: null }; } catch {}
    try { const cal = Number(store('tr_fuel_cal')); if (cal >= 0.6 && cal <= 1.6) S.fuel.calibration = cal; } catch {}
    try {
      const net = await api('/api/network');
      if (!net || !Array.isArray(net.edges) || !net.edges.length) throw new Error('The road network did not load.');
      S.network = net;
      setDefaultStops();
      renderTabs();
      renderRouteTab();
      renderExploreTab();
      renderAlgoTab();
      wireSearch();
      wireControls();
      renderLiveTab();
      const handlers = {
        getPadding,
        onReady: () => {
          hideBoot();
          S.booted = true;
          MapView.setEndpoints(S.stops);
          if (S.mobile) setSheet(S.sheet || 'peek');
        },
        onRoadClick: (edgeId, lat, lng) => showRoadPopup(edgeId, lat, lng),
        onMapClick: (lat, lng) => {
          const node = nearestNode(lat, lng);
          const area = nearestLocality(lat, lng, 2.5) || nodeName(node);
          const hint = (nodes()[node] && nodes()[node][3]) || '';
          showPlacePopup(lat, lng, area, `${nodeName(node)} · junction${hint ? ' · ' + hint : ''}`, node);
        },
        onSelectRoute: i => selectRoute(i),
        onIncidentClick: (inc, lat, lng) => showIncidentPopup(inc, lat, lng),
      };
      Promise.resolve()
        .then(() => MapView.init('map', net, S.theme, handlers))
        .catch(bootFail);
      setTimeout(() => {
        const ov = $('bootOverlay');
        if (ov && !ov.querySelector('.boot-card.error')) { hideBoot(); toast('Map tiles are slow to load. The app is still working.', { icon: 'info' }); }
      }, 9000);
      connectSSE();
      fetchHistory(S.histMinutes);
      setInterval(updateClockUI, 1000);
      updateClockUI();
    } catch (e) { bootFail(e); }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
