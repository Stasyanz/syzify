// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from "vitest";
import { CAMERA_KEY, FAR, LEAST_LENS, LOOK_OVER, MAX_ACROSS, NEAR, NEAR_PLANE, cameraAt, cameraKeys, keptNear, lensFor } from "./camera";

let keys: ReturnType<typeof cameraKeys> | null = null;
beforeEach(() => localStorage.removeItem(CAMERA_KEY));
afterEach(() => {
  keys?.off();
  keys = null;
  document.body.innerHTML = "";
});

const press = (type: "keydown" | "keyup", key: string, more: KeyboardEventInit = {}, target: EventTarget = globalThis) => {
  const event = new KeyboardEvent(type, { key, code: key.length === 1 ? `Key${key.toUpperCase()}` : key, cancelable: true, bubbles: true, ...more });
  target.dispatchEvent(event);
  return event;
};
/** The camera after `seconds`, a frame of 50 ms at a time. */
const after = (seconds: number) => {
  let near = 0;
  for (let i = 0; i < Math.round(seconds / 0.05); i++) near = keys!.move(0.05);
  return near;
};

it("places the camera between its two ends: far and high, or close behind the rider and low (#482)", () => {
  expect(cameraAt(0)).toEqual(FAR);
  expect(cameraAt(1)).toEqual(NEAR);
  // The far end is the camera the world had; the near one is as the rider saw it and said yes.
  expect(FAR).toEqual({ back: 10, above: 3.6, ahead: 16, clear: 1.6, fov: 58 });
  expect(NEAR).toEqual({ back: 1.6, above: 1.9, ahead: 10, clear: 1.6, fov: 80 });
  expect(LOOK_OVER).toBe(1.1);
  // Nearer is nearer and lower, and looks at the road nearer the rider.
  expect(NEAR.back).toBeLessThan(FAR.back / 2);
  expect(NEAR.above).toBeLessThan(FAR.above);
  // Over the rider's head, the road ahead seen over it; and no nearer the ground than it is let come.
  expect(NEAR.above).toBeGreaterThanOrEqual(NEAR.clear);
  expect(NEAR.clear).toBeGreaterThanOrEqual(NEAR_PLANE);
  // Nearer it sees wider, not through a longer lens: that is what gives the speed.
  expect(NEAR.fov).toBeGreaterThan(FAR.fov);
  expect(NEAR.fov).toBeLessThanOrEqual(80);
  expect(NEAR.ahead).toBeLessThan(FAR.ahead);
  const half = cameraAt(0.5);
  for (const key of ["back", "above", "ahead", "clear", "fov"] as const) expect(half[key]).toBeCloseTo((FAR[key] + NEAR[key]) / 2, 9);
  // No farther than the far end, no nearer than the near one.
  expect(cameraAt(-3)).toEqual(FAR);
  expect(cameraAt(7)).toEqual(NEAR);
});

it("cuts the rider and the bike by the picture's edge at the near end, not by the camera's near plane (#494)", () => {
  // The bike and the rider from their side, as rider.ts and the model have them: metres forward of the bike's
  // middle, and up. The back wheel's rim, the saddle's back end, the rider's seat and the small of their back.
  const seat = [-0.23, 1.1];
  const behind = [[-0.4, 1.03], [-0.36, 1.1], seat, [-0.1, 1.3]];
  for (let k = 0; k < 720; k++) behind.push([-0.5 + 0.34 * Math.cos((k * Math.PI) / 360), 0.34 + 0.34 * Math.sin((k * Math.PI) / 360)]);
  /** How far along the camera's look each of these is that is in the picture, metres. */
  const seen = (place: { back: number; above: number; ahead: number; fov: number }, lag: number, grade: number, of = behind) => {
    // The camera stands over the road under the rider, and looks over it: on a climb it is the bike that tips,
    // about the place it stands on.
    const eye = [-place.back, place.above + lag];
    const look = Math.atan2(LOOK_OVER - eye[1], place.ahead + place.back);
    const tip = Math.atan(grade);
    const depths: number[] = [];
    for (const [x, y] of of) {
      const dx = x * Math.cos(tip) - y * Math.sin(tip) - eye[0];
      const dy = x * Math.sin(tip) + y * Math.cos(tip) - eye[1];
      const depth = dx * Math.cos(look) + dy * Math.sin(look);
      const off = dy * Math.cos(look) - dx * Math.sin(look);
      if (depth > 0 && Math.abs(Math.atan2(off, depth)) <= (place.fov * Math.PI) / 360) depths.push(depth);
    }
    return depths;
  };
  // The camera's height comes after the road's by up to 0.2 m; a road of 20 % up and down.
  for (const lag of [-0.2, 0, 0.2]) {
    for (const grade of [-0.2, 0, 0.2]) expect(Math.min(...seen(NEAR, lag, grade)), `${lag} ${grade}`).toBeGreaterThan(NEAR_PLANE);
  }
  // The rule bites: nearer and lower, the plane would cut what is seen of the wheel; nearer yet, of the rider.
  expect(Math.min(...seen({ back: 1.5, above: 1.6, ahead: 10, fov: 72 }, -0.2, 0))).toBeLessThan(NEAR_PLANE);
  expect(Math.min(...seen({ back: 1, above: 1.9, ahead: 10, fov: 80 }, -0.2, 0, [seat]))).toBeLessThan(NEAR_PLANE);
  // And the rider is in the picture, on a level road: a camera over their head would pass the rule with nothing
  // to cut. The back wheel may be under the picture's edge: the rider said so.
  expect(seen(NEAR, 0, 0, [seat])).toHaveLength(1);
});

