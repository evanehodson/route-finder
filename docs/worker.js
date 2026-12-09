/* Route Finder worker: on-demand OSM graph + elevation + bounded search.
 *
 * This is the browser port of the Python engine. It loads only the walkable
 * network around the requested start, samples public Terrarium elevation tiles,
 * and runs the same bounded multi-label Dijkstra and ranking rules. No server,
 * API key, or prebuilt region file is required.
 */

importScripts("course.js?v=3", "safety.js?v=4");

const SAFETY = self.RouteSafety;
const MI_TO_M = 1609.344;
const FT_PER_M = 3.280839895;
const MAX_RADIUS_M = 22000;
const TILE_SIZE = 256;
const TILE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png";
const PALETTE = ["#d4006f", "#0b6cff", "#ff8a00", "#00a86b", "#8e44ff", "#00b8d4", "#e23b3b"];

function routeColor(i) {
  if (i < PALETTE.length) return PALETTE[i];
  const hue = Math.round((i * 137.508) % 360);
  return `hsl(${hue} 62% 46%)`;
}

const MIN_CLIMB_M = 30.0 / FT_PER_M;
const MIN_DESCENT_M = 20.0 / FT_PER_M;
// Ignore climbs smaller than this share of the biggest climb when describing
// the overall terrain shape. A mountain with a few short rises is still a big
// climb, not a rolling route.
const MIN_MAJOR_CLIMB_SHARE = 0.25;

// Busy-road avoidance. The search already penalises these edges, and these
// thresholds decide which candidates are shown when "avoid busy roads" is on.
const MAX_BUSY_SHARE = 0.12;
const MAX_BUSY_RUN_M = 200;
const RELAXED_BUSY_SHARE = 0.30;
const RELAXED_BUSY_RUN_M = 500;
const MIN_QUIET_ROUTES = 1;
const SAFETY_WEIGHT = 0.45;

const WALKABLE = new Set([
  "footway", "path", "track", "bridleway", "cycleway", "steps", "pedestrian",
  "living_street", "residential", "service", "unclassified", "tertiary",
  "secondary", "primary", "trunk", "road", "corridor", "elevator",
  "tertiary_link", "secondary_link", "primary_link", "trunk_link",
]);

// Fast, free Overpass providers. ovp.dresel.systems serves continent extracts
// (4 parallel queries per IP) and is usually several times faster than the main
// instance for dense areas. VK Maps is a free global fallback with no request
// limits. The main FOSSGIS instance is a last resort because it is often slow.
const OVERPASS_GLOBAL = [
  "https://maps.vk.com/osm/tools/overpass/api/interpreter",
  "https://overpass.private.coffee/api/interpreter",
  "https://overpass-api.de/api/interpreter",
];

function overpassRegion(lat, lon) {
  if (lon < -30) {
    if (lat >= 7 && lat <= 18 && lon >= -93 && lon <= -77) return "ca";
    if (lat <= 13 && lon >= -82 && lon <= -34) return "sa";
    if (lat >= 7 && lon <= -50) return "na";
    if (lat <= 13) return "sa";
    return "na";
  }
  if (lon >= 110 && lat <= 0) return "oc";
  if (lon >= 25 && lat >= 12) return "as";
  if (lat <= 37 && lon >= -20 && lon <= 52) return "af";
  if (lat >= 34 && lon >= -25 && lon <= 60) return "eu";
  if (lon >= 25) return "as";
  return "eu";
}

function overpassEndpoints(lat, lon) {
  const region = overpassRegion(lat, lon);
  const list = [];
  if (region) list.push(`https://ovp.dresel.systems/api-${region}/interpreter`);
  return list.concat(OVERPASS_GLOBAL);
}

let regionCache = null;
const tileCache = new Map();
const tilePromises = new Map();

self.onmessage = async (event) => {
  const req = event.data || {};
  if (req.type === "elevRange") {
    let data = null;
    try {
      data = await handleElevRange(req);
    } catch (_) {
      data = null;
    }
    self.postMessage({ type: "elevRange", id: req.id, data });
    return;
  }
  if (req.type !== "find") return;
  const id = req.id;
  const progress = (message) => self.postMessage({ type: "progress", id, message });

  try {
    const data = await handleFind(req, progress);
    self.postMessage({ type: "result", id, data });
  } catch (err) {
    self.postMessage({
      type: "error",
      id,
      message: err && err.message ? err.message : String(err),
    });
  }
};

async function handleFind(req, progress) {
  const findStart = Date.now();
  const lat = Number(req.lat);
  const lon = Number(req.lon);
  const distanceMi = Number(req.distanceMi);
  const gain = Number(req.gain);
  const gainMode = req.gainMode === "total" ? "total" : "per_mile";
  const terrain = ["rolling", "mixed", "climb"].includes(req.terrain) ? req.terrain : "mixed";
  const avoidBusy = !!req.avoid_busy_roads;
  const maxRoutes = Math.max(1, Math.min(300, Number(req.maxRoutes) || 200));

  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(distanceMi)) {
    throw new Error("Invalid search parameters.");
  }

  const targetDistanceM = distanceMi * MI_TO_M;
  const targetOut = targetDistanceM / 2;
  const wantedRadiusWanted = Math.max(1200, targetOut * 1.1 + 300);
  const wantedRadius = Math.min(MAX_RADIUS_M, wantedRadiusWanted);
  const areaCapped = wantedRadiusWanted > wantedRadius;

  let region = null;
  if (regionCache) {
    const d = haversine(regionCache.lat, regionCache.lon, lat, lon);
    if (d + wantedRadius <= regionCache.radius * 1.02 + 100) {
      progress("Using cached network…");
      region = regionCache;
    }
  }

  if (!region) {
    region = await buildRegion(lat, lon, wantedRadius, progress);
    regionCache = region;
  }

  const g = region.graph;

  progress("Finding a connected start…");
  const snap = nearestNode(g, lat, lon);
  if (snap.node < 0 || snap.snapM > 3000) {
    throw new Error(
      "No connected network within 3 km of that start. Tap closer to a road or trail."
    );
  }

  let courseTemplate = null;
  let courseInfo = null;
  if (req.course && Array.isArray(req.course.points) && req.course.points.length >= 2) {
    const section = Array.isArray(req.course.section) ? req.course.section : [0, 1];
    const startFrac = Number(section[0]);
    const endFrac = Number(section[1]);
    const courseMode = req.course.mode === "section" ? "section" : "full";
    const isLoop = !!req.course.loop;
    courseTemplate = RouteCourse.buildTemplate(
      req.course.points,
      Number.isFinite(startFrac) ? startFrac : 0,
      Number.isFinite(endFrac) ? endFrac : 1
    );
    if (!courseTemplate) {
      throw new Error("That course doesn't have a usable elevation profile.");
    }
    const summary = RouteCourse.profileSummary(req.course.points);
    courseInfo = {
      name: String(req.course.name || "Race course").slice(0, 80),
      mode: courseMode,
      loop: isLoop,
      original_distance_mi: summary ? summary.distanceM / MI_TO_M : 0,
      original_gain_ft: summary ? summary.gainM * FT_PER_M : 0,
      start_frac: courseTemplate.startFrac,
      end_frac: courseTemplate.endFrac,
      section_mi: courseTemplate.sectionDistanceM / MI_TO_M,
      section_gain_ft: courseTemplate.sectionGainM * FT_PER_M,
      one_way_reference: true,
    };
  }

  let targetGainTotalM;
  if (courseTemplate) {
    targetGainTotalM = RouteCourse.targetGainM(courseTemplate, targetDistanceM);
  } else {
    const targetGainTotalFt = gainMode === "per_mile" ? gain * distanceMi : gain;
    targetGainTotalM = targetGainTotalFt / FT_PER_M;
  }

  progress("Searching routes…");
  const searchStart = Date.now();
  const maxExpansions = Math.min(
    6_000_000,
    Math.max(2_000_000, Math.round(distanceMi * 600_000))
  );
  const search = boundedSearch(g, snap.node, targetOut, {
    tol: 0.08,
    avoidBusy,
    maxLabelsPerNode: courseTemplate ? (avoidBusy ? 7 : 6) : (avoidBusy ? 6 : 5),
    dedupD: 25,
    dedupG: courseTemplate ? 5 : 6,
    dedupCost: 15,
    maxExpansions,
  });
  const searchDone = Date.now();

  progress("Scoring routes…");
  const routes = buildRouteRecords(g, search, snap.node, {
    targetDistanceM,
    tol: 0.08,
    courseTemplate,
    avoidBusy,
  });
  const scoreDone = Date.now();
  if (!routes.length) {
    const foundMi = (2 * search.maxAliveDist) / MI_TO_M;
    const detail = foundMi > 0.2
      ? ` Only about ${foundMi.toFixed(1)} mi round trip is reachable here.`
      : "";
    throw new Error(
      `No route reaches that distance from this start.${detail} Try a shorter distance or a different start.`
    );
  }

  const ranked = rankRoutes(routes, search.labels, {
    targetDistanceM,
    targetGainTotalM,
    terrain,
    courseTemplate,
    avoidBusy,
    gainTolerance: 0.18,
    overGainTolerance: 0.35,
    overGainPenalty: 0.3,
    weights: [0.55, 0.30, 0.15],
    maxRoutes,
    minFeasible: 25,
  });
  const rankDone = Date.now();

  const outRoutes = [];
  for (let i = 0; i < ranked.routes.length; i++) {
    const r = ranked.routes[i];
    const outNodes = r.nodes;
    const extra = routeShape(g, outNodes, r.gainM, false);
    // A midpoint of the walk is a sensible marker for the furthest point
    // reached, even though the route closes back at the start.
    const farNode = outNodes[Math.floor((outNodes.length - 1) / 2)];
    outRoutes.push({
      rank: i + 1,
      color: routeColor(i),
      distance_mi: round(r.distanceM / MI_TO_M, 2),
      gain_ft: Math.round(r.gainM * FT_PER_M),
      gain_per_mi: Math.round((r.gainM * FT_PER_M) / Math.max(0.01, r.distanceM / MI_TO_M)),
      turnaround: [round(g.lon[farNode], 6), round(g.lat[farNode], 6)],
      geometry: extra.geometry,
      profile: extra.profile,
      match: r.match,
      shape_err: r.shapeErr,
      busy_pct: Math.round((r.busyShare || 0) * 100),
      max_busy_ft: Math.round((r.maxBusyRunM || 0) * FT_PER_M),
    });
  }
  const shapeDone = Date.now();

  // The map uses the search's own elevation range to build local hypsometric
  // bands, so the Classic tint stays legible in both Michigan and the Alps.
  let terrainMin = Infinity;
  let terrainMax = -Infinity;
  for (let i = 0; i < g.n; i++) {
    const v = g.elev[i];
    if (Number.isFinite(v)) {
      if (v < terrainMin) terrainMin = v;
      if (v > terrainMax) terrainMax = v;
    }
  }

  let courseOut = null;
  if (courseInfo && courseTemplate) {
    const shape = courseTemplate.shape;
    const n = shape.length;
    const nOut = Math.min(96, n);
    const dist_mi = new Array(nOut);
    const elev_ft = new Array(nOut);
    for (let i = 0; i < nOut; i++) {
      const idx = Math.round((i * (n - 1)) / (nOut - 1));
      dist_mi[i] = round((distanceMi * idx) / (n - 1), 3);
      elev_ft[i] = round(shape[idx] * targetGainTotalM * FT_PER_M, 1);
    }
    courseOut = {
      ...courseInfo,
      target_distance_mi: distanceMi,
      target_gain_ft: targetGainTotalM * FT_PER_M,
      target_profile: { dist_mi, elev_ft },
      best_match: ranked.bestMatch,
    };
  }

  return {
    origin: [round(g.lon[snap.node], 6), round(g.lat[snap.node], 6)],
    origin_snap_m: Math.round(snap.snapM * 10) / 10,
    requested: {
      distance_mi: distanceMi,
      gain,
      gain_mode: gainMode,
      terrain,
    },
    capped: ranked.capped,
    relaxed: ranked.relaxed,
    safety_relaxed: ranked.safetyRelaxed,
    safety_gain_relaxed: ranked.safetyGainRelaxed,
    avoid_busy_roads: avoidBusy,
    truncated: ranked.truncated,
    effective_gain_ft: Math.round(ranked.effectiveGainM * FT_PER_M),
    requested_gain_ft: Math.round(targetGainTotalM * FT_PER_M),
    max_gain_ft: Math.round(ranked.maxGainM * FT_PER_M),
    min_gain_ft: Math.round(ranked.minGainM * FT_PER_M),
    below_floor: ranked.belowFloor,
    terrain_min_m: Number.isFinite(terrainMin) ? Math.round(terrainMin) : null,
    terrain_max_m: Number.isFinite(terrainMax) ? Math.round(terrainMax) : null,
    n_candidates: routes.length,
    n_feasible: ranked.nFeasible,
    course: courseOut,
    search: {
      expansions: search.expansions,
      hit_cap: search.hitCap,
      labels: search.labelCount,
      candidates: search.candidates.length,
      profiled: routes.length,
      radius_km: round(region.radius / 1000, 1),
      area_capped: areaCapped,
      dem_missing: g.demMissing || 0,
      source: region.source,
      n_nodes: g.n,
      n_edges: g.edgeCount,
      timing: {
        ...(region.timing || {}),
        searchMs: searchDone - searchStart,
        scoreMs: scoreDone - searchDone,
        rankMs: rankDone - scoreDone,
        shapeMs: shapeDone - rankDone,
        findMs: shapeDone - findStart,
      },
    },
    routes: outRoutes,
  };
}

