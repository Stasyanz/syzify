import { Bone, BufferAttribute, BufferGeometry, Color, Group, Matrix4, Mesh, MeshLambertMaterial, Quaternion, Skeleton, SkinnedMesh, Vector3, type Object3D } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { CRANK, SHIN, THIGH, kneeAt, pedalAt, type RiderLook, type RiderModel, type Side } from "./rider";

// The rider as the asset build models it (#470): a road bike in parts
// (assets/world/rider.py makes them, each about the joint it turns at), put
// together and moved here, and a rider in kit on it: one body on a skeleton
// (#562), whose bones are turned here. The figure of a few shapes in
// rider.ts stands in until the file is read, and where it is not.

/** The parts the file holds, by their names in it. */
export const PARTS = ["bike", "wheel", "cranks", "pedal", "body"] as const;
export type Part = (typeof PARTS)[number];
/** The bones of the body's skeleton that are turned with the cranks, a leg's: each has `_R` or `_L` after
 * its name. */
export const LEG_BONES = ["thigh", "shin", "foot"] as const;
/** And an arm's, turned as the rider stands out of the saddle (#562), with the hips' and the neck's. */
export const ARM_BONES = ["upper_arm", "forearm", "hand"] as const;
/** A part's shape as the file has it: a normal and a colour of four parts at every corner; the body's has the
 * bones each corner follows too. And the body's skeleton at rest, with nothing drawn on it, and its bones'
 * names in the order the body's corners number them. */
export type RiderShapes = Record<Part, BufferGeometry> & { skeleton: Object3D; joints: string[] };

/** What the model is measured by: the asset build has the same, and a test
 * holds the two together. A point is metres forward of the bike's middle, and up. */
export const MEASURES = {
  WHEEL: 0.34,
  REAR: [-0.5, 0.34],
  FRONT: [0.52, 0.34],
  BRACKET: [-0.06, 0.29],
  HIP: [-0.23, 1.1],
  CRANK,
  THIGH,
  SHIN,
  /** The pedals and the hips, metres to each side. */
  PEDAL_OUT: 0.12,
  HIP_OUT: 0.113,
  /** The ankle from the pedal's axle when the foot lies flat: the ball of
   * the foot is over the axle, the ankle behind it and above. */
  ANKLE: [-0.1, 0.1],
  /** The legs are modelled, and their bones rest, as the right leg is with
   * the cranks this far on from the top, radians. */
  REST: 1.5,
} as const satisfies Record<string, number | Side>;
const { WHEEL, REAR, FRONT, BRACKET, HIP, PEDAL_OUT, HIP_OUT, ANKLE, REST } = MEASURES;

/** A corner whose colour's fourth part is under these is the frame's paint,
 * or the rider's kit: the model has them white, or grey for a darker trim,
 * and the look gives the colour. */
const PAINT_UNDER = 0.4;
const KIT_UNDER = 0.75;
export const KIT = 0xe07040;
export const PAINT = 0x1d5c63;

/** How far a foot's toe points down, radians, its crank `angle` on from the
 * top: most as the pedal comes up behind, least as it is pushed down ahead. */
export function footPitch(angle: number): number {
  return 0.3 + 0.17 * Math.cos(angle - 3.9);
}

/** Where the ankle is over a pedal's axle, the toe pointing `pitch` down. */
export function ankleAt(pedal: Side, pitch: number): Side {
  const cos = Math.cos(pitch);
  const sin = Math.sin(pitch);
  return [pedal[0] + ANKLE[0] * cos + ANKLE[1] * sin, pedal[1] - ANKLE[0] * sin + ANKLE[1] * cos];
}

/** A leg's bones in a skeleton, by the side's letter; those it lacks are left out, and one that does not
 * hang from the one before it: they are turned in that order, each put by where the last one is. */
function legBones(skeleton: Object3D, side: "R" | "L"): Bone[] {
  const found = LEG_BONES.map((name) => skeleton.getObjectByName(`${name}_${side}`));
  return found.filter((bone, i): bone is Bone => bone instanceof Bone && (i === 0 || bone.parent === found[i - 1]));
}

const SIDES = ["R", "L"] as const;
/** Every bone that is turned here. */
const TURNED_BONES: ReadonlySet<string> = new Set(["pelvis", "spine", "neck", ...SIDES.flatMap((side) => [...LEG_BONES, ...ARM_BONES].map((name) => `${name}_${side}`))]);