it("keeps the rider beyond the near plane out of a hairpin on a climb: leant yet, the camera looking straight already (#494)", () => {
  // The saddle's back end and the rider's seat as the model has them, rings round a line: where a ring's middle
  // is (metres forward of the bike's middle, and up), how far it reaches to either side and in the bike's plane,
  // and which way in that plane (the saddle's up, the seat's back and up, square to the spine).
  const rings = [
    [-0.385, 1.031, 0.03, 0.01, 0, 1],
    [-0.34, 1.029, 0.072, 0.014, 0, 1],
    [-0.262, 1.065, 0.118, 0.085, -0.804, 0.595],
    [-0.225, 1.115, 0.158, 0.118, -0.767, 0.642],
    [-0.17, 1.175, 0.156, 0.118, -0.72, 0.69],
  ];
  const wide: [number, number, number][] = [];
  for (const [x, y, out, reach, ux, uy] of rings) {
    for (let k = 0; k < 24; k++) {
      const a = (k * Math.PI) / 12;
      wide.push([x + reach * Math.cos(a) * ux, y + reach * Math.cos(a) * uy, out * Math.sin(a)]);
    }
  }
  /** The nearest the camera of these that is in a picture of 16 to 9, metres along the camera's look. */
  const nearest = (place: { back: number; above: number; ahead: number; fov: number }, grade: number, bank: number, turned: number) => {
    const eye = [-place.back, place.above - 0.2];
    const look = Math.atan2(LOOK_OVER - eye[1], place.ahead + place.back);
    const tip = Math.atan(grade);
    const half = Math.tan((place.fov * Math.PI) / 360);
    let least = Infinity;
    for (const [x, y, z] of wide) {
      // The bike leans about the line it stands on, tips with the road, and is turned from the camera's way.
      const leant = [x, y * Math.cos(bank) - z * Math.sin(bank), y * Math.sin(bank) + z * Math.cos(bank)];
      const tipped = [leant[0] * Math.cos(tip) - leant[1] * Math.sin(tip), leant[0] * Math.sin(tip) + leant[1] * Math.cos(tip), leant[2]];
      const dx = tipped[0] * Math.cos(turned) - tipped[2] * Math.sin(turned) - eye[0];
      const dy = tipped[1] - eye[1];
      const dz = tipped[0] * Math.sin(turned) + tipped[2] * Math.cos(turned);
      const depth = dx * Math.cos(look) + dy * Math.sin(look);
      const off = dy * Math.cos(look) - dx * Math.sin(look);
      if (depth > 0 && Math.abs(off) <= depth * half && Math.abs(dz) <= (depth * half * 16) / 9) least = Math.min(least, depth);
    }
    return least;
  };
  // A climb of 10 %, the bike leant 0.3 and turned 40° from the camera's way, to either side, the camera's height
  // 0.2 m behind the road's: the worst of a hairpin that is ridden.
  const worst = (place: { back: number; above: number; ahead: number; fov: number }) => {
    let least = Infinity;
    for (const bank of [-0.3, 0.3]) for (const turned of [-0.7, 0.7]) least = Math.min(least, nearest(place, 0.1, bank, turned));
    return least;
  };
  expect(worst(NEAR)).toBeGreaterThan(NEAR_PLANE);
  expect(worst(NEAR)).toBeLessThan(Infinity);
  // The rule bites: a tenth of a metre nearer than the rider chose, the plane would cut their seat.
  expect(worst({ back: 1.5, above: 1.9, ahead: 10, fov: 80 })).toBeLessThan(NEAR_PLANE);
});

