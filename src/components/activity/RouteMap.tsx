import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import {
  MapContainer,
  TileLayer,
  Polyline,
  Marker,
  CircleMarker,
  Tooltip,
  PopupAt,
  ZoomControl,
  useMap,
  useMapEvents,
} from "../map/leaflet";
import L from "leaflet";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Map, Mountain, Bike, Satellite, Moon, Layers, Maximize, Minimize, MapPin } from "lucide-react";
import { onRealGround, type TrackPointColumns } from "../../lib/types";
import { useActivityStore } from "../../stores/activityStore";
import { useToastStore } from "../../stores/toastStore";
import { formatDistance, formatElevation, formatPaceOrSpeed, formatHR } from "../../lib/format";
import { useUnits } from "../../lib/units";
import { api, isTauri } from "../../lib/tauri";
import { useResizeGrip } from "./useResizeGrip";
import { protocolBase } from "../../lib/protocolUrl";
import { errorText } from "../../lib/errors";
import { fixRuns, gapBridges } from "../../lib/gpsGaps";
import { useT } from "../../lib/i18n";

interface Props {
  trackpoints: TrackPointColumns;
  sport: string;
  /** The file's creator: a ride the app recorded on a trainer along a real
   * route is drawn on the map though its sport is virtual (#413). */
  sourceDevice?: string | null;
  activityId: string;
  /** The activity's location point (`start_lat`/`start_lon`), if any —
   * shown as the destination flag when it lies on the route. */
  location?: [number, number] | null;
  /** The location's name, for the flag's tooltip. */
  locationName?: string | null;
}

// No Leaflet default markers anywhere (every marker is a CSS divIcon), so
// there is no unpkg.com icon fixup here — it was an undisclosed network
// fetch, and dropping it lets the CSP forbid https: images entirely.

const startIcon = L.divIcon({
  className: "",
  iconSize: [18, 18],
  iconAnchor: [9, 9],
  html: '<svg width="18" height="18" viewBox="0 0 18 18"><circle cx="9" cy="9" r="8" fill="#22c55e" stroke="#fff" stroke-width="2"/></svg>',
});

const finishIcon = L.divIcon({
  className: "",
  iconSize: [18, 18],
  iconAnchor: [9, 9],
  html: `<svg width="18" height="18" viewBox="0 0 18 18">
    <defs>
      <clipPath id="fin-clip"><circle cx="9" cy="9" r="7"/></clipPath>
    </defs>
    <circle cx="9" cy="9" r="8" fill="#ef4444" stroke="#fff" stroke-width="2"/>
    <g clip-path="url(#fin-clip)" opacity="0.4">
      <rect x="2" y="2" width="3.5" height="3.5" fill="#fff"/>
      <rect x="9" y="2" width="3.5" height="3.5" fill="#fff"/>
      <rect x="5.5" y="5.5" width="3.5" height="3.5" fill="#fff"/>
      <rect x="12.5" y="5.5" width="3.5" height="3.5" fill="#fff"/>
      <rect x="2" y="9" width="3.5" height="3.5" fill="#fff"/>
      <rect x="9" y="9" width="3.5" height="3.5" fill="#fff"/>
      <rect x="5.5" y="12.5" width="3.5" height="3.5" fill="#fff"/>
      <rect x="12.5" y="12.5" width="3.5" height="3.5" fill="#fff"/>
    </g>
  </svg>`,
});

/** The destination flag (#179): a filled pennant on a short pole, its
 * anchor at the pole's foot so the flag "stands" on the picked track
 * point. Blue, so it reads against the orange route, the green start and
 * the red finish on every tile style. */
const flagIcon = L.divIcon({
  className: "route-flag",
  iconSize: [22, 22],
  iconAnchor: [4, 21],
  tooltipAnchor: [7, -20],
  html: `<svg width="22" height="22" viewBox="0 0 22 22">
    <path d="M4 21V2" stroke="#fff" stroke-width="4" stroke-linecap="round"/>
    <path d="M4 3h13l-3.5 4.5L17 12H4z" fill="#2563eb" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>
    <path d="M4 21V2" stroke="#1e3a8a" stroke-width="2" stroke-linecap="round"/>
    <path d="M4 3h13l-3.5 4.5L17 12H4z" fill="#2563eb"/>
  </svg>`,
});

