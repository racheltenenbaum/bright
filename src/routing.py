import json
import logging
import math
import os
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import timedelta

import networkx as nx
import requests

from src.database import SessionLocal
from src.models import OsmRoad
from src.regions import region_for_bbox
from src.shadow import (
    is_point_shaded,
    is_point_shaded_by_polygons,
    shaded_points_by_index,
    build_shadow_polygon_index,
    precompute_shadow_polygons,
)

logger = logging.getLogger(__name__)

OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.openstreetmap.ru/api/interpreter",
]
# How much extra weight an "unwanted" edge (shaded, for sun preference;
# unshaded, for shade) gets in Dijkstra's cost function. 1.5 was too weak in
# practice: reproduced on a real ~830m LA route where a meaningfully more-
# shaded path existed (43% longer) but the optimizer never even tried it —
# at 1.5 it picked the exact same path as plain distance (0% detour
# attempted); raising the penalty step by step showed 2.0 barely moved the
# needle (+1%) and it took 3.0 to actually reach that shaded path, with no
# further change all the way up to 20.0 (the graph's best available shaded
# route is a fixed target, not something an ever-higher penalty keeps
# improving). 4.0 leaves comfortable margin above that observed threshold —
# the separate max-detour accept/reject check below is what actually bounds
# how long a resulting detour is allowed to be, so a higher penalty here
# doesn't risk absurd routes, only whether the optimizer bothers looking.
SUN_PENALTY = 4.0
# Shade routes structurally need a bigger detour than sun routes: at any given
# moment most street edges are unshaded, so avoiding them (shade) requires
# deviating much further than avoiding the shaded minority (sun). Without this,
# shade paths routinely blow the same flat detour cap sun paths comfortably
# clear, and silently collapse to the plain distance path.
SHADE_DETOUR_MULTIPLIER = 2.5
EXCLUDED_HIGHWAY_TYPES = {"motorway", "trunk", "motorway_link", "trunk_link"}
# highway=service covers real minor streets (needed for pedestrian routing
# where no separate sidewalk data exists) but also driveways, parking-lot
# access lanes, drive-throughs, and alleys — car/back-lot maneuvering paths,
# not real through-routes. Including them let the router find unrealistic
# loopy "shortcuts" criss-crossing parking lots (confirmed: 73% of service
# ways near a real reported bad route in East Hollywood, LA were exactly
# these sub-types) or zigzagging staircase paths ducking through back alleys
# between blocks instead of following the direct street (also East
# Hollywood — LA's grid has alleys running through the middle of blocks).
EXCLUDED_SERVICE_SUBTYPES = {"driveway", "parking_aisle", "drive-through", "alley"}

EARTH_RADIUS_M = 6_371_000.0

# L1: in-memory cache. Small on purpose: Railway bills for the memory the
# process holds, and this one used to be unbounded, growing the production
# backend to 2.26 GB. Evicted entries are still in the SQLite L2 cache.
_ROAD_CACHE_MAX_ENTRIES = 5
_road_cache: dict[str, dict] = {}


def _remember_road_network(key: str, data: dict) -> None:
    _road_cache[key] = data
    if len(_road_cache) > _ROAD_CACHE_MAX_ENTRIES:
        del _road_cache[next(iter(_road_cache))]

# L2: SQLite cache (shared DB with building cache)
_CACHE_DB = os.path.join(os.path.dirname(__file__), "../overpass_cache.db")
_SQLITE_LOCK = threading.Lock()


def _init_road_db():
    with _SQLITE_LOCK:
        conn = sqlite3.connect(_CACHE_DB)
        conn.execute(
            "CREATE TABLE IF NOT EXISTS road_cache "
            "(bbox_key TEXT PRIMARY KEY, roads_json TEXT)"
        )
        conn.commit()
        conn.close()


_init_road_db()


def _road_bbox_key(s: float, w: float, n: float, e: float) -> str:
    return f"road:{round(s,3)},{round(w,3)},{round(n,3)},{round(e,3)}"


def _road_sqlite_get(key: str) -> dict | None:
    try:
        conn = sqlite3.connect(_CACHE_DB, check_same_thread=False)
        row = conn.execute(
            "SELECT roads_json FROM road_cache WHERE bbox_key=?", (key,)
        ).fetchone()
        conn.close()
        return json.loads(row[0]) if row else None
    except Exception:
        return None


def _road_sqlite_set(key: str, data: dict) -> None:
    try:
        with _SQLITE_LOCK:
            conn = sqlite3.connect(_CACHE_DB, check_same_thread=False)
            conn.execute(
                "INSERT OR REPLACE INTO road_cache VALUES (?, ?)",
                (key, json.dumps(data)),
            )
            conn.commit()
            conn.close()
    except Exception:
        pass


def _haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    φ1, φ2 = math.radians(lat1), math.radians(lat2)
    dφ = math.radians(lat2 - lat1)
    dλ = math.radians(lng2 - lng1)
    a = math.sin(dφ / 2) ** 2 + math.cos(φ1) * math.cos(φ2) * math.sin(dλ / 2) ** 2
    return EARTH_RADIUS_M * 2 * math.asin(math.sqrt(a))


