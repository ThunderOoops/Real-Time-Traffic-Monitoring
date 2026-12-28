'use strict';
// Advanced Data Structures core:
//  - adjacency-list graph of the Hyderabad road network (real OpenStreetMap geometry)
//  - binary min-heap priority queue written from scratch (used by Dijkstra, A*, alternatives, congestion ranking)
const fs = require('fs');
const path = require('path');

const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'network.json'), 'utf8'));
const META = data.meta;
const NODES = data.nodes;              // [lat, lng, name, hint]
const EDGES = data.edges;              // { id, a, b, name, ref, hw, km, oneway, shape: [[lat,lng],...] }
const LOCALITIES = data.localities;    // [name, lat, lon, kind, node, distKm]
const PLACES = data.places;            // { name, lat, lon, kind, node, distKm }
const NODE_COUNT = NODES.length;
const EDGE_COUNT = EDGES.length;

// Free-flow speed by road class (km/h). Congestion slows vehicles below this.
const FREE_SPEED = { motorway: 80, trunk: 60, primary: 50, secondary: 42 };
const CLASS_LABEL = { motorway: 'Expressway', trunk: 'Highway', primary: 'Main road', secondary: 'Arterial road' };
// Congestion thresholds shared by server and client.
const LEVEL = { slow: 0.35, heavy: 0.60 };

// Adjacency list: ADJ[u] = [{ to, id }]
const ADJ = NODES.map(() => []);
for (const e of EDGES) {
  ADJ[e.a].push({ to: e.b, id: e.id });
  ADJ[e.b].push({ to: e.a, id: e.id });
}
// Edge -> neighbouring edges (for jam spreading in the traffic simulation).
const EDGE_ADJ = EDGES.map(() => []);
for (let u = 0; u < NODE_COUNT; u++) {
  const list = ADJ[u];
  for (let i = 0; i < list.length; i++) {
    for (let j = 0; j < list.length; j++) {
      if (i !== j && !EDGE_ADJ[list[i].id].includes(list[j].id)) EDGE_ADJ[list[i].id].push(list[j].id);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Binary min-heap (priority queue). No library is used.              */
/* ------------------------------------------------------------------ */
class MinHeap {
  constructor() { this.h = []; this.counter = 0; }
  get size() { return this.h.length; }
  clear() { this.h = []; this.counter = 0; }
  push(key, val) {
    const item = { key, val, seq: this.counter++ };
    const h = this.h;
    h.push(item);
    let i = h.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!MinHeap.less(h[i], h[p])) break;
      [h[i], h[p]] = [h[p], h[i]];
      i = p;
    }
    return item;
  }
  peek() { return this.h[0]; }
  pop() {
    const h = this.h;
    if (!h.length) return undefined;
    const top = h[0];
    const last = h.pop();
    if (h.length) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < h.length && MinHeap.less(h[l], h[m])) m = l;
        if (r < h.length && MinHeap.less(h[r], h[m])) m = r;
        if (m === i) break;
        [h[m], h[i]] = [h[i], h[m]];
        i = m;
      }
    }
    return top;
  }
  // Binary-heap array order (index 0 is the next item to pop).
  items() { return this.h; }
  static less(a, b) { return a.key < b.key || (a.key === b.key && a.seq < b.seq); }
}

