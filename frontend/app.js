const $ = id => document.getElementById(id);
const map = L.map('map').setView([17.42, 78.46], 12);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors' }).addTo(map);
const roads = L.layerGroup().addTo(map), paths = L.layerGroup().addTo(map), marks = L.layerGroup().addTo(map);
let data, last, timer;
const events = { accidents: [], closed: [] };
const name = i => data.nodes[i][0];
const pos = i => [data.nodes[i][1], data.nodes[i][2]];
const ends = e => [pos(e.a), pos(e.b)];
const road = e => name(e.a) + ' – ' + name(e.b);

async function call(path, body) {
  const r = await fetch(API + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || 'Server error');
  return j;
}
function addStop(value) {
  if (document.querySelectorAll('.stop').length >= 8) return;
  const s = document.createElement('select');
  s.className = 'stop full';
  data.nodes.forEach((n, i) => s.add(new Option(n[0], i)));
  s.value = value;
  $('stops').append(s);
}
async function refresh() {
  try {
    const first = !data;
    data = await call('/api/map', events);
    if (first) {
      addStop(0); addStop(10);
      Object.keys(data.vehicles).forEach(v => $('vehicles').append(new Option(v)));
      data.nodes.forEach((n, i) => L.circleMarker(pos(i), { radius: 6 }).bindTooltip(n[0]).addTo(map));
      $('result').textContent = 'Choose your stops and vehicle, then find a route.';
    }
    roads.clearLayers();
    data.edges.forEach(e => {
      const c = data.traffic[e.id], closed = events.closed.includes(e.id), acc = events.accidents.includes(e.id);
      const state = closed ? 'closed' : acc ? 'accident' : Math.round(c * 100) + '% congested';
      L.polyline(ends(e), { weight: 5, opacity: .8, dashArray: closed || acc ? '6 8' : null,
        color: closed ? '#555' : c > .6 ? '#d93025' : c > .35 ? '#f29900' : '#188038' })
        .bindTooltip(`${road(e)}: ${state}`, { sticky: true }).on('click', () => toggle(e.id)).addTo(roads);
    });
    $('top').textContent = '';
    data.top.forEach(i => $('top').append(Object.assign(document.createElement('div'),
      { textContent: `${road(data.edges[i])}: ${Math.round(data.traffic[i] * 100)}%` })));
  } catch (e) { if (!data) $('result').textContent = 'Cannot reach the server. Check config.js, then wait a moment.'; }
}
async function toggle(id) {
  const a = events.accidents.indexOf(id), c = events.closed.indexOf(id);
  if (a >= 0) { events.accidents.splice(a, 1); events.closed.push(id); }
  else if (c >= 0) events.closed.splice(c, 1);
  else events.accidents.push(id);
  await refresh();
  if (last) find();
}
function draw(r, color, weight) {
  r.edges.forEach(i => L.polyline(ends(data.edges[i]), { color, weight, opacity: .7, interactive: false }).addTo(paths));
}
async function find() {
  if (!data) return;
  try {
    clearInterval(timer); marks.clearLayers(); $('heap').textContent = '';
    last = await call('/api/route', { ...events, stops: [...document.querySelectorAll('.stop')].map(s => +s.value),
      vehicle: $('vehicle').value, mileage: $('mileage').value, emergency: $('emergency').checked });
    paths.clearLayers();
    last.alternatives.forEach(r => draw(r, '#8e44ad', 7));
    draw(last.dijkstra, '#1a73e8', 10);
    $('result').innerHTML = [last.dijkstra, ...last.alternatives].map((r, i) =>
      `<div class="card"><b>${i ? 'Alternate ' + i + ' (purple)' : 'Best route (blue)'}</b><br>
      ${r.nodes.map(name).join(', ')}<br>${r.km.toFixed(1)} km, ${Math.round(r.minutes)} min<br>
      Fuel: ${r.litres.toFixed(2)} L (${r.emptyRoadLitres.toFixed(2)} L on empty roads)</div>`).join('') +
      `<p>Nodes visited: Dijkstra ${last.dijkstra.visited}, A* ${last.astar.visited}. Mileage used: ${last.mileage} km/l. Fuel is an estimate.</p>`;
  } catch (e) { last = null; paths.clearLayers(); $('result').textContent = e.message; }
}
function play() {
  if (!last) { $('heap').textContent = 'Find a route first.'; return; }
  clearInterval(timer); marks.clearLayers();
  const steps = last[$('algo').value].steps;
  let i = 0;
  timer = setInterval(() => {
    const s = steps[i++];
    if (!s) return clearInterval(timer);
    L.circleMarker(pos(s.node), { radius: 12, color: '#e91e63' }).addTo(marks);
    $('heap').innerHTML = `<div class="card">Step ${i}: popped <b>${name(s.node)}</b> (${s.key} min)<br>Heap array:<br>` +
      (s.heap.map((h, k) => `[${k}] ${name(h[0])} ${h[1]}`).join('<br>') || 'empty') + '</div>';
  }, 1200);
}
$('go').onclick = find;
$('play').onclick = play;
$('add').onclick = () => data && addStop(8);
$('remove').onclick = () => { const s = document.querySelectorAll('.stop'); if (s.length > 2) s[s.length - 1].remove(); };
$('theme').onclick = () => { const d = document.documentElement; d.dataset.theme = d.dataset.theme === 'dark' ? 'light' : 'dark'; };
refresh();
setInterval(refresh, 10000);
