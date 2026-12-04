"""Shared route-finding API used by both the CLI and the web server.

Keeps all numpy/dataclass plumbing in one place and returns plain JSON-safe
dicts so the HTTP layer stays thin.
"""

from __future__ import annotations

import math
import threading
from pathlib import Path

import numpy as np

from .dem import TerrariumDEM
from .graph import build_or_load, nearest_node
from .profile import FT_PER_M, MI_PER_M
from .scoring import build_routes, rank
from .search import bounded_search

MI_TO_M = 1609.344
FT_TO_M = 0.3048

PALETTE = ["#e63946", "#1d3557", "#2a9d8f", "#f4a261", "#8338ec", "#06d6a0", "#ef476f"]

_GRAPH_CACHE: dict[tuple, object] = {}
_GRAPH_LOCK = threading.Lock()


def get_graph(
    pbf_path: str | Path,
    dem: TerrariumDEM,
    surface_mode: str = "mixed",
    network_type: str = "walking",
    cache_dir: str | Path = "data/graphs",
    bbox: tuple[float, float, float, float] | None = None,
):
    """Load a compact graph once per (extract, bbox, surface, network) combination."""
    key = (str(Path(pbf_path).resolve()), bbox, surface_mode, network_type)
    g = _GRAPH_CACHE.get(key)
    if g is None:
        with _GRAPH_LOCK:
            g = _GRAPH_CACHE.get(key)
            if g is None:
                g = build_or_load(
                    pbf_path,
                    dem,
                    surface_mode=surface_mode,
                    network_type=network_type,
                    cache_dir=cache_dir,
                    bbox=bbox,
                )
                _GRAPH_CACHE[key] = g
    return g


def _haversine_cum(lon: np.ndarray, lat: np.ndarray) -> np.ndarray:
    """Cumulative distance in meters along a lon/lat polyline."""
    if len(lon) < 2:
        return np.zeros(len(lon), dtype=np.float64)
    rlat = np.radians(lat)
    dlat = np.diff(rlat)
    dlon = np.diff(np.radians(lon))
    a = np.sin(dlat / 2.0) ** 2 + np.cos(rlat[:-1]) * np.cos(rlat[1:]) * np.sin(dlon / 2.0) ** 2
    seg = 2.0 * 6_371_000.0 * np.arcsin(np.sqrt(np.clip(a, 0.0, 1.0)))
    return np.concatenate([[0.0], np.cumsum(seg)])


def _downsample(coords: list[list[float]], max_points: int = 700) -> list[list[float]]:
    """Distance-based decimation that keeps the polyline shape."""
    if len(coords) <= max_points:
        return coords
    step = len(coords) / max_points
    keep = [coords[int(i * step)] for i in range(max_points)]
    keep[-1] = coords[-1]
    return keep


def _profile(lon: np.ndarray, lat: np.ndarray, elev: np.ndarray, max_points: int = 140):
    """Full out-and-back elevation profile as (distance_miles, elevation_ft)."""
    cum = _haversine_cum(lon, lat)
    total = float(cum[-1])
    out_d = cum
    out_e = elev
    back_d = total + (total - cum[-2::-1])
    back_e = elev[-2::-1]
    d = np.concatenate([out_d, back_d])
    e = np.concatenate([out_e, back_e])
    if len(d) > max_points:
        idx = np.linspace(0, len(d) - 1, max_points).astype(int)
        d, e = d[idx], e[idx]
    return {
        "dist_mi": [round(float(v) / MI_TO_M, 3) for v in d],
        "elev_ft": [round(float(v) * FT_PER_M, 1) for v in e],
    }