/** The bones a skeleton lacks of those turned as the rider stands out of the saddle: the ones that are not
 * there, or do not hang as the pose takes them to. The back and the thighs hang from the hips; the neck and
 * the arms are carried by the back, with no bone that is turned between; an arm's bones hang one from another. */
function stoodLacking(skeleton: Object3D): string[] {
  const bone = (name: string) => {
    const found = skeleton.getObjectByName(name);
    return found instanceof Bone ? found : undefined;
  };
  const hangs = (name: string, from: string) => {
    const hung = bone(name);
    return hung !== undefined && hung.parent === bone(from);
  };
  const carried = (name: string) => {
    for (let over = bone(name)?.parent; over; over = over.parent) if (TURNED_BONES.has(over.name)) return over.name === "spine";
    return false;
  };
  const held: [string, boolean][] = [
    ["pelvis", bone("pelvis") !== undefined],
    ["spine", hangs("spine", "pelvis")],
    ...SIDES.map((side): [string, boolean] => [`thigh_${side}`, hangs(`thigh_${side}`, "pelvis")]),
    ["neck", carried("neck")],
    ...SIDES.flatMap((side): [string, boolean][] => [
      [`upper_arm_${side}`, carried(`upper_arm_${side}`)],
      [`forearm_${side}`, hangs(`forearm_${side}`, `upper_arm_${side}`)],
      [`hand_${side}`, hangs(`hand_${side}`, `forearm_${side}`)],
    ]),
  ];
  return held.filter(([, as]) => !as).map(([name]) => name);
}

/** Read the rider's parts from the bytes of their file (binary glTF).
 * Throws if the file is none, or lacks a part, or a bone the app turns. */
export async function readRider(bytes: ArrayBuffer): Promise<RiderShapes> {
  const gltf = await new GLTFLoader().parseAsync(bytes, "");
  const found = new Map<string, Mesh>();
  gltf.scene.traverse((node: Object3D) => {
    if (node instanceof Mesh) found.set(node.name, node);
  });
  const drawn = (part: Part, by: string[]) => by.every((name) => found.get(part)?.geometry.getAttribute(name));
  const lacking: string[] = PARTS.filter((part) => !drawn(part, ["normal", "color"]));
  const body = found.get("body");
  if (!lacking.includes("body")) {
    if (!(body instanceof SkinnedMesh) || !drawn("body", ["skinIndex", "skinWeight"])) lacking.push("the body's skeleton");
    else {
      for (const side of ["R", "L"] as const) if (legBones(gltf.scene, side).length < LEG_BONES.length) lacking.push(`a bone of the leg ${side}`);
      lacking.push(...stoodLacking(gltf.scene).map((name) => `the bone ${name}`));
    }
  }
  if (lacking.length > 0) {
    for (const mesh of found.values()) mesh.geometry.dispose();
    throw new Error(`the rider's file lacks ${lacking.join(", ")}`);
  }
  // The skeleton is what is left of the file with nothing drawn in it: the bones, as they rest.
  for (const mesh of found.values()) mesh.removeFromParent();
  const joints = (body as SkinnedMesh).skeleton.bones.map((bone) => bone.name);
  return { ...(Object.fromEntries(PARTS.map((part) => [part, found.get(part)!.geometry])) as Record<Part, BufferGeometry>), skeleton: gltf.scene, joints };
}

/** Let go of the shapes read from a file. */
export function letGoOf(shapes: RiderShapes): void {
  for (const part of PARTS) shapes[part].dispose();
}

/** A part's shape in the look's colours: the kit's and the paint's corners
 * tinted, the rest as modelled. Its own shape all through, sharing nothing
 * with the one read: each can be let go of without the other. */
function painted(shape: BufferGeometry, kit: Color, paint: Color): BufferGeometry {
  const from = shape.getAttribute("color");
  const color = new Float32Array(from.count * 3);
  for (let i = 0; i < from.count; i++) {
    const whose = from.itemSize > 3 ? from.getW(i) : 1;
    const tint = whose < PAINT_UNDER ? paint : whose < KIT_UNDER ? kit : null;
    color[i * 3] = from.getX(i) * (tint ? tint.r : 1);
    color[i * 3 + 1] = from.getY(i) * (tint ? tint.g : 1);
    color[i * 3 + 2] = from.getZ(i) * (tint ? tint.b : 1);
  }
  const out = new BufferGeometry();
  out.setAttribute("position", shape.getAttribute("position").clone());
  out.setAttribute("normal", shape.getAttribute("normal").clone());
  out.setAttribute("color", new BufferAttribute(color, 3));
  // The bones a corner follows, of a shape that has a skeleton.
  for (const name of ["skinIndex", "skinWeight"]) {
    const skin = shape.getAttribute(name);
    if (skin) out.setAttribute(name, skin.clone());
  }
  out.setIndex(shape.index ? shape.index.clone() : null);
  return out;
}

