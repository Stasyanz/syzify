import {
  BackSide,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  ConeGeometry,
  CylinderGeometry,
  IcosahedronGeometry,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  Quaternion,
  ShaderChunk,
  RepeatWrapping,
  SRGBColorSpace,
  ShaderMaterial,
  SphereGeometry,
  Vector2,
  Vector3,
  type Material,
} from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { hash2, lerp } from "./geo";
import { BED, BED_EDGE, BLEND_OUT, Ground, groundColor, type Tree, TREE_CELL, treeIn, QUAY, SEABED, SEA_FLAT, SHORE } from "./ground";
import { CELLS, FINEST, type Leaf } from "./grid";
import { HALF_WIDTH, STEP, type Road, type RoadIndex } from "./road";
import { NATURAL, type Rgb, type Style } from "./style";
import { LEAP, valueAt } from "./twins";

/** The corridor's half width: ground is drawn this far from the road. */
export const CORRIDOR = 1500;
/** The verge's rings: metres from the road's middle. This strip follows the
 * road, so the asphalt's edge, the cut and the fill are exact; the last
 * ring is its lip, tucked under the squares of the ground. */
const RINGS = [HALF_WIDTH - 0.3, HALF_WIDTH, 3.9, 5, 7, 10, 14, 20];
const LIP_DROP = 2;
/** The verge's first ring is under the asphalt, this far below its edge, metres: the verge meets the road at
 * the asphalt's own edge and height (#520), and goes steeply down under it from there, so that near the edge
 * no ground lies just under the road for the depths to mistake for it far away (#454). */
const TUCKED = 0.5;
/** The squares' ground within this far of the road goes under the verge. */
const UNDER_VERGE = 9;
/** Squares up to this size may be near enough to the road for the land to
 * be moved to it there (a square is not split when the road is half its
 * side away). */
const WARPED = 256;
/** The water's sheet lies this far over the sea's level, metres. The ground
 * is not drawn under it, and the water is drawn before all else and without
 * depths: where the two would be told apart by the depth buffer, far away,
 * it cannot, and a shore flickers between sand and water (#454). */
export const SEA_SHEET = 0.3;
/** Ground that another sheet draws better sinks this much under it. */
const SINK = 3;
/** A point of the verge is left to another stretch of the road that is
 * within this share of the point's distance to its own: a hairpin's two
 * legs each keep their side, and neither's verge lies on the other's
 * asphalt. */
const OTHERS = 0.6;

/** Triangles of a strip between two rows of `width` vertices, each turned
 * to face up: on a bend's inside the rows cross, and a sheet facing down
 * would be dark or culled. */
function stripIndices(pos: Float32Array, rows: number, width: number): Uint32Array {
  const idx = new Uint32Array((rows - 1) * (width - 1) * 6);
  let k = 0;
  const up = (a: number, b: number, c: number) => {
    const abx = pos[b * 3] - pos[a * 3];
    const abz = pos[b * 3 + 2] - pos[a * 3 + 2];
    const acx = pos[c * 3] - pos[a * 3];
    const acz = pos[c * 3 + 2] - pos[a * 3 + 2];
    const faces = abz * acx - abx * acz >= 0;
    idx[k++] = a;
    idx[k++] = faces ? b : c;
    idx[k++] = faces ? c : b;
  };
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < width - 1; c++) {
      const a = r * width + c;
      const b = a + width;
      up(a, b, a + 1);
      up(a + 1, b, b + 1);
    }
  }
  return idx;
}

function geometry(pos: Float32Array, normal: Float32Array, index: Uint32Array, extra: Record<string, BufferAttribute>): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(pos, 3));
  g.setAttribute("normal", new BufferAttribute(normal, 3));
  for (const [name, attr] of Object.entries(extra)) g.setAttribute(name, attr);
  g.setIndex(new BufferAttribute(index, 1));
  g.computeBoundingSphere();
  return g;
}

/** The verge beside stations `s0`…`s1`: a row a station, the rings to the
 * right from the lip in, then to the left from the asphalt out. */
export function vergeChunk(road: Road, ground: Ground, s0: number, s1: number): BufferGeometry {
  const across = roadRows(road, s0, s1);
  const rows = across.length;
  const width = RINGS.length * 2;
  const pos = new Float32Array(rows * width * 3);
  const normal = new Float32Array(rows * width * 3);
  const color = new Float32Array(rows * width * 3);
  let k = 0;
  for (const row of across) {
    for (let c = 0; c < width; c++) {
      const ring = c < RINGS.length ? RINGS.length - 1 - c : c - RINGS.length;
      const reach = RINGS[ring];
      const off = c < RINGS.length ? -reach : reach;
      const x = row.x + row.nx * off;
      const z = row.z + row.nz * off;
      const spot = ground.spot(x, z, 1.5);
      // And a point by the asphalt that is on another pass's asphalt is that pass's: where the way back comes
      // to the way out's line from another height (#476), or the road crosses itself, the verge of one would
      // lie over the other's asphalt.
      const others = spot.road < (reach > 5 ? reach * OTHERS : HALF_WIDTH - BED_EDGE);
      // At the asphalt's edge the verge is the asphalt's own height, to the bit: the station's, not the ground's
      // reading of it, which on the inside of a bend is another place of the road's.
      const edge = row.y;
      // A point nearer another piece of road than its own keeps the bed's depth: that road's edge is not this
      // row's, and a triangle across it at that road's own height would flicker on its asphalt (#476).
      const besides = ring >= 2 && spot.road < reach - 0.5 ? BED : 0;
      pos[k] = x;
      pos[k + 1] =
        // The first ring is under this pass's own asphalt wherever it is.
        ring === 0
          ? edge - TUCKED
          : others
            ? // Under another pass's asphalt, and no higher than this pass's own edge where that pass is far above.
              Math.min(ring === 1 ? edge : Infinity, spot.y - SINK)
            : ring === 1
              ? edge
              : spot.y - besides - (ring === RINGS.length - 1 ? LIP_DROP : 0);
      pos[k + 2] = z;
      const len = Math.hypot(spot.gx, 1, spot.gz);
      normal[k] = spot.gx / len;
      normal[k + 1] = 1 / len;
      normal[k + 2] = spot.gz / len;
      color.set(groundColor(x, z, spot, ground.sea, ground.palette, ground.snow), k);
      k += 3;
    }
  }
  return geometry(pos, normal, stripIndices(pos, rows, width), { color: new BufferAttribute(color, 3) });
}

/** The ground of `leaves` as one mesh: every square a lattice of `CELLS`
 * cells a side with a skirt hanging from its edges, which closes the
 * cracks between a square and a coarser neighbour. */
