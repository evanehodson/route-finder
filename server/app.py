"""FastAPI web app for terrain-shaped route finding."""

from __future__ import annotations

import os
import threading
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from routefinder.api import find_routes, get_graph, region_bounds
from routefinder.dem import TerrariumDEM
from routefinder.graph import download_bbbike

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
WEB = ROOT / "web"


def _load_dotenv(path: Path) -> None:
    """Minimal .env loader so local settings need no extra dependency."""
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key, value = key.strip(), value.strip().strip('"').strip("'")
        os.environ.setdefault(key, value)


_load_dotenv(ROOT / ".env")


def _resolve(path_value: str | Path) -> Path:
    p = Path(path_value)
    return p if p.is_absolute() else (ROOT / p)


PBF = _resolve(os.environ.get("ROUTE_PBF", DATA / "pbf" / "Boulder.osm.pbf"))

_BBOX_ENV = os.environ.get("ROUTE_BBOX", "").strip()
BBOX: tuple[float, float, float, float] | None = None
if _BBOX_ENV:
    try:
        w, s, e, n = (float(v) for v in _BBOX_ENV.split(","))
        BBOX = (w, s, e, n)
    except Exception:  # noqa: BLE001 - a bad bbox should not crash startup
        BBOX = None

SEARCH_LOCK = threading.Lock()
CACHE: dict[tuple, dict] = {}
CACHE_MAX = 64

STATE: dict = {"bounds": None, "error": None}

_DEFAULT_ORIGIN_ENV = os.environ.get("ROUTE_ORIGIN", "").strip()


def _default_origin(bounds: dict) -> list[float]:
    """Prefer a configured downtown start; fall back to the graph centre."""
    try:
        lat_s, lon_s = _DEFAULT_ORIGIN_ENV.split(",")
        lat, lon = float(lat_s), float(lon_s)
        if bounds["south"] <= lat <= bounds["north"] and bounds["west"] <= lon <= bounds["east"]:
            return [round(lon, 6), round(lat, 6)]
    except Exception:  # noqa: BLE001 - bad env var should not break startup
        pass
    return [round(bounds["center"][0], 6), round(bounds["center"][1], 6)]


class RouteRequest(BaseModel):
    lat: float = Field(..., ge=-90, le=90)
    lon: float = Field(..., ge=-180, le=180)
    distance_mi: float = Field(..., gt=0.5, le=60)
    gain: float = Field(..., ge=0, le=20000)
    gain_mode: str = Field("per_mile", pattern="^(per_mile|total)$")
    terrain: str = Field("mixed", pattern="^(rolling|mixed|climb)$")
    top_k: int = Field(5, ge=1, le=10)


_DEM: TerrariumDEM | None = None
PLACE = os.environ.get("ROUTE_PLACE", "").strip()


def _graph():
    g = get_graph(PBF, _dem(), surface_mode="mixed", cache_dir=DATA / "graphs", bbox=BBOX)
    if PLACE:
        g.place = PLACE
    return g


def _dem() -> TerrariumDEM:
    global _DEM
    if _DEM is None:
        _DEM = TerrariumDEM(DATA / "cache" / "dem", zoom=13)
    return _DEM


def _ensure_pbf() -> None:
    if PBF.exists() and PBF.stat().st_size > 0:
        return
    if PBF.name.startswith("Boulder"):
        download_bbbike("Boulder", PBF.parent)
        return
    raise RuntimeError(
        f"No OSM extract at {PBF}. Set ROUTE_PBF to a local .osm.pbf file."
    )


def _preload() -> None:
    try:
        _ensure_pbf()
        print(f"[region] {PBF.name} bbox={BBOX or 'full'} place={PLACE or PBF.stem}", flush=True)
        g = _graph()
        STATE["bounds"] = region_bounds(g)
    except Exception as exc:  # noqa: BLE001 - surfaced through /api/meta
        STATE["error"] = str(exc)


@asynccontextmanager
async def lifespan(app: FastAPI):
    threading.Thread(target=_preload, daemon=True).start()
    yield


app = FastAPI(title="Route Finder", version="0.1.0", lifespan=lifespan)


@app.exception_handler(RuntimeError)
async def runtime_error_handler(_request, exc: RuntimeError):
    return JSONResponse(status_code=503, content={"detail": str(exc)})


@app.get("/")
def index():
    return FileResponse(WEB / "index.html")


@app.get("/api/meta")
def meta():
    if STATE["error"]:
        raise HTTPException(status_code=503, detail=STATE["error"])
    bounds = STATE["bounds"]
    if bounds is None:
        return JSONResponse({"ready": False})
    return {
        "ready": True,
        "region": bounds,
        "default_origin": _default_origin(bounds),
    }


@app.get("/health")
def health():
    return {"ok": True, "ready": STATE["bounds"] is not None, "error": STATE["error"]}


@app.post("/api/routes")
def routes(req: RouteRequest):
    key = (
        round(req.lat, 4),
        round(req.lon, 4),
        round(req.distance_mi, 2),
        round(req.gain, 1),
        req.gain_mode,
        req.terrain,
        req.top_k,
    )
    cached = CACHE.get(key)
    if cached is not None:
        return cached

    if STATE["error"]:
        raise HTTPException(status_code=503, detail=STATE["error"])

    try:
        g = _graph()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=503, detail=f"Graph unavailable: {exc}") from exc

    with SEARCH_LOCK:
        try:
            result = find_routes(
                g,
                lat=req.lat,
                lon=req.lon,
                distance_mi=req.distance_mi,
                gain=req.gain,
                gain_mode=req.gain_mode,
                terrain=req.terrain,
                top_k=req.top_k,
            )
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=f"Search failed: {exc}") from exc

    if result.get("no_network"):
        raise HTTPException(status_code=400, detail=result["message"])

    if len(CACHE) >= CACHE_MAX:
        CACHE.pop(next(iter(CACHE)))
    CACHE[key] = result
    return result
