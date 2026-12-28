'use strict';
/*
 * Real-Time Traffic Monitoring and Route Optimization System (Hyderabad)
 * Zero-dependency Node.js server: static frontend, SSE live traffic, routing API,
 * fuel estimate, SQLite history/incidents, admin API.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

// Load backend/.env for local development (values stay in environment variables).
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch { /* no .env file */ }

const g = require('./graph');
const { VEHICLES, estimate: estimateFuel } = require('./fuel');
const { TrafficSim } = require('./traffic');
const { openDb } = require('./db');

const { EDGES, NODES, NODE_COUNT, EDGE_COUNT, CLASS_LABEL } = g;

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || (process.env.NODE_ENV === 'production' ? '0.0.0.0' : '127.0.0.1');
const TICK_MS = Math.max(500, Number(process.env.TICK_MS) || 2000);
const HISTORY_EVERY = Math.max(1, Math.round((Number(process.env.HISTORY_MS) || 10000) / TICK_MS));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'traffic.db');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const FRONTEND_DIR = path.join(__dirname, '..', 'frontend');
const DATA_DIR = path.join(__dirname, 'data');
const NOMINATIM_URL = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/search';
const VERSION = '2.0.0';

const db = openDb(DB_PATH);
const sim = new TrafficSim({ tickMs: TICK_MS, seed: Number(process.env.SIM_SEED) || 2026 });

/* ------------------------------------------------------------------ */
/* Small helpers                                                      */
/* ------------------------------------------------------------------ */
const round1 = v => Math.round(v * 10) / 10;
const round2 = v => Math.round(v * 100) / 100;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const nowMs = () => Date.now();

function clientIp(req) {
  if (TRUST_PROXY) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  let payload = body;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': CORS_ORIGIN || 'null',
    ...extraHeaders,
  };
  if ((req => req)(res._reqAcceptGzip) === true && body.length > 1024) {
    payload = zlib.gzipSync(body, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
  }
  headers['Content-Length'] = payload.length;
  res.writeHead(status, headers);
  res.end(payload);
}
// Keep sendJson simple: gzip only if the request accepted it.
function json(req, res, status, obj, extraHeaders = {}) {
  res._reqAcceptGzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  sendJson(res, status, obj, extraHeaders);
}
const CORS_ORIGIN = process.env.ALLOW_ORIGIN || '';

/* ------------------------------------------------------------------ */
/* Rate limiting (per IP, generous enough for a shared campus network) */
/* ------------------------------------------------------------------ */
const rateBuckets = new Map();
const RATE_LIMITS = {
  api: [6000, 60_000],
  route: [900, 60_000],
  visualise: [400, 60_000],
  search: [300, 60_000],
  login: [12, 300_000],
  admin: [600, 60_000],
};
function rateLimited(ip, bucket) {
  const [max, windowMs] = RATE_LIMITS[bucket] || RATE_LIMITS.api;
  const now = nowMs();
  const key = ip + '|' + bucket;
  let b = rateBuckets.get(key);
  if (!b || now > b.reset) { b = { count: 0, reset: now + windowMs }; rateBuckets.set(key, b); }
  b.count++;
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets) if (now > v.reset) rateBuckets.delete(k);
  }
  return b.count > max ? Math.ceil((b.reset - now) / 1000) : 0;
}

/* ------------------------------------------------------------------ */
/* Request body                                                       */
/* ------------------------------------------------------------------ */
function readJson(req, limit = 24 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Request body is too large.'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reject(Object.assign(new Error('Invalid request body.'), { status: 400 }));
        resolve(parsed);
      } catch { reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 })); }
    });
    req.on('error', () => reject(Object.assign(new Error('Request failed.'), { status: 400 })));
  });
}

/* ------------------------------------------------------------------ */
/* Traffic history + SSE                                              */
/* ------------------------------------------------------------------ */
const sseClients = new Set();
const ssePerIp = new Map();
let historyRing = []; // [[ts, avg, heavy, slow, clear], ...] last few hours, max 360
let lastSampleAt = 0;
let tickCount = 0;

function loadActiveIncidents() {
  const now = nowMs();
  db.pruneIncidents(now);
  const list = db.listActiveIncidents(now);
  sim.setIncidents(list);
  return list;
}

function trendInfo(snap) {
  const avg = snap.summary.avg;
  let ref = null;
  for (const h of historyRing) if (h[0] <= snap.at - 50_000) ref = h[1];
  let trend = 'flat', delta = 0;
  if (ref === null) trend = 'new';
  else {
    delta = +(avg - ref).toFixed(1);
    trend = delta >= 1.5 ? 'up' : delta <= -1.5 ? 'down' : 'flat';
  }
  snap.summary.trend = trend;
  snap.summary.delta = delta;
  return snap;
}

let latestSnap = null;
function buildSnapshot(now = nowMs()) {
  const snap = sim.snapshot(now, sim.seq);
  trendInfo(snap);
  latestSnap = snap;
  return snap;
}

