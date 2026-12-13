import { Suspense, lazy, useEffect, useState, type ComponentType } from "react";
import { useT } from "../../lib/i18n";
import type { SimLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";
import type { RiddenCourse } from "../../stores/simCourseStore";
import { errorText } from "../../lib/errors";
import type { Course3DProps } from "./Course3D";
import { CourseMap } from "./CourseMap";
import { useSimTrack } from "./useSimTrack";

// MapLibre is big, and most rides never open it.
const Course3D = lazy((): Promise<{ default: ComponentType<Course3DProps> }> => import("./Course3D").catch(notLoaded));

/** In place of a 3D view that did not load: it fails as one that cannot draw
 * does. Thrown on, the error would take the whole app down mid-ride. */
function notLoaded(e: unknown) {
  return {
    default: function NotLoaded({ onFail }: Course3DProps) {
      useEffect(() => onFail(errorText(e)), [onFail]);
      return null;
    },
  };
}

/** The map of a SIM ride, flat or 3D as the rider chose (#408), in the route
 * panel and full screen alike. It draws the ride's own track once the backend
 * gave it (every bend, from 0 at the stretch's start), until then the
 * picker's sample of the whole route. Where 3D cannot be drawn, the flat map
 * stands in and says why. */
export function RideMap({ sim, course, fill = false }: { sim: SimLive; course: RiddenCourse; /** The whole screen, edge to edge. */ fill?: boolean }) {
  const t = useT();
  const view3d = useRideViewStore((s) => s.view3d);
  const { track } = useSimTrack(sim);
  const [failed, setFailed] = useState<string | null>(null);
  const points = track ? track.points : course.preview.points;
  const window = track ? { start: 0, finish: track.total_m } : course;
  const height = fill ? "100%" : undefined;
  if (view3d && failed === null) {
    return (
      <Suspense fallback={<div style={{ height: height ?? 360 }} />}>
        <Course3D
          points={points}
          window={window}
          rider={{ distance_m: window.start + sim.distance_m, speed_kmh: sim.speed_kmh }}
          fill={fill}
          onFail={setFailed}
        />
      </Suspense>
    );
  }
  return (
    <div className="relative" style={{ height }}>
      <CourseMap points={points} window={window} rider={{ lat: sim.lat, lon: sim.lon }} height={height} />
      {view3d && (
        <p className="absolute bottom-2 left-2 z-10 rounded bg-bg/80 px-2 py-1 text-xs" role="status">
          {t("training.view.failed", { why: failed ?? "" })}
        </p>
      )}
    </div>
  );
}
