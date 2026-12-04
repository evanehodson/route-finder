"""Bounded multi-label Dijkstra.

We expand outward from the origin carrying two additive resources per label:

    distance : meters travelled outbound
    gain     : sum of |delta elevation| over the outbound path

For an out-and-back, the return leg climbs exactly what the outbound leg
descended, so total route gain == outbound ``gain``. That makes gain additive
and therefore prunable while we search.

We keep a gain-*diverse* set of labels per node (not just the shortest path to
each node), because different paths to the same turnaround have different
elevation profiles, and the profile is what the terrain slider ranks on.
"""

from __future__ import annotations

import heapq
from dataclasses import dataclass, field

from .graph import CompactGraph


@dataclass
class LabelSet:
    node: list[int] = field(default_factory=list)
    dist: list[float] = field(default_factory=list)
    gain: list[float] = field(default_factory=list)
    parent: list[int] = field(default_factory=list)
    alive: list[bool] = field(default_factory=list)

    def add(self, node: int, dist: float, gain: float, parent: int) -> int:
        idx = len(self.node)
        self.node.append(node)
        self.dist.append(dist)
        self.gain.append(gain)
        self.parent.append(parent)
        self.alive.append(True)
        return idx

    def path_nodes(self, idx: int) -> list[int]:
        out: list[int] = []
        while idx != -1:
            out.append(self.node[idx])
            idx = self.parent[idx]
        out.reverse()
        return out


def _cap(lst: list[int], labels: LabelSet, max_n: int) -> None:
    """Keep an evenly spaced subset across the gain range to preserve diversity."""
    if len(lst) <= max_n:
        return
    order = sorted(lst, key=lambda i: labels.gain[i])
    step = len(order) / max_n
    keep = {order[min(int(j * step), len(order) - 1)] for j in range(max_n)}
    for i in lst:
        if i not in keep:
            labels.alive[i] = False


def bounded_search(
    g: CompactGraph,
    origin: int,
    target_out_dist: float,
    tol: float = 0.08,
    max_labels_per_node: int = 8,
    dedup_d: float = 25.0,
    dedup_g: float = 6.0,
    max_expansions: int = 2_000_000,
) -> tuple[LabelSet, list[int]]:
    """Search outward across the turnaround band, returning candidate labels.

    ``tol`` is a symmetric fractional band around the target outbound distance.
    The band must be *traversed*, not just touched: recording labels only where
    they first cross the near edge puts every candidate at the same slightly-short
    distance, which is why routes used to come back ~8% under target. Expanding
    all the way to the far edge and recording everywhere inside gives a properly
    spread candidate set, so scoring can trade distance against gain/terrain.
    """
    lo = target_out_dist * (1.0 - tol)
    hi = target_out_dist * (1.0 + tol)

    L = LabelSet()
    origin_id = L.add(origin, 0.0, 0.0, -1)
    per_node: dict[int, list[int]] = {origin: [origin_id]}
    heap: list[tuple[float, int]] = [(0.0, origin_id)]
    candidates: list[int] = []
    expansions = 0

    while heap:
        d, lid = heapq.heappop(heap)
        if not L.alive[lid]:
            continue

        if d >= lo:
            # Inside the turnaround band: this node is a valid turnaround, but
            # keep walking so the band fills in instead of piling up at `lo`.
            candidates.append(lid)

        expansions += 1
        if expansions > max_expansions:
            break

        u = L.node[lid]
        base_gain = L.gain[lid]
        start = int(g.indptr[u])
        end = int(g.indptr[u + 1])
        for p in range(start, end):
            ei = int(g.adj[p])
            v = int(g.dst[ei])
            nd = d + float(g.length[ei])
            if nd > hi:
                continue
            ng = base_gain + abs(float(g.delev[ei]))

            ids = per_node.get(v)
            if ids is not None:
                dup = False
                for oid in ids:
                    if abs(L.dist[oid] - nd) <= dedup_d and abs(L.gain[oid] - ng) <= dedup_g:
                        dup = True
                        break
                if dup:
                    continue

            nid = L.add(v, nd, ng, lid)
            per_node.setdefault(v, []).append(nid)
            if len(per_node[v]) > max_labels_per_node:
                _cap(per_node[v], L, max_labels_per_node)
            heapq.heappush(heap, (nd, nid))

    stats = {
        "expansions": expansions,
        "hit_cap": expansions > max_expansions,
        "labels": len(L.node),
        "candidates": len(candidates),
    }
    return L, candidates, stats
