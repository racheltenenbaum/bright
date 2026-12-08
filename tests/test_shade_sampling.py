"""Routing and /sun/shadow-analyze must measure shade the same way: by sampling
points every SHADE_SAMPLE_SPACING_M along each stretch, not by one point.

Before, routing judged a whole edge by its midpoint and shadow-analyze by ~25
route vertices. A 250m block shaded except for a sunny gap in the middle then
counted as fully sunny to the router, while the analysis (and the app's
colours) disagreed: in production a "sun" route came out less sunny than the
plain shortest one (Vienna, Josefstadt -> Volkstheater: 66% vs 76%)."""
from unittest.mock import patch

import pytest

from src.routing import SHADE_SAMPLE_SPACING_M, build_graph, compute_edge_shading, segment_sample_points

DIRECT_LNG = -74.000
MID_LAT = 40.0015


def _osm():
    # 1 -> 2 directly (~334m due north), or via 3 (~25m east of the midpoint,
    # about 1% longer).
    return {"elements": [
        {"type": "node", "id": 1, "lat": 40.0000, "lon": DIRECT_LNG},
        {"type": "node", "id": 2, "lat": 40.0030, "lon": DIRECT_LNG},
        {"type": "node", "id": 3, "lat": MID_LAT, "lon": -73.9997},
        {"type": "way", "id": 100, "nodes": [1, 2], "tags": {"highway": "residential"}},
        {"type": "way", "id": 101, "nodes": [1, 3, 2], "tags": {"highway": "residential"}},
    ]}


def _on_direct_street(lng):
    return abs(lng - DIRECT_LNG) < 0.000005


def _near_middle(lat):
    return abs(lat - MID_LAT) < 0.0002  # ~22m either side of the midpoint


def mostly_shaded_but_sunny_midpoint(lat, lng, *_):
    """Direct street: shaded except a ~45m sunny gap at its midpoint.
    Detour: all sunny."""
    return _on_direct_street(lng) and not _near_middle(lat)


def mostly_sunny_but_shaded_midpoint(lat, lng, *_):
    """Direct street: sunny except a ~45m shaded patch at its midpoint.
    Detour: all shaded."""
    return not _on_direct_street(lng) or _near_middle(lat)


# ── sampling ───────────────────────────────────────────────────────────────────

def test_short_segment_is_sampled_at_its_midpoint():
    pts = segment_sample_points(40.0, -74.0, 40.00004, -74.0, length_m=4.5)
    assert pts == [pytest.approx((40.00002, -74.0))]


def test_long_segment_is_sampled_evenly_at_the_spacing():
    length = SHADE_SAMPLE_SPACING_M * 3
    pts = segment_sample_points(40.0, -74.0, 40.0003, -74.0, length_m=length)
    assert len(pts) == 3
    assert [p[0] for p in pts] == pytest.approx([40.00005, 40.00015, 40.00025])


def test_sampling_measures_the_length_itself_when_not_given():
    # ~33m due north -> 4 points at the default spacing
    assert len(segment_sample_points(40.0, -74.0, 40.0003, -74.0)) == 4


def test_edge_shade_fraction_counts_the_whole_edge_not_its_midpoint():
    g = build_graph(_osm())
    with patch("src.routing.is_point_shaded_by_index", side_effect=mostly_shaded_but_sunny_midpoint), \
         patch("src.routing._shadow_polygons_and_index", return_value=([], None)):
        compute_edge_shading(g, [], 45.0, 180.0)
    edge = g.edges[1, 2]
    assert edge["shade_frac"] == pytest.approx(0.86, abs=0.05)
    assert edge["shaded"] is True


# ── routing end to end (one test per preference, per CLAUDE.md) ────────────────

def _route(client, auth_headers, preference, shaded_fn):
    with (
        patch("src.routers.routing.get_sun_position", return_value=(45.0, 180.0)),
        patch("src.routing.fetch_osm_road_network", return_value=_osm()),
        patch("src.routers.routing._fetch_buildings_for_bbox", return_value=[]),
        patch("src.routing.is_point_shaded_by_index", side_effect=shaded_fn),
    ):
        resp = client.post("/sun/optimized-route", json={
            "start": [40.0000, DIRECT_LNG], "end": [40.0030, DIRECT_LNG],
            "datetime": "2026-05-24T14:00:00+00:00", "preference": preference, "max_detour": 30,
        }, headers=auth_headers)
    assert resp.status_code == 200
    return resp.json()["waypoints"]


def _uses_detour(waypoints):
    return any(lng > DIRECT_LNG + 0.0002 for _, lng in waypoints)


def test_sun_route_avoids_a_mostly_shaded_street_with_a_sunny_midpoint(client, auth_headers):
    assert _uses_detour(_route(client, auth_headers, "sun", mostly_shaded_but_sunny_midpoint))


def test_shade_route_avoids_a_mostly_sunny_street_with_a_shaded_midpoint(client, auth_headers):
    assert _uses_detour(_route(client, auth_headers, "shade", mostly_sunny_but_shaded_midpoint))


# ── /sun/shadow-analyze ────────────────────────────────────────────────────────

def _analyze(client, auth_headers, coords, shaded_fn):
    with (
        patch("src.routers.shadow_analyze.get_sun_position", return_value=(45.0, 180.0)),
        patch("src.routers.shadow_analyze._fetch_buildings_for_bbox", return_value=[]),
        patch("src.routers.shadow_analyze.precompute_shadow_polygons", return_value=[]),
        patch("src.routers.shadow_analyze.is_point_shaded_by_index", side_effect=shaded_fn),
    ):
        resp = client.post("/sun/shadow-analyze", json={
            "coordinates": coords, "datetime": "2026-05-24T14:00:00+00:00",
        }, headers=auth_headers)
    assert resp.status_code == 200
    return resp.json()["segments"]


def test_analyze_judges_a_long_segment_by_all_of_it_not_its_first_point(client, auth_headers):
    # Sunny at the start point (and the middle), shaded for most of its length.
    def shaded(lat, lng, *_):
        return not (lat < 40.00002 or _near_middle(lat))

    segs = _analyze(client, auth_headers, [[40.0000, DIRECT_LNG], [40.0030, DIRECT_LNG]], shaded)
    assert segs[0]["shaded"] is True
    assert segs[0]["shaded_fraction"] == pytest.approx(0.85, abs=0.06)


def test_analyze_scores_every_segment_of_a_long_route(client, auth_headers):
    """More than 25 points: every segment gets its own measurement instead of
    copying a neighbour's."""
    coords = [[40.0 + i * 0.0001, DIRECT_LNG] for i in range(60)]

    def shaded(lat, lng, *_):
        return int(round((lat - 40.0) / 0.0001 - 0.5)) % 2 == 1  # alternating segments

    segs = _analyze(client, auth_headers, coords, shaded)
    assert [s["shaded"] for s in segs[:-1]] == [i % 2 == 1 for i in range(59)]
