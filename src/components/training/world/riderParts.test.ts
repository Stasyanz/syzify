// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { Bone, BufferGeometry, Color, Group, Mesh, Quaternion, SkinnedMesh, Vector3, type MeshLambertMaterial, type Object3D } from "three";
import { expect, it, vi } from "vitest";
import { builtModels, glb } from "../../../test/glb";
import { CRANK, SHIN, THIGH, kneeAt, pedalAt, type Side } from "./rider";
import { BACK_LOW, BACK_UP, BOB, BODY_STAYS, DROPS, FIST, HEAD_KEPT, HEAD_LOW, HIPS_LOW, HIPS_UP, HIP_LOW, HIP_UP, KIT, MEASURES, PAINT, PARTS, PULL, PULL_LOW, ROCK, ROCK_LOW, ankleAt, bendAt, footPitch, letGoOf, modelledRider, readRider, type RiderShapes } from "./riderParts";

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
  expect(Object.keys(MEASURES).length).toBe(12);
  for (const [name, value] of Object.entries(MEASURES)) expect([name, said(name)]).toEqual([name, value]);
  // The closed hand too: the build holds its own numbers to the hand it closes.
  const fist = /^FIST = \{"hollow": \((.+?)\), "runs": \((.+?)\)\}$/m.exec(script)!;
  expect(fist.slice(1).map((numbers) => numbers.split(", ").map(Number))).toEqual([[...FIST.hollow], [...FIST.runs]]);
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
  expect(Object.keys(shapes).sort()).toEqual([...PARTS, "joints", "skeleton"].sort());
  let triangles = 0;
  for (const name of PARTS) {
    const shape = shapes[name];
    const corners = shape.getAttribute("position").count;
    expect(shape.getAttribute("normal").count).toBe(corners);
    expect(shape.getAttribute("color").count).toBe(corners);
    expect(shape.getAttribute("color").itemSize).toBe(4);
    triangles += shape.index!.count / 3;
  }
  // A rider one looks at all ride long, and one: a body of some twenty-five thousand triangles, its hands
  // and face among them, the bike's ten thousand, and the rims cut fine where the name stands on them.
  expect(triangles).toBeGreaterThan(8000);
  expect(triangles).toBeLessThan(40000);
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
  // The body is on the bike, whole: the head the highest of it, the feet the lowest, by the pedals; as wide
  // to the left as to the right.
  expect(box("body").max.y).toBeGreaterThan(1.65);
  expect(box("body").max.y).toBeLessThan(1.8);
  expect(box("body").min.y).toBeGreaterThan(0.1);
  expect(box("body").min.y).toBeLessThan(0.4);
  expect(box("body").min.x + box("body").max.x).toBeCloseTo(0, 3);
  letGoOf(shapes);
});

it("reads the body on a skeleton: every corner follows its bones wholly, the legs' bones rest where the legs are drawn (#562)", async () => {
  const shapes = await built();
  const bones: Bone[] = [];
  shapes.skeleton.traverse((node) => {
    if (node instanceof Bone) bones.push(node);
  });
  expect(bones.map((b) => b.name).sort()).toEqual(
    ["chest", "foot_L", "foot_R", "forearm_L", "forearm_R", "hand_L", "hand_R", "head", "neck", "pelvis", "shin_L", "shin_R", "spine", "thigh_L", "thigh_R", "upper_arm_L", "upper_arm_R"],
  );
  // Their names are kept in the order the body's corners number them: every one, once.
  expect([...shapes.joints].sort()).toEqual(bones.map((b) => b.name).sort());
  // Nothing is drawn in the skeleton: the shapes were taken out of it.
  let meshes = 0;
  shapes.skeleton.traverse((node) => {
    if (node instanceof Mesh) meshes++;
  });
  expect(meshes).toBe(0);
  const index = shapes.body.getAttribute("skinIndex");
  const weight = shapes.body.getAttribute("skinWeight");
  expect(index.count).toBe(shapes.body.getAttribute("position").count);
  const followed = new Set<number>();
  for (let i = 0; i < weight.count; i++) {
    const shares = [weight.getX(i), weight.getY(i), weight.getZ(i), weight.getW(i)];
    expect(shares.reduce((a, b) => a + b)).toBeCloseTo(1, 5);
    [index.getX(i), index.getY(i), index.getZ(i), index.getW(i)].forEach((bone, k) => shares[k] > 0 && followed.add(bone));
  }
  // No bone is idle: each has corners of its own.
  expect(followed.size).toBe(17);
  // The legs rest as the right one is with the cranks `REST` on, and the left as the right.
  const { HIP, HIP_OUT, PEDAL_OUT, REST } = MEASURES;
  const ankle = ankleAt(pedalAt(REST), footPitch(REST));
  const knee = kneeAt(HIP, ankle);
  shapes.skeleton.updateMatrixWorld(true);
  const at = (name: string) => new Vector3().setFromMatrixPosition(shapes.skeleton.getObjectByName(name)!.matrixWorld);
  for (const [side, letter] of [[1, "R"], [-1, "L"]] as const) {
    expect(at(`thigh_${letter}`).distanceTo(new Vector3(side * HIP_OUT, HIP[1], -HIP[0]))).toBeLessThan(1e-5);
    expect(at(`shin_${letter}`).distanceTo(new Vector3(side * PEDAL_OUT, knee[1], -knee[0]))).toBeLessThan(1e-5);
    expect(at(`foot_${letter}`).distanceTo(new Vector3(side * PEDAL_OUT, ankle[1], -ankle[0]))).toBeLessThan(1e-5);
  }
  letGoOf(shapes);
});

/** The bytes of the built rider, with names in its file written as others as long: each pair in turn. */
const renamed = async (...pairs: [from: string, to: string][]) => {
  const bytes = new Uint8Array((await builtModels("rider.glb")).slice(0));
  for (const [from, to] of pairs) {
    const at = new TextDecoder("latin1").decode(bytes).indexOf(`"${from}"`);
    expect(at).toBeGreaterThan(0);
    expect(to.length).toBe(from.length);
    bytes.set(new TextEncoder().encode(`"${to}"`), at);
  }
  return bytes.buffer;
};

