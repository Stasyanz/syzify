import { Mesh, Vector3, type Object3D } from "three";
import { expect, it } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { frameAt, toLat, toLon } from "./geo";
import { CRANK, MAX_BANK, SHIN, THIGH, USUAL_RPM, bankFor, crankRate, eased, kneeAt, leanQuick, pedalAt, riderModel, roadBend, roadPitch, sprints, sprung, stands, type Side } from "./rider";
import { layRoad } from "./road";

const f = frameAt(45, 7);
function course(points: [number, number, number][]): CourseSample[] {
  let d = 0;
  return points.map(([x, z, y], i) => {
    if (i > 0) d += Math.hypot(x - points[i - 1][0], z - points[i - 1][1]);
    return { distance_m: d, lat: toLat(f, z), lon: toLon(f, x), elevation_m: y, grade_pct: 0 };
  });
}
const far = (a: Side, b: Side) => Math.hypot(a[0] - b[0], a[1] - b[1]);

it("has the rider sprint when the power is half as much again as the FTP, and till it has fallen well under that (#562)", () => {
  expect(sprints(false, 1.5, 90, 45)).toBe(true);
  expect(sprints(false, 1.49, 100, 45)).toBe(false);
  // A grind is no sprint, whatever the power.
  expect(sprints(false, 2, 89, 45)).toBe(false);
  // Sprinting, they go on through a second of less, and as the legs slow: down to three tenths over the FTP.
  expect(sprints(true, 1.31, 70, 45)).toBe(true);
  expect(sprints(true, 1.3, 100, 45)).toBe(false);
  // Not pedalling, stopped, or with the power, the FTP or the cadence not known: no sprint.
  expect(sprints(true, 2, 0, 45)).toBe(false);
  expect(sprints(true, 2, null, 45)).toBe(false);
  expect(sprints(true, 2, undefined, 45)).toBe(false);
  expect(sprints(true, 2, 100, 0.4)).toBe(false);
  expect(sprints(false, 2, 100, 0.5)).toBe(true);
  expect(sprints(true, null, 100, 45)).toBe(false);
  expect(sprints(true, undefined, 100, 45)).toBe(false);
});

it("stands the rider out of the saddle on a steep climb at a low cadence, and seats them only when either has eased well past that (#562)", () => {
  // Steep and slow of leg: up. Either alone: seated.
  expect(stands(false, 0.06, 69, 12)).toBe(true);
  expect(stands(false, 0.1, 55, 9)).toBe(true);
  expect(stands(false, 0.059, 60, 12)).toBe(false);
  expect(stands(false, 0.08, 70, 12)).toBe(false);
  expect(stands(false, -0.08, 60, 40)).toBe(false);
  // Up, the rider stays up a while as the climb eases or the legs quicken: no bobbing at the threshold.
  expect(stands(true, 0.05, 75, 12)).toBe(true);
  expect(stands(true, 0.0451, 60, 12)).toBe(true);
  expect(stands(true, 0.045, 60, 12)).toBe(false);
  expect(stands(true, 0.08, 77.9, 12)).toBe(true);
  expect(stands(true, 0.08, 78, 12)).toBe(false);
  // And one seated does not rise at what only keeps a rider up.
  expect(stands(false, 0.05, 75, 12)).toBe(false);
  // Not pedalling, stopped, or with no sensor to tell the cadence: seated, whatever the climb.
  expect(stands(true, 0.1, 0, 12)).toBe(false);
  expect(stands(true, 0.1, 60, 0.4)).toBe(false);
  expect(stands(false, 0.1, 60, 0.5)).toBe(true);
  expect(stands(false, 0.1, null, 12)).toBe(false);
  expect(stands(true, 0.1, undefined, 12)).toBe(false);
});

