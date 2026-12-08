"""Not part of the src/ coverage gate (scripts/ is one-off bulk-import
tooling) — but London's heights come from laser-scan rasters matched to OSM
footprints, so a wrong grid reference, a misplaced footprint or a bad
fallback would silently give whole districts wrong shadows.
"""
import io
import json
import sys
import zipfile
from pathlib import Path
from unittest.mock import MagicMock, patch

import numpy as np
import pytest
import requests
from affine import Affine

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scripts.import_london_buildings import (
    LIDAR_SOURCE,
    MIN_LIDAR_HEIGHT_M,
    NOT_FOUND_ATTEMPTS,
    OSM_SOURCE,
    choose_height,
    download_tile,
    group_by_tile,
    lidar_heights,
    parse_buildings,
    redo_tiles,
    run_import,
    tile_ref,
    tile_url,
)

NODATA = -3.4028234663852886e38


# --- grid references -------------------------------------------------------

@pytest.mark.parametrize("e, n, ref", [
    (530000, 180000, "TQ3080"),   # Westminster: the tile's own SW corner
    (532100, 183000, "TQ3080"),   # anywhere inside the same 5km tile
    (533000, 187000, "TQ3085"),   # northern half of TQ38
    (536000, 181000, "TQ3580"),   # eastern half of TQ38
    (499000, 180000, "SU9580"),   # west of the TQ square (Slough)
    (510000, 201000, "TL1000"),   # north of the TQ square
])
def test_tile_ref_names_the_5km_tile(e, n, ref):
    assert tile_ref(e, n) == ref


def test_tile_url():
    assert tile_url("lidar_composite_dtm", "TQ3080") == (
        "https://environment.data.gov.uk/tiles/collections/survey/lidar_composite_dtm/2022/1/TQ3080"
    )


# --- OSM footprints --------------------------------------------------------

def _osm(body: str) -> str:
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6" generator="test">{body}</osm>"""


def _square_nodes(start_id: int, lat: float, lng: float, size: float = 0.0002) -> str:
    pts = [(lat, lng), (lat, lng + size), (lat + size, lng + size), (lat + size, lng)]
    return "".join(
        f'<node id="{start_id + i}" version="1" lat="{la}" lon="{lo}"/>'
        for i, (la, lo) in enumerate(pts)
    )


def _closed_way(way_id: int, first_node: int, tags: str = "") -> str:
    refs = "".join(f'<nd ref="{first_node + i}"/>' for i in range(4)) + f'<nd ref="{first_node}"/>'
    return f'<way id="{way_id}" version="1">{refs}{tags}</way>'


def _write(tmp_path, body: str) -> str:
    path = tmp_path / "test.osm"
    path.write_text(_osm(body))
    return str(path)


def test_parse_buildings_keeps_building_ways_and_their_tags(tmp_path):
    path = _write(tmp_path, (
        _square_nodes(1, 51.5000, -0.1300)
        + _square_nodes(11, 51.5010, -0.1300)
        + _closed_way(100, 1, '<tag k="building" v="yes"/><tag k="building:levels" v="4"/>')
        + _closed_way(101, 11, '<tag k="leisure" v="park"/>')
    ))
    rows = parse_buildings(path, bbox=(51.4, -0.2, 51.6, 0.0))
    assert len(rows) == 1
    assert rows[0]["tags"] == {"building": "yes", "building:levels": "4"}
    assert len(rows[0]["footprint"]) >= 4
    assert rows[0]["min_lat"] == pytest.approx(51.5000)
    assert rows[0]["max_lng"] == pytest.approx(-0.1298)


def test_parse_buildings_includes_multipolygon_buildings(tmp_path):
    # Large London buildings (courtyard blocks, stations) are often
    # multipolygon relations rather than closed ways; each outer ring is kept.
    path = _write(tmp_path, (
        _square_nodes(1, 51.5000, -0.1300)
        + _closed_way(100, 1)
        + '<relation id="200" version="1"><member type="way" ref="100" role="outer"/>'
          '<tag k="type" v="multipolygon"/><tag k="building" v="office"/></relation>'
    ))
    rows = parse_buildings(path, bbox=(51.4, -0.2, 51.6, 0.0))
    assert len(rows) == 1
    assert rows[0]["tags"]["building"] == "office"


