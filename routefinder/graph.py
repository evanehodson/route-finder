"""Region loading from a local OpenStreetMap ``.osm.pbf`` extract.

We use pyrosm to parse the extract into node/edge tables, attach DEM elevation
to every node, make the walking network bidirectional, and compact it into a
CSR structure that the search can traverse fast.

No Overpass dependency: public Overpass instances are too flaky to be the
foundation of a routing tool.
"""

from __future__ import annotations

import pickle
import re
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import requests

from .dem import TerrariumDEM

UNPAVED_SURFACES = {
    "unpaved", "gravel", "dirt", "ground", "grass", "earth", "compacted",
    "fine_gravel", "pebblestone", "mud", "sand", "woodchips", "rock",
}
TRAIL_HIGHWAYS = {"path", "track", "bridleway", "steps"}
# A footway only counts as "trail" when it is explicitly unpaved; most footways
# are sidewalks, and routing a trail run through downtown sidewalks is wrong.
TRAIL_FOOTWAY_SURFACES = {
    "unpaved", "gravel", "dirt", "ground", "grass", "earth", "compacted",
    "fine_gravel", "pebblestone", "mud", "sand", "woodchips", "rock",
}


@dataclass
class CompactGraph:
    n_nodes: int
    osm_id: np.ndarray
    lon: np.ndarray
    lat: np.ndarray
    elev: np.ndarray              # meters
    src: np.ndarray
    dst: np.ndarray
    length: np.ndarray            # meters, per directed edge
    delev: np.ndarray             # meters, elev[dst] - elev[src]
    indptr: np.ndarray            # CSR offsets, length n_nodes + 1
    adj: np.ndarray               # CSR edge indices
    comp_size: np.ndarray = None  # size of each node's connected component
    index_of: dict[int, int] = field(default_factory=dict)
    place: str = ""

    @property
    def n_edges(self) -> int:
        return int(self.src.shape[0])


def _slug(text: str) -> str:
    return re.sub(r"[^a-zA-Z0-9]+", "-", text.strip().lower()).strip("-")[:60] or "region"


def download_bbbike(city: str, dest_dir: str | Path = "data/pbf") -> Path:
    """Fetch a ready-made city extract from BBBike (e.g. 'Boulder', 'Denver')."""
    dest = Path(dest_dir) / f"{city}.osm.pbf"
    if dest.exists() and dest.stat().st_size > 0:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    url = f"https://download.bbbike.org/osm/bbbike/{city}/{city}.osm.pbf"
    print(f"[graph] downloading {url}", flush=True)
    resp = requests.get(url, stream=True, timeout=180)
    resp.raise_for_status()
    tmp = dest.with_suffix(".part")
    with open(tmp, "wb") as fh:
        for chunk in resp.iter_content(1 << 20):
            fh.write(chunk)
    tmp.replace(dest)
    return dest


def build_or_load(
    pbf_path: str | Path,
    dem: TerrariumDEM,
    surface_mode: str = "mixed",
    network_type: str = "walking",
    cache_dir: str | Path = "data/graphs",
    bbox: tuple[float, float, float, float] | None = None,
) -> CompactGraph:
    pbf = Path(pbf_path)
    box = ""
    if bbox is not None:
        box = "-" + "-".join(f"{v:.4f}" for v in bbox)
    key = f"{_slug(pbf.stem)}-{network_type}-{surface_mode}-{int(pbf.stat().st_mtime)}{box}-v4"
    cache = Path(cache_dir) / f"{key}.pkl"
    if cache.exists():
        return pickle.loads(cache.read_bytes())

    print(f"[graph] building {pbf.name} ({surface_mode}) ...", flush=True)
    g = _build(pbf, dem, surface_mode, network_type, bbox=bbox)
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_bytes(pickle.dumps(g, protocol=pickle.HIGHEST_PROTOCOL))
    return g