def find_routes(
    g,
    *,
    lat: float,
    lon: float,
    distance_mi: float,
    gain: float,
    gain_mode: str = "per_mile",
    terrain: str = "mixed",
    top_k: int = 5,
    tol: float = 0.08,
    max_labels: int = 5,
    max_expansions: int | None = None,
    gain_tolerance: float = 0.18,
    max_snap_m: float = 3000.0,
) -> dict:
    origin = nearest_node(g, lat, lon)
    snap_m = math.hypot(
        (float(g.lon[origin]) - lon) * math.cos(math.radians(lat)) * 111_320.0,
        (float(g.lat[origin]) - lat) * 110_540.0,
    )

    # Snapping exists to reach the nearest usable fragment, not to teleport the
    # run somewhere else. A 30 km jump is a missing network, not a match.
    if snap_m > max_snap_m:
        return {
            "no_network": True,
            "origin_snap_m": round(snap_m, 1),
            "message": (
                f"No connected network within {max_snap_m / 1000:.0f} km "
                f"of that start. Tap closer to a road or trail."
            ),
        }

    target_distance_m = distance_mi * MI_TO_M
    target_out = target_distance_m / 2.0

    if gain_mode == "per_mile":
        target_gain_total_ft = gain * distance_mi
    else:
        target_gain_total_ft = gain
    target_gain_total_m = target_gain_total_ft * FT_TO_M

    if max_expansions is None:
        max_expansions = int(min(20_000_000, max(2_000_000, distance_mi * 900_000)))

    labels, candidates, stats = bounded_search(
        g,
        origin,
        target_out,
        tol=tol,
        max_labels_per_node=max_labels,
        max_expansions=max_expansions,
    )
    routes = build_routes(g, labels, candidates)
    ranked, info = rank(
        routes,
        target_distance_m=target_distance_m,
        target_gain_total_m=target_gain_total_m,
        terrain=terrain,
        gain_tolerance=gain_tolerance,
        top_k=top_k,
    )

    out_routes = []
    for i, r in enumerate(ranked):
        m = r.metrics
        dist_mi = m.distance_m * MI_PER_M
        gain_ft = m.gain_m * FT_PER_M
        turn = r.out_nodes[-1]
        coords = [[float(g.lon[n]), float(g.lat[n])] for n in r.out_nodes]
        coords = coords + coords[-2::-1]

        out_nodes = r.out_nodes
        o_lon = g.lon[np.asarray(out_nodes)]
        o_lat = g.lat[np.asarray(out_nodes)]
        o_elev = g.elev[np.asarray(out_nodes)]

        out_routes.append(
            {
                "rank": i + 1,
                "color": PALETTE[i % len(PALETTE)],
                "distance_mi": round(dist_mi, 2),
                "gain_ft": round(gain_ft),
                "gain_per_mi": round(gain_ft / dist_mi) if dist_mi else 0,
                "climbs": m.n_climbs,
                "n_eff": round(m.n_eff, 2),
                "largest_share": round(m.largest_share, 3),
                "terrain_pos": round(r.terrain_pos, 3),
                "score": round(r.score, 4),
                "turnaround": [round(float(g.lon[turn]), 6), round(float(g.lat[turn]), 6)],
                "geometry": _downsample(coords),
                "profile": _profile(o_lon, o_lat, o_elev),
            }
        )

    return {
        "origin": [round(float(g.lon[origin]), 6), round(float(g.lat[origin]), 6)],
        "origin_snap_m": round(snap_m, 1),
        "region": g.place,
        "requested": {
            "distance_mi": distance_mi,
            "gain": gain,
            "gain_mode": gain_mode,
            "terrain": terrain,
        },
        "capped": bool(info["capped"]),
        "relaxed": bool(info.get("relaxed", False)),
        "effective_gain_ft": round(info["effective_gain_m"] * FT_PER_M),
        "requested_gain_ft": round(info["requested_gain_m"] * FT_PER_M),
        "max_gain_ft": round(info["max_gain_m"] * FT_PER_M),
        "n_candidates": info["n_total"],
        "n_feasible": info["n_feasible"],
        "gain_per_mi_range": [
            round(info["gain_per_m_range"][0] * FT_PER_M / MI_PER_M),
            round(info["gain_per_m_range"][1] * FT_PER_M / MI_PER_M),
        ],
        "n_eff_range": [round(v, 2) for v in info["n_eff_range"]],
        "search": stats,
        "routes": out_routes,
    }


def region_bounds(g) -> dict:
    return {
        "west": float(g.lon.min()),
        "east": float(g.lon.max()),
        "south": float(g.lat.min()),
        "north": float(g.lat.max()),
        "center": [float(np.median(g.lon)), float(np.median(g.lat))],
        "place": g.place,
        "n_nodes": int(g.n_nodes),
        "n_edges": int(g.n_edges),
    }