/* ---------- data loading ---------- */

async function buildRegion(lat, lon, radius, progress) {
  const timing = {};
  let t = Date.now();
  const saved = await loadRegionFromIdb(lat, lon, radius);
  timing.cacheMs = Date.now() - t;
  if (saved) {
    progress("Using saved network…");
    saved.timing = { cached: true, cacheMs: timing.cacheMs };
    return saved;
  }

  t = Date.now();
  const raw = await loadOsm(lat, lon, radius, progress);
  timing.loadMs = Date.now() - t;

  progress(`Building network from ${raw.source}…`);
  t = Date.now();
  const g = buildGraph(raw);
  timing.buildMs = Date.now() - t;
  if (g.n < 2 || g.edgeCount < 2) {
    throw new Error("No walkable paths found around that start.");
  }

  progress(`Sampling elevation for ${g.n.toLocaleString()} points…`);
  t = Date.now();
  const dem = await sampleElevations(g, progress);
  timing.demMs = Date.now() - t;
  g.elev = dem.elev;
  g.demMissing = dem.missing;
  computeDelev(g);

  const region = { lat, lon, radius, graph: g, source: raw.source, timing };
  saveRegionToIdb(region).catch(() => { /* storage is optional */ });
  return region;
}

/* ---------- region cache (IndexedDB) ---------- */

const IDB_NAME = "routefinder";
const IDB_VERSION = 1;
const IDB_SCHEMA = 3;
const IDB_MAX_REGIONS = 4;
const IDB_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

let idbPromise = null;

function openIdb() {
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve) => {
    if (typeof indexedDB === "undefined") {
      resolve(null);
      return;
    }
    let req;
    try {
      req = indexedDB.open(IDB_NAME, IDB_VERSION);
    } catch (_) {
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("regions")) {
        db.createObjectStore("regions", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return idbPromise;
}

async function idbGet(store, key) {
  const db = await openIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(store, "readonly").objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

async function idbGetAll(store) {
  const db = await openIdb();
  if (!db) return [];
  return new Promise((resolve) => {
    try {
      const req = db.transaction(store, "readonly").objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    } catch (_) {
      resolve([]);
    }
  });
}

async function idbPut(store, value) {
  const db = await openIdb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch (_) {
      resolve(false);
    }
  });
}

async function idbDelete(store, key) {
  const db = await openIdb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(store, "readwrite");
      tx.objectStore(store).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch (_) {
      resolve();
    }
  });
}

async function loadRegionFromIdb(lat, lon, radius) {
  const metas = await idbGetAll("meta");
  if (!metas.length) return null;
  const now = Date.now();
  let best = null;
  for (const m of metas) {
    if (m.schema !== IDB_SCHEMA || !(now - (m.savedAt || 0) < IDB_MAX_AGE_MS)) continue;
    const d = haversine(m.lat, m.lon, lat, lon);
    if (d + radius <= m.radius * 1.02 + 100) {
      if (!best || d < best.d) best = { meta: m, d };
    }
  }
  if (!best) return null;

  const rec = await idbGet("regions", best.meta.key);
  if (!rec || rec.schema !== IDB_SCHEMA) return null;
  try {
    const g = {
      n: rec.n,
      lat: rec.nodeLat,
      lon: rec.nodeLon,
      elev: rec.elev,
      indptr: rec.indptr,
      to: rec.to,
      length: rec.length,
      stress: rec.stress,
      cost: rec.cost,
      delev: null,
      compSize: rec.compSize,
      edgeCount: rec.edgeCount,
      demMissing: rec.demMissing || 0,
    };
    if (!g.delev) {
      g.delev = new Float64Array(g.to.length);
      computeDelev(g);
    }
    if (!g.stress || !g.cost || g.cost.length !== g.to.length) {
      computeEdgeCost(g);
    }
    return {
      lat: rec.lat0,
      lon: rec.lon0,
      radius: rec.radius,
      graph: g,
      source: `${rec.source || "saved network"} (cached)`,
    };
  } catch (_) {
    return null;
  }
}

async function saveRegionToIdb(region) {
  const g = region.graph;
  const key =
    `${region.lat.toFixed(3)},${region.lon.toFixed(3)},` +
    `${Math.round(region.radius / 250) * 250}`;
  const savedAt = Date.now();
  const rec = {
    key,
    schema: IDB_SCHEMA,
    lat0: region.lat,
    lon0: region.lon,
    radius: region.radius,
    source: region.source,
    savedAt,
    n: g.n,
    nodeLat: g.lat,
    nodeLon: g.lon,
    indptr: g.indptr,
    to: g.to,
    length: g.length,
    stress: g.stress,
    cost: g.cost,
    elev: g.elev,
    compSize: g.compSize,
    edgeCount: g.edgeCount,
    demMissing: g.demMissing || 0,
  };
  const ok = await idbPut("regions", rec);
  if (!ok) return;
  await idbPut("meta", {
    key,
    schema: IDB_SCHEMA,
    lat: region.lat,
    lon: region.lon,
    radius: region.radius,
    savedAt,
  });
  await pruneIdb();
}