export function gridTile(leaves: Leaf[], ground: Ground, index: RoadIndex): BufferGeometry {
  const n = CELLS + 1;
  const wide = n + 2;
  const per = n * n + 4 * n;
  const pos = new Float32Array(leaves.length * per * 3);
  const normal = new Float32Array(leaves.length * per * 3);
  const color = new Float32Array(leaves.length * per * 3);
  const idx = new Uint32Array(leaves.length * (CELLS * CELLS + 4 * CELLS) * 6);
  const h = new Float32Array(wide * wide);
  let v = 0;
  let k = 0;
  for (const leaf of leaves) {
    const cell = leaf.size / CELLS;
    // Only the smallest squares come near the road, where it shapes the ground.
    const fine = leaf.size === FINEST;
    for (let j = 0; j < wide; j++) {
      for (let i = 0; i < wide; i++) {
        const x = leaf.x + (i - 1) * cell;
        const z = leaf.z + (j - 1) * cell;
        h[j * wide + i] = fine ? ground.height(x, z) : leaf.size <= WARPED ? ground.land(x, z) : ground.terrain(x, z);
      }
    }
    const base = v;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const at = (j + 1) * wide + i + 1;
        const x = leaf.x + i * cell;
        const z = leaf.z + j * cell;
        const y = h[at];
        const gx = -(h[at + 1] - h[at - 1]) / (2 * cell);
        const gz = -(h[at + wide] - h[at - wide]) / (2 * cell);
        const len = Math.hypot(gx, 1, gz);
        pos[v * 3] = x;
        pos[v * 3 + 1] = y - (fine && index.within(x, z, UNDER_VERGE) ? SINK : ground.drowned(x, z, y) ? SEABED : 0);
        pos[v * 3 + 2] = z;
        normal[v * 3] = gx / len;
        normal[v * 3 + 1] = 1 / len;
        normal[v * 3 + 2] = gz / len;
        color.set(groundColor(x, z, { y, gx, gz, slope: Math.hypot(gx, gz), road: BLEND_OUT, cover: ground.cover(x, z) }, ground.sea, ground.palette, ground.snow), v * 3);
        v++;
      }
    }
    for (let j = 0; j < CELLS; j++) {
      for (let i = 0; i < CELLS; i++) {
        const a = base + j * n + i;
        idx[k++] = a;
        idx[k++] = a + n;
        idx[k++] = a + 1;
        idx[k++] = a + 1;
        idx[k++] = a + n;
        idx[k++] = a + n + 1;
      }
    }
    // The skirt: each edge's points again, lower, and a wall between.
    const mx = leaf.x + leaf.size / 2;
    const mz = leaf.z + leaf.size / 2;
    const edges = [
      (t: number) => base + t,
      (t: number) => base + CELLS * n + t,
      (t: number) => base + t * n,
      (t: number) => base + t * n + CELLS,
    ];
    for (const edge of edges) {
      const low = v;
      for (let t = 0; t < n; t++) {
        const from = edge(t) * 3;
        pos[v * 3] = pos[from];
        pos[v * 3 + 1] = pos[from + 1] - cell * 0.5 - 1;
        pos[v * 3 + 2] = pos[from + 2];
        normal.copyWithin(v * 3, from, from + 3);
        color.copyWithin(v * 3, from, from + 3);
        v++;
      }
      for (let t = 0; t < CELLS; t++) {
        const p = edge(t);
        const q = edge(t + 1);
        // The wall faces away from the square's middle.
        const ex = pos[q * 3] - pos[p * 3];
        const ez = pos[q * 3 + 2] - pos[p * 3 + 2];
        const out = ez * (pos[p * 3] - mx) - ex * (pos[p * 3 + 2] - mz) >= 0;
        idx[k++] = p;
        idx[k++] = out ? q : low + t;
        idx[k++] = out ? low + t : q;
        idx[k++] = q;
        idx[k++] = out ? low + t + 1 : low + t;
        idx[k++] = out ? low + t : low + t + 1;
      }
    }
  }
  return geometry(pos, normal, idx, { color: new BufferAttribute(color, 3) });
}

/** The asphalt's pattern repeats every this many metres of road. */
export const ROAD_TILE = 13;

/** Where a pass comes to an earlier pass's line (#476) its asphalt lies this far under that one's, metres:
 * two sheets at one height flicker, and show two sets of lines. */
export const RAMP_UNDER = 0.05;

/** The asphalt's height at a station: the road's, less what a pass that comes to an earlier one's line lies
 * under it. The verge's edge is at the same (#520). */
export function asphaltY(road: Road, s: number): number {
  return road.y[s] - RAMP_UNDER * Math.min(1, 4 * road.joined[s]);
}

/** A row across the road: its middle, the way across it, and the asphalt's height there. */
export interface RoadRow {
  x: number;
  z: number;
  nx: number;
  nz: number;
  y: number;
  /** The station, with the part of the way to the next. */
  at: number;
}

/** A row is not laid within this part of a piece from either of its stations. */
const NEAR_STATION = 0.05;

/** The rows of stations `s0`…`s1`: one a station, and one more wherever a pass by an earlier pass's line goes
 * by a station of that pass (#484). The pass's stations are on that line between the earlier pass's own, so
 * on a bend a straight piece from one to the next would cut the corner the line has there, and the asphalt's
 * edge would come out from under the earlier asphalt on the bend's inner side, go back and come out again.
 * The row at that corner bends the piece as the line is bent, by as much as the pass is on the line. */
export function roadRows(road: Road, s0: number, s1: number): RoadRow[] {
  const rows: RoadRow[] = [];
  for (let s = s0; s <= s1; s++) {
    rows.push({ x: road.x[s], z: road.z[s], nx: road.nx[s], nz: road.nz[s], y: asphaltY(road, s), at: s });
    const a = road.twin[s];
    const b = s < s1 ? road.twin[s + 1] : NaN;
    // On its own, or the earlier pass leaps there: no line to follow between the two.
    if (!(Math.abs(b - a) <= LEAP)) continue;
    const way = b > a ? 1 : -1;
    for (let k = way > 0 ? Math.floor(a) + 1 : Math.ceil(a) - 1; way > 0 ? k < b : k > b; k += way) {
      const u = (k - a) / (b - a);
      // All but at one of the two stations: the piece is cut by millimetres there, and a row would make a
      // sliver of a strip.
      if (u < NEAR_STATION || u > 1 - NEAR_STATION) continue;
      const joined = road.joined[s] + (road.joined[s + 1] - road.joined[s]) * u;
      const straight = (v: ArrayLike<number>) => v[s] + (v[s + 1] - v[s]) * u;
      /** How far the line's corner is from the straight piece between the two places on it. */
      const bent = (v: ArrayLike<number>) => joined * (v[k] - (valueAt(v, a) + (valueAt(v, b) - valueAt(v, a)) * u));
      const nx = straight(road.nx) + way * bent(road.nx);
      const nz = straight(road.nz) + way * bent(road.nz);
      const long = Math.hypot(nx, nz);
      rows.push({
        x: straight(road.x) + bent(road.x),
        z: straight(road.z) + bent(road.z),
        nx: nx / long,
        nz: nz / long,
        y: straight(road.y) + bent(road.y) - RAMP_UNDER * Math.min(1, 4 * joined),
        at: s + u,
      });
    }
  }
  return rows;
}

