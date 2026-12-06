# Route Finder

Find **closed running routes** shaped to what you actually want:

- a **distance** (round trip, miles)
- a **vertical gain** (per mile or total)
- a **terrain character**: rolling / in-between / big climb

Routes are ranked in the same order as the filters: **distance first, then
vertical gain, then terrain**. The network is always mixed-surface.

There are two ways to run it:

1. **Static GitHub Pages app** — no server. The browser loads the walkable
   network around your start on demand, samples public elevation tiles, and runs
   the routing search in a Web Worker. Works anywhere in the world.
2. **Local Python server** — faster for a known region because it uses a local
   `.osm.pbf` extract and prebuilt graph cache. Useful for development.

Both use the same custom bounded multi-label Dijkstra. No GraphHopper, Valhalla,
or other routing engine is rented.

## Static app (GitHub Pages)

The deployable site lives in [`docs/`](docs/):

- `docs/index.html` — map + single-panel UI
- `docs/app.js` — map, sliders, results, GPX
- `docs/worker.js` — OSM graph build, elevation sampling, search, ranking

### How it works without a server

1. **Network** — the worker asks the OpenStreetMap API for a small/rural area
   around the start, then loads a highway-filtered Overpass query for anything
   denser. Requests go to the fastest free mirror first (`ovp.dresel.systems`
   continent endpoints, then VK Maps) with staggered hedging and automatic
   fallback, so a slow or overloaded server is abandoned instead of hanging.
   Driveways, parking aisles, and drive-throughs are filtered out. Only
   walkable ways are kept.
2. **Elevation** — public Mapzen/Terrarium PNG tiles are decoded in the worker
   and bilinearly sampled at each graph node. Missing tiles fall back to parent
   zooms, then to neighboring graph nodes; a two-ring median filter removes
   isolated DEM spikes. Tiles are cached in memory.
3. **Region cache** — the built graph (nodes, edges, elevation) is stored in
   IndexedDB (up to 4 regions, 30 days), so repeat searches and reloads skip
   both the Overpass download and the elevation sampling.
4. **Search** — a bounded multi-label Dijkstra explores the walkable network.
   Labels carry `(distance, gain)`, where gain is `Σ|Δelev|`. Closed routes are
   built two ways: pairing two distinct labels that reach the same node (a loop
   or lollipop) or a label with itself (a classic out-and-back), plus fundamental
   cycles from a shortest-path tree so genuine loops are found even when two
   branches look nearly identical. Any closed topology that hits the distance
   and gain band is fair game.
5. **Ranking** — distance, then asymmetric gain error, then terrain position.
   Unreachable gain is capped to the closest achievable and reported in the UI.
6. **Results** — distance + gain in the selected unit, elevation profile, map
   line, and GPX download. Every route starts and ends at the same point.

### Deploy to GitHub Pages

1. Push this repository to GitHub.
2. Open **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to **GitHub Actions**.
4. Push to `main` or `master` (or run the **Deploy static site** workflow
   manually). The workflow in `.github/workflows/pages.yml` uploads only the
   `docs/` folder as the site artifact.
5. The site is published at `https://<user>.github.io/<repo>/`.

Geo-location requires HTTPS, which GitHub Pages provides. If location permission
is denied, tap the map to set a start instead. You can also deep-link a start:

```
https://<user>.github.io/<repo>/?lat=45.0556&lon=-85.5890
```

### Static-app notes

- **Dense cities load the graph once.** The OSM API rejects dense boxes for
  exceeding its node limit, so the worker uses a highway-filtered Overpass
  query against the fastest available mirror. A dense-city first search usually
  takes ~10–20 seconds; repeat searches reuse the IndexedDB region and only pay
  the search time (~few seconds).
- **No API keys.** The app uses public OSM and Terrarium endpoints. Heavy or
  automated use should point at your own Overpass instance or use the Python
  engine with a local extract.
- **Search radius is capped at ~22 km.** Distances up to ~27 mi are fully
  supported; longer requests still run but may come up short in very winding
  networks. The UI says so when the cap applies.
- **Terrain is relative to the local network**, so "rolling" means "rolliest
  available here", not an absolute climb count.

## Local Python engine

The Python path is the original implementation and is still useful when you want
the fastest repeated searches for one region.

### How it works

1. **Region** — load a local `.osm.pbf` extract with `pyrosm`
   (`get_network(network_type="walking", nodes=True)`).
