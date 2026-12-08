"""One-time (then yearly) import of London's buildings into the local
osm_buildings table: OSM footprints, with heights measured from the
Environment Agency's airborne laser scans.

London has no open 3D city model like Berlin's or Stuttgart's, and its OSM
height tagging is thin (almost no `height` tags; ~21% of buildings have
`building:levels`), so OSM alone would give ~80% of buildings a guessed
10m. Instead each footprint's height is read off two EA rasters:

  - LIDAR Composite Last Return DSM 1m (the surface: roofs, tops of trees;
    last return sees through foliage more than first return does)
  - LIDAR Composite DTM 1m (bare ground, interpolated under buildings)

height = 90th percentile of the DSM inside the footprint (ignores a mast
or chimney on the roof) - median of the DTM inside it. Both are the 2022
composites, Open Government Licence v3 (attribution: "Contains Environment
Agency information © Environment Agency and/or database right"), served as
5km x 5km GeoTIFF zips on the British National Grid (EPSG:27700) from
environment.data.gov.uk/tiles. No key needed; the server throttles with 403
after ~20 quick requests, which the download waits out.

A building falls back to its OSM tags (src.shadow._parse_height, the same
rule live Overpass data uses) when the scan has no usable pixels for it —
too small to cover a pixel centre, no survey for its tile — or shows bare
ground (built after 2022). Stored source says which: "london_lidar" or "osm".

Footprints are projected with the OSTN15 grid shift (fetched by pyproj on
first use), not the default Helmert transform, which is ~2m off in London —
a lot against 1m pixels.

Rows are assigned to a --bbox chunk, and to a raster tile, by footprint
centroid, so adjacent chunks never import the same building twice. Each
tile's rows are committed together and recorded in a progress file in
--cache-dir; rerunning the same chunk after a dropped connection skips the
tiles already done. Raster zips are deleted after use (~130MB per tile,
~15GB for all of London).

Usage:
    # Validate a small area first — always do this before larger chunks.
    python scripts/import_london_buildings.py greater-london-latest.osm.pbf --bbox 51.50,-0.14,51.51,-0.12 --dry-run
    python scripts/import_london_buildings.py greater-london-latest.osm.pbf --bbox 51.50,-0.14,51.51,-0.12

    # Then import chunk by chunk (check DB disk headroom between chunks).
    python scripts/import_london_buildings.py greater-london-latest.osm.pbf --bbox 51.28,-0.51,51.49,-0.11

    # A tile that logged "(no survey)": re-measure it, same --bbox as its
    # chunk, swapping in LiDAR heights in place.
    python scripts/import_london_buildings.py greater-london-latest.osm.pbf --bbox 51.28,-0.11,51.49,0.34 --redo-tiles TQ3575
"""
import argparse
import json
import sys
import time
import zipfile
from functools import lru_cache
from pathlib import Path

import numpy as np
import osmium
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.shadow import _parse_height

REGION = "london"
LIDAR_SOURCE = "london_lidar"
OSM_SOURCE = "osm"
DSM_PRODUCT = "lidar_composite_last_return_dsm"
DTM_PRODUCT = "lidar_composite_dtm"
TILE_URL = "https://environment.data.gov.uk/tiles/collections/survey/{product}/2022/1/{ref}"
DEFAULT_CACHE_DIR = Path.home() / ".cache" / "bright" / "lidar_london"
TILE_M = 5000
BATCH_SIZE = 5000

# Below this the scan is looking at ground, not a building (or the building
# went up after the 2022 survey); fall back to OSM tags instead.
MIN_LIDAR_HEIGHT_M = 2.0
MIN_PIXELS = 2
ROOF_PERCENTILE = 90

THROTTLE_ATTEMPTS = 6
THROTTLE_WAIT_S = 120
NETWORK_ATTEMPTS = 4
NOT_FOUND_ATTEMPTS = 3
NOT_FOUND_WAIT_S = 60

HEIGHT_TAGS = ("building", "height", "building:height", "building:levels")

_GRID_LETTERS = "ABCDEFGHJKLMNOPQRSTUVWXYZ"  # no I


def tile_ref(e: float, n: float) -> str:
    """The EA tile reference for the 5km tile holding a BNG point: the
    100km square's letters plus the tile's SW corner in km, e.g. TQ3080."""
    e5, n5 = int(e) // TILE_M * TILE_M, int(n) // TILE_M * TILE_M
    e100, n100 = e5 // 100_000, n5 // 100_000
    first = (19 - n100) - (19 - n100) % 5 + (e100 + 10) // 5
    second = (19 - n100) * 5 % 25 + e100 % 5
    return (f"{_GRID_LETTERS[first]}{_GRID_LETTERS[second]}"
            f"{e5 % 100_000 // 1000:02d}{n5 % 100_000 // 1000:02d}")