async function pruneIdb() {
  const metas = await idbGetAll("meta");
  if (metas.length <= IDB_MAX_REGIONS) return;
  metas.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
  for (const m of metas.slice(IDB_MAX_REGIONS)) {
    await idbDelete("regions", m.key);
    await idbDelete("meta", m.key);
  }
}

async function loadOsm(lat, lon, radius, progress) {
  const box = bboxFor(lat, lon, radius);
  const area = (box.east - box.west) * (box.north - box.south);
  let lastErr = null;

  // The OSM API is fastest for small/rural boxes. It returns all map data and
  // is capped at 50k nodes, so only try it when the box is small enough that
  // success is plausible. Dense-city boxes skip this and go straight to the
  // highway-filtered Overpass query.
  if (area <= 0.01) {
    const url =
      "https://api.openstreetmap.org/api/0.6/map.json?bbox=" +
      `${box.west},${box.south},${box.east},${box.north}`;
    try {
      progress("Trying OpenStreetMap API…");
      const res = await fetchWithTimeout(url, { headers: { Accept: "application/json" } }, 12000);
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(text || `OSM API ${res.status}`);
      }
      const json = await res.json();
      if (json.elements && json.elements.length) {
        return { ...parseElements(json.elements), source: "OpenStreetMap API" };
      }
    } catch (err) {
      lastErr = err;
    }
  }

  const query = overpassQuery(lat, lon, radius);
  try {
    const result = await overpassFallback(overpassEndpoints(lat, lon), query, progress);
    return { ...parseElements(result.elements), source: result.source };
  } catch (err) {
    lastErr = err;
  }

  throw new Error(
    "Couldn't load map data for this area. Check your connection and try again." +
      (lastErr ? ` (${lastErr.message})` : "")
  );
}

// Start the fastest endpoint, then hedge with the next ones if it is slow or
// fails. The first usable response wins and the rest are aborted. This keeps
// the app responsive when a public Overpass instance is overloaded.
async function overpassFallback(endpoints, query, progress) {
  const controllers = [];
  const timers = [];
  let launched = 0;
  let active = 0;
  let settled = false;
  let lastErr = null;

  const cleanup = () => {
    for (const t of timers) clearTimeout(t);
    for (const c of controllers) {
      try { c.abort(); } catch (_) { /* already closed */ }
    }
  };

  return new Promise((resolve, reject) => {
    const failAll = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(lastErr || new Error("No Overpass endpoint returned map data."));
    };

    const launch = () => {
      if (settled) return;
      if (launched >= endpoints.length) {
        if (active === 0) failAll();
        return;
      }
      if (active >= 2) return;

      const endpoint = endpoints[launched++];
      const host = hostOf(endpoint);
      progress(`Loading trails from ${host}…`);
      const ctrl = new AbortController();
      controllers.push(ctrl);
      active++;

      overpassRequest(endpoint, query, 90000, ctrl.signal)
        .then((json) => {
          active--;
          if (settled) return;
          if (!json || !json.elements || !json.elements.length) {
            lastErr = new Error(`${host} returned no map data.`);
            launch();
            return;
          }
          settled = true;
          cleanup();
          resolve({ elements: json.elements, source: host });
        })
        .catch((err) => {
          active--;
          if (settled) return;
          lastErr = err;
          launch();
        });

      // If this attempt is slow, start the next one in the background.
      const hedge = setTimeout(() => {
        if (!settled) launch();
      }, launched === 1 ? 10000 : 14000);
      timers.push(hedge);
    };

    launch();
    const deadline = setTimeout(() => {
      if (!settled) {
        lastErr = lastErr || new Error("Timed out while loading map data.");
        failAll();
      }
    }, 150000);
    timers.push(deadline);
  });
}

function bboxFor(lat, lon, radius) {
  const dLat = radius / 111320;
  const cos = Math.max(0.1, Math.abs(Math.cos((lat * Math.PI) / 180)));
  const dLon = radius / (111320 * cos);
  return {
    west: Math.max(-180, lon - dLon),
    south: Math.max(-90, lat - dLat),
    east: Math.min(180, lon + dLon),
    north: Math.min(90, lat + dLat),
  };
}

function overpassQuery(lat, lon, radius) {
  const highways =
    "footway|path|track|bridleway|cycleway|steps|pedestrian|living_street|" +
    "residential|service|unclassified|tertiary|secondary|primary|trunk|road|corridor|" +
    "tertiary_link|secondary_link|primary_link|trunk_link";
  return (
    `[out:json][timeout:90];` +
    `way(around:${Math.round(radius)},${lat},${lon})["highway"~"^(${highways})$"]` +
    `["service"!~"^(driveway|parking_aisle|drive-through)$"];` +
    `out body;>;out skel qt;`
  );
}