/** Out of the saddle (#562): where the hips are then, forward of the bike's
 * middle and up: over the bracket, as high as a leg nearly straight lets them. */
export const HIP_UP: Side = [-0.03, 1.13];
/** The back is this much more upright then, radians; the head less of it,
 * to keep looking down the road. */
export const BACK_UP = 0.1;
/** This much of it the head does not follow. */
export const HEAD_KEPT = 0.7;
/** The hips are this much more upright then, radians: more than the back, which bends forward over them to the bars. */
export const HIPS_UP = 0.15;
/** The hips rise and sink this far with each push on a pedal, metres. */
export const BOB = 0.004;
/** The bike rocks this far to a side under a rider out of the saddle,
 * radians: away from the pedal that is pushed down. */
export const ROCK = 0.05;
/** This much of the rocking the body does not follow: it stays nearly upright over a bike that rocks. */
export const BODY_STAYS = 0.8;
/** The shoulders turn this far about the upright, radians: the one over the pedal pushed down goes back,
 * its arm pulling on the bars, and the other arm reaches. */
export const PULL = 0.08;

/** The sprint (#562): out of the saddle too, but low. Where the hips are then: ahead of the saddle and
 * hardly higher than on it. */
export const HIP_LOW: Side = [-0.1, 1.115];
/** The hips are tipped this much forward then, radians, and the back this much lower over the bars. */
export const HIPS_LOW = -0.1;
export const BACK_LOW = -0.32;
/** The bike is thrown this far to a side under a sprinting rider, radians, and the shoulders turn this far. */
export const ROCK_LOW = 0.085;
export const PULL_LOW = 0.06;
/** The head is this much lower then, radians: the eyes stay on the road ahead, from under the brow. */
export const HEAD_LOW = -0.08;
/** The closed hand, as the model has it on the hoods: where its hollow is from the wrist, forward, up and
 * out, and the way that runs, from the first finger to the last. */
export const FIST = { hollow: [0.0928, -0.0417, -0.0109], runs: [-0.032, -0.0525, 0.03] } as const;
/** The hands are in the drops then: the hollow of each at `at`, `out` to its side, and running `along`.
 * `at` is a finger's thickness past the bar's own middle, the way the hand reaches: the hollow is measured
 * by the fingers' bones, and the bar lies against the palm. `along` is a little steeper than the bar runs
 * there toward its end: the bar lies aslant in a hand whose wrist is straight. */
export const DROPS = { at: [0.523, 0.787], out: 0.21, along: [-0.848, -0.53] } as const;

const RIGHT = new Vector3(1, 0, 0);
const UPRIGHT = new Vector3(0, 1, 0);
const BEHIND = new Vector3(0, 0, 1);
const STILL = new Quaternion();
const held = new Quaternion();
const local = new Matrix4();
const under = new Matrix4();
const turn = new Quaternion();
const from = new Vector3();
const to = new Vector3();
const way = new Vector3();
const aside = new Vector3();

/** A bone that is turned: where and how it rests, in the rider's own
 * space, and how the bone it hangs from rests. */
interface Turned {
  bone: Bone;
  home: Vector3;
  rest: Quaternion;
  scale: Vector3;
  hung: Matrix4;
}

/** Put a bone at `at`, turned by `by` from how it rests: both in the
 * rider's space, in which the bone it hangs from is as `under` has it.
 * `into` takes where the bone then is, for the bone hung from it. */
function turned({ bone, rest, scale }: Turned, under: Matrix4, at: Vector3, by: Quaternion, into: Matrix4): void {
  into.compose(at, turn.copy(by).multiply(rest), scale);
  local.copy(under).invert().multiply(into).decompose(bone.position, bone.quaternion, bone.scale);
}

/** Where a limb of two bones bends, its ends at `a` and `b`: the bones
 * `first` and `second` long, the bend to the side `toward` points to. A
 * limb too short to reach is stretched straight, and no further; one whose
 * ends are at one place is folded, its bend `toward`. */
