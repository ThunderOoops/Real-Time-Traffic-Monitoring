'use strict';
// Simulated live traffic for Hyderabad.
// Realistic rush hours (IST), zone factors, spillback between neighbouring roads and spreading jam waves.
// Swap this module with a real traffic feed later: the rest of the server only uses snapshot() and step().
const g = require('./graph');

const { EDGES, EDGE_COUNT, LEVEL, topCongested, haversineKm } = g;

const HOTSPOTS = [
  // [lat, lng, boost, radius km]
  [17.4474, 78.3762, 0.18, 3.0], // HITEC City / Madhapur
  [17.4375, 78.4483, 0.16, 2.5], // Ameerpet
  [17.4399, 78.4983, 0.14, 3.0], // Secunderabad
  [17.3750, 78.4800, 0.18, 3.0], // Koti / Charminar old city
  [17.4849, 78.4138, 0.12, 3.0], // Kukatpally
  [17.3457, 78.5522, 0.10, 2.5], // LB Nagar
  [17.3950, 78.4400, 0.12, 2.5], // Mehdipatnam
];
const CLASS_FACTOR = { motorway: 0.62, trunk: 0.84, primary: 1.0, secondary: 1.08 };

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function hourIST(now) {
  const d = new Date(now + 5.5 * 3600 * 1000);
  return { hour: d.getUTCHours() + d.getUTCMinutes() / 60, weekday: d.getUTCDay() };
}

// Demand curve (0..1) through the day. Peaks around 9:00 and 18:30 IST.
function demand(now) {
  const { hour, weekday } = hourIST(now);
  const gauss = (mu, s) => Math.exp(-((hour - mu) ** 2) / (2 * s * s));
  let p = 0.18 + 0.34 * gauss(9.0, 1.2) + 0.42 * gauss(18.5, 1.55) + 0.10 * gauss(13.2, 1.4);
  // Night dip: 1 at 02:30 IST, 0 at 14:30 IST
  const night = 0.5 * (1 + Math.cos(((hour - 2.5) * 2 * Math.PI) / 24));
  p *= 1 - 0.35 * night;
  const weekend = weekday === 0 ? 0.78 : weekday === 6 ? 0.88 : 1;
  return clamp(p * weekend, 0.05, 0.95);
}
function rushLabel(now) {
  const { hour, weekday } = hourIST(now);
  const isWeekend = weekday === 0 || weekday === 6;
  if (hour >= 8 && hour < 11) return isWeekend ? 'Weekend morning traffic' : 'Morning rush hour';
  if (hour >= 17 && hour < 21) return isWeekend ? 'Weekend evening traffic' : 'Evening rush hour';
  if (hour >= 11 && hour < 17) return 'Midday traffic';
  if (hour >= 21 || hour < 6) return 'Night traffic';
  return 'Early morning traffic';
}

class TrafficSim {
  constructor(opts = {}) {
    this.tickMs = opts.tickMs || 2000;
    this.seed = opts.seed || 2026;
    this.E = EDGE_COUNT;
    this.live = new Float64Array(this.E);
    this.pulse = new Float64Array(this.E);
    this.target = new Float64Array(this.E);
    this.factor = new Float64Array(this.E);
    this.seq = 0;
    this.incidents = []; // active global incidents (from the database)
    // Static per-road behaviour factor.
    for (let i = 0; i < this.E; i++) {
      const e = EDGES[i];
      let mid = e.shape[Math.floor(e.shape.length / 2)];
      let zone = 1;
      for (const [lat, lng, boost, radius] of HOTSPOTS) {
        const d = haversineKm([mid[0], mid[1]], [lat, lng]);
        if (d < radius) zone += boost * (1 - d / radius);
      }
      // Deterministic hash -> stable differences between roads.
      let hsh = 2166136261;
      for (const ch of (e.name + ':' + i)) { hsh ^= ch.charCodeAt(0); hsh = Math.imul(hsh, 16777619); }
      const bias = 0.86 + ((hsh >>> 0) % 1000) / 1000 * 0.28;
      this.factor[i] = clamp((CLASS_FACTOR[e.hw] || 1) * zone * bias, 0.35, 1.45);
    }
    this.reset();
  }

  reset(seed) {
    if (seed) this.seed = seed;
    this.rand = mulberry32(this.seed);
    this.seq = 0;
    this.pulse.fill(0);
    const now = Date.now();
    const d = demand(now);
    for (let i = 0; i < this.E; i++) {
      this.target[i] = clamp(d * this.factor[i], 0.02, 0.97);
      this.live[i] = clamp(this.target[i] * (0.86 + this.rand() * 0.28), 0.02, 0.97);
    }
    // Warm up so spreading jams exist from the first second.
    for (let k = 60; k > 0; k--) this.step(now - k * 1500, true);
    this.seq = 0;
    this.pulse.fill(0);
  }

  setIncidents(list) { this.incidents = Array.isArray(list) ? list : []; }

  incidentBoost(incidents, out) {
    for (const inc of incidents) {
      if (!inc || inc.edgeId === undefined || !EDGES[inc.edgeId]) continue;
      if (inc.type === 'closure') continue;
      const s = clamp(Number(inc.severity) || 0.8, 0.1, 1);
      const f = inc.type === 'accident' ? 0.40 : inc.type === 'event' ? 0.28 : 0.18;
      out[inc.edgeId] = (out[inc.edgeId] || 0) + s * f;
    }
    return out;
  }

