import type { HeightField } from "./dem";
import { fbm, hash2, lerp, smoothstep } from "./geo";
import { Cover, type Places } from "./places";
import { HALF_WIDTH, SHOULDER, type Road, type RoadIndex } from "./road";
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
/** Land lower than this over the sea's level is under the sea's sheet,
 * metres, and is drawn well under it: `SEABED` near the road, the far
 * sheet's own drop far away. Two sheets a few metres apart flicker in the
 * distance, where the depth buffer cannot tell them apart; the far sheet's
 * land at the sea's level lay 6 m under the water. */
export const SHORE = 0.6;
export const SEABED = 12;
/** Under a road no lower than this under the sea's own level, 0, the sea is
 * still there, at 0, whatever level the water is drawn at (a quay); lower,
 * the land is a polder's and what lies at 0 is land. */
export const QUAY = 2;
/** The terrain's sea is flat at 0: no farther from it than this, metres. */
export const SEA_FLAT = 0.05;
/** The roadbed under the asphalt, metres below it: the ground never shows through the road. It comes up to the
 * road's own height over the last `BED_EDGE` metres to the asphalt's edge, and beside the road the ground is
 * level with it (#520): a shadow that leaves the asphalt for the verge goes on unbroken, where a step under
 * it, with no face to be seen, moved it aside. */
