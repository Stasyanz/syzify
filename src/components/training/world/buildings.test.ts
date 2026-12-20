import { Vector3, type BufferGeometry, type MeshLambertMaterial, type WebGLRenderer } from "three";
import { expect, it } from "vitest";
import { BAY, COPING, LIGHTS, blockMaterial, buildingBlocks, floorsOf, outlineArea, triangulate, type Panes } from "./buildings";
import { NATURAL, STYLES } from "./style";
import type { Building } from "./places";

const ring = (...points: number[]) => new Float32Array(points);
/** 10 m by 10 m, counter-clockwise seen from above (z is south). */
const SQUARE = ring(0, 0, 0, 10, 10, 10, 10, 0);
const CLOCKWISE = ring(0, 0, 10, 0, 10, 10, 0, 10);

/** A triangle's corners and its unit normal. */
function faces(g: BufferGeometry) {
  const p = g.getAttribute("position");
  const out = [];
  for (let t = 0; t < g.index!.count; t += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => new Vector3().fromBufferAttribute(p, g.index!.getX(t + k)));
    const normal = new Vector3().subVectors(b, a).cross(new Vector3().subVectors(c, a));
    out.push({ a, b, c, area: normal.length() / 2, normal: normal.clone().normalize(), middle: new Vector3().add(a).add(b).add(c).divideScalar(3) });
  }
  return out;
}

it("tells which way an outline runs (#436)", () => {
  expect(outlineArea(SQUARE)).toBe(-200);
  expect(outlineArea(CLOCKWISE)).toBe(200);
});

it("fills an outline with triangles that face up: a square, an L, a triangle", () => {
  const filled = (r: Float32Array) => {
    const tris = triangulate(r);
    let area = 0;
    for (let t = 0; t < tris.length; t += 3) {
      const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
      const cross = (r[b * 2] - r[a * 2]) * (r[c * 2 + 1] - r[a * 2 + 1]) - (r[b * 2 + 1] - r[a * 2 + 1]) * (r[c * 2] - r[a * 2]);
      // Counter-clockwise seen from above, each of them.
      expect(cross).toBeLessThan(0);
      area += -cross / 2;
    }
    return { count: tris.length / 3, area };
  };
  expect(filled(SQUARE)).toEqual({ count: 2, area: 100 });
  expect(filled(ring(0, 0, 0, 10, 10, 0))).toEqual({ count: 1, area: 50 });
  // An L: 20 by 20 less a 10 by 10 corner. No triangle covers the notch.
  const L = ring(0, 0, 0, 20, 20, 20, 20, 10, 10, 10, 10, 0);
  expect(filled(L)).toEqual({ count: 4, area: 300 });
  // A comb with three teeth, concave many times over.
  const comb = ring(0, 0, 0, 30, 50, 30, 50, 0, 40, 0, 40, 20, 30, 20, 30, 0, 20, 0, 20, 20, 10, 20, 10, 0);
  expect(filled(comb)).toEqual({ count: 10, area: 1500 - 2 * 200 });
});

it("closes an outline that crosses itself as it can, with as many triangles as it should have", () => {
  // A bow tie: no corner of it is a clean ear all the way.
  const bow = ring(0, 0, 10, 10, 10, 0, 0, 10);
  const tris = triangulate(bow);
  expect(tris.length).toBe(6);
  expect(Math.max(...tris)).toBe(3);
  // All on one line: nothing to cut, still closed.
  expect(triangulate(ring(0, 0, 5, 0, 10, 0, 15, 0)).length).toBe(6);
});

it("stands a block on its outline: walls that face out, a top that faces up, whichever way the map drew it", () => {
  for (const outline of [SQUARE, CLOCKWISE]) {
    const g = buildingBlocks([{ ring: outline, height: 9 }], () => 100);
    const all = faces(g);
    // Four walls of two triangles and two of their coping, a top of two.
    expect(all.length).toBe(18);
    const walls = all.filter((f) => Math.abs(f.normal.y) < 1e-6);
    const top = all.filter((f) => f.normal.y > 0.99);
    expect(walls.length).toBe(16);
    expect(top.length).toBe(2);
    for (const wall of walls) {
      // Away from the block's middle (5, ·, 5).
      const out = new Vector3(wall.middle.x - 5, 0, wall.middle.z - 5);
      expect(wall.normal.dot(out)).toBeGreaterThan(0);
    }
    expect(top.reduce((sum, f) => sum + f.area, 0)).toBeCloseTo(100, 4);
    expect(top.every((f) => f.a.y === 109)).toBe(true);
    // The normals the shape carries are the faces' own: a wall is lit flat.
    const n = g.getAttribute("normal");
    expect(Math.abs(n.getY(0))).toBeLessThan(1e-6);
    expect(n.getY(g.getAttribute("position").count - 1)).toBeCloseTo(1, 6);
  }
});

