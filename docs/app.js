/* Static, server-free Route Finder UI.
 *
 * All routing happens in worker.js: it loads a small OSM extract around the
 * start, builds a walkable graph, samples Terrarium elevation tiles, and runs
 * the same bounded multi-label Dijkstra used by the Python version.
 */

const state = {
  origin: null,
  distance: 8,
  gain: 400,
  gainMode: "per_mile",
  terrain: "mixed",
  routes: [],
  active: -1,
  busy: false,
  requestId: 0,
  startedAt: 0,
  statusText: "",
  timer: null,
};

const TERRAIN = ["rolling", "mixed", "climb"];
const TERRAIN_LABEL = ["Rolling", "In-between", "Big climb"];
// Bump the version whenever worker.js changes so browsers fetch the new code.
const WORKER_URL = "worker.js?v=5";

const el = (id) => document.getElementById(id);

const map = new maplibregl.Map({
  container: "map",
  style: "https://tiles.openfreemap.org/styles/liberty",
  center: [0, 20],
  zoom: 2,
  attributionControl: true,
});

const worker = new Worker(WORKER_URL);
let originMarker = null;

/* ---------- map ---------- */

function emptyFC() { return { type: "FeatureCollection", features: [] }; }

// Subtle topo tint + shaded relief from the same free Terrarium tiles the
// worker uses for elevation. Inserted under roads and labels so the basemap
// stays readable.
function addTerrainRelief() {
  if (map.getSource("rf-terrain-dem")) return;

  map.addSource("rf-terrain-dem", {
    type: "raster-dem",
    tiles: ["https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"],
    tileSize: 256,
    encoding: "terrarium",
    minzoom: 0,
    maxzoom: 15,
    attribution: "Elevation: Mapzen Terrarium",
  });

  const layers = map.getStyle().layers || [];
  const beforeId =
    (layers.find((l) => l.type === "line") || layers.find((l) => l.type === "symbol") || {}).id;

  map.addLayer({
    id: "rf-terrain-color",
    type: "color-relief",
    source: "rf-terrain-dem",
    paint: {
      "color-relief-opacity": 1,
      "color-relief-color": [
        "interpolate", ["linear"], ["elevation"],
        -100, "rgba(0,0,0,0)",
        1, "rgba(0,0,0,0)",
        40, "rgba(126,156,96,0.16)",
        300, "rgba(184,194,118,0.24)",
        800, "rgba(216,192,138,0.30)",
        1500, "rgba(198,160,118,0.34)",
        2500, "rgba(214,199,184,0.38)",
        4000, "rgba(245,245,245,0.42)",
      ],
    },
  }, beforeId);

  map.addLayer({
    id: "rf-terrain-hillshade",
    type: "hillshade",
    source: "rf-terrain-dem",
    paint: {
      "hillshade-exaggeration": 0.4,
      "hillshade-shadow-color": "rgba(46,38,28,0.5)",
      "hillshade-highlight-color": "rgba(255,255,255,0.32)",
      "hillshade-accent-color": "rgba(107,95,77,0.28)",
      "hillshade-illumination-direction": 315,
    },
  }, beforeId);
}

function setOrigin(lngLat, fly, keepResults) {
  state.origin = [lngLat.lng, lngLat.lat];
  if (!keepResults) clearResults();
  if (!originMarker) {
    originMarker = new maplibregl.Marker({ color: "#111", draggable: true })
      .setLngLat(lngLat)
      .addTo(map);
    originMarker.on("dragend", () => setOrigin(originMarker.getLngLat(), false, false));
  } else {
    originMarker.setLngLat(lngLat);
  }
  try {
    localStorage.setItem("rf-origin", JSON.stringify(state.origin));
  } catch (_) { /* storage can be disabled */ }
  if (fly) map.easeTo({ center: lngLat, duration: 450 });
}

function clearResults() {
  state.routes = [];
  state.active = -1;
  el("results").innerHTML = "";
  el("notes").innerHTML = "";
  const src = map.getSource("routes");
  if (src) src.setData(emptyFC());
  const endSrc = map.getSource("endpoints");
  if (endSrc) endSrc.setData(emptyFC());
}

