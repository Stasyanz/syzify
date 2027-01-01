import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useT } from "../../lib/i18n";
import { api } from "../../lib/tauri";
import { effortOf } from "../../lib/training";
import type { PluginDeviceLive, SimLive, TimeInZone, TrainingLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";
import { useSimCourseStore, type RiddenCourse } from "../../stores/simCourseStore";
import { CourseMap } from "./CourseMap";
import { MainData } from "./MainData";
import { pluginDeviceTrouble } from "./PluginDevices";
import { PowerPeaks } from "./PowerPeaks";
import { RideMap } from "./RideMap";
import { linkText, roleText, satelliteRefusalText, simStateText } from "./rideText";
import { useSimTrack } from "./useSimTrack";

/** Where the rider is on a small flat map, the road about them, for a glance
 * from the 3D map and from the world (#551). */
function MiniMap({ sim, course }: { sim: SimLive; course: RiddenCourse }) {
  const { track } = useSimTrack(sim);
  return (
    // The line and the rider's mark take presses of their own right (Leaflet's style): not here.
    <div className="pointer-events-none h-56 w-56 overflow-hidden rounded-card border border-border-2 [&_.leaflet-interactive]:pointer-events-none!">
      <CourseMap
        points={track ? track.points : course.preview.points}
        window={track ? { start: 0, finish: track.total_m } : course}
        rider={{ lat: sim.lat, lon: sim.lon }}
        simulated={false}
        fill
        mini
      />
    </div>
  );
}

/** No zones known yet: one list, not a new one at every report of the ride. */
const NO_ZONES: TimeInZone[] = [];

/** How long a plugin's device that is looked for is said so, ms. */
const SOUGHT_SAID_MS = 30_000;

/** None looked for long: one list, not a new one at every report of the ride. */
const NONE_LONG: string[] = [];

/** The plugins whose device has been looked for longer than is worth saying:
 * one the rider took off or turned off is looked for to the ride's end, and
 * its card on the page says so; over the picture, the rider was told. Each
 * has its own half minute, from when it was lost: another device that drops
 * and comes back all the time does not begin it again. */
function useLongSought(devices: PluginDeviceLive[]): string[] {
  const sought = devices
    .filter((d) => d.status === "searching")
    .map((d) => d.plugin_id)
    .join("\n");
  // When each one began to be looked for.
  const since = useRef(new Map<string, number>());
  const [long, setLong] = useState(NONE_LONG);
  useEffect(() => {
    const ids = sought === "" ? [] : sought.split("\n");
    const begun = Date.now();
    // One found is said again when it is lost again.
    for (const id of [...since.current.keys()]) if (!ids.includes(id)) since.current.delete(id);
    for (const id of ids) if (!since.current.has(id)) since.current.set(id, begun);
    // Every one of them has its time: set just above.
    const due = (id: string) => since.current.get(id)! + SOUGHT_SAID_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Those whose time is up are said no more; the clock is set for the next one's.
    const settle = () => {
      const now = Date.now();
      const up = ids.filter((id) => due(id) <= now);
      setLong((was) => (was.join("\n") === up.join("\n") ? was : up));
      const next = Math.min(...ids.filter((id) => due(id) > now).map(due));
      if (Number.isFinite(next)) timer = setTimeout(settle, next - now);
    };
    settle();
    return () => clearTimeout(timer);
  }, [sought]);
  return long;
}

/** What the panel under the full screen says and the rider must not miss: a
 * pause, by a sign read from the bike, and in quiet lines, as in the panel
 * (some trainers drop and come back all the time), what the trainer does with
 * the route, a link that is down, a plugin's device in trouble (the remote
 * that shifts the gears; one that is looked for, only for a while), a journal
 * that is not written, a refused shift. */
function Notes({ live }: { live: TrainingLive }) {
  const t = useT();
  const refusal = useRideViewStore((s) => s.refusal);
  const satelliteRefusal = useRideViewStore((s) => s.satelliteRefusal);
  const { sim } = live;
  const longSought = useLongSought(live.devices);
  // The finish says itself that the ride is paused.
  const paused = live.phase === "paused" && sim?.state !== "finished";
  const notes = [
    sim && simStateText(sim, t),
    sim?.gears && sim.gears.gear == null ? t("training.sim.gearMeasuring") : null,
    ...live.links.filter((l) => l.state !== "connected").map((l) => `${roleText(l.role, t)}: ${linkText(l, t)}`),
    ...live.devices.map((d) => {
      const trouble = d.status === "searching" && longSought.includes(d.plugin_id) ? null : pluginDeviceTrouble(d, t);
      return trouble && `${d.plugin_name}: ${trouble.text}`;
    }),
    ...live.warnings.map((why) => t("training.journalWarning", { why })),
    refusal,
    satelliteRefusal && satelliteRefusalText(satelliteRefusal, t),
  ].filter((note) => note != null);
  if (!paused && notes.length === 0) return null;
  return (
    // The pause's sign in the middle, what is said under it.
    <div className="flex flex-col items-center gap-3" role="status">
      {paused && (
        <div className="shrink-0 rounded-card bg-bg/85 p-5">
          <svg viewBox="0 0 24 24" className="w-16 h-16 fill-ink" aria-hidden="true">
            <rect x="4" y="3" width="6" height="18" rx="1.5" />
            <rect x="14" y="3" width="6" height="18" rx="1.5" />
          </svg>
          <span className="sr-only">{t("training.paused")}</span>
        </div>
      )}
      {notes.length > 0 && (
        <div className="min-w-0 break-words rounded-card bg-bg/85 px-4 py-2 text-sm font-medium text-center">
          {/* Each once: two plugins of one name may say the same, and two
              lines of one key would stay after their trouble is over. */}
          {[...new Set(notes)].map((note) => (
            <p key={note}>{note}</p>
          ))}
        </div>
      )}
    </div>
  );
}

/** The ride full screen (#408): the route's map behind, and over it (#551)
 * the ride's best power at the left, the ride's numbers in the middle,
 * the whole route on a small map at the right where the picture itself is
 * not that map, and the view's settings at the foot, which are the map's
 * own. Esc leaves it, and F; the route panel stays mounted under it, so the
 * gear keys keep working. */
export function RideFullscreen({ live }: { live: TrainingLive }) {
  const t = useT();
  const course = useSimCourseStore((s) => s.course);
  const setFullscreen = useRideViewStore((s) => s.setFullscreen);
  const view3d = useRideViewStore((s) => s.view3d);
  const sim = live.sim;
  const { data: ftp = null } = useQuery({ queryKey: ["trainingFtp"], queryFn: api.trainingFtp });
  const { data: rider } = useQuery({ queryKey: ["riderProfile"], queryFn: () => api.getRiderProfile() });
  const { data: hrZones = NO_ZONES } = useQuery({ queryKey: ["trainingHrZones"], queryFn: api.trainingHrZones });

  // Only the key here: the window and the flag follow the flag itself (in
  // LiveRide), so a mount, an unmount or StrictMode's second mount changes
  // nothing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not an Esc that something took: the view's settings close what they have open by it.
      if (e.key === "Escape" && !e.defaultPrevented) setFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setFullscreen]);

  return (
    // A region, not a dialog: the gear keys skip keys inside a dialog.
    <div
      className="fixed inset-0 z-50 bg-bg isolate outline-none"
      role="region"
      aria-label={t("training.title")}
      // Focusable, so the keys come back to it after the full-screen animation.
      tabIndex={-1}
      data-ride-fullscreen=""
    >
      {course && sim && <RideMap sim={sim} course={course} fill cadence={live.cadence_rpm} effort={effortOf(live.watts, ftp)} />}
      <div className="absolute inset-x-4 top-4 grid grid-cols-[14rem_minmax(0,1fr)_14rem] items-start gap-4 pointer-events-none">
        <PowerPeaks peakW={live.peak_w} ftp={ftp} />
        <div className="flex min-w-0 flex-col items-center gap-3">
          {sim && (
            <div className="w-full max-w-[50rem]">
              <MainData live={live} sim={sim} ftp={ftp} weightKg={rider?.weight_kg ?? null} hrZones={hrZones} />
            </div>
          )}
          <Notes live={live} />
        </div>
        {/* A virtual world's course is the flat map itself, whatever the view. */}
        <div className="flex justify-end">{course && sim && view3d && !course.preview.simulated && <MiniMap sim={sim} course={course} />}</div>
      </div>
    </div>
  );
}
