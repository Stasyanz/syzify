import { useEffect } from "react";
import { formatDistance, formatDuration, formatGrade, formatHR, formatPower, formatSpeed, formatWhole } from "../../lib/format";
import { useT } from "../../lib/i18n";
import type { TrainingLive } from "../../lib/types";
import { useRideViewStore } from "../../stores/rideViewStore";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { pluginDeviceTrouble } from "./PluginDevices";
import { RideMap } from "./RideMap";
import { RoadAhead } from "./RoadAhead";
import { linkText, roleText, satelliteRefusalText, simStateText } from "./rideText";

function Tile({ label, value, big = false }: { label: string; value: string; big?: boolean }) {
  return (
    <div className="rounded-card bg-bg/75 backdrop-blur px-4 py-2 min-w-32">
      <div className="text-xs uppercase tracking-wide text-muted truncate">{label}</div>
      <div className={`${big ? "text-4xl lg:text-5xl" : "text-3xl"} font-bold tabular-nums whitespace-nowrap`}>{value}</div>
    </div>
  );
}

/** What the panel under the full screen says and the rider must not miss: a
 * pause, by a sign read from the bike, and in quiet lines, as in the panel
 * (some trainers drop and come back all the time), what the trainer does with
 * the route, a link that is down, a plugin's device in trouble (the remote
 * that shifts the gears), a journal that is not written, a refused shift. */
function Notes({ live }: { live: TrainingLive }) {
  const t = useT();
  const refusal = useRideViewStore((s) => s.refusal);
  const satelliteRefusal = useRideViewStore((s) => s.satelliteRefusal);
  const { sim } = live;
  // The finish says itself that the ride is paused.
  const paused = live.phase === "paused" && sim?.state !== "finished";
  const notes = [
    sim && simStateText(sim, t),
    sim?.gears && sim.gears.gear == null ? t("training.sim.gearMeasuring") : null,
    ...live.links.filter((l) => l.state !== "connected").map((l) => `${roleText(l.role, t)}: ${linkText(l, t)}`),
    ...live.devices.map((d) => {
      const trouble = pluginDeviceTrouble(d, t);
      return trouble && `${d.plugin_name}: ${trouble.text}`;
    }),
    ...live.warnings.map((why) => t("training.journalWarning", { why })),
    refusal,
    satelliteRefusal && satelliteRefusalText(satelliteRefusal, t),
  ].filter((note) => note != null);
  if (!paused && notes.length === 0) return null;
  return (
    <div className="flex items-center justify-center gap-3" role="status">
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

const BUTTON = "px-3 py-1.5 rounded-field bg-bg/80 border border-border-2 text-sm font-medium hover:bg-card-2";

/** The ride full screen (#408): the route's map behind, the numbers on
 * top. Esc or the button leaves it; the route panel stays mounted under it,
 * so the gear keys keep working. */
export function RideFullscreen({ live }: { live: TrainingLive }) {
  const t = useT();
  const course = useSimCourseStore((s) => s.course);
  const setFullscreen = useRideViewStore((s) => s.setFullscreen);
  const sim = live.sim;

  // Only the key here: the window and the flag follow the flag itself (in
  // LiveRide), so a mount, an unmount or StrictMode's second mount changes
  // nothing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFullscreen(false);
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
      {course && sim && <RideMap sim={sim} course={course} fill cadence={live.cadence_rpm} />}
      {/* The road's numbers, top, the road ahead, and what the rider must know. */}
      <div className="absolute top-4 left-20 right-20 flex flex-col items-center gap-3 pointer-events-none">
        {/* Columns of one width, whatever the numbers say: the road ahead is
            as wide as the row, and a column more (the gears) widens both. They
            shrink together in a small window, clear of the corners' buttons. */}
        <div className="w-fit max-w-full flex flex-col gap-3">
          <div className="grid grid-flow-col auto-cols-[minmax(0,14rem)] gap-3">
            {sim && <Tile label={t("training.sim.grade")} value={formatGrade(sim.grade_pct)} big />}
            {sim && <Tile label={t("training.sim.speed")} value={formatSpeed(sim.speed_kmh / 3.6)} />}
            {sim && <Tile label={t("training.sim.left")} value={formatDistance(sim.distance_left_m)} />}
            {sim?.gears?.gear != null && <Tile label={t("training.sim.gears")} value={`${sim.gears.gear}/${sim.gears.count}`} />}
          </div>
          {sim && <RoadAhead sim={sim} />}
        </div>
        <Notes live={live} />
      </div>
      {/* The rider's numbers, bottom, clear of the map's credits. */}
      <div className="absolute bottom-10 left-4 right-4 flex flex-wrap gap-3 justify-center pointer-events-none">
        <Tile label={t("training.metric.power")} value={formatPower(live.watts)} big />
        <Tile label={t("training.metric.cadence")} value={live.cadence_rpm == null ? "--" : formatWhole(live.cadence_rpm, "rpm")} />
        <Tile label={t("training.metric.heartRate")} value={formatHR(live.heart_rate)} />
        <Tile label={t("training.metric.time")} value={formatDuration(live.ride_s)} />
        <Tile label={t("training.metric.distance")} value={formatDistance(live.distance_m)} />
      </div>
      <div className="absolute top-4 right-4 flex gap-2">
        <button type="button" className={BUTTON} aria-label={t("common.map.exitFullscreen")} onClick={() => setFullscreen(false)} translate="no">
          Esc
        </button>
      </div>
    </div>
  );
}