map.on("click", (e) => {
  const clickable = ["route-line", "endpoint-halo", "endpoint-dot"].filter((id) => map.getLayer(id));
  if (clickable.length) {
    const hits = map.queryRenderedFeatures(e.point, { layers: clickable });
    if (hits.length) return;
  }
  setOrigin(e.lngLat, false, false);
  setStatus("");
});

function addRouteLayers() {
  if (map.getSource("routes")) return;

  map.addSource("routes", { type: "geojson", data: emptyFC() });
  map.addLayer({
    id: "route-halo", type: "line", source: "routes",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#000", "line-width": 8, "line-opacity": 0.10 },
  });
  map.addLayer({
    id: "route-line", type: "line", source: "routes",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": ["get", "color"], "line-width": 3, "line-opacity": 0.5 },
  });

  map.addSource("endpoints", { type: "geojson", data: emptyFC() });
  map.addLayer({
    id: "endpoint-halo", type: "circle", source: "endpoints",
    paint: {
      "circle-radius": 9, "circle-color": "#fff", "circle-opacity": 0.95,
      "circle-stroke-width": 3, "circle-stroke-color": ["get", "color"],
    },
  });
  map.addLayer({
    id: "endpoint-dot", type: "circle", source: "endpoints",
    paint: { "circle-radius": 4.5, "circle-color": ["get", "color"] },
  });
  map.addLayer({
    id: "endpoint-label", type: "symbol", source: "endpoints",
    layout: {
      "text-field": ["get", "label"], "text-size": 11,
      "text-offset": [0, 1.5], "text-anchor": "top", "text-allow-overlap": true,
    },
    paint: {
      "text-color": "#111417", "text-halo-color": "#ffffff", "text-halo-width": 2,
    },
  });

  map.on("click", "route-line", (e) => {
    selectRoute(e.features[0].properties.rank - 1, false);
  });
  map.on("mouseenter", "route-line", () => { map.getCanvas().style.cursor = "pointer"; });
  map.on("mouseleave", "route-line", () => { map.getCanvas().style.cursor = ""; });
}

function setupMapLayers() {
  addTerrainRelief();
  addRouteLayers();
}

// `load` can be held up by missing glyphs or a slow font CDN, so add layers as
// soon as the style itself is ready. The load handler is a harmless fallback.
map.on("style.load", setupMapLayers);
map.on("load", setupMapLayers);
if (map.isStyleLoaded()) setupMapLayers();

/* ---------- controls ---------- */

function fmt(n) { return Math.round(n).toLocaleString(); }

function distanceText(v) {
  return `${Number.isInteger(v) ? v : v.toFixed(1)} mi`;
}

function updateDistance() {
  const v = parseFloat(el("distanceSlider").value);
  state.distance = v;
  el("distanceVal").textContent = distanceText(v);
}

function gainLabel() {
  el("gainVal").textContent = state.gainMode === "per_mile"
    ? `${fmt(state.gain)} ft/mi`
    : `${fmt(state.gain)} ft`;
}

function syncGainRange() {
  const s = el("gainSlider");
  if (state.gainMode === "per_mile") {
    s.min = 0; s.max = 600; s.step = 10;
  } else {
    s.min = 0; s.max = 20000; s.step = 100;
  }
  s.value = state.gain;
  gainLabel();
}

el("distanceSlider").addEventListener("input", updateDistance);

el("gainSlider").addEventListener("input", (e) => {
  state.gain = parseFloat(e.target.value);
  gainLabel();
});

el("gainMode").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const mode = b.getAttribute("data-m");
  if (mode === state.gainMode) return;

  const d = Math.max(1, state.distance);
  state.gain = Math.round(mode === "total" ? state.gain * d : state.gain / d);
  state.gainMode = mode;
  if (mode === "per_mile") state.gain = Math.min(600, Math.max(0, state.gain));
  else state.gain = Math.min(20000, Math.max(0, state.gain));

  [...el("gainMode").querySelectorAll("button")]
    .forEach((x) => x.classList.toggle("on", x === b));
  syncGainRange();
});

