// Builds backend/data/network.json from raw OpenStreetMap data (Overpass JSON).
// Usage: node tools/build-network.mjs <roads.json> <places-osm.json>
// The output is stored in the project, so the app never calls Overpass at runtime.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const roadsFile = process.argv[2];
const placesFile = process.argv[3];
if (!roadsFile) {
  console.error('Usage: node tools/build-network.mjs <roads-overpass.json> [places-overpass.json]');
  process.exit(1);
}

// Hyderabad city box. Keeps the graph focused and the payload small.
const BOX = { minLat: 17.3, maxLat: 17.535, minLon: 78.31, maxLon: 78.585 };
const CLASSES = ['motorway', 'trunk', 'primary', 'secondary'];
const RANK = { motorway: 0, trunk: 1, primary: 2, secondary: 3 };
const R = 6371000, rad = Math.PI / 180;
const hav = (a, b) => {
  const dl = (b.lat - a.lat) * rad, dn = (b.lon - a.lon) * rad;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dn / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
const lineLength = g => { let s = 0; for (let i = 1; i < g.length; i++) s += hav(g[i - 1], g[i]); return s; };

// Douglas-Peucker simplification in metres.
function simplify(pts, tol) {
  if (pts.length <= 2) return pts;
  const a = pts[0], b = pts[pts.length - 1];
  const ax = a.lon * Math.cos(a.lat * rad) * 111320, ay = a.lat * 110540;
  const bx = b.lon * Math.cos(b.lat * rad) * 111320, by = b.lat * 110540;
  let maxD = -1, idx = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    const px = pts[i].lon * Math.cos(pts[i].lat * rad) * 111320, py = pts[i].lat * 110540;
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1;
    const d = Math.abs(dy * px - dx * py + bx * ay - by * ax) / len;
    if (d > maxD) { maxD = d; idx = i; }
  }
  if (maxD > tol) {
    const left = simplify(pts.slice(0, idx + 1), tol);
    const right = simplify(pts.slice(idx), tol);
    return [...left.slice(0, -1), ...right];
  }
  return [a, b];
}

const raw = JSON.parse(fs.readFileSync(roadsFile, 'utf8'));
const inBox = p => p.lat > BOX.minLat && p.lat < BOX.maxLat && p.lon > BOX.minLon && p.lon < BOX.maxLon;
const ways = raw.elements.filter(e =>
  e.type === 'way' && e.geometry && e.nodes && e.nodes.length === e.geometry.length &&
  CLASSES.includes(e.tags?.highway) && e.tags.access !== 'private' && e.tags.motor_vehicle !== 'no' &&
  e.geometry.every(inBox));

// 1. Build node degree map (only distinct neighbours count, so split ways stay degree 2).
const nb = new Map();
const touch = (a, b) => { if (!nb.has(a)) nb.set(a, new Set()); nb.get(a).add(b); };
for (const w of ways) for (let i = 1; i < w.nodes.length; i++) { touch(w.nodes[i - 1], w.nodes[i]); touch(w.nodes[i], w.nodes[i - 1]); }

// 2. Junctions: degree != 2 or first/last node of a way.
const isJ = new Set();
for (const w of ways) { isJ.add(w.nodes[0]); isJ.add(w.nodes[w.nodes.length - 1]); }
for (const [n, s] of nb) if (s.size !== 2) isJ.add(n);

// 3. Cut ways at junctions into raw edges with full geometry.
let edges = [];
for (const w of ways) {
  let st = 0;
  for (let i = 1; i < w.nodes.length; i++) {
    if (isJ.has(w.nodes[i]) || i === w.nodes.length - 1) {
      if (w.nodes[st] !== w.nodes[i]) {
        const geom = w.geometry.slice(st, i + 1);
        edges.push({
          a: w.nodes[st], b: w.nodes[i], len: lineLength(geom), geom,
          name: w.tags.name || '', ref: w.tags.ref || '', hw: w.tags.highway,
          oneway: w.tags.oneway === 'yes' || w.tags.oneway === '1',
        });
      }
      st = i;
    }
  }
}

