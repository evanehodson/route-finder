"""Elevation profiling: climb segmentation, effective climb count, sparklines."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

FT_PER_M = 3.280839895
MI_PER_M = 1.0 / 1609.344
MIN_CLIMB_FT = 30.0
MIN_DESCENT_FT = 20.0


@dataclass
class Climb:
    start: int
    end: int
    gain_m: float


@dataclass
class ProfileMetrics:
    distance_m: float
    gain_m: float
    gain_per_m: float
    n_eff: float
    largest_share: float
    n_climbs: int


def out_and_back_series(out_nodes: list[int], g) -> np.ndarray:
    e = np.array([g.elev[n] for n in out_nodes], dtype=np.float64)
    if len(e) <= 1:
        return e
    return np.concatenate([e, e[-2::-1]])


def segment_climbs(elev_m: np.ndarray, min_gain_m: float, min_descent_m: float) -> list[Climb]:
    """Prominence-style segmentation: a climb ends once we drop ``min_descent_m``
    below its running peak. Shallow undulations stay inside one climb."""
    climbs: list[Climb] = []
    n = len(elev_m)
    if n < 2:
        return climbs

    start: int | None = None
    peak_val: float | None = None
    peak_idx: int | None = None

    for i in range(1, n):
        v = elev_m[i]
        if start is None:
            if v > elev_m[i - 1]:
                start = i - 1
                peak_val = v
                peak_idx = i
        else:
            if v > peak_val:
                peak_val = v
                peak_idx = i
            elif peak_val - v >= min_descent_m:
                if peak_val - elev_m[start] >= min_gain_m:
                    climbs.append(Climb(start, peak_idx, peak_val - elev_m[start]))
                start = None
                peak_val = None
                peak_idx = None

    if start is not None and peak_val is not None:
        if peak_val - elev_m[start] >= min_gain_m:
            climbs.append(Climb(start, peak_idx, peak_val - elev_m[start]))

    return climbs


def compute_metrics(out_nodes: list[int], g, distance_m: float) -> ProfileMetrics:
    series = out_and_back_series(out_nodes, g)
    if len(series) < 2:
        return ProfileMetrics(distance_m, 0.0, 0.0, 0.0, 0.0, 0)

    deltas = np.diff(series)
    total_gain = float(np.sum(np.clip(deltas, 0.0, None)))
    climbs = segment_climbs(series, MIN_CLIMB_FT / FT_PER_M, MIN_DESCENT_FT / FT_PER_M)
    gains = np.array([c.gain_m for c in climbs], dtype=np.float64)

    if gains.size and gains.sum() > 0:
        n_eff = float(gains.sum() ** 2 / np.sum(gains ** 2))
        largest_share = float(gains.max() / gains.sum())
    else:
        n_eff = 0.0
        largest_share = 0.0

    return ProfileMetrics(
        distance_m=distance_m,
        gain_m=total_gain,
        gain_per_m=total_gain / distance_m if distance_m else 0.0,
        n_eff=n_eff,
        largest_share=largest_share,
        n_climbs=len(climbs),
    )


def sparkline(elev_m: np.ndarray, width: int = 64) -> str:
    if len(elev_m) < 2:
        return ""
    idx = np.linspace(0, len(elev_m) - 1, width).astype(int)
    y = elev_m[idx]
    lo, hi = float(np.min(y)), float(np.max(y))
    blocks = "▁▂▃▄▅▆▇█"
    if hi - lo < 1e-9:
        return blocks[0] * width
    scaled = (y - lo) / (hi - lo) * (len(blocks) - 1)
    return "".join(blocks[int(round(v))] for v in scaled)