export function bendAt(into: Vector3, a: Vector3, b: Vector3, first: number, second: number, toward: Vector3): Vector3 {
  way.subVectors(b, a);
  const far = way.length();
  // Ends at one place have no line between them: none is taken, not one of no numbers.
  way.divideScalar(far || 1);
  const reach = Math.min(first + second, Math.max(Math.abs(first - second), far));
  const along = reach > 0 ? (first * first - second * second + reach * reach) / (2 * reach) : 0;
  // `toward`, less what of it lies along the limb.
  aside.copy(toward).addScaledVector(way, -toward.dot(way)).normalize();
  return into.copy(a).addScaledVector(way, along).addScaledVector(aside, Math.sqrt(Math.max(0, first * first - along * along)));
}

/** Which way a limb's bend stands off the line between its ends. */
function bendOff(a: Vector3, bend: Vector3, b: Vector3): Vector3 {
  const line = new Vector3().subVectors(b, a).normalize();
  const off = new Vector3().subVectors(bend, a);
  return off.addScaledVector(line, -off.dot(line)).normalize();
}

/** The side view's point, `out` metres to the rider's right. */
const placed = (into: Vector3, p: Side, out: number) => into.set(out, p[1], -p[0]);

/** The modelled rider on its road bike, out of the parts read. The shapes
 * stay the caller's: the model draws its own, in the look's colours, on a
 * skeleton of its own. */