// 4. Contract degree-2 chains (merges split ways into single road segments).
function contract(E) {
  for (let iter = 0; iter < 80; iter++) {
    const adj = new Map();
    for (const e of E) for (const n of [e.a, e.b]) { if (!adj.has(n)) adj.set(n, []); adj.get(n).push(e); }
    let merged = 0; const kill = new Set();
    for (const [n, list] of adj) {
      if (list.length !== 2) continue;
      const [e1, e2] = list;
      if (e1 === e2 || kill.has(e1) || kill.has(e2)) continue;
      const a = e1.a === n ? e1.b : e1.a, b = e2.a === n ? e2.b : e2.a;
      if (a === b) continue;
      const g1 = e1.a === a ? e1.geom : [...e1.geom].reverse();
      const g2 = e2.a === n ? e2.geom : [...e2.geom].reverse();
      const geom = [...g1, ...g2.slice(1)];
      const hw = e1.hw !== e2.hw ? (RANK[e1.hw] <= RANK[e2.hw] ? e1.hw : e2.hw) : e1.hw;
      const ne = {
        a, b, geom, len: lineLength(geom), hw,
        name: e1.name && e2.name ? (e1.name.length <= e2.name.length ? e1.name : e2.name) : (e1.name || e2.name),
        ref: e1.ref || e2.ref, oneway: e1.oneway && e2.oneway,
      };
      kill.add(e1); kill.add(e2); E.push(ne); merged++;
    }
    if (kill.size) E = E.filter(e => !kill.has(e));
    if (!merged) break;
  }
  return E;
}

// 5. Keep the giant connected component, remove leaves (dead ends), keep 2-core.
function pruneLeaves(E) {
  let changed = true;
  while (changed) {
    changed = false;
    const adj = new Map();
    for (const e of E) for (const n of [e.a, e.b]) { if (!adj.has(n)) adj.set(n, []); adj.get(n).push(e); }
    const kill = new Set();
    for (const [, list] of adj) if (list.length <= 1) for (const e of list) kill.add(e);
    if (kill.size) { E = E.filter(e => !kill.has(e)); changed = true; }
  }
  return E;
}
function giant(E) {
  const g = new Map();
  for (const e of E) for (const n of [e.a, e.b]) { if (!g.has(n)) g.set(n, []); g.get(n).push(e); }
  const comp = new Map(); let cid = 0, best = 0, bestSize = 0;
  for (const n of g.keys()) {
    if (comp.has(n)) continue;
    const q = [n]; comp.set(n, cid); let size = 0;
    while (q.length) {
      const x = q.pop(); size++;
      for (const e of g.get(x)) { const y = e.a === x ? e.b : e.a; if (!comp.has(y)) { comp.set(y, cid); q.push(y); } }
    }
    if (size > bestSize) { bestSize = size; best = cid; }
    cid++;
  }
  return E.filter(e => comp.get(e.a) === best);
}

edges = contract(edges);
edges = giant(edges);
edges = pruneLeaves(edges);
edges = contract(edges);
edges = giant(edges);
edges = contract(edges);
// Drop duplicate node pairs, keeping the shorter road.
const pair = new Map();
for (const e of edges) {
  const k = e.a < e.b ? e.a + '|' + e.b : e.b + '|' + e.a;
  const p = pair.get(k);
  if (!p || e.len < p.len) pair.set(k, e);
}
edges = [...pair.values()];
// Remove leaves again in case dedupe created one.
edges = pruneLeaves(edges);

// 6. Compact node ids.
const nodeIds = [...new Set(edges.flatMap(e => [e.a, e.b]))];
const idMap = new Map(nodeIds.map((n, i) => [n, i]));
const nodeCoord = new Map();
for (const e of edges) for (const p of e.geom) { /* fill below */ }
for (const w of ways) w.nodes.forEach((n, i) => { if (idMap.has(n) && !nodeCoord.has(n)) nodeCoord.set(n, w.geometry[i]); });
// Some junction nodes may be shared; find missing ones from edge geometries.
for (const e of edges) {
  if (!nodeCoord.has(e.a)) nodeCoord.set(e.a, e.geom[0]);
  if (!nodeCoord.has(e.b)) nodeCoord.set(e.b, e.geom[e.geom.length - 1]);
}