it("turns the cranks at the cadence; a rider who stands or coasts does not pedal (#435)", () => {
  expect(crankRate(60, 25)).toBeCloseTo(2 * Math.PI, 9);
  expect(crankRate(90, 25)).toBeCloseTo(3 * Math.PI, 9);
  // Standing still, whatever the sensor's last word.
  expect(crankRate(90, 0)).toBe(0);
  expect(crankRate(90, 0.4)).toBe(0);
  // Coasting downhill.
  expect(crankRate(0, 50)).toBe(0);
  // No sensor: a usual cadence while moving.
  expect(crankRate(null, 25)).toBeCloseTo((USUAL_RPM * 2 * Math.PI) / 60, 9);
  expect(crankRate(undefined, 25)).toBeCloseTo(crankRate(null, 25), 9);
  expect(crankRate(null, 0)).toBe(0);
});

it("carries a pedal round the bracket, forward over the top", () => {
  const top = pedalAt(0);
  const front = pedalAt(Math.PI / 2);
  const bottom = pedalAt(Math.PI);
  expect(top[1] - bottom[1]).toBeCloseTo(2 * CRANK, 9);
  expect(top[0]).toBeCloseTo(bottom[0], 9);
  // A quarter of a turn on from the top the pedal is in front.
  expect(front[0] - top[0]).toBeCloseTo(CRANK, 9);
  expect(front[1]).toBeCloseTo((top[1] + bottom[1]) / 2, 9);
});

it("bends the knee forward between the hip and the foot, each bone its own length", () => {
  const hip: Side = [-0.22, 1];
  for (let a = 0; a < 2 * Math.PI; a += 0.3) {
    const pedal = pedalAt(a);
    const foot: Side = [pedal[0], pedal[1] + 0.06];
    const knee = kneeAt(hip, foot);
    expect(far(hip, knee)).toBeCloseTo(THIGH, 6);
    expect(far(knee, foot)).toBeCloseTo(SHIN, 6);
    // In front of the line from the hip to the foot.
    const cross = (foot[0] - hip[0]) * (knee[1] - hip[1]) - (foot[1] - hip[1]) * (knee[0] - hip[0]);
    expect(cross).toBeGreaterThan(0);
  }
  // The knee is highest about when the pedal is, and lowest with the leg stretched.
  const height = (a: number) => kneeAt(hip, [pedalAt(a)[0], pedalAt(a)[1] + 0.06])[1];
  expect(height(0)).toBeGreaterThan(height(Math.PI) + 0.15);
});

it("stretches the leg toward a foot out of reach, and folds it no tighter than its bones allow", () => {
  const knee = kneeAt([0, 1], [0, -1]);
  expect(knee[0]).toBeCloseTo(0, 6);
  expect(knee[1]).toBeCloseTo(1 - THIGH, 6);
  // A foot on the hip itself: no direction to bend along, and still no NaN.
  const folded = kneeAt([0, 1], [0, 1]);
  expect(Number.isFinite(folded[0]) && Number.isFinite(folded[1])).toBe(true);
  expect(far([0, 1], folded)).toBeCloseTo(THIGH, 6);
  // Bones of the caller's own.
  expect(far([0, 1], kneeAt([0, 1], [0.3, 0.4], 0.5, 0.5))).toBeCloseTo(0.5, 6);
});

