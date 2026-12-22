import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { useNavigate } from "react-router";
import { hashKey, useMutation, useQuery } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { formatDate, formatDistance, formatElevation } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { settingsPath } from "../../lib/settingsTabs";
import type { CourseCandidate, CoursePreview, CourseSource, GearItem } from "../../lib/types";
import { useSimCourseStore } from "../../stores/simCourseStore";
import { Select } from "../ui/Select";
import { Toggle } from "../ui/Toggle";
import { CourseMap } from "./CourseMap";
import { CourseProfile } from "./CourseProfile";
import { Hint } from "../ui/Hint";

/** The shortest ride between start and finish, m (the backend's `MIN_COURSE_M`). */
export const MIN_RIDE_M = 100;
/** The search waits this long after the last key, ms. */
const SEARCH_AFTER_MS = 250;

const BUTTON = "px-3 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50";

/** The start and finish as the rider moves one of them: each keeps
 * `MIN_RIDE_M` from the other and stays on the course. */
export function moveEnds(which: "start" | "finish", value: number, ends: { start: number; finish: number }, total: number) {
  if (which === "start") return { ...ends, start: Math.max(0, Math.min(value, ends.finish - MIN_RIDE_M)) };
  return { ...ends, finish: Math.min(total, Math.max(value, ends.start + MIN_RIDE_M)) };
}

/** The start and finish of a course turned round (#491): the same places
 * on the ground, counted from what was its end. */
export function turnedEnds(ends: { start: number; finish: number }, total: number) {
  return { start: total - ends.finish, finish: total - ends.start };
}

/** A course's preview turned round, as the backend turns the course: its
 * points from the end, their grades the other way up. Drawn while the
 * backend's own is on its way, so that the stretch picked is not shown on
 * the wrong end of the course meanwhile. The same preview turns into the
 * same one, or the map would be drawn anew at every render. */
const turned = new WeakMap<CoursePreview, CoursePreview>();
export function turnedPreview(preview: CoursePreview): CoursePreview {
  let other = turned.get(preview);
  if (!other) {
    const points = [...preview.points].reverse().map((p) => ({ ...p, distance_m: preview.total_m - p.distance_m, grade_pct: 0 - p.grade_pct }));
    other = { ...preview, points };
    turned.set(preview, other);
  }
  return other;
}

/** The bike a ride starts on: the ride's default, else the first one. */
export function defaultBike(gear: GearItem[]): GearItem | null {
  const bikes = gear.filter((g) => g.kind === "bike" && !g.retired_at);
  return bikes.find((b) => b.default_for.includes("ride")) ?? bikes[0] ?? null;
}

function Candidate({ c, onPick }: { c: CourseCandidate; onPick: () => void }) {
  const facts = [formatDate(c.start_time), c.location_name, c.distance_m != null ? formatDistance(c.distance_m) : null, c.elev_gain_m != null ? `↑ ${formatElevation(c.elev_gain_m)}` : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <li>
      <button className="w-full text-left px-2 py-1.5 rounded-field hover:bg-card-2 flex flex-col" onClick={onPick}>
        <span className="text-sm font-medium truncate" translate="no">
          {c.title ?? formatDate(c.start_time)}
        </span>
        <span className="text-xs text-muted truncate">{facts}</span>
      </button>
    </li>
  );
}

/** Before a SIM ride (#366): a ride of the vault or a GPX route, its start
 * and finish, the bike; what is missing for a true weight is said. Before
 * the ride (`pairing`), devices connected or not, the route picked is the
 * one Start rides (#381); during a ride without one, its own button rides
 * it. */
