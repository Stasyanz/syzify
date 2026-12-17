import { toLat, toLon, tileX, tileY, type Frame } from "./geo";

/** A terrain tile's side, pixels. */
export const TILE = 256;

/** A terrain tile's heights, metres, row by row; null where there is none
 * (no network, the sea's edge of the set). */
export type TileFetch = (zoom: number, x: number, y: number) => Promise<Float32Array | null>;

/** Heights from a Terrarium tile's pixels (RGBA): red × 256 + green +
 * blue / 256 − 32768 metres. */
export function decodeTerrarium(rgba: Uint8ClampedArray): Float32Array {
  const out = new Float32Array(rgba.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = rgba[i * 4] * 256 + rgba[i * 4 + 1] + rgba[i * 4 + 2] / 256 - 32768;
  return out;
}

const tileKey = (x: number, y: number) => x * 65536 + y;

/** The terrain at one zoom, as far as its tiles came. */
export class HeightField {
  private tiles = new Map<number, Float32Array>();
  // The last tile asked: neighbours on a mesh mostly share it.
  private lastKey = -1;
  private last: Float32Array | undefined;

  constructor(
    readonly zoom: number,
    private frame: Frame,
  ) {}

  set(x: number, y: number, heights: Float32Array) {
    this.tiles.set(tileKey(x, y), heights);
    this.lastKey = -1;
  }

  get count(): number {
    return this.tiles.size;
  }

  private pixel(px: number, py: number): number {
    const tx = Math.floor(px / TILE);
    const ty = Math.floor(py / TILE);
    const key = tileKey(tx, ty);
    if (key !== this.lastKey) {
      this.lastKey = key;
      this.last = this.tiles.get(key);
    }
    return this.last ? this.last[(py - ty * TILE) * TILE + (px - tx * TILE)] : NaN;
  }

  /** The height at the frame's (x, z), between the four pixels around it;
   * NaN where a tile is missing. */
  at(x: number, z: number): number {
    const fx = tileX(toLon(this.frame, x), this.zoom) * TILE - 0.5;
    const fy = tileY(toLat(this.frame, z), this.zoom) * TILE - 0.5;
    const ix = Math.floor(fx);
    const iy = Math.floor(fy);
    const u = fx - ix;
    const v = fy - iy;
    const a = this.pixel(ix, iy);
    const b = this.pixel(ix + 1, iy);
    const c = this.pixel(ix, iy + 1);
    const d = this.pixel(ix + 1, iy + 1);
    return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
  }
}

/** The tiles at `zoom` that hold the frame's points (`xs`, `zs`) and `margin`
 * metres around each: "x/y" keys. */
export function tilesAround(frame: Frame, zoom: number, xs: ArrayLike<number>, zs: ArrayLike<number>, margin: number, every = 1): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < xs.length; i += every) {
    const x0 = Math.floor(tileX(toLon(frame, xs[i] - margin), zoom));
    const x1 = Math.floor(tileX(toLon(frame, xs[i] + margin), zoom));
    // North (−z) is the smaller tile row.
    const y0 = Math.floor(tileY(toLat(frame, zs[i] - margin), zoom));
    const y1 = Math.floor(tileY(toLat(frame, zs[i] + margin), zoom));
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.add(`${x}/${y}`);
  }
  return out;
}

/** Fill `field` with `tiles`, a few at a time. Returns how many came. Once
 * `gone` says so no more are asked for: a view that closed does not go on
 * fetching a whole course's terrain. */
export async function loadTiles(field: HeightField, tiles: Set<string>, fetchTile: TileFetch, atOnce = 8, gone: () => boolean = () => false): Promise<number> {
  const todo = [...tiles];
  let came = 0;
  const worker = async () => {
    for (let next = todo.pop(); next !== undefined && !gone(); next = todo.pop()) {
      const [x, y] = next.split("/").map(Number);
      const heights = await fetchTile(field.zoom, x, y).catch(() => null);
      if (heights) {
        field.set(x, y, heights);
        came++;
      }
    }
  };
  await Promise.all(Array.from({ length: atOnce }, worker));
  return came;
}

/** A terrain tile from `url`, decoded on a canvas. */
export async function fetchTerrarium(url: string): Promise<Float32Array | null> {
  const res = await fetch(url);
  if (!res.ok) return null;
  const bitmap = await createImageBitmap(await res.blob(), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = TILE;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0, TILE, TILE);
  bitmap.close();
  return decodeTerrarium(ctx.getImageData(0, 0, TILE, TILE).data);
}