it("leans by the turn's balance: more for speed and for a tighter bend, to the bend's side, to a limit", () => {
  expect(bankFor(10, 0)).toBe(0);
  expect(bankFor(0, 0.1)).toBe(0);
  // 10 m/s round 30 m.
  expect(bankFor(10, 1 / 30)).toBeCloseTo(Math.atan(100 / 30 / 9.81), 9);
  expect(bankFor(10, -1 / 30)).toBeCloseTo(-bankFor(10, 1 / 30), 9);
  expect(bankFor(15, 1 / 30)).toBeGreaterThan(bankFor(10, 1 / 30));
  expect(bankFor(10, 1 / 20)).toBeGreaterThan(bankFor(10, 1 / 30));
  // A road hardly bent is ridden upright: no lean asked under a degree, the whole of it from four on.
  expect(bankFor(10, 0.0015)).toBe(0);
  expect(Math.abs(bankFor(10, -0.0015))).toBe(0);
  expect(bankFor(10, 0.004)).toBeGreaterThan(0);
  expect(bankFor(10, 0.004)).toBeLessThan(Math.atan(0.4 / 9.81));
  expect(bankFor(10, 0.008)).toBeCloseTo(Math.atan(0.8 / 9.81), 9);
  // Halfway between the two, half of what is asked: 0.045 radians asked, at 10 m/s.
  const half = (Math.tan(0.045) * 9.81) / 100;
  expect(bankFor(10, half)).toBeCloseTo(0.0225, 6);
  expect(bankFor(10, -half)).toBeCloseTo(-0.0225, 6);
  // A hairpin taken far too fast: no further than a rider leans.
  expect(bankFor(20, 1 / 8)).toBe(MAX_BANK);
  expect(bankFor(20, -1 / 8)).toBe(-MAX_BANK);
});

it("reads the road's bend: none on a straight, left above zero, right below", () => {
  const straight = layRoad(course([[0, 0, 100], [400, 0, 100]]), f);
  expect(roadBend(straight, 200)).toBeCloseTo(0, 6);
  // East, then round 40 m to the north (the left of east), then on west.
  const arc = (side: number): [number, number, number][] => {
    const line: [number, number, number][] = [];
    for (let x = 0; x <= 200; x += 5) line.push([x, 0, 100]);
    for (let a = 1; a <= 30; a++) line.push([200 + 40 * Math.sin((a * Math.PI) / 30), side * (-40 + 40 * Math.cos((a * Math.PI) / 30)), 100]);
    return line;
  };
  const left = layRoad(course(arc(1)), f);
  const right = layRoad(course(arc(-1)), f);
  // Halfway round, at 200 + 63 m.
  expect(roadBend(left, 263)).toBeGreaterThan(1 / 50);
  expect(roadBend(left, 263)).toBeLessThan(1 / 36);
  expect(roadBend(right, 263)).toBeCloseTo(-roadBend(left, 263), 4);
  expect(roadBend(left, 100)).toBeCloseTo(0, 4);
  // At the road's very ends the stretch it reads is cut short, not turned.
  expect(Math.abs(roadBend(straight, 0))).toBeLessThan(1e-6);
});

it("reads the bend more ahead of the rider than behind: a bend is leant for as it comes, and left as it ends (#495)", () => {
  // East for 200 m, then round 40 m to the north for half a turn (126 m), then west.
  const line: [number, number, number][] = [];
  for (let x = 0; x <= 200; x += 5) line.push([x, 0, 100]);
  for (let a = 1; a <= 30; a++) line.push([200 + 40 * Math.sin((a * Math.PI) / 30), -40 + 40 * Math.cos((a * Math.PI) / 30), 100]);
  for (let x = 195; x >= 0; x -= 5) line.push([x, -80, 100]);
  const road = layRoad(course(line), f);
  const whole = roadBend(road, 263);
  const begins = 200;
  const ends = 200 + 40 * Math.PI;
  // The road is laid smooth, so the bend comes in over some metres each way of where the line turns.
  // Nothing of it 30 m before it begins; more of it the nearer.
  expect(Math.abs(roadBend(road, begins - 30))).toBeLessThan(whole * 0.05);
  expect(roadBend(road, begins - 4)).toBeGreaterThan(roadBend(road, begins - 8));
  // Where it begins more of it is read than where it ends: the stretch reaches further ahead than behind.
  expect(roadBend(road, begins) - roadBend(road, ends)).toBeGreaterThan(whole * 0.05);
  // Half of it is read 2 m before it begins and 2 m before it ends: the stretch's middle is that far ahead.
  expect(Math.abs(roadBend(road, begins - 2) / whole - 0.5)).toBeLessThan(0.02);
  expect(Math.abs(roadBend(road, ends - 2) / whole - 0.5)).toBeLessThan(0.02);
  // Whole 20 m into it, and gone 30 m after it.
  expect(roadBend(road, begins + 20)).toBeGreaterThan(whole * 0.9);
  expect(Math.abs(roadBend(road, ends + 30))).toBeLessThan(whole * 0.05);
});