export function CoursePicker({ pairing }: { pairing: boolean }) {
  const t = useT();
  const navigate = useNavigate();
  const setCourse = useSimCourseStore((s) => s.setCourse);
  const setChosen = useSimCourseStore((s) => s.setChosen);
  const setChoosing = useSimCourseStore((s) => s.setChoosing);

  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  useEffect(() => {
    const id = setTimeout(() => setSearch(query.trim()), SEARCH_AFTER_MS);
    return () => clearTimeout(id);
  }, [query]);
  // A course asked for from an activity's page (#487) is the one picked, once: read as the picker opens, and
  // dropped then, so that the picker opened again starts from the list. Before the ride only: the picker of a
  // ride under way does not take it (the page's button is not to be pressed then, but may not know it yet).
  const ask = useSimCourseStore((s) => s.ask);
  const [source, setSource] = useState<CourseSource | null>(() => (pairing ? useSimCourseStore.getState().asked : null));
  useEffect(() => ask(null), [ask]);
  // What the rider moved; until then the whole course (worked out as it
  // is drawn: an effect would leave the first click a zero-length ride).
  // With the course's length, the same either way: it is turned round with a course that is not drawn, too.
  const [moved, setMoved] = useState<{ start: number; finish: number; total: number } | null>(null);
  // Ridden from its end to its beginning (#491).
  const [reversed, setReversed] = useState(false);
  const pickSource = (next: CourseSource | null) => {
    setMoved(null);
    setReversed(false);
    setSource(next);
  };
  const [bikeId, setBikeId] = useState<string | null>(null);

  const candidates = useQuery({ queryKey: ["courseCandidates", search], queryFn: () => api.trainingCourseCandidates(search), enabled: source == null });
  const preview = useQuery({
    queryKey: ["course", source, reversed],
    queryFn: () => api.trainingCourse(source as CourseSource, reversed),
    enabled: source != null,
    // Turned round, the course stays drawn until the backend's turned one comes: the switch is not taken from
    // under the rider's hand. Another course's is not kept; the same course picked again is the same by what
    // it says, not by being the same object. What is kept is as a rule this course the other way, and is drawn
    // turned; it is this course the same way when the query's own was forgotten meanwhile, and is drawn as is.
    placeholderData: (kept, was) => {
      if (!kept || hashKey([was?.queryKey[1]]) !== hashKey([source])) return undefined;
      return was?.queryKey[2] === reversed ? kept : turnedPreview(kept);
    },
  });
  const gear = useQuery({ queryKey: ["gear"], queryFn: api.listGear });
  const rider = useQuery({ queryKey: ["riderProfile"], queryFn: api.getRiderProfile });

  const course = preview.data;
  // The course drawn is the one asked for, not the one it was before it was turned.
  const ready = course != null && !preview.isPlaceholderData;
  const ends = moved ?? { start: 0, finish: course?.total_m ?? 0 };
  const turn = () => {
    // What the rider moved stays where it is on the ground, whether the course is drawn or could not be.
    if (moved) setMoved({ ...turnedEnds(moved, moved.total), total: moved.total });
    setReversed(!reversed);
  };
  const bikes = (gear.data ?? []).filter((g) => g.kind === "bike" && !g.retired_at);
  const bike = bikes.find((b) => b.id === bikeId) ?? defaultBike(gear.data ?? []);

  const openGpx = useMutation({
    mutationFn: async () => {
      const path = await open({ multiple: false, directory: false, title: t("training.course.pickTitle"), filters: [{ name: "GPX", extensions: ["gpx"] }] });
      if (typeof path === "string") pickSource({ kind: "gpx", path });
    },
  });
  const start = useMutation({
    mutationFn: async ({ from, preview }: { from: CourseSource; preview: CoursePreview }) => {
      await api.trainingStartCourse(from, reversed, ends.start, ends.finish, bike?.id ?? null);
      setCourse({ preview, start: ends.start, finish: ends.finish });
    },
  });
  const error = (source == null ? candidates.error : null) ?? openGpx.error ?? preview.error ?? start.error ?? gear.error;
  // What Start rides: the route as it stands, none once it is dropped.
  const gearId = bike?.id ?? null;
  useEffect(() => {
    setChosen(course && ready && source ? { source, reversed, preview: course, start: ends.start, finish: ends.finish, gearId } : null);
  }, [setChosen, course, ready, source, reversed, ends.start, ends.finish, gearId]);
  // A Garage that could not be read says so, and rides on no bike.
  const choosing = source != null && (!ready || (!gear.data && !gear.error));
  useEffect(() => setChoosing(choosing), [setChoosing, choosing]);
  useEffect(
    () => () => {
      setChosen(null);
      setChoosing(false);
    },
    [setChosen, setChoosing],
  );
  const length = ends.finish - ends.start;

  return (
    <section className="dash-card flex flex-col gap-3" aria-label={t("training.course.title")}>
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-faint">
          {t("training.course.title")}
          {source == null && <Hint text={t("training.course.hint")} />}
        </span>
        {source && (
          <button className={BUTTON} onClick={() => pickSource(null)}>
            {t("training.course.another")}
          </button>
        )}
      </div>

      {source == null && (
        <>
          <div className="flex flex-wrap gap-2">
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("training.course.search")}
              aria-label={t("training.course.search")}
              className="flex-1 min-w-48 text-sm border border-border rounded px-3 py-1.5"
            />
            <button className={BUTTON} disabled={openGpx.isPending} onClick={() => openGpx.mutate()}>
              {t("training.course.openGpx")}
            </button>
          </div>
          {candidates.data && candidates.data.length === 0 && <p className="text-sm text-muted">{t("training.course.none")}</p>}
          {candidates.data && candidates.data.length > 0 && (
            <ul className="flex flex-col max-h-64 overflow-y-auto scroll-themed" aria-label={t("training.course.rides")}>
              {candidates.data.map((c) => (
                <Candidate key={c.id} c={c} onPick={() => pickSource({ kind: "activity", id: c.id })} />
              ))}
            </ul>
          )}
        </>
      )}

      {source != null && !course && !preview.error && <p className="text-sm text-muted">{t("training.course.loading")}</p>}

      {course && source && (
        <>
          {course.name && (
            <p className="text-sm font-medium" translate="no">
              {course.name}
            </p>
          )}
          <CourseMap points={course.points} window={ends} simulated={course.simulated} />
          <CourseProfile points={course.points} window={ends} label={t("training.course.profile")} />
          {!course.has_elevation && <p className="text-sm text-muted">{t("training.course.flat")}</p>}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {(["start", "finish"] as const).map((which) => (
              <label key={which} className="flex flex-col gap-1 text-xs text-muted">
                {t(which === "start" ? "training.course.start" : "training.course.finish", { at: formatDistance(ends[which]) })}
                <input
                  type="range"
                  min={0}
                  max={course.total_m}
                  step="any"
                  value={ends[which]}
                  onChange={(e) => setMoved({ ...moveEnds(which, Number(e.target.value), ends, course.total_m), total: course.total_m })}
                />
              </label>
            ))}
          </div>
        </>
      )}
      {/* The switch stands under the gap between the two sliders. A course that could not be turned round is not
          drawn, and the switch stays, to turn it back: the same switch, so a rider at the keyboard still has it. */}
      {(course != null || reversed) && (
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 text-sm">
          <p>{course && t("training.course.length", { length: formatDistance(length) })}</p>
          <label className="flex items-center gap-2">
            <Toggle on={reversed} onToggle={turn} ariaLabel={t("training.course.reversed")} />
            <span aria-hidden="true">{t("training.course.reversed")}</span>
          </label>
        </div>
      )}
      {course && source && (
        <>
          {bikes.length > 1 && bike && (
            <div className="flex items-center gap-2 text-sm">
              <span className="text-muted">{t("training.course.bike")}</span>
              <Select
                ariaLabel={t("training.course.bike")}
                value={bike.id}
                onChange={setBikeId}
                options={bikes.map((b) => ({ value: b.id, label: b.name }))}
              />
            </div>
          )}
          {gear.data && !bike && (
            <p className="text-sm">
              {t("training.course.noBike")}{" "}
              <button className="underline" onClick={() => navigate(settingsPath("garage"))}>
                {t("training.course.addBike")}
              </button>
            </p>
          )}
          {bike && bike.weight_kg == null && (
            <p className="text-sm">
              {t("training.course.bikeNoWeight", { bike: bike.name })}{" "}
              <button className="underline" onClick={() => navigate(settingsPath("garage"))}>
                {t("training.course.addBikeWeight")}
              </button>
            </p>
          )}
          {rider.data && rider.data.weight_kg == null && (
            <p className="text-sm">
              {t("training.course.noWeight")}{" "}
              <button className="underline" onClick={() => navigate(settingsPath("profile"))}>
                {t("training.course.setWeight")}
              </button>
            </p>
          )}
          <p className="text-xs text-muted">{t("training.course.bluetooth")}</p>

          {!pairing && (
            <div className="flex justify-center">
              <button
                className="px-4 py-1.5 rounded-field bg-accent text-accent-ink text-sm font-medium hover:bg-accent-2 disabled:opacity-50"
                disabled={start.isPending || !ready}
                onClick={() => start.mutate({ from: source, preview: course })}
              >
                {t("training.course.ride")}
              </button>
            </div>
          )}
        </>
      )}
      {error != null && (
        <p className="text-sm text-danger" role="alert">
          {errorText(error)}
        </p>
      )}
    </section>
  );
}
