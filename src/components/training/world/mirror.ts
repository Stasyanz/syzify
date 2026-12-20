// The rider mirrored in a wet road (#468). Not a second drawing of the
// scene: the rider is drawn once more, turned over about the road's plane
// under them, and every point of that copy is put on the road where the
// eye sees it — along the line from the eye to the point. So the copy lies
// on the asphalt as a picture: the rider's own wheels hide it where they
// stand before it, and nothing of it shows under the ground beside the road.
//
// The plane is the road's own under the rider, with its climb: about the
// horizontal a mirror comes away from the wheels on a hill. The road's bend
// is not in it: the picture is a few metres long.

import { CustomBlending, EqualStencilFunc, IncrementStencilOp, Matrix4, Mesh, Vector2, Vector3, Vector4, type Material, type Object3D } from "three";

import { drops, pools, ROAD_TILE, snowedOver, standing } from "./meshes";
import type { RiderModel } from "./rider";
import { HALF_WIDTH, STEP, placeAt, type Road } from "./road";
import { valueAt } from "./twins";

/** The road's plane is read between this far behind the rider, where the
 * picture lies for an eye that follows them, and this far ahead, metres. */
const BEHIND = 3;
const AHEAD = 1;
/** The picture lies this far over the asphalt, metres: on it, and not in
 * it where the road bends up between two of its stations. */
const LIFT = 0.03;
/** How much of the rider a pool mirrors, and the damp asphalt between the
 * pools: more than of the sky, or the rider would not be seen in it. */
const IN_POOL = 0.42;
const BETWEEN = 0.08;
/** Rain breaks a pool's face: the picture is in streaks, this much of it
 * left in the weakest of them. */
const BROKEN = 0.45;
/** The picture fades from the wheels up, to nothing at the shoulders: at this height of the rider,
 * metres, this much of it is left. */
const FADE_AT = 1.3;
/** A stretch this much on an earlier pass's line, 0…1, and more, has its
 * own asphalt under that pass's (#476): what is seen there is the earlier
 * pass's road, with that road's pools. */
const UNDER = 0.25;
/** The picture's place in the order of drawing: after the world. */
const AFTER_ROAD = 1;
const FADE_TO = 0;

/** What a mirrored rider's materials are told every frame: the uniforms of
 * their shader. */
export interface MirrorTold {
  /** A point of the road's plane: the road under the rider. */
  mirrorPoint: { value: Vector3 };
  /** The plane's normal. */
  mirrorUp: { value: Vector3 };
  /** The asphalt's own metres there, for its pools: the way they run
   * along it (x, z), and the rider's place in them, from the asphalt's
   * right edge and along it. */
  mirrorAlong: { value: Vector4 };
  /** How much the road mirrors, 0…1: by how wet it is. */
  mirrorShare: { value: number };
  /** How much of the rain lands, 0…1, and the rain's clock, seconds: the road's own (#518). */
  mirrorRain: { value: Vector2 };
  /** The rider's place along the asphalt within the road's pattern, metres: what the rain's drops are counted
   * by. A small number, as the road's own is: far along a course the metres themselves are too coarse for a
   * ring, and the picture's rings would part from the road's. */
  mirrorTurn: { value: number };
}

export function mirrorTold(): MirrorTold {
  return {
    mirrorPoint: { value: new Vector3() },
    mirrorUp: { value: new Vector3(0, 1, 0) },
    mirrorAlong: { value: new Vector4(0, -1, 0, 0) },
    mirrorShare: { value: 0 },
    mirrorRain: { value: new Vector2(0, 0) },
    mirrorTurn: { value: 0 },
  };
}

/** What turns the world over about the plane through `point` with the
 * unit normal `up`. */
export function turnedOver(point: Vector3, up: Vector3, into = new Matrix4()): Matrix4 {
  const { x, y, z } = up;
  const d = 2 * point.dot(up);
  // prettier-ignore
  return into.set(
    1 - 2 * x * x, -2 * x * y, -2 * x * z, d * x,
    -2 * y * x, 1 - 2 * y * y, -2 * y * z, d * y,
    -2 * z * x, -2 * z * y, 1 - 2 * z * z, d * z,
    0, 0, 0, 1,
  );
}

/** The normal of the road's surface about `distance`: the road climbs
 * along itself and is level across. Straight up where the course has no
 * length to read it from. */