/** The asphalt of stations `s0`…`s1`: a ribbon `2 × HALF_WIDTH` wide.
 * `snowed`: how much snow lies at every station of the road, 0…1 (#478);
 * none if left out. */
export function roadChunk(road: Road, s0: number, s1: number, snowed?: ArrayLike<number>): BufferGeometry {
  const across = roadRows(road, s0, s1);
  const rows = across.length;
  const snow = new Float32Array(rows * 2);
  const pos = new Float32Array(rows * 2 * 3);
  const normal = new Float32Array(rows * 2 * 3);
  const uv = new Float32Array(rows * 2 * 2);
  // Metres along, in the road's patterns, from the pattern's last beginning before the chunk: the same place in
  // the pattern as `uv` has, in numbers small enough to tell a stone from the next (#512).
  const along = new Float32Array(rows * 2);
  const before = Math.floor((s0 * STEP) / ROAD_TILE) * ROAD_TILE;
  let k = 0;
  let u = 0;
  for (const row of across) {
    const lain = snowed ? valueAt(snowed, row.at) : 0;
    for (const side of [-1, 1]) {
      pos[k] = row.x + row.nx * HALF_WIDTH * side;
      pos[k + 1] = row.y;
      pos[k + 2] = row.z + row.nz * HALF_WIDTH * side;
      normal[k + 1] = 1;
      k += 3;
      snow[u / 2] = lain;
      along[u / 2] = (row.at * STEP - before) / ROAD_TILE;
      uv[u++] = side < 0 ? 0 : 1;
      uv[u++] = (row.at * STEP) / ROAD_TILE;
    }
  }
  return geometry(pos, normal, stripIndices(pos, rows, 2), { uv: new BufferAttribute(uv, 2), snow: new BufferAttribute(snow, 1), along: new BufferAttribute(along, 1) });
}

/** Soft noise for a shader, 0…1 at a place: `<name>Noise(vec2)`, and the
 * dice it is thrown with, `<name>Hash`. One text for all that use it, the
 * clouds and the wet road: the dice are thrown without a sine, for a sine
 * of a large number is not the same on every graphics card and gives
 * stripes on some. */
function softNoise(name: string): string {
  return (
    `float ${name}Hash(vec2 p) { vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }\n` +
    `float ${name}Noise(vec2 p) { vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f); return mix(mix(${name}Hash(i), ${name}Hash(i + vec2(1.0, 0.0)), f.x), mix(${name}Hash(i + vec2(0.0, 1.0)), ${name}Hash(i + vec2(1.0, 1.0)), f.x), f.y); }\n`
  );
}

/** A road no wetter than this, 0…1, is damp: water does not stand on it,
 * as under falling snow, and it mirrors no rider. From here to a road
 * wholly wet the pools come in. */
export const DAMP = 0.5;

/** How much water stands on a road, 0…1, by how wet it is. */
export function standing(wet: number): number {
  return Math.min(1, Math.max(0, (wet - DAMP) / (1 - DAMP)));
}

/** Along a road, snow comes in from this much of it lying at a station to
 * this much, 0…1: in patches between. */
const LAIN: [from: number, whole: number] = [0.25, 0.75];

/** How much of a road is under snow about a station where `share` of it
 * lies, 0…1: about the mean of the patches. What is under snow has no
 * pools and mirrors nothing. */
export function snowedOver(share: number): number {
  const t = Math.min(1, Math.max(0, (share - LAIN[0]) / (LAIN[1] - LAIN[0])));
  return t * t * (3 - 2 * t);
}

/** Where water stands on a wet road, for a shader: `<name>Pool(metres)` is
 * 0…1 at the road's own metres, from its right edge and along the course.
 * Soft noise; whatever is mirrored in the road asks it the same. */
export function pools(name: string): string {
  return (
    softNoise(name) +
    `float ${name}Pool(vec2 metres) { return smoothstep(0.42, 0.62, 0.65 * ${name}Noise(metres * 0.45) + 0.35 * ${name}Noise(metres * 1.7 + 31.0)); }\n`
  );
}

/** A drop that landed is seen this long, seconds: its ring spreads and is gone. */
export const DROP_LIFE = 0.8;
/** A cell of the road has this many drops, one after another, before the first comes again. */
const DROP_TURNS = 64;
/** The rain's clock goes round in this many seconds: every cell's drops have come round with it, so nothing
 * jumps when it begins again, and the number told to the shader stays small. */
export const RAIN_ROUND = DROP_LIFE * DROP_TURNS;
/** A ring's wave is this wide, metres. */
const RING = 0.025;

/** Drops landing on a wet road (#518), for a shader: `<name>Drops(metres,
 * rain)` at the road's own metres, with `rain` = how much of it lands,
 * 0…1, and the rain's clock, seconds. It gives the ring that spreads from
 * where a drop landed, a wave about nought, and the flash of the landing
 * itself, 0…1.
 *
 * The drops are counted in cells of the road, a metre and half a metre wide, each cell
 * with its own moment and each turn with its own place in the cell: as the
 * grit, a whole number of cells to the road's pattern, so it has no seam
 * where the pattern begins again. It needs `<name>Hash`, of `pools`. */
export function drops(name: string): string {
  return (
    `vec2 ${name}Landed(vec2 metres, float cells, float seed, vec2 rain) {\n` +
    "  vec2 c = metres * cells + seed;\n" +
    "  vec2 i = floor(c);\n" +
    "  vec2 f = c - i;\n" +
    `  i.y = mod(i.y, ${ROAD_TILE.toFixed(1)} * cells);\n` +
    "  i.x += seed * 40.0;\n" +
    `  float turn = rain.y / ${DROP_LIFE.toFixed(2)} + ${name}Hash(i);\n` +
    `  float age = fract(turn);\n` +
    `  vec2 j = i + mod(floor(turn), ${DROP_TURNS.toFixed(1)}) * vec2(17.0, 29.0);\n` +
    // A drizzle leaves most of the turns empty.
    `  float lands = float(${name}Hash(j + 3.0) < rain.x);\n` +
    // In the cell's middle half: the ring stays in the cell it began in.
    `  vec2 at = 0.25 + 0.5 * vec2(${name}Hash(j + 11.0), ${name}Hash(j + 23.0));\n` +
    "  float d = length(f - at) / cells;\n" +
    `  float x = (d - age * (0.25 / cells - ${(2.5 * RING).toFixed(3)})) / ${RING.toFixed(3)};\n` +
    "  float ring = 2.33 * x * exp(-x * x) * (1.0 - age) * (1.0 - age);\n" +
    "  float flash = (1.0 - smoothstep(0.0, 0.2, age)) * (1.0 - smoothstep(0.01, 0.04, d));\n" +
    "  return lands * vec2(ring, flash);\n" +
    "}\n" +
    `vec2 ${name}Drops(vec2 metres, vec2 rain) { return ${name}Landed(metres, 1.0, 0.0, rain) + ${name}Landed(metres, 2.0, 0.37, rain) + ${name}Landed(metres, 2.0, 0.71, rain); }\n`
  );
}

