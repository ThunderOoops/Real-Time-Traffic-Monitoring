# Hyderabad Traffic · Real-Time Monitoring & Route Optimization

An Apple Maps style live traffic map for Hyderabad. It runs real routing (Dijkstra and A*, with our own heap) on a real OpenStreetMap road graph. It is built for an Advanced Data Structures class demo with 100+ users.

Traffic is **simulated** and clearly labelled "Simulated" in the app. The simulation uses real Hyderabad rush hours (IST), congestion hotspots, jam spreading and closures.

## Features

- Full-screen live map of Hyderabad: 1,704 real roads (1,021 km), traffic colours, moving vehicles, live updates over SSE (Server-Sent Events).
- Live panel: average congestion, heavy/slow/clear/closed counts, trend, history chart (30 min / 2 h / 6 h), most congested roads (ranked with a max-heap, click to fly there), incidents and alerts, "Last updated", offline state.
- Directions: start and destination pickers, up to 6 stops, reverse, stop-order optimization, emergency priority, fastest route plus alternatives, turn-by-turn steps, live ETA that recalculates when traffic changes.
- Fuel and cost estimate (optional): 18 real vehicle models or your own mileage, passengers, AC, petrol price, calibration to your real mileage, range shown as an estimate.
- Search: places, areas and roads. Local index plus cached OpenStreetMap Nominatim search.
- Incident simulator (only your view): add accidents, roadwork or closures to any road. Your stats, routes, map and visualiser change. Other users see normal traffic.
- Algorithm visualiser: step through Dijkstra and A* on real roads. See the min-heap contents, relaxed edges, visited junctions, and the comparison table.
- 3D drive view (Three.js): real road shapes, OpenStreetMap buildings from the repo, CC0 glTF car models, soft shadows, chase camera, speed and turn-by-turn HUD.
- Admin page (`/admin`, password protected): create, delete and clear city-wide incidents; reset the demo for everyone.
- Dark and light themes, mobile bottom sheet, keyboard search (`/`).

## Data attribution

- Road graph, place names and building footprints: © OpenStreetMap contributors, ODbL. Built offline with `tools/build-network.mjs` and `tools/build-buildings.mjs`. Raw Overpass downloads are not committed; the processed data is in `backend/data/network.json` and `backend/data/buildings.json`.
- Map tiles and styles: OpenFreeMap (© OpenMapTiles, data © OpenStreetMap), loaded directly in the browser. No API key.
- 3D car models: Kenney Car Kit, CC0 1.0 (from getcarve.app, stored in `frontend/assets/models`).
- Libraries stored in `frontend/vendor`: MapLibre GL JS 4.7.1, Three.js r128, GLTFLoader r128.

## Requirements

- Node.js **22.5 or newer** (uses the built-in `node:sqlite`). No npm packages are needed.

## Run locally

```bash
cd backend
cp .env.example .env        # optional
# edit .env: set ADMIN_PASSWORD (at least 6 characters)
npm start                   # or: node server.js
```

Open http://127.0.0.1:3000 and http://127.0.0.1:3000/admin.

Without `ADMIN_PASSWORD` the app runs normally and the admin page is disabled.

## Environment variables

| Name | Default | Meaning |
| --- | --- | --- |
| `ADMIN_PASSWORD` | (empty) | Admin password, 6+ characters. Admin is disabled if empty. |
| `ADMIN_SESSION_SECRET` | derived | Secret for signing the admin cookie. Set your own in production. |
| `PORT` | `3000` | HTTP port. |
| `HOST` | `127.0.0.1` (dev) / `0.0.0.0` (production) | Bind address. |
| `DB_PATH` | `backend/data/traffic.db` | SQLite file for history, incidents and search cache. |
| `TICK_MS` | `2000` | Traffic update interval. |
| `HISTORY_MS` | `10000` | How often a history point is saved. |
| `TRUST_PROXY` | off | Set `1` behind a reverse proxy to read `x-forwarded-for`. |
| `SIM_SEED` | `2026` | Simulation seed. |
| `NOMINATIM_URL` | OSM Nominatim | Remote search URL. |
| `ALLOW_ORIGIN` | (empty) | CORS origin if the UI is hosted separately. |

Secrets are only read from environment variables. `backend/.env` is ignored by git.

## Scripts and tests

```bash
# API smoke test (28 checks)
node backend/test/smoke.mjs http://127.0.0.1:3000

# with admin checks (start the server with the same password first)
ADMIN_PASSWORD=your-password node backend/test/smoke.mjs http://127.0.0.1:3000

# 150-user load test: 150 SSE streams plus concurrent route and search requests
USERS=150 DURATION=20 node backend/test/loadtest.mjs http://127.0.0.1:3000
```

Rebuild the data files from Overpass JSON (optional):

```bash
node tools/build-network.mjs roads.json places-osm.json
node --max-old-space-size=6144 tools/build-buildings.mjs buildings.json 12000
```

## Architecture (ADS ideas)

- `backend/graph.js`: adjacency-list graph with real road geometry. Our own binary min-heap priority queue (`MinHeap`). Dijkstra, A* (straight-line distance heuristic at free-flow speed), alternative routes (edge bans + heap ranking), max-heap congestion ranking, stop-order optimization (brute force for up to 6 stops), turn-by-turn steps.
- `backend/traffic.js`: simulated traffic (demand curve, hotspots, spillback, jam pulses, incidents). Swap this module for a real feed later: the server only uses `snapshot()` and `step()`.
- `backend/fuel.js`: fuel and cost estimate.
- `backend/db.js`: SQLite (`node:sqlite`) tables for `traffic_history`, `incidents`, `search_cache`.
- `backend/server.js`: zero-dependency HTTP server, SSE stream, routing cache (12 s, shared by all users), input validation, rate limits, admin API, static files, gzip and ETags.
- `frontend/`: static HTML/CSS/JS. MapLibre map (`js/map.js`), app logic (`js/app.js`), 3D view (`js/view3d.js`), admin page (`admin.html`).

Load sharing for 150 users: traffic is computed once per tick for everyone and sent as a small array; routes and search results are cached on the server; static files are gzip-compressed with ETags; the 3D view loads only when opened.

## Deploy

The app is one long-running Node.js process with a SQLite file. Use a host that runs Node.js 22+ and supports a persistent disk (Render, Railway, Fly.io, a VPS).

Render example (`render.yaml` is in the repo root):

1. Push this repo to GitHub.
2. In Render: **New → Blueprint**, pick the repo.
3. Set `ADMIN_PASSWORD` (and optionally `ADMIN_SESSION_SECRET`) in the service environment. `NODE_ENV=production` makes the server listen on `0.0.0.0`.
4. Add a persistent disk mounted at `/var/data` and set `DB_PATH=/var/data/traffic.db`.
5. Health check path: `/api/health`.

Without a persistent disk the app still works, but history and incidents reset when the service restarts.

Run behind a reverse proxy with HTTPS: set `TRUST_PROXY=1`, so rate limits and admin cookies use the real client address.

## Theme swap (simulation → real API)

Replace `backend/traffic.js` with a module that exposes the same `snapshot()` shape (`c` array of congestion 0..1 per edge, `summary`, `incidents`). Nothing else in the server or frontend needs to change. The "Simulated" badge is in `frontend/index.html`.

## Limits (honest notes)

- Traffic is simulated, not measured. Fuel numbers are estimates.
- The 3D view uses a detailed building set only near the route to stay smooth on laptops and phones.
- Labels in the README and UI say "estimate" for fuel and "simulated" for traffic.