it("sees no ground from under it: held clear of the ground, the near plane's lower edge is over it (#494)", () => {
  for (const place of [FAR, NEAR]) {
    // The look dips from the camera to the road ahead; the near plane's lower edge is that dip and half the lens
    // under the camera.
    const dip = Math.atan2(place.above - LOOK_OVER, place.ahead + place.back);
    const half = (place.fov * Math.PI) / 360;
    const under = NEAR_PLANE * (Math.sin(dip) + Math.tan(half) * Math.cos(dip));
    // With half a metre to spare: the ground rises ahead of a camera carried off the road in a hairpin.
    expect(place.clear - under).toBeGreaterThan(0.5);
  }
});

it("draws through a narrower lens in a window too wide for the place's: no wider across than is held to", () => {
  const across = (fov: number, aspect: number) => (Math.atan(Math.tan((fov * Math.PI) / 360) * aspect) * 360) / Math.PI;
  expect(MAX_ACROSS).toBe(120);
  // A window of 16 to 9, and any less wide: both ends as they are.
  for (const aspect of [1, 4 / 3, 16 / 10, 16 / 9]) {
    expect(lensFor(NEAR.fov, aspect)).toBe(NEAR.fov);
    expect(lensFor(FAR.fov, aspect)).toBe(FAR.fov);
  }
  // 21 to 9: the near end is held, to 120° across; the far one sees less than that already.
  expect(across(NEAR.fov, 21 / 9)).toBeGreaterThan(125);
  expect(lensFor(NEAR.fov, 21 / 9)).toBeLessThan(NEAR.fov);
  expect(across(lensFor(NEAR.fov, 21 / 9), 21 / 9)).toBeCloseTo(120, 9);
  expect(lensFor(FAR.fov, 21 / 9)).toBe(FAR.fov);
  // A strip three or four times as wide as high: the near end's lens is made no narrower than keeps the rider
  // in the picture, and sees wider than 120° across after all; the far end's is its own.
  expect(LEAST_LENS).toBe(68);
  expect(lensFor(NEAR.fov, 2.5)).toBeGreaterThan(LEAST_LENS);
  for (const aspect of [3, 4, 6]) {
    expect(lensFor(NEAR.fov, aspect)).toBe(LEAST_LENS);
    expect(across(lensFor(NEAR.fov, aspect), aspect)).toBeGreaterThan(120);
    expect(lensFor(FAR.fov, aspect)).toBe(FAR.fov);
  }
  // A window of no height yet has no shape to hold a lens to.
  expect(lensFor(NEAR.fov, 0)).toBe(NEAR.fov);
});

it("keeps the rider's saddle in the picture from the near end, in a window of any shape", () => {
  // From the side: the camera looks down at the road ahead of the rider, whatever the road's grade; the bike
  // tips with the road about where it stands. How far under where the camera looks a point of it lies, degrees.
  const looks = Math.atan2(LOOK_OVER - NEAR.above, NEAR.ahead + NEAR.back);
  const under = (x: number, y: number, grade: number) => {
    const tip = Math.atan(grade);
    const at = [x * Math.cos(tip) - y * Math.sin(tip), x * Math.sin(tip) + y * Math.cos(tip)];
    return ((looks - Math.atan2(at[1] - NEAR.above, NEAR.back + at[0])) * 180) / Math.PI;
  };
  // The saddle's end, as in the check of the near plane, and the rider's seat on it.
  const saddle = [-0.4, 1.03] as const;
  const seat = [-0.23, 1.1] as const;
  expect(under(...saddle, 0)).toBeCloseTo(32, 0);
  for (const aspect of [1, 16 / 9, 21 / 9, 2.6, 3, 4, 6]) {
    const half = lensFor(NEAR.fov, aspect) / 2;
    // On the flat the saddle whole, with a degree and a half to spare; up a climb of 20 % the rider's seat still.
    expect(half - under(...saddle, 0)).toBeGreaterThan(1.5);
    expect(half - under(...seat, 0.1)).toBeGreaterThan(4);
    expect(half - under(...seat, 0.2)).toBeGreaterThan(1);
  }
  // Up a climb the tail drops: at 10 % the saddle's end is under the foot of a window held to the least lens,
  // and in one of 16 to 9 it is not.
  expect(under(...saddle, 0.1)).toBeGreaterThan(LEAST_LENS / 2);
  expect(under(...saddle, 0.1)).toBeLessThan(NEAR.fov / 2);
  // A lens held to the width alone would lose the saddle on the flat: in a strip three times as wide as high, 60°.
  expect(60 / 2 - under(...saddle, 0)).toBeLessThan(0);
});

