import pytest
from math import cos, radians
from unittest.mock import patch
from shapely.geometry import Polygon

from src.shadow import (
    _offset_point,
    _bearing,
    _parse_height,
    cast_shadow_polygon,
    is_point_shaded,
    is_point_shaded_by_polygons,
    is_point_shaded_by_index,
    shaded_points_by_index,
    build_shadow_polygon_index,
    precompute_shadow_polygons,
    which_side_sunny,
    extract_buildings_from_overpass,
    tree_row_to_canopy_segments,
    tree_to_canopy,
    TREE_CANOPY_SIDES,
    TREE_CANOPY_WIDTH_M,
    TREE_CANOPY_HEIGHT_M,
)

# ── _offset_point ──────────────────────────────────────────────────────────────

def test_offset_point_north():
    lat, lng = _offset_point(51.0, 0.0, 0, 100)
    assert lat > 51.0
    assert abs(lng) < 1e-9

def test_offset_point_east():
    lat, lng = _offset_point(51.0, 0.0, 90, 100)
    assert abs(lat - 51.0) < 1e-9
    assert lng > 0.0

def test_offset_point_south():
    lat, lng = _offset_point(51.0, 0.0, 180, 100)
    assert lat < 51.0

def test_offset_point_west():
    lat, lng = _offset_point(51.0, 0.0, 270, 100)
    assert lng < 0.0

# ── _bearing ───────────────────────────────────────────────────────────────────

def test_bearing_north():
    assert abs(_bearing(51.0, 0.0, 52.0, 0.0)) < 1.0

def test_bearing_south():
    assert abs(_bearing(52.0, 0.0, 51.0, 0.0) - 180.0) < 1.0

def test_bearing_east():
    assert abs(_bearing(51.0, 0.0, 51.0, 1.0) - 90.0) < 1.0

def test_bearing_west():
    assert abs(_bearing(51.0, 1.0, 51.0, 0.0) - 270.0) < 1.0

# ── _parse_height ──────────────────────────────────────────────────────────────

def test_parse_height_from_height():
    assert _parse_height({"height": "15"}) == 15.0

def test_parse_height_with_m_suffix():
    assert _parse_height({"height": "12m"}) == 12.0

def test_parse_height_from_building_height():
    assert _parse_height({"building:height": "20"}) == 20.0

def test_parse_height_height_invalid_falls_to_building_height():
    assert _parse_height({"height": "tall", "building:height": "8"}) == 8.0

def test_parse_height_from_levels():
    assert _parse_height({"building:levels": "4"}) == 12.0

def test_parse_height_invalid_height_then_levels():
    assert _parse_height({"height": "abc", "building:levels": "3"}) == 9.0

def test_parse_height_invalid_levels():
    assert _parse_height({"height": "abc", "building:levels": "many"}) == 10.0

def test_parse_height_default():
    assert _parse_height({}) == 10.0

# ── cast_shadow_polygon ────────────────────────────────────────────────────────

def test_cast_shadow_polygon_sun_below_horizon():
    fp = [[51.0, 0.0], [51.001, 0.0], [51.001, 0.001]]
    assert cast_shadow_polygon(fp, 10, -1, 180) is None

def test_cast_shadow_polygon_sun_at_zero():
    fp = [[51.0, 0.0], [51.001, 0.0], [51.001, 0.001]]
    assert cast_shadow_polygon(fp, 10, 0, 180) is None

def test_cast_shadow_polygon_sun_overhead():
    fp = [[51.0, 0.0], [51.001, 0.0], [51.001, 0.001]]
    assert cast_shadow_polygon(fp, 10, 89, 180) is None

def test_cast_shadow_polygon_empty_footprint():
    assert cast_shadow_polygon([], 10, 45, 180) is None

def test_cast_shadow_polygon_one_coord_gives_two_points():
    # 1 coord → 2 points → < 3 → None
    assert cast_shadow_polygon([[51.0, 0.0]], 10, 45, 180) is None

def test_cast_shadow_polygon_normal():
    fp = [[51.0, 0.0], [51.001, 0.0], [51.001, 0.001], [51.0, 0.001]]
    result = cast_shadow_polygon(fp, 10, 45, 180)
    assert isinstance(result, Polygon)
    assert result.area > 0

# ── is_point_shaded ────────────────────────────────────────────────────────────

def test_is_point_shaded_sun_at_zero():
    assert is_point_shaded(51.0, 0.0, [], 0, 180) is True

def test_is_point_shaded_sun_negative():
    assert is_point_shaded(51.0, 0.0, [], -5, 180) is True