/* ------------------------------------------------------------------ */
/* Geometry helpers                                                   */
/* ------------------------------------------------------------------ */
const rad = Math.PI / 180;
function haversineKm(a, b) {
  const lat1 = Array.isArray(a) ? a[0] : a.lat, lon1 = Array.isArray(a) ? a[1] : a.lon;
  const lat2 = Array.isArray(b) ? b[0] : b.lat, lon2 = Array.isArray(b) ? b[1] : b.lon;
  const dl = (lat2 - lat1) * rad, dn = (lon2 - lon1) * rad;
  const h = Math.sin(dl / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dn / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}
function bearing(a, b) {
  const lat1 = a[0] * rad, lat2 = b[0] * rad, dLon = (b[1] - a[1]) * rad;
  const y = Math.sin(dLon) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

/* ------------------------------------------------------------------ */
/* Speeds and travel time                                             */
/* ------------------------------------------------------------------ */
function freeSpeed(edge) { return FREE_SPEED[edge.hw] || 45; }
// Emergency vehicles lose much less speed to congestion.
function speedKmh(edge, congestion, emergency) {
  const c = Math.max(0, Math.min(1, congestion || 0));
  const free = freeSpeed(edge);
  return Math.max(6, free * (1 - (emergency ? 0.15 : 0.72) * c));
}
function edgeMinutes(edge, congestion, emergency) {
  return (edge.km / speedKmh(edge, congestion, emergency)) * 60;
}

/* ------------------------------------------------------------------ */
/* Dijkstra / A* with MinHeap                                         */
/* ------------------------------------------------------------------ */
// traffic: array/typed-array of congestion values indexed by edge id (0..1)
// opts: { closed: Set<edgeId>, banned: Set<edgeId>, emergency, astar, trace, traceLimit }
function search(src, dst, traffic, opts = {}) {
  const { closed, banned, emergency = false, astar = false, trace = false } = opts;
  const traceLimit = opts.traceLimit || 240;
  if (src === dst) return { nodes: [src], edges: [], minutes: 0, km: 0, visited: 1, steps: [] };

  const dist = new Float64Array(NODE_COUNT).fill(Infinity);
  const prevNode = new Int32Array(NODE_COUNT).fill(-1);
  const prevEdge = new Int32Array(NODE_COUNT).fill(-1);
  const done = new Uint8Array(NODE_COUNT);
  const pq = new MinHeap();
  const steps = [];
  const dstLat = NODES[dst][0], dstLng = NODES[dst][1];
  // A* heuristic: straight-line time at the fastest possible road speed. Never overestimates.
  const heur = astar
    ? u => (haversineKm([NODES[u][0], NODES[u][1]], [dstLat, dstLng]) / 80) * 60
    : () => 0;

  dist[src] = 0;
  pq.push(heur(src), src);
  let visited = 0;

  while (pq.size > 0) {
    const { key, val: u } = pq.pop();
    if (done[u]) continue;
    done[u] = 1;
    visited++;
    const g = dist[u];

    let relax = trace && steps.length < traceLimit ? [] : null;
    if (u !== dst) {
      for (const { to: v, id } of ADJ[u]) {
        if (closed && closed.has(id)) continue;
        if (banned && banned.has(id)) continue;
        const nd = g + edgeMinutes(EDGES[id], traffic[id], emergency);
        if (nd < dist[v]) {
          dist[v] = nd; prevNode[v] = u; prevEdge[v] = id;
          pq.push(nd + heur(v), v);
          if (relax) relax.push([v, id, +nd.toFixed(1), 1]);
        } else if (relax) relax.push([v, id, +nd.toFixed(1), 0]);
      }
    }
    if (relax) {
      const items = pq.items();
      const heapTop = [];
      for (let i = 0; i < items.length && i < 12; i++) heapTop.push([items[i].val, +items[i].key.toFixed(1)]);
      steps.push({
        u, g: +g.toFixed(1), key: +key.toFixed(1), heapSize: items.length, heap: heapTop, relax,
        done: u === dst,
      });
    }
    if (u === dst) break;
  }

  if (!done[dst]) return null;
  const nodes = [dst], edges = [];
  for (let n = dst; n !== src; n = prevNode[n]) { edges.unshift(prevEdge[n]); nodes.unshift(prevNode[n]); }
  let km = 0;
  for (const id of edges) km += EDGES[id].km;
  return { nodes, edges, minutes: dist[dst], km, visited, steps };
}

// Route through every stop in the given order (multi-stop = chained searches).
function route(stops, traffic, opts = {}) {
  const nodes = [stops[0]], edges = [];
  let minutes = 0, km = 0, visited = 0;
  for (let i = 1; i < stops.length; i++) {
    const leg = search(stops[i - 1], stops[i], traffic, { ...opts, trace: false });
    if (!leg) return null;
    if (leg.nodes.length > 1) {
      nodes.push(...leg.nodes.slice(1));
      edges.push(...leg.edges);
    }
    minutes += leg.minutes; km += leg.km; visited += leg.visited;
  }
  return { nodes, edges, minutes, km, visited, legs: stops.length - 1 };
}

// Alternative routes: ban one road of the best route at a time, then rank candidates with the MinHeap.
function alternatives(stops, traffic, opts, best, max = 2) {
  if (!best || !best.edges.length) return [];
  const seen = new Set([best.edges.join(',')]);
  const candidates = [];
  // Pick up to 10 roads: the longest ones plus evenly spaced ones along the route.
  const idx = new Set();
  best.edges.forEach((id, i) => { if (i % Math.max(1, Math.floor(best.edges.length / 6)) === 0) idx.add(id); });
  [...best.edges].sort((a, b) => EDGES[b].km - EDGES[a].km).slice(0, 4).forEach(id => idx.add(id));
  for (const id of idx) {
    const r = route(stops, traffic, { ...opts, banned: new Set([...(opts.banned || []), id]) });
    if (!r) continue;
    const sig = r.edges.join(',');
    if (seen.has(sig)) continue;
    seen.add(sig);
    candidates.push(r);
  }
  // Rank candidates by travel time using a min-heap priority queue.
  const pq = new MinHeap();
  for (const r of candidates) pq.push(r.minutes, r);
  const out = [];
  while (pq.size > 0 && out.length < max) out.push(pq.pop().val);
  return out;
}

// Most congested roads: max-heap via negated keys, using the same MinHeap class.
function topCongested(scores, n = 6, allowed = null) {
  const pq = new MinHeap();
  for (let id = 0; id < scores.length; id++) {
    if (allowed && !allowed(id)) continue;
    pq.push(-(scores[id] * 1000 + Math.min(EDGES[id].km, 5)), id);
  }
  const out = [];
  while (pq.size > 0 && out.length < n) out.push(pq.pop().val);
  return out;
}

// Reorder the middle stops to cut total travel time (brute force over permutations, <= 6 stops).
function optimizeOrder(stops, traffic, opts) {
  if (stops.length <= 3) return { stops: stops.slice(), optimized: false, savedMinutes: 0 };
  const startNode = stops[0], endNode = stops[stops.length - 1];
  const middle = stops.slice(1, -1);
  // Pairwise leg times between all stops.
  const all = [startNode, ...middle, endNode];
  const cost = new Map();
  for (let i = 0; i < all.length; i++) for (let j = 0; j < all.length; j++) {
    if (i === j) continue;
    const r = search(all[i], all[j], traffic, { ...opts, trace: false });
    cost.set(all[i] + '>' + all[j], r ? r.minutes : Infinity);
  }
  const orig = stops.reduce((s, n, i) => i ? s + cost.get(stops[i - 1] + '>' + n) : 0, 0);
  let bestOrder = middle.slice(), bestCost = orig;
  const permute = (arr, cur = [], used = new Array(arr.length).fill(false)) => {
    if (cur.length === arr.length) {
      const order = [startNode, ...cur, endNode];
      let c = 0;
      for (let i = 1; i < order.length; i++) c += cost.get(order[i - 1] + '>' + order[i]);
      if (c < bestCost - 1e-6) { bestCost = c; bestOrder = cur.slice(); }
      return;
    }
    for (let i = 0; i < arr.length; i++) {
      if (used[i] || !Number.isFinite(cost.get((cur.length ? cur[cur.length - 1] : startNode) + '>' + arr[i]))) continue;
      used[i] = true; cur.push(arr[i]); permute(arr, cur, used); cur.pop(); used[i] = false;
    }
  };
  permute(middle);
  const newStops = [startNode, ...bestOrder, endNode];
  const changed = newStops.join(',') !== stops.join(',');
  return { stops: newStops, optimized: changed, savedMinutes: changed ? Math.max(0, orig - bestCost) : 0 };
}

/* ------------------------------------------------------------------ */
/* Route presentation: shape, steps, summary                          */
/* ------------------------------------------------------------------ */
function edgeShape(edge, fromNode) {
  return edge.a === fromNode ? edge.shape : edge.shape.slice().reverse();
}
function routeShape(nodes, edges) {
  const pts = [];
  for (let k = 0; k < edges.length; k++) {
    const sh = edgeShape(EDGES[edges[k]], nodes[k]);
    if (pts.length) pts.push(...sh.slice(1)); else pts.push(...sh);
  }
  return pts;
}

function compass(b) {
  return ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'][Math.round(b / 45) % 8];
}
function turnType(before, after) {
  const diff = ((after - before + 540) % 360) - 180;
  const a = Math.abs(diff);
  if (a < 22) return 'straight';
  if (a > 155) return 'uturn';
  const side = diff > 0 ? 'right' : 'left';
  return (a < 55 ? 'slight-' : '') + side;
}
function buildSteps(nodes, edges, traffic, emergency, destName) {
  const groups = [];
  for (let k = 0; k < edges.length; k++) {
    const e = EDGES[edges[k]];
    const name = e.name || CLASS_LABEL[e.hw] || 'the road';
    const prev = groups[groups.length - 1];
    if (prev && prev.name === name) {
      prev.km += e.km; prev.minutes += edgeMinutes(e, traffic[edges[k]], emergency);
      continue;
    }
    const sh = edgeShape(e, nodes[k]);
    groups.push({
      name, km: e.km, minutes: edgeMinutes(e, traffic[edges[k]], emergency),
      start: sh[0], endBearing: bearing(sh[sh.length - 2] || sh[0], sh[sh.length - 1]),
      startBearing: bearing(sh[0], sh[1] || sh[0]), nodeStart: nodes[k],
    });
  }
  const steps = [];
  groups.forEach((g, i) => {
    let type, instruction;
    if (i === 0) { type = 'depart'; instruction = `Head ${compass(g.startBearing)} on ${g.name}`; }
    else {
      type = turnType(groups[i - 1].endBearing, g.startBearing);
      if (type === 'straight') instruction = `Continue on ${g.name}`;
      else if (type === 'uturn') instruction = `Make a U-turn onto ${g.name}`;
      else if (type.startsWith('slight-')) instruction = `Bear ${type.slice(7)} onto ${g.name}`;
      else instruction = `${type === 'right' ? 'Turn right' : 'Turn left'} onto ${g.name}`;
    }
    steps.push({
      type, instruction, road: g.name, km: +g.km.toFixed(2), minutes: Math.max(1, Math.round(g.minutes)),
      at: [g.start[1], g.start[0]], node: g.nodeStart,
    });
  });
  const endNode = nodes[nodes.length - 1];
  steps.push({
    type: 'arrive', instruction: `Arrive at ${destName}`, road: '', km: 0, minutes: 0,
    at: [NODES[endNode][1], NODES[endNode][0]], node: endNode,
  });
  return steps;
}

function mainRoads(nodes, edges) {
  const km = new Map();
  for (const id of edges) {
    const e = EDGES[id];
    if (!e.name) continue;
    km.set(e.name, (km.get(e.name) || 0) + e.km);
  }
  return [...km.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
}
function routeSummary(nodes, edges) {
  const roads = mainRoads(nodes, edges);
  if (!roads.length) return 'Local roads';
  return 'Via ' + roads.slice(0, 2).map(r => r[0]).join(' and ');
}

/* ------------------------------------------------------------------ */
/* Lookups                                                            */
/* ------------------------------------------------------------------ */
function nearestNode(lat, lng) {
  let best = 0, bd = Infinity;
  for (let i = 0; i < NODE_COUNT; i++) {
    const d = haversineKm([lat, lng], [NODES[i][0], NODES[i][1]]);
    if (d < bd) { bd = d; best = i; }
  }
  return { node: best, distKm: bd };
}
function nodeName(i) { return (NODES[i] && NODES[i][2]) || 'Junction'; }
function edgeMidpoint(edge) {
  const sh = edge.shape;
  const i = Math.floor((sh.length - 1) / 2);
  return [(sh[i][0] + sh[i + 1][0]) / 2, (sh[i][1] + sh[i + 1][1]) / 2];
}
function edgeBounds(edge) {
  let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
  for (const p of edge.shape) {
    if (p[0] < minLat) minLat = p[0];
    if (p[0] > maxLat) maxLat = p[0];
    if (p[1] < minLng) minLng = p[1];
    if (p[1] > maxLng) maxLng = p[1];
  }
  return [[minLng, minLat], [maxLng, maxLat]];
}

function networkPayload() {
  return {
    meta: META,
    nodes: NODES,
    edges: EDGES,
    localities: LOCALITIES,
    places: PLACES,
    levels: LEVEL,
    classes: FREE_SPEED,
  };
}

module.exports = {
  META, NODES, EDGES, LOCALITIES, PLACES, NODE_COUNT, EDGE_COUNT, ADJ, EDGE_ADJ,
  FREE_SPEED, CLASS_LABEL, LEVEL,
  MinHeap, haversineKm, bearing, freeSpeed, speedKmh, edgeMinutes,
  search, route, alternatives, topCongested, optimizeOrder,
  edgeShape, routeShape, buildSteps, mainRoads, routeSummary,
  nearestNode, nodeName, edgeMidpoint, edgeBounds, networkPayload,
};
