import { expect, it, vi } from "vitest";
import { HeightField, TILE, decodeTerrarium, loadTiles, tilesAround } from "./dem";
import { frameAt, tileX, tileY, toX, toZ } from "./geo";

it("reads heights from a Terrarium tile's pixels (#434)", () => {
  // Sea level is 128, 0, 0; a metre is one of green; 1/256 m one of blue.
  const heights = decodeTerrarium(new Uint8ClampedArray([128, 0, 0, 255, 128, 100, 128, 255, 127, 255, 0, 255, 134, 136, 0, 255]));
  expect([...heights]).toEqual([0, 100.5, -1, 1672]);
});

/** A tile whose every pixel says its own column and row: h = col + 1000 × row. */
const ramp = (dx = 0) => Float32Array.from({ length: TILE * TILE }, (_, i) => (i % TILE) + dx + 1000 * Math.floor(i / TILE));

/** The frame's (x, z) of a pixel's centre of tile (tx, ty). */
function at(f: ReturnType<typeof frameAt>, zoom: number, tx: number, ty: number, px: number, py: number): [number, number] {
  // Invert tileX / tileY by halving: enough for a test.
  const wantX = tx + (px + 0.5) / TILE;
  const wantY = ty + (py + 0.5) / TILE;
  const lon = (wantX / 2 ** zoom) * 360 - 180;
  let lo = -85;
  let hi = 85;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (tileY(mid, zoom) > wantY) lo = mid;
    else hi = mid;
  }
  expect(tileX(lon, zoom)).toBeCloseTo(wantX, 9);
  return [toX(f, lon), toZ(f, lo)];
}

it("gives a pixel's height at its centre and blends between pixels, across tiles too", () => {
  const f = frameAt(45, 7);
  const field = new HeightField(13, f);
  field.set(4255, 2947, ramp());
  field.set(4256, 2947, ramp(256));
  expect(field.count).toBe(2);
  expect(field.at(...at(f, 13, 4255, 2947, 10, 20))).toBeCloseTo(20_010, 2);
  // Halfway to the next pixel east, and to the next south.
  expect(field.at(...at(f, 13, 4255, 2947, 10.5, 20))).toBeCloseTo(20_010.5, 2);
  expect(field.at(...at(f, 13, 4255, 2947, 10, 20.5))).toBeCloseTo(20_510, 2);
  // Between the last column of one tile and the first of the next.
  expect(field.at(...at(f, 13, 4255, 2947, 255.5, 3))).toBeCloseTo(3_255.5, 2);
});

it("has no height where a tile is missing", () => {
  const f = frameAt(45, 7);
  const field = new HeightField(13, f);
  field.set(4255, 2947, ramp());
  expect(field.at(...at(f, 13, 4254, 2947, 100, 100))).toBeNaN();
  // At the tile's edge one of the four pixels is the missing neighbour's.
  expect(field.at(...at(f, 13, 4255, 2947, 255.5, 3))).toBeNaN();
  // A tile that comes later is seen, though the missing one was asked last.
  field.set(4254, 2947, ramp(-256));
  expect(field.at(...at(f, 13, 4254, 2947, 100, 100))).toBeCloseTo(99_844, 2);
});

it("names the tiles around points with a margin, every n-th point", () => {
  const f = frameAt(45, 7);
  const [x, z] = at(f, 13, 4255, 2947, 128, 128);
  expect([...tilesAround(f, 13, [x], [z], 10)]).toEqual(["4255/2947"]);
  // A z13 tile is about 3.5 km wide here: 3 km each way reaches every neighbour.
  expect(tilesAround(f, 13, [x], [z], 3000).size).toBe(9);
  // Only every second point is looked at.
  expect(tilesAround(f, 13, [x, x + 50_000, x], [z, z, z], 10, 2).size).toBe(1);
});

it("fills a field with the tiles that come and counts them", async () => {
  const field = new HeightField(13, frameAt(45, 7));
  const fetchTile = vi.fn(async (_zoom: number, x: number) => {
    if (x === 2) throw new Error("offline");
    return x === 3 ? null : ramp();
  });
  expect(await loadTiles(field, new Set(["1/5", "2/5", "3/5", "4/6"]), fetchTile, 2)).toBe(2);
  expect(field.count).toBe(2);
  expect(fetchTile).toHaveBeenCalledWith(13, 4, 6);
});

it("asks for no more tiles once the view is gone", async () => {
  const field = new HeightField(13, frameAt(45, 7));
  let asked = 0;
  const fetchTile = vi.fn(async () => {
    asked++;
    return ramp();
  });
  const tiles = new Set(Array.from({ length: 20 }, (_, i) => `${i}/5`));
  // Two at a time; gone once four were asked for.
  expect(await loadTiles(field, tiles, fetchTile, 2, () => asked >= 4)).toBe(4);
  expect(fetchTile).toHaveBeenCalledTimes(4);
});