def tile_url(product: str, ref: str) -> str:
    return TILE_URL.format(product=product, ref=ref)


@lru_cache(maxsize=1)
def _to_bng():
    from pyproj import Transformer

    return Transformer.from_crs(4326, 27700, always_xy=True)


class _BuildingAreas(osmium.SimpleHandler):
    def __init__(self, bbox: tuple[float, float, float, float]):
        super().__init__()
        self.bbox = bbox
        self.rows: list[dict] = []
        self.skipped_invalid_location = 0

    def area(self, a):
        if "building" not in a.tags:
            return
        tags = {k: a.tags[k] for k in HEIGHT_TAGS if k in a.tags}
        s, w, n, e = self.bbox
        for ring in a.outer_rings():
            try:
                footprint = [[node.lat, node.lon] for node in ring]
            except osmium.InvalidLocationError:
                self.skipped_invalid_location += 1
                continue
            if len(footprint) < 4:  # closed ring: >= 3 corners + repeat
                continue
            corners = footprint[:-1]
            c_lat = sum(p[0] for p in corners) / len(corners)
            c_lng = sum(p[1] for p in corners) / len(corners)
            if not (s <= c_lat < n and w <= c_lng < e):
                continue
            lats = [p[0] for p in footprint]
            lngs = [p[1] for p in footprint]
            self.rows.append({
                "footprint": footprint, "tags": tags,
                "min_lat": min(lats), "max_lat": max(lats),
                "min_lng": min(lngs), "max_lng": max(lngs),
            })


def parse_buildings(pbf_path: str, bbox: tuple[float, float, float, float]) -> list[dict]:
    """Every building outer ring (closed ways and multipolygons) whose
    centroid lies in bbox (s <= lat < n, w <= lng < e)."""
    handler = _BuildingAreas(bbox)
    handler.apply_file(pbf_path, locations=True)
    if handler.skipped_invalid_location:
        print(f"  skipped {handler.skipped_invalid_location} rings with missing node locations")
    return handler.rows


def project_rows(rows: list[dict]) -> None:
    """Adds each row's footprint in British National Grid metres as "bng"."""
    if not rows:
        return
    lats = np.array([p[0] for r in rows for p in r["footprint"]])
    lngs = np.array([p[1] for r in rows for p in r["footprint"]])
    xs, ys = _to_bng().transform(lngs, lats)
    i = 0
    for r in rows:
        k = len(r["footprint"])
        r["bng"] = list(zip(xs[i:i + k].tolist(), ys[i:i + k].tolist()))
        i += k


def group_by_tile(rows: list[dict]) -> dict[str, list[dict]]:
    groups: dict[str, list[dict]] = {}
    for r in rows:
        pts = r["bng"][:-1] if r["bng"][0] == r["bng"][-1] else r["bng"]
        cx = sum(p[0] for p in pts) / len(pts)
        cy = sum(p[1] for p in pts) / len(pts)
        groups.setdefault(tile_ref(cx, cy), []).append(r)
    return groups


def lidar_heights(polygons, dsm, dtm, transform, nodata) -> list[float | None]:
    """Height above ground for each BNG polygon, measured from the rasters
    (pixels whose centre lies inside it), or None where there are fewer than
    MIN_PIXELS usable pixels."""
    from rasterio.features import rasterize
    from shapely.geometry import Polygon

    labels = rasterize(
        ((Polygon(p), i + 1) for i, p in enumerate(polygons)),
        out_shape=dsm.shape, transform=transform, fill=0, dtype="int32",
    )
    valid = (labels > 0) & np.isfinite(dsm) & np.isfinite(dtm)
    if nodata is not None:
        valid &= (dsm != np.float32(nodata)) & (dtm != np.float32(nodata))

    ids = labels[valid]
    order = np.argsort(ids, kind="stable")
    ids, surface, ground = ids[order], dsm[valid][order], dtm[valid][order]
    starts = np.flatnonzero(np.r_[True, ids[1:] != ids[:-1]]) if len(ids) else np.array([], dtype=int)
    ends = np.r_[starts[1:], len(ids)]

    heights: list[float | None] = [None] * len(polygons)
    for a, b in zip(starts, ends):
        if b - a >= MIN_PIXELS:
            roof = np.percentile(surface[a:b], ROOF_PERCENTILE)
            heights[ids[a] - 1] = float(roof - np.median(ground[a:b]))
    return heights