it("sets a block's top level over its highest corner and its foot under its lowest", () => {
  // A slope: 1 m up for every metre east.
  const g = buildingBlocks([{ ring: SQUARE, height: 6 }], (x) => 200 + x);
  const p = g.getAttribute("position");
  let low = Infinity;
  let high = -Infinity;
  for (let i = 0; i < p.count; i++) {
    low = Math.min(low, p.getY(i));
    high = Math.max(high, p.getY(i));
  }
  expect(high).toBe(216);
  expect(low).toBe(198.5);
});

it("draws many blocks as one shape: a tiled roof on a house, a grey one on a tall block, walls of a few shades", () => {
  const houses: Building[] = Array.from({ length: 12 }, (_, i) => ({ ring: SQUARE.map((v, k) => v + (k % 2 === 0 ? i * 37 : i * 11)), height: 7 }));
  const tower: Building = { ring: SQUARE.map((v) => v + 900), height: 40 };
  const g = buildingBlocks([...houses, tower], () => 0);
  expect(faces(g).length).toBe(13 * 18);
  const color = g.getAttribute("color");
  const rgb = (i: number) => [color.getX(i), color.getY(i), color.getZ(i)].map((c) => c.toFixed(2)).join(" ");
  // A block's corners: 32 of its walls and their coping, then 4 of its top.
  const roofOf = (block: number) => rgb(block * 36 + 32);
  expect(roofOf(0)).toBe("0.42 0.20 0.15");
  expect(roofOf(12)).toBe("0.40 0.40 0.42");
  const walls = new Set(houses.map((_, i) => rgb(i * 36 + 1)));
  expect(walls.size).toBeGreaterThan(1);
  expect(walls.size).toBeLessThanOrEqual(4);
  // Darker at the foot than under the eaves.
  expect(color.getX(0)).toBeLessThan(color.getX(1));
  expect(buildingBlocks([], () => 0).index!.count).toBe(0);
});

it("fills an outline with corners on a straight wall and a corner told twice", () => {
  // A 10 m square: a corner in the middle of each side, and one corner twice.
  const ring = new Float32Array([0, 0, 0, 5, 0, 10, 5, 10, 10, 10, 10, 10, 10, 5, 10, 0, 5, 0]);
  const tris = triangulate(ring);
  expect(tris.length).toBe((ring.length / 2 - 2) * 3);
  let area = 0;
  for (let t = 0; t < tris.length; t += 3) {
    const [a, b, c] = [tris[t], tris[t + 1], tris[t + 2]];
    const cross = (ring[b * 2] - ring[a * 2]) * (ring[c * 2 + 1] - ring[a * 2 + 1]) - (ring[b * 2 + 1] - ring[a * 2 + 1]) * (ring[c * 2] - ring[a * 2]);
    // None turned over: nothing of the roof is drawn twice.
    expect(cross).toBeLessThanOrEqual(0);
    area += -cross / 2;
  }
  expect(area).toBe(100);
});

it("colours the blocks as a style says: its walls, its roofs (#437)", () => {
  const look = { walls: [[0, 0, 1]], roofLow: [0, 1, 0], roofHigh: [1, 0, 0], tints: [] } as unknown as Parameters<typeof buildingBlocks>[2];
  const g = buildingBlocks([{ ring: SQUARE, height: 7 }, { ring: SQUARE.map((v) => v + 900), height: 40 }] as Building[], () => 0, look);
  const color = g.getAttribute("color");
  const rgb = (i: number) => [color.getX(i), color.getY(i), color.getZ(i)].map((c) => c.toFixed(2)).join(" ");
  expect(rgb(1)).toBe("0.00 0.00 1.00");
  // The coping is the wall's colour, lighter.
  expect(rgb(4)).toBe("0.00 0.00 1.10");
  expect(rgb(32)).toBe("0.00 1.00 0.00");
  expect(rgb(37)).toBe("0.00 0.00 1.00");
  expect(rgb(68)).toBe("1.00 0.00 0.00");
});

