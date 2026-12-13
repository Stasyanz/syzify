import { create } from "zustand";

/** How the ride is shown (#408).
 * `fullscreen`: the route panel hides its own map meanwhile, so one 3D map
 * runs at a time. */
interface RideViewState {
  fullscreen: boolean;
  setFullscreen: (on: boolean) => void;
  /** 3D or the flat map, in the panel and full screen alike (M). */
  view3d: boolean;
  setView3d: (on: boolean) => void;
  /** What the route panel was refused (a shift, the difficulty), in words:
   * full screen covers the panel and says it too. */
  refusal: string | null;
  setRefusal: (why: string | null) => void;
}

export const useRideViewStore = create<RideViewState>((set) => ({
  fullscreen: false,
  setFullscreen: (fullscreen) => set({ fullscreen }),
  view3d: false,
  setView3d: (view3d) => set({ view3d }),
  refusal: null,
  setRefusal: (refusal) => set({ refusal }),
}));