function recordHistory(now = nowMs()) {
  if (!latestSnap) buildSnapshot(now);
  const s = latestSnap.summary;
  const point = [now, round1(s.avg), s.heavy, s.slow, s.clear];
  historyRing.push(point);
  if (historyRing.length > 360) historyRing.shift();
  db.insertHistory(point[0], point[1], point[2], point[3], point[4]);
  lastSampleAt = now;
  return point;
}

function sendEvent(res, event, data) {
  try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); return true; } catch { return false; }
}
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}
function broadcastTraffic() {
  const snap = buildSnapshot();
  broadcast('traffic', snap);
}

function sseHandler(req, res, ip) {
  const count = ssePerIp.get(ip) || 0;
  if (count >= 600) return json(req, res, 429, { error: 'Too many live connections. Close some tabs and try again.' });
  ssePerIp.set(ip, count + 1);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'Access-Control-Allow-Origin': CORS_ORIGIN || 'null',
  });
  res.write('retry: 3000\n\n');
  sseClients.add(res);
  sendEvent(res, 'history', { points: historyRing });
  sendEvent(res, 'traffic', latestSnap || buildSnapshot());
  const cleanup = () => {
    sseClients.delete(res);
    const c = (ssePerIp.get(ip) || 1) - 1;
    if (c <= 0) ssePerIp.delete(ip); else ssePerIp.set(ip, c);
  };
  req.on('close', cleanup);
  res.on('error', cleanup);
}

/* ------------------------------------------------------------------ */
/* Validation                                                         */
/* ------------------------------------------------------------------ */
const INCIDENT_TYPES = new Set(['accident', 'closure', 'roadwork', 'event']);
const INCIDENT_LABEL = { accident: 'Accident', closure: 'Road closure', roadwork: 'Roadwork', event: 'Event' };

function validateLocalIncidents(raw) {
  if (raw === undefined || raw === null) return { list: [] };
  if (!Array.isArray(raw)) return { error: 'localIncidents must be a list.' };
  if (raw.length > 30) return { error: 'At most 30 simulated incidents are allowed.' };
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') return { error: 'Invalid simulated incident.' };
    if (!INCIDENT_TYPES.has(item.type)) return { error: 'Incident type must be accident, closure, roadwork or event.' };
    if (!Number.isInteger(item.edgeId) || item.edgeId < 0 || item.edgeId >= EDGE_COUNT) return { error: 'Incident road is not valid.' };
    let severity = 0.8;
    if (item.severity !== undefined) {
      const s = Number(item.severity);
      if (!Number.isFinite(s) || s < 0.1 || s > 1) return { error: 'Incident severity must be between 0.1 and 1.' };
      severity = round2(s);
    }
    list.push({ type: item.type, edgeId: item.edgeId, severity });
  }
  return { list };
}

function parseFuel(raw) {
  if (raw === undefined || raw === null) return { fuel: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'Invalid fuel options.' };
  const hasVehicle = typeof raw.vehicle === 'string' && raw.vehicle.length > 0;
  const hasMileage = raw.mileage !== undefined && raw.mileage !== null && raw.mileage !== '';
  const out = { vehicle: null, mileage: null, passengers: 1, ac: false, fuelPrice: 107, calibration: 1 };
  if (!hasVehicle && !hasMileage) return { fuel: null }; // fuel is optional
  if (hasVehicle) {
    if (raw.vehicle.length > 60 || !Object.hasOwn(VEHICLES, raw.vehicle)) return { error: 'Pick a vehicle from the list or enter your own mileage.' };
    out.vehicle = raw.vehicle;
  }
  if (hasMileage) {
    const m = Number(raw.mileage);
    if (!Number.isFinite(m) || m < 1 || m > 150) return { error: 'Mileage must be between 1 and 150 km/l.' };
    out.mileage = round2(m);
  }
  if (raw.passengers !== undefined && raw.passengers !== null) {
    const p = Number(raw.passengers);
    if (!Number.isInteger(p) || p < 1 || p > 9) return { error: 'Passengers must be a whole number from 1 to 9.' };
    out.passengers = p;
  }
  if (raw.ac !== undefined) out.ac = raw.ac === true;
  if (raw.fuelPrice !== undefined && raw.fuelPrice !== null && raw.fuelPrice !== '') {
    const f = Number(raw.fuelPrice);
    if (!Number.isFinite(f) || f < 20 || f > 500) return { error: 'Fuel price must be between ₹20 and ₹500 per litre.' };
    out.fuelPrice = round2(f);
  }
  if (raw.calibration !== undefined && raw.calibration !== null) {
    const c = Number(raw.calibration);
    if (!Number.isFinite(c) || c < 0.6 || c > 1.6) return { error: 'Calibration must be between 0.6 and 1.6.' };
    out.calibration = round2(c);
  }
  return { fuel: out };
}

/* ------------------------------------------------------------------ */
/* Routing                                                            */
/* ------------------------------------------------------------------ */
const routeCache = new Map();
const ROUTE_CACHE_MS = 12_000;