/** A wet road (#439), in the road's shader: `wet` of it is wet, 0…1. Wet
 * asphalt is darker, and it mirrors the sky: hardly when looked down at,
 * wholly along it, so the road ahead shines and the road underfoot is
 * dark. Water stands in pools, soft noise over the road's own metres: a
 * pool mirrors a good part of the sky from above too, and between the
 * pools the road is only damp. */
const WET_PARS = "uniform float wet; uniform vec3 wetSky; uniform vec2 rain;\n" + pools("wet") + drops("wet");
const WET =
  "if (wet > 0.0) {\n" +
  `  vec2 metres = vMapUv * vec2(${(2 * HALF_WIDTH).toFixed(1)}, ${ROAD_TILE.toFixed(1)});\n` +
  "  float pool = wetPool(metres);\n" +
  // Far away a pool is smaller than a pixel: there the road is the mean of its pools, and does not glitter.
  "  pool = mix(pool, 0.5, clamp(fwidth(metres.y) * 1.2, 0.0, 1.0));\n" +
  // Water stands on a road more than half wet only: one that is damp, as under falling snow, has no pools.
  // Nor does it stand where snow lies along the road: there is slush.
  `  pool *= clamp((wet - ${DAMP.toFixed(2)}) / ${(1 - DAMP).toFixed(2)}, 0.0, 1.0) * (1.0 - snowAlong);\n` +
  // And not where snow lies on it.
  "  float damp = wet * (1.0 - snowLain);\n" +
  // By the road's own face, not a stone's: water lies level over the grit, and a sky mirrored stone by stone
  // is a road strewn with salt (#512).
  "  float graze = pow(1.0 - clamp(dot(roadFlat, normalize(vViewPosition)), 0.0, 1.0), 4.0);\n" +
  // A pool looked down at is water still: it mirrors a good part of the sky from above too, or it is a dark stain.
  "  float mirror = mix(0.04, 0.3, pool);\n" +
  "  outgoingLight *= 1.0 - damp * mix(0.3, 0.36, pool);\n" +
  "  outgoingLight = mix(outgoingLight, wetSky, damp * mix(0.35, 1.0, pool) * (mirror + (1.0 - mirror) * graze));\n" +
  // Rain lands on it (#518): a ring on a pool stirs the sky in it, a flash where a drop meets the asphalt. By
  // the sky's own light: at night they are hardly seen. Not where snow lies; and far away, where a ring is
  // smaller than a pixel, they are the road's mean, which is the road without them.
  "  if (rain.x > 0.0) {\n" +
  `    vec2 here = vec2(metres.x, vAlong * ${ROAD_TILE.toFixed(1)});\n` +
  `    float near = 1.0 - smoothstep(${(RING * 0.6).toFixed(3)}, ${(RING * 1.6).toFixed(3)}, max(fwidth(here.x), fwidth(here.y)));\n` +
  "    if (near > 0.0) {\n" +
  "      vec2 landed = wetDrops(here, rain) * near * damp * (1.0 - snowAlong);\n" +
  "      outgoingLight = max(vec3(0.0), outgoingLight + wetSky * (landed.x * pool * 0.3 + landed.y * (1.0 - pool) * 0.45));\n" +
  "    }\n" +
  "  }\n" +
  "}\n";

/** How many of the grit's cells a metre has, three sizes of them. Each times
 * the road's pattern is a whole number: the grit comes round with the
 * pattern, and has no seam where the pattern begins again. */
const GRIT = { fine: 90, coarse: 41, gap: 63 } as const;
const GRAIN_VERTEX_PARS = "attribute float along; varying float vAlong;\n";
const GRAIN_VERTEX = "vAlong = along;\n";
/** Soft noise that comes round every `period` cells along the road, and the
 * sun's light as it reaches the road: in a shadow, none. */
const GRAIN_PARS =
  "uniform float grain; varying float vAlong;\n" +
  "float gritNoise(vec2 p, float period) { vec2 i = floor(p); vec2 f = fract(p); f = f * f * (3.0 - 2.0 * f); float y0 = mod(i.y, period); float y1 = mod(i.y + 1.0, period); return mix(mix(wetHash(vec2(i.x, y0)), wetHash(vec2(i.x + 1.0, y0)), f.x), mix(wetHash(vec2(i.x, y1)), wetHash(vec2(i.x + 1.0, y1)), f.x), f.y); }\n" +
  "vec3 roadSun = vec3(0.0);\n";
/** How much of a thing with `cells` of it to a metre is seen: all of it
 * while a cell is some pixels wide, none once a pixel covers most of a cell.
 * What is not seen is its mean: a road far away does not glitter. */
const seen = (cells: number) => `(1.0 - smoothstep(0.3, 0.8, roadPx * ${cells.toFixed(1)}))`;
/** The means of the grit's stones and gaps, as the noise gives them. */
const MEAN = { fine: 0.243, coarse: 0.181, gap: 0.181 } as const;
/**
 * Asphalt's own look (#512), where the road's picture is read: stones and the
 * dark gaps between, patches, stains, the wheels' tracks, cracks.
 *
 * The stones are counted by `vAlong`, metres along the road from near the
 * chunk's own start: the road's own count, from the course's start, has
 * steps of millimetres by the 30th kilometre, and a stone is a centimetre.
 * What is slow (patches, stains, tracks, cracks) is counted from the
 * course's start, as the pools are.
 */
