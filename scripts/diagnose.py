"""Dev utility: inspect the achieved gain / N_eff distribution for one query."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np

from routefinder.dem import TerrariumDEM
from routefinder.graph import build_or_load, nearest_node
from routefinder.scoring import build_routes
from routefinder.search import bounded_search

FT = 3.280839895
MI = 1609.344

g = build_or_load("data/pbf/Boulder.osm.pbf", TerrariumDEM("data/cache/dem"))
origin = nearest_node(g, 40.0150, -105.2705)

labels, cands, _stats = bounded_search(
    g, origin, 8 * MI / 2, tol=0.08, max_labels_per_node=8, max_expansions=3_000_000
)
print("turnaround labels:", len(cands))

routes = build_routes(g, labels, cands, max_candidates=1_000_000)
gains_ft = np.array([r.metrics.gain_m * FT for r in routes])
neff = np.array([r.metrics.n_eff for r in routes])
per_mi = gains_ft / (np.array([r.metrics.distance_m for r in routes]) / MI)

print("routes profiled:", len(routes))
print("gain ft pct :", np.round(np.percentile(gains_ft, [0, 10, 25, 50, 75, 90, 95, 99, 100])).astype(int))
print("ft/mi pct   :", np.round(np.percentile(per_mi, [0, 10, 25, 50, 75, 90, 95, 99, 100])).astype(int))
print("N_eff pct   :", np.round(np.percentile(neff, [0, 10, 25, 50, 75, 90, 95, 99, 100]), 2))

hi = gains_ft >= np.percentile(gains_ft, 75)
print("N_eff in top gain quartile:", np.round(np.percentile(neff[hi], [0, 25, 50, 75, 100]), 2))

for target in (2000, 2400, 2800, 3200):
    n = int(np.sum(np.abs(gains_ft - target) <= 0.2 * target))
    print(f"routes within 20% of {target} ft: {n}")
