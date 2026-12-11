import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { formatDistance, formatGrade, formatSpeed } from "../../lib/format";
import { formatPercent, useT } from "../../lib/i18n";
import type { SimLive } from "../../lib/types";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { CourseMap } from "./CourseMap";
import { CourseProfile } from "./CourseProfile";

/** The slider sends the difficulty this long after it stops, ms. */
const SEND_AFTER_MS = 300;

/** The course under way (#366): where the rider is on the map and the
 * profile, the grade, the speed and what is left, and the trainer's
 * difficulty. */
export function SimPanel({ sim }: { sim: SimLive }) {
  const t = useT();
  const course = useSimCourseStore((s) => s.course);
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
  const setCourse = useSimCourseStore((s) => s.setCourse);
  const end = useMutation({
    mutationFn: () => api.trainingClearCourse(),
    onSuccess: () => setCourse(null),
  });

  const at = course ? course.start + sim.distance_m : undefined;
  const state =
    sim.state === "waiting"
      ? t("training.sim.waiting")
      : sim.state === "finished"
        ? t("training.sim.finished")
        : sim.state === "unsupported"
          ? t("training.sim.unsupported")
          : null;
  return (
    <section className="dash-card flex flex-col gap-3" aria-label={t("training.sim.title")}>
      <span className="text-xs uppercase tracking-wide text-faint">{t("training.sim.title")}</span>
      {state && (
        <p className={`text-sm ${sim.state === "finished" ? "font-medium" : "text-muted"}`} role="status">
          {state}
        </p>
      )}
      {course && (
        <>
          <CourseMap points={course.preview.points} window={course} rider={{ lat: sim.lat, lon: sim.lon }} />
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
      <label className="flex flex-col gap-1 text-xs text-muted">
        {t("training.sim.difficulty", { pct: formatPercent(difficulty, 0) })}
        <input
          type="range"
          min={0}
          max={100}
          step={5}
          value={difficulty}
          onChange={(e) => setDifficulty(Number(e.target.value))}
          aria-label={t("training.sim.difficultyLabel")}
        />
        <span>{t("training.sim.difficultyHint")}</span>
      </label>
      <div className="flex justify-center">
        <button
          className="px-3 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50"
          disabled={end.isPending}
          onClick={() => end.mutate()}
        >
          {t("training.sim.end")}
        </button>
      </div>
      {(send.error ?? end.error) != null && (
        <p className="text-sm text-danger" role="alert">
          {errorText(send.error ?? end.error)}
        </p>
      )}
    </section>
  );
}