it("gives a wall its floors and its windows, by its height and its length: none on a short wall, a coping or a roof (#483)", () => {
  expect([2.5, 4, 5, 7, 9, 16, 40].map(floorsOf)).toEqual([1, 1, 2, 2, 3, 5, 13]);
  // A building told its floors has those: a hall's one, 7 m high.
  const hall = buildingBlocks([{ ring: ring(0, 0, 0, 10, 32, 10, 32, 0), height: 7, floors: 1 }], () => 0);
  expect(hall.getAttribute("pane").getY(1)).toBe(1);
  expect(buildingBlocks([{ ring: ring(0, 0, 0, 10, 32, 10, 32, 0), height: 7 }], () => 0).getAttribute("pane").getY(1)).toBe(2);
  // 32 m by 10 m, 9 m high on ground at 100 m: three floors under a coping.
  const long = buildingBlocks([{ ring: ring(0, 0, 0, 10, 32, 10, 32, 0), height: 9 }], () => 100);
  const pane = long.getAttribute("pane");
  const position = long.getAttribute("position");
  const at = (i: number) => [pane.getX(i), pane.getY(i), pane.getZ(i)];
  // The first wall, 10 m: three windows along it (10 / 3.2), from the footing (half a floor under the floor)
  // to the eaves, three floors up; the eaves are a coping below the top.
  expect(Math.round(10 / BAY)).toBe(3);
  const floor = (9 - COPING) / 3;
  expect(at(0).slice(0, 2)).toEqual([0, expect.closeTo(-1.5 / floor, 5)]);
  expect(at(1).slice(0, 2)).toEqual([0, 3]);
  expect(at(2).slice(0, 2)).toEqual([3, 3]);
  expect(at(3).slice(0, 2)).toEqual([3, expect.closeTo(-1.5 / floor, 5)]);
  expect(position.getY(1)).toBeCloseTo(109 - COPING, 5);
  expect(position.getY(5)).toBe(109);
  // One number for the whole wall's lights, another for the next wall's.
  expect(new Set([0, 1, 2, 3].map((i) => at(i)[2])).size).toBe(1);
  expect(at(0)[2]).toBeGreaterThanOrEqual(0);
  expect(at(8)[2]).not.toBe(at(0)[2]);
  // The long wall, 32 m: ten windows.
  expect(at(10)[0]).toBe(10);
  // Its coping and the roof have none.
  for (const i of [4, 5, 6, 7, 32, 33, 34, 35]) expect(at(i).slice(1)).toEqual([-1, -1]);
  // A wall of 2.4 m has one, of 4.8 m two (not one and a half).
  const narrow = buildingBlocks([{ ring: ring(0, 0, 0, 2.4, 4.8, 2.4, 4.8, 0), height: 6 }], () => 0).getAttribute("pane");
  expect([narrow.getX(2), narrow.getX(10)]).toEqual([1, 2]);
  expect(narrow.getZ(2)).toBeGreaterThanOrEqual(0);
  // A wall of 2 m has none either, and a low shed's coping is no more than a quarter of it.
  const shed = buildingBlocks([{ ring: ring(0, 0, 0, 2, 12, 2, 12, 0), height: 1.2 }], () => 0);
  const shedPane = shed.getAttribute("pane");
  expect([shedPane.getX(2), shedPane.getZ(2)]).toEqual([0, -1]);
  expect(shedPane.getX(10)).toBe(4);
  expect(shed.getAttribute("position").getY(1)).toBeCloseTo(0.9, 5);
});

it("roofs a hall in grey, low as it is, and a house of up to 14 m in tiles (#483)", () => {
  const look = { ...NATURAL.buildings, roofLow: [0, 1, 0], roofHigh: [1, 0, 0] } as typeof NATURAL.buildings;
  const g = buildingBlocks([
    { ring: ring(0, 0, 0, 30, 30, 30, 30, 0), height: 7 },
    { ring: ring(100, 0, 100, 20, 120, 20, 120, 0), height: 14 },
    { ring: ring(200, 0, 200, 20, 220, 20, 220, 0), height: 14.5 },
    // 600 m² to the metre is no hall yet.
    { ring: ring(300, 0, 300, 20, 330, 20, 330, 0), height: 7 },
  ], () => 0, look);
  const color = g.getAttribute("color");
  const roofs = [0, 1, 2, 3].map((block) => [color.getX(block * 36 + 32), color.getY(block * 36 + 32)]);
  expect(roofs).toEqual([[1, 0], [0, 1], [1, 0], [0, 1]]);
});

