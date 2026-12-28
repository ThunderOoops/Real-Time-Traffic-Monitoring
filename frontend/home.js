// Live monitor on the homepage. Uses the backend; falls back to built-in demo traffic if it is unreachable.
const id = x => document.getElementById(x);
const map = L.map('live', { scrollWheelZoom: false }).setView([17.405, 78.45], 12);
L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { attribution: '© OpenStreetMap contributors' }).addTo(map);
const layer = L.layerGroup().addTo(map);
let shapes = {}; try { shapes = JSON.parse(localStorage.getItem('shapes')) || {}; } catch {}
const demo = {
  nodes: [['Charminar',17.3616,78.4747],['Golconda Fort',17.3833,78.4011],['Hussain Sagar',17.4239,78.4738],['Birla Mandir',17.4062,78.4691],['Inorbit Mall',17.4346,78.3866],['Secunderabad Station',17.4337,78.5016],['KBR Park',17.42,78.423]],
  edges: [[0,1],[0,3],[3,2],[2,5],[2,6],[6,4],[4,1],[6,1],[3,6]].map(([a, b], i) => ({ id: i, a, b }))
};
async function tick() {
  let d, live = true;
  try {
    const r = await fetch(API + '/api/map', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"accidents":[],"closed":[]}', signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw 0;
    d = await r.json();
  } catch {
    live = false; const t = Date.now() / 20000;
    d = { ...demo, traffic: demo.edges.map(e => .45 + .4 * Math.sin(t + e.id * 1.7)) };
  }
  const name = e => d.nodes[e.a][0] + ' – ' + d.nodes[e.b][0], pos = i => [d.nodes[i][1], d.nodes[i][2]];
  layer.clearLayers();
  d.edges.forEach(e => {
    const c = d.traffic[e.id];
    L.polyline((live && shapes[e.id]) || [pos(e.a), pos(e.b)], { weight: 6, color: c > .6 ? '#d93025' : c > .35 ? '#f29900' : '#188038' })
      .bindTooltip(`${name(e)}: ${Math.round(c * 100)}% congested`, { sticky: true }).addTo(layer);
  });
  const t = d.traffic;
  id('avg').textContent = Math.round(t.reduce((a, b) => a + b, 0) / t.length * 100) + '%';
  id('heavy').textContent = t.filter(c => c > .6).length;
  id('slow').textContent = t.filter(c => c > .35 && c <= .6).length;
  id('clear').textContent = t.filter(c => c <= .35).length;
  id('worst').textContent = '';
  [...d.edges].sort((a, b) => t[b.id] - t[a.id]).slice(0, 5).forEach(e => id('worst').append(Object.assign(document.createElement('p'), { textContent: `${name(e)}: ${Math.round(t[e.id] * 100)}%` })));
  id('status').textContent = (live ? 'Simulated traffic from the project server' : 'Server unreachable, showing demo traffic') + '. Updated ' + new Date().toLocaleTimeString();
  setTimeout(tick, 5000);
}
tick();
