import { create } from "zustand";

/** Virtual gears (#384): whether the rider wants them on a route. The
 * choice outlives the ride: a trainer with one cog wants them every time. */
const STORAGE_KEY = "syzify-virtual-gears";

/** The persisted choice, off by default. localStorage is absent in node
 * test environments — fall back quietly. */
export function readStoredGears(): boolean {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem(STORAGE_KEY) === "on";
}

interface GearsState {
  on: boolean;
  setOn: (on: boolean) => void;
}

export const useGearsStore = create<GearsState>((set) => ({
  on: readStoredGears(),
  setOn: (on) => {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
    set({ on });
  },
}));