export function roadUp(road: Road, distance: number, into = new Vector3()): Vector3 {
  const a = placeAt(road, distance - BEHIND);
  const b = placeAt(road, distance + AHEAD);
  const run = Math.hypot(b.x - a.x, b.z - a.z);
  if (run < 1e-3) return into.set(0, 1, 0);
  const climb = (b.y - a.y) / run;
  // Level across, so the normal leans back along the road by its climb.
  return into.set((-climb * (b.x - a.x)) / run, 1, (-climb * (b.z - a.z)) / run).normalize();
}

const PARS_VERTEX = "uniform vec3 mirrorPoint; uniform vec3 mirrorUp; uniform vec4 mirrorAlong; uniform float mirrorTurn;\nvarying float vMirrorHigh; varying vec2 vMirrorRoad; varying float vMirrorDrop;\n";
// The copy's normals are turned back: it is lit as the rider is, the sun over it, and shows the rider's underside dark.
const NORMAL = "transformedNormal = reflect(transformedNormal, normalize(mat3(viewMatrix) * mirrorUp));\n";
const PROJECT =
  "{\n" +
  "  vec3 under = (modelMatrix * vec4(transformed, 1.0)).xyz;\n" +
  "  float deep = dot(mirrorUp, under - mirrorPoint);\n" +
  `  float eye = dot(mirrorUp, cameraPosition - mirrorPoint) - ${LIFT.toFixed(3)};\n` +
  // Where the line from the eye to the point meets the road, a little over it.
  `  vec3 onRoad = mix(cameraPosition, under, eye / (eye - deep + ${LIFT.toFixed(3)}));\n` +
  "  mvPosition = viewMatrix * vec4(onRoad, 1.0);\n" +
  // An eye in the road sees no mirror: the picture is put out of sight.
  "  gl_Position = eye > 0.01 ? projectionMatrix * mvPosition : vec4(2.0, 2.0, 2.0, 1.0);\n" +
  "  vMirrorHigh = -deep;\n" +
  "  vec2 from = onRoad.xz - mirrorPoint.xz;\n" +
  // The asphalt's metres begin at its right edge and run along it.
  "  vMirrorRoad = vec2(mirrorAlong.z - dot(from, vec2(-mirrorAlong.y, mirrorAlong.x)), mirrorAlong.w + dot(from, mirrorAlong.xy));\n" +
  // Along the road again, within its pattern: for the rain's drops.
  "  vMirrorDrop = mirrorTurn + dot(from, mirrorAlong.xy);\n" +
  "}\n";
const PARS_FRAGMENT = "uniform float mirrorShare; uniform vec2 mirrorRain;\nvarying float vMirrorHigh; varying vec2 vMirrorRoad; varying float vMirrorDrop;\n" + pools("mirror") + drops("mirror");
/** A ring from a drop takes this much of the picture away where its wave is highest (#518). */
const STIRRED = 0.6;
const SEEN =
  `diffuseColor.a *= mirrorShare * mix(${BETWEEN.toFixed(2)}, ${IN_POOL.toFixed(2)}, mirrorPool(vMirrorRoad))` +
  ` * mix(1.0, ${FADE_TO.toFixed(2)}, smoothstep(0.0, ${FADE_AT.toFixed(1)}, vMirrorHigh))` +
  // The rain's rings stir it, as they stir the sky in the pool: the same rings, at the road's own metres.
  ` * (1.0 - ${STIRRED.toFixed(1)} * min(1.0, abs(mirrorDrops(vec2(vMirrorRoad.x, vMirrorDrop), mirrorRain).x)))` +
  // Streaks along the road, a hand wide.
  ` * mix(${BROKEN.toFixed(2)}, 1.0, mirrorNoise(vMirrorRoad * vec2(11.0, 3.0)))` +
  // On the asphalt only: the verge beside it is not wet.
  ` * step(0.0, vMirrorRoad.x) * step(vMirrorRoad.x, ${(2 * HALF_WIDTH).toFixed(1)});\n`;

/** Make a material draw its shape as the road mirrors it: where the eye
 * sees it on the road, as much as the road is wet there.
 *
 * The picture is flat, so its parts have no depths to hide one another
 * by: laid one over another, a leg over the frame, each would darken the
 * road again and every joint of the figure would show. The stencil lets a
 * point of the screen be drawn once. It needs a renderer with a stencil. */