it("reads the place kept: the far end where none is kept, or what is kept is no place", () => {
  expect(keptNear()).toBe(0);
  for (const [kept, near] of [["0.25", 0.25], ["1.000", 1], ["3", 1], ["-1", 0], ["near", 0], ["", 0], ["NaN", 0], ["Infinity", 0]] as const) {
    localStorage.setItem(CAMERA_KEY, kept);
    expect(keptNear(), kept).toBe(near);
  }
});

it("starts where the rider left the camera, and stays there with no key", () => {
  localStorage.setItem(CAMERA_KEY, "0.4");
  keys = cameraKeys();
  expect(keys.move(0.05)).toBe(0.4);
  expect(after(2)).toBe(0.4);
  // Nothing is written that the rider did not pick.
  expect(localStorage.getItem(CAMERA_KEY)).toBe("0.4");
});

it("brings the camera nearer while ↑ is held and takes it away while ↓ is, smoothly, and keeps the place when the key is let go", () => {
  keys = cameraKeys();
  const down = press("keydown", "ArrowUp");
  // The key is the camera's: the page does not scroll by it.
  expect(down.defaultPrevented).toBe(true);
  // Half the way in half the time from end to end, the picture a little behind the place wanted.
  const half = after(0.8);
  expect(half).toBeGreaterThan(0.35);
  expect(half).toBeLessThan(0.5);
  // A held key's repeats add nothing: the frames move the camera.
  for (let i = 0; i < 20; i++) press("keydown", "ArrowUp", { repeat: true });
  expect(keys.move(0)).toBe(half);
  // Not kept while it moves.
  expect(localStorage.getItem(CAMERA_KEY)).toBeNull();
  press("keyup", "ArrowUp");
  expect(Number(localStorage.getItem(CAMERA_KEY))).toBeCloseTo(0.5, 2);
  // Let go, it comes to rest where it was wanted and goes no farther.
  expect(after(2)).toBeCloseTo(0.5, 3);

  // Held to the end: the near end, and no nearer.
  press("keydown", "ArrowUp");
  expect(after(3)).toBeCloseTo(1, 4);
  press("keyup", "ArrowUp");
  expect(localStorage.getItem(CAMERA_KEY)).toBe("1.000");
  // And back, to the far end and no farther.
  press("keydown", "ArrowDown");
  const back = after(0.4);
  expect(back).toBeLessThan(0.85);
  expect(back).toBeGreaterThan(0.7);
  expect(after(3)).toBeCloseTo(0, 4);
  press("keyup", "ArrowDown");
  expect(localStorage.getItem(CAMERA_KEY)).toBe("0.000");
});

it("goes on with the key still held when the other is let go, and stops when the window loses the keys", () => {
  keys = cameraKeys();
  press("keydown", "ArrowUp");
  after(0.4);
  // ↓ pressed over ↑: away. ↑ let go: still away, for ↓ is the one held.
  press("keydown", "ArrowDown");
  press("keyup", "ArrowUp");
  expect(after(3)).toBeCloseTo(0, 4);
  // The window loses the keys with ↑ held: the key's coming up is never told, and the camera stops and is kept.
  press("keydown", "ArrowUp");
  after(0.8);
  localStorage.removeItem(CAMERA_KEY);
  globalThis.dispatchEvent(new Event("blur"));
  expect(Number(localStorage.getItem(CAMERA_KEY))).toBeCloseTo(0.5, 2);
  expect(after(2)).toBeCloseTo(0.5, 3);
  // With no key held, losing the keys is nothing to keep.
  localStorage.removeItem(CAMERA_KEY);
  globalThis.dispatchEvent(new Event("blur"));
  expect(localStorage.getItem(CAMERA_KEY)).toBeNull();
  // Another key let go is not the camera's.
  press("keyup", "ArrowLeft");
  expect(localStorage.getItem(CAMERA_KEY)).toBeNull();
});

it("writes nothing for an arrow that was never the camera's: let go in a field, on a slider, or with a modifier", () => {
  keys = cameraKeys();
  const field = document.createElement("input");
  const slider = document.createElement("div");
  slider.setAttribute("role", "slider");
  document.body.append(field, slider);
  for (const target of [field, slider]) {
    press("keydown", "ArrowUp", {}, target);
    press("keyup", "ArrowUp", {}, target);
    press("keydown", "ArrowDown", {}, target);
    press("keyup", "ArrowDown", {}, target);
  }
  press("keydown", "ArrowUp", { metaKey: true });
  press("keyup", "ArrowUp", { metaKey: true });
  press("keyup", "ArrowDown");
  expect(localStorage.getItem(CAMERA_KEY)).toBeNull();
  // Pressed as the ride's and let go in a field, to which the keys went meanwhile: the camera stops all the same.
  press("keydown", "ArrowUp");
  after(0.8);
  press("keyup", "ArrowUp", {}, field);
  expect(Number(localStorage.getItem(CAMERA_KEY))).toBeCloseTo(0.5, 2);
  expect(after(2)).toBeCloseTo(0.5, 3);
});

