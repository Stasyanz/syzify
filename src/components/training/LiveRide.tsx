import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useToastStore } from "../../stores/toastStore";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { formatDistance, formatDuration, formatHR, formatPower, formatSpeed, formatWhole } from "../../lib/format";
import { formatPercent, useT } from "../../lib/i18n";
import { windowFullscreen } from "../../lib/windowFullscreen";
import { canBegin, effortOf, offersRoute, powerZone, splitUnit } from "../../lib/training";
import { confirmDialog } from "../../stores/confirmStore";
import type { TrainingLive } from "../../lib/types";
import { useFinished } from "./useFinished";
import { usePauseKey } from "./usePauseKey";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { ErgPanel } from "./ErgPanel";
import { WorkoutPicker } from "./WorkoutPicker";
import { CoursePicker } from "./CoursePicker";
import { pluginDeviceOver, pluginDeviceTrouble } from "./PluginDevices";
import { RideFullscreen } from "./RideFullscreen";
import { linkText, roleText } from "./rideText";
import { useRideViewStore } from "../../stores/rideViewStore";
import { SimPanel } from "./SimPanel";

/** The devices not linked or not working, and why: a quiet line, never an
 * alarm (drops are routine for some trainers and the ride keeps recording).
 * The rest is in the page's corner. */