async function overpassRequest(url, query, timeoutMs, signal) {
  const body = new URLSearchParams({ data: query });
  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body,
    },
    timeoutMs,
    signal
  );
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Overpass ${res.status}${res.status === 429 ? " (busy)" : ""}`);
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    const snippet = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 90);
    throw new Error(
      "Overpass returned an unreadable response" + (snippet ? ` (${snippet})` : ".")
    );
  }
}

function parseElements(elements) {
  const nodes = new Map();
  const ways = [];
  for (const e of elements) {
    if (e.type === "node") {
      if (Number.isFinite(e.lat) && Number.isFinite(e.lon)) {
        nodes.set(Number(e.id), [e.lat, e.lon]);
      }
    } else if (e.type === "way") {
      ways.push({
        id: Number(e.id),
        nodes: (e.nodes || []).map(Number),
        tags: e.tags || {},
      });
    }
  }
  return { nodes, ways };
}

async function fetchWithTimeout(url, options, timeoutMs, externalSignal) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const forwardAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener("abort", forwardAbort, { once: true });
  }
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", forwardAbort);
  }
}

function hostOf(url) {
  try { return new URL(url).host; } catch (_) { return "Overpass"; }
}

/* ---------- graph ---------- */

function walkableWay(tags) {
  if (!tags || !WALKABLE.has(tags.highway)) return false;
  if (tags.area === "yes") return false;
  if (tags.foot === "no" || tags.foot === "private") return false;
  if (tags.access === "no" || tags.access === "private") {
    if (tags.foot !== "yes" && tags.wheelchair !== "yes") return false;
  }
  return true;
}

function buildGraph(raw) {
  const used = new Set();
  const goodWays = [];

  for (const way of raw.ways) {
    if (!walkableWay(way.tags)) continue;
    const refs = [];
    for (const id of way.nodes) if (raw.nodes.has(id)) refs.push(id);
    if (refs.length < 2) continue;
    goodWays.push({ refs, stress: SAFETY.classifyWay(way.tags) });
    for (const id of refs) used.add(id);
  }

  if (!used.size) throw new Error("No walkable paths found around that start.");

  const ids = Array.from(used);
  const n = ids.length;
  const index = new Map();
  const lat = new Float64Array(n);
  const lon = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    index.set(id, i);
    const c = raw.nodes.get(id);
    lat[i] = c[0];
    lon[i] = c[1];
  }

  const edgeMap = new Map();
  for (const way of goodWays) {
    const refs = way.refs;
    for (let j = 1; j < refs.length; j++) {
      const ia = index.get(refs[j - 1]);
      const ib = index.get(refs[j]);
      if (ia === ib) continue;
      const a = ia < ib ? ia : ib;
      const b = ia < ib ? ib : ia;
      const key = a * n + b;
      const existing = edgeMap.get(key);
      if (existing) {
        // If two ways share a segment, prefer the safer one.
        if (way.stress < existing.stress) existing.stress = way.stress;
        continue;
      }
      const d = haversine(lat[a], lon[a], lat[b], lon[b]);
      if (d < 0.05) continue;
      edgeMap.set(key, { d, stress: way.stress });
    }
  }

  const m = edgeMap.size;
  const src = new Int32Array(m);
  const dst = new Int32Array(m);
  const len = new Float64Array(m);
  const edgeStress = new Uint8Array(m);
  let k = 0;
  for (const [key, info] of edgeMap) {
    const a = Math.floor(key / n);
    const b = key - a * n;
    src[k] = a;
    dst[k] = b;
    len[k] = info.d;
    edgeStress[k] = info.stress;
    k++;
  }

  const deg = new Int32Array(n);
  for (let i = 0; i < m; i++) {
    deg[src[i]]++;
    deg[dst[i]]++;
  }
  const indptr = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) indptr[i + 1] = indptr[i] + deg[i];

  const to = new Int32Array(m * 2);
  const length = new Float64Array(m * 2);
  const stress = new Uint8Array(m * 2);
  const cost = new Float64Array(m * 2);
  const cursor = indptr.slice(0, n);
  for (let i = 0; i < m; i++) {
    let p = cursor[src[i]]++;
    to[p] = dst[i];
    length[p] = len[i];
    stress[p] = edgeStress[i];
    cost[p] = len[i] * SAFETY.costMultiplier(edgeStress[i]);
    p = cursor[dst[i]]++;
    to[p] = src[i];
    length[p] = len[i];
    stress[p] = edgeStress[i];
    cost[p] = len[i] * SAFETY.costMultiplier(edgeStress[i]);
  }

  const g = {
    n,
    lat,
    lon,
    elev: null,
    indptr,
    to,
    length,
    stress,
    cost,
    delev: new Float64Array(m * 2),
    compSize: componentSizes(n, src, dst),
    edgeCount: m,
    demMissing: 0,
  };
  return g;
}

function componentSizes(n, src, dst) {
  const parent = new Int32Array(n);
  const size = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    parent[i] = i;
    size[i] = 1;
  }
  const find = (x) => {
    let root = x;
    while (parent[root] !== root) root = parent[root];
    while (parent[x] !== root) {
      const next = parent[x];
      parent[x] = root;
      x = next;
    }
    return root;
  };
  for (let i = 0; i < src.length; i++) {
    let a = find(src[i]);
    let b = find(dst[i]);
    if (a === b) continue;
    if (size[a] < size[b]) {
      const t = a; a = b; b = t;
    }
    parent[b] = a;
    size[a] += size[b];
  }
  const counts = new Int32Array(n);
  for (let i = 0; i < n; i++) counts[find(i)]++;
  const comp = new Int32Array(n);
  for (let i = 0; i < n; i++) comp[i] = counts[find(i)];
  return comp;
}

function computeDelev(g) {
  for (let u = 0; u < g.n; u++) {
    const start = g.indptr[u];
    const end = g.indptr[u + 1];
    const eu = g.elev[u];
    for (let p = start; p < end; p++) {
      g.delev[p] = g.elev[g.to[p]] - eu;
    }
  }
}

function computeEdgeCost(g) {
  const m = g.length.length;
  if (!g.stress || g.stress.length !== m) {
    g.stress = new Uint8Array(m).fill(2);
  }
  g.cost = new Float64Array(m);
  for (let p = 0; p < m; p++) {
    g.cost[p] = g.length[p] * SAFETY.costMultiplier(g.stress[p]);
  }
}

function nearestNode(g, lat, lon) {
  const kx = Math.cos((lat * Math.PI) / 180) * 111320;
  const ky = 110540;
  const minComponent = Math.max(50, Math.floor(g.n / 100));
  let best = -1;
  let bestD2 = Infinity;
  let bestGood = -1;
  let bestGoodD2 = Infinity;

  for (let i = 0; i < g.n; i++) {
    const dx = (g.lon[i] - lon) * kx;
    const dy = (g.lat[i] - lat) * ky;
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      best = i;
    }
    if (g.compSize[i] >= minComponent && d2 < bestGoodD2) {
      bestGoodD2 = d2;
      bestGood = i;
    }
  }

  if (bestGood >= 0) return { node: bestGood, snapM: Math.sqrt(bestGoodD2) };
  return { node: best, snapM: Math.sqrt(bestD2) };
}

/* ---------- elevation ---------- */

async function sampleElevations(g, progress) {
  let minLat = 90, maxLat = -90, minLon = 180, maxLon = -180;
  for (let i = 0; i < g.n; i++) {
    if (g.lat[i] < minLat) minLat = g.lat[i];
    if (g.lat[i] > maxLat) maxLat = g.lat[i];
    if (g.lon[i] < minLon) minLon = g.lon[i];
    if (g.lon[i] > maxLon) maxLon = g.lon[i];
  }

  let z = 13;
  while (z > 10 && tileCount(z, minLat, maxLat, minLon, maxLon) > 400) z--;

  const keys = tileKeys(z, minLat, maxLat, minLon, maxLon);
  progress(`Sampling elevation… 0/${keys.length} tiles`);
  await loadTileBatch(z, keys, progress);

  const elev = new Float32Array(g.n);
  const missing = new Uint8Array(g.n);
  let missingCount = 0;
  for (let i = 0; i < g.n; i++) {
    const v = sampleTile(z, g.lon[i], g.lat[i]);
    if (v === null) {
      missing[i] = 1;
      missingCount++;
      elev[i] = NaN;
    } else {
      elev[i] = v;
    }
  }

  // Missing z13 tiles fall back to parent zooms. The terrain is coarser but
  // real, which prevents a failed tile from being treated as sea level and
  // creating 1,000 ft cliffs along its edge.
  for (let fz = z - 1; fz >= 9 && missingCount > 0; fz--) {
    const need = new Map();
    for (let i = 0; i < g.n; i++) {
      if (!missing[i]) continue;
      const key =
        `${Math.floor(tileX(g.lon[i], fz))}/${Math.floor(tileY(g.lat[i], fz))}`;
      need.set(key, true);
    }
    if (!need.size) break;
    const fkeys = [];
    for (const key of need.keys()) {
      const [x, y] = key.split("/").map(Number);
      fkeys.push([x, y]);
    }
    progress(`Filling elevation gaps… (${missingCount.toLocaleString()} points)`);
    await loadTileBatch(fz, fkeys, null);
    let filled = 0;
    for (let i = 0; i < g.n; i++) {
      if (!missing[i]) continue;
      const v = sampleTile(fz, g.lon[i], g.lat[i]);
      if (v !== null) {
        elev[i] = v;
        missing[i] = 0;
        filled++;
      }
    }
    missingCount -= filled;
  }

  const gaps = missingCount;
  if (gaps > 0) progress(`Smoothing ${gaps.toLocaleString()} elevation gaps…`);
  fillAndSmoothElevations(g, elev, missing);
  return { elev, missing: gaps };
}

// Fill any remaining gaps from graph neighbors, then remove isolated DEM
// spikes with a two-ring median filter. 75 m is much larger than normal
// sampling noise but much smaller than the 300 m jumps a missing tile causes.
function fillAndSmoothElevations(g, elev, missing) {
  const n = g.n;
  let knownCount = 0;
  for (let i = 0; i < n; i++) {
    if (missing[i] || !Number.isFinite(elev[i])) {
      missing[i] = 1;
      elev[i] = NaN;
    } else {
      missing[i] = 0;
      knownCount++;
    }
  }

  if (!knownCount) {
    for (let i = 0; i < n; i++) elev[i] = 0;
    return;
  }

  let pending = n - knownCount;
  for (let pass = 0; pass < 16 && pending > 0; pass++) {
    const updates = [];
    for (let u = 0; u < n; u++) {
      if (!missing[u]) continue;
      let sum = 0;
      let count = 0;
      const end = g.indptr[u + 1];
      for (let p = g.indptr[u]; p < end; p++) {
        const v = g.to[p];
        if (!missing[v]) {
          sum += elev[v];
          count++;
        }
      }
      if (count) updates.push(u, sum / count);
    }
    if (!updates.length) break;
    for (let i = 0; i < updates.length; i += 2) {
      const u = updates[i];
      elev[u] = updates[i + 1];
      missing[u] = 0;
    }
    pending -= updates.length / 2;
  }

  if (pending > 0) {
    const vals = [];
    for (let i = 0; i < n; i++) if (!missing[i]) vals.push(elev[i]);
    vals.sort((a, b) => a - b);
    const med = vals.length ? vals[vals.length >> 1] : 0;
    for (let i = 0; i < n; i++) {
      if (missing[i]) {
        elev[i] = med;
        missing[i] = 0;
      }
    }
  }

  const OUTLIER_M = 75;
  for (let pass = 0; pass < 2; pass++) {
    const src = elev.slice();
    for (let u = 0; u < n; u++) {
      const vals = [src[u]];
      const ring1 = [];
      const end = g.indptr[u + 1];
      for (let p = g.indptr[u]; p < end; p++) {
        const v = g.to[p];
        ring1.push(v);
        vals.push(src[v]);
      }
      if (vals.length < 3) continue;
      for (let r = 0; r < ring1.length; r++) {
        const v = ring1[r];
        const end2 = g.indptr[v + 1];
        for (let p = g.indptr[v]; p < end2; p++) {
          const w = g.to[p];
          if (w !== u) vals.push(src[w]);
        }
      }
      vals.sort((a, b) => a - b);
      const med = vals[vals.length >> 1];
      if (Math.abs(src[u] - med) > OUTLIER_M) elev[u] = med;
    }
  }
}

function tileKeys(z, minLat, maxLat, minLon, maxLon) {
  const x0 = Math.floor(tileX(minLon, z));
  const x1 = Math.floor(tileX(maxLon, z));
  const y0 = Math.floor(tileY(maxLat, z));
  const y1 = Math.floor(tileY(minLat, z));
  const keys = [];
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) keys.push([x, y]);
  }
  return keys;
}

async function loadTileBatch(z, keys, progress) {
  let done = 0;
  await mapLimit(keys, 8, async ([x, y]) => {
    await loadTile(z, x, y);
    done++;
    if (progress && (done === keys.length || done % 10 === 0)) {
      progress(`Sampling elevation… ${done}/${keys.length} tiles`);
    }
  });
}

function tileCount(z, minLat, maxLat, minLon, maxLon) {
  const x0 = Math.floor(tileX(minLon, z));
  const x1 = Math.floor(tileX(maxLon, z));
  const y0 = Math.floor(tileY(maxLat, z));
  const y1 = Math.floor(tileY(minLat, z));
  return (x1 - x0 + 1) * (y1 - y0 + 1);
}

function tileX(lon, z) {
  return ((lon + 180) / 360) * 2 ** z;
}

function tileY(lat, z) {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z;
}

async function loadTile(z, x, y) {
  const key = `${z}/${x}/${y}`;
  if (tileCache.has(key)) return tileCache.get(key);
  if (tilePromises.has(key)) return tilePromises.get(key);

  const promise = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const url = TILE_URL.replace("{z}", z).replace("{x}", x).replace("{y}", y);
        const res = await fetchWithTimeout(url, {}, 30000);
        if (!res.ok) {
          const err = new Error(`DEM ${res.status}`);
          err.noRetry = res.status === 404 || res.status === 403;
          throw err;
        }
        const blob = await res.blob();
        const bitmap = await createImageBitmap(blob);
        const canvas = new OffscreenCanvas(TILE_SIZE, TILE_SIZE);
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0);
        if (bitmap.close) bitmap.close();
        const pixels = ctx.getImageData(0, 0, TILE_SIZE, TILE_SIZE).data;
        const elev = new Float32Array(TILE_SIZE * TILE_SIZE);
        for (let i = 0, p = 0; i < elev.length; i++, p += 4) {
          elev[i] = pixels[p] * 256 + pixels[p + 1] + pixels[p + 2] / 256 - 32768;
        }
        tileCache.set(key, elev);
        return elev;
      } catch (err) {
        if (attempt === 0 && !err.noRetry) await new Promise((r) => setTimeout(r, 250));
      }
    }
    tileCache.set(key, null);
    return null;
  })();

  tilePromises.set(key, promise);
  promise.then(() => {
    tilePromises.delete(key);
    if (tileCache.size > 256) {
      const oldest = tileCache.keys().next().value;
      tileCache.delete(oldest);
    }
  });
  return promise;
}

function sampleTile(z, lon, lat) {
  const n = 2 ** z;
  const xt = ((lon + 180) / 360) * n;
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  const yt = ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * n;
  const x = Math.floor(xt);
  const y = Math.floor(yt);
  const tile = tileCache.get(`${z}/${x}/${y}`);
  if (!tile) return null;

  const px = Math.max(0, Math.min(TILE_SIZE - 1, (xt - x) * TILE_SIZE));
  const py = Math.max(0, Math.min(TILE_SIZE - 1, (yt - y) * TILE_SIZE));
  const ix = Math.floor(px);
  const iy = Math.floor(py);
  const tx = px - ix;
  const ty = py - iy;
  const x1 = Math.min(TILE_SIZE - 1, ix + 1);
  const y1 = Math.min(TILE_SIZE - 1, iy + 1);
  const a = tile[iy * TILE_SIZE + ix];
  const b = tile[iy * TILE_SIZE + x1];
  const c = tile[y1 * TILE_SIZE + ix];
  const d = tile[y1 * TILE_SIZE + x1];
  return (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
}

/* Elevation range for the terrain tint. The UI asks for the min/max of what
 * is currently on screen so a tint tuned to one region does not clip a
 * mountain range viewed from somewhere else. Percentiles trim stray DEM
 * spikes, and the tile budget keeps a continental view cheap. */
const RANGE_TILE_BUDGET = 36;
const RANGE_STRIDE = 2;
const RANGE_MIN_SPAN_M = 25;

async function handleElevRange(req) {
  const [w, s, e, n] = req.bounds || [];
  if (![w, s, e, n].every(Number.isFinite) || e <= w || n <= s) return null;

  let z = Math.max(2, Math.min(12, Math.round(Number(req.zoom) || 8)));
  while (z > 2 && tileCount(z, s, n, w, e) > RANGE_TILE_BUDGET) z -= 1;
  const keys = tileKeys(z, s, n, w, e);
  if (!keys.length) return null;

  await loadTileBatch(z, keys);

  const vals = [];
  for (const [x, y] of keys) {
    const tile = tileCache.get(`${z}/${x}/${y}`);
    if (!tile) continue;
    const [c0, c1] = pixelCols(z, x, w, e);
    const [r0, r1] = pixelRows(z, y, s, n);
    for (let r = r0; r <= r1; r += RANGE_STRIDE) {
      const row = r * TILE_SIZE;
      for (let c = c0; c <= c1; c += RANGE_STRIDE) {
        const v = tile[row + c];
        if (Number.isFinite(v) && v > -600) vals.push(v);
      }
    }
  }
  if (vals.length < 8) return null;

  vals.sort((a, b) => a - b);
  const q = (f) => vals[Math.min(vals.length - 1, Math.max(0, Math.round((vals.length - 1) * f)))];
  let minM = q(0.02);
  let maxM = q(0.98);
  if (maxM - minM < RANGE_MIN_SPAN_M) {
    const mid = (minM + maxM) / 2;
    minM = mid - RANGE_MIN_SPAN_M / 2;
    maxM = mid + RANGE_MIN_SPAN_M / 2;
  }
  return { minM, maxM, zoom: z, samples: vals.length };
}

function pixelCols(z, x, w, e) {
  const scale = TILE_SIZE * 2 ** z;
  const c0 = Math.ceil(((w + 180) / 360) * scale - x * TILE_SIZE);
  const c1 = Math.floor(((e + 180) / 360) * scale - x * TILE_SIZE);
  return [Math.max(0, c0), Math.min(TILE_SIZE - 1, c1)];
}

function pixelRows(z, y, s, n) {
  const scale = TILE_SIZE * 2 ** z;
  const r0 = Math.ceil(mercatorY(n) * scale - y * TILE_SIZE);
  const r1 = Math.floor(mercatorY(s) * scale - y * TILE_SIZE);
  return [Math.max(0, r0), Math.min(TILE_SIZE - 1, r1)];
}

function mercatorY(lat) {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  return (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2;
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  const count = Math.min(limit, items.length);
  const workers = [];
  for (let w = 0; w < count; w++) {
    workers.push((async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    })());
  }
  await Promise.all(workers);
}

/* ---------- search ---------- */

class LabelStore {
  constructor(cap = 4096) {
    this.cap = cap;
    this.size = 0;
    this.node = new Int32Array(cap);
    this.dist = new Float64Array(cap);
    this.gain = new Float32Array(cap);
    this.cost = new Float64Array(cap);
    this.parent = new Int32Array(cap);
    this.alive = new Uint8Array(cap);
  }

  add(node, dist, gain, parent, cost) {
    if (this.size === this.cap) this.grow();
    const i = this.size++;
    this.node[i] = node;
    this.dist[i] = dist;
    this.gain[i] = gain;
    this.cost[i] = cost;
    this.parent[i] = parent;
    this.alive[i] = 1;
    return i;
  }

  grow() {
    const cap = this.cap * 2;
    const node = new Int32Array(cap); node.set(this.node); this.node = node;
    const dist = new Float64Array(cap); dist.set(this.dist); this.dist = dist;
    const gain = new Float32Array(cap); gain.set(this.gain); this.gain = gain;
    const cost = new Float64Array(cap); cost.set(this.cost); this.cost = cost;
    const parent = new Int32Array(cap); parent.set(this.parent); this.parent = parent;
    const alive = new Uint8Array(cap); alive.set(this.alive); this.alive = alive;
    this.cap = cap;
  }

  pathNodes(id) {
    const out = [];
    while (id !== -1) {
      out.push(this.node[id]);
      id = this.parent[id];
    }
    out.reverse();
    return out;
  }
}

class MinHeap {
  constructor() {
    this.d = [];
    this.v = [];
  }

  get size() { return this.d.length; }

  push(dist, id) {
    const d = this.d;
    const v = this.v;
    let i = d.length;
    d.push(dist);
    v.push(id);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (d[parent] <= dist) break;
      d[i] = d[parent];
      v[i] = v[parent];
      i = parent;
    }
    d[i] = dist;
    v[i] = id;
  }

  pop() {
    const d = this.d;
    const v = this.v;
    const topD = d[0];
    const topV = v[0];
    const lastD = d.pop();
    const lastV = v.pop();
    if (d.length) {
      let i = 0;
      const n = d.length;
      while (true) {
        const left = 2 * i + 1;
        if (left >= n) break;
        const right = left + 1;
        const child = right < n && d[right] < d[left] ? right : left;
        if (d[child] >= lastD) break;
        d[i] = d[child];
        v[i] = v[child];
        i = child;
      }
      d[i] = lastD;
      v[i] = lastV;
    }
    return [topD, topV];
  }
}

function boundedSearch(g, origin, targetOut, opts) {
  const lo = targetOut * (1 - opts.tol);
  const hi = targetOut * (1 + opts.tol);
  const avoid = !!opts.avoidBusy;
  const dedupCost = avoid ? (opts.dedupCost || 15) : 0;
  const L = new LabelStore();
  const perNode = new Array(g.n).fill(null);
  const heap = new MinHeap();
  let candidates = [];

  const originId = L.add(origin, 0, 0, -1, 0);
  perNode[origin] = [originId];
  heap.push(0, originId);

  let expansions = 0;
  let hitCap = false;

  while (heap.size) {
    const [key, lid] = heap.pop();
    if (!L.alive[lid]) continue;

    const d = L.dist[lid];
    if (d >= lo) candidates.push(lid);

    expansions++;
    if (expansions > opts.maxExpansions) {
      hitCap = true;
      break;
    }

    const u = L.node[lid];
    const baseGain = L.gain[lid];
    const baseCost = L.cost[lid];
    const start = g.indptr[u];
    const end = g.indptr[u + 1];

    for (let p = start; p < end; p++) {
      const v = g.to[p];
      const nd = d + g.length[p];
      if (nd > hi) continue;
      const ng = baseGain + Math.abs(g.delev[p]);
      const nc = baseCost + (avoid ? g.cost[p] : g.length[p]);

      const ids = perNode[v];
      let dup = false;
      if (ids) {
        for (let j = 0; j < ids.length; j++) {
          const oid = ids[j];
          if (Math.abs(L.dist[oid] - nd) <= opts.dedupD &&
              Math.abs(L.gain[oid] - ng) <= opts.dedupG &&
              (!avoid || L.cost[oid] <= nc + dedupCost)) {
            dup = true;
            break;
          }
        }
      }
      if (dup) continue;

      const nid = L.add(v, nd, ng, lid, nc);
      if (perNode[v]) perNode[v].push(nid);
      else perNode[v] = [nid];
      if (perNode[v].length > opts.maxLabelsPerNode) {
        perNode[v] = capLabels(perNode[v], L, opts.maxLabelsPerNode, avoid);
      }
      heap.push(nc, nid);
    }
  }

  // A label is a valid turnaround as soon as it is inside the band, even if
  // the expansion budget ran out before the heap popped it. Merge any of those
  // that are still alive so a capped search doesn't falsely report "no route".
  let maxAliveDist = 0;
  const seen = new Uint8Array(L.size);
  for (let i = 0; i < candidates.length; i++) seen[candidates[i]] = 1;
  for (let i = 0; i < L.size; i++) {
    if (!L.alive[i]) continue;
    const d = L.dist[i];
    if (d > maxAliveDist) maxAliveDist = d;
    if (d >= lo && d <= hi && !seen[i]) {
      seen[i] = 1;
      candidates.push(i);
    }
  }

  return {
    labels: L,
    candidates,
    perNode,
    expansions,
    hitCap,
    labelCount: L.size,
    maxAliveDist,
  };
}

function capLabels(ids, L, maxN, avoid) {
  if (ids.length <= maxN) return ids;
  const order = ids.slice().sort((a, b) => L.gain[a] - L.gain[b]);
  const keep = new Set();
  if (avoid) {
    // Keep gain diversity, but pick the cheapest (quietest) label in each bin
    // so busy-road alternatives don't crowd out safe ones.
    for (let j = 0; j < maxN; j++) {
      const start = Math.floor((j * order.length) / maxN);
      const end = Math.min(order.length, Math.max(start + 1, Math.floor(((j + 1) * order.length) / maxN)));
      let best = -1;
      for (let i = start; i < end; i++) {
        const id = order[i];
        if (best < 0 ||
            L.cost[id] < L.cost[best] - 1e-6 ||
            (Math.abs(L.cost[id] - L.cost[best]) <= 1e-6 && L.dist[id] < L.dist[best])) {
          best = id;
        }
      }
      if (best >= 0) keep.add(best);
    }
  } else {
    const step = order.length / maxN;
    for (let j = 0; j < maxN; j++) {
      keep.add(order[Math.min(Math.floor(j * step), order.length - 1)]);
    }
  }
  const kept = [];
  for (const id of ids) {
    if (keep.has(id)) kept.push(id);
    else L.alive[id] = 0;
  }
  return kept;
}

/* ---------- route profiling ---------- */

// A closed route starts and ends at the origin. Pairing two distinct paths to
// the same node yields a loop or lollipop; pairing a path with itself is the
// classic out-and-back. Fundamental cycles from a shortest-path tree add loops
// that the multi-label search may prune. This is what lets the app return any
// closed topology that hits the distance/gain criteria.
function closedRouteNodes(L, i, j) {
  const nodes = L.pathNodes(i);
  const back = L.pathNodes(j);
  for (let k = back.length - 2; k >= 0; k--) nodes.push(back[k]);
  return nodes;
}

function treePath(parent, node) {
  const out = [];
  let x = node;
  while (x !== -1) {
    out.push(x);
    x = parent[x];
  }
  out.reverse();
  return out;
}

function treeCycleNodes(parent, u, v) {
  const nodes = treePath(parent, u);
  const back = treePath(parent, v);
  nodes.push(v);
  for (let k = back.length - 2; k >= 0; k--) nodes.push(back[k]);
  return nodes;
}

function buildRouteRecords(g, search, origin, opts) {
  const pairRoutes = buildPairRouteRecords(g, search.labels, search.perNode, opts, 1500);
  const loopRoutes = buildFundamentalLoopRecords(g, origin, opts, 1500);
  return sampleByGainDistance(pairRoutes.concat(loopRoutes), 3000);
}

// Full ordered distance/elevation series for a closed route. The profile
// matcher needs the actual sequence, not just aggregate gain.
function routeSeries(g, nodes) {
  const m = nodes.length;
  const dist = new Float64Array(m);
  const elev = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    elev[i] = g.elev[nodes[i]];
    if (i > 0) {
      dist[i] = dist[i - 1] + haversine(
        g.lat[nodes[i - 1]], g.lon[nodes[i - 1]],
        g.lat[nodes[i]], g.lon[nodes[i]]
      );
    }
  }
  return { dist, elev };
}

function edgeInfo(g, u, v) {
  const start = g.indptr[u];
  const end = g.indptr[u + 1];
  for (let p = start; p < end; p++) {
    if (g.to[p] === v) {
      return { length: g.length[p], stress: g.stress ? g.stress[p] : 2 };
    }
  }
  return { length: 0, stress: 2 };
}

// Aggregate traffic exposure along the ordered route nodes. Uses true segment
// lengths so the longest continuous busy stretch is meaningful.
function routeStressMetrics(g, nodes) {
  let totalM = 0;
  let stressM = 0;
  let busyM = 0;
  let veryBusyM = 0;
  let maxBusyRunM = 0;
  let runM = 0;
  for (let i = 1; i < nodes.length; i++) {
    const info = edgeInfo(g, nodes[i - 1], nodes[i]);
    const len = info.length;
    totalM += len;
    stressM += len * info.stress;
    if (info.stress >= SAFETY.BUSY_STRESS) {
      busyM += len;
      runM += len;
      if (runM > maxBusyRunM) maxBusyRunM = runM;
    } else {
      runM = 0;
    }
    if (info.stress >= SAFETY.VERY_BUSY_STRESS) veryBusyM += len;
  }
  return {
    totalM,
    stressM,
    busyM,
    veryBusyM,
    maxBusyRunM,
    busyShare: totalM > 0 ? busyM / totalM : 0,
    veryBusyShare: totalM > 0 ? veryBusyM / totalM : 0,
    stressPerM: totalM > 0 ? stressM / totalM : 0,
  };
}

function buildPairRouteRecords(g, L, perNode, opts, maxN) {
  const target = opts.targetDistanceM;
  const tol = opts.tol;
  const lo = target * (1 - tol);
  const hi = target * (1 + tol);
  const halfHi = (target / 2) * (1 + tol);
  const minHalf = Math.max(0, lo - halfHi);

  // Pass 1: count the pairs that land in the distance band.
  let total = 0;
  for (let v = 0; v < perNode.length; v++) {
    const ids = perNode[v];
    if (!ids || !ids.length) continue;
    for (let a = 0; a < ids.length; a++) {
      const da = L.dist[ids[a]];
      if (da < minHalf || da > halfHi) continue;
      for (let b = a; b < ids.length; b++) {
        const db = L.dist[ids[b]];
        const sum = b === a ? 2 * da : da + db;
        if (sum >= lo && sum <= hi) total++;
      }
    }
  }
  if (!total) return [];

  // Pass 2: collect a bounded, evenly spaced sample so a dense city can't blow
  // up memory with millions of pairs.
  const MAX_COLLECT = 200000;
  const stride = Math.max(1, Math.floor(total / MAX_COLLECT));
  const pairs = [];
  let seen = 0;
  for (let v = 0; v < perNode.length; v++) {
    const ids = perNode[v];
    if (!ids || !ids.length) continue;
    for (let a = 0; a < ids.length; a++) {
      const da = L.dist[ids[a]];
      if (da < minHalf || da > halfHi) continue;
      for (let b = a; b < ids.length; b++) {
        const db = L.dist[ids[b]];
        const sum = b === a ? 2 * da : da + db;
        if (sum < lo || sum > hi) continue;
        if (seen++ % stride !== 0) continue;
        pairs.push({
          i: ids[a],
          j: ids[b],
          distanceM: sum,
          estimateM: L.gain[ids[a]] + L.gain[ids[b]],
        });
      }
    }
  }

  const picked = sampleByGainDistance(pairs, maxN);
  for (const p of picked) {
    p.key = `p:${p.i}:${p.j}`;
    p.nodes = closedRouteNodes(L, p.i, p.j);
  }
  return profileCandidates(g, picked, opts);
}

// One plain Dijkstra to the target distance, then every non-tree edge closes a
// loop (tree path to u, the edge, tree path back from v). This finds rings and
// lollipops even when two branches have nearly identical distance and gain and
// would otherwise be deduplicated by the multi-label search.
function buildFundamentalLoopRecords(g, origin, opts, maxN) {
  const target = opts.targetDistanceM;
  const tol = opts.tol;
  const lo = target * (1 - tol);
  const hi = target * (1 + tol);
  const reach = hi + 50;

  const dist = new Float64Array(g.n).fill(Infinity);
  const parent = new Int32Array(g.n).fill(-1);
  const treeGain = new Float32Array(g.n);
  const heap = new MinHeap();
  dist[origin] = 0;
  heap.push(0, origin);
  while (heap.size) {
    const [d, u] = heap.pop();
    if (d > dist[u] + 1e-6) continue;
    if (d > reach) break;
    const end = g.indptr[u + 1];
    for (let p = g.indptr[u]; p < end; p++) {
      const v = g.to[p];
      const nd = d + g.length[p];
      if (nd > reach) continue;
      if (nd < dist[v] - 1e-6) {
        dist[v] = nd;
        parent[v] = u;
        treeGain[v] = treeGain[u] + Math.abs(g.delev[p]);
        heap.push(nd, v);
      }
    }
  }

  const cand = [];
  for (let u = 0; u < g.n; u++) {
    if (!Number.isFinite(dist[u])) continue;
    const end = g.indptr[u + 1];
    for (let p = g.indptr[u]; p < end; p++) {
      const v = g.to[p];
      if (v <= u) continue;
      if (!Number.isFinite(dist[v])) continue;
      if (parent[v] === u || parent[u] === v) continue;
      const cycleLen = dist[u] + g.length[p] + dist[v];
      if (cycleLen < lo || cycleLen > hi) continue;
      cand.push({
        u,
        v,
        distanceM: cycleLen,
        estimateM: treeGain[u] + treeGain[v] + Math.abs(g.delev[p]),
      });
    }
  }
  if (!cand.length) return [];

  const picked = sampleByGainDistance(cand, maxN);
  for (const c of picked) {
    c.key = `l:${c.u}:${c.v}`;
    c.nodes = treeCycleNodes(parent, c.u, c.v);
  }
  return profileCandidates(g, picked, opts);
}

function profileCandidates(g, candidates, opts) {
  const routes = [];
  const courseTemplate = opts && opts.courseTemplate;
  for (const c of candidates) {
    if (!c.nodes || c.nodes.length < 3) continue;
    const metrics = profileMetrics(g, c.nodes, c.distanceM, false);
    if (!metrics) continue;
    const traffic = routeStressMetrics(g, c.nodes);

    let shapeErr;
    let match;
    if (courseTemplate) {
      const series = routeSeries(g, c.nodes);
      const spanM = series.dist[series.dist.length - 1] || c.distanceM;
      // Normalise by the gain the course section *would* have at this route's
      // distance, not by the route's own gain.  Comparing each profile against
      // its own gain made a 2,700 ft climb look identical to a 140 ft bump;
      // this keeps the comparison in real elevation terms, so overshooting the
      // section's climb lowers the match instead of being normalised away.
      const refGainM = courseTemplate.sectionGainM *
        (spanM / Math.max(1, courseTemplate.sectionDistanceM));
      const shape = RouteCourse.shapeFromSeries(
        series.dist,
        series.elev,
        refGainM,
        RouteCourse.SHAPE_SAMPLES
      );
      const cmp = RouteCourse.compareShape(shape, courseTemplate.shape);
      shapeErr = cmp.error;
      match = RouteCourse.matchPercent(cmp.error);
    }

    routes.push({
      key: c.key,
      nodes: c.nodes,
      distanceM: c.distanceM,
      estimateM: metrics.gainM,
      gainM: metrics.gainM,
      gainPerM: metrics.gainM / Math.max(1, metrics.distanceM),
      nEff: metrics.nEff,
      largestShare: metrics.largestShare,
      shapeErr,
      match,
      stressM: traffic.stressM,
      busyM: traffic.busyM,
      veryBusyM: traffic.veryBusyM,
      busyShare: traffic.busyShare,
      veryBusyShare: traffic.veryBusyShare,
      maxBusyRunM: traffic.maxBusyRunM,
      stressPerM: traffic.stressPerM,
    });
  }
  return routes;
}

function sampleByGainDistance(items, maxN) {
  const n = items.length;
  if (n <= maxN) return items;

  const order = Array.from({ length: n }, (_, i) => i);
  order.sort((a, b) => items[a].estimateM - items[b].estimateM);

  const bins = 20;
  const perBin = Math.max(1, Math.floor(maxN / bins));
  const out = [];

  for (let b = 0; b < bins; b++) {
    const start = Math.floor((b * n) / bins);
    const end = Math.floor(((b + 1) * n) / bins);
    const idx = order.slice(start, end);
    if (!idx.length) continue;
    idx.sort((a, b) => items[a].distanceM - items[b].distanceM);
    const take = Math.min(perBin, idx.length);
    for (let j = 0; j < take; j++) {
      const pos = take === 1 ? 0 : Math.round((j * (idx.length - 1)) / (take - 1));
      out.push(items[idx[pos]]);
    }
  }
  return out;
}

function profileMetrics(g, nodes, distanceM, mirror = true) {
  const m = nodes.length;
  const series = new Float64Array(mirror ? 2 * m - 1 : m);
  for (let i = 0; i < m; i++) series[i] = g.elev[nodes[i]];
  if (mirror) {
    for (let i = m - 2, j = m; i >= 0; i--, j++) series[j] = g.elev[nodes[i]];
  }

  let gain = 0;
  for (let i = 1; i < series.length; i++) {
    const d = series[i] - series[i - 1];
    if (d > 0) gain += d;
  }

  const climbs = segmentClimbs(series, MIN_CLIMB_M, MIN_DESCENT_M);
  const maxClimb = climbs.length ? Math.max(...climbs) : 0;
  const major = maxClimb > 0
    ? climbs.filter((v) => v >= maxClimb * MIN_MAJOR_CLIMB_SHARE)
    : [];
  let nEff = 0;
  let largestShare = 0;
  if (major.length) {
    let sum = 0;
    let sumSq = 0;
    let max = 0;
    for (const v of major) {
      sum += v;
      sumSq += v * v;
      if (v > max) max = v;
    }
    if (sum > 0) {
      nEff = (sum * sum) / sumSq;
      largestShare = max / sum;
    }
  }

  return {
    distanceM,
    gainM: gain,
    nEff,
    largestShare,
    nClimbs: climbs.length,
    nClimbsMajor: major.length,
  };
}

function segmentClimbs(elev, minGain, minDescent) {
  const climbs = [];
  let start = -1;
  let peakVal = 0;
  for (let i = 1; i < elev.length; i++) {
    const v = elev[i];
    if (start < 0) {
      if (v > elev[i - 1]) {
        start = i - 1;
        peakVal = v;
      }
    } else if (v > peakVal) {
      peakVal = v;
    } else if (peakVal - v >= minDescent) {
      if (peakVal - elev[start] >= minGain) climbs.push(peakVal - elev[start]);
      start = -1;
    }
  }
  if (start >= 0 && peakVal - elev[start] >= minGain) {
    climbs.push(peakVal - elev[start]);
  }
  return climbs;
}

function routeShape(g, nodes, gainM, mirror = true) {
  const m = nodes.length;
  const outElev = new Float64Array(m);
  const outDist = new Float64Array(m);
  for (let i = 0; i < m; i++) outElev[i] = g.elev[nodes[i]];
  for (let i = 1; i < m; i++) {
    outDist[i] = outDist[i - 1] + haversine(
      g.lat[nodes[i - 1]], g.lon[nodes[i - 1]],
      g.lat[nodes[i]], g.lon[nodes[i]]
    );
  }
  const total = outDist[m - 1];

  const len = mirror ? 2 * m - 1 : m;
  const d = new Float64Array(len);
  const e = new Float64Array(len);
  for (let i = 0; i < m; i++) {
    d[i] = outDist[i];
    e[i] = outElev[i];
  }
  if (mirror) {
    for (let i = m - 2, j = m; i >= 0; i--, j++) {
      d[j] = total + (total - outDist[i]);
      e[j] = outElev[i];
    }
  }

  const profIdx = sampleIndices(d.length, 140);
  const profile = {
    dist_mi: profIdx.map((i) => Math.round((d[i] / MI_TO_M) * 1000) / 1000),
    elev_ft: profIdx.map((i) => Math.round(e[i] * FT_PER_M * 10) / 10),
  };

  const coords = [];
  for (let i = 0; i < m; i++) coords.push([g.lon[nodes[i]], g.lat[nodes[i]]]);
  if (mirror) {
    for (let i = m - 2; i >= 0; i--) coords.push([g.lon[nodes[i]], g.lat[nodes[i]]]);
  }
  const geomIdx = sampleIndices(coords.length, 700);
  const geometry = geomIdx.map((i) => [
    Math.round(coords[i][0] * 1e6) / 1e6,
    Math.round(coords[i][1] * 1e6) / 1e6,
  ]);

  return { profile, geometry, distanceM: mirror ? 2 * total : total, gainM };
}

function sampleIndices(n, max) {
  if (n <= max) {
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = i;
    return out;
  }
  const out = new Array(max);
  for (let i = 0; i < max; i++) out[i] = Math.round((i * (n - 1)) / (max - 1));
  return out;
}

/* ---------- ranking ---------- */

function isQuietRoute(r, maxShare, maxRunM) {
  return (r.busyShare || 0) <= maxShare && (r.maxBusyRunM || 0) <= maxRunM;
}

function safetyError(r) {
  const busy = Number.isFinite(r.busyShare) ? r.busyShare : 0;
  const very = Number.isFinite(r.veryBusyShare) ? r.veryBusyShare : 0;
  const run = Number.isFinite(r.maxBusyRunM) ? r.maxBusyRunM : 0;
  return busy + 0.6 * very + Math.min(0.4, run / 500) * 0.15;
}

function rankRoutes(routes, L, opts) {
  const course = opts.courseTemplate;
  const avoid = !!opts.avoidBusy;
  const gains = routes.map((r) => r.gainM);
  const maxGain = Math.max(...gains);
  const minGain = Math.min(...gains);
  const requested = course
    ? Math.max(opts.targetGainTotalM, 1)
    : opts.targetGainTotalM;
  const flatCourse = !!course && opts.targetGainTotalM < 2;
  const capped = !flatCourse && requested > maxGain * 1.02;
  let effective = capped ? maxGain : requested;
  if (effective <= 0) effective = maxGain || 1;

  const under = opts.gainTolerance + (capped ? 0.12 : 0);
  const lo = flatCourse ? 0 : effective * (1 - under);
  const hi = flatCourse ? Infinity : effective * (1 + opts.overGainTolerance);
  // The target is below every distance-valid route: the local terrain simply
  // cannot produce a route this flat. There is no point ranking by shape
  // match, because a huge climb can mimic the course's silhouette.
  const belowFloor = !flatCourse && !capped && hi < minGain;

  const courseW = opts.courseWeights || [0.45, 0.22, 0.33];
  // Composite fit: distance, gain (overshoot is penalised but undershoot is
  // not hidden), and profile shape. Filling a sparse band and ordering the
  // fallback this way stops a 20x-target climb from outranking the smallest
  // real climb just because its silhouette matches.
  const courseScore = (r) => {
    const dErr = Math.abs(r.distanceM - opts.targetDistanceM) / opts.targetDistanceM;
    const gErr = flatCourse
      ? r.gainM / Math.max(1, maxGain)
      : r.gainM >= effective
        ? (r.gainM / effective - 1) * opts.overGainPenalty
        : (effective - r.gainM) / effective;
    const sErr = Number.isFinite(r.shapeErr) ? r.shapeErr : 1;
    const roadErr = avoid ? safetyError(r) : 0;
    return courseW[0] * dErr + courseW[1] * gErr + courseW[2] * sErr + SAFETY_WEIGHT * roadErr;
  };

  let feasible = routes.filter((r) => r.gainM >= lo && r.gainM <= hi);
  let relaxed = false;
  if (feasible.length < opts.minFeasible) {
    // Too few routes sit in the target gain band. Fill by overall fit rather
    // than raw shape or raw gain: raw shape surfaces huge climbs whose profile
    // happens to look right, raw gain surfaces flat routes that ignore the
    // course. The composite keeps the closest distance, gain, and shape.
    const inBand = new Set(feasible);
    const gainErr = (r) => Math.abs(r.gainM - effective);
    const cmp = course
      ? (a, b) => courseScore(a) - courseScore(b)
      : (a, b) => gainErr(a) - gainErr(b);
    const fill = routes.filter((r) => !inBand.has(r)).sort(cmp);
    feasible = feasible.slice().sort(cmp).concat(fill).slice(0, opts.minFeasible);
    relaxed = true;
  }

  let safetyRelaxed = false;
  let safetyGainRelaxed = false;
  if (avoid) {
    // Prefer genuinely quiet routes. If the gain band has no quiet options
    // (for example, a flat race-course target on a rolling local network),
    // look across every distance-valid candidate before falling back to busy
    // roads. That keeps safe backroads with a looser gain match from being
    // replaced by a highway route that merely happens to fit the band.
    const strict = feasible.filter((r) => isQuietRoute(r, MAX_BUSY_SHARE, MAX_BUSY_RUN_M));
    if (strict.length >= MIN_QUIET_ROUTES) {
      feasible = strict;
    } else {
      const byGain = (a, b) =>
        Math.abs(a.gainM - effective) - Math.abs(b.gainM - effective);
      const quietAll = routes
        .filter((r) => isQuietRoute(r, MAX_BUSY_SHARE, MAX_BUSY_RUN_M))
        .sort(byGain);
      if (quietAll.length >= MIN_QUIET_ROUTES) {
        feasible = quietAll;
        safetyGainRelaxed = true;
      } else {
        const widened = routes
          .filter((r) => isQuietRoute(r, RELAXED_BUSY_SHARE, RELAXED_BUSY_RUN_M))
          .sort(byGain);
        if (widened.length >= MIN_QUIET_ROUTES) {
          feasible = widened;
        }
        safetyRelaxed = true;
      }
    }
  }

  let bestMatch = null;
  let bestShapeErr = null;

  if (course) {
    // Composite fit of distance, gain, and elevation profile, with the profile
    // compared in real elevation terms (see courseScore).
    for (const r of feasible) {
      r.score = courseScore(r);
      const sErr = Number.isFinite(r.shapeErr) ? r.shapeErr : 1;
      if (bestShapeErr === null || sErr < bestShapeErr) {
        bestShapeErr = sErr;
        bestMatch = r.match;
      }
    }
  } else {
    const nEffPos = normalize(feasible.map((r) => r.nEff));
    const sharePos = normalize(feasible.map((r) => r.largestShare));
    const targetTerrain = opts.terrain === "climb" ? 0 : opts.terrain === "rolling" ? 1 : 0.5;
    const [w1, w2, w3] = opts.weights;
    for (let i = 0; i < feasible.length; i++) {
      const r = feasible[i];
      r.terrainPos = 0.5 * nEffPos[i] + 0.5 * (1 - sharePos[i]);
      const dErr = Math.abs(r.distanceM - opts.targetDistanceM) / opts.targetDistanceM;
      const gErr = r.gainM >= effective
        ? (r.gainM / effective - 1) * opts.overGainPenalty
        : (effective - r.gainM) / effective;
      const tErr = Math.abs(r.terrainPos - targetTerrain);
      const roadErr = avoid ? safetyError(r) : 0;
      r.score = w1 * dErr + w2 * gErr + w3 * tErr + SAFETY_WEIGHT * roadErr;
    }
  }

  // Order course results by what actually fits. When the whole area is hillier
  // than the target, lead with the smallest climb: it is the least overkill
  // option, and shape match alone would put a 20x-target climb on top. A
  // genuinely in-band set still lists the best shape match first.
  const orderCourse = (list) => {
    if (belowFloor) {
      list.sort((a, b) =>
        a.gainM - b.gainM ||
        (Number.isFinite(b.match) ? b.match : -1) - (Number.isFinite(a.match) ? a.match : -1) ||
        a.score - b.score);
    } else if (relaxed) {
      list.sort((a, b) => a.score - b.score);
    } else {
      list.sort((a, b) => {
        const am = Number.isFinite(a.match) ? a.match : -1;
        const bm = Number.isFinite(b.match) ? b.match : -1;
        return bm - am || a.score - b.score;
      });
    }
    return list;
  };

  if (course) {
    orderCourse(feasible);
  } else {
    feasible.sort((a, b) => a.score - b.score);
  }

  const selected = [];
  const cores = [];
  const picked = new Set();
  let truncated = false;

  // Keep every route that survives overlap pruning. The staged thresholds add
  // more distinct options first, then still-different routes that share a
  // corridor. Anything overlapping an already-selected route by more than 88%
  // is considered a duplicate and pruned.
  const thresholds = [0.55, 0.72, 0.88];
  const maxRoutes = Math.max(1, opts.maxRoutes || 200);
  outer:
  for (const threshold of thresholds) {
    for (const r of feasible) {
      if (picked.has(r.key)) continue;
      const nodes = r.nodes;
      if (!nodes || nodes.length < 2) continue;
      const core = new Set(nodes.slice(Math.floor(nodes.length / 4)));
      if (!core.size) continue;
      let dup = false;
      for (const prev of cores) {
        let inter = 0;
        for (const x of core) if (prev.has(x)) inter++;
        if (inter / core.size > threshold) {
          dup = true;
          break;
        }
      }
      if (dup) continue;
      if (selected.length >= maxRoutes) {
        truncated = true;
        break outer;
      }
      picked.add(r.key);
      cores.push(core);
      selected.push(r);
    }
  }

  // Overlap pruning runs in threshold passes, so restore the intended display
  // order after it.
  if (course) {
    orderCourse(selected);
    // The header advertises the top row's match, so keep them in sync even
    // when the fallback leads with the smallest climb instead of the best
    // silhouette.
    if (selected.length && Number.isFinite(selected[0].match)) {
      bestMatch = selected[0].match;
    }
  }

  return {
    routes: selected,
    capped,
    relaxed,
    belowFloor,
    minGainM: minGain,
    safetyRelaxed,
    safetyGainRelaxed,
    effectiveGainM: effective,
    maxGainM: maxGain,
    nFeasible: feasible.length,
    truncated,
    bestMatch,
    bestShapeErr,
  };
}

function normalize(values) {
  const n = values.length;
  if (!n) return [];
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (hi - lo < 1e-9) return new Array(n).fill(0.5);
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = (values[i] - lo) / (hi - lo);
  return out;
}

/* ---------- misc ---------- */

function haversine(lat1, lon1, lat2, lon2) {
  const r1 = (lat1 * Math.PI) / 180;
  const r2 = (lat2 * Math.PI) / 180;
  const dLat = r2 - r1;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(r1) * Math.cos(r2) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, a))));
}

function round(v, digits) {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