el("terrainSlider").addEventListener("input", (e) => {
  const i = parseInt(e.target.value, 10);
  state.terrain = TERRAIN[i];
  el("terrainVal").textContent = TERRAIN_LABEL[i];
});

el("locate").addEventListener("click", () => {
  if (!navigator.geolocation) {
    setStatus("Location is not available in this browser.", true);
    return;
  }
  setStatus("Finding your location…");
  navigator.geolocation.getCurrentPosition(
    (p) => {
      setOrigin({ lng: p.coords.longitude, lat: p.coords.latitude }, true, false);
      setStatus("");
    },
    () => setStatus("Couldn't get your location — tap the map instead.", true),
    { enableHighAccuracy: true, timeout: 10000 }
  );
});

/* ---------- rendering ---------- */

function setStatus(msg, isErr) {
  el("status").textContent = msg || "";
  el("status").classList.toggle("err", !!isErr);
}

function profileSvg(profile, color) {
  const d = profile.dist_mi, e = profile.elev_ft;
  if (!d.length) return "";
  const W = 300, H = 34, pad = 2;
  const xmin = d[0], xmax = d[d.length - 1];
  let ymin = Math.min(...e), ymax = Math.max(...e);
  if (ymax - ymin < 1) { ymax += 1; ymin -= 1; }
  const x = (v) => pad + (v - xmin) / (xmax - xmin) * (W - 2 * pad);
  const y = (v) => H - pad - (v - ymin) / (ymax - ymin) * (H - 2 * pad);
  let line = "";
  for (let i = 0; i < d.length; i++) line += `${i ? "L" : "M"}${x(d[i]).toFixed(1)},${y(e[i]).toFixed(1)}`;
  const area = `${line}L${x(xmax).toFixed(1)},${H - pad}L${x(xmin).toFixed(1)},${H - pad}Z`;
  return `<svg class="prof" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <path class="area" d="${area}" fill="${color}"></path>
    <path class="line" d="${line}" stroke="${color}"></path>
  </svg>`;
}

