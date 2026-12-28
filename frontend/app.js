const $ = id => document.getElementById(id);
const el = (tag, text, cls) => Object.assign(document.createElement(tag), { textContent: text || '', className: cls || '' });
const map = L.map('map', { zoomControl: false }).setView([17.42, 78.46], 12);
L.control.zoom({ position: 'bottomright' }).addTo(map);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors' }).addTo(map);
const roads = L.layerGroup().addTo(map), paths = L.layerGroup().addTo(map), marks = L.layerGroup().addTo(map), pins = L.layerGroup().addTo(map);
let data, last, timer, chosen = 0, stops = [0, 10];
const events = { accidents: [], closed: [] };
const PLACES = [['Charminar',17.3616,78.4747],['Golconda Fort',17.3833,78.4011],['Hussain Sagar',17.4239,78.4738],
  ['Birla Mandir',17.4062,78.4691],['Salar Jung Museum',17.3714,78.4804],['Inorbit Mall',17.4346,78.3866],
  ['Secunderabad Station',17.4337,78.5016],['KBR Park',17.4200,78.4230]];
const name = i => data.nodes[i][0];
const pos = i => [data.nodes[i][1], data.nodes[i][2]];
const road = e => name(e.a) + ' – ' + name(e.b);
let shapes = {}; try { shapes = JSON.parse(localStorage.getItem('shapes')) || {}; } catch {}
const shape = i => shapes[i] || [pos(data.edges[i].a), pos(data.edges[i].b)];

