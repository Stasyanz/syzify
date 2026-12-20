import { isLetterKey, isRideKey } from "../gearKeys";

/** Where the chase camera is and what it looks at, metres: `back` behind
 * the rider and `above` the road under them, looking at the road `ahead`
 * of the rider, `LOOK_OVER` it; never nearer the ground under itself than
 * `clear`. `fov` is how wide it sees, degrees top to bottom. */
export interface CameraPlace {
  back: number;
  above: number;
  ahead: number;
  clear: number;
  fov: number;
}

/** The camera looks this high over the road, metres: at the rider's back. */
export const LOOK_OVER = 1.1;
/** Nothing nearer the camera than this is drawn, metres. The nearer this
 * plane, the worse depths are told apart far away: at 0.5 m sheets 12 m
 * apart flicker 10 km off, at 1 m ones 6 m apart. So the near end may come
 * no nearer the rider than leaves what is seen of them and of the bike
 * beyond this plane: cut by it, a wheel or a back would be sliced in mid air. */
export const NEAR_PLANE = 1;

/** The camera's two ends (#482). Far: the rider small on a wide country.
 * Near: right behind the rider and low, the back wheel cut by the picture's
 * edge, and seen wide: what is near, the road and its verge, goes by fast
 * at the picture's sides, which is what speed looks like. A long lens
 * would do the opposite, and bring the rider near on a land that stands
 * still. */
export const FAR: CameraPlace = { back: 10, above: 3.6, ahead: 16, clear: 1.6, fov: 58 };
export const NEAR: CameraPlace = { back: 1.6, above: 1.9, ahead: 10, clear: 1.6, fov: 80 };

/** The camera sees no wider than this from side to side, degrees. A lens is
 * told top to bottom, and the wider the window, the wider it sees across:
 * 80° on a window of 21 to 9 is 126°, and on a strip three times as wide as
 * it is high 137°, where what is at the picture's sides is pulled out of
 * shape. A window of 16 to 9 sees 112° at the near end, and is left alone. */
export const MAX_ACROSS = 120;
/** Nor is a lens made narrower than this for that, degrees top to bottom:
 * through a narrower one the near end loses the rider's saddle under the
 * picture's foot (on the flat its end lies 32° under where the camera
 * looks). Up a climb the bike's tail drops: from some 6 % on the saddle's
 * end goes under the foot of such a window, and the rider's seat stays in
 * it up to 20 %. So a
 * window more than two and a half times as wide as it is high sees wider
 * than `MAX_ACROSS` from the near end after all: the rider whole comes
 * before the picture's sides. The far end's lens is narrower than this as
 * it is, and is never touched. */
export const LEAST_LENS = 68;

/** The lens a window as wide for its height as `aspect` draws through, for
 * one of `fov` degrees top to bottom: that, or less where that would see
 * too wide across, down to `LEAST_LENS`. */
export function lensFor(fov: number, aspect: number): number {
  const most = (Math.atan(Math.tan((MAX_ACROSS * Math.PI) / 360) / aspect) * 360) / Math.PI;
  return Math.min(fov, Math.max(most, LEAST_LENS));
}

/** The camera's place `near` of the way from the far end to the near one, 0…1. */
export function cameraAt(near: number): CameraPlace {
  const t = Math.min(1, Math.max(0, near));
  // Weighed, not stepped from the far end: each end is its numbers to the last digit.
  const mix = (key: keyof CameraPlace) => FAR[key] * (1 - t) + NEAR[key] * t;
  return { back: mix("back"), above: mix("above"), ahead: mix("ahead"), clear: mix("clear"), fov: mix("fov") };
}

/** Where the rider's pick of the camera is kept. */
export const CAMERA_KEY = "syzify.world.camera";
/** A held key takes the camera from one end to the other in this long, seconds. */
const END_TO_END = 1.6;
/** How fast the camera goes to where it is wanted, a second. */
const EASE = 8;

/** The pick kept: 0 (the far end) if none, or if what is kept is no number. */
export function keptNear(): number {
  const kept = Number.parseFloat(localStorage.getItem(CAMERA_KEY) ?? "");
  return Number.isFinite(kept) ? Math.min(1, Math.max(0, kept)) : 0;
}

/** The camera's keys, as the satellite view has them (↑ / ↓ there zoom):
 * ↑ held brings the camera nearer and ↓ takes it away, smoothly, until let
 * go; Z goes to the near end or the far one, whichever is farther off. The
 * pick is kept when the key is let go. `move` is asked every frame, with
 * the frame's seconds, for how near the camera is now; `off` stops
 * listening, and keeps the place of a camera stopped on its way. */
export function cameraKeys(): { move(dt: number): number; off(): void } {
  let wanted = keptNear();
  let shown = wanted;
  /** ↑ held: +1, ↓ held: −1, none: 0. */
  let hold = 0;
  const keep = () => localStorage.setItem(CAMERA_KEY, wanted.toFixed(3));
  const onDown = (e: KeyboardEvent) => {
    const way = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
    const toggle = isLetterKey(e, "z") && !e.repeat;
    if ((way === 0 && !toggle) || !isRideKey(e)) return;
    e.preventDefault();
    // The frames move the camera while the key is held: its repeats add nothing.
    if (way !== 0) hold = way;
    else {
      wanted = wanted >= 0.5 ? 0 : 1;
      keep();
    }
  };
  /** The held key is held no more: the camera stops where it is wanted, and
   * that is kept. Nothing is written with no key held: an arrow let go in a
   * field, or on a slider, was never the camera's. */
  const stop = () => {
    if (hold === 0) return;
    hold = 0;
    keep();
  };
  // Not asked whether the key is the ride's: one pressed as the ride's and let go in a field must stop the camera.
  const onUp = (e: KeyboardEvent) => {
    if ((e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0) === hold) stop();
  };
  // A key let go while the window had no focus never comes up: stop.
  const onBlur = stop;
  globalThis.addEventListener("keydown", onDown);
  globalThis.addEventListener("keyup", onUp);
  globalThis.addEventListener("blur", onBlur);
  return {
    move(dt) {
      wanted = Math.min(1, Math.max(0, wanted + (hold * dt) / END_TO_END));
      shown += (wanted - shown) * Math.min(1, dt * EASE);
      return shown;
    },
    off() {
      // Closed with the key held (F, Escape, M take the view away): the next view finds the camera here.
      stop();
      globalThis.removeEventListener("keydown", onDown);
      globalThis.removeEventListener("keyup", onUp);
      globalThis.removeEventListener("blur", onBlur);
    },
  };
}
