// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { BufferGeometry, Color, Mesh, Vector3, type MeshLambertMaterial } from "three";
import { expect, it } from "vitest";
import { builtModels, glb } from "../../../test/glb";
import { CRANK, SHIN, THIGH, kneeAt, pedalAt, type Side } from "./rider";
import { KIT, MEASURES, PAINT, PARTS, ankleAt, footPitch, modelledRider, readRider, type RiderShapes } from "./riderParts";

const far = (a: Side, b: Side) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const built = async () => readRider(await builtModels("rider.glb"));
const part = (model: { group: { getObjectByName(name: string): unknown } }, name: string) => model.group.getObjectByName(name) as Mesh;
/** Where a point of a part is on the bike. */
const on = (mesh: Mesh, x: number, y: number, z: number) => {
  mesh.updateMatrix();
  return new Vector3(x, y, z).applyMatrix4(mesh.matrix);
};
/** The colours of a shape's corners, each once, as hex. */
const hues = (shape: BufferGeometry) => {
  const color = shape.getAttribute("color");
  const seen = new Set<string>();
  for (let i = 0; i < color.count; i++) seen.add(new Color(color.getX(i), color.getY(i), color.getZ(i)).getHexString());
  return seen;
};

it("is measured as the asset build measures it: one bike, one leg, in both (#470)", () => {
  const script = readFileSync("assets/world/rider.py", "utf8");
  const said = (name: string): number | number[] => {
    const line = new RegExp(`^${name}(?:: Side)? = (.+)$`, "m").exec(script);
    if (!line) throw new Error(`the build has no ${name}`);
    const numbers = line[1].replace("WHEEL", String(MEASURES.WHEEL)).match(/-?\d+(?:\.\d+)?/g)!.map(Number);
    return line[1].startsWith("(") ? numbers : numbers[0];
  };
  expect(Object.keys(MEASURES).length).toBe(11);
  for (const [name, value] of Object.entries(MEASURES)) expect([name, said(name)]).toEqual([name, value]);
  // The foot's ankling too.
  expect(script).toContain("return 0.3 + 0.17 * math.cos(crank - 3.9)");
  expect(footPitch(3.9)).toBeCloseTo(0.47, 9);
  expect(footPitch(3.9 + Math.PI)).toBeCloseTo(0.13, 9);
  // And the parts it makes are the parts read.
  expect(/^PARTS = \[(.+)\]$/m.exec(script)![1].split(", ").sort()).toEqual([...PARTS].sort());
});

it("puts the ankle behind the pedal's axle and above, and turns it about the axle as the toe points down (#470)", () => {
  expect(ankleAt([0.1, 0.3], 0)).toEqual([0, 0.4]);
  // The toe down a quarter turn: the ankle is over the axle's front, as far from it.
  const turned = ankleAt([0.1, 0.3], Math.PI / 2);
  expect(turned[0]).toBeCloseTo(0.2, 9);
  expect(turned[1]).toBeCloseTo(0.4, 9);
  // The toe points down all the way round, most on the way up behind.
  for (let a = 0; a < 2 * Math.PI; a += 0.1) {
    expect(footPitch(a)).toBeGreaterThan(0.1);
    expect(footPitch(a)).toBeLessThan(0.5);
    expect(far(ankleAt(pedalAt(a), footPitch(a)), pedalAt(a))).toBeCloseTo(Math.hypot(0.1, 0.1), 9);
  }
  expect(footPitch(1.5 * Math.PI)).toBeGreaterThan(footPitch(0.5 * Math.PI) + 0.2);
});

