import { fbm, hash2, smoothstep, tileX, tileY, toLat, toLon, toX, toZ, type Frame } from "./geo";
import { BOXY, LONGEST, areaOf, boxAround } from "./houses";
import { readTile, ringArea, type TileFeature } from "./mvt";
import type { RoadIndex } from "./road";

// What stands where along a course (#436): woods, fields, water and
// buildings. From OpenStreetMap where the user allowed it to be asked, else
// from the terrain alone. This is placement only: how a wood or a house
// looks is a style's business (#437), and any style draws the same places.

/** What covers the ground at a place. Where two are told of one place the
 * greater wins: water over a wood, a wood over a meadow. */
export const Cover = {
  /** Nothing is told of the place. */
  None: 0,
  Town: 1,
  Farmland: 2,
  Meadow: 3,
  Park: 4,
  Scrub: 5,
  Wetland: 6,
  Wood: 7,
  Sand: 8,
  Rock: 9,
  Ice: 10,
  Water: 11,
} as const;
export type Cover = (typeof Cover)[keyof typeof Cover];

/** A building: its outline on the ground and how high it stands. */
export interface Building {
  /** The outline's corners, x and z in turn, metres, not closed. */
  ring: Float32Array;
  /** From the ground to the roof's top, metres. */
  height: number;
  /** How many floors, where the height does not say: a hall's one. */
  floors?: number;
}

export interface Places {
  /** Where the places are from: the map, or the terrain alone. */
  source: "osm" | "terrain";
  coverAt(x: number, z: number): Cover;
  /** Whether a building stands on the place. */
  builtAt(x: number, z: number): boolean;
  /** Whether the map told of this place: there it knows where the woods
   * end, and the terrain's rules of thumb are not asked. */
  mapped(x: number, z: number): boolean;
  buildings: Building[];
}

/** The side of a cell of cover, metres, and of a block of cells, cells. */
export const COVER_CELL = 8;
const BLOCK = 64;

/** The cover of the ground in cells, kept only where something was told. */
export class CoverGrid {
  private blocks = new Map<number, Uint8Array>();

  private static key(bx: number, bz: number): number {
    return (bx + 32768) * 65536 + (bz + 32768);
  }

  at(x: number, z: number): Cover {
    const cx = Math.floor(x / COVER_CELL);
    const cz = Math.floor(z / COVER_CELL);
    const block = this.blocks.get(CoverGrid.key(Math.floor(cx / BLOCK), Math.floor(cz / BLOCK)));
    if (!block) return Cover.None;
    return block[(((cz % BLOCK) + BLOCK) % BLOCK) * BLOCK + (((cx % BLOCK) + BLOCK) % BLOCK)] as Cover;
  }

  /** Give the cell (`cx`, `cz`) a cover, unless a greater one is there. */
  put(cx: number, cz: number, cover: Cover): void {
    const key = CoverGrid.key(Math.floor(cx / BLOCK), Math.floor(cz / BLOCK));
    let block = this.blocks.get(key);
    if (!block) {
      block = new Uint8Array(BLOCK * BLOCK);
      this.blocks.set(key, block);
    }
    const i = (((cz % BLOCK) + BLOCK) % BLOCK) * BLOCK + (((cx % BLOCK) + BLOCK) % BLOCK);
    if (cover > block[i]) block[i] = cover;
  }

  /** Cover the cells the outline `ring` runs through: with `fill`, every
   * cell a shape touches, however small the shape. */
  trace(ring: ArrayLike<number>, cover: Cover): void {
    for (let i = 0, n = ring.length; i < n; i += 2) {
      const j = (i + 2) % n;
      const steps = Math.max(1, Math.ceil(Math.hypot(ring[j] - ring[i], ring[j + 1] - ring[i + 1]) / (COVER_CELL / 2)));
      for (let k = 0; k < steps; k++) {
        const t = k / steps;
        this.put(Math.floor((ring[i] + (ring[j] - ring[i]) * t) / COVER_CELL), Math.floor((ring[i + 1] + (ring[j + 1] - ring[i + 1]) * t) / COVER_CELL), cover);
      }
    }
  }