function describeRoute(r, stops, traffic, opts, fuelOpts, id, label) {
  const shapeLatLng = g.routeShape(r.nodes, r.edges);
  const shape = shapeLatLng.map(p => [p[1], p[0]]);
  const destName = g.nodeName(stops[stops.length - 1]);
  const freeMin = r.edges.reduce((s, eid) => s + g.edgeMinutes(EDGES[eid], 0, opts.emergency), 0);
  return {
    id, label,
    summary: g.routeSummary(r.nodes, r.edges),
    mainRoads: g.mainRoads(r.nodes, r.edges).map(x => x[0]),
    minutes: Math.max(1, Math.round(r.minutes)),
    exactMinutes: round2(r.minutes),
    km: round2(r.km),
    delayMinutes: Math.max(0, Math.round(r.minutes - freeMin)),
    edges: r.edges,
    nodes: r.nodes,
    shape,
    steps: g.buildSteps(r.nodes, r.edges, traffic.c, opts.emergency, destName),
    fuel: fuelOpts ? estimateFuel(r, traffic.c, fuelOpts) : null,
    visited: r.visited,
  };
}

function planRoute(body) {
  const stops = body.stops;
  if (!Array.isArray(stops) || stops.length < 2 || stops.length > 6) return { error: 'Choose a start and a destination (2 to 6 stops).' };
  if (!stops.every(s => Number.isInteger(s) && s >= 0 && s < NODE_COUNT)) return { error: 'One of the stops is not a valid place.' };
  for (let i = 1; i < stops.length; i++) if (stops[i] === stops[i - 1]) return { error: 'Two stops in a row are the same place.' };
  if (body.emergency !== undefined && typeof body.emergency !== 'boolean') return { error: 'emergency must be true or false.' };
  if (body.optimizeOrder !== undefined && typeof body.optimizeOrder !== 'boolean') return { error: 'optimizeOrder must be true or false.' };
  const emergency = body.emergency === true;
  const optimize = body.optimizeOrder === true;
  const li = validateLocalIncidents(body.localIncidents);
  if (li.error) return { error: li.error };
  const fp = parseFuel(body.fuel);
  if (fp.error) return { error: fp.error };

  const key = JSON.stringify({
    s: stops, o: optimize ? 1 : 0, e: emergency ? 1 : 0,
    l: li.list.map(x => [x.type, x.edgeId, x.severity]),
    f: fp.fuel, seq: sim.seq,
  });
  const cached = routeCache.get(key);
  if (cached && cached.expires > nowMs()) return cached.value;

  const traffic = sim.routingTraffic(li.list);
  const opts = { closed: traffic.closed, emergency };
  const order = optimize && stops.length > 3 ? g.optimizeOrder(stops, traffic.c, opts) : { stops: stops.slice(), optimized: false, savedMinutes: 0 };

  const t0 = performance.now();
  const dijk = g.route(order.stops, traffic.c, { ...opts, astar: false });
  const dijkMs = performance.now() - t0;
  if (!dijk) return { error: 'No route: a closure cuts off one of your stops. Remove a closure on your map or ask the admin to clear it.' };
  const t1 = performance.now();
  const astar = g.route(order.stops, traffic.c, { ...opts, astar: true });
  const astarMs = performance.now() - t1;

  const routes = [describeRoute(dijk, order.stops, traffic, opts, fp.fuel, 'fastest', 'Fastest')];
  const alts = g.alternatives(order.stops, traffic.c, opts, dijk, 2);
  alts.forEach((r, i) => routes.push(describeRoute(r, order.stops, traffic, opts, fp.fuel, 'alt' + (i + 1), 'Alternate ' + (i + 1))));

  const value = {
    generatedAt: nowMs(), trafficSeq: sim.seq,
    stops: order.stops, requestedStops: stops,
    optimized: order.optimized, savedMinutes: Math.round(order.savedMinutes),
    routes,
    comparison: {
      dijkstra: { minutes: round1(dijk.minutes), visited: dijk.visited, ms: round2(dijkMs) },
      astar: { minutes: round1(astar ? astar.minutes : dijk.minutes), visited: astar ? astar.visited : 0, ms: round2(astarMs) },
    },
    fuelRequested: !!fp.fuel,
    fuelAvailable: routes.some(r => r.fuel),
    localIncidents: li.list.length,
  };
  if (routeCache.size > 800) {
    const now = nowMs();
    for (const [k, v] of routeCache) if (v.expires < now) routeCache.delete(k);
    if (routeCache.size > 800) routeCache.delete(routeCache.keys().next().value);
  }
  routeCache.set(key, { expires: nowMs() + ROUTE_CACHE_MS, value });
  return value;
}