it("will not read a file that is none, or that lacks a part, what a part is drawn by, or the body's bones (#470, #562)", async () => {
  await expect(readRider(new Uint8Array([1, 2, 3]).buffer)).rejects.toThrow();
  const corner = { position: [0, 0, 0, 1, 0, 0, 0, 0, -1], normal: [0, 1, 0, 0, 1, 0, 0, 1, 0], color: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1] };
  const all = PARTS.map((name) => ({ name, ...corner }));
  await expect(readRider(glb(all.filter((m) => m.name !== "pedal" && m.name !== "body")))).rejects.toThrow("the rider's file lacks pedal, body");
  await expect(readRider(glb(all.map((m) => (m.name === "wheel" ? { ...m, normal: undefined } : m))))).rejects.toThrow("the rider's file lacks wheel");
  await expect(readRider(glb(all.map((m) => (m.name === "bike" ? { ...m, color: undefined } : m))))).rejects.toThrow("the rider's file lacks bike");
  // A body that is a shape and no more has no bones to turn.
  await expect(readRider(glb(all))).rejects.toThrow("the rider's file lacks the body's skeleton");
  // Nor one whose skeleton has not a leg's bone, whichever.
  await expect(readRider(await renamed(["shin_L", "shin_X"]))).rejects.toThrow("the rider's file lacks a bone of the leg L");
  await expect(readRider(await renamed(["foot_R", "foot_X"]))).rejects.toThrow("the rider's file lacks a bone of the leg R");
  // Nor one whose leg's bones do not hang one from another, the thigh's, the shin's, the foot's: here the
  // foot's is named the shin's and the shin's the foot's.
  await expect(readRider(await renamed(["shin_R", "temp_R"], ["foot_R", "shin_R"], ["temp_R", "foot_R"]))).rejects.toThrow("the rider's file lacks a bone of the leg R");
  // The shin's too hangs from its own leg's thigh: here the thighs are named each as the other.
  await expect(readRider(await renamed(["thigh_R", "temp__R"], ["thigh_L", "thigh_R"], ["temp__R", "thigh_L"]))).rejects.toThrow("the rider's file lacks a bone of the leg R");
  // Nor one without a bone that is turned as the rider stands out of the saddle, or whose arm's bones hang from the other arm.
  await expect(readRider(await renamed(["neck", "nape"]))).rejects.toThrow("the rider's file lacks the bone neck");
  // With no back, the neck and the arms are carried by the hips, which are turned and are not the back.
  await expect(readRider(await renamed(["spine", "spinx"]))).rejects.toThrow("the rider's file lacks the bone spine, the bone neck, the bone upper_arm_R, the bone upper_arm_L");
  await expect(readRider(await renamed(["hand_L", "hand_X"]))).rejects.toThrow("the rider's file lacks the bone hand_L");
  // Nor one whose back and thighs hang from what is not the hips, or with nothing turned over the neck and the arms at all.
  await expect(readRider(await renamed(["pelvis", "hipsxx"]))).rejects.toThrow("the rider's file lacks the bone pelvis, the bone spine, the bone thigh_R, the bone thigh_L");
  await expect(readRider(await renamed(["pelvis", "hipsxx"], ["spine", "spinx"]))).rejects.toThrow(
    "the rider's file lacks the bone pelvis, the bone spine, the bone thigh_R, the bone thigh_L, the bone neck, the bone upper_arm_R, the bone upper_arm_L",
  );
  await expect(readRider(await renamed(["forearm_R", "forearm_X"], ["forearm_L", "forearm_R"], ["forearm_X", "forearm_L"]))).rejects.toThrow(
    "the rider's file lacks the bone forearm_R, the bone hand_R, the bone forearm_L, the bone hand_L",
  );
});

it("puts the parts together: two wheels, the cranks, a pedal a side, and the body on a skeleton of its own (#470, #562)", async () => {
  const shapes = await built();
  const model = modelledRider(shapes);
  expect(model.group.name).toBe("rider");
  const names = model.group.children.map((c) => c.name);
  expect(names.sort()).toEqual(["bike", "body", "cranks", "pedal-left", "pedal-right", "skeleton", "wheel-front", "wheel-rear"]);
  // One material for it all, and a shape a kind of part: the two wheels share theirs, the two pedals theirs.
  const meshes = model.group.children.filter((c): c is Mesh => c instanceof Mesh);
  expect(meshes.length).toBe(7);
  expect(new Set(meshes.map((m) => m.material)).size).toBe(1);
  expect(new Set(meshes.map((m) => m.geometry)).size).toBe(5);
  expect((meshes[0].material as MeshLambertMaterial).vertexColors).toBe(true);
  expect(meshes.every((m) => m.castShadow)).toBe(true);
  expect(part(model, "wheel-rear").geometry).toBe(part(model, "wheel-front").geometry);
  expect(part(model, "wheel-rear").position.toArray()).toEqual([0, 0.34, 0.5]);
  expect(part(model, "wheel-front").position.toArray()).toEqual([0, 0.34, -0.52]);
  expect(part(model, "cranks").position.toArray()).toEqual([0, 0.29, 0.06]);
  expect(part(model, "pedal-left").geometry).toBe(part(model, "pedal-right").geometry);
  expect(part(model, "pedal-left").scale.x).toBe(-1);
  expect(part(model, "pedal-right").scale.x).toBe(1);
  expect(part(model, "pedal-left").position.x).toBeLessThan(0);
  expect(part(model, "pedal-right").position.x).toBeGreaterThan(0);
  // The shapes read are not the shapes drawn: the caller may let go of its own.
  for (const name of PARTS) expect(meshes.some((m) => m.geometry === shapes[name])).toBe(false);
  // The body follows bones, all the skeleton's, and they are this rider's: another has its own, and the
  // file's are no one's.
  const body = part(model, "body") as SkinnedMesh;
  expect(body).toBeInstanceOf(SkinnedMesh);
  expect(body.skeleton.bones.length).toBe(17);
  expect(body.frustumCulled).toBe(false);
  const other = modelledRider(shapes);
  const theirs = (part(other, "body") as SkinnedMesh).skeleton.bones;
  expect(body.skeleton.bones.some((bone) => theirs.includes(bone))).toBe(false);
  let read = 0;
  shapes.skeleton.traverse((node) => {
    if (body.skeleton.bones.includes(node as Bone)) read++;
  });
  expect(read).toBe(0);
  // They are in the model, under its skeleton, and numbered as the file numbers them.
  const under: Object3D[] = [];
  model.group.getObjectByName("skeleton")!.traverse((node) => under.push(node));
  expect(body.skeleton.bones.every((bone) => under.includes(bone))).toBe(true);
  expect(body.skeleton.bones.map((bone) => bone.name)).toEqual(shapes.joints);
  model.dispose();
  other.dispose();
});