// Real road shapes for drawing only, fetched slowly and cached. Straight lines if unavailable
async function loadShapes() {
  for (const e of data.edges) {
    if (shapes[e.id]) continue;
    try {
      const [a, b] = [pos(e.a), pos(e.b)];
      const r = await fetch(`https://router.project-osrm.org/route/v1/driving/${a[1]},${a[0]};${b[1]},${b[0]}?overview=full&geometries=geojson`);
      shapes[e.id] = (await r.json()).routes[0].geometry.coordinates.map(c => [c[1], c[0]]);
      localStorage.setItem('shapes', JSON.stringify(shapes));
      drawRoads(); drawRoutes();
    } catch { return; }
    await new Promise(ok => setTimeout(ok, 1100));
  }
}
async function call(path, body) {
  const r = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || 'Server error');
  return j;
}
function nearest(lat, lng) {
  let best = 0, d = Infinity;
  data.nodes.forEach((n, i) => { const m = map.distance([lat, lng], pos(i)); if (m < d) { d = m; best = i; } });
  return [best, d / 1000];
}
function renderStops() {
  $('stops').textContent = '';
  stops.forEach((v, k) => {
    const row = el('div', '', 'row'), s = el('select');
    row.append(el('b', k === 0 ? '🟢' : k === stops.length - 1 ? '🏁' : '🟠'), s);
    data.nodes.forEach((n, i) => s.add(new Option(n[0], i)));
    s.value = v; s.onchange = () => stops[k] = +s.value;
    if (stops.length > 2) { const x = el('button', '✕'); x.onclick = () => { stops.splice(k, 1); renderStops(); }; row.append(x); }
    $('stops').append(row);
  });
}
function tab(id) {
  document.querySelectorAll('.pane,.tabs button').forEach(x => x.classList.toggle('on', x.id === id || x.dataset.tab === id));
}
function explore(lat, lng, title) {
  if (!data) return;
  const [n, far] = nearest(lat, lng), box = el('div');
  box.append(el('b', title), el('div', `Nearest junction: ${name(n)} (${far.toFixed(1)} km)`));
  [['Start here', () => stops[0] = n], ['Go here', () => stops[stops.length - 1] = n],
   ['Add stop', () => { if (stops.length < 8) stops.splice(-1, 0, n); }]].forEach(([label, act]) => {
    const b = el('button', label);
    b.onclick = () => { act(); renderStops(); tab('dir'); map.closePopup(); };
    box.append(b);
  });
  pins.clearLayers();
  map.flyTo([lat, lng], 14);
  L.marker([lat, lng]).addTo(pins).bindPopup(box).openPopup();
}
function drawRoads() {
  if (!data) return;
  roads.clearLayers();
  data.edges.forEach(e => {
    const c = data.traffic[e.id], closed = events.closed.includes(e.id), acc = events.accidents.includes(e.id);
    L.polyline(shape(e.id), { weight: 5, opacity: .75, bubblingMouseEvents: false, dashArray: closed || acc ? '6 9' : null,
      color: closed ? '#667' : c > .6 ? '#d93025' : c > .35 ? '#f29900' : '#188038' })
      .bindTooltip(`${road(e)}: ${closed ? 'closed' : acc ? 'accident' : Math.round(c * 100) + '% congested'}`, { sticky: true })
      .on('click', () => toggle(e.id)).addTo(roads);
  });
}
function drawRoutes() {
  paths.clearLayers();
  if (!last) return;
  const all = [last.dijkstra, ...last.alternatives];
  all.map((r, i) => i).sort(a => a === chosen ? 1 : -1).forEach(i => all[i].edges.forEach(id =>
    L.polyline(shape(id), { color: i === chosen ? '#1a73e8' : '#8e7cc3', weight: i === chosen ? 10 : 6, opacity: .8, interactive: false }).addTo(paths)));
}
async function refresh() {
  try {
    const first = !data;
    data = await call('/api/map', events);
    if (first) {
      renderStops();
      Object.keys(data.vehicles).forEach(v => $('vehicles').append(new Option(v)));
      data.nodes.forEach((n, i) => L.circleMarker(pos(i), { radius: 7, fillOpacity: 1, fillColor: '#fff', bubblingMouseEvents: false })
        .bindTooltip(n[0]).on('click', () => explore(...pos(i), n[0])).addTo(map));
      $('result').textContent = 'Pick your places and vehicle, then get directions.';
      loadShapes();
    }
    drawRoads();
    showStats();
    if (last) showRoutes();
    $('top').textContent = '';
    data.top.forEach(i => $('top').append(el('div', `${road(data.edges[i])}: ${Math.round(data.traffic[i] * 100)}% congested`, 'card')));
  } catch { if (!data) $('result').textContent = 'Cannot reach the server. Retrying…'; }
}
const trend = [];
function showStats() {
  const t = data.traffic.map((c, i) => events.closed.includes(i) ? null : c).filter(c => c !== null);
  const avg = Math.round(t.reduce((a, b) => a + b, 0) / (t.length || 1) * 100);
  trend.push(avg); if (trend.length > 30) trend.shift();
  const points = trend.map((v, i) => `${i * 10},${60 - v * 0.6}`).join(' ');
  $('stats').innerHTML = `<div class="card"><div class="big">🔴 LIVE · ${avg}% average congestion</div>
    <div>Updated ${new Date().toLocaleTimeString()}</div>
    <svg viewBox="0 0 290 60" width="100%"><polyline points="${points}" fill="none" stroke="#1a73e8" stroke-width="3"/></svg>
    <div>🟢 ${t.filter(c => c <= .35).length} clear · 🟠 ${t.filter(c => c > .35 && c <= .6).length} slow · 🔴 ${t.filter(c => c > .6).length} heavy</div>
    <div>⚠️ ${events.accidents.length} accidents · ⛔ ${events.closed.length} closed roads</div></div>`;
}
async function toggle(id) {
  const a = events.accidents.indexOf(id), c = events.closed.indexOf(id);
  if (a >= 0) { events.accidents.splice(a, 1); events.closed.push(id); }
  else if (c >= 0) events.closed.splice(c, 1);
  else events.accidents.push(id);
  await refresh();
  if (last) find();
}
function showRoutes() {
  $('result').textContent = '';
  [last.dijkstra, ...last.alternatives].forEach((r, i) => {
    const card = el('div', '', 'card route' + (i === chosen ? ' on' : ''));
    card.append(el('div', `${Math.round(r.minutes)} min · ${r.km.toFixed(1)} km`, 'big'),
      el('b', i ? 'Alternate ' + i : 'Fastest route'), el('div', r.nodes.map(name).join(' → '), 'mute'),
      el('div', $('vehicle').value || $('mileage').value ? fuelLine(r) : ''));
    card.onclick = () => { chosen = i; showRoutes(); drawRoutes(); };
    $('result').append(card);
  });
  $('result').append(el('p', `Junctions visited: Dijkstra ${last.dijkstra.visited}, A* ${last.astar.visited}. Fuel prediction is optional.`, 'mute'));
}
async function find() {
  if (!data) return;
  clearInterval(timer); marks.clearLayers(); $('heap').textContent = '';
  try {
    last = await call('/api/route', { ...events, stops, vehicle: $('vehicle').value, mileage: $('mileage').value || ($('vehicle').value ? '' : 15), emergency: $('emergency').checked });
    chosen = 0; showRoutes(); drawRoutes();
    map.fitBounds(last.dijkstra.edges.flatMap(shape), { padding: [50, 50] });
  } catch (e) { last = null; drawRoutes(); $('result').textContent = e.message; }
}
function play() {
  if (!last) { $('heap').textContent = 'Get directions first.'; return; }
  clearInterval(timer); marks.clearLayers();
  const steps = last[$('kind').value].steps;
  let i = 0;
  timer = setInterval(() => {
    const s = steps[i++];
    if (!s) return clearInterval(timer);
    L.circleMarker(pos(s.node), { radius: 14, color: '#e91e63' }).addTo(marks);
    const card = el('div', '', 'card');
    card.append(el('b', `Step ${i}: popped ${name(s.node)} (${s.key} min)`), el('div', 'Heap array:'),
      ...s.heap.map((h, k) => el('div', `[${k}] ${name(h[0])} ${h[1]}`)));
    $('heap').textContent = ''; $('heap').append(card);
  }, 1200);
}
PLACES.forEach(([n, a, b]) => { const x = el('button', n); x.onclick = () => explore(a, b, n); $('places').append(x); });
document.querySelectorAll('.tabs button').forEach(b => b.onclick = () => tab(b.dataset.tab));
$('searchForm').onsubmit = async ev => {
  ev.preventDefault();
  $('found').textContent = 'Searching…';
  try {
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=4&viewbox=78.25,17.55,78.65,17.30&bounded=1&q=' + encodeURIComponent($('q').value));
    const list = await r.json();
    $('found').textContent = list.length ? '' : 'No place found in Hyderabad.';
    list.forEach(p => {
      const b = el('button', p.display_name.split(',').slice(0, 3).join(','), 'wide');
      b.onclick = () => { $('found').textContent = ''; explore(+p.lat, +p.lon, p.display_name.split(',')[0]); };
      $('found').append(b);
    });
  } catch { $('found').textContent = 'Search is unavailable. Try again shortly.'; }
};
map.on('click', e => explore(e.latlng.lat, e.latlng.lng, 'Dropped pin'));
$('go').onclick = find;
$('play').onclick = play;
$('add').onclick = () => { if (data && stops.length < 8) { stops.push(8); renderStops(); } };
$('swap').onclick = () => { if (data) { stops.reverse(); renderStops(); } };
$('locate').onclick = () => navigator.geolocation ? navigator.geolocation.getCurrentPosition(
  p => explore(p.coords.latitude, p.coords.longitude, 'You are here'), () => $('result').textContent = 'Location permission was not given.')
  : $('result').textContent = 'Location is not supported.';
$('reset').onclick = async () => { events.accidents = []; events.closed = []; await refresh(); if (last) find(); };
if (location.hash) tab(location.hash.slice(1));
refresh();
setInterval(refresh, 5000);