  // Advance the simulation by one tick.
  step(now = Date.now(), warm = false) {
    if (!warm) this.seq++;
    const d = demand(now);
    // Target congestion per road from time of day, zone and road class + incidents.
    const boost = new Float64Array(this.E);
    this.incidentBoost(this.incidents, boost);
    for (let i = 0; i < this.E; i++) {
      this.target[i] = clamp(d * this.factor[i] + Math.min(0.55, boost[i] || 0), 0.02, 0.985);
    }
    const live = this.live, target = this.target, pulse = this.pulse;
    const nextPulse = new Float64Array(this.E);
    // Spawn jam waves (more often in busy hours). Waves spread to neighbouring roads and fade.
    const waveProb = warm ? 0 : 0.05 + 0.20 * d;
    if (this.rand() < waveProb * Math.min(this.E / 1200, 1.6)) {
      const k = Math.floor(this.rand() * this.E);
      const strength = 0.018 + this.rand() * 0.030;
      // Prefer main roads as jam seeds.
      if (EDGES[k].hw !== 'secondary' || this.rand() < 0.45) pulse[k] += strength;
    }
    for (let i = 0; i < this.E; i++) {
      const nbrs = g.EDGE_ADJ[i];
      let nLive = 0, nTarget = 0, nPulse = 0;
      for (let k = 0; k < nbrs.length; k++) {
        const j = nbrs[k];
        nLive += live[j]; nTarget += target[j]; nPulse += pulse[j];
      }
      const n = nbrs.length || 1;
      // Spillback: neighbours above their own normal level pull this road up.
      const spill = 0.10 * (nLive / n - nTarget / n);
      const drift = (target[i] + spill - live[i]) * 0.035;
      const noise = warm ? 0 : (this.rand() - 0.5) * 0.018;
      live[i] = clamp(live[i] + drift + pulse[i] + noise, 0.02, 0.985);
      nextPulse[i] = pulse[i] * 0.90 + (nPulse / n) * 0.10;
    }
    this.pulse = nextPulse;
  }

  // Build the public traffic state. extraIncidents lets one user simulate their own incidents locally.
  compute(extraIncidents) {
    const all = extraIncidents && extraIncidents.length ? this.incidents.concat(extraIncidents) : this.incidents;
    const closedList = [];
    const closed = new Set();
    const boost = new Float64Array(this.E);
    for (const inc of all) {
      if (!inc || !EDGES[inc.edgeId]) continue;
      if (inc.type === 'closure') { if (!closed.has(inc.edgeId)) { closed.add(inc.edgeId); closedList.push(inc.edgeId); } }
      else {
        const s = clamp(Number(inc.severity) || 0.8, 0.1, 1);
        const f = inc.type === 'accident' ? 0.33 : inc.type === 'event' ? 0.26 : 0.16;
        boost[inc.edgeId] += s * f;
      }
    }
    const c = new Float64Array(this.E);
    const level = new Uint8Array(this.E);
    let sum = 0, open = 0, heavy = 0, slow = 0, clear = 0;
    for (let i = 0; i < this.E; i++) {
      let v = clamp(this.live[i] + boost[i], 0.02, 0.99);
      c[i] = v;
      if (closed.has(i)) { level[i] = 3; continue; }
      level[i] = v >= LEVEL.heavy ? 2 : v >= LEVEL.slow ? 1 : 0;
      sum += v; open++;
      if (level[i] === 2) heavy++; else if (level[i] === 1) slow++; else clear++;
    }
    return { c, level, closed, closedList, avg: open ? sum / open : 0, heavy, slow, clear, open };
  }

  // Traffic used by routing/fuel: live congestion plus incidents (global + local).
  routingTraffic(extraIncidents) {
    const state = this.compute(extraIncidents);
    return { c: state.c, closed: state.closed };
  }

  // Full snapshot for API and SSE.
  snapshot(now = Date.now(), seq = this.seq) {
    const state = this.compute([]);
    const scores = Array.from(state.c);
    const top = g.topCongested(scores, 6, id => !state.closed.has(id));
    const cArr = new Array(this.E);
    for (let i = 0; i < this.E; i++) cArr[i] = Math.round(state.c[i] * 100) / 100;
    return {
      seq, at: now, simulated: true, tickMs: this.tickMs,
      c: cArr,
      summary: {
        avg: +(state.avg * 100).toFixed(1),
        heavy: state.heavy, slow: state.slow, clear: state.clear, closed: state.closedList.length,
        closedIds: state.closedList,
        top, rush: rushLabel(now), hourIST: +hourIST(now).hour.toFixed(2),
      },
      incidents: this.incidents.map(i => ({
        id: i.id, type: i.type, edgeId: i.edgeId, severity: i.severity, note: i.note || '',
        startedAt: i.created_at || i.startedAt, expiresAt: i.expires_at || i.expiresAt || null, scope: 'global',
      })),
    };
  }
}

module.exports = { TrafficSim, demand, rushLabel, hourIST };