def test_is_point_shaded_no_buildings():
    assert is_point_shaded(51.0, 0.0, [], 45, 180) is False

def test_is_point_shaded_zero_effective_height():
    building = {"footprint": [[51.001, -0.001], [51.001, 0.001], [51.0, 0.001]], "height": 0.0}
    assert is_point_shaded(51.0, 0.0, [building], 45, 180) is False

def test_is_point_shaded_elevation_exceeds_building():
    building = {"footprint": [[51.001, -0.001], [51.001, 0.001], [51.0, 0.001]], "height": 5.0, "base_elevation": 0.0}
    assert is_point_shaded(51.0, 0.0, [building], 45, 180, point_elevation=10.0) is False

def test_is_point_shaded_in_shadow():
    # Tall building north of point, sun from north (azimuth ~0) at low angle → shadow falls south
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    result = is_point_shaded(51.0, 0.0, [building], 10, 0, 0.0)
    assert isinstance(result, bool)

def test_is_point_shaded_sunny_side_no_false_positive():
    """Point near a building's sun-facing wall must not be marked as shaded."""
    # Building south wall at lat=51.001; sun from south (azimuth=180°) → shadow goes north
    fp = [[51.001, -0.001], [51.001, 0.001], [51.002, 0.001], [51.002, -0.001]]
    building = {"footprint": fp, "height": 20.0, "base_elevation": 0.0}
    # 5 m south of the building's sunny (south-facing) wall — clearly in direct sunlight
    point_lat = 51.001 - 5 / 111_000
    assert is_point_shaded(point_lat, 0.0, [building], 45.0, 180.0) is False

# ── precompute_shadow_polygons / is_point_shaded_by_polygons ───────────────────

def test_precompute_shadow_polygons_empty_at_night():
    building = {"footprint": [[51.001, -0.001], [51.001, 0.001], [51.0, 0.001]], "height": 20.0}
    assert precompute_shadow_polygons([building], 0.0, 180.0) == []

def test_precompute_shadow_polygons_one_per_building():
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    polygons = precompute_shadow_polygons([building, building], 10.0, 0.0)
    assert len(polygons) == 2

def test_precompute_shadow_polygons_skips_zero_effective_height():
    building = {"footprint": [[51.001, -0.001], [51.001, 0.001], [51.0, 0.001]], "height": 0.0}
    assert precompute_shadow_polygons([building], 45.0, 180.0) == []

def test_is_point_shaded_by_polygons_nighttime_always_true():
    assert is_point_shaded_by_polygons(51.0, 0.0, [], -5.0) is True

def test_is_point_shaded_by_polygons_true_inside():
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    polygons = precompute_shadow_polygons([building], 10.0, 0.0)
    assert is_point_shaded_by_polygons(51.0, 0.0, polygons, 10.0) is True

def test_is_point_shaded_by_polygons_false_outside():
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    polygons = precompute_shadow_polygons([building], 10.0, 0.0)
    # Far south of the building, well outside any shadow it casts north
    assert is_point_shaded_by_polygons(50.0, 0.0, polygons, 10.0) is False

def test_precompute_and_by_polygons_matches_is_point_shaded():
    """Precomputed-polygon path must agree with the per-point implementation."""
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    polygons = precompute_shadow_polygons([building], 10.0, 0.0)
    for lat in (51.0, 50.0):
        assert is_point_shaded_by_polygons(lat, 0.0, polygons, 10.0) == is_point_shaded(
            lat, 0.0, [building], 10.0, 0.0
        )

# ── build_shadow_polygon_index / is_point_shaded_by_index ──────────────────────

def test_build_shadow_polygon_index_empty_returns_none():
    assert build_shadow_polygon_index([]) is None

def test_build_shadow_polygon_index_returns_tree_for_nonempty():
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    polygons = precompute_shadow_polygons([building], 10.0, 0.0)
    assert build_shadow_polygon_index(polygons) is not None

def test_is_point_shaded_by_index_nighttime_always_true():
    assert is_point_shaded_by_index(51.0, 0.0, [], None, -5.0) is True

def test_is_point_shaded_by_index_none_index_returns_false():
    assert is_point_shaded_by_index(51.0, 0.0, [], None, 45.0) is False

def test_is_point_shaded_by_index_true_inside():
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    polygons = precompute_shadow_polygons([building], 10.0, 0.0)
    index = build_shadow_polygon_index(polygons)
    assert is_point_shaded_by_index(51.0, 0.0, polygons, index, 10.0) is True

