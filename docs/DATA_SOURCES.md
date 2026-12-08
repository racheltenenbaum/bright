# Bulk-imported regional data sources

Tracks, per region, where each region's `osm_buildings`/`osm_roads` data
actually came from — so we know what "version" is live in production and
whether a newer one has since been published. See `src/regions.py` for the
region bounding boxes and `scripts/import_*.py` for the ingestion scripts.

Update this file whenever a region's data is (re-)imported.

**Attribution:** several of these sources require a visible credit (OSM's
ODbL, Vienna's CC BY 4.0, Baden-Württemberg's dl-de/by-2-0, Esri imagery).
These live in the `CREDITS` list at the bottom of the About page
(`client/src/pages/AboutPage.jsx`) — add a line there whenever a new data
source goes live.

## Tree canopy (all regions, via `scripts/import_tree_rows.py`)

OSM's `natural=tree_row` tag (a line of street trees) is converted into
small rectangular canopy footprints (`src/shadow.py:tree_row_to_canopy_segments`,
assumed 5m width / 9m height — no per-tree data exists in OSM) and stored in
`osm_buildings` with `source="tree_row"`, so they shade routes exactly like
buildings with zero changes to the shadow-casting code. Live-fetched
(unimported) regions get this automatically via the same Overpass query
that fetches buildings; bulk-imported regions needed this separate import
since they bypass that live query entirely.

**Coverage is real but patchy everywhere checked — this is additive, not a
complete fix.** OSM's tree-row tagging is inconsistent city to city and even
street to street; e.g. Vienna's Praterstrasse (fully tree-lined in reality)
has only 1 tagged way in OSM. Expect some correctly-shaded tree-lined
streets and many still showing as unshaded due to missing tags, not a data
bug.

| Region | Tree-row ways found | Canopy segments imported | Imported |
|---|---|---|---|
| Vienna | 2,046 | 4,681 | 2026-09-04 |
| NYC | 409 | 1,103 | 2026-09-04 |
| Tel Aviv | 15 | 33 | 2026-09-04 |
| LA | ~150 | 357 | 2026-09-04 |
| Stuttgart | — | 2,685 | 2026-10-03 |

Uses the same extracts already listed below for each region's roads/buildings
import — no separate download needed.

## Vienna

**Buildings** — source: Vienna's own WFS, layer `ogdwien:FMZKBKMOGD`
("Baukörpermodell" / building-body model), `data.wien.gv.at`. Height =
`O_KOTE - HOEHE_DGM` (rooftop elevation minus ground elevation).

- Dataset version/date: not exposed by the WFS API — it's a live city
  service with no version number, so "data as of" = whenever it was queried.
- Imported: 2026-09-04 (production), via `scripts/import_vienna_buildings.py --full`.
- To check for updates: no versioned changelog found; periodically re-run
  the import (see the quarterly reminder routine) since the underlying
  cadastral data updates on the city's own schedule, not ours.

**Roads** — source: OSM data via a BBBike pre-clipped extract (`Wien.osm.pbf`),
downloaded from `download.bbbike.org`.

- Imported: 2026-09-04 (production, 1,544,326 edges), via
  `scripts/import_osm_roads.py --region vienna --full`.
- Re-imported: 2026-09-08 (production, 1,444,925 edges) — see the
  "osm_roads precision fix" note below.

## New York City

**Buildings** — source: OSM data via a BBBike pre-clipped extract
(`NewYork.osm.pbf`), downloaded from `download.bbbike.org`. Height parsed
via `src/shadow.py:_parse_height` (OSM `height`/`building:levels` tags),
same logic used for live Overpass data.

- Dataset version/date: BBBike extracts are generated from OSM's live
  database on request — this specific file was downloaded **2026-09-03
  11:39 (local time)**, so it reflects OSM's NYC data as of that moment.
- Imported: 2026-09-03/04 (production), per-borough via
  `scripts/import_osm_buildings.py --region nyc --bbox <borough bbox>`
  (Manhattan, Brooklyn, Queens, Bronx, Staten Island).
- Coverage note: OSM height-tag coverage for NYC is ~68% (good — an
  official NYC LiDAR dataset was previously imported into OSM there).

**Roads** — same extract/source as buildings above, via
`scripts/import_osm_roads.py --region nyc`.

- Imported: 2026-09-03/04 (production), per-borough, plus four supplementary
  "seam" imports (Harlem River, East River, Verrazzano, Throgs
  Neck/Whitestone bboxes) to close bridge/connector gaps the borough
  rectangles missed at their edges.
