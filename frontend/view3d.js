// 3D city in three.js: real road shapes, traffic that moves with live congestion, chase camera. Buildings are stylised.
(() => {
let R, scene, cam, sun, world, cars = [], ego, beacons = [], sig = '', routeSig = '', path, drive = false, dist = 0, prev = 0;
let yaw = .6, pitch = .75, range = 420; const target = new THREE.Vector3();
const box = $('map3d');
const V = p => new THREE.Vector3((p[1] - 78.46) * 10620, 0, -(p[0] - 17.42) * 11054);
const mat = (color, o) => new THREE.MeshStandardMaterial(Object.assign({ color, roughness: .6, metalness: .1 }, o));
const track = pts => { const c = [0]; for (let i = 1; i < pts.length; i++) c.push(c[i - 1] + pts[i].distanceTo(pts[i - 1])); return { pts, c, len: c[c.length - 1] || 1 }; };
function at(t, d) {
  let i = 1; while (i < t.c.length - 1 && t.c[i] < d) i++;
  const a = t.pts[i - 1], b = t.pts[i], dir = b.clone().sub(a).normalize();
  return { p: a.clone().lerp(b, Math.min(1, Math.max(0, (d - t.c[i - 1]) / (t.c[i] - t.c[i - 1] || 1)))), dir };
}
function ribbon(pts, w, y, material) {
  const v = [], idx = [];
  pts.forEach((p, i) => {
    const d = pts[Math.min(i + 1, pts.length - 1)].clone().sub(pts[Math.max(i - 1, 0)]).normalize();
    v.push(p.x - d.z * w / 2, y, p.z + d.x * w / 2, p.x + d.z * w / 2, y, p.z - d.x * w / 2);
    if (i) { const k = i * 2; idx.push(k - 2, k - 1, k, k - 1, k + 1, k); }
  });
  const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3)); g.setIndex(idx); g.computeVertexNormals();
  const m = new THREE.Mesh(g, material); m.material.side = THREE.DoubleSide; m.receiveShadow = true; return m;
}
function profile(points, depth, material) {
  const s = new THREE.Shape(); points.forEach((p, i) => i ? s.lineTo(...p) : s.moveTo(...p));
  const g = new THREE.ExtrudeGeometry(s, { depth, bevelThickness: .18, bevelSize: .18, bevelSegments: 3 }); g.translate(0, 0, -depth / 2);
  const m = new THREE.Mesh(g, material); m.castShadow = true; return m;
}
const glass = mat(0x0b1220, { roughness: .08, metalness: .7 }), tyre = mat(0x0a0a0a), wheel = new THREE.CylinderGeometry(.42, .42, .3, 18).rotateX(Math.PI / 2);
function car(color) {
  const g = new THREE.Group();
  g.add(profile([[-2.3, .45], [2.25, .45], [2.35, .85], [1.6, 1.08], [-1.9, 1.15], [-2.35, .95]], 1.7, mat(color, { roughness: .25, metalness: .55 })),
    profile([[-1.6, 1.15], [1.15, 1.1], [.3, 1.72], [-.7, 1.75]], 1.45, glass));
  [[1.45, .92], [1.45, -.92], [-1.45, .92], [-1.45, -.92]].forEach(([x, z]) => { const w = new THREE.Mesh(wheel, tyre); w.position.set(x, .42, z); g.add(w); });
  [[2.5, 0xffffff], [-2.5, 0xff2233]].forEach(([x, c]) => { const l = new THREE.Mesh(new THREE.BoxGeometry(.08, .14, 1.4), new THREE.MeshBasicMaterial({ color: c })); l.position.set(x, .85, 0); g.add(l); });
  return g;
}
const heat = id => events.closed.includes(id) ? 0x6b7280 : data.traffic[id] > .6 ? 0xff453a : data.traffic[id] > .35 ? 0xffa421 : 0x30d158;
function build() {
  if (world) scene.remove(world);
  world = new THREE.Group(); scene.add(world); cars = []; beacons = []; routeSig = '';
  const dark = document.documentElement.dataset.theme === 'dark', sky = dark ? 0x0c1017 : 0xdfe5ec;
  scene.background = new THREE.Color(sky); scene.fog = new THREE.Fog(sky, 350, 1500);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(9000, 9000).rotateX(-Math.PI / 2), mat(dark ? 0x141a24 : 0xcbd2da, { roughness: 1 }));
  ground.position.y = -.1; ground.receiveShadow = true; world.add(ground);
  const tracks = data.edges.map(e => track(shape(e.id).map(V))), near = new Set(), key = (x, z) => Math.round(x / 9) + ',' + Math.round(z / 9);
  tracks.forEach(t => { for (let d = 0; d < t.len; d += 4) { const { p } = at(t, d); near.add(key(p.x, p.z)); } });
  data.edges.forEach((e, i) => {
    const t = tracks[i];
    world.add(ribbon(t.pts, 10, .05, mat(dark ? 0x2a3140 : 0x5b6370)), ribbon(t.pts, .3, .12, new THREE.MeshBasicMaterial({ color: 0xe8edf2 })));
    const glow = ribbon(t.pts, 12.5, .02, new THREE.MeshBasicMaterial({ color: heat(e.id) })); glow.userData.id = e.id; world.add(glow);
    const n = events.closed.includes(e.id) ? 0 : Math.min(Math.round(1 + data.traffic[e.id] * t.len / 25), 12);
    for (let k = 0; k < n && cars.length < 220; k++) {
      const m = car([0xf4f5f7, 0x8b95a5, 0x2b2f36, 0x9b1c2c, 0x1f4e8c][cars.length % 5]); world.add(m);
      cars.push({ m, t, id: e.id, d: t.len * k / n, way: k % 2 ? -1 : 1 });
    }
    if (events.accidents.includes(e.id)) { const b = new THREE.Mesh(new THREE.OctahedronGeometry(3), mat(0xff453a, { emissive: 0xff453a })); b.position.copy(at(t, t.len / 2).p).setY(10); world.add(b); beacons.push(b); }
  });
  let seed = 7; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const spots = [];
  tracks.forEach(t => { for (let d = 8; d < t.len && spots.length < 2600; d += 11) [-1, 1].forEach(s => {
    const { p, dir } = at(t, d), o = 16 + rnd() * 22, x = p.x + dir.z * o * s, z = p.z - dir.x * o * s;
    if (!near.has(key(x, z))) spots.push([x, z, 5 + rnd() * rnd() * 34, Math.atan2(-dir.z, dir.x)]);
  }); });
  const city = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1).translate(0, .5, 0), mat(dark ? 0x222b3a : 0xf1f3f6, { roughness: .85 }), spots.length), o = new THREE.Object3D();
  spots.forEach(([x, z, h, a], i) => { o.position.set(x, 0, z); o.rotation.y = a; o.scale.set(6 + rnd() * 4, h, 6 + rnd() * 4); o.updateMatrix(); city.setMatrixAt(i, o.matrix); });
  city.castShadow = city.receiveShadow = true; world.add(city);
  data.nodes.forEach((n, i) => {
    const c = document.createElement('canvas'); c.width = 512; c.height = 64; const x = c.getContext('2d');
    x.font = '600 32px Overpass,sans-serif'; x.textAlign = 'center'; x.fillStyle = dark ? '#fff' : '#111827'; x.fillText(n[0], 256, 42);
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), depthTest: false })); s.scale.set(56, 7, 1); s.position.copy(V(pos(i))).setY(22); world.add(s);
  });
}
function route() {
  if (path) world.remove(path.mesh, ego);
  path = null; if (!last) return;
  const r = [last.dijkstra, ...last.alternatives][chosen], pts = [];
  r.edges.forEach((id, k) => { const s = shape(id).map(V); if (data.edges[id].a !== r.nodes[k]) s.reverse(); pts.push(...s.slice(pts.length ? 1 : 0)); });
  if (pts.length < 2) return;
  path = track(pts); path.r = r; path.mesh = ribbon(pts, 3.4, .25, new THREE.MeshBasicMaterial({ color: 0x3e8bff, transparent: true, opacity: .9 }));
  ego = car(0x2f7cff); world.add(path.mesh, ego); dist = 0; target.copy(pts[0]);
}
function place(m, t, d, way) {
  const { p, dir } = at(t, d); dir.multiplyScalar(way);
  m.position.set(p.x + dir.z * 2.6, 0, p.z - dir.x * 2.6); m.rotation.y = Math.atan2(-dir.z, dir.x); // keep left
  return { p, dir };
}
function frame(now) {
  requestAnimationFrame(frame);
  const dt = Math.min(.05, (now - prev) / 1000); prev = now;
  if (box.style.display !== 'block') return;
  cars.forEach(c => { c.d = (c.d + c.way * speedOn(c.id) * .45 * dt + c.t.len) % c.t.len; place(c.m, c.t, c.d, c.way); });
  beacons.forEach(b => { b.rotation.y += dt * 2; b.scale.setScalar(1 + .2 * Math.sin(now / 200)); });
  let goal = null;
  if (path) {
    dist = (dist + 18 * dt) % path.len;
    const { p, dir } = place(ego, path, dist, 1);
    if (drive) { goal = ego.position.clone().addScaledVector(dir, -24).setY(11); target.lerp(p.addScaledVector(dir, 14).setY(2), .12); }
    $('hud').textContent = drive ? `${Math.round((path.len - dist) / 100 * 10) / 10} km left ${$('vehicle').value || $('mileage').value ? '· trip fuel ' + predict(path.r).toFixed(2) + ' L' : ''}` : '';
  }
  if (goal) cam.position.lerp(goal, .08);
  else cam.position.set(target.x + range * Math.cos(pitch) * Math.sin(yaw), range * Math.sin(pitch), target.z + range * Math.cos(pitch) * Math.cos(yaw));
  cam.lookAt(target);
  sun.position.set(target.x + 150, 260, target.z + 100); sun.target.position.copy(target);
  R.render(scene, cam);
}
function size() { const w = box.clientWidth, h = box.clientHeight; R.setSize(w, h); cam.aspect = w / h; cam.updateProjectionMatrix(); }
function init() {
  R = new THREE.WebGLRenderer({ antialias: true }); R.setPixelRatio(Math.min(devicePixelRatio, 1.5)); R.shadowMap.enabled = true; R.shadowMap.type = THREE.PCFSoftShadowMap;
  box.append(R.domElement); box.insertAdjacentHTML('beforeend', '<div class="hud"><button id="cammode">Drive view</button><span id="hud"></span></div>');
  scene = new THREE.Scene(); cam = new THREE.PerspectiveCamera(48, 1, 1, 4000);
  sun = new THREE.DirectionalLight(0xfff4e5, .9); sun.castShadow = true; sun.shadow.mapSize.set(2048, 2048);
  Object.assign(sun.shadow.camera, { left: -250, right: 250, top: 250, bottom: -250, far: 800 });
  scene.add(sun, sun.target, new THREE.HemisphereLight(0xdde8ff, 0x30343c, .75));
  $('cammode').onclick = () => { if (!path) return $('hud').textContent = 'Get directions first.'; drive = !drive; $('cammode').textContent = drive ? 'Overview' : 'Drive view'; };
  const el3 = R.domElement, touches = new Map(); el3.style.touchAction = 'none';
  el3.onpointerdown = e => { touches.set(e.pointerId, e); el3.setPointerCapture(e.pointerId); };
  el3.onpointerup = el3.onpointercancel = e => touches.delete(e.pointerId);
  el3.onpointermove = e => {
    const o = touches.get(e.pointerId); if (!o) return; touches.set(e.pointerId, e);
    const dx = e.clientX - o.clientX, dy = e.clientY - o.clientY;
    if (e.shiftKey || e.buttons === 2 || touches.size > 1) { const k = range / 700; target.x -= (dx * Math.cos(yaw) + dy * Math.sin(yaw)) * k; target.z -= (dy * Math.cos(yaw) - dx * Math.sin(yaw)) * k; }
    else { yaw -= dx * .005; pitch = Math.min(1.45, Math.max(.15, pitch + dy * .004)); }
  };
  el3.oncontextmenu = e => e.preventDefault();
  el3.onwheel = e => { e.preventDefault(); range = Math.min(1600, Math.max(50, range * (e.deltaY > 0 ? 1.1 : .9))); };
  addEventListener('resize', size); requestAnimationFrame(frame);
}
function sync() {
  if (!R || box.style.display !== 'block') return;
  const s = [Object.keys(shapes).length, events.accidents, events.closed, document.documentElement.dataset.theme].join('|');
  if (s !== sig) { sig = s; path = null; build(); }
  world.children.forEach(m => m.userData.id !== undefined && m.material.color.setHex(heat(m.userData.id)));
  const r = last ? chosen + ':' + [last.dijkstra, ...last.alternatives][chosen].edges : '';
  if (r !== routeSig) { routeSig = r; route(); }
}
$('view3d').onclick = () => {
  if (!data) return;
  const show = box.style.display !== 'block'; box.style.display = show ? 'block' : 'none';
  $('view3d').textContent = show ? 'Back to 2D map' : 'Show 3D view';
  if (show) { if (!R) { init(); target.copy(V([17.405, 78.47])); } size(); sync(); }
};
setInterval(sync, 1000);
})();