it("reads the road's climb over a stretch, up above zero", () => {
  const up = layRoad(course([[0, 0, 100], [400, 0, 140]]), f);
  expect(roadPitch(up, 200)).toBeCloseTo(Math.atan(0.1), 3);
  const down = layRoad(course([[0, 0, 140], [400, 0, 100]]), f);
  expect(roadPitch(down, 200)).toBeCloseTo(-Math.atan(0.1), 3);
  // A road that goes nowhere has no climb and no bend.
  const still: CourseSample[] = [0, 20].map((d) => ({ distance_m: d, lat: 45, lon: 7, elevation_m: 100, grade_pct: 0 }));
  expect(roadPitch(layRoad(still, f), 10)).toBe(0);
  expect(roadBend(layRoad(still, f), 10)).toBe(0);
});

it("throws the lean in as a spring: it gathers way and, from rest, comes to its aim without passing it, by time and not by frames (#495)", () => {
  const still = { at: 0, rate: 0 };
  expect(sprung(still, 0.4, 6, 0)).toEqual(still);
  // It gathers way: slower than a share of what is left at first, then faster.
  const soon = sprung(still, 0.4, 6, 0.05);
  expect(soon.at).toBeGreaterThan(0);
  expect(soon.at).toBeLessThan(eased(0, 0.4, 6, 0.05));
  expect(soon.rate).toBeGreaterThan(0);
  // Two frames of 50 ms come to the same as one of 100, in the lean and in its speed.
  const one = sprung(still, 0.4, 6, 0.1);
  const two = sprung(soon, 0.4, 6, 0.05);
  expect(two.at).toBeCloseTo(one.at, 9);
  expect(two.rate).toBeCloseTo(one.rate, 9);
  // It never passes its aim, and never turns back on its way: one lean into a bend, not a sway.
  let before = 0;
  for (let ms = 10; ms <= 3000; ms += 10) {
    const now = sprung(still, 0.4, 6, ms / 1000).at;
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(0.4);
    before = now;
  }
  expect(sprung(still, 0.4, 6, 2).at).toBeCloseTo(0.4, 3);
  expect(sprung(still, 0.4, 6, 2).rate).toBeCloseTo(0, 2);
  // The other way the same, and back from a lean held.
  expect(sprung(still, -0.4, 6, 0.1).at).toBeCloseTo(-one.at, 9);
  expect(sprung({ at: 0.4, rate: 0 }, 0, 6, 0.1).at).toBeCloseTo(0.4 - one.at, 9);
  // A long frame with a quick spring does not throw the rider over.
  const long = sprung(still, 0.6, 9, 0.25);
  expect(long.at).toBeGreaterThan(0.3);
  expect(long.at).toBeLessThan(0.6);
  // The quicker the spring, the sooner there.
  expect(sprung(still, 0.4, 7, 0.2).at).toBeGreaterThan(sprung(still, 0.4, 3, 0.2).at);
});

it("leans the quicker the faster the rider goes: unhurried up a climb, thrown in down a descent (#495)", () => {
  expect(leanQuick(0)).toBe(3);
  expect(leanQuick(15)).toBe(3);
  expect(leanQuick(32.5)).toBeCloseTo(5, 9);
  expect(leanQuick(50)).toBe(7);
  expect(leanQuick(90)).toBe(7);
});

it("eases a value toward another by time, not by frames", () => {
  expect(eased(0, 1, 4, 0)).toBe(0);
  const one = eased(0, 1, 4, 0.1);
  expect(one).toBeCloseTo(1 - Math.exp(-0.4), 9);
  // Two frames of 50 ms come to the same as one of 100.
  expect(eased(eased(0, 1, 4, 0.05), 1, 4, 0.05)).toBeCloseTo(one, 9);
  expect(eased(0, 1, 4, 10)).toBeCloseTo(1, 6);
});

