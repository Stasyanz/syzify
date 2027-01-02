import { CapsuleGeometry, CylinderGeometry, Group, Mesh, MeshLambertMaterial, SphereGeometry, TorusGeometry, Vector3, type BufferGeometry, type Material } from "three";
import { smoothstep } from "./geo";
import { STEP, placeAt, type Road } from "./road";

// The rider of a generated world (#435): a low-poly figure on a bike, built
// here from a few shapes (no asset yet: #437 brings the models), with legs
// that turn at the ride's cadence. The rules that move it are plain
// functions; the model only takes the angles they give.

/** A point of the bike's side view: metres forward of its middle, and up. */
export type Side = readonly [forward: number, up: number];

const WHEEL = 0.34;
const REAR: Side = [-0.5, WHEEL];
const FRONT: Side = [0.52, WHEEL];
const BRACKET: Side = [-0.06, 0.29];
const SADDLE: Side = [-0.24, 0.94];
const HEAD_TUBE: Side = [0.38, 0.9];
const BARS: Side = [0.46, 0.97];
const HIP: Side = [-0.22, 1.0];
const SHOULDER: Side = [0.2, 1.36];
const HEAD: Side = [0.33, 1.56];
/** The crank's arm, the thigh and the shin, metres. */
export const CRANK = 0.17;
export const THIGH = 0.44;
export const SHIN = 0.48;
/** The ankle over the pedal's axle. */
const ANKLE = 0.06;
/** The pedals and the hips, metres to each side. */
const PEDAL_OUT = 0.12;
const HIP_OUT = 0.113;
const HAND_OUT = 0.19;
const SHOULDER_OUT = 0.216;

/** A rider slower than this stands, km/h: the legs stop. */
const STANDING_KMH = 0.5;
/** The cadence of a rider who moves and whose cadence no sensor tells, rpm. */
export const USUAL_RPM = 80;
/** No rider leans further into a turn, radians (some 35°). */
export const MAX_BANK = 0.6;
/** The road's grade is read over this far each way, metres: the road's
 * stations are 5 m apart, and an angle taken between two of them steps at
 * each. */
const GRADE_SPAN = 5;
/** The road's bend is read from this far behind the rider to this far ahead,
 * metres. Four stations' worth: over less a recorded track's noise is read
 * as bends, and the rider sways on a straight and more than once round a
 * hairpin. More of it ahead, as a rider leans for the bend they ride into,
 * not the one they have left. */
const BEND_BEHIND = 8;
const BEND_AHEAD = 12;
/** A rider does not lean for a bend that asks less than the first of these,
 * radians, and leans as it asks from the second on. */
const LEAN_NONE = 0.02;
const LEAN_WHOLE = 0.07;
/** The lean is a spring to the lean the bend asks, one that from rest does not pass
 * its aim: how quick it is, radians a second, slow and fast (km/h). */
const LEAN_SLOW = { kmh: 15, quick: 3 };
const LEAN_FAST = { kmh: 50, quick: 7 };

/** How fast the cranks turn, radians a second. A rider who stands does not
 * pedal; one who coasts (the sensor says 0) does not either; where no
 * sensor tells the cadence a moving rider pedals at a usual one. */
export function crankRate(rpm: number | null | undefined, speedKmh: number): number {
  if (speedKmh < STANDING_KMH) return 0;
  return ((rpm ?? USUAL_RPM) * 2 * Math.PI) / 60;
}

/** Out of the saddle (#562): on a climb this steep (a rise over a run), the
 * cranks turning slower than this. Seated again only when the climb or the
 * cadence has eased past these by a margin: at one threshold for both ways a
 * rider on a 6 % climb would be up and down with every metre. */
const STAND = { grade: 0.06, rpm: 70 };
const SIT = { grade: 0.045, rpm: 78 };
/** How quickly the rider rises and sits: this much a second of what is left. */
export const RISE_RATE = 4;

/** Whether the rider stands out of the saddle, having `stood` or sat till
 * now. One who is not pedalling sits, and so does one whose cadence no
 * sensor tells: what they would stand for is not known. */
