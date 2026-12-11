import { create } from "zustand";
import type { CoursePreview } from "../lib/types";

/** The course a SIM ride follows, as the picker drew it (#366): the live
 * view carries only where the rider is, and the screen may be left and
 * come back mid-ride. Distances are the course's own; the ride's are from
 * `start`. */
export interface RiddenCourse {
  preview: CoursePreview;
  start: number;
  finish: number;
}

interface SimCourseState {
  course: RiddenCourse | null;
  setCourse: (course: RiddenCourse | null) => void;
}

export const useSimCourseStore = create<SimCourseState>((set) => ({
  course: null,
  setCourse: (course) => set({ course }),
}));
