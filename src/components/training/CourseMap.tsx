import { useEffect, useMemo } from "react";
import L from "leaflet";
import { CircleMarker, MapContainer, Polyline, TileLayer, ZoomControl, useMap } from "../map/leaflet";
import { protocolBase } from "../../lib/protocolUrl";
import { useT } from "../../lib/i18n";
import type { CourseSample } from "../../lib/types";

/** The ride's part of the course on the map (two points at least), once
 * and when it changes. */
function FitTo({ positions }: { positions: [number, number][] }) {
  const map = useMap();
  const key = `${positions[0]}|${positions[positions.length - 1]}|${positions.length}`;
  useEffect(() => {
    map.fitBounds(L.latLngBounds(positions), { padding: [20, 20] });
    // The key stands for the positions: a new array of the same line refits nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, key]);
  return null;
}

/** A course on the map: all of it faint, the ride's part between `window`'s
 * start and finish in the app's color, and the rider. */
export function CourseMap({
  points,
  window,
  rider,
  height = 260,
}: {
  points: CourseSample[];
  window: { start: number; finish: number };
  rider?: { lat: number; lon: number };
  height?: number;
}) {
  const t = useT();
  const all = useMemo(() => points.map((p): [number, number] => [p.lat, p.lon]), [points]);
  const ride = useMemo(
    () => points.filter((p) => p.distance_m >= window.start && p.distance_m <= window.finish).map((p): [number, number] => [p.lat, p.lon]),
    [points, window.start, window.finish],
  );
  if (all.length < 2) return null;
  return (
    <div className="rounded-lg overflow-hidden border border-border" style={{ height }} data-testid="course-map">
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
        <TileLayer url={`${protocolBase("tile")}osm/{z}/{x}/{y}.png`} attribution="© OpenStreetMap" />
        <Polyline positions={all} color="#9ca3af" weight={3} />
        {ride.length > 1 && <Polyline positions={ride} color="#d8521d" weight={4} />}
        {rider && <CircleMarker center={[rider.lat, rider.lon]} radius={7} color="#ffffff" weight={2} fillColor="#d8521d" fillOpacity={1} />}
        <FitTo positions={ride.length > 1 ? ride : all} />
      </MapContainer>
    </div>
  );
}
