import { useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { formatDistance, formatGrade, formatSpeed } from "../../lib/format";
import { formatNumber, formatPercent, useT } from "../../lib/i18n";
import type { SimLive } from "../../lib/types";
import { useGearsStore } from "../../stores/gearsStore";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { useRideViewStore } from "../../stores/rideViewStore";
import { Toggle } from "../ui/Toggle";
import { isLetterKey, isRideKey, shiftForKey } from "./gearKeys";
import { RideMap } from "./RideMap";
import { simStateText } from "./rideText";
import { useSimTrack } from "./useSimTrack";
import { CourseProfile } from "./CourseProfile";
import { Hint } from "../ui/Hint";

/** The slider sends the difficulty this long after it stops, ms. */
const SEND_AFTER_MS = 300;

const VIEW_BUTTON = "px-2 py-1 rounded-field border border-border-2 text-xs hover:bg-card-2";

/** The course under way (#366): where the rider is on the map and the
 * profile, the grade, the speed and what is left, the trainer's
 * difficulty, and the virtual gears (#384). */
export function SimPanel({ sim, cadence, effort }: { sim: SimLive; /** The rider's cadence, rpm, and their power as a share of the FTP, for the map's rider. */ cadence?: number | null; effort?: number | null }) {
  const t = useT();
  const course = useSimCourseStore((s) => s.course);
  const view3d = useRideViewStore((s) => s.view3d);
  const world = useRideViewStore((s) => s.world);
  const nextView = useRideViewStore((s) => s.nextView);
  const { track, error: trackError } = useSimTrack(sim);
  const fullscreen = useRideViewStore((s) => s.fullscreen);
  const setFullscreen = useRideViewStore((s) => s.setFullscreen);
  // The slider is the rider's until the backend has the value it shows.
  const [difficulty, setDifficulty] = useState(sim.difficulty);
  const send = useMutation({ mutationFn: (pct: number) => api.trainingSetDifficulty(pct) });
  const { mutate } = send;
  useEffect(() => {
    if (difficulty === sim.difficulty) return;
    // A refusal puts the slider back on what the trainer is sent.
    const kept = sim.difficulty;
    const id = setTimeout(() => mutate(difficulty, { onError: () => setDifficulty(kept) }), SEND_AFTER_MS);
    return () => clearTimeout(id);
  }, [difficulty, sim.difficulty, mutate]);
  // Virtual gears: the rider's choice, kept across rides, is the ride's
  // once the backend shows it; each choice is asked once.
  const gearsWanted = useGearsStore((s) => s.on);
  const setGearsWanted = useGearsStore((s) => s.setOn);
  const gearsOn = sim.gears != null;
  const gears = useMutation({ mutationFn: (on: boolean) => api.trainingSetGears(on) });
  const { mutate: setGears } = gears;
  const asked = useRef<boolean | null>(null);
  useEffect(() => {
    if (gearsOn === gearsWanted) {
      asked.current = null;
      return;
    }
    if (asked.current === gearsWanted) return;
    asked.current = gearsWanted;
    setGears(gearsWanted);
  }, [gearsOn, gearsWanted, setGears]);
  const shift = useMutation({ mutationFn: (by: number) => api.trainingShift(by) });
  const { mutate: shiftBy } = shift;
  useEffect(() => {
    if (!gearsOn) return;
    const onKey = (e: KeyboardEvent) => {
      const by = shiftForKey(e);
      if (by === 0) return;
      // The arrows and Page Up / Down would scroll the page.
      e.preventDefault();
      shiftBy(by);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [gearsOn, shiftBy]);
  // A virtual world has no 3D view (#417).
  const simulated = course?.preview.simulated ?? false;
  // F: full screen; M: the next view (#408, #551). A held key switches once.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const full = isLetterKey(e, "f");
      if ((!full && (simulated || !isLetterKey(e, "m"))) || e.repeat || !isRideKey(e)) return;
      e.preventDefault();
      const view = useRideViewStore.getState();
      if (full) view.setFullscreen(!view.fullscreen);
      else view.nextView();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [simulated]);
  // The view's button is named by the view it goes to.
  const nextViewName = view3d ? (world ? "2D" : t("training.view.world")) : "3D";
  const setCourse = useSimCourseStore((s) => s.setCourse);
  const ended = useRef(false);
  const end = useMutation({
    mutationFn: () => api.trainingClearCourse(),
    onSuccess: () => {
      ended.current = true;
      setCourse(null);
    },
  });
  // The screen reloaded mid-ride lost its course (#408): the ride's own
  // course comes back from the backend, the ridden stretch from 0. Not one
  // the rider has just ended.
  const lostCourse = course == null;
  useEffect(() => {
    if (lostCourse && track && !ended.current) {
      setCourse({ preview: { name: null, total_m: track.total_m, has_elevation: track.has_elevation, simulated: track.simulated, points: track.points }, start: 0, finish: track.total_m });
    }
  }, [lostCourse, track, setCourse]);

  const at = course ? course.start + sim.distance_m : undefined;
  const state = simStateText(sim, t);
  // A track that did not come matters only when there is no other line to draw.
  const refused = send.error ?? end.error ?? gears.error ?? shift.error ?? (lostCourse && !end.isSuccess ? trackError : null);
  const refusal = refused == null ? null : errorText(refused);
  // Full screen covers this panel: it says the refusal too.
  const setRefusal = useRideViewStore((s) => s.setRefusal);
  useEffect(() => {
    setRefusal(refusal);
    return () => setRefusal(null);
  }, [refusal, setRefusal]);
  return (
    <section className="dash-card flex flex-col gap-3" aria-label={t("training.sim.title")}>
      <span className="text-xs text-faint">{t("training.sim.title")}</span>
      {state && (
        <p className={`text-sm ${sim.state === "finished" ? "font-medium" : "text-muted"}`} role="status">
          {state}
        </p>
      )}
      {course && (
        <>
          <div className="flex justify-end gap-2">
            <button type="button" className={VIEW_BUTTON} onClick={() => setFullscreen(true)}>
              {t("training.view.fullscreen")}
            </button>
            {!simulated && (
              <button type="button" className={VIEW_BUTTON} onClick={nextView}>
                {nextViewName}
              </button>
            )}
          </div>
          {/* One map at a time: full screen has its own. */}
          {!fullscreen && <RideMap sim={sim} course={course} cadence={cadence} effort={effort} />}
          <span className="text-xs text-muted">{t(simulated ? "training.view.keysFlat" : view3d && world ? "training.view.keysWorld" : "training.view.keys")}</span>
          <CourseProfile points={course.preview.points} window={course} at={at} label={t("training.course.profile")} />
        </>
      )}
      <dl className="grid grid-cols-3 gap-3">
        <div>
          <dt className="text-xs text-faint">{t("training.sim.grade")}</dt>
          <dd className="text-2xl font-bold tabular-nums">{formatGrade(sim.grade_pct)}</dd>
          {sim.trainer_grade_pct != null && (
            <dd className="text-xs text-muted">{t("training.sim.trainerGrade", { grade: formatGrade(sim.trainer_grade_pct) })}</dd>
          )}
        </div>
        <div>
          <dt className="text-xs text-faint">{t("training.sim.speed")}</dt>
          <dd className="text-2xl font-bold tabular-nums">{formatSpeed(sim.speed_kmh / 3.6)}</dd>
        </div>
        <div>
          <dt className="text-xs text-faint">{t("training.sim.left")}</dt>
          <dd className="text-2xl font-bold tabular-nums">{formatDistance(sim.distance_left_m)}</dd>
        </div>
      </dl>
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium">
            {t("training.sim.gears")}
            <Hint text={t("training.sim.gearsHint")} />
          </span>
          <Toggle on={gearsWanted} onToggle={() => setGearsWanted(!gearsWanted)} ariaLabel={t("training.sim.gears")} />
        </div>
        {sim.gears && (
          <div className="flex items-center gap-3">
            <button
              className="w-10 h-10 rounded-field border border-border-2 text-lg font-bold hover:bg-card-2 disabled:opacity-50"
              aria-label={t("training.sim.shiftDown")}
              disabled={sim.gears.gear === 1}
              onClick={() => shiftBy(-1)}
            >
              −
            </button>
            <div className="flex-1 text-center" aria-live="polite">
              {sim.gears.gear == null ? (
                <span className="text-sm text-muted">{t("training.sim.gearMeasuring")}</span>
              ) : (
                <>
                  <span className="block text-2xl font-bold tabular-nums">
                    {t("training.sim.gear", { gear: sim.gears.gear, count: sim.gears.count })}
                  </span>
                  {sim.gears.ratio != null && (
                    <span className="text-xs text-muted">{t("training.sim.gearRatio", { ratio: formatNumber(sim.gears.ratio, 2) })}</span>
                  )}
                </>
              )}
            </div>
            <button
              className="w-10 h-10 rounded-field border border-border-2 text-lg font-bold hover:bg-card-2 disabled:opacity-50"
              aria-label={t("training.sim.shiftUp")}
              disabled={sim.gears.gear === sim.gears.count}
              onClick={() => shiftBy(1)}
            >
              +
            </button>
          </div>
        )}
      </div>
      {/* The slider is named by its aria-label; a <label> here would only
          make a click on the hint focus the slider. */}
      <div className="flex flex-col gap-1 text-xs text-muted">
        <span>
          {t("training.sim.difficulty", { pct: formatPercent(difficulty, 0) })}
          <Hint text={t("training.sim.difficultyHint")} />
        </span>
        <input
          type="range"
          min={0}
          max={100}
          step={5}
          value={difficulty}
          onChange={(e) => setDifficulty(Number(e.target.value))}
          aria-label={t("training.sim.difficultyLabel")}
        />
      </div>
      <div className="flex justify-center">
        <button
          className="px-3 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50"
          disabled={end.isPending}
          onClick={() => end.mutate()}
        >
          {t("training.sim.end")}
        </button>
      </div>
      {refusal != null && (
        <p className="text-sm text-danger" role="alert">
          {refusal}
        </p>
      )}
    </section>
  );
}