def test_parse_buildings_assigns_by_centroid_so_chunks_never_overlap(tmp_path):
    # The square straddles 51.5001N; it belongs to whichever chunk holds its
    # centroid (51.5001N), never both.
    path = _write(tmp_path, _square_nodes(1, 51.5000, -0.1300) + _closed_way(100, 1, '<tag k="building" v="yes"/>'))
    south = parse_buildings(path, bbox=(51.4, -0.2, 51.50005, 0.0))
    north = parse_buildings(path, bbox=(51.50005, -0.2, 51.6, 0.0))
    assert len(south) == 0
    assert len(north) == 1


# --- heights from the rasters ----------------------------------------------

def _rasters(size: int = 20):
    # 1m pixels; top-left at (530000, 180020) in British National Grid.
    transform = Affine(1.0, 0.0, 530000.0, 0.0, -1.0, 180000.0 + size)
    dtm = np.full((size, size), 10.0, dtype=np.float32)
    dsm = dtm.copy()
    return dsm, dtm, transform


def _bng_square(x0: float, y0: float, side: float) -> list[tuple[float, float]]:
    return [(x0, y0), (x0 + side, y0), (x0 + side, y0 + side), (x0, y0 + side)]


def test_lidar_heights_measures_roof_above_ground():
    dsm, dtm, transform = _rasters()
    # Building covering pixel rows 5-9, cols 5-9 (x 530005-530010, y 180010-180015).
    dsm[5:10, 5:10] = 25.0
    heights = lidar_heights([_bng_square(530005, 180010, 5)], dsm, dtm, transform, NODATA)
    assert heights == [pytest.approx(15.0)]


def test_lidar_heights_ignores_a_single_antenna_pixel():
    dsm, dtm, transform = _rasters()
    dsm[5:10, 5:10] = 25.0
    dsm[7, 7] = 80.0  # a mast on the roof shouldn't define the building's shadow
    heights = lidar_heights([_bng_square(530005, 180010, 5)], dsm, dtm, transform, NODATA)
    assert heights == [pytest.approx(15.0)]


def test_lidar_heights_none_when_footprint_covers_no_pixel_centre():
    dsm, dtm, transform = _rasters()
    heights = lidar_heights([_bng_square(530005.1, 180010.1, 0.3)], dsm, dtm, transform, NODATA)
    assert heights == [None]


def test_lidar_heights_none_when_footprint_is_outside_the_tile():
    dsm, dtm, transform = _rasters()
    heights = lidar_heights([_bng_square(540000, 190000, 5)], dsm, dtm, transform, NODATA)
    assert heights == [None]


def test_lidar_heights_skips_nodata_pixels():
    dsm, dtm, transform = _rasters()
    dsm[5:10, 5:10] = 25.0
    dsm[5:10, 5:8] = NODATA
    dtm[5:10, 8:10] = NODATA
    # Only the pixels where both rasters have data count — none left here.
    heights = lidar_heights([_bng_square(530005, 180010, 5)], dsm, dtm, transform, NODATA)
    assert heights == [None]


def test_lidar_heights_keeps_overlapping_buildings_separate():
    dsm, dtm, transform = _rasters()
    dsm[2:6, 2:6] = 40.0    # tall block
    dsm[12:16, 12:16] = 16.0  # low block
    heights = lidar_heights(
        [_bng_square(530002, 180014, 4), _bng_square(530012, 180004, 4)],
        dsm, dtm, transform, NODATA,
    )
    assert heights == [pytest.approx(30.0), pytest.approx(6.0)]


def test_choose_height_prefers_lidar():
    assert choose_height(23.4, {"building:levels": "2"}) == (23.4, LIDAR_SOURCE)


def test_choose_height_falls_back_to_osm_when_lidar_is_missing():
    assert choose_height(None, {"building:levels": "4"}) == (12.0, OSM_SOURCE)


def test_choose_height_falls_back_when_lidar_sees_bare_ground():
    # Built after the 2022 survey: the laser scan still shows the empty plot.
    assert choose_height(MIN_LIDAR_HEIGHT_M - 0.1, {}) == (10.0, OSM_SOURCE)


