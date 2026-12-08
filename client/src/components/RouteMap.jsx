import { useState, useEffect, useRef } from "react";
import PropTypes from "prop-types";
import { useAuth } from "../context/AuthContext";
import { registerPlugin } from "@capacitor/core";
import { TextToSpeech } from "@capacitor-community/text-to-speech";
import { useLocation, Link } from "react-router-dom";
import { useLoadScript, Autocomplete } from "@react-google-maps/api";
import api from "../api";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faSun,
  faCloudSun,
  faHeart,
  faTriangleExclamation,
  faLocationCrosshairs,
  faShareNodes,
  faCompass,
  faChevronLeft,
  faChevronRight,
  faMapLocationDot,
  faSliders,
  faCircleInfo,
  faVolumeHigh,
  faVolumeXmark,
  faArrowsUpDown,
} from "@fortawesome/free-solid-svg-icons";
import { Share } from "@capacitor/share";
import { spotIcon, SPOT_ICONS } from "../pages/MySpotsPage";
import { addressFromGeocodeResult, fieldLabelForPlace } from "../utils/address";
import { isCovered } from "../utils/coverage";
import { track } from "../analytics";
import { watchPosition } from "../utils/geolocation";
import { OFF_ROUTE, createOffRouteDetector, distanceToRouteM } from "../utils/offRoute";
import {
  RECHECK, createPaceTracker, decideRecheck, isClearlyBetter, preferredFraction, remainingCoords, routeProgress,
} from "../utils/recheck";
import { useAuthModal } from "../context/AuthModalContext";
import LocationField from "./LocationField";
import {
  loadRecentSearches, addRecentSearch, removeRecentSearch, clearRecentSearches,
} from "../utils/recentSearches";
import { roundTurnDistance } from "../utils/turnDistance";

const BackgroundGeolocation = registerPlugin("BackgroundGeolocation");

const MAP_CENTER = { lat: 51.505, lng: -0.09 };
const API_KEY = import.meta.env.VITE_GOOGLE_MAPS_API_KEY;
const MAP_ID  = import.meta.env.VITE_GOOGLE_MAPS_ID;

const DETOUR_PRESETS = [
  { label: "Speed First", desc: "Shortest path", value: 10 },
  { label: "Balanced", desc: "A little further, worth it", value: 30 },
  { label: "Sun/Shade First", desc: "Chase the best sun/shade", value: 70 },
];

const DETOUR_INFO_TEXT =
  "How far bright will detour from the most direct path to find better sun or shade. " +
  "Speed First sticks close to the shortest route; Sun/Shade First will walk further if it means more time in the sun (or shade).";

const LIBRARIES = ["places"];

function extractCity(components) {
  if (!components) return "";
  for (const type of ["locality", "postal_town", "administrative_area_level_2", "administrative_area_level_1"]) {
    const comp = components.find((c) => c.types.includes(type));
    if (comp) return comp.long_name;
  }
  return "";
}

