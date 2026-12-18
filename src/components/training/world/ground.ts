import type { HeightField } from "./dem";
import { fbm, hash2, lerp, smoothstep } from "./geo";
import { Cover, type Places } from "./places";
import { SHOULDER, type Road, type RoadIndex } from "./road";
import { NATURAL, type GroundPalette, type Rgb, type Snow } from "./style";

export { SHOULDER };
/** Where the cut or the fill has met the natural slope. No more than a cell
 * of the road's index (32 m): `RoadIndex.nearest` looks no farther. */
export const BLEND_OUT = 28;
/** The terrain bends to the road's height: wholly within the first of
 * these of it, not at all beyond the second, metres. */
export const WARP_IN = 40;
export const WARP_OUT = 140;
/** A road that stays over this is over the sea, at 0, metres. A lower one
 * is a shore's road, a quay: the sea stays, this far under the road's
 * lowest point, so that the land at the road's height is land (more than
 * the meshes' `SHORE` over the sea) and the sea's bed stays under it. */
const SEA_SHORE = 1;
/** A road lower than this is in a polder, metres, and the sea goes
 * `SEA_UNDER` below it. (A polder by the sea loses its sea so: telling
 * water from land there wants a map of the water.) */
const POLDER = -0.5;
const SEA_UNDER = 12;
/** The roadbed under the asphalt, metres below it. */
const BED = 0.12;
/** No trees above this height, metres, thinning from `TREE_THIN`. */
export const TREE_LINE = 2100;
export const TREE_THIN = 1700;

/** One point of the ground. */
export interface Spot {
  y: number;
  /** The slope: rise over run. */
  slope: number;
  /** The normal, up: (−dy/dx, 1, −dy/dz), not unit. */
  gx: number;
  gz: number;
  /** Metres to the road, or `BLEND_OUT` and beyond as one. */
  road: number;
  /** What covers the ground there (#436); left out where no places are
   * known, and the terrain's own rule of thumb holds. */
  cover?: Cover;
}

/** The ground of the world: the terrain, cut and filled along the road. One
 * function of the place, so sheets of mesh that overlap (a hairpin's inside)
 * lie on one surface. */
export class Ground {
  /** Where no tile came: the road's mean height, so the world is a plain. */
  private fallback: number;
  /** The sea's level: 0, or well under a road that goes below it. Land
   * under the sea's level is real (a polder, a salt lake's shore), and a
   * sheet of water at 0 would stand over the road and the rider there. */
  readonly sea: number;
  /** At every fourth station: the road's height over the terrain's. */
  private above: Float32Array;
  /** What stands where (#436): given once it is known, after the ground. */
  places: Places | null = null;
  /** The colours the ground is drawn in: the style's. */
  palette: GroundPalette = NATURAL.ground;
  /** Where snow lies: the season's. */
  snow: Snow = SNOW;

  constructor(
    private near: HeightField,
    private far: HeightField,
    road: Road,
    private index: RoadIndex,
  ) {
    let sum = 0;
    for (let i = 0; i < road.n; i++) sum += road.elevation[i];
    this.fallback = sum / road.n;
    let lowest = Infinity;
    for (let i = 0; i < road.n; i++) lowest = Math.min(lowest, road.y[i]);
    this.sea = lowest > SEA_SHORE ? 0 : lowest >= POLDER ? lowest - SEA_SHORE : lowest - SEA_UNDER;
    this.above = new Float32Array(road.n);
    for (let i = 0; i < road.n; i += 4) this.above[i] = road.y[i] - this.terrain(road.x[i], road.z[i]);
  }

  /** How much the terrain is moved at a place to meet the road. Its tiles
   * are too coarse to know a road's bench on a slope, and the track is not
   * where the tiles think: on a mountainside the road ends up many metres
   * above or under them. Cut into the terrain as it is, that is a cliff by
   * the road; so the whole slope near the road moves to it instead, by the
   * difference at the stations around, the near ones counting most. */
  private warp(x: number, z: number): number {
    let sum = 0;
    let weight = 0;
    let best = Infinity;
    this.index.around(x, z, WARP_OUT, (i, d2) => {
      const w = 1 / (d2 + 64) ** 2;
      sum += w * this.above[i];
      weight += w;
      if (d2 < best) best = d2;
    });
    return weight === 0 ? 0 : (sum / weight) * (1 - smoothstep(WARP_IN, WARP_OUT, Math.sqrt(best)));
  }