const GRAIN =
  `vec2 roadAt = vMapUv * vec2(${(2 * HALF_WIDTH).toFixed(1)}, ${ROAD_TILE.toFixed(1)});\n` +
  `vec2 stones = vec2(roadAt.x, vAlong * ${ROAD_TILE.toFixed(1)});\n` +
  // Metres of road to a pixel.
  "float roadPx = max(fwidth(stones.x), fwidth(stones.y));\n" +
  // The relief, metres.
  "float roadRelief = 0.0;\n" +
  "if (grain > 0.0) {\n" +
  `  float seeFine = ${seen(GRIT.fine)};\n` +
  `  float seeCoarse = ${seen(GRIT.coarse)};\n` +
  `  float seeGap = ${seen(GRIT.gap)};\n` +
  `  float fine = gritNoise(stones * ${GRIT.fine.toFixed(1)}, ${(ROAD_TILE * GRIT.fine).toFixed(1)});\n` +
  `  float coarse = gritNoise(stones * ${GRIT.coarse.toFixed(1)} + 13.0, ${(ROAD_TILE * GRIT.coarse).toFixed(1)});\n` +
  `  float gap = gritNoise(stones * ${GRIT.gap.toFixed(1)} + 29.0, ${(ROAD_TILE * GRIT.gap).toFixed(1)});\n` +
  // Stones lighter than what binds them, and the dark gaps between: asphalt is speckled, not mottled.
  `  float stone = 0.9 * mix(${MEAN.fine}, smoothstep(0.5, 0.85, fine), seeFine) + 0.5 * mix(${MEAN.coarse}, smoothstep(0.55, 0.9, coarse), seeCoarse);\n` +
  `  float grit = 0.95 * stone - 0.4 * mix(${MEAN.gap}, smoothstep(0.55, 0.9, gap), seeGap);\n` +
  `  float patchy = mix(0.5, wetNoise(roadAt * 7.0 + 3.0), ${seen(7)});\n` +
  "  float stain = wetNoise(roadAt * vec2(0.8, 0.28) + 9.0);\n" +
  // A lane's middle is a quarter of the road from its middle; a wheel runs 0.75 m either side of that.
  `  float fromLane = abs(abs(roadAt.x - ${HALF_WIDTH.toFixed(1)}) - ${(HALF_WIDTH / 2).toFixed(2)});\n` +
  "  float track = 1.0 - smoothstep(0.18, 0.5, abs(fromLane - 0.75) + (wetNoise(roadAt * vec2(0.9, 0.2) + 21.0) - 0.5) * 0.3);\n" +
  "  float seam = abs(wetNoise(roadAt * vec2(1.4, 0.6) + 60.0) - 0.5);\n" +
  // A crack is a centimetre wide.
  `  float crack = (1.0 - smoothstep(0.0, 0.012, seam)) * smoothstep(0.52, 0.68, wetNoise(roadAt * 0.13 + 80.0)) * ${seen(60)};\n` +
  "  roadRelief = 0.0006 * ((fine - 0.5) * seeFine + (coarse - 0.5) * seeCoarse) - 0.002 * crack;\n" +
  // Paint has no grit of its own and is not worn as asphalt is: a crack goes through it all the same.
  "  float paint = 0.0;\n" +
  "  #ifdef USE_MAP\n" +
  "  paint = smoothstep(0.3, 0.55, max(sampledDiffuseColor.r, max(sampledDiffuseColor.g, sampledDiffuseColor.b)));\n" +
  "  #endif\n" +
  "  diffuseColor.rgb *= max(0.0, 1.0 + grain * ((grit + (patchy - 0.5) * 0.2 + track * 0.16) * (1.0 - paint) + (stain - 0.5) * 0.5 - crack * 0.5));\n" +
  "}\n";
/** The relief of the grit: the road's face leans by it, as a bump map's
 * would, by its height in metres. `roadFlat` is the face as it was: water
 * mirrors by that. */
const GRAIN_RELIEF =
  "vec3 roadFlat = normal;\n" +
  "if (grain > 0.0) {\n" +
  // Snow and standing water lie level over the grit.
  `  roadRelief *= (1.0 - snowLain) * (1.0 - 0.8 * clamp((wet - ${DAMP.toFixed(2)}) / ${(1 - DAMP).toFixed(2)}, 0.0, 1.0));\n` +
  "  vec3 reliefX = dFdx(-vViewPosition);\n" +
  "  vec3 reliefY = dFdy(-vViewPosition);\n" +
  "  vec3 r1 = cross(reliefY, normal);\n" +
  "  vec3 r2 = cross(normal, reliefX);\n" +
  "  float det = dot(reliefX, r1);\n" +
  "  vec3 slope = sign(det) * (dFdx(roadRelief) * r1 + dFdy(roadRelief) * r2);\n" +
  "  normal = normalize(abs(det) * normal - grain * slope);\n" +
  "}\n";
/** Where three.js lights a thing by the suns, the first sun's light is kept
 * as it reaches the road, its shadows taken: the glint is of that. */
const SUN_LIGHTS = "getDirectionalLightInfo( directionalLight, directLight );";
const SUN_KEPT = "#if UNROLLED_LOOP_INDEX == 0\n\t\troadSun = directLight.color;\n\t\t#endif\n\t\t";
export function sunKept(lights: string): string {
  const from = lights.indexOf(SUN_LIGHTS);
  const at = lights.indexOf("RE_Direct(", from);
  return from < 0 || at < 0 ? lights : lights.slice(0, at) + SUN_KEPT + lights.slice(at);
}
/** The sun's glint in the grit: none in a shadow, none under snow. A matte thing has no shine of its own. */
const GRAIN_GLINT =
  "#if NUM_DIR_LIGHTS > 0\n" +
  "if (grain > 0.0) {\n" +
  "  vec3 between = normalize(directionalLights[0].direction + normalize(vViewPosition));\n" +
  "  outgoingLight += roadSun * pow(max(dot(normal, between), 0.0), 22.0) * 0.12 * grain * (1.0 - snowLain);\n" +
  "}\n" +
  "#endif\n";

/** Snow on a road (#478), in the road's shader, where the road's stations
 * say it lies (`snow`, 0…1 in every corner): the road is ridden clear, and
 * snow is left along its edges, up to a metre in, in drifts of uneven
 * width, with a thin dusting on the rest; the asphalt between is dark with
 * the damp. Where the snow begins along the road it comes in patches, as
 * on the ground beside. */
const SNOW_VERTEX_PARS = "attribute float snow; varying float vSnow;\n";
const SNOW_VERTEX = "vSnow = snow;\n";
const SNOW_PARS = "varying float vSnow; uniform vec3 snowTint;\n";
const SNOW =
  "float snowLain = 0.0;\n" +
  "float snowAlong = 0.0;\n" +
  // Read before the road's snow is asked about: how fast a thing changes on the screen is not told inside an `if`.
  `float snowFar = clamp(fwidth(vMapUv.y * ${ROAD_TILE.toFixed(1)}) * 1.2, 0.0, 1.0);\n` +
  "if (vSnow > 0.0) {\n" +
  `  vec2 across = vMapUv * vec2(${(2 * HALF_WIDTH).toFixed(1)}, ${ROAD_TILE.toFixed(1)});\n` +
  `  float lain = smoothstep(${LAIN[0].toFixed(2)}, ${LAIN[1].toFixed(2)}, vSnow + (wetNoise(across * 0.6 + 17.0) - 0.5) * 0.5);\n` +
  "  snowAlong = lain;\n" +
  // How far in from the nearer edge; the drifts are long along the road.
  `  float in_ = min(across.x, ${(2 * HALF_WIDTH).toFixed(1)} - across.x);\n` +
  "  float drift = 1.0 - smoothstep(0.35, 1.15, in_ + (wetNoise(across * vec2(1.3, 0.25) + 5.0) - 0.5) * 0.9);\n" +
  "  float dust = 0.18 * wetNoise(across * 0.9 + 40.0);\n" +
  // Far away a drift is narrower than a pixel: there the road is the mean of its snow, and does not glitter.
  "  snowLain = lain * mix(max(drift, dust), 0.3, snowFar);\n" +
  "  diffuseColor.rgb = mix(diffuseColor.rgb * (1.0 - 0.25 * lain), snowTint, snowLain);\n" +
  "}\n";

