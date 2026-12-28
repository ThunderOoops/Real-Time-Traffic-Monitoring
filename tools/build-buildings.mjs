// Builds backend/data/buildings.json (compact OSM building footprints + heights) for the 3D drive view.
// Usage: node --max-old-space-size=6144 tools/build-buildings.mjs <buildings-overpass.json> [maxBuildings]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const source = process.argv[2];
const MAX = Number(process.argv[3]) || 12000;
if (!source) { console.error('Usage: node tools/build-buildings.mjs <buildings-overpass.json> [maxBuildings]'); process.exit(1); }
console.error('reading', source);
const data = JSON.parse(fs.readFileSync(source, 'utf8'));
console.error('parsed elements', (data.elements || []).length);
const network = JSON.parse(fs.readFileSync(path.join(root, 'backend', 'data', 'network.json'), 'utf8'));

const rad = Math.PI / 180;
const mx = lat => 111320 * Math.cos(lat * rad), my = () => 110540;
// Bounding box of the road graph (with a small margin).
const [minLng, minLat, maxLng, maxLat] = network.meta.bounds;
const B = { minLat: minLat - 0.01, maxLat: maxLat + 0.01, minLon: minLng - 0.01, maxLon: maxLng + 0.01 };

// Grid of road samples, to keep buildings that are close to a road (visible in the 3D drive view).
const CELL = 0.006; // ~650 m
const roadCells = new Set();
const key = (lat, lon) => Math.floor(lat / CELL) + ',' + Math.floor(lon / CELL);
for (const e of network.edges) {
  for (let i = 0; i < e.shape.length; i++) {
    const p = e.shape[i];
    roadCells.add(key(p[0], p[1]));
    if (i) {
      const q = e.shape[i - 1];
      const steps = Math.max(1, Math.ceil(Math.hypot(p[0] - q[0], p[1] - q[1]) / (CELL / 2)));
      for (let s = 1; s < steps; s++) roadCells.add(key(q[0] + (p[0] - q[0]) * s / steps, q[1] + (p[1] - q[1]) * s / steps));
    }
  }
}
const nearRoad = (lat, lon) => {
  const ci = Math.floor(lat / CELL), cj = Math.floor(lon / CELL);
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) if (roadCells.has((ci + di) + ',' + (cj + dj))) return true;
  return false;
};

function area(geom) {
  let a = 0;
  const lat0 = geom[0].lat, kx = mx(lat0), ky = my(lat0);
  const xs = geom.map(p => (p.lon - geom[0].lon) * kx), ys = geom.map(p => (p.lat - lat0) * ky);
  for (let i = 0; i < geom.length; i++) { const j = (i + 1) % geom.length; a += xs[i] * ys[j] - xs[j] * ys[i]; }
  return Math.abs(a) / 2;
}
function centroid(geom) {
  let x = 0, y = 0; const n = geom.length;
  for (const p of geom) { x += p.lon; y += p.lat; }
  return { lon: x / n, lat: y / n };
}
// Radial distance simplification: drop vertices that are within `tol` m of the line between neighbours.
function simplifyRing(geom, tol) {
  let pts = geom.slice(0, -1); // closed ring -> open
  let changed = true;
  while (changed && pts.length > 4) {
    changed = false;
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[(i - 1 + pts.length) % pts.length], b = pts[i], c = pts[(i + 1) % pts.length];
      const kx = mx(b.lat), ky = my(b.lat);
      const ax = (a.lon - b.lon) * kx, ay = (a.lat - b.lat) * ky, cx = (c.lon - b.lon) * kx, cy = (c.lat - b.lat) * ky;
      const bx = 0, by = 0;
      const dx = cx - ax, dy = cy - ay, len = Math.hypot(dx, dy) || 1;
      const d = Math.abs(dy * bx - dx * by + cx * ay - cy * ax) / len;
      if (d < tol) changed = true; else out.push(b);
    }
    if (out.length < 4 || out.length === pts.length) break;
    pts = out;
  }
  return pts;
}

function heightOf(tags) {
  const m = parseFloat(tags.height);
  if (Number.isFinite(m) && m >= 2.5 && m <= 150) return m;
  const lv = parseFloat(tags['building:levels']);
  if (Number.isFinite(lv) && lv >= 1 && lv <= 60) return lv * 3.1 + 0.6;
  const t = tags.building;
  if (t === 'apartments' || t === 'residential') return 12;
  if (t === 'commercial' || t === 'office' || t === 'hotel' || t === 'hospital') return 15;
  if (t === 'retail' || t === 'school' || t === 'college' || t === 'university') return 10;
  if (t === 'house' || t === 'detached' || t === 'bungalow' || t === 'hut' || t === 'shed' || t === 'garage' || t === 'roof') return 5;
  return 7;
}

const candidates = [];
const elements = data.elements || [];
console.error('road cells', roadCells.size);
for (const el of elements) {
  if (el.type !== 'way' || !el.geometry || el.geometry.length < 4) continue;
  const t = el.tags || {};
  if (!t.building) continue;
  if (t.building === 'construction' || t.building === 'roof' || t.building === 'shed' || t.building === 'garage' || t.building === 'carport') continue;
  const g = el.geometry;
  if (g.length > 80) continue;
  const c = centroid(g);
  if (c.lat < B.minLat || c.lat > B.maxLat || c.lon < B.minLon || c.lon > B.maxLon) continue;
  if (!nearRoad(c.lat, c.lon)) continue;
  const ar = area(g);
  if (ar < 45 || ar > 60000) continue;
  const h = heightOf(t);
  // Priority: tall buildings and landmark types first, then larger footprints.
  const priority = (t.name ? 40 : 0) + (h > 20 ? 30 : h > 12 ? 12 : 0) + Math.min(30, Math.sqrt(ar) / 2) + (ar > 100 && ar < 5000 ? 8 : 0);
  candidates.push({ g, h, priority, ar });
}
console.error('candidates', candidates.length);
candidates.sort((a, b) => b.priority - a.priority);
const picked = candidates.slice(0, MAX);
const items = [];
for (const b of picked) {
  const ring = simplifyRing(b.g.map(p => ({ lat: p.lat, lon: p.lon })), 2.2);
  if (ring.length < 4) continue;
  if (ring.length > 14) continue;
  const flat = [+b.h.toFixed(1)];
  for (const p of ring) flat.push(+p.lat.toFixed(5), +p.lon.toFixed(5));
  items.push(flat);
}
const out = {
  meta: {
    source: 'OpenStreetMap contributors (ODbL 1.0), via Overpass API',
    id: 'osm-buildings',
    note: 'Building footprints for the 3D drive view. Height from OSM tags or typical values.',
    bounds: network.meta.bounds,
    count: items.length,
  },
  items,
};
const dest = path.join(root, 'backend', 'data', 'buildings.json');
fs.writeFileSync(dest, JSON.stringify(out));
console.log(`buildings: candidates ${candidates.length}, picked ${items.length}, size ${(fs.statSync(dest).size / 1024).toFixed(0)} KB`);