/** How far from the track a point still means a route point: the snap
 * radius of a click, and of the destination flag (#185). The distance is
 * to the nearest VERTEX, not the line — with smart recording the
 * vertices on a straight sit tens of metres apart, so a point right on
 * the line can be 30 m from any of them. */
export const ROUTE_SNAP_M = 50;

/** Where the destination flag goes: the activity's location point when
 * it lies on the route — within ROUTE_SNAP_M of a vertex: one radius,
 * one meaning. The menu saves the snapped vertex itself, but points from
 * earlier versions and from a road-level place pick sit beside the track
 * (1.5–31 m in a real vault) and are on the route for any purpose the
 * flag serves. The same stored triple also holds what Edit Activity
 * writes, a locality centroid, usually hundreds of metres off: no flag.
 * Accepted: a centroid the route happens to pass within ROUTE_SNAP_M
 * gets a flag too — the point's origin is not stored, so the two cannot
 * be told apart. Exported pure for tests. */
export function flagPosition(
  trackpoints: TrackPointColumns,
  location: [number, number] | null | undefined,
): [number, number] | null {
  if (!location) return null;
  const [lat, lon] = location;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  return findNearestPointIndex(trackpoints, L.latLng(lat, lon), ROUTE_SNAP_M) >= 0 ? [lat, lon] : null;
}

/** The flag is a mark, not a control: a click on it must not open the
 * menu on its own point (the map would get the click otherwise and snap
 * it right there), and a right-click on it neither. It still closes a
 * menu that is open — the map's preclick runs before the marker gets the
 * event — which is what any click-away does. Leaflet's stopPropagation
 * takes its own event too (typed for DOM ones): on a layer event it flags
 * the DOM event as stopped, which is what the map's dispatcher checks
 * before firing its own handlers. */
const stopHere = (e: L.LeafletEvent) => {
  L.DomEvent.stopPropagation(e as unknown as Event);
};
const flagEvents: L.LeafletEventHandlerFnMap = { click: stopHere, contextmenu: stopHere };

/** `animate: false` lands the view at once — what KeepCourseInView needs:
 * Leaflet starts an animated zoom on the NEXT frame, so a setMaxBounds in
 * the same tick still sees the initial view, pans it into the box, and
 * the pan running into the zoom left the course 80 px off center. */
function FitBounds({ positions, animate }: { positions: L.LatLngExpression[]; animate?: boolean }) {
  const map = useMap();
  useEffect(() => {
    if (positions.length > 0) {
      const bounds = L.latLngBounds(positions);
      map.fitBounds(bounds, { padding: [30, 30], animate });
    }
  }, [map, positions, animate]);
  return null;
}

/** The hover tooltip's metric lines for one trackpoint — extracted pure for
 * tests. Sport-aware: pace for foot sports, /100 pace for swims, speed
 * otherwise; near-stops read as "--" pace (formatPace guards <= 0). */
export function hoverLines(tp: TrackPointColumns, i: number, sport: string): string[] {
  const dist = tp.distance_m[i];
  const ele = tp.altitude_m[i];
  const speed = tp.speed_mps[i];
  const hr = tp.hr[i];

  const lines: string[] = [];
  if (dist != null) lines.push(formatDistance(dist));
  if (ele != null) lines.push(formatElevation(ele));
  if (speed != null) lines.push(formatPaceOrSpeed(sport, speed));
  if (hr != null) lines.push(formatHR(hr));
  return lines;
}

/** The dot on the hovered track point with its readings. On `quietAt` —
 * the point the destination menu is open on — the dot stays but the
 * readings go: they would sit right under the menu (it opens on the
 * hovered point). Elsewhere the hover reads as usual. */