it("reaches every pedal with a bent leg: nearly straight at the bottom, folded at the top (#470)", () => {
  let least = Infinity;
  let most = 0;
  for (let a = 0; a < 2 * Math.PI; a += 0.05) {
    const reach = far(MEASURES.HIP, ankleAt(pedalAt(a), footPitch(a)));
    least = Math.min(least, reach);
    most = Math.max(most, reach);
  }
  const bend = (reach: number) => (Math.acos((THIGH * THIGH + SHIN * SHIN - reach * reach) / (2 * THIGH * SHIN)) * 180) / Math.PI;
  // A fitted rider's knee: some 140° at the bottom of the stroke, some 70° at the top.
  expect(bend(most)).toBeGreaterThan(130);
  expect(bend(most)).toBeLessThan(150);
  expect(bend(least)).toBeGreaterThan(62);
  expect(bend(least)).toBeLessThan(80);
});

it("reads the rider's parts as built: each with a normal and a colour of four parts at every corner (#470)", async () => {
  const shapes = await built();
  expect(Object.keys(shapes).sort()).toEqual([...PARTS].sort());
  let triangles = 0;
  for (const name of PARTS) {
    const shape = shapes[name];
    const corners = shape.getAttribute("position").count;
    expect(shape.getAttribute("normal").count).toBe(corners);
    expect(shape.getAttribute("color").count).toBe(corners);
    expect(shape.getAttribute("color").itemSize).toBe(4);
    triangles += shape.index!.count / 3;
  }
  // A rider one looks at all ride long, and one: some ten thousand triangles, and four thousand more for
  // the rims, cut fine where the name stands on them.
  expect(triangles).toBeGreaterThan(8000);
  expect(triangles).toBeLessThan(16000);
  const box = (name: (typeof PARTS)[number]) => {
    shapes[name].computeBoundingBox();
    return shapes[name].boundingBox!;
  };
  // The bike stands on nothing of its own: its wheels are apart from it. It reaches from the rear axle to the front.
  expect(box("bike").min.z).toBeLessThan(-0.55);
  expect(box("bike").max.z).toBeGreaterThan(0.5);
  expect(Math.abs(box("bike").min.x + box("bike").max.x)).toBeLessThan(0.03);
  // A wheel about its axle, as big as the measure says; the cranks about the bracket, an arm up and one down.
  expect(box("wheel").max.y).toBeCloseTo(MEASURES.WHEEL, 2);
  expect(box("wheel").min.y).toBeCloseTo(-MEASURES.WHEEL, 2);
  expect(box("wheel").max.z).toBeCloseTo(MEASURES.WHEEL, 2);
  expect(box("cranks").max.y).toBeGreaterThan(CRANK);
  expect(box("cranks").min.y).toBeLessThan(-CRANK);
  // A thigh and a shin hang from their joints, as long as the leg's bones.
  expect(box("thigh").max.y).toBeLessThan(0.1);
  expect(box("thigh").min.y).toBeLessThan(-THIGH);
  expect(box("thigh").min.y).toBeGreaterThan(-THIGH - 0.07);
  expect(box("shin").min.y).toBeLessThan(-SHIN);
  expect(box("shin").min.y).toBeGreaterThan(-SHIN - 0.05);
  // A shoe lies flat, its toe forward (−z) of the ankle, its sole on the pedal: a little over the axle.
  expect(box("foot").min.z).toBeLessThan(-0.17);
  expect(box("foot").max.z).toBeLessThan(0.1);
  expect(box("foot").min.y).toBeGreaterThan(-MEASURES.ANKLE[1] - 0.01);
  expect(box("foot").min.y).toBeLessThan(-MEASURES.ANKLE[1] + 0.03);
  // The right arm of the cranks is the one up: its far end is the pedal's axle at the top of the turn.
  const corners = (name: (typeof PARTS)[number]) => {
    const at = shapes[name].getAttribute("position");
    return Array.from({ length: at.count }, (_, i) => new Vector3(at.getX(i), at.getY(i), at.getZ(i)));
  };
  const arm = corners("cranks").filter((p) => p.x > 0.07);
  const tip = arm.reduce((a, b) => (b.y > a.y ? b : a));
  expect(tip.y).toBeGreaterThan(CRANK);
  expect(tip.y).toBeLessThan(CRANK + 0.02);
  expect(Math.abs(tip.z)).toBeLessThan(0.02);
  expect(Math.min(...arm.map((p) => p.y))).toBeGreaterThan(-0.03);
  expect(Math.max(...corners("cranks").filter((p) => p.x < -0.07).map((p) => p.y))).toBeLessThan(0.03);
  // The ring is on the right, where the bike has its chain and cogs; nothing as wide is on the left.
  const wide = corners("cranks").filter((p) => Math.hypot(p.y, p.z) > 0.09 && Math.abs(p.z) > 0.03);
  expect(wide.length).toBeGreaterThan(20);
  expect(wide.every((p) => p.x > 0.04 && p.x < 0.06)).toBe(true);
  // Under the rear axle there is the mech alone.
  const mech = corners("bike").filter((p) => p.y < 0.3 && p.z > 0.42);
  expect(mech.length).toBeGreaterThan(20);
  expect(mech.every((p) => p.x > 0.03 && p.x < 0.08)).toBe(true);
  // The right pedal's axle reaches in, toward its crank.
  expect(Math.min(...corners("pedal").map((p) => p.x))).toBeLessThan(-0.035);
  expect(Math.max(...corners("pedal").map((p) => p.x))).toBeLessThan(0.03);
  // The body is over the saddle: the head the highest of it, ahead of the hips.
  expect(box("rider").max.y).toBeGreaterThan(1.65);
  expect(box("rider").max.y).toBeLessThan(1.8);
  expect(box("rider").min.y).toBeGreaterThan(0.9);
  for (const shape of Object.values(shapes)) shape.dispose();
});