ROUTE_BBOX_MIN_PADDING_M = 100.0
ROUTE_BBOX_MAX_PADDING_M = 2000.0
ROUTE_BBOX_PADDING_FRACTION = 0.2
# A user's max-detour setting (further multiplied by SHADE_DETOUR_MULTIPLIER
# for shade) only ever decides whether to *accept* a path that's already
# been found over the plain-distance one — it does nothing on its own to
# widen the area that gets searched for a shaded street to route through.
# Raising max detour to 100% changed nothing for a real reported case: the
# bbox stayed the same small size regardless, so if no shaded edge existed
# inside it, none could ever be found no matter how much extra walking the
# user said they'd accept. This weight converts a fraction of the extra
# distance the detour setting allows into extra search-box padding.
ROUTE_BBOX_DETOUR_WEIGHT = 0.5


def route_bbox_padding_m(straight_line_m: float, max_detour_fraction: float = 0.0) -> float:
    """How far to pad a route's start/end bounding box when fetching roads
    and buildings. A fixed 100m pad works for short routes, but a real
    walking path often has to jog sideways to reach a bridge or avoid a
    one-way street — for a multi-km route that detour can be hundreds of
    meters wide, and a too-narrow box then has no road connecting start to
    end at all (start and end resolve to nodes in disconnected components).
    Padding scales with the route's straight-line distance instead of
    staying fixed, clamped so short routes still get a sane minimum and
    very long routes don't balloon the fetched area unboundedly.

    max_detour_fraction (e.g. 0.3 for 30%, already including
    SHADE_DETOUR_MULTIPLIER when relevant) adds further padding
    proportional to the extra distance that detour allowance represents,
    so a higher detour tolerance actually searches a wider area instead of
    only changing whether an already-found path gets accepted.
    """
    detour_allowance_m = straight_line_m * max_detour_fraction
    return min(
        ROUTE_BBOX_MAX_PADDING_M,
        max(
            ROUTE_BBOX_MIN_PADDING_M,
            straight_line_m * ROUTE_BBOX_PADDING_FRACTION + detour_allowance_m * ROUTE_BBOX_DETOUR_WEIGHT,
        ),
    )


def _query_overpass_roads(url: str, query: str, timeout: int | tuple[int, int]) -> dict | None:
    try:
        resp = requests.post(url, data=query, headers={"User-Agent": "bright-app/1.0"}, timeout=timeout)
    except Exception as exc:
        logger.warning("Overpass road request to %s failed: %r", url, exc)
        return None
    if resp.status_code == 200:
        # Overloaded mirrors answer 200 with an HTML error page; that is a
        # failed mirror (try the others), not a reason to crash the request.
        try:
            data = resp.json()
        except ValueError:
            data = None
        if isinstance(data, dict) and data.get("elements") is not None:
            return data
    logger.warning(
        "Overpass road request to %s returned status %s: %s",
        url, resp.status_code, resp.text[:300],
    )
    return None


def fetch_osm_road_network(s: float, w: float, n: float, e: float) -> dict:
    key = _road_bbox_key(s, w, n, e)

    if key in _road_cache:
        return _road_cache[key]

    cached = _road_sqlite_get(key)
    if cached is not None:
        _remember_road_network(key, cached)
        return cached

    query = (
        f'[out:json][timeout:45][maxsize:8388608];'
        f'(way["highway"~"^(footway|path|pedestrian|living_street|residential|'
        f'service|unclassified|tertiary|secondary|primary|cycleway|steps|track)$"]'
        f'({s},{w},{n},{e}););out body;>;out skel qt;'
    )

    # Mirrors are raced concurrently, not tried one at a time — a dense urban
    # area can make a single mirror take the full timeout, and retrying the
    # rest sequentially after that would multiply the total wait.
    # timeout=(connect, read): a dead/unreachable mirror should fail fast
    # rather than burning the whole budget just trying to open a connection;
    # a mirror that connects but is genuinely slow for a dense area still
    # gets a fair amount of time to actually respond.
    executor = ThreadPoolExecutor(max_workers=len(OVERPASS_URLS))
    try:
        futures = [executor.submit(_query_overpass_roads, url, query, (5, 45)) for url in OVERPASS_URLS]
        for future in as_completed(futures):
            data = future.result()
            if data is not None:
                _remember_road_network(key, data)
                _road_sqlite_set(key, data)
                return data
        return {"elements": []}
    finally:
        executor.shutdown(wait=False)


# In-memory cache for the bulk-imported DB-backed road path — exact-bbox
# match only, deliberately not a "containing bbox" reuse like the buildings
# cache (src/routers/shadow_analyze.py _find_containing_db_buildings_bbox).
# Extra buildings from a wider cached bbox are harmless (more real geometry
# only improves shading accuracy), but extra ROADS change the routing graph
# itself: nearest_node and the Dijkstra searches would then run against a
# larger, unintended graph, which for a cache hit against a much bigger
# unrelated cached bbox could make pathfinding slower, not faster — the
# opposite of the point. Region-scoped for the same reason as the buildings
# cache. Capped in count, not bytes, for the same reason too.
_DB_ROADS_CACHE_MAX_ENTRIES = 5
_db_roads_cache: dict[tuple[str, str], list[dict]] = {}