- Re-imported: 2026-09-08 (production, 2,584,425 edges), via
  `--full` on a freshly re-downloaded extract (no borough/seam splitting
  needed this time — see the "osm_roads precision fix" note below).

## Los Angeles

**Buildings, roads, and tree canopy** — source: OSM data via a BBBike
pre-clipped extract (`LosAngeles.osm.pbf`), downloaded from
`download.bbbike.org` **2026-09-03 22:24 (local time)**. Height parsed via
`src/shadow.py:_parse_height`, same as NYC.

- Imported: 2026-09-04 (production), in 4 quadrants (splitting LA's bbox at
  its midpoint lat/lng) via `scripts/import_osm_buildings.py --region la`
  and `scripts/import_osm_roads.py --region la` for each quadrant, plus
  `scripts/import_tree_rows.py --region la --full` (whole extract, no
  quadranting needed — tree-row count was small enough).
- Totals: 1,468,294 buildings, 1,620,590 road edges, 357 tree canopy segments.
- Roads re-imported: 2026-09-07 (1,488,678 edges, excluding
  `service=alley` — see `ecab236`), then again 2026-09-08 (1,452,126
  edges) as part of the "osm_roads precision fix" below.

## Tel Aviv

**Buildings** — source: Tel Aviv Municipality's GIS server, ArcGIS
MapServer service `IView2_Testing_Alon`, layer 513 ("מבנים" / Buildings),
`gisn.tel-aviv.gov.il`. Height = field `gova_simplex_2019` (verified against
live samples to equal `max_height - min_height` exactly); floor count
(`ms_komot`) and LiDAR-derived heights (`dsm_mean`/`dsm_max`) are also
available in the source layer if ever needed but not currently stored.

- ⚠️ **Stability caveat**: this service is on a personal/test-labeled
  endpoint (`IView2_Testing_Alon`), not an official open-data catalog
  listing. It's publicly accessible and working as of this writing, but
  could be renamed, restricted, or removed without notice — unlike a
  cataloged dataset. Re-verify this URL still resolves before any future
  re-import; if it's gone, the coverage search done on 2026-09-04 (checked
  `opendata.tel-aviv.gov.il`, this ArcGIS server, and Israel's national
  `data.gov.il` portal) found no other building-height dataset for Tel
  Aviv, so this may need to be redone from scratch.
- Dataset version/date: the field name `gova_simplex_2019` suggests the
  underlying height computation dates to **2019** — no explicit
  last-updated metadata is exposed via the ArcGIS service API
  (`editingInfo` was empty). Actual building footprints/attributes could
  still be edited more recently than 2019 without that being visible to us.
- Imported: 2026-09-04 (production), via
  `scripts/import_telaviv_buildings.py --full` (43,875 of 45,795 total rows
  had usable height + geometry data).

**Roads** — source: OSM data via Geofabrik's `israel-and-palestine-latest.osm.pbf`
extract, downloaded 2026-09-04 (whole-country file, filtered to Tel Aviv's
bbox at import time — no pre-clipped city extract was available).

- Imported: 2026-09-04 (production, 121,940 edges), via
  `scripts/import_osm_roads.py --region telaviv --bbox 32.02,34.74,32.15,34.85`.
- Re-imported: 2026-09-08 (production, 117,093 edges) — see the
  "osm_roads precision fix" note below.

## Stuttgart

**Buildings** — source: LGL Baden-Württemberg's official 3D building model
(LoD2, CityGML), Open GeoData Portal `opengeodata.lgl-bw.de`, licensed
**dl-de/by-2-0** — required attribution "Datenquelle: LGL, www.lgl-bw.de,
dl-de/by-2-0" (on the About page). Height = `bldg:measuredHeight` (ground to
highest roof point, from airborne laser scans, ~1m accuracy); multi-part
buildings are imported one row per `BuildingPart`, each with its own height.
OSM's own height coverage here is weak (of 189,332 OSM buildings in the bbox,
only 1,160 have `height` and 52,407 `building:levels`), hence the official
dataset — same reasoning as Vienna.

- Tiles: 2km x 2km zips at
  `https://opengeodata.lgl-bw.de/data/lod2/LoD2_32_<E_km>_<N_km>_2_bw.zip`
  (odd-km eastings, even-km northings, ETRS89/UTM32). The portal UI caps
  downloads at 10 tiles, so the import script fetches these URLs directly —
  132 tiles cover Stuttgart's bbox.
- Dataset version: 2026 delivery (`INFO_OpenData_LoD2_2026.txt` in each
  zip) — footprints current to 2025-04-01, extracted 2026-02-04..06. LGL
  updates this **once a year**; the INFO file's date is the version to check.