it("will not read a file that is none, or that lacks a part or what a part is drawn by (#470)", async () => {
  await expect(readRider(new Uint8Array([1, 2, 3]).buffer)).rejects.toThrow();
  const corner = { position: [0, 0, 0, 1, 0, 0, 0, 0, -1], normal: [0, 1, 0, 0, 1, 0, 0, 1, 0], color: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1] };
  const all = PARTS.map((name) => ({ name, ...corner }));
  const plain = await readRider(glb(all));
  expect(Object.keys(plain).length).toBe(8);
  // A file whose corners are not shared has no index, and neither has what is drawn of it.
  expect(plain.bike.index).toBeNull();
  const drawn = modelledRider(plain);
  expect((drawn.group.getObjectByName("bike") as Mesh).geometry.index).toBeNull();
  expect((drawn.group.getObjectByName("bike") as Mesh).geometry.getAttribute("position").count).toBe(3);
  drawn.dispose();
  await expect(readRider(glb(all.filter((m) => m.name !== "shin" && m.name !== "foot")))).rejects.toThrow("the rider's file lacks shin, foot");
  await expect(readRider(glb(all.map((m) => (m.name === "wheel" ? { ...m, normal: undefined } : m))))).rejects.toThrow("the rider's file lacks wheel");
  await expect(readRider(glb(all.map((m) => (m.name === "bike" ? { ...m, color: undefined } : m))))).rejects.toThrow("the rider's file lacks bike");
});