def _fetch_roads_from_db(region: str, s: float, w: float, n: float, e: float) -> list[dict]:
    key = (region, _road_bbox_key(s, w, n, e))
    if key in _db_roads_cache:
        return _db_roads_cache[key]

    db = SessionLocal()
    try:
        # See the identical hint on OsmBuilding's bbox query
        # (src/routers/shadow_analyze.py::_fetch_buildings_from_db) — same
        # optimizer behavior, same fix, confirmed via EXPLAIN (~2.7M rows
        # scanned for LA without this).
        # Selecting only the columns actually used, not the full mapped
        # entity — see the identical reasoning + measured win on
        # OsmBuilding's bbox query (src/routers/shadow_analyze.py
        # _fetch_buildings_from_db).
        rows = db.query(
            OsmRoad.from_lat, OsmRoad.from_lng, OsmRoad.to_lat, OsmRoad.to_lng,
            OsmRoad.distance_m, OsmRoad.oneway, OsmRoad.kind,
        ).with_hint(
            OsmRoad, "FORCE INDEX (ix_osm_roads_region_lat)", "mysql"
        ).filter(
            OsmRoad.region == region,
            OsmRoad.min_lat <= n,
            OsmRoad.max_lat >= s,
            OsmRoad.min_lng <= e,
            OsmRoad.max_lng >= w,
        ).all()
        result = [
            {
                "from_lat": from_lat, "from_lng": from_lng,
                "to_lat": to_lat, "to_lng": to_lng,
                "distance_m": distance_m, "oneway": oneway, "kind": kind,
            }
            for from_lat, from_lng, to_lat, to_lng, distance_m, oneway, kind in rows
        ]
    finally:
        db.close()

    _db_roads_cache[key] = result
    if len(_db_roads_cache) > _DB_ROADS_CACHE_MAX_ENTRIES:
        del _db_roads_cache[next(iter(_db_roads_cache))]
    return result


def fetch_road_graph(s: float, w: float, n: float, e: float) -> nx.DiGraph:
    """Region-aware entry point: bulk-imported regions build the graph
    directly from local edges (no live Overpass call); everywhere else keeps
    the existing live-Overpass path unchanged.

    An empty local result is treated the same as "not imported yet" (see
    src.routers.shadow_analyze._fetch_buildings_for_bbox for the identical
    reasoning) and falls back to Overpass rather than silently returning an
    empty graph.
    """
    region = region_for_bbox(s, w, n, e)
    if region:
        db_start = time.perf_counter()
        edges = _fetch_roads_from_db(region, s, w, n, e)
        db_s = time.perf_counter() - db_start
        if edges:
            build_start = time.perf_counter()
            graph = build_graph_from_edges(edges)
            build_s = time.perf_counter() - build_start
            logger.info(
                "fetch_road_graph timing region=%s db_query=%.3fs (%d rows) graph_build=%.3fs (%d nodes, %d edges)",
                region, db_s, len(edges), build_s, graph.number_of_nodes(), graph.number_of_edges(),
            )
            return graph

    return build_graph(fetch_osm_road_network(s, w, n, e))


def edge_kind(tags: dict) -> str | None:
    """What kind of pedestrian way an OSM edge is, where it matters for
    walking directions: "crossing" (a mapped crosswalk — the route itself
    takes the user across the street), "sidewalk" (a separately-mapped
    sidewalk — the route already puts the user on one specific side), or
    None for everything else, including plain street centerlines where
    the user still has to pick a side themselves."""
    highway = tags.get("highway")
    if highway and tags.get(highway) == "crossing":
        return "crossing"
    if tags.get("footway") == "sidewalk":
        return "sidewalk"
    return None


def build_graph_from_edges(edges: list[dict]) -> nx.DiGraph:
    """Build a routing graph directly from bulk-imported road edges, which
    are already split/deduplicated the same way build_graph() splits raw OSM
    ways — so no OSM node IDs exist to key nodes on. Coordinates themselves
    are used as node identity instead, which is safe here because imported
    edges share exact endpoint coordinates by construction.
    """
    g = nx.DiGraph()
    for edge in edges:
        u = (edge["from_lat"], edge["from_lng"])
        v = (edge["to_lat"], edge["to_lng"])
        mid_lat = (u[0] + v[0]) / 2
        mid_lng = (u[1] + v[1]) / 2
        edge_data = {
            "distance_m": edge["distance_m"],
            "mid_lat": mid_lat,
            "mid_lng": mid_lng,
            "weight": edge["distance_m"],
            "kind": edge.get("kind"),
        }
        g.add_node(u, lat=u[0], lng=u[1])
        g.add_node(v, lat=v[0], lng=v[1])
        g.add_edge(u, v, **edge_data)
        if not edge["oneway"]:
            g.add_edge(v, u, **edge_data)
    return g


def build_graph(osm_data: dict) -> nx.DiGraph:
    elements = osm_data.get("elements", [])

    node_coords: dict[int, tuple[float, float]] = {}
    for el in elements:
        if el["type"] == "node":
            node_coords[el["id"]] = (el["lat"], el["lon"])

    g = nx.DiGraph()
    for node_id, (lat, lng) in node_coords.items():
        g.add_node(node_id, lat=lat, lng=lng)

    for el in elements:
        if el["type"] != "way":
            continue
        tags = el.get("tags", {})
        highway = tags.get("highway")
        if not highway or highway in EXCLUDED_HIGHWAY_TYPES:
            continue
        if highway == "service" and tags.get("service") in EXCLUDED_SERVICE_SUBTYPES:
            continue

        node_ids = [nid for nid in el.get("nodes", []) if nid in node_coords]
        is_oneway = tags.get("oneway") == "yes"
        kind = edge_kind(tags)

        for i in range(len(node_ids) - 1):
            u, v = node_ids[i], node_ids[i + 1]
            lat1, lng1 = node_coords[u]
            lat2, lng2 = node_coords[v]
            dist = _haversine_m(lat1, lng1, lat2, lng2)
            mid_lat = (lat1 + lat2) / 2
            mid_lng = (lng1 + lng2) / 2
            edge_data = {
                "distance_m": dist,
                "mid_lat": mid_lat,
                "mid_lng": mid_lng,
                "weight": dist,
                "kind": kind,
            }
            g.add_edge(u, v, **edge_data)
            if not is_oneway:
                g.add_edge(v, u, **edge_data)

    return g


