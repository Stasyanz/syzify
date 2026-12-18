import { BufferAttribute, BufferGeometry, Color, Group, Mesh, MeshLambertMaterial, Vector3, type Object3D } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { CRANK, SHIN, THIGH, kneeAt, pedalAt, type RiderLook, type RiderModel, type Side } from "./rider";

// The rider as the asset build models it (#470): a road bike and a rider in
// kit, in parts (assets/world/rider.py makes them, each about the joint it
// turns at), put together and moved here. The figure of a few shapes in
// rider.ts stands in until the file is read, and where it is not.

/** The parts the file holds, by their names in it. */
export const PARTS = ["bike", "wheel", "cranks", "pedal", "rider", "thigh", "shin", "foot"] as const;
export type Part = (typeof PARTS)[number];
/** A part's shape as the file has it: a normal and a colour of four parts at every corner. */
export type RiderShapes = Record<Part, BufferGeometry>;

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
} as const satisfies Record<string, number | Side>;
const { WHEEL, REAR, FRONT, BRACKET, HIP, PEDAL_OUT, HIP_OUT, ANKLE } = MEASURES;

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

/** Read the rider's parts from the bytes of their file (binary glTF).
 * Throws if the file is none, or lacks a part. */
export async function readRider(bytes: ArrayBuffer): Promise<RiderShapes> {
  const gltf = await new GLTFLoader().parseAsync(bytes, "");
  const found = new Map<string, BufferGeometry>();
  gltf.scene.traverse((node: Object3D) => {
    if (node instanceof Mesh) found.set(node.name, node.geometry);
  });
  const lacking = PARTS.filter((part) => !found.has(part) || !found.get(part)!.getAttribute("normal") || !found.get(part)!.getAttribute("color"));
  if (lacking.length > 0) {
    for (const shape of found.values()) shape.dispose();
    throw new Error(`the rider's file lacks ${lacking.join(", ")}`);
  }
  return Object.fromEntries(PARTS.map((part) => [part, found.get(part)!])) as RiderShapes;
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
  out.setIndex(shape.index ? shape.index.clone() : null);
  return out;
}

const DOWN = new Vector3(0, -1, 0);
const along = new Vector3();

/** Hang a part that is modelled hanging down from its joint: the joint at
 * `a`, the part's length toward `b`: each a point of the side view, and how
 * far to the rider's right it is. */
function hang(part: Mesh, ax: number, a: Side, bx: number, b: Side): void {
  part.position.set(ax, a[1], -a[0]);
  along.set(bx - ax, b[1] - a[1], a[0] - b[0]).normalize();
  part.quaternion.setFromUnitVectors(DOWN, along);
}

/** The modelled rider on its road bike, out of the parts read. The shapes
 * stay the caller's: the model draws its own, in the look's colours. */
export function modelledRider(shapes: RiderShapes, { kit = KIT, frame = PAINT, ghost = false }: RiderLook = {}): RiderModel {
  const group = new Group();
  group.name = "rider";
  const material = new MeshLambertMaterial({ vertexColors: true, transparent: ghost, opacity: ghost ? 0.45 : 1, depthWrite: !ghost });
  const tints = [new Color(kit), new Color(frame)] as const;
  const drawn = Object.fromEntries(PARTS.map((part) => [part, painted(shapes[part], ...tints)])) as RiderShapes;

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
  put("body", "rider");
  const wheels = ([["wheel-rear", REAR], ["wheel-front", FRONT]] as const).map(([name, axle]) => {
    const wheel = put(name, "wheel");
    wheel.position.set(0, axle[1], -axle[0]);
    return wheel;
  });
  const cranks = put("cranks", "cranks");
  cranks.position.set(0, BRACKET[1], -BRACKET[0]);
  const legs = ([[1, "right"], [-1, "left"]] as const).map(([side, which]) => ({
    side,
    pedal: put(`pedal-${which}`, "pedal", side < 0),
    thigh: put(`thigh-${which}`, "thigh", side < 0),
    shin: put(`shin-${which}`, "shin", side < 0),
    foot: put(`foot-${which}`, "foot", side < 0),
  }));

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
      hang(leg.thigh, leg.side * HIP_OUT, HIP, out, knee);
      hang(leg.shin, out, knee, out, ankle);
      leg.foot.position.set(out, ankle[1], -ankle[0]);
      leg.foot.rotation.x = -pitch;
    }
  };
  pose(0, 0);

  return {
    group,
    pose,
    dispose() {
      for (const part of PARTS) drawn[part].dispose();
      material.dispose();
    },
  };
}
