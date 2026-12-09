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
  avoidBusy: true,
  mode: "terrain",           // "terrain" | "course"
  courseMode: "full",        // "full" | "section"
  courses: [],
  courseId: null,
  section: [0, 1],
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
const WORKER_URL = "worker.js?v=25";

const COURSE = window.RouteCourse;
const MI_TO_M = COURSE ? COURSE.MI_TO_M : 1609.344;
const FT_PER_M = COURSE ? COURSE.FT_PER_M : 3.280839895;
const MIN_SECTION_FRAC = 0.04;
const CHART_W = 320;
const CHART_H = 64;
const CHART_PAD = 4;

const el = (id) => document.getElementById(id);

const STYLE_URL = "https://tiles.openfreemap.org/styles/liberty";
const BUILTIN_STYLES = {
  bright: "https://tiles.openfreemap.org/styles/bright",
  liberty: STYLE_URL,
  positron: "https://tiles.openfreemap.org/styles/positron",
};

function readStoredBasemapId() {
  try {
    const id = localStorage.getItem("rf-basemap");
    if (id === "classic" || id === "dusk" || BUILTIN_STYLES[id]) return id;
  } catch (_) { /* storage can be disabled */ }
  return "classic";
}

const initialBasemapId = readStoredBasemapId();
const initialStyleUrl = BUILTIN_STYLES[initialBasemapId] || STYLE_URL;

const map = new maplibregl.Map({
  container: "map",
  style: initialStyleUrl,
  center: [0, 20],
  zoom: 2,
  attributionControl: true,
});

const worker = new Worker(WORKER_URL);
let originMarker = null;

/* ---------- map ---------- */

function emptyFC() { return { type: "FeatureCollection", features: [] }; }

// Three custom hypsometric sheets built on Liberty, plus the stock OpenFreeMap
// styles. Custom options supply their own paper, water, labels, relief bands,
// and hillshade; built-ins keep their original cartography and add a light
// hillshade for terrain context.
const BASEMAPS = {
  classic: {
    id: "classic",
    name: "Classic",
    style: STYLE_URL,
    paper: "#f4f1e6",
    water: "#bcd6e4",
    waterLine: "#9fc3d4",
    land: "#dfe7cf",
    landOpacity: 0.38,
    landLine: "#cdd8ba",
    sand: "#e6d8b8",
    wetland: "#cfe0d8",
    ice: "#eef2f2",
    road: "#fffdf6",
    casing: "#d8cfb6",
    path: "#b7ad94",
    highway: "#f6e6b8",
    label: "#2f2a22",
    halo: "#f4f1e6",
    building: "#e3dccb",
    boundary: "#c9bfa8",
    bands: [
      [0.00, "rgba(158,190,142,0.66)"],
      [0.15, "rgba(180,204,142,0.66)"],
      [0.30, "rgba(203,218,150,0.66)"],
      [0.46, "rgba(224,214,154,0.68)"],
      [0.62, "rgba(220,192,132,0.70)"],
      [0.78, "rgba(201,164,116,0.72)"],
      [1.00, "rgba(238,236,230,0.70)"],
    ],
    hill: {
      exaggeration: 0.55,
      shadow: "rgba(60,50,30,0.38)",
      highlight: "rgba(255,255,255,0.42)",
      accent: "rgba(110,90,60,0.22)",
    },
    routeHalo: "rgba(17,17,17,0.35)",
  },
  dusk: {
    id: "dusk",
    name: "Dusk",
    style: STYLE_URL,
    paper: "#101619",
    water: "#16323c",
    waterLine: "#1f4650",
    land: "#182226",
    landOpacity: 0.50,
    landLine: "#222e32",
    sand: "#3a3428",
    wetland: "#1b3330",
    ice: "#22363a",
    road: "#374247",
    casing: "#0c1113",
    path: "#3b474b",
    highway: "#374247",
    label: "#d7e0e3",
    halo: "#101619",
    building: "#1e282c",
    boundary: "#334047",
    bands: [
      [0.00, "rgba(20,34,40,0.72)"],
      [0.15, "rgba(26,43,48,0.74)"],
      [0.30, "rgba(34,56,58,0.76)"],
      [0.46, "rgba(46,74,70,0.78)"],
      [0.62, "rgba(69,96,79,0.78)"],
      [0.78, "rgba(111,122,88,0.78)"],
      [1.00, "rgba(160,138,88,0.78)"],
    ],
    hill: {
      exaggeration: 0.60,
      shadow: "rgba(0,0,0,0.68)",
      highlight: "rgba(170,210,210,0.16)",
      accent: "rgba(110,150,140,0.20)",
    },
    routeHalo: "rgba(255,255,255,0.80)",
  },
  bright: {
    id: "bright",
    name: "Bright",
    style: BUILTIN_STYLES.bright,
    swatch: "linear-gradient(90deg, #d8e8c8 0 33%, #aecfe2 33% 66%, #ffe08a 66% 100%)",
    hill: {
      exaggeration: 0.38,
      shadow: "rgba(70,60,40,0.24)",
      highlight: "rgba(255,255,255,0.34)",
      accent: "rgba(120,100,70,0.14)",
    },
    routeHalo: "rgba(17,17,17,0.35)",
  },
  liberty: {
    id: "liberty",
    name: "Liberty",
    style: BUILTIN_STYLES.liberty,
    swatch: "linear-gradient(90deg, #d8e8c8 0 40%, #aecfe2 40% 72%, #ffdaa6 72% 100%)",
    hill: {
      exaggeration: 0.46,
      shadow: "rgba(64,52,38,0.30)",
      highlight: "rgba(255,255,255,0.40)",
      accent: "rgba(118,98,72,0.18)",
    },
    routeHalo: "rgba(17,17,17,0.35)",
  },
  positron: {
    id: "positron",
    name: "Positron",
    style: BUILTIN_STYLES.positron,
    swatch: "linear-gradient(90deg, #e6e9e5 0 55%, #c2c8ca 55% 100%)",
    hill: {
      exaggeration: 0.32,
      shadow: "rgba(60,60,60,0.18)",
      highlight: "rgba(255,255,255,0.30)",
      accent: "rgba(100,100,100,0.10)",
    },
    routeHalo: "rgba(17,17,17,0.35)",
  },
};