def _build(
    pbf: Path,
    dem: TerrariumDEM,
    surface_mode: str,
    network_type: str,
    bbox: tuple[float, float, float, float] | None = None,
) -> CompactGraph:
    from pyrosm import OSM

    # pyrosm wants [minx, miny, maxx, maxy] = [west, south, east, north].
    osm = OSM(str(pbf), bounding_box=list(bbox) if bbox else None)
    nodes, edges = osm.get_network(network_type=network_type, nodes=True)

    node_ids = nodes["id"].to_numpy()
    lon = nodes["lon"].to_numpy(dtype=np.float64)
    lat = nodes["lat"].to_numpy(dtype=np.float64)
    n_nodes = len(nodes)

    hw = edges["highway"].fillna("").astype(str).to_numpy()
    if "surface" in edges.columns:
        surf = edges["surface"].fillna("").astype(str).to_numpy()
    else:
        surf = np.full(len(edges), "", dtype=object)

    mask = np.ones(len(edges), dtype=bool)
    if surface_mode == "trail":
        trail_hw = np.isin(hw, list(TRAIL_HIGHWAYS))
        unpaved_footway = (hw == "footway") & np.isin(surf, list(TRAIL_FOOTWAY_SURFACES))
        mask &= trail_hw | unpaved_footway
    elif surface_mode == "paved":
        mask &= ~np.isin(hw, ["path", "track", "steps", "bridleway"])
        mask &= ~np.isin(surf, list(UNPAVED_SURFACES))

    e = edges.loc[mask]
    u_raw = e["u"].to_numpy()
    v_raw = e["v"].to_numpy()
    lengths = e["length"].to_numpy(dtype=np.float64)

    index_of = {int(nid): i for i, nid in enumerate(node_ids)}

    u_idx = np.empty(len(e), dtype=np.int64)
    v_idx = np.empty(len(e), dtype=np.int64)
    good = np.ones(len(e), dtype=bool)
    for i, (a, b) in enumerate(zip(u_raw.tolist(), v_raw.tolist())):
        ia = index_of.get(int(a))
        ib = index_of.get(int(b))
        if ia is None or ib is None:
            good[i] = False
        else:
            u_idx[i] = ia
            v_idx[i] = ib

    u_idx = u_idx[good]
    v_idx = v_idx[good]
    lengths = lengths[good]

    # Pedestrians can walk both ways even on one-way streets: ensure every edge
    # has a reverse. Only add when the exact reverse pair is absent.
    existing = set(zip(u_idx.tolist(), v_idx.tolist()))
    extra_s: list[int] = []
    extra_d: list[int] = []
    extra_l: list[float] = []
    for a, b, length in zip(u_idx.tolist(), v_idx.tolist(), lengths.tolist()):
        if (b, a) not in existing:
            extra_s.append(b)
            extra_d.append(a)
            extra_l.append(length)
    if extra_s:
        u_idx = np.concatenate([u_idx, np.asarray(extra_s, dtype=np.int64)])
        v_idx = np.concatenate([v_idx, np.asarray(extra_d, dtype=np.int64)])
        lengths = np.concatenate([lengths, np.asarray(extra_l, dtype=np.float64)])

    elev = dem.sample_many(lon, lat)

    delev = elev[v_idx] - elev[u_idx]
    src = u_idx
    dst = v_idx

    order = np.argsort(src, kind="stable")
    adj = order.astype(np.int64)
    counts = np.bincount(src, minlength=n_nodes)
    indptr = np.zeros(n_nodes + 1, dtype=np.int64)
    np.cumsum(counts, out=indptr[1:])

    comp_size = _component_sizes(n_nodes, src, dst)

    return CompactGraph(
        n_nodes=n_nodes,
        osm_id=node_ids.astype(np.int64),
        lon=lon,
        lat=lat,
        elev=elev,
        src=src,
        dst=dst,
        length=lengths,
        delev=delev,
        indptr=indptr,
        adj=adj,
        comp_size=comp_size,
        index_of=index_of,
        place=pbf.stem,
    )


def _component_sizes(n_nodes: int, src: np.ndarray, dst: np.ndarray) -> np.ndarray:
    """Union-find over the edge list; returns each node's component size.

    Surface filters can leave tiny disconnected fragments (e.g. footways in a
    downtown with no trail connection). Knowing component size lets us snap a
    start to a network you can actually run, instead of an isolated stub.
    """
    parent = list(range(n_nodes))

    def find(x: int) -> int:
        root = x
        while parent[root] != root:
            root = parent[root]
        while parent[x] != root:
            parent[x], x = root, parent[x]
        return root

    for a, b in zip(src.tolist(), dst.tolist()):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    roots = [find(i) for i in range(n_nodes)]
    counts = np.bincount(roots, minlength=n_nodes)
    return counts[roots].astype(np.int64)


def nearest_node(
    g: CompactGraph,
    lat: float,
    lon: float,
    min_component: int = 0,
) -> int:
    """Nearest node, ignoring nodes in tiny disconnected fragments.

    ``min_component=0`` picks a threshold from the graph size: a real network is
    at least ~1% of the extract. That keeps an ordinary mixed-surface start
    exactly where the user clicked, while a trail-only start snaps to the actual
    trail system instead of a 70-node sidewalk stub.
    """
    kx = np.cos(np.radians(lat)) * 111_320.0
    ky = 110_540.0
    dx = (g.lon - lon) * kx
    dy = (g.lat - lat) * ky
    d2 = dx * dx + dy * dy
    if min_component <= 0:
        min_component = max(50, g.n_nodes // 100)
    if g.comp_size is not None:
        good = g.comp_size >= min_component
        if good.any():
            d2 = np.where(good, d2, np.inf)
    return int(np.argmin(d2))
