import { useEffect } from "react";
import L from "leaflet";
import { useMap } from "./leaflet";

/** A blank canvas has no streets to find the way back by: the view may not
 * leave the course's surroundings, so a pan or a zoom out cannot lose it.
 * At runtime, not at creation: the course is known by then anyway. */
export function KeepCourseInView({ positions }: { positions: L.LatLngExpression[] }) {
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