def choose_height(lidar: float | None, tags: dict) -> tuple[float, str]:
    if lidar is not None and lidar >= MIN_LIDAR_HEIGHT_M:
        return round(lidar, 1), LIDAR_SOURCE
    return _parse_height(tags), OSM_SOURCE


def _get(url: str):
    for attempt in range(1, NETWORK_ATTEMPTS + 1):
        try:
            return requests.get(url, timeout=600)
        except (requests.ConnectionError, requests.Timeout):
            if attempt == NETWORK_ATTEMPTS:
                raise
            print(f"  {url}: download failed (attempt {attempt}), retrying")
            time.sleep(10 * attempt)


def download_tile(product: str, ref: str, cache_dir: Path) -> Path | None:
    """The tile's zip, or None if the EA has no survey for it (404 every
    time — the server has also answered a one-off 404 for a real tile)."""
    not_found = throttled = 0
    while True:
        resp = _get(tile_url(product, ref))
        if resp.status_code == 404:
            not_found += 1
            if not_found >= NOT_FOUND_ATTEMPTS:
                return None
            print(f"  {product} {ref}: 404, checking again in {NOT_FOUND_WAIT_S}s")
            time.sleep(NOT_FOUND_WAIT_S)
            continue
        if resp.status_code == 403:
            throttled += 1
            if throttled < THROTTLE_ATTEMPTS:
                print(f"  {product} {ref}: throttled, waiting {THROTTLE_WAIT_S}s")
                time.sleep(THROTTLE_WAIT_S)
                continue
        resp.raise_for_status()
        break
    path = cache_dir / f"{product}_{ref}.zip"
    path.write_bytes(resp.content)
    return path


def _read_raster(zip_path: Path):
    import rasterio

    with zipfile.ZipFile(zip_path) as zf:
        tif = next(n for n in zf.namelist() if n.lower().endswith(".tif"))
    with rasterio.open(f"zip://{zip_path}!{tif}") as src:
        return src.read(1), src.transform, src.nodata, src.bounds


def tile_heights(ref: str, rows: list[dict], cache_dir: Path) -> list[float | None] | None:
    """LiDAR heights for one tile's rows, or None if the tile isn't surveyed."""
    paths = []
    try:
        for product in (DSM_PRODUCT, DTM_PRODUCT):
            path = download_tile(product, ref, cache_dir)
            if path is None:
                return None
            paths.append(path)
        dsm, transform, nodata, _ = _read_raster(paths[0])
        dtm, dtm_transform, _, _ = _read_raster(paths[1])
        if dtm_transform != transform or dtm.shape != dsm.shape:
            raise ValueError(f"{ref}: DSM and DTM grids differ")
        return lidar_heights([r["bng"] for r in rows], dsm, dtm, transform, nodata)
    finally:
        for p in paths:
            p.unlink(missing_ok=True)


def _progress_path(cache_dir: Path, bbox) -> Path:
    return cache_dir / ("progress_" + "_".join(f"{v:g}" for v in bbox) + ".json")


def _flush(db, rows: list[dict]) -> None:
    from src.models import OsmBuilding

    for i in range(0, len(rows), BATCH_SIZE):
        db.bulk_insert_mappings(OsmBuilding, [
            {
                "region": REGION, "source": r["source"],
                "min_lat": r["min_lat"], "max_lat": r["max_lat"],
                "min_lng": r["min_lng"], "max_lng": r["max_lng"],
                "footprint": json.dumps(r["footprint"]),
                "height": r["height"],
            }
            for r in rows[i:i + BATCH_SIZE]
        ])
    db.commit()


