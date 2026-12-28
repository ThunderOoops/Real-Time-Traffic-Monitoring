// Fuel model: per road segment, from live congestion, vehicle mileage, load, AC and the driver's own calibration
const FREE = 45; // assumed city free-flow speed, km/h
const store = (k, v) => { try { if (v === undefined) return +localStorage.getItem(k); localStorage.setItem(k, v); } catch { return 0; } };
const speedOn = id => Math.max(6, FREE * (1 - .8 * data.traffic[id]));
const curve = v => .68 + 9 / v + .00006 * v * v; // U-shaped use per km, about 1.0 at 45 km/h
const edgeKm = id => shape(id).reduce((s, p, i, a) => i ? s + map.distance(a[i - 1], p) / 1000 : 0, 0);
function predict(r, raw) {
  const base = r.emptyRoadLitres > 0 ? r.km / r.emptyRoadLitres : 15; // km per litre
  const bike = base > 30, lens = r.edges.map(edgeKm), scale = r.km / (lens.reduce((a, b) => a + b, 0) || 1);
  const people = +$('people').value || 1, ac = !bike && $('ac').checked;
  let litres = 0;
  r.edges.forEach((id, i) => {
    const km = lens[i] * scale, v = speedOn(id), c = data.traffic[id];
    litres += km / base * curve(v) * (1 + .35 * c * c) * (1 + (people - 1) * (bike ? .06 : .02)) + (ac ? .6 * km / v : 0);
  });
  return litres * (raw ? 1 : store('fuelFactor') || 1);
}
function fuelLine(r) {
  const l = predict(r), tuned = store('fuelFactor');
  return `⛽ ${l.toFixed(2)} L (likely ${(l * (tuned ? .93 : .85)).toFixed(2)}–${(l * (tuned ? 1.07 : 1.15)).toFixed(2)}) · ₹${Math.round(l * $('price').value)}`;
}
$('go').insertAdjacentHTML('beforebegin', `<div class="row"><label>People <input id="people" type="number" min="1" max="7" value="1"></label>
<label>₹ per litre <input id="price" type="number" value="107"></label></div><label class="row"><input id="ac" type="checkbox"> AC on</label>
<details><summary>Improve accuracy with your last trip</summary><div class="row"><input id="actual" type="number" step="0.01" placeholder="Actual litres used"><button id="tune">Calibrate</button></div><div class="mute">Uses the route selected below. Calibrate separately if you change vehicle.</div></details>`);
['people', 'price', 'ac'].forEach(i => $(i).onchange = () => last && showRoutes());
$('tune').onclick = () => {
  const real = +$('actual').value;
  if (!last || !(real > 0)) return;
  const r = [last.dijkstra, ...last.alternatives][chosen];
  store('fuelFactor', Math.min(1.6, Math.max(.6, real / predict(r, true))));
  showRoutes();
};
const fold = document.createElement('details'); fold.innerHTML = '<summary>Fuel prediction (optional)</summary>';
$('vehicle').parentElement.before(fold);
while (fold.nextSibling && fold.nextSibling.id !== 'go') { const n = fold.nextSibling; if (n.contains && n.contains($('emergency'))) fold.before(n); else fold.append(n); }
