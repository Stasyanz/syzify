import { useEffect, useMemo, useRef, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useToastStore } from "../../stores/toastStore";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { formatDistance, formatDuration, formatHR, formatPower, formatSpeed, formatWhole } from "../../lib/format";
import { formatPercent, useT } from "../../lib/i18n";
import { windowFullscreen } from "../../lib/windowFullscreen";
import { canBegin, powerZone, splitUnit } from "../../lib/training";
import { confirmDialog } from "../../stores/confirmStore";
import type { TrainingLive } from "../../lib/types";
import { useFinished } from "./useFinished";
import { usePauseKey } from "./usePauseKey";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { ErgPanel } from "./ErgPanel";
import { WorkoutPicker } from "./WorkoutPicker";
import { CoursePicker } from "./CoursePicker";
import { PluginDevices } from "./PluginDevices";
import { RideFullscreen } from "./RideFullscreen";
import { linkText, roleText } from "./rideText";
import { useRideViewStore } from "../../stores/rideViewStore";
import { SimPanel } from "./SimPanel";

/** One device's link: a quiet line, never an alarm (drops are routine for
 * some trainers and the ride keeps recording). */
function Links({ live }: { live: TrainingLive }) {
  const t = useT();
  return (
    <ul className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted" aria-label={t("training.links")}>
      {live.links.map((link) => (
        <li key={link.role} data-state={link.state}>
          <span className="text-faint">{roleText(link.role, t)}</span>{" "}
          {link.name && (
            <span translate="no" className="text-ink">
              {link.name}{" "}
            </span>
          )}
          <span className={link.state === "failed" ? "text-danger" : undefined}>{linkText(link, t)}</span>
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

/** The session under way: pairing (live values, Start), then the ride
 * (Lap, Pause/Resume, Finish, Discard). */
export function LiveRide({ live }: { live: TrainingLive }) {
  const t = useT();
  const finishedRide = useFinished();
  const fullscreen = useRideViewStore((s) => s.fullscreen);
  const setFullscreen = useRideViewStore((s) => s.setFullscreen);
  const { data: ftp } = useQuery({ queryKey: ["trainingFtp"], queryFn: api.trainingFtp });

  const qc = useQueryClient();
  const addToast = useToastStore((s) => s.addToast);
  // The session ends before these answer (the screen goes back to the
  // devices): an error is said in a toast, which outlives this component,
  // and the ride is offered again among the unfinished ones.
  const ended = (e: unknown) => {
    addToast("error", errorText(e));
    void qc.invalidateQueries({ queryKey: ["trainingPending"] });
  };
  // Start rides the route picked, if one is (#381): the route first, and no
  // ride if it is refused.
  const choosing = useSimCourseStore((s) => s.choosing);
  const begin = useMutation({
    mutationFn: async () => {
      const { chosen, setCourse } = useSimCourseStore.getState();
      if (chosen) {
        await api.trainingStartCourse(chosen.source, chosen.start, chosen.finish, chosen.gearId);
        setCourse({ preview: chosen.preview, start: chosen.start, finish: chosen.finish });
      }
      await api.trainingBegin();
    },
  });
  const leave = useMutation({ mutationFn: api.trainingLeave, onError: ended });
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

  return (
    <>
      {/* Covered by full screen: Tab must not reach what is not seen. */}
      <div className="flex flex-col gap-4" inert={showFullscreen}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Links live={live} />
          {live.profile && (
            <span className="text-xs text-faint">
              {t("training.profile")} <span translate="no">{live.profile}</span>
            </span>
          )}
        </div>

        {pairing && <p className="text-sm text-muted">{t("training.pairing.hint")}</p>}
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

        {/* A route (SIM) or ERG and its workouts: one drives the trainer at a time. */}
        {!ending && live.sim != null && <SimPanel sim={live.sim} />}
        {!ending && live.sim == null && <ErgPanel live={live} ftp={ftp ?? null} />}
        {!ending && live.sim == null && (live.workout == null || live.workout.done) && <WorkoutPicker ftp={ftp ?? null} />}
        {!ending && live.sim == null && live.erg == null && (live.workout == null || live.workout.done) && <CoursePicker pairing={pairing} />}
        {!ending && <PluginDevices devices={live.devices} />}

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

        {/* The ride's controls, centred under it (#325). */}
        <div className="flex flex-wrap justify-center gap-2">
          {pairing ? (
            <>
              <button
                className="px-4 py-1.5 rounded-field bg-accent text-accent-ink text-sm font-medium hover:bg-accent-2 disabled:opacity-50"
                disabled={!canBegin(live) || begin.isPending || choosing}
                onClick={() => begin.mutate()}
              >
                {t("training.start")}
              </button>
              <button
                className="px-4 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50"
                disabled={leave.isPending}
                onClick={() => leave.mutate()}
              >
                {t("training.disconnect")}
              </button>
            </>
          ) : (
            <>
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
            </>
          )}
        </div>
      </div>
      {showFullscreen && <RideFullscreen live={live} />}
    </>
  );
}