export function modelledRider(shapes: RiderShapes, { kit = KIT, frame = PAINT, ghost = false }: RiderLook = {}): RiderModel {
  const group = new Group();
  group.name = "rider";
  const material = new MeshLambertMaterial({ vertexColors: true, transparent: ghost, opacity: ghost ? 0.45 : 1, depthWrite: !ghost });
  const tints = [new Color(kit), new Color(frame)] as const;
  const drawn = Object.fromEntries(PARTS.map((part) => [part, painted(shapes[part], ...tints)])) as Record<Part, BufferGeometry>;

  /** A part of the model; `mirrored`, the right one's shape for the left side. */
  const put = (name: string, part: Part, mirrored = false) => {
    const mesh = new Mesh(drawn[part], material);
    mesh.name = name;
    if (mirrored) mesh.scale.x = -1;
    mesh.castShadow = !ghost;
    group.add(mesh);
    return mesh;
  };
  put("bike", "bike");
  // The body, on bones of its own: the file's, as they rest.
  const skeleton = shapes.skeleton.clone();
  skeleton.name = "skeleton";
  group.add(skeleton);
  skeleton.updateMatrixWorld(true);
  // In the file's own order: a corner names its bones by their numbers in it.
  const bones = shapes.joints.map((name) => skeleton.getObjectByName(name) as Bone);
  const body = new SkinnedMesh(drawn.body, material);
  body.name = "body";
  body.castShadow = !ghost;
  // Its legs reach where the shape's own bounds, taken at rest, do not say.
  body.frustumCulled = false;
  group.add(body);
  body.bind(new Skeleton(bones));
  const wheels = ([["wheel-rear", REAR], ["wheel-front", FRONT]] as const).map(([name, axle]) => {
    const wheel = put(name, "wheel");
    wheel.position.set(0, axle[1], -axle[0]);
    return wheel;
  });
  const cranks = put("cranks", "cranks");
  cranks.position.set(0, BRACKET[1], -BRACKET[0]);
  // How the legs rest: the right one's crank `REST` on from the top, and the left one as the right.
  const restPitch = footPitch(REST);
  const restAnkle = ankleAt(pedalAt(REST), restPitch);
  const restKnee = kneeAt(HIP, restAnkle);
  /** A bone as it rests. The skeleton stands in the rider's own space, and has been told where it is. */
  const resting = (bone: Bone): Turned => {
    const joint = { bone, home: new Vector3(), rest: new Quaternion(), scale: new Vector3(), hung: bone.parent!.matrixWorld.clone() };
    bone.matrixWorld.decompose(joint.home, joint.rest, joint.scale);
    return joint;
  };
  const named = (name: string) => resting(skeleton.getObjectByName(name) as Bone);
  // The hips carry the back, the head and the arms' roots: whatever moves the hips moves those as one.
  const hips = named("pelvis");
  const hipsRested = hips.bone.matrixWorld.clone().invert();
  const hipsAt = new Matrix4();
  /** How the hips have moved from their rest. */
  const moved = new Matrix4();
  // The back carries the chest, and that the head and the arms' roots.
  const spine = named("spine");
  const spineRested = spine.bone.matrixWorld.clone().invert();
  const spineAt = new Matrix4();
  /** How the back has moved from its rest. */
  const carried = new Matrix4();
  const lean = new Quaternion();
  const neck = named("neck");
  const arms = (["R", "L"] as const).map((letter) => {
    const [upper, fore, hand] = ARM_BONES.map((name) => named(`${name}_${letter}`));
    const side = letter === "R" ? 1 : -1;
    // In the drops the hand is turned the least that lays its hollow along the bar, and is put where the
    // hollow is then round the bar: the fingers were closed in the model, and are not closed anew.
    const dropsTurn = new Quaternion().setFromUnitVectors(
      new Vector3(side * FIST.runs[2], FIST.runs[1], -FIST.runs[0]).normalize(),
      new Vector3(0, DROPS.along[1], -DROPS.along[0]).normalize(),
    );
    const hollow = new Vector3(side * FIST.hollow[2], FIST.hollow[1], -FIST.hollow[0]).applyQuaternion(dropsTurn);
    return {
      upper,
      fore,
      hand,
      upperRest: new Vector3().subVectors(fore.home, upper.home).normalize(),
      foreRest: new Vector3().subVectors(hand.home, fore.home).normalize(),
      /** The elbow bends to the side it rests on: off the line from the shoulder to the hand. */
      toward: bendOff(upper.home, fore.home, hand.home),
      /** Where the hand is in the drops. */
      drops: new Vector3(side * DROPS.out, DROPS.at[1], -DROPS.at[0]).sub(hollow),
      grip: new Vector3(),
      /** How the hand is turned in the drops, from how it rests on the hoods. */
      dropsTurn,
      shoulder: new Vector3(),
      elbow: new Vector3(),
      upperAt: new Matrix4(),
      foreAt: new Matrix4(),
    };
  });
  const spare = new Matrix4();
  const by = new Quaternion();
  const legs = ([[1, "right", "R"], [-1, "left", "L"]] as const).map(([side, which, letter]) => {
    const [thigh, shin, foot] = legBones(skeleton, letter).map(resting);
    const out = side * PEDAL_OUT;
    return {
      side,
      pedal: put(`pedal-${which}`, "pedal", side < 0),
      thigh,
      shin,
      foot,
      /** The ways the thigh and the shin rest. */
      thighRest: placed(new Vector3(), restKnee, out).sub(placed(from, HIP, side * HIP_OUT)).normalize(),
      shinRest: placed(new Vector3(), restAnkle, out).sub(placed(from, restKnee, out)).normalize(),
      thighAt: new Matrix4(),
      shinAt: new Matrix4(),
      footAt: new Matrix4(),
      by: new Quaternion(),
    };
  });

  const pose = (crank: number, rolled: number, raised = 0, lowered = 0) => {
    // The sprint takes of the climber's stance what it is itself: the two are shares of one rider.
    const low = Math.min(1, Math.max(0, lowered));
    const up = Math.min(1, Math.max(0, raised)) * (1 - low);
    // The top of a wheel that rolls forward goes forward, to −z; so does a crank over the top.
    for (const wheel of wheels) wheel.rotation.x = -rolled / WHEEL;
    cranks.rotation.x = -crank;
    // Out of the saddle the bike rocks under the rider, away from the pedal pushed down (the right one's side
    // comes up as it goes down ahead); the hips are over the bracket, rising and sinking with each push, and
    // the back more upright about them.
    const rock = (up * ROCK + low * ROCK_LOW) * Math.sin(crank);
    group.rotation.z = rock;
    // The body does not go all the way with the bike: it is leant back about the line the wheels stand on.
    const back = -BODY_STAYS * rock;
    const hip: Side = [
      HIP[0] + (HIP_UP[0] - HIP[0]) * up + (HIP_LOW[0] - HIP[0]) * low,
      HIP[1] + (HIP_UP[1] - HIP[1]) * up + (HIP_LOW[1] - HIP[1]) * low - BOB * (up + low) * Math.cos(2 * crank),
    ];
    lean.setFromAxisAngle(BEHIND, back).multiply(by.setFromAxisAngle(RIGHT, HIPS_UP * up + HIPS_LOW * low));
    turned(hips, hips.hung, placed(from, hip, 0).applyAxisAngle(BEHIND, back), lean, hipsAt);
    moved.multiplyMatrices(hipsAt, hipsRested);
    // The shoulders turn over hips that do not: the arm on the side of the pedal pushed down pulls.
    by.setFromAxisAngle(UPRIGHT, -(PULL * up + PULL_LOW * low) * Math.sin(crank))
      .multiply(lean.setFromAxisAngle(BEHIND, back))
      .multiply(turn.setFromAxisAngle(RIGHT, BACK_UP * up + BACK_LOW * low));
    turned(spine, hipsAt, from.copy(spine.home).applyMatrix4(moved), by, spineAt);
    carried.multiplyMatrices(spineAt, spineRested);
    // The head keeps level and looking down the road: the neck takes back all of the bike's rocking, and most
    // of what the back was raised by.
    turned(neck, under.multiplyMatrices(carried, neck.hung), from.copy(neck.home).applyMatrix4(carried), by.setFromAxisAngle(BEHIND, -rock).multiply(turn.setFromAxisAngle(RIGHT, BACK_UP * up * (1 - HEAD_KEPT) + HEAD_LOW * low)), spare);
    for (const arm of arms) {
      // The hand stays on the bars: on the hoods, where it rests, or in the drops for a sprint; the shoulder
      // went with the back; the elbow bends between.
      arm.grip.lerpVectors(arm.hand.home, arm.drops, low);
      arm.shoulder.copy(arm.upper.home).applyMatrix4(carried);
      bendAt(arm.elbow, arm.shoulder, arm.grip, arm.upper.home.distanceTo(arm.fore.home), arm.fore.home.distanceTo(arm.hand.home), arm.toward);
      turned(arm.upper, under.multiplyMatrices(carried, arm.upper.hung), arm.shoulder, by.setFromUnitVectors(arm.upperRest, way.subVectors(arm.elbow, arm.shoulder).normalize()), arm.upperAt);
      turned(arm.fore, arm.upperAt, arm.elbow, by.setFromUnitVectors(arm.foreRest, way.subVectors(arm.grip, arm.elbow).normalize()), arm.foreAt);
      // On the hoods the hand is turned as it rests; in the drops it has come round, and is held so: a hand
      // that went on turning with the forearm would twist on the bar with every push.
      turned(arm.hand, arm.foreAt, arm.grip, held.slerpQuaternions(STILL, arm.dropsTurn, low), spare);
    }
    for (const leg of legs) {
      // The right crank leads; the left is half a turn on.
      const angle = leg.side > 0 ? crank : crank + Math.PI;
      const axle = pedalAt(angle);
      const pitch = footPitch(angle);
      const ankle = ankleAt(axle, pitch);
      const out = leg.side * PEDAL_OUT;
      leg.pedal.position.set(out, axle[1], -axle[0]);
      leg.pedal.rotation.x = -pitch;
      // The thigh from the hip to the knee, the shin from the knee to the ankle, the foot about the ankle:
      // each bone turned from how it rests to where the pedalling has it.
      placed(from, hip, leg.side * HIP_OUT).applyAxisAngle(BEHIND, back);
      // The knee is between a hip that stayed with the body and a foot that went with the bike: half way
      // between them to the side, and there as far from each as its bone is long. Seated, that is the
      // pedal's own plane, and the bones in it as long as the leg is measured.
      const kneeOut = out + (from.x - leg.side * HIP_OUT) / 2;
      const knee = kneeAt(
        [-from.z, from.y],
        ankle,
        Math.sqrt(THIGH * THIGH + (out - leg.side * HIP_OUT) ** 2 - (kneeOut - from.x) ** 2),
        Math.sqrt(SHIN * SHIN - (kneeOut - out) ** 2),
      );
      placed(to, knee, kneeOut);
      turned(leg.thigh, under.multiplyMatrices(moved, leg.thigh.hung), from, leg.by.setFromUnitVectors(leg.thighRest, way.subVectors(to, from).normalize()), leg.thighAt);
      placed(from, ankle, out);
      turned(leg.shin, leg.thighAt, to, leg.by.setFromUnitVectors(leg.shinRest, way.subVectors(from, to).normalize()), leg.shinAt);
      turned(leg.foot, leg.shinAt, from, leg.by.setFromAxisAngle(RIGHT, restPitch - pitch), leg.footAt);
    }
  };
  pose(0, 0);

  return {
    group,
    pose,
    dispose() {
      for (const part of PARTS) drawn[part].dispose();
      material.dispose();
      body.skeleton.dispose();
    },
  };
}
