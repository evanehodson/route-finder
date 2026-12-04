"""Render ranked routes into a self-contained MapLibre HTML page."""

from __future__ import annotations

import html
import json
from pathlib import Path

import numpy as np

from .graph import CompactGraph
from .profile import FT_PER_M, MI_PER_M, out_and_back_series
from .scoring import Route

PALETTE = ["#e63946", "#1d3557", "#2a9d8f", "#f4a261", "#8338ec"]


def route_coords(out_nodes: list[int], g: CompactGraph) -> list[list[float]]:
    coords = [[float(g.lon[n]), float(g.lat[n])] for n in out_nodes]
    if len(coords) <= 1:
        return coords
    return coords + coords[-2::-1]


def _profile_svg(series: np.ndarray, width: int = 260, height: int = 56) -> str:
    if len(series) < 2:
        return ""
    idx = np.linspace(0, len(series) - 1, min(160, len(series))).astype(int)
    y = series[idx]
    lo, hi = float(y.min()), float(y.max())
    span = max(hi - lo, 1e-6)
    pts = []
    for i, v in enumerate(y):
        x = i / (len(y) - 1) * (width - 4) + 2
        yy = height - 2 - (v - lo) / span * (height - 4)
        pts.append(f"{x:.1f},{yy:.1f}")
    return (
        f'<svg viewBox="0 0 {width} {height}" preserveAspectRatio="none" '
        f'class="profile"><polyline points="{" ".join(pts)}" /></svg>'
    )


def build_geojson(ranked: list[Route], g: CompactGraph) -> dict:
    features = []
    for i, r in enumerate(ranked):
        m = r.metrics
        dist_mi = m.distance_m * MI_PER_M
        gain_ft = m.gain_m * FT_PER_M
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "rank": i + 1,
                    "color": PALETTE[i % len(PALETTE)],
                    "distance_mi": round(dist_mi, 2),
                    "gain_ft": round(gain_ft),
                    "gain_per_mi": round(gain_ft / dist_mi) if dist_mi else 0,
                    "climbs": m.n_climbs,
                    "n_eff": round(m.n_eff, 1),
                    "terrain_pos": round(r.terrain_pos, 2),
                    "score": round(r.score, 4),
                },
                "geometry": {"type": "LineString", "coordinates": route_coords(r.out_nodes, g)},
            }
        )
    return {"type": "FeatureCollection", "features": features}


def render_html(
    ranked: list[Route],
    g: CompactGraph,
    *,
    origin: int,
    title: str,
    context: str,
    path: str | Path,
) -> Path:
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)

    geojson = build_geojson(ranked, g)
    all_coords = [c for f in geojson["features"] for c in f["geometry"]["coordinates"]]
    center = [float(g.lon[origin]), float(g.lat[origin])]
    bounds = [
        [min(c[0] for c in all_coords), min(c[1] for c in all_coords)],
        [max(c[0] for c in all_coords), max(c[1] for c in all_coords)],
    ]

    cards = []
    for i, r in enumerate(ranked):
        m = r.metrics
        dist_mi = m.distance_m * MI_PER_M
        gain_ft = m.gain_m * FT_PER_M
        gpm = gain_ft / dist_mi if dist_mi else 0.0
        color = PALETTE[i % len(PALETTE)]
        svg = _profile_svg(out_and_back_series(r.out_nodes, g))
        cards.append(
            f"""
        <div class="card" data-i="{i}" onclick="focusRoute({i})">
          <div class="card-head">
            <span class="swatch" style="background:{color}"></span>
            <span class="rank">#{i + 1}</span>
            <span class="dist">{dist_mi:.2f} mi</span>
            <span class="gain">{gain_ft:,.0f} ft</span>
          </div>
          <div class="card-sub">{gpm:.0f} ft/mi · {m.n_climbs} climbs · N_eff {m.n_eff:.1f} · score {r.score:.3f}</div>
          {svg}
        </div>"""
        )

    doc = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{html.escape(title)}</title>