  /** The land: the terrain, moved to meet the road near it. */
  land(x: number, z: number): number {
    return this.terrain(x, z) + this.warp(x, z);
  }

  /** The terrain as its tiles give it: the fine ones where they are. */
  terrain(x: number, z: number): number {
    const fine = this.near.at(x, z);
    if (!Number.isNaN(fine)) return fine;
    const coarse = this.far.at(x, z);
    return Number.isNaN(coarse) ? this.fallback : coarse;
  }

  /** The ground's height: the roadbed at the road, the terrain away from
   * it, eased between: a cutting where the slope stood above the road, a
   * fill where it fell away. */
  height(x: number, z: number): number {
    const base = this.land(x, z);
    const near = this.index.nearest(x, z, BLEND_OUT);
    if (!near) return base;
    // The road's own height on the road and its shoulder; farther, every
    // near stretch's.
    const bed = lerp(near.y, near.among, smoothstep(SHOULDER, SHOULDER + 6, near.dist));
    return lerp(bed - BED, base, smoothstep(SHOULDER, BLEND_OUT, near.dist));
  }

  /** The height, the slope and the road's distance at a place; the slope
   * over `eps` metres. */
  spot(x: number, z: number, eps: number): Spot {
    const y = this.height(x, z);
    const gx = -(this.height(x + eps, z) - y) / eps;
    const gz = -(this.height(x, z + eps) - y) / eps;
    const near = this.index.nearest(x, z, BLEND_OUT);
    return { y, gx, gz, slope: Math.hypot(gx, gz), road: near ? near.dist : BLEND_OUT, cover: this.cover(x, z) };
  }

  /** What covers the ground at a place, if the places are known. */
  cover(x: number, z: number): Cover | undefined {
    return this.places?.coverAt(x, z);
  }
}

/** Fields lie in strips this wide, metres, each of its own crop. */
const FIELD = 90;
/** Water is drawn no nearer the road than this, metres, and whole from
 * the second on: the road's bank is dry. */
const WATER_FROM = 9;
const WATER_WHOLE = 16;

/** How a cover tints the ground under it. */
function tint(out: Rgb, cover: Cover, x: number, z: number, p: GroundPalette) {
  switch (cover) {
    case Cover.Wood:
      return mix(out, p.forest, 0.65);
    case Cover.Scrub:
      return mix(out, p.forest, 0.3);
    case Cover.Farmland:
      return mix(out, hash2(Math.floor(x / FIELD), Math.floor(z / FIELD)) < 0.5 ? p.fieldA : p.fieldB, 0.8);
    case Cover.Park:
      return mix(out, p.lawn, 0.7);
    case Cover.Town:
      return mix(out, p.yard, 0.4);
    case Cover.Wetland:
      return mix(out, p.marsh, 0.7);
    case Cover.Sand:
      return mix(out, p.sand, 0.9);
    case Cover.Rock:
      return mix(out, p.rock, 0.85);
    case Cover.Ice:
      return mix(out, p.snow, 0.9);
    default:
  }
}

function mix(out: Rgb, c: Rgb, t: number) {
  out[0] = lerp(out[0], c[0], t);
  out[1] = lerp(out[1], c[1], t);
  out[2] = lerp(out[2], c[2], t);
}

/** Where snow lies unless a season says another: on the heights. */
export const SNOW: Snow = { from: 2800, steep: 0.9 };

/** The ground's color at a place (linear RGB), of the style's palette `p`:
 * meadow in patches, rock where it is steep, snow where `snow` says (up high,
 * unless it is winter), gravel by the road. */
