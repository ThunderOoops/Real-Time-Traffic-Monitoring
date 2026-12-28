// Data structures: adjacency-list graph, binary min-heap used as a priority queue
const NODES = [['Miyapur',17.4968,78.3614],['Kukatpally',17.4849,78.4138],['HITEC City',17.4474,78.3762],
['Gachibowli',17.4401,78.3489],['Jubilee Hills',17.4326,78.4071],['Banjara Hills',17.4156,78.4347],
['Ameerpet',17.4375,78.4483],['Begumpet',17.4440,78.4660],['Secunderabad',17.4399,78.4983],
['Tarnaka',17.4284,78.5388],['Uppal',17.4058,78.5591],['LB Nagar',17.3457,78.5522],
['Dilsukhnagar',17.3688,78.5247],['Koti',17.3850,78.4867],['Charminar',17.3616,78.4747],
['Mehdipatnam',17.3950,78.4400]];
const LINKS = '0-1 0-2 0-3 1-2 1-6 1-7 2-3 2-4 3-4 3-15 4-5 4-6 5-6 5-15 5-13 6-7 7-8 8-9 8-13 9-10 10-11 10-12 11-12 12-13 12-14 13-14 14-15 13-15';

function km(a, b) {
  const r = Math.PI / 180;
  const h = Math.sin((b[1]-a[1])*r/2)**2 + Math.cos(a[1]*r)*Math.cos(b[1]*r)*Math.sin((b[2]-a[2])*r/2)**2;
  return 12742 * Math.asin(Math.sqrt(h));
}
const EDGES = LINKS.split(' ').map((s, id) => {
  const [a, b] = s.split('-').map(Number);
  return { id, a, b, km: +(km(NODES[a], NODES[b]) * 1.25).toFixed(2) };
});
const ADJ = NODES.map(() => []);
EDGES.forEach(e => { ADJ[e.a].push([e.b, e]); ADJ[e.b].push([e.a, e]); });

class MinHeap {
  constructor() { this.h = []; }
  get size() { return this.h.length; }
  push(key, val) {
    const h = this.h; h.push({ key, val });
    for (let i = h.length - 1; i > 0;) {
      const p = (i - 1) >> 1;
      if (h[p].key <= h[i].key) break;
      [h[p], h[i]] = [h[i], h[p]]; i = p;
    }
  }
  pop() {
    const h = this.h, top = h[0], last = h.pop();
    if (h.length) {
      h[0] = last;
      for (let i = 0;;) {
        let m = i;
        for (const c of [2*i+1, 2*i+2]) if (c < h.length && h[c].key < h[m].key) m = c;
        if (m === i) break;
        [h[m], h[i]] = [h[i], h[m]]; i = m;
      }
    }
    return top;
  }
}

// Simulated live traffic (0.03 = empty, 0.95 = jam): peak hours in IST plus a slow wave
function traffic(events = {}, now = Date.now()) {
  const hr = ((now / 36e5) + 5.5) % 24;
  const base = (hr >= 8 && hr < 11) || (hr >= 17 && hr < 21) ? 0.55 : (hr >= 23 || hr < 6) ? 0.1 : 0.32;
  return EDGES.map(e => {
    let c = base + 0.25 * Math.sin(now / 45000 + e.id * 2.4);
    if ((events.accidents || []).includes(e.id)) c += 0.45;
    return +Math.min(0.95, Math.max(0.03, c)).toFixed(2);
  });
}
// km/h. Emergency vehicles are slowed much less by congestion
const speed = (c, emergency) => 50 * (1 - (emergency ? 0.2 : 0.75) * c);
const minutes = (e, c, emergency) => e.km / speed(c, emergency) * 60;

// Dijkstra, or A* when astar=true. Heuristic = straight line at 50 km/h (never overestimates)
function search(src, dst, t, { astar, emergency, closed = [], banned = -1, trace } = {}) {
  const heur = n => astar ? km(NODES[n], NODES[dst]) / 50 * 60 : 0;
  const dist = NODES.map(() => Infinity), prev = [], done = new Set(), pq = new MinHeap(), steps = [];
  dist[src] = 0; pq.push(heur(src), src);
  while (pq.size) {
    const { key, val: u } = pq.pop();
    if (done.has(u)) continue;
    done.add(u);
    if (u !== dst) for (const [v, e] of ADJ[u]) {
      if (closed.includes(e.id) || e.id === banned) continue;
      const d = dist[u] + minutes(e, t[e.id], emergency);
      if (d < dist[v]) { dist[v] = d; prev[v] = [u, e.id]; pq.push(d + heur(v), v); }
    }
    if (trace) steps.push({ node: u, key: +key.toFixed(1), heap: pq.h.map(x => [x.val, +x.key.toFixed(1)]) });
    if (u === dst) break;
  }
  if (!done.has(dst)) return null;
  const nodes = [dst], edges = [];
  for (let n = dst; n !== src; n = prev[n][0]) { edges.unshift(prev[n][1]); nodes.unshift(prev[n][0]); }
  return { nodes, edges, minutes: dist[dst], visited: done.size, steps };
}

// Route through every stop in the order given
function route(stops, t, opts) {
  const out = { nodes: [stops[0]], edges: [], minutes: 0, visited: 0, steps: [] };
  for (let i = 1; i < stops.length; i++) {
    const r = search(stops[i-1], stops[i], t, { ...opts, trace: i === 1 });
    if (!r) return null;
    out.nodes.push(...r.nodes.slice(1)); out.edges.push(...r.edges);
    out.minutes += r.minutes; out.visited += r.visited;
    if (i === 1) out.steps = r.steps;
  }
  return out;
}

// Alternates: block one road of the best route at a time, keep the fastest distinct results
function alternatives(stops, t, opts, best) {
  const seen = new Set([best.edges.join()]), pq = new MinHeap();
  for (const id of new Set(best.edges)) {
    const r = route(stops, t, { ...opts, banned: id });
    if (r && !seen.has(r.edges.join())) { seen.add(r.edges.join()); pq.push(r.minutes, r); }
  }
  const out = [];
  while (pq.size && out.length < 2) out.push(pq.pop().val);
  return out;
}

// Max-heap by congestion (negated key)
function congested(t, n = 5) {
  const pq = new MinHeap();
  EDGES.forEach(e => pq.push(-t[e.id], e.id));
  return Array.from({ length: n }, () => pq.pop().val);
}
module.exports = { NODES, EDGES, MinHeap, traffic, search, route, alternatives, congested };