# A real reported bad route ("556 Fashion Avenue", NYC) resolved to a 2-node
# dead-end stub with no connection to the actual street network a few meters
# away, so routing correctly-but-uselessly reported "No path found" from a
# start point that was never really reachable. Below this many nodes, a
# component is treated as a stray fragment rather than a real routable area.
MIN_COMPONENT_SIZE_FOR_NEAREST_NODE = 5


def nearest_node_candidates(graph: nx.DiGraph) -> set:
    """The node set nearest_node should search: restricted to nodes in a
    reasonably-sized connected component when the graph has one, so a tiny
    disconnected island right next to the real network is never preferred
    over a real (if very slightly further) point on it. Falls back to every
    node when none reaches the minimum size (e.g. a graph that's entirely
    small, as in tests).

    Split out from nearest_node so a caller that needs it for both a start
    and an end point (every real request does) computes this once — on a
    large graph, nx.connected_components(graph.to_undirected()) is a full
    O(V+E) traversal plus a full graph copy, and doing that twice per
    request measurably adds up (confirmed in production: ~3.4s combined for
    two nearest_node calls on a ~100k-node Vienna graph).
    """
    components = nx.connected_components(graph.to_undirected())
    big_components = [c for c in components if len(c) >= MIN_COMPONENT_SIZE_FOR_NEAREST_NODE]
    return set().union(*big_components) if big_components else set(graph.nodes)


def nearest_node(graph: nx.DiGraph, lat: float, lng: float, candidates: set | None = None) -> int:
    """Nearest node by straight-line distance among `candidates` (computed via
    nearest_node_candidates if not passed in — pass it explicitly when
    calling this more than once for the same graph, to avoid recomputing
    connected components each time)."""
    if candidates is None:
        candidates = nearest_node_candidates(graph)
    return min(
        candidates,
        key=lambda n: _haversine_m(lat, lng, graph.nodes[n]["lat"], graph.nodes[n]["lng"]),
    )


def connected_components_by_size(graph: nx.DiGraph) -> list[set]:
    """All connected components of graph, largest first. Only ever called on
    the "No path found" failure path (never the hot path) — this pass isn't
    worth threading through from nearest_node_candidates just to avoid
    recomputing it once on failure.
    """
    return sorted(nx.connected_components(graph.to_undirected()), key=len, reverse=True)


def describe_no_path_found(graph: nx.DiGraph, start_node: int, end_node: int) -> dict:
    """Diagnostic-only — answers the question a bare 400 can't: are start
    and end genuinely stranded in separate chunks of the fetched road
    network (e.g. a river/canal crossing not reached by the search bbox, or
    real missing OSM path data for a plaza — a real reported case, either
    cause), or something else?
    """
    components = connected_components_by_size(graph)
    start_component = next((i for i, c in enumerate(components) if start_node in c), None)
    end_component = next((i for i, c in enumerate(components) if end_node in c), None)
    return {
        "num_components": len(components),
        "component_sizes": [len(c) for c in components[:5]],
        "start_component": start_component,
        "end_component": end_component,
        "same_component": start_component is not None and start_component == end_component,
    }


def nearest_node_in_set(graph: nx.DiGraph, lat: float, lng: float, node_set: set) -> int:
    """Like nearest_node, but restricted to an explicit node set rather than
    nearest_node_candidates' own "big enough" component filter — used to
    snap specifically into the graph's single largest component, when a
    plain nearest_node pick landed in a smaller, disconnected one instead.
    """
    return min(
        node_set,
        key=lambda n: _haversine_m(lat, lng, graph.nodes[n]["lat"], graph.nodes[n]["lng"]),
    )


# Shadow polygons (+ the spatial index built from them) depend only on a
# building set and the sun's position — never on which specific graph is
# asking — so they're cached across requests, not just within one. Keyed by
# id(buildings) rather than the buildings themselves: the DB-backed buildings
# cache (src/routers/shadow_analyze.py _fetch_buildings_from_db) already
# returns the exact same list object for a repeated/contained bbox, so this
# stays in sync automatically — if that cache entry is ever evicted, a fresh
# buildings list (and thus a fresh id()) naturally misses here too, rather
# than needing separate invalidation logic.
#
# Sun angle is bucketed to the nearest degree rather than matched exactly,
# since it changes continuously and would almost never repeat otherwise.
# This is a deliberate, small accuracy trade-off (confirmed acceptable with
# Rachel, 2026-09-20): at typical daytime altitudes a 1° rounding shifts a
# building's shadow length by roughly 2-4%, a few meters of positional
# inaccuracy — smaller than other approximations already in the system
# (flat-terrain assumption, simplified footprints).
_SUN_ANGLE_BUCKET_DEG = 1.0
# One route search needs at most MAX_SUN_SLICES entries for each of its two
# building lists (/sun/optimized-route's and /sun/shadow-analyze's).
_SHADOW_POLYGON_CACHE_MAX_ENTRIES = 8  # == 2 * MAX_SUN_SLICES (defined below)
# Values hold the buildings list itself: id() is only unique while the object
# is alive, and CPython reuses a freed list's id for new ones. Keeping the
# list referenced stops that while cached, and the identity check on lookup
# makes a stale entry a miss rather than another area's shadows.
_shadow_polygon_cache: dict[tuple[int, float, float], tuple[list, object, list]] = {}