<link href="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css" rel="stylesheet">
<script src="https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js"></script>
<style>
  * {{ box-sizing: border-box; }}
  html, body {{ margin: 0; height: 100%; font-family: system-ui, -apple-system, Segoe UI, sans-serif; }}
  #map {{ position: absolute; inset: 0; }}
  #panel {{
    position: absolute; top: 0; right: 0; bottom: 0; width: 360px; max-width: 46vw;
    background: rgba(255,255,255,0.96); backdrop-filter: blur(6px);
    box-shadow: -4px 0 18px rgba(0,0,0,0.12); overflow-y: auto; padding: 18px;
  }}
  h1 {{ font-size: 18px; margin: 0 0 4px; }}
  .meta {{ font-size: 12px; color: #555; line-height: 1.4; margin: 0 0 14px; }}
  .note {{ font-size: 12px; background: #fff4e6; border-left: 3px solid #f4a261; padding: 8px 10px; margin-bottom: 14px; }}
  .card {{ border: 1px solid #e5e5e5; border-radius: 10px; padding: 10px 12px; margin-bottom: 10px; cursor: pointer; transition: border-color .15s, transform .15s; }}
  .card:hover {{ border-color: #999; transform: translateX(-2px); }}
  .card.active {{ border-color: #111; box-shadow: 0 0 0 1px #111; }}
  .card-head {{ display: flex; align-items: center; gap: 8px; font-size: 14px; }}
  .swatch {{ width: 10px; height: 10px; border-radius: 2px; }}
  .rank {{ font-weight: 700; }}
  .dist {{ margin-left: auto; font-weight: 600; }}
  .gain {{ font-weight: 600; color: #444; }}
  .card-sub {{ font-size: 11px; color: #666; margin: 4px 0 6px; }}
  .profile {{ width: 100%; height: 56px; display: block; }}
  .profile polyline {{ fill: none; stroke: #333; stroke-width: 1.5; vector-effect: non-scaling-stroke; }}
</style>
</head>
<body>
<div id="map"></div>
<div id="panel">
  <h1>{html.escape(title)}</h1>
  <p class="meta">{html.escape(context)}</p>
  {''.join(cards)}
</div>
<script>
const ROUTES = {json.dumps(geojson)};
const ORIGIN = {json.dumps(center)};
const BOUNDS = {json.dumps(bounds)};

const map = new maplibregl.Map({{
  container: 'map',
  style: 'https://tiles.openfreemap.org/styles/liberty',
  center: ORIGIN,
  zoom: 12,
  attributionControl: true,
}});

map.on('load', () => {{
  map.addSource('routes', {{ type: 'geojson', data: ROUTES }});
  map.addLayer({{ id: 'route-halo', type: 'line', source: 'routes',
    paint: {{ 'line-color': '#000', 'line-width': 9, 'line-opacity': 0.18 }} }});
  map.addLayer({{ id: 'route-line', type: 'line', source: 'routes',
    paint: {{ 'line-color': ['get', 'color'], 'line-width': 4 }} }});
  new maplibregl.Marker({{ color: '#111' }}).setLngLat(ORIGIN).addTo(map);

  const b = new maplibregl.LngLatBounds(BOUNDS[0], BOUNDS[1]);
  map.fitBounds(b, {{ padding: {{ right: 380, top: 60, bottom: 60, left: 60 }} }});

  map.on('click', 'route-line', (e) => {{
    const rank = e.features[0].properties.rank;
    focusRoute(rank - 1);
  }});
  map.on('mouseenter', 'route-line', () => {{ map.getCanvas().style.cursor = 'pointer'; }});
  map.on('mouseleave', 'route-line', () => {{ map.getCanvas().style.cursor = ''; }});

  focusRoute(0);
}});

let active = -1;
function focusRoute(i) {{
  active = i;
  document.querySelectorAll('.card').forEach((c, j) => c.classList.toggle('active', j === i));
  if (!map.getLayer('route-line')) return;
  const isSel = ['==', ['get', 'rank'], i + 1];
  map.setPaintProperty('route-line', 'line-width', ['case', isSel, 6, 3]);
  map.setPaintProperty('route-line', 'line-opacity', ['case', isSel, 1.0, 0.45]);
  map.setPaintProperty('route-halo', 'line-width', ['case', isSel, 11, 6]);
  map.setPaintProperty('route-halo', 'line-opacity', ['case', isSel, 0.32, 0.10]);
}}
</script>
</body>
</html>
"""
    out.write_text(doc, encoding="utf-8")
    return out