  /** Cover the cells whose middles lie inside the shape of `rings` (x and z
   * in turn, metres; a ring inside another is a hole). */
  fill(rings: ArrayLike<number>[], cover: Cover): void {
    let z0 = Infinity;
    let z1 = -Infinity;
    for (const ring of rings) {
      for (let i = 1; i < ring.length; i += 2) {
        z0 = Math.min(z0, ring[i]);
        z1 = Math.max(z1, ring[i]);
      }
    }
    const crossings: number[] = [];
    const last = Math.floor(z1 / COVER_CELL - 0.5);
    for (let cz = Math.ceil(z0 / COVER_CELL - 0.5); cz <= last; cz++) {
      const z = (cz + 0.5) * COVER_CELL;
      crossings.length = 0;
      for (const ring of rings) {
        for (let i = 0, n = ring.length; i < n; i += 2) {
          const j = (i + 2) % n;
          const za = ring[i + 1];
          const zb = ring[j + 1];
          // Half open, so a corner on the row counts once.
          if ((za <= z) === (zb <= z)) continue;
          crossings.push(ring[i] + ((z - za) / (zb - za)) * (ring[j] - ring[i]));
        }
      }
      crossings.sort((a, b) => a - b);
      for (let k = 0; k + 1 < crossings.length; k += 2) {
        const to = Math.floor(crossings[k + 1] / COVER_CELL - 0.5);
        for (let cx = Math.ceil(crossings[k] / COVER_CELL - 0.5); cx <= to; cx++) this.put(cx, cz, cover);
      }
    }
  }
}

/** The map's layers the places are read from. */
export const PLACE_LAYERS: ReadonlySet<string> = new Set(["landuse", "landcover", "water", "building"]);
/** The tiles of places are asked at this zoom, their deepest. */
export const PLACES_ZOOM = 14;
/** Buildings stand within this far of the road, metres: a town is seen from
 * its street, and a city's every house is not drawn. */
export const BUILDING_REACH = 400;
/** No building nearer the road's middle than this, metres: the road as it
 * is laid may lie a little off the map's. */
const BUILDING_CLEAR = 5.5;
/** A wall is looked at this often along it, metres. */
const WALL_STEP = 4;
/** A building's height where the map tells none, and what one may be, metres. */
const USUAL_HEIGHT = 6;
const LOWEST = 2.5;
const HIGHEST = 150;
/** No outline smaller than this is a building, m². */
const SMALLEST = 12;
/** The height the map's tiles give a building they know none for, metres. */
const UNTOLD = 5;
/** Where the map knows no height, a building too long to be one of a style's houses is as high as its kind
 * (#483). One deeper than this, metres, and a box, is a hall: one high floor… */
const DEEP = 22;
const HALL_HEIGHT = 7;
/** …one in a town and no narrower than this, metres, is a house of flats, of three to five floors… */
const NARROW = 9;
const STOREY = 3;

/** How high a building of an outline is where the map tells no height, and of how many floors where its height
 * does not say: `told`, the map's guess, for whatever may be a house (what it is drawn as is left as it was), a
 * shed, a row of garages, a greenhouse, and anything out of town; more for a hall and a town's long house.
 * Which of the heights a long house has is its place's. */
export function heightBySize(ring: ArrayLike<number>, told: number, town: boolean): { height: number; floors?: number } {
  const box = boxAround(ring);
  if (box.length <= LONGEST) return { height: told };
  if (box.width > DEEP && areaOf(ring) >= BOXY * box.length * box.width) return { height: Math.max(told, HALL_HEIGHT), floors: 1 };
  if (!town || box.width < NARROW) return { height: told };
  return { height: (3 + Math.floor(hash2(Math.round(box.x), Math.round(box.z)) * 3)) * STOREY + 1 };
}