def _bucket_sun_angle(degrees: float) -> float:
    return round(degrees / _SUN_ANGLE_BUCKET_DEG) * _SUN_ANGLE_BUCKET_DEG


def _shadow_polygons_and_index(buildings: list, sun_altitude: float, sun_azimuth: float) -> tuple[list, object]:
    key = (id(buildings), _bucket_sun_angle(sun_altitude), _bucket_sun_angle(sun_azimuth))
    cached = _shadow_polygon_cache.get(key)
    if cached is not None and cached[2] is buildings:
        return cached[0], cached[1]

    polygons = precompute_shadow_polygons(buildings, sun_altitude, sun_azimuth)
    index = build_shadow_polygon_index(polygons)
    _shadow_polygon_cache.pop(key, None)
    _shadow_polygon_cache[key] = (polygons, index, buildings)
    if len(_shadow_polygon_cache) > _SHADOW_POLYGON_CACHE_MAX_ENTRIES:
        del _shadow_polygon_cache[next(iter(_shadow_polygon_cache))]
    return polygons, index


# Shade is measured at points this far apart along every stretch of street,
# by routing (per graph edge) and by /sun/shadow-analyze (per route segment)
# alike, so the route chosen and the sun share reported for it agree. One
# point per stretch (the old edge midpoint / ~25 route vertices) let a block
# that is shaded except for a sunny gap in its middle count as fully sunny.
SHADE_SAMPLE_SPACING_M = 10.0


def segment_sample_points(
    lat1: float, lng1: float, lat2: float, lng2: float, length_m: float | None = None,
    spacing_m: float = SHADE_SAMPLE_SPACING_M,
) -> list[tuple[float, float]]:
    """Centres of equal pieces at most spacing_m long; a stretch shorter than
    spacing_m is just its midpoint."""
    if length_m is None:
        length_m = _haversine_m(lat1, lng1, lat2, lng2)
    n = max(1, math.ceil(length_m / spacing_m))
    return [
        (lat1 + (lat2 - lat1) * (k + 0.5) / n, lng1 + (lng2 - lng1) * (k + 0.5) / n)
        for k in range(n)
    ]


def _shade_fraction(points, polygons, index, sun_altitude, point_cache, shaded_fn) -> float:
    """Share of points in shade. point_cache (rounded point -> bool) lets the
    two directions of a two-way street share their checks."""
    hits = 0
    for lat, lng in points:
        key = (round(lat, 7), round(lng, 7))
        if key not in point_cache:
            point_cache[key] = shaded_fn(lat, lng, polygons, index, sun_altitude)
        hits += point_cache[key]
    return hits / len(points)


def _shade_edges(graph: nx.DiGraph, edges, polygons, index, sun_altitude) -> int:
    """Set shade_frac/shaded on every (u, v, data) in edges, checking all
    their sample points in one batched query. The two directions of a
    two-way street share their points, so a street is sampled once.
    Returns how many points were checked."""
    points: list[tuple[float, float]] = []
    spans: dict[tuple, tuple[int, int]] = {}
    for u, v, data in edges:
        if (v, u) in spans:
            continue
        a, b = graph.nodes[u], graph.nodes[v]
        pts = segment_sample_points(a["lat"], a["lng"], b["lat"], b["lng"], data["distance_m"])
        spans[(u, v)] = (len(points), len(pts))
        points.extend(pts)
    flags = shaded_points_by_index(points, polygons, index, sun_altitude)
    for u, v, data in edges:
        start, count = spans.get((u, v)) or spans[(v, u)]
        frac = sum(flags[start:start + count]) / count
        data["shade_frac"] = frac
        data["shaded"] = frac >= 0.5
    return len(points)


def _set_edge_dark(data: dict) -> None:
    data["shade_frac"] = 1.0
    data["shaded"] = True


def compute_edge_shading(
    graph: nx.DiGraph,
    buildings: list,
    sun_altitude: float,
    sun_azimuth: float,
) -> None:
    """Tag each edge with data["shaded"]. Each building's shadow polygon is
    built once (not per edge — it doesn't depend on the point being tested),
    and bidirectional edge pairs share a midpoint so are checked only once.
    """
    if sun_altitude <= 0:
        for _, _, data in graph.edges(data=True):
            _set_edge_dark(data)
        return

    precompute_start = time.perf_counter()
    cache_key = (id(buildings), _bucket_sun_angle(sun_altitude), _bucket_sun_angle(sun_azimuth))
    cache_hit = _shadow_polygon_cache.get(cache_key, (None, None, None))[2] is buildings
    shadow_polygons, shadow_index = _shadow_polygons_and_index(buildings, sun_altitude, sun_azimuth)
    precompute_s = time.perf_counter() - precompute_start

    lookup_start = time.perf_counter()
    edges = list(graph.edges(data=True))
    edge_count = len(edges)
    point_count = _shade_edges(graph, edges, shadow_polygons, shadow_index, sun_altitude)
    lookup_s = time.perf_counter() - lookup_start

    logger.info(
        "compute_edge_shading timing buildings=%d shadow_polygon_cache_hit=%s "
        "shadow_polygon_precompute=%.3fs edge_lookup=%.3fs (%d edges, %d unique sample points)",
        len(buildings), cache_hit, precompute_s, lookup_s, edge_count, point_count,
    )