// 7. Localities (suburbs, neighbourhoods, landmarks) for node names + search.
let localities = [];
if (placesFile) {
  try {
    const pj = JSON.parse(fs.readFileSync(placesFile, 'utf8'));
    localities = pj.elements.filter(e => e.type === 'node' && e.tags?.name && inBox(e)).map(e => {
      const t = e.tags;
      const kind = t.place === 'suburb' ? 'locality' : t.place === 'neighbourhood' ? 'neighbourhood'
        : t.place === 'town' || t.place === 'village' ? 'town'
        : t.tourism ? 'attraction' : t.railway ? 'station' : t.amenity || 'place';
      const rank = t.place === 'suburb' || t.place === 'town' ? 0 : (t.place === 'neighbourhood' ? 2 : 1);
      return { name: t.name, lat: +e.lat.toFixed(5), lon: +e.lon.toFixed(5), kind, rank };
    });
  } catch (err) { console.warn('places file skipped:', err.message); }
}
// Prefer area names (suburbs, neighbourhoods, towns) for node names.
const namePlaces = localities.filter(p => ['locality', 'neighbourhood', 'town'].includes(p.kind)).sort((a, b) => a.rank - b.rank);

// 8. Build final edge/node records (geometry simplified to ~4 m).
const hwDefaultName = { motorway: 'Expressway', trunk: 'Highway', primary: 'Main road', secondary: 'Road' };
const outEdges = edges.map((e, id) => {
  const geom = simplify(e.geom, 4).map(p => [+p.lat.toFixed(5), +p.lon.toFixed(5)]);
  // keep true end points exactly at junction nodes
  const a = idMap.get(e.a), b = idMap.get(e.b);
  geom[0] = [+nodeCoord.get(e.a).lat.toFixed(5), +nodeCoord.get(e.a).lon.toFixed(5)];
  geom[geom.length - 1] = [+nodeCoord.get(e.b).lat.toFixed(5), +nodeCoord.get(e.b).lon.toFixed(5)];
  return {
    id, a, b,
    name: e.name || e.ref || hwDefaultName[e.hw] || 'Road',
    ref: e.ref || '',
    hw: e.hw,
    km: +(lineLength(geom.map(p => ({ lat: p[0], lon: p[1] }))) / 1000).toFixed(2),
    oneway: !!e.oneway,
    shape: geom,
  };
}).filter(e => e.km >= 0.02);

// Keep only the largest connected component, then renumber nodes compactly.
function keepGiantComponent(list) {
  const adj = new Map();
  for (const e of list) for (const n of [e.a, e.b]) { if (!adj.has(n)) adj.set(n, []); adj.get(n).push(e); }
  const comp = new Map(); let cid = 0, best = 0, bestSize = 0;
  for (const n of adj.keys()) {
    if (comp.has(n)) continue;
    const q = [n]; comp.set(n, cid); let size = 0;
    while (q.length) { const x = q.pop(); size++; for (const e of adj.get(x)) { const y = e.a === x ? e.b : e.a; if (!comp.has(y)) { comp.set(y, cid); q.push(y); } } }
    if (size > bestSize) { bestSize = size; best = cid; }
    cid++;
  }
  return list.filter(e => comp.get(e.a) === best);
}
let kept = keepGiantComponent(outEdges);
const usedOld = [...new Set(kept.flatMap(e => [e.a, e.b]))].sort((x, y) => {
  const px = nodeCoord.get(nodeIds[x]), py = nodeCoord.get(nodeIds[y]);
  return px.lat - py.lat || px.lon - py.lon;
});
const remap = new Map(usedOld.map((n, i) => [n, i]));
const edgeRoadNames = usedOld.map(() => new Set());
const finalEdges = kept.map((e, id) => {
  const a = remap.get(e.a), b = remap.get(e.b);
  edgeRoadNames[a].add(e.name); edgeRoadNames[b].add(e.name);
  return { ...e, id, a, b };
});
const nodes = usedOld.map((oldId, i) => {
  const c = nodeCoord.get(nodeIds[oldId]);
  let best = null, bd = Infinity;
  for (const p of namePlaces) {
    const d = hav({ lat: c.lat, lon: c.lon }, { lat: p.lat, lon: p.lon });
    if (d < bd) { bd = d; best = p; }
  }
  const roads = [...edgeRoadNames[i]].filter(Boolean);
  const hint = roads.slice(0, 3).join(' / ') || 'Junction';
  const name = best && bd < 2800 ? best.name : roads[0] || 'Junction';
  return [+c.lat.toFixed(5), +c.lon.toFixed(5), name, hint];
});

