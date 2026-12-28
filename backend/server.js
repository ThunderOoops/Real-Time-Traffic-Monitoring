const http = require('http');
const g = require('./graph');
const { VEHICLES, litres } = require('./fuel');
const ids = a => Array.isArray(a) ? a : [];

function plan(q) {
  const stops = q.stops;
  if (!Array.isArray(stops) || stops.length < 2 || stops.length > 8 ||
      !stops.every(s => Number.isInteger(s) && g.NODES[s])) return { error: 'Choose a start and a destination.' };
  if (stops.some((s, i) => i && s === stops[i-1])) return { error: 'Two stops in a row are the same place.' };
  const mileage = Number(q.mileage) || (Object.hasOwn(VEHICLES, q.vehicle) ? VEHICLES[q.vehicle] : 0);
  if (!(mileage > 0 && mileage <= 150)) return { error: 'Pick a listed vehicle or enter a mileage from 1 to 150 km/l.' };
  const t = g.traffic({ accidents: ids(q.accidents) });
  const opts = { closed: ids(q.closed), emergency: !!q.emergency };
  const d = g.route(stops, t, opts);
  if (!d) return { error: 'No route: road closures cut off a stop. Reopen a road.' };
  const info = r => ({ ...r, km: r.edges.reduce((s, i) => s + g.EDGES[i].km, 0),
    litres: litres(r.edges, t, g.EDGES, mileage), emptyRoadLitres: litres(r.edges, t.map(() => 0), g.EDGES, mileage) });
  return { mileage, dijkstra: info(d), astar: info(g.route(stops, t, { ...opts, astar: true })),
    alternatives: g.alternatives(stops, t, opts, d).map(r => info({ ...r, steps: [] })) };
}

http.createServer((req, res) => {
  const send = (code, data) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type' });
    res.end(JSON.stringify(data));
  };
  if (req.method === 'OPTIONS') return send(204, {});
  let body = '';
  req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
  req.on('end', () => {
    try {
      const q = body ? JSON.parse(body) : {};
      if (req.url === '/api/map') {
        const t = g.traffic({ accidents: ids(q.accidents) });
        return send(200, { nodes: g.NODES, edges: g.EDGES, traffic: t, top: g.congested(t), vehicles: VEHICLES });
      }
      if (req.url === '/api/route' && req.method === 'POST') {
        const r = plan(q);
        return send(r.error ? 400 : 200, r);
      }
      send(req.url === '/' ? 200 : 404, { status: req.url === '/' ? 'ok' : 'not found' });
    } catch { send(400, { error: 'Invalid request.' }); }
  });
}).listen(process.env.PORT || 3000, () => console.log('API running'));