export function stands(stood: boolean, grade: number, rpm: number | null | undefined, speedKmh: number): boolean {
  if (speedKmh < STANDING_KMH || !rpm) return false;
  return stood ? grade > SIT.grade && rpm < SIT.rpm : grade >= STAND.grade && rpm < STAND.rpm;
}

/** A sprint (#562): the power this many times the FTP with the legs this quick, and no longer one when the
 * power has fallen to the second: a sprinter's power jumps about from one second to the next. The legs
 * must be quick to begin one, or a grind up a wall would pass for it; and it is let go of well over the FTP,
 * or the first push of a long hard effort would have all of it ridden as a sprint. */
const SPRINT = { from: 1.5, rpm: 90, till: 1.3 };

/** Whether the rider sprints, having `sprinted` or not till now; `effort` is the power as a share of the
 * FTP. One who is not pedalling does not, nor one whose power, FTP or cadence is not known. */
export function sprints(sprinted: boolean, effort: number | null | undefined, rpm: number | null | undefined, speedKmh: number): boolean {
  if (speedKmh < STANDING_KMH || !rpm || effort == null) return false;
  return sprinted ? effort > SPRINT.till : effort >= SPRINT.from && rpm >= SPRINT.rpm;
}

/** Where a pedal's axle is, the crank `angle` on from the top and going
 * forward over it. */
export function pedalAt(angle: number): Side {
  return [BRACKET[0] + CRANK * Math.sin(angle), BRACKET[1] + CRANK * Math.cos(angle)];
}

/** The knee between a hip and a foot, bent forward: the two-bone answer.
 * A foot out of the leg's reach gets a straight leg toward it. */
export function kneeAt(hip: Side, foot: Side, thigh = THIGH, shin = SHIN): Side {
  const dx = foot[0] - hip[0];
  const dy = foot[1] - hip[1];
  const far = Math.hypot(dx, dy);
  const d = Math.min(thigh + shin, Math.max(Math.abs(thigh - shin), far));
  const cos = Math.min(1, Math.max(-1, (thigh * thigh + d * d - shin * shin) / (2 * thigh * d)));
  const sin = Math.sqrt(1 - cos * cos);
  // A foot on the hip itself gives no direction: down, as a leg hangs.
  const ux = far > 1e-6 ? dx / far : 0;
  const uy = far > 1e-6 ? dy / far : -1;
  // Turned toward the front of the bike: for a foot below the hip, forward.
  return [hip[0] + thigh * (ux * cos - uy * sin), hip[1] + thigh * (uy * cos + ux * sin)];
}

/** How far a rider at `speed` m/s leans into a bend of `curvature`, 1/m,
 * radians: the lean that balances the turn, and no more than a rider dares. */
export function bankFor(speed: number, curvature: number): number {
  const lean = Math.atan((speed * speed * curvature) / 9.81);
  // A road hardly bent is ridden upright: a degree of lean come and gone is a wobble.
  return Math.min(MAX_BANK, Math.max(-MAX_BANK, lean)) * smoothstep(LEAN_NONE, LEAN_WHOLE, Math.abs(lean));
}

/** The stretch of the road from `behind` metres before a distance to `ahead`
 * metres after it, cut at the road's ends: where it begins and ends by the
 * course's distance, or null where nothing of it is left. */
function stretch(road: Road, distance: number, behind: number, ahead: number): { from: number; to: number } | null {
  const from = Math.max(road.start, distance - behind);
  const to = Math.min(road.start + (road.n - 1) * STEP, distance + ahead);
  return to - from < 1 ? null : { from, to };
}

/** The road's bend at a distance, 1/m: above zero it turns left. The turn
 * is summed station by station and shared over the road's own length: two
 * headings 20 m apart round a hairpin differ by more than half a turn, which
 * read at once is a turn the other way, and the chord between them is far
 * shorter than the road. */
export function roadBend(road: Road, distance: number): number {
  const over = stretch(road, distance, BEND_BEHIND, BEND_AHEAD);
  if (!over) return 0;
  let turn = 0;
  let a = placeAt(road, over.from);
  for (let d = over.from; d < over.to; ) {
    d = Math.min(over.to, d + STEP);
    const b = placeAt(road, d);
    // The headings' cross and dot: the turn between them, whatever way they face.
    turn += Math.atan2(a.fz * b.fx - a.fx * b.fz, a.fx * b.fx + a.fz * b.fz);
    a = b;
  }
  return turn / (over.to - over.from);
}