/** What the map calls a cover, as ours. */
function coverOf(layer: string, feature: TileFeature): Cover {
  const kind = feature.tags.class;
  if (layer === "water") return kind === "swimming_pool" ? Cover.None : Cover.Water;
  if (layer === "landuse") return kind === "residential" || kind === "suburb" || kind === "neighbourhood" ? Cover.Town : Cover.None;
  switch (kind) {
    case "wood":
      return Cover.Wood;
    case "farmland":
      return Cover.Farmland;
    case "wetland":
      return Cover.Wetland;
    case "rock":
      return Cover.Rock;
    case "sand":
      return Cover.Sand;
    case "ice":
      return Cover.Ice;
    case "grass": {
      const sub = feature.tags.subclass;
      if (sub === "scrub" || sub === "heath") return Cover.Scrub;
      return sub === "park" || sub === "garden" || sub === "village_green" ? Cover.Park : Cover.Meadow;
    }
    default:
      return Cover.None;
  }
}

/** A shape may reach this far out of its tile's square, in squares: what
 * lies farther is the next tiles' to tell, and a shape gone astray must
 * not have the whole country filled. */
const TILE_EDGE = 0.25;

/** The places of the map, tile by tile; where no tile told, `rest` does
 * (the terrain), so a tile that did not come leaves no bare square. */
export class MapPlaces implements Places {
  readonly source = "osm";
  readonly buildings: Building[] = [];
  private grid = new CoverGrid();
  /** The tiles read, each as column × 65536 + row, at `zoom`. */
  private told = new Set<number>();
  private zoom = PLACES_ZOOM;
  /** The cells a building stands on. */
  private built = new CoverGrid();
  /** How many tiles were read. */
  tiles = 0;

  constructor(
    private frame: Frame,
    private index: RoadIndex,
    private rest: Places | null = null,
  ) {}

  mapped(x: number, z: number): boolean {
    return this.told.has(Math.floor(tileX(toLon(this.frame, x), this.zoom)) * 65536 + Math.floor(tileY(toLat(this.frame, z), this.zoom)));
  }

  coverAt(x: number, z: number): Cover {
    if (this.rest && !this.mapped(x, z)) return this.rest.coverAt(x, z);
    return this.grid.at(x, z);
  }

  builtAt(x: number, z: number): boolean {
    return this.built.at(x, z) !== Cover.None;
  }

