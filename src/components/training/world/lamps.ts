import { AdditiveBlending, BoxGeometry, Color, Float32BufferAttribute, Group, InstancedMesh, Matrix4, MeshBasicMaterial, MeshLambertMaterial, RingGeometry, Vector3 } from "three";
import { HALF_WIDTH, SHOULDER, STEP, placeAt, type Road, type RoadIndex, type RoadPlace } from "./road";
import { ALIGNED } from "./twins";

/** A lamp every this many metres of road, on one side and the other in turn: far enough apart for the road
 * between them to be dark (#530). */
export const LAMP_GAP = 90;
/** The post stands this far from the road's middle, and is this high, metres. */
const POST_OUT = SHOULDER + 0.6;
export const LAMP_HIGH = 6.5;
/** The post goes this deep under the road's height: beside a road on a bank
 * the ground is lower than the road. */
const POST_DEEP = 1.5;
/** No lamp where another stands within this of it on the same road, by their
 * places on it: a course ridden there and back, or round and round, is one
 * road to the eye, and is lit once. The same road is one whose shoulders
 * meet this one's, no higher or lower than `SAME_HIGH`, metres:
 * the next leg of a hairpin, 12 m up the slope, is another road. And it runs along this one, the same way or
 * back, as passes that are joined do (`ALIGNED`): a road that crosses this one is another road, and keeps
 * its own lamps (#533). A share of the gap between lamps. */
const LAMP_APART = 0.6;
const SAME_WIDE = 2 * SHOULDER;
const SAME_HIGH = 3;
/** The lamp's head reaches this far from the post over the road. */
const HEAD_LONG = 1.8;
/** The pool of light on the road: how far it reaches along the road from its middle, and how far over the
 * asphalt it is drawn, metres. Across the road it reaches the asphalt's edge and no farther: the lamp lights
 * the road, not the verge (#530). Low over the asphalt: a wheel that stands on the road does not sink into
 * the light. */
const POOL_WIDE = 12;
/** The pool is drawn in this many rings of this many parts: its light falls off from ring to ring, with no edge
 * to see. No more than that: every pool of the course is drawn every frame of the night. */
const POOL_RINGS = 6;
const POOL_PARTS = 16;
const POOL_OVER = 0.02;
/** The pool's light at its brightest, of the lamp's own: muted, the road by a lamp is not as by day (#530). */
const POOL_LIGHT = 0.25;
/** The road's climb is read over this much of it, metres. */
const PITCH_OVER = 2.5;

/** The lamps along a road (#438): posts, their heads, and the pools of light
 * under them. A lamp's light is not a light of the scene (a thousand of them
 * would be a thousand lights for every pixel): the pool is drawn on the road,
 * the same for every lamp and wherever the rider is (#530). */
export interface Lamps {
  group: Group;
  count: number;
  /** Light them by how much of the night there is, 0…1: none, and they are not drawn. */
  lit(night: number): void;
  dispose(): void;
}