export const BED = 0.12;
export const BED_EDGE = 0.2;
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
  /** At every fourth station: whether the road runs over the terrain's sea there. */
  private afloat: Uint8Array;
  /** What stands where (#436): given once it is known, after the ground. */
  places: Places | null = null;
  /** The colours the ground is drawn in: the style's. */
  palette: GroundPalette = NATURAL.ground;
  /** Where snow lies: the season's. */
  snow: Snow = SNOW;
  /** Palms grow about this course, no higher than this over the sea, metres (#516); null where none grow. */
  palms: { below: number } | null = null;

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
    this.afloat = new Uint8Array(road.n);
    for (let i = 0; i < road.n; i += 4) this.afloat[i] = this.flatSea(road.x[i], road.z[i]) ? 1 : 0;
  }

  /** Whether the terrain's own tiles have the sea at a place: flat at 0.
   * Where no tile came nothing is known, and nothing is the sea. */
  private flatSea(x: number, z: number): boolean {
    return this.known(x, z) && Math.abs(this.terrain(x, z)) < SEA_FLAT;
  }

  /** Whether the terrain's sea is within `reach` metres of a place: looked
   * for at eight points round it, near and far. */
  shoreNear(x: number, z: number, reach: number): boolean {
    for (const far of [reach / 2, reach]) {
      for (let i = 0; i < 8; i++) {
        const a = (i * Math.PI) / 4;
        if (this.flatSea(x + Math.cos(a) * far, z + Math.sin(a) * far)) return true;
      }
    }
    return false;
  }

  /** Whether a tile of the terrain came for a place. */
  known(x: number, z: number): boolean {
    return !Number.isNaN(this.near.at(x, z)) || !Number.isNaN(this.far.at(x, z));
  }

  /** Whether the ground at (`x`, `z`), drawn `y` high, is the sea's bed.
   * Under the shore's line it is. And by a quay, where the water is drawn
   * under the road's own height, what the terrain has flat at 0 is the sea
   * all the same (#459): a plain of sand to the horizon else. Two things are
   * not: ground so high that the bed's depth would not hide it (a road on a
   * ledge over the terrain's sea, its slope moved up to it), and the strip
   * of a road that itself runs over the terrain's sea, as a track by a beach
   * does as often as not. Land a little under 0 is land here; far away it
   * is the sea's, for there the terrain has the sea's bed and not its top. */
  drowned(x: number, z: number, y: number): boolean {
    if (y < this.sea + SHORE) return true;
    if (this.sea >= 0 || this.sea <= -QUAY || y >= this.sea + SEABED - 1 || !this.flatSea(x, z)) return false;
    let dry = false;
    this.index.around(x, z, WARP_IN, (i) => {
      if (this.afloat[i]) dry = true;
    });
    return !dry;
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
   * fill where it fell away. `bedded`: with the roadbed's pit under the
   * asphalt; without it, the ground as it is seen, the asphalt its top. */
  height(x: number, z: number, bedded = true): number {
    const base = this.land(x, z);
    const near = this.index.nearest(x, z, BLEND_OUT);
    if (!near) return base;
    // The road's own height on the road and its shoulder; farther, every
    // near stretch's.
    const bed = lerp(near.y, near.among, smoothstep(SHOULDER, SHOULDER + 6, near.dist));
    const under = bedded ? BED * (1 - smoothstep(HALF_WIDTH - BED_EDGE, HALF_WIDTH, near.dist)) : 0;
    return lerp(bed - under, base, smoothstep(SHOULDER, BLEND_OUT, near.dist));
  }

  /** The height, the slope and the road's distance at a place; the slope
   * over `eps` metres. */
  spot(x: number, z: number, eps: number): Spot {
    const y = this.height(x, z);
    // The slope is the seen ground's: by the asphalt's edge the pit under the road is no slope of the verge's,
    // and read as one it would light one side of the road and shade the other (#520).
    const top = this.height(x, z, false);
    const gx = -(this.height(x + eps, z, false) - top) / eps;
    const gz = -(this.height(x, z + eps, false) - top) / eps;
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

/** How much snow lies at a place, 0…1, by where `snow` says it does: from
 * a height up, in patches at its edge, not where it is steep, not by the
 * sea if the season says so. The ground and the road on it ask the same
 * (#478). */
export function snowLies(x: number, z: number, y: number, slope: number, sea: number, snow: Snow): number {
  const inland = snow.shore === undefined ? 1 : smoothstep(snow.shore, snow.shore * 2, y - sea);
  return smoothstep(snow.from, snow.from + 350, y + (fbm(x / 300, z / 300) - 0.5) * 300) * (1 - smoothstep(snow.steep, snow.steep + 0.5, slope)) * inland;
}

/** How much snow lies at every station of a road, 0…1: what lies on the
 * ground it runs over. A road is not steep. */
export function snowAlong(road: { n: number; x: ArrayLike<number>; y: ArrayLike<number>; z: ArrayLike<number> }, ground: { sea: number; snow: Snow }): Float32Array {
  return Float32Array.from({ length: road.n }, (_, i) => snowLies(road.x[i], road.z[i], road.y[i], 0, ground.sea, ground.snow));
}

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
  mix(out, p.snow, snowLies(x, z, spot.y, spot.slope, sea, snow));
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
  /** A broadleaf that is a palm (#516): of a warm coast's seafronts and towns. */
  palm?: boolean;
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

/** A palm stands no farther from the sea than this, metres, unless in a town or a park. */
const PALM_SHORE = 200;
/** The share of the trees that are palms: of a town's and a park's, and of a seafront's. */
const PALMS = { town: 0.6, shore: 0.75 };

/** Whether the tree of the cell (`cx`, `cz`), `y` high on ground that
 * `cover` covers, is a palm (#516). Where palms grow at all, and low
 * enough over the sea: in a town and a park, and by the sea's shore on
 * open ground. Not in a wood, and not on a hill behind the coast. */
function palmHere(cx: number, cz: number, x: number, z: number, y: number, cover: Cover | undefined, ground: Ground): boolean {
  const grows = ground.palms;
  if (!grows || y > grows.below || cover === Cover.Wood || cover === Cover.Wetland) return false;
  const share = cover === Cover.Town || cover === Cover.Park ? PALMS.town : ground.shoreNear(x, z, PALM_SHORE) ? PALMS.shore : 0;
  return hash2(cx + 61, cz - 19) < share;
}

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
  if (spot.road < TREE_CLEAR || spot.slope > 0.75 || spot.y < ground.sea + 1.5 || ground.drowned(x, z, spot.y)) return null;
  // The map knows where the woods end; the terrain alone has the tree line.
  const high = places?.mapped(x, z) ? 0 : smoothstep(TREE_THIN, TREE_LINE, spot.y);
  if (hash2(cx + 91, cz - 37) < high) return null;
  const pick = hash2(cx - 13, cz + 57);
  const palm = palmHere(cx, cz, x, z, spot.y, cover, ground);
  return {
    x,
    y: spot.y - 0.3,
    z,
    conifer: !palm && pick < lerp(0.15, 0.95, smoothstep(500, 1400, spot.y)),
    ...(palm ? { palm } : {}),
    scale: 0.7 + hash2(cx + 5, cz + 9) * 0.8,
    turn: hash2(cx - 8, cz - 3) * Math.PI * 2,
    shade: hash2(cx + 23, cz + 41),
  };
}
