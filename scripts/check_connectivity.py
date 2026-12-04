"""Dev utility: how connected is each surface graph from downtown Boulder?"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import numpy as np

from routefinder.dem import TerrariumDEM
from routefinder.graph import build_or_load, nearest_node

MI = 1609.344
g = None
for surface in ("mixed", "paved", "trail"):
    g = build_or_load("data/pbf/Boulder.osm.pbf", TerrariumDEM("data/cache/dem"), surface_mode=surface)
    origin = nearest_node(g, 40.0150, -105.2705)
    # BFS by edge count / distance up to 3 mi
    limit = 3 * MI
    dist = np.full(g.n_nodes, np.inf)
    dist[origin] = 0.0
    frontier = [origin]
    while frontier:
        nxt = []
        for u in frontier:
            for p in range(int(g.indptr[u]), int(g.indptr[u + 1])):
                ei = int(g.adj[p])
                v = int(g.dst[ei])
                nd = dist[u] + float(g.length[ei])
                if nd <= limit and nd < dist[v]:
                    dist[v] = nd
                    nxt.append(v)
        frontier = nxt
    reach = int(np.isfinite(dist).sum())
    print(f"{surface:6s}: {g.n_nodes:,} nodes, {g.n_edges:,} edges, "
          f"reachable within 3 mi from origin = {reach:,} "
          f"({100 * reach / g.n_nodes:.1f}%)")