it("draws the windows in the blocks' material: the style's glass and lights, the night told to it (#483)", () => {
  const compiled = (material: MeshLambertMaterial) => {
    const shader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "void main() {\n#include <begin_vertex>\n}",
      fragmentShader: "void main() {\n#include <color_fragment>\n}",
    };
    material.onBeforeCompile(shader as never, null as unknown as WebGLRenderer);
    return shader;
  };
  const material = blockMaterial();
  expect(material.vertexColors).toBe(true);
  expect(material.customProgramCacheKey()).toBe("block");
  const shader = compiled(material);
  expect(shader.vertexShader).toContain("attribute vec3 pane;");
  expect(shader.vertexShader).toContain("#include <begin_vertex>\nvPane = pane;");
  expect(shader.fragmentShader).toContain("#include <color_fragment>\n{");
  // What the picture is made of, line by line: a window's place in its cell, none in the footing nor where a
  // wall has none, the mean far away; alight by night alone, the style's share of them; a lit window is its
  // light and not the glass.
  for (const line of [
    "vec2 lo = vec2(0.22, 0.3);",
    "vec2 hi = vec2(0.78, 0.8);",
    "vec2 within = smoothstep(lo - dot_, lo + dot_, cell) * (1.0 - smoothstep(hi - dot_, hi + dot_, cell));",
    "float walled = step(0.0, vPane.z) * step(0.0, vPane.y);",
    "float small = smoothstep(0.3, 0.8, max(dot_.x, dot_.y));",
    "float mean = 0.2800;",
    "float open = walled * mix(within.x * within.y, mean, small);",
    "float alight = paneNight * mix(step(paneHash(which), paneShare), paneShare, small);",
    "vec3 light = mix(paneLights[int(mod(floor(paneHash(which + 7.0) * 4.0), 4.0))], paneMean, small);",
    "diffuseColor.rgb = mix(diffuseColor.rgb, paneGlass, open * (1.0 - alight));",
    "diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.0), open * alight);",
    "totalEmissiveRadiance += light * open * alight;",
  ]) {
    expect(shader.fragmentShader).toContain(`\n  ${line}\n`);
  }
  expect(shader.fragmentShader).toContain(`uniform vec3 paneLights[${LIGHTS}];`);
  // The natural style's windows; its three lights fill the four places in turn.
  const windows = NATURAL.buildings.windows;
  expect((shader.uniforms.paneGlass.value as Vector3).toArray()).toEqual(windows.glass);
  const lights = shader.uniforms.paneLights.value as Vector3[];
  expect(lights.length).toBe(LIGHTS);
  expect(lights[3].toArray()).toEqual(lights[0].toArray());
  expect(lights[1].y).toBeCloseTo(windows.lit[1][1], 6);
  // Their mean, the first counted twice: it fills two of the four places.
  const meanOf = (k: number) => (2 * windows.lit[0][k] + windows.lit[1][k] + windows.lit[2][k]) / 4;
  expect((shader.uniforms.paneMean.value as Vector3).toArray().map((v) => +v.toFixed(6))).toEqual([0, 1, 2].map((k) => +meanOf(k).toFixed(6)));
  expect(shader.uniforms.paneShare.value).toBe(windows.share);
  // No night until told; the material's own uniform is the one the world tells.
  const panes = material.userData.panes as Panes;
  expect(shader.uniforms.paneNight).toBe(panes.night);
  expect(panes.night.value).toBe(0);
  // A style that glows: its lights that many times over; cut where the ground is cut.
  const cyber = STYLES.cyberpunk;
  const planes = [{} as never];
  const neon = blockMaterial(cyber.buildings, cyber.glow, planes);
  expect(neon.clippingPlanes).toBe(planes);
  const neonLights = compiled(neon).uniforms.paneLights.value as Vector3[];
  expect(neonLights[0].x).toBeCloseTo(cyber.buildings.windows.lit[0][0] * cyber.glow!, 6);
  expect(blockMaterial().clippingPlanes).toEqual([]);
});