const parts = (root: Object3D) => {
  const meshes: Mesh[] = [];
  root.traverse((o) => {
    if (o instanceof Mesh) meshes.push(o);
  });
  return meshes;
};

it("builds a rider on a bike: wheels on the ground, facing −z, casting a shadow", () => {
  const model = riderModel();
  expect(model.group.name).toBe("rider");
  const meshes = parts(model.group);
  expect(meshes.length).toBeGreaterThan(25);
  expect(meshes.every((m) => m.castShadow)).toBe(true);
  model.group.updateMatrixWorld(true);
  let lowest = Infinity;
  let highest = -Infinity;
  let front = Infinity;
  const p = new Vector3();
  for (const m of meshes) {
    m.geometry.computeBoundingBox();
    for (const corner of [m.geometry.boundingBox!.min, m.geometry.boundingBox!.max]) {
      p.copy(corner).applyMatrix4(m.matrixWorld);
      lowest = Math.min(lowest, p.y);
      highest = Math.max(highest, p.y);
      front = Math.min(front, p.z);
    }
  }
  // The tyres touch the road; the helmet is at a rider's height; the front wheel leads.
  expect(lowest).toBeGreaterThan(-0.03);
  expect(lowest).toBeLessThan(0.03);
  expect(highest).toBeGreaterThan(1.55);
  expect(highest).toBeLessThan(1.85);
  expect(front).toBeLessThan(-0.8);
  // The jersey's colour is the caller's.
  const blue = riderModel({ kit: 0x2244cc });
  expect(parts(blue.group).some((m) => (m.material as unknown as { color: { getHex(): number } }).color.getHex() === 0x2244cc)).toBe(true);
});

it("poses the legs and the wheels: half a turn swaps the feet, the wheels roll with the road", () => {
  const model = riderModel();
  const wheels = model.group.children.filter((c) => c.children.length === 4);
  expect(wheels.length).toBe(2);
  // A wheel of 0.34 m rolls a radian every 0.34 m, its top going forward (−z).
  model.pose(0, 0.34);
  expect(wheels[0].rotation.x).toBeCloseTo(-1, 6);
  expect(wheels[1].rotation.x).toBeCloseTo(-1, 6);

  // The four last tubes of each leg were made last: the right leg's shin is the model's last mesh.
  const meshes = parts(model.group);
  const shins = [meshes[meshes.length - 5], meshes[meshes.length - 1]];
  const where = () => shins.map((s) => s.position.clone());
  model.pose(0, 0);
  const top = where();
  // The left foot (x < 0) is down while the right is up.
  expect(top[0].x).toBeLessThan(0);
  expect(top[1].x).toBeGreaterThan(0);
  expect(top[1].y).toBeGreaterThan(top[0].y + 0.2);
  model.pose(Math.PI, 0);
  const half = where();
  expect(half[0].y).toBeCloseTo(top[1].y, 6);
  expect(half[1].y).toBeCloseTo(top[0].y, 6);
  expect(half[0].z).toBeCloseTo(top[1].z, 6);
  // A whole turn brings them back.
  model.pose(2 * Math.PI, 0);
  expect(where()[1].distanceTo(top[1])).toBeLessThan(1e-6);
  // A shin is as long as a shin.
  expect(shins[1].scale.y).toBeCloseTo(SHIN, 5);
});

