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
import type { SeasonPick } from "./world/seasons";
import type { Daytime } from "./world/sun";
import type { Weather } from "./world/weather";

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
const SEASON_KEY = "syzify.world.season";
const WEATHER_KEY = "syzify.world.weather";
const STYLE_KEY = "syzify.world.style";
/** The times of day T goes through, in turn. Listed here and not with the
 * sun's own code: that is the world's, and a release build has none of it. */
const DAYTIMES: Daytime[] = ["now", "morning", "noon", "sunset", "night"];
/** The seasons Y goes through, in turn (#438). */
const SEASONS: SeasonPick[] = ["now", "spring", "summer", "autumn", "winter"];
/** The weathers U goes through, in turn (#439). */
const WEATHERS: Weather[] = ["clear", "cloudy", "fog", "rain", "snow"];
/** The styles I goes through, in turn (#440): by their names, for the styles themselves are the world's. */
type Look = "natural" | "cyberpunk" | "cartoon";
const LOOKS: Look[] = ["natural", "cyberpunk", "cartoon"];
/** How long a newly made pick is named, ms. */
const SAY_PICK_MS = 3000;

/** What a rider picks of the world (#438), and the key and the place it is kept under. */
const PICKS = {
  daytime: { letter: "t", key: DAYTIME_KEY, all: DAYTIMES as string[] },
  season: { letter: "y", key: SEASON_KEY, all: SEASONS as string[] },
  weather: { letter: "u", key: WEATHER_KEY, all: WEATHERS as string[] },
  style: { letter: "i", key: STYLE_KEY, all: LOOKS as string[] },
};
type Picked = keyof typeof PICKS;
const PICKED = Object.keys(PICKS) as Picked[];

/** The world's time of day and its season (#438): the real ones unless the
 * rider picked another, with T and with Y; and its weather (#439), clear
 * unless picked, with U; and its style (#440), the natural one unless
 * picked, with I. The picks are kept. `said` names the one picked last,
 * for a moment after the pick. */
function useWorldPicks(world: boolean): { daytime: Daytime; season: SeasonPick; weather: Weather; style: Look; said: Picked | null } {
  const [picks, setPicks] = useState(() => {
    const kept = (what: Picked) => {
      const was = localStorage.getItem(PICKS[what].key);
      return was && PICKS[what].all.includes(was) ? was : PICKS[what].all[0];
    };
    return { daytime: kept("daytime") as Daytime, season: kept("season") as SeasonPick, weather: kept("weather") as Weather, style: kept("style") as Look };
  });
  // A new object at every pick: the moment is counted from the last one.
  const [said, setSaid] = useState<{ what: Picked } | null>(null);
  useEffect(() => {
    if (!world) return;
    const onKey = (e: KeyboardEvent) => {
      const what = PICKED.find((name) => isLetterKey(e, PICKS[name].letter));
      if (!what || e.repeat || !isRideKey(e)) return;
      e.preventDefault();
      setPicks((was) => {
        const { all, key } = PICKS[what];
        const next = all[(all.indexOf(was[what]) + 1) % all.length];
        localStorage.setItem(key, next);
        return { ...was, [what]: next };
      });
      setSaid({ what });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [world]);
  useEffect(() => {
    if (!said) return;
    const id = setTimeout(() => setSaid(null), SAY_PICK_MS);
    return () => clearTimeout(id);
  }, [said]);
  return { ...picks, said: world && said ? said.what : null };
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
  const { daytime, season, weather, style, said } = useWorldPicks(world);
  const satellite = useSatellite(view3d && failed === null && !world);
  const refusal = useRideViewStore((s) => s.satelliteRefusal);
  const points = track ? track.points : course.preview.points;
  const window = track ? { start: 0, finish: track.total_m } : course;
  const height = fill ? "100%" : undefined;
  if (world) {
    return (
      <div className="relative" style={{ height }}>
        <Suspense fallback={<div style={{ height: height ?? 360 }} />}>
          <World3D points={points} window={window} rider={{ distance_m: window.start + sim.distance_m, speed_kmh: sim.speed_kmh, cadence_rpm: cadence }} fill={fill} onFail={setFailed} daytime={daytime} season={season} weather={weather} look={style} />
          {said && (
            <p className="pointer-events-none absolute left-1/2 top-3 z-10 m-0 -translate-x-1/2 rounded bg-black/55 px-3 py-1 text-sm text-white" role="status">
              {said === "season"
                ? t("training.world.season", { which: t(`training.world.season.${season}`) })
                : said === "weather"
                  ? t("training.world.weather", { which: t(`training.world.weather.${weather}`) })
                  : said === "style"
                    ? t("training.world.style", { which: t(`training.world.style.${style}`) })
                    : t("training.world.daytime", { which: t(`training.world.daytime.${daytime}`) })}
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
