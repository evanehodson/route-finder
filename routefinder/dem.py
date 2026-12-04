"""Elevation sampling from Mapzen / Terrarium PNG tiles.

Terrarium encodes elevation in RGB:
    elevation_m = R * 256 + G + B / 256 - 32768

Tiles are public on S3, need no API key, and are cached on disk so repeated
runs are cheap. Zoom 13 is ~13 m/px at mid-latitudes, finer than the 30 m DEMs
most routing engines use.
"""

from __future__ import annotations

import math
from pathlib import Path
from typing import Sequence

import numpy as np
import requests
from PIL import Image

TILE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png"
TILE_SIZE = 256


class TerrariumDEM:
    def __init__(self, cache_dir: str | Path, zoom: int = 13, timeout: float = 30.0):
        self.zoom = zoom
        self.timeout = timeout
        self.cache_dir = Path(cache_dir) / f"z{zoom}"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._tiles: dict[tuple[int, int], np.ndarray] = {}

    def _tile_xy(self, lon: np.ndarray, lat: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        n = 2 ** self.zoom
        xt = (lon + 180.0) / 360.0 * n
        lat_rad = np.radians(lat)
        yt = (1.0 - np.log(np.tan(lat_rad) + 1.0 / np.cos(lat_rad)) / math.pi) / 2.0 * n
        return xt, yt

    def _load_tile(self, x: int, y: int) -> np.ndarray:
        key = (x, y)
        cached = self._tiles.get(key)
        if cached is not None:
            return cached

        path = self.cache_dir / f"{x}_{y}.png"
        if not path.exists():
            url = TILE_URL.format(z=self.zoom, x=x, y=y)
            resp = requests.get(url, timeout=self.timeout)
            resp.raise_for_status()
            path.write_bytes(resp.content)

        arr = np.asarray(Image.open(path).convert("RGB"), dtype=np.float64)
        elev = arr[..., 0] * 256.0 + arr[..., 1] + arr[..., 2] / 256.0 - 32768.0
        self._tiles[key] = elev
        return elev

    def sample_many(self, lons: Sequence[float], lats: Sequence[float]) -> np.ndarray:
        lon = np.asarray(lons, dtype=np.float64)
        lat = np.asarray(lats, dtype=np.float64)
        xt, yt = self._tile_xy(lon, lat)
        xi = np.floor(xt).astype(np.int64)
        yi = np.floor(yt).astype(np.int64)

        out = np.empty(lon.shape, dtype=np.float64)
        groups: dict[tuple[int, int], list[int]] = {}
        for i, key in enumerate(zip(xi.tolist(), yi.tolist())):
            groups.setdefault(key, []).append(i)

        for (x, y), idxs in groups.items():
            elev = self._load_tile(x, y)
            px = np.clip(((xt[idxs] - x) * TILE_SIZE).astype(np.int64), 0, TILE_SIZE - 1)
            py = np.clip(((yt[idxs] - y) * TILE_SIZE).astype(np.int64), 0, TILE_SIZE - 1)
            out[idxs] = elev[py, px]
        return out

    def sample(self, lon: float, lat: float) -> float:
        return float(self.sample_many([lon], [lat])[0])