function HoverMarker({
  trackpoints,
  sport,
  quietAt,
}: {
  trackpoints: TrackPointColumns;
  sport: string;
  quietAt?: [number, number] | null;
}) {
  const hoveredIndex = useActivityStore((s) => s.hoveredPointIndex);

  if (hoveredIndex == null) return null;
  const lat = trackpoints.lat[hoveredIndex];
  const lon = trackpoints.lon[hoveredIndex];
  if (lat == null || lon == null) return null;

  const quiet = quietAt != null && quietAt[0] === lat && quietAt[1] === lon;
  const lines = quiet ? [] : hoverLines(trackpoints, hoveredIndex, sport);

  return (
    <CircleMarker
      center={[lat, lon]}
      radius={8}
      color="#ffffff"
      weight={2}
      fillColor="#ef4444"
      fillOpacity={1}
    >
      {lines.length > 0 && (
        <Tooltip permanent direction="top" offset={[0, -10]}>
          <span style={{ fontSize: "11px", lineHeight: "1.4" }}>
            {lines.join(" · ")}
          </span>
        </Tooltip>
      )}
    </CircleMarker>
  );
}

/** Valid GPS positions of the trackpoint range [a, b] (inclusive, clamped) —
 * the piece of route a chart drag-selection maps to — as lines broken at
 * the GPS gaps and course jumps inside it, like the route under it (#256,
 * #261). Exported pure for tests. Fewer than 2 usable points can't form a
 * segment → null. */
export function segmentPositions(
  trackpoints: TrackPointColumns,
  range: [number, number],
): L.LatLngExpression[][] | null {
  const from = Math.max(0, Math.min(range[0], range[1]));
  const to = Math.min(trackpoints.lat.length - 1, Math.max(range[0], range[1]));
  const lines = fixRuns({
    t: trackpoints.t.slice(from, to + 1),
    lat: trackpoints.lat.slice(from, to + 1),
    lon: trackpoints.lon.slice(from, to + 1),
    teleported: trackpoints.teleported.slice(from, to + 1),
  });
  return lines.reduce((n, l) => n + l.length, 0) >= 2 ? lines : null;
}

/** The elevation chart's drag-selected span, drawn over the base route as
 * a slightly thicker line with a white casing — the outline separates the
 * highlight from the 3px base route on any tile style. Order matters: the
 * white line mounts first, so the colored core renders on top of it. */
function SelectedSegment({ trackpoints }: { trackpoints: TrackPointColumns }) {
  const range = useActivityStore((s) => s.selectedRange);
  const segment = useMemo(
    () => (range ? segmentPositions(trackpoints, range) : null),
    [range, trackpoints],
  );
  if (!segment) return null;
  return (
    <>
      {/* "Floating" shadow, WebKit-proof: CSS drop-shadow silently no-ops
          on SVG child elements in WKWebView, so the shadow is DRAWN — two
          stacked translucent strokes fake the blur falloff, and the class
          shifts them down a couple px (a zoom-independent offset that no
          geo-coordinate trick can give). Order: shadows → casing → core. */}
      <Polyline
        positions={segment}
        color="#1c140d"
        weight={13}
        opacity={0.1}
        className="route-selection-shadow"
      />
      <Polyline
        positions={segment}
        color="#1c140d"
        weight={9}
        opacity={0.18}
        className="route-selection-shadow"
      />
      <Polyline positions={segment} color="#ffffff" weight={7} />
      <Polyline positions={segment} color="#d8521d" weight={4} />
    </>
  );
}

/** Index of the route point nearest to `latlng`, or -1 when the closest one
 * is farther than `maxDistanceM` (clicks off the route shouldn't snap).
 * Exported pure for tests. */
export function findNearestPointIndex(
  trackpoints: TrackPointColumns,
  latlng: L.LatLng,
  maxDistanceM = ROUTE_SNAP_M,
): number {
  let minDist = Infinity;
  let minIdx = -1;
  for (let i = 0; i < trackpoints.lat.length; i++) {
    const lat = trackpoints.lat[i];
    const lon = trackpoints.lon[i];
    if (lat == null || lon == null) continue;
    const d = latlng.distanceTo(L.latLng(lat, lon));
    if (d < minDist) {
      minDist = d;
      minIdx = i;
    }
  }
  return minDist < maxDistanceM ? minIdx : -1;
}

