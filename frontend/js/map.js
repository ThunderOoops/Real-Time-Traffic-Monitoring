/* MapLibre map: live traffic roads, moving vehicles, routes, markers, popups, algorithm overlay. */
(function () {
  'use strict';
  const { icon, esc } = window.UI;

  const TRAFFIC = { clear: '#34C759', slow: '#FF9F0A', heavy: '#FF3B30', closed: '#8E8E93' };
  const STYLES = {
    light: 'https://tiles.openfreemap.org/styles/bright',
    dark: 'https://tiles.openfreemap.org/styles/dark',
  };
  const SPEEDS = { motorway: 80, trunk: 60, primary: 50, secondary: 42 };
  const VISUAL = 14; // vehicles are drawn faster than real time so movement is easy to see
  const LAT0 = 17.42, LNG0 = 78.46;
  const MX = 111320 * Math.cos(LAT0 * Math.PI / 180), MY = 110540;
  const toXY = ([lat, lng]) => [(lng - LNG0) * MX, (lat - LAT0) * MY];
  const toLL = (x, y) => [LAT0 + y / MY, LNG0 + x / MX];

  function rng(seed) { let a = seed >>> 0; return () => { a = (a * 1664525 + 1013904223) >>> 0; return a / 4294967296; }; }
  function midpoint(e) {
    const s = e.shape, i = Math.floor((s.length - 1) / 2);
    return [(s[i][0] + (s[i + 1] || s[i])[0]) / 2, (s[i][1] + (s[i + 1] || s[i])[1]) / 2];
  }
  function trafficWidths(extra) {
    const x = extra || 0;
    return ['interpolate', ['linear'], ['zoom'],
      10, ['match', ['get', 'hw'], 'motorway', 3.6 + x, 'trunk', 3 + x, 'primary', 2.4 + x, 1.8 + x],
      13, ['match', ['get', 'hw'], 'motorway', 9 + x, 'trunk', 8 + x, 'primary', 6.4 + x, 4.4 + x],
      16, ['match', ['get', 'hw'], 'motorway', 14 + x, 'trunk', 12 + x, 'primary', 9.5 + x, 6.5 + x],
    ];
  }

  const MapView = {
    map: null, net: null, theme: 'light', handlers: {},
    ready: false, styleReady: false,
    effective: null, routes: [], selectedRoute: 0,
    markers: { endpoints: [], incidents: [], place: null },
    popup: null,
    vehicles: [], vehicleGeo: null, vehicleLast: 0, vehicleFrame: 0,
    suspended: false, live: true,
    pendingIncidents: [], pendingEndpoints: [], layout: null, algo: null,
    edgeGeomCache: null,
    _trafficGeo: null, _routesGeo: null, _closedGeo: null, _highlightGeo: null,
    _algoData: null, _layerClickAt: 0, _handlersBound: false,

    async init(container, net, theme, handlers) {
      this.net = net; this.theme = theme; this.handlers = handlers || {};
      this.edgeGeomCache = net.edges.map(prepGeom);
      this._trafficGeo = {
        type: 'FeatureCollection',
        features: net.edges.map(e => ({
          type: 'Feature', id: e.id,
          properties: { id: e.id, hw: e.hw, name: e.name },
          geometry: { type: 'LineString', coordinates: e.shape.map(p => [p[1], p[0]]) },
        })),
      };
      this._routesGeo = { type: 'FeatureCollection', features: [] };
      this._closedGeo = { type: 'FeatureCollection', features: [] };
      this._highlightGeo = { type: 'FeatureCollection', features: [] };
      this._algoData = {
        visited: { type: 'FeatureCollection', features: [] },
        frontier: { type: 'FeatureCollection', features: [] },
        current: { type: 'FeatureCollection', features: [] },
        edges: { type: 'FeatureCollection', features: [] },
        path: { type: 'FeatureCollection', features: [] },
      };

      this.map = new maplibregl.Map({
        container,
        style: STYLES[theme],
        center: [LNG0, 17.415],
        zoom: 11.2,
        minZoom: 9.6,
        maxZoom: 19,
        maxBounds: [[78.17, 17.19], [78.73, 17.69]],
        attributionControl: false,
        antialias: true,
        fadeDuration: 120,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
      });
      this.map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

      this.map.on('style.load', () => this.setupLayers());
      this.map.on('load', () => {
        this.ready = true;
        this.buildVehicles();
        this.setIncidentMarkers(this.pendingIncidents);
        this.setEndpoints(this.pendingEndpoints);
        this.applyTrafficState();
        this.applyAlgo();
        if (this.handlers.onReady) this.handlers.onReady();
        this.loop();
      });
      return this.map;
    },

    setupLayers() {
      const map = this.map;
      const style = map.getStyle();
      if (!style || map.getSource('traffic')) return;
      const firstSymbol = (style.layers.find(l => l.type === 'symbol') || {}).id;
      const before = firstSymbol;
      const dark = this.theme === 'dark';
      const add = layer => map.addLayer(layer, before);
      const lines = { 'line-cap': 'round', 'line-join': 'round' };

      // highlight (selected road) sits under the traffic lines
      map.addSource('highlight', { type: 'geojson', data: this._highlightGeo });
      add({
        id: 'highlight-line', type: 'line', source: 'highlight', layout: lines,
        paint: { 'line-color': '#0A84FF', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 8, 14, 18, 17, 26], 'line-opacity': 0.55, 'line-blur': 2 },
      });

      map.addSource('traffic', { type: 'geojson', promoteId: 'id', data: this._trafficGeo });
      add({
        id: 'traffic-casing', type: 'line', source: 'traffic', layout: lines, minzoom: 9.6,
        paint: {
          'line-color': dark ? 'rgba(0,0,0,0.55)' : 'rgba(255,255,255,0.92)',
          'line-width': trafficWidths(2.4),
          'line-opacity': ['interpolate', ['linear'], ['zoom'], 10, 0.5, 11.5, 0.95],
        },
      });
      add({
        id: 'traffic-line', type: 'line', source: 'traffic', layout: lines, minzoom: 9.6,
        paint: {
          'line-color': ['match', ['coalesce', ['feature-state', 'level'], 0],
            0, TRAFFIC.clear, 1, TRAFFIC.slow, 2, TRAFFIC.heavy, TRAFFIC.closed],
          'line-width': trafficWidths(0),
          'line-opacity': ['interpolate', ['linear'], ['zoom'], 10, 0.55, 12, 0.95],
        },
      });
      // closed roads: grey band with a light dashed stripe
      map.addSource('closed', { type: 'geojson', data: this._closedGeo });
      add({
        id: 'closed-line', type: 'line', source: 'closed', layout: lines, minzoom: 9.6,
        paint: { 'line-color': TRAFFIC.closed, 'line-width': trafficWidths(0.4), 'line-opacity': 0.98 },
      });
      add({
        id: 'closed-dash', type: 'line', source: 'closed', layout: lines, minzoom: 9.6,
        paint: { 'line-color': dark ? '#1C1C1E' : '#FFFFFF', 'line-width': trafficWidths(-0.2), 'line-opacity': 0.8, 'line-dasharray': [1.4, 1.6] },
      });

      // selected + alternative routes
      map.addSource('routes', { type: 'geojson', data: this._routesGeo });
      add({
        id: 'routes-casing', type: 'line', source: 'routes', layout: lines,
        paint: {
          'line-color': dark ? '#0B0D12' : '#FFFFFF',
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, ['case', ['get', 'selected'], 7, 4.5], 15, ['case', ['get', 'selected'], 12, 8]],
          'line-opacity': ['case', ['get', 'selected'], 0.95, 0.7],
        },
      });
      add({
        id: 'routes-line', type: 'line', source: 'routes', layout: lines,
        paint: {
          'line-color': ['case', ['get', 'selected'], dark ? '#4DA3FF' : '#0A84FF', dark ? '#8E8E93' : '#A9AEB8'],
          'line-width': ['interpolate', ['linear'], ['zoom'], 11, ['case', ['get', 'selected'], 4.5, 2.6], 15, ['case', ['get', 'selected'], 8.5, 5]],
          'line-opacity': ['case', ['get', 'selected'], 1, 0.72],
        },
      });

      // algorithm visualiser overlays
      map.addSource('algo-edges', { type: 'geojson', data: this._algoData.edges });
      add({ id: 'algo-edges-line', type: 'line', source: 'algo-edges', layout: lines, paint: { 'line-color': '#0A84FF', 'line-width': 2, 'line-opacity': 0.22 } });
      map.addSource('algo-path', { type: 'geojson', data: this._algoData.path });
      add({ id: 'algo-path-line', type: 'line', source: 'algo-path', layout: lines, paint: { 'line-color': '#0A84FF', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 4, 15, 7], 'line-opacity': 0.95 } });
      map.addSource('algo-visited', { type: 'geojson', data: this._algoData.visited });
      add({ id: 'algo-visited-circles', type: 'circle', source: 'algo-visited', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 2.5, 15, 5], 'circle-color': '#0A84FF', 'circle-opacity': 0.45, 'circle-stroke-color': dark ? '#0B0D12' : '#FFFFFF', 'circle-stroke-width': 1 } });
      map.addSource('algo-frontier', { type: 'geojson', data: this._algoData.frontier });
      add({ id: 'algo-frontier-circles', type: 'circle', source: 'algo-frontier', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 3.5, 15, 6], 'circle-color': dark ? 'rgba(10,132,255,0.25)' : 'rgba(10,132,255,0.14)', 'circle-stroke-color': '#0A84FF', 'circle-stroke-width': 2 } });
      map.addSource('algo-current', { type: 'geojson', data: this._algoData.current });
      add({ id: 'algo-current-circle', type: 'circle', source: 'algo-current', paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 5, 15, 8.5], 'circle-color': dark ? '#F5F5F7' : '#1C1C1E', 'circle-stroke-color': dark ? '#1C1C1E' : '#FFFFFF', 'circle-stroke-width': 2.5 } });

      // moving vehicles
      if (!this.vehicleGeo) this.vehicleGeo = { type: 'FeatureCollection', features: [] };
      map.addSource('vehicles', { type: 'geojson', data: this.vehicleGeo });
      add({
        id: 'vehicles-dots', type: 'circle', source: 'vehicles',
        paint: {
          'circle-radius': ['interpolate', ['linear'], ['zoom'], 11, 1.2, 13.5, 2.8, 16.5, 5.2],
          'circle-color': dark ? '#F5F5F7' : '#FFFFFF',
          'circle-stroke-color': dark ? '#1C1C1E' : '#2C2C2E',
          'circle-stroke-width': 1,
          'circle-opacity': ['interpolate', ['linear'], ['zoom'], 10.6, 0, 12, 0.95],
        },
      });

      // invisible wide hit area for tapping roads
      add({
        id: 'traffic-hit', type: 'line', source: 'traffic', minzoom: 9.6,
        paint: { 'line-color': '#000000', 'line-opacity': 0.012, 'line-width': trafficWidths(18) },
      });

      if (!this._handlersBound) {
        this._handlersBound = true;
        map.on('click', 'traffic-hit', e => {
          this._layerClickAt = Date.now();
          const f = e.features && e.features[0];
          if (!f) return;
          this.closePopup();
          if (this.handlers.onRoadClick) this.handlers.onRoadClick(Number(f.properties.id), e.lngLat.lat, e.lngLat.lng);
        });
        map.on('click', 'routes-line', e => {
          this._layerClickAt = Date.now();
          const f = e.features && e.features[0];
          if (f && this.handlers.onSelectRoute) this.handlers.onSelectRoute(Number(f.properties.r));
        });
        map.on('mouseenter', 'traffic-hit', () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'traffic-hit', () => { map.getCanvas().style.cursor = ''; });
        map.on('mouseenter', 'routes-line', () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', 'routes-line', () => { map.getCanvas().style.cursor = ''; });
        map.on('click', e => {
          if (Date.now() - this._layerClickAt < 250) return;
          if (this.handlers.onMapClick) this.handlers.onMapClick(e.lngLat.lat, e.lngLat.lng);
        });
      }
      this.styleReady = true;
      // Re-apply data that was computed before the style (re)loaded.
      const src = id => map.getSource(id);
      if (src('routes')) src('routes').setData(this._routesGeo);
      if (src('closed')) src('closed').setData(this._closedGeo);
      if (src('highlight')) src('highlight').setData(this._highlightGeo);
      if (src('vehicles') && this.vehicleGeo) src('vehicles').setData(this.vehicleGeo);
      for (const [k, id] of [['visited', 'algo-visited'], ['frontier', 'algo-frontier'], ['current', 'algo-current'], ['edges', 'algo-edges'], ['path', 'algo-path']]) {
        const s = src(id); if (s) s.setData(this._algoData[k]);
      }
      // Feature-state must be set after the source is loaded.
      const applyState = () => this.applyTrafficState();
      if (map.isSourceLoaded && map.isSourceLoaded('traffic')) applyState();
      else map.once('sourcedata', e => { if (e.sourceId === 'traffic' && e.isSourceLoaded) applyState(); });
      map.once('idle', applyState);
    },

    applyTrafficState() {
      if (!this.map || !this.map.getSource('traffic') || !this.effective) return;
      const eff = this.effective;
      for (let i = 0; i < this.net.edges.length; i++) {
        try { this.map.setFeatureState({ source: 'traffic', id: i }, { level: eff.level[i] }); } catch {}
      }
    },

    setTraffic(effective) {
      this.effective = effective;
      if (!this.ready) return;
      this.applyTrafficState();
      // closed roads overlay
      const feats = [];
      if (effective.closed && effective.closed.size) {
        for (const id of effective.closed) {
          const e = this.net.edges[id];
          if (!e) continue;
          feats.push({ type: 'Feature', properties: { id }, geometry: { type: 'LineString', coordinates: e.shape.map(p => [p[1], p[0]]) } });
        }
      }
      this._closedGeo.features = feats;
      const src = this.map.getSource('closed');
      if (src) src.setData(this._closedGeo);
    },

    setRoutes(routes, selected) {
      this.routes = routes || [];
      this.selectedRoute = selected || 0;
      this._routesGeo.features = this.routes.map((r, i) => ({
        type: 'Feature', properties: { r: i, selected: i === this.selectedRoute },
        geometry: { type: 'LineString', coordinates: r.shape },
      }));
      if (this.ready) {
        const s = this.map.getSource('routes');
        if (s) s.setData(this._routesGeo);
      }
    },

    clearRoutes() { this.setRoutes([], 0); },

    setHighlight(edgeId) {
      if (edgeId == null) this._highlightGeo.features = [];
      else {
        const e = this.net.edges[edgeId];
        this._highlightGeo.features = e ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: e.shape.map(p => [p[1], p[0]]) } }] : [];
      }
      if (this.ready) {
        const s = this.map.getSource('highlight');
        if (s) s.setData(this._highlightGeo);
      }
    },

    /* ---------- markers ---------- */
    clearMarkers(kind) {
      for (const m of this.markers[kind]) m.remove();
      this.markers[kind] = [];
    },
    setEndpoints(stops) {
      this.pendingEndpoints = stops || [];
      if (!this.ready) return;
      this.clearMarkers('endpoints');
      this.pendingEndpoints.forEach((nodeId, i) => {
        const n = this.net.nodes[nodeId];
        if (!n) return;
        const el = document.createElement('div');
        const role = i === 0 ? 'start' : i === this.pendingEndpoints.length - 1 ? 'end' : 'stop';
        el.className = 'endpoint-marker ' + role;
        el.innerHTML = role === 'stop' ? `<span>${i}</span>` : icon(role === 'start' ? 'depart' : 'flag', 15);
        el.title = n[2];
        const m = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([n[1], n[0]]).addTo(this.map);
        this.markers.endpoints.push(m);
      });
    },
    setIncidentMarkers(list) {
      this.pendingIncidents = list || [];
      if (!this.ready) return;
      this.clearMarkers('incidents');
      for (const inc of this.pendingIncidents) {
        const e = this.net.edges[inc.edgeId];
        if (!e) continue;
        const mid = midpoint(e);
        const el = document.createElement('button');
        const ic = inc.type === 'closure' ? 'closure' : inc.type === 'roadwork' ? 'roadwork' : inc.type === 'event' ? 'event' : 'warning';
        el.type = 'button';
        el.className = 'incident-marker ' + inc.type + (inc.scope === 'local' ? ' local' : '');
        el.innerHTML = icon(ic, 15);
        const nm = e.name || 'Road';
        el.setAttribute('aria-label', `${inc.type} on ${nm}`);
        el.title = `${inc.type[0].toUpperCase() + inc.type.slice(1)} · ${nm}`;
        el.addEventListener('click', ev => {
          ev.stopPropagation();
          if (this.handlers.onIncidentClick) this.handlers.onIncidentClick(inc, mid[1], mid[0]);
        });
        const m = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([mid[1], mid[0]]).addTo(this.map);
        this.markers.incidents.push(m);
      }
    },
    setPlaceMarker(lat, lng, name) {
      this.clearPlaceMarker();
      const el = document.createElement('div');
      el.className = 'place-marker';
      el.innerHTML = icon('pin', 18);
      el.title = name || '';
      this.markers.place = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([lng, lat]).addTo(this.map);
    },
    clearPlaceMarker() {
      if (this.markers.place) { this.markers.place.remove(); this.markers.place = null; }
    },

    /* ---------- popup ---------- */
    showPopup(lat, lng, dom) {
      this.closePopup();
      this.popup = new maplibregl.Popup({ offset: 16, maxWidth: '300px', className: 'tr-popup', closeButton: true, focusAfterOpen: false })
        .setLngLat([lng, lat]).setDOMContent(dom).addTo(this.map);
      return this.popup;
    },
    closePopup() {
      if (this.popup) { this.popup.remove(); this.popup = null; }
    },

    /* ---------- camera ---------- */
    padding(extra) {
      if (this.handlers.getPadding) return this.handlers.getPadding(extra);
      return { top: 90, bottom: 70, left: 440, right: 70 };
    },
    flyToPlace(lat, lng, zoom) {
      this.map.flyTo({ center: [lng, lat], zoom: zoom || 15.2, duration: 1100, essential: true, padding: this.padding({ top: 60, bottom: 80, left: 0, right: 0 }) });
    },
    flyToEdge(edgeId) {
      const e = this.net.edges[edgeId];
      if (!e) return;
      let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
      for (const p of e.shape) {
        if (p[0] < minLat) minLat = p[0]; if (p[0] > maxLat) maxLat = p[0];
        if (p[1] < minLng) minLng = p[1]; if (p[1] > maxLng) maxLng = p[1];
      }
      const pad = this.padding();
      const single = Math.abs(maxLat - minLat) < 0.0008 && Math.abs(maxLng - minLng) < 0.0008;
      if (single) {
        const mid = midpoint(e);
        this.map.flyTo({ center: [mid[1], mid[0]], zoom: 15, duration: 1200, essential: true, padding: pad });
      } else {
        this.map.fitBounds([[minLng, minLat], [maxLat, maxLng]], { padding: pad, maxZoom: 15.2, duration: 1200, essential: true });
      }
      this.setHighlight(edgeId);
    },
    fitRoute(route) {
      if (!route || !route.shape || !route.shape.length) return;
      let minLng = 180, maxLng = -180, minLat = 90, maxLat = -90;
      for (const p of route.shape) {
        if (p[0] < minLng) minLng = p[0]; if (p[0] > maxLng) maxLng = p[0];
        if (p[1] < minLat) minLat = p[1]; if (p[1] > maxLat) maxLat = p[1];
      }
      const single = Math.abs(maxLat - minLat) < 0.0008 && Math.abs(maxLng - minLng) < 0.0008;
      const pad = this.padding();
      if (single) {
        this.map.flyTo({ center: [(minLng + maxLng) / 2, (minLat + maxLat) / 2], zoom: 14.5, duration: 1000, essential: true, padding: pad });
      } else {
        this.map.fitBounds([[minLng, minLat], [maxLng, maxLat]], { padding: pad, maxZoom: 15, duration: 1000, essential: true });
      }
    },
    fitCity() {
      this.map.fitBounds([[78.33, 17.32], [78.57, 17.52]], { padding: this.padding(), duration: 900, essential: true });
    },
    focusPoint(lat, lng, zoom) {
      this.map.easeTo({ center: [lng, lat], zoom: zoom || Math.max(this.map.getZoom(), 12.6), duration: 320, essential: true, padding: this.padding() });
    },

    /* ---------- theme ---------- */
    setTheme(theme) {
      this.theme = theme;
      if (!this.map) return;
      this.styleReady = false;
      this.map.setStyle(STYLES[theme]);
    },

    /* ---------- algorithm overlay ---------- */
    setAlgo(result, index) {
      this.algo = result ? { result, index } : null;
      if (this.ready) this.applyAlgo();
    },
    applyAlgo() {
      if (!this.map || !this._algoData) return;
      const d = this._algoData;
      const empty = () => ({ type: 'FeatureCollection', features: [] });
      for (const k of Object.keys(d)) d[k].features = [];
      const cur = this.algo;
      if (cur && cur.result && cur.result.steps && cur.result.steps.length) {
        const { result } = cur;
        const steps = result.steps;
        const upto = Math.min(Math.max(0, cur.index), steps.length - 1);
        const visited = new Set(), frontier = new Map(), expl = new Set();
        for (let i = 0; i <= upto; i++) {
          const st = steps[i];
          if (i < upto) visited.add(st.u);
          for (const [v, edgeId, nd, pushed] of (st.relax || [])) {
            expl.add(edgeId);
            if (pushed) frontier.set(v, nd);
          }
          if (i === upto) {
            frontier.delete(st.u);
            for (const [v, key] of (st.heap || [])) frontier.set(v, key);
            visited.delete(st.u);
          }
        }
        for (const u of visited) {
          const n = this.net.nodes[u];
          d.visited.features.push({ type: 'Feature', properties: { name: n[2] }, geometry: { type: 'Point', coordinates: [n[1], n[0]] } });
        }
        for (const [v] of frontier) {
          const n = this.net.nodes[v];
          d.frontier.features.push({ type: 'Feature', properties: { name: n[2] }, geometry: { type: 'Point', coordinates: [n[1], n[0]] } });
        }
        const cu = steps[upto].u; const cn = this.net.nodes[cu];
        d.current.features.push({ type: 'Feature', properties: { name: cn[2] }, geometry: { type: 'Point', coordinates: [cn[1], cn[0]] } });
        for (const edgeId of expl) {
          const e = this.net.edges[edgeId];
          if (e) d.edges.features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: e.shape.map(p => [p[1], p[0]]) } });
        }
        if (upto === steps.length - 1 && result.found && result.path && result.path.length > 1) {
          d.path.features.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: result.path } });
        }
      }
      const src = id => this.map.getSource(id);
      if (src('algo-visited')) {
        src('algo-visited').setData(d.visited);
        src('algo-frontier').setData(d.frontier);
        src('algo-current').setData(d.current);
        src('algo-edges').setData(d.edges);
        src('algo-path').setData(d.path);
      }
    },
    clearAlgo() { this.setAlgo(null, 0); },

    /* ---------- vehicles ---------- */
    buildVehicles() {
      const CAP = window.innerWidth <= 800 ? 150 : 270;
      const rand = rng(987654321);
      const score = e => e.km * (e.hw === 'motorway' ? 2.6 : e.hw === 'trunk' ? 1.7 : e.hw === 'primary' ? 1.25 : 0.8);
      const longEdges = this.net.edges.filter(e => e.km >= 0.25).sort((a, b) => score(b) - score(a));
      const list = [];
      for (const e of longEdges) {
        if (list.length >= CAP) break;
        const want = e.hw === 'motorway' ? 4 : e.hw === 'trunk' ? 3 : e.hw === 'primary' ? 2 : 1;
        for (let k = 0; k < want && list.length < CAP; k++) {
          list.push({
            edgeId: e.id, dir: k % 2 ? -1 : 1,
            s: (k / want + rand() * 0.6) % 1,
            jitter: 0.82 + rand() * 0.42,
            lane: k % 2 ? -4.2 : 4.2,
          });
        }
      }
      this.vehicles = list;
      this.vehicleGeo = {
        type: 'FeatureCollection',
        features: list.map(v => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: this.vehiclePos(v) } })),
      };
    },
    vehiclePos(v) {
      const e = this.net.edges[v.edgeId];
      const g = this.edgeGeomCache[v.edgeId];
      const s = v.dir > 0 ? v.s : 1 - v.s;
      const dist = s * g.total;
      let lo = 0, hi = g.cum.length - 1;
      while (lo < hi - 1) { const mid = (lo + hi) >> 1; if (g.cum[mid] <= dist) lo = mid; else hi = mid; }
      const ax = g.xy[lo * 2], ay = g.xy[lo * 2 + 1], bx = g.xy[hi * 2], by = g.xy[hi * 2 + 1];
      const segLen = g.cum[hi] - g.cum[lo] || 1e-6;
      const t = Math.min(1, Math.max(0, (dist - g.cum[lo]) / segLen));
      const x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
      const ux = (bx - ax) / segLen, uy = (by - ay) / segLen;
      // lane offset to the left of the travel direction
      const dir = v.dir > 0 ? 1 : -1;
      const nx = -uy * dir * v.lane, ny = ux * dir * v.lane;
      const ll = toLL(x + nx, y + ny);
      return [ll[1], ll[0]]; // [lng, lat]
    },
    loop() {
      const tick = now => {
        this.vehicleFrame = requestAnimationFrame(tick);
        if (!this.ready || this.suspended || document.hidden) { this.vehicleLast = now; return; }
        const dt = Math.min(0.1, (now - this.vehicleLast) / 1000);
        this.vehicleLast = now;
        if (!this.live || !this.effective || !this.vehicles.length || now - this._lastVehiclePush < 45) return;
        this._lastVehiclePush = now;
        const eff = this.effective;
        for (let i = 0; i < this.vehicles.length; i++) {
          const v = this.vehicles[i];
          const e = this.net.edges[v.edgeId];
          const closed = eff.closed && eff.closed.has(v.edgeId);
          if (!closed) {
            const c = eff.c[v.edgeId] || 0;
            const free = SPEEDS[e.hw] || 45;
            const speed = Math.max(5, free * (1 - 0.72 * c)); // km/h
            const step = (speed / Math.max(0.1, e.km)) / 3600 * VISUAL * v.jitter * dt;
            v.s += step;
            if (v.s >= 1) v.s -= Math.floor(v.s);
          }
          this.vehicleGeo.features[i].geometry.coordinates = this.vehiclePos(v);
        }
        const src = this.map.getSource('vehicles');
        if (src) src.setData(this.vehicleGeo);
      };
      this.vehicleFrame = requestAnimationFrame(tick);
    },
    setLive(live) { this.live = live; },
    setSuspended(s) { this.suspended = s; },
    resize() { if (this.map) this.map.resize(); },
  };

  function prepGeom(e) {
    const xy = new Float64Array(e.shape.length * 2);
    const cum = new Float64Array(e.shape.length);
    for (let i = 0; i < e.shape.length; i++) {
      const [x, y] = toXY(e.shape[i]);
      xy[i * 2] = x; xy[i * 2 + 1] = y;
      if (i) cum[i] = cum[i - 1] + Math.hypot(x - xy[i * 2 - 2], y - xy[i * 2 - 1]);
    }
    return { xy, cum, total: cum[cum.length - 1] || 1 };
  }

  MapView.TRAFFIC = TRAFFIC;
  MapView.midpoint = midpoint;
  MapView.SPEEDS = SPEEDS;
  window.MapView = MapView;
})();