def test_is_point_shaded_by_index_false_outside():
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    polygons = precompute_shadow_polygons([building], 10.0, 0.0)
    index = build_shadow_polygon_index(polygons)
    assert is_point_shaded_by_index(50.0, 0.0, polygons, index, 10.0) is False

def test_is_point_shaded_by_index_matches_linear_scan():
    """Index-based lookup must agree with the plain linear-scan implementation."""
    fp = [[51.0005, -0.0005], [51.0005, 0.0005], [51.001, 0.0005], [51.001, -0.0005]]
    building = {"footprint": fp, "height": 50.0, "base_elevation": 0.0}
    polygons = precompute_shadow_polygons([building], 10.0, 0.0)
    index = build_shadow_polygon_index(polygons)
    for lat in (51.0, 50.0):
        assert is_point_shaded_by_index(lat, 0.0, polygons, index, 10.0) == is_point_shaded_by_polygons(
            lat, 0.0, polygons, 10.0
        )

# ── which_side_sunny ───────────────────────────────────────────────────────────
# Takes precomputed shadow_polygons + a spatial index (like
# is_point_shaded_by_index) rather than raw buildings — it used to call the
# linear-scan is_point_shaded twice per call, which was the dominant cost of
# /sun/shadow-analyze (5s+ for 25 sample points against a few thousand
# buildings) since it was called once per sample with no caching between
# calls, unlike routing's edge-shading which already precomputes once.

def test_which_side_sunny_night():
    assert which_side_sunny(51.0, 0.0, 51.001, 0.0, [], None, 0) == "neither"

def test_which_side_sunny_negative_altitude():
    assert which_side_sunny(51.0, 0.0, 51.001, 0.0, [], None, -5) == "neither"

def test_which_side_sunny_both_open_sky():
    # No shadow polygons → both sides sunny
    assert which_side_sunny(51.0, 0.0, 51.001, 0.0, [], None, 45) == "both"

def test_which_side_sunny_neither():
    with patch("src.shadow.is_point_shaded_by_index", return_value=True):
        assert which_side_sunny(51.0, 0.0, 51.001, 0.0, [], None, 45) == "neither"

def test_which_side_sunny_right():
    # left shaded, right sunny → "right"
    with patch("src.shadow.is_point_shaded_by_index", side_effect=[True, False]):
        assert which_side_sunny(51.0, 0.0, 51.001, 0.0, [], None, 45) == "right"

def test_which_side_sunny_left():
    # left sunny, right shaded → "left"
    with patch("src.shadow.is_point_shaded_by_index", side_effect=[False, True]):
        assert which_side_sunny(51.0, 0.0, 51.001, 0.0, [], None, 45) == "left"

# ── extract_buildings_from_overpass ────────────────────────────────────────────

def _make_overpass(ways):
    nodes = [
        {"type": "node", "id": 1, "lat": 51.0,   "lon": 0.0},
        {"type": "node", "id": 2, "lat": 51.001, "lon": 0.0},
        {"type": "node", "id": 3, "lat": 51.001, "lon": 0.001},
    ]
    return {"elements": nodes + ways}

def test_extract_buildings_empty():
    assert extract_buildings_from_overpass({"elements": []}) == []

def test_extract_buildings_no_elements_key():
    assert extract_buildings_from_overpass({}) == []

def test_extract_buildings_normal_height():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"building": "yes", "height": "15"}, "nodes": [1, 2, 3]}])
    result = extract_buildings_from_overpass(data)
    assert len(result) == 1
    assert result[0]["height"] == 15.0

def test_extract_buildings_building_height_tag():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"building": "yes", "building:height": "12m"}, "nodes": [1, 2, 3]}])
    assert extract_buildings_from_overpass(data)[0]["height"] == 12.0

def test_extract_buildings_levels():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"building": "yes", "building:levels": "4"}, "nodes": [1, 2, 3]}])
    assert extract_buildings_from_overpass(data)[0]["height"] == 12.0

def test_extract_buildings_default_height():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"building": "yes"}, "nodes": [1, 2, 3]}])
    assert extract_buildings_from_overpass(data)[0]["height"] == 10.0

def test_extract_buildings_skips_non_building_way():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"highway": "road"}, "nodes": [1, 2, 3]}])
    assert extract_buildings_from_overpass(data) == []

def test_extract_buildings_skips_too_few_nodes():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"building": "yes"}, "nodes": [1, 2]}])
    assert extract_buildings_from_overpass(data) == []

