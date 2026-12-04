"""Fast unit tests for the search / scoring math.

These use tiny synthetic graphs, so they run in well under a second and don't
need OSM data or the DEM.
"""

from __future__ import annotations

import numpy as np
import pytest

from routefinder.graph import CompactGraph
from routefinder.profile import Climb, ProfileMetrics, compute_metrics, segment_climbs
from routefinder.scoring import Route, _normalize, rank
from routefinder.search import bounded_search

FT_PER_M = 3.280839895


def line_graph(n: int = 40, step: float = 10.0, slope: float = 0.0) -> CompactGraph:
    """A one-dimensional chain of nodes, bidirectional, 10 m per hop by default."""
    elev = np.arange(n, dtype=np.float64) * slope
    lon = np.arange(n, dtype=np.float64) * 0.0001
    lat = np.zeros(n, dtype=np.float64)

    src, dst, length = [], [], []
    for i in range(n - 1):
        src += [i, i + 1]
        dst += [i + 1, i]
        length += [step, step]
    src = np.asarray(src, dtype=np.int64)
    dst = np.asarray(dst, dtype=np.int64)
    length = np.asarray(length, dtype=np.float64)

    order = np.argsort(src, kind="stable")
    counts = np.bincount(src, minlength=n)
    indptr = np.zeros(n + 1, dtype=np.int64)
    np.cumsum(counts, out=indptr[1:])

    return CompactGraph(
        n_nodes=n,
        osm_id=np.arange(n, dtype=np.int64),
        lon=lon,
        lat=lat,
        elev=elev,
        src=src,
        dst=dst,
        length=length,
        delev=elev[dst] - elev[src],
        indptr=indptr,
        adj=order.astype(np.int64),
        index_of={i: i for i in range(n)},
        place="test",
    )


# --------------------------------------------------------------------------
# search
# --------------------------------------------------------------------------

def test_search_candidates_stay_inside_band_and_spread():
    g = line_graph(n=60, step=10.0)  # node i sits at 10*i meters
    labels, cands, stats = bounded_search(g, 0, target_out_dist=200.0, tol=0.2)

    dists = np.array([labels.dist[c] for c in cands])
    assert dists.size > 0
    # band is [160, 240]
    assert dists.min() >= 160.0 - 1e-9
    assert dists.max() <= 240.0 + 1e-9
    # The old bug piled every candidate at the near edge. The band must fill.
    assert dists.max() >= 200.0
    assert not stats["hit_cap"]


def test_search_does_not_return_short_turnarounds():
    g = line_graph(n=60, step=10.0)
    labels, cands, _ = bounded_search(g, 0, target_out_dist=200.0, tol=0.1)
    assert all(labels.dist[c] >= 180.0 - 1e-9 for c in cands)


def test_search_respects_expansion_cap():
    g = line_graph(n=5000, step=10.0)
    _labels, _cands, stats = bounded_search(
        g, 0, target_out_dist=20_000.0, tol=0.05, max_expansions=50
    )
    assert stats["hit_cap"] is True


# --------------------------------------------------------------------------
# profile
# --------------------------------------------------------------------------

def test_segment_climbs_single_ascent():
    # up 100 m, then down 100 m
    elev = np.concatenate([np.linspace(0, 100, 50), np.linspace(100, 0, 50)])
    climbs = segment_climbs(elev, min_gain_m=5.0, min_descent_m=5.0)
    assert len(climbs) == 1
    assert climbs[0].gain_m == pytest.approx(100.0, abs=1.0)


def test_segment_climbs_two_separated_hills():
    up1 = np.linspace(0, 100, 30)
    down = np.linspace(100, 0, 30)      # 100 m drop -> ends the climb
    up2 = np.linspace(0, 80, 30)
    climbs = segment_climbs(np.concatenate([up1, down, up2]), 5.0, 5.0)
    assert len(climbs) == 2
    assert climbs[0].gain_m == pytest.approx(100.0, abs=1.0)
    assert climbs[1].gain_m == pytest.approx(80.0, abs=1.0)


def test_out_and_back_gain_equals_outbound_abs_delta():
    g = line_graph(n=30, step=10.0, slope=2.0)  # +2 m per hop
    nodes = list(range(0, 16))                  # 15 hops, +30 m net
    metrics = compute_metrics(nodes, g, distance_m=300.0)
    # Out-and-back gain is the ascent = 30 m, not 60 m.
    assert metrics.gain_m == pytest.approx(30.0, abs=0.5)


def test_normalize_handles_flat_and_spread():
    assert np.allclose(_normalize(np.array([5.0, 5.0, 5.0])), 0.5)
    out = _normalize(np.array([0.0, 5.0, 10.0]))
    assert np.allclose(out, [0.0, 0.5, 1.0])