function renderResults(data, secs) {
  state.routes = data.routes;
  state.active = -1;

  const perMile = data.requested.gain_mode === "per_mile";
  const requestedGainText = perMile
    ? `${fmt(data.requested.gain)} ft/mi`
    : `${fmt(data.requested_gain_ft)} ft`;
  const maxGainValue = perMile
    ? data.max_gain_ft / data.requested.distance_mi
    : data.max_gain_ft;
  const maxGainText = perMile
    ? `${fmt(maxGainValue)} ft/mi`
    : `${fmt(maxGainValue)} ft`;
  const shortfallText = perMile
    ? `${fmt(Math.max(0, data.requested.gain - maxGainValue))} ft/mi`
    : `${fmt(Math.max(0, data.requested_gain_ft - maxGainValue))} ft`;

  const notes = el("notes");
  notes.innerHTML = "";
  if (data.origin_snap_m > 120) {
    const km = (data.origin_snap_m / 1000).toFixed(1);
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Start moved ${km} km to the nearest connected network.</div>`);
    setOrigin({ lng: data.origin[0], lat: data.origin[1] }, false, true);
  }
  if (data.capped) {
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Only ~${maxGainText} of gain is reachable here (~${shortfallText} short); showing the closest achievable.</div>`);
  } else if (data.relaxed) {
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Few routes land near ${requestedGainText} here; showing the closest matches.</div>`);
  }
  if (data.search && data.search.hit_cap) {
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Search limit reached; showing the best routes found.</div>`);
  }
  if (data.search && data.search.area_capped) {
    const km = Math.round(data.search.radius_km);
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Search area limited to ~${km} km; very long routes may come up short.</div>`);
  }
  if (data.search && data.search.dem_missing > 0) {
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Elevation gaps were filled from nearby terrain; gain is approximate.</div>`);
  }
  if (data.truncated) {
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Showing the first ${data.routes.length} routes; more passed pruning.</div>`);
  }

  const box = el("results");
  box.innerHTML = "";
  const n = data.routes.length;
  const head = document.createElement("div");
  head.className = "res-head";
  const t = parseFloat(secs);
  head.textContent = `${n} route${n === 1 ? "" : "s"} in ${t < 0.1 ? "<0.1" : t.toFixed(1)}s`;
  box.appendChild(head);

  for (const r of data.routes) {
    const row = document.createElement("div");
    row.className = "row";
    row.dataset.rank = r.rank;
    const gainText = perMile ? `${fmt(r.gain_per_mi)} ft/mi` : `${fmt(r.gain_ft)} ft`;
    row.innerHTML = `
      <div class="row-top">
        <span class="swatch" style="background:${r.color}"></span>
        <span class="r-dist">${r.distance_mi.toFixed(2)} mi</span>
        <span class="r-gain">${gainText}</span>
        <button class="gpx" title="Download GPX">GPX</button>
      </div>
      ${profileSvg(r.profile, r.color)}`;
    row.querySelector(".gpx").addEventListener("click", (ev) => downloadGpx(r, ev));
    row.addEventListener("click", () => selectRoute(r.rank - 1, true));
    box.appendChild(row);
  }

  const fc = {
    type: "FeatureCollection",
    features: data.routes.map((r) => ({
      type: "Feature",
      properties: { rank: r.rank, color: r.color },
      geometry: { type: "LineString", coordinates: r.geometry },
    })),
  };

  const applyRoutes = () => {
    const src = map.getSource("routes");
    if (!src) return false;
    src.setData(fc);
    return true;
  };
  if (applyRoutes()) {
    selectRoute(0, false);
  } else {
    map.once("load", () => {
      if (applyRoutes()) selectRoute(0, false);
    });
  }
  fitRoutes(data.routes);
}

function mapPadding() {
  const mobile = window.matchMedia("(max-width: 760px)").matches;
  if (mobile) {
    return { top: 40, bottom: Math.min(window.innerHeight * 0.45, 340), left: 30, right: 30 };
  }
  return { top: 50, bottom: 50, left: 390, right: 50 };
}

function updateEndpoints(route) {
  const src = map.getSource("endpoints");
  if (!src) return;
  if (!route || !route.geometry || !route.geometry.length) {
    src.setData(emptyFC());
    return;
  }
  const start = route.geometry[0];
  src.setData({
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { label: "Start", color: "#111417" },
        geometry: { type: "Point", coordinates: start },
      },
      {
        type: "Feature",
        properties: { label: "End", color: route.color },
        geometry: { type: "Point", coordinates: route.turnaround },
      },
    ],
  });
}

function selectRoute(i, fly) {
  state.active = i;
  document.querySelectorAll(".row").forEach((r) => {
    r.classList.toggle("active", Number(r.dataset.rank) === i + 1);
  });
  updateEndpoints(state.routes[i]);
  if (!map.getLayer("route-line")) return;
  const isSel = ["==", ["get", "rank"], i + 1];
  const many = state.routes.length > 12;
  map.setPaintProperty("route-line", "line-width", ["case", isSel, 5, 2.5]);
  map.setPaintProperty("route-line", "line-opacity", ["case", isSel, 1.0, many ? 0.22 : 0.4]);
  map.setPaintProperty("route-halo", "line-width", ["case", isSel, 10, 5]);
  map.setPaintProperty("route-halo", "line-opacity", ["case", isSel, 0.22, many ? 0.04 : 0.06]);
  if (fly && state.routes[i]) {
    const b = new maplibregl.LngLatBounds();
    state.routes[i].geometry.forEach((c) => b.extend(c));
    map.fitBounds(b, { padding: mapPadding(), duration: 500, maxZoom: 15 });
  }
}

function fitRoutes(routes) {
  const b = new maplibregl.LngLatBounds();
  routes.forEach((r) => r.geometry.forEach((c) => b.extend(c)));
  if (!b.isEmpty()) {
    map.fitBounds(b, { padding: mapPadding(), duration: 600 });
  }
}

function downloadGpx(r, ev) {
  ev.stopPropagation();
  const start = r.geometry[0];
  const end = r.turnaround;
  const wpts =
    `  <wpt lat="${start[1].toFixed(6)}" lon="${start[0].toFixed(6)}"><name>Start</name></wpt>\n` +
    `  <wpt lat="${end[1].toFixed(6)}" lon="${end[0].toFixed(6)}"><name>End</name></wpt>\n`;
  const pts = r.geometry
    .map(([lon, lat]) => `      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}"></trkpt>`)
    .join("\n");
  const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="Route Finder" xmlns="http://www.topografix.com/GPX/1/1">
