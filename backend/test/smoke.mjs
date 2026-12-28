// Smoke test for the API. Usage: node test/smoke.mjs [baseUrl]
// Optional: ADMIN_PASSWORD=... node test/smoke.mjs (also tests admin login + incidents + reset on a test database)
const base = (process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/$/, '');
let failed = 0;
const check = (name, cond, info = '') => {
  if (cond) console.log('PASS', name, info ? '- ' + info : '');
  else { failed++; console.log('FAIL', name, info ? '- ' + info : ''); }
};
async function req(path, opts = {}) {
  const r = await fetch(base + path, opts);
  let body = null;
  try { body = await r.json(); } catch {}
  return { status: r.status, body, headers: r.headers };
}
const post = (path, data, headers = {}) => req(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) });

const health = await req('/api/health');
check('health', health.status === 200 && health.body.ok === true, `roads=${health.body?.graph?.roads} junctions=${health.body?.graph?.junctions}`);

const net = await req('/api/network');
check('network', net.status === 200 && Array.isArray(net.body.edges) && net.body.edges.length > 500 && net.body.edges[0].shape.length >= 2,
  `${net.body?.edges?.length} roads, ${net.body?.nodes?.length} nodes`);

const traffic = await req('/api/traffic');
const E = net.body.edges.length;
check('traffic snapshot', traffic.status === 200 && traffic.body.c.length === E && traffic.body.summary.top.length > 0,
  `avg=${traffic.body?.summary?.avg}% heavy=${traffic.body?.summary?.heavy} slow=${traffic.body?.summary?.slow} clear=${traffic.body?.summary?.clear}`);

// Route with fuel and emergency
const route = await post('/api/route', {
  stops: [0, 600], emergency: false,
  fuel: { vehicle: 'Maruti Swift', passengers: 2, ac: true, fuelPrice: 107 },
});
check('route ok', route.status === 200 && route.body.routes?.length >= 1, `${route.body?.routes?.[0]?.minutes} min, ${route.body?.routes?.[0]?.km} km, alts=${route.body?.routes?.length - 1}`);
check('route steps', route.body?.routes?.[0]?.steps?.length >= 2, `${route.body?.routes?.[0]?.steps?.length} steps`);
check('route fuel estimate', route.body?.routes?.[0]?.fuel?.estimate === true && route.body.routes[0].fuel.rangeLitres.length === 2,
  `${route.body?.routes?.[0]?.fuel?.litres} L (${route.body?.routes?.[0]?.fuel?.rangeLitres?.join('-')})`);
check('dijkstra vs astar', route.body?.comparison?.dijkstra?.visited >= route.body?.comparison?.astar?.visited && route.body.comparison.dijkstra.minutes === route.body.comparison.astar.minutes,
  `visited ${route.body?.comparison?.dijkstra?.visited} vs ${route.body?.comparison?.astar?.visited}, ${route.body?.comparison?.dijkstra?.ms}ms vs ${route.body?.comparison?.astar?.ms}ms`);

// Fuel is optional
const noFuel = await post('/api/route', { stops: [0, 600] });
check('route without fuel', noFuel.status === 200 && noFuel.body.routes[0].fuel === null);

// Validation
const bad1 = await post('/api/route', { stops: [5] });
check('rejects 1 stop', bad1.status === 400);
const bad2 = await post('/api/route', { stops: [0, 0] });
check('rejects duplicate stops', bad2.status === 400);
const bad3 = await post('/api/route', { stops: [0, 999999] });
check('rejects bad stop', bad3.status === 400);
const bad4 = await post('/api/route', { stops: [0, 600], fuel: { mileage: -3 } });
check('rejects bad mileage', bad4.status === 400);
const bad5 = await post('/api/route', { stops: [0, 600], localIncidents: [{ type: 'closure', edgeId: 99999 }] });
check('rejects bad incident', bad5.status === 400);

// Multi-stop + optimize + emergency
const multi = await post('/api/route', { stops: [0, 200, 400, 600], optimizeOrder: true, emergency: true, localIncidents: [{ type: 'accident', edgeId: route.body.routes[0].edges[1], severity: 0.9 }] });
check('multi-stop route', multi.status === 200 && multi.body.routes[0].km > 0, `optimized=${multi.body?.optimized}, saved=${multi.body?.savedMinutes} min`);

// Closure on a stop can make route impossible -> helpful error or alternate path
const closeAll = await post('/api/route', { stops: [0, 600], localIncidents: net.body.edges.filter(e => e.a === 0 || e.b === 0).map(e => ({ type: 'closure', edgeId: e.id })) });
check('closure with no exit', closeAll.status === 400 && /No route/i.test(closeAll.body?.error || ''), closeAll.body?.error || '');

// Visualiser
const vis = await post('/api/visualise', { from: 0, to: 600, algorithm: 'astar' });
check('visualise', vis.status === 200 && vis.body.steps?.length > 2 && vis.body.found === true, `${vis.body?.steps?.length} steps, visited=${vis.body?.visited}`);
const visBad = await post('/api/visualise', { from: 0, to: 0, algorithm: 'astar' });
check('visualise validation', visBad.status === 400);

// Search
const search = await req('/api/search?q=charminar');
check('search local', search.status === 200 && search.body.results.some(r => /charminar/i.test(r.name)), search.body?.results?.[0]?.name || '');
const search2 = await req('/api/search?q=');
check('search empty query', search2.status === 200 && search2.body.results.length === 0);

// History
const hist = await req('/api/history?minutes=15');
check('history endpoint', hist.status === 200 && Array.isArray(hist.body.points));

// SSE first event
const ac = new AbortController();
try {
  const r = await fetch(base + '/api/stream', { headers: { Accept: 'text/event-stream' }, signal: ac.signal });
  const reader = r.body.getReader();
  let text = '';
  const t0 = Date.now();
  while (Date.now() - t0 < 4000 && !/event: traffic/.test(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  check('SSE stream', r.status === 200 && /event: (history|traffic)/.test(text) && /event: traffic/.test(text));
} catch (e) { check('SSE stream', false, e.message); } finally { ac.abort(); }

// Admin (only when a password is provided)
if (process.env.ADMIN_PASSWORD) {
  const badLogin = await post('/api/admin/login', { password: 'wrong-password' });
  check('admin rejects wrong password', badLogin.status === 401);
  const login = await post('/api/admin/login', { password: process.env.ADMIN_PASSWORD });
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
  check('admin login', login.status === 200 && cookie.startsWith('tr_admin='));
  const unauth = await post('/api/admin/incidents', { type: 'accident', edgeId: 1 });
  check('admin create needs login', unauth.status === 401);
  const created = await post('/api/admin/incidents', { type: 'accident', edgeId: route.body.routes[0].edges[0], severity: 0.9, note: 'smoke test', minutes: 5 }, { Cookie: cookie });
  check('admin create incident', created.status === 201 && created.body.incident?.id > 0, `id=${created.body?.incident?.id}`);
  const t2 = await req('/api/traffic');
  check('incident appears in traffic', t2.body.incidents.some(i => i.id === created.body.incident.id));
  const del = await req('/api/admin/incidents/' + created.body.incident.id, { method: 'DELETE', headers: { Cookie: cookie } });
  check('admin delete incident', del.status === 200);
  const reset = await post('/api/admin/reset', {}, { Cookie: cookie });
  check('admin reset demo', reset.status === 200 && reset.body.reset === true);
} else {
  console.log('SKIP admin tests (set ADMIN_PASSWORD env to run them)');
}

console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed');
process.exit(failed ? 1 : 0);