def apply_preference_weights(graph: nx.DiGraph, preference: str, penalty: float) -> None:
    """Each metre in the unwanted condition costs `penalty` metres, so an edge
    that is 80% shaded is penalised for that 80%, not all-or-nothing."""
    for _, _, data in graph.edges(data=True):
        shade = data.get("shade_frac", 1.0 if data["shaded"] else 0.0)
        unwanted = shade if preference == "sun" else 1.0 - shade
        data["weight"] = data["distance_m"] * (1.0 + (penalty - 1.0) * unwanted)


def compute_edge_weights(
    graph: nx.DiGraph,
    buildings: list,
    sun_altitude: float,
    sun_azimuth: float,
    preference: str,
) -> None:
    if sun_altitude <= 0:
        for _, _, data in graph.edges(data=True):
            data["weight"] = data["distance_m"]
        return
    compute_edge_shading(graph, buildings, sun_altitude, sun_azimuth)
    apply_preference_weights(graph, preference, SUN_PENALTY)


# The sun keeps moving during a walk (~15°/hour of azimuth on average, faster
# around midday), so each edge is shaded by the sun at the time the walker
# reaches it, not at departure. Walk time is split into equal slices, each
# shaded with the sun at its midpoint. Every distinct slice costs a full
# shadow-polygon precompute (~0.4s for 14.5k central-Vienna buildings, ~1.5s
# for a long shade route's wider bbox, on a cache miss) — a first version
# with fixed 15-minute slices sized to the worst-case detour took long shade
# routes from ~3s to 9-15s — so slices aim for ~20 minutes, capped at 4
# (only walks over an hour get a 4th: e.g. a slow walker's 3km at 0.5 m/s).
SUN_SLICE_TARGET_MIN = 20
MAX_SUN_SLICES = 4
# ~4.7 km/h, a typical city walking pace. Go mode can send a measured pace.
WALKING_SPEED_MPS = 1.3
# The chosen route is usually a bit longer than the shortest one; edges
# reached later than the planned span just use the last slice.
ROUTE_LENGTH_SLACK = 1.15