function planVisualise(body) {
  const from = body.from, to = body.to, algorithm = body.algorithm;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= NODE_COUNT || to < 0 || to >= NODE_COUNT) return { error: 'Pick a valid start and destination.' };
  if (from === to) return { error: 'Start and destination must be different.' };
  if (algorithm !== 'dijkstra' && algorithm !== 'astar') return { error: 'Algorithm must be dijkstra or astar.' };
  const li = validateLocalIncidents(body.localIncidents);
  if (li.error) return { error: li.error };
  const traffic = sim.routingTraffic(li.list);
  const t0 = performance.now();
  const r = g.search(from, to, traffic.c, { closed: traffic.closed, astar: algorithm === 'astar', trace: true, traceLimit: 260 });
  const ms = performance.now() - t0;
  const other = g.search(from, to, traffic.c, { closed: traffic.closed, astar: algorithm !== 'astar' });
  const path = r ? g.routeShape(r.nodes, r.edges).map(p => [p[1], p[0]]) : [];
  return {
    algorithm, from, to, found: !!r,
    steps: r ? r.steps : [], visited: r ? r.visited : 0,
    minutes: r ? round1(r.minutes) : null, km: r ? round2(r.km) : null,
    path, nodes: r ? r.nodes : [], edges: r ? r.edges : [],
    comparison: {
      dijkstraVisited: algorithm === 'dijkstra' ? (r ? r.visited : 0) : (other ? other.visited : 0),
      astarVisited: algorithm === 'astar' ? (r ? r.visited : 0) : (other ? other.visited : 0),
      dijkstraMs: algorithm === 'dijkstra' ? round2(ms) : null,
      astarMs: algorithm === 'astar' ? round2(ms) : null,
    },
    ms: round2(ms), trafficSeq: sim.seq,
  };
}

/* ------------------------------------------------------------------ */
/* Search: local index + cached Nominatim proxy                       */
/* ------------------------------------------------------------------ */
const ROAD_INDEX = (() => {
  const m = new Map();
  for (const e of EDGES) {
    if (!e.name) continue;
    const cur = m.get(e.name);
    if (!cur || e.km > cur.km) {
      const mid = e.shape[Math.floor(e.shape.length / 2)];
      m.set(e.name, { name: e.name, km: e.km, hw: e.hw, lat: mid[0], lon: mid[1], node: e.a, edgeId: e.id });
    }
  }
  return [...m.values()];
})();

function scoreName(name, q) {
  const n = name.toLowerCase();
  if (n === q) return 100;
  if (n.startsWith(q)) return 85;
  if (n.includes(' ' + q)) return 65;
  if (n.includes(q)) return 45;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.length > 1 && tokens.every(t => n.includes(t))) return 35;
  return 0;
}
function localSearch(q) {
  const nq = q.toLowerCase().trim();
  if (!nq) return [];
  const out = [];
  for (const p of g.PLACES) {
    const s = scoreName(p.name, nq);
    if (s) out.push({ name: p.name, detail: p.kind + ' · Hyderabad', lat: p.lat, lon: p.lon, kind: 'place', node: p.node, score: s + 10, source: 'local' });
  }
  for (const l of g.LOCALITIES) {
    const s = scoreName(l[0], nq);
    if (s) out.push({ name: l[0], detail: (l[3] === 'locality' ? 'Area' : l[3] === 'neighbourhood' ? 'Neighbourhood' : l[3] === 'town' ? 'Town' : 'Place') + ' · Hyderabad', lat: l[1], lon: l[2], kind: l[3], node: l[4], score: s + (l[3] === 'locality' || l[3] === 'town' ? 5 : 0), source: 'local' });
  }
  for (const r of ROAD_INDEX) {
    const s = scoreName(r.name, nq);
    if (s) out.push({ name: r.name, detail: (CLASS_LABEL[r.hw] || 'Road') + ' · ' + NODES[r.node][2], lat: r.lat, lon: r.lon, kind: 'road', node: r.node, edgeId: r.edgeId, score: s - 8, source: 'local' });
  }
  out.sort((a, b) => b.score - a.score || a.name.length - b.name.length);
  const seen = new Set();
  const res = [];
  for (const r of out) {
    const k = r.kind + ':' + r.name.toLowerCase() + ':' + r.lat.toFixed(3);
    if (seen.has(k)) continue;
    seen.add(k);
    const { score, ...rest } = r;
    res.push(rest);
    if (res.length >= 8) break;
  }
  return res;
}

const searchMem = new Map();
let nominatimLast = 0;
let nominatimPending = 0;

function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