it("moves the legs with the cranks: every joint where the bones meet, the foot on its pedal, all the way round (#470, #562)", async () => {
  const shapes = await built();
  const model = modelledRider(shapes);
  const body = part(model, "body") as SkinnedMesh;
  const { HIP, HIP_OUT, PEDAL_OUT, BRACKET, REST } = MEASURES;
  const bone = (name: string) => body.skeleton.bones.find((b) => b.name === name)!;
  const where = (name: string) => new Vector3().setFromMatrixPosition(bone(name).matrixWorld);
  const place = (p: Side, out: number) => new Vector3(out, p[1], -p[0]);
  /** The corners that follow one bone alone, some of them: where each is drawn at rest. */
  const own = (name: string) => {
    const index = shapes.body.getAttribute("skinIndex");
    const weight = shapes.body.getAttribute("skinWeight");
    const which = body.skeleton.bones.indexOf(bone(name));
    const all: number[] = [];
    for (let i = 0; i < index.count; i++) if (index.getX(i) === which && weight.getX(i) > 0.9999) all.push(i);
    expect(all.length).toBeGreaterThan(30);
    return all.filter((_, k) => k % 7 === 0);
  };
  const rested = (i: number) => new Vector3().fromBufferAttribute(shapes.body.getAttribute("position"), i);
  const drawn = (i: number) => body.getVertexPosition(i, new Vector3());
  const restPitch = footPitch(REST);
  const restAxle = pedalAt(REST);
  const restAnkle = ankleAt(restAxle, restPitch);
  const restKnee = kneeAt(HIP, restAnkle);
  for (let crank = 0; crank < 2 * Math.PI; crank += 0.3) {
    model.pose(crank, 0);
    model.group.updateMatrixWorld(true);
    // The right arm of the cranks is at the right pedal's axle.
    const arm = on(part(model, "cranks"), 0, CRANK, 0);
    const axle = pedalAt(crank);
    expect(arm.y).toBeCloseTo(axle[1], 6);
    expect(-arm.z).toBeCloseTo(axle[0], 6);
    for (const [side, which, letter] of [[1, "right", "R"], [-1, "left", "L"]] as const) {
      const angle = side > 0 ? crank : crank + Math.PI;
      const pedal = pedalAt(angle);
      const pitch = footPitch(angle);
      const ankle = ankleAt(pedal, pitch);
      const knee = kneeAt(HIP, ankle);
      const out = side * PEDAL_OUT;
      // The thigh's bone turns at the hip, the shin's at the knee, the foot's at the ankle.
      expect(where(`thigh_${letter}`).distanceTo(place(HIP, side * HIP_OUT))).toBeLessThan(1e-6);
      expect(where(`shin_${letter}`).distanceTo(place(knee, out))).toBeLessThan(1e-6);
      expect(where(`foot_${letter}`).distanceTo(place(ankle, out))).toBeLessThan(1e-6);
      // What is the thigh's alone is as far from the hip and from the knee as it is drawn at rest: it
      // turned with its bone, whole. So the shin between the knee and the ankle.
      for (const i of own(`thigh_${letter}`)) {
        expect(drawn(i).distanceTo(place(HIP, side * HIP_OUT))).toBeCloseTo(rested(i).distanceTo(place(HIP, side * HIP_OUT)), 5);
        expect(drawn(i).distanceTo(place(knee, out))).toBeCloseTo(rested(i).distanceTo(place(restKnee, out)), 5);
      }
      for (const i of own(`shin_${letter}`)) {
        expect(drawn(i).distanceTo(place(knee, out))).toBeCloseTo(rested(i).distanceTo(place(restKnee, out)), 5);
        expect(drawn(i).distanceTo(place(ankle, out))).toBeCloseTo(rested(i).distanceTo(place(restAnkle, out)), 5);
        // It turns in the bike's own plane: no corner goes to a side.
        expect(drawn(i).x).toBeCloseTo(rested(i).x, 5);
      }
      // The foot stays on its pedal, whatever its pitch: as far from the axle as it is drawn, and from the ankle.
      for (const i of own(`foot_${letter}`)) {
        expect(drawn(i).distanceTo(place(pedal, out))).toBeCloseTo(rested(i).distanceTo(place(restAxle, out)), 5);
        expect(drawn(i).distanceTo(place(ankle, out))).toBeCloseTo(rested(i).distanceTo(place(restAnkle, out)), 5);
        expect(drawn(i).x).toBeCloseTo(rested(i).x, 5);
      }
      expect(part(model, `pedal-${which}`).position.toArray()).toEqual([out, pedal[1], -pedal[0]]);
      expect(part(model, `pedal-${which}`).rotation.x).toBe(-pitch);
      // The toe points down, and forward: the shoe's foremost corner is under the ankle and ahead of it (−z).
      const toe = own(`foot_${letter}`).map(drawn).reduce((a, b) => (b.z < a.z ? b : a));
      expect(toe.y).toBeLessThan(ankle[1]);
      expect(-toe.z).toBeGreaterThan(ankle[0] + 0.1);
      // A knee is ahead of the line from hip to ankle, never behind.
      expect(knee[0]).toBeGreaterThan(Math.min(HIP[0], ankle[0]));
    }
  }
  // The knee is one skin: a corner that is both bones' lies between where each alone would have it.
  const index = shapes.body.getAttribute("skinIndex");
  const weight = shapes.body.getAttribute("skinWeight");
  const thigh = body.skeleton.bones.indexOf(bone("thigh_R"));
  const shin = body.skeleton.bones.indexOf(bone("shin_R"));
  let shared = 0;
  for (let i = 0; i < index.count; i++) {
    const two = [index.getX(i), index.getY(i)].sort();
    if (two[0] === Math.min(thigh, shin) && two[1] === Math.max(thigh, shin) && weight.getY(i) > 0.1) shared++;
  }
  expect(shared).toBeGreaterThan(30);
  // Half a turn swaps the feet; the wheels roll with the road, their tops forward.
  model.pose(0, 0.34);
  model.group.updateMatrixWorld(true);
  const up = where("foot_R");
  expect(up.y).toBeGreaterThan(where("foot_L").y + 0.25);
  expect(part(model, "wheel-rear").rotation.x).toBeCloseTo(-1, 6);
  expect(part(model, "wheel-front").rotation.x).toBeCloseTo(-1, 6);
  model.pose(Math.PI, 0);
  model.group.updateMatrixWorld(true);
  expect(where("foot_L").y).toBeCloseTo(up.y, 9);
  expect(where("foot_L").z).toBeCloseTo(up.z, 9);
  expect(where("foot_L").x).toBeCloseTo(-up.x, 9);
  expect(part(model, "cranks").position.toArray()).toEqual([0, BRACKET[1], -BRACKET[0]]);
  expect(part(model, "cranks").rotation.x).toBeCloseTo(-Math.PI, 9);
  expect(part(model, "wheel-rear").rotation.x).toBeCloseTo(0, 9);
  // The back, the arms and the head are not turned: they rest, whatever the cranks do.
  for (const name of ["pelvis", "spine", "chest", "neck", "head", "upper_arm_R", "forearm_L", "hand_R"]) {
    const rest = new Vector3().setFromMatrixPosition(shapes.skeleton.getObjectByName(name)!.matrixWorld);
    expect(where(name).distanceTo(rest)).toBeLessThan(1e-6);
  }
  model.dispose();
});

