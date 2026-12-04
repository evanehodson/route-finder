"""Dev utility: inspect trail-graph components and their reach from downtown."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np

from routefinder.dem import TerrariumDEM
from routefinder.graph import build_or_load

MI = 1609.344
g = build_or_load("data/pbf/Boulder.osm.pbf", TerrariumDEM("data/cache/dem"), surface_mode="trail")

kx = np.cos(np.radians(40.015)) * 111_320.0
ky = 110_540.0
dx = (g.lon - (-105.2705)) * kx
dy = (g.lat - 40.015) * ky
d2 = dx * dx + dy * dy

sizes = g.comp_size
uniq, counts = np.unique(sizes, return_counts=True)
order = np.argsort(counts)[::-1][:8]
print("largest components (size, n_nodes_in_comp):")
for i in order:
    size = int(uniq[i])
    print(f"  {size:>7,} nodes   ({int(counts[i]):,} nodes have this size)")

print("\nnearest node in components of at least N nodes:")
for min_size in (10, 50, 200, 1000, 5000):
    good = sizes >= min_size
    if not good.any():
        print(f"  >= {min_size:>5}: none")
        continue
    d = np.where(good, d2, np.inf)
    i = int(np.argmin(d))
    print(f"  >= {min_size:>5}: node {i}, {np.sqrt(d[i]):6.0f} m away, comp {int(sizes[i]):,}")
