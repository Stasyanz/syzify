import { Bone, BufferAttribute, BufferGeometry, Color, Group, Matrix4, Mesh, MeshLambertMaterial, Quaternion, Skeleton, SkinnedMesh, Vector3, type Object3D } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { CRANK, SHIN, THIGH, kneeAt, pedalAt, type RiderLook, type RiderModel, type Side } from "./rider";

// The rider as the asset build models it (#470): a road bike in parts
// (assets/world/rider.py makes them, each about the joint it turns at), put
// together and moved here, and a rider in kit on it: one body on a skeleton
// (#562), whose legs' bones are turned here. The figure of a few shapes in
// rider.ts stands in until the file is read, and where it is not.

/** The parts the file holds, by their names in it. */
export const PARTS = ["bike", "wheel", "cranks", "pedal", "body"] as const;
export type Part = (typeof PARTS)[number];
/** The bones of the body's skeleton that are turned here, a leg's: each has `_R` or `_L` after its name. The
 * skeleton has more (the back, the arms, the head), which stay as they rest. */
export const LEG_BONES = ["thigh", "shin", "foot"] as const;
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
  HIP_OUT: 0.09,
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

/** Read the rider's parts from the bytes of their file (binary glTF).
 * Throws if the file is none, or lacks a part, or a bone of a leg. */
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
    else for (const side of ["R", "L"] as const) if (legBones(gltf.scene, side).length < LEG_BONES.length) lacking.push(`a bone of the leg ${side}`);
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

const RIGHT = new Vector3(1, 0, 0);
const local = new Matrix4();
const turn = new Quaternion();
const from = new Vector3();
const to = new Vector3();
const way = new Vector3();

/** A bone that is turned: how it rests, in the rider's own space. */
interface Turned {
  bone: Bone;
  rest: Quaternion;
  scale: Vector3;
}

/** Put a bone at `at`, turned by `by` from how it rests: both in the
 * rider's space, in which the bone it hangs from is as `under` has it.
 * `into` takes where the bone then is, for the bone hung from it. */
function turned({ bone, rest, scale }: Turned, under: Matrix4, at: Vector3, by: Quaternion, into: Matrix4): void {
  into.compose(at, turn.copy(by).multiply(rest), scale);
  local.copy(under).invert().multiply(into).decompose(bone.position, bone.quaternion, bone.scale);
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
  const legs = ([[1, "right", "R"], [-1, "left", "L"]] as const).map(([side, which, letter]) => {
    const [thigh, shin, foot] = legBones(skeleton, letter).map((bone): Turned => {
      const rest = new Quaternion();
      const scale = new Vector3();
      // The skeleton stands in the rider's own space, and has been told where it is.
      bone.matrixWorld.decompose(from, rest, scale);
      return { bone, rest, scale };
    });
    const out = side * PEDAL_OUT;
    return {
      side,
      pedal: put(`pedal-${which}`, "pedal", side < 0),
      thigh,
      shin,
      foot,
      /** Where the bone the thigh hangs from is: it is not turned. */
      hips: thigh.bone.parent!.matrixWorld.clone(),
      /** The ways the thigh and the shin rest. */
      thighRest: placed(new Vector3(), restKnee, out).sub(placed(from, HIP, side * HIP_OUT)).normalize(),
      shinRest: placed(new Vector3(), restAnkle, out).sub(placed(from, restKnee, out)).normalize(),
      thighAt: new Matrix4(),
      shinAt: new Matrix4(),
      footAt: new Matrix4(),
      by: new Quaternion(),
    };
  });

  const pose = (crank: number, rolled: number) => {
    // The top of a wheel that rolls forward goes forward, to −z; so does a crank over the top.
    for (const wheel of wheels) wheel.rotation.x = -rolled / WHEEL;
    cranks.rotation.x = -crank;
    for (const leg of legs) {
      // The right crank leads; the left is half a turn on.
      const angle = leg.side > 0 ? crank : crank + Math.PI;
      const axle = pedalAt(angle);
      const pitch = footPitch(angle);
      const ankle = ankleAt(axle, pitch);
      const knee = kneeAt(HIP, ankle);
      const out = leg.side * PEDAL_OUT;
      leg.pedal.position.set(out, axle[1], -axle[0]);
      leg.pedal.rotation.x = -pitch;
      // The thigh from the hip to the knee, the shin from the knee to the ankle, the foot about the ankle:
      // each bone turned from how it rests to where the pedalling has it.
      placed(from, HIP, leg.side * HIP_OUT);
      placed(to, knee, out);
      turned(leg.thigh, leg.hips, from, leg.by.setFromUnitVectors(leg.thighRest, way.subVectors(to, from).normalize()), leg.thighAt);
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