export function mirrorMaterial(material: Material, told: MirrorTold): void {
  // Mixed into the road, yet drawn with what hides and not with what is seen through: of those, the shapes
  // of one material are drawn the nearest first, and the first to come is the one that stays. The modelled
  // rider has one material; the figure that stands in for it has a few, and is drawn material by material.
  material.transparent = false;
  material.blending = CustomBlending;
  material.depthWrite = false;
  material.stencilWrite = true;
  material.stencilFunc = EqualStencilFunc;
  material.stencilRef = 0;
  material.stencilZPass = IncrementStencilOp;
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, told);
    shader.vertexShader =
      PARS_VERTEX +
      shader.vertexShader
        .replace("#include <defaultnormal_vertex>", `#include <defaultnormal_vertex>\n${NORMAL}`)
        .replace("#include <project_vertex>", `#include <project_vertex>\n${PROJECT}`);
    shader.fragmentShader = PARS_FRAGMENT + shader.fragmentShader.replace("#include <opaque_fragment>", `${SEEN}#include <opaque_fragment>`);
  };
  // A program of its own: not the one the rider's material has.
  material.customProgramCacheKey = () => "mirror";
}

/** A model of the rider made the road's picture of them: its materials
 * mirror, and it casts no shadow. */
export function mirrored(model: RiderModel, told: MirrorTold): RiderModel {
  const done = new Set<Material>();
  model.group.traverse((part: Object3D) => {
    part.castShadow = false;
    if (!(part instanceof Mesh)) return;
    // After the road it lies on.
    part.renderOrder = AFTER_ROAD;
    const material = part.material as Material;
    if (done.has(material)) return;
    done.add(material);
    mirrorMaterial(material, told);
  });
  return model;
}

const up = new Vector3();
const over = new Matrix4();

/** The asphalt that is seen at a place `x`, `z` of the road at `distance`,
 * in that asphalt's own metres: the way they run (x, z), and the place in
 * them, from its right edge and along it. The road's own; where the road
 * lies on an earlier pass of itself (#476), that pass's — on the way back
 * its metres run against the rider, who is in its left lane. Where the
 * road is only coming to that pass's line and the place is not on that
 * pass's asphalt yet, the road's own still. */
export function asphaltAt(road: Road, distance: number, x: number, z: number, into = new Vector4()): Vector4 {
  const within = (s: number) => Math.min(road.n - 1.000001, Math.max(0, s));
  const read = (s: number, to: Vector4) => {
    // Forward is the left vector turned right.
    const fx = -valueAt(road.nz, s);
    const fz = valueAt(road.nx, s);
    const dx = x - valueAt(road.x, s);
    const dz = z - valueAt(road.z, s);
    return to.set(fx, fz, HALF_WIDTH - (dz * fx - dx * fz), s * STEP + dx * fx + dz * fz);
  };
  let s = within((distance - road.start) / STEP);
  read(s, into);
  // An earlier pass is earlier: this comes to an end.
  for (let i = Math.floor(s); road.joined[i] >= UNDER && road.joined[i + 1] >= UNDER; i = Math.floor(s)) {
    s = within(road.twin[i] + (road.twin[i + 1] - road.twin[i]) * (s - i));
    read(s, earlier);
    if (earlier.z < 0 || earlier.z > 2 * HALF_WIDTH) break;
    into.copy(earlier);
  }
  return into;
}
const earlier = new Vector4();

/** How much a road mirrors the rider, 0…1: as much as water stands on it,
 * by how wet it is, where no snow lies; `snowed` is how much snow lies at
 * the rider's station, 0…1 (#478). A road that is damp, as under falling
 * snow, mirrors no rider. The road's own pools are worked out so. */
export function mirrorShare(wet: number, snowed = 0): number {
  return standing(wet) * (1 - snowedOver(snowed));
}

/** Lay the picture for this frame: `glass` holds the mirrored model and
 * takes the rider's own place turned over about the road under them.
 * `bike` is the rider as drawn, `place` where they are on the road. */
export function layMirror(
  glass: Object3D,
  told: MirrorTold,
  bike: Object3D,
  road: Road,
  distance: number,
  place: { x: number; y: number; z: number },
  wet: number,
  snowed = 0,
  drops = 0,
  clock = 0,
): void {
  told.mirrorRain.value.set(drops, clock);
  const share = mirrorShare(wet, snowed);
  glass.visible = share > 0;
  if (!glass.visible) return;
  roadUp(road, distance, up);
  told.mirrorPoint.value.set(place.x, place.y, place.z);
  told.mirrorUp.value.copy(up);
  asphaltAt(road, distance, place.x, place.z, told.mirrorAlong.value);
  told.mirrorTurn.value = ((told.mirrorAlong.value.w % ROAD_TILE) + ROAD_TILE) % ROAD_TILE;
  told.mirrorShare.value = share;
  bike.updateMatrix();
  glass.matrix.multiplyMatrices(turnedOver(told.mirrorPoint.value, up, over), bike.matrix);
  glass.matrixWorldNeedsUpdate = true;
}