/** Lines that glow (#440) do not glow through the snow that lies on them. */
const SNOW_GLOW = "totalEmissiveRadiance *= 1.0 - snowLain;\n";

/** How wet a road's material is, and the sky it mirrors: the uniforms of its shader. */
export interface Wet {
  wet: { value: number };
  wetSky: { value: Color };
  /** How much of the rain lands, 0…1, and the rain's clock, seconds (#518). */
  rain: { value: Vector2 };
}

/** Asphalt with its lines, drawn once in the style's colours: solid edges,
 * a broken middle (3 m of line in 13 m of road). Dry until its `userData.wet`
 * is told otherwise. */
export function roadMaterial(anisotropy: number, look: Style["road"] = NATURAL.road, snow: Rgb = NATURAL.ground.snow): MeshLambertMaterial {
  const w = 128;
  const h = 512;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = look.asphalt;
  ctx.fillRect(0, 0, w, h);
  // Grit: asphalt is never one color. The same grit every time. Painted only where the shader's own is not
  // asked for: a dot of this picture is 5 cm of road, a blot beside a stone.
  const base = new Color(look.asphalt).convertLinearToSRGB();
  for (let i = 0; i < ((look.grain ?? 1) > 0 ? 0 : 5000); i++) {
    const by = -11 + Math.floor(hash2(i, 1) * 34);
    const part = (c: number, more: number) => Math.max(0, Math.min(255, Math.round(c * 255) + by + more));
    ctx.fillStyle = `rgb(${part(base.r, 0)},${part(base.g, 0)},${part(base.b, -2)})`;
    ctx.fillRect(hash2(i, 2) * w, hash2(i, 3) * h, 1.5, 1.5);
  }
  const lines = (on: CanvasRenderingContext2D) => {
    on.fillStyle = look.line;
    on.fillRect(5, 0, 3, h);
    on.fillRect(w - 8, 0, 3, h);
    on.fillRect(w / 2 - 1.5, 0, 3, (h * 3) / ROAD_TILE);
  };
  lines(ctx);
  const texture = (of: HTMLCanvasElement) => {
    const map = new CanvasTexture(of);
    map.colorSpace = SRGBColorSpace;
    map.wrapT = RepeatWrapping;
    map.anisotropy = anisotropy;
    return map;
  };
  const material = new MeshLambertMaterial({ map: texture(canvas) });
  if (look.glow) {
    // Lines that glow (#440): the same lines on nothing, as the road's own light.
    const alight = document.createElement("canvas");
    alight.width = w;
    alight.height = h;
    const only = alight.getContext("2d")!;
    only.fillStyle = "#000000";
    only.fillRect(0, 0, w, h);
    lines(only);
    material.emissiveMap = texture(alight);
    material.emissive = new Color(1, 1, 1);
    material.emissiveIntensity = look.glow;
  }
  const wet: Wet = { wet: { value: 0 }, wetSky: { value: new Color(0, 0, 0) }, rain: { value: new Vector2(0, 0) } };
  material.userData.wet = wet;
  // The snow that lies on it, in the colour given: the ground's beside it.
  const lain = { snowTint: { value: new Color(snow[0], snow[1], snow[2]) }, grain: { value: look.grain ?? 1 } };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, wet, lain);
    shader.vertexShader = SNOW_VERTEX_PARS + GRAIN_VERTEX_PARS + shader.vertexShader.replace("#include <begin_vertex>", `#include <begin_vertex>\n${SNOW_VERTEX}${GRAIN_VERTEX}`);
    shader.fragmentShader =
      WET_PARS +
      SNOW_PARS +
      GRAIN_PARS +
      shader.fragmentShader
        // The asphalt's look first: the snow lies over it.
        .replace("#include <map_fragment>", `#include <map_fragment>\n${GRAIN}${SNOW}`)
        .replace("#include <normal_fragment_begin>", `#include <normal_fragment_begin>\n${GRAIN_RELIEF}`)
        .replace("#include <lights_fragment_begin>", sunKept(ShaderChunk.lights_fragment_begin))
        .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>\n${SNOW_GLOW}`)
        // The glint before the wet: water dims it with the rest.
        .replace("#include <opaque_fragment>", `${GRAIN_GLINT}${WET}#include <opaque_fragment>`);
  };
  // A program of its own: not the one a plain material of the same kind has. Every road shares it, each with its
  // own uniforms: nothing of a style may be written into the shader's text unless it is written into this key too.
  material.customProgramCacheKey = () => "road";
  return material;
}

/** Which of the far grid's cells the corridor's own ground covers. */
function coveredCells(road: Road, cell: number, reach: number): Set<number> {
  const out = new Set<number>();
  const r = Math.floor(reach / cell);
  for (let i = 0; i < road.n; i += 20) {
    const cx = Math.floor(road.x[i] / cell);
    const cz = Math.floor(road.z[i] / cell);
    for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) if (dx * dx + dz * dz <= r * r) out.add((cx + dx + 32768) * 65536 + (cz + dz + 32768));
  }
  return out;
}

/** The far grid's step, and how far past the course it goes, metres. */
const FAR_STEP = 350;
export const FAR_MARGIN = 30_000;
/** The far sheet lies this much under the terrain, so the corridor's ground
 * is the one seen where both are; and far under it near the road. */
const FAR_BIAS = 6;
const FAR_SUNK = 150;
/** Past the corridor's own ground the far sheet's land is no lower than this
 * over the sea's level, metres: a plain by the sea, a few metres over it,
 * would else lie under the water's sheet for being drawn `FAR_BIAS` low, and
 * show through it in patches where the depth buffer cannot tell the two
 * apart (#454). */
const FAR_SHORE = 1.5;
/** The corridor's ground reaches no farther from the road than this, metres:
 * the corridor, a square of the grid's coarsest and a step of the far sheet.
 * Nearer, the far sheet keeps `FAR_BIAS` under the terrain whatever the sea. */
const FAR_BESIDE = CORRIDOR + 1600 + FAR_STEP;
/** Far away a corner under the shore's line is the sea's when it lies this
 * far under the sea's level, metres, or when `FAR_AROUND` of the eight
 * corners about it are under the shore's line too. A plain by the sea has
 * hollows; one corner of the coarse sheet sunk for one is a lake of six
 * triangles in the middle of the plain. */