let activeBasemap = initialBasemapId;
let currentStyleUrl = initialStyleUrl;
let terrainMin = null;
let terrainMax = null;

function bandStops(p, minM, maxM) {
  let lo;
  let hi;
  if (!Number.isFinite(minM) || !Number.isFinite(maxM) || maxM <= minM) {
    lo = 0;
    hi = 2500;
  } else {
    lo = Math.floor((minM - 8) / 10) * 10;
    hi = Math.ceil((maxM + 8) / 10) * 10;
  }
  const span = Math.max(1, hi - lo);
  const bands = span < 25
    ? [p.bands[0], p.bands[Math.floor(p.bands.length / 2)], p.bands[p.bands.length - 1]]
    : p.bands;
  const out = [];
  for (const [f, color] of bands) out.push(Math.round(lo + span * f), color);
  return out;
}

function bandGradient(p) {
  const n = p.bands.length;
  const parts = p.bands.map(([, color], i) => {
    const a = ((i / n) * 100).toFixed(2);
    const z = (((i + 1) / n) * 100).toFixed(2);
    return `${color} ${a}% ${z}%`;
  });
  return `linear-gradient(90deg, ${parts.join(", ")})`;
}

function basemapSwatch(p) {
  return p.swatch || bandGradient(p);
}

function setTerrainPalette(minM, maxM) {
  if (Number.isFinite(minM)) terrainMin = minM;
  if (Number.isFinite(maxM)) terrainMax = maxM;
  const p = BASEMAPS[activeBasemap] || BASEMAPS.classic;
  if (map.getLayer("rf-terrain-color")) {
    map.setPaintProperty("rf-terrain-color", "color-relief-color",
      ["interpolate", ["linear"], ["elevation"], ...bandStops(p, terrainMin, terrainMax)]);
  }
  if (map.getLayer("rf-terrain-hillshade")) {
    map.setPaintProperty("rf-terrain-hillshade", "hillshade-exaggeration", p.hill.exaggeration);
    map.setPaintProperty("rf-terrain-hillshade", "hillshade-shadow-color", p.hill.shadow);
    map.setPaintProperty("rf-terrain-hillshade", "hillshade-highlight-color", p.hill.highlight);
    map.setPaintProperty("rf-terrain-hillshade", "hillshade-accent-color", p.hill.accent);
  }
}

// Anchor the hypsometric bands to the terrain currently on screen. The worker
// samples the visible DEM tiles, so panning from Michigan to the Rockies
// rescales the ramp instead of painting every peak the top band color.
let terrainSeq = 0;
let terrainTimer = null;
let terrainKey = "";

function terrainTintActive() {
  const p = BASEMAPS[activeBasemap];
  return !!(p && p.bands && map.getLayer("rf-terrain-color"));
}

function scheduleTerrainRange(delay = 320) {
  if (!terrainTintActive()) return;
  if (terrainTimer) clearTimeout(terrainTimer);
  terrainTimer = setTimeout(requestTerrainRange, delay);
}

function requestTerrainRange() {
  terrainTimer = null;
  if (!terrainTintActive()) return;
  const b = map.getBounds();
  const bounds = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  const zoom = map.getZoom();
  const key = `${zoom.toFixed(2)}|${bounds.map((v) => v.toFixed(3)).join(",")}`;
  if (key === terrainKey) return;
  terrainKey = key;
  terrainSeq += 1;
  worker.postMessage({ type: "elevRange", id: terrainSeq, bounds, zoom });
}

function renderLayersMenu() {
  const menu = el("layersMenu");
  if (!menu) return;
  menu.innerHTML = `<div class="layers-title">Basemap</div>` +
    Object.values(BASEMAPS).map((p) => `
      <button type="button" class="layer-opt${p.id === activeBasemap ? " on" : ""}"
        data-bm="${p.id}" role="menuitemradio"
        aria-checked="${p.id === activeBasemap}">
        <span class="ramp" style="background:${basemapSwatch(p)}"></span>
        <span class="nm">${p.name}</span>
        <span class="pick">${p.id === activeBasemap ? "●" : ""}</span>
      </button>`).join("");
}

function setLayersOpen(open) {
  const menu = el("layersMenu");
  const btn = el("layersToggle");
  if (!menu || !btn) return;
  menu.hidden = !open;
  btn.setAttribute("aria-expanded", String(open));
}

function applyBasemap(id, persist = true) {
  const p = BASEMAPS[id] || BASEMAPS.classic;
  if (p.id === activeBasemap && p.style === currentStyleUrl) return;
  activeBasemap = p.id;
  currentStyleUrl = p.style;
  renderLayersMenu();
  if (persist) {
    try { localStorage.setItem("rf-basemap", p.id); } catch (_) { /* storage can be disabled */ }
  }
  // Reloading the style resets any custom paint and lets setupMapLayers
  // rebuild the relief and route layers for the newly selected basemap.
  map.setStyle(p.style);
}

el("layersToggle").addEventListener("click", (e) => {
  e.stopPropagation();
  setLayersOpen(el("layersMenu").hidden);
});

el("layersMenu").addEventListener("click", (e) => {
  const b = e.target.closest(".layer-opt");
  if (!b) return;
  applyBasemap(b.dataset.bm);
  setLayersOpen(false);
});

document.addEventListener("click", (e) => {
  const box = el("layers");
  if (!box || !box.contains(e.target)) setLayersOpen(false);
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setLayersOpen(false);
});

map.on("click", () => setLayersOpen(false));

