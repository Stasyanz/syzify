import { Suspense, lazy, useCallback, useEffect, useState, type ComponentType } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, CloudSun, Leaf, Palette, Video, type LucideIcon } from "lucide-react";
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
import { ViewBar, type ViewSetting } from "./ViewBar";
import { keptNear, placeCamera } from "./world/camera";
import { WORLD_PLACES_SETTING } from "../settings/WorldPlaces";
import type { World3DProps } from "./world/World3D";
import type { SeasonPick } from "./world/seasons";
import type { Daytime } from "./world/sun";
import type { Weather } from "./world/weather";

// MapLibre is big, and most rides never open it.
const Course3D = lazy((): Promise<{ default: ComponentType<Course3DProps> }> => import("./Course3D").catch(notLoaded));

// The generated world (#434, #551): three.js, loaded only when asked for.
const World3D = lazy((): Promise<{ default: ComponentType<World3DProps> }> => import("./world/World3D").catch(notLoaded));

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
const PICKS: Record<"daytime" | "season" | "weather" | "style", { letter: string; key: string; all: string[]; icon: LucideIcon }> = {
  daytime: { letter: "t", key: DAYTIME_KEY, all: DAYTIMES, icon: Clock },
  season: { letter: "y", key: SEASON_KEY, all: SEASONS, icon: Leaf },
  weather: { letter: "u", key: WEATHER_KEY, all: WEATHERS, icon: CloudSun },
  style: { letter: "i", key: STYLE_KEY, all: LOOKS, icon: Palette },
};
type Picked = keyof typeof PICKS;
const PICKED = Object.keys(PICKS) as Picked[];
/** As the view's settings list them (#551). */
const LISTED: Picked[] = ["season", "daytime", "weather", "style"];
/** The camera's places the settings offer, by how near the near end each is. */
const CAMERAS = { far: 0, middle: 0.5, near: 1 };
type CameraPlace = keyof typeof CAMERAS;
const CAMERA_PLACES = Object.keys(CAMERAS) as CameraPlace[];

/** The world's time of day and its season (#438): the real ones unless the
 * rider picked another, with T and with Y; and its weather (#439), clear
 * unless picked, with U; and its style (#440), the natural one unless
 * picked, with I. `pick` takes the next of one, as its key does; `set`
 * takes the one named, as the view's settings do (#551). The picks are
 * kept. `said` names the one a key picked last, for a moment after. */