it("moves the legs the same wherever the rider stands: on the road, far from where the world begins, turned and leant (#562)", async () => {
  const shapes = await built();
  const here = modelledRider(shapes);
  const there = modelledRider(shapes);
  const place = new Group();
  place.position.set(1200, 35, -800);
  place.rotation.set(0.1, 2.2, -0.3);
  place.add(there.group);
  const { HIP, PEDAL_OUT } = MEASURES;
  for (const crank of [0, 1.1, 2.7, 4.4]) {
    for (const model of [here, there]) model.pose(crank, 0);
    here.group.updateMatrixWorld(true);
    place.updateMatrixWorld(true);
    for (const model of [here, there]) model.pose(crank + 0.2, 0);
    here.group.updateMatrixWorld(true);
    place.updateMatrixWorld(true);
    // Each bone is where its fellow is, within the rider: the place is not in it.
    const bones = (model: typeof here) => (model.group.getObjectByName("body") as SkinnedMesh).skeleton.bones;
    bones(there).forEach((bone, i) => {
      expect(bone.position.toArray()).toEqual(bones(here)[i].position.toArray());
      expect(bone.quaternion.toArray()).toEqual(bones(here)[i].quaternion.toArray());
    });
    // And in the world the knee is the rider's knee, put where the rider stands.
    const ankle = ankleAt(pedalAt(crank + 0.2), footPitch(crank + 0.2));
    const knee = kneeAt(HIP, ankle);
    const seen = new Vector3().setFromMatrixPosition(there.group.getObjectByName("shin_R")!.matrixWorld);
    expect(seen.distanceTo(new Vector3(PEDAL_OUT, knee[1], -knee[0]).applyMatrix4(there.group.matrixWorld))).toBeLessThan(1e-6);
  }
  here.dispose();
  there.dispose();
});

it("finds where a limb of two bones bends: each bone its own length, the bend to the side asked, a limb too short or too long put straight (#562)", () => {
  const a = new Vector3(0, 1, 0);
  const b = new Vector3(0, 0.4, 0.3);
  const aside = new Vector3(1, 0, 0);
  const bend = bendAt(new Vector3(), a, b, 0.4, 0.5, aside);
  expect(bend.distanceTo(a)).toBeCloseTo(0.4, 9);
  expect(bend.distanceTo(b)).toBeCloseTo(0.5, 9);
  // To the side asked, and to no other: it is in the plane of the limb's ends and that side.
  expect(bend.x).toBeGreaterThan(0.1);
  expect(new Vector3().subVectors(bend, a).dot(new Vector3().subVectors(b, a).cross(aside))).toBeCloseTo(0, 9);
  expect(bendAt(new Vector3(), a, b, 0.4, 0.5, aside.clone().negate()).x).toBeCloseTo(-bend.x, 9);
  // A side that leans along the limb is taken for what of it stands off the limb.
  expect(bendAt(new Vector3(), a, b, 0.4, 0.5, new Vector3(1, -0.6, 0.3)).distanceTo(bend)).toBeLessThan(1e-9);
  // Ends further apart than the bones are long: the bend on the line between them, the first bone's length on.
  const far = new Vector3(0, -1, 0);
  const straight = bendAt(new Vector3(), a, far, 0.4, 0.5, aside);
  expect(straight.distanceTo(new Vector3(0, 0.6, 0))).toBeLessThan(1e-6);
  // Ends nearer than the bones' lengths differ by: folded flat, the bend beyond the far end.
  const near = new Vector3(0, 0.95, 0);
  const folded = bendAt(new Vector3(), a, near, 0.5, 0.4, aside);
  expect(folded.distanceTo(new Vector3(0, 0.5, 0))).toBeLessThan(1e-6);
  // Ends at one place: folded, the bend to the side asked; a place of numbers whatever the bones' lengths.
  expect(bendAt(new Vector3(), a, a.clone(), 0.4, 0.4, aside).distanceTo(new Vector3(0.4, 1, 0))).toBeLessThan(1e-9);
  expect(bendAt(new Vector3(), a, a.clone(), 0.5, 0.4, aside).distanceTo(a)).toBeLessThan(1e-6);
});