/** The road's climb at a distance, radians: above zero it goes up. Over the
 * road's length, not the straight line between the stretch's ends: round a
 * hairpin that line is short, and the climb read over it too steep. */
export function roadPitch(road: Road, distance: number): number {
  const over = stretch(road, distance, GRADE_SPAN, GRADE_SPAN);
  if (!over) return 0;
  return Math.atan2(placeAt(road, over.to).y - placeAt(road, over.from).y, over.to - over.from);
}

/** A value on its way to another: `rate` a second of what is left. */
export function eased(value: number, target: number, rate: number, dt: number): number {
  return value + (target - value) * (1 - Math.exp(-rate * dt));
}

/** How quick the lean's spring is at a speed, km/h, radians a second:
 * unhurried on a climb, thrown in on a descent. */
export function leanQuick(speedKmh: number): number {
  const share = Math.min(1, Math.max(0, (speedKmh - LEAN_SLOW.kmh) / (LEAN_FAST.kmh - LEAN_SLOW.kmh)));
  return LEAN_SLOW.quick + (LEAN_FAST.quick - LEAN_SLOW.quick) * share;
}

/** A lean and how fast it changes, a time on: a spring to the lean wanted,
 * `quick` radians a second, damped so that it gathers way and, from rest,
 * comes to its aim without passing it (an aim that moves away under it may
 * be passed a little). Solved, not stepped: a long frame and a quick spring
 * stepped would throw the rider over. */
export function sprung(lean: { at: number; rate: number }, want: number, quick: number, dt: number): { at: number; rate: number } {
  const off = lean.at - want;
  const way = lean.rate + quick * off;
  const left = Math.exp(-quick * dt);
  return { at: want + left * (off + way * dt), rate: left * (lean.rate - quick * way * dt) };
}

export interface RiderLook {
  /** The jersey's colour. */
  kit?: number;
  /** The frame's colour, on the modelled rider (#470). */
  frame?: number;
  /** A ghost of an earlier ride (#368): seen through, and casting no shadow. */
  ghost?: boolean;
}

export interface RiderModel {
  /** Faces −z, its wheels on y = 0. */
  group: Group;
  /** Set the cranks `crank` radians on from the top, and the wheels as
   * after `rolled` metres of road. `up` is how far out of the saddle the
   * rider stands, 0…1 (#562), and `low` how far into a sprint they are,
   * low over the bars with the hands in the drops: the modelled rider's;
   * the figure that stands in for it sits. */
  pose(crank: number, rolled: number, up?: number, low?: number): void;
  dispose(): void;
}

/** The side view's point, `out` metres to the rider's right. */
const place = (p: Side, out = 0) => new Vector3(out, p[1], -p[0]);
const UP = new Vector3(0, 1, 0);

