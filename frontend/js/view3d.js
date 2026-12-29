/* 3D city view. Real OSM roads + buildings, CC0 glTF cars, free map-style camera (Three.js loaded on demand). */
(function () {
  'use strict';
  const el = id => document.getElementById(id);
  const UI = window.UI || {};
  let THREE = null, scene, camera, renderer, ambient, sun, ground, materials = {};
  let roadsGroup, routeGroup, carGroup, buildingsMesh, buildingData = null, preparedModels = [];
  let opened = false, ready = false, starting = null, raf = 0, lastT = 0, hudAcc = 0;
  let opts = null, theme = 'light', effective = null, routePath = null, pathTotal = 1;
  let cars = [], hero = null, heroS = 0, follow = false;
  let LAT0 = 17.42, LNG0 = 78.46, MX = 111320, MY = 110540;
  let bounds = { minx: -1000, maxx: 1000, minz: -1000, maxz: 1000 };
  const view = { yaw: 0.6, pitch: 0.62, dist: 800, tx: 0, tz: 0 };
  const PAL = {
    light: { sky: 0xcfdbe8, fog: 0xcfdbe8, ground: 0xd3d7dd, bldg: [0xf4f5f7, 0xe2e6ec, 0xfbfbfc, 0xd0d6df, 0xe9e2d8], hemi: 0xffffff, hemiG: 0x8d949e, sun: 0xfff3e0, sunI: 1.15, hemiI: 0.95 },
    dark: { sky: 0x0e141c, fog: 0x0e141c, ground: 0x161c24, bldg: [0x2b3542, 0x232c38, 0x333f4e, 0x1e2630], hemi: 0x9dbdff, hemiG: 0x12161d, sun: 0xbfd4ff, sunI: 0.85, hemiI: 0.95 },
  };
  const isSmall = () => window.innerWidth <= 800 || (navigator.maxTouchPoints > 1 && window.innerWidth <= 1024);
  const proj = (lat, lng) => [(lng - LNG0) * MX, (lat - LAT0) * MY];
  const setText = (id, v) => { const n = el(id); if (n) n.textContent = v; };
  const setLoad = t => setText('v3dLoadText', t);

  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = () => res(); s.onerror = () => rej(new Error('Could not load ' + src));
      document.head.appendChild(s);
    });
  }
  async function ensureThree() {
    if (THREE) return;
    if (!window.THREE) await loadScript('vendor/three.min.js');
    if (!window.THREE.GLTFLoader) await loadScript('vendor/GLTFLoader.js');
    THREE = window.THREE;
    if (!THREE || !THREE.WebGLRenderer) throw new Error('The 3D engine could not start.');
  }

  function setOrigin(shape) {
    let minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity;
    for (const p of shape) {
      miny = Math.min(miny, p[1]); maxy = Math.max(maxy, p[1]);
      minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]);
    }
    LAT0 = (miny + maxy) / 2; LNG0 = (minx + maxx) / 2;
    MX = 111320 * Math.cos(LAT0 * Math.PI / 180); MY = 110540;
  }
  function buildPath(shape) {
    // route shape from the API is [lng, lat]; edge shapes and buildings are [lat, lng]
    const pts = shape.map(p => proj(p[1], p[0])), cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
    return { pts, cum, total: cum[cum.length - 1] || 1 };
  }
  function samplePath(path, s) {
    const pts = path.pts, cum = path.cum;
    s = Math.max(0, Math.min(path.total, s));
    let lo = 0, hi = cum.length - 1;
    while (lo < hi - 1) { const m = (lo + hi) >> 1; if (cum[m] <= s) lo = m; else hi = m; }
    const a = pts[lo], b = pts[hi], seg = cum[hi] - cum[lo] || 1e-6, t = (s - cum[lo]) / seg;
    return { x: a[0] + (b[0] - a[0]) * t, z: a[1] + (b[1] - a[1]) * t, dx: (b[0] - a[0]) / seg, dz: (b[1] - a[1]) / seg };
  }
  function ribbon(pos, col, pts, w, y, r, g, b) {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1], c = pts[i];
      let dx = c[0] - a[0], dz = c[1] - a[1];
      const len = Math.hypot(dx, dz) || 1; dx /= len; dz /= len;
      const nx = -dz * w / 2, nz = dx * w / 2;
      pos.push(a[0] + nx, y, a[1] + nz, a[0] - nx, y, a[1] - nz, c[0] - nx, y, c[1] - nz,
        a[0] + nx, y, a[1] + nz, c[0] - nx, y, c[1] - nz, c[0] + nx, y, c[1] + nz);
      for (let k = 0; k < 6; k++) col.push(r, g, b);
    }
  }
  function trafficColor(id) {
    const base = [0.36, 0.39, 0.44];
    if (!effective || !effective.level) return base;
    const mix = [[0.2, 0.78, 0.35], [1.0, 0.62, 0.04], [1.0, 0.23, 0.19], [0.56, 0.56, 0.58]][effective.level[id]] || null;
    if (!mix) return base;
    const k = 0.85;
    return [base[0] + (mix[0] - base[0]) * k, base[1] + (mix[1] - base[1]) * k, base[2] + (mix[2] - base[2]) * k];
  }
  function activeRoute() {
    if (!opts || !opts.route) return null;
    const rs = opts.route.routes || [];
    return rs[Math.max(0, Math.min(rs.length - 1, opts.routeIndex || 0))] || null;
  }
  /* samples of the route to find roads and buildings near it */
  function nearIndex(path, cell, radius) {
    const grid = new Map();
    for (let s = 0; s <= path.total; s += 40) {
      const p = samplePath(path, s), k = Math.floor(p.x / cell) + ',' + Math.floor(p.z / cell);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push([p.x, p.z]);
    }
    const r2 = radius * radius, span = Math.ceil(radius / cell) + 1;
    return (x, z) => {
      const ci = Math.floor(x / cell), cj = Math.floor(z / cell);
      for (let i = -span; i <= span; i++) for (let j = -span; j <= span; j++) {
        const list = grid.get((ci + i) + ',' + (cj + j));
        if (!list) continue;
        for (const q of list) if ((q[0] - x) ** 2 + (q[1] - z) ** 2 <= r2) return true;
      }
      return false;
    };
  }

  function initScene() {
    const host = el('view3dCanvas');
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isSmall() ? 1.5 : 2));
    renderer.setSize(host.clientWidth || window.innerWidth, host.clientHeight || window.innerHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    if ('outputColorSpace' in renderer && THREE.SRGBColorSpace) renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(renderer.domElement);
    scene = new THREE.Scene();
    scene.fog = new THREE.Fog(0xcfdbe8, 600, 9000);
    camera = new THREE.PerspectiveCamera(50, (host.clientWidth || 1) / Math.max(1, host.clientHeight || 1), 2, 90000);
    ambient = new THREE.HemisphereLight(0xffffff, 0x9aa1ab, 1.05);
    scene.add(ambient);
    sun = new THREE.DirectionalLight(0xfff3e0, 1.15);
    sun.position.set(45, 85, 35);
    sun.castShadow = true;
    const sm = isSmall() ? 1024 : 2048;
    sun.shadow.mapSize.set(sm, sm);
    const sc = sun.shadow.camera;
    sc.left = -110; sc.right = 110; sc.top = 110; sc.bottom = -110; sc.near = 1; sc.far = 400;
    sun.shadow.bias = -0.0006;
    scene.add(sun); scene.add(sun.target);
    materials.ground = new THREE.MeshLambertMaterial({ color: 0xb9c0c9 });
    materials.road = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    materials.bldg = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    ground = new THREE.Mesh(new THREE.PlaneGeometry(240000, 240000), materials.ground);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.05;
    ground.receiveShadow = true;
    scene.add(ground);
    roadsGroup = new THREE.Group(); routeGroup = new THREE.Group(); carGroup = new THREE.Group();
    scene.add(roadsGroup); scene.add(routeGroup); scene.add(carGroup);
    applyPalette(theme);
    wirePointer();
    window.addEventListener('resize', onResize);
    ready = false;
  }
  function applyPalette(name) {
    theme = name === 'dark' ? 'dark' : 'light';
    if (!scene) return;
    const p = PAL[theme];
    scene.background = new THREE.Color(p.sky);
    scene.fog.color.setHex(p.fog);
    materials.ground.color.setHex(p.ground);
    ambient.color.setHex(p.hemi); ambient.groundColor.setHex(p.hemiG); ambient.intensity = p.hemiI;
    sun.color.setHex(p.sun); sun.intensity = p.sunI;
  }
  function refreshBuildings() {
    if (!scene) return;
    if (buildingsMesh) { scene.remove(buildingsMesh); buildingsMesh.geometry.dispose(); buildingsMesh = null; }
    if (buildingData && routePath) buildingsMesh = buildBuildings(buildingData, routePath);
    if (buildingsMesh) scene.add(buildingsMesh);
  }
  function applyTheme(name) {
    applyPalette(name);
    refreshBuildings();
  }

  function buildBuildings(data, path) {
    if (!path || !path.pts.length) return null;
    const items = data.items || [];
    const near = nearIndex(path, 400, 650);
    const pal = PAL[theme].bldg;
    const picked = [];
    for (const b of items) {
      const h = Math.max(3, Math.min(160, b[0] || 6));
      const ring = [];
      let cx = 0, cz = 0;
      for (let i = 1; i + 1 < b.length; i += 2) { const q = proj(b[i], b[i + 1]); ring.push(q); cx += q[0]; cz += q[1]; }
      if (ring.length < 3) continue;
      cx /= ring.length; cz /= ring.length;
      if (!near(cx, cz)) continue;
      picked.push({ ring, h, cx, cz, d: 0 });
    }
    // closest to the route sample grid: keep the ones near the route first
    const maxB = isSmall() ? 900 : 2600;
    if (picked.length > maxB) picked.length = maxB;
    const pos = [], col = [];
    for (const b of picked) {
      const base = pal[Math.abs(Math.round(b.cx * 7 + b.cz * 13)) % pal.length];
      const r = ((base >> 16) & 255) / 255, g = ((base >> 8) & 255) / 255, bl = (base & 255) / 255;
      const ring = b.ring, h = b.h, cx = b.cx, cz = b.cz;
      // walls
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], c = ring[(i + 1) % ring.length];
        pos.push(a[0], 0, a[1], c[0], 0, c[1], c[0], h, c[1], a[0], 0, a[1], c[0], h, c[1], a[0], h, a[1]);
        const m = i % 2 ? 0.8 : 1;
        for (let k = 0; k < 6; k++) col.push(r * m, g * m, bl * m);
      }
      // roof fan
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], c = ring[(i + 1) % ring.length];
        pos.push(cx, h, cz, c[0], h, c[1], a[0], h, a[1]);
        for (let k = 0; k < 3; k++) col.push(Math.min(1, r * 1.12), Math.min(1, g * 1.12), Math.min(1, bl * 1.12));
      }
    }
    if (!pos.length) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, materials.bldg);
    mesh.castShadow = true; mesh.receiveShadow = true;
    return mesh;
  }

  async function loadBuildings() {
    if (buildingData) return;
    setLoad('Placing OpenStreetMap buildings…');
    try {
      const r = await fetch('/data/buildings.json');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      buildingData = await r.json();
      refreshBuildings();
    } catch (e) {
      console.warn('3D buildings skipped:', e);
      buildingData = null;
    }
  }

  /* ---------- cars ---------- */
  const CAR_FILES = ['assets/models/car-sedan.glb', 'assets/models/car-suv.glb', 'assets/models/car-hatchback-sports.glb'];
  function loadGLB(url) {
    return new Promise((res, rej) => { new THREE.GLTFLoader().load(url, g => res(g.scene), undefined, rej); });
  }
  async function loadCarModels() {
    const out = [];
    for (const f of CAR_FILES) {
      try { out.push(await loadGLB(f)); } catch (e) { console.warn('Car model not loaded:', f, e); }
    }
    return out;
  }
  function prepCar(model) {
    const rot = new THREE.Group();
    rot.add(model);
    const b0 = new THREE.Box3().setFromObject(model), s0 = new THREE.Vector3();
    b0.getSize(s0);
    if (s0.x > s0.z) rot.rotation.y = Math.PI / 2; // put the long side on Z (forward)
    rot.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(rot), size = new THREE.Vector3(), center = new THREE.Vector3();
    box.getSize(size); box.getCenter(center);
    const scale = 4.4 / (Math.max(size.x, size.z) || 1);
    rot.scale.setScalar(scale);
    rot.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
    const outer = new THREE.Group();
    outer.add(rot);
    return outer;
  }
  function simpleCar() {
    const g = new THREE.Group();
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.85, 4.3), new THREE.MeshLambertMaterial({ color: 0x0a84ff }));
    body.position.y = 0.75; body.castShadow = true; g.add(body);
    const cab = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.7, 2.1), new THREE.MeshLambertMaterial({ color: 0x1c1c1e }));
    cab.position.set(0, 1.45, -0.2); cab.castShadow = true; g.add(cab);
    return g;
  }
  function makeCar(i) {
    let g;
    try { g = preparedModels.length ? preparedModels[i % preparedModels.length].clone(true) : simpleCar(); }
    catch (e) { g = simpleCar(); }
    g.traverse(o => { if (o.isMesh) o.castShadow = true; });
    return g;
  }
  function resetCarsOnPath() {
    while (carGroup.children.length) carGroup.remove(carGroup.children[0]);
    cars = [];
    const N = isSmall() ? 6 : 10;
    for (let i = 0; i < N; i++) {
      const g = makeCar(i);
      if (i === 0) g.scale.setScalar(1.06);
      carGroup.add(g);
      const forward = i % 3 !== 2; // some cars come the other way
      const s = i === 0 ? 0 : (pathTotal * (i * 0.37 % 1));
      cars.push({
        g, forward, s: forward ? s : pathTotal - s,
        factor: i === 0 ? 1 : 0.82 + (i % 4) * 0.06,
        lane: forward ? (i === 0 ? 2.0 : 1.7 + (i % 3) * 0.35) : 2.0 + (i % 2) * 0.4,
      });
    }
    hero = cars[0];
    heroS = 0;
  }

  /* ---------- route, roads, cars ---------- */
  function resetView(total) {
    view.tx = 0; view.tz = 0; // will be set to route midpoint below
    let minx = Infinity, maxx = -Infinity, minz = Infinity, maxz = -Infinity;
    for (const p of routePath.pts) {
      minx = Math.min(minx, p[0]); maxx = Math.max(maxx, p[0]);
      minz = Math.min(minz, p[1]); maxz = Math.max(maxz, p[1]);
    }
    bounds = { minx: minx - 1500, maxx: maxx + 1500, minz: minz - 1500, maxz: maxz + 1500 };
    const mid = samplePath(routePath, total / 2);
    view.tx = mid.x; view.tz = mid.z;
    view.yaw = Math.atan2(-mid.dx, -mid.dz) + 0.5;
    view.pitch = 0.58;
    view.dist = Math.max(240, Math.min(2400, total * 0.2 + 160));
  }
  function rebuildRoute() {
    if (!THREE || !opts) return;
    const r = activeRoute();
    if (!r || !r.shape || r.shape.length < 2) return;
    const shape = r.shape;
    if (opts._newRoute || !routePath) { setOrigin(shape); opts._newRoute = false; follow = false; syncModeBtn(); }
    routePath = buildPath(shape);
    pathTotal = routePath.total;
    resetView(pathTotal);
    setText('v3dTitle', '3D map · ' + (r.mainRoads && r.mainRoads[0] ? r.mainRoads[0] : r.summary || 'Route').replace(/^Via /, ''));

    while (roadsGroup.children.length) { const c = roadsGroup.children.pop(); if (c.geometry) c.geometry.dispose(); }
    while (routeGroup.children.length) { const c = routeGroup.children.pop(); if (c.geometry) c.geometry.dispose(); }
    const nearRoad = nearIndex(routePath, 400, 700);
    const RW = { motorway: 13, trunk: 11, primary: 8.6, secondary: 6.8 };
    const pos = [], col = [];
    const edges = (opts.net && opts.net.edges) || [];
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      const mid = e.shape[Math.floor(e.shape.length / 2)];
      const m = proj(mid[0], mid[1]);
      if (!nearRoad(m[0], m[1])) continue;
      const tc = trafficColor(e.id);
      ribbon(pos, col, e.shape.map(p => proj(p[0], p[1])), RW[e.hw] || 7, 0.03, tc[0], tc[1], tc[2]);
    }
    if (pos.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      const mesh = new THREE.Mesh(geo, materials.road);
      mesh.receiveShadow = true;
      roadsGroup.add(mesh);
    }
    const rpos = [], rcol = [];
    ribbon(rpos, rcol, routePath.pts, 11, 0.1, 0.03, 0.07, 0.15);
    ribbon(rpos, rcol, routePath.pts, 7, 0.16, 0.04, 0.52, 1.0);
    const rgeo = new THREE.BufferGeometry();
    rgeo.setAttribute('position', new THREE.Float32BufferAttribute(rpos, 3));
    rgeo.setAttribute('color', new THREE.Float32BufferAttribute(rcol, 3));
    const rmat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
    routeGroup.add(new THREE.Mesh(rgeo, rmat));

    resetCarsOnPath();
    refreshBuildings();
  }

  /* ---------- driving at real speed, camera, HUD ---------- */
  function driveSpeed() {
    const r = activeRoute();
    if (!r) return 11;
    const mins = Math.max(0.5, r.exactMinutes || r.minutes || 10);
    const kmh = Math.max(15, Math.min(65, r.km / (mins / 60)));
    return kmh / 3.6;
  }
  function updateCars(dt) {
    if (!routePath || !hero) return;
    const base = driveSpeed() * dt;
    for (let i = 0; i < cars.length; i++) {
      const c = cars[i];
      c.s += c.forward ? base * c.factor : -base * c.factor;
      if (c.s > pathTotal) c.s -= pathTotal;
      if (c.s < 0) c.s += pathTotal;
      if (i === 0) heroS = c.s;
      const p = samplePath(routePath, c.s);
      // keep traffic on the left side of the road (India)
      const lx = p.dz * c.lane * (c.forward ? 1 : 1), lz = -p.dx * c.lane;
      c.g.position.set(p.x + lx, 0.02, p.z + lz);
      c.g.rotation.y = c.forward ? Math.atan2(p.dx, p.dz) : Math.atan2(-p.dx, -p.dz);
    }
  }
  function applyCamera() {
    const cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
    camera.position.set(view.tx + Math.sin(view.yaw) * view.dist * cp, 2 + view.dist * sp, view.tz + Math.cos(view.yaw) * view.dist * cp);
    camera.lookAt(view.tx, 0, view.tz);
    camera.far = Math.max(5000, view.dist * 8);
    camera.updateProjectionMatrix();
    // fog scale with zoom so the whole city stays visible from far away
    scene.fog.near = view.dist * 0.7 + 60;
    scene.fog.far = view.dist * 4 + 1200;
    // sun shadow box follows the view target
    sun.position.set(view.tx + 65, 130, view.tz + 55);
    sun.target.position.set(view.tx, 0, view.tz);
    sun.target.updateMatrixWorld();
  }
  function updateCamera(dt) {
    if (follow && hero) {
      const hp = hero.g.position, h = hero.g.rotation.y;
      const k = Math.min(1, dt * 6);
      view.tx += (hp.x - view.tx) * k;
      view.tz += (hp.z - view.tz) * k;
      view.yaw = h + Math.PI;
      if (view.pitch < 0.2) view.pitch = 0.2;
    }
    view.tx = Math.max(bounds.minx, Math.min(bounds.maxx, view.tx));
    view.tz = Math.max(bounds.minz, Math.min(bounds.maxz, view.tz));
    applyCamera();
  }
  function fmtMin(m) { return m < 60 ? m + ' min' : Math.floor(m / 60) + ' hr ' + (m % 60) + ' min'; }
  function updateHud(dt) {
    hudAcc += dt;
    if (hudAcc < 0.15) return;
    hudAcc = 0;
    const r = activeRoute();
    if (!r || !routePath) return;
    const frac = Math.max(0, Math.min(1, heroS / pathTotal));
    setText('v3dSpeed', String(Math.round(driveSpeed() * 3.6)));
    const steps = r.steps || [], distKm = frac * r.km;
    let acc = 0, cur = null;
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s.type === 'arrive') { if (distKm >= r.km - 0.1) cur = s; break; }
      if (distKm < acc + s.km || i === steps.length - 1) { cur = s; break; }
      acc += s.km;
    }
    setText('v3dInstruction', cur ? cur.instruction : 'Follow the route');
    const remKm = Math.max(0, r.km - distKm);
    setText('v3dRemain', remKm < 0.1 ? 'Almost there' : remKm.toFixed(1) + ' km left');
    setText('v3dEta', fmtMin(Math.max(1, Math.round(r.minutes * (1 - frac)))) + ' left');
    const f = r.fuel;
    setText('v3dFuel', f ? '~' + (f.litres * (1 - frac)).toFixed(2) + ' L fuel left (est.)' : '');
  }
  function syncModeBtn() {
    const m = el('v3dMode');
    if (m) m.textContent = follow ? 'City view' : 'Follow car';
  }
  function zoomBy(f) {
    const maxD = Math.max(1200, pathTotal * 1.4);
    view.dist = Math.max(18, Math.min(maxD, view.dist * f));
  }
  function panBy(dx, dy) {
    const h = (renderer && renderer.domElement.clientHeight) || window.innerHeight || 800;
    const scale = (view.dist * 2 * Math.tan((camera.fov * Math.PI / 180) / 2)) / h;
    const s = Math.sin(view.yaw), c = Math.cos(view.yaw);
    // right = (c, -s), forward = (-s, -c)
    view.tx -= (c * dx - s * dy) * scale;
    view.tz -= (-s * dx - c * dy) * scale;
  }
  function wirePointer() {
    const c = renderer.domElement;
    const pts = new Map();
    let pinch = 0;
    c.addEventListener('contextmenu', e => e.preventDefault());
    c.addEventListener('pointerdown', e => {
      try { c.setPointerCapture(e.pointerId); } catch {}
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY, b: e.button });
      if (pts.size === 2) { const a = [...pts.values()]; pinch = Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y); }
    });
    c.addEventListener('pointermove', e => {
      const p = pts.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX; p.y = e.clientY;
      if (pts.size === 1) {
        if (p.b === 2 || p.b === 4 || e.shiftKey) { if (follow) { follow = false; syncModeBtn(); } panBy(dx, dy); }
        else {
          if (follow) { follow = false; syncModeBtn(); }
          view.yaw -= dx * 0.0055;
          view.pitch = Math.max(0.1, Math.min(1.45, view.pitch + dy * 0.0045));
        }
      } else if (pts.size === 2) {
        const a = [...pts.values()];
        const d = Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y);
        if (pinch > 0) zoomBy(pinch / Math.max(1, d));
        pinch = d;
        if (follow) { follow = false; syncModeBtn(); }
        panBy(dx / 2, dy / 2);
      }
    });
    const up = e => { pts.delete(e.pointerId); pinch = 0; };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', e => {
      e.preventDefault();
      if (follow) { follow = false; syncModeBtn(); }
      zoomBy(Math.exp(e.deltaY * 0.0011));
    }, { passive: false });
    c.addEventListener('dblclick', () => {
      if (routePath) { resetView(pathTotal); follow = false; syncModeBtn(); }
    });
  }
  function onResize() {
    if (!opened || !renderer) return;
    const host = el('view3dCanvas');
    const w = host.clientWidth || window.innerWidth, h = host.clientHeight || window.innerHeight;
    renderer.setSize(w, h);
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
  }
  function loop(now) {
    if (!opened || !ready) { raf = 0; return; }
    raf = requestAnimationFrame(loop);
    const dt = Math.min(0.05, Math.max(0.001, (now - lastT) / 1000));
    lastT = now;
    if (hero && routePath) { updateCars(dt); updateCamera(dt); updateHud(dt); }
    renderer.render(scene, camera);
  }

  /* ---------- start, error, public API ---------- */
  function showError(e) {
    const ld = el('v3dLoading'); if (ld) ld.classList.add('hide');
    const box = el('v3dError');
    if (!box) return;
    box.hidden = false;
    const msg = (e && e.message) || 'Your browser may not support WebGL. Try another browser or close extra tabs.';
    box.innerHTML = `<b>The 3D view could not start</b><span>${UI.esc ? UI.esc(msg) : msg}</span><button class="pill-btn" type="button" id="v3dErrClose" style="margin-left:0">Back to map</button>`;
    const b = el('v3dErrClose'); if (b) b.addEventListener('click', () => window.View3D.close());
    const hud = el('v3dHud'); if (hud) hud.hidden = true;
    ready = false;
  }
  async function start() {
    try {
      setLoad('Loading 3D engine…');
      await ensureThree();
      initScene();
      applyPalette(theme);
      rebuildRoute();
      applyCamera();
      await loadBuildings();
      setLoad('Loading car models…');
      const models = await loadCarModels();
      preparedModels = models.map(prepCar);
      resetCarsOnPath();
      const ld = el('v3dLoading'); if (ld) ld.classList.add('hide');
      const hud = el('v3dHud'); if (hud) hud.hidden = false;
      ready = true; lastT = performance.now();
      onResize();
      applyCamera();
      if (!raf) raf = requestAnimationFrame(loop);
    } catch (e) {
      console.error('3D view failed:', e);
      starting = null;
      showError(e);
    }
  }
  function open(o) {
    opts = o || {};
    opts._newRoute = true;
    theme = opts.theme || 'light';
    effective = opts.effective || null;
    const root = el('view3d');
    if (!root) return;
    root.hidden = false;
    opened = true;
    const box = el('v3dError'); if (box) box.hidden = true;
    const hud = el('v3dHud'); if (hud) hud.hidden = true;
    const ld = el('v3dLoading'); if (ld) ld.classList.remove('hide');
    setLoad('Loading 3D engine…');
    if (!ready) {
      if (!starting) starting = start();
      return;
    }
    applyTheme(theme);
    rebuildRoute();
    applyCamera();
    if (ld) ld.classList.add('hide');
    if (hud) hud.hidden = false;
    ready = true; lastT = performance.now();
    onResize();
    if (!raf) raf = requestAnimationFrame(loop);
  }
  function close() {
    if (!opened) return;
    opened = false;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    const root = el('view3d'); if (root) root.hidden = true;
    const cb = opts && opts.onClose;
    if (cb) cb();
  }
  function wireButtons() {
    const c = el('close3d'), m = el('v3dMode');
    if (c) {
      if (UI.icon) c.innerHTML = UI.icon('close', 20);
      c.addEventListener('click', () => window.View3D.close());
    }
    if (m) {
      m.title = 'Switch between the free city map and following the car';
      m.addEventListener('click', () => {
        follow = !follow;
        if (follow) { view.pitch = 0.36; view.dist = 78; }
        else if (routePath) resetView(pathTotal);
        syncModeBtn();
      });
    }
    syncModeBtn();
  }

  window.View3D = {
    _debug() { return { buildings: buildingsMesh ? buildingsMesh.geometry.attributes.position.count : 0, roads: roadsGroup.children.length, route: routeGroup.children.length, dist: view.dist, target: [view.tx, view.tz], cam: camera ? camera.position.toArray() : null, fog: scene ? [scene.fog.near, scene.fog.far] : null, pathTotal, buildingDataItems: buildingData ? (buildingData.items || []).length : 0 }; },
    isOpen: () => opened,
    open,
    close,
    setTheme(name) { applyTheme(name); },
    onTraffic(eff) { effective = eff || null; },
    onRoute(res, routeIndex) {
      if (!opened || !res || !opts) return;
      opts.route = res; opts.routeIndex = routeIndex || 0; opts._newRoute = true;
      if (ready) { rebuildRoute(); applyCamera(); }
    },
  };
  wireButtons();
})();