def run_import(pbf_path: str, bbox: tuple[float, float, float, float], cache_dir: Path, dry_run: bool) -> int:
    cache_dir.mkdir(parents=True, exist_ok=True)
    rows = parse_buildings(pbf_path, bbox)
    project_rows(rows)
    groups = group_by_tile(rows)
    print(f"{len(rows)} buildings in {len(groups)} tiles for bbox {bbox}")

    progress = _progress_path(cache_dir, bbox)
    done: set[str] = set() if dry_run or not progress.exists() else set(json.loads(progress.read_text()))
    if done:
        print(f"resuming: {len(done)} tiles already imported")

    db = None
    if not dry_run:
        from src.database import SessionLocal
        db = SessionLocal()
    total = 0
    counts = {LIDAR_SOURCE: 0, OSM_SOURCE: 0}
    try:
        for i, (ref, tile_rows) in enumerate(sorted(groups.items()), 1):
            if ref in done:
                total += len(tile_rows)
                continue
            heights = tile_heights(ref, tile_rows, cache_dir)
            tile_counts = {LIDAR_SOURCE: 0, OSM_SOURCE: 0}
            for j, r in enumerate(tile_rows):
                r["height"], r["source"] = choose_height(heights[j] if heights else None, r["tags"])
                tile_counts[r["source"]] += 1
            if db:
                _flush(db, tile_rows)
                done.add(ref)
                progress.write_text(json.dumps(sorted(done)))
            for k in counts:
                counts[k] += tile_counts[k]
            total += len(tile_rows)
            print(f"[{i}/{len(groups)}] {ref}: {len(tile_rows)} buildings, "
                  f"{tile_counts[LIDAR_SOURCE]} lidar / {tile_counts[OSM_SOURCE]} osm"
                  f"{'' if heights else ' (no survey)'} (running total {total})", flush=True)
    finally:
        if db:
            db.close()

    print(f"\nTOTAL buildings {'found (dry run)' if dry_run else 'imported'}: {total} "
          f"({counts[LIDAR_SOURCE]} lidar, {counts[OSM_SOURCE]} osm fallback this run)")
    return total


def redo_tiles(pbf_path: str, bbox: tuple[float, float, float, float], refs: list[str], cache_dir: Path) -> int:
    """Re-measures the given tiles of an already-imported chunk and swaps in
    LiDAR heights for rows that got OSM fallbacks (e.g. a tile whose survey
    looked missing on the first run). Updates in place — matched by exact
    footprint — so nothing is deleted or duplicated. Returns rows updated."""
    from sqlalchemy import text

    from src.database import SessionLocal

    cache_dir.mkdir(parents=True, exist_ok=True)
    rows = parse_buildings(pbf_path, bbox)
    project_rows(rows)
    groups = group_by_tile(rows)
    update = text(
        "UPDATE osm_buildings SET height = :height, source = :source "
        "WHERE region = :region AND source = :old_source "
        "AND min_lat BETWEEN :lat_lo AND :lat_hi AND footprint = :footprint"
    )
    db = SessionLocal()
    updated = 0
    try:
        for ref in refs:
            tile_rows = groups.get(ref, [])
            heights = tile_heights(ref, tile_rows, cache_dir) if tile_rows else None
            if heights is None:
                print(f"{ref}: still no survey, left as is")
                continue
            tile_updated = 0
            for r, lidar in zip(tile_rows, heights):
                height, source = choose_height(lidar, r["tags"])
                if source != LIDAR_SOURCE:
                    continue
                tile_updated += db.execute(update, {
                    "height": height, "source": source, "region": REGION, "old_source": OSM_SOURCE,
                    # min_lat is a single-precision FLOAT in MySQL; the
                    # window only narrows the index scan, footprint decides.
                    "lat_lo": r["min_lat"] - 1e-4, "lat_hi": r["min_lat"] + 1e-4,
                    "footprint": json.dumps(r["footprint"]),
                }).rowcount
            db.commit()
            updated += tile_updated
            print(f"{ref}: {tile_updated} of {len(tile_rows)} buildings now have LiDAR heights", flush=True)
    finally:
        db.close()
    return updated


if __name__ == "__main__":
    import pyproj

    parser = argparse.ArgumentParser()
    parser.add_argument("pbf_path", help="Greater London .osm.pbf extract")
    parser.add_argument("--bbox", required=True, help="s,w,n,e — import only this chunk")
    parser.add_argument("--dry-run", action="store_true", help="download + measure, report counts only, no DB writes")
    parser.add_argument("--cache-dir", type=Path, default=DEFAULT_CACHE_DIR)
    parser.add_argument("--redo-tiles", help="comma-separated tile refs (e.g. TQ3575) of an already-imported "
                                             "chunk to re-measure, updating OSM-fallback heights in place")
    args = parser.parse_args()

    # Lets pyproj fetch the OSTN15 grid (cdn.proj.org) so WGS84 -> BNG is
    # accurate to centimetres rather than metres; refuse to run without it.
    pyproj.network.set_network_enabled(True)
    _to_bng().transform(-0.1276, 51.5072)
    used = _to_bng().get_last_used_operation()
    grids = [g.short_name for op in (used.operations or [used]) for g in op.grids]
    if not any("OSTN15" in g for g in grids):
        sys.exit(f"OSTN15 grid unavailable (used {used.description!r}); refusing to import")

    bbox = tuple(float(v) for v in args.bbox.split(","))
    if args.redo_tiles:
        redo_tiles(args.pbf_path, bbox, args.redo_tiles.split(","), args.cache_dir)
    else:
        run_import(args.pbf_path, bbox, args.cache_dir, args.dry_run)