it("goes no farther than wanted in a long frame: a frame of a quarter of a second does not throw the camera past its place", () => {
  keys = cameraKeys();
  press("keydown", "z");
  for (let i = 0; i < 6; i++) {
    const near = keys.move(0.25);
    expect(near).toBeLessThanOrEqual(1);
    expect(near).toBeGreaterThan(0);
  }
  expect(keys.move(0.25)).toBe(1);
});

it("goes to the end that is farther off with Z, by the key's place on a keyboard with no Latin letters", () => {
  keys = cameraKeys();
  expect(press("keydown", "z").defaultPrevented).toBe(true);
  expect(localStorage.getItem(CAMERA_KEY)).toBe("1.000");
  // Smoothly, as with the arrows.
  const soon = keys.move(0.05);
  expect(soon).toBeGreaterThan(0);
  expect(soon).toBeLessThan(1);
  expect(after(2)).toBeCloseTo(1, 4);
  // A held Z does not go back and forth.
  press("keydown", "z", { repeat: true });
  expect(localStorage.getItem(CAMERA_KEY)).toBe("1.000");
  // The Russian layout has "я" on that key.
  press("keydown", "я", { code: "KeyZ" });
  expect(localStorage.getItem(CAMERA_KEY)).toBe("0.000");
  expect(after(2)).toBeCloseTo(0, 4);
  // From nearer the far end, to the near one; from the middle on, to the far one.
  press("keydown", "ArrowUp");
  after(0.8);
  press("keyup", "ArrowUp");
  press("keydown", "Z");
  expect(localStorage.getItem(CAMERA_KEY)).toBe("0.000");
});

it("leaves alone the keys that are not the ride's: with a modifier, taken by another, typed into a field; and other keys", () => {
  keys = cameraKeys();
  const field = document.createElement("input");
  document.body.append(field);
  for (const more of [{ metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
    expect(press("keydown", "ArrowUp", more).defaultPrevented).toBe(false);
    expect(press("keydown", "z", more).defaultPrevented).toBe(false);
  }
  expect(press("keydown", "ArrowUp", {}, field).defaultPrevented).toBe(false);
  expect(press("keydown", "z", {}, field).defaultPrevented).toBe(false);
  // The gears' keys and any other.
  for (const key of ["ArrowLeft", "ArrowRight", "x", "Enter"]) expect(press("keydown", key).defaultPrevented).toBe(false);
  expect(after(1)).toBe(0);
  expect(localStorage.getItem(CAMERA_KEY)).toBeNull();
});

it("keeps the place of a camera stopped on its way: the view closed with the key held", () => {
  keys = cameraKeys();
  press("keydown", "ArrowUp");
  after(0.8);
  keys.off();
  expect(Number(localStorage.getItem(CAMERA_KEY))).toBeCloseTo(0.5, 2);
  // The next view starts there, and not at the far end.
  const next = cameraKeys();
  expect(next.move(0.05)).toBeCloseTo(0.5, 2);
  next.off();
  // Told off, the first hears nothing: not the window losing the keys, not the key let go.
  localStorage.removeItem(CAMERA_KEY);
  globalThis.dispatchEvent(new Event("blur"));
  press("keyup", "ArrowUp");
  expect(localStorage.getItem(CAMERA_KEY)).toBeNull();
});

it("listens no more once told off", () => {
  keys = cameraKeys();
  keys.off();
  expect(press("keydown", "ArrowUp").defaultPrevented).toBe(false);
  press("keydown", "z");
  globalThis.dispatchEvent(new Event("blur"));
  press("keyup", "ArrowUp");
  expect(after(1)).toBe(0);
  expect(localStorage.getItem(CAMERA_KEY)).toBeNull();
});

it("goes on with ↓ held when another key is let go: a gear's key, the pause's", () => {
  localStorage.setItem(CAMERA_KEY, "1");
  keys = cameraKeys();
  press("keydown", "ArrowDown");
  after(0.4);
  press("keyup", "ArrowLeft");
  press("keyup", " ");
  expect(localStorage.getItem(CAMERA_KEY)).toBe("1");
  expect(after(3)).toBeCloseTo(0, 4);
});