const FAR_SEA = 1;
const FAR_AROUND = 5;

/** Whether the far sheet's corner at (`x`, `z`), `y` high, is the sea's. */
function inSea(ground: Ground, x: number, z: number, y: number): boolean {
  const shore = ground.sea > -QUAY ? Math.max(ground.sea + SHORE, SEA_FLAT) : ground.sea + SHORE;
  if (y >= shore) return false;
  if (y < ground.sea - FAR_SEA) return true;
  let around = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      if ((dx !== 0 || dz !== 0) && ground.terrain(x + dx * FAR_STEP, z + dz * FAR_STEP) < shore) around++;
    }
  }
  return around >= FAR_AROUND;
}

/** The hills to the horizon: one coarse sheet around the whole course. */
export function farHills(road: Road, ground: Ground): BufferGeometry {
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < road.n; i++) {
    x0 = Math.min(x0, road.x[i]);
    x1 = Math.max(x1, road.x[i]);
    z0 = Math.min(z0, road.z[i]);
    z1 = Math.max(z1, road.z[i]);
  }
  x0 -= FAR_MARGIN;
  z0 -= FAR_MARGIN;
  const width = Math.ceil((x1 + FAR_MARGIN - x0) / FAR_STEP) + 1;
  const rows = Math.ceil((z1 + FAR_MARGIN - z0) / FAR_STEP) + 1;
  // A triangle with a sunk corner must lie wholly under the corridor.
  const cell = 150;
  const covered = coveredCells(road, cell, CORRIDOR - 1.5 * FAR_STEP - cell);
  const beside = coveredCells(road, cell, FAR_BESIDE);
  const pos = new Float32Array(rows * width * 3);
  const normal = new Float32Array(rows * width * 3);
  const color = new Float32Array(rows * width * 3);
  let k = 0;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < width; c++) {
      const x = x0 + c * FAR_STEP;
      const z = z0 + r * FAR_STEP;
      const y = ground.terrain(x, z);
      const gx = -(ground.terrain(x + FAR_STEP, z) - y) / FAR_STEP;
      const gz = -(ground.terrain(x, z + FAR_STEP) - y) / FAR_STEP;
      const at = (Math.floor(x / cell) + 32768) * 65536 + (Math.floor(z / cell) + 32768);
      pos[k] = x;
      pos[k + 1] = covered.has(at) || inSea(ground, x, z, y) ? y - FAR_SUNK : beside.has(at) ? y - FAR_BIAS : Math.max(y - FAR_BIAS, ground.sea + FAR_SHORE);
      pos[k + 2] = z;
      const len = Math.hypot(gx, 1, gz);
      normal[k] = gx / len;
      normal[k + 1] = 1 / len;
      normal[k + 2] = gz / len;
      // Slopes look gentler on a coarse grid: count them steeper for rock.
      color.set(groundColor(x, z, { y, gx, gz, slope: Math.hypot(gx, gz) * 1.6, road: Infinity, cover: ground.cover(x, z) }, ground.sea, ground.palette, ground.snow), k);
      k += 3;
    }
  }
  return geometry(pos, normal, stripIndices(pos, rows, width), { color: new BufferAttribute(color, 3) });
}

/** How far from the road trees are planted, metres. */
export const TREE_RANGE = 320;

/** The trees beside stations `s0`…`s1`, one a cell at most; `seen` holds
 * the cells other stretches of the road already planted. */
export function treesBeside(road: Road, ground: Ground, s0: number, s1: number, seen: Set<number>): Tree[] {
  const probes: number[] = [];
  for (let s = s0; s <= s1; s += 8) probes.push(s);
  if (probes[probes.length - 1] !== s1) probes.push(s1);
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (const s of probes) {
    x0 = Math.min(x0, road.x[s]);
    x1 = Math.max(x1, road.x[s]);
    z0 = Math.min(z0, road.z[s]);
    z1 = Math.max(z1, road.z[s]);
  }
  const out: Tree[] = [];
  const range2 = TREE_RANGE * TREE_RANGE;
  const cx1 = Math.floor((x1 + TREE_RANGE) / TREE_CELL);
  const cz1 = Math.floor((z1 + TREE_RANGE) / TREE_CELL);
  for (let cx = Math.floor((x0 - TREE_RANGE) / TREE_CELL); cx <= cx1; cx++) {
    for (let cz = Math.floor((z0 - TREE_RANGE) / TREE_CELL); cz <= cz1; cz++) {
      const x = (cx + 0.5) * TREE_CELL;
      const z = (cz + 0.5) * TREE_CELL;
      if (!probes.some((s) => (road.x[s] - x) ** 2 + (road.z[s] - z) ** 2 <= range2)) continue;
      const key = (cx + 32768) * 65536 + (cz + 32768);
      if (seen.has(key)) continue;
      seen.add(key);
      const tree = treeIn(cx, cz, ground);
      if (tree) out.push(tree);
    }
  }
  return out;
}

function painted(g: BufferGeometry, rgb: [number, number, number], leaf = false): BufferGeometry {
  const flat = g.index ? g.toNonIndexed() : g;
  const n = flat.getAttribute("position").count;
  const color = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) color.set(rgb, i * 3);
  flat.setAttribute("color", new BufferAttribute(color, 3));
  // What a season repaints, and takes off in winter.
  flat.setAttribute("leaf", new BufferAttribute(new Float32Array(n).fill(leaf ? 1 : 0), 1));
  flat.deleteAttribute("uv");
  return flat;
}

const TRUNK: [number, number, number] = [0.22, 0.15, 0.09];

/** The two trees of the spike, low-poly, a few dozen triangles each: the
 * real ones come from the asset build (#437). */
export function treeModels(): { conifer: BufferGeometry; broadleaf: BufferGeometry } {
  const conifer = mergeGeometries([
    painted(new CylinderGeometry(0.16, 0.24, 2.2, 5, 1, true).translate(0, 1.1, 0), TRUNK),
    painted(new ConeGeometry(2.3, 4.6, 7, 1, true).translate(0, 4, 0), [0.1, 0.26, 0.14], true),
    painted(new ConeGeometry(1.7, 4, 7, 1, true).translate(0, 6.4, 0), [0.12, 0.3, 0.16], true),
    painted(new ConeGeometry(1.05, 3, 7, 1, true).translate(0, 8.4, 0), [0.14, 0.33, 0.18], true),
  ]);
  const broadleaf = mergeGeometries([
    painted(new CylinderGeometry(0.2, 0.3, 3.4, 5, 1, true).translate(0, 1.7, 0), TRUNK),
    painted(new IcosahedronGeometry(2.7, 0).scale(1, 0.85, 1).translate(0, 5.2, 0), [0.2, 0.38, 0.12], true),
    painted(new IcosahedronGeometry(1.8, 0).translate(1.5, 4.3, 0.6), [0.24, 0.42, 0.14], true),
  ]);
  return { conifer, broadleaf };
}

