import { useEffect, useMemo, useRef, type RefObject } from "react";
import L from "leaflet";
import { CircleMarker, MapContainer, Polyline, TileLayer, ZoomControl, useMap, useMapEvents } from "../map/leaflet";
import { protocolBase } from "../../lib/protocolUrl";
import { useT } from "../../lib/i18n";
import type { CourseSample } from "../../lib/types";
import { isLetterKey, isRideKey } from "./gearKeys";
import { OSM_CREDIT } from "./mapCredits";

/** Pixels kept free around a course fitted into the map. */
const FIT_PADDING: [number, number] = [20, 20];

/** Fits the line into the map; the zoom it fits at. */
function fit(map: L.Map, positions: [number, number][]): number {
  const bounds = L.latLngBounds(positions);
  map.fitBounds(bounds, { padding: FIT_PADDING });
  return map.getBoundsZoom(bounds, false, L.point(FIT_PADDING).multiplyBy(2));
}

/** The ride's part of the course on the map (two points at least), once
 * and when it changes. `fitted`: the zoom that shows all of it. */
function FitTo({ positions, fitted }: { positions: [number, number][]; fitted: RefObject<number> }) {
  const map = useMap();
  const key = `${positions[0]}|${positions[positions.length - 1]}|${positions.length}`;
  useEffect(() => {
    fitted.current = fit(map, positions);
    // The key stands for the positions: a new array of the same line refits nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, key]);
  return null;
}

/** The map on a ride (#408).
 * - The 3D view's zoom keys: ↑ / ↓ a level in or out around the rider (held,
 *   level after level: Leaflet ignores a step while it animates one), Z all
 *   the way in or the whole ride, whichever is farther.
 * - Closer than the whole ride, the map follows the rider. Dragged away, it
 *   stays where it was put until the next zoom key. */
function FollowRider({
  rider,
  positions,
  fitted,
}: {
  rider: { lat: number; lon: number };
  positions: [number, number][];
  fitted: RefObject<number>;
}) {
  const map = useMap();
  // The rider moves every second: the listener reads the latest.
  const latest = useRef({ rider, positions });
  latest.current = { rider, positions };
  const dragged = useRef(false);
  const zooming = useRef(false);
  useMapEvents({
    dragstart: () => void (dragged.current = true),
    zoomstart: () => void (zooming.current = true),
    zoomend: () => void (zooming.current = false),
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const step = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
      const toggle = isLetterKey(e, "z") && !e.repeat;
      if ((step === 0 && !toggle) || !isRideKey(e)) return;
      e.preventDefault();
      dragged.current = false;
      const { rider, positions } = latest.current;
      const here: [number, number] = [rider.lat, rider.lon];
      if (step !== 0) map.setView(here, map.getZoom() + step);
      else if (map.getZoom() > (fitted.current + map.getMaxZoom()) / 2) fitted.current = fit(map, positions);
      else map.setView(here, map.getMaxZoom());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [map, fitted]);
  useEffect(() => {
    // A pan would cut a zoom under way short: the next second catches up.
    if (dragged.current || zooming.current || map.getZoom() <= fitted.current) return;
    // As long as the rider's next report takes, at an even speed: no jerks.
    map.panTo([rider.lat, rider.lon], { duration: 1, easeLinearity: 1 });
  }, [map, fitted, rider.lat, rider.lon]);
  return null;
}

/** A course on the map: all of it faint, the ride's part between `window`'s
 * start and finish in the app's color, and the rider. */
export function CourseMap({
  points,
  window,
  rider,
  fill = false,
}: {
  points: CourseSample[];
  window: { start: number; finish: number };
  rider?: { lat: number; lon: number };
  /** The whole screen, edge to edge; else a card on a page. */
  fill?: boolean;
}) {
  const t = useT();
  const all = useMemo(() => points.map((p): [number, number] => [p.lat, p.lon]), [points]);
  const ride = useMemo(
    () => points.filter((p) => p.distance_m >= window.start && p.distance_m <= window.finish).map((p): [number, number] => [p.lat, p.lon]),
    [points, window.start, window.finish],
  );
  const fitted = useRef(0);
  if (all.length < 2) return null;
  return (
    <div className={`overflow-hidden ${fill ? "" : "rounded-lg border border-border"}`} style={{ height: fill ? "100%" : 260 }} data-testid="course-map">
      {/* On a ride the arrows and +/− shift the gears: Leaflet would keep them once the map was clicked. */}
      <MapContainer
        center={all[0]}
        zoom={13}
        style={{ height: "100%", width: "100%" }}
        scrollWheelZoom={false}
        zoomControl={false}
        keyboard={rider == null}
      >
        <ZoomControl zoomInTitle={t("common.map.zoomIn")} zoomOutTitle={t("common.map.zoomOut")} />
        <TileLayer url={`${protocolBase("tile")}osm/{z}/{x}/{y}.png`} attribution={OSM_CREDIT} />
        <Polyline positions={all} color="#9ca3af" weight={3} />
        {ride.length > 1 && <Polyline positions={ride} color="#d8521d" weight={4} />}
        {rider && <CircleMarker center={[rider.lat, rider.lon]} radius={7} color="#ffffff" weight={2} fillColor="#d8521d" fillOpacity={1} />}
        <FitTo positions={ride.length > 1 ? ride : all} fitted={fitted} />
        {rider && <FollowRider rider={rider} positions={ride.length > 1 ? ride : all} fitted={fitted} />}
      </MapContainer>
    </div>
  );
}