function MapClickHandler({
  trackpoints,
  onRouteMenu,
}: {
  trackpoints: TrackPointColumns;
  /** A click (either button) snapped to the route — where the menu opens;
   * clicks off the route do not call. None on a simulated course: its
   * points are no place to geocode (#222). */
  onRouteMenu?: (point: [number, number]) => void;
}) {
  const setHoveredPointIndex = useActivityStore((s) => s.setHoveredPointIndex);

  const menuAt = (latlng: L.LatLng) => {
    if (!onRouteMenu) return;
    const idx = findNearestPointIndex(trackpoints, latlng);
    const lat = idx >= 0 ? trackpoints.lat[idx] : null;
    const lon = idx >= 0 ? trackpoints.lon[idx] : null;
    if (lat != null && lon != null) onRouteMenu([lat, lon]);
  };

  useMapEvents({
    click(e) {
      const idx = findNearestPointIndex(trackpoints, e.latlng);
      setHoveredPointIndex(idx >= 0 ? idx : null);
      menuAt(e.latlng);
    },
    mousemove(e) {
      const idx = findNearestPointIndex(trackpoints, e.latlng);
      setHoveredPointIndex(idx >= 0 ? idx : null);
    },
    contextmenu(e) {
      menuAt(e.latlng);
    },
  });

  return null;
}

function InvalidateSize({ isFullscreen, height }: { isFullscreen: boolean; height: number }) {
  const map = useMap();
  useEffect(() => {
    requestAnimationFrame(() => map.invalidateSize());
  }, [map, isFullscreen, height]);
  return null;
}

// The map can be stretched vertically by its bottom-right grip: from the
// default 320px (the old fixed h-80) up to +50%.
export const MAP_DEFAULT_HEIGHT_PX = 320;
export const MAP_MAX_HEIGHT_PX = MAP_DEFAULT_HEIGHT_PX * 1.5;

/** Clamp a dragged/persisted map height into [default, default × 1.5].
 * Exported pure for tests. */
export function clampMapHeight(px: number): number {
  if (!Number.isFinite(px)) return MAP_DEFAULT_HEIGHT_PX;
  return Math.min(MAP_MAX_HEIGHT_PX, Math.max(MAP_DEFAULT_HEIGHT_PX, Math.round(px)));
}

// The name is the layer's `common.map.layer.<id>` message.
const MAP_LAYERS = [
  { id: "osm", icon: Map },
  { id: "topo", icon: Mountain },
  { id: "cycling", icon: Bike },
  { id: "satellite", icon: Satellite },
  { id: "dark", icon: Moon },
] as const;

type LayerId = (typeof MAP_LAYERS)[number]["id"];

const BROWSER_TILE_URLS: Record<LayerId, string> = {
  osm: "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
  topo: "https://tile.opentopomap.org/{z}/{x}/{y}.png",
  cycling: "https://a.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png",
  satellite: "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
  dark: "https://basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png",
};

const ATTRIBUTIONS: Record<LayerId, string> = {
  osm: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  topo: '&copy; <a href="https://opentopomap.org">OpenTopoMap</a>',
  cycling: '&copy; <a href="https://www.cyclosm.org">CyclOSM</a>',
  satellite: '&copy; <a href="https://www.esri.com">Esri</a>',
  dark: '&copy; <a href="https://carto.com">CartoDB</a>',
};