// Pull the Liberty basemap toward the selected paper, then let the
// hypsometric relief supply the color instead of fighting the stock basemap.
function paintBasemap(p) {
  const style = map.getStyle();
  if (!style || !style.layers) return;
  const setPaint = (id, prop, value) => {
    try { map.setPaintProperty(id, prop, value); } catch (_) { /* not applicable */ }
  };
  const setLayout = (id, prop, value) => {
    try { map.setLayoutProperty(id, prop, value); } catch (_) { /* not applicable */ }
  };

  for (const l of style.layers) {
    if (l.type === "background") {
      setPaint(l.id, "background-color", p.paper);
      continue;
    }
    if (l.id === "water" && l.type === "fill") {
      setPaint(l.id, "fill-color", p.water);
      continue;
    }
    if (l.id === "waterway_river" || l.id === "waterway_other") {
      setPaint(l.id, "line-color", p.waterLine);
      continue;
    }
    if (l.id === "landcover_wood" || l.id === "landcover_grass" || l.id === "park") {
      setPaint(l.id, "fill-color", p.land);
      setPaint(l.id, "fill-opacity", p.landOpacity);
      continue;
    }
    if (l.id === "landcover_sand") {
      setPaint(l.id, "fill-color", p.sand || p.land);
      setPaint(l.id, "fill-opacity", 0.55);
      continue;
    }
    if (l.id === "landcover_wetland") {
      setPaint(l.id, "fill-color", p.wetland || p.land);
      setPaint(l.id, "fill-opacity", 0.5);
      continue;
    }
    if (l.id === "landcover_ice") {
      setPaint(l.id, "fill-color", p.ice || p.land);
      setPaint(l.id, "fill-opacity", 0.5);
      continue;
    }
    if (l.id.startsWith("landuse_")) {
      setPaint(l.id, "fill-color", p.land);
      setPaint(l.id, "fill-opacity", p.landOpacity);
      continue;
    }
    if (l.id === "park_outline") {
      setPaint(l.id, "line-color", p.landLine);
      continue;
    }
    if (l.id.startsWith("road_") && l.type === "line") {
      if (l.id.endsWith("_casing")) {
        setPaint(l.id, "line-color", p.casing);
      } else if (l.id === "road_path_pedestrian") {
        setPaint(l.id, "line-color", p.path);
      } else if (p.highway && /road_(motorway|trunk_primary|secondary_tertiary|link)/.test(l.id)) {
        setPaint(l.id, "line-color", p.highway);
      } else {
        setPaint(l.id, "line-color", p.road);
      }
      continue;
    }
    if (l.id === "boundary_3") {
      setPaint(l.id, "line-color", p.boundary);
      continue;
    }
    if (l.id === "building" || l.id === "building-3d") {
      if (l.type === "fill") {
        setPaint(l.id, "fill-color", p.building);
        setPaint(l.id, "fill-opacity", 0.45);
      } else {
        setLayout(l.id, "visibility", "none");
      }
      continue;
    }
    if (l.type === "symbol") {
      setPaint(l.id, "text-color", p.label);
      setPaint(l.id, "text-halo-color", p.halo);
      if (l.id.startsWith("poi_") || l.id.startsWith("highway-shield") ||
          l.id === "road_shield_us" || l.id.startsWith("road_one_way_arrow") ||
          l.id === "airport") {
        setLayout(l.id, "visibility", "none");
      }
    }
  }
}

function addTerrainRelief() {
  if (map.getSource("rf-terrain-dem")) return;

  const p = BASEMAPS[activeBasemap] || BASEMAPS.classic;
  const custom = !!p.bands;
  if (custom) paintBasemap(p);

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

  if (custom) {
    map.addLayer({
      id: "rf-terrain-color",
      type: "color-relief",
      source: "rf-terrain-dem",
      paint: {
        "color-relief-opacity": 1,
        "color-relief-color": [
          "interpolate", ["linear"], ["elevation"], ...bandStops(p, terrainMin, terrainMax),
        ],
      },
    }, beforeId);
  }

  map.addLayer({
    id: "rf-terrain-hillshade",
    type: "hillshade",
    source: "rf-terrain-dem",
    paint: {
      "hillshade-exaggeration": p.hill.exaggeration,
      "hillshade-shadow-color": p.hill.shadow,
      "hillshade-highlight-color": p.hill.highlight,
      "hillshade-accent-color": p.hill.accent,
      "hillshade-illumination-direction": 315,
    },
  }, beforeId);

  // The relief sits above the style's fills, so repaint water on top of it.
  // Roads, rails, and labels stay above both. Built-in sheets keep their own
  // water colors and need no overlay.
  if (custom && map.getSource("openmaptiles")) {
    map.addLayer({
      id: "rf-terrain-water",
      type: "fill",
      source: "openmaptiles",
      "source-layer": "water",
      paint: { "fill-color": p.water, "fill-opacity": 0.92 },
    }, beforeId);
  }

  renderLayersMenu();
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
}

map.on("click", (e) => {
  const clickable = ["route-line"].filter((id) => map.getLayer(id));
  if (clickable.length) {
    const hits = map.queryRenderedFeatures(e.point, { layers: clickable });
    if (hits.length) return;
  }
  setOrigin(e.lngLat, false, false);
  setStatus("");
});

let routeHandlersBound = false;

