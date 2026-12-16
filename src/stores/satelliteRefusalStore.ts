import { create } from "zustand";

/** Whether Esri refused the key on a 2D map (#443), for every map until the
 * app closes or a key is saved (`forget`, from Settings): a dead key is not
 * asked about, nor said, on every page anew. `generation` counts the keys
 * saved: an answer about the key before is not taken for the new one's. */
interface SatelliteRefusalState {
  refused: boolean;
  generation: number;
  /** Refused, if no key was saved since `generation` was read. */
  refuse: (generation: number) => void;
  forget: () => void;
}

export const useSatelliteRefusal = create<SatelliteRefusalState>((set, get) => ({
  refused: false,
  generation: 0,
  refuse: (generation) => {
    if (generation === get().generation) set({ refused: true });
  },
  forget: () => set((s) => ({ refused: false, generation: s.generation + 1 })),
}));
