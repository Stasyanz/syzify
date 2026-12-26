import { useEffect, useMemo, useRef, type RefObject } from "react";
import L from "leaflet";
import { CircleMarker, MapContainer, Polyline, TileLayer, ZoomControl, useMap, useMapEvents } from "../map/leaflet";
import { KeepCourseInView } from "../map/KeepCourseInView";
import { protocolBase } from "../../lib/protocolUrl";
import { useT } from "../../lib/i18n";
import type { CourseSample } from "../../lib/types";
import { isLetterKey, isRideKey } from "./gearKeys";
import { OSM_CREDIT } from "./mapCredits";

/** Pixels kept free around a course fitted into the map. */
const FIT_PADDING: [number, number] = [20, 20];

/** The closest zoom without tiles, which would cap it: a map still 0×0 fits
 * to an infinite one. */
const SIMULATED_MAX_ZOOM = 18;

/** Fits the line into the map; the zoom it fits at. On a map held to its
 * course (`KeepCourseInView`) at once: the hold would cut a move short. */
function fit(map: L.Map, positions: [number, number][]): number {
  const bounds = L.latLngBounds(positions);
  map.fitBounds(bounds, { padding: FIT_PADDING, animate: map.options.maxZoom == null ? undefined : false });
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
 * - The 3D view's zoom key: Z all the way in or the whole ride, whichever
 *   is farther. (The arrows shift the gears.)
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
      if (!isLetterKey(e, "z") || e.repeat || !isRideKey(e)) return;
      e.preventDefault();
      dragged.current = false;
      const { rider, positions } = latest.current;
      if (map.getZoom() > (fitted.current + map.getMaxZoom()) / 2) fitted.current = fit(map, positions);
      else map.setView([rider.lat, rider.lon], map.getMaxZoom());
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

/** The small map shows no more than this from side to side, metres, at the
 * widest whole zoom that keeps to it: at 36° north that is some 860 m, 430 m
 * of the road each way from the rider. A whole zoom, for tiles drawn at
 * another are blurred. */
const MINI_ACROSS_M = 1000;

/** The small map (#551): the rider in its middle and the road about them,
 * moving with the rider. */
function AboutRider({ rider }: { rider: { lat: number; lon: number } }) {
  const map = useMap();
  const placed = useRef(false);
  useEffect(() => {
    const here = L.latLng(rider.lat, rider.lon);
    if (placed.current) {
      // As long as the rider's next report takes, at an even speed: no jerks.
      map.panTo(here, { duration: 1, easeLinearity: 1 });
      return;
    }
    placed.current = true;
    // To glance at, not to handle: it moves with the rider only.
    for (const handler of [map.dragging, map.scrollWheelZoom, map.doubleClickZoom, map.touchZoom, map.boxZoom]) handler.disable();
    // The first whole zoom at which the map is all inside that square.
    map.setView(here, map.getBoundsZoom(here.toBounds(MINI_ACROSS_M), true), { animate: false });
  }, [map, rider.lat, rider.lon]);
  return null;
}

/** A course on the map: all of it faint, the ride's part between `window`'s
 * start and finish in the app's color, and the rider. A virtual world's
 * course (#417) is on a blank canvas: its points are no places. */
export function CourseMap({
  points,
  window,
  rider,
  simulated,
  fill = false,
  mini = false,
}: {
  points: CourseSample[];
  window: { start: number; finish: number };
  rider?: { lat: number; lon: number };
  /** The course is a virtual world's. */
  simulated: boolean;
  /** The whole screen, edge to edge; else a card on a page. */
  fill?: boolean;
  /** A small one to glance at (#551): the rider in its middle with the road
   * about them, and no zoom buttons: its place lets no click through to it. */
  mini?: boolean;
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
    <div className={`relative isolate overflow-hidden ${fill ? "" : "rounded-lg border border-border"}`} style={{ height: fill ? "100%" : 260 }} data-testid="course-map">
      {/* On a ride the arrows and +/− shift the gears: Leaflet would keep them once the map was clicked. */}
      <MapContainer
        // Leaflet reads the credit and the zoom's cap once, as it is made.
        key={simulated ? "course" : mini ? "mini" : "map"}
        center={all[0]}
        zoom={13}
        style={{ height: "100%", width: "100%" }}
        scrollWheelZoom={false}
        zoomControl={false}
        keyboard={rider == null}
        attributionControl={!simulated}
        maxZoom={simulated ? SIMULATED_MAX_ZOOM : undefined}
      >
        {/* At the foot: full screen, the ride's numbers stand along the top (#551). */}
        {!mini && <ZoomControl zoomInTitle={t("common.map.zoomIn")} zoomOutTitle={t("common.map.zoomOut")} position="bottomleft" />}
        {!simulated && <TileLayer url={`${protocolBase("tile")}osm/{z}/{x}/{y}.png`} attribution={OSM_CREDIT} />}
        <Polyline positions={all} color="#9ca3af" weight={3} />
        {ride.length > 1 && <Polyline positions={ride} color="#d8521d" weight={4} />}
        {rider && <CircleMarker center={[rider.lat, rider.lon]} radius={7} color="#ffffff" weight={2} fillColor="#d8521d" fillOpacity={1} />}
        {!mini && <FitTo positions={ride.length > 1 ? ride : all} fitted={fitted} />}
        {rider && (mini ? <AboutRider rider={rider} /> : <FollowRider rider={rider} positions={ride.length > 1 ? ride : all} fitted={fitted} />)}
        {simulated && <KeepCourseInView positions={all} />}
      </MapContainer>
      {simulated && (
        <div className="absolute bottom-2 left-14 z-[1000] pointer-events-none rounded bg-card px-1.5 py-0.5 text-xs text-muted">
          {t("activity.map.simulated")}
        </div>
      )}
    </div>
  );
}