it("puts the parts together: two wheels, the cranks, a leg a side, the left one the right one mirrored (#470)", async () => {
  const shapes = await built();
  const model = modelledRider(shapes);
  expect(model.group.name).toBe("rider");
  const names = model.group.children.map((c) => c.name);
  expect(names.sort()).toEqual(["bike", "body", "cranks", "foot-left", "foot-right", "pedal-left", "pedal-right", "shin-left", "shin-right", "thigh-left", "thigh-right", "wheel-front", "wheel-rear"]);
  // One material for it all, and a shape a kind of part: the two wheels share theirs, the two legs theirs.
  const meshes = model.group.children as Mesh[];
  expect(new Set(meshes.map((m) => m.material)).size).toBe(1);
  expect(new Set(meshes.map((m) => m.geometry)).size).toBe(8);
  expect((meshes[0].material as MeshLambertMaterial).vertexColors).toBe(true);
  expect(meshes.every((m) => m.castShadow)).toBe(true);
  expect(part(model, "wheel-rear").geometry).toBe(part(model, "wheel-front").geometry);
  expect(part(model, "wheel-rear").position.toArray()).toEqual([0, 0.34, 0.5]);
  expect(part(model, "wheel-front").position.toArray()).toEqual([0, 0.34, -0.52]);
  expect(part(model, "cranks").position.toArray()).toEqual([0, 0.29, 0.06]);
  for (const kind of ["pedal", "thigh", "shin", "foot"]) {
    expect(part(model, `${kind}-left`).geometry).toBe(part(model, `${kind}-right`).geometry);
    expect(part(model, `${kind}-left`).scale.x).toBe(-1);
    expect(part(model, `${kind}-right`).scale.x).toBe(1);
    expect(part(model, `${kind}-left`).position.x).toBeLessThan(0);
    expect(part(model, `${kind}-right`).position.x).toBeGreaterThan(0);
  }
  // The shapes read are not the shapes drawn: the caller may let go of its own.
  for (const name of PARTS) expect(meshes.some((m) => m.geometry === shapes[name])).toBe(false);
  model.dispose();
});

it("moves the legs with the cranks: every joint where the bones meet, the foot on its pedal, all the way round (#470)", async () => {
  const model = modelledRider(await built());
  const { HIP, HIP_OUT, PEDAL_OUT, BRACKET } = MEASURES;
  for (let crank = 0; crank < 2 * Math.PI; crank += 0.3) {
    model.pose(crank, 0);
    // The right arm of the cranks is at the right pedal's axle.
    const arm = on(part(model, "cranks"), 0, CRANK, 0);
    const axle = pedalAt(crank);
    expect(arm.y).toBeCloseTo(axle[1], 6);
    expect(-arm.z).toBeCloseTo(axle[0], 6);
    for (const [side, which] of [[1, "right"], [-1, "left"]] as const) {
      const angle = side > 0 ? crank : crank + Math.PI;
      const pedal = pedalAt(angle);
      const ankle = ankleAt(pedal, footPitch(angle));
      const knee = kneeAt(HIP, ankle);
      const thigh = part(model, `thigh-${which}`);
      const shin = part(model, `shin-${which}`);
      const foot = part(model, `foot-${which}`);
      expect(thigh.position.toArray()).toEqual([side * HIP_OUT, HIP[1], -HIP[0]]);
      // The thigh's far end, as long as it hangs: the knee, where the shin begins. It slants out to the pedal's line.
      const slant = Math.hypot(THIGH, PEDAL_OUT - HIP_OUT);
      expect(on(thigh, 0, -slant, 0).distanceTo(shin.position)).toBeLessThan(1e-6);
      expect(shin.position.x).toBeCloseTo(side * PEDAL_OUT, 9);
      expect(shin.position.y).toBeCloseTo(knee[1], 9);
      expect(-shin.position.z).toBeCloseTo(knee[0], 9);
      // The shin's far end is the ankle, where the foot turns.
      expect(on(shin, 0, -SHIN, 0).distanceTo(foot.position)).toBeLessThan(1e-6);
      expect(foot.position.y).toBeCloseTo(ankle[1], 9);
      // The foot's point over the axle is over the axle, whatever its pitch; so is the pedal.
      const ball = on(foot, 0, -MEASURES.ANKLE[1], MEASURES.ANKLE[0]);
      expect(ball.y).toBeCloseTo(pedal[1], 6);
      expect(-ball.z).toBeCloseTo(pedal[0], 6);
      expect(part(model, `pedal-${which}`).position.toArray()).toEqual([side * PEDAL_OUT, pedal[1], -pedal[0]]);
      expect(part(model, `pedal-${which}`).rotation.x).toBe(foot.rotation.x);
      // The toe points down, and forward: to −z.
      const toe = on(foot, 0, 0, -0.1);
      expect(toe.y).toBeLessThan(foot.position.y);
      expect(toe.z).toBeLessThan(foot.position.z);
      // A knee is ahead of the line from hip to ankle, never behind.
      expect(knee[0]).toBeGreaterThan(Math.min(HIP[0], ankle[0]));
    }
  }
  // Half a turn swaps the feet; the wheels roll with the road, their tops forward.
  model.pose(0, 0.34);
  const up = part(model, "foot-right").position.clone();
  expect(up.y).toBeGreaterThan(part(model, "foot-left").position.y + 0.25);
  expect(part(model, "wheel-rear").rotation.x).toBeCloseTo(-1, 6);
  expect(part(model, "wheel-front").rotation.x).toBeCloseTo(-1, 6);
  model.pose(Math.PI, 0);
  expect(part(model, "foot-left").position.y).toBeCloseTo(up.y, 9);
  expect(part(model, "foot-left").position.z).toBeCloseTo(up.z, 9);
  expect(part(model, "foot-left").position.x).toBeCloseTo(-up.x, 9);
  expect(part(model, "cranks").position.toArray()).toEqual([0, BRACKET[1], -BRACKET[0]]);
  expect(part(model, "cranks").rotation.x).toBeCloseTo(-Math.PI, 9);
  expect(part(model, "wheel-rear").rotation.x).toBeCloseTo(0, 9);
  model.dispose();
});

