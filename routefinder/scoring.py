"""Terrain calibration and route ranking.

The terrain options are *relative*: we compute N_eff for the gain-feasible
candidates found in this area at this distance, then map
    big climb  -> lowest tertile (most concentrated)
    in-between -> middle
    rolling    -> highest tertile
so the slider means the same thing in Kansas and in Vermont.

Gain is absolute, but if the requested gain exceeds what the area can produce,
we rank against the closest achievable gain and flag the shortfall instead of
silently returning something wrong.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from .profile import ProfileMetrics, compute_metrics


@dataclass
class Route:
    label_id: int
    out_nodes: list[int]
    metrics: ProfileMetrics
    terrain_pos: float = 0.5        # 0 = most concentrated, 1 = rolliest
    score: float = 0.0


def terrain_target(terrain: str) -> float:
    if terrain == "climb":
        return 0.0
    if terrain == "rolling":
        return 1.0
    return 0.5


def _sample_candidates(candidates: list[int], labels, max_n: int) -> list[int]:
    """Stratify by gain, then by distance inside each gain band.

    Gain stratifies the expensive tail (the big-climb routes live at the high
    end), while the distance sweep inside each band keeps short and long
    turnarounds in the sample instead of letting one crowd out the other.
    """
    n = len(candidates)
    if n <= max_n:
        return candidates

    gains = np.fromiter((labels.gain[c] for c in candidates), dtype=np.float64, count=n)
    order = np.argsort(gains)

    bins = 20
    per_bin = max(1, max_n // bins)
    picked: list[int] = []
    for b in range(bins):
        start = b * n // bins
        end = (b + 1) * n // bins
        idx = order[start:end]
        if idx.size == 0:
            continue
        dists = np.fromiter((labels.dist[candidates[i]] for i in idx), dtype=np.float64, count=idx.size)
        idx = idx[np.argsort(dists)]
        take = min(per_bin, idx.size)
        sel = idx[np.linspace(0, idx.size - 1, take).astype(int)]
        picked.extend(candidates[i] for i in sel)
    return picked


def build_routes(g, labels, candidates: list[int], max_candidates: int = 6000) -> list[Route]:
    candidates = _sample_candidates(candidates, labels, max_candidates)

    routes: list[Route] = []
    for lid in candidates:
        nodes = labels.path_nodes(lid)
        dist_m = 2.0 * labels.dist[lid]
        metrics = compute_metrics(nodes, g, dist_m)
        routes.append(Route(label_id=lid, out_nodes=nodes, metrics=metrics))
    return routes


def _normalize(values: np.ndarray) -> np.ndarray:
    """Map N_eff onto [0, 1] across the feasible local range."""
    if values.size == 0:
        return values
    lo = float(values.min())
    hi = float(values.max())
    if hi - lo < 1e-9:
        return np.full(values.shape, 0.5)
    return (values - lo) / (hi - lo)


def rank(
    routes: list[Route],
    *,
    target_distance_m: float,
    target_gain_total_m: float,
    terrain: str,
    gain_tolerance: float = 0.18,
    over_gain_tolerance: float = 0.35,
    # Priority follows the filters: distance first, then gain, then terrain.
    weights: tuple[float, float, float] = (0.55, 0.30, 0.15),
    top_k: int = 5,
    min_feasible: int = 25,
    over_gain_penalty: float = 0.3,
) -> tuple[list[Route], dict]:
    if not routes:
        return [], {
            "capped": False,
            "requested_gain_m": target_gain_total_m,
            "effective_gain_m": target_gain_total_m,
            "max_gain_m": 0.0,
            "n_total": 0,
            "n_feasible": 0,
            "gain_per_m_range": [0.0, 0.0],
            "n_eff_range": [0.0, 0.0],
        }

    gains = np.array([r.metrics.gain_m for r in routes], dtype=np.float64)
    max_gain = float(gains.max())
    requested = target_gain_total_m

    capped = requested > max_gain * 1.02
    effective = min(requested, max_gain) if capped else requested
    if effective <= 0:
        effective = max_gain or 1.0

    # Shortfalls hurt more than overshoots: a 3,000 ft target can reasonably
    # accept a 3,900 ft route, but a 2,100 ft route is a different run.
    under = gain_tolerance if not capped else max(gain_tolerance, 0.30)
    lo = effective * (1.0 - under)
    hi = effective * (1.0 + over_gain_tolerance)
    feasible = [r for r in routes if lo <= r.metrics.gain_m <= hi]

    relaxed = False
    if len(feasible) < min_feasible:
        feasible = sorted(routes, key=lambda r: abs(r.metrics.gain_m - effective))[:min_feasible]
        relaxed = True

    # Terrain shape, 0 = one dominant climb, 1 = many even climbs.
    #
    # N_eff alone is fooled by micro-climbs: a clean mountain ascent with a few
    # 20 ft dips can look like "6 climbs, biggest 40%" and normalize as
    # mid-terrain. Blending in the dominant-climb share keeps a real big climb
    # scored as a big climb.
    neff_pos = _normalize(np.array([r.metrics.n_eff for r in feasible], dtype=np.float64))
    share_pos = _normalize(np.array([r.metrics.largest_share for r in feasible], dtype=np.float64))
    positions = 0.5 * neff_pos + 0.5 * (1.0 - share_pos)
    for r, p in zip(feasible, positions):
        r.terrain_pos = float(p)

    target_pct = terrain_target(terrain)
    w1, w2, w3 = weights
    for r in feasible:
        d_err = abs(r.metrics.distance_m - target_distance_m) / target_distance_m
        if r.metrics.gain_m >= effective:
            g_err = (r.metrics.gain_m / effective - 1.0) * over_gain_penalty
        else:
            g_err = (effective - r.metrics.gain_m) / effective
        t_err = abs(r.terrain_pos - target_pct)
        r.score = w1 * d_err + w2 * g_err + w3 * t_err

    feasible.sort(key=lambda r: r.score)

    out: list[Route] = []
    selected: list[set[int]] = []
    for r in feasible:
        # Routes all leave through the same few downtown blocks. Compare only
        # the part past the shared start corridor, or every pair looks like a
        # near-duplicate and we return a single result.
        nodes = r.out_nodes
        core = set(nodes[len(nodes) // 4:])
        if not core:
            continue
        if any(len(core & prev) / len(core) > 0.55 for prev in selected):
            continue
        selected.append(core)
        out.append(r)
        if len(out) >= top_k:
            break

    gains_per_m = [r.metrics.gain_per_m for r in routes]
    n_effs = [r.metrics.n_eff for r in routes]
    info = {
        "capped": capped,
        "relaxed": relaxed,
        "requested_gain_m": requested,
        "effective_gain_m": effective,
        "max_gain_m": max_gain,
        "n_total": len(routes),
        "n_feasible": len(feasible),
        "gain_per_m_range": [float(min(gains_per_m)), float(max(gains_per_m))],
        "n_eff_range": [float(min(n_effs)), float(max(n_effs))],
    }
    return out, info