function LayerSwitcher({ layer, onSelect }: { layer: LayerId; onSelect: (id: LayerId) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);

  return (
    <div
      className="absolute top-2 right-12 z-[1000]"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        onClick={() => setOpen((o) => !o)}
        className="bg-card rounded-md shadow-md p-1.5 hover:bg-card-2 border border-border-2"
        title={t("common.map.changeLayer")}
      >
        <Layers size={18} className="text-muted" />
      </button>
      {open && (
        <div className="absolute top-0 right-0 bg-card rounded-md shadow-lg border border-border py-1 min-w-[140px]">
          {MAP_LAYERS.map((l) => {
            const Icon = l.icon;
            const selected = l.id === layer;
            return (
              <button
                key={l.id}
                onClick={() => {
                  onSelect(l.id);
                  setOpen(false);
                }}
                className={`flex items-center gap-2 w-full px-3 py-1.5 text-left text-sm hover:bg-card-2 ${
                  selected ? "font-medium text-accent-2 bg-accent-soft" : "text-ink"
                }`}
              >
                <Icon size={14} />
                {t(`common.map.layer.${l.id}`)}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** All valid GPS positions (bounds, start and end) and the same fixes as
 * the lines the map draws — broken where the GPS was gone (#256), so a
 * jammed stretch is not drawn as a solid line across the town, and where a
 * simulated course jumped (#261). A plain gap's dashed line is `gapBridges`. */
function useRoutePositions(trackpoints: TrackPointColumns) {
  return useMemo(() => {
    const lines: L.LatLngExpression[][] = fixRuns(trackpoints);
    return { positions: lines.flat(), lines };
  }, [trackpoints]);
}

/** A blank canvas has no streets to find the way back by: the view may not
 * leave the course's surroundings, so a pan or a zoom out cannot lose it.
 * At runtime, not at creation: the course is known by then anyway. */
function KeepCourseInView({ positions }: { positions: L.LatLngExpression[] }) {
  const map = useMap();
  useEffect(() => {
    map.options.maxBoundsViscosity = 1;
    map.setMaxBounds(L.latLngBounds(positions).pad(1));
    // An empty box lifts the hold, should this ever unmount without its map.
    return () => {
      map.setMaxBounds(undefined);
    };
  }, [map, positions]);
  return null;
}

/** The notice (no GPS track) or the canvas. The decision is a separate
 * component on purpose: the map's hooks live in RouteMapCanvas, so a sport
 * edited on the page swaps components instead of changing the number of
 * hooks rendered. */
export function RouteMap(props: Props) {
  useUnits();
  const t = useT();
  const { positions, lines } = useRoutePositions(props.trackpoints);
  const bridges = useMemo(() => gapBridges(props.trackpoints), [props.trackpoints]);

  if (positions.length === 0) {
    // No GPS track — don't reserve a full map canvas; a slim notice is enough.
    return (
      <div className="bg-card-2 rounded-card flex items-center justify-center h-16 text-sm text-faint">
        {t("activity.map.noRoute")}
      </div>
    );
  }
  // A simulator's track would draw a virtual world onto a real island
  // (#190): its shape goes on a blank canvas instead (#222). A ride the app
  // recorded along a real route is on the ground, map and all (#413). The
  // key remounts the canvas when an edit moves the sport across that line —
  // the Leaflet instance's options are fixed at creation.
  const simulated = !onRealGround(props.sport, props.sourceDevice);
  return (
    <RouteMapCanvas
      key={simulated ? "course" : "map"}
      positions={positions}
      lines={lines}
      bridges={bridges}
      simulated={simulated}
      {...props}
    />
  );
}

function RouteMapCanvas({
  positions,
  lines,
  bridges,
  simulated,
  trackpoints,
  sport,
  activityId,
  location,
  locationName,
}: Props & {
  positions: L.LatLngExpression[];
  lines: L.LatLngExpression[][];
  bridges: L.LatLngExpression[][];
  simulated: boolean;
}) {
  // The layer state below goes unused on a simulated course; it stays
  // unconditional, as hooks must.
  const { data: savedLayer } = useQuery({
    queryKey: ["setting", "map_layer"],
    queryFn: () => api.getSetting("map_layer"),
  });

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [layer, setLayer] = useState<LayerId>("osm");
  const { height, grip } = useResizeGrip(MAP_DEFAULT_HEIGHT_PX, clampMapHeight, "map_height");
  // A click on the route (either button, #179 — it used to take a
  // right-click) opens the one-item menu on the snapped track point. The
  // sequence number remounts the popup on every route click: Leaflet closes
  // the open popup on the map's preclick, and a second click on the SAME
  // point would otherwise leave the state "open" over a popup that is gone.
  // The counter lives in a ref, not in the state: preclick's onClose
  // (menu → null) and the click land in one React batch, and a counter
  // kept in the state would restart from the null it sees.
  const [menu, setMenu] = useState<{ point: [number, number]; seq: number } | null>(null);
  const menuSeq = useRef(0);

  const queryClient = useQueryClient();
  const addToast = useToastStore((s) => s.addToast);
  const t = useT();
  const setDestination = useMutation({
    mutationFn: ({ point: [lat, lon] }: { point: [number, number]; seq: number }) =>
      api.setActivityLocationPoint(activityId, lat, lon),
    onSuccess: (result, { seq }) => {
      // Close the menu this save came from — not one the user has since
      // opened on another point.
      setMenu((m) => (m?.seq === seq ? null : m));
      // The toast names what was saved: a slip over a hand-typed location
      // name is visible, and the next click fixes it. Geocoding off is the
      // user's choice; a lookup that found no name (network, or nothing
      // there) is worth a warning — the old name is gone for coordinates.
      if (result.geocoded || result.geocoding_off) {
        addToast("success", t("activity.map.destinationSaved", { place: result.location_name }));
      } else {
        addToast("warning", t("activity.map.destinationCoords", { coords: result.location_name }));
      }
      queryClient.invalidateQueries({ queryKey: ["activity", activityId] });
      queryClient.invalidateQueries({ queryKey: ["activities"] });
      queryClient.invalidateQueries({ queryKey: ["activity-locations"] });
    },
  });
  // The tuple is a fresh array every parent render; key the memo on its
  // numbers so the O(N) vertex search runs only when the point moves.
  const [locLat, locLon] = location ?? [null, null];
  const { isPending: saving, reset: forgetLastSave } = setDestination;
  const onRouteMenu = useCallback(
    (point: [number, number]) => {
      // A fresh menu must not open with the last save's refusal in it.
      if (!saving) forgetLastSave();
      setMenu({ point, seq: ++menuSeq.current });
    },
    [saving, forgetLastSave],
  );
  // A simulated course is no place to stand a flag on, nor to pick one:
  // the menu would geocode the virtual world's coordinates.
  const flag = useMemo(
    () => (simulated ? null : flagPosition(trackpoints, locLat != null && locLon != null ? [locLat, locLon] : null)),
    [simulated, trackpoints, locLat, locLon],
  );

  useEffect(() => {
    if (savedLayer && MAP_LAYERS.some((l) => l.id === savedLayer)) {
      setLayer(savedLayer as LayerId);
    }
  }, [savedLayer]);



  useEffect(() => {
    if (!isFullscreen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsFullscreen(false);
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isFullscreen]);

  const handleLayerSelect = useCallback((id: LayerId) => {
    setLayer(id);
    api.setSetting("map_layer", id).catch(() => {});
  }, []);

  const tileUrl = isTauri()
    ? `${protocolBase("tile")}${layer}/{z}/{x}/{y}.png`
    : BROWSER_TILE_URLS[layer];

  const start = positions[0];
  const end = positions[positions.length - 1];

  return (
    <div
      className={isFullscreen ? "fixed inset-0 z-50 bg-bg" : "relative isolate"}
      style={isFullscreen ? undefined : { height }}
    >
      <MapContainer
        center={start}
        zoom={13}
        // A blank canvas is the page's own color, so it needs an edge.
        className={`h-full w-full rounded-lg z-0${simulated ? " border border-border" : ""}`}
        // No tiles on a simulated course: no place, no network, no credit.
        // And no tile layer to cap the zoom, so the map does — not cosmetic:
        // a container still 0×0 fits to an infinite zoom, and the view's
        // NaN center would break KeepCourseInView's setMaxBounds.
        attributionControl={!simulated}
        maxZoom={simulated ? 18 : undefined}
        zoomControl={false}
      >
        <ZoomControl zoomInTitle={t("common.map.zoomIn")} zoomOutTitle={t("common.map.zoomOut")} />
        {!simulated && (
          <TileLayer
            key={layer}
            attribution={ATTRIBUTIONS[layer]}
            url={tileUrl}
          />
        )}
        <Polyline positions={lines} color="#d8521d" weight={3} />
        {/* The way across a plain GPS gap: a guess, so dashed and not clickable. */}
        {bridges.length > 0 && <Polyline positions={bridges} color="#d8521d" weight={3} dashArray="4 8" />}
        <SelectedSegment trackpoints={trackpoints} />
        <Marker position={start} icon={startIcon} />
        <Marker position={end} icon={finishIcon} />
        <HoverMarker trackpoints={trackpoints} sport={sport} quietAt={menu?.point} />
        {flag && (
          <Marker position={flag} icon={flagIcon} zIndexOffset={1000} eventHandlers={flagEvents}>
            <Tooltip direction="top">
              <span style={{ fontSize: "11px", lineHeight: "1.4" }}>
                {locationName
                  ? t("activity.map.destinationNamed", { place: locationName })
                  : t("activity.map.destination")}
              </span>
            </Tooltip>
          </Marker>
        )}
        <MapClickHandler trackpoints={trackpoints} onRouteMenu={simulated ? undefined : onRouteMenu} />
        {menu && (
          <PopupAt
            key={menu.seq}
            position={menu.point}
            className="mp-popup"
            offset={[0, -6]}
            onClose={() => setMenu(null)}
          >
            <div className="map-menu">
              <button
                type="button"
                className="cal-pop-row disabled:opacity-60"
                disabled={setDestination.isPending}
                onClick={() => setDestination.mutate(menu)}
              >
                <MapPin size={15} className="text-muted flex-shrink-0" />
                <span className="cal-pop-t">
                  {t(setDestination.isPending ? "common.saving" : "activity.map.setDestination")}
                </span>
              </button>
              {/* A refusal belongs to the menu it came from: a save still in
                  flight when another menu opened must not report into it. */}
              {setDestination.isError && setDestination.variables?.seq === menu.seq && (
                <p className="px-2 pt-1 text-xs text-red-500 max-w-56">
                  {errorText(setDestination.error)}
                </p>
              )}
            </div>
          </PopupAt>
        )}
        <FitBounds positions={positions} animate={simulated ? false : undefined} />
        {simulated && <KeepCourseInView positions={positions} />}
        <InvalidateSize isFullscreen={isFullscreen} height={height} />
      </MapContainer>
      {simulated ? (
        // On a backing of its own: a pan can bring the course under it.
        <div className="absolute bottom-2 left-2 z-[1000] pointer-events-none rounded bg-card px-1.5 py-0.5 text-xs text-muted">
          {t("activity.map.simulated")}
        </div>
      ) : (
        <LayerSwitcher layer={layer} onSelect={handleLayerSelect} />
      )}
      <button
        onClick={() => setIsFullscreen((f) => !f)}
        className="absolute top-2 right-2 z-[1000] bg-card rounded-md shadow-md p-1.5 hover:bg-card-2 border border-border-2"
        title={t(isFullscreen ? "common.map.exitFullscreen" : "common.map.fullscreen")}
      >
        {isFullscreen ? (
          <Minimize size={18} className="text-muted" />
        ) : (
          <Maximize size={18} className="text-muted" />
        )}
      </button>
      {!isFullscreen && (
        // No data-tip here: its `position: relative` rule (App.css) beats the
        // layered `absolute` utility, and a bottom-edge tooltip would dangle
        // outside the map anyway — the ns-resize cursor is the affordance.
        <div
          className="absolute bottom-0 right-0 z-[1000] h-5 w-5 cursor-ns-resize touch-none text-muted hover:text-ink"
          {...grip}
        >
          <svg
            width="10"
            height="10"
            viewBox="0 0 10 10"
            className="pointer-events-none absolute bottom-1 right-1"
          >
            <path
              d="M9 1L1 9M9 5L5 9"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </div>
      )}
    </div>
  );
}