it("paints the kit and the frame in the look's colours, and leaves the rest as modelled (#470)", async () => {
  const shapes = await built();
  const hex = (color: number) => new Color(color).getHexString();
  const usual = modelledRider(shapes);
  // The jersey is the kit's colour, the frame the paint's; white as the file has them.
  expect(hues(part(usual, "body").geometry).has(hex(KIT))).toBe(true);
  expect(hues(part(usual, "bike").geometry).has(hex(PAINT))).toBe(true);
  expect(hues(shapes.rider).has("ffffff")).toBe(true);
  expect(hues(part(usual, "body").geometry).has("ffffff")).toBe(false);
  const mine = modelledRider(shapes, { kit: 0x2040c0, frame: 0xc0c020 });
  const body = hues(part(mine, "body").geometry);
  const bike = hues(part(mine, "bike").geometry);
  expect(body.has(hex(0x2040c0))).toBe(true);
  expect(body.has(hex(KIT))).toBe(false);
  expect(bike.has(hex(0xc0c020))).toBe(true);
  expect(bike.has(hex(PAINT))).toBe(false);
  // The bottle on the frame is the kit's; the frame's paint is on nothing the rider wears.
  expect(bike.has(hex(0x2040c0))).toBe(true);
  expect(body.has(hex(0xc0c020))).toBe(false);
  // A trim is the kit's colour, darker: the same hue, less of each part.
  const kit = new Color(0x2040c0);
  const trim = [...hues(part(mine, "thigh-right").geometry)].map((h) => new Color(`#${h}`)).find((c) => c.b > 0.05 && c.b < kit.b * 0.9 && Math.abs(c.r / c.b - kit.r / kit.b) < 0.02);
  expect(trim).toBeDefined();
  // What is no one's to paint is drawn as the file has it, corner for corner: skin, the bibs, the tyres.
  // And a painted corner is the file's own colour times the look's, part by part.
  const drawn: [(typeof PARTS)[number], string][] = [["bike", "bike"], ["rider", "body"], ["wheel", "wheel-rear"], ["cranks", "cranks"], ["pedal", "pedal-left"], ["thigh", "thigh-right"], ["shin", "shin-left"], ["foot", "foot-right"]];
  const tints = { kit: new Color(0x2040c0), frame: new Color(0xc0c020) };
  const counted = { own: 0, kit: 0, frame: 0 };
  for (const [name, as] of drawn) {
    const from = shapes[name].getAttribute("color");
    const to = part(mine, as).geometry.getAttribute("color");
    expect(to.count).toBe(from.count);
    for (let i = 0; i < from.count; i++) {
      const whose = from.getW(i) > 0.9 ? "own" : from.getW(i) > 0.45 ? "kit" : "frame";
      counted[whose]++;
      const tint = whose === "own" ? new Color(1, 1, 1) : tints[whose];
      expect(to.getX(i)).toBeCloseTo(from.getX(i) * tint.r, 6);
      expect(to.getY(i)).toBeCloseTo(from.getY(i) * tint.g, 6);
      expect(to.getZ(i)).toBeCloseTo(from.getZ(i) * tint.b, 6);
    }
    // The drawn shape is the read one's, and shares nothing with it: either may be let go of.
    for (const what of ["position", "normal"]) {
      expect(part(mine, as).geometry.getAttribute(what)).not.toBe(shapes[name].getAttribute(what));
      expect(part(mine, as).geometry.getAttribute(what).array).toEqual(shapes[name].getAttribute(what).array);
    }
    expect(part(mine, as).geometry.index).not.toBe(shapes[name].index);
    expect(part(mine, as).geometry.index!.array).toEqual(shapes[name].index!.array);
  }
  expect(counted.own).toBeGreaterThan(3000);
  expect(counted.kit).toBeGreaterThan(300);
  expect(counted.frame).toBeGreaterThan(300);
  // A colour of three parts is the model's own.
  const three = new BufferGeometry();
  three.copy(shapes.pedal);
  const flat = new Float32Array(shapes.pedal.getAttribute("position").count * 3).fill(0.5);
  three.setAttribute("color", new (shapes.pedal.getAttribute("position").constructor as new (a: Float32Array, n: number) => never)(flat, 3));
  const odd = modelledRider({ ...shapes, pedal: three } as RiderShapes, { kit: 0xff0000, frame: 0x00ff00 });
  expect([...hues(part(odd, "pedal-right").geometry)]).toEqual([new Color(0.5, 0.5, 0.5).getHexString()]);
  for (const model of [usual, mine, odd]) model.dispose();
});