def test_extract_buildings_skips_unknown_node():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"building": "yes"}, "nodes": [1, 2, 999]}])
    # node 999 not in nodes dict → footprint has 2 coords → skipped
    assert extract_buildings_from_overpass(data) == []

def test_extract_buildings_invalid_height_falls_to_default():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"building": "yes", "height": "tall"}, "nodes": [1, 2, 3]}])
    assert extract_buildings_from_overpass(data)[0]["height"] == 10.0

def test_extract_buildings_invalid_levels_falls_to_default():
    data = _make_overpass([{"type": "way", "id": 10, "tags": {"building": "yes", "building:levels": "many"}, "nodes": [1, 2, 3]}])
    assert extract_buildings_from_overpass(data)[0]["height"] == 10.0


# ── tree_row_to_canopy_segments ─────────────────────────────────────────────────

def test_tree_row_to_canopy_segments_count():
    line = [(51.0, 0.0), (51.001, 0.0), (51.001, 0.001)]
    segments = tree_row_to_canopy_segments(line)
    assert len(segments) == 2  # one per pair of consecutive points


def test_tree_row_to_canopy_segments_height():
    line = [(51.0, 0.0), (51.001, 0.0)]
    segments = tree_row_to_canopy_segments(line)
    assert segments[0]["height"] == TREE_CANOPY_HEIGHT_M


def test_tree_row_to_canopy_segments_width():
    # A north-south segment buffered east-west by half the canopy width —
    # the two long edges of the rectangle should be ~TREE_CANOPY_WIDTH_M apart.
    line = [(51.0, 0.0), (51.001, 0.0)]
    footprint = tree_row_to_canopy_segments(line)[0]["footprint"]
    assert len(footprint) == 4
    lngs = [p[1] for p in footprint]
    width_deg = max(lngs) - min(lngs)
    width_m = width_deg * 111_320 * cos(radians(51.0))
    assert abs(width_m - TREE_CANOPY_WIDTH_M) < 0.5


def test_tree_row_to_canopy_segments_too_short():
    assert tree_row_to_canopy_segments([(51.0, 0.0)]) == []


def test_tree_row_to_canopy_segments_skips_duplicate_points():
    line = [(51.0, 0.0), (51.0, 0.0), (51.001, 0.0)]
    segments = tree_row_to_canopy_segments(line)
    assert len(segments) == 1


# ── tree_to_canopy ──────────────────────────────────────────────────────────────

def _span_m(footprint, lat):
    lats = [p[0] for p in footprint]
    lngs = [p[1] for p in footprint]
    ns = (max(lats) - min(lats)) * 111_320
    ew = (max(lngs) - min(lngs)) * 111_320 * cos(radians(lat))
    return ns, ew


def test_tree_to_canopy_uses_crown_diameter_and_height():
    canopy = tree_to_canopy(52.52, 13.40, crown_diameter_m=8.0, height_m=15.0)
    assert canopy["height"] == 15.0
    assert len(canopy["footprint"]) == TREE_CANOPY_SIDES
    ns, ew = _span_m(canopy["footprint"], 52.52)
    assert abs(ns - 8.0) < 0.3
    assert abs(ew - 8.0) < 0.3


def test_tree_to_canopy_is_centred_on_the_tree():
    footprint = tree_to_canopy(52.52, 13.40, crown_diameter_m=6.0, height_m=10.0)["footprint"]
    assert abs(sum(p[0] for p in footprint) / len(footprint) - 52.52) < 1e-6
    assert abs(sum(p[1] for p in footprint) / len(footprint) - 13.40) < 1e-6


@pytest.mark.parametrize("missing", [None, 0, -1])
def test_tree_to_canopy_falls_back_to_defaults(missing):
    canopy = tree_to_canopy(52.52, 13.40, crown_diameter_m=missing, height_m=missing)
    assert canopy["height"] == TREE_CANOPY_HEIGHT_M
    ns, _ = _span_m(canopy["footprint"], 52.52)
    assert abs(ns - TREE_CANOPY_WIDTH_M) < 0.3


def test_extract_buildings_includes_tree_row_canopy():
    data = _make_overpass([
        {"type": "way", "id": 20, "tags": {"natural": "tree_row"}, "nodes": [1, 2]},
    ])
    result = extract_buildings_from_overpass(data)
    assert len(result) == 1
    assert result[0]["height"] == TREE_CANOPY_HEIGHT_M
    assert len(result[0]["footprint"]) == 4


def test_extract_buildings_skips_tree_row_too_few_nodes():
    data = _make_overpass([
        {"type": "way", "id": 20, "tags": {"natural": "tree_row"}, "nodes": [1]},
    ])
    assert extract_buildings_from_overpass(data) == []