export function lampsAlong(road: Road, index: RoadIndex, light: string, gap = LAMP_GAP): Lamps {
  const most = Math.floor(((road.n - 1) * STEP) / gap);
  const post = new BoxGeometry(0.16, LAMP_HIGH + POST_DEEP, 0.16).translate(0, (LAMP_HIGH - POST_DEEP) / 2, 0);
  const head = new BoxGeometry(HEAD_LONG, 0.12, 0.4);
  // The pool: scattered light (#530), brightest in the middle and fading to nothing at the rim as a bell does,
  // with no point in the middle and no edge at the rim.
  const pool = new RingGeometry(0, POOL_WIDE, POOL_PARTS, POOL_RINGS).rotateX(-Math.PI / 2).scale(HALF_WIDTH / POOL_WIDE, 1, 1);
  const spots = pool.getAttribute("position");
  const shades = new Float32Array(spots.count * 3);
  for (let i = 0; i < spots.count; i++) {
    const far = Math.min(1, Math.hypot(spots.getX(i) / HALF_WIDTH, spots.getZ(i) / POOL_WIDE));
    shades.fill((1 - far * far) ** 2, i * 3, i * 3 + 3);
  }
  pool.setAttribute("color", new Float32BufferAttribute(shades, 3));
  const postMat = new MeshLambertMaterial({ color: 0x2a2c30 });
  const lamp = new Color(light);
  const headMat = new MeshBasicMaterial({ color: lamp.clone() });
  const poolMat = new MeshBasicMaterial({ color: lamp.clone(), vertexColors: true, transparent: true, blending: AdditiveBlending, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
  const posts = new InstancedMesh(post, postMat, most);
  const heads = new InstancedMesh(head, headMat, most);
  const pools = new InstancedMesh(pool, poolMat, most);
  const m = new Matrix4();
  const left = new Vector3();
  const up = new Vector3(0, 1, 0);
  const forward = new Vector3();
  const stood: RoadPlace[] = [];
  let count = 0;
  for (let i = 0; i < most; i++) {
    const d = road.start + (i + 0.5) * gap;
    // On an earlier pass's line (#476) that pass's lamps light the road.
    if (road.joined[Math.floor(((i + 0.5) * gap) / STEP)] === 1) continue;
    const at = placeAt(road, d);
    // Forward is (fx, fz); left of it is (fz, −fx). Lamps stand left and right
    // in turn: one on the right is one on the left turned about, not mirrored.
    // Not by a lamp that lights this place already.
    const lit = stood.some((by) => {
      const dx = by.x - at.x;
      const dz = by.z - at.z;
      const along = Math.abs(by.fx * at.fx + by.fz * at.fz) >= ALIGNED;
      return along && Math.hypot(dx, dz) < LAMP_APART * gap && Math.abs(dx * at.fz - dz * at.fx) < SAME_WIDE && Math.abs(by.y - at.y) < SAME_HIGH;
    });
    if (lit) continue;
    // Not on the asphalt of another pass of the road: then on the other side, or not at all.
    const free = (to: number) => !index.nearest(at.x + at.fz * to * POST_OUT, at.z - at.fx * to * POST_OUT, SHOULDER);
    const turn = i % 2 === 0 ? 1 : -1;
    const side = free(turn) ? turn : free(-turn) ? -turn : 0;
    if (side === 0) continue;
    left.set(at.fz * side, 0, -at.fx * side).normalize();
    const px = at.x + left.x * POST_OUT;
    const pz = at.z + left.z * POST_OUT;
    stood.push(at);
    forward.set(at.fx * side, 0, at.fz * side).normalize();
    m.makeBasis(left, up, forward).setPosition(px, at.y, pz);
    posts.setMatrixAt(count, m);
    const reach = POST_OUT - HEAD_LONG / 2;
    m.setPosition(at.x + left.x * reach, at.y + LAMP_HIGH, at.z + left.z * reach);
    heads.setMatrixAt(count, m);
    // The pool lies on the road as the road climbs.
    const climb = (placeAt(road, d + PITCH_OVER).y - placeAt(road, d - PITCH_OVER).y) / (2 * PITCH_OVER);
    forward.set(at.fx * side, climb * side, at.fz * side).normalize();
    const over = new Vector3().crossVectors(forward, left).normalize();
    m.makeBasis(left, over, forward).setPosition(at.x, at.y + POOL_OVER, at.z);
    pools.setMatrixAt(count, m);
    count++;
  }
  const group = new Group();
  for (const mesh of [posts, heads, pools]) {
    mesh.count = count;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    group.add(mesh);
  }
  group.visible = false;
  return {
    group,
    count,
    lit(night) {
      group.visible = count > 0 && night > 0.02;
      headMat.color.copy(lamp).multiplyScalar(night);
      poolMat.opacity = night * POOL_LIGHT;
    },
    dispose() {
      for (const mesh of [posts, heads, pools]) mesh.dispose();
      for (const part of [post, head, pool, postMat, headMat, poolMat]) part.dispose();
    },
  };
}