it("keeps every bone where the bone it hangs from has it, seated, rising and out of the saddle; and leans each part of the body its own way (#562)", async () => {
  const model = modelledRider(await built());
  const body = part(model, "body") as SkinnedMesh;
  const bone = (name: string) => body.skeleton.bones.find((b) => b.name === name)!;
  // A skeleton does not stretch: whatever the pose, a bone is at the same place in the bone it hangs from.
  // The hips hang from none, and go where the pose has them.
  const hung = body.skeleton.bones.filter((b) => b.parent instanceof Bone);
  expect(hung.length).toBe(body.skeleton.bones.length - 1);
  model.pose(0, 0);
  const rests = hung.map((b) => b.position.clone());
  for (const up of [0, 0.5, 1]) {
    for (let crank = 0; crank < 2 * Math.PI; crank += 0.25) {
      model.pose(crank, 0, up);
      hung.forEach((b, i) => expect(b.position.distanceTo(rests[i]), `${b.name} at ${crank}, ${up}`).toBeLessThan(1e-6));
    }
  }
  /** How a bone is turned, on the road (`null`) or in the rider's own space, which rocks with the bike. */
  const turnedIn = (name: string, space: "road" | "rider") => {
    const whole = bone(name).getWorldQuaternion(new Quaternion());
    return space === "road" ? whole : model.group.getWorldQuaternion(new Quaternion()).invert().multiply(whole);
  };
  const placeIn = (name: string) => model.group.worldToLocal(bone(name).getWorldPosition(new Vector3()));
  model.pose(0, 0);
  model.group.updateMatrixWorld(true);
  const names = ["pelvis", "spine", "head"];
  const seated = Object.fromEntries(names.map((name) => [name, { rider: turnedIn(name, "rider"), road: turnedIn(name, "road") }]));
  const about = (axis: [number, number, number], angle: number) => new Quaternion().setFromAxisAngle(new Vector3(...axis), angle);
  const RIGHT: [number, number, number] = [1, 0, 0];
  const UPRIGHT: [number, number, number] = [0, 1, 0];
  const BEHIND: [number, number, number] = [0, 0, 1];
  for (let crank = 0; crank < 2 * Math.PI; crank += 0.25) {
    model.pose(crank, 0, 1);
    model.group.updateMatrixWorld(true);
    const push = Math.sin(crank);
    const rock = ROCK * push;
    // The body goes only a fifth of the way with the bike: in the bike's space it is leant back by the rest.
    const back = about(BEHIND, -BODY_STAYS * rock);
    // The hips: more upright, by `HIPS_UP`.
    expect(turnedIn("pelvis", "rider").angleTo(back.clone().multiply(about(RIGHT, HIPS_UP)).multiply(seated.pelvis.rider))).toBeLessThan(1e-3);
    // The back: more upright by `BACK_UP`, less than the hips; and its shoulders turned, the one over the pedal pushed down going back.
    expect(turnedIn("spine", "rider").angleTo(about(UPRIGHT, -PULL * push).multiply(back).multiply(about(RIGHT, BACK_UP)).multiply(seated.spine.rider))).toBeLessThan(1e-3);
    // The head, on the road: level whatever the bike leans, and raised by what the neck lets through of the back's rise.
    expect(turnedIn("head", "road").angleTo(about(RIGHT, BACK_UP * (1 - HEAD_KEPT)).multiply(seated.head.road))).toBeLessThan(1e-3);
    // And the same in plain sight. How each has turned on the road from how it sat:
    const since = (name: string) => turnedIn(name, "road").multiply(seated[name].road.clone().invert());
    // the hips' own right has risen with the bike by a fifth of its rocking, and no more;
    expect(new Vector3(1, 0, 0).applyQuaternion(since("pelvis")).y).toBeCloseTo(Math.sin((1 - BODY_STAYS) * rock), 4);
    // what was upright in the hips leans back, further than what was upright in the back does;
    const risen = (name: string) => -new Vector3(0, 1, 0).applyQuaternion(about(BEHIND, -rock).multiply(turnedIn(name, "road")).multiply(seated[name].road.clone().invert())).z;
    expect(risen("pelvis")).toBeCloseTo(-Math.sin(HIPS_UP), 2);
    expect(risen("spine")).toBeLessThan(0);
    expect(risen("spine")).toBeGreaterThan(risen("pelvis"));
    // the head looks a little higher, not lower;
    expect(new Vector3(0, 0, -1).applyQuaternion(since("head")).y).toBeCloseTo(Math.sin(BACK_UP * (1 - HEAD_KEPT)), 4);
    // and the right shoulder is behind the left as the right pedal is pushed down, ahead of it as the left is.
    const ahead = placeIn("upper_arm_L").z - placeIn("upper_arm_R").z;
    if (Math.abs(push) > 0.3) expect(ahead * Math.sign(push)).toBeLessThan(-0.005);
  }
  // Further out of the saddle than out of it there is nothing, nor further into it than seated.
  const all = () => body.skeleton.bones.map((b) => [b.position.clone(), b.quaternion.clone()] as const);
  model.pose(1, 0, 1);
  const out = all();
  model.pose(1, 0, 0);
  const sat = all();
  model.pose(1, 0, 2.5);
  all().forEach(([at, how], i) => expect(at.distanceTo(out[i][0]) + how.angleTo(out[i][1])).toBeLessThan(1e-3));
  expect(model.group.rotation.z).toBeCloseTo(ROCK * Math.sin(1), 12);
  model.pose(1, 0, -3);
  all().forEach(([at, how], i) => expect(at.distanceTo(sat[i][0]) + how.angleTo(sat[i][1])).toBeLessThan(1e-3));
  // And the two are not one pose.
  expect(Math.max(...out.map(([at], i) => at.distanceTo(sat[i][0])))).toBeGreaterThan(0.01);
  expect(Math.abs(model.group.rotation.z)).toBe(0);
  model.dispose();
});

