"""Dev utility: does a dominant single-climb route exist for a big-climb query?"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np

from routefinder.dem import TerrariumDEM
from routefinder.graph import build_or_load, nearest_node
from routefinder.profile import MI_PER_M
from routefinder.scoring import build_routes
from routefinder.search import bounded_search

FT = 3.280839895
MI = 1609.344

distance_mi = float(sys.argv[1]) if len(sys.argv) > 1 else 12.0
target_gain_ft = float(sys.argv[2]) if len(sys.argv) > 2 else 3000.0

g = build_or_load("data/pbf/Boulder.osm.pbf", TerrariumDEM("data/cache/dem"))
origin = nearest_node(g, 40.0150, -105.2705)

labels, cands, stats = bounded_search(
    g, origin, distance_mi * MI / 2, tol=0.08, max_labels_per_node=8, max_expansions=8_000_000
)
print("candidates:", len(cands), "expansions:", stats["expansions"], "hit_cap:", stats["hit_cap"])
dists = np.array([labels.dist[c] * 2 * MI_PER_M for c in cands])
print("candidate distance pct:", np.round(np.percentile(dists, [0, 25, 50, 75, 100]), 2))

routes = build_routes(g, labels, cands, max_candidates=20_000)
gains = np.array([r.metrics.gain_m * FT for r in routes])
neff = np.array([r.metrics.n_eff for r in routes])
share = np.array([r.metrics.largest_share for r in routes])
dm = np.array([r.metrics.distance_m * MI_PER_M for r in routes])

feas = np.abs(gains - target_gain_ft) <= 0.25 * target_gain_ft
print(f"profiled {len(routes)}, feasible {feas.sum()}")
print("N_eff among feasible:", np.round(np.percentile(neff[feas], [0, 5, 25, 50, 100]), 2))

idx = np.where(feas)[0]
idx = idx[np.argsort(neff[idx])][:12]
print("\nmost concentrated feasible routes:")
for i in idx:
    print(f"  {dm[i]:5.2f} mi  {gains[i]:6.0f} ft  N_eff {neff[i]:4.1f}  largest {share[i] * 100:4.0f}%")