2. **Elevation** — sample Mapzen/Terrarium PNG tiles, cached on disk.
3. **Graph** — make the walking network bidirectional, attach elevation deltas,
   compact everything into CSR arrays (`CompactGraph`).
4. **Search** — bounded **multi-label Dijkstra** outward from the origin. Each
   label carries `(distance, gain)` where `gain = Σ|Δelev|` on the outbound leg.
   For an out-and-back the return climbs exactly what the outbound descended, so
   total route gain is that same `Σ|Δelev|` — additive and prunable.
   The search traverses the whole turnaround band (target ± tolerance) rather
   than stopping at its near edge. (The Python engine is still out-and-back only;
   the static worker adds loops and lollipops.)
5. **Profile** — mirror the outbound nodes into a full out-and-back elevation
   series, segment climbs with a prominence rule (30 ft climb / 20 ft descent),
   and compute `N_eff` and `largest_share`.
6. **Terrain calibration** — options are **relative to the local distribution**.
   Shape position blends normalized `N_eff` with normalized `largest_share`.
7. **Ranking** — weighted score prioritizing distance error, then asymmetric gain
   error (overshoot is cheaper than shortfall), then terrain-position error, with
   overlapping routes removed. If the requested gain is unreachable, the closest
   achievable is used and the shortfall is reported.

### Setup

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

Get a region extract. A BBBike city extract is small; a Geofabrik extract can be
clipped to a bounding box at graph-build time:

```powershell
# Option A: BBBike city (e.g. Boulder, 14 MB)
New-Item -ItemType Directory -Force data\pbf | Out-Null
curl.exe -o data\pbf\Boulder.osm.pbf https://download.bbbike.org/osm/bbbike/Boulder/Boulder.osm.pbf

# Option B: larger extract, clipped at graph-build time (e.g. Michigan -> Omena)
curl.exe -L -o data\pbf\michigan-latest.osm.pbf https://download.geofabrik.de/north-america/us/michigan-latest.osm.pbf
```

Create a `.env` in the project root to point at your extract and clip it:

```ini
ROUTE_PBF=data/pbf/michigan-latest.osm.pbf
ROUTE_BBOX=-86.10,44.75,-85.30,45.20   # west,south,east,north (lon/lat)
ROUTE_ORIGIN=45.0556,-85.5890          # default start, lat,lon
ROUTE_PLACE=Omena, MI                  # name shown in the UI
```

`ROUTE_BBOX` is optional; leave it unset to use the whole extract. Paths are
resolved relative to the project root. The graph cache key includes the bbox, so
different clips don't collide. See `.env.example` for a starter file.

### Web app

```powershell
.\.venv\Scripts\python.exe -m uvicorn server.app:app --host 127.0.0.1 --port 8010
```

Open <http://127.0.0.1:8010>. Press **Use my location** (or tap the map) to set a
start, pick distance / gain / terrain, and press **Find routes**. Each result has
a **GPX** button.

`POST /api/routes`:

```json
{
  "lat": 45.0556, "lon": -85.5890,
  "distance_mi": 8, "gain": 400, "gain_mode": "per_mile",
  "terrain": "mixed", "top_k": 5
}
```

`GET /api/meta` returns the region bounds and default origin; `GET /health`
reports readiness.

### CLI

```powershell
.\.venv\Scripts\python.exe -m routefinder.cli `
  --pbf data\pbf\Boulder.osm.pbf `
  --lat 40.0150 --lon -105.2705 `
  --distance 8 --gain 400 --gain-mode per_mile --terrain rolling `
  --html data\out\rolling.html
```

Useful flags: `--bbox`, `--tol` (distance tolerance), `--max-labels` (per-node
label diversity), `--max-expansions`.

### Tests

```powershell
.\.venv\Scripts\python.exe -m pytest tests -q
```

Synthetic-graph unit tests for the search band, climb segmentation, out-and-back
gain identity, normalization, and ranking behavior. They need no OSM data.

## Status / limits

- **Static app supports any closed topology** — loops, lollipops, and
  out-and-backs. The Python engine is still out-and-back only.
- **Python server: one region per process.** Switch by editing `.env` (or
  `ROUTE_PBF` / `ROUTE_BBOX` / `ROUTE_ORIGIN`) and restarting.
- **Static app: one network fetch per area.** The worker caches the last graph;
  moving far enough to need a larger area triggers a new fetch.
- **Starts only snap so far.** If the nearest usable network is more than 3 km
  away, the app returns a clear error instead of moving the run across the
  county.
- Elevation comes from a 30 m-scale DEM, so gain is close but not identical to a
  GPS watch.