function useWorldPicks(world: boolean): { daytime: Daytime; season: SeasonPick; weather: Weather; style: Look; said: Picked | null; set: (what: Picked, which: string) => void } {
  const [picks, setPicks] = useState(() => {
    const kept = (what: Picked) => {
      const was = localStorage.getItem(PICKS[what].key);
      return was && PICKS[what].all.includes(was) ? was : PICKS[what].all[0];
    };
    return { daytime: kept("daytime") as Daytime, season: kept("season") as SeasonPick, weather: kept("weather") as Weather, style: kept("style") as Look };
  });
  // A new object at every pick: the moment is counted from the last one.
  const [said, setSaid] = useState<{ what: Picked } | null>(null);
  const pick = useCallback((what: Picked) => {
    setPicks((was) => {
      const { all, key } = PICKS[what];
      const next = all[(all.indexOf(was[what]) + 1) % all.length];
      localStorage.setItem(key, next);
      return { ...was, [what]: next };
    });
    setSaid({ what });
  }, []);
  const set = useCallback((what: Picked, which: string) => {
    localStorage.setItem(PICKS[what].key, which);
    setPicks((was) => ({ ...was, [what]: which }));
  }, []);
  useEffect(() => {
    if (!world) return;
    const onKey = (e: KeyboardEvent) => {
      const what = PICKED.find((name) => isLetterKey(e, PICKS[name].letter));
      if (!what || e.repeat || !isRideKey(e)) return;
      e.preventDefault();
      pick(what);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [world, pick]);
  useEffect(() => {
    if (!said) return;
    const id = setTimeout(() => setSaid(null), SAY_PICK_MS);
    return () => clearTimeout(id);
  }, [said]);
  return { ...picks, said: world && said ? said.what : null, set };
}

/** Whether the world may ask OpenStreetMap what stands along the course
 * (#436), and the asking of it: the first time the world is opened it says
 * what would be sent where and takes a yes or a no, once (#551). `known`
 * once the setting was read: the world is built after that, and not twice. */
function useWorldPlaces(world: boolean): { known: boolean; allowed: boolean; unasked: boolean; answer: (yes: boolean) => void; failed: unknown } {
  const qc = useQueryClient();
  const { data, isError, error } = useQuery({ queryKey: ["setting", WORLD_PLACES_SETTING], queryFn: () => api.getSetting(WORLD_PLACES_SETTING), enabled: world });
  const set = useMutation({
    mutationFn: (yes: boolean) => api.setSetting(WORLD_PLACES_SETTING, yes ? "true" : "false"),
    // Waited for: the answer is being given until it has been read again, or the question would come back meanwhile.
    onSettled: () => qc.invalidateQueries({ queryKey: ["setting", WORLD_PLACES_SETTING] }),
  });
  // A setting that cannot be read is a no, and is not asked about.
  return { known: data !== undefined || isError, allowed: data === "true", unasked: data === null && !set.isPending, answer: set.mutate, failed: set.error ?? error };
}

const ASK_BUTTON = "rounded-field border border-white/40 px-3 py-1 text-sm text-white hover:bg-white/15";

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
export function RideMap({ sim, course, fill = false, cadence, effort }: { sim: SimLive; course: RiddenCourse; /** The whole screen, edge to edge. */ fill?: boolean; /** The rider's cadence, rpm, if a sensor tells it: the world's rider pedals at it. */ cadence?: number | null; /** Their power as a share of the FTP, if both are known: the world's rider sprints by it. */ effort?: number | null }) {
  const t = useT();
  const { track } = useSimTrack(sim);
  const simulated = (track ?? course.preview).simulated;
  const in3d = useRideViewStore((s) => s.view3d);
  const inWorld = useRideViewStore((s) => s.world);
  const nextView = useRideViewStore((s) => s.nextView);
  const view3d = in3d && !simulated;
  const [failed, setFailed] = useState<string | null>(null);
  const world = inWorld && view3d && failed === null;
  const picks = useWorldPicks(world);
  const { daytime, season, weather, style, said } = picks;
  const places = useWorldPlaces(world);
  const names = {
    daytime: (which: Daytime) => t(`training.world.daytime.${which}`),
    season: (which: SeasonPick) => t(`training.world.season.${which}`),
    weather: (which: Weather) => t(`training.world.weather.${which}`),
    style: (which: Look) => t(`training.world.style.${which}`),
  };
  const nameOf = (what: Picked, which: string) => (names[what] as (which: string) => string)(which);
  const pickText = (what: Picked) => t(`training.world.${what}`, { which: nameOf(what, picks[what]) });
  // The camera's keys keep its place as they are let go: read as the picture is drawn anew, each second.
  const near = world ? keptNear() : 0;
  const camera = CAMERA_PLACES.reduce((best, place) => (Math.abs(CAMERAS[place] - near) < Math.abs(CAMERAS[best] - near) ? place : best));
  const settings: ViewSetting[] = world
    ? [
        ...LISTED.map((what) => ({
          id: what,
          icon: PICKS[what].icon,
          label: pickText(what),
          options: PICKS[what].all.map((which) => ({ id: which, label: nameOf(what, which), on: picks[what] === which })),
          set: (which: string) => picks.set(what, which),
        })),
        {
          id: "camera",
          icon: Video,
          label: t("training.world.camera", { which: t(`training.world.camera.${camera}`) }),
          options: CAMERA_PLACES.map((place) => ({ id: place, label: t(`training.world.camera.${place}`), on: place === camera })),
          set: (place: string) => placeCamera(CAMERAS[place as CameraPlace]),
        },
      ]
    : [];
  // Full screen covers the route panel and its switch of the view: the bar has one, named by the view it goes to.
  const nextName = in3d ? (inWorld ? "2D" : t("training.view.world")) : "3D";
  const bar = <ViewBar settings={settings} next={fill && !simulated ? { label: nextName, go: nextView } : undefined} lifted={fill} />;
  const satellite = useSatellite(view3d && failed === null && !world);
  const refusal = useRideViewStore((s) => s.satelliteRefusal);
  const points = track ? track.points : course.preview.points;
  const window = track ? { start: 0, finish: track.total_m } : course;
  const height = fill ? "100%" : undefined;
  if (world) {
    return (
      // Its own layer: the bar over the picture must not come over what opens over the map (the devices).
      <div className="relative isolate" style={{ height }}>
        <Suspense fallback={<div style={{ height: height ?? 360 }} />}>
          {/* Built once the answer about the places is known, and again when it changes. */}
          {places.known && (
            <World3D
              key={String(places.allowed)}
              points={points}
              window={window}
              rider={{ distance_m: window.start + sim.distance_m, speed_kmh: sim.speed_kmh, cadence_rpm: cadence, effort }}
              fill={fill}
              onFail={setFailed}
              daytime={daytime}
              season={season}
              weather={weather}
              look={style}
            />
          )}
          {said && (
            <p className="pointer-events-none absolute left-1/2 top-3 z-10 m-0 -translate-x-1/2 rounded bg-black/55 px-3 py-1 text-sm text-white" role="status">
              {pickText(said)}
            </p>
          )}
        </Suspense>
        {bar}
        {places.unasked && (
          <div className="absolute left-1/2 top-1/2 z-10 flex w-[min(26rem,90%)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-lg bg-black/75 p-4 text-sm text-white" role="group" aria-label={t("settings.world.places")}>
            <p className="m-0">{t("training.world.placesAsk")}</p>
            <div className="flex justify-end gap-2">
              <button type="button" className={ASK_BUTTON} onClick={() => places.answer(false)}>
                {t("training.world.placesOff")}
              </button>
              <button type="button" className={ASK_BUTTON} onClick={() => places.answer(true)}>
                {t("training.world.placesOn")}
              </button>
            </div>
          </div>
        )}
        {places.failed != null && (
          <p className="absolute bottom-2 left-2 z-10 m-0 rounded bg-black/55 px-2 py-1 text-xs text-white" role="alert">
            {errorText(places.failed)}
          </p>
        )}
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
        {bar}
      </Suspense>
    );
  }
  return (
    <div className="relative isolate" style={{ height }}>
      <CourseMap points={points} window={window} rider={{ lat: sim.lat, lon: sim.lon }} simulated={simulated} fill={fill} />
      {bar}
      {view3d && (
        <p className="absolute bottom-2 left-2 z-10 rounded bg-bg/80 px-2 py-1 text-xs" role="status">
          {t("training.view.failed", { why: failed ?? "" })}
        </p>
      )}
    </div>
  );
}