- Spot-checked: Tagblatt-Turm 61.3m (real ~61m), Bahnhofsturm 56.0m (real
  ~56–58m). Known limitation: slender towers sitting on a larger roof (e.g.
  the Rathaus clock tower) aren't separate parts, so take the main roof height.
- Imported: 2026-10-03 (production, 363,251 rows), via
  `scripts/import_stuttgart_buildings.py` in 4 `--bbox` quadrants split at
  48.78N / 9.175E (rows assigned by footprint centroid, so no duplicates).

**Roads + tree canopy** — source: OSM via BBBike pre-clipped extract
(`Stuttgart.osm.pbf`, 111MB), downloaded from `download.bbbike.org`
**2026-10-03 10:25 (local time)** (extract generated 2026-09-26). The
extract covers a much wider area (48.46–48.93N, 8.79–9.50E) than the city,
so always import with `--bbox 48.69,9.03,48.87,9.32`, never `--full`.

- Tree canopy imported: 2026-10-03 (production, 2,685 segments), via
  `scripts/import_tree_rows.py --region stuttgart --bbox 48.69,9.03,48.87,9.32`.
- Roads imported: 2026-10-03 (production, 476,517 edges, `kind` set at
  insert), via `scripts/import_osm_roads.py --region stuttgart --bbox
  48.69,9.03,48.87,9.32` as a single run (not chunked: the roads bbox
  filter keeps edges that merely touch a chunk, so adjacent chunks would
  duplicate boundary edges). A first attempt earlier that day failed with
  no rows written, before migration `a3d5f7b9c1e2` (`kind`) was deployed.

## Berlin

**Buildings** — source: Berlin's official 3D building model (LoD2,
CityGML), Senatsverwaltung für Stadtentwicklung, Bauen und Wohnen, via the
GDI Berlin INSPIRE ATOM feed `https://gdi.berlin.de/data/a_lod2/atom/0.atom`,
licensed **dl-de/zero-2-0** (no attribution required; credited on the About
page as "Geoportal Berlin"). Same AdV CityGML profile as Stuttgart, so
parsing is shared; projection is UTM 33 (EPSG:25833). Height =
`bldg:measuredHeight`; multi-part buildings are one row per `BuildingPart`,
which is why there are ~1.03M rows for ~540k buildings.

- Tiles: 925 1km x 1km zips (`LoD2_<E_km>_<N_km>.zip`, one CityGML `.xml`
  each), listed in the ATOM feed (~6GB total, cached in
  `~/.cache/bright/lod2_berlin`). Server occasionally stalls a download;
  the script retries.
- Dataset version: feed `updated` 2026-03-26 (files dated 2026-03-24).
- Full-city dry run: 1,030,507 rows (12 skipped without height, 2,764
  without ground footprint).
- **Staging** imported 2026-10-06 in 4 `--bbox` quadrants split at
  52.505N / 13.425E (rows assigned by footprint centroid — the quadrant
  totals sum exactly to the dry run). Production: not yet.

**Tree canopy** — source: Berlin's tree cadastre WFS
`https://gdi.berlin.de/services/wfs/baumbestand`, dl-de/zero-2-0. Every
surveyed tree becomes a round canopy (`src/shadow.py:tree_to_canopy`) sized
by its crown diameter (`kronedurch`, filled for ~71% of street trees) and
height (`baumhoehe`, ~84%), falling back to the tree-row estimates
otherwise; `source="berlin_trees"`. This replaces OSM tree rows for Berlin
entirely (not imported there).

- Street trees (`strassenbaeume`): 434,765. **Staging** imported 2026-10-06
  in the same 4 quadrants (sum matches the dry run exactly). Production: not yet.
- Park trees (`anlagenbaeume`): 527,780 in the dry run — **not imported**
  (mostly shade park paths; ~200MB; can be added later with `--layer park`).

**Roads** — source: OSM via BBBike pre-clipped extract (`Berlin.osm.pbf`,
182MB), downloaded **2026-10-06**. Import with `--bbox 52.33,13.08,52.68,13.77`.

- **Staging** imported 2026-10-06: 1,676,644 edges (409,652
  crossing/sidewalk). The first run lost its DB connection after 1,120,000
  edges; finished with `--skip-first 1120000` after confirming the first and
  last stored rows matched parse order. Production: not yet.

**Size on staging:** `osm_buildings` +~835MB (data+index), `osm_roads`
+~490MB — about 1.3GB of table data for Berlin.

## London