it("makes a ghost that is seen through and casts no shadow, and lets go of what it drew and no more (#470)", async () => {
  const shapes = await built();
  const ghost = modelledRider(shapes, { ghost: true });
  const meshes = ghost.group.children as Mesh[];
  expect(meshes.some((m) => m.castShadow)).toBe(false);
  const material = meshes[0].material as MeshLambertMaterial;
  expect([material.transparent, material.depthWrite]).toEqual([true, false]);
  expect(material.opacity).toBeLessThan(1);
  const solid = (modelledRider(shapes).group.children[0] as Mesh).material as MeshLambertMaterial;
  expect([solid.transparent, solid.depthWrite, solid.opacity]).toEqual([false, true, 1]);

  let freed = 0;
  let read = 0;
  const drawn = new Set<{ addEventListener(type: "dispose", f: () => void): void }>([material, ...meshes.map((m) => m.geometry)]);
  for (const thing of drawn) thing.addEventListener("dispose", () => freed++);
  for (const shape of Object.values(shapes)) shape.addEventListener("dispose", () => read++);
  ghost.dispose();
  // Eight shapes and the material; the shapes read are the caller's still.
  expect(drawn.size).toBe(9);
  expect(freed).toBe(9);
  expect(read).toBe(0);
});

/** A shape's corners: where each is (across, angle round the axle from the top and forward, how far in
 * from the tyre's tread) and its colour. */
const corners = (shape: BufferGeometry) => {
  const at = shape.getAttribute("position");
  const color = shape.getAttribute("color");
  return Array.from({ length: at.count }, (_, i) => {
    const p = new Vector3(at.getX(i), at.getY(i), at.getZ(i));
    return { x: p.x, a: Math.atan2(-p.z, p.y), r: Math.hypot(p.y, p.z), d: MEASURES.WHEEL - Math.hypot(p.y, p.z), rgb: [color.getX(i), color.getY(i), color.getZ(i)] };
  });
};
const white = (c: { rgb: number[] }) => c.rgb.every((v) => v > 0.8);
const dark = (c: { rgb: number[] }) => c.rgb.every((v) => v < 0.05);