@dataclass(frozen=True)
class SunSlices:
    count: int
    slice_s: float
    speed_mps: float

    def index(self, walked_m: float) -> int:
        """Which slice the walker is in after walking walked_m."""
        return min(self.count - 1, int(walked_m / self.speed_mps // self.slice_s))

    def offset(self, k: int) -> timedelta:
        """Time after departure whose sun stands in for slice k."""
        return timedelta(seconds=self.slice_s * (k + 0.5))


def plan_sun_slices(walk_m: float, speed_mps: float = WALKING_SPEED_MPS) -> SunSlices:
    walk_s = walk_m / speed_mps
    count = min(MAX_SUN_SLICES, max(1, math.ceil(walk_s / (SUN_SLICE_TARGET_MIN * 60))))
    return SunSlices(count, max(walk_s / count, 1.0), speed_mps)


def compute_edge_weights_timed(
    graph: nx.DiGraph,
    buildings: list,
    sun_at,
    preference: str,
    start_node,
    end_node,
    speed_mps: float = WALKING_SPEED_MPS,
) -> None:
    """compute_edge_weights, with the sun depending on when each edge is
    reached: sun_at(offset_from_departure) -> (altitude, azimuth). Slices
    are planned over the shortest walk to end_node (plus slack), and each
    edge is placed by its start node's shortest walking distance from
    start_node (the real route can only be as long or longer, so this errs
    slightly early, never late). Slices after sunset count as shaded."""
    walked = nx.single_source_dijkstra_path_length(graph, start_node, weight="distance_m")
    plan = plan_sun_slices(walked.get(end_node, 0.0) * ROUTE_LENGTH_SLACK, speed_mps)
    suns = [sun_at(plan.offset(k)) for k in range(plan.count)]
    if plan.count == 1:
        compute_edge_weights(graph, buildings, suns[0][0], suns[0][1], preference)
        return
    if all(alt <= 0 for alt, _ in suns):
        for _, _, data in graph.edges(data=True):
            data["weight"] = data["distance_m"]
        return

    by_slice: dict[int, list[tuple]] = {}
    for u, v, data in graph.edges(data=True):
        # Edges unreachable from the start are never on the route; any slice works.
        by_slice.setdefault(plan.index(walked.get(u, 0.0)), []).append((u, v, data))

    slice_timings = []
    for k, edges in by_slice.items():
        alt, az = suns[k]
        if alt <= 0:
            for _, _, data in edges:
                _set_edge_dark(data)
            continue
        precompute_start = time.perf_counter()
        polygons, index = _shadow_polygons_and_index(buildings, alt, az)
        lookup_start = time.perf_counter()
        _shade_edges(graph, edges, polygons, index, alt)
        slice_timings.append(
            f"{k}:alt={alt:.0f} edges={len(edges)} precompute={lookup_start - precompute_start:.3f}s "
            f"lookup={time.perf_counter() - lookup_start:.3f}s"
        )
    apply_preference_weights(graph, preference, SUN_PENALTY)
    logger.info(
        "compute_edge_weights_timed buildings=%d slices=%d slice_s=%.0f %s",
        len(buildings), plan.count, plan.slice_s, " | ".join(slice_timings),
    )


def _path_length_m(graph: nx.DiGraph, path: list[int]) -> float:
    if len(path) < 2:
        return 0.0
    return sum(graph.edges[path[i], path[i + 1]]["distance_m"] for i in range(len(path) - 1))


def find_distance_path(graph: nx.DiGraph, start_node: int, end_node: int) -> list[int]:
    try:
        return nx.shortest_path(graph, start_node, end_node, weight="distance_m")
    except (nx.NetworkXNoPath, nx.NodeNotFound):
        return []


def find_optimized_path(graph: nx.DiGraph, start_node: int, end_node: int) -> list[int]:
    try:
        return nx.shortest_path(graph, start_node, end_node, weight="weight")
    except (nx.NetworkXNoPath, nx.NodeNotFound):
        return []


# A route should never walk the same stretch of street twice. A real reported
# Vienna route (Rainergasse 37 → Heumühlgasse 11) started diagonally from the
# only mapped crossing of Wiedner Hauptstraße, so the shortest walk — even by
# plain distance, not just under shade weighting — went up a side street to
# the main street, ~35m south down its east sidewalk to the crossing, then
# straight back north up the west sidewalk. Graph Dijkstra can't see this
# (the two sidewalks are different edges), so retraces are detected
# geometrically: a later stretch running the opposite direction alongside an
# earlier one, within a wide street's sidewalk-to-sidewalk width. Wiedner
# Hauptstraße's sidewalks (tram + traffic lanes between) are 29m apart, and
# 30m missed that case — 40m leaves headroom for wide boulevards while still
# being narrower than a typical city block between parallel streets.
RETRACE_PARALLEL_M = 40.0
# Below this much doubled-back length it's OSM noise at a corner, not a retrace.
RETRACE_MIN_OVERLAP_M = 15.0
# cos(135°): edges count as running opposite ways if within 45° of anti-parallel.
_RETRACE_ANTIPARALLEL_DOT = -0.7071
_RETRACE_SAMPLE_STEP_M = 5.0
# How much longer a retrace-free reroute may be before it's not worth it.
# The Vienna case's fix was ~25m longer on a 1.5km route.
RETRACE_MAX_EXTRA_M = 100.0
RETRACE_MAX_EXTRA_FRACTION = 0.25
RETRACE_MAX_ATTEMPTS = 5


def find_retrace(graph: nx.DiGraph, path: list) -> tuple[list, list] | None:
    """Where the path walks back alongside a stretch it already walked, as
    (earlier_leg_edges, later_leg_edges) — or None if it never doubles back
    by at least RETRACE_MIN_OVERLAP_M. A later edge overlaps an earlier one
    where it runs roughly opposite to it and its sample points project
    perpendicularly onto it within RETRACE_PARALLEL_M (so merely continuing
    on past where an earlier edge ended doesn't count)."""
    if len(path) < 2:
        return None
    ref_lat = graph.nodes[path[0]]["lat"]
    xy = [_latlng_to_xy_m(graph.nodes[n]["lat"], graph.nodes[n]["lng"], ref_lat) for n in path]
    cell = RETRACE_PARALLEL_M
    grid: dict[tuple[int, int], list[int]] = {}
    earlier: set = set()
    later: set = set()
    overlap_m = 0.0

    for j in range(len(path) - 1):
        (x1, y1), (x2, y2) = xy[j], xy[j + 1]
        dx, dy = x2 - x1, y2 - y1
        length = math.hypot(dx, dy)
        if length >= 1.0:
            ux, uy = dx / length, dy / length
            samples = max(1, math.ceil(length / _RETRACE_SAMPLE_STEP_M))
            for s in range(samples):
                t = (s + 0.5) / samples
                px, py = x1 + t * dx, y1 + t * dy
                cx, cy = int(px // cell), int(py // cell)
                for i in {i for gx in (cx - 1, cx, cx + 1) for gy in (cy - 1, cy, cy + 1)
                          for i in grid.get((gx, gy), ())}:
                    (ax, ay), (bx, by) = xy[i], xy[i + 1]
                    ex, ey = bx - ax, by - ay
                    elen2 = ex * ex + ey * ey
                    elen = math.sqrt(elen2)
                    if (ux * ex + uy * ey) / elen > _RETRACE_ANTIPARALLEL_DOT:
                        continue
                    proj = ((px - ax) * ex + (py - ay) * ey) / elen2
                    if not 0.0 <= proj <= 1.0:
                        continue
                    if abs((px - ax) * ey - (py - ay) * ex) / elen > RETRACE_PARALLEL_M:
                        continue
                    earlier.add((path[i], path[i + 1]))
                    later.add((path[j], path[j + 1]))
                    overlap_m += length / samples
                    break
            # Register only after checking, so an edge is only ever compared
            # against edges walked before it.
            xs, ys = (x1, x2), (y1, y2)
            for gx in range(int(min(xs) // cell), int(max(xs) // cell) + 1):
                for gy in range(int(min(ys) // cell), int(max(ys) // cell) + 1):
                    grid.setdefault((gx, gy), []).append(j)

    if overlap_m < RETRACE_MIN_OVERLAP_M:
        return None
    order = {edge: k for k, edge in enumerate(zip(path, path[1:]))}
    return sorted(earlier, key=order.get), sorted(later, key=order.get)


def remove_retraces(graph: nx.DiGraph, path: list, weight: str) -> list:
    """Reroute around any stretch the path walks twice, optimizing the same
    edge cost (`weight`) the path was found with. Bans the earlier leg first
    — usually the overshoot, walking past where the route then turns back —
    falling back to banning the later leg if the earlier one is unavoidable.
    Keeps the original path when no retrace-free alternative exists within
    RETRACE_MAX_EXTRA_M / RETRACE_MAX_EXTRA_FRACTION, since a doubled-back
    route still beats no route or an absurd detour."""
    retrace = find_retrace(graph, path)
    if retrace is None:
        return path
    original_len = _path_length_m(graph, path)
    max_len = original_len + max(RETRACE_MAX_EXTRA_M, original_len * RETRACE_MAX_EXTRA_FRACTION)
    banned: set = set()
    best = path
    for _ in range(RETRACE_MAX_ATTEMPTS):
        if retrace is None:
            return best
        for leg in retrace:
            trial = banned | {e for u, v in leg for e in ((u, v), (v, u))}
            try:
                candidate = nx.shortest_path(
                    graph, path[0], path[-1],
                    weight=lambda u, v, d, trial=trial: None if (u, v) in trial else d[weight],
                )
            except nx.NetworkXNoPath:
                continue
            if _path_length_m(graph, candidate) <= max_len:
                best, banned = candidate, trial
                break
        else:
            return best
        retrace = find_retrace(graph, best)
    return best


def nodes_to_coords(graph: nx.DiGraph, node_ids: list[int]) -> list[tuple[float, float]]:
    return [(graph.nodes[n]["lat"], graph.nodes[n]["lng"]) for n in node_ids]


def sample_waypoints(coords: list, n: int = 10) -> list:
    if len(coords) <= n:
        return coords
    step = (len(coords) - 1) / (n - 1)
    return [coords[round(i * step)] for i in range(n)]


def _latlng_to_xy_m(lat: float, lng: float, ref_lat: float) -> tuple[float, float]:
    """Local equirectangular projection to meters — accurate enough over the
    short spans a single route covers, and only used for the perpendicular-
    distance check below, not for real distance/routing math."""
    x = lng * math.cos(math.radians(ref_lat)) * 111_320
    y = lat * 111_320
    return x, y


def _perp_distance_m(pt: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
    (x, y), (x1, y1), (x2, y2) = pt, a, b
    dx, dy = x2 - x1, y2 - y1
    if dx == 0 and dy == 0:
        return math.hypot(x - x1, y - y1)
    t = max(0.0, min(1.0, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)))
    proj_x, proj_y = x1 + t * dx, y1 + t * dy
    return math.hypot(x - proj_x, y - proj_y)


def simplify_path(coords: list[tuple[float, float]], tolerance_m: float = 8.0) -> list[tuple[float, float]]:
    """Douglas-Peucker simplification — drops a point only if it's within
    tolerance_m of the straight line between its neighbors, so any real turn
    beyond that tolerance survives. This is what actually fixes routes
    visually cutting across streets/looking artificially jagged: unlike
    sample_waypoints' blind index-based thinning (which could skip a real
    turn entirely and draw a straight line across a street), or showing
    every raw graph node (which renders every OSM shape point, including
    ones a few meters apart with no real turn between them), this keeps
    exactly the points that matter geometrically.

    8m (not a stricter 3m) because a real Vienna route was found to have
    near-continuous few-meter-scale wobble along nearly its entire length —
    typical OSM node-position noise / minor way-endpoint misalignment at
    intersections, not actual street curvature — that a 3m tolerance mostly
    preserved (117 raw points down to only 74). 8m removed the noise (down
    to 27 points) while still preserving every real intersection turn,
    which involves a much larger deviation than a few meters.
    """
    if len(coords) < 3:
        return coords

    ref_lat = coords[0][0]
    xy = [_latlng_to_xy_m(lat, lng, ref_lat) for lat, lng in coords]

    def rdp(indices: list[int]) -> list[int]:
        if len(indices) < 3:
            return indices
        start, end = indices[0], indices[-1]
        max_dist, max_idx = -1.0, None
        for i in indices[1:-1]:
            d = _perp_distance_m(xy[i], xy[start], xy[end])
            if d > max_dist:
                max_dist, max_idx = d, i
        if max_dist > tolerance_m:
            left = rdp([i for i in indices if i <= max_idx])
            right = rdp([i for i in indices if i >= max_idx])
            return left[:-1] + right
        return [start, end]

    kept = rdp(list(range(len(coords))))
    return [coords[i] for i in kept]


def path_edge_kinds(graph: nx.DiGraph, node_ids: list) -> list[str | None]:
    return [(graph.get_edge_data(u, v) or {}).get("kind") for u, v in zip(node_ids, node_ids[1:])]


def simplify_path_with_kinds(
    coords: list[tuple[float, float]], kinds: list[str | None], tolerance_m: float = 8.0,
) -> tuple[list[tuple[float, float]], list[str | None]]:
    """simplify_path, but never across a change in edge kind: each run of
    same-kind edges is simplified on its own, so a crosswalk that continues
    in a straight line from the sidewalk (the common case — walking along a
    street and crossing a side street) survives as its own segment instead
    of being merged away. Returns the simplified coords plus one kind per
    resulting segment (len(coords) - 1)."""
    if len(coords) < 2:
        return coords, []

    out_coords = [coords[0]]
    out_kinds: list[str | None] = []
    run_start = 0
    for i in range(1, len(kinds) + 1):
        if i < len(kinds) and kinds[i] == kinds[run_start]:
            continue
        run = simplify_path(coords[run_start:i + 1], tolerance_m)
        out_coords.extend(run[1:])
        out_kinds.extend([kinds[run_start]] * (len(run) - 1))
        run_start = i
    return out_coords, out_kinds