${wpts}  <trk>
    <name>Route Finder — ${r.distance_mi.toFixed(2)} mi, ${fmt(r.gain_ft)} ft</name>
    <trkseg>
${pts}
    </trkseg>
  </trk>
</gpx>
`;
  const url = URL.createObjectURL(new Blob([gpx], { type: "application/gpx+xml" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = `route-${r.distance_mi.toFixed(2)}mi-${r.gain_ft}ft.gpx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/* ---------- worker ---------- */

worker.onmessage = (e) => {
  const msg = e.data || {};
  if (msg.id !== state.requestId) return;

  if (msg.type === "progress") {
    state.statusText = msg.message || "Searching…";
    showBusyStatus();
    return;
  }

  if (msg.type === "error") {
    finishSearch();
    setStatus(msg.message || "Search failed.", true);
    return;
  }

  if (msg.type === "result") {
    const secs = ((performance.now() - state.startedAt) / 1000).toFixed(1);
    finishSearch();
    setStatus("");
    if (!msg.data || !msg.data.routes || !msg.data.routes.length) {
      clearResults();
      setStatus("No routes found here. Try a different start or distance.", true);
      return;
    }
    renderResults(msg.data, secs);
  }
};

worker.onerror = (e) => {
  finishSearch();
  setStatus(e.message || "The routing worker failed.", true);
};

function showBusyStatus() {
  if (!state.busy) return;
  const secs = Math.floor((performance.now() - state.startedAt) / 1000);
  setStatus(`${state.statusText} (${secs}s)`);
}

function finishSearch() {
  state.busy = false;
  el("go").disabled = false;
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

async function findRoutes() {
  if (state.busy) return;
  if (!state.origin) {
    setStatus("Set a start first — use your location or tap the map.", true);
    return;
  }

  state.busy = true;
  state.startedAt = performance.now();
  state.statusText = "Starting search…";
  el("go").disabled = true;
  showBusyStatus();
  el("notes").innerHTML = "";
  el("results").innerHTML = "";
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(showBusyStatus, 1000);

  const id = ++state.requestId;
  worker.postMessage({
    type: "find",
    id,
    lat: state.origin[1],
    lon: state.origin[0],
    distanceMi: state.distance,
    gain: state.gain,
    gainMode: state.gainMode,
    terrain: state.terrain,
  });
}

el("go").addEventListener("click", findRoutes);

/* ---------- boot ---------- */

function bootOrigin() {
  const params = new URLSearchParams(window.location.search);
  const qLat = parseFloat(params.get("lat"));
  const qLon = parseFloat(params.get("lon"));
  if (Number.isFinite(qLat) && Number.isFinite(qLon) &&
      qLat >= -90 && qLat <= 90 && qLon >= -180 && qLon <= 180) {
    setOrigin({ lng: qLon, lat: qLat }, false, false);
    map.jumpTo({ center: [qLon, qLat], zoom: 12 });
    return;
  }

  try {
    const saved = JSON.parse(localStorage.getItem("rf-origin") || "null");
    if (Array.isArray(saved) && saved.length === 2 &&
        Number.isFinite(saved[0]) && Number.isFinite(saved[1])) {
      setOrigin({ lng: saved[0], lat: saved[1] }, false, false);
      map.jumpTo({ center: saved, zoom: 12 });
      return;
    }
  } catch (_) { /* ignore bad saved state */ }

  setStatus("Tap the map or use your location to set a start.");
}

updateDistance();
syncGainRange();
bootOrigin();