it("stands the rider out of the saddle: the hips over the bracket, the hands kept on the bars, the feet on the pedals, the bike rocked under a head kept level (#562)", async () => {
  const shapes = await built();
  const model = modelledRider(shapes);
  const body = part(model, "body") as SkinnedMesh;
  const { HIP, HIP_OUT, PEDAL_OUT } = MEASURES;
  const bone = (name: string) => body.skeleton.bones.find((b) => b.name === name)!;
  /** Where a bone is, and how it is turned, in the rider's own space: the bike's, that rocks. */
  const inRider = (name: string) => {
    const at = new Vector3();
    const turned = new Quaternion();
    model.group.matrixWorld.clone().invert().multiply(bone(name).matrixWorld).decompose(at, turned, new Vector3());
    return { at, turned };
  };
  const place = (p: Side, out: number) => new Vector3(out, p[1], -p[0]);
  model.pose(0, 0);
  model.group.updateMatrixWorld(true);
  const names = ["pelvis", "spine", "chest", "neck", "head", ...["R", "L"].flatMap((s) => [`upper_arm_${s}`, `forearm_${s}`, `hand_${s}`])];
  const seated = Object.fromEntries(names.map((name) => [name, inRider(name)]));
  const long = (a: string, b: string) => seated[a].at.distanceTo(seated[b].at);
  const elbows: number[] = [];
  for (let crank = 0; crank < 2 * Math.PI; crank += 0.25) {
    model.pose(crank, 0, 1);
    model.group.updateMatrixWorld(true);
    // The bike rocks away from the pedal pushed down: the right one goes down ahead in the turn's first half.
    expect(model.group.rotation.z).toBeCloseTo(ROCK * Math.sin(crank), 9);
    // The hips' bone is turned about the point between the hips, which is over the bracket and a little
    // higher than the saddle had it; it rises and sinks twice a turn.
    const hips = inRider("pelvis");
    const lifted = hips.at.clone().sub(seated.pelvis.at);
    expect(-lifted.z).toBeGreaterThan(HIP_UP[0] - HIP[0] - 0.05);
    expect(-lifted.z).toBeLessThan(HIP_UP[0] - HIP[0] + 0.05);
    expect(lifted.y).toBeGreaterThan(0);
    // The hips stand more upright than the back, and the back than it was.
    const upright = (name: string) => 2 * Math.acos(Math.min(1, Math.abs(seated[name].turned.clone().invert().multiply(inRider(name).turned).w)));
    expect(upright("pelvis")).toBeGreaterThan(HIPS_UP - 0.08);
    expect(upright("pelvis")).toBeLessThan(HIPS_UP + 0.08);
    expect(upright("spine")).toBeLessThan(BACK_UP + PULL + 0.08);
    for (const [side, letter] of [[1, "R"], [-1, "L"]] as const) {
      // The hands are where they were, on the bars, and turned as they were.
      const hand = inRider(`hand_${letter}`);
      expect(hand.at.distanceTo(seated[`hand_${letter}`].at)).toBeLessThan(1e-6);
      expect(hand.turned.angleTo(seated[`hand_${letter}`].turned)).toBeLessThan(1e-3);
      // The arm's bones are as long as they are drawn, and the elbow is bent: never put straight.
      const shoulder = inRider(`upper_arm_${letter}`).at;
      const elbow = inRider(`forearm_${letter}`).at;
      const upper = long(`upper_arm_${letter}`, `forearm_${letter}`);
      const fore = long(`forearm_${letter}`, `hand_${letter}`);
      expect(shoulder.distanceTo(elbow)).toBeCloseTo(upper, 6);
      expect(elbow.distanceTo(hand.at)).toBeCloseTo(fore, 6);
      const reach = shoulder.distanceTo(hand.at) / (upper + fore);
      expect(reach).toBeLessThan(0.99);
      expect(reach).toBeGreaterThan(0.85);
      if (letter === "R") elbows.push(reach);
      // It bends to the side it is drawn bent to: out and down, not forward.
      const rest = seated[`forearm_${letter}`].at.clone().sub(seated[`upper_arm_${letter}`].at.clone().lerp(seated[`hand_${letter}`].at, 0.5));
      expect(elbow.clone().sub(shoulder.clone().lerp(hand.at, 0.5)).dot(rest)).toBeGreaterThan(0);
      // The shoulder went with the back: forward of where the saddle had it.
      expect(-shoulder.z).toBeGreaterThan(-seated[`upper_arm_${letter}`].at.z + 0.05);
      // The feet are on their pedals still, and the thighs hang from hips that stayed with the body.
      const angle = side > 0 ? crank : crank + Math.PI;
      const ankle = ankleAt(pedalAt(angle), footPitch(angle));
      expect(inRider(`foot_${letter}`).at.distanceTo(place(ankle, side * PEDAL_OUT))).toBeLessThan(1e-6);
      const thigh = inRider(`thigh_${letter}`).at;
      expect(thigh.distanceTo(hips.at)).toBeLessThan(HIP_OUT + 0.08);
      expect(Math.sign(thigh.x - hips.at.x)).toBe(side);
    }
    // The head is level on the road whatever the bike leans: its bone's own right is the road's right.
    const right = new Vector3(1, 0, 0).applyQuaternion(bone("head").getWorldQuaternion(new Quaternion()));
    const was = new Vector3(1, 0, 0).applyQuaternion(seated.head.turned);
    expect(right.y).toBeCloseTo(was.y, 6);
    expect(right.z).toBeCloseTo(was.z, 6);
  }
  // The arms pull in turn: the right one is bent most and least at different places of the turn.
  expect(Math.max(...elbows) - Math.min(...elbows)).toBeGreaterThan(0.01);
  // Half out of the saddle the hips are half way, and the bike rocks half as far; seated again, all is as it was.
  model.pose(Math.PI / 2, 0, 0.5);
  model.group.updateMatrixWorld(true);
  expect(model.group.rotation.z).toBeCloseTo(ROCK / 2, 9);
  const half = inRider("pelvis").at.clone().sub(seated.pelvis.at);
  expect(-half.z).toBeGreaterThan((HIP_UP[0] - HIP[0]) / 2 - 0.04);
  expect(-half.z).toBeLessThan((HIP_UP[0] - HIP[0]) / 2 + 0.04);
  model.pose(0, 0);
  model.group.updateMatrixWorld(true);
  expect(Math.abs(model.group.rotation.z)).toBe(0);
  for (const name of names) {
    expect(inRider(name).at.distanceTo(seated[name].at)).toBeLessThan(1e-6);
    expect(inRider(name).turned.angleTo(seated[name].turned)).toBeLessThan(1e-3);
  }
  model.dispose();
});