function addRouteLayers() {
  if (map.getSource("routes")) return;
  const p = BASEMAPS[activeBasemap] || BASEMAPS.classic;

  map.addSource("routes", { type: "geojson", data: emptyFC() });
  map.addLayer({
    id: "route-halo", type: "line", source: "routes",
    layout: { "line-cap": "round", "line-join": "round", "line-sort-key": 0 },
    paint: { "line-color": p.routeHalo, "line-width": 7, "line-opacity": 0.85 },
  });
  map.addLayer({
    id: "route-line", type: "line", source: "routes",
    layout: { "line-cap": "round", "line-join": "round", "line-sort-key": 0 },
    paint: { "line-color": ["get", "color"], "line-width": 3.2, "line-opacity": 0.95 },
  });

  if (!routeHandlersBound) {
    routeHandlersBound = true;
    map.on("click", "route-line", (e) => {
      selectRoute(e.features[0].properties.rank - 1, false);
    });
    map.on("mouseenter", "route-line", () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", "route-line", () => { map.getCanvas().style.cursor = ""; });
  }
}

// A style switch drops the GeoJSON source, so put the current results back
// and restore the active row's emphasis.
function restoreRoutes() {
  const src = map.getSource("routes");
  if (!src || !state.routes.length) return;
  src.setData({
    type: "FeatureCollection",
    features: state.routes.map((r) => ({
      type: "Feature",
      properties: { rank: r.rank, color: r.color },
      geometry: { type: "LineString", coordinates: r.geometry },
    })),
  });
  selectRoute(state.active >= 0 ? state.active : 0, false);
}

function setupMapLayers() {
  addTerrainRelief();
  addRouteLayers();
  restoreRoutes();
  renderLayersMenu();
  scheduleTerrainRange(250);
}

// `load` can be held up by missing glyphs or a slow font CDN, so add layers as
// soon as the style itself is ready. The load handler is a harmless fallback.
map.on("style.load", setupMapLayers);
map.on("load", setupMapLayers);
map.on("moveend", () => scheduleTerrainRange());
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
  if (state.mode === "course") renderCourseMeta();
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

el("avoidBusy").addEventListener("change", (e) => {
  if (state.busy) {
    e.target.checked = state.avoidBusy;
    return;
  }
  state.avoidBusy = !!e.target.checked;
  clearResults();
  setStatus("");
});

// Notes can offer a one-click escape hatch when the quiet-route filter had to
// loosen the gain match: re-run without the busy-road filter.
el("notes").addEventListener("click", (e) => {
  const b = e.target.closest(".note-action");
  if (!b || state.busy) return;
  const cb = el("avoidBusy");
  cb.checked = false;
  cb.dispatchEvent(new Event("change", { bubbles: true }));
  findRoutes();
});

/* ---------- collapsible panel ---------- */

function setPanelCollapsed(collapsed) {
  const panel = document.querySelector(".panel");
  const btn = el("panelToggle");
  if (!panel || !btn) return;
  panel.classList.toggle("collapsed", collapsed);
  btn.setAttribute("aria-expanded", String(!collapsed));
  const label = collapsed ? "Expand panel" : "Minimize panel";
  btn.setAttribute("aria-label", label);
  btn.title = label;
}

el("panelToggle").addEventListener("click", () => {
  const panel = document.querySelector(".panel");
  setPanelCollapsed(!panel.classList.contains("collapsed"));
});

// Swipe down on the header to minimize, swipe up to restore. Only the header
// reacts, so scrolling the panel body and dragging sliders are unaffected.
(() => {
  const head = document.querySelector(".panel-head");
  if (!head) return;
  let start = null;
  head.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1) {
      start = null;
      return;
    }
    start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  }, { passive: true });
  head.addEventListener("touchend", (e) => {
    if (!start) return;
    const t = e.changedTouches[0];
    const dy = t.clientY - start.y;
    const dx = t.clientX - start.x;
    start = null;
    if (Math.abs(dy) < 30 || Math.abs(dy) <= Math.abs(dx)) return;
    setPanelCollapsed(dy > 0);
  }, { passive: true });
})();

el("courseToggle").addEventListener("change", (e) => {
  if (state.busy) {
    e.target.checked = state.mode === "course";
    return;
  }
  setMode(e.target.checked ? "course" : "terrain");
});

el("courseMode").addEventListener("click", (e) => {
  const b = e.target.closest("button");
  if (b) setCourseMode(b.getAttribute("data-cm"));
});

el("courseSelect").addEventListener("change", (e) => {
  if (state.busy) return;
  state.courseId = e.target.value || null;
  state.section = [0, 1];
  resetSectionForCourse();
  renderCourseChart();
  renderCourseMeta();
  clearResults();
});

el("courseUpload").addEventListener("click", () => {
  if (state.busy) return;
  el("courseFile").click();
});