/** A rider on a bike. */
export function riderModel({ kit = 0xe07040, ghost = false }: RiderLook = {}): RiderModel {
  const group = new Group();
  group.name = "rider";
  const made = (color: number) => new MeshLambertMaterial({ color, transparent: ghost, opacity: ghost ? 0.45 : 1, depthWrite: !ghost });
  const dark = made(0x1c1c1f);
  const metal = made(0x8a8f96);
  const jersey = made(kit);
  const skin = made(0xd9a27e);
  const tube = new CylinderGeometry(1, 1, 1, 6);
  const tyre = new TorusGeometry(WHEEL - 0.02, 0.025, 6, 20);
  const torso = new CapsuleGeometry(0.15, 0.36, 3, 8);
  const ball = new SphereGeometry(1, 10, 8);
  const geometries: BufferGeometry[] = [tube, tyre, torso, ball];
  const materials: Material[] = [dark, metal, jersey, skin];

  /** A tube of `radius` from `a` to `b`; with none given, laid later. */
  const rod = (radius: number, material: Material, a?: Vector3, b?: Vector3, parent: Group = group) => {
    const mesh = new Mesh(tube, material);
    mesh.scale.set(radius, 1, radius);
    if (a && b) lay(mesh, a, b);
    parent.add(mesh);
    return mesh;
  };

  const wheels = [REAR, FRONT].map((axle) => {
    const wheel = new Group();
    wheel.position.copy(place(axle));
    const rim = new Mesh(tyre, dark);
    rim.rotation.y = Math.PI / 2;
    wheel.add(rim);
    // Spokes, so that the wheel is seen to turn.
    for (let i = 0; i < 3; i++) {
      const a = (i * Math.PI) / 3;
      const reach = new Vector3(0, Math.cos(a), Math.sin(a)).multiplyScalar(WHEEL - 0.03);
      rod(0.008, metal, reach.clone().negate(), reach, wheel);
    }
    group.add(wheel);
    return wheel;
  });

  const frame: [Side, Side][] = [
    [BRACKET, SADDLE],
    [BRACKET, HEAD_TUBE],
    [SADDLE, HEAD_TUBE],
    [BRACKET, REAR],
    [SADDLE, REAR],
    [HEAD_TUBE, FRONT],
    [HEAD_TUBE, BARS],
  ];
  for (const [a, b] of frame) rod(0.022, jersey, place(a), place(b));
  rod(0.018, dark, place(BARS, -HAND_OUT), place(BARS, HAND_OUT));
  rod(0.035, dark, place([SADDLE[0] - 0.11, SADDLE[1] + 0.02]), place([SADDLE[0] + 0.13, SADDLE[1] + 0.02]));

  const body = new Mesh(torso, jersey);
  lay(body, place(HIP), place(SHOULDER), false);
  group.add(body);
  const head = new Mesh(ball, skin);
  head.scale.setScalar(0.105);
  head.position.copy(place(HEAD));
  group.add(head);
  const helmet = new Mesh(ball, dark);
  helmet.scale.set(0.12, 0.09, 0.14);
  helmet.position.copy(place([HEAD[0] - 0.01, HEAD[1] + 0.05]));
  group.add(helmet);
  for (const side of [-1, 1]) rod(0.04, skin, place(SHOULDER, side * SHOULDER_OUT), place(BARS, side * HAND_OUT));

  const legs = [-1, 1].map((side) => ({
    side,
    arm: rod(0.016, metal),
    pedal: rod(0.02, dark),
    thigh: rod(0.065, dark),
    shin: rod(0.048, skin),
  }));

  if (!ghost) {
    group.traverse((part) => {
      part.castShadow = true;
    });
  }

  const pose = (crank: number, rolled: number) => {
    // The top of a wheel that rolls forward goes forward, to −z.
    for (const wheel of wheels) wheel.rotation.x = -rolled / WHEEL;
    for (const leg of legs) {
      // The right crank leads; the left is half a turn on.
      const pedal = pedalAt(leg.side > 0 ? crank : crank + Math.PI);
      const foot: Side = [pedal[0], pedal[1] + ANKLE];
      const knee = kneeAt(HIP, foot);
      lay(leg.arm, place(BRACKET, leg.side * (PEDAL_OUT - 0.04)), place(pedal, leg.side * (PEDAL_OUT - 0.04)));
      lay(leg.pedal, place(pedal, leg.side * (PEDAL_OUT - 0.05)), place(pedal, leg.side * (PEDAL_OUT + 0.05)));
      lay(leg.thigh, place(HIP, leg.side * HIP_OUT), place(knee, leg.side * PEDAL_OUT));
      lay(leg.shin, place(knee, leg.side * PEDAL_OUT), place(foot, leg.side * PEDAL_OUT));
    }
  };
  pose(0, 0);

  return {
    group,
    pose,
    dispose() {
      for (const g of geometries) g.dispose();
      for (const m of materials) m.dispose();
    },
  };
}

/** Lay a unit shape that stands along y from `a` to `b`: a tube is
 * stretched between them, a capsule only turned and put midway. */
function lay(mesh: Mesh, a: Vector3, b: Vector3, stretch = true): void {
  const along = b.clone().sub(a);
  const length = along.length();
  mesh.position.copy(a).addScaledVector(along, 0.5);
  if (stretch) mesh.scale.y = length;
  mesh.quaternion.setFromUnitVectors(UP, along.divideScalar(length));
}