it("sprints: out of the saddle and low over the bars, the hands in the drops, the bike thrown further; and the sprint takes the climber's stance over (#562)", async () => {
  const model = modelledRider(await built());
  const body = part(model, "body") as SkinnedMesh;
  const { HIP, PEDAL_OUT } = MEASURES;
  const bone = (name: string) => body.skeleton.bones.find((b) => b.name === name)!;
  const hung = body.skeleton.bones.filter((b) => b.parent instanceof Bone);
  model.pose(0, 0);
  const rests = hung.map((b) => b.position.clone());
  // No bone leaves the bone it hangs from, on the way into the sprint or in it, or between it and the climber's stance.
  for (const [up, low] of [[0, 0.5], [0, 1], [1, 0.5]]) {
    for (let crank = 0; crank < 2 * Math.PI; crank += 0.25) {
      model.pose(crank, 0, up, low);
      hung.forEach((b, i) => expect(b.position.distanceTo(rests[i]), `${b.name} at ${crank}, ${up}, ${low}`).toBeLessThan(1e-6));
    }
  }
  const road = (name: string) => bone(name).getWorldQuaternion(new Quaternion());
  const inRider = (name: string) => {
    const at = new Vector3();
    const turned = new Quaternion();
    model.group.matrixWorld.clone().invert().multiply(bone(name).matrixWorld).decompose(at, turned, new Vector3());
    return { at, turned };
  };
  model.pose(0, 0);
  model.group.updateMatrixWorld(true);
  const names = ["pelvis", "spine", "head", ...["R", "L"].flatMap((s) => [`upper_arm_${s}`, `forearm_${s}`, `hand_${s}`])];
  const seated = Object.fromEntries(names.map((name) => [name, { ...inRider(name), road: road(name) }]));
  const about = (axis: [number, number, number], angle: number) => new Quaternion().setFromAxisAngle(new Vector3(...axis), angle);
  const RIGHT: [number, number, number] = [1, 0, 0];
  const grips: Record<string, Quaternion> = {};
  for (let crank = 0; crank < 2 * Math.PI; crank += 0.25) {
    model.pose(crank, 0, 0, 1);
    model.group.updateMatrixWorld(true);
    const push = Math.sin(crank);
    // The bike is thrown further than a climber rocks it.
    expect(ROCK_LOW).toBeGreaterThan(ROCK);
    expect(model.group.rotation.z).toBeCloseTo(ROCK_LOW * push, 9);
    const back = about([0, 0, 1], -BODY_STAYS * ROCK_LOW * push);
    // The hips: off the saddle and forward of it, hardly higher; tipped forward.
    const hips = inRider("pelvis");
    const moved = hips.at.clone().sub(seated.pelvis.at);
    expect(-moved.z).toBeGreaterThan(HIP_LOW[0] - HIP[0] - 0.03);
    expect(-moved.z).toBeLessThan(HIP_LOW[0] - HIP[0] + 0.03);
    expect(moved.y).toBeGreaterThan(HIP_LOW[1] - HIP[1] - 0.03);
    expect(moved.y).toBeLessThan(HIP_LOW[1] - HIP[1] + 0.03);
    // With neither pedal pushed they are at their lowest, and that is over the saddle, not on it.
    if (crank === 0) expect(moved.y).toBeCloseTo(HIP_LOW[1] - HIP[1] - BOB, 4);
    expect(HIP_LOW[1] - BOB).toBeGreaterThan(HIP[1] + 0.01);
    expect(hips.turned.angleTo(back.clone().multiply(about(RIGHT, HIPS_LOW)).multiply(seated.pelvis.turned))).toBeLessThan(1e-3);
    // The back: lower over the bars, its shoulders turning with the pedal pushed down.
    expect(inRider("spine").turned.angleTo(about([0, 1, 0], -PULL_LOW * push).multiply(back).multiply(about(RIGHT, BACK_LOW)).multiply(seated.spine.turned))).toBeLessThan(1e-3);
    // The head, on the road: level, and a little lower, not higher.
    expect(road("head").angleTo(about(RIGHT, HEAD_LOW).multiply(seated.head.road))).toBeLessThan(1e-3);
    expect(new Vector3(0, 0, -1).applyQuaternion(road("head").multiply(seated.head.road.clone().invert())).y).toBeCloseTo(Math.sin(HEAD_LOW), 4);
    for (const [side, letter] of [[1, "R"], [-1, "L"]] as const) {
      // The hands are in the drops: the wrists under where the hoods had them.
      const hand = inRider(`hand_${letter}`);
      const was = seated[`hand_${letter}`];
      expect(hand.at.y).toBeLessThan(was.at.y - 0.08);
      // Each has come round from how it lay on the hoods, and is held so on the bar: it does not twist
      // there as the arm over it works.
      const round = hand.turned.clone().multiply(was.turned.clone().invert());
      expect(hand.turned.angleTo(was.turned)).toBeGreaterThan(0.2);
      grips[letter] ??= hand.turned.clone();
      expect(hand.turned.angleTo(grips[letter])).toBeLessThan(1e-3);
      // The closed hand's hollow is where the drops are held, and runs as the hand holds them.
      const fist = (of: readonly [number, number, number]) => new Vector3(side * of[2], of[1], -of[0]);
      expect(fist(FIST.hollow).applyQuaternion(round).add(hand.at).distanceTo(new Vector3(side * DROPS.out, DROPS.at[1], -DROPS.at[0]))).toBeLessThan(1e-6);
      expect(fist(FIST.runs).applyQuaternion(round).angleTo(new Vector3(0, DROPS.along[1], -DROPS.along[0]))).toBeLessThan(1e-3);
      // The bar is there, to either hand: the middle of the eight points that go round it nearest the
      // hollow is in the hand's own line, and a finger's thickness back from the hollow, to the palm.
      const held = new Vector3(side * DROPS.out, DROPS.at[1], -DROPS.at[0]);
      const drawn = part(model, "bike").geometry.getAttribute("position");
      const points = new Map(Array.from({ length: drawn.count }, (_, i) => new Vector3().fromBufferAttribute(drawn, i)).map((p) => [p.toArray().join(), p]));
      const ring = [...points.values()].sort((a, b) => a.distanceTo(held) - b.distanceTo(held)).slice(0, 8);
      const off = held.clone().sub(ring.reduce((sum, p) => sum.add(p), new Vector3()).divideScalar(8));
      expect(Math.abs(off.x)).toBeLessThan(0.004);
      const past = off.dot(new Vector3(0, DROPS.along[0], DROPS.along[1]).normalize());
      expect(past).toBeGreaterThan(0.007);
      expect(past).toBeLessThan(0.015);
      // The wrist is not broken: the hand goes on as the forearm comes, within thirty-five degrees.
      const forearm = hand.at.clone().sub(inRider(`forearm_${letter}`).at);
      expect(fist(FIST.hollow).applyQuaternion(round).angleTo(forearm)).toBeLessThan(0.6);
      // The shoulders are down with the back, the elbows bent.
      const shoulder = inRider(`upper_arm_${letter}`).at;
      expect(shoulder.y).toBeLessThan(seated[`upper_arm_${letter}`].at.y - 0.05);
      const long = seated[`upper_arm_${letter}`].at.distanceTo(seated[`forearm_${letter}`].at) + seated[`forearm_${letter}`].at.distanceTo(was.at);
      expect(shoulder.distanceTo(hand.at) / long).toBeLessThan(0.97);
      expect(shoulder.distanceTo(hand.at) / long).toBeGreaterThan(0.6);
      // The feet are on their pedals.
      const angle = side > 0 ? crank : crank + Math.PI;
      const ankle = ankleAt(pedalAt(angle), footPitch(angle));
      expect(inRider(`foot_${letter}`).at.distanceTo(new Vector3(side * PEDAL_OUT, ankle[1], -ankle[0]))).toBeLessThan(1e-6);
    }
  }
  // The hips rise and sink with each push as a climber's do: highest as a pedal goes down ahead.
  const hipsHigh = (crank: number) => {
    model.pose(crank, 0, 0, 1);
    model.group.updateMatrixWorld(true);
    return inRider("pelvis").at.y;
  };
  expect(hipsHigh(Math.PI / 2) - hipsHigh(0)).toBeGreaterThan(0.003);
  // Half way into the sprint the hands are half way down, and half way round.
  model.pose(1, 0, 0, 0.5);
  model.group.updateMatrixWorld(true);
  const halfWay = inRider("hand_R").at.clone();
  const halfRound = inRider("hand_R").turned.clone();
  model.pose(1, 0, 0, 1);
  model.group.updateMatrixWorld(true);
  expect(halfWay.distanceTo(inRider("hand_R").at.clone().lerp(seated.hand_R.at, 0.5))).toBeLessThan(1e-6);
  expect(halfRound.angleTo(inRider("hand_R").turned.clone().slerp(seated.hand_R.turned, 0.5))).toBeLessThan(1e-3);
  // A sprint is all of the rider: the climber's stance has what the sprint leaves of them.
  const all = () => [model.group.rotation.z, ...body.skeleton.bones.flatMap((b) => [...b.position.toArray(), ...b.quaternion.toArray()])];
  const same = (a: number[], b: number[]) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], 6));
  model.pose(1, 0, 0, 1);
  const sprint = all();
  model.pose(1, 0, 1, 1);
  same(all(), sprint);
  model.pose(1, 0, 1, 0.5);
  expect(model.group.rotation.z).toBeCloseTo(((ROCK + ROCK_LOW) / 2) * Math.sin(1), 9);
  // Further into a sprint than in it there is nothing, nor less of one than none.
  model.pose(1, 0, 0, 3);
  same(all(), sprint);
  model.pose(1, 0, 0);
  const sat = all();
  model.pose(1, 0, 0, -2);
  same(all(), sat);
  expect(Math.max(...sprint.map((v, i) => Math.abs(v - sat[i])))).toBeGreaterThan(0.01);
  model.dispose();
});

