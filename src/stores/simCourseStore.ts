import { create } from "zustand";
import type { CoursePreview, CourseSource } from "../lib/types";

/** The course a SIM ride follows, as the picker drew it (#366): the live
 * view carries only where the rider is, and the screen may be left and
 * come back mid-ride. Distances are the course's own; the ride's are from
 * `start`. */
export interface RiddenCourse {
  preview: CoursePreview;
  start: number;
  finish: number;
}

/** A route picked before the ride, which Start applies (#381). */
export interface ChosenRoute extends RiddenCourse {
  source: CourseSource;
  /** Ridden from its end to its beginning (#491): the preview and the
   * start and finish are of the course so turned. */
  reversed: boolean;
  gearId: string | null;
}

interface SimCourseState {
  course: RiddenCourse | null;
  setCourse: (course: RiddenCourse | null) => void;
  chosen: ChosenRoute | null;
  setChosen: (chosen: ChosenRoute | null) => void;
  /** A route is picked but not ready (its course or the Garage loading, or
   * refused): Start waits rather than ride free. */
  choosing: boolean;
  setChoosing: (choosing: boolean) => void;
  /** A course asked for from elsewhere (an activity's page, #487): the
   * picker opens on it, and takes it once. */
  asked: CourseSource | null;
  ask: (asked: CourseSource | null) => void;
}

export const useSimCourseStore = create<SimCourseState>((set) => ({
  course: null,
  setCourse: (course) => set({ course }),
  chosen: null,
  setChosen: (chosen) => set({ chosen }),
  choosing: false,
  setChoosing: (choosing) => set({ choosing }),
  asked: null,
  ask: (asked) => set({ asked }),
}));