it("makes a ghost that is seen through and casts no shadow, and lets go of what it made", () => {
  const ghost = riderModel({ ghost: true });
  const meshes = parts(ghost.group);
  expect(meshes.some((m) => m.castShadow)).toBe(false);
  const material = meshes[0].material as { transparent: boolean; opacity: number; depthWrite: boolean };
  expect(material.transparent).toBe(true);
  expect(material.opacity).toBeLessThan(1);
  expect(material.depthWrite).toBe(false);
  const solid = parts(riderModel().group)[0].material as { transparent: boolean; opacity: number; depthWrite: boolean };
  expect(solid.transparent).toBe(false);
  expect(solid.opacity).toBe(1);
  expect(solid.depthWrite).toBe(true);

  let freed = 0;
  const seen = new Set<unknown>();
  for (const m of meshes) {
    for (const thing of [m.geometry, m.material as { addEventListener: (type: string, f: () => void) => void }]) {
      if (seen.has(thing)) continue;
      seen.add(thing);
      thing.addEventListener("dispose", () => freed++);
    }
  }
  ghost.dispose();
  // Four shapes and four materials, every one of them in use.
  expect(seen.size).toBe(8);
  expect(freed).toBe(8);
});

/** East 100 m, a hairpin to the left of `radius` through `degrees`, then 100 m on; the whole climbing `grade`. */
function hairpin(radius: number, degrees: number, grade: number) {
  const flat: [number, number][] = [];
  for (let x = 0; x <= 100; x += 2.5) flat.push([x, 0]);
  const sweep = (degrees * Math.PI) / 180;
  const steps = Math.ceil((radius * sweep) / 1.5);
  for (let i = 1; i <= steps; i++) {
    const a = (i / steps) * sweep;
    flat.push([100 + radius * Math.sin(a), -radius + radius * Math.cos(a)]);
  }
  const [ex, ez] = flat[flat.length - 1];
  for (let s = 2.5; s <= 100; s += 2.5) flat.push([ex + s * Math.cos(sweep), ez - s * Math.sin(sweep)]);
  let d = 0;
  const line = flat.map(([x, z], i): [number, number, number] => {
    if (i > 0) d += Math.hypot(x - flat[i - 1][0], z - flat[i - 1][1]);
    return [x, z, 100 + d * grade];
  });
  return { road: layRoad(course(line), f), apex: 100 + (radius * sweep) / 2 };
}

it("reads a hairpin as one turn to its own side, and its climb as the road's, not the chord's", () => {
  for (const [radius, degrees] of [[4, 220], [6, 180], [8, 180]] as const) {
    const { road, apex } = hairpin(radius, degrees, 0.08);
    for (let off = -14; off <= 14; off += 1) {
      // To the left all the way round: never a lean out of the turn.
      expect(roadBend(road, apex + off)).toBeGreaterThan(0);
      expect(bankFor(6, roadBend(road, apex + off))).toBeGreaterThan(0);
      // 8 %, give or take one.
      const grade = Math.tan(roadPitch(road, apex + off));
      expect(grade).toBeGreaterThan(0.07);
      expect(grade).toBeLessThan(0.09);
    }
    // The whole turn is there: the bend over the stretch, summed, is the hairpin's sweep.
    let turned = 0;
    for (let d = apex - 40; d <= apex + 40; d += 1) turned += roadBend(road, d);
    expect(turned).toBeGreaterThan(((degrees - 25) * Math.PI) / 180);
    expect(turned).toBeLessThan(((degrees + 25) * Math.PI) / 180);
  }
});

it("reads nothing of a road past its ends, and half a stretch at them", () => {
  const up = layRoad(course([[0, 0, 100], [400, 0, 140]]), f);
  expect(roadBend(up, 5000)).toBe(0);
  expect(roadPitch(up, 5000)).toBe(0);
  expect(roadPitch(up, -5000)).toBe(0);
  expect(roadPitch(up, 0)).toBeCloseTo(Math.atan(0.1), 3);
  expect(roadPitch(up, 400)).toBeCloseTo(Math.atan(0.1), 3);
});

it("lets no rider lean further than some 35 degrees", () => {
  expect((MAX_BANK * 180) / Math.PI).toBeGreaterThan(30);
  expect((MAX_BANK * 180) / Math.PI).toBeLessThan(40);
});
