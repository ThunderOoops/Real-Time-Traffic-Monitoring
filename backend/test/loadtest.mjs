// 150-user load test: concurrent SSE streams + route/search requests.
// Usage: node test/loadtest.mjs [baseUrl]   (env: USERS=150 DURATION=20)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const base = (process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
const USERS = Number(process.env.USERS) || 150;
const DURATION = Number(process.env.DURATION) || 20; // seconds
const net = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'network.json'), 'utf8'));
const nodeCount = net.nodes.length;

// A fixed pool of origin/destination pairs (like a class demo: many students look at the same trips).
const seedRand = (() => { let s = 42; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
const pairs = Array.from({ length: 40 }, () => {
  const a = Math.floor(seedRand() * nodeCount);
  let b = Math.floor(seedRand() * nodeCount);
  if (b === a) b = (b + 17) % nodeCount;
  return [a, b];
});
const queries = ['Charminar', 'HITEC City', 'Ameerpur', 'Gachibowli', 'Koti', 'Secunderabad', 'Miyapur', 'LB Nagar'];

const routeLat = [], searchLat = [], sseLat = [];
let requests = 0, errors = 0, rateLimited = 0, sseEvents = 0, sseConnected = 0, sseFailed = 0;
let bytes = 0;
const statuses = {};

async function timed(fn) {
  const t0 = performance.now();
  try { await fn(); } catch { errors++; }
  return performance.now() - t0;
}

const controller = new AbortController();
const deadline = Date.now() + DURATION * 1000;

// SSE clients
async function sseUser(i) {
  const ac = new AbortController();
  const stop = () => { try { ac.abort(); } catch {} };
  const timer = setTimeout(() => { if (Date.now() >= deadline) stop(); }, DURATION * 1000 + 200);
  try {
    const t0 = performance.now();
    const r = await fetch(base + '/api/stream', { headers: { Accept: 'text/event-stream' }, signal: ac.signal });
    if (!r.ok || !r.body) { sseFailed++; clearTimeout(timer); return; }
    sseConnected++;
    sseLat.push(performance.now() - t0);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (Date.now() < deadline + 100) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = dec.decode(value);
      bytes += chunk.length;
      buf += chunk;
      const matches = buf.match(/event: traffic/g);
      if (matches) { sseEvents += matches.length; buf = buf.slice(buf.lastIndexOf('event: traffic') + 1); }
    }
    stop();
  } catch { /* aborted at end */ }
  clearTimeout(timer);
}

async function requestUser(i) {
  // Wait for the start so all users act together.
  await new Promise(r => setTimeout(r, 300 + (i % 10) * 100));
  let k = i;
  while (Date.now() < deadline) {
    const pair = pairs[k % pairs.length];
    k++;
    const body = {
      stops: pair,
      fuel: k % 3 === 0 ? { vehicle: 'Maruti Swift', passengers: 1 + (k % 3), ac: k % 2 === 0 } : undefined,
      localIncidents: k % 7 === 0 ? [{ type: 'accident', edgeId: (k * 13) % net.edges.length, severity: 0.7 }] : undefined,
    };
    const lat = await timed(async () => {
      const r = await fetch(base + '/api/route', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: controller.signal });
      requests++;
      statuses[r.status] = (statuses[r.status] || 0) + 1;
      bytes += (await r.arrayBuffer()).byteLength;
      if (r.status === 429) rateLimited++;
      if (!r.ok) errors++;
    });
    if (lat < 10_000) routeLat.push(lat);
    if (k % 3 === 0) {
      const q = queries[k % queries.length];
      const t = await timed(async () => {
        const r = await fetch(base + '/api/search?q=' + encodeURIComponent(q), { signal: controller.signal });
        requests++;
        statuses[r.status] = (statuses[r.status] || 0) + 1;
        bytes += (await r.arrayBuffer()).byteLength;
        if (r.status === 429) rateLimited++;
        if (!r.ok) errors++;
      });
      if (t < 10_000) searchLat.push(t);
    }
    await new Promise(r => setTimeout(r, 1500 + Math.random() * 1500));
  }
}

console.log(`Load test: ${USERS} users for ${DURATION}s against ${base}`);
const healthBefore = await (await fetch(base + '/api/health')).json();
const started = Date.now();
const tasks = [];
for (let i = 0; i < USERS; i++) tasks.push(sseUser(i));
for (let i = 0; i < USERS; i++) tasks.push(requestUser(i));
await Promise.allSettled(tasks);
const elapsed = (Date.now() - started) / 1000;
const healthAfter = await (await fetch(base + '/api/health')).json();

const pct = (arr, p) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };
const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
const summary = {
  users: USERS, durationSec: +elapsed.toFixed(1),
  sseConnected, sseFailed, sseEvents, sseEventsPerUser: +(sseEvents / USERS).toFixed(1),
  requests, errors, rateLimited, statuses, mbReceived: +(bytes / 1048576).toFixed(1),
  routeMs: { n: routeLat.length, p50: +pct(routeLat, 50).toFixed(1), p95: +pct(routeLat, 95).toFixed(1), p99: +pct(routeLat, 99).toFixed(1), max: +Math.max(0, ...routeLat).toFixed(1), avg: +avg(routeLat).toFixed(1) },
  searchMs: { n: searchLat.length, p50: +pct(searchLat, 50).toFixed(1), p95: +pct(searchLat, 95).toFixed(1), max: +Math.max(0, ...searchLat).toFixed(1) },
  sseConnectMs: { p50: +pct(sseLat, 50).toFixed(1), p95: +pct(sseLat, 95).toFixed(1) },
  serverMemoryMBBefore: healthBefore.memoryMB, serverMemoryMBAfter: healthAfter.memoryMB,
  serverUptimeSec: healthAfter.uptimeSec,
};
console.log(JSON.stringify(summary, null, 2));
const ok = sseFailed === 0 && errors === 0 && rateLimited === 0 && pct(routeLat, 95) < 1500;
console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL');
process.exit(ok ? 0 : 1);