function Unlinked({ live }: { live: TrainingLive }) {
  const t = useT();
  const links = live.links.filter((l) => l.state !== "connected");
  // The ride being saved has done with the plugins' devices.
  const devices = live.phase === "finishing" ? [] : live.devices;
  const troubled = devices.flatMap((d) => {
    const trouble = pluginDeviceTrouble(d, t);
    return trouble ? [{ d, trouble }] : [];
  });
  if (links.length === 0 && troubled.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted" aria-label={t("training.links")}>
      {links.map((link) => (
        <li key={link.role} data-state={link.state}>
          <span className="text-faint">{roleText(link.role, t)}</span>{" "}
          <span className={link.state === "failed" ? "text-danger" : undefined}>{linkText(link, t)}</span>
        </li>
      ))}
      {troubled.map(({ d, trouble }) => (
        <li key={d.plugin_id} data-state={d.status}>
          <span className="text-faint" translate="no">
            {d.plugin_name}
          </span>{" "}
          <span className={pluginDeviceOver(d) || d.plugin_error ? "text-danger" : undefined} translate={trouble.own ? "no" : undefined}>
            {trouble.text}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Tile({ label, value, note }: { label: string; value: string; note?: ReactNode }) {
  const [number, unit] = splitUnit(value);
  return (
    <div className="dash-card flex flex-col gap-1" role="group" aria-label={label}>
      <span className="text-xs uppercase tracking-wide text-faint">{label}</span>
      {/* The number large and the unit small, on one line as a head unit
          has them: in a column as narrow as Settings' (#325), "182 bpm"
          or "42.3 km/h" at one size would break onto two lines and push
          the controls down mid-ride. */}
      <span className="text-3xl font-bold tabular-nums whitespace-nowrap">
        {number}
        {unit && (
          <>
            {" "}
            <span className="text-sm font-medium text-muted">{unit}</span>
          </>
        )}
      </span>
      {note && <span className="text-xs text-muted">{note}</span>}
    </div>
  );
}

/** The session under way: pairing (Start first, under the route's picker, and
 * the live values), then the ride (Lap, Pause/Resume, Finish, Discard). */
export function LiveRide({ live }: { live: TrainingLive }) {
  const t = useT();
  const finishedRide = useFinished(false);
  const fullscreen = useRideViewStore((s) => s.fullscreen);
  const setFullscreen = useRideViewStore((s) => s.setFullscreen);
  const { data: ftp } = useQuery({ queryKey: ["trainingFtp"], queryFn: api.trainingFtp });

  const qc = useQueryClient();
  const addToast = useToastStore((s) => s.addToast);
  // The ride ends before these answer (the screen goes back to the route,
  // the devices still connected, #429): an error is said in a toast, which
  // outlives what showed the ride, and the ride is offered again among the
  // unfinished ones.
  const ended = (e: unknown) => {
    addToast("error", errorText(e));
    void qc.invalidateQueries({ queryKey: ["trainingPending"] });
  };
  // Start rides the route picked, if one is (#381): the route first, and no
  // ride if it is refused.
  const choosing = useSimCourseStore((s) => s.choosing);
  const chosen = useSimCourseStore((s) => s.chosen);
  const begin = useMutation({
    mutationFn: async () => {
      const { chosen, setCourse } = useSimCourseStore.getState();
      if (chosen) {
        await api.trainingStartCourse(chosen.source, chosen.reversed, chosen.start, chosen.finish, chosen.gearId);
        setCourse({ preview: chosen.preview, start: chosen.start, finish: chosen.finish });
      }
      await api.trainingBegin();
    },
  });
  const finish = useMutation({ mutationFn: api.trainingFinish, onSuccess: finishedRide, onError: ended });
  const discard = useMutation({ mutationFn: api.trainingDiscard, onError: ended });
  const quick = useMutation({ mutationFn: (order: () => Promise<void>) => order() });
  const error = begin.error ?? quick.error;

  const askDiscard = async () => {
    const ok = await confirmDialog({
      title: t("training.discardTitle"),
      message: t("training.discardMessage"),
      confirmLabel: t("training.discard"),
      danger: true,
    });
    if (ok) discard.mutate();
  };

  const zone = powerZone(live.watts, ftp ?? null);
  const powerNote =
    zone != null && live.watts != null && ftp
      ? t("training.zone", { zone, share: formatPercent((live.watts / ftp) * 100, 0) })
      : ftp == null
        ? t("training.noFtp")
        : undefined;
  const trainerNote =
    live.power_from === "pedals" && live.trainer_watts != null
      ? t("training.trainerWatts", { watts: formatPower(live.trainer_watts) })
      : undefined;
  const speed = live.speed_kmh == null ? null : live.speed_kmh / 3.6;
  const pairing = live.phase === "pairing";
  // The screen stays between rides (#429): a refused order is forgotten as
  // a ride starts or ends, not the next one's. A refused start, said while
  // pairing, stays.
  const { reset: resetBegin } = begin;
  const { reset: resetQuick } = quick;
  useEffect(() => {
    resetBegin();
    resetQuick();
  }, [pairing, resetBegin, resetQuick]);
  const ending = live.phase === "finishing" || finish.isPending || discard.isPending;
  const { mutate: order } = quick;
  const paused = live.phase === "paused";
  const togglePause = useMemo(
    () => (pairing || ending ? null : () => order(paused ? api.trainingResume : api.trainingPause)),
    [pairing, ending, paused, order],
  );
  usePauseKey(togglePause);
  // Full screen (#408): only while a route is ridden. The window
  // follows changes of it, never a mount, so a window the rider made full
  // screen themselves is left alone, and StrictMode's double mount is a no-op.
  const showFullscreen = fullscreen && !ending && live.sim != null;
  const wasFullscreen = useRef(false);
  useEffect(() => {
    if (showFullscreen !== wasFullscreen.current) windowFullscreen(showFullscreen);
    wasFullscreen.current = showFullscreen;
  }, [showFullscreen]);
  // This screen left with the window still full (another page, the session
  // gone): the window goes back, and the next ride starts in the panel.
  useEffect(
    () => () => {
      if (!wasFullscreen.current) return;
      wasFullscreen.current = false;
      windowFullscreen(false);
      setFullscreen(false);
    },
    [setFullscreen],
  );
  // The ride ended under it: the next one starts in the panel.
  useEffect(() => {
    if (fullscreen && (ending || live.sim == null)) setFullscreen(false);
  }, [fullscreen, ending, live.sim, setFullscreen]);

  const tiles = (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
      <Tile label={t("training.metric.power")} value={formatPower(live.watts)} note={powerNote ?? trainerNote} />
      <Tile
        label={t("training.metric.cadence")}
        value={live.cadence_rpm == null ? "--" : formatWhole(live.cadence_rpm, "rpm")}
      />
      <Tile label={t("training.metric.heartRate")} value={formatHR(live.heart_rate)} />
      <Tile label={t("training.metric.speed")} value={formatSpeed(speed)} />
      <Tile label={t("training.metric.time")} value={formatDuration(live.ride_s)} />
      <Tile label={t("training.metric.distance")} value={formatDistance(live.distance_m)} />
      <Tile label={t("training.metric.lap", { lap: live.lap })} value={formatDuration(live.lap_s)} />
      <Tile label={t("training.metric.avgPower")} value={formatPower(live.avg_watts)} />
    </div>
  );
  // The ride's controls, centred under it (#325).
  const controls = pairing ? (
    <div className="flex flex-col items-center gap-2 text-center">
      <button
        className="px-4 py-1.5 rounded-field bg-accent text-accent-ink text-sm font-medium hover:bg-accent-2 disabled:opacity-50"
        disabled={!canBegin(live) || begin.isPending || choosing}
        onClick={() => begin.mutate()}
      >
        {t("training.start")}
      </button>
      {chosen && <p className="text-sm font-medium">{t("training.course.startRides")}</p>}
      <p className="text-sm text-muted">{t("training.pairing.hint")}</p>
    </div>
  ) : (
    <div className="flex flex-wrap justify-center gap-2">
        <button
          className="px-4 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50"
          disabled={ending || paused}
          onClick={() => quick.mutate(api.trainingLap)}
        >
          {t("training.lap")}
        </button>
        <button
          className="px-4 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50"
          disabled={togglePause == null}
          onClick={() => togglePause?.()}
          aria-keyshortcuts="Space"
          data-tip={t("training.pauseKey")}
        >
          {paused ? t("training.resume") : t("training.pause")}
        </button>
        <button
          className="px-4 py-1.5 rounded-field bg-accent text-accent-ink text-sm font-medium hover:bg-accent-2 disabled:opacity-50"
          disabled={ending}
          onClick={() => finish.mutate()}
        >
          {t("training.finish")}
        </button>
        <button
          className="px-4 py-1.5 rounded-field border border-border-2 text-muted text-sm font-medium hover:text-ink hover:bg-card-2 disabled:opacity-50"
          disabled={ending}
          onClick={() => void askDiscard()}
        >
          {t("training.discard")}
        </button>
    </div>
  );
  // A route (SIM) or ERG and its workouts: one drives the trainer at a time.
  // Before the ride the page has the route's picker, above all this.
  const panels = !ending && (
    <>
      {live.sim != null && <SimPanel sim={live.sim} cadence={live.cadence_rpm} effort={effortOf(live.watts, ftp ?? null)} />}
      {live.sim == null && <ErgPanel live={live} ftp={ftp ?? null} />}
      {live.sim == null && (live.workout == null || live.workout.done) && <WorkoutPicker ftp={ftp ?? null} />}
      {!pairing && offersRoute(live) && <CoursePicker pairing={false} />}
    </>
  );

  return (
    <>
      {/* Covered by full screen: Tab must not reach what is not seen. */}
      <div className="flex flex-col gap-4" inert={showFullscreen}>
        <Unlinked live={live} />

        {paused && <p className="text-sm font-medium">{t("training.paused")}</p>}
        {ending && <p className="text-sm text-muted">{t("training.finishing")}</p>}
        {live.phase === "finishing" && live.release_unconfirmed && (
          <p className="text-sm px-3 py-2 rounded-field bg-warn-soft">{t("training.releaseUnconfirmed")}</p>
        )}
        {live.slept_s > 0 && (
          <p className="text-sm px-3 py-2 rounded-field bg-warn-soft">{t("training.slept", { duration: formatDuration(live.slept_s) })}</p>
        )}
        {live.warnings.map((why) => (
          <p key={why} className="text-sm px-3 py-2 rounded-field bg-warn-soft">
            {t("training.journalWarning", { why })}
          </p>
        ))}
        {error != null && <p className="text-sm text-danger">{errorText(error)}</p>}

        {pairing ? (
          <>
            {controls}
            {tiles}
            {panels}
          </>
        ) : (
          <>
            {panels}
            {tiles}
            {controls}
          </>
        )}
      </div>
      {showFullscreen && <RideFullscreen live={live} />}
    </>
  );
}