**Buildings** — footprints from OSM (Geofabrik `greater-london-latest.osm.pbf`,
downloaded **2026-12-08**, 125MB; closed ways *and* multipolygon relations,
one row per outer ring), heights from the Environment Agency's 2022 LIDAR
Composite 1m rasters (`scripts/import_london_buildings.py`). OSM alone was
not usable: of ~1.2M buildings almost none have `height` and only ~21% have
`building:levels`. Licence **OGL v3** — attribution "Contains Environment
Agency information © Environment Agency and/or database right", credited on
the About page.

- Height = 90th percentile of the last-return DSM inside the footprint −
  median DTM inside it. Footprints projected with pyproj + the OSTN15 grid
  (the default Helmert transform is ~2m off); the script refuses to run
  without the grid.
- Falls back to OSM tags (`_parse_height`) when fewer than 2 pixel centres
  fall inside the footprint, the tile has no survey (404), or the scan shows
  < 2m (built after 2022). `source` is `london_lidar` or `osm`.
- Checked on tile TQ3080 (City/Westminster): 29,307 of 29,653 buildings got
  a LiDAR height; 22 Bishopsgate measured 279m (tagged 278m); median
  difference vs the 213 OSM `height` tags +1.7m. Tapered towers read lower
  than their spire height (90th percentile), which is right for shadows.
- Tiles: 5km zips from
  `environment.data.gov.uk/tiles/collections/survey/<product>/2022/1/<ref>`,
  ~65MB per product, deleted after use. Throttled with 403 after ~20 quick
  requests; the script waits it out.

- **Staging** imported 2026-12-08 in 4 `--bbox` quadrants split at 51.49N /
  0.11W: 297,906 + 283,557 + 279,314 + 339,852 = **1,200,629** buildings.
  Seven tiles hit a spurious 404 on the first pass (TQ3055, TQ3575, TQ4560,
  TL3000, TQ0590, TQ1595, TQ3075) and were fixed with `--redo-tiles`.
  Final: 1,174,698 LiDAR heights, 25,931 OSM fallbacks (2.2%).
- **Production** copied from staging 2026-12-08 with `scripts/copy_region.py`
  (counts match exactly), after the daily backup that already held Berlin.

**Roads** — OSM, same Geofabrik extract, `import_osm_roads.py --bbox
51.28,-0.52,51.70,0.34`: **2,258,100** edges. Staging and production
2026-12-08.

**Trees** — not yet. Candidates: OSM tree rows (`import_tree_rows.py`), or
the GLA's "Local Authority Maintained Trees" dataset (London Datastore).

## osm_roads precision fix (2026-09-08, all regions)

`osm_roads`' coordinate columns (`from_lat`/`from_lng`/`to_lat`/`to_lng`,
plus the bbox columns) were `FLOAT` — single-precision, only ~7 significant
digits, which quantizes a latitude like `34.0922544` down to about `34.0923`
(an ~11m grid). `build_graph_from_edges` (`src/routing.py`) uses these exact
coordinates as routing-graph node identity, so that quantization let
genuinely distinct points collapse onto the same node: routes showed
snakey/staircase street shapes, and one reproduced case computed a path
*shorter than the straight-line distance* between its own start and end —
physically impossible.

Fixed via Alembic migration `f8a1b2c3d4e5`: dropped and recreated
`osm_roads` with `DOUBLE` columns (an in-place `ALTER ... MODIFY COLUMN`
failed in production first — rebuilding a 5.7M-row table needs a full temp
copy, which overflowed the volume's ~1GB headroom). Every region's road
data was then re-imported from a freshly re-downloaded extract, since
already-stored rows had already lost precision at write time. Buildings and
tree-canopy data were unaffected (footprints are stored as full-precision
JSON text, not these Float columns).

## osm_roads kind backfill (2026-10-03, all road regions)

Migration `a3d5f7b9c1e2` added a nullable `kind` column (`crossing` /
`sidewalk` / NULL, see `edge_kind` in `src/routing.py`) via
`ALGORITHM=INSTANT`, so no table rebuild. Existing rows were then labeled
in place with `scripts/import_osm_roads.py --backfill-kinds`, matched by
exact coordinates against freshly re-downloaded extracts (same sources as
above). No rows were inserted or deleted, and per-region row counts were
unchanged. A manual volume backup was taken first.

| Region | Rows labeled | Labeled edges in extract |
|---|---|---|
| vienna | 101,621 | 102,403 |
| nyc | 963,505 | 965,252 |
| la | 487,791 | 593,924 (extract is larger than the region box) |
| telaviv | 4,267 | 4,472 (`--bbox 32.02,34.74,32.15,34.85`) |

Stuttgart's roads were imported after this backfill, so they got `kind`
at insert time. Future imports set `kind` directly.