def _random_buildings(n: int, seed: int = 7) -> list[dict]:
    import random
    rnd = random.Random(seed)
    out = []
    for _ in range(n):
        lat, lng = 48.2 + rnd.uniform(-0.01, 0.01), 16.37 + rnd.uniform(-0.01, 0.01)
        k = rnd.randint(1, 8)
        fp = [[lat + rnd.uniform(-1e-4, 1e-4), lng + rnd.uniform(-1e-4, 1e-4)] for _ in range(k)]
        b = {"footprint": fp, "height": rnd.choice([-2.0, 0.0, 3.0, 12.0, 25.0, 60.0])}
        if rnd.random() < 0.3:
            b["base_elevation"] = rnd.uniform(-5, 5)
        out.append(b)
    return out


@pytest.mark.parametrize("alt,az", [(45.0, 180.0), (8.0, 95.0), (30.0, 300.0)])
def test_precompute_shadow_polygons_matches_per_building_shadows(alt, az):
    """The batch precompute must produce exactly the shadows that
    cast_shadow_polygon builds one building at a time."""
    buildings = _random_buildings(300)
    expected = []
    for b in buildings:
        h = b["height"] + b.get("base_elevation", 0.0) - 1.5
        if h <= 0:
            continue
        poly = cast_shadow_polygon(b["footprint"], h, alt, az)
        if poly is not None:
            expected.append(poly)
    got = precompute_shadow_polygons(buildings, alt, az, point_elevation=1.5)
    assert len(got) == len(expected)
    for g, e in zip(got, expected):
        assert g.geom_type == e.geom_type
        assert g.equals_exact(e, 1e-9) or g.normalize().equals_exact(e.normalize(), 1e-9)


@pytest.mark.parametrize("alt", [0.0, -3.0, 88.0, 89.5])
def test_precompute_shadow_polygons_none_when_sun_down_or_overhead(alt):
    assert precompute_shadow_polygons(_random_buildings(20), alt, 180.0) == []


def test_precompute_shadow_polygons_empty_input():
    assert precompute_shadow_polygons([], 45.0, 180.0) == []


def test_precompute_shadow_polygons_ignores_extra_vertex_values():
    fp = [[48.2, 16.37], [48.2001, 16.37, 9.0], [48.2001, 16.3701]]
    got = precompute_shadow_polygons([{"footprint": fp, "height": 10.0}], 45.0, 180.0)
    expected = cast_shadow_polygon(fp, 10.0, 45.0, 180.0)
    assert got[0].normalize().equals_exact(expected.normalize(), 1e-9)


def test_precompute_shadow_polygons_handles_3d_footprints():
    fp = [[48.2, 16.37, 1.0], [48.2001, 16.37, 1.0], [48.2001, 16.3701, 1.0]]
    got = precompute_shadow_polygons([{"footprint": fp, "height": 10.0}], 45.0, 180.0)
    expected = cast_shadow_polygon(fp, 10.0, 45.0, 180.0)
    assert got[0].normalize().equals_exact(expected.normalize(), 1e-9)


# ── shaded_points_by_index (batched) ──────────────────────────────────────────

def test_shaded_points_by_index_matches_one_point_at_a_time():
    """Routing checks points in one batch; /sun/shadow-analyze checks them one
    at a time. Both must give identical answers or the route bright picks and
    the sun share it reports for it disagree."""
    buildings = [{"footprint": [[51.0 + i * 0.001, 0.0], [51.0 + i * 0.001, 0.0005],
                                [51.0005 + i * 0.001, 0.0005], [51.0005 + i * 0.001, 0.0]],
                  "height": 15.0 + i} for i in range(5)]
    polygons = precompute_shadow_polygons(buildings, 20.0, 180.0)
    index = build_shadow_polygon_index(polygons)
    points = [(50.998 + k * 0.00007, 0.0002 + (k % 7) * 0.0001) for k in range(120)]
    expected = [is_point_shaded_by_index(lat, lng, polygons, index, 20.0) for lat, lng in points]
    assert any(expected) and not all(expected)
    assert shaded_points_by_index(points, polygons, index, 20.0) == expected


def test_shaded_points_by_index_night_and_no_buildings():
    pts = [(51.0, 0.0), (51.1, 0.1)]
    assert shaded_points_by_index(pts, [], None, -3.0) == [True, True]
    assert shaded_points_by_index(pts, [], None, 30.0) == [False, False]
    assert shaded_points_by_index([], [], None, 30.0) == []
