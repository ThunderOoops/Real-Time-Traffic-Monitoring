/* 3D drive view. Uses real OSM roads + buildings and CC0 glTF cars (Three.js loaded on demand). */
(function () {
  'use strict';
  const el = id => document.getElementById(id);
  const UI = window.UI || {};
  let THREE = null, scene, camera, renderer, ambient, sun, ground, materials = {};
  let roadsGroup, routeGroup, carGroup, buildingsMesh, buildingData = null, preparedModels = [];
  let opened = false, ready = false, starting = null, raf = 0, lastT = 0, hudAcc = 0;
  let opts = null, theme = 'light', effective = null, routePath = null, pathTotal = 1;
  let cars = [], hero = null, heroS = 0, arrivedAt = 0, wide = false;
  let LAT0 = 17.42, LNG0 = 78.46, MX = 111320, MY = 110540;
  const view = { yaw: 0, pitch: 0.34, dist: 11, tDist: 11, dragging: false, lx: 0, ly: 0 };
  const PAL = {
    light: { sky: 0xcfdbe8, fog: 0xcfdbe8, ground: 0xb9c0c9, bldg: [0xe9ebef, 0xdde1e7, 0xf2f3f5, 0xd2d8e0], hemi: 0xffffff, hemiG: 0x8d949e, sun: 0xfff3e0, sunI: 1.05, hemiI: 0.9 },
    dark: { sky: 0x0e141c, fog: 0x0e141c, ground: 0x161c24, bldg: [0x27303c, 0x202833, 0x2e3845, 0x1b222c], hemi: 0x8fb4ff, hemiG: 0x0a0d12, sun: 0xbfd4ff, sunI: 0.8, hemiI: 0.8 },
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
    const pts = shape.map(p => proj(p[0], p[1])), cum = [0];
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
    const base = [0.44, 0.47, 0.52];
    if (!effective || !effective.level) return base;
    const mix = [[0.2, 0.78, 0.35], [1.0, 0.62, 0.04], [1.0, 0.23, 0.19], [0.56, 0.56, 0.58]][effective.level[id]] || null;
    if (!mix) return base;
    const k = 0.55;
    return [base[0] + (mix[0] - base[0]) * k, base[1] + (mix[1] - base[1]) * k, base[2] + (mix[2] - base[2]) * k];
  }
  function activeRoute() {
    if (!opts || !opts.route) return null;
    const rs = opts.route.routes || [];
    return rs[Math.max(0, Math.min(rs.length - 1, opts.routeIndex || 0))] || null;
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
    scene.fog = new THREE.Fog(0xcfdbe8, 170, 900);
    camera = new THREE.PerspectiveCamera(58, (host.clientWidth || 1) / Math.max(1, host.clientHeight || 1), 0.3, 2500);
    camera.position.set(0, 14, -22);
    ambient = new THREE.HemisphereLight(0xffffff, 0x8d949e, 0.9);
    scene.add(ambient);
    sun = new THREE.DirectionalLight(0xfff3e0, 1.05);
    sun.position.set(45, 85, 35);
    sun.castShadow = true;
    const sm = isSmall() ? 1024 : 2048;
    sun.shadow.mapSize.set(sm, sm);
    const sc = sun.shadow.camera;
    sc.left = -55; sc.right = 55; sc.top = 55; sc.bottom = -55; sc.near = 1; sc.far = 320;
    sun.shadow.bias = -0.0006;
    scene.add(sun); scene.add(sun.target);
    materials.ground = new THREE.MeshLambertMaterial({ color: 0xb9c0c9 });
    materials.road = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    materials.bldg = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    ground = new THREE.Mesh(new THREE.PlaneGeometry(12000, 12000), materials.ground);
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.02;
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
  function applyTheme(name) {
    applyPalette(name);
    if (scene && buildingData && routePath) {
      if (buildingsMesh) { scene.remove(buildingsMesh); buildingsMesh.geometry.dispose(); buildingsMesh = null; }
      buildingsMesh = buildBuildings(buildingData, routePath);
      if (buildingsMesh) scene.add(buildingsMesh);
    }
  }

  function buildBuildings(data, path) {
    if (!path || !path.pts.length) return null;
    const items = data.items || [];
    const cell = 220, grid = new Map();
    for (let s = 0; s <= path.total; s += 45) {
      const p = samplePath(path, s), k = Math.floor(p.x / cell) + ',' + Math.floor(p.z / cell);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push([p.x, p.z]);
    }
    const near = (x, z) => {
      const ci = Math.floor(x / cell), cj = Math.floor(z / cell);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const list = grid.get((ci + i) + ',' + (cj + j));
        if (!list) continue;
        for (const q of list) if ((q[0] - x) ** 2 + (q[1] - z) ** 2 <= 300 * 300) return true;
      }
      return false;
    };
    const maxB = isSmall() ? 520 : 1300;
    const pal = PAL[theme].bldg;
    const pos = [], col = [];
    let count = 0;
    for (const b of items) {
      if (count >= maxB) break;
      const h = Math.max(3, Math.min(140, b[0] || 6));
      const ring = [];
      let cx = 0, cz = 0;
      for (let i = 1; i + 1 < b.length; i += 2) { const q = proj(b[i], b[i + 1]); ring.push(q); cx += q[0]; cz += q[1]; }
      if (ring.length < 3) continue;
      cx /= ring.length; cz /= ring.length;
      if (!near(cx, cz)) continue;
      count++;
      const base = pal[Math.abs(Math.round(cx * 7 + cz * 13)) % pal.length];
      const r = ((base >> 16) & 255) / 255, g = ((base >> 8) & 255) / 255, bl = (base & 255) / 255;
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i], c = ring[(i + 1) % ring.length];
        pos.push(a[0], 0, a[1], c[0], 0, c[1], c[0], h, c[1], a[0], 0, a[1], c[0], h, c[1], a[0], h, a[1]);
        const m = i % 2 ? 0.9 : 1;
        for (let k = 0; k < 6; k++) col.push(r * m, g * m, bl * m);
        pos.push(cx, h, cz, a[0], h, a[1], c[0], h, c[1]);
        for (let k = 0; k < 3; k++) col.push(r * 1.06, g * 1.06, bl * 1.06);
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
      if (buildingsMesh) { scene.remove(buildingsMesh); buildingsMesh.geometry.dispose(); }
      buildingsMesh = buildBuildings(buildingData, routePath);
      if (buildingsMesh) scene.add(buildingsMesh);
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
  function resetCarsOnPath() {
    while (carGroup.children.length) carGroup.remove(carGroup.children[0]);
    cars = [];
    const N = isSmall() ? 5 : 8;
    for (let i = 0; i < N; i++) {
      let g;
      try { g = preparedModels.length ? preparedModels[i % preparedModels.length].clone(true) : simpleCar(); }
      catch (e) { g = simpleCar(); }
      g.traverse(o => { if (o.isMesh) o.castShadow = true; });
      if (i === 0) g.scale.setScalar(1.06);
      carGroup.add(g);
      cars.push({ g, s: i === 0 ? 0 : (pathTotal * i) / N + 14, factor: i === 0 ? 1 : 0.8 + (i % 4) * 0.07, lane: -1.6 - (i % 2) * 0.45 });
    }
    hero = cars[0];
    heroS = 0; arrivedAt = 0;
  }

  /* ---------- route, roads, car reset ---------- */
  function rebuildRoute() {
    if (!THREE || !opts) return;
    const r = activeRoute();
    if (!r || !r.shape || r.shape.length < 2) return;
    const shape = r.shape;
    let originChanged = false;
    if (opts._newRoute || !routePath) { setOrigin(shape); opts._newRoute = false; originChanged = true; }
    routePath = buildPath(shape);
    pathTotal = routePath.total;
    setText('v3dTitle', '3D drive · ' + (r.mainRoads && r.mainRoads[0] ? r.mainRoads[0] : r.summary || 'Route').replace(/^Via /, ''));

    while (roadsGroup.children.length) { const c = roadsGroup.children.pop(); if (c.geometry) c.geometry.dispose(); }
    while (routeGroup.children.length) { const c = routeGroup.children.pop(); if (c.geometry) c.geometry.dispose(); }
    const cell = 260, grid = new Map();
    for (let s = 0; s <= pathTotal; s += 60) {
      const p = samplePath(routePath, s), k = Math.floor(p.x / cell) + ',' + Math.floor(p.z / cell);
      if (!grid.has(k)) grid.set(k, []);
      grid.get(k).push([p.x, p.z]);
    }
    const nearRoad = (x, z) => {
      const ci = Math.floor(x / cell), cj = Math.floor(z / cell);
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
        const l = grid.get((ci + i) + ',' + (cj + j));
        if (l && l.some(q => (q[0] - x) ** 2 + (q[1] - z) ** 2 < 320 * 320)) return true;
      }
      return false;
    };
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
    ribbon(rpos, rcol, routePath.pts, 9.4, 0.12, 0.03, 0.07, 0.15);
    ribbon(rpos, rcol, routePath.pts, 5.6, 0.17, 0.04, 0.52, 1.0);
    const rgeo = new THREE.BufferGeometry();
    rgeo.setAttribute('position', new THREE.Float32BufferAttribute(rpos, 3));
    rgeo.setAttribute('color', new THREE.Float32BufferAttribute(rcol, 3));
    const rmat = new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.DoubleSide });
    routeGroup.add(new THREE.Mesh(rgeo, rmat));

    resetCarsOnPath();
    if (originChanged && scene && buildingData) {
      if (buildingsMesh) { scene.remove(buildingsMesh); buildingsMesh.geometry.dispose(); buildingsMesh = null; }
      buildingsMesh = buildBuildings(buildingData, routePath);
      if (buildingsMesh) scene.add(buildingsMesh);
    }
  }

  /* ---------- driving, camera, HUD ---------- */
  const timeScale = () => (isSmall() ? 5 : 7);
  function driveSpeed() {
    const r = activeRoute();
    if (!r) return 10;
    const mins = Math.max(0.5, r.exactMinutes || r.minutes || 10);
    const kmh = Math.max(12, Math.min(70, r.km / (mins / 60)));
    return kmh / 3.6;
  }
  function updateCars(dt) {
    if (!routePath || !hero) return;
    const step = driveSpeed() * timeScale() * dt;
    for (let i = 0; i < cars.length; i++) {
      const c = cars[i];
      if (i === 0) {
        if (!arrivedAt) {
          c.s += step;
          if (c.s >= pathTotal) {
            c.s = pathTotal; arrivedAt = Date.now();
            setTimeout(() => { if (opened) { c.s = 0; arrivedAt = 0; } }, 2800);
          }
        }
        heroS = c.s;
      } else {
        c.s += step * c.factor;
        if (c.s > pathTotal + 40) c.s = -((i * 17) % 50);
      }
      const p = samplePath(routePath, Math.max(0, Math.min(pathTotal, c.s)));
      const lx = -p.dz * c.lane, lz = p.dx * c.lane;
      c.g.position.set(p.x + lx, 0.02, p.z + lz);
      c.g.rotation.y = Math.atan2(p.dx, p.dz);
    }
  }
  function updateCamera(dt) {
    if (!hero) return;
    const hp = hero.g.position, heading = hero.g.rotation.y;
    if (!view.dragging) view.yaw *= Math.max(0, 1 - dt * 2.2);
    view.dist += (view.tDist - view.dist) * Math.min(1, dt * 6);
    const az = heading + Math.PI + view.yaw, cp = Math.cos(view.pitch), sp = Math.sin(view.pitch);
    const cx = hp.x + Math.sin(az) * view.dist * cp, cz = hp.z + Math.cos(az) * view.dist * cp, cy = 1 + view.dist * sp;
    const k = Math.min(1, dt * 5);
    camera.position.x += (cx - camera.position.x) * k;
    camera.position.y += (cy - camera.position.y) * k;
    camera.position.z += (cz - camera.position.z) * k;
    camera.lookAt(hp.x + Math.sin(heading) * 5, 1.4, hp.z + Math.cos(heading) * 5);
    sun.position.set(hp.x + 45, 85, hp.z + 35);
    sun.target.position.set(hp.x, 0, hp.z);
    sun.target.updateMatrixWorld();
  }
  function fmtMin(m) { return m < 60 ? m + ' min' : Math.floor(m / 60) + ' hr ' + (m % 60) + ' min'; }
  function updateHud(dt) {
    hudAcc += dt;
    if (hudAcc < 0.15) return;
    hudAcc = 0;
    const r = activeRoute();
    if (!r || !routePath) return;
    const frac = Math.max(0, Math.min(1, heroS / pathTotal));
    const ended = heroS >= pathTotal - 0.5;
    setText('v3dSpeed', String(ended ? 0 : Math.round(driveSpeed() * 3.6)));
    const steps = r.steps || [], distKm = frac * r.km;
    let acc = 0, cur = null;
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i];
      if (s.type === 'arrive') { if (distKm >= r.km - 0.1) cur = s; break; }
      if (distKm < acc + s.km || i === steps.length - 1) { cur = s; break; }
      acc += s.km;
    }
    setText('v3dInstruction', ended ? 'You have arrived' : (cur ? cur.instruction : 'Follow the route'));
    const remKm = Math.max(0, r.km * (1 - frac));
    setText('v3dRemain', ended ? 'Destination reached' : remKm < 0.1 ? 'Almost there' : remKm.toFixed(1) + ' km left');
    setText('v3dEta', ended ? 'Arrived' : fmtMin(Math.max(1, Math.round(r.minutes * (1 - frac)))) + ' left');
    const f = r.fuel;
    setText('v3dFuel', f ? '~' + (f.litres * (1 - frac)).toFixed(2) + ' L fuel left (est.)' : '');
  }
  function wirePointer() {
    const c = renderer.domElement;
    c.addEventListener('pointerdown', e => {
      view.dragging = true; view.lx = e.clientX; view.ly = e.clientY;
      try { c.setPointerCapture(e.pointerId); } catch {}
    });
    c.addEventListener('pointermove', e => {
      if (!view.dragging) return;
      const dx = e.clientX - view.lx, dy = e.clientY - view.ly;
      view.lx = e.clientX; view.ly = e.clientY;
      view.yaw = Math.max(-2.2, Math.min(2.2, view.yaw - dx * 0.0045));
      view.pitch = Math.max(0.1, Math.min(1.25, view.pitch + dy * 0.0035));
    });
    const up = () => { view.dragging = false; };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('wheel', e => {
      e.preventDefault();
      view.tDist = Math.max(6, Math.min(46, view.tDist + e.deltaY * 0.02));
    }, { passive: false });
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
      await loadBuildings();
      setLoad('Loading car models…');
      const models = await loadCarModels();
      preparedModels = models.map(prepCar);
      if (preparedModels.length) resetCarsOnPath();
      const ld = el('v3dLoading'); if (ld) ld.classList.add('hide');
      const hud = el('v3dHud'); if (hud) hud.hidden = false;
      ready = true; lastT = performance.now();
      onResize();
      if (!raf) raf = requestAnimationFrame(loop);
    } catch (e) {
      console.error('3D view failed:', e);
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
    view.yaw = 0; view.pitch = 0.34; view.tDist = wide ? 26 : 11; view.dist = view.tDist;
    if (!ready) {
      if (!starting) starting = start();
      return;
    }
    applyTheme(theme);
    rebuildRoute();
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
    view.dragging = false;
    const cb = opts && opts.onClose;
    if (cb) cb();
  }
  function wireButtons() {
    const c = el('close3d'), m = el('v3dMode');
    if (c) {
      if (UI.icon) c.innerHTML = UI.icon('close', 20);
      c.addEventListener('click', () => window.View3D.close());
    }
    if (m) m.addEventListener('click', () => {
      wide = !wide;
      view.tDist = wide ? 26 : 11;
      view.pitch = wide ? 0.55 : 0.34;
      m.textContent = wide ? 'Wide camera' : 'Chase camera';
    });
  }

  window.View3D = {
    isOpen: () => opened,
    open,
    close,
    setTheme(name) { applyTheme(name); },
    onTraffic(eff) { effective = eff || null; },
    onRoute(res, routeIndex) {
      if (!opened || !res || !opts) return;
      opts.route = res; opts.routeIndex = routeIndex || 0; opts._newRoute = true;
      if (ready) rebuildRoute();
    },
  };
  wireButtons();
})();
