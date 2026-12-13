import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/tauri";
import type { SimLive, SimTrack } from "../../lib/types";

/** The SIM ride's course at full detail (#408): every bend, for a line on the
 * road and a camera that turns with it. Asked for once a course: a course has
 * a number of its own, and its line never changes. */
export function useSimTrack(sim: SimLive): { track: SimTrack | null; error: unknown } {
  const { data, error } = useQuery({
    queryKey: ["simTrack", sim.course_id],
    queryFn: () => api.trainingSimTrack(),
    staleTime: Infinity,
  });
  // Not another course's line, if the ride changed courses as it was asked.
  return { track: data?.course_id === sim.course_id ? data : null, error };
}