it("joins the legs and the trunk in one skin: every corner of it follows a bone, and none is torn from those beside it when the rider stands (#562)", async () => {
  const shapes = await built();
  const weight = shapes.body.getAttribute("skinWeight");
  for (let i = 0; i < weight.count; i++) expect(weight.getX(i) + weight.getY(i) + weight.getZ(i) + weight.getW(i)).toBeCloseTo(1, 4);
  const model = modelledRider(shapes);
  const body = part(model, "body") as SkinnedMesh;
  const drawn = (i: number) => body.getVertexPosition(i, new Vector3());
  const rested = (i: number) => new Vector3().fromBufferAttribute(shapes.body.getAttribute("position"), i);
  const index = shapes.body.index!;
  for (const crank of [0.4, 2.2, 4.1, 5.6]) {
    model.pose(crank, 0, 1);
    model.group.updateMatrixWorld(true);
    let longest = 0;
    for (let k = 0; k < index.count; k += 3) {
      for (const [a, b] of [[0, 1], [1, 2], [2, 0]]) {
        const i = index.getX(k + a);
        const j = index.getX(k + b);
        longest = Math.max(longest, drawn(i).distanceTo(drawn(j)) - rested(i).distanceTo(rested(j)));
      }
    }
    // An edge of the skin grows by no more than a few centimetres: a corner left behind by its bones would
    // draw its edges out by the hips' whole way.
    expect(longest).toBeLessThan(0.06);
  }
  model.dispose();
});

it("numbers the bones as the file numbers them, not as they are come upon in the skeleton (#562)", async () => {
  const shapes = await built();
  // The same body with its bones numbered the other way round: the last the first, in the names and at every corner.
  const last = shapes.joints.length - 1;
  const round = shapes.body.clone();
  const index = round.getAttribute("skinIndex");
  for (let i = 0; i < index.count; i++) index.setXYZW(i, last - index.getX(i), last - index.getY(i), last - index.getZ(i), last - index.getW(i));
  const usual = modelledRider(shapes);
  const other = modelledRider({ ...shapes, body: round, joints: [...shapes.joints].reverse() });
  const skinned = (model: typeof usual) => model.group.getObjectByName("body") as SkinnedMesh;
  expect(skinned(other).skeleton.bones.map((bone) => bone.name)).toEqual([...shapes.joints].reverse());
  for (const model of [usual, other]) {
    model.pose(2.1, 0);
    model.group.updateMatrixWorld(true);
  }
  // It is drawn the same: every corner follows the bones it followed.
  for (let i = 0; i < index.count; i += 23) expect(skinned(other).getVertexPosition(i, new Vector3()).distanceTo(skinned(usual).getVertexPosition(i, new Vector3()))).toBeLessThan(1e-6);
  round.dispose();
  usual.dispose();
  other.dispose();
});

it("paints the kit and the frame in the look's colours, and leaves the rest as modelled (#470)", async () => {
  const shapes = await built();
  const hex = (color: number) => new Color(color).getHexString();
  const usual = modelledRider(shapes);
  // The jersey is the kit's colour, the frame the paint's; white as the file has them.
  expect(hues(part(usual, "body").geometry).has(hex(KIT))).toBe(true);
  expect(hues(part(usual, "bike").geometry).has(hex(PAINT))).toBe(true);
  expect(hues(shapes.body).has("ffffff")).toBe(true);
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
  const trim = [...body].map((h) => new Color(`#${h}`)).find((c) => c.b > 0.05 && c.b < kit.b * 0.9 && Math.abs(c.r / c.b - kit.r / kit.b) < 0.02);
  expect(trim).toBeDefined();
  // What is no one's to paint is drawn as the file has it, corner for corner: skin, the bibs, the tyres.
  // And a painted corner is the file's own colour times the look's, part by part.
  const drawn: [(typeof PARTS)[number], string][] = [["bike", "bike"], ["body", "body"], ["wheel", "wheel-rear"], ["cranks", "cranks"], ["pedal", "pedal-left"]];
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
  // The bones a corner follows are the body's alone, and drawn with it.
  for (const what of ["skinIndex", "skinWeight"]) {
    expect(part(mine, "body").geometry.getAttribute(what)).not.toBe(shapes.body.getAttribute(what));
    expect(part(mine, "body").geometry.getAttribute(what).array).toEqual(shapes.body.getAttribute(what).array);
    expect(part(mine, "bike").geometry.getAttribute(what)).toBeUndefined();
  }
  expect(counted.own).toBeGreaterThan(3000);
  expect(counted.kit).toBeGreaterThan(300);
  expect(counted.frame).toBeGreaterThan(300);
  // A colour of three parts is the model's own.
  const three = new BufferGeometry();
  three.copy(shapes.pedal);
  const flat = new Float32Array(shapes.pedal.getAttribute("position").count * 3).fill(0.5);
  three.setAttribute("color", new (shapes.pedal.getAttribute("position").constructor as new (a: Float32Array, n: number) => never)(flat, 3));
  // And a shape whose corners are not shared has no index, and neither has what is drawn of it.
  const apart = shapes.bike.toNonIndexed();
  const odd = modelledRider({ ...shapes, pedal: three, bike: apart } as RiderShapes, { kit: 0xff0000, frame: 0x00ff00 });
  expect([...hues(part(odd, "pedal-right").geometry)]).toEqual([new Color(0.5, 0.5, 0.5).getHexString()]);
  expect(part(odd, "bike").geometry.index).toBeNull();
  expect(part(odd, "bike").geometry.getAttribute("position").count).toBe(apart.getAttribute("position").count);
  for (const model of [usual, mine, odd]) model.dispose();
});

it("makes a ghost that is seen through and casts no shadow, and lets go of what it drew and no more (#470)", async () => {
  const shapes = await built();
  const ghost = modelledRider(shapes, { ghost: true });
  const meshes = ghost.group.children.filter((c): c is Mesh => c instanceof Mesh);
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
  for (const name of PARTS) shapes[name].addEventListener("dispose", () => read++);
  const bones = vi.spyOn((part(ghost, "body") as SkinnedMesh).skeleton, "dispose");
  ghost.dispose();
  // Five shapes and the material, and what the skeleton holds; the shapes read are the caller's still.
  expect(drawn.size).toBe(6);
  expect(freed).toBe(6);
  expect(bones).toHaveBeenCalledTimes(1);
  expect(read).toBe(0);
  // Until the caller lets go of them, every one.
  letGoOf(shapes);
  expect(read).toBe(5);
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
