import { create } from "zustand";

/** What Esri said when it stopped taking the satellite key (#418). */
export interface SatelliteRefusal {
  code: number;
  message: string;
}

const SATELLITE_KEY = "syzify-ride-satellite";

/** The persisted choice, the map by default. localStorage is absent in node
 * test environments — fall back quietly. */
export function readStoredSatellite(): boolean {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(SATELLITE_KEY) === "on";
}

function storeSatellite(on: boolean) {
  if (typeof localStorage !== "undefined") localStorage.setItem(SATELLITE_KEY, on ? "on" : "off");
}

/** How the ride is shown (#408).
 * `fullscreen`: the route panel hides its own map meanwhile, so one 3D map
 * runs at a time. */
interface RideViewState {
  fullscreen: boolean;
  setFullscreen: (on: boolean) => void;
  /** 3D or the flat map, in the panel and full screen alike (M). */
  view3d: boolean;
  /** In 3D, the generated world in place of the map (#551). */
  world: boolean;
  /** The next view (M, the button): the flat map, the 3D map, the world. */
  nextView: () => void;
  /** In 3D, Esri's satellite imagery in place of the map (#418, S): the
   * rider's choice, kept for the next rides. Means something only with a key. */
  satellite: boolean;
  setSatellite: (on: boolean) => void;
  /** The key stopped working: the view is back on the map and says so once. */
  satelliteRefusal: SatelliteRefusal | null;
  refuseSatellite: (why: SatelliteRefusal) => void;
  forgetSatelliteRefusal: () => void;
  /** What the route panel was refused (a shift, the difficulty), in words:
   * full screen covers the panel and says it too. */
  refusal: string | null;
  setRefusal: (why: string | null) => void;
}

export const useRideViewStore = create<RideViewState>((set, get) => ({
  fullscreen: false,
  setFullscreen: (fullscreen) => set({ fullscreen }),
  view3d: false,
  world: false,
  nextView: () => {
    const { view3d, world } = get();
    set(view3d ? { view3d: !world, world: !world } : { view3d: true, world: false });
  },
  satellite: readStoredSatellite(),
  setSatellite: (satellite) => {
    storeSatellite(satellite);
    set({ satellite, satelliteRefusal: null });
  },
  satelliteRefusal: null,
  refuseSatellite: (satelliteRefusal) => {
    // A dozen tiles are refused at once: the first one tells.
    if (!get().satellite) return;
    storeSatellite(false);
    set({ satellite: false, satelliteRefusal });
  },
  forgetSatelliteRefusal: () => set({ satelliteRefusal: null }),
  refusal: null,
  setRefusal: (refusal) => set({ refusal }),
}));