export function groundColor(x: number, z: number, spot: Spot, sea = 0, p: GroundPalette = NATURAL.ground, snow: Snow = SNOW): Rgb {
  const out: Rgb = [...p.grassA];
  mix(out, p.grassB, fbm(x / 140, z / 140));
  mix(out, p.dry, smoothstep(0.5, 0.75, fbm(x / 520 + 40, z / 520 - 12)) * 0.7);
  if (spot.cover !== undefined) tint(out, spot.cover, x, z, p);
  // Thin grass and scree toward the heights.
  mix(out, p.dry, smoothstep(1800, 2400, spot.y) * 0.5);
  mix(out, p.rock, smoothstep(2200, 2800, spot.y) * 0.6);
  mix(out, p.sand, 1 - smoothstep(0.5, 2.5, spot.y - sea));
  mix(out, p.rock, smoothstep(0.55, 0.95, spot.slope));
  const inland = snow.shore === undefined ? 1 : smoothstep(snow.shore, snow.shore * 2, spot.y - sea);
  mix(out, p.snow, smoothstep(snow.from, snow.from + 350, spot.y + (fbm(x / 300, z / 300) - 0.5) * 300) * (1 - smoothstep(snow.steep, snow.steep + 0.5, spot.slope)) * inland);
  if (spot.cover === Cover.Water) mix(out, p.water, smoothstep(WATER_FROM, WATER_WHOLE, spot.road));
  mix(out, p.verge, 1 - smoothstep(SHOULDER - 0.5, SHOULDER + 2, spot.road));
  return out;
}

/** A tree to plant. */
export interface Tree {
  x: number;
  y: number;
  z: number;
  /** A conifer; else a broadleaf. */
  conifer: boolean;
  /** Its size against the model's. */
  scale: number;
  /** Its turn about the trunk, radians. */
  turn: number;
  /** A shade in [0, 1) to tint it by. */
  shade: number;
}

/** The side of a cell that holds one tree at most, metres. */
export const TREE_CELL = 11;
/** No tree nearer the road than this. */
const TREE_CLEAR = 9;
/** No tree nearer a building than this, metres. */
const HOUSE_CLEAR = 5;
/** The share of cells that hold a tree, by what covers the ground. */
const TREES: Record<Cover, number> = {
  [Cover.None]: 0.05,
  [Cover.Town]: 0.1,
  [Cover.Farmland]: 0.01,
  [Cover.Meadow]: 0.03,
  [Cover.Park]: 0.22,
  [Cover.Scrub]: 0.3,
  [Cover.Wetland]: 0.1,
  [Cover.Wood]: 0.85,
  [Cover.Sand]: 0,
  [Cover.Rock]: 0,
  [Cover.Ice]: 0,
  [Cover.Water]: 0,
};

/** The tree of the cell (`cx`, `cz`), if the rule plants one: woods in
 * patches, none on a steep slope, by the road, in the sea or above the tree
 * line; conifers take over with height. That is the terrain's own rule of
 * thumb (#434); where the places are known (#436) the cover says how thick
 * the trees stand: a wood, a park, a field. */
export function treeIn(cx: number, cz: number, ground: Ground): Tree | null {
  const x = (cx + hash2(cx * 3 + 1, cz * 5 + 2)) * TREE_CELL;
  const z = (cz + hash2(cx * 7 + 3, cz * 11 + 4)) * TREE_CELL;
  const cover = ground.cover(x, z);
  const density = cover === undefined ? 0.04 + smoothstep(0.42, 0.62, fbm(x / 260, z / 260)) * 0.8 : TREES[cover];
  if (hash2(cx, cz) >= density) return null;
  // Not in a house, nor against its wall.
  const places = ground.places;
  if (places && [[0, 0], [HOUSE_CLEAR, 0], [-HOUSE_CLEAR, 0], [0, HOUSE_CLEAR], [0, -HOUSE_CLEAR]].some(([dx, dz]) => places.builtAt(x + dx, z + dz))) return null;
  const spot = ground.spot(x, z, 4);
  if (spot.road < TREE_CLEAR || spot.slope > 0.75 || spot.y < ground.sea + 1.5) return null;
  // The map knows where the woods end; the terrain alone has the tree line.
  const high = places?.mapped(x, z) ? 0 : smoothstep(TREE_THIN, TREE_LINE, spot.y);
  if (hash2(cx + 91, cz - 37) < high) return null;
  const pick = hash2(cx - 13, cz + 57);
  return {
    x,
    y: spot.y - 0.3,
    z,
    conifer: pick < lerp(0.15, 0.95, smoothstep(500, 1400, spot.y)),
    scale: 0.7 + hash2(cx + 5, cz + 9) * 0.8,
    turn: hash2(cx - 8, cz - 3) * Math.PI * 2,
    shade: hash2(cx + 23, cz + 41),
  };
}