async function nominatimSearch(q) {
  const nq = q.toLowerCase().trim();
  const mem = searchMem.get(nq);
  if (mem && nowMs() - mem.ts < 7 * 24 * 3600 * 1000) return mem.results;
  const dbHit = db.getSearch(nq);
  if (dbHit && nowMs() - dbHit.ts < 7 * 24 * 3600 * 1000) {
    searchMem.set(nq, { ts: dbHit.ts, results: dbHit.results });
    return dbHit.results;
  }
  if (nominatimPending >= 10) return null; // too many queued remote lookups right now
  nominatimPending++;
  try {
    const gap = 1150 - (nowMs() - nominatimLast);
    if (gap > 0) await wait(gap);
    nominatimLast = nowMs();
    const url = `${NOMINATIM_URL}?format=jsonv2&limit=5&countrycodes=in&bounded=1&viewbox=78.24,17.58,78.66,17.27&q=${encodeURIComponent(q)}`;
    const r = await fetch(url, {
      headers: { 'User-Agent': 'HyderabadTrafficDemo/2.0 (student ADS project)', 'Accept-Language': 'en' },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return null;
    const list = await r.json();
    const bbox = g.META.bounds;
    const results = [];
    for (const p of Array.isArray(list) ? list : []) {
      const lat = Number(p.lat), lon = Number(p.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (lat < bbox[1] - 0.06 || lat > bbox[3] + 0.06 || lon < bbox[0] - 0.06 || lon > bbox[2] + 0.06) continue;
      const parts = String(p.display_name || p.name || 'Place').split(',').map(s => s.trim());
      const name = String(p.name || parts[0] || 'Place').slice(0, 80);
      const detail = parts.slice(1, 4).join(', ').slice(0, 120) || 'Hyderabad';
      const nearest = g.nearestNode(lat, lon);
      results.push({ name, detail, lat: +lat.toFixed(5), lon: +lon.toFixed(5), kind: 'place', node: nearest.node, source: 'osm' });
      if (results.length >= 5) break;
    }
    const ts = nowMs();
    searchMem.set(nq, { ts, results });
    if (searchMem.size > 2000) searchMem.delete(searchMem.keys().next().value);
    try { db.setSearch(nq, results, ts); } catch {}
    return results;
  } catch {
    // Cache the failure briefly so we do not hammer the public geocoder.
    searchMem.set(nq, { ts: nowMs() - 6.8 * 24 * 3600 * 1000, results: [] });
    return null;
  } finally {
    nominatimPending--;
  }
}

async function handleSearch(q) {
  const local = localSearch(q);
  let remote = [];
  let remoteError = false;
  const enough = local.length >= 4;
  if (!enough && q.trim().length >= 3) {
    const r = await nominatimSearch(q.trim().slice(0, 80));
    if (r === null) remoteError = true; else remote = r;
  }
  // Merge, removing duplicates close to a local result.
  const merged = local.slice();
  for (const r of remote) {
    if (merged.some(m => Math.abs(m.lat - r.lat) < 0.0015 && Math.abs(m.lon - r.lon) < 0.0015)) continue;
    merged.push(r);
  }
  return { query: q, results: merged.slice(0, 10), remoteChecked: !enough && q.trim().length >= 3, remoteError };
}

/* ------------------------------------------------------------------ */
/* Admin auth                                                         */
/* ------------------------------------------------------------------ */
const COOKIE_NAME = 'tr_admin';
const SESSION_MS = 8 * 3600 * 1000;
function adminReady() { return ADMIN_PASSWORD.length >= 6; }
function sessionSecret() {
  return process.env.ADMIN_SESSION_SECRET || crypto.createHash('sha256').update('traffic-admin-session:' + ADMIN_PASSWORD).digest('hex');
}
function signToken(exp) {
  const payload = Buffer.from(JSON.stringify({ exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function verifyToken(token) {
  if (typeof token !== 'string' || !token.includes('.')) return false;
  const [payload, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', sessionSecret()).update(payload).digest('base64url');
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return false;
  try {
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return Number.isFinite(obj.exp) && obj.exp > nowMs();
  } catch { return false; }
}
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function isAdmin(req) {
  return adminReady() && verifyToken(parseCookies(req)[COOKIE_NAME]);
}
function cookieHeader(token, secure, maxAgeSec) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

function incidentRowToApi(row) {
  return {
    id: row.id, type: row.type, edgeId: row.edge_id, severity: row.severity, note: row.note,
    startedAt: row.created_at, expiresAt: row.expires_at, edgeName: EDGES[row.edge_id]?.name || 'Road',
  };
}

function handleAdminCreate(body) {
  const type = body.type;
  if (!INCIDENT_TYPES.has(type)) return { error: 'Type must be accident, closure, roadwork or event.' };
  const edgeId = body.edgeId;
  if (!Number.isInteger(edgeId) || edgeId < 0 || edgeId >= EDGE_COUNT) return { error: 'Choose a valid road.' };
  let severity = type === 'closure' ? 1 : 0.8;
  if (body.severity !== undefined) {
    const s = Number(body.severity);
    if (!Number.isFinite(s) || s < 0.1 || s > 1) return { error: 'Severity must be between 0.1 and 1.' };
    severity = round2(s);
  }
  let minutes = type === 'closure' ? 90 : 45;
  if (body.minutes !== undefined && body.minutes !== null) {
    const m = Number(body.minutes);
    if (!Number.isFinite(m) || m < 1 || m > 1440) return { error: 'Duration must be between 1 and 1440 minutes.' };
    minutes = Math.round(m);
  }
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 120) : '';
  const created = nowMs();
  const expires = body.permanent === true ? null : created + minutes * 60_000;
  const id = db.addIncident({ type, edgeId, severity, note, createdAt: created, expiresAt: expires });
  loadActiveIncidents();
  sim.seq++;
  return { incident: incidentRowToApi({ id, type, edge_id: edgeId, severity, note, created_at: created, expires_at: expires }) };
}

function adminResetDemo() {
  db.clearIncidents();
  db.clearHistory();
  historyRing = [];
  routeCache.clear();
  sim.setIncidents([]);
  sim.reset((Number(process.env.SIM_SEED) || 2026) + (nowMs() % 997));
  sim.seq++;
  buildSnapshot();
  recordHistory();
  broadcast('reset', { at: nowMs() });
  broadcast('history', { points: historyRing });
  broadcastTraffic();
}

/* ------------------------------------------------------------------ */
/* Static files                                                       */
/* ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json',
};
const staticCache = new Map(); // path -> { mtimeMs, size, raw, gz, etag }
const networkCache = { raw: null, gz: null, etag: '' };
const buildingsCache = { raw: null, gz: null, etag: '', at: 0 };

function etagFor(buf) { return '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20) + '"'; }

function serveStatic(req, res, filePath, cacheControl, preRead) {
  const rel = filePath;
  let entry = staticCache.get(rel);
  let stat;
  try { stat = fs.statSync(filePath); } catch { return json(req, res, 404, { error: 'Not found.' }); }
  if (!stat.isFile()) return json(req, res, 404, { error: 'Not found.' });
  if (!entry || entry.mtimeMs !== stat.mtimeMs) {
    const raw = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const compressible = /\.(html|js|mjs|css|json|svg|txt|glb|gltf)$/.test(ext);
    entry = {
      mtimeMs: stat.mtimeMs, raw, etag: etagFor(raw),
      gz: compressible && raw.length > 1500 ? zlib.gzipSync(raw, { level: 6 }) : null,
      type: MIME[ext] || 'application/octet-stream',
    };
    staticCache.set(rel, entry);
    if (staticCache.size > 200) staticCache.delete(staticCache.keys().next().value);
  }
  const inm = req.headers['if-none-match'];
  if (inm && inm === entry.etag) {
    res.writeHead(304, { 'ETag': entry.etag, 'Cache-Control': cacheControl });
    return res.end();
  }
  const gzip = entry.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = gzip ? entry.gz : entry.raw;
  const headers = {
    'Content-Type': entry.type,
    'Content-Length': body.length,
    'ETag': entry.etag,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  };
  if (gzip) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  res.end(body);
}

function serveCachedJson(req, res, cache, obj, cacheControl) {
  if (!cache.raw) {
    cache.raw = Buffer.from(JSON.stringify(obj));
    cache.gz = zlib.gzipSync(cache.raw, { level: 6 });
    cache.etag = etagFor(cache.raw);
  }
  if (req.headers['if-none-match'] === cache.etag) {
    res.writeHead(304, { 'ETag': cache.etag, 'Cache-Control': cacheControl });
    return res.end();
  }
  const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = gzip ? cache.gz : cache.raw;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length,
    'ETag': cache.etag, 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff',
  };
  if (gzip) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  res.end(body);
}

function safeJoin(base, target) {
  const p = path.normalize(path.join(base, target));
  if (!p.startsWith(base + path.sep) && p !== base) return null;
  return p;
}

/* ------------------------------------------------------------------ */
/* History API                                                        */
/* ------------------------------------------------------------------ */
function historyPoints(minutes) {
  const now = nowMs();
  const since = now - minutes * 60_000;
  const rows = db.historyRange(since);
  if (!rows.length) return [];
  const bucketMs = Math.max(10_000, Math.ceil((minutes * 60_000) / 200 / 1000) * 1000);
  const buckets = new Map();
  for (const r of rows) {
    const k = Math.floor(r.ts / bucketMs);
    const cur = buckets.get(k);
    if (!cur) buckets.set(k, { n: 1, ts: r.ts, avg: r.avg, heavy: r.heavy, slow: r.slow, clear: r.clear });
    else { cur.n++; cur.ts += r.ts; cur.avg += r.avg; cur.heavy += r.heavy; cur.slow += r.slow; cur.clear += r.clear; }
  }
  return [...buckets.values()].map(b => [
    Math.round(b.ts / b.n), Math.round((b.avg / b.n) * 10) / 10,
    Math.round(b.heavy / b.n), Math.round(b.slow / b.n), Math.round(b.clear / b.n),
  ]);
}

/* ------------------------------------------------------------------ */
/* Schedulers                                                         */
/* ------------------------------------------------------------------ */
function tick() {
  const now = nowMs();
  sim.step(now);
  buildSnapshot(now);
  broadcastTraffic();
  tickCount++;
  if (tickCount % HISTORY_EVERY === 0 || !lastSampleAt) {
    const point = recordHistory(now);
    broadcast('history', { point });
  }
}
function heartbeat() {
  for (const res of sseClients) {
    try { res.write(': ping\n\n'); } catch { sseClients.delete(res); }
  }
}
function prune() {
  const now = nowMs();
  db.pruneHistory(now - 24 * 3600 * 1000);
  db.pruneSearch(now - 7 * 24 * 3600 * 1000);
  loadActiveIncidents();
  if (sim.incidents.length !== (latestSnap && latestSnap.incidents.length)) broadcastTraffic();
}

/* ------------------------------------------------------------------ */
/* HTTP server                                                        */
/* ------------------------------------------------------------------ */
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const ip = clientIp(req);

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': CORS_ORIGIN || 'null',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
    });
    return res.end();
  }

  /* ---------- SSE ---------- */
  if (pathname === '/api/stream' && req.method === 'GET') return sseHandler(req, res, ip);

  /* ---------- health ---------- */
  if (pathname === '/api/health' && req.method === 'GET') {
    let dbOk = true;
    try { db.db.prepare('SELECT 1 AS ok').get(); } catch { dbOk = false; }
    const mem = process.memoryUsage();
    return json(req, res, 200, {
      status: dbOk ? 'ok' : 'degraded', ok: dbOk, version: VERSION, now: nowMs(),
      uptimeSec: Math.round(process.uptime()),
      graph: { junctions: NODE_COUNT, roads: EDGE_COUNT, totalKm: round1(EDGES.reduce((s, e) => s + e.km, 0)) },
      traffic: { seq: sim.seq, tickMs: TICK_MS, avg: latestSnap ? latestSnap.summary.avg : null, ageMs: latestSnap ? nowMs() - latestSnap.at : null },
      sseClients: sseClients.size, activeIncidents: sim.incidents.length,
      historyPoints: historyRing.length, db: dbOk ? 'ok' : 'error',
      memoryMB: round1(mem.rss / 1048576),
      adminEnabled: adminReady(),
    });
  }

  /* ---------- public API with rate limit ---------- */
  if (pathname.startsWith('/api/')) {
    const bucket = pathname === '/api/route' ? 'route' : pathname === '/api/visualise' ? 'visualise'
      : pathname === '/api/search' ? 'search' : pathname === '/api/admin/login' ? 'login'
      : pathname.startsWith('/api/admin') ? 'admin' : 'api';
    const retry = rateLimited(ip, bucket);
    if (retry) {
      res.setHeader('Retry-After', String(retry));
      return json(req, res, 429, { error: 'Too many requests. Please wait a moment and try again.' });
    }
  }

  /* ---------- network + traffic ---------- */
  if (pathname === '/api/network' && req.method === 'GET') {
    return serveCachedJson(req, res, networkCache, { ...g.networkPayload(), vehicles: VEHICLES }, 'public, max-age=3600');
  }
  if (pathname === '/api/traffic' && req.method === 'GET') {
    return json(req, res, 200, latestSnap || buildSnapshot());
  }
  if (pathname === '/api/history' && req.method === 'GET') {
    const rawMin = Number(url.searchParams.get('minutes') || 30);
    const minutes = [15, 30, 60, 120, 360, 1440].includes(rawMin) ? rawMin : 30;
    return json(req, res, 200, { minutes, points: historyPoints(minutes) });
  }
  if (pathname === '/api/route' && req.method === 'POST') {
    const body = await readJson(req);
    const result = planRoute(body);
    return json(req, res, result.error ? 400 : 200, result);
  }
  if (pathname === '/api/visualise' && req.method === 'POST') {
    const body = await readJson(req);
    const result = planVisualise(body);
    return json(req, res, result.error ? 400 : 200, result);
  }
  if (pathname === '/api/search' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 2) return json(req, res, 200, { query: q, results: [], remoteChecked: false });
    if (q.length > 100) return json(req, res, 400, { error: 'Search text is too long.' });
    return json(req, res, 200, await handleSearch(q));
  }

  /* ---------- admin ---------- */
  if (pathname === '/api/admin/session' && req.method === 'GET') {
    return json(req, res, 200, { authed: isAdmin(req), enabled: adminReady() });
  }
  if (pathname === '/api/admin/login' && req.method === 'POST') {
    if (!adminReady()) return json(req, res, 503, { error: 'Admin is disabled. Set ADMIN_PASSWORD (at least 6 characters) in the environment.' });
    const body = await readJson(req, 4096);
    const pw = typeof body.password === 'string' ? body.password : '';
    const a = crypto.createHash('sha256').update(pw).digest();
    const b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      await wait(350); // slow down guessing
      return json(req, res, 401, { error: 'Wrong password.' });
    }
    const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted;
    res.setHeader('Set-Cookie', cookieHeader(signToken(nowMs() + SESSION_MS), secure, SESSION_MS / 1000));
    return json(req, res, 200, { ok: true, authed: true });
  }
  if (pathname === '/api/admin/logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return json(req, res, 200, { ok: true });
  }
  if (pathname.startsWith('/api/admin/')) {
    if (!isAdmin(req)) return json(req, res, 401, { error: 'Admin login is required.' });
    if (pathname === '/api/admin/status' && req.method === 'GET') {
      return json(req, res, 200, {
        seq: sim.seq, at: nowMs(), sseClients: sseClients.size,
        summary: latestSnap ? latestSnap.summary : null,
        incidents: db.listActiveIncidents(nowMs()).map(incidentRowToApi),
        historyPoints: historyRing.length, tickMs: TICK_MS,
      });
    }
    if (pathname === '/api/admin/incidents' && req.method === 'POST') {
      const body = await readJson(req);
      const r = handleAdminCreate(body);
      if (r.error) return json(req, res, 400, r);
      broadcastTraffic();
      return json(req, res, 201, { ok: true, ...r });
    }
    if (pathname === '/api/admin/incidents/clear' && req.method === 'POST') {
      db.clearIncidents();
      loadActiveIncidents();
      sim.seq++;
      broadcastTraffic();
      return json(req, res, 200, { ok: true, cleared: true });
    }
    const delMatch = pathname.match(/^\/api\/admin\/incidents\/(\d+)$/);
    if (delMatch && (req.method === 'DELETE' || req.method === 'POST')) {
      const id = Number(delMatch[1]);
      const changes = db.deleteIncident(id);
      loadActiveIncidents();
      sim.seq++;
      broadcastTraffic();
      return json(req, res, changes ? 200 : 404, changes ? { ok: true, deleted: id } : { error: 'Incident not found.' });
    }
    if (pathname === '/api/admin/reset' && req.method === 'POST') {
      adminResetDemo();
      return json(req, res, 200, { ok: true, reset: true });
    }
    return json(req, res, 404, { error: 'Admin endpoint not found.' });
  }

  if (pathname.startsWith('/api/')) return json(req, res, 404, { error: 'API endpoint not found.' });

  /* ---------- static frontend ---------- */
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(req, res, 405, { error: 'Method not allowed.' });

  if (pathname === '/api/buildings' || pathname === '/data/buildings.json') {
    if (!buildingsCache.raw) {
      buildingsCache.raw = fs.readFileSync(path.join(DATA_DIR, 'buildings.json'));
      buildingsCache.gz = zlib.gzipSync(buildingsCache.raw, { level: 6 });
      buildingsCache.etag = etagFor(buildingsCache.raw);
    }
    return serveCachedAsset(req, res, buildingsCache, 'public, max-age=86400');
  }

  let file = pathname;
  if (file === '/' || file === '/index.html') file = '/index.html';
  else if (file === '/admin' || file === '/admin/') file = '/admin.html';
  const target = safeJoin(FRONTEND_DIR, file.replace(/^\/+/, ''));
  if (!target) return json(req, res, 403, { error: 'Forbidden.' });
  const ext = path.extname(target).toLowerCase();
  const cacheControl = file === '/index.html' || file === '/admin.html' ? 'no-cache'
    : file.startsWith('/vendor/') ? 'public, max-age=604800'
    : file.startsWith('/assets/') ? 'public, max-age=86400' : 'no-cache';
  return serveStatic(req, res, target, cacheControl);
}

function serveCachedAsset(req, res, cache, cacheControl) {
  if (req.headers['if-none-match'] === cache.etag) {
    res.writeHead(304, { 'ETag': cache.etag, 'Cache-Control': cacheControl });
    return res.end();
  }
  const gzip = cache.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = gzip ? cache.gz : cache.raw;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length,
    'ETag': cache.etag, 'Cache-Control': cacheControl, 'X-Content-Type-Options': 'nosniff',
  };
  if (gzip) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  res.end(body);
}