el("courseFile").addEventListener("change", (e) => {
  const file = e.target.files && e.target.files[0];
  if (file) loadGpxFile(file);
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

/* ---------- race courses ---------- */

let chartDrag = null;

function loadBuiltInCourses() {
  if (!COURSE || !Array.isArray(window.ROUTE_COURSES)) return;
  state.courses = window.ROUTE_COURSES.map((c) => {
    const points = (c.points || []).map(([mi, ft]) => [mi * MI_TO_M, ft / FT_PER_M]);
    const summary = COURSE.profileSummary(points);
    return {
      id: c.id,
      name: c.name,
      place: c.place || "",
      loop: !!c.loop,
      source: c.source || "",
      sourceLabel: c.place ? `${c.place} · approximate profile` : "Approximate profile",
      points,
      distanceM: summary ? summary.distanceM : 0,
      gainM: summary ? summary.gainM : 0,
      uploaded: false,
    };
  }).filter((c) => c.points.length >= 2);
  if (state.courses.length) state.courseId = state.courses[0].id;
}

function currentCourse() {
  return state.courses.find((c) => c.id === state.courseId) || null;
}

function effectiveSelection() {
  return state.courseMode === "section" ? state.section : [0, 1];
}

function defaultSection(course) {
  if (!course) return [0, 1];
  const span = 0.38;
  let best = 0;
  let bestGain = -1;
  for (let s = 0; s <= 1 - span + 1e-9; s += 0.01) {
    const slice = COURSE.sliceProfile(course.points, s, s + span);
    const gain = COURSE.profileGain(slice);
    if (gain > bestGain) {
      bestGain = gain;
      best = s;
    }
  }
  return [best, Math.min(1, best + span)];
}

function resetSectionForCourse() {
  state.section = state.courseMode === "section"
    ? defaultSection(currentCourse())
    : [0, 1];
}

function renderCourseSelect() {
  const select = el("courseSelect");
  if (!select) return;
  select.innerHTML = "";
  for (const c of state.courses) {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent = c.name;
    select.appendChild(opt);
  }
  if (!state.courses.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No course loaded";
    select.appendChild(opt);
    return;
  }
  if (!state.courses.some((c) => c.id === state.courseId)) {
    state.courseId = state.courses[0].id;
  }
  select.value = state.courseId;
}

function seriesPath(dist, elev, x, y) {
  let path = "";
  for (let i = 0; i < dist.length; i++) {
    path += `${i ? "L" : "M"}${x(dist[i]).toFixed(2)},${y(elev[i]).toFixed(2)}`;
  }
  return path;
}

function renderCourseChart() {
  const box = el("courseChart");
  if (!box) return;
  const course = currentCourse();
  if (!course || !COURSE) {
    box.innerHTML = `<div class="course-meta">Load a GPX course to match.</div>`;
    return;
  }

  const full = COURSE.resampleProfile(course.points, 220);
  if (!full) {
    box.innerHTML = `<div class="course-meta">This course has no usable profile.</div>`;
    return;
  }

  let eMin = Infinity;
  let eMax = -Infinity;
  for (const v of full.elev) {
    if (v < eMin) eMin = v;
    if (v > eMax) eMax = v;
  }
  if (eMax - eMin < 1) {
    eMin -= 1;
    eMax += 1;
  }

  const d0 = full.dist[0];
  const d1 = full.dist[full.dist.length - 1];
  const x = (d) => CHART_PAD + ((d - d0) / (d1 - d0)) * (CHART_W - 2 * CHART_PAD);
  const y = (e) => CHART_H - CHART_PAD -
    ((e - eMin) / (eMax - eMin)) * (CHART_H - 2 * CHART_PAD);

  const fullPath = seriesPath(full.dist, full.elev, x, y);
  const bottom = CHART_H - CHART_PAD;
  const fullArea = `${fullPath}L${x(d1).toFixed(2)},${bottom}L${x(d0).toFixed(2)},${bottom}Z`;

  const [lo, hi] = effectiveSelection();
  const section = COURSE.sliceProfile(course.points, lo, hi);
  const sec = COURSE.resampleProfile(section, 160);
  let selPath = fullPath;
  let selArea = fullArea;
  if (state.courseMode === "section" && sec) {
    selPath = seriesPath(sec.dist, sec.elev, x, y);
    selArea = `${selPath}L${x(sec.dist[sec.dist.length - 1]).toFixed(2)},${bottom}L${x(sec.dist[0]).toFixed(2)},${bottom}Z`;
  }

  let handles = "";
  if (state.courseMode === "section") {
    const xLo = x(d0 + (d1 - d0) * lo);
    const xHi = x(d0 + (d1 - d0) * hi);
    handles = `
      <line x1="${xLo.toFixed(2)}" y1="${CHART_PAD}" x2="${xLo.toFixed(2)}" y2="${bottom}" stroke="#e63946" stroke-width="1" stroke-dasharray="2 2" opacity="0.7"></line>
      <line x1="${xHi.toFixed(2)}" y1="${CHART_PAD}" x2="${xHi.toFixed(2)}" y2="${bottom}" stroke="#e63946" stroke-width="1" stroke-dasharray="2 2" opacity="0.7"></line>
      <circle class="handle" cx="${xLo.toFixed(2)}" cy="${CHART_PAD + 1}" r="4.5"></circle>
      <circle class="handle" cx="${xHi.toFixed(2)}" cy="${CHART_PAD + 1}" r="4.5"></circle>
      <rect class="handle-hit" data-handle="lo" x="${(xLo - 6).toFixed(2)}" y="0" width="12" height="${CHART_H}"></rect>
      <rect class="handle-hit" data-handle="hi" x="${(xHi - 6).toFixed(2)}" y="0" width="12" height="${CHART_H}"></rect>`;
  }

  box.innerHTML = `
    <svg viewBox="0 0 ${CHART_W} ${CHART_H}" preserveAspectRatio="none">
      <path class="prof-bg" d="${fullArea}"></path>
      <line class="axis" x1="${CHART_PAD}" y1="${bottom}" x2="${CHART_W - CHART_PAD}" y2="${bottom}"></line>
      <path class="prof-line" d="${fullPath}"></path>
      <path class="sel-area" d="${selArea}"></path>
      <path class="sel-line" d="${selPath}"></path>
      ${handles}
    </svg>`;
  attachChartEvents(box.querySelector("svg"));
}

function chartFraction(svg, ev) {
  try {
    const pt = svg.createSVGPoint();
    pt.x = ev.clientX;
    pt.y = ev.clientY;
    const ctm = svg.getScreenCTM();
    if (!ctm) return 0.5;
    const loc = pt.matrixTransform(ctm.inverse());
    return Math.max(0, Math.min(1, (loc.x - CHART_PAD) / (CHART_W - 2 * CHART_PAD)));
  } catch (_) {
    return 0.5;
  }
}

function updateSection(handle, frac) {
  const [lo, hi] = state.section;
  if (handle === "lo") {
    state.section = [Math.max(0, Math.min(frac, hi - MIN_SECTION_FRAC)), hi];
  } else {
    state.section = [lo, Math.min(1, Math.max(frac, lo + MIN_SECTION_FRAC))];
  }
  renderCourseChart();
  renderCourseMeta();
}

function onChartMove(ev) {
  if (!chartDrag) return;
  const box = el("courseChart");
  const svg = box && box.querySelector("svg");
  if (!svg) return;
  updateSection(chartDrag, chartFraction(svg, ev));
}

function onChartUp() {
  chartDrag = null;
  document.body.style.userSelect = "";
  window.removeEventListener("pointermove", onChartMove);
}

function attachChartEvents(svg) {
  if (!svg || state.courseMode !== "section") return;
  svg.addEventListener("pointerdown", (ev) => {
    if (state.busy) return;
    const target = ev.target;
    const handle = target && target.dataset ? target.dataset.handle : null;
    const frac = chartFraction(svg, ev);
    if (handle) {
      chartDrag = handle;
    } else {
      const [lo, hi] = state.section;
      chartDrag = Math.abs(frac - lo) <= Math.abs(frac - hi) ? "lo" : "hi";
      updateSection(chartDrag, frac);
    }
    ev.preventDefault();
    ev.stopPropagation();
    document.body.style.userSelect = "none";
    clearResults();
    window.addEventListener("pointermove", onChartMove);
    window.addEventListener("pointerup", onChartUp, { once: true });
  });
}

function renderCourseMeta() {
  const meta = el("courseMeta");
  if (!meta) return;
  const course = currentCourse();
  if (!course || !COURSE) {
    meta.textContent = "Load a GPX course to match.";
    return;
  }
  const [lo, hi] = effectiveSelection();
  const template = COURSE.buildTemplate(course.points, lo, hi);
  if (!template) {
    meta.textContent = "That section is too short to match.";
    return;
  }
  const targetGainFt = COURSE.targetGainM(template, state.distance * MI_TO_M) * FT_PER_M;
  const courseMi = course.distanceM / MI_TO_M;
  const sectionMi = template.sectionDistanceM / MI_TO_M;
  const sectionGainFt = template.sectionGainM * FT_PER_M;
  const isFull = state.courseMode !== "section" || (lo <= 0.001 && hi >= 0.999);
  const part = isFull
    ? `${courseMi.toFixed(1)} mi · ${fmt(sectionGainFt)} ft`
    : `${(lo * courseMi).toFixed(1)}–${(hi * courseMi).toFixed(1)} mi · ${fmt(sectionGainFt)} ft`;
  meta.innerHTML = `<b>${part}</b> → ${distanceText(state.distance)} run · <b>${fmt(targetGainFt)} ft</b> target`;

  const netFt = (template.section[template.section.length - 1][1] -
    template.section[0][1]) * FT_PER_M;
  if (Math.abs(netFt) > Math.max(80, sectionGainFt * 0.25)) {
    const drop = netFt < 0;
    const hint = document.createElement("span");
    hint.className = "course-source";
    hint.textContent = `This stretch ${drop ? "drops" : "climbs"} ` +
      `${fmt(Math.abs(netFt))} ft net. A closed route returns to its start, ` +
      `so matches emphasize the hills; a shorter section can fit closer.`;
    meta.appendChild(hint);
  }

  if (sectionMi < 0.6) {
    const warn = document.createElement("span");
    warn.className = "course-source warn";
    warn.textContent = "Short sections mostly reflect elevation noise.";
    meta.appendChild(warn);
  }
}

function setMode(mode) {
  if (state.busy) return;
  const next = mode === "course" ? "course" : "terrain";
  if (next === state.mode) return;
  state.mode = next;
  el("courseToggle").checked = next === "course";
  el("terrainFields").hidden = next !== "terrain";
  el("courseFields").hidden = next !== "course";
  clearResults();
  setStatus("");
  if (next === "course") {
    renderCourseSelect();
    renderCourseChart();
    renderCourseMeta();
  }
}

function setCourseMode(mode) {
  if (state.busy) return;
  const next = mode === "section" ? "section" : "full";
  if (next === state.courseMode) return;
  state.courseMode = next;
  for (const b of el("courseMode").querySelectorAll("button")) {
    b.classList.toggle("on", b.dataset.cm === state.courseMode);
  }
  if (next === "section" && state.section[0] <= 0.001 && state.section[1] >= 0.999) {
    state.section = defaultSection(currentCourse());
  }
  renderCourseChart();
  renderCourseMeta();
  clearResults();
}

function haversineM(lat1, lon1, lat2, lon2) {
  const r1 = (lat1 * Math.PI) / 180;
  const r2 = (lat2 * Math.PI) / 180;
  const dLat = r2 - r1;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

async function loadGpxFile(file) {
  if (!file || !COURSE) return;
  try {
    setStatus("Reading course…");
    const text = await file.text();
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (doc.querySelector("parsererror")) throw new Error("invalid XML");
    const nodes = Array.from(doc.querySelectorAll("trkpt, rtept"));
    if (nodes.length < 2) throw new Error("no track points");

    const raw = [];
    let dist = 0;
    let prev = null;
    let firstCoord = null;
    let lastCoord = null;
    for (const node of nodes) {
      const lat = parseFloat(node.getAttribute("lat"));
      const lon = parseFloat(node.getAttribute("lon"));
      const eleNode = node.querySelector("ele");
      const ele = eleNode ? parseFloat(eleNode.textContent) : NaN;
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(ele)) continue;
      if (prev) dist += haversineM(prev[0], prev[1], lat, lon);
      if (!firstCoord) firstCoord = [lat, lon];
      lastCoord = [lat, lon];
      raw.push([dist, ele]);
      prev = [lat, lon];
    }
    if (raw.length < 2 || dist < 50) throw new Error("too short");

    const series = COURSE.resampleProfile(raw, 500);
    if (!series) throw new Error("no profile");
    const points = [];
    for (let i = 0; i < series.dist.length; i++) {
      points.push([series.dist[i], series.elev[i]]);
    }
    const summary = COURSE.profileSummary(points);
    if (!summary) throw new Error("no profile");
    const loop = firstCoord && lastCoord
      ? haversineM(firstCoord[0], firstCoord[1], lastCoord[0], lastCoord[1]) <
        Math.max(200, summary.distanceM * 0.02)
      : false;

    const course = {
      id: "upload",
      name: (file.name.replace(/\.gpx$/i, "") || "Uploaded course").slice(0, 80),
      place: "Uploaded GPX",
      loop,
      source: "",
      sourceLabel: "Uploaded GPX",
      points,
      distanceM: summary.distanceM,
      gainM: summary.gainM,
      uploaded: true,
    };
    const existing = state.courses.findIndex((c) => c.id === "upload");
    if (existing >= 0) state.courses[existing] = course;
    else state.courses.push(course);
    state.courseId = "upload";
    state.section = [0, 1];
    resetSectionForCourse();
    renderCourseSelect();
    renderCourseChart();
    renderCourseMeta();
    clearResults();
    setStatus("");
  } catch (err) {
    setStatus("Couldn't read that GPX. Make sure it has elevation (<ele>) data.", true);
  } finally {
    el("courseFile").value = "";
  }
}

/* ---------- rendering ---------- */

function setStatus(msg, isErr) {
  el("status").textContent = msg || "";
  el("status").classList.toggle("err", !!isErr);
}

function profileSvg(profile, color, target) {
  const d = profile.dist_mi, e = profile.elev_ft;
  if (!d.length) return "";
  const W = 300, H = 34, pad = 2;
  const xmin = d[0];
  let xmax = d[d.length - 1];
  let ymin = Math.min(...e), ymax = Math.max(...e);

  // The target profile is measured from the course start, so shift it onto the
  // candidate's starting elevation before sharing one vertical scale.
  let targetLine = "";
  if (target && target.dist_mi && target.dist_mi.length &&
      target.elev_ft && target.elev_ft.length === target.dist_mi.length) {
    const shift = e[0];
    const te = target.elev_ft.map((v) => v + shift);
    for (const v of te) {
      if (v < ymin) ymin = v;
      if (v > ymax) ymax = v;
    }
    xmax = Math.max(xmax, target.dist_mi[target.dist_mi.length - 1]);
    const xT = (v) => pad + (v - xmin) / (xmax - xmin) * (W - 2 * pad);
    const yT = (v) => H - pad - (v - ymin) / (ymax - ymin) * (H - 2 * pad);
    for (let i = 0; i < target.dist_mi.length; i++) {
      targetLine += `${i ? "L" : "M"}${xT(target.dist_mi[i]).toFixed(1)},${yT(te[i]).toFixed(1)}`;
    }
  }

  if (ymax - ymin < 1) { ymax += 1; ymin -= 1; }
  const x = (v) => pad + (v - xmin) / (xmax - xmin) * (W - 2 * pad);
  const y = (v) => H - pad - (v - ymin) / (ymax - ymin) * (H - 2 * pad);
  let line = "";
  for (let i = 0; i < d.length; i++) line += `${i ? "L" : "M"}${x(d[i]).toFixed(1)},${y(e[i]).toFixed(1)}`;
  const area = `${line}L${x(xmax).toFixed(1)},${H - pad}L${x(xmin).toFixed(1)},${H - pad}Z`;
  return `<svg class="prof" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    <path class="area" d="${area}" fill="${color}"></path>
    ${targetLine ? `<path class="target" d="${targetLine}"></path>` : ""}
    <path class="line" d="${line}" stroke="${color}"></path>
  </svg>`;
}

// Red at 0%, amber in the middle, green as the match gets strong. The
// 65–85% band is stretched so typical course results read as a real gradient.
const MATCH_STOPS = [
  [0, [217, 45, 32]],
  [50, [232, 89, 12]],
  [65, [224, 161, 0]],
  [75, [163, 184, 0]],
  [85, [47, 158, 68]],
  [100, [11, 143, 69]],
];

function matchColor(pct) {
  const v = Math.max(0, Math.min(100, pct));
  for (let i = 1; i < MATCH_STOPS.length; i++) {
    const [b, bc] = MATCH_STOPS[i];
    if (v <= b) {
      const [a, ac] = MATCH_STOPS[i - 1];
      const t = (v - a) / (b - a);
      const c = ac.map((n, j) => Math.round(n + (bc[j] - n) * t));
      return `rgb(${c.join(", ")})`;
    }
  }
  return "rgb(11, 143, 69)";
}

function matchRing(match) {
  if (!Number.isFinite(match)) return "";
  const pct = Math.max(0, Math.min(100, match));
  const C = 2 * Math.PI * 12;
  const off = C * (1 - pct / 100);
  return `<span class="r-ring" title="Elevation-shape match: ${pct}%" aria-label="${pct} percent match">
    <svg viewBox="0 0 30 30" aria-hidden="true">
      <circle class="r-ring-track" cx="15" cy="15" r="12"></circle>
      <circle class="r-ring-progress" cx="15" cy="15" r="12"
        style="stroke:${matchColor(pct)};stroke-dasharray:${C.toFixed(2)};stroke-dashoffset:${C.toFixed(2)}"
        data-off="${off.toFixed(2)}"></circle>
    </svg>
    <b>${pct}</b>
  </span>`;
}

function renderResults(data, secs) {
  state.routes = data.routes;
  state.active = -1;

  if (terrainMin === null && Number.isFinite(data.terrain_min_m) && Number.isFinite(data.terrain_max_m)) {
    setTerrainPalette(data.terrain_min_m, data.terrain_max_m);
  }
  scheduleTerrainRange(0);

  const course = data.course;
  const isCourse = !!course;
  const perMile = data.requested.gain_mode === "per_mile" && !isCourse;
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
  const quietGainNote = !!(data.avoid_busy_roads && data.safety_gain_relaxed && !data.below_floor);
  if (data.capped) {
    notes.insertAdjacentHTML("beforeend", isCourse
      ? `<div class="note">The biggest climbs here reach ~${fmt(data.max_gain_ft)} ft; the course target is ~${fmt(data.requested_gain_ft)} ft, so these are the closest matches.</div>`
      : `<div class="note">Only ~${maxGainText} of gain is reachable here (~${shortfallText} short); showing the closest achievable.</div>`);
  } else if (data.below_floor) {
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Every ~${data.requested.distance_mi} mi route here climbs at least ~${fmt(data.min_gain_ft)} ft; the course's ~${fmt(data.requested_gain_ft)} ft target is far lower, so these are the smallest climbs available.</div>`);
  } else if (data.relaxed && !quietGainNote) {
    notes.insertAdjacentHTML("beforeend", isCourse
      ? `<div class="note">Few routes here land near the course's ~${fmt(data.requested_gain_ft)} ft gain; showing the closest climbs.</div>`
      : `<div class="note">Few routes land near ${requestedGainText} here; showing the closest matches.</div>`);
  }
  if (data.avoid_busy_roads && data.safety_relaxed) {
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">Few quiet routes fit here; showing the quietest options. Some still include busy-road stretches. <button type="button" class="note-action" title="Search again without the busy-road filter">Show all matches</button></div>`);
  } else if (quietGainNote) {
    const quietGainText = isCourse
      ? `Few quiet routes match the course's ~${fmt(data.requested_gain_ft)} ft gain; showing the quietest hill shapes.`
      : "Few quiet routes match the target gain here; showing the quietest options with a looser gain match.";
    notes.insertAdjacentHTML("beforeend",
      `<div class="note">${quietGainText} <button type="button" class="note-action" title="Search again without the busy-road filter">Show gain matches</button></div>`);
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
  const secText = t < 0.1 ? "<0.1" : t.toFixed(1);
  if (isCourse) {
    const best = Number.isFinite(course.best_match) ? `${course.best_match}%` : "—";
    head.textContent = `${n} route${n === 1 ? "" : "s"} · best ${best} match · ${secText}s`;
  } else {
    head.textContent = `${n} route${n === 1 ? "" : "s"} in ${secText}s`;
  }
  box.appendChild(head);

  const targetProfile = isCourse ? course.target_profile : null;
  for (const r of data.routes) {
    const row = document.createElement("div");
    row.className = "row";
    row.dataset.rank = r.rank;
    const gainText = perMile ? `${fmt(r.gain_per_mi)} ft/mi` : `${fmt(r.gain_ft)} ft`;
    const busyPct = Number(r.busy_pct);
    const busyBadge = Number.isFinite(busyPct) && busyPct >= 3
      ? `<span class="r-busy" title="Longest continuous busy-road stretch: ${fmt(r.max_busy_ft)} ft">${busyPct}% busy</span>`
      : "";
    row.innerHTML = `
      <div class="row-top">
        <span class="swatch" style="background:${r.color}"></span>
        <span class="r-dist">${r.distance_mi.toFixed(2)} mi</span>
        ${isCourse ? matchRing(r.match) : ""}
        <span class="r-gain">${gainText}</span>
        ${busyBadge}
        <button class="gpx" title="Download GPX">GPX</button>
      </div>
      ${profileSvg(r.profile, r.color, targetProfile)}`;
    row.querySelector(".gpx").addEventListener("click", (ev) => downloadGpx(r, ev));
    row.addEventListener("click", () => selectRoute(r.rank - 1, true));
    box.appendChild(row);
  }

  requestAnimationFrame(() => {
    for (const c of box.querySelectorAll(".r-ring-progress")) {
      c.style.strokeDashoffset = c.dataset.off;
    }
  });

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

function selectRoute(i, fly) {
  state.active = i;
  document.querySelectorAll(".row").forEach((r) => {
    r.classList.toggle("active", Number(r.dataset.rank) === i + 1);
  });
  if (!map.getLayer("route-line")) return;
  const isSel = ["==", ["get", "rank"], i + 1];
  const many = state.routes.length > 12;
  map.setPaintProperty("route-line", "line-width", ["case", isSel, 5, 3]);
  map.setPaintProperty("route-line", "line-opacity", ["case", isSel, 1.0, many ? 0.7 : 0.92]);
  map.setPaintProperty("route-halo", "line-width", ["case", isSel, 10, 7]);
  map.setPaintProperty("route-halo", "line-opacity", ["case", isSel, 1.0, many ? 0.55 : 0.85]);
  // Draw the selected route above every overlapping route so its colour is
  // never hidden by a route that happens to come later in the source.
  const sortKey = ["case", isSel, 1, 0];
  map.setLayoutProperty("route-line", "line-sort-key", sortKey);
  map.setLayoutProperty("route-halo", "line-sort-key", sortKey);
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

// Elevation (ft) at each geometry point, matched by fraction of route distance
// from the route's sampled profile. Including <ele> lets a saved loop be
// re-imported as a race course, which requires an elevation profile.
function routeElevationSeries(r) {
  const geom = r.geometry || [];
  const prof = r.profile;
  if (
    !prof ||
    !Array.isArray(prof.dist_mi) ||
    !Array.isArray(prof.elev_ft) ||
    prof.dist_mi.length < 2 ||
    prof.elev_ft.length !== prof.dist_mi.length
  ) {
    return geom.map(() => null);
  }
  const cum = new Array(geom.length);
  cum[0] = 0;
  for (let i = 1; i < geom.length; i++) {
    cum[i] = cum[i - 1] + haversineM(geom[i - 1][1], geom[i - 1][0], geom[i][1], geom[i][0]);
  }
  const total = cum[cum.length - 1] || 1;
  const lastMi = prof.dist_mi[prof.dist_mi.length - 1] || 1;
  let j = 0;
  return geom.map((_, i) => {
    const target = (cum[i] / total) * lastMi;
    while (j < prof.dist_mi.length - 2 && prof.dist_mi[j + 1] < target) j++;
    const d0 = prof.dist_mi[j];
    const d1 = prof.dist_mi[j + 1];
    const e0 = prof.elev_ft[j];
    const e1 = prof.elev_ft[j + 1];
    const t = d1 > d0 ? Math.min(1, Math.max(0, (target - d0) / (d1 - d0))) : 0;
    return e0 + (e1 - e0) * t;
  });
}

function downloadGpx(r, ev) {
  ev.stopPropagation();
  const start = r.geometry[0];
  const end = r.turnaround;
  const wpts =
    `  <wpt lat="${start[1].toFixed(6)}" lon="${start[0].toFixed(6)}"><name>Start</name></wpt>\n` +
    `  <wpt lat="${end[1].toFixed(6)}" lon="${end[0].toFixed(6)}"><name>Far point</name></wpt>\n`;
  const elevFt = routeElevationSeries(r);
  const pts = r.geometry
    .map(([lon, lat], i) => {
      const ft = elevFt[i];
      const ele = Number.isFinite(ft) ? `<ele>${(ft / FT_PER_M).toFixed(1)}</ele>` : "";
      return `      <trkpt lat="${lat.toFixed(6)}" lon="${lon.toFixed(6)}">${ele}</trkpt>`;
    })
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

  if (msg.type === "elevRange") {
    if (msg.id !== terrainSeq || !msg.data || !terrainTintActive()) return;
    setTerrainPalette(msg.data.minM, msg.data.maxM);
    return;
  }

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

  let coursePayload = null;
  if (state.mode === "course") {
    const course = currentCourse();
    if (!COURSE || !course) {
      setStatus("Pick a race course or load a GPX first.", true);
      return;
    }
    const [lo, hi] = effectiveSelection();
    const template = COURSE.buildTemplate(course.points, lo, hi);
    if (!template) {
      setStatus("That course section is too short to match. Choose a longer section.", true);
      return;
    }
    coursePayload = {
      name: course.name,
      points: course.points,
      loop: course.loop,
      mode: state.courseMode,
      section: state.courseMode === "section" ? [lo, hi] : [0, 1],
    };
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
    avoid_busy_roads: state.avoidBusy,
    course: coursePayload,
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

loadBuiltInCourses();
updateDistance();
syncGainRange();
renderCourseSelect();
renderCourseChart();
renderCourseMeta();
bootOrigin();