def test_group_by_tile_uses_the_footprint_centroid():
    rows = [
        {"bng": _bng_square(530010, 180010, 5)},   # TQ3080
        {"bng": _bng_square(534998, 180010, 5)},   # centroid at 535000.5 -> TQ3580
    ]
    groups = group_by_tile(rows)
    assert {k: [rows.index(r) for r in v] for k, v in groups.items()} == {"TQ3080": [0], "TQ3580": [1]}


# --- downloads -------------------------------------------------------------

def _zip_bytes(name: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr(name, b"tif")
    return buf.getvalue()


def _resp(status: int, content: bytes = b"") -> MagicMock:
    resp = MagicMock(status_code=status, content=content)
    if status >= 400:
        resp.raise_for_status.side_effect = requests.HTTPError(str(status))
    return resp


def test_download_tile_waits_out_throttling(tmp_path):
    # The tile server answers 403 after ~20 quick requests, for a few minutes.
    with patch("scripts.import_london_buildings.requests.get",
               side_effect=[_resp(403), _resp(200, _zip_bytes("TQ38sw_DTM_1m.tif"))]) as get, \
         patch("scripts.import_london_buildings.time.sleep") as sleep:
        path = download_tile("lidar_composite_dtm", "TQ3080", tmp_path)
    assert get.call_count == 2
    sleep.assert_called_once()
    assert zipfile.ZipFile(path).namelist() == ["TQ38sw_DTM_1m.tif"]


def test_download_tile_returns_none_when_there_is_no_survey(tmp_path):
    with patch("scripts.import_london_buildings.requests.get", return_value=_resp(404)) as get, \
         patch("scripts.import_london_buildings.time.sleep"):
        assert download_tile("lidar_composite_dtm", "TQ3080", tmp_path) is None
    assert get.call_count == NOT_FOUND_ATTEMPTS


def test_download_tile_retries_a_spurious_404(tmp_path):
    # Seen on a full-London run: TQ3575 answered 404 once, then 200 minutes later.
    with patch("scripts.import_london_buildings.requests.get",
               side_effect=[_resp(404), _resp(200, _zip_bytes("TQ37se_DTM_1m.tif"))]), \
         patch("scripts.import_london_buildings.time.sleep"):
        path = download_tile("lidar_composite_dtm", "TQ3575", tmp_path)
    assert path is not None


def test_download_tile_gives_up_after_repeated_throttling(tmp_path):
    with patch("scripts.import_london_buildings.requests.get", return_value=_resp(403)), \
         patch("scripts.import_london_buildings.time.sleep"):
        with pytest.raises(requests.HTTPError):
            download_tile("lidar_composite_dtm", "TQ3080", tmp_path)


# --- end to end ------------------------------------------------------------

def test_run_import_writes_lidar_and_fallback_heights(tmp_path, db):
    from src.models import OsmBuilding

    # Two buildings near Westminster: one the raster covers, one it doesn't
    # (its tile has no survey), which keeps its OSM floor-count height.
    path = _write(tmp_path, (
        _square_nodes(1, 51.5000, -0.1300)
        + _square_nodes(11, 51.4000, -0.3000)
        + _closed_way(100, 1, '<tag k="building" v="yes"/>')
        + _closed_way(101, 11, '<tag k="building" v="yes"/><tag k="building:levels" v="3"/>')
    ))

    with patch("scripts.import_london_buildings.tile_heights", side_effect=lambda ref, rows, d: (
        [31.5] * len(rows) if any(abs(r["min_lat"] - 51.5) < 0.01 for r in rows) else None
    )):
        total = run_import(path, (51.3, -0.5, 51.7, 0.3), tmp_path, dry_run=False)

    assert total == 2
    rows = {round(b.min_lat, 1): b for b in db.query(OsmBuilding).all()}
    assert rows[51.5].height == pytest.approx(31.5)
    assert rows[51.5].source == LIDAR_SOURCE
    assert rows[51.4].height == pytest.approx(9.0)
    assert rows[51.4].source == OSM_SOURCE
    assert all(b.region == "london" for b in rows.values())
    assert json.loads(rows[51.5].footprint)[0] == pytest.approx([51.5, -0.13])


def test_run_import_dry_run_writes_nothing(tmp_path, db):
    from src.models import OsmBuilding

    path = _write(tmp_path, _square_nodes(1, 51.5000, -0.1300) + _closed_way(100, 1, '<tag k="building" v="yes"/>'))
    with patch("scripts.import_london_buildings.tile_heights", return_value=None):
        assert run_import(path, (51.3, -0.5, 51.7, 0.3), tmp_path, dry_run=True) == 1
    assert db.query(OsmBuilding).count() == 0


def test_run_import_resumes_after_a_failed_tile_without_duplicates(tmp_path, db):
    from src.models import OsmBuilding

    # Two buildings in different tiles; the second tile's download dies the
    # first time (e.g. connection dropped mid-run).
    path = _write(tmp_path, (
        _square_nodes(1, 51.5000, -0.1300)
        + _square_nodes(11, 51.4000, -0.3000)
        + _closed_way(100, 1, '<tag k="building" v="yes"/>')
        + _closed_way(101, 11, '<tag k="building" v="yes"/>')
    ))
    calls = []

    def flaky(ref, rows, cache_dir):
        calls.append(ref)
        if len(calls) == 2:
            raise requests.ConnectionError("dropped")
        return [20.0] * len(rows)

    bbox = (51.3, -0.5, 51.7, 0.3)
    with patch("scripts.import_london_buildings.tile_heights", side_effect=flaky):
        with pytest.raises(requests.ConnectionError):
            run_import(path, bbox, tmp_path, dry_run=False)
        assert db.query(OsmBuilding).count() == 1
        assert run_import(path, bbox, tmp_path, dry_run=False) == 2

    assert db.query(OsmBuilding).count() == 2
    assert calls[2:] == [calls[1]]  # only the failed tile was fetched again


def test_redo_tiles_replaces_fallback_heights_in_place(tmp_path, db):
    from src.models import OsmBuilding

    # First run: TQ2975's survey looked missing, so both buildings got OSM
    # heights. A building elsewhere (TQ1065) must be left alone.
    path = _write(tmp_path, (
        _square_nodes(1, 51.5000, -0.1300)
        + _square_nodes(11, 51.5001, -0.1300, size=0.00005)
        + _square_nodes(21, 51.4000, -0.3000)
        + _closed_way(100, 1, '<tag k="building" v="yes"/>')
        + _closed_way(101, 11, '<tag k="building" v="yes"/>')
        + _closed_way(102, 21, '<tag k="building" v="yes"/>')
    ))
    bbox = (51.3, -0.5, 51.7, 0.3)
    with patch("scripts.import_london_buildings.tile_heights", return_value=None):
        run_import(path, bbox, tmp_path, dry_run=False)
    db.add(OsmBuilding(region="vienna", source="osm", min_lat=51.5, max_lat=51.5002,
                       min_lng=-0.13, max_lng=-0.1298, footprint="[]", height=10.0))
    db.commit()

    refs = sorted(group_by_tile(_projected(path, bbox)))
    central = next(r for r in refs if r.startswith("TQ2"))
    with patch("scripts.import_london_buildings.tile_heights", return_value=[25.0, None]):
        assert redo_tiles(path, bbox, [central], tmp_path) == 1

    rows = {(b.region, round(b.min_lat, 4)): b for b in db.query(OsmBuilding).all()}
    assert db.query(OsmBuilding).count() == 4
    assert rows[("london", 51.5)].height == pytest.approx(25.0)
    assert rows[("london", 51.5)].source == LIDAR_SOURCE
    assert rows[("london", 51.5001)].source == OSM_SOURCE  # still no usable pixels
    assert rows[("london", 51.4)].source == OSM_SOURCE     # other tile untouched
    assert rows[("vienna", 51.5)].height == pytest.approx(10.0)


def _projected(path, bbox):
    from scripts.import_london_buildings import parse_buildings, project_rows

    rows = parse_buildings(path, bbox)
    project_rows(rows)
    return rows