  /** Read the tile (`tx`, `ty`) at `zoom`. Bytes that are no tile throw. */
  addTile(zoom: number, tx: number, ty: number, bytes: Uint8Array): void {
    const layers = readTile(bytes, PLACE_LAYERS);
    const n = 2 ** zoom;
    /** A ring of the tile's square, in the world's metres. */
    const placed = (ring: number[]): Float32Array => {
      const out = new Float32Array(ring.length);
      for (let i = 0; i < ring.length; i += 2) {
        const u = Math.min(1 + TILE_EDGE, Math.max(-TILE_EDGE, ring[i]));
        const v = Math.min(1 + TILE_EDGE, Math.max(-TILE_EDGE, ring[i + 1]));
        const lon = ((tx + u) / n) * 360 - 180;
        const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (ty + v)) / n))) * 180) / Math.PI;
        out[i] = toX(this.frame, lon);
        out[i + 1] = toZ(this.frame, lat);
      }
      return out;
    };
    for (const layer of ["landuse", "landcover", "water"]) {
      for (const feature of layers.get(layer) ?? []) {
        const cover = coverOf(layer, feature);
        if (feature.type !== 3 || cover === Cover.None) continue;
        this.grid.fill(feature.rings.map(placed), cover);
      }
    }
    for (const feature of layers.get("building") ?? []) {
      if (feature.type !== 3 || feature.tags.hide_3d === true) continue;
      const top = Number(feature.tags.render_height ?? USUAL_HEIGHT);
      const foot = Number(feature.tags.render_min_height ?? 0);
      const height = Math.min(HIGHEST, Math.max(LOWEST, (Number.isFinite(top - foot) ? top - foot : USUAL_HEIGHT) || USUAL_HEIGHT));
      // No height at all, none that is one, or the tiles' own guess: the map knows no height.
      const untold = feature.tags.render_height === undefined || !Number.isFinite(top - foot) || top - foot === 0 || (top === UNTOLD && foot === 0);
      for (const ring of feature.rings) {
        // An outline runs one way, a courtyard the other: the yard is left
        // out, and the house stands whole.
        if (ringArea(ring) <= 0) continue;
        const building = this.building(ring, placed(ring), height, untold);
        if (building) {
          this.buildings.push(building);
          this.built.fill([building.ring], Cover.Town);
          // A house smaller than a cell lies on no cell's middle.
          this.built.trace(building.ring, Cover.Town);
        }
      }
    }
    this.zoom = zoom;
    this.told.add(tx * 65536 + ty);
    this.tiles++;
  }

  /** The building of an outline, if it is one to draw: its middle in the
   * tile itself (one cut by the tile's edge comes in both tiles, each with
   * its own half), big enough, by the road and not on it. */
  private building(inTile: number[], ring: Float32Array, height: number, untold: boolean): Building | null {
    let corners = ring.length / 2;
    // A ring's last corner may repeat its first. (Three corners are left at
    // the least: a ring of fewer has no area, and is not an outline.)
    if (ring[0] === ring[ring.length - 2] && ring[1] === ring[ring.length - 1]) corners--;
    let u = 0;
    let v = 0;
    let x = 0;
    let z = 0;
    for (let i = 0; i < corners; i++) {
      u += inTile[i * 2] / corners;
      v += inTile[i * 2 + 1] / corners;
      x += ring[i * 2] / corners;
      z += ring[i * 2 + 1] / corners;
    }
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;
    const outline = ring.subarray(0, corners * 2);
    let area = 0;
    for (let i = 0; i < corners; i++) {
      const j = (i + 1) % corners;
      area += outline[i * 2] * outline[j * 2 + 1] - outline[j * 2] * outline[i * 2 + 1];
    }
    if (Math.abs(area) / 2 < SMALLEST) return null;
    if (!this.index.within(x, z, BUILDING_REACH)) return null;
    // No wall of it on the road: a long shed's corners may all stand clear
    // of a road that runs through its middle.
    for (let i = 0; i < corners; i++) {
      const j = (i + 1) % corners;
      const ax = outline[i * 2];
      const az = outline[i * 2 + 1];
      const steps = Math.max(1, Math.ceil(Math.hypot(outline[j * 2] - ax, outline[j * 2 + 1] - az) / WALL_STEP));
      for (let k = 0; k < steps; k++) {
        const t = k / steps;
        if (this.index.nearest(ax + (outline[j * 2] - ax) * t, az + (outline[j * 2 + 1] - az) * t, BUILDING_CLEAR)) return null;
      }
    }
    return { ring: outline, ...(untold ? heightBySize(outline, height, this.grid.at(x, z) === Cover.Town) : { height }) };
  }
}

/** What the terrain alone tells of a place. */
export interface Lie {
  /** The land's height, metres. */
  land(x: number, z: number): number;
  /** The sea's level. */
  sea: number;
}

/** A hollow is read over this far around, metres, and holds water when it
 * is this flat and lies this much under the ground on every side: a bowl.
 * A valley's flat floor is open along the valley, and stays dry: roads
 * run along such floors. */
const HOLLOW_REACH = 120;
const HOLLOW_DEEP = 2.5;
const HOLLOW_FLAT = 0.06;
/** Steeper than this is bare rock (rise over run). */
const ROCK_SLOPE = 0.7;
/** Woods thin out from here up and end here, metres; over this is rock and ice. */
const WOODS_THIN = 1700;
const WOODS_END = 2100;
const BARE = 2500;
const ICE = 3000;

/** The places as the terrain alone tells them: rocks on steep slopes and
 * up high, woods below in patches, water in the hollows. No buildings: the
 * terrain knows of none. */
export class TerrainPlaces implements Places {
  readonly source = "terrain";
  readonly buildings: Building[] = [];
  /** Cells read already; 0 for one not yet read, else the cover and one. */
  private known = new Map<number, number>();

  constructor(private lie: Lie) {}

  builtAt(): boolean {
    return false;
  }

  mapped(): boolean {
    return false;
  }

