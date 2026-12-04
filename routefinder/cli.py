"""Command-line entry point: find and rank out-and-back routes."""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

import numpy as np

from .dem import TerrariumDEM
from .graph import build_or_load, download_bbbike, nearest_node
from .profile import FT_PER_M, MI_PER_M, out_and_back_series, sparkline
from .render import render_html
from .scoring import build_routes, rank
from .search import bounded_search

FT_TO_M = 0.3048
MI_TO_M = 1609.344


def _fmt_int(n: float) -> str:
    return f"{int(round(n)):,}"


def _resolve_pbf(args, ap: argparse.ArgumentParser) -> Path:
    if args.pbf:
        return Path(args.pbf)
    if args.city:
        return download_bbbike(args.city, Path(args.data_dir) / "pbf")
    default = Path(args.data_dir) / "pbf" / "Boulder.osm.pbf"
    if default.exists():
        return default
    ap.error("Provide --pbf or --city (e.g. --city Boulder).")


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")

    ap = argparse.ArgumentParser(description="Find terrain-shaped out-and-back routes.")
    ap.add_argument("--pbf", help="Path to a local .osm.pbf extract")
    ap.add_argument("--city", help="Download a BBBike city extract (e.g. Boulder)")
    ap.add_argument("--bbox", help="Clip to west,south,east,north (lon/lat)")
    ap.add_argument("--lat", type=float, help="Origin latitude")
    ap.add_argument("--lon", type=float, help="Origin longitude")
    ap.add_argument("--distance", type=float, required=True, help="Target distance in miles")
    ap.add_argument("--gain", type=float, required=True, help="Target gain in feet")
    ap.add_argument("--gain-mode", choices=["per_mile", "total"], default="per_mile")
    ap.add_argument("--terrain", choices=["rolling", "mixed", "climb"], default="mixed")
    ap.add_argument("--network", default="walking", help="pyrosm network type")
    ap.add_argument("--tol", type=float, default=0.08, help="Distance tolerance (fraction)")
    ap.add_argument("--top", type=int, default=5)
    ap.add_argument("--max-labels", type=int, default=5, help="Max diverse labels per node")
    ap.add_argument("--max-expansions", type=int, default=0,
                    help="Expansion cap (0 = derive from distance)")
    ap.add_argument("--html", help="Write a MapLibre HTML map of the results")
    ap.add_argument("--data-dir", default="data")
    args = ap.parse_args(argv)

    data = Path(args.data_dir)
    dem = TerrariumDEM(data / "cache" / "dem", zoom=13)
    pbf = _resolve_pbf(args, ap)

    t0 = time.perf_counter()
    bbox = None
    if args.bbox:
        w, s, e, n = (float(v) for v in args.bbox.split(","))
        bbox = (w, s, e, n)
    g = build_or_load(pbf, dem, surface_mode="mixed", network_type=args.network,
                      cache_dir=data / "graphs", bbox=bbox)
    t_load = time.perf_counter() - t0

    if args.lat is not None and args.lon is not None:
        origin = nearest_node(g, args.lat, args.lon)
    else:
        origin = nearest_node(g, float(np.median(g.lat)), float(np.median(g.lon)))
        print("[cli] no --lat/--lon given; using region center")

    target_distance_m = args.distance * MI_TO_M
    target_out = target_distance_m / 2.0

    if args.gain_mode == "per_mile":
        target_gain_total_ft = args.gain * args.distance
    else:
        target_gain_total_ft = args.gain
    target_gain_total_m = target_gain_total_ft * FT_TO_M

    t0 = time.perf_counter()
    max_exp = args.max_expansions or int(
        min(20_000_000, max(2_000_000, args.distance * 900_000))
    )
    labels, candidates, stats = bounded_search(
        g,
        origin,
        target_out,
        tol=args.tol,
        max_labels_per_node=args.max_labels,
        max_expansions=max_exp,
    )
    t_search = time.perf_counter() - t0

    t0 = time.perf_counter()
    routes = build_routes(g, labels, candidates)
    ranked, info = rank(
        routes,
        target_distance_m=target_distance_m,
        target_gain_total_m=target_gain_total_m,
        terrain=args.terrain,
        top_k=args.top,
    )
    t_rank = time.perf_counter() - t0

    print(f"Region : {g.place}  (graph {t_load:.1f}s)")
    print(f"Graph  : {g.n_nodes:,} nodes, {g.n_edges:,} directed edges")
    print(f"Origin : node {origin} (elev {g.elev[origin]:.0f} m)")

    if not routes:
        print("\nNo candidate routes found. Try a larger --tol or a different area.")
        return 1

    gpm = info["gain_per_m_range"]
    ne = info["n_eff_range"]
    print(f"Search : {t_search:.1f}s, {len(candidates):,} turnaround labels, "
          f"{info['n_total']:,} routes profiled, {info['n_feasible']:,} gain-feasible")
    if stats["hit_cap"]:
        print(f"Warning: stopped at the {args.max_expansions:,}-expansion cap; "
              f"results may be incomplete. Raise --max-expansions.")
    print(f"Local  : {gpm[0] * FT_PER_M / MI_PER_M:.0f}-{gpm[1] * FT_PER_M / MI_PER_M:.0f} ft/mi, "
          f"N_eff {ne[0]:.1f}-{ne[1]:.1f}")
    if info["capped"]:
        req_ft = info["requested_gain_m"] * FT_PER_M
        eff_ft = info["effective_gain_m"] * FT_PER_M
        pct = 100.0 * info["effective_gain_m"] / info["requested_gain_m"] if info["requested_gain_m"] else 0.0
        print(f"Note   : requested {_fmt_int(req_ft)} ft, max achievable here ~{_fmt_int(eff_ft)} ft "
              f"({pct:.0f}%); ranking against the closest achievable.")
    print(f"Rank   : {t_rank:.2f}s, terrain={args.terrain}")

    for i, r in enumerate(ranked, 1):
        m = r.metrics
        dist_mi = m.distance_m * MI_PER_M
        gain_ft = m.gain_m * FT_PER_M
        gpm_ft = gain_ft / dist_mi if dist_mi else 0.0
        turn = r.out_nodes[-1]
        series = out_and_back_series(r.out_nodes, g)
        print()
        print(f"#{i}  score {r.score:.4f}")
        print(f"    {dist_mi:.2f} mi · {_fmt_int(gain_ft)} ft · {gpm_ft:.0f} ft/mi")
        print(f"    {m.n_climbs} climbs · N_eff {m.n_eff:.1f} · biggest {m.largest_share * 100:.0f}% "
              f"· terrain pos {r.terrain_pos:.2f}")
        print(f"    turnaround {g.lat[turn]:.5f}, {g.lon[turn]:.5f}")
        print(f"    {sparkline(series)}")

    if args.html:
        mode = "/mi" if args.gain_mode == "per_mile" else " total"
        context = (
            f"{args.distance:g} mi · {args.gain:g} ft{mode} · {args.terrain} · {g.place}"
        )
        if info["capped"]:
            context += f" · capped to ~{info['effective_gain_m'] * FT_PER_M:,.0f} ft achievable"
        out = render_html(
            ranked, g, origin=origin, title="Route Finder", context=context, path=args.html
        )
        print(f"\nMap: {out}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
