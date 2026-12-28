// 3D view: tilted MapLibre map with buildings (OpenFreeMap tiles, no API key)
let map3d, ready = false;
const lngLat = i => [data.nodes[i][2], data.nodes[i][1]];
const line = (id, color, width) => ({ type: 'Feature', properties: { color, width },
  geometry: { type: 'LineString', coordinates: [lngLat(data.edges[id].a), lngLat(data.edges[id].b)] } });

function update3d() {
  if (!ready || $('map3d').style.display !== 'block') return;
  const features = data.edges.map(e => {
    const c = data.traffic[e.id];
    return line(e.id, events.closed.includes(e.id) ? '#555555' : c > .6 ? '#d93025' : c > .35 ? '#f29900' : '#188038', 5);
  });
  if (last) {
    last.alternatives.forEach(r => r.edges.forEach(i => features.push(line(i, '#8e44ad', 8))));
    last.dijkstra.edges.forEach(i => features.push(line(i, '#1a73e8', 10)));
  }
  map3d.getSource('roads').setData({ type: 'FeatureCollection', features });
}

$('view3d').onclick = () => {
  if (!data) return;
  const show = $('map3d').style.display !== 'block';
  $('map3d').style.display = show ? 'block' : 'none';
  $('view3d').textContent = show ? 'Back to 2D view' : 'Show 3D view';
  if (!show) return;
  if (map3d) { map3d.resize(); return update3d(); }
  map3d = new maplibregl.Map({ container: 'map3d', style: 'https://tiles.openfreemap.org/styles/liberty',
    center: [78.4867, 17.385], zoom: 14, pitch: 60, bearing: -20 });
  map3d.addControl(new maplibregl.NavigationControl({ visualizePitch: true }));
  map3d.on('load', () => {
    map3d.addSource('roads', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map3d.addLayer({ id: 'roads', type: 'line', source: 'roads',
      paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'width'], 'line-opacity': 0.8 } });
    data.nodes.forEach((n, i) => new maplibregl.Marker({ scale: 0.7 }).setLngLat(lngLat(i))
      .setPopup(new maplibregl.Popup().setText(n[0])).addTo(map3d));
    ready = true;
    update3d();
  });
};
setInterval(update3d, 1000);
