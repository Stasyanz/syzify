// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { TILE, fetchTerrarium } from "./dem";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const bitmap = { close: vi.fn() };
function page(ok: boolean) {
  const fetched = vi.fn(async () => ({ ok, blob: async () => new Blob(["png"]) }));
  const decode = vi.fn(async () => bitmap);
  vi.stubGlobal("fetch", fetched);
  vi.stubGlobal("createImageBitmap", decode);
  return { fetched, decode };
}

it("reads a terrain tile's heights off a canvas, its pixels as they are (#434)", async () => {
  const { fetched, decode } = page(true);
  const pixels = new Uint8ClampedArray(TILE * TILE * 4);
  pixels.set([134, 136, 0, 255]);
  const ctx = { drawImage: vi.fn(), getImageData: vi.fn(() => ({ data: pixels })) };
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const heights = (await fetchTerrarium("tile://dem/13/1/2.png"))!;
  expect(fetched).toHaveBeenCalledWith("tile://dem/13/1/2.png");
  // No color management and no premultiplying: the bytes are heights.
  expect(decode).toHaveBeenCalledWith(expect.any(Blob), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
  expect(getContext).toHaveBeenCalledWith("2d", { willReadFrequently: true });
  expect(ctx.drawImage).toHaveBeenCalledWith(bitmap, 0, 0, TILE, TILE);
  expect(bitmap.close).toHaveBeenCalled();
  expect(heights.length).toBe(TILE * TILE);
  expect(heights[0]).toBe(1672);
  expect(heights[1]).toBe(-32768);
});

it("has no tile where the server has none, or no canvas to read it on", async () => {
  const missing = page(false);
  expect(await fetchTerrarium("tile://dem/13/1/2.png")).toBeNull();
  expect(missing.decode).not.toHaveBeenCalled();
  page(true);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  expect(await fetchTerrarium("tile://dem/13/1/2.png")).toBeNull();
});