const server = http.createServer((req, res) => {
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Permissions-Policy', 'geolocation=(self)');
  Promise.resolve(handle(req, res)).catch(err => {
    const status = err && err.status ? err.status : 500;
    if (!res.headersSent) json(req, res, status, { error: status === 500 ? 'Server error. Try again.' : err.message });
    else { try { res.end(); } catch {} }
    if (status === 500) console.error('[error]', err);
  });
});
server.keepAliveTimeout = 75_000;
server.headersTimeout = 80_000;

/* ------------------------------------------------------------------ */
/* Boot                                                               */
/* ------------------------------------------------------------------ */
function boot() {
  loadActiveIncidents();
  // Restore recent history so charts are alive right after a restart.
  const now = nowMs();
  historyRing = db.historyRange(now - 3 * 3600 * 1000).slice(-360).map(r => [r.ts, r.avg, r.heavy, r.slow, r.clear]);
  lastSampleAt = historyRing.length ? historyRing[historyRing.length - 1][0] : 0;
  buildSnapshot(now);
  if (!lastSampleAt || now - lastSampleAt > 10_000) {
    buildSnapshot(now);
    recordHistory(now);
  }
  if (!historyRing.length) { buildSnapshot(now); recordHistory(now); }

  setInterval(tick, TICK_MS);
  setInterval(heartbeat, 15_000);
  setInterval(prune, 60_000);
  setInterval(() => {
    const now = nowMs();
    for (const [k, v] of rateBuckets) if (now > v.reset) rateBuckets.delete(k);
    for (const [k, v] of routeCache) if (v.expires < now) routeCache.delete(k);
  }, 30_000).unref();

  server.listen(PORT, HOST, () => {
    console.log(`Traffic server ${VERSION} on http://${HOST}:${PORT} (${NODE_COUNT} junctions, ${EDGE_COUNT} roads, tick ${TICK_MS} ms)`);
    console.log(adminReady() ? 'Admin page enabled at /admin' : 'Admin page disabled: set ADMIN_PASSWORD to enable it.');
  });
}

if (require.main === module) boot();

module.exports = { server, planRoute, planVisualise, sim, db, g };