/** The models' material: colours in the corners, every face lit flat. A
 * house's; a tree's is `treeMaterial`. Given `glow` (#440), the corners a
 * model marks as glowing are drawn in their own colour that many times
 * over, whatever the light: neon at night. Its tint is the neon's colour. */
export function modelMaterial(glow = 0): MeshLambertMaterial {
  const material = new MeshLambertMaterial({ vertexColors: true, flatShading: true });
  if (glow > 0) {
    const glowing = { value: glow };
    material.userData.glowing = glowing;
    material.onBeforeCompile = (shader) => {
      shader.uniforms.glowing = glowing;
      shader.vertexShader = `attribute float glow; varying float vGlow;\n${shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\nvGlow = glow;")}`;
      shader.fragmentShader = `uniform float glowing; varying float vGlow;\n${shader.fragmentShader.replace("#include <opaque_fragment>", "outgoingLight = mix(outgoingLight, vColor.rgb * glowing, vGlow);\n#include <opaque_fragment>")}`;
    };
    // A program of its own; how bright is a uniform, so every style that glows shares it.
    material.customProgramCacheKey = () => "glow";
  }
  return material;
}

/** What three.js does with a thing's own tint, and what a tree does with it. */
const TINT_ALL = "vColor.rgb *= instanceColor.rgb;";
const TINT_LEAVES = "vColor.rgb *= mix( vec3( 1.0 ), instanceColor.rgb, leaf );";

/** The trees' material: a tree's tint colours its leaves and not its wood
 * (#438), by the `leaf` of every corner: an autumn's red is the crown's,
 * and the trunk under it stays a trunk. */
export function treeMaterial(glow = 0): MeshLambertMaterial {
  const material = modelMaterial(glow);
  const glowing = material.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    glowing.call(material, shader, renderer);
    shader.vertexShader = `attribute float leaf;\n${shader.vertexShader.replace("#include <color_vertex>", ShaderChunk.color_vertex.replace(TINT_ALL, TINT_LEAVES))}`;
  };
  // A program of its own: not the one a plain material of the same kind has.
  material.customProgramCacheKey = () => (glow > 0 ? "tree-glow" : "tree");
  return material;
}

const WHITE: Rgb = [1, 1, 1];

/** Which of a kind's `n` models a tree is: the same tree, the same model. */
export function variantOf(tree: Tree, n: number): number {
  return Math.floor(((tree.shade * 97) % 1) * n);
}

/** One draw call for all of `trees` of one kind, each tinted between the
 * two colours of `tints` by its shade; and, given `leaves` (for a model
 * whose leaves take their colour from the tint), by one of those colours,
 * the same tree the same one. Under `treeMaterial` the tint is the leaves'. */
export function plant(model: BufferGeometry, material: Material, trees: Tree[], tints: [Rgb, Rgb] = NATURAL.trees.tint, leaves: Rgb[] | null = null): InstancedMesh {
  const mesh = new InstancedMesh(model, material, trees.length);
  const m = new Matrix4();
  const q = new Quaternion();
  const up = new Vector3(0, 1, 0);
  const tint = new Color();
  const [from, to] = tints;
  trees.forEach((t, i) => {
    q.setFromAxisAngle(up, t.turn);
    m.compose(new Vector3(t.x, t.y, t.z), q, new Vector3(t.scale, t.scale * (0.9 + t.shade * 0.3), t.scale));
    mesh.setMatrixAt(i, m);
    const leaf = leaves ? leaves[Math.floor(((t.shade * 53) % 1) * leaves.length)] : WHITE;
    mesh.setColorAt(i, tint.setRGB(lerp(from[0], to[0], t.shade) * leaf[0], lerp(from[1], to[1], t.shade) * leaf[1], lerp(from[2], to[2], t.shade) * leaf[2]));
  });
  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingSphere();
  return mesh;
}

/** Clouds as the sky's shader draws them: four layers of soft noise over
 * the plane the sky is taken for, 0…1 at a place of it. */
const CLOUDS =
  softNoise("cloud") +
  "float cloudy(vec2 p) { float v = 0.0; float a = 0.5; for (int k = 0; k < 4; k++) { v += a * cloudNoise(p); p = p * 2.03 + 17.0; a *= 0.5; } return v / 0.9375; }\n";

/** The sky: a dome, pale at the horizon (the fog's color) and blue above,
 * and `glow` around where the sun stands, as much of it as `glowing` says
 * (the uniforms of those names: none until told). Clouds over `clouds` of
 * it (#439), `cloudLit` above and `cloudShade` underneath, moved by `drift`
 * over the sky's plane: none until told likewise. */
export function skyDome(horizon: Color, zenith: Color): Mesh {
  const material = new ShaderMaterial({
    side: BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      horizon: { value: horizon },
      zenith: { value: zenith },
      glow: { value: new Color(0, 0, 0) },
      glowing: { value: 0 },
      sunAt: { value: new Vector3(0, 1, 0) },
      // The clouds (#439): how much of the sky they cover, their colours above and underneath, and how far they have drifted.
      clouds: { value: 0 },
      cloudLit: { value: new Color(1, 1, 1) },
      cloudShade: { value: new Color(0.6, 0.6, 0.6) },
      drift: { value: new Vector2() },
    },
    vertexShader: "varying vec3 dir; void main() { dir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader:
      "uniform vec3 horizon; uniform vec3 zenith; uniform vec3 glow; uniform float glowing; uniform vec3 sunAt; uniform float clouds; uniform vec3 cloudLit; uniform vec3 cloudShade; uniform vec2 drift; varying vec3 dir;\n" +
      CLOUDS +
      "void main() { vec3 d = normalize(dir); float h = clamp(d.y, 0.0, 1.0); vec3 sky = mix(horizon, zenith, pow(h, 0.55)); float near = pow(max(dot(d, sunAt), 0.0), 6.0) * (1.0 - h); sky = mix(sky, glow, glowing * near * 0.8);\n" +
      "  if (clouds > 0.0 && d.y > 0.0) { float n = cloudy(d.xz / (d.y + 0.14) * 1.3 + drift); float edge = mix(0.74, 0.16, clouds); float there = smoothstep(edge - 0.13, edge + 0.13, n) * smoothstep(0.0, 0.1, d.y); sky = mix(sky, mix(cloudLit, cloudShade, smoothstep(edge, edge + 0.4, n)), there); }\n" +
      "  gl_FragColor = vec4(sky, 1.0);\n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n}",
  });
  const mesh = new Mesh(new SphereGeometry(1, 24, 12), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  return mesh;
}