  coverAt(x: number, z: number): Cover {
    const cx = Math.floor(x / COVER_CELL);
    const cz = Math.floor(z / COVER_CELL);
    const key = (cx + 8388608) * 16777216 + (cz + 8388608);
    const known = this.known.get(key);
    if (known !== undefined) return known as Cover;
    const cover = this.read((cx + 0.5) * COVER_CELL, (cz + 0.5) * COVER_CELL);
    this.known.set(key, cover);
    return cover;
  }

  private read(x: number, z: number): Cover {
    const { lie } = this;
    const y = lie.land(x, z);
    if (y < lie.sea + 1.5) return Cover.Sand;
    const step = COVER_CELL * 2;
    const slope = Math.hypot(lie.land(x + step, z) - y, lie.land(x, z + step) - y) / step;
    if (slope > ROCK_SLOPE) return Cover.Rock;
    if (slope < HOLLOW_FLAT) {
      let rim = Infinity;
      for (let k = 0; k < 8; k++) {
        const a = (k * Math.PI) / 4;
        rim = Math.min(rim, lie.land(x + HOLLOW_REACH * Math.cos(a), z + HOLLOW_REACH * Math.sin(a)));
      }
      if (rim - y > HOLLOW_DEEP) return Cover.Water;
    }
    // The heights' own edge, ragged by a few hundred metres.
    const high = y + (fbm(x / 300, z / 300) - 0.5) * 300;
    if (high > ICE) return Cover.Ice;
    if (high > BARE) return Cover.Rock;
    const woods = smoothstep(0.42, 0.62, fbm(x / 260, z / 260)) * (1 - smoothstep(WOODS_THIN, WOODS_END, high));
    return woods > 0.5 ? Cover.Wood : Cover.Meadow;
  }
}

/** A tile of places by its numbers, or null where none comes (offline, not
 * allowed, the sea). */
export type PlacesFetch = (zoom: number, x: number, y: number) => Promise<Uint8Array | null>;

/** A tile of places as it came: its column, its row, its bytes. */
export type PlacesTile = [x: number, y: number, bytes: Uint8Array];

/** A world waits this long for its places, ms: the terrain is there, and
 * tells of what the map did not tell in time. */
export const PLACES_WAIT = 8000;

/** Ask for the tiles named in `tiles` ("x/y"), a few at a time; those that
 * came within `wait` ms. No more are asked for once `gone` says so. */
export async function fetchPlaces(tiles: Set<string>, fetchTile: PlacesFetch, atOnce = 6, gone: () => boolean = () => false, wait = PLACES_WAIT): Promise<PlacesTile[]> {
  // In the set's own order, which is the course's: should the wait run
  // out, the places by the start are there, where the rider is.
  const todo = [...tiles].reverse();
  const came: PlacesTile[] = [];
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const over = new Promise<void>((done) => {
    timer = setTimeout(() => {
      late = true;
      done();
    }, wait);
  });
  const worker = async () => {
    for (let next = todo.pop(); next !== undefined && !gone() && !late; next = todo.pop()) {
      const [x, y] = next.split("/").map(Number);
      const bytes = await fetchTile(PLACES_ZOOM, x, y).catch(() => null);
      if (bytes) came.push([x, y, bytes]);
    }
  };
  await Promise.race([Promise.all(Array.from({ length: atOnce }, worker)), over]);
  clearTimeout(timer);
  // A tile that comes after this is not waited for, nor taken.
  return [...came];
}

/** The places the tiles tell of, with `rest` telling where no tile did; or
 * null where not one of them is a tile: then the terrain alone must tell.
 * `breathe` is awaited after each tile. */
export async function readPlaces(frame: Frame, index: RoadIndex, tiles: PlacesTile[], rest: Places | null = null, breathe: () => Promise<void> = async () => {}): Promise<MapPlaces | null> {
  const places = new MapPlaces(frame, index, rest);
  for (const [x, y, bytes] of tiles) {
    try {
      places.addTile(PLACES_ZOOM, x, y, bytes);
    } catch {
      // Not a tile: nothing is told of its square.
    }
    // A city's tile is a thousand houses: the view is given its frames between them.
    await breathe();
  }
  return places.tiles > 0 ? places : null;
}