it("draws the wheel's spokes, hubs and the cranks black, and nothing of them bare metal (#497)", async () => {
  const shapes = await built();
  expect(corners(shapes.wheel).every((c) => dark(c) || white(c))).toBe(true);
  expect(corners(shapes.cranks).every(dark)).toBe(true);
});

it("makes the rim 55 mm deep, its bed under the tyre, its spokes reaching into it (#497)", async () => {
  const shapes = await built();
  // The tyre is rubber, a shade darker than the carbon.
  const rim = corners(shapes.wheel).filter((c) => c.r > 0.2 && !(c.rgb[0] < 0.028));
  // Its inner edge 76 mm in from the tread; nothing of it outside the tyre's middle.
  expect(Math.max(...rim.map((c) => c.d))).toBeCloseTo(0.076, 4);
  expect(Math.min(...rim.map((c) => c.d))).toBeGreaterThan(0.015);
  // A bed under the tyre, inside it: so that no light shows between the two.
  expect(rim.some((c) => Math.abs(c.x) < 0.005 && c.d < 0.024)).toBe(true);
  // No spoke stops short of the rim.
  expect(rim.filter((c) => c.d > 0.077).length).toBe(0);
  expect(rim.filter((c) => c.d > 0.07 && c.d < 0.0755 && Math.abs(c.x) < 0.003).length).toBeGreaterThanOrEqual(20);
});

it("writes the name white on both walls of the rim, top and bottom, read rightly from either side (#497)", async () => {
  const shapes = await built();
  const all = corners(shapes.wheel);
  const name = all.filter(white);
  // A little of the wheel, on its walls alone: under the hook, over the inner edge, within 20° of the top or bottom.
  expect(name.length / all.length).toBeGreaterThan(0.1);
  expect(name.length / all.length).toBeLessThan(0.4);
  for (const c of name) {
    expect(Math.abs(c.x)).toBeGreaterThan(0.005);
    expect(c.d).toBeGreaterThan(0.026);
    expect(c.d).toBeLessThan(0.067);
    expect(Math.min(Math.abs(c.a), Math.PI - Math.abs(c.a))).toBeLessThan(0.35);
  }
  const near = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b))) < 1e-4;
  const has = (x: number, a: number, d: number) => name.some((c) => Math.abs(c.x - x) < 1e-4 && near(c.a, a) && Math.abs(c.d - d) < 1e-4);
  // On the left wall the name runs the other way round the wheel, so that it reads from that side too;
  // at the bottom it is as at the top, half a turn on.
  for (const c of name) {
    expect(has(-c.x, -c.a, c.d)).toBe(true);
    expect(has(c.x, c.a + Math.PI, c.d)).toBe(true);
  }
  // From the right, at the top, it reads forward with its top to the tyre: the S first, behind, and the S's
  // first column has its lowest dot and not its top one.
  const top = name.filter((c) => c.x > 0 && Math.abs(c.a) < 0.35);
  const first = Math.min(...top.map((c) => c.a));
  const column = top.filter((c) => near(c.a, first));
  expect(column.some((c) => c.d > 0.06)).toBe(true);
  expect(column.some((c) => c.d < 0.03)).toBe(false);
  // Bold: along each line between the rows of dots, a stroke is two dots wide at least.
  const lines = new Map<number, number[]>();
  for (const c of top) lines.set(Math.round(c.d * 1e4), [...(lines.get(Math.round(c.d * 1e4)) ?? []), c.a]);
  for (const angles of lines.values()) {
    const seen = [...new Set(angles.map((a) => Math.round(a * 1e5)))].sort((p, q) => p - q).map((a) => a / 1e5);
    const gaps = seen.slice(1).map((a, i) => a - seen[i]);
    const dot = Math.min(...gaps);
    let from = seen[0];
    for (let i = 1; i <= seen.length; i++) {
      if (i === seen.length || seen[i] - seen[i - 1] > dot * 1.5) {
        expect(seen[i - 1] - from).toBeGreaterThan(dot * 1.9);
        from = seen[i];
      }
    }
  }
});
