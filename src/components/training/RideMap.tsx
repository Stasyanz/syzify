import { Suspense, lazy, useEffect, useState, type ComponentType } from "react";
import { useQuery } from "@tanstack/react-query";
import { useT } from "../../lib/i18n";
import { api } from "../../lib/tauri";
import type { SimLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";
import type { RiddenCourse } from "../../stores/simCourseStore";
import { errorText } from "../../lib/errors";
import type { Course3DProps } from "./Course3D";
import { CourseMap } from "./CourseMap";
import { isLetterKey, isRideKey } from "./gearKeys";
import { satelliteRefusalText } from "./rideText";
import { useSimTrack } from "./useSimTrack";
import type { World3DProps } from "./world/World3D";
import type { Daytime } from "./world/sun";

// MapLibre is big, and most rides never open it.
const Course3D = lazy((): Promise<{ default: ComponentType<Course3DProps> }> => import("./Course3D").catch(notLoaded));

// The generated world (#434, a spike): three.js, loaded only when asked for,
// and left out of a release build altogether: there the import is not
// reached, so its half a megabyte is not bundled.
const World3D = lazy((): Promise<{ default: ComponentType<World3DProps> }> =>
  (import.meta.env.DEV ? import("./world/World3D") : Promise.reject(new Error("a development build only"))).catch(notLoaded),
);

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

const WORLD_KEY = "syzify.spike.world";

/** The spike's generated world in place of the 3D map (#434): W switches it,
 * in a development build only, and the choice is kept across the panel's
 * view and full screen. */
function useWorldSpike(view3d: boolean): boolean {
  const [on, setOn] = useState(() => import.meta.env.DEV && localStorage.getItem(WORLD_KEY) === "1");
  useEffect(() => {
    if (!import.meta.env.DEV || !view3d) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isLetterKey(e, "w") || e.repeat || !isRideKey(e)) return;
      e.preventDefault();
      setOn((was) => {
        localStorage.setItem(WORLD_KEY, was ? "0" : "1");
        return !was;
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [view3d]);
  return on && view3d;
}

const DAYTIME_KEY = "syzify.world.daytime";
/** The times of day T goes through, in turn. Listed here and not with the
 * sun's own code: that is the world's, and a release build has none of it. */
const DAYTIMES: Daytime[] = ["now", "morning", "noon", "sunset", "night"];
/** How long a newly picked time of day is named, ms. */
const SAY_DAYTIME_MS = 3000;

/** The world's time of day (#438): the real one unless the rider picked
 * another with T, and the pick is kept. `said` is true for a moment after
 * a pick, to name it. */
function useDaytime(world: boolean): { daytime: Daytime; said: boolean } {
  const [daytime, setDaytime] = useState<Daytime>(() => {
    const kept = localStorage.getItem(DAYTIME_KEY) as Daytime | null;
    return kept && DAYTIMES.includes(kept) ? kept : "now";
  });
  const [said, setSaid] = useState(false);
  useEffect(() => {
    if (!world) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isLetterKey(e, "t") || e.repeat || !isRideKey(e)) return;
      e.preventDefault();
      setDaytime((was) => {
        const next = DAYTIMES[(DAYTIMES.indexOf(was) + 1) % DAYTIMES.length];
        localStorage.setItem(DAYTIME_KEY, next);
        return next;
      });
      setSaid(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [world]);
  useEffect(() => {
    if (!said) return;
    const id = setTimeout(() => setSaid(false), SAY_DAYTIME_MS);
    return () => clearTimeout(id);
  }, [said, daytime]);
  return { daytime, said: said && world };
}

/** How long a satellite key refused is said, ms: long enough to read between
 * two efforts. */
const SAY_REFUSAL_MS = 20_000;

/** The satellite's switch in 3D (#418), if the rider gave a key: the button
 * and S. And a key that stopped working, forgotten once it was said. */
function useSatellite(view3d: boolean): Course3DProps["satellite"] {
  const { data: known = false } = useQuery({ queryKey: ["satelliteKey"], queryFn: () => api.satelliteKeyKnown(), enabled: view3d });
  const on = useRideViewStore((s) => s.satellite);
  const setSatellite = useRideViewStore((s) => s.setSatellite);
  const refusal = useRideViewStore((s) => s.satelliteRefusal);
  const forget = useRideViewStore((s) => s.forgetSatelliteRefusal);
  useEffect(() => {
    if (!refusal) return;
    const id = setTimeout(forget, SAY_REFUSAL_MS);
    return () => clearTimeout(id);
  }, [refusal, forget]);
  const offered = known && view3d;
  useEffect(() => {
    if (!offered) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isLetterKey(e, "s") || e.repeat || !isRideKey(e)) return;
      e.preventDefault();
      setSatellite(!on);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [offered, on, setSatellite]);
  return offered ? { on, toggle: () => setSatellite(!on) } : undefined;
}

/** The map of a SIM ride, flat or 3D as the rider chose (#408), in the route
 * panel and full screen alike. It draws the ride's own track once the backend
 * gave it (every bend, from 0 at the stretch's start), until then the
 * picker's sample of the whole route. Where 3D cannot be drawn, the flat map
 * stands in and says why. A virtual world's course (#417) is flat always:
 * there is no terrain and no imagery of it. */
export function RideMap({ sim, course, fill = false, cadence }: { sim: SimLive; course: RiddenCourse; /** The whole screen, edge to edge. */ fill?: boolean; /** The rider's cadence, rpm, if a sensor tells it: the world's rider pedals at it. */ cadence?: number | null }) {
  const t = useT();
  const { track } = useSimTrack(sim);
  const simulated = (track ?? course.preview).simulated;
  const view3d = useRideViewStore((s) => s.view3d) && !simulated;
  const [failed, setFailed] = useState<string | null>(null);
  const world = useWorldSpike(view3d && failed === null);
  const { daytime, said } = useDaytime(world);
  const satellite = useSatellite(view3d && failed === null && !world);
  const refusal = useRideViewStore((s) => s.satelliteRefusal);
  const points = track ? track.points : course.preview.points;
  const window = track ? { start: 0, finish: track.total_m } : course;
  const height = fill ? "100%" : undefined;
  if (world) {
    return (
      <div className="relative" style={{ height }}>
        <Suspense fallback={<div style={{ height: height ?? 360 }} />}>
          <World3D points={points} window={window} rider={{ distance_m: window.start + sim.distance_m, speed_kmh: sim.speed_kmh, cadence_rpm: cadence }} fill={fill} onFail={setFailed} daytime={daytime} />
          {said && (
            <p className="pointer-events-none absolute left-1/2 top-3 z-10 m-0 -translate-x-1/2 rounded bg-black/55 px-3 py-1 text-sm text-white" role="status">
              {t("training.world.daytime", { which: t(`training.world.daytime.${daytime}`) })}
            </p>
          )}
        </Suspense>
      </div>
    );
  }
  if (view3d && failed === null) {
    return (
      <Suspense fallback={<div style={{ height: height ?? 360 }} />}>
        <Course3D
          points={points}
          window={window}
          rider={{ distance_m: window.start + sim.distance_m, speed_kmh: sim.speed_kmh }}
          fill={fill}
          satellite={satellite}
          onFail={setFailed}
        />
        {/* Full screen says it among its notes. */}
        {refusal && !fill && (
          <p className="text-sm text-muted" role="status">
            {satelliteRefusalText(refusal, t)}
          </p>
        )}
      </Suspense>
    );
  }
  return (
    <div className="relative isolate" style={{ height }}>
      <CourseMap points={points} window={window} rider={{ lat: sim.lat, lon: sim.lon }} simulated={simulated} fill={fill} />
      {view3d && (
        <p className="absolute bottom-2 left-2 z-10 rounded bg-bg/80 px-2 py-1 text-xs" role="status">
          {t("training.view.failed", { why: failed ?? "" })}
        </p>
      )}
    </div>
  );
}