# --------------------------------------------------------------------------
# ranking
# --------------------------------------------------------------------------

def _route(gain_m, dist_m, n_eff, share, nodes):
    return Route(
        label_id=nodes[-1],
        out_nodes=list(nodes),
        metrics=ProfileMetrics(
            distance_m=dist_m,
            gain_m=gain_m,
            gain_per_m=0.0,
            n_eff=n_eff,
            largest_share=share,
            n_climbs=1,
        ),
    )


MI = 1609.344


def _terrain_routes():
    # Same distance and gain; only shape differs.
    return [
        _route(914.4, 8000.0, 1.2, 0.85, [1, 2, 3]),   # one big climb
        _route(914.4, 8000.0, 6.0, 0.30, [10, 11, 12]),  # rolling
        _route(914.4, 8000.0, 3.0, 0.55, [20, 21, 22]),  # in-between
    ]


def test_rank_climb_prefers_dominant_climb():
    ranked, _ = rank(_terrain_routes(), target_distance_m=8000.0,
                     target_gain_total_m=914.4, terrain="climb", top_k=3)
    assert ranked[0].metrics.largest_share == pytest.approx(0.85)


def test_rank_rolling_prefers_many_climbs():
    ranked, _ = rank(_terrain_routes(), target_distance_m=8000.0,
                     target_gain_total_m=914.4, terrain="rolling", top_k=3)
    assert ranked[0].metrics.n_eff == pytest.approx(6.0)


def test_rank_mixed_prefers_middle():
    ranked, _ = rank(_terrain_routes(), target_distance_m=8000.0,
                     target_gain_total_m=914.4, terrain="mixed", top_k=3)
    assert ranked[0].metrics.n_eff == pytest.approx(3.0)


def test_rank_prefers_closer_distance_at_equal_gain_and_shape():
    a = _route(914.4, 8000.0, 3.0, 0.55, [1, 2, 3])
    b = _route(914.4, 8700.0, 3.0, 0.55, [10, 11, 12])
    ranked, _ = rank([b, a], target_distance_m=8000.0,
                     target_gain_total_m=914.4, terrain="mixed", top_k=2)
    assert ranked[0].metrics.distance_m == pytest.approx(8000.0)


def test_rank_caps_unreachable_gain_and_reports_it():
    routes = [_route(600.0, 8000.0, 2.0, 0.6, [i, i + 1, i + 2]) for i in range(0, 60, 3)]
    ranked, info = rank(routes, target_distance_m=8000.0,
                        target_gain_total_m=914.4, terrain="mixed", top_k=3)
    assert info["capped"] is True
    assert info["effective_gain_m"] == pytest.approx(600.0)
    assert ranked[0].metrics.gain_m == pytest.approx(600.0)


def test_rank_prefers_undershoot_over_large_overshoot():
    target = 1000.0
    near = _route(980.0, 8000.0, 3.0, 0.55, [1, 2, 3])
    over = _route(1400.0, 8000.0, 3.0, 0.55, [10, 11, 12])
    ranked, _ = rank([over, near], target_distance_m=8000.0,
                     target_gain_total_m=target, terrain="mixed", top_k=2)
    assert ranked[0].metrics.gain_m == pytest.approx(980.0)


# --------------------------------------------------------------------------
# snapping
# --------------------------------------------------------------------------

def test_nearest_node_skips_tiny_components():
    from routefinder.graph import nearest_node

    g = line_graph(n=10, step=10.0)
    # Pretend node 9 is an isolated 1-node stub right next to the query point,
    # while the main component (size 9) is farther away.
    g.comp_size = np.full(10, 9, dtype=np.int64)
    g.comp_size[9] = 1
    g.lon[9] = -105.2705
    g.lat[9] = 40.0150
    g.lon[:9] = -105.30  # ~2.5 km west
    g.lat[:9] = 40.0150

    snapped = nearest_node(g, 40.0150, -105.2705, min_component=5)
    assert snapped != 9
    assert int(g.comp_size[snapped]) == 9


def test_nearest_node_without_component_data_still_works():
    from routefinder.graph import nearest_node

    g = line_graph(n=10, step=10.0)
    assert nearest_node(g, 0.0, 0.0) == 0


def test_rank_flags_relaxed_when_nothing_matches_gain():
    # Every route has ~2x the requested gain, so none is feasible.
    routes = [_route(2000.0, 8000.0, 2.0, 0.7, [i, i + 1, i + 2]) for i in range(0, 90, 3)]
    ranked, info = rank(routes, target_distance_m=8000.0,
                        target_gain_total_m=1000.0, terrain="mixed", top_k=3)
    assert info["relaxed"] is True
    assert len(ranked) > 0