// Localities snap to nearest node for quick start/end actions.
const nodeList = nodes.map((n, i) => ({ lat: n[0], lon: n[1], i }));
for (const p of localities) {
  let best = 0, bd = Infinity;
  for (const n of nodeList) {
    const d = Math.abs(n.lat - p.lat) + Math.abs(n.lon - p.lon);
    if (d < bd) { bd = d; best = n.i; }
  }
  p.node = best;
  p.distKm = +(hav({ lat: p.lat, lon: p.lon }, { lat: nodes[best][0], lon: nodes[best][1] }) / 1000).toFixed(1);
}

// Curated popular places in Hyderabad with coordinates (snap to the graph at build time).
const POPULAR = [
  ['Charminar', 17.3616, 78.4747, 'Landmark'],
  ['Golconda Fort', 17.3833, 78.4011, 'Fort'],
  ['Hussain Sagar', 17.4239, 78.4738, 'Lake'],
  ['Birla Mandir', 17.4062, 78.4691, 'Temple'],
  ['Salar Jung Museum', 17.3714, 78.4804, 'Museum'],
  ['Inorbit Mall, Madhapur', 17.4346, 78.3866, 'Mall'],
  ['Secunderabad Railway Station', 17.4337, 78.5016, 'Station'],
  ['KBR National Park', 17.42, 78.423, 'Park'],
  ['HITEC City', 17.4474, 78.3762, 'IT hub'],
  ['Gachibowli', 17.4401, 78.3489, 'IT hub'],
  ['Financial District', 17.417, 78.343, 'IT hub'],
  ['Ameerpet', 17.4375, 78.4483, 'Shopping'],
  ['Koti', 17.385, 78.4867, 'Market'],
  ['Mehdipatnam', 17.395, 78.44, 'Bus hub'],
  ['LB Nagar', 17.3457, 78.5522, 'Bus hub'],
  ['Uppal', 17.4058, 78.5591, 'Ring road'],
  ['Miyapur', 17.4968, 78.3614, 'Metro'],
  ['Kukatpally', 17.4849, 78.4138, 'Housing board'],
  ['Secunderabad', 17.4399, 78.4983, 'City'],
  ['Jubilee Hills', 17.4326, 78.4071, 'Neighbourhood'],
  ['Banjara Hills', 17.4156, 78.4347, 'Neighbourhood'],
  ['Begumpet', 17.444, 78.466, 'Airport road'],
  ['Ram Nagar', 17.432, 78.49, 'Market'],
  ['Tarnaka', 17.4284, 78.5388, 'University road'],
  ['Dilsukhnagar', 17.3688, 78.5247, 'Market'],
];
const places = POPULAR.map(([name, lat, lon, kind]) => {
  let best = 0, bd = Infinity;
  for (const n of nodeList) {
    const d = hav({ lat, lon }, { lat: n.lat, lon: n.lon });
    if (d < bd) { bd = d; best = n.i; }
  }
  return { name, lat, lon, kind, node: best, distKm: +(bd / 1000).toFixed(1) };
});

const allPts = finalEdges.flatMap(e => e.shape);
const lngLatBounds = [
  +Math.min(...allPts.map(p => p[1])).toFixed(4),
  +Math.min(...allPts.map(p => p[0])).toFixed(4),
  +Math.max(...allPts.map(p => p[1])).toFixed(4),
  +Math.max(...allPts.map(p => p[0])).toFixed(4),
];

const out = {
  meta: {
    city: 'Hyderabad',
    title: 'Real-Time Traffic Monitoring and Route Optimization System',
    source: 'OpenStreetMap contributors (ODbL 1.0), via Overpass API',
    builtAt: new Date().toISOString(),
    center: [17.42, 78.46],
    bounds: lngLatBounds,
    classes: CLASSES,
  },
  nodes,
  edges: finalEdges,
  localities: localities.map(p => [p.name, p.lat, p.lon, p.kind, p.node, p.distKm]),
  places,
};

const dest = path.join(root, 'backend', 'data', 'network.json');
fs.mkdirSync(path.dirname(dest), { recursive: true });
fs.writeFileSync(dest, JSON.stringify(out));
const totalKm = finalEdges.reduce((s, e) => s + e.km, 0);
const pts = finalEdges.reduce((s, e) => s + e.shape.length, 0);
console.log(`network: ${nodes.length} nodes, ${finalEdges.length} edges, ${totalKm.toFixed(0)} km, ${pts} shape points, ${(fs.statSync(dest).size / 1024).toFixed(0)} KB`);
const missing = finalEdges.filter(e => !e.name).length;
console.log(`unnamed edges: ${missing}, localities: ${localities.length}, places: ${places.length}`);