function escapeSvg(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function placeMarkerSvg(color, name, selected) {
  // viewBox is 80×52; pin centered at x=40 (body 24 units wide), label rect spans full width
  const screenW = selected ? 104 : 80;
  const screenH = selected ? 68 : 52;
  const anchorX = selected ? 52 : 40;  // pin tip x: 40 × (screenW/80)
  const anchorY = selected ? 47 : 36;  // pin tip y: 36 × (screenH/52)
  const maxLen = 16;
  const label = escapeSvg(name.length > maxLen ? name.slice(0, maxLen - 1) + "…" : name);
  return {
    url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="52" viewBox="0 0 80 52">` +
      `<path fill="${color}" stroke="#fff" stroke-width="1.5" d="M40 0C33.4 0 28 5.4 28 12c0 9 12 24 12 24S52 21 52 12C52 5.4 46.6 0 40 0z"/>` +
      `<circle cx="40" cy="12" r="5" fill="white"/>` +
      `<rect x="1" y="37" width="78" height="12" rx="3" fill="none"/>` +
      `<text x="40" y="47" text-anchor="middle" font-size="8" font-family="Nunito,Arial,sans-serif" fill="rgba(50,40,0,0.85)" font-weight="600">${label}</text>` +
      `</svg>`
    )}`,
    scaledSize: new window.google.maps.Size(screenW, screenH),
    anchor: new window.google.maps.Point(anchorX, anchorY),
  };
}

function iconFromPlaceTypes(types) {
  if (!types?.length) return "faMapPin";
  if (types.includes("cafe")) return "faMugHot";
  if (types.includes("bar") || types.includes("night_club")) return "faBeerMugEmpty";
  if (types.includes("bakery")) return "faBreadSlice";
  if (types.includes("restaurant") || types.includes("food")) return "faUtensils";
  if (types.includes("park") || types.includes("natural_feature")) return "faTree";
  if (types.includes("gym") || types.includes("health")) return "faDumbbell";
  if (types.includes("lodging")) return "faBed";
  if (types.includes("train_station") || types.includes("subway_station") || types.includes("transit_station")) return "faTrain";
  if (types.includes("airport")) return "faPlane";
  if (types.includes("university") || types.includes("school")) return "faGraduationCap";
  if (types.includes("library")) return "faBook";
  if (types.includes("shopping_mall") || types.includes("store") || types.includes("supermarket")) return "faShoppingCart";
  return "faMapPin";
}


function computeSunAltitude(lat, lng) {
  const now = new Date();
  const jd = now / 86400000 + 2440587.5;
  const n = jd - 2451545.0;
  const L = (280.46 + 0.9856474 * n) % 360;
  const g = ((357.528 + 0.9856003 * n) % 360) * Math.PI / 180;
  const lam = (L + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * Math.PI / 180;
  const obliquity = 23.439 * Math.PI / 180;
  const dec = Math.asin(Math.sin(obliquity) * Math.sin(lam));
  const ra = Math.atan2(Math.cos(obliquity) * Math.sin(lam), Math.cos(lam)) * (12 / Math.PI);
  const gmst = ((18.697374558 + 24.06570982441908 * n) % 24 + 24) % 24;
  const lha = (((gmst + lng / 15 - ra) % 24) + 24) % 24;
  const ha = lha * 15 * Math.PI / 180;
  const latRad = lat * Math.PI / 180;
  return Math.asin(Math.sin(latRad) * Math.sin(dec) + Math.cos(latRad) * Math.cos(dec) * Math.cos(ha)) * 180 / Math.PI;
}

// Persists the in-progress plan (not the computed route itself, which is
// cheap to recompute and would go stale as the sun moves) across
// navigating away and back within the same tab session — including a
// logged-out user being sent to /login to save and coming straight back.
// sessionStorage rather than localStorage: this is meant to survive a
// detour through another page or a login, not linger indefinitely once the
// tab/app is closed.
const PLANNED_ROUTE_KEY = "bright_planned_route";

function saveRouteSession(data) {
  try {
    sessionStorage.setItem(PLANNED_ROUTE_KEY, JSON.stringify(data));
  } catch (_) { /* storage unavailable — session persistence is a nicety, not critical */ }
}

function loadRouteSession() {
  try {
    const raw = sessionStorage.getItem(PLANNED_ROUTE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function clearRouteSession() {
  try {
    sessionStorage.removeItem(PLANNED_ROUTE_KEY);
  } catch (_) { /* ignore */ }
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

function computeBearing(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const toDeg = (r) => (r * 180) / Math.PI;
  const dLng = toRad(lng2 - lng1);
  const y = Math.sin(dLng) * Math.cos(toRad(lat2));
  const x =
    Math.cos(toRad(lat1)) * Math.sin(toRad(lat2)) -
    Math.sin(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

// Real nav apps don't display raw compass heading while on a route — GPS/
// magnetometer noise (or just holding the phone at an angle) would make the
// indicator point across the street instead of along it. Snap to whichever
// direction the current route segment actually runs — forward or backward,
// whichever is closer to the raw heading — so the indicator always points
// along the road.
function snapHeadingToRoute(rawHeading, routeCoords, segmentIdx) {
  if (rawHeading == null || !routeCoords || routeCoords.length < 2) return rawHeading;
  const i = Math.min(Math.max(segmentIdx, 0), routeCoords.length - 2);
  const [lat1, lng1] = routeCoords[i];
  const [lat2, lng2] = routeCoords[i + 1];
  const segBearing = computeBearing(lat1, lng1, lat2, lng2);
  const reverseBearing = (segBearing + 180) % 360;
  const angularDiff = (a, b) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));
  return angularDiff(rawHeading, segBearing) <= angularDiff(rawHeading, reverseBearing)
    ? segBearing
    : reverseBearing;
}

// Meters ahead of a turn (or the destination) to start showing a hint —
// close enough to be actionable, far enough to give a moment to react at
// walking speed. DISMISS is deliberately wider than SHOW (hysteresis): with
// realistic GPS noise, distance-to-turn hovers right around a single cutoff
// and the hint would otherwise flicker on/off repeatedly as noise nudges it
// across that line — confirmed by simulation against real routes (dozens of
// flickers per walk with a single threshold). Once shown, a hint now needs
// to fall back past the wider distance (or the segment to actually change)
// before it's dismissed.
const TURN_HINT_SHOW_DISTANCE_M = 60;
const TURN_HINT_DISMISS_DISTANCE_M = 85;
// Below this angle the route is close enough to straight that calling it
// out would just be noise — real nav apps don't announce every gentle curve.
const TURN_HINT_MIN_ANGLE_DEG = 20;

// Basic, subtle turn-by-turn hint for Go mode: null most of the time (no
// upcoming turn close enough to matter yet), a short instruction once one
// is. Deliberately simple — direction + rough distance, no street names or
// voice guidance. activeTargetRef tracks which waypoint index the currently
// -shown hint (if any) targets, purely so the hysteresis above has memory
// of "was this already showing" across calls — the caller owns the ref.
function getUpcomingTurn(routeCoords, routeSegments, segmentIdx, currentLocation, activeTargetRef) {
  if (!routeCoords || !currentLocation || routeCoords.length < 2) return null;
  const lastIdx = routeCoords.length - 1;

  function withThreshold(targetIdx, distanceM) {
    const wasActive = activeTargetRef.current === targetIdx;
    const threshold = wasActive ? TURN_HINT_DISMISS_DISTANCE_M : TURN_HINT_SHOW_DISTANCE_M;
    if (distanceM > threshold) {
      if (wasActive) activeTargetRef.current = null;
      return false;
    }
    activeTargetRef.current = targetIdx;
    return true;
  }

  // Arriving takes priority once we're on (or effectively past) the final
  // segment, checked against the true final point rather than requiring
  // segmentIdx to land exactly on length-2 — GPS noise can make the
  // monotonic segment tracker jump straight to the very last waypoint,
  // skipping the "last segment" index entirely, which would otherwise mean
  // this never fires at all (confirmed by simulation: real routes with
  // realistic noise sometimes never showed "Arriving" before this fix).
  if (segmentIdx >= lastIdx - 1) {
    const [destLat, destLng] = routeCoords[lastIdx];
    const distM = haversineKm(currentLocation.lat, currentLocation.lng, destLat, destLng) * 1000;
    if (!withThreshold(lastIdx, distM)) return null;
    return { text: `Arriving ${distM < 10 ? "now" : `in ${roundTurnDistance(distM)}m`}` };
  }

  const [turnLat, turnLng] = routeCoords[segmentIdx + 1];
  const distanceM = haversineKm(currentLocation.lat, currentLocation.lng, turnLat, turnLng) * 1000;
  if (!withThreshold(segmentIdx + 1, distanceM)) return null;

  const [lat1, lng1] = routeCoords[segmentIdx];
  const [lat2, lng2] = routeCoords[segmentIdx + 1];
  const [lat3, lng3] = routeCoords[segmentIdx + 2];
  const bearingIn = computeBearing(lat1, lng1, lat2, lng2);
  const bearingOut = computeBearing(lat2, lng2, lat3, lng3);
  // Signed turn angle: positive = clockwise = right, negative = left.
  const angle = (((bearingOut - bearingIn + 540) % 360) - 180);
  const absAngle = Math.abs(angle);
  const distanceText = distanceM < 10 ? "now" : `in ${roundTurnDistance(distanceM)}m`;
  // The segment starting at this waypoint is a mapped crosswalk: say so,
  // even when it continues straight ahead (no turn to announce otherwise).
  const crossesNext = routeSegments?.[segmentIdx + 1]?.kind === "crossing";
  if (absAngle < TURN_HINT_MIN_ANGLE_DEG) {
    if (crossesNext) return { text: `Cross the street ${distanceText}` };
    activeTargetRef.current = null;
    return null;
  }

  const side = angle > 0 ? "right" : "left";
  const magnitude = absAngle > 135 ? "Sharp" : absAngle > 45 ? "Turn" : "Slight";
  if (crossesNext) return { text: `${magnitude} ${side} ${distanceText}, then cross` };
  return { text: `${magnitude} ${side} ${distanceText}` };
}

// Live "walk on your left/right" hint for the current Go-mode segment.
// sunny_side is defined relative to the segment's own forward direction
// (routeSegments[i] runs routeCoords[i] -> routeCoords[i+1]), which is the
// direction of travel — matching how goSegmentIdx/snapHeadingToRoute already
// reason about the route — so no heading-based correction is needed as long
// as the user is walking forward along the route (goSegmentIdx is monotonic
// and never regresses, so "walking it backward" isn't a supported case).
function getSideHint(routeSegments, segmentIdx, preference) {
  if (!routeSegments || !routeSegments.length) return null;
  const idx = Math.min(segmentIdx, routeSegments.length - 1);
  const side = sideToShow(routeSegments, idx, preference);
  if (!side) return null;
  return { text: `Walk on your ${side}` };
}

function formatRouteStats(waypoints) {
  const distKm = waypoints.reduce((sum, pt, i) => {
    if (i === 0) return 0;
    return sum + haversineKm(waypoints[i - 1][0], waypoints[i - 1][1], pt[0], pt[1]);
  }, 0);
  const mins = Math.round((distKm / 5) * 60);
  const distText = distKm >= 1 ? `${distKm.toFixed(1)} km` : `${Math.round(distKm * 1000)} m`;
  const durText = mins < 60 ? `${mins} min` : `${Math.floor(mins / 60)} hr ${mins % 60} min`;
  return { distance: distText, duration: durText };
}

function clearPolylines(ref) {
  ref.current.forEach((p) => p.setMap(null));
  ref.current = [];
}

function clearSideGlow(ref) {
  ref.current.forEach((item) => item.setMap(null));
  ref.current = [];
}

// Perpendicular offset from (lat, lng), bearingDeg degrees clockwise from
// north, distanceM meters away — small-angle approximation, mirrors
// _offset_point in src/shadow.py. Used only to nudge a marker a few meters
// off the route centerline, not to trace a precise parallel line, so the
// approximation is well within tolerance.
function offsetLatLng(lat, lng, bearingDeg, distanceM) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const bearing = toRad(bearingDeg);
  const angularDist = distanceM / R;
  const lat1 = toRad(lat);
  const lng1 = toRad(lng);
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(angularDist) + Math.cos(lat1) * Math.sin(angularDist) * Math.cos(bearing),
  );
  const lng2 =
    lng1 +
    Math.atan2(
      Math.sin(bearing) * Math.sin(angularDist) * Math.cos(lat1),
      Math.cos(angularDist) - Math.sin(lat1) * Math.sin(lat2),
    );
  return [(lat2 * 180) / Math.PI, (lng2 * 180) / Math.PI];
}

// Which physical side (relative to travel direction) the user should
// actually walk on for the active preference — sunny_side names the SUNNY
// side, so "shade" preference means walking the opposite side from it.
function walkSideFor(sunnySide, preference) {
  if (sunnySide == null || sunnySide === "both" || sunnySide === "neither") return null;
  if (preference === "shade") return sunnySide === "left" ? "right" : "left";
  return sunnySide;
}

// Side of the street to show for segment i, or null when there's nothing
// for the user to choose: the route itself already puts them on a specific
// side when it follows a mapped sidewalk or crosswalk, and the stretch
// right after a crosswalk is the side that crossing just led them to.
// segment.kind comes from /sun/optimized-route's segment_kinds.
function sideToShow(segments, i, preference) {
  const seg = segments[i];
  if (!seg) return null;
  if (seg.kind === "crossing" || seg.kind === "sidewalk") return null;
  if (segments[i - 1]?.kind === "crossing") return null;
  // Only guide where the segment matches what the user asked for: no
  // "sunny side" on a sun route's shaded stretches (there's no sun to
  // walk in), and no "shady side" on a shade route's sunny stretches.
  if (preference === "shade" ? !seg.shaded : seg.shaded) return null;
  return walkSideFor(seg.sunny_side, preference);
}

// Screen-pixel distance from the route's centerline to the glow's center:
// half the 5px route line, a small gap, then half the glow halo — so the
// glow always sits just beside the line at every zoom level rather than
// hiding underneath it zoomed out or drifting far away zoomed in.
const SIDE_GLOW_OFFSET_PX = 8;

function metersPerPixel(lat, zoom) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / 2 ** zoom;
}

// Runs of consecutive segments that share the same side to show, so each
// run draws as one continuous line instead of a broken dash per segment.
function sideGlowRuns(coords, segments, preference) {
  const runs = [];
  let current = null;
  coords.slice(0, -1).forEach((point, i) => {
    const side = sideToShow(segments, i, preference);
    if (!side) {
      current = null;
      return;
    }
    if (current && current.side === side && current.end === i) {
      current.points.push(coords[i + 1]);
      current.end = i + 1;
      return;
    }
    current = { side, points: [point, coords[i + 1]], end: i + 1 };
    runs.push(current);
  });
  return runs;
}

// Each vertex is pushed sideways along the average of its neighboring
// segments' normals, so corners inside a run stay joined.
function offsetRunPath(points, side, distanceM) {
  const sign = side === "left" ? -1 : 1;
  const normals = points.slice(0, -1).map(([lat1, lng1], i) => {
    const [lat2, lng2] = points[i + 1];
    const b = ((computeBearing(lat1, lng1, lat2, lng2) + sign * 90) * Math.PI) / 180;
    return [Math.cos(b), Math.sin(b)];
  });
  return points.map(([lat, lng], i) => {
    const a = normals[Math.max(0, i - 1)];
    const b = normals[Math.min(normals.length - 1, i)];
    const bearing = (Math.atan2(a[1] + b[1], a[0] + b[0]) * 180) / Math.PI;
    const [oLat, oLng] = offsetLatLng(lat, lng, bearing, distanceM);
    return { lat: oLat, lng: oLng };
  });
}

// A thin colored line running alongside the route on the side to walk on —
// a soft wide halo under a thin solid core. Redrawn on zoom since its
// offset is fixed in screen pixels, not meters.
function drawSideGlow(mapInstance, sideGlowRef, coords, segments, sunAltitude, preference) {
  clearSideGlow(sideGlowRef);
  if (!mapInstance || !coords || !segments || sunAltitude <= 0) return;

  const runs = sideGlowRuns(coords, segments, preference);
  if (!runs.length) return;

  const color = preference === "shade" ? "#5E8FAD" : "#FFB300";
  const lines = runs.map(() => [
    new window.google.maps.Polyline({
      strokeColor: color, strokeOpacity: 0.3, strokeWeight: 7,
      clickable: false, zIndex: 0, map: mapInstance,
    }),
    new window.google.maps.Polyline({
      strokeColor: color, strokeOpacity: 0.95, strokeWeight: 2.5,
      clickable: false, zIndex: 0, map: mapInstance,
    }),
  ]);

  function updatePaths() {
    const zoom = mapInstance.getZoom();
    if (zoom == null) return;
    runs.forEach((run, i) => {
      const offsetM = SIDE_GLOW_OFFSET_PX * metersPerPixel(run.points[0][0], zoom);
      const path = offsetRunPath(run.points, run.side, offsetM);
      lines[i].forEach((line) => line.setPath(path));
    });
  }
  updatePaths();
  const zoomListener = mapInstance.addListener("zoom_changed", updatePaths);

  sideGlowRef.current.push(...lines.flat(), { setMap: () => zoomListener.remove() });
}

// A location dot with a directional cone, rotated to the given compass
// heading (0 = north, clockwise) — matches the "which way am I facing"
// convention of turn-by-turn nav apps, not the plain dot used when we don't
// have a heading yet.
function headingDotSvg(headingDeg) {
  return encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
      `<g transform="rotate(${headingDeg} 16 16)">` +
      '<path d="M16 1 L25 21 L16 15.5 L7 21 Z" fill="#FFD600" opacity="0.9" stroke="white" stroke-width="0.75" stroke-linejoin="round"/>' +
      "</g>" +
      '<circle cx="16" cy="16" r="7" fill="#FFD600" stroke="white" stroke-width="2"/>' +
      "</svg>",
  );
}

function plainDotSvg() {
  return encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 22 22">' +
      '<circle cx="11" cy="11" r="11" fill="rgba(255,214,0,0.25)"/>' +
      '<circle cx="11" cy="11" r="6" fill="#FFD600" stroke="white" stroke-width="2"/>' +
      "</svg>",
  );
}

function drawRoute(mapInstance, polylinesRef, coords, segments, sunAltitude, preference) {
  clearPolylines(polylinesRef);
  if (!mapInstance || !coords || !segments) return;

  coords.slice(0, -1).forEach((point, i) => {
    const seg = segments[i] ?? segments[segments.length - 1];
    let color;
    if (sunAltitude <= 0) {
      color = "#888888";
    } else if (preference === "shade") {
      color = seg.shaded ? "#5E8FAD" : "#FFE082";
    } else {
      color = seg.shaded ? "#BBBBBB" : "#FFE500";
    }

    const polyline = new window.google.maps.Polyline({
      path: [
        { lat: point[0], lng: point[1] },
        { lat: coords[i + 1][0], lng: coords[i + 1][1] },
      ],
      strokeColor: color,
      strokeWeight: 5,
      map: mapInstance,
    });
    polylinesRef.current.push(polyline);
  });
}

export default function RouteMap({ regions }) {
  const { openAuth } = useAuthModal();
  const { user, updateUser } = useAuth();
  const { isLoaded } = useLoadScript({
    googleMapsApiKey: API_KEY,
    libraries: LIBRARIES,
    language: "en",
  });
  const location = useLocation();

  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const polylinesRef = useRef([]);
  const sideGlowRef = useRef([]);
  const startMarkerRef = useRef(null);
  const endMarkerRef = useRef(null);
  const currentLocationMarkerRef = useRef(null);
  const sunCheckedRef = useRef(false);
  const weatherLocationRef = useRef(null);
  const startAutocompleteRef = useRef(null);
  const endAutocompleteRef = useRef(null);
  const placeNameAutocompleteRef = useRef(null);
  const placeNameSelectedRef = useRef(false);
  const locationBiasRef = useRef(null);
  const skipInitialPanRef = useRef(false);
  const autoCalculateRef = useRef(false);
  const currentLocationRef = useRef(null);

  // Refs for use inside map click listener (avoids stale closures)
  const startRef = useRef(null);
  const endRef = useRef(null);
  const planningRef = useRef(false);
  const sunDataRef = useRef(null);
  const modeRef = useRef("route");
  const placeMarkersRef = useRef([]);
  const placeMarkersMapRef = useRef({});
  const touchStartYRef = useRef(null);

  const [preference, setPreference] = useState(user?.pref_mode ?? "sun");
  const [start, setStart] = useState(null);
  const [end, setEnd] = useState(null);
  const [startAddress, setStartAddress] = useState("");
  const [endAddress, setEndAddress] = useState("");
  // Whether an endpoint is "Your location" (live GPS) rather than a fixed
  // place. The field then shows "Your location", but start/endAddress still
  // hold the reverse-geocoded street address — that's what a saved route
  // stores, never the "Your location" label.
  const [startIsMine, setStartIsMine] = useState(false);
  const [endIsMine, setEndIsMine] = useState(false);
  const autoPrefilledRef = useRef(false);
  // Reset only appears once the user has actually asked for a route.
  const [planRequested, setPlanRequested] = useState(false);
  const [sunData, setSunData] = useState(null);
  const [usedFallbackRouting, setUsedFallbackRouting] = useState(false);
  const [noShadeAvailable, setNoShadeAvailable] = useState(false);
  const [error, setError] = useState(null);
  const [coverageNotice, setCoverageNotice] = useState(null); // { lat, lng } of an uncovered point, or null
  const [authPromptOpen, setAuthPromptOpen] = useState(false);
  const [notifyStatus, setNotifyStatus] = useState("idle"); // idle | sending | done
  const [saveForm, setSaveForm] = useState(null); // null = hidden, {} = open
  const [saveError, setSaveError] = useState(null);
  const [routeSaved, setRouteSaved] = useState(false);
  const [savedRouteName, setSavedRouteName] = useState(null);
  const [savedRouteId, setSavedRouteId] = useState(null);
  const [shareCopied, setShareCopied] = useState(false);
  const [sharePlaceCopied, setSharePlaceCopied] = useState(false);
  const [routeStats, setRouteStats] = useState(null);
  const [routeCoords, setRouteCoords] = useState(null);
  const [routeSegments, setRouteSegments] = useState(null);
  const [detourPopoverOpen, setDetourPopoverOpen] = useState(false);
  const [detourInfoOpen, setDetourInfoOpen] = useState(false);
  const [detourSaving, setDetourSaving] = useState(false);
  const [showReplanBanner, setShowReplanBanner] = useState(false);
  // Sun/Shade Priority is a default-available control, not an account
  // feature — anonymous users can change it too, it just only persists to
  // an account (via PATCH below) when logged in. This local value is what
  // actually gets sent on every /sun/optimized-route request, so trying a
  // different value takes effect immediately either way.
  const [detourOverride, setDetourOverride] = useState(user?.pref_max_detour ?? 30);
  useEffect(() => {
    if (user?.pref_max_detour != null) setDetourOverride(user.pref_max_detour);
  }, [user?.pref_max_detour]);
  const detourPopoverRef = useRef(null);
  const pendingRestoreDrawRef = useRef(false);
  const skipNextPersistRef = useRef(false);
  const [goMode, setGoMode] = useState(false);
  const goModeRef = useRef(false);
  const [goSegmentIdx, setGoSegmentIdx] = useState(0);
  // Furthest segment reached so far this Go session — nearestIdx (by raw
  // GPS distance) must never be allowed to regress below this. Simulated
  // against real routes with realistic GPS noise (3-12m): the raw
  // nearest-waypoint match jumps backward constantly (tens to 100+ times
  // per walk even at good accuracy), each one snapping the map's heading
  // and the turn hint backward then forward again — exactly the erratic
  // behavior "face only the walking direction" was meant to fix, just
  // moved one level down. Clamping to non-decreasing eliminates it: a real
  // walker essentially always progresses forward along the route.
  const maxGoSegmentIdxRef = useRef(0);
  // Off-route re-planning in Go mode (see utils/offRoute.js for when a walker
  // counts as off the route). lastFixRef holds the latest GPS fix with its
  // accuracy; offRouteHoldUntilRef pauses detection after Go starts (GPS
  // settling) and after each re-plan, so one detour never triggers a burst.
  const offRouteDetectorRef = useRef(createOffRouteDetector());
  const lastFixRef = useRef(null);
  const lastFedFixTimeRef = useRef(0);
  const offRouteHoldUntilRef = useRef(0);
  const reroutingRef = useRef(false);
  const [rerouteNotice, setRerouteNotice] = useState(null);
  // Go mode's background recheck (see utils/recheck.js). Pace is progress
  // along the route over time, carried across route switches via
  // progressOffsetRef so a switch doesn't throw away the measured pace.
  // scheduleRef holds the arrival the current plan implies and when the
  // route was last rechecked; routePlanned*Refs describe the shown route.
  const paceTrackerRef = useRef(createPaceTracker());
  const progressOffsetRef = useRef(0);
  const lastAlongRef = useRef(0);
  const lastSwitchAtRef = useRef(0);
  const scheduleRef = useRef({ expectedArrivalAt: 0, lastCheckAt: 0, alongAtCheck: 0, stalePlan: false });
  const routePlannedAtRef = useRef(0);
  const routePlannedSpeedRef = useRef(RECHECK.defaultSpeedMps);
  const lastAppliedRouteRef = useRef(null);
  // Which waypoint index the currently-shown turn hint targets, if any —
  // see getUpcomingTurn's hysteresis for why this needs to persist across
  // calls rather than being recomputed fresh each time.
  const activeTurnTargetRef = useRef(null);
  const [turnHint, setTurnHint] = useState(null);
  // Which turn target (activeTurnTargetRef's value) has already been spoken
  // — separate from activeTurnTargetRef itself because that ref's value
  // doesn't tell you whether THIS target has been announced yet, only which
  // one is currently showing.
  const spokenTurnTargetRef = useRef(null);
  const [voiceEnabled, setVoiceEnabled] = useState(() => {
    try {
      return localStorage.getItem("goModeVoiceOn") === "true";
    } catch (_) {
      return false;
    }
  });
  const [deviceHeading, setDeviceHeading] = useState(null);
  const preGoZoomRef = useRef(null);
  const lastHeadingUpdateRef = useRef(0);
  const [planning, setPlanning] = useState(false);
  const [currentLocation, setCurrentLocation] = useState(null);
  const [mapCenter, setMapCenter] = useState(null);
  const [weather, setWeather] = useState(null);
  const [mapHeading, setMapHeading] = useState(0);

  const [spots, setSpots] = useState([]);
  const [recents, setRecents] = useState(() => loadRecentSearches(user?.id));
  const [savedRoutes, setSavedRoutes] = useState([]);
  const [savedRoutesExpanded, setSavedRoutesExpanded] = useState(false);
  const [mode, setMode] = useState("route");
  const [placeTypes, setPlaceTypes] = useState(["cafe"]);
  const [placesSearching, setPlacesSearching] = useState(false);
  const [placesSunAltitude, setPlacesSunAltitude] = useState(() => computeSunAltitude(MAP_CENTER.lat, MAP_CENTER.lng));
  const [routeSunAltitude, setRouteSunAltitude] = useState(null);
  const [selectedPlace, setSelectedPlace] = useState(null);
  const [placeDetails, setPlaceDetails] = useState(null);
  const [placeDetailsLoading, setPlaceDetailsLoading] = useState(false);
  const [placeSaveSuccess, setPlaceSaveSuccess] = useState(null);
  const [saveSpotModal, setSaveSpotModal] = useState(null); // null | { name, note, icon, place }
  const [saveSpotIconOpen, setSaveSpotIconOpen] = useState(false);
  const [saveSpotError, setSaveSpotError] = useState(null);
  const [showAllReviews, setShowAllReviews] = useState(false);
  const [panelExpanded, setPanelExpanded] = useState(false);
  const [selectedPlaceIsSunny, setSelectedPlaceIsSunny] = useState(null);
  const [placeNameQuery, setPlaceNameQuery] = useState("");

  startRef.current = start;
  endRef.current = end;
  sunDataRef.current = sunData;
  planningRef.current = planning;
  // placesSunAltitude tracks wherever the device physically is (it's
  // continuously overwritten by the geolocation watcher), which is correct
  // for the Find Places tab but wrong for a route planned somewhere else —
  // it kept re-asserting the device's own day/night state (e.g. Vienna at
  // night) over a route being planned in a different, still-daylight city.
  // Once both endpoints of a route are set, use the route's own location
  // instead.
  const isNighttime = (mode === "route" && start && end && routeSunAltitude != null
    ? routeSunAltitude
    : placesSunAltitude) <= 0;
  currentLocationRef.current = currentLocation;
  modeRef.current = mode;
  const startIsMineRef = useRef(false);
  const endIsMineRef = useRef(false);
  startIsMineRef.current = startIsMine;
  endIsMineRef.current = endIsMine;

  // Home/Work spots for the fields' quick-pick list — skipped while you're
  // already standing there (a route home from home is never what you want).
  const quickSpots = spots
    .filter((s) => s.icon === "faHouse" || s.icon === "faBriefcase")
    .filter((s) => !currentLocation || haversineKm(s.lat, s.lng, currentLocation.lat, currentLocation.lng) > 0.15)
    .sort((a, b) => (a.icon === "faHouse" ? 0 : 1) - (b.icon === "faHouse" ? 0 : 1));

  const PLACE_TYPE_OPTIONS = [
    { key: "cafe",       label: "Cafe" },
    { key: "restaurant", label: "Restaurant" },
    { key: "bar",        label: "Bar" },
    { key: "park",       label: "Park" },
  ];
  const PLACE_SPOT_ICON = { cafe: "faMugHot", restaurant: "faUtensils", bar: "faMugHot", park: "faTree" };

  const colors = isNighttime ? {
    accent:      "#5b9ec8",
    accentFaint: "#2d6898",
    accentGlow:  "rgba(91,158,200,0.2)",
    text:        "#eef4fb",
    subtext:     "#9ab5cc",
    surface:     "rgba(13,26,39,0.96)",
  } : preference === "shade" ? {
    accent:      "#5E8FAD",
    accentFaint: "#B0CCDE",
    accentGlow:  "rgba(94,143,173,0.15)",
    text:        "#263748",
    subtext:     "#4A7090",
    surface:     "rgba(226,234,240,0.95)",
  } : {
    accent:      "#FFD600",
    accentFaint: "#FFE082",
    accentGlow:  "rgba(255,193,7,0.15)",
    text:        "#3D2C00",
    subtext:     "#A87500",
    surface:     "rgba(255,253,240,0.95)",
  };

  // Fetch saved spots for quick-pick chips
  useEffect(() => {
    const token = localStorage.getItem("token");
    if (!token) return;
    api.get("/spots", { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => setSpots(res.data))
      .catch(() => {});
  }, []);

  // Fetch saved routes for quick-access in panel
  useEffect(() => {
    const token = localStorage.getItem("token");
    if (!token) return;
    api.get("/routes", { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => setSavedRoutes(r.data))
      .catch(() => {});
  }, []);

  // Pre-populate from a saved route navigated from My Routes
  useEffect(() => {
    const saved = location.state?.route;
    if (!saved) return;
    setStart({ lat: saved.start_lat, lng: saved.start_lng });
    setEnd({ lat: saved.end_lat, lng: saved.end_lng });
    setStartAddress(saved.start_address || "");
    setEndAddress(saved.end_address || "");
    autoPrefilledRef.current = true;
    setSavedRouteName(saved.name);
    setRouteSaved(true);
    if (saved.preference) setPreference(saved.preference);
    autoCalculateRef.current = true;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Pre-fill destination from a "Plan route here" action on My Spots
  useEffect(() => {
    const fromSpot = location.state?.fromSpot;
    if (!fromSpot) return;
    setMode("route");
    modeRef.current = "route";
    setEnd({ lat: fromSpot.lat, lng: fromSpot.lng });
    setEndAddress(fromSpot.name || fromSpot.address || "");
    window.history.replaceState({}, document.title);
    // Use last-known location from localStorage (set by location watch on previous visits)
    const cachedLat = parseFloat(localStorage.getItem("bright_lat"));
    const cachedLng = parseFloat(localStorage.getItem("bright_lng"));
    if (!isNaN(cachedLat) && !isNaN(cachedLng)) {
      setStart({ lat: cachedLat, lng: cachedLng });
      setStartAddress("");
      setStartIsMine(true);
      autoPrefilledRef.current = true;
      autoCalculateRef.current = true;
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Restore an in-progress plan left over from before navigating away —
  // including a logged-out user sent to /login to save and coming straight
  // back. Loses to the two explicit-navigation cases above (My Routes,
  // "Plan route here"), which represent a fresh intent rather than a
  // returning one. If a computed route was cached too, show that directly
  // (once the map's ready — see the redraw effect below) instead of
  // recomputing: recomputing is cheap, but the user explicitly wants back
  // the route they already saw, not a fresh one that may have shifted with
  // the sun's position in the meantime.
  useEffect(() => {
    if (location.state?.route || location.state?.fromSpot) return;
    const saved = loadRouteSession();
    if (!saved) return;
    // The persist effect below also runs on this same mount, in the same
    // commit, before these setState calls have actually landed — without
    // this, its first pass would still see start/end/etc as their initial
    // null/empty values and wipe the very session data being restored here
    // (self-healing on the next render once state catches up, but not
    // worth relying on when skipping one redundant write avoids the race
    // outright).
    skipNextPersistRef.current = true;
    setStart(saved.start);
    setEnd(saved.end);
    setStartAddress(saved.startAddress || "");
    setEndAddress(saved.endAddress || "");
    setStartIsMine(!!saved.startIsMine);
    setEndIsMine(!!saved.endIsMine);
    autoPrefilledRef.current = true;
    if (saved.preference) setPreference(saved.preference);
    if (saved.routeCoords && saved.routeSegments && saved.sunData) {
      setRouteStats(saved.routeStats);
      setSunData(saved.sunData);
      setRouteCoords(saved.routeCoords);
      setRouteSegments(saved.routeSegments);
      pendingRestoreDrawRef.current = true;
    } else {
      autoCalculateRef.current = true;
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep that session cache current as the plan changes, so it's there to
  // restore from on the way back — including the computed route itself
  // (not just the inputs), so returning shows exactly what was there
  // before rather than a freshly recomputed route.
  useEffect(() => {
    if (skipNextPersistRef.current) {
      skipNextPersistRef.current = false;
      return;
    }
    if (!start && !end && !startAddress && !endAddress && !startIsMine && !endIsMine) {
      clearRouteSession();
      return;
    }
    saveRouteSession({
      start, end, startAddress, endAddress, startIsMine, endIsMine, preference,
      routeCoords, routeSegments, sunData, routeStats,
    });
  }, [start, end, startAddress, endAddress, startIsMine, endIsMine, preference, routeCoords, routeSegments, sunData, routeStats]);

  // Recent searches are per account — reload when the user logs in/out.
  useEffect(() => {
    setRecents(loadRecentSearches(user?.id));
  }, [user?.id]);

  // Start from "Your location" by default (like Google Maps), once per fresh
  // plan — not after the user cleared the field, and not when a saved or
  // restored route already set the start. Skipped when you're outside every
  // covered city, so planning e.g. a Vienna walk from home doesn't open with
  // a coverage warning.
  useEffect(() => {
    if (autoPrefilledRef.current || !isLoaded || mode !== "route" || !currentLocation || !regions?.length) return;
    autoPrefilledRef.current = true;
    if (startRef.current || startAddress || sunData) return;
    if (!isCovered(currentLocation.lat, currentLocation.lng, regions)) return;
    setStart(currentLocation);
    setStartAddress("");
    setStartIsMine(true);
    geocodeMyLocation("start", currentLocation);
  }, [isLoaded, mode, currentLocation, regions]); // eslint-disable-line react-hooks/exhaustive-deps

  // "Your location" endpoints follow the device until a route is planned.
  useEffect(() => {
    if (!currentLocation || sunData || planning) return;
    [["start", startIsMine, start], ["end", endIsMine, end]].forEach(([type, isMine, point]) => {
      if (!isMine || !point) return;
      if (haversineKm(point.lat, point.lng, currentLocation.lat, currentLocation.lng) < 0.02) return;
      if (type === "start") setStart(currentLocation); else setEnd(currentLocation);
      geocodeMyLocation(type, currentLocation);
    });
  }, [currentLocation]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sync body theme class with preference / nighttime
  useEffect(() => {
    document.body.classList.toggle("shade-mode", !isNighttime && preference === "shade");
    document.body.classList.toggle("night-mode", isNighttime);
  }, [preference, isNighttime]); // eslint-disable-line react-hooks/exhaustive-deps


  // Auto-calculate once start, end and API are ready
  useEffect(() => {
    if (autoCalculateRef.current && start && end && isLoaded) {
      autoCalculateRef.current = false;
      planRoute();
    }
  }, [start, end, isLoaded]); // eslint-disable-line react-hooks/exhaustive-deps

  // Create the map once the API is loaded — mapId goes into the constructor
  useEffect(() => {
    if (!isLoaded || !containerRef.current || mapRef.current) return;

    mapRef.current = new window.google.maps.Map(containerRef.current, {
      center: MAP_CENTER,
      zoom: 15,
      mapId: MAP_ID,
      disableDefaultUI: true,
      streetViewControl: true,
      zoomControl: user?.pref_map_controls ?? false,
      gestureHandling: "greedy",
      mapTypeId: user?.pref_map_type ?? "roadmap",
      renderingType: "VECTOR",
      rotateControl: false,
    });

    if (user?.pref_map_controls) {
      const panDiv = document.createElement("div");
      panDiv.style.cssText = "display:grid;grid-template-columns:repeat(3,32px);grid-template-rows:repeat(3,32px);gap:2px;margin:10px;";
      const arrows = [
        { label: "↑", col: 2, row: 1, dx: 0, dy: -100 },
        { label: "←", col: 1, row: 2, dx: -100, dy: 0 },
        { label: "→", col: 3, row: 2, dx: 100, dy: 0 },
        { label: "↓", col: 2, row: 3, dx: 0, dy: 100 },
      ];
      arrows.forEach(({ label, col, row, dx, dy }) => {
        const btn = document.createElement("div");
        btn.textContent = label;
        btn.style.cssText = `grid-column:${col};grid-row:${row};background:#fff;border-radius:4px;box-shadow:0 1px 4px rgba(0,0,0,0.3);cursor:pointer;font-size:14px;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;user-select:none;`;
        btn.addEventListener("click", () => mapRef.current.panBy(dx, dy));
        panDiv.appendChild(btn);
      });
      mapRef.current.controls[window.google.maps.ControlPosition.LEFT_BOTTOM].push(panDiv);
    }

    mapRef.current.addListener("heading_changed", () => {
      setMapHeading(mapRef.current.getHeading() || 0);
    });

    mapRef.current.addListener("idle", () => {
      const c = mapRef.current.getCenter();
      setMapCenter({ lat: c.lat(), lng: c.lng() });
    });

    // Two-finger rotation gesture — only fires setHeading when rotation arc dominates
    // over pinch distance, so native pinch-to-zoom is unaffected.
    let rotStartAngle = null;
    let rotStartDist  = null;
    let rotStartHeading = 0;
    const getAngle = (t1, t2) =>
      Math.atan2(t2.clientY - t1.clientY, t2.clientX - t1.clientX) * (180 / Math.PI);
    const getDist = (t1, t2) =>
      Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
    const onRotStart = (e) => {
      if (e.touches.length === 2) {
        rotStartAngle   = getAngle(e.touches[0], e.touches[1]);
        rotStartDist    = getDist(e.touches[0], e.touches[1]);
        rotStartHeading = mapRef.current.getHeading() || 0;
      }
    };
    const onRotMove = (e) => {
      if (e.touches.length !== 2 || rotStartAngle === null) return;
      const currAngle  = getAngle(e.touches[0], e.touches[1]);
      const currDist   = getDist(e.touches[0], e.touches[1]);
      const angleDelta = Math.abs(currAngle - rotStartAngle);
      const distDelta  = Math.abs(currDist - rotStartDist);
      // Convert angle to equivalent arc length (pixels) so both are comparable units.
      // Only update heading when the rotational arc clearly dominates the pinch delta.
      const arcLen = angleDelta * (Math.PI / 180) * rotStartDist;
      if (arcLen > distDelta * 1.5) {
        mapRef.current.setHeading(rotStartHeading - (currAngle - rotStartAngle));
      }
    };
    const onRotEnd = () => { rotStartAngle = null; rotStartDist = null; };
    containerRef.current.addEventListener("touchstart", onRotStart, { passive: true });
    containerRef.current.addEventListener("touchmove",  onRotMove,  { passive: true });
    containerRef.current.addEventListener("touchend",   onRotEnd,   { passive: true });

    // Auto-open a spot navigated from My Spots
    const spot = location.state?.spot;
    if (spot) {
      skipInitialPanRef.current = true;
      setMode("places");
      modeRef.current = "places";
      mapRef.current.setCenter({ lat: spot.lat, lng: spot.lng });
      mapRef.current.setZoom(16);
      const syntheticPlace = {
        place_id: spot.place_id || `spot-${spot.id}`,
        name: spot.name,
        address: spot.address,
        lat: spot.lat,
        lng: spot.lng,
        is_sunny: null,
      };
      renderPlaceMarkers([syntheticPlace]);
      setSelectedPlace(syntheticPlace);
      window.history.replaceState({}, document.title);
      const token = localStorage.getItem("token");
      api.post("/places/sun-check", { lat: spot.lat, lng: spot.lng }, {
        headers: { Authorization: `Bearer ${token}` },
      })
        .then((res) => {
          setSelectedPlaceIsSunny(res.data.is_sunny);
          setPlacesSunAltitude(res.data.sun_altitude);
        })
        .catch(() => {});
    }
  }, [isLoaded]); // eslint-disable-line react-hooks/exhaustive-deps

  // Once the map exists and the state the restore effect set above has
  // actually landed (both can lag a render behind the mount effect that
  // kicked them off), draw the restored route the same way a freshly
  // computed one would be drawn. Declared after the map-creation effect
  // above deliberately: in the commit where isLoaded first flips true, that
  // effect runs first and sets mapRef.current (a ref write, visible
  // immediately, no extra render needed) — this effect running any earlier
  // in file order would see mapRef.current still null and never get a
  // second chance to fire, since a ref changing doesn't itself trigger a
  // re-render the way a dependency change does.
  useEffect(() => {
    if (!pendingRestoreDrawRef.current || !mapRef.current || !routeCoords || !routeSegments || !sunData) return;
    pendingRestoreDrawRef.current = false;
    drawRoute(mapRef.current, polylinesRef, routeCoords, routeSegments, sunData.sun_altitude, preference);
    drawSideGlow(mapRef.current, sideGlowRef, routeCoords, routeSegments, sunData.sun_altitude, preference);
    const bounds = new window.google.maps.LatLngBounds();
    routeCoords.forEach(([lat, lng]) => bounds.extend({ lat, lng }));
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!mapRef.current) return;
        window.google.maps.event.trigger(mapRef.current, "resize");
        mapRef.current.fitBounds(bounds, { top: 100, right: 20, bottom: 80, left: 20 });
      });
    });
  }, [isLoaded, routeCoords, routeSegments, sunData]); // eslint-disable-line react-hooks/exhaustive-deps

  // Pan to show both endpoints as soon as start, end and map are all ready
  useEffect(() => {
    if (!mapRef.current || !start || !end) return;
    const bounds = new window.google.maps.LatLngBounds();
    bounds.extend(start);
    bounds.extend(end);
    mapRef.current.fitBounds(bounds, { top: 80, right: 20, bottom: 30, left: 20 });
  }, [start, end, isLoaded]); // eslint-disable-line react-hooks/exhaustive-deps

  // Track the route's own day/night state, independent of wherever the
  // device physically is — see isNighttime above for why this matters.
  useEffect(() => {
    if (!start || !end) {
      setRouteSunAltitude(null);
      return;
    }
    setRouteSunAltitude(computeSunAltitude((start.lat + end.lat) / 2, (start.lng + end.lng) / 2));
  }, [start, end]);

  // Shared by the normal (plan-mode) location watcher below and the
  // Go-mode background watcher (further down) — just the "move the dot"
  // part, not the one-time pan/autocomplete-bias setup that only makes
  // sense before a route exists.
  function updateLocationMarker(lat, lng, accuracy) {
    if (!mapRef.current) return;
    lastFixRef.current = { lat, lng, accuracy, time: Date.now() };
    setCurrentLocation({ lat, lng });
    localStorage.setItem("bright_lat", lat);
    localStorage.setItem("bright_lng", lng);
    if (currentLocationMarkerRef.current) {
      currentLocationMarkerRef.current.setPosition({ lat, lng });
    } else {
      currentLocationMarkerRef.current = new window.google.maps.Marker({
        position: { lat, lng },
        map: mapRef.current,
        icon: {
          url: `data:image/svg+xml;charset=UTF-8,${plainDotSvg()}`,
          scaledSize: new window.google.maps.Size(22, 22),
          anchor: new window.google.maps.Point(11, 11),
        },
        zIndex: 1,
        title: "Your location",
      });
    }
  }

  // Show current location dot
  useEffect(() => {
    if (!isLoaded) return;

    let initialPanDone = false;
    let cancelled = false;

    function handlePosition(lat, lng, accuracy) {
      if (cancelled || !mapRef.current) return;
      updateLocationMarker(lat, lng, accuracy);
      if (!initialPanDone && !startRef.current) {
        if (!skipInitialPanRef.current) {
          mapRef.current.panTo({ lat, lng });
        }
        initialPanDone = true;
        fetchWeather(lat, lng);
      }
      if (!sunCheckedRef.current) {
        sunCheckedRef.current = true;
        setPlacesSunAltitude(computeSunAltitude(lat, lng));
        const bias = new window.google.maps.LatLngBounds(
          { lat: lat - 0.15, lng: lng - 0.15 },
          { lat: lat + 0.15, lng: lng + 0.15 },
        );
        locationBiasRef.current = bias;
        startAutocompleteRef.current?.setBounds(bias);
        endAutocompleteRef.current?.setBounds(bias);
        placeNameAutocompleteRef.current?.setBounds(bias);
      }
    }

    const stopWatching = watchPosition(
      { enableHighAccuracy: true, maximumAge: 10000 },
      handlePosition,
    );

    return () => {
      cancelled = true;
      stopWatching();
      if (currentLocationMarkerRef.current) {
        currentLocationMarkerRef.current.setMap(null);
        currentLocationMarkerRef.current = null;
      }
    };
  }, [isLoaded]);

  // While in Go mode, switch to a background-capable watcher so location
  // (and the turn announcements it drives) keep updating with the screen
  // locked — the plain Geolocation watcher above is not guaranteed to keep
  // delivering updates once backgrounded. Scoped entirely to goMode: the
  // normal watcher above is untouched and keeps handling plan-mode location.
  useEffect(() => {
    if (!goMode) return;
    let watcherId = null;
    let cancelled = false;

    BackgroundGeolocation.addWatcher(
      {
        backgroundTitle: "bright is navigating",
        backgroundMessage: "Tracking your walk and announcing turns.",
        requestPermissions: true,
        stale: false,
        distanceFilter: 5,
      },
      (location, error) => {
        if (cancelled || error || !location) return;
        updateLocationMarker(location.latitude, location.longitude, location.accuracy);
      },
    ).then((id) => {
      if (!cancelled) watcherId = id;
      else BackgroundGeolocation.removeWatcher({ id }).catch(() => {});
    }).catch(() => {
      // Not implemented on web (this plugin is native-only) — the regular
      // Geolocation watcher above keeps running regardless of goMode, so
      // Go mode still gets location on web, just without the background/
      // locked-screen reliability this plugin provides on iOS/Android.
    });

    return () => {
      cancelled = true;
      if (watcherId !== null) BackgroundGeolocation.removeWatcher({ id: watcherId }).catch(() => {});
    };
  }, [goMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // In Go mode, find which route segment the user is currently on
  useEffect(() => {
    if (!goMode || !currentLocation || !routeCoords) return;
    let minDist = Infinity;
    let nearestIdx = 0;
    routeCoords.forEach(([lat, lng], i) => {
      const d = (lat - currentLocation.lat) ** 2 + (lng - currentLocation.lng) ** 2;
      if (d < minDist) { minDist = d; nearestIdx = i; }
    });
    // Never regress — see maxGoSegmentIdxRef's declaration for why.
    nearestIdx = Math.max(nearestIdx, maxGoSegmentIdxRef.current);
    maxGoSegmentIdxRef.current = nearestIdx;
    setGoSegmentIdx(nearestIdx);

    const map = mapRef.current;
    if (map) {
      map.panTo(currentLocation);
      // Face the direction the *route* runs at this segment, not raw GPS
      // movement — consecutive live fixes are close together and noisy
      // (typical walking-speed accuracy), so a bearing computed from two of
      // them can swing wildly between updates even when walking in a
      // straight line, spinning the map. The route's own segment geometry
      // is fixed, so this only changes cleanly when you actually reach a
      // new segment (i.e. a real turn) — matching how Waze/turn-by-turn
      // nav apps orient the map.
      const segIdx = Math.min(Math.max(nearestIdx, 0), routeCoords.length - 2);
      const [lat1, lng1] = routeCoords[segIdx];
      const [lat2, lng2] = routeCoords[segIdx + 1];
      const bearing = computeBearing(lat1, lng1, lat2, lng2);
      map.setHeading(bearing);
      // Read back what the map actually did rather than assuming the
      // requested bearing took effect — if the map can't rotate it stays
      // north-up, and the compass must then stay pointing up with it.
      setMapHeading(map.getHeading() || 0);
    }
  }, [goMode, currentLocation]); // eslint-disable-line react-hooks/exhaustive-deps

  // Every Go-mode GPS fix: update the walker's pace, re-plan from where they
  // are if they've clearly left the route, and otherwise recheck the rest of
  // the route when it's due (pace drifting from plan, or periodically). Both
  // location watchers run in Go mode, so near-simultaneous duplicate fixes
  // are skipped rather than counted twice.
  useEffect(() => {
    if (!goMode || !routeCoords || !end || reroutingRef.current) return;
    const fix = lastFixRef.current;
    if (!fix || fix.time - lastFedFixTimeRef.current < 2000) return;
    lastFedFixTimeRef.current = fix.time;

    const trusted = fix.accuracy > 0 && fix.accuracy <= OFF_ROUTE.maxAccuracyM;
    const onRoute = trusted && distanceToRouteM(fix.lat, fix.lng, routeCoords) <= OFF_ROUTE.thresholdM;
    const progress = onRoute ? routeProgress(fix.lat, fix.lng, routeCoords) : null;
    if (progress) {
      lastAlongRef.current = progress.alongM;
      paceTrackerRef.current.add(fix.time, progressOffsetRef.current + progress.alongM, fix.lat, fix.lng);
    }

    if (fix.time < offRouteHoldUntilRef.current || haversineKm(fix.lat, fix.lng, end.lat, end.lng) < 0.05) {
      offRouteDetectorRef.current.reset();
      return;
    }
    if (offRouteDetectorRef.current.update(fix, routeCoords)) {
      rerouteFrom(fix);
      return;
    }

    if (!progress) return;
    const schedule = scheduleRef.current;
    const reason = decideRecheck({
      now: fix.time,
      lastCheckAt: schedule.lastCheckAt,
      walkedSinceCheckM: progress.alongM - schedule.alongAtCheck,
      remainingM: progress.totalM - progress.alongM,
      paceMps: paceTrackerRef.current.pace(fix.time),
      expectedArrivalAt: schedule.expectedArrivalAt,
      paused: paceTrackerRef.current.paused(fix.time),
      toNextTurnM: progress.toNextVertexM,
      sunUp: computeSunAltitude(fix.lat, fix.lng) > 0,
      busy: reroutingRef.current,
      stalePlan: schedule.stalePlan,
    });
    if (reason) recheckFrom(fix, progress, reason);
  }, [goMode, currentLocation]); // eslint-disable-line react-hooks/exhaustive-deps

  // A route length in meters, for schedule estimates.
  function routeLengthM(coords) {
    return coords?.length >= 2 ? routeProgress(coords[0][0], coords[0][1], coords).totalM : 0;
  }

  // Start (or restart, after a route switch) the plan's schedule: when the
  // walker should arrive at `speed` along `totalM`, starting now.
  function startSchedule(totalM, speed, { stalePlan = false } = {}) {
    const now = Date.now();
    scheduleRef.current = {
      expectedArrivalAt: now + (totalM / speed) * 1000, lastCheckAt: now, alongAtCheck: 0, stalePlan,
    };
  }

  // The new route (re-plan or recheck switch) starts where the walker is.
  function afterGoRouteSwitch(newCoords, speed) {
    progressOffsetRef.current += lastAlongRef.current;
    lastAlongRef.current = 0;
    lastSwitchAtRef.current = Date.now();
    maxGoSegmentIdxRef.current = 0;
    setGoSegmentIdx(0);
    activeTurnTargetRef.current = null;
    spokenTurnTargetRef.current = null;
    offRouteDetectorRef.current.reset();
    offRouteHoldUntilRef.current = Date.now() + 20_000;
    startSchedule(routeLengthM(newCoords), speed);
  }

  async function rerouteFrom(fix) {
    reroutingRef.current = true;
    setRerouteNotice("Off route — finding a new way…");
    if (voiceEnabled) {
      TextToSpeech.speak({ text: "You've left the route. Finding a new way.", lang: "en-US", category: "playback" })
        .catch(() => {});
    }
    const speed = paceTrackerRef.current.pace(Date.now()) ?? routePlannedSpeedRef.current;
    const ok = await planRoute({ origin: { lat: fix.lat, lng: fix.lng }, rerouting: true, walkingSpeed: speed });
    reroutingRef.current = false;
    offRouteDetectorRef.current.reset();
    if (ok && goModeRef.current) {
      afterGoRouteSwitch(lastAppliedRouteRef.current, speed);
      setRerouteNotice(null);
    } else {
      offRouteHoldUntilRef.current = Date.now() + 60_000;
      setRerouteNotice("Couldn't find a new route — keep following the original");
      setTimeout(() => setRerouteNotice(null), 6000);
    }
    track("Go Mode Rerouted", { success: !!ok, preference, pace_mps: speed });
  }

  // Re-plan the rest of the walk with the walker's real pace in the
  // background, and switch only if the new route is clearly better for the
  // rest of the walk than staying on this one (both judged under the same
  // sun timing). No announcement unless it switches.
  async function recheckFrom(fix, progress, reason) {
    reroutingRef.current = true;
    const now = Date.now();
    const schedule = scheduleRef.current;
    schedule.lastCheckAt = now;
    schedule.alongAtCheck = progress.alongM;
    schedule.stalePlan = false;
    const pace = paceTrackerRef.current.pace(now);
    const speed = pace ?? routePlannedSpeedRef.current;
    const rest = remainingCoords(fix.lat, fix.lng, routeCoords);
    let currentFraction = null;
    let newFraction = null;
    let newCoords = null;
    const result = await planRoute({
      origin: { lat: fix.lat, lng: fix.lng }, rerouting: true, walkingSpeed: speed,
      accept: async (candidate) => {
        if (!candidate.shadowAvailable || !goModeRef.current) return false;
        const restSegments = await candidate.analyzeSegments(rest);
        currentFraction = preferredFraction(rest, restSegments, preference);
        newFraction = preferredFraction(candidate.waypoints, candidate.segments, preference);
        newCoords = candidate.waypoints;
        return Date.now() - lastSwitchAtRef.current >= RECHECK.intervalMs
          && isClearlyBetter(newFraction, currentFraction);
      },
    }).catch(() => false);
    reroutingRef.current = false;
    const switched = result === true && goModeRef.current;
    if (switched) {
      afterGoRouteSwitch(newCoords, speed);
      const message = preference === "shade" ? "Found a shadier way" : "Found a sunnier way";
      setRerouteNotice(message);
      setTimeout(() => setRerouteNotice(null), 5000);
      if (voiceEnabled) {
        TextToSpeech.speak({ text: `${message}.`, lang: "en-US", category: "playback" }).catch(() => {});
      }
    } else {
      // Kept the current route: its arrival estimate now reflects the real
      // pace, so drift is measured from here rather than re-triggering.
      const remainingM = progress.totalM - progress.alongM;
      schedule.expectedArrivalAt = Date.now() + (remainingM / speed) * 1000;
    }
    track("Go Mode Rechecked", {
      reason, switched, preference, pace_mps: pace,
      current_fraction: currentFraction, new_fraction: newFraction,
    });
  }

  // Compute the turn hint for the banner, and speak brand-new instructions
  // exactly once. getUpcomingTurn mutates activeTurnTargetRef as its own
  // hysteresis side effect, so it must be called from exactly one place
  // (here) rather than also inline in render — see activeTurnTargetRef's
  // declaration. turn.text keeps changing every call as the distance ticks
  // down even for the "same" instruction, so "new instruction" is detected
  // by comparing activeTurnTargetRef's value (the waypoint index it's
  // currently pinned to) against what was last spoken, not by comparing text.
  useEffect(() => {
    if (!goMode) {
      setTurnHint(null);
      spokenTurnTargetRef.current = null;
      TextToSpeech.stop().catch(() => {});
      return;
    }
    const turn = getUpcomingTurn(routeCoords, routeSegments, goSegmentIdx, currentLocation, activeTurnTargetRef);
    setTurnHint(turn);
    if (turn && activeTurnTargetRef.current !== spokenTurnTargetRef.current) {
      spokenTurnTargetRef.current = activeTurnTargetRef.current;
      if (voiceEnabled) {
        TextToSpeech.speak({ text: turn.text, lang: "en-US", category: "playback" }).catch(() => {});
      }
    }
  }, [goMode, goSegmentIdx, currentLocation]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fade the portion of the route already walked, so it's visually distinct
  // from what's ahead. polylinesRef holds one polyline per segment, in the
  // same order drawRoute created them in, so index i here lines up exactly
  // with goSegmentIdx.
  useEffect(() => {
    if (!goMode) {
      // Restore full opacity in case a previous Go session left segments faded.
      polylinesRef.current.forEach((p) => p.setOptions({ strokeOpacity: 1 }));
      return;
    }
    polylinesRef.current.forEach((polyline, i) => {
      polyline.setOptions({ strokeOpacity: i < goSegmentIdx ? 0.25 : 1 });
    });
  }, [goMode, goSegmentIdx]);

  // Compass heading while navigating — shows which way the phone is
  // physically pointed (works standing still), not the direction of travel.
  // iOS requires this to be requested from a user gesture, which the "Go"
  // tap that sets goMode true satisfies.
  useEffect(() => {
    goModeRef.current = goMode;
    if (!goMode) {
      setDeviceHeading(null);
      return;
    }

    function handleOrientation(event) {
      // Belt-and-suspenders: even if this listener somehow outlives Go mode
      // (e.g. a late-arriving event from just before removeEventListener
      // takes effect), never let it touch state once Go mode is off — this
      // is what drives the map's rotation, so a leaked update here would
      // otherwise look like "the compass is moving the map on its own."
      if (!goModeRef.current) return;

      // iOS WKWebView gives compass heading directly (0 = north, clockwise).
      // Other platforms only expose `alpha` (device rotation around z from
      // an arbitrary start point, counter-clockwise) — 360-alpha is the
      // standard approximation, not a true compass without a magnetometer
      // fusion the browser doesn't expose, but it's the best available.
      const heading =
        typeof event.webkitCompassHeading === "number"
          ? event.webkitCompassHeading
          : event.alpha != null
          ? (360 - event.alpha) % 360
          : null;
      if (heading == null) return;

      const now = Date.now();
      if (now - lastHeadingUpdateRef.current < 100) return; // throttle to ~10fps
      lastHeadingUpdateRef.current = now;
      setDeviceHeading(heading);
    }

    let cancelled = false;
    function attach() {
      if (cancelled) return;
      window.addEventListener("deviceorientation", handleOrientation);
    }

    if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
      DeviceOrientationEvent.requestPermission().then((state) => {
        if (state === "granted") attach();
      }).catch(() => {});
    } else {
      attach();
    }

    return () => {
      cancelled = true;
      window.removeEventListener("deviceorientation", handleOrientation);
    };
  }, [goMode]);

  // Rotate the location marker to match the compass heading (snapped onto
  // the road's actual direction) while navigating; revert to the plain dot
  // the moment we're not (no heading, or Go stopped).
  useEffect(() => {
    const marker = currentLocationMarkerRef.current;
    if (!marker) return;
    const snapped = goMode ? snapHeadingToRoute(deviceHeading, routeCoords, goSegmentIdx) : null;
    if (goMode && snapped != null) {
      marker.setIcon({
        url: `data:image/svg+xml;charset=UTF-8,${headingDotSvg(snapped)}`,
        scaledSize: new window.google.maps.Size(32, 32),
        anchor: new window.google.maps.Point(16, 16),
      });
    } else {
      marker.setIcon({
        url: `data:image/svg+xml;charset=UTF-8,${plainDotSvg()}`,
        scaledSize: new window.google.maps.Size(22, 22),
        anchor: new window.google.maps.Point(11, 11),
      });
    }
  }, [goMode, deviceHeading, routeCoords, goSegmentIdx]);

  // Re-register click listener whenever start/end change
  useEffect(() => {
    if (!mapRef.current) return;
    const map = mapRef.current;
    window.google.maps.event.clearListeners(map, "click");

    map.addListener("click", async (e) => {
      if (modeRef.current === "places") {
        setError(null);
        setUsedFallbackRouting(false);
        setNoShadeAvailable(false);
        setRouteStats(null);
        setSelectedPlace(null);
        return;
      }
      // Once a route is planned (or being planned), a plain map tap
      // shouldn't touch it at all — only clearing an address field (or
      // Reset) should. Without this, tapping anywhere on the map after
      // planning a route silently replaced the end point and wiped it.
      // Before that, with both pins down but Plan Route not yet hit, a tap
      // moves the destination pin (handled below).
      if (startRef.current && endRef.current && (sunDataRef.current || planningRef.current)) return;

      setError(null);
      setUsedFallbackRouting(false);
      setNoShadeAvailable(false);
      setRouteStats(null);
      const coords = { lat: e.latLng.lat(), lng: e.latLng.lng() };
      const geocoder = new window.google.maps.Geocoder();
      const result = await geocoder.geocode({ location: coords });
      const address = addressFromGeocodeResult(result.results[0]) || "";

      if (!startRef.current) {
        setStart(coords);
        setStartAddress(address);
        setStartIsMine(false);
        setPlacesSunAltitude(computeSunAltitude(coords.lat, coords.lng));
      } else {
        setEnd(coords);
        setEndAddress(address);
        setEndIsMine(false);
        setPlacesSunAltitude(computeSunAltitude(coords.lat, coords.lng));
        clearPolylines(polylinesRef);
        clearSideGlow(sideGlowRef);
        setSunData(null);
        setSavedRouteName(null);
        setRouteSaved(false);
      }
    });
  }, [isLoaded]);

  // Sync start marker
  useEffect(() => {
    if (!mapRef.current) return;
    if (startMarkerRef.current) {
      startMarkerRef.current.setMap(null);
      startMarkerRef.current = null;
    }
    if (start) {
      const pinColor = isNighttime ? "#3D6E8C" : (preference === "shade" ? "#7AB3CF" : "#FFD600");
      startMarkerRef.current = new window.google.maps.Marker({
        position: start,
        // Hidden in Go mode — it'd overlap the live location dot, which
        // marks the same point once navigation begins.
        map: goMode ? null : mapRef.current,
        icon: {
          url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="36" viewBox="0 0 24 36"><path fill="${pinColor}" stroke="#fff" stroke-width="1.5" d="M12 0C5.4 0 0 5.4 0 12c0 9 12 24 12 24S24 21 24 12C24 5.4 18.6 0 12 0z"/><circle cx="12" cy="12" r="5" fill="white"/></svg>`)}`,
          scaledSize: new window.google.maps.Size(24, 36),
          anchor: new window.google.maps.Point(12, 36),
        },
      });
    }
  }, [start, isLoaded, preference, isNighttime, goMode]); // eslint-disable-line react-hooks/exhaustive-deps

  // Sync end marker
  useEffect(() => {
    if (!mapRef.current) return;
    if (endMarkerRef.current) {
      endMarkerRef.current.setMap(null);
      endMarkerRef.current = null;
    }
    if (end) {
      const pinColor = isNighttime ? "#2D5070" : (preference === "shade" ? "#4A7090" : "#f5ae0a");
      endMarkerRef.current = new window.google.maps.Marker({
        position: end,
        map: mapRef.current,
        icon: {
          url: `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="24" height="36" viewBox="0 0 24 36"><path fill="${pinColor}" stroke="#fff" stroke-width="1.5" d="M12 0C5.4 0 0 5.4 0 12c0 9 12 24 12 24S24 21 24 12C24 5.4 18.6 0 12 0z"/><circle cx="12" cy="12" r="5" fill="white"/></svg>`)}`,
          scaledSize: new window.google.maps.Size(24, 36),
          anchor: new window.google.maps.Point(12, 36),
        },
      });
    }
  }, [end, isLoaded, preference, isNighttime]); // eslint-disable-line react-hooks/exhaustive-deps

  // Teach the account its usual pace from this walk (see
  // POST /users/me/walk-pace), so its next plan is timed for it. Only for
  // walks long enough to be representative, at a plausible walking pace.
  function reportWalkPace() {
    const token = localStorage.getItem("token");
    const distanceM = progressOffsetRef.current + lastAlongRef.current;
    const movingS = paceTrackerRef.current.movingMs() / 1000;
    if (!user || !token || distanceM < 300 || movingS < 300) return;
    const pace = distanceM / movingS;
    if (pace < RECHECK.minSpeedMps || pace > RECHECK.maxSpeedMps) return;
    api.post(
      "/users/me/walk-pace",
      { distance_m: distanceM, moving_s: movingS },
      { headers: { Authorization: `Bearer ${token}` } },
    )
      .then((res) => updateUser({ usual_walking_speed_mps: res.data.usual_walking_speed_mps }))
      .catch(() => {});
    track("Recorded Walk Pace", { pace_mps: Math.round(pace * 100) / 100, distance_m: Math.round(distanceM) });
  }

  function exitGoMode() {
    reportWalkPace();
    setGoMode(false);
    const map = mapRef.current;
    if (map) {
      map.setHeading(0);
      setMapHeading(0);
      if (preGoZoomRef.current != null) {
        map.setZoom(preGoZoomRef.current);
        preGoZoomRef.current = null;
      }
    }
  }

  function togglePreference() {
    setPreference((p) => {
      const next = p === "sun" ? "shade" : "sun";
      track("Toggled Preference", { preference: next, mode });
      return next;
    });
    clearPolylines(polylinesRef);
    clearSideGlow(sideGlowRef);
    setSunData(null);
  }

  // Click-outside-to-close for the detour tolerance popover.
  useEffect(() => {
    if (!detourPopoverOpen) return;
    function handleClickOutside(e) {
      if (detourPopoverRef.current && !detourPopoverRef.current.contains(e.target)) {
        setDetourPopoverOpen(false);
        setDetourInfoOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [detourPopoverOpen]);

  // The detour control hides after sunset, so don't leave its popover open
  // underneath to pop back up when the route moves somewhere in daylight.
  useEffect(() => {
    if (isNighttime) {
      setDetourPopoverOpen(false);
      setDetourInfoOpen(false);
    }
  }, [isNighttime]);

  async function selectDetourPreset(value) {
    setDetourPopoverOpen(false);
    setDetourInfoOpen(false);
    if (detourOverride === value) return;
    const previousValue = detourOverride;
    setDetourOverride(value);
    track("Changed Detour Preset", { pref_max_detour: value, logged_in: !!user });
    // If a route is already on screen, it was calculated under the old
    // setting — offer to re-plan rather than silently leaving a stale
    // route displayed under the new preference.
    if (routeCoords && start && end && !planning) {
      setShowReplanBanner(true);
    }
    // Anonymous users get the value applied to this session only — no
    // account to persist it to, and no reason to interrupt them for one
    // (only Save Route/Spot prompts sign-in, matching every other
    // default-available Plan Route feature).
    if (!user) return;
    setDetourSaving(true);
    try {
      const token = localStorage.getItem("token");
      const res = await api.patch(
        "/users/me",
        { pref_max_detour: value },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      updateUser({ pref_max_detour: res.data.pref_max_detour });
    } catch (err) {
      console.error("Failed to save detour preference:", err);
      // The in-session value (already applied above) still works for
      // routing — only persisting it to the account failed, so this is a
      // quieter, non-blocking notice rather than setError's route-planning
      // banner.
      setDetourOverride(previousValue);
      setError("Couldn't save detour setting to your account — try again");
    } finally {
      setDetourSaving(false);
    }
  }

  function checkCoverage(newStart, newEnd) {
    if (!regions?.length) {
      setCoverageNotice(null);
      return true;
    }
    const points = [newStart, newEnd].filter(Boolean);
    const uncoveredPoint = points.find((p) => !isCovered(p.lat, p.lng, regions));
    if (uncoveredPoint) {
      setCoverageNotice(uncoveredPoint);
      setNotifyStatus("idle");
      return false;
    }
    setCoverageNotice(null);
    return true;
  }

  async function handleNotifyMe() {
    if (!coverageNotice || notifyStatus !== "idle") return;
    if (!user) { setAuthPromptOpen(true); return; }
    setNotifyStatus("sending");
    const token = localStorage.getItem("token");
    try {
      await api.post(
        "/regions/notify",
        { lat: coverageNotice.lat, lng: coverageNotice.lng },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      track("Requested Region Notify");
      setNotifyStatus("done");
    } catch (_) {
      setNotifyStatus("idle");
    }
  }

  // Wipes a computed route whenever an endpoint changes.
  function clearRouteResult() {
    setPlanRequested(false);
    clearPolylines(polylinesRef);
    clearSideGlow(sideGlowRef);
    setSunData(null);
    setSavedRouteName(null);
    setRouteSaved(false);
    setError(null);
    setUsedFallbackRouting(false);
    setNoShadeAvailable(false);
    setRouteStats(null);
  }

  function setEndpoint(type, coords, address, { mine = false } = {}) {
    if (type === "start") {
      setStart(coords); setStartAddress(address); setStartIsMine(mine);
    } else {
      setEnd(coords); setEndAddress(address); setEndIsMine(mine);
    }
    clearRouteResult();
    setPlacesSunAltitude(computeSunAltitude(coords.lat, coords.lng));
    checkCoverage(type === "start" ? coords : startRef.current, type === "end" ? coords : endRef.current);
    if (!mine) mapRef.current?.panTo(coords);
  }

  // A "Your location" endpoint still gets a real street address behind the
  // scenes — that's what saving a route stores.
  function geocodeMyLocation(type, coords) {
    new window.google.maps.Geocoder().geocode({ location: coords }, (results) => {
      // The user may have picked something else while this was in flight.
      if (!(type === "start" ? startIsMineRef.current : endIsMineRef.current)) return;
      const address = addressFromGeocodeResult(results?.[0]) || "My location";
      if (type === "start") setStartAddress(address); else setEndAddress(address);
    });
  }

  function pickMyLocation(type) {
    const coords = currentLocationRef.current;
    if (!coords) return;
    if (type === "start") startIsMineRef.current = true; else endIsMineRef.current = true;
    setEndpoint(type, coords, "", { mine: true });
    geocodeMyLocation(type, coords);
  }

  function pickRecent(type, recent) {
    setRecents(addRecentSearch(user?.id, recent));
    setEndpoint(type, { lat: recent.lat, lng: recent.lng },
      fieldLabelForPlace({ name: recent.name, formatted_address: recent.address }));
  }

  function typeInField(type, text) {
    if (type === "start") {
      setStartAddress(text); setStart(null); setStartIsMine(false);
    } else {
      setEndAddress(text); setEnd(null); setEndIsMine(false);
    }
    clearRouteResult();
  }

  function clearField(type) {
    if (type === "start") {
      setStartAddress(""); setStart(null); setStartIsMine(false);
    } else {
      setEndAddress(""); setEnd(null); setEndIsMine(false);
    }
    setCoverageNotice(null);
    setNotifyStatus("idle");
    clearRouteResult();
  }

  function swapEndpoints() {
    setStart(end); setEnd(start);
    setStartAddress(endAddress); setEndAddress(startAddress);
    setStartIsMine(endIsMine); setEndIsMine(startIsMine);
    clearRouteResult();
    if (start || end) checkCoverage(end, start);
  }

  function handlePlaceSelected(type) {
    const autocomplete =
      type === "start"
        ? startAutocompleteRef.current
        : endAutocompleteRef.current;
    const place = autocomplete.getPlace();
    if (!place.geometry) return;

    const coords = {
      lat: place.geometry.location.lat(),
      lng: place.geometry.location.lng(),
    };
    const address = place.formatted_address || place.name || "";
    setRecents(addRecentSearch(user?.id, { name: place.name || address, address, ...coords }));
    const label = fieldLabelForPlace(place);

    setPlacesSunAltitude(computeSunAltitude(coords.lat, coords.lng));
    if (type === "start") {
      setStart(coords);
      setStartAddress(label);
      setStartIsMine(false);
      clearPolylines(polylinesRef);
      clearSideGlow(sideGlowRef);
      setSunData(null);
      setSavedRouteName(null);
      setRouteSaved(false);
      checkCoverage(coords, endRef.current);
    } else {
      setEnd(coords);
      setEndAddress(label);
      setEndIsMine(false);
      clearPolylines(polylinesRef);
      clearSideGlow(sideGlowRef);
      setSunData(null);
      setSavedRouteName(null);
      setRouteSaved(false);
      checkCoverage(startRef.current, coords);
    }
    mapRef.current?.panTo(coords);
  }

  function roughDistanceKm(a, b) {
    const dLat = (a.lat - b.lat) * 111;
    const dLng = (a.lng - b.lng) * 111 * Math.cos((a.lat * Math.PI) / 180);
    return Math.sqrt(dLat * dLat + dLng * dLng);
  }

  async function fetchWeather(lat, lng) {
    const token = localStorage.getItem("token");
    try {
      const r = await api.post(
        "/weather/current",
        { lat, lng },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      setWeather(r.data);
      setPlacesSunAltitude(r.data.sun_altitude);
      weatherLocationRef.current = { lat, lng };
    } catch (_) { /* weather is non-critical */ }
  }

  // Shared by a freshly computed route (planRoute) and a route restored
  // from the session cache (see the restore effect below) — both end up
  // drawing the same waypoints/segments onto the map the same way, so this
  // is the single place that logic lives.
  function applyRouteResult(waypoints, segments, sunAltitude, sunAzimuth, date, shadowAvailable, pref, { fitBounds = true } = {}) {
    // Tell the user when "shade" couldn't do anything — e.g. no shaded
    // street reachable near this route at the sun's current position —
    // rather than silently handing back what looks like an ordinary sun
    // route with no explanation. Weighted by the distance each segment
    // actually covers, not a plain count of segments: shadow-analyze's
    // segments array is only as long as the (often just a handful of
    // points, post-simplification) waypoint list, so consecutive
    // waypoints can be meters or hundreds of meters apart — a single
    // shaded segment on a short hop would otherwise skew a count-based
    // fraction far more than that segment's real share of the route.
    if (pref === "shade" && shadowAvailable && segments?.length && waypoints.length === segments.length) {
      let sunnyKm = 0;
      let totalKm = 0;
      for (let i = 1; i < waypoints.length; i++) {
        const segKm = haversineKm(waypoints[i - 1][0], waypoints[i - 1][1], waypoints[i][0], waypoints[i][1]);
        totalKm += segKm;
        if (!segments[i].shaded) sunnyKm += segKm;
      }
      setNoShadeAvailable(totalKm > 0 && sunnyKm / totalKm >= 0.9);
    } else {
      setNoShadeAvailable(false);
    }

    setRouteStats(formatRouteStats(waypoints));
    setSunData({ sun_altitude: sunAltitude, sun_azimuth: sunAzimuth, date, shadow_available: shadowAvailable });
    setPlacesSunAltitude(sunAltitude);
    setRouteCoords(waypoints);
    setRouteSegments(segments);
    drawRoute(mapRef.current, polylinesRef, waypoints, segments, sunAltitude, pref);
    drawSideGlow(mapRef.current, sideGlowRef, waypoints, segments, sunAltitude, pref);

    // Go mode's re-plan keeps the map following the walker instead.
    if (!fitBounds) return;
    const bounds = new window.google.maps.LatLngBounds();
    waypoints.forEach(([lat, lng]) => bounds.extend({ lat, lng }));
    // setRouteStats/setSunData above make a stats panel appear as a flex
    // sibling above the map, shrinking the map's actual rendered height —
    // fitBounds computed synchronously here would zoom to fit the
    // pre-shrink (taller) area, then look over-zoomed once the layout
    // settles into its smaller final size. Deferring two frames lets that
    // reflow finish, and triggering "resize" makes the map re-measure its
    // container before we fit to it.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!mapRef.current) return;
        window.google.maps.event.trigger(mapRef.current, "resize");
        // Extra top/bottom clearance beyond the pre-calc fitBounds — once
        // a route exists, the weather/compass badges and the sunny/shaded
        // legend both overlay the map and would otherwise sit on top of
        // the endpoint pins.
        mapRef.current.fitBounds(bounds, { top: 100, right: 20, bottom: 80, left: 20 });
      });
    });
  }

  // `origin` overrides the start pin — Go mode re-plans from the walker's
  // current position when they leave the route. `rerouting` keeps that quiet:
  // the current route, stats panel, Go/Stop button and map position all stay
  // put until the new route is ready, and failures don't raise the error
  // panel (the caller tells the user instead). `walkingSpeed` (m/s) is the
  // walker's measured pace, for timing the sun along the route. `accept`,
  // for Go mode's background recheck, sees the candidate before it's shown
  // and can decline it; rechecks never fall back to Google Directions, whose
  // routes carry no sun/shade to compare. Returns true when a route was
  // applied, "declined" when `accept` turned it down, false on failure.
  async function planRoute({ origin = start, rerouting = false, walkingSpeed = null, accept = null } = {}) {
    if (!rerouting) {
      setPlanRequested(true);
      setError(null);
      setSunData(null);
      setUsedFallbackRouting(false);
      setNoShadeAvailable(false);
      setShowReplanBanner(false);
      if (!checkCoverage(origin, end)) return false;
    }
    const fail = (message) => {
      if (!rerouting) setError(message);
      return false;
    };

    // Fail fast on an obviously-too-far route before hitting the backend at
    // all — the real walking distance can only be >= this straight-line
    // distance, so if even that already exceeds the cap there's no point
    // waiting on optimized-route (which can itself fail to find a path
    // within its search area for a long/barrier-crossing route, triggering
    // a confusing "sun/shade unavailable" fallback) or Google Directions.
    const straightLineKm = haversineKm(origin.lat, origin.lng, end.lat, end.lng);
    if (straightLineKm > 5) {
      return fail("This route is over 5 km long — choose a shorter walk for accurate sun/shade routing");
    }

    if (!rerouting) {
      setPlanning(true);
      clearPolylines(polylinesRef);
      clearSideGlow(sideGlowRef);
    }
    try {
      const token = localStorage.getItem("token");
      const midLat = (origin.lat + end.lat) / 2;
      const midLng = (origin.lng + end.lng) / 2;

      // Resolve local time at the route's location, not the user's device timezone
      const tzRes = await api.get(
        "https://maps.googleapis.com/maps/api/timezone/json",
        {
          params: {
            location: `${midLat},${midLng}`,
            timestamp: Math.floor(Date.now() / 1000),
            key: API_KEY,
          },
        },
      );
      const timeZoneId = tzRes.data.timeZoneId || "UTC";
      // sv-SE gives "YYYY-MM-DD HH:MM:SS" — replace space with T for ISO
      // format, plus the location's UTC offset so the backend can place the
      // sun at the actual moment (it treats an offset-less time as "now").
      const offsetMin = Math.round(((tzRes.data.rawOffset ?? 0) + (tzRes.data.dstOffset ?? 0)) / 60);
      const pad = (n) => String(n).padStart(2, "0");
      const datetime = new Date()
        .toLocaleString("sv-SE", { timeZone: timeZoneId })
        .replace(" ", "T")
        + `${offsetMin < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offsetMin) / 60))}:${pad(Math.abs(offsetMin) % 60)}`;

      // Try OSM-optimized routing; fall back to Google Directions if unavailable
      const requestOptimizedRoute = () => api.post(
        "/sun/optimized-route",
        {
          start: [origin.lat, origin.lng], end: [end.lat, end.lng], datetime, preference,
          max_detour: detourOverride,
          ...(walkingSpeed ? { walking_speed_mps: walkingSpeed } : {}),
        },
        { headers: { Authorization: `Bearer ${token}` }, timeout: 35000 },
      );

      let waypoints;
      let segmentKinds = null;
      let fallbackRoutingUsed = false;
      try {
        let routeRes;
        try {
          routeRes = await requestOptimizedRoute();
        } catch (firstAttemptErr) {
          // Most failures here are transient (a slow response, a brief
          // rate-limit or cache-lock blip) rather than "no route actually
          // exists" — one quick retry absorbs those silently instead of
          // alarming the user over something that resolves a second later.
          console.warn(
            "optimized-route failed once, retrying:",
            firstAttemptErr?.response?.status, firstAttemptErr?.message,
          );
          await new Promise((resolve) => setTimeout(resolve, 800));
          routeRes = await requestOptimizedRoute();
        }
        waypoints = routeRes.data.waypoints;
        segmentKinds = routeRes.data.segment_kinds ?? null;
      } catch (optimizedRouteErr) {
        if (accept) return false;
        // Logged so an intermittent failure here (seen recurring with no
        // obvious cause) can actually be diagnosed next time instead of
        // being silently swallowed by the fallback below.
        console.error(
          "optimized-route failed, falling back to Google Directions:",
          optimizedRouteErr?.response?.status,
          optimizedRouteErr?.response?.data,
          optimizedRouteErr?.message,
        );
        // Google Directions has no concept of sun/shade — this route will
        // look identical regardless of preference, so the user must be told.
        setUsedFallbackRouting(true);
        fallbackRoutingUsed = true;
        const directionsService = new window.google.maps.DirectionsService();
        const result = await directionsService.route({
          origin,
          destination: end,
          travelMode: window.google.maps.TravelMode.WALKING,
        });
        if (!result.routes?.length) throw new Error("No route found");
        if (result.routes[0].legs[0].distance.value > 5000) {
          return fail("This route is over 5 km long — choose a shorter walk for accurate sun/shade routing");
        }
        waypoints = result.routes[0].overview_path.map((p) => [p.lat(), p.lng()]);
      }

      // Distance check (covers OSM path which may differ from straight-line)
      const distKm = waypoints.reduce((sum, pt, i) => {
        if (i === 0) return 0;
        return sum + haversineKm(waypoints[i - 1][0], waypoints[i - 1][1], pt[0], pt[1]);
      }, 0);
      if (distKm > 5) {
        return fail("This route is over 5 km long — choose a shorter walk for accurate sun/shade routing");
      }

      // Shadow-analyze the path — sun_altitude/azimuth come from this response
      const analyze = (coordinates) => api.post(
        "/sun/shadow-analyze",
        { coordinates, datetime, ...(walkingSpeed ? { walking_speed_mps: walkingSpeed } : {}) },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      const shadowRes = await analyze(waypoints);
      const { sun_altitude, sun_azimuth, date, segments, shadow_available } = shadowRes.data;
      // Crosswalk/sidewalk kinds ride along on the segments themselves, so
      // the session cache and every consumer of routeSegments get them too.
      if (segmentKinds) segments.forEach((seg, i) => { seg.kind = segmentKinds[i] ?? null; });

      if (accept && !(await accept({
        waypoints, segments, shadowAvailable: shadow_available,
        analyzeSegments: async (coords) => (await analyze(coords)).data.segments,
      }))) {
        return "declined";
      }
      routePlannedAtRef.current = Date.now();
      routePlannedSpeedRef.current = walkingSpeed ?? user?.usual_walking_speed_mps ?? RECHECK.defaultSpeedMps;
      lastAppliedRouteRef.current = waypoints;

      applyRouteResult(
        waypoints, segments, sun_altitude, sun_azimuth, date, shadow_available, preference,
        { fitBounds: !rerouting },
      );
      track("Planned Route", {
        rerouted: rerouting,
        preference,
        distance_km: Math.round(distKm * 10) / 10,
        used_fallback_routing: fallbackRoutingUsed,
        shadow_available,
      });

      if (
        !weatherLocationRef.current ||
        roughDistanceKm({ lat: midLat, lng: midLng }, weatherLocationRef.current) > 20
      ) {
        fetchWeather(midLat, midLng);
      }
      return true;
    } catch (err) {
      console.error("planRoute error:", err);
      return fail("Could not fetch route. Please try again.");
    } finally {
      setPlanning(false);
    }
  }

  async function saveRoute() {
    if (!saveForm?.name?.trim()) {
      setSaveError("Name is required.");
      return;
    }
    setSaveError(null);
    try {
      const token = localStorage.getItem("token");
      const res = await api.post(
        "/routes",
        {
          name: saveForm.name.trim(),
          description: saveForm.description?.trim() || null,
          start_lat: start.lat,
          start_lng: start.lng,
          end_lat: end.lat,
          end_lng: end.lng,
          start_address: startAddress.split(",")[0].trim() || null,
          end_address: endAddress.split(",")[0].trim() || null,
          preference,
          route_path: routeCoords
            ? JSON.stringify(
                routeCoords.filter((_, i) => i % Math.max(1, Math.floor(routeCoords.length / 60)) === 0)
              )
            : null,
        },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      setSavedRouteId(res.data.id);
      setSavedRouteName(saveForm.name.trim());
      setSaveForm(null);
      setRouteSaved(true);
      track("Saved Route", { preference });
    } catch {
      setSaveError("Could not save route. Please try again.");
    }
  }

  async function shareRoute() {
    try {
      const token = localStorage.getItem("token");
      const res = await api.post(`/routes/${savedRouteId}/share`, {}, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const url = `${import.meta.env.VITE_APP_URL || window.location.origin}/share/${res.data.share_token}`;
      const canShare = (await Share.canShare()).value;
      if (canShare) {
        await Share.share({ title: "Check out this route on bright", url, dialogTitle: "Share route" });
      } else {
        await navigator.clipboard.writeText(url);
        setShareCopied(true);
        setTimeout(() => setShareCopied(false), 2000);
      }
      track("Shared Route");
    } catch { /* ignore */ }
  }

  async function sharePlace(place) {
    const url = `https://maps.google.com/?q=${place.lat},${place.lng}`;
    try {
      const canShare = (await Share.canShare()).value;
      if (canShare) {
        await Share.share({ title: place.name, text: `Check out ${place.name}!`, url, dialogTitle: "Share place" });
      } else {
        await navigator.clipboard.writeText(`${place.name} - ${url}`);
        setSharePlaceCopied(true);
        setTimeout(() => setSharePlaceCopied(false), 2000);
      }
      track("Shared Place");
    } catch { /* ignore */ }
  }

  // Fetch full place details whenever a marker is selected
  useEffect(() => {
    if (!selectedPlace) { setPlaceDetails(null); setSelectedPlaceIsSunny(null); return; }
    setPlaceDetails(null);
    setSelectedPlaceIsSunny(null);
    setShowAllReviews(false);
    setPanelExpanded(false);
    setPlaceDetailsLoading(true);
    const token = localStorage.getItem("token");
    api.get(`/places/${selectedPlace.place_id}/details`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => setPlaceDetails(res.data))
      .catch(() => {})
      .finally(() => setPlaceDetailsLoading(false));
  }, [selectedPlace]); // eslint-disable-line react-hooks/exhaustive-deps

  // Update pin size/colour when selection changes
  useEffect(() => {
    Object.values(placeMarkersMapRef.current).forEach(({ marker, place }) => {
      const selected = selectedPlace?.place_id === place.place_id;
      const color = selected
        ? (isNighttime ? "#2D5070" : (place.is_sunny ? "#D4940A" : "#3D6E8C"))
        : (isNighttime ? "#3D6E8C" : (place.is_sunny ? "#FFD600" : "#5E8FAD"));
      marker.setIcon(placeMarkerSvg(color, place.name, selected));
      marker.setZIndex(selected ? 3 : 2);
    });
  }, [selectedPlace]); // eslint-disable-line react-hooks/exhaustive-deps

  function clearPlaceMarkers() {
    placeMarkersRef.current.forEach((m) => m.setMap(null));
    placeMarkersRef.current = [];
    placeMarkersMapRef.current = {};
  }

  function renderPlaceMarkers(places) {
    clearPlaceMarkers();
    places.forEach((place) => {
      const pinColor = isNighttime ? "#3D6E8C" : (place.is_sunny ? "#FFD600" : "#5E8FAD");
      const marker = new window.google.maps.Marker({
        position: { lat: place.lat, lng: place.lng },
        map: mapRef.current,
        icon: placeMarkerSvg(pinColor, place.name, false),
        title: place.name,
        zIndex: 2,
      });
      marker.addListener("click", () => {
        setSelectedPlace(place);
        mapRef.current?.panTo({ lat: place.lat, lng: place.lng });
      });
      placeMarkersRef.current.push(marker);
      placeMarkersMapRef.current[place.place_id] = { marker, place };
    });
  }

  async function searchPlaces() {
    if (!mapRef.current) return;
    const center = {
      lat: mapRef.current.getCenter().lat(),
      lng: mapRef.current.getCenter().lng(),
    };

    // Compute radius to cover the visible map viewport
    const viewportBounds = mapRef.current.getBounds();
    let radius = 500;
    if (viewportBounds) {
      const ne = viewportBounds.getNorthEast();
      const dLat = Math.abs(ne.lat() - center.lat) * 111000;
      const dLng = Math.abs(ne.lng() - center.lng) * 111000 * Math.cos(center.lat * Math.PI / 180);
      radius = Math.round(Math.sqrt(dLat * dLat + dLng * dLng));
    }
    // 2000m is the backend's hard cap (PlaceSearchRequest.validate_radius) —
    // clamping to a looser value here let a zoomed-out map viewport send a
    // radius the API would then reject outright with a 422.
    const MAX_SEARCH_RADIUS_M = 2000;
    radius = Math.min(radius, MAX_SEARCH_RADIUS_M);

    setError(null);
    setSelectedPlace(null);
    setPlacesSearching(true);
    clearPlaceMarkers();

    try {
      const token = localStorage.getItem("token");
      const keyword = placeNameQuery.trim() || null;
      const body = { lat: center.lat, lng: center.lng, radius, preference, types: placeTypes, ...(keyword && { keyword }) };
      let res = await api.post("/places/search", body, { headers: { Authorization: `Bearer ${token}` } });
      let places = res.data.places;

      // Auto-expand once if no results and there's room to grow
      let expanded = false;
      if (places.length === 0 && radius < MAX_SEARCH_RADIUS_M) {
        const expandedRadius = Math.min(radius * 2, MAX_SEARCH_RADIUS_M);
        res = await api.post("/places/search", { ...body, radius: expandedRadius }, { headers: { Authorization: `Bearer ${token}` } });
        places = res.data.places;
        expanded = true;
      }

      setPlacesSunAltitude(res.data.sun_altitude);
      track("Searched Places", { preference, types: placeTypes, has_keyword: !!keyword, result_count: places.length });
      renderPlaceMarkers(places);
      if (places.length === 0) {
        mapRef.current.setZoom(Math.max(mapRef.current.getZoom() - 1, 10));
      } else if (expanded && places.length > 0) {
        const bounds = new window.google.maps.LatLngBounds();
        places.forEach((p) => bounds.extend({ lat: p.lat, lng: p.lng }));
        mapRef.current.fitBounds(bounds, 80);
      }
    } catch {
      setError("Could not search for places. Please try again.");
    } finally {
      setPlacesSearching(false);
    }
  }

  function openSaveSpotModal(place) {
    // Finding places works anonymously — only saving a spot needs an
    // account, so that's the one place logged-out users get prompted to.
    if (!user) { setAuthPromptOpen(true); return; }
    setSaveSpotModal({
      name: place.name,
      note: "",
      icon: PLACE_SPOT_ICON[place.type] || iconFromPlaceTypes(place.googleTypes) || "faMapPin",
      place,
      city: "",
    });
    new window.google.maps.Geocoder().geocode({ location: { lat: place.lat, lng: place.lng } }, (results) => {
      const city = extractCity(results?.[0]?.address_components);
      setSaveSpotModal((prev) => prev ? { ...prev, city } : prev);
    });
    setSaveSpotIconOpen(false);
    setSaveSpotError(null);
  }

  async function confirmSaveSpot() {
    if (!saveSpotModal) return;
    setSaveSpotError(null);
    try {
      const token = localStorage.getItem("token");
      const placeId = saveSpotModal.place.place_id;
      const savedPlaceId = placeId && !placeId.startsWith("spot-") ? placeId : null;
      const res = await api.post(
        "/spots",
        {
          name: saveSpotModal.name.trim() || saveSpotModal.place.name,
          address: saveSpotModal.place.address,
          lat: saveSpotModal.place.lat,
          lng: saveSpotModal.place.lng,
          icon: saveSpotModal.icon,
          city: saveSpotModal.city || "",
          description: saveSpotModal.note.trim() || null,
          place_id: savedPlaceId,
        },
        { headers: { Authorization: `Bearer ${token}` } },
      );
      setSpots((prev) => [...prev, res.data]);
      setPlaceSaveSuccess(saveSpotModal.place.place_id);
      track("Saved Spot", { icon: saveSpotModal.icon });
      setSaveSpotModal(null);
      setTimeout(() => setPlaceSaveSuccess(null), 2500);
    } catch {
      setSaveSpotError("Could not save spot.");
    }
  }

  async function handlePlaceNameSearch() {
    const place = placeNameAutocompleteRef.current?.getPlace();
    if (!place?.geometry) return;
    placeNameSelectedRef.current = true;
    const lat = place.geometry.location.lat();
    const lng = place.geometry.location.lng();
    const syntheticPlace = {
      place_id: place.place_id,
      name: place.name || place.formatted_address?.split(",")[0] || "",
      address: place.formatted_address || "",
      lat,
      lng,
      is_sunny: null,
      type: null,
      googleTypes: place.types || [],
    };
    clearPlaceMarkers();
    renderPlaceMarkers([syntheticPlace]);
    setSelectedPlace(syntheticPlace);
    mapRef.current?.setCenter({ lat, lng });
    mapRef.current?.setZoom(16);
    const token = localStorage.getItem("token");
    api.post("/places/sun-check", { lat, lng }, { headers: { Authorization: `Bearer ${token}` } })
      .then((res) => { setSelectedPlaceIsSunny(res.data.is_sunny); setPlacesSunAltitude(res.data.sun_altitude); })
      .catch(() => {});
  }

  function planRouteToPlace(place) {
    clearPlaceMarkers();
    setSelectedPlace(null);
    setShowAllReviews(false);
    setPanelExpanded(false);
    setPlaceSaveSuccess(null);
    setError(null);
    setMode("route");
    clearPolylines(polylinesRef);
    clearSideGlow(sideGlowRef);
    setSunData(null);
    setEnd({ lat: place.lat, lng: place.lng });
    setEndAddress(place.name || place.address || "");
    setSavedRouteName(null);
    setRouteSaved(false);
    setEndIsMine(false);
    if (currentLocationRef.current) {
      autoCalculateRef.current = true;
      setStart(currentLocationRef.current);
      setStartIsMine(true);
      new window.google.maps.Geocoder().geocode(
        { location: currentLocationRef.current },
        (results) => setStartAddress(addressFromGeocodeResult(results?.[0]) || "My location"),
      );
    }
  }

  function switchMode(newMode) {
    if (newMode === mode) return;
    if (newMode === "places") {
      clearPolylines(polylinesRef);
      clearSideGlow(sideGlowRef);
      setStart(null); setEnd(null);
      setStartAddress(""); setEndAddress("");
      setStartIsMine(false); setEndIsMine(false);
      autoPrefilledRef.current = false;
      setPlanRequested(false);
      setSunData(null); setRouteStats(null);
      setRouteCoords(null);
      setRouteSaved(false); setSavedRouteName(null);
      exitGoMode(); setSaveForm(null);
    } else {
      clearPlaceMarkers();
      setSelectedPlace(null);
      setShowAllReviews(false);
      setPanelExpanded(false);
      setPlaceSaveSuccess(null);
      setPlaceNameQuery("");
      placeNameSelectedRef.current = false;
    }
    setError(null);
    setMode(newMode);
    track("Switched Mode", { mode: newMode });
  }

  function loadSavedRoute(route) {
    clearPolylines(polylinesRef);
    clearSideGlow(sideGlowRef);
    setSunData(null);
    setSaveForm(null);
    setSaveError(null);
    setError(null);
    setRouteStats(null);
    setRouteCoords(null);
    setRouteSaved(true);
    setSavedRouteName(route.name);
    setSavedRouteId(route.id);
    if (route.preference) setPreference(route.preference);
    setStart({ lat: route.start_lat, lng: route.start_lng });
    setEnd({ lat: route.end_lat, lng: route.end_lng });
    setStartAddress(route.start_address || "");
    setEndAddress(route.end_address || "");
    setStartIsMine(false);
    setEndIsMine(false);
    autoCalculateRef.current = true;
    mapRef.current?.panTo({ lat: route.start_lat, lng: route.start_lng });
  }

  function reset() {
    setPlanRequested(false);
    setStart(null);
    setEnd(null);
    setStartAddress("");
    setEndAddress("");
    setStartIsMine(false);
    setEndIsMine(false);
    // A fresh plan starts from "Your location" again.
    autoPrefilledRef.current = false;
    setSunData(null);
    setError(null);
    setCoverageNotice(null);
    setNotifyStatus("idle");
    setSaveForm(null);
    setSaveError(null);
    setRouteSaved(false);
    setSavedRouteName(null);
    setRouteStats(null);
    setRouteCoords(null);
    setRouteSegments(null);
    setShowReplanBanner(false);
    exitGoMode();
    clearPolylines(polylinesRef);
    clearSideGlow(sideGlowRef);
    clearPlaceMarkers();
    setSelectedPlace(null);
    setPlaceDetails(null);
    setShowAllReviews(false);
    setPanelExpanded(false);
    setPlaceSaveSuccess(null);
    if (weatherLocationRef.current)
      fetchWeather(
        weatherLocationRef.current.lat,
        weatherLocationRef.current.lng,
      );
  }

  if (!isLoaded) return <p>Loading map...</p>;

  return (
    <div className="route-container">
      <div className="route-panel">
      {/* Mode tabs: Plan Route | Find Places */}
      <div style={{ display: "flex", gap: "6px", marginBottom: "6px" }}>
        {["route", "places"].map((m) => (
          <button
            key={m}
            onClick={() => switchMode(m)}
            style={{
              flex: 1, fontSize: "0.82em", fontWeight: 700,
              padding: "0.32em 0",
              background: mode === m ? colors.accent : "transparent",
              color: mode === m ? colors.text : colors.subtext,
              border: `2px solid ${mode === m ? colors.accent : colors.accentFaint}`,
              borderRadius: "10px", cursor: "pointer", boxShadow: "none",
            }}
          >
            {m === "route" ? "Plan Route" : "Find Places"}
          </button>
        ))}
      </div>

      {/* Find Places hint — above sun/shade toggle */}
      {mode === "places" && (
        <p style={{ margin: "0 0 8px", fontSize: "0.78em", color: colors.subtext, fontWeight: 500 }}>
          → find a hangout spot currently open{isNighttime ? "" : " to enjoy sun / shade"}
        </p>
      )}

      {/* Sun / Shade toggle + Reset. After sunset the toggle is disabled and
          shows icons only, so "After sunset" + Reset fit on one line even on
          narrow phones. */}
      <div style={{ marginBottom: "6px", display: "flex", alignItems: "center", gap: isNighttime ? "7px" : "10px" }}>
        <span style={{ fontSize: "0.88em", fontWeight: 600, color: preference === "sun" ? colors.text : colors.subtext, opacity: isNighttime ? 0.22 : 1, whiteSpace: "nowrap" }}>
          <FontAwesomeIcon icon={faSun} title="Sun" />{!isNighttime && " Sun"}
        </span>
        <div
          onClick={isNighttime ? undefined : togglePreference}
          style={{
            width: "48px", height: "26px", borderRadius: "13px", flexShrink: 0,
            background: preference === "sun" ? "#FFD600" : colors.accent,
            position: "relative", cursor: isNighttime ? "default" : "pointer",
            transition: "background 0.25s", boxShadow: "inset 0 1px 3px rgba(0,0,0,0.12)",
            opacity: isNighttime ? 0.22 : 1,
          }}
        >
          <div style={{
            width: "20px", height: "20px", borderRadius: "50%",
            background: "white", position: "absolute", top: "3px",
            left: preference === "sun" ? "3px" : "25px",
            transition: "left 0.25s", boxShadow: "0 1px 4px rgba(0,0,0,0.18)",
          }} />
        </div>
        <span style={{ fontSize: "0.88em", fontWeight: 600, color: preference === "shade" ? colors.text : colors.subtext, opacity: isNighttime ? 0.22 : 1, whiteSpace: "nowrap" }}>
          <FontAwesomeIcon icon={faCloudSun} title="Shade" />{!isNighttime && " Shade"}
        </span>
        {isNighttime && (
          <span style={{ fontSize: "0.85em", fontWeight: 700, color: colors.text, marginLeft: "2px", whiteSpace: "nowrap", flexShrink: 0 }}>🌙 After sunset</span>
        )}
        {/* After sunset routing is just the shortest path — there's no sun or
            shade to detour for, so the priority control is hidden until the
            route's location is in daylight again. */}
        {mode === "route" && !isNighttime && (
          <div
            ref={detourPopoverRef}
            style={{ position: "relative", marginLeft: planRequested && !planning ? 0 : "auto" }}
          >
            <button
              onClick={() => { setDetourPopoverOpen((o) => !o); setDetourInfoOpen(false); }}
              aria-expanded={detourPopoverOpen}
              aria-label="Sun/Shade Priority"
              disabled={detourSaving}
              style={{
                width: "30px", height: "30px", borderRadius: "50%",
                display: "flex", alignItems: "center", justifyContent: "center",
                padding: 0, cursor: detourSaving ? "default" : "pointer",
                background: detourPopoverOpen ? colors.accent : colors.surface,
                border: `1.5px solid ${colors.accentFaint}`,
                color: colors.text, boxShadow: "none",
              }}
            >
              <FontAwesomeIcon icon={faSliders} style={{ fontSize: "13px" }} />
            </button>
            {detourPopoverOpen && (
              <div
                style={{
                  position: "absolute", top: "36px", right: 0, width: "212px",
                  background: colors.surface, border: `1.5px solid ${colors.accentFaint}`,
                  borderRadius: "14px", boxShadow: `0 10px 24px ${colors.accentGlow}`,
                  padding: "10px", zIndex: 30,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "5px", marginBottom: "7px" }}>
                  <p style={{
                    margin: 0, fontSize: "10px", fontWeight: 700,
                    textTransform: "uppercase", letterSpacing: "0.06em", color: colors.subtext,
                  }}>
                    Sun/Shade Priority
                  </p>
                  <button
                    onClick={() => setDetourInfoOpen((o) => !o)}
                    aria-expanded={detourInfoOpen}
                    aria-label="What is Sun/Shade Priority?"
                    style={{
                      display: "flex", alignItems: "center", justifyContent: "center",
                      width: "15px", height: "15px", padding: 0, marginLeft: "auto",
                      background: "transparent", border: "none", cursor: "pointer",
                      color: colors.subtext, boxShadow: "none",
                    }}
                  >
                    <FontAwesomeIcon icon={faCircleInfo} style={{ fontSize: "13px" }} />
                  </button>
                </div>
                {detourInfoOpen && (
                  <p style={{
                    margin: "-2px 0 9px", fontSize: "11px", lineHeight: 1.5,
                    color: colors.subtext, background: colors.accentGlow,
                    border: `1px solid ${colors.accentFaint}`, borderRadius: "8px",
                    padding: "7px 9px",
                  }}>
                    {DETOUR_INFO_TEXT}
                  </p>
                )}
                <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                  {DETOUR_PRESETS.map((preset) => {
                    const nearest = DETOUR_PRESETS.reduce((best, p) =>
                      Math.abs(p.value - detourOverride) < Math.abs(best.value - detourOverride) ? p : best);
                    const selected = preset.value === nearest.value;
                    return (
                      <div
                        key={preset.label}
                        onClick={() => selectDetourPreset(preset.value)}
                        style={{
                          display: "flex", alignItems: "center", justifyContent: "space-between",
                          padding: "8px 10px", borderRadius: "10px", cursor: "pointer",
                          border: `1.5px solid ${selected ? colors.accent : colors.accentFaint}`,
                          background: selected ? colors.accentGlow : "transparent",
                        }}
                      >
                        <div>
                          <div style={{ fontSize: "12px", fontWeight: 700, color: colors.text }}>{preset.label}</div>
                          <div style={{ fontSize: "10.5px", color: colors.subtext, marginTop: "1px" }}>{preset.desc}</div>
                        </div>
                        <div style={{
                          width: "15px", height: "15px", borderRadius: "50%", flexShrink: 0,
                          border: `1.5px solid ${selected ? colors.accent : colors.accentFaint}`,
                          background: selected ? colors.accent : "transparent",
                        }} />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
        {mode === "route" && planRequested && !planning && (
          <button onClick={reset} style={{ fontSize: "0.75em", padding: "0.35em 0.9em", marginLeft: "auto", flexShrink: 0 }}>Reset</button>
        )}
      </div>

      {/* Detour setting changed while a route is already on screen — the
          displayed route was calculated under the old setting, so surface
          an explicit re-plan action rather than silently leaving it stale. */}
      {showReplanBanner && start && end && !planning && !isNighttime && (
        <div style={{
          marginBottom: "6px", display: "flex", alignItems: "center", gap: "8px",
          padding: "8px 10px", borderRadius: "10px",
          background: colors.accentGlow, border: `1.5px solid ${colors.accentFaint}`,
        }}>
          <span style={{ fontSize: "0.78em", fontWeight: 600, color: colors.text, flex: 1 }}>
            Detour setting changed
          </span>
          <button
            onClick={() => { setShowReplanBanner(false); planRoute(); }}
            style={{
              fontSize: "0.75em", fontWeight: 700, padding: "0.35em 0.9em",
              background: colors.accent, border: "none", borderRadius: "8px", cursor: "pointer",
            }}
          >
            Re-plan route
          </button>
        </div>
      )}

      {/* Address inputs + action buttons — route mode only */}
      <div
        style={{
          marginBottom: "6px",
          display: mode === "route" ? "flex" : "none",
          flexDirection: "column",
          gap: "6px",
        }}
      >
        <div style={{ display: "flex", gap: "6px", alignItems: "stretch" }}>
          {/* Start → destination rail, mirroring the map's two pins */}
          <div className="route-rail" aria-hidden="true">
            <span className="route-rail-start" style={{ borderColor: colors.accent }} />
            <span className="route-rail-line" style={{ borderColor: colors.accentFaint }} />
            <span className="route-rail-end" style={{ background: colors.accent }} />
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "4px", flex: 1, minWidth: 0 }}>
            {["start", "end"].map((type) => {
              const isStart = type === "start";
              const otherIsMine = isStart ? endIsMine : startIsMine;
              return (
                <LocationField
                  key={type}
                  value={isStart ? startAddress : endAddress}
                  isMyLocation={isStart ? startIsMine : endIsMine}
                  placeholder={isStart ? "Choose start (or tap map)" : "Choose destination (or tap map)"}
                  onAutocompleteLoad={(a) => {
                    if (isStart) startAutocompleteRef.current = a; else endAutocompleteRef.current = a;
                    if (locationBiasRef.current) a.setBounds(locationBiasRef.current);
                  }}
                  onPlaceChanged={() => handlePlaceSelected(type)}
                  onType={(text) => typeInField(type, text)}
                  onClear={() => clearField(type)}
                  myLocationAvailable={!!currentLocation && !otherIsMine}
                  onPickMyLocation={() => pickMyLocation(type)}
                  quickSpots={quickSpots}
                  onPickSpot={(spot) => setEndpoint(type, { lat: spot.lat, lng: spot.lng }, spot.name || spot.address)}
                  recents={recents.slice(0, 5)}
                  onPickRecent={(r) => pickRecent(type, r)}
                  onDeleteRecent={(r) => setRecents(removeRecentSearch(user?.id, r))}
                  onClearRecents={() => setRecents(clearRecentSearches(user?.id))}
                />
              );
            })}
          </div>
          <button
            type="button"
            className="route-swap"
            onClick={swapEndpoints}
            disabled={!(start || end || startAddress || endAddress || startIsMine || endIsMine) || planning}
            aria-label="Swap start and destination"
            style={{ color: colors.subtext }}
          >
            <FontAwesomeIcon icon={faArrowsUpDown} />
          </button>
        </div>
        {/* Subtle early heads-up as soon as both addresses are in — the hard
            stop (same 5km check) still runs on submit in planRoute(); this
            is just a quieter, earlier nudge so the user isn't surprised by
            it only after hitting Plan Route. Shared with the button below so
            both reflect the exact same distance check. */}
        {(() => {
          const tooFar = start && end && haversineKm(start.lat, start.lng, end.lat, end.lng) > 5;
          return (
            <>
              {tooFar && (
                <p style={{ margin: "2px 0 0", fontSize: "0.75em", color: colors.subtext }}>
                  This route is over 5 km long — choose a shorter walk for accurate sun/shade routing
                </p>
              )}
              {/* Plan Route button — right below the destination field */}
              {!planning && start && end && !sunData && (
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button
                    onClick={() => planRoute()}
                    disabled={tooFar}
                    style={{
                      fontSize: "0.85em",
                      padding: "0.4em 1.2em",
                      fontWeight: 800,
                      ...(tooFar
                        ? { background: "#D9D9D9", color: "#8A8A8A", borderColor: "#D9D9D9", cursor: "not-allowed" }
                        : null),
                    }}
                  >
                    Plan Route
                  </button>
                </div>
              )}
            </>
          );
        })()}

        {/* Spot chips — shown when start or end is empty, filtered to map region */}
        {(() => {
          if (!spots.length || (start && end) || sunData) return null;
          const currentRegion = mapCenter && regions?.length
            ? regions.find((r) => isCovered(mapCenter.lat, mapCenter.lng, [r]))
            : null;
          const nearbySpots = currentRegion
            ? spots.filter((s) => isCovered(s.lat, s.lng, [currentRegion]))
            : mapCenter
            ? spots.filter((s) => {
                const dlat = (s.lat - mapCenter.lat) * 111;
                const dlng = (s.lng - mapCenter.lng) * 111 * Math.cos((mapCenter.lat * Math.PI) / 180);
                return Math.sqrt(dlat * dlat + dlng * dlng) < 50;
              })
            : spots;
          if (!nearbySpots.length) return null;
          return (
            <div style={{ display: "flex", gap: "6px", overflowX: "auto", paddingBottom: "2px" }}>
              {nearbySpots.map((spot) => (
                <button
                  key={spot.id}
                  onClick={() => {
                    const coords = { lat: spot.lat, lng: spot.lng };
                    if (!start) {
                      setStart(coords);
                      setStartAddress(spot.name || spot.address);
                      setStartIsMine(false);
                      clearPolylines(polylinesRef);
                      clearSideGlow(sideGlowRef);
                      setSunData(null);
                      setSavedRouteName(null);
                      setRouteSaved(false);
                    } else {
                      setEnd(coords);
                      setEndAddress(spot.name || spot.address);
                      setEndIsMine(false);
                      setSavedRouteName(null);
                      setRouteSaved(false);
                    }
                    mapRef.current?.panTo(coords);
                  }}
                  style={{
                    display: "flex", alignItems: "center", gap: "4px",
                    padding: "2px 8px", borderRadius: "999px", whiteSpace: "nowrap",
                    fontSize: "0.68em", fontWeight: 700,
                    background: colors.accentGlow, border: `1px solid ${colors.accentFaint}`,
                    color: colors.text, flexShrink: 0, boxShadow: "none",
                  }}
                >
                  <FontAwesomeIcon icon={spotIcon(spot.icon)} style={{ fontSize: "10px" }} />
                  {spot.name}
                </button>
              ))}
            </div>
          );
        })()}
        {saveForm && (
          <div style={{ display: "flex", gap: "6px", alignItems: "flex-start" }}>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", flex: 1 }}>
              <input
                type="text"
                placeholder="Route name *"
                value={saveForm.name}
                onChange={(e) => setSaveForm({ ...saveForm, name: e.target.value })}
              />
              <input
                type="text"
                placeholder="Description (optional)"
                value={saveForm.description}
                onChange={(e) => setSaveForm({ ...saveForm, description: e.target.value })}
              />
              {saveError && (
                <p style={{ color: "#FF5A3C", margin: 0, fontSize: "0.82em", fontWeight: 700 }}>
                  {saveError}
                </p>
              )}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <button onClick={saveRoute}>Save</button>
              <button onClick={() => { setSaveForm(null); setSaveError(null); }}>Cancel</button>
            </div>
          </div>
        )}
      </div>

      {/* Find Places panel — places mode only */}
      {mode === "places" && (
        <div style={{ marginBottom: "8px", display: "flex", flexDirection: "column", gap: "8px" }}>
          {/* Place type chips */}
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {PLACE_TYPE_OPTIONS.map(({ key, label }) => {
              const selected = placeTypes.includes(key);
              return (
                <button
                  key={key}
                  onClick={() =>
                    setPlaceTypes((prev) =>
                      prev.includes(key)
                        ? prev.length > 1 ? prev.filter((t) => t !== key) : prev
                        : [...prev, key]
                    )
                  }
                  style={{
                    fontSize: "0.78em", fontWeight: 700, padding: "0.35em 0.9em",
                    borderRadius: "999px", border: `2px solid ${selected ? colors.accent : colors.accentFaint}`,
                    background: selected ? colors.accentGlow : "transparent",
                    color: selected ? colors.text : colors.subtext,
                    cursor: "pointer", boxShadow: "none",
                  }}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {/* Name search */}
          <Autocomplete
            onLoad={(a) => { placeNameAutocompleteRef.current = a; if (locationBiasRef.current) a.setBounds(locationBiasRef.current); }}
            onPlaceChanged={handlePlaceNameSearch}
          >
            <input
              type="text"
              placeholder="Search by name…"
              value={placeNameQuery}
              onChange={(e) => {
                setPlaceNameQuery(e.target.value);
                placeNameSelectedRef.current = false;
              }}
            />
          </Autocomplete>

          {/* Search button */}
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              onClick={searchPlaces}
              disabled={placesSearching}
              style={{ fontWeight: 800, fontSize: "0.85em", padding: "0.4em 1.2em" }}
            >
              {placesSearching ? "Searching…" : "Search"}
            </button>
          </div>

        </div>
      )}

      {(savedRouteName || routeStats || (sunData && !saveForm && !routeSaved)) && (
        <div style={{ margin: "0 0 6px", display: mode === "route" ? "flex" : "none", alignItems: "center", justifyContent: "space-between" }}>
          {savedRouteName ? (
            <span style={{ fontSize: "13px", color: "#5A8F5A", fontWeight: 600, display: "flex", alignItems: "center", gap: "8px" }}>
              <FontAwesomeIcon icon={faHeart} /> {savedRouteName}
              <button
                onClick={shareRoute}
                style={{ background: "none", border: "none", cursor: "pointer", padding: "0 2px", boxShadow: "none", color: "#5A8F5A", fontSize: "13px" }}
                title="Share"
              >
                {shareCopied ? <span style={{ fontSize: "0.75em", fontWeight: 700 }}>Copied!</span> : <FontAwesomeIcon icon={faShareNodes} />}
              </button>
            </span>
          ) : sunData && !saveForm && !routeSaved ? (
            <button
              onClick={() => {
                // Planning/going works anonymously — only saving needs an
                // account, so that's the one place logged-out users get
                // prompted to log in or register.
                if (!user) { setAuthPromptOpen(true); return; }
                setSaveForm({ name: "", description: "" });
              }}
              style={{ fontSize: "0.85em", padding: "0.4em 1.2em", fontWeight: 800 }}
            >
              Save Route
            </button>
          ) : null}
          {routeStats && (
            <span style={{ fontSize: "12px", color: colors.subtext, fontWeight: 500, whiteSpace: "nowrap", marginLeft: "auto" }}>
              Approx. {routeStats.distance} · {routeStats.duration} walk
            </span>
          )}
        </div>
      )}

      {error && error.startsWith("This route is over 5 km long") ? (
        <p style={{ margin: "0 0 8px", fontSize: "0.78em", color: colors.subtext }}>
          {error}
        </p>
      ) : error && (
        <div
          style={{
            marginBottom: "8px",
            padding: "10px 14px",
            borderRadius: "12px",
            background: isNighttime ? colors.surface : "#FFF0ED",
            border: "2px solid #FF5A3C",
            boxShadow: "3px 3px 0 #FF5A3C",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <FontAwesomeIcon
            icon={faTriangleExclamation}
            style={{ color: "#FF5A3C", fontSize: "1.1em" }}
          />
          <span
            style={{ color: "#C0392B", fontWeight: 700, fontSize: "0.88em" }}
          >
            {error}
          </span>
        </div>
      )}

      {usedFallbackRouting && !isNighttime && (
        <div
          style={{
            marginBottom: "8px",
            padding: "8px 14px",
            borderRadius: "12px",
            background: isNighttime ? colors.surface : "#FFFBEA",
            border: "2px solid #F0B429",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <FontAwesomeIcon icon={faTriangleExclamation} style={{ color: "#F0B429", fontSize: "1em" }} />
          <span style={{ color: "#7D5A00", fontWeight: 700, fontSize: "0.82em" }}>
            Sun/shade-optimized routing unavailable right now - showing a standard walking route instead
          </span>
        </div>
      )}

      {sunData && sunData.shadow_available === false && (
        <div
          style={{
            marginBottom: "8px",
            padding: "8px 14px",
            borderRadius: "12px",
            background: isNighttime ? colors.surface : "#FFFBEA",
            border: "2px solid #F0B429",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <FontAwesomeIcon icon={faTriangleExclamation} style={{ color: "#F0B429", fontSize: "1em" }} />
          <span style={{ color: "#7D5A00", fontWeight: 700, fontSize: "0.82em" }}>
            Shadow data unavailable right now - route shown without sun/shade info
          </span>
        </div>
      )}

      {noShadeAvailable && (
        <div
          style={{
            marginBottom: "8px",
            padding: "8px 14px",
            borderRadius: "12px",
            background: isNighttime ? colors.surface : "#FFFBEA",
            border: "2px solid #F0B429",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <FontAwesomeIcon icon={faTriangleExclamation} style={{ color: "#F0B429", fontSize: "1em", flexShrink: 0 }} />
          <span style={{ color: "#7D5A00", fontWeight: 700, fontSize: "0.82em" }}>
            With the sun's current position, there's no shaded route nearby
            {detourOverride <= 50 && (
              <>
                {" — "}
                <Link to="/my-account" style={{ color: "#7D5A00", textDecoration: "underline" }}>
                  raise your max detour
                </Link>
                {" for a better chance of one"}
              </>
            )}
          </span>
        </div>
      )}
      </div>

      {/* Map — fills remaining height */}
      <div className="route-map" style={{ flex: 1, minHeight: 0, position: "relative" }}>
        <div className="map-wrapper" style={{ height: "100%", flex: "none", position: "relative" }}>
          <div ref={containerRef} style={{ height: "100%", width: "100%" }} />
          {goMode && (() => {
            // While re-planning (or just after it failed), the old route's
            // instructions no longer apply — say what's happening instead.
            const turn = rerouteNotice ? { text: rerouteNotice } : turnHint;
            const sideHint = rerouteNotice ? null : getSideHint(routeSegments, goSegmentIdx, preference);
            if (!turn && !sideHint) return null;
            const pillStyle = {
              position: "absolute", left: "10px", zIndex: 6,
              background: colors.surface,
              padding: "6px 14px",
              borderRadius: "20px",
              fontSize: "13px",
              fontWeight: 700,
              color: colors.text,
              border: `1.5px solid ${colors.accentFaint}`,
              boxShadow: `0 2px 8px ${colors.accentGlow}`,
            };
            return (
              <>
                {turn && (
                  <div style={{ ...pillStyle, top: "10px" }}>
                    {turn.text}
                  </div>
                )}
                {sideHint && (
                  <div style={{ ...pillStyle, top: turn ? "52px" : "10px" }}>
                    {sideHint.text}
                  </div>
                )}
              </>
            );
          })()}
          {planning && (
            <div style={{
              position: "absolute", inset: 0, zIndex: 20,
              background: "rgba(0,0,0,0.35)",
              display: "flex", alignItems: "center", justifyContent: "center",
              borderRadius: "inherit",
              pointerEvents: "none",
            }}>
              <div style={{
                background: colors.surface,
                padding: "12px 24px",
                borderRadius: "20px",
                border: `2px solid ${colors.accentFaint}`,
                fontSize: "0.9em", fontWeight: 700, color: colors.text,
                display: "flex", alignItems: "center", gap: "8px",
              }}>
                Planning your route
                <div className="planning-dots">
                  <span>•</span><span>•</span><span>•</span>
                </div>
              </div>
            </div>
          )}
          {coverageNotice && (
            <div
              onClick={(e) => { if (e.target === e.currentTarget) setCoverageNotice(null); }}
              style={{
                position: "absolute", inset: 0, zIndex: 15,
                display: "flex", alignItems: "center", justifyContent: "center",
                padding: "20px",
                background: "rgba(60,60,60,0.45)",
              }}
            >
              <div
                style={{
                  position: "relative",
                  width: "92%", maxWidth: "420px",
                  display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center",
                  gap: "14px",
                  background: "rgba(130,130,130,0.55)",
                  backdropFilter: "blur(8px)",
                  border: "1.5px solid rgba(255,255,255,0.3)",
                  boxShadow: "0 10px 30px rgba(0,0,0,0.25)",
                  borderRadius: "28px",
                  padding: "44px 30px",
                }}
              >
                <button
                  onClick={() => setCoverageNotice(null)}
                  style={{
                    position: "absolute", top: "10px", right: "14px",
                    background: "none", border: "none", boxShadow: "none", cursor: "pointer",
                    color: "#fff", fontSize: "18px", padding: "4px", lineHeight: 1,
                  }}
                >
                  ×
                </button>
                <FontAwesomeIcon icon={faMapLocationDot} style={{ color: "#f0f0f0", fontSize: "2.2em" }} />
                {notifyStatus === "done" ? (
                  <span style={{ color: "#fff", fontWeight: 700, fontSize: "0.95em", lineHeight: 1.5 }}>
                    You&apos;re on the list! We&apos;ll email you when this area is covered.
                  </span>
                ) : (
                  <button
                    onClick={handleNotifyMe}
                    disabled={notifyStatus === "sending"}
                    style={{
                      background: "none", border: "none", boxShadow: "none",
                      color: "#fff", fontWeight: 600, fontSize: "0.95em", lineHeight: 1.6,
                      cursor: notifyStatus === "sending" ? "default" : "pointer",
                      padding: 0, opacity: notifyStatus === "sending" ? 0.7 : 1,
                      width: "100%", whiteSpace: "normal", wordBreak: "break-word",
                      boxSizing: "border-box",
                    }}
                  >
                    bright has no data coverage here yet.{" "}
                    <span style={{ textDecoration: "underline", fontWeight: 800 }}>Click here</span> to get notified when this region becomes available!
                  </button>
                )}
              </div>
            </div>
          )}
          {currentLocation && (
            <button
              onClick={() => mapRef.current?.panTo(currentLocation)}
              title="Recenter to my location"
              style={{
                position: "absolute", bottom: "10px", right: "10px", zIndex: 10,
                width: "40px", height: "40px", borderRadius: "50%",
                background: colors.surface,
                border: `1.5px solid ${colors.accentFaint}`,
                boxShadow: `0 2px 8px ${colors.accentGlow}`,
                cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
                padding: 0,
              }}
            >
              <FontAwesomeIcon icon={faLocationCrosshairs} style={{ color: colors.subtext, fontSize: "18px" }} />
            </button>
          )}
          {sunData && (
            <div
              style={{
                position: "absolute",
                bottom: "10px",
                left: "10px",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                alignItems: "flex-start",
              }}
            >
              <div
                style={{
                  background: colors.surface,
                  padding: "5px 12px",
                  borderRadius: "20px",
                  display: "flex",
                  gap: "14px",
                  fontSize: "12px",
                  border: `1.5px solid ${colors.accentFaint}`,
                  boxShadow: `0 2px 8px ${colors.accentGlow}`,
                  fontWeight: 500,
                  color: colors.text,
                }}
              >
                <span
                  style={{ display: "flex", alignItems: "center", gap: "4px" }}
                >
                  <span
                    style={{
                      width: 14,
                      height: 4,
                      background: preference === "shade" ? "#5E8FAD" : "#FFD700",
                      display: "inline-block",
                      borderRadius: 2,
                    }}
                  />
                  {preference === "shade" ? "Shaded" : "Sunny"}
                </span>
                <span
                  style={{ display: "flex", alignItems: "center", gap: "4px" }}
                >
                  <span
                    style={{
                      width: 14,
                      height: 4,
                      background: preference === "shade" ? "#FFE082" : "#BBBBBB",
                      display: "inline-block",
                      borderRadius: 2,
                    }}
                  />
                  {preference === "shade" ? "Sunny" : "Shaded"}
                </span>
                <span
                  style={{ display: "flex", alignItems: "center", gap: "4px" }}
                >
                  <span
                    style={{
                      width: 14,
                      height: 3,
                      borderRadius: 2,
                      background: preference === "shade" ? "#5E8FAD" : "#FFB300",
                      boxShadow: `0 0 0 2px ${preference === "shade" ? "rgba(94,143,173,0.3)" : "rgba(255,179,0,0.3)"}`,
                      display: "inline-block",
                    }}
                  />
                  Walk this side
                </span>
              </div>
            </div>
          )}
          {sunData && !planning && (
            <button
              onClick={() => {
                if (goMode) {
                  exitGoMode();
                } else {
                  const map = mapRef.current;
                  if (map) {
                    preGoZoomRef.current = map.getZoom();
                    map.setZoom(19);
                  }
                  setGoMode(true);
                  setGoSegmentIdx(0);
                  maxGoSegmentIdxRef.current = 0;
                  activeTurnTargetRef.current = null;
                  offRouteDetectorRef.current.reset();
                  offRouteHoldUntilRef.current = Date.now() + 10_000;
                  paceTrackerRef.current.reset();
                  progressOffsetRef.current = 0;
                  lastAlongRef.current = 0;
                  lastSwitchAtRef.current = 0;
                  // A route planned well before Go (or restored from an
                  // earlier visit) was timed for a sun that's since moved.
                  startSchedule(routeLengthM(routeCoords), routePlannedSpeedRef.current, {
                    stalePlan: Date.now() - routePlannedAtRef.current > 10 * 60_000,
                  });
                }
              }}
              style={{
                position: "absolute", top: "52px", right: "10px", zIndex: 10,
                width: "64px", height: "64px", borderRadius: "50%",
                background: goMode ? "#FF5A3C" : colors.accent,
                border: "3px solid white",
                boxShadow: "0 4px 16px rgba(0,0,0,0.2)",
                fontSize: "0.85em", fontWeight: 800, color: goMode ? "white" : colors.text,
                cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
              }}
            >
              {goMode ? "Stop" : "Go"}
            </button>
          )}
          {goMode && (
            <button
              onClick={() => {
                setVoiceEnabled((prev) => {
                  const next = !prev;
                  try {
                    localStorage.setItem("goModeVoiceOn", String(next));
                  } catch (_) { /* ignore */ }
                  if (!next) TextToSpeech.stop().catch(() => {});
                  return next;
                });
              }}
              title={voiceEnabled ? "Mute voice directions" : "Unmute voice directions"}
              className={voiceEnabled ? undefined : "voice-toggle-hint"}
              style={{
                position: "absolute", top: "122px", right: "10px", zIndex: 10,
                width: "40px", height: "40px", borderRadius: "50%",
                background: colors.surface,
                border: `1.5px solid ${colors.accentFaint}`,
                boxShadow: `0 2px 8px ${colors.accentGlow}`,
                cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
                padding: 0,
              }}
            >
              <FontAwesomeIcon icon={voiceEnabled ? faVolumeHigh : faVolumeXmark} style={{ color: colors.subtext, fontSize: "16px" }} />
            </button>
          )}
          {selectedPlace && (
            <div
              className="place-preview-panel"
              onClick={!panelExpanded ? () => setPanelExpanded(true) : undefined}
              style={{
                position: "absolute", bottom: "20px", left: "50%", transform: "translateX(-50%)",
                background: colors.surface, borderRadius: "20px",
                border: `2px solid ${colors.accent}`, boxShadow: `0 4px 20px ${colors.accentGlow}`,
                zIndex: 10, width: "min(270px, 86vw)",
                height: panelExpanded ? "calc(100% - 44px)" : "118px",
                overflow: "hidden", display: "flex", flexDirection: "column",
                transition: "height 0.3s cubic-bezier(0.4, 0, 0.2, 1)",
                cursor: panelExpanded ? "default" : "pointer",
              }}
            >
              {/* Drag handle */}
              <div
                onTouchStart={(e) => { touchStartYRef.current = e.touches[0].clientY; }}
                onTouchEnd={(e) => {
                  const delta = e.changedTouches[0].clientY - touchStartYRef.current;
                  if (delta < -40) setPanelExpanded(true);
                  else if (delta > 40) panelExpanded ? setPanelExpanded(false) : setSelectedPlace(null);
                }}
                style={{ display: "flex", justifyContent: "center", padding: "8px 0 4px", flexShrink: 0 }}
              >
                <div style={{ width: "36px", height: "4px", borderRadius: "2px", background: colors.accentFaint }} />
              </div>

              {/* Sticky header: always visible — name, compact preview, close */}
              <div
                onTouchStart={(e) => { touchStartYRef.current = e.touches[0].clientY; }}
                onTouchEnd={(e) => {
                  const delta = e.changedTouches[0].clientY - touchStartYRef.current;
                  if (delta < -40) setPanelExpanded(true);
                  else if (delta > 40) panelExpanded ? setPanelExpanded(false) : setSelectedPlace(null);
                }}
                style={{ padding: "0 16px 10px", display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexShrink: 0 }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <strong style={{ fontSize: "0.95em", color: colors.text, display: "block",
                    overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {selectedPlace.name}
                  </strong>
                  <div style={{ display: "flex", alignItems: "center", marginTop: "2px", gap: "6px" }}>
                    <span style={{ fontSize: "0.73em", color: colors.subtext,
                      overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
                      {selectedPlace.address}{placeDetails?.postal_code ? `, ${placeDetails.postal_code}` : ""}
                    </span>
                    {(placeDetails?.rating ?? selectedPlace.rating) != null && (
                      <span style={{ fontSize: "0.73em", color: colors.text, fontWeight: 600, flexShrink: 0, whiteSpace: "nowrap" }}>
                        ★ {placeDetails?.rating ?? selectedPlace.rating}
                        {placeDetails?.user_ratings_total != null &&
                          <span style={{ fontWeight: 400, color: colors.subtext }}> ({placeDetails.user_ratings_total.toLocaleString()})</span>}
                      </span>
                    )}
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "flex-start", gap: "2px", flexShrink: 0 }}>
                  <button
                    onClick={(e) => { e.stopPropagation(); sharePlace(selectedPlace); }}
                    style={{ background: "none", border: "none", cursor: "pointer", fontSize: "0.95em",
                      color: colors.subtext, padding: "0 4px 0 10px", boxShadow: "none", lineHeight: 1, alignSelf: "flex-start" }}
                    title="Share"
                  >
                    {sharePlaceCopied ? <span style={{ fontSize: "0.7em", fontWeight: 700 }}>Copied!</span> : <FontAwesomeIcon icon={faShareNodes} />}
                  </button>
                  <button
                    onClick={(e) => { e.stopPropagation(); setSelectedPlace(null); }}
                    style={{ background: "none", border: "none", cursor: "pointer", fontSize: "1.1em",
                      color: colors.subtext, padding: "0 0 0 4px", boxShadow: "none", lineHeight: 1, alignSelf: "flex-start" }}>
                    ×
                  </button>
                </div>
              </div>

              {/* Scrollable body — revealed on expand */}
              <div style={{ overflowY: "auto", flex: 1 }}>
                {/* Photo carousel */}
                {placeDetails?.photo_references?.length > 0 && (
                  <div style={{
                    display: "flex", gap: "6px", overflowX: "auto",
                    padding: "0 16px 10px", scrollbarWidth: "none", boxSizing: "border-box",
                  }}>
                    {placeDetails.photo_references.map((ref, i) => (
                      <img key={i}
                        src={`https://maps.googleapis.com/maps/api/place/photo?maxwidth=400&photo_reference=${ref}&key=${API_KEY}`}
                        alt=""
                        style={{ height: "110px", minWidth: "150px", width: "150px",
                          objectFit: "cover", borderRadius: "10px", flexShrink: 0 }}
                      />
                    ))}
                  </div>
                )}

                <div style={{ padding: "0 16px 14px" }}>
                  {/* Rating + price + open status + sun/shade */}
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "8px", flexWrap: "wrap" }}>
                    {(placeDetails?.rating ?? selectedPlace.rating) != null && (
                      <span style={{ fontSize: "0.8em", color: colors.text, fontWeight: 600 }}>
                        ★ {placeDetails?.rating ?? selectedPlace.rating}
                        {placeDetails?.user_ratings_total != null &&
                          <span style={{ fontWeight: 400, color: colors.subtext }}> ({placeDetails.user_ratings_total.toLocaleString()})</span>}
                      </span>
                    )}
                    {placeDetails?.price_level != null && (
                      <span style={{ fontSize: "0.76em", color: colors.subtext }}>{(placeDetails.currency_symbol || "$").repeat(placeDetails.price_level)}</span>
                    )}
                    {placeDetails?.open_now != null && (
                      <span style={{ fontSize: "0.76em", fontWeight: 700,
                        color: placeDetails.open_now ? "#5A8F5A" : "#C0392B" }}>
                        {placeDetails.open_now ? "Open now" : "Closed"}
                      </span>
                    )}
                    {!isNighttime && (() => {
                      const isSunny = selectedPlace.is_sunny ?? selectedPlaceIsSunny;
                      return isSunny != null ? (
                        <span style={{ fontSize: "0.76em", fontWeight: 700,
                          color: isSunny ? "#C8A000" : "#4A7090" }}>
                          {isSunny ? "☀ Sunny now" : "☁ Shaded now"}
                        </span>
                      ) : null;
                    })()}
                  </div>

                  {/* Contact info */}
                  {placeDetails && (placeDetails.formatted_phone_number || placeDetails.website) && (
                    <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", marginBottom: "10px" }}>
                      {placeDetails.formatted_phone_number && (
                        <a href={`tel:${placeDetails.formatted_phone_number}`}
                          style={{ fontSize: "0.76em", color: colors.subtext, textDecoration: "none" }}>
                          📞 {placeDetails.formatted_phone_number}
                        </a>
                      )}
                      {placeDetails.website && (
                        <a href={placeDetails.website} target="_blank" rel="noopener noreferrer"
                          style={{ fontSize: "0.76em", color: colors.subtext, textDecoration: "none",
                            overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "180px" }}>
                          🌐 {new URL(placeDetails.website).hostname.replace("www.", "")}
                        </a>
                      )}
                    </div>
                  )}

                  {/* Loading skeleton */}
                  {placeDetailsLoading && (
                    <div style={{ fontSize: "0.76em", color: colors.subtext, marginBottom: "6px" }}>Loading details…</div>
                  )}

                  {/* Opening hours */}
                  {placeDetails?.weekday_text?.length > 0 && (
                    <details style={{ marginBottom: "10px" }}>
                      <summary style={{ fontSize: "0.78em", color: colors.subtext, cursor: "pointer", listStyle: "none" }}>
                        Hours ▾
                      </summary>
                      <div style={{ marginTop: "4px", display: "flex", flexDirection: "column", gap: "1px" }}>
                        {placeDetails.weekday_text.map((line, i) => (
                          <span key={i} style={{ fontSize: "0.74em", color: colors.subtext }}>{line}</span>
                        ))}
                      </div>
                    </details>
                  )}

                  {/* Reviews */}
                  {placeDetails?.reviews?.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                      {(showAllReviews ? placeDetails.reviews : placeDetails.reviews.slice(0, 3)).map((r, i) => (
                        <div key={i} style={{ borderTop: `1px solid ${colors.accentFaint}`, paddingTop: "8px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                            <span style={{ fontSize: "0.78em", fontWeight: 700, color: colors.text }}>
                              {r.author_name}
                              {r.rating != null && <span style={{ fontWeight: 400, color: colors.subtext, marginLeft: "5px" }}>{"★".repeat(r.rating)}</span>}
                            </span>
                            <span style={{ fontSize: "0.72em", color: colors.subtext }}>{r.relative_time}</span>
                          </div>
                          <p style={{ margin: "3px 0 0", fontSize: "0.76em", color: colors.text, lineHeight: 1.4,
                            display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                            {r.text}
                          </p>
                        </div>
                      ))}
                      {placeDetails.reviews.length > 3 && (
                        <button
                          onClick={() => setShowAllReviews((v) => !v)}
                          style={{ fontSize: "0.75em", padding: "0.3em 0.8em", alignSelf: "flex-start",
                            background: "transparent", border: `1.5px solid ${colors.accentFaint}`,
                            color: colors.subtext, borderRadius: "999px", cursor: "pointer", boxShadow: "none" }}>
                          {showAllReviews ? "Show fewer" : "Show more reviews"}
                        </button>
                      )}
                    </div>
                  )}

                  {/* Save as Spot + Plan route here */}
                  {(() => {
                    const alreadySaved = spots.some(
                      (s) => (s.place_id && s.place_id === selectedPlace.place_id) ||
                             (s.lat === selectedPlace.lat && s.lng === selectedPlace.lng),
                    );
                    return (
                      <div style={{ marginTop: "12px", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                        {alreadySaved || placeSaveSuccess === selectedPlace.place_id ? (
                          <span style={{ fontSize: "0.82em", fontWeight: 700, color: "#5A8F5A" }}>
                            {placeSaveSuccess === selectedPlace.place_id ? "Saved to Spots!" : "✓ Saved to Spots"}
                          </span>
                        ) : (
                          <button onClick={() => openSaveSpotModal(selectedPlace)}
                            style={{ fontSize: "0.78em", padding: "0.3em 0.9em" }}>
                            Save as Spot
                          </button>
                        )}
                        <button
                          onClick={() => planRouteToPlace(selectedPlace)}
                          style={{ fontSize: "0.78em", padding: "0.3em 0.9em" }}
                        >
                          Plan route here →
                        </button>
                      </div>
                    );
                  })()}
                </div>
              </div>
            </div>
          )}

          <div style={{
            position: "absolute", top: "10px", right: "10px", zIndex: 5,
            display: "flex",
            flexDirection: (sunData && !planning) ? "row-reverse" : "column",
            alignItems: "flex-end",
            gap: "8px",
          }}>
            {weather && (
              <div
                style={{
                  background: colors.surface,
                  padding: "6px 12px",
                  borderRadius: "20px",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  fontSize: "12px",
                  fontWeight: 500,
                  color: colors.text,
                  border: `1.5px solid ${colors.accentFaint}`,
                  boxShadow: `0 2px 8px ${colors.accentGlow}`,
                }}
              >
                {weather.icon_url && (
                  <img
                    src={weather.icon_url}
                    alt={weather.condition || ""}
                    style={{ width: 20, height: 20 }}
                  />
                )}
                {weather.temperature != null && (
                  <span>{Math.round(weather.temperature)}°C</span>
                )}
                {weather.uv_index != null && (
                  <span style={{ color: colors.subtext }}>UV {weather.uv_index}</span>
                )}
                {weather.uv_index >= 6 && !isNighttime && (
                  <span style={{ color: "#C0392B", fontWeight: 700 }}>
                    sunscreen!
                  </span>
                )}
              </div>
            )}
            <button
              onClick={() => { mapRef.current.setHeading(0); setMapHeading(0); }}
              title="Reset to north"
              style={{
                width: "36px", height: "36px", borderRadius: "50%",
                background: colors.surface,
                border: `1.5px solid ${mapHeading !== 0 ? colors.accent : colors.accentFaint}`,
                boxShadow: `0 2px 8px ${colors.accentGlow}`,
                cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
                padding: 0,
                transition: "border-color 0.2s",
              }}
            >
              <FontAwesomeIcon
                icon={faCompass}
                style={{
                  fontSize: "18px",
                  color: mapHeading !== 0 ? colors.accent : colors.subtext,
                  // faCompass's needle is drawn pointing northeast; -45°
                  // makes it point straight up when the map faces north.
                  transform: `rotate(${-45 - mapHeading}deg)`,
                  transition: "transform 0.3s, color 0.2s",
                }}
              />
            </button>
          </div>
        </div>
      </div>

      {/* Prompt to log in / register — shown instead of silently redirecting
          when a logged-out user tries to save a route/spot or set up a
          region notification, so they aren't yanked off the page they were
          just looking at without warning. "Log in" / "Register" open the
          auth modal over this page, so the plan stays right where it is. */}
      {authPromptOpen && (
        <div
          onClick={(e) => { if (e.target === e.currentTarget) setAuthPromptOpen(false); }}
          style={{
            position: "fixed", inset: 0, background: "rgba(0,0,0,0.3)",
            backdropFilter: "blur(2px)", display: "flex", alignItems: "center",
            justifyContent: "center", zIndex: 2000, padding: "20px",
          }}
        >
          <div style={{
            background: "var(--color-surface)", border: "2.5px solid #fff",
            borderRadius: "24px", padding: "24px", width: "100%", maxWidth: "340px",
            boxShadow: "0 8px 32px rgba(0,0,0,0.18)",
            display: "flex", flexDirection: "column", gap: "16px", textAlign: "center",
          }}>
            <h3 style={{ margin: 0, fontSize: "1.05em", color: colors.text }}>
              Save this for later?
            </h3>
            <p style={{ margin: 0, fontSize: "0.88em", color: colors.subtext, fontWeight: 600 }}>
              Log in or create a free account to save routes and spots.
            </p>
            <button
              onClick={() => { setAuthPromptOpen(false); openAuth("login"); }}
              style={{ fontSize: "0.9em", padding: "0.55em 1.2em", fontWeight: 800 }}
            >
              Log in
            </button>
            <button
              onClick={() => { setAuthPromptOpen(false); openAuth("register"); }}
              className="btn-outline"
              style={{ fontSize: "0.9em", padding: "0.55em 1.2em", fontWeight: 800 }}
            >
              Register
            </button>
            <button
              onClick={() => setAuthPromptOpen(false)}
              style={{
                background: "none", border: "none", boxShadow: "none",
                fontSize: "0.8em", color: colors.subtext, fontWeight: 700,
              }}
            >
              Not now
            </button>
          </div>
        </div>
      )}

      {/* Save as Spot modal */}
      {saveSpotModal && (
        <div style={{
          position: "fixed", inset: 0, background: "rgba(0,0,0,0.3)",
          backdropFilter: "blur(2px)", display: "flex", alignItems: "center",
          justifyContent: "center", zIndex: 2000, padding: "20px",
        }}>
          <div style={{
            background: "var(--color-surface)", border: "2.5px solid #fff",
            borderRadius: "24px", padding: "24px", width: "100%", maxWidth: "340px",
            boxShadow: "0 8px 32px rgba(0,0,0,0.18)",
            display: "flex", flexDirection: "column", gap: "14px",
          }}>
            <h3 style={{ margin: 0, fontSize: "1.05em", color: colors.text }}>Save as Spot</h3>

            {/* Name */}
            <div>
              <label style={{ fontSize: "0.75em", fontWeight: 800, color: colors.subtext, textTransform: "uppercase", letterSpacing: "0.06em", display: "block", marginBottom: "5px" }}>Name</label>
              <input
                type="text"
                value={saveSpotModal.name}
                onChange={(e) => setSaveSpotModal({ ...saveSpotModal, name: e.target.value })}
              />
            </div>

            {/* Note */}
            <div>
              <label style={{ fontSize: "0.75em", fontWeight: 800, color: colors.subtext, textTransform: "uppercase", letterSpacing: "0.06em", display: "block", marginBottom: "5px" }}>Note <span style={{ fontWeight: 400, textTransform: "none" }}>(optional)</span></label>
              <textarea
                value={saveSpotModal.note}
                onChange={(e) => setSaveSpotModal({ ...saveSpotModal, note: e.target.value })}
                placeholder="Add a note to yourself…"
                rows={2}
                style={{
                  display: "block", width: "100%", boxSizing: "border-box",
                  background: "var(--color-input-bg)", border: "2px solid #fff",
                  borderRadius: "10px", padding: "8px 12px", fontSize: "15px",
                  fontFamily: "Nunito, sans-serif", fontWeight: 500,
                  color: "var(--color-text)", outline: "none", resize: "none",
                  boxShadow: "none",
                }}
              />
            </div>

            {/* Icon */}
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: saveSpotIconOpen ? "10px" : 0 }}>
                <div style={{
                  width: "36px", height: "36px", borderRadius: "50%",
                  background: "var(--color-accent)", display: "flex",
                  alignItems: "center", justifyContent: "center", flexShrink: 0,
                }}>
                  <FontAwesomeIcon icon={spotIcon(saveSpotModal.icon)} style={{ color: "var(--color-text)", fontSize: "15px" }} />
                </div>
                <button
                  onClick={() => setSaveSpotIconOpen((v) => !v)}
                  style={{ fontSize: "0.75em", padding: "0.3em 0.8em", background: "transparent", border: `1.5px solid ${colors.accentFaint}`, color: colors.subtext, boxShadow: "none" }}
                >
                  {saveSpotIconOpen ? "Close" : "Change"}
                </button>
              </div>
              {saveSpotIconOpen && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
                  {SPOT_ICONS.map(({ key, icon }) => (
                    <button
                      key={key}
                      onClick={() => { setSaveSpotModal({ ...saveSpotModal, icon: key }); setSaveSpotIconOpen(false); }}
                      style={{
                        width: "36px", height: "36px", borderRadius: "50%", padding: 0,
                        border: saveSpotModal.icon === key ? "2.5px solid var(--color-text)" : "2px solid var(--color-accent-dim)",
                        background: saveSpotModal.icon === key ? "var(--color-accent)" : "transparent",
                        cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "none",
                      }}
                    >
                      <FontAwesomeIcon icon={icon} style={{ color: "var(--color-text)", fontSize: "14px" }} />
                    </button>
                  ))}
                </div>
              )}
            </div>

            {saveSpotError && <p style={{ margin: 0, color: "#C0392B", fontSize: "0.82em", fontWeight: 700 }}>{saveSpotError}</p>}

            <div style={{ display: "flex", gap: "10px", justifyContent: "flex-end" }}>
              <button
                onClick={() => setSaveSpotModal(null)}
                style={{ fontSize: "0.82em", background: "transparent", border: `1.5px solid ${colors.accentFaint}`, color: colors.subtext, boxShadow: "none" }}
              >
                Cancel
              </button>
              <button onClick={confirmSaveSpot} style={{ fontSize: "0.82em" }}>
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Saved routes — a collapsed vertical-label strip beside the map by
          default (no name previews); clicking it opens a side panel with
          the actual list. See saved-routes-bar CSS for the width toggle. */}
      {mode === "route" && !sunData && savedRoutes.length > 0 && (
        <div
          className={`saved-routes-bar${savedRoutesExpanded ? " expanded" : ""}`}
          style={{ background: "var(--color-bg)", borderColor: colors.accentFaint }}
        >
          <button
            className="saved-routes-toggle"
            onClick={() => setSavedRoutesExpanded((e) => !e)}
            style={savedRoutesExpanded ? {
              display: "flex", alignItems: "center", gap: "8px",
              width: "100%", padding: "10px 12px", background: "none", border: "none", boxShadow: "none",
              fontSize: "0.72em", fontWeight: 800, letterSpacing: "0.08em", textTransform: "uppercase",
              color: colors.subtext, cursor: "pointer",
            } : {
              display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
              gap: "10px", width: "100%", height: "100%", padding: "16px 0",
              background: "none", border: "none", boxShadow: "none",
              fontSize: "0.72em", fontWeight: 800, letterSpacing: "0.08em", textTransform: "uppercase",
              color: colors.subtext, cursor: "pointer",
            }}
          >
            <FontAwesomeIcon icon={savedRoutesExpanded ? faChevronRight : faChevronLeft} />
            <span style={!savedRoutesExpanded ? { writingMode: "vertical-rl", textOrientation: "mixed", lineHeight: 1, margin: 0 } : undefined}>
              Saved routes
            </span>
          </button>
          <div
            className="saved-routes-list"
            style={{
              display: savedRoutesExpanded ? "flex" : "none",
              flexDirection: "column", gap: "4px", padding: "0 10px 10px",
              overflowY: "auto",
            }}
          >
            {savedRoutes
              .map((route) => ({
                route,
                distKm: currentLocation
                  ? haversineKm(currentLocation.lat, currentLocation.lng, route.start_lat, route.start_lng)
                  : null,
              }))
              // Routes without a known distance (no current location yet)
              // sort to the end rather than scrambling the list.
              .sort((a, b) => (a.distKm ?? Infinity) - (b.distKm ?? Infinity))
              .map(({ route, distKm }) => {
              const distText = distKm == null ? null
                : distKm >= 1 ? `${distKm.toFixed(1)} km away`
                : `${Math.round(distKm * 1000)} m away`;
              return (
                <button
                  key={route.id}
                  onClick={() => { loadSavedRoute(route); setSavedRoutesExpanded(false); }}
                  style={{
                    display: "flex", flexDirection: "column", alignItems: "flex-start",
                    padding: "6px 10px", borderRadius: "10px", width: "100%",
                    background: colors.surface, border: `1px solid ${colors.accentFaint}`,
                    color: colors.text, textAlign: "left", boxShadow: "none",
                    fontSize: "0.78em", fontWeight: 700, gap: "1px", cursor: "pointer",
                  }}
                >
                  <span style={{ width: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {route.name}
                  </span>
                  {distText && <span style={{ fontSize: "0.75em", color: colors.subtext }}>{distText}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

RouteMap.propTypes = {
  regions: PropTypes.arrayOf(
    PropTypes.shape({
      id: PropTypes.string.isRequired,
      name: PropTypes.string.isRequired,
      bounds: PropTypes.shape({
        south: PropTypes.number.isRequired,
        west: PropTypes.number.isRequired,
        north: PropTypes.number.isRequired,
        east: PropTypes.number.isRequired,
      }).isRequired,
    }),
  ),
};
