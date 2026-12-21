// @vitest-environment happy-dom
import { BackSide, Color, RepeatWrapping, ShaderChunk, type BufferGeometry } from "three";
import { expect, it, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { HeightField, TILE } from "./dem";
import { frameAt, tileX, tileY, toLat, toLon } from "./geo";
import { Ground } from "./ground";
import { leavesIn, rootsAround } from "./grid";
import { roadRows, asphaltY, CORRIDOR, farHills, gridTile, modelMaterial, plant, RAMP_UNDER, roadChunk, roadMaterial, skyDome, sunKept, treeMaterial, treeModels, treesBeside, variantOf, vergeChunk, pools, DAMP, snowedOver, standing, drops, DROP_LIFE, RAIN_ROUND } from "./meshes";
import { NATURAL } from "./style";
import { HALF_WIDTH, RoadIndex, layRoad, type Road } from "./road";

const f = frameAt(45, 7);
const flat = (zoom: number, height: number) => {
  const field = new HeightField(zoom, f);
  field.set(Math.floor(tileX(7, zoom)), Math.floor(tileY(45, zoom)), new Float32Array(TILE * TILE).fill(height));
  return field;
};
/** A course through (x, z, height) points of the frame, metres. */
function course(points: [number, number, number][]): CourseSample[] {
  let d = 0;
  return points.map(([x, z, y], i) => {
    if (i > 0) d += Math.hypot(x - points[i - 1][0], z - points[i - 1][1]);
    return { distance_m: d, lat: toLat(f, z), lon: toLon(f, x), elevation_m: y, grade_pct: 0 };
  });
}
/** A road on terrain: fine tiles at `terrain`, coarse ones at `far`. */
function worldOf(line: [number, number, number][], terrain: number, far = terrain) {
  const road = layRoad(course(line), f);
  const index = new RoadIndex(road);
  return { road, index, ground: new Ground(flat(13, terrain), flat(10, far), road, index) };
}
/** Straight east along z = 0, from x = −400 to 400. */
const straight = (y: number, terrain = y, far = terrain) => worldOf([[-400, 0, y], [400, 0, y]], terrain, far);

const at = (g: BufferGeometry, i: number) => {
  const p = g.getAttribute("position");
  return { x: p.getX(i), y: p.getY(i), z: p.getZ(i) };
};
/** The y of the triangle's normal: above zero, it faces up. */
function facing(g: BufferGeometry, t: number): { x: number; y: number; z: number } {
  const idx = g.index!;
  const [a, b, c] = [0, 1, 2].map((k) => at(g, idx.getX(t * 3 + k)));
  const u = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
  const v = { x: c.x - a.x, y: c.y - a.y, z: c.z - a.z };
  return { x: u.y * v.z - u.z * v.y, y: u.z * v.x - u.x * v.z, z: u.x * v.y - u.y * v.x };
}

it("lays the asphalt 6 m wide at the road's height, its pattern every 13 m (#434)", () => {
  const { road } = straight(600);
  const g = roadChunk(road, 10, 12);
  expect(g.getAttribute("position").count).toBe(6);
  expect(g.index!.count).toBe(12);
  // Station 10 is at x = −350: the right edge, to the south, then the left.
  expect(at(g, 0)).toEqual({ x: -350, y: 600, z: 3 });
  expect(at(g, 1)).toEqual({ x: -350, y: 600, z: -3 });
  const uv = g.getAttribute("uv");
  expect([uv.getX(0), uv.getX(1)]).toEqual([0, 1]);
  expect(uv.getY(2)).toBeCloseTo((11 * 5) / 13, 5);
  for (let t = 0; t < 4; t++) expect(facing(g, t).y).toBeGreaterThan(0);
});

it("lays the verge on the roadbed and tucks its lip under the ground", () => {
  const { road, ground } = straight(600);
  const g = vergeChunk(road, ground, 0, 4);
  // Eight rings each side of five stations.
  expect(g.getAttribute("position").count).toBe(5 * 16);
  expect(g.index!.count).toBe(4 * 15 * 6);
  // The two rings at the asphalt's edge, right (south) and left: the asphalt's own corners, to the bit (#520).
  const asphalt = roadChunk(road, 0, 4);
  const right = at(g, 6);
  const left = at(g, 9);
  expect([right.x, right.y, right.z]).toEqual([at(asphalt, 0).x, 600, 3]);
  expect([left.x, left.y, left.z]).toEqual([at(asphalt, 1).x, 600, -3]);
  expect(at(asphalt, 0).z).toBe(3);
  // The two under the asphalt, 30 cm in: half a metre down, so the verge goes steeply under the road.
  expect([at(g, 7).z, at(g, 7).y]).toEqual([expect.closeTo(2.7, 5), 599.5]);
  expect([at(g, 8).z, at(g, 8).y]).toEqual([expect.closeTo(-2.7, 5), 599.5]);
  // Beside the asphalt the verge is level with it: 3.9 m out, on the shoulder.
  expect(at(g, 5).z).toBeCloseTo(3.9, 5);
  expect(at(g, 5).y).toBeCloseTo(600, 5);
  expect(at(g, 10).y).toBeCloseTo(600, 5);
  // 14 m out: the ground's own height. The lip, 20 m out, 2 m under it.
  expect(at(g, 1).z).toBeCloseTo(14, 5);
  expect(at(g, 1).y).toBeCloseTo(ground.height(-400, 14), 3);
  expect(at(g, 0).y).toBeCloseTo(ground.height(-400, 20) - 2, 3);
  expect(at(g, 15).y).toBeCloseTo(ground.height(-400, -20) - 2, 3);
  for (let t = 0; t < 4 * 15 * 2; t++) expect(facing(g, t).y).toBeGreaterThan(0);
  // Gravel by the asphalt, grass farther out.
  const color = g.getAttribute("color");
  expect(color.getX(6)).toBeCloseTo(0.47, 2);
  expect(color.getY(1)).toBeGreaterThan(color.getX(1));
});

/** Out east at 100 m, round a turn, back west 16 m to the south at 110 m. */
function twoLegs() {
  const line: [number, number, number][] = [];
  for (let x = 0; x <= 300; x += 5) line.push([x, 0, 100]);
  for (let a = 1; a < 8; a++) line.push([300 + 8 * Math.sin((a * Math.PI) / 8), 8 - 8 * Math.cos((a * Math.PI) / 8), 100 + a * 1.25]);
  for (let x = 300; x >= 0; x -= 5) line.push([x, 16, 110]);
  return worldOf(line, 105);
}

it("leaves the verge near another leg of the road to that leg", () => {
  const { road, ground } = twoLegs();
  // Station 20 is at x = 100 on the first leg; the second is 16 m to the south (its right).
  const g = vergeChunk(road, ground, 20, 21);
  const ring = (reach: number) => {
    for (let i = 0; i < 16; i++) if (Math.abs(at(g, i).z - reach) < 0.01) return at(g, i);
    throw new Error(`no ring at ${reach}`);
  };
  // 7 m out is 9 m from the other leg: this leg's own. 14 m out is 2 m from it: sunk under it.
  expect(ring(7).y).toBeCloseTo(ground.height(100, 7), 3);
  expect(ring(14).y).toBeCloseTo(ground.height(100, 14) - 3, 3);
  expect(ring(14).y).toBeLessThan(110 - 2.9);
  // The other side has no leg near: nothing is sunk there.
  expect(ring(-14).y).toBeCloseTo(ground.height(100, -14), 3);
});

it("draws a square of the ground on the ground's own height, with a skirt", () => {
  const { ground, index } = straight(300, 320);
  const g = gridTile([{ x: 0, z: 0, size: 64 }], ground, index);
  // 17 × 17 points and the four edges again.
  expect(g.getAttribute("position").count).toBe(17 * 17 + 4 * 17);
  expect(g.index!.count).toBe((16 * 16 + 4 * 16) * 6);
  const point = (i: number, j: number) => at(g, j * 17 + i);
  expect(point(5, 3)).toEqual({ x: 20, y: expect.closeTo(ground.height(20, 12), 3), z: 12 });
  expect(point(16, 16).y).toBeCloseTo(ground.height(64, 64), 3);
  // Within 9 m of the road the square goes 3 m under the verge.
  expect(point(5, 2).y).toBeCloseTo(ground.height(20, 8) - 3, 3);
  expect(point(5, 0).y).toBeCloseTo(ground.height(20, 0) - 3, 3);
  // Every triangle of the lattice faces up.
  for (let t = 0; t < 16 * 16 * 2; t++) expect(facing(g, t).y).toBeGreaterThan(0);
  // The skirt: the north edge's points again, 3 m lower (half a cell and one).
  const skirt = at(g, 17 * 17 + 4);
  expect(skirt.x).toBe(point(4, 0).x);
  expect(skirt.y).toBeCloseTo(point(4, 0).y - 3, 5);
  // Its walls face away from the square's middle: north, south, west, east.
  const wall = (edge: number) => facing(g, 16 * 16 * 2 + edge * 32);
  expect(wall(0).z).toBeLessThan(0);
  expect(wall(1).z).toBeGreaterThan(0);
  expect(wall(2).x).toBeLessThan(0);
  expect(wall(3).x).toBeGreaterThan(0);
  for (let edge = 0; edge < 4; edge++) expect(wall(edge).y).toBeCloseTo(0, 5);
});

it("takes a larger square's heights from the land, a far one's from the terrain", () => {
  const { ground, index } = straight(300, 320);
  // 64 m from the road the land is still partly moved to it; the terrain is not.
  const near = gridTile([{ x: 0, z: 64, size: 128 }], ground, index);
  expect(at(near, 0).y).toBeCloseTo(ground.land(0, 64), 3);
  expect(at(near, 0).y).toBeLessThan(319);
  const far = gridTile([{ x: 0, z: 64, size: 128 }, { x: 0, z: 0, size: 512 }], ground, index);
  expect(far.getAttribute("position").count).toBe(2 * (17 * 17 + 4 * 17));
  const second = 17 * 17 + 4 * 17;
  expect(at(far, second + 2 * 17).y).toBeCloseTo(320, 3);
  expect(at(far, second + 2 * 17).z).toBe(64);
});

it("draws land under the sea's level well below the water", () => {
  const { ground, index } = straight(300, 0.2);
  const g = gridTile([{ x: 0, z: 1024, size: 512 }], ground, index);
  expect(at(g, 0).y).toBeCloseTo(0.2 - 12, 3);
  // Sand there, were it seen.
  expect(g.getAttribute("color").getX(0)).toBeGreaterThan(0.6);
});

it("spreads the far hills around the course, sunk under the corridor and under the sea", () => {
  const { road, ground } = straight(300, 300, 0);
  const g = farHills(road, ground);
  const n = g.getAttribute("position").count;
  let nearRoad = Infinity;
  let onLand = Infinity;
  let inSea = Infinity;
  for (let i = 0; i < n; i++) {
    const p = at(g, i);
    // By the road; 2 km north of it, on the fine tile's land; 8 km west, on the coarse tile's sea.
    if (Math.hypot(p.x, p.z) < 200) nearRoad = p.y;
    if (Math.hypot(p.x, p.z + 2000) < 200) onLand = p.y;
    if (Math.hypot(p.x + 8000, p.z) < 200) inSea = p.y;
  }
  expect(nearRoad).toBeCloseTo(300 - 150, 3);
  expect(onLand).toBeCloseTo(300 - 6, 3);
  expect(inSea).toBeCloseTo(0 - 150, 3);
  // 30 km past the course each way.
  g.computeBoundingBox();
  expect(g.boundingBox!.min.x).toBeLessThanOrEqual(-30_400);
  expect(g.boundingBox!.max.z).toBeGreaterThanOrEqual(30_000);
  expect(CORRIDOR).toBe(1500);
});

const key = (t: { x: number; z: number }) => `${Math.floor(t.x / 11)}/${Math.floor(t.z / 11)}`;
const toRoad = (road: Road, x: number, z: number) => {
  let best = Infinity;
  for (let i = 0; i < road.n; i++) best = Math.min(best, Math.hypot(road.x[i] - x, road.z[i] - z));
  return best;
};

it("plants the trees beside a stretch once, within range of it", () => {
  const { road, ground } = straight(600);
  const seen = new Set<number>();
  const trees = treesBeside(road, ground, 40, 60, seen);
  expect(trees.length).toBeGreaterThan(100);
  expect(new Set(trees.map(key)).size).toBe(trees.length);
  for (const t of trees) {
    const d = toRoad(road, t.x, t.z);
    expect(d).toBeGreaterThan(8);
    expect(d).toBeLessThan(320 + 11);
  }
  // The same stretch again plants nothing; the next one, only its own new cells.
  expect(treesBeside(road, ground, 40, 60, seen)).toEqual([]);
  const next = treesBeside(road, ground, 60, 83, seen);
  expect(next.length).toBeGreaterThan(0);
  const first = new Set(trees.map(key));
  expect(next.some((t) => first.has(key(t)))).toBe(false);
});

it("makes the two trees and plants them as one mesh a kind", () => {
  const models = treeModels();
  for (const model of [models.conifer, models.broadleaf]) {
    expect(model.index).toBeNull();
    expect(model.getAttribute("color").count).toBe(model.getAttribute("position").count);
    expect(model.hasAttribute("uv")).toBe(false);
  }
  const material = treeMaterial();
  expect(material.vertexColors).toBe(true);
  const mesh = plant(models.conifer, material, [
    { x: 10, y: 600, z: 20, scale: 1, turn: 0, shade: 0.5, conifer: true },
    { x: 500, y: 620, z: 20, scale: 1.4, turn: 2, shade: 0.1, conifer: true },
  ]);
  expect(mesh.count).toBe(2);
  expect(mesh.instanceColor).not.toBeNull();
  // Both trees are within the mesh's sphere: it is what hides a far wood.
  expect(mesh.boundingSphere!.center.x).toBeGreaterThan(10);
  expect(mesh.boundingSphere!.radius).toBeGreaterThan(245);
});

it("makes the sky a dome seen from inside, drawn first", () => {
  const sky = skyDome(new Color(0xc3d6e6), new Color(0x4f86c6));
  expect(sky.frustumCulled).toBe(false);
  expect(sky.renderOrder).toBe(-1);
  const material = sky.material as unknown as { side: number; depthWrite: boolean; fog: boolean };
  expect(material.side).toBe(BackSide);
  expect(material.depthWrite).toBe(false);
  expect(material.fog).toBe(false);
  // No glow around the sun until the view tells of one (#438).
  const uniforms = (sky.material as unknown as { uniforms: Record<string, { value: unknown }> }).uniforms;
  expect(uniforms.glowing.value).toBe(0);
  expect((uniforms.glow.value as Color).getHexString()).toBe("000000");
  // And no clouds until it tells of a weather (#439): the shader draws none where there are none, nor under the horizon.
  expect(uniforms.clouds.value).toBe(0);
  expect((uniforms.drift.value as { toArray(): number[] }).toArray()).toEqual([0, 0]);
  expect(Object.keys(uniforms).sort()).toEqual(["cloudLit", "cloudShade", "clouds", "drift", "glow", "glowing", "horizon", "sunAt", "zenith"]);
  const clouded = (sky.material as unknown as { fragmentShader: string }).fragmentShader;
  expect(clouded).toContain("if (clouds > 0.0 && d.y > 0.0)");
  expect(clouded).toContain("cloudy(d.xz / (d.y + 0.14) * 1.3 + drift)");
  // The more of the sky they cover, the lower the noise that is a cloud.
  expect(clouded).toContain("mix(0.74, 0.16, clouds)");
  for (const name of ["cloudHash", "cloudNoise", "cloudy"]) expect(clouded).toContain(`float ${name}(vec2 p)`);
  // Its dice are thrown without a sine: a sine of a large number differs between graphics cards.
  expect(clouded).not.toMatch(/\bsin\(/);
  expect((uniforms.sunAt.value as { toArray: () => number[] }).toArray()).toEqual([0, 1, 0]);
  expect((uniforms.horizon.value as Color).getHexString()).toBe("c3d6e6");
  const shader = (sky.material as unknown as { fragmentShader: string }).fragmentShader;
  // The glow: toward the sun, less of it higher up, never all of the sky's colour.
  expect(shader).toContain("pow(max(dot(d, sunAt), 0.0), 6.0) * (1.0 - h)");
  expect(shader).toContain("mix(sky, glow, glowing * near * 0.8)");
  for (const name of ["horizon", "zenith", "glow", "glowing", "sunAt"]) expect(shader).toContain(`uniform ${name === "glowing" ? "float" : "vec3"} ${name};`);
});

it("paints the asphalt once, with its lines, to repeat along the road", () => {
  const ctx = { fillStyle: "", fillRect: vi.fn() };
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  const material = roadMaterial(8);
  expect(material.map!.wrapT).toBe(RepeatWrapping);
  expect(material.map!.anisotropy).toBe(8);
  // The ground, two edge lines and the middle one: the grit is the shader's (#512).
  expect(ctx.fillRect).toHaveBeenCalledTimes(1 + 3);
  expect(ctx.fillRect).toHaveBeenLastCalledWith(128 / 2 - 1.5, 0, 3, (512 * 3) / 13);
  // A road without the shader's grit has it painted: the ground, the grit, the lines.
  ctx.fillRect.mockClear();
  roadMaterial(8, { ...NATURAL.road, grain: 0 });
  expect(ctx.fillRect).toHaveBeenCalledTimes(1 + 5000 + 3);
  // A part of the shader's grit is the shader's grit: none is painted under it.
  ctx.fillRect.mockClear();
  roadMaterial(8, { ...NATURAL.road, grain: 0.4 });
  expect(ctx.fillRect).toHaveBeenCalledTimes(1 + 3);
  ctx.fillRect.mockClear();
  roadMaterial(8, { ...NATURAL.road, grain: 0 });
  getContext.mockRestore();
  expect(ctx.fillRect).toHaveBeenCalledTimes(1 + 5000 + 3);
  expect(ctx.fillRect).toHaveBeenLastCalledWith(128 / 2 - 1.5, 0, 3, (512 * 3) / 13);
});

it("gives the road asphalt's own look in its shader, as much of it as the style says (#512)", () => {
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillStyle: "", fillRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  const compiled = (look?: { asphalt: string; line: string; grain?: number }) => {
    const shader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: "void main() {\n#include <begin_vertex>\n}",
      fragmentShader: "void main() {\n#include <map_fragment>\n#include <normal_fragment_begin>\n#include <lights_fragment_begin>\n#include <emissivemap_fragment>\n#include <opaque_fragment>\n}",
    };
    const material = roadMaterial(1, look);
    (material.onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
    return { shader, material };
  };
  const { shader, material } = compiled();
  // The whole of it unless the style says, none where it says none, a part where it says a part.
  expect(shader.uniforms.grain.value).toBe(1);
  expect(compiled({ ...NATURAL.road, grain: 0 }).shader.uniforms.grain.value).toBe(0);
  expect(compiled({ ...NATURAL.road, grain: 0.4 }).shader.uniforms.grain.value).toBe(0.4);
  // What three.js draws a lit thing with has the places the look is written at.
  for (const at of ["#include <map_fragment>", "#include <normal_fragment_begin>", "#include <opaque_fragment>"]) expect(ShaderChunk.meshlambert_frag).toContain(at);
  expect(ShaderChunk.meshlambert_frag.indexOf("#include <map_fragment>")).toBeLessThan(ShaderChunk.meshlambert_frag.indexOf("#include <normal_fragment_begin>"));
  expect(ShaderChunk.meshlambert_frag.indexOf("#include <normal_fragment_begin>")).toBeLessThan(ShaderChunk.meshlambert_frag.indexOf("#include <lights_lambert_fragment>"));
  const drawn = shader.fragmentShader;
  expect(drawn).toContain("uniform float grain;");
  expect(shader.vertexShader).toContain("attribute float along; varying float vAlong;");
  expect(shader.vertexShader).toContain("#include <begin_vertex>\nvSnow = snow;\nvAlong = along;\n");
  // In order: the asphalt's colour, the snow over it; the relief before the light falls; the sun's light kept
  // where the lights are counted; the glint before the wet, which dims it, and before the colour is written out.
  const at = (text: string) => drawn.indexOf(text);
  const order = [
    at("#include <map_fragment>"),
    at("float roadRelief = 0.0;"),
    at("float snowLain = 0.0;"),
    at("#include <normal_fragment_begin>"),
    at("vec3 roadFlat = normal;"),
    at("roadRelief *= (1.0 - snowLain) * (1.0 - 0.8 * clamp((wet - 0.50) / 0.50, 0.0, 1.0));"),
    at("normal = normalize(abs(det) * normal - grain * slope);"),
    at("roadSun = directLight.color;"),
    at("#include <emissivemap_fragment>"),
    at("outgoingLight += roadSun * pow(max(dot(normal, between), 0.0), 22.0) * 0.12 * grain * (1.0 - snowLain);"),
    at("if (wet > 0.0) {"),
    at("#include <opaque_fragment>"),
  ];
  expect(order.every((o) => o >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  // The stones are counted by the chunk's own metres along, and each size of them comes round with the road's
  // 13 m: a whole number of cells, and no seam where the pattern begins again.
  expect(drawn).toContain("vec2 stones = vec2(roadAt.x, vAlong * 13.0);");
  for (const [cells, offset] of [[90, ""], [41, " + 13.0"], [63, " + 29.0"]] as [number, string][]) {
    expect(Number.isInteger(13 * cells)).toBe(true);
    expect(drawn).toContain(`gritNoise(stones * ${cells}.0${offset}, ${13 * cells}.0);`);
  }
  expect(drawn).toContain("float y0 = mod(i.y, period); float y1 = mod(i.y + 1.0, period);");
  // The relief's height is metres: the road's face leans by metres of road, not by pixels of the screen.
  expect(drawn).toContain("vec3 reliefX = dFdx(-vViewPosition);");
  expect(drawn).toContain("vec3 reliefY = dFdy(-vViewPosition);");
  expect(drawn).not.toContain("normalize(dFdx");
  // Paint is told by the road's picture, where there is one.
  expect(drawn).toContain("#ifdef USE_MAP\n  paint = smoothstep(0.3, 0.55, max(sampledDiffuseColor.r, max(sampledDiffuseColor.g, sampledDiffuseColor.b)));\n  #endif");
  // Each size fades by itself where a pixel covers its cell, to its mean; so do the patches and the cracks.
  for (const cells of [90, 41, 63, 7, 60]) expect(drawn).toContain(`(1.0 - smoothstep(0.3, 0.8, roadPx * ${cells}.0))`);
  expect(drawn).toContain("mix(0.243, smoothstep(0.5, 0.85, fine), seeFine)");
  expect(drawn).toContain("mix(0.181, smoothstep(0.55, 0.9, coarse), seeCoarse)");
  expect(drawn).toContain("mix(0.181, smoothstep(0.55, 0.9, gap), seeGap)");
  expect(drawn).toContain("roadRelief = 0.0006 * ((fine - 0.5) * seeFine + (coarse - 0.5) * seeCoarse) - 0.002 * crack;");
  // How many metres a pixel covers is read outside any question of the style.
  expect(at("float roadPx = max(fwidth(stones.x), fwidth(stones.y));")).toBeLessThan(at("if (grain > 0.0) {"));
  // The wet road mirrors the sky by the road's own face, kept before the stones tilt it: not stone by stone.
  expect(drawn).toContain("dot(roadFlat, normalize(vViewPosition))");
  // The glint is of the sun's light as it reaches the road, and only with a sun in the scene.
  expect(drawn).not.toContain("directionalLights[0].color");
  expect(at("#if NUM_DIR_LIGHTS > 0\nif (grain > 0.0)")).toBeLessThan(at("directionalLights[0].direction"));
  // With no grain asked for the road is what it was: outside the grain's own blocks nothing of the colour, the
  // face or the light is written by it, and inside each is written by as much grain as there is.
  const blocks: string[] = [];
  let rest = "";
  for (let i = 0; i < drawn.length; ) {
    if (!drawn.startsWith("if (grain > 0.0) {", i)) {
      rest += drawn[i++];
      continue;
    }
    let depth = 0;
    let j = drawn.indexOf("{", i);
    do {
      if (drawn[j] === "{") depth++;
      if (drawn[j] === "}") depth--;
      j++;
    } while (depth > 0);
    blocks.push(drawn.slice(i, j));
    i = j;
  }
  expect(blocks.length).toBe(3);
  // The glint is the sun's alone: no light of the sky is added by it.
  expect(blocks[2]).not.toContain("ambientLightColor");
  const mine = rest.split("if (wet > 0.0) {")[0].replace(/float snowLain[\s\S]*?#include <normal_fragment_begin>/, "");
  for (const written of ["diffuseColor.rgb *=", "diffuseColor.rgb =", "normal =", "outgoingLight +="]) expect(mine).not.toContain(written);
  const writes = blocks.map((b) => b.split("\n").filter((line) => /^\s*(diffuseColor\.rgb \*=|normal =|outgoingLight \+=)/.test(line)));
  expect(writes.map((w) => w.length)).toEqual([1, 1, 1]);
  for (const [line] of writes) expect(line).toMatch(/grain \*/);
  // The paint of the lines keeps its colour: grit and wear are the asphalt's.
  expect(writes[0][0]).toContain("(grit + (patchy - 0.5) * 0.2 + track * 0.16) * (1.0 - paint)");
  expect(writes[0][0]).toContain("max(0.0, 1.0 + grain * (");
  // One program for every road: the style's part is a number told to it, not a text of its own.
  expect(material.customProgramCacheKey()).toBe("road");
  expect(compiled({ ...NATURAL.road, grain: 0 }).shader.fragmentShader).toBe(drawn);
  getContext.mockRestore();
});

it("keeps the sun's light as it reaches the road, where three.js counts the suns (#512)", () => {
  const lights = ShaderChunk.lights_fragment_begin;
  const kept = sunKept(lights);
  // Once, in the suns' loop, after the shadows are taken from the light and before the road is lit by it.
  expect(kept.split("roadSun = directLight.color;").length).toBe(2);
  const [before, after] = kept.split("#if UNROLLED_LOOP_INDEX == 0\n\t\troadSun = directLight.color;\n\t\t#endif\n\t\t");
  expect(before + after).toBe(lights);
  expect(after.startsWith("RE_Direct( directLight")).toBe(true);
  const loop = before.slice(before.lastIndexOf("#pragma unroll_loop_start"));
  expect(loop).toContain("for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ )");
  expect(loop).toContain("directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ]");
  // A text of the lights with no suns in it, or none lit, is left as it is.
  expect(sunKept("no lights here")).toBe("no lights here");
  expect(sunKept("getDirectionalLightInfo( directionalLight, directLight );")).toBe("getDirectionalLightInfo( directionalLight, directLight );");
});

it("counts the road's stones from near the chunk's own start: a stone is told from the next at the 60th kilometre (#512)", () => {
  const n = 12_010;
  const flat = () => new Float32Array(n);
  const road = { x: flat(), y: flat(), z: flat(), nx: flat(), nz: flat(), joined: flat(), twin: flat().fill(NaN), n } as unknown as Road;
  const [s0, s1] = [11_990, 12_006];
  const g = roadChunk(road, s0, s1);
  const along = g.getAttribute("along");
  expect(along.count).toBe((s1 - s0 + 1) * 2);
  const frac = (v: number) => v - Math.floor(v);
  for (let s = s0; s <= s1; s++) {
    for (const side of [0, 1]) {
      const kept = along.getX((s - s0) * 2 + side);
      // Small: within the chunk and one pattern before it.
      expect(kept).toBeGreaterThanOrEqual(0);
      expect(kept).toBeLessThan(((s1 - s0) * 5) / 13 + 1);
      // The same place in the pattern as the road's own count has, to a twentieth of a millimetre.
      const exact = frac((s * 5) / 13);
      const off = Math.abs(frac(kept) - exact);
      expect(Math.min(off, 1 - off) * 13).toBeLessThan(0.00005);
    }
  }
  // The road's own count there has steps of millimetres: what this is for.
  expect(Math.abs(Math.fround((s0 * 5) / 13) - (s0 * 5) / 13) * 13).toBeGreaterThan(0.0005);
  // A chunk at the course's start counts from the start.
  expect(roadChunk(road, 0, 2).getAttribute("along").getX(2)).toBeCloseTo(5 / 13, 6);
});

it("makes a road that can be wet: darker, and a mirror of the sky along it (#439)", () => {
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillStyle: "", fillRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  const material = roadMaterial(1);
  const other = roadMaterial(1);
  getContext.mockRestore();
  // Dry until told, and one road's wet is not another's.
  const wet = material.userData.wet as { wet: { value: number }; wetSky: { value: Color }; rain: { value: { toArray(): number[] } } };
  expect([wet.wet.value, wet.wetSky.value.getHexString()]).toEqual([0, "000000"]);
  expect(other.userData.wet).not.toBe(wet);
  // What three.js draws a lit thing with: the line the road's material writes before is there.
  expect(ShaderChunk.meshlambert_frag).toContain("#include <opaque_fragment>");
  expect(ShaderChunk.meshlambert_frag.indexOf("#include <opaque_fragment>")).toBeLessThan(ShaderChunk.meshlambert_frag.indexOf("#include <fog_fragment>"));
  const shader = {
    uniforms: { diffuse: { value: 1 } } as Record<string, unknown>,
    vertexShader: "void main() {\n#include <begin_vertex>\n#include <project_vertex>\n}",
    fragmentShader: "void main() {\n#include <map_fragment>\n#include <opaque_fragment>\n#include <fog_fragment>\n}",
  };
  (material.onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
  // The shader is told through the very things the material keeps, and keeps what it had.
  expect(shader.uniforms.wet).toBe(wet.wet);
  expect(shader.uniforms.wetSky).toBe(wet.wetSky);
  expect(shader.uniforms.diffuse).toEqual({ value: 1 });
  const drawn = shader.fragmentShader;
  expect(drawn.startsWith("uniform float wet; uniform vec3 wetSky; uniform vec2 rain;\n" + pools("wet") + drops("wet"))).toBe(true);
  // Rain lands on it (#518): none until told. Near the eye only, by the road's own metres that come round with
  // its pattern; rings where water stands and flashes where it does not, by the sky's light; none on snow.
  expect(shader.uniforms.rain).toBe(wet.rain);
  expect(wet.rain.value.toArray()).toEqual([0, 0]);
  const rained = drawn.slice(drawn.indexOf("if (rain.x > 0.0) {"));
  expect(rained.indexOf("if (rain.x > 0.0) {")).toBe(0);
  expect(drawn.indexOf("if (rain.x > 0.0) {")).toBeGreaterThan(drawn.indexOf("float damp = wet * (1.0 - snowLain);"));
  for (const line of [
    "vec2 here = vec2(metres.x, vAlong * 13.0);",
    "float near = 1.0 - smoothstep(0.015, 0.040, max(fwidth(here.x), fwidth(here.y)));",
    "if (near > 0.0) {",
    "vec2 landed = wetDrops(here, rain) * near * damp * (1.0 - snowAlong);",
    "outgoingLight = max(vec3(0.0), outgoingLight + wetSky * (landed.x * pool * 0.3 + landed.y * (1.0 - pool) * 0.45));",
  ])
    expect(rained).toContain(line);
  // Before the colour is written out, and so before the fog: a wet road far away is lost in the fog as a dry one.
  expect(drawn.indexOf("if (wet > 0.0) {")).toBeGreaterThan(drawn.indexOf("void main()"));
  expect(drawn.indexOf("if (wet > 0.0) {")).toBeLessThan(drawn.indexOf("#include <opaque_fragment>"));
  expect(drawn.match(/#include <opaque_fragment>/g)!.length).toBe(1);
  expect(drawn).toContain("#include <fog_fragment>");
  // Pools over the road's own metres, 6 m across and 13 m a tile; far away, their mean.
  expect(drawn).toContain("vec2 metres = vMapUv * vec2(6.0, 13.0);");
  expect(drawn).toContain("float wetPool(vec2 metres) { return smoothstep(0.42, 0.62, 0.65 * wetNoise(metres * 0.45) + 0.35 * wetNoise(metres * 1.7 + 31.0)); }");
  expect(drawn).toContain("float pool = wetPool(metres);");
  // Whatever is mirrored in the road asks for the same pools, under its own name (#468).
  expect(pools("mirror")).toBe(pools("wet").split("wet").join("mirror"));
  expect(drawn).toContain("pool = mix(pool, 0.5, clamp(fwidth(metres.y) * 1.2, 0.0, 1.0));");
  // Darker where wet, a little more so in a pool; between the pools the sky's mirror hardly from above, wholly along the road.
  expect(drawn).toContain("float graze = pow(1.0 - clamp(dot(roadFlat, normalize(vViewPosition)), 0.0, 1.0), 4.0);");
  expect(drawn).toContain("outgoingLight *= 1.0 - damp * mix(0.3, 0.36, pool);");
  // Water stands on a road more than half wet only: a damp one, as under falling snow, has no pools (#478).
  // Nor where snow lies along the road: there is slush.
  const pooled = drawn.indexOf("pool *= clamp((wet - 0.50) / 0.50, 0.0, 1.0) * (1.0 - snowAlong);");
  expect(pooled).toBeGreaterThan(drawn.indexOf("pool = mix(pool, 0.5,"));
  expect(pooled).toBeLessThan(drawn.indexOf("float mirror = mix(0.04, 0.3, pool);"));
  // And nothing is wet where snow lies on the road.
  expect(drawn).toContain("float damp = wet * (1.0 - snowLain);");
  // The same rule for whatever asks how much water stands: none on a damp road, all of it on a wet one.
  expect([standing(0), standing(0.35), standing(DAMP), standing(0.75), standing(1), standing(1.4)]).toEqual([0, 0, 0, 0.5, 1, 1]);
  expect(DAMP).toBe(0.5);
  // A pool looked down at is water still, not a stain: it mirrors a good part of the sky from above too.
  expect(drawn).toContain("float mirror = mix(0.04, 0.3, pool);");
  expect(drawn).toContain("outgoingLight = mix(outgoingLight, wetSky, damp * mix(0.35, 1.0, pool) * (mirror + (1.0 - mirror) * graze));");
  expect(drawn).not.toMatch(/\bsin\(/);
  // The pools' noise is the clouds' own, under its own name: one text, mended once for both.
  const named = (text: string, name: string) => text.split("\n").filter((l) => l.startsWith(`float ${name}Hash(`) || l.startsWith(`float ${name}Noise(`)).join("\n").split(name).join("#");
  const clouds = (skyDome(new Color(0), new Color(0)).material as unknown as { fragmentShader: string }).fragmentShader;
  expect(named(drawn, "wet").split("\n").length).toBe(2);
  expect(named(drawn, "wet")).toBe(named(clouds, "cloud"));
  // A program of its own: not a plain lit material's, nor a tree's.
  expect(material.customProgramCacheKey()).toBe("road");
  expect(material.customProgramCacheKey()).not.toBe(treeMaterial().customProgramCacheKey());
});

it("lays snow on a road where its stations say it lies: along its edges, and a dusting on the rest (#478)", () => {
  const { road } = straight(600);
  // Every corner of the asphalt is told how much snow lies at its station; none unless told.
  expect(Array.from(roadChunk(road, 10, 12).getAttribute("snow").array)).toEqual([0, 0, 0, 0, 0, 0]);
  const snowed = Float32Array.from({ length: road.n }, (_, i) => (i === 11 ? 0.5 : i === 12 ? 1 : 0));
  const g = roadChunk(road, 10, 12, snowed);
  expect(g.getAttribute("snow").itemSize).toBe(1);
  expect(Array.from(g.getAttribute("snow").array)).toEqual([0, 0, 0.5, 0.5, 1, 1]);
  expect(g.getAttribute("snow").count).toBe(g.getAttribute("position").count);

  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ fillStyle: "", fillRect: vi.fn() } as unknown as CanvasRenderingContext2D);
  const material = roadMaterial(1);
  const winter = roadMaterial(1, NATURAL.road, [0.8, 0.84, 0.9]);
  getContext.mockRestore();
  for (const line of ["#include <begin_vertex>", "#include <map_fragment>"]) expect(ShaderChunk.meshlambert_vert + ShaderChunk.meshlambert_frag).toContain(line);
  expect(ShaderChunk.meshlambert_frag.indexOf("#include <map_fragment>")).toBeLessThan(ShaderChunk.meshlambert_frag.indexOf("#include <lights_lambert_fragment>"));
  expect(ShaderChunk.map_fragment).toContain("diffuseColor");
  const compiled = (of: typeof material) => {
    const shader = {
      uniforms: {} as Record<string, { value: Color }>,
      vertexShader: "void main() {\n#include <begin_vertex>\n#include <project_vertex>\n}",
      fragmentShader: "void main() {\n#include <map_fragment>\n#include <emissivemap_fragment>\n#include <lights_lambert_fragment>\n#include <opaque_fragment>\n}",
    };
    (of.onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
    return shader;
  };
  const shader = compiled(material);
  // The snow is the ground's, in the colour given: the style's own unless a season has another.
  expect(shader.uniforms.snowTint.value.toArray()).toEqual(new Color(...NATURAL.ground.snow).toArray());
  expect(compiled(winter).uniforms.snowTint.value.toArray().map((v) => Math.round(v * 100) / 100)).toEqual([0.8, 0.84, 0.9]);
  // The corners' snow is handed on to every point of the asphalt.
  expect(shader.vertexShader.startsWith("attribute float snow; varying float vSnow;\n")).toBe(true);
  expect(shader.vertexShader.indexOf("vSnow = snow;")).toBeGreaterThan(shader.vertexShader.indexOf("#include <begin_vertex>"));
  expect(shader.vertexShader.split("#include <begin_vertex>").length).toBe(2);
  const drawn = shader.fragmentShader;
  expect(drawn).toContain("varying float vSnow; uniform vec3 snowTint;\n");
  // Laid over the asphalt's own colour before it is lit: snow is lit as the ground is, and dark at night.
  const lain = drawn.indexOf("float snowLain = 0.0;");
  expect(lain).toBeGreaterThan(drawn.indexOf("#include <map_fragment>"));
  expect(lain).toBeLessThan(drawn.indexOf("#include <lights_lambert_fragment>"));
  expect(drawn.split("#include <map_fragment>").length).toBe(2);
  expect(drawn).toContain("if (vSnow > 0.0) {");
  // In patches where it begins, as on the ground beside.
  expect(drawn).toContain("float lain = smoothstep(0.25, 0.75, vSnow + (wetNoise(across * 0.6 + 17.0) - 0.5) * 0.5);");
  // Along both edges of the road's 6 m, up to a metre in and short of where the rider rides, in drifts long along the road.
  expect(drawn).toContain("float in_ = min(across.x, 6.0 - across.x);");
  expect(drawn).toContain("float drift = 1.0 - smoothstep(0.35, 1.15, in_ + (wetNoise(across * vec2(1.3, 0.25) + 5.0) - 0.5) * 0.9);");
  // A thin dusting on the rest; the asphalt between is dark with the damp.
  expect(drawn).toContain("float dust = 0.18 * wetNoise(across * 0.9 + 40.0);");
  // Far away, where a drift is narrower than a pixel, the mean of the road's snow.
  expect(drawn).toContain("snowLain = lain * mix(max(drift, dust), 0.3, snowFar);");
  // How far away is read before the road's snow is asked about, not inside that question.
  const far = drawn.indexOf("float snowFar = clamp(fwidth(vMapUv.y * 13.0) * 1.2, 0.0, 1.0);");
  expect(far).toBeGreaterThan(drawn.indexOf("#include <map_fragment>"));
  expect(far).toBeLessThan(drawn.indexOf("if (vSnow > 0.0) {"));
  // How much lies along the road, whatever the place across it, is kept for the pools: none under snow.
  expect(drawn).toContain("float snowAlong = 0.0;");
  expect(drawn.indexOf("snowAlong = lain;")).toBeGreaterThan(drawn.indexOf("float lain = smoothstep(0.25, 0.75,"));
  expect(drawn.indexOf("snowAlong = lain;")).toBeLessThan(drawn.indexOf("(1.0 - snowAlong)"));
  // The mean of those patches about a station, for what is not drawn by the road's shader: the rider's picture.
  expect([snowedOver(0), snowedOver(0.25), snowedOver(0.5), snowedOver(0.75), snowedOver(1)]).toEqual([0, 0, 0.5, 1, 1]);
  expect(snowedOver(0.375)).toBeCloseTo(0.15625, 9);
  // Lines that glow do not glow through the snow on them: after the road's own light is read, and once.
  expect(ShaderChunk.meshlambert_frag.indexOf("#include <emissivemap_fragment>")).toBeGreaterThan(ShaderChunk.meshlambert_frag.indexOf("#include <map_fragment>"));
  expect(ShaderChunk.emissivemap_fragment).toContain("totalEmissiveRadiance");
  const glow = drawn.indexOf("totalEmissiveRadiance *= 1.0 - snowLain;");
  expect(glow).toBeGreaterThan(drawn.indexOf("#include <emissivemap_fragment>"));
  expect(glow).toBeLessThan(drawn.indexOf("#include <lights_lambert_fragment>"));
  expect(drawn.split("#include <emissivemap_fragment>").length).toBe(2);
  expect(drawn).toContain("diffuseColor.rgb = mix(diffuseColor.rgb * (1.0 - 0.25 * lain), snowTint, snowLain);");
  // What the wet road reads of it is worked out by then.
  expect(lain).toBeLessThan(drawn.indexOf("float damp = wet * (1.0 - snowLain);"));
});

it("lays the asphalt of a pass that comes to an earlier pass's line just under that one's (#476)", () => {
  // 600 m east and back 8 m to the south.
  const { road } = worldOf([[0, 0, 600], [600, 0, 600], [603, 4, 600], [600, 8, 600], [0, 8, 600]], 600);
  const first = Array.from(road.joined).indexOf(1);
  expect(first).toBeGreaterThan(120);
  const g = roadChunk(road, first - 8, first);
  // A row a station, and more where the pass goes by the earlier one's stations (#484): by the station's own.
  const rows = roadRows(road, first - 8, first);
  const y = (s: number) => at(g, 2 * rows.findIndex((r) => r.at === s)).y;
  expect(rows.length).toBeGreaterThan(9);
  expect(rows[rows.length - 1].at).toBe(first);
  // On its own it is at the road's height; from a quarter of the way to the line on, 5 cm under.
  expect(road.joined[first - 8]).toBe(0);
  expect(y(first - 8)).toBe(road.y[first - 8]);
  expect(y(first - 5)).toBeCloseTo(road.y[first - 5] - RAMP_UNDER, 3);
  expect(y(first)).toBeCloseTo(road.y[first] - RAMP_UNDER, 3);
  expect(y(first - 7)).toBeLessThan(road.y[first - 7]);
  expect(y(first - 7)).toBeGreaterThan(road.y[first - 7] - RAMP_UNDER);
  expect(RAMP_UNDER).toBe(0.05);
});

it("keeps the verge by the asphalt off another pass's asphalt: where the road crosses itself, under it (#476)", () => {
  // East through the middle, round, and south across it again, 2.5 m east of the middle.
  const { road, ground } = worldOf([[-300, 0, 600], [300, 0, 600], [300, -300, 600], [2.5, -300, 600], [2.5, 300, 600]], 600);
  const g = vergeChunk(road, ground, 56, 60);
  // A row is 16 points: the rings to the right from the lip in, then to the left from under the asphalt out.
  const row = (s: number) => Array.from({ length: 16 }, (_, c) => at(g, (s - 56) * 16 + c));
  // 20 m before the crossing the verge by the asphalt is at the road's height, and tucked under it within.
  for (const c of [4, 5, 6, 9, 10, 11]) expect(Math.abs(row(56)[c].y - 600)).toBeLessThan(0.01);
  for (const c of [7, 8]) expect(row(56)[c].y).toBe(599.5);
  // At the crossing every point of the row is on the other pass's asphalt, 2.5 m from its middle, and under it.
  expect(Math.abs(row(60)[6].x)).toBeLessThan(0.5);
  for (const c of [4, 5, 6, 9, 10, 11]) expect(row(60)[c].y).toBeLessThan(600 - 2);
  for (const c of [7, 8]) expect(row(60)[c].y).toBe(599.5);
  // 5 m before it the points are still beside that asphalt, and stay.
  for (const c of [4, 5, 6, 9, 10, 11]) expect(Math.abs(row(59)[c].y - 600)).toBeLessThan(0.01);
});

it("turns the verge's triangles up where its rows cross inside a tight bend", () => {
  const { road, ground } = twoLegs();
  // Round the turn, 8 m in radius: the rings 10 m and more inside it lie past its middle.
  const g = vergeChunk(road, ground, 56, 70);
  let flat = 0;
  for (let t = 0; t < g.index!.count / 3; t++) {
    const n = facing(g, t);
    expect(n.y).toBeGreaterThanOrEqual(0);
    if (n.y === 0) flat++;
  }
  expect(flat).toBeLessThan(5);
});

it("draws a polder's land where it is, not under a sea", () => {
  const { road, ground, index } = straight(-3);
  const g = gridTile([{ x: 0, z: 1024, size: 512 }], ground, index);
  expect(at(g, 0).y).toBeCloseTo(-3, 3);
  expect(g.getAttribute("color").getY(0)).toBeGreaterThan(g.getAttribute("color").getX(0));
  // By the road the ground is the road's own height, not a pit.
  const near = gridTile([{ x: 0, z: 0, size: 64 }], ground, index);
  expect(at(near, 5 * 17 + 5).y).toBeCloseTo(-3, 1);
  const hills = farHills(road, ground);
  let onLand = Infinity;
  for (let i = 0; i < hills.getAttribute("position").count; i++) {
    const p = at(hills, i);
    if (Math.hypot(p.x, p.z + 2000) < 200) onLand = p.y;
  }
  expect(onLand).toBeCloseTo(-3 - 6, 3);
});

it("gives the ground between two legs a height between theirs, and each leg its own beside it", () => {
  // Legs at 100 m and 110 m, 16 m apart, on terrain at 105 m.
  const { ground } = twoLegs();
  expect(ground.height(100, 8)).toBeGreaterThan(103);
  expect(ground.height(100, 8)).toBeLessThan(106);
  // The land beside a leg is moved to that leg, not to the mean of the two.
  expect(ground.land(100, -3)).toBeLessThan(102.5);
  expect(ground.land(100, 19)).toBeGreaterThan(107.5);
});

it("colors a polder's verge as land", () => {
  const { road, ground } = straight(-3);
  const g = vergeChunk(road, ground, 10, 11);
  // The lip, 20 m out to the right.
  const color = g.getAttribute("color");
  expect(color.getY(0)).toBeGreaterThan(color.getX(0));
});

it("keeps a quay's land dry: no pit beside the road, the verge over the water", () => {
  for (const y of [1, 0.6, 0.3, 0, -0.4]) {
    const { road, ground, index } = straight(y);
    const water = ground.sea + 0.3;
    // 20 m from the road the land is at the road's height, not on the sea's bed.
    const near = gridTile([{ x: 0, z: 0, size: 64 }], ground, index);
    expect(at(near, 5 * 17 + 5).y).toBeCloseTo(y, 1);
    // …and 60 m from it too, unless the terrain there is flat at 0: that is the sea, and the ground its bed (#459).
    expect(at(near, 15 * 17 + 5).y).toBeCloseTo(y === 0 ? -12 : y, 1);
    const verge = vergeChunk(road, ground, 10, 11);
    for (let i = 1; i <= 6; i++) expect(at(verge, i).y).toBeGreaterThan(water);
  }
});

it("by a quay keeps the terrain's sea, flat at 0, a sea: all but the strip the road lies on (#459)", () => {
  /** The height drawn `z` metres from a road `y` high on terrain `terrain` high: a square of 64 m, a corner every 4 m. */
  const drawn = (y: number, terrain: number, z: number) => {
    const { ground, index } = straight(y, terrain);
    const from = Math.floor(z / 64) * 64;
    return at(gridTile([{ x: 0, z: from, size: 64 }], ground, index), ((z - from) / 4) * 17 + 5).y;
  };
  // A road 0.3 m up along a shore: the water is drawn under it, 0.7 m down, and the sea at 0 would be a plain of sand.
  expect(straight(0.3, 0).ground.sea).toBeCloseTo(-0.7, 5);
  expect(drawn(0.3, 0, 200)).toBeCloseTo(-12, 3);
  expect(drawn(0.3, 0, 1024)).toBeCloseTo(-12, 3);
  // The road's own strip is dry, 40 m either way: a track by a beach runs over the terrain's sea.
  expect(drawn(0.3, 0, 20)).toBeGreaterThan(-0.1);
  expect(drawn(0.3, 0, 36)).toBeGreaterThan(-0.1);
  expect(drawn(0.3, 0, 44)).toBeLessThan(-11);
  // What is not flat at 0 is land: a hand over it, and a hand under it (a low shore, the edge of a polder).
  expect(drawn(0.3, 0.04, 200)).toBeCloseTo(0.04 - 12, 3);
  expect(drawn(0.3, 0.06, 200)).toBeCloseTo(0.06, 3);
  expect(drawn(-0.4, -0.04, 200)).toBeCloseTo(-0.04 - 12, 3);
  expect(drawn(-0.4, -0.06, 200)).toBeCloseTo(-0.06, 3);
  expect(drawn(-0.4, -0.4, 200)).toBeCloseTo(-0.4, 3);
  // The lowest road that is a quay's, and the highest that is a polder's.
  expect(straight(-0.5, 0).ground.sea).toBeCloseTo(-1.5, 5);
  expect(drawn(-0.5, 0, 200)).toBeCloseTo(-12, 3);
  expect(straight(-0.6, 0).ground.sea).toBeCloseTo(-12.6, 5);
  expect(drawn(-0.6, 0, 200)).toBeCloseTo(0, 3);
  // A road on the land, the sea 20 m from it: the sea begins there, not at the strip's edge.
  const harbour = straight(0.3);
  harbour.ground.terrain = (_x: number, z: number) => (z > 20 ? 0 : 0.3);
  const quay = gridTile([{ x: 0, z: 0, size: 64 }], harbour.ground, harbour.index);
  expect(at(quay, 4 * 17 + 5).y).toBeGreaterThan(0);
  expect(at(quay, 6 * 17 + 5).y).toBeLessThan(-11);
  expect(at(quay, 9 * 17 + 5).y).toBeLessThan(-11);
  // Ground so high that the sea's bed would not hide it stays: a road on a ledge, the slope moved up to it.
  const { ground: low } = straight(0.3, 0);
  expect(low.drowned(0, 200, 10.2)).toBe(true);
  expect(low.drowned(0, 200, 10.4)).toBe(false);
  expect(low.drowned(0, 200, 40)).toBe(false);
  // Where no tile of the terrain came nothing is known to be the sea: a course with no heights, offline.
  const road = layRoad(course([[-400, 0, 0], [400, 0, 0]]), f);
  const blind = new Ground(new HeightField(13, f), new HeightField(10, f), road, new RoadIndex(road));
  expect(blind.terrain(0, 200)).toBe(0);
  expect([blind.known(0, 200), blind.drowned(0, 200, 0), blind.drowned(0, 200, -0.5)]).toEqual([false, false, true]);
  expect([low.known(0, 200), low.drowned(0, 200, 0)]).toEqual([true, true]);
  // A tile of the far ones alone is a tile.
  const coarse = new Ground(new HeightField(13, f), flat(10, 0), road, new RoadIndex(road));
  expect([coarse.known(0, 200), coarse.drowned(0, 200, 0)]).toEqual([true, true]);
  // In a polder what lies at 0 is land, as it was; and over a sea at 0 nothing is new.
  expect(drawn(-3, 0, 200)).toBeCloseTo(0, 3);
  expect(drawn(5, 0, 200)).toBeCloseTo(-12, 3);
  // Over a sea at 0 the slope from a road 5 m up goes down to the water as it did: no wall 40 m from the road.
  expect(drawn(5, 0, 60)).toBeGreaterThan(0.6);
  expect(drawn(5, 0.7, 200)).toBeCloseTo(0.7, 3);
});

it("gives a tree one of its kind's models, the same one always, all of them in a wood (#437)", () => {
  const tree = (shade: number) => ({ x: 0, y: 0, z: 0, scale: 1, turn: 0, shade, conifer: true });
  const picked = Array.from({ length: 200 }, (_, i) => variantOf(tree(i / 200), 3));
  expect(picked.every((v) => v === 0 || v === 1 || v === 2)).toBe(true);
  for (const v of [0, 1, 2]) expect(picked.filter((p) => p === v).length).toBeGreaterThan(40);
  expect(variantOf(tree(0.37), 3)).toBe(variantOf(tree(0.37), 3));
  // Not by how dark it is: neighbours in shade are of different models.
  expect(new Set([0.5, 0.504, 0.508, 0.512].map((shade) => variantOf(tree(shade), 3))).size).toBeGreaterThan(1);
  expect(picked.map((_, i) => variantOf(tree(i / 200), 1)).every((v) => v === 0)).toBe(true);
  expect(variantOf(tree(0.999999), 3)).toBeLessThan(3);
});

it("paints the road in the style's colours, the same grit every time (#437)", () => {
  const paint = (look?: { asphalt: string; line: string; grain?: number }) => {
    const drawn: [string, number, number, number, number][] = [];
    const ctx = { fillStyle: "", fillRect: (x: number, y: number, w: number, h: number) => drawn.push([ctx.fillStyle, x, y, w, h]) };
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    roadMaterial(1, look);
    getContext.mockRestore();
    return drawn;
  };
  // The natural road: its asphalt and its lines, and no grit painted, the shader has its own (#512).
  expect(paint().map((d) => d[0])).toEqual(["#48484c", "#e8e8e2", "#e8e8e2", "#e8e8e2"]);
  const plain = { asphalt: "#3b3b3f", line: "#e8e8e2", grain: 0 };
  const natural = paint(plain);
  expect(natural[0]).toEqual(["#3b3b3f", 0, 0, 128, 512]);
  expect(natural.slice(-3).every((d) => d[0] === "#e8e8e2")).toBe(true);
  // The grit of an asphalt of (59, 59, 63): from 11 darker to 22 lighter, a little less blue than it.
  const grit = natural.slice(1, -3).map((d) => /^rgb\((\d+),(\d+),(\d+)\)$/.exec(d[0])!.slice(1).map(Number));
  expect(grit.length).toBe(5000);
  expect(Math.min(...grit.map((g) => g[0]))).toBe(48);
  expect(Math.max(...grit.map((g) => g[0]))).toBe(81);
  expect(grit.every((g) => g[1] === g[0] && g[2] === g[0] + 2)).toBe(true);
  // Scattered over the whole picture, and the same again.
  const xs = natural.slice(1, -3).map((d) => d[1]);
  const ys = natural.slice(1, -3).map((d) => d[2]);
  expect([Math.min(...xs) < 5, Math.max(...xs) > 123, Math.max(...xs) < 128, Math.min(...ys) < 10, Math.max(...ys) > 500, Math.max(...ys) < 512]).toEqual(Array(6).fill(true));
  expect(new Set(xs.map((x) => Math.round(x))).size).toBeGreaterThan(100);
  expect(xs.some((x, i) => Math.abs(x / 128 - ys[i] / 512) > 0.3)).toBe(true);
  expect(paint(plain)).toEqual(natural);

  const night = paint({ asphalt: "#000004", line: "#ffee00", grain: 0 });
  expect(night[0][0]).toBe("#000004");
  expect(night[night.length - 1][0]).toBe("#ffee00");
  // No darker than black; a white road's grit no lighter than white.
  expect(night.slice(1, -3).some((d) => d[0] === "rgb(0,0,0)")).toBe(true);
  expect(night.slice(1, -3).some((d) => d[0] === "rgb(22,22,24)")).toBe(true);
  const white = paint({ asphalt: "#ffffff", line: "#000000", grain: 0 });
  expect(white.slice(1, -3).some((d) => d[0] === "rgb(255,255,253)")).toBe(true);
  expect(white.slice(1, -3).every((d) => !/25[6-9]|2[6-9]\d/.test(d[0]))).toBe(true);
});

it("tints a tree between the style's two colours by its shade", () => {
  const tree = (shade: number) => ({ x: 0, y: 0, z: 0, scale: 1, turn: 0, shade, conifer: true });
  const models = treeModels();
  const tint = new Color();
  const of = (mesh: ReturnType<typeof plant>, i: number) => (mesh.getColorAt(i, tint), tint.toArray().map((c) => Math.round(c * 1000) / 1000));
  // The natural style's own, unless told.
  const natural = plant(models.conifer, treeMaterial(), [tree(0), tree(0.5), tree(1)]);
  expect(of(natural, 0)).toEqual([0.8, 0.85, 0.8]);
  expect(of(natural, 1)).toEqual([1, 1, 0.925]);
  expect(of(natural, 2)).toEqual([1.2, 1.15, 1.05]);
  const autumn = plant(models.conifer, treeMaterial(), [tree(0), tree(0.25), tree(1)], [[1, 0.5, 0], [0.2, 0.1, 0.4]]);
  expect(of(autumn, 0)).toEqual([1, 0.5, 0]);
  expect(of(autumn, 1)).toEqual([0.8, 0.4, 0.1]);
  expect(of(autumn, 2)).toEqual([0.2, 0.1, 0.4]);
});

it("keeps a plain by the sea over the water far away, and takes for the sea only what is the sea (#454)", () => {
  const { road, ground } = straight(300);
  // Where the far sheet's corners are does not hang on the terrain.
  const grid = farHills(road, ground);
  const corners = Array.from({ length: grid.getAttribute("position").count }, (_, i) => at(grid, i));
  const near = (x: number, z: number) => corners.reduce((best, p) => (Math.hypot(p.x - x, p.z - z) < Math.hypot(best.x - x, best.z - z) ? p : best));
  const STEP = corners[1].x - corners[0].x;
  expect(STEP).toBe(350);
  type P = { x: number; z: number };
  const one = near(-7000, 3000);
  const row = near(-7000, 8000);
  const block = near(-7000, -8000);
  const cross = near(-7000, -3000);
  const deep = near(-7000, -14_000);
  const shallow = near(-7000, 14_000);
  const island = near(-25_000, 5000);
  const within = (p: P, x: number, z: number, cols: number, rows: number) => Math.abs(x - p.x) < (cols - 0.5) * STEP && Math.abs(z - p.z) < (rows - 0.5) * STEP;
  // A plain 3 m over the sea west of the hills, the sea beyond it; in the plain,
  // hollows a little under the sea's level: of one corner, of three in a row, of
  // a cross of five, of three by three; one corner deep; one just not deep. An
  // island of one corner in the deep sea. A strip of the plain by the corridor.
  const terrain = (x: number, z: number) => {
    if (x > -2400) return 300;
    if (x > -3200) return 3;
    if (x > -4000) return 300;
    if (within(island, x, z, 0.6, 0.6)) return 2;
    if (x < -20_000) return -8;
    if (x < -16_000) return -0.5;
    if (x < -14_000) return 0.59;
    if (x < -12_000) return 0.6;
    if (within(one, x, z, 0.6, 0.6)) return -0.4;
    if (within(row, x, z, 1.6, 0.6)) return -0.4;
    if (within(cross, x, z, 1.6, 0.6) || within(cross, x, z, 0.6, 1.6)) return -0.4;
    if (within(block, x, z, 1.6, 1.6)) return -0.4;
    if (within(deep, x, z, 0.6, 0.6)) return -1.01;
    if (within(shallow, x, z, 0.6, 0.6)) return -0.99;
    return x < -10_000 ? 10 : 3;
  };
  ground.terrain = terrain;
  const g = farHills(road, ground);
  const y = (p: P, dx = 0, dz = 0) => {
    const i = corners.findIndex((c) => c.x === p.x + dx * STEP && c.z === p.z + dz * STEP);
    return Math.round(at(g, i).y * 100) / 100;
  };
  // The plain: no lower than 1.5 m over the sea, though the far sheet lies 6 m low. Higher land: 6 m low.
  expect(y(near(-6000, 0))).toBe(1.5);
  // From as near the road as its own ground cannot reach: 3.45 km.
  expect(y(near(-4200, 0))).toBe(1.5);
  expect(y(near(-11_000, 0))).toBe(4);
  // By the corridor, where its own ground may lie, the far sheet stays 6 m under the terrain.
  expect(terrain(near(-2800, 0).x, 0)).toBe(3);
  expect(y(near(-2800, 0))).toBe(-3);
  // The sea: deep, or under the shore's line all around. Flat at the shore's line is land.
  expect(y(near(-25_000, 0))).toBe(-158);
  expect(y(near(-18_000, 0))).toBe(-150.5);
  expect(y(near(-15_000, 0))).toBe(-149.41);
  expect(y(near(-13_000, 0))).toBe(1.5);
  // A hollow of one corner, or of three in a row, is the plain's: no lake of it.
  expect(y(one)).toBe(1.5);
  expect([y(row, -1), y(row), y(row, 1)]).toEqual([1.5, 1.5, 1.5]);
  // A cross: its middle has four of its eight neighbours as low, one short.
  expect([y(cross), y(cross, 1, 0), y(cross, 0, -1)]).toEqual([1.5, 1.5, 1.5]);
  // Three by three: its middle and its sides have five or more of their eight
  // neighbours as low and are water; its corners have three and are shore.
  expect(y(block)).toBe(-150.4);
  expect([y(block, 1, 0), y(block, -1, 0), y(block, 0, 1), y(block, 0, -1)]).toEqual([-150.4, -150.4, -150.4, -150.4]);
  expect([y(block, 1, 1), y(block, -1, 1), y(block, 1, -1), y(block, -1, -1)]).toEqual([1.5, 1.5, 1.5, 1.5]);
  // One corner a metre under the sea or more is the sea's without asking around.
  expect(y(deep)).toBe(-151.01);
  expect(y(shallow)).toBe(1.5);
  // Land in the middle of the sea is land.
  expect(y(island)).toBe(1.5);
  expect(y(island, 1, 0)).toBe(-158);

  const far = (world: ReturnType<typeof straight>, x: number) => {
    const p = near(x, 0);
    return Math.round(at(farHills(world.road, world.ground), corners.findIndex((c) => c.x === p.x && c.z === p.z)).y * 100) / 100;
  };
  // A sea that is not at 0: a polder's world, its sea 15 m down. What lies at 0 there is land.
  const polder = straight(-3);
  polder.ground.terrain = (x: number) => (x > -4000 ? -3 : x < -20_000 ? 0 : x < -12_000 ? -16.5 : -14);
  expect(polder.ground.sea).toBe(-15);
  expect(far(polder, -8000)).toBe(-13.5);
  expect(far(polder, -15_000)).toBe(-166.5);
  expect(far(polder, -25_000)).toBe(-6);
  // A quay: the water is drawn under the road, and the sea, at 0, is the sea still.
  for (const [road, sea] of [[0.3, -0.7], [0.7, -0.3]]) {
    const quay = straight(road, 0);
    expect(quay.ground.sea).toBeCloseTo(sea, 6);
    expect(far(quay, -8000)).toBe(-150);
    // Land at the shore's line far away: over the water.
    quay.ground.terrain = (x: number) => (x < -4000 ? 0.3 : 0);
    expect(far(quay, -8000)).toBe(Math.round((sea + 1.5) * 100) / 100);
  }
});

it("keeps the far sheet under the corridor's own ground on a plain by the sea, whichever way the road runs (#454)", () => {
  // The road and the plain 1 m over the sea: past the corridor the far sheet
  // is lifted to 1.5 m, over this ground, and must not be where this ground is.
  const { road, ground, index } = worldOf([[-2000, -2000, 1], [2000, 2000, 1]], 1);
  const far = farHills(road, ground).getAttribute("position");
  const step = far.getX(1) - far.getX(0);
  let width = 0;
  while (far.getZ(width) === far.getZ(0)) width++;
  const farY = (c: number, r: number) => far.getY(r * width + c);
  let worst = -Infinity;
  let checked = 0;
  let farthest = 0;
  for (const root of rootsAround(road, CORRIDOR)) {
    const leaves = leavesIn(root.x, root.z, index, CORRIDOR);
    if (leaves.length === 0) continue;
    const p = gridTile(leaves, ground, index).getAttribute("position");
    for (let i = 0; i < p.count; i += 7) {
      // The skirts hang under the squares: only the squares' own points.
      if (p.getY(i) < 0) continue;
      const c = Math.floor((p.getX(i) - far.getX(0)) / step);
      const r = Math.floor((p.getZ(i) - far.getZ(0)) / step);
      worst = Math.max(worst, Math.max(farY(c, r), farY(c + 1, r), farY(c, r + 1), farY(c + 1, r + 1)) - p.getY(i));
      farthest = Math.max(farthest, Math.abs(p.getX(i) - p.getZ(i)) / Math.SQRT2);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(5000);
  // The corridor's ground does reach well past the corridor here.
  expect(farthest).toBeGreaterThan(2500);
  expect(worst).toBeLessThan(0);
}, 30_000);

it("draws the ground, the verge and the far hills with the snow where the season has it (#438)", () => {
  const { road, ground, index } = straight(300);
  // A snow no ground has, to tell it by; everywhere, on any slope.
  ground.palette = { ...ground.palette, snow: [1, 0, 1] };
  const snowy = (g: BufferGeometry) => {
    const color = g.getAttribute("color");
    let n = 0;
    for (let i = 0; i < color.count; i++) if (color.getX(i) > 0.95 && color.getY(i) < 0.05 && color.getZ(i) > 0.95) n++;
    return n / color.count;
  };
  const shapes = () => [gridTile([{ x: 0, z: 1024, size: 512 }], ground, index), vergeChunk(road, ground, 20, 30), farHills(road, ground)];
  for (const shape of shapes()) expect(snowy(shape)).toBe(0);
  ground.snow = { from: -2000, steep: 50 };
  const [tile, verge, hills] = shapes();
  expect(snowy(tile)).toBe(1);
  // The verge's gravel by the road is not the snow's; its outer rows are.
  expect(snowy(verge)).toBeGreaterThan(0.3);
  expect(snowy(verge)).toBeLessThan(1);
  expect(snowy(hills)).toBeGreaterThan(0.9);
});

it("marks the leaves of the trees made by rule, and colours a tree whose leaves take the tint by one of the season's colours (#438)", () => {
  const models = treeModels();
  for (const model of [models.conifer, models.broadleaf]) {
    const leaf = model.getAttribute("leaf");
    const color = model.getAttribute("color");
    expect(leaf.count).toBe(model.getAttribute("position").count);
    // The trunk is brown and no leaf; the rest is green and a leaf.
    for (let i = 0; i < leaf.count; i++) expect([i, leaf.getX(i)]).toEqual([i, color.getY(i) > color.getX(i) ? 1 : 0]);
    expect(new Set(Array.from(leaf.array))).toEqual(new Set([0, 1]));
  }
  const tree = (shade: number) => ({ x: 0, y: 0, z: 0, scale: 1, turn: 0, shade, conifer: false });
  const tint = new Color();
  const of = (mesh: ReturnType<typeof plant>, i: number) => (mesh.getColorAt(i, tint), tint.toArray().map((c) => Math.round(c * 1000) / 1000));
  const leaves: [number, number, number][] = [[1, 0, 0], [0, 1, 0], [0, 0, 1], [0.5, 0.5, 0.5]];
  // Which colour is by the tree's shade, the same tree the same one: 53 times the shade, its part after the point, of four.
  const shades = [0, 0.01, 0.03, 0.5, 0.99];
  const mesh = plant(models.broadleaf, treeMaterial(), shades.map(tree), [[1, 1, 1], [1, 1, 1]], leaves);
  expect(shades.map((_, i) => of(mesh, i))).toEqual([[1, 0, 0], [0, 0, 1], [0, 0, 1], [0, 0, 1], [0, 1, 0]]);
  // The tint is over it, as on any tree.
  const tinted = plant(models.broadleaf, treeMaterial(), [tree(0), tree(0.99)], [[0.5, 1, 1], [1, 0.4, 1]], leaves);
  expect(of(tinted, 0)).toEqual([0.5, 0, 0]);
  expect(of(tinted, 1)).toEqual([0, 0.406, 0]);
  // No colours given: the tint alone.
  expect(of(plant(models.broadleaf, treeMaterial(), [tree(0)], [[0.5, 1, 1], [1, 0.4, 1]], null), 0)).toEqual([0.5, 1, 1]);
});

it("gives a tree's tint to its leaves alone, in the trees' material; a house's material tints all of it (#438)", () => {
  const tree = treeMaterial();
  const house = modelMaterial();
  for (const material of [tree, house]) expect([material.vertexColors, material.flatShading]).toEqual([true, true]);
  // What three.js tints a thing with: the line the trees' material changes is there to change.
  expect(ShaderChunk.color_vertex).toContain("vColor.rgb *= instanceColor.rgb;");
  const shader = { vertexShader: "void main() {\n#include <color_vertex>\n#include <begin_vertex>\n}" };
  (tree.onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
  expect(shader.vertexShader.startsWith("attribute float leaf;\n")).toBe(true);
  expect(shader.vertexShader).not.toContain("#include <color_vertex>");
  expect(shader.vertexShader).not.toContain("vColor.rgb *= instanceColor.rgb;");
  expect(shader.vertexShader).toContain("vColor.rgb *= mix( vec3( 1.0 ), instanceColor.rgb, leaf );");
  // The rest of what three.js does with colours is as it was, and the rest of the shader too.
  expect(shader.vertexShader).toContain("vColor.rgb *= color;");
  expect(shader.vertexShader).toContain("#include <begin_vertex>");
  // Its program is its own: not the one a plain material of the same kind is drawn with.
  expect(tree.customProgramCacheKey()).not.toBe(house.customProgramCacheKey());
  const plain = { vertexShader: "#include <color_vertex>" };
  (house.onBeforeCompile as unknown as (s: typeof plain) => void)(plain);
  expect(plain.vertexShader).toBe("#include <color_vertex>");
});

it("draws what glows of a model in its own colour whatever the light, when the style has a glow (#440)", () => {
  const dark = modelMaterial();
  const neon = modelMaterial(1.8);
  expect([neon.vertexColors, neon.flatShading]).toEqual([true, true]);
  expect(dark.userData.glowing).toBeUndefined();
  expect(neon.userData.glowing).toEqual({ value: 1.8 });
  // What three.js draws a lit thing with: the lines the material writes at are there.
  expect(ShaderChunk.meshlambert_vert).toContain("#include <begin_vertex>");
  expect(ShaderChunk.meshlambert_frag).toContain("#include <opaque_fragment>");
  const shader = () => ({ uniforms: {} as Record<string, unknown>, vertexShader: "void main() {\n#include <color_vertex>\n#include <begin_vertex>\n}", fragmentShader: "void main() {\n#include <opaque_fragment>\n}" });
  const lit = shader();
  (neon.onBeforeCompile as unknown as (s: typeof lit) => void)(lit);
  expect(lit.uniforms.glowing).toBe(neon.userData.glowing);
  expect(lit.vertexShader).toBe("attribute float glow; varying float vGlow;\nvoid main() {\n#include <color_vertex>\n#include <begin_vertex>\nvGlow = glow;\n}");
  // Over the light's own work and before the colour is written out: the fog still takes it far away.
  expect(lit.fragmentShader).toBe("uniform float glowing; varying float vGlow;\nvoid main() {\noutgoingLight = mix(outgoingLight, vColor.rgb * glowing, vGlow);\n#include <opaque_fragment>\n}");
  // A material with no glow is three.js's own, untouched.
  const plain = shader();
  (dark.onBeforeCompile as unknown as (s: typeof plain) => void)(plain);
  expect(plain).toEqual(shader());
  // A tree that glows: both, the glow and the tint that is its leaves' alone. What glows is marked a leaf, so tinted.
  const tree = treeMaterial(1.8);
  const both = shader();
  (tree.onBeforeCompile as unknown as (s: typeof both) => void)(both);
  expect(both.uniforms.glowing).toEqual({ value: 1.8 });
  expect(both.vertexShader.startsWith("attribute float leaf;\nattribute float glow; varying float vGlow;\n")).toBe(true);
  expect(both.vertexShader).toContain("vColor.rgb *= mix( vec3( 1.0 ), instanceColor.rgb, leaf );");
  expect(both.vertexShader).toContain("vGlow = glow;");
  expect(both.fragmentShader).toContain("vColor.rgb * glowing");
  // Four programs, each its own.
  const keys = [dark, neon, treeMaterial(), tree].map((m) => m.customProgramCacheKey());
  expect(new Set(keys).size).toBe(4);
  expect(keys.slice(1)).toEqual(["glow", "tree", "tree-glow"]);
  // A glow of nothing is no glow.
  expect(modelMaterial(0).userData.glowing).toBeUndefined();
  expect(treeMaterial(0).customProgramCacheKey()).toBe("tree");
});

it("sets the road's lines alight when the style says so: the same lines on nothing, as the road's own light (#440)", () => {
  const drawn: { fillStyle: string; fillRect: ReturnType<typeof vi.fn>; filled: string[] }[] = [];
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
    const ctx = { fillStyle: "", filled: [] as string[], fillRect: vi.fn(() => void ctx.filled.push(ctx.fillStyle)) };
    drawn.push(ctx);
    return ctx as unknown as CanvasRenderingContext2D;
  });
  const dark = roadMaterial(4, { asphalt: "#0b0c12", line: "#36e6ff" });
  expect(drawn.length).toBe(1);
  expect(dark.emissiveMap).toBeNull();
  expect(dark.emissive.getHexString()).toBe("000000");
  expect(roadMaterial(4, { asphalt: "#0b0c12", line: "#36e6ff", glow: 0 }).emissiveMap).toBeNull();
  drawn.length = 0;
  const neon = roadMaterial(4, { asphalt: "#0b0c12", line: "#36e6ff", glow: 1.6 });
  getContext.mockRestore();
  expect(drawn.length).toBe(2);
  // The road as ever, then black and the three lines alone, where the road has them.
  expect(drawn[0].fillRect).toHaveBeenCalledTimes(1 + 3);
  expect(drawn[1].fillRect.mock.calls).toEqual([[0, 0, 128, 512], ...drawn[0].fillRect.mock.calls.slice(-3)]);
  // Black all over, then the lines in their colour: nothing but the lines is alight.
  expect(drawn[1].filled).toEqual(["#000000", "#36e6ff", "#36e6ff", "#36e6ff"]);
  expect(drawn[0].filled.slice(-3)).toEqual(["#36e6ff", "#36e6ff", "#36e6ff"]);
  expect(neon.emissiveMap).not.toBeNull();
  expect(neon.emissiveMap).not.toBe(neon.map);
  // A picture of its own, not the asphalt's.
  expect(neon.emissiveMap!.image).not.toBe(neon.map!.image);
  expect([(neon.emissiveMap!.image as HTMLCanvasElement).width, (neon.emissiveMap!.image as HTMLCanvasElement).height]).toEqual([128, 512]);
  expect([neon.emissiveMap!.wrapT, neon.emissiveMap!.anisotropy, neon.emissiveMap!.colorSpace]).toEqual([RepeatWrapping, 4, neon.map!.colorSpace]);
  expect([neon.emissive.getHexString(), neon.emissiveIntensity]).toEqual(["ffffff", 1.6]);
  // A wet road it can be still.
  expect(neon.userData.wet).toBeDefined();
});

it("counts the rain's drops in cells that come round with the road's pattern and with the rain's clock (#518)", () => {
  const text = drops("x");
  // Cells a metre and half a metre wide: 13 and 26 of them to the road's 13 m, whole numbers, so no seam.
  expect(text).toContain("vec2 xDrops(vec2 metres, vec2 rain) { return xLanded(metres, 1.0, 0.0, rain) + xLanded(metres, 2.0, 0.37, rain) + xLanded(metres, 2.0, 0.71, rain); }");
  expect(text).toContain("i.y = mod(i.y, 13.0 * cells);");
  // Each cell has its own moment, and each of its turns a place of its own: 64 turns, then the first again.
  expect(text).toContain("float turn = rain.y / 0.80 + xHash(i);");
  expect(text).toContain("vec2 j = i + mod(floor(turn), 64.0) * vec2(17.0, 29.0);");
  // The clock goes round in a whole number of those: nothing jumps when it begins again.
  expect(DROP_LIFE).toBe(0.8);
  expect(RAIN_ROUND).toBeCloseTo(51.2, 9);
  expect(RAIN_ROUND / DROP_LIFE / 64).toBeCloseTo(1, 9);
  // A drizzle leaves most turns empty; a drop lands in the cell's middle half and its ring stays in the cell.
  // Less than, not a step: with no rain nothing lands, whatever the dice.
  expect(text).toContain("float lands = float(xHash(j + 3.0) < rain.x);");
  expect(text).toContain("vec2 at = 0.25 + 0.5 * vec2(xHash(j + 11.0), xHash(j + 23.0));");
  expect(text).toContain("float x = (d - age * (0.25 / cells - 0.063)) / 0.025;");
  // The ring is a wave about nought that dies as it spreads; the flash is the landing's first fifth.
  expect(text).toContain("float ring = 2.33 * x * exp(-x * x) * (1.0 - age) * (1.0 - age);");
  expect(text).toContain("float flash = (1.0 - smoothstep(0.0, 0.2, age)) * (1.0 - smoothstep(0.01, 0.04, d));");
  expect(text).toContain("return lands * vec2(ring, flash);");
  // In the smallest cell too the ring has somewhere to spread: the quarter of a cell is more than its wave.
  expect(0.25 / 2 - 0.063).toBeGreaterThan(0.05);
});

it("meets the asphalt's edge with the verge on a climbing bend, and where a pass comes down to an earlier one's line (#520)", () => {
  // A bend that climbs: on its inside the ground's nearest place of the road is not the station's own.
  const line: [number, number, number][] = [];
  for (let a = 0; a <= 40; a++) line.push([60 * Math.sin((a * Math.PI) / 40), 60 - 60 * Math.cos((a * Math.PI) / 40), 200 + a * 0.6]);
  const { road, ground } = worldOf(line, 210);
  const from = 8;
  const to = road.n - 8;
  const verge = vergeChunk(road, ground, from, to);
  const asphalt = roadChunk(road, from, to);
  for (let s = from; s <= to; s++) {
    const row = (s - from) * 16;
    // The asphalt's corners of the station: right, then left; the verge's at its edge: right (6), left (9).
    for (const [mine, its] of [[6, 0], [9, 1]]) {
      const a = at(verge, row + mine);
      const b = at(asphalt, (s - from) * 2 + its);
      expect([a.x, a.y, a.z]).toEqual([b.x, b.y, b.z]);
    }
    expect(at(verge, row + 7).y).toBe(at(asphalt, (s - from) * 2).y - 0.5);
    expect(at(verge, row + 8).y).toBe(at(asphalt, (s - from) * 2).y - 0.5);
  }
  // Where the way back comes down under the way out's line, its verge comes down with its asphalt.
  const back: [number, number, number][] = [];
  for (let x = 0; x <= 300; x += 5) back.push([x, 0, 100]);
  for (let a = 1; a < 8; a++) back.push([300 + 4 * Math.sin((a * Math.PI) / 8), 4 - 4 * Math.cos((a * Math.PI) / 8), 100]);
  for (let x = 300; x >= 0; x -= 5) back.push([x, 8, 100]);
  const twin = worldOf(back, 100);
  const ramp = Array.from({ length: twin.road.n }, (_, s) => s).find((s) => twin.road.joined[s] > 0 && twin.road.joined[s] < 0.25)!;
  expect(ramp).toBeGreaterThan(0);
  const one = vergeChunk(twin.road, twin.ground, ramp, ramp + 1);
  const its = roadChunk(twin.road, ramp, ramp + 1);
  expect(at(its, 0).y).toBeLessThan(twin.road.y[ramp]);
  for (const c of [6, 9]) if (at(one, c).y > twin.road.y[ramp] - 1) expect(at(one, c).y).toBe(at(its, 0).y);
});

it("lights the verge by the asphalt as level ground, whichever way the road runs (#520)", () => {
  // The pit under the asphalt is no slope of the verge's: read as one, it tilted the verge toward the road on
  // one side of it, by 4° to 6°, and lit that side unlike the other.
  for (const turn of [0, 45, 90, 135, 180, 225, 270, 315]) {
    const [dx, dz] = [Math.cos((turn * Math.PI) / 180), Math.sin((turn * Math.PI) / 180)];
    const { road, ground } = worldOf([[-400 * dx, -400 * dz, 300], [400 * dx, 400 * dz, 300]], 300);
    const s = Math.floor(road.n / 2);
    const g = vergeChunk(road, ground, s, s + 1);
    const normal = g.getAttribute("normal");
    // The rings at the edge and 3.9 m and 5 m out, both sides.
    for (const c of [4, 5, 6, 9, 10, 11]) expect([turn, c, normal.getX(c), normal.getY(c), normal.getZ(c)]).toEqual([turn, c, expect.closeTo(0, 4), expect.closeTo(1, 4), expect.closeTo(0, 4)]);
    // And the ground under the asphalt is still its bed.
    expect(ground.spot(road.x[s], road.z[s], 1.5).y).toBeCloseTo(299.88, 4);
    expect(ground.height(road.x[s], road.z[s], false)).toBeCloseTo(300, 4);
  }
});

it("keeps the verge a bed's depth under another leg's edge, and under that leg's asphalt as before (#476, #520)", () => {
  /** Out east along z = 0 at 100 m and back west `apart` metres to the south at 106 m: too high over it to be one road with it (#476). */
  const legs = (apart: number) => {
    const line: [number, number, number][] = [];
    for (let x = 0; x <= 300; x += 5) line.push([x, 0, 100]);
    for (let a = 1; a < 8; a++) line.push([300 + (apart / 2) * Math.sin((a * Math.PI) / 8), apart / 2 - (apart / 2) * Math.cos((a * Math.PI) / 8), 100 + (a * 3) / 4]);
    for (let x = 300; x >= 0; x -= 5) line.push([x, apart, 106]);
    return worldOf(line, 103);
  };
  const ring = (g: BufferGeometry, reach: number) => {
    for (let i = 0; i < 16; i++) if (Math.abs(at(g, i).z - reach) < 0.01) return at(g, i);
    throw new Error(`no ring at ${reach}`);
  };
  // 8 m apart: 5 m out to the south is the other leg's edge. Not on its asphalt, so not sunk; and not at its
  // height either, where the triangle on to the next ring would lie in that asphalt.
  const eight = legs(8);
  const g = vergeChunk(eight.road, eight.ground, 20, 21);
  expect(eight.road.joined[20]).toBe(0);
  expect(eight.ground.spot(100, 5, 1.5).road).toBeCloseTo(3, 3);
  expect(ring(g, 5).y).toBeCloseTo(eight.ground.height(100, 5) - 0.12, 5);
  expect(eight.ground.height(100, 5)).toBeGreaterThan(105.9);
  // 3.9 m out is nearer this leg than that, and the other side has no leg near: the ground as it is.
  expect(ring(g, 3.9).y).toBe(Math.fround(eight.ground.height(100, 3.9)));
  expect(ring(g, -5).y).toBe(Math.fround(eight.ground.height(100, -5)));
  expect(ring(g, -7).y).toBe(Math.fround(eight.ground.height(100, -7)));
  // 7 m out is on the other leg's asphalt, a metre from its middle: sunk.
  expect(ring(g, 7).y).toBeLessThan(106 - 2.9);
  // 7.9 m apart: 5 m out is 10 cm in from the other leg's edge, on the rise of its bed. Still not sunk: a ring
  // this near its own road is sunk on that asphalt proper only, 20 cm in.
  const close = legs(7.9);
  const near = ring(vergeChunk(close.road, close.ground, 20, 21), 5).y;
  expect(near).toBeGreaterThan(106 - 0.25);
  expect(near).toBeLessThan(106 - 0.12);
});

it("keeps the verge's edge no higher than its own asphalt under a pass far above (#520)", () => {
  // East through the middle at 600 m, round, and south across it again 6 m higher, 2.5 m east of the middle.
  const { road, ground } = worldOf([[-300, 0, 600], [300, 0, 600], [300, -300, 606], [2.5, -300, 606], [2.5, 300, 606]], 600);
  const g = vergeChunk(road, ground, 56, 60);
  const row = (s: number) => Array.from({ length: 16 }, (_, c) => at(g, (s - 56) * 16 + c));
  // At the crossing the edge's points are on the upper pass's asphalt: 3 m under it would be 3 m over this one.
  expect(ground.height(row(60)[6].x, row(60)[6].z)).toBeGreaterThan(605);
  for (const c of [6, 9]) expect(row(60)[c].y).toBe(600);
  for (const c of [7, 8]) expect(row(60)[c].y).toBe(599.5);
});

it("tells the asphalt's height at a station: the road's, down to 5 cm under it where it comes to an earlier pass's line", () => {
  const road = { y: [100, 100, 100, 100], joined: [0, 0.1, 0.25, 1] } as unknown as Road;
  expect([0, 1, 2, 3].map((s) => asphaltY(road, s))).toEqual([100, 100 - 0.4 * RAMP_UNDER, 100 - RAMP_UNDER, 100 - RAMP_UNDER]);
});

/** A bend of `radius` m, and a second pass along it in the other lane that leaves it a third of the way through
 * the bend, straight on where the first turns. With the stations of the first pass counted. */
function leftOnABend(radius: number) {
  /** The land climbs 6 % away from the bend's middle: the two passes are at one height where they are together. */
  const high = (x: number, z: number) => 100 + 0.06 * Math.hypot(x - 400, z - radius);
  /** East `lead` m from (x0, z0), a bend to the south through `angle`, and `out` m on: a point every 5 m. */
  const path = (lead: number, angle: number, out: number, x0 = 0, z0 = 0): [number, number, number][] => {
    const pts: [number, number, number][] = [];
    let [x, z, h] = [x0, z0, 0];
    for (let d = 0; d <= lead + radius * angle + out; d += 5) {
      pts.push([x, z, high(x, z)]);
      if (d >= lead && d < lead + radius * angle) h += 5 / radius;
      x += Math.cos(h) * 5;
      z += Math.sin(h) * 5;
    }
    return pts;
  };
  const first = path(400, 1.6, 400);
  const [ex, ez] = first[first.length - 1];
  const round: [number, number, number][] = [];
  let [px, pz] = [ex, ez];
  for (const [cx, cz] of [[ex + 300, ez + 100], [ex + 600, -900], [-600, -900], [-300, 2.2]]) {
    const n = Math.round(Math.hypot(cx - px, cz - pz) / 5);
    for (let k = 1; k <= n; k++) round.push([px + ((cx - px) * k) / n, pz + ((cz - pz) * k) / n, high(px + ((cx - px) * k) / n, pz + ((cz - pz) * k) / n)]);
    [px, pz] = [cx, cz];
  }
  return { ...worldOf([...first, ...round, ...path(702, 0.48, 300, -302, 2.2)], 100), passed: first.length };
}

it("gives a pass by an earlier pass's line a row at every station of that pass it goes by, bent as the line is (#484)", () => {
  const { road, passed } = leftOnABend(20);
  // Where the second pass leaves the line: its last station all on it, and the stations of its way off.
  let from = road.n - 1;
  while (road.joined[from] < 1) from--;
  let to = from;
  while (road.joined[to + 1] > 0) to++;
  expect(to - from).toBe(7);
  const rows = roadRows(road, from, to);
  // A row a station, and one more for each of the first pass's stations gone by: in the course's order.
  const stations = rows.filter((r) => Number.isInteger(r.at));
  expect(stations.map((r) => r.at)).toEqual(Array.from({ length: 8 }, (_, k) => from + k));
  for (const r of stations) expect([r.x, r.z, r.nx, r.nz, r.y]).toEqual([road.x[r.at], road.z[r.at], road.nx[r.at], road.nz[r.at], asphaltY(road, r.at)]);
  const between = rows.filter((r) => !Number.isInteger(r.at));
  expect(between.length).toBeGreaterThanOrEqual(3);
  for (let i = 1; i < rows.length; i++) expect(rows[i].at).toBeGreaterThan(rows[i - 1].at);
  // The first of them is at the first pass's own station, to centimetres: the second pass is all but on the line.
  let corner = 0;
  for (let j = 1; j < passed; j++) if (Math.hypot(between[0].x - road.x[j], between[0].z - road.z[j]) < Math.hypot(between[0].x - road.x[corner], between[0].z - road.z[corner])) corner = j;
  expect(corner).toBeGreaterThan(road.twin[from]);
  expect(corner).toBeLessThan(road.twin[from] + 2);
  expect(Math.hypot(between[0].x - road.x[corner], between[0].z - road.z[corner])).toBeLessThan(0.15);
  expect(Math.hypot(between[0].nx - road.nx[corner], between[0].nz - road.nz[corner])).toBeLessThan(0.05);
  expect(Math.abs(between[0].y - (road.y[corner] - RAMP_UNDER))).toBeLessThan(0.03);
  // No row is a sliver away from a station; and each is between its two stations in height, on this even slope,
  // down to where the pass is all its own.
  for (const r of between) {
    const [s, u] = [Math.floor(r.at), r.at - Math.floor(r.at)];
    expect(u).toBeGreaterThanOrEqual(0.05);
    expect(u).toBeLessThanOrEqual(0.95);
    const [lo, hi] = [Math.min(asphaltY(road, s), asphaltY(road, s + 1)), Math.max(asphaltY(road, s), asphaltY(road, s + 1))];
    expect(r.y).toBeGreaterThan(lo - 0.01);
    expect(r.y).toBeLessThan(hi + 0.01);
  }
  for (const r of between) expect(Math.hypot(r.nx, r.nz)).toBeCloseTo(1, 6);
  // A road on its own has a row a station and no more; so has one that leaps on the earlier pass.
  expect(roadRows(road, 10, 14).map((r) => r.at)).toEqual([10, 11, 12, 13, 14]);
  const leaping = { ...road, twin: road.twin.map((v, s) => (s > from ? v + 10 * (s - from) : v)) } as Road;
  expect(roadRows(leaping, from, to).map((r) => r.at)).toEqual(stations.map((r) => r.at));
  expect(roadRows(road, from, from).length).toBe(1);
  // Back along the earlier pass, all on its line: a row at each of its stations, in the place of each, facing
  // the way of the pass that is drawn.
  const line = { x: [0, 5, 10, 14, 17], z: [0, 0, 1, 4, 8], nx: [0, 0, -0.4, -0.7, -0.8], nz: [1, 1, 0.9, 0.7, 0.6] };
  const on = (v: number[], s: number) => v[Math.floor(s)] + (v[Math.floor(s) + 1] - v[Math.floor(s)]) * (s - Math.floor(s));
  const twin = [NaN, NaN, NaN, NaN, NaN, 3.5, 2.4, 1.3];
  const back = {
    n: 8,
    x: Float32Array.from([...line.x, ...twin.slice(5).map((s) => on(line.x, s))]),
    z: Float32Array.from([...line.z, ...twin.slice(5).map((s) => on(line.z, s))]),
    y: new Float32Array(8).fill(50),
    nx: Float32Array.from([...line.nx, ...twin.slice(5).map((s) => -on(line.nx, s))]),
    nz: Float32Array.from([...line.nz, ...twin.slice(5).map((s) => -on(line.nz, s))]),
    twin: Float32Array.from(twin),
    joined: Float32Array.from([0, 0, 0, 0, 0, 1, 1, 1]),
  } as unknown as Road;
  const turned = roadRows(back, 5, 7);
  // Hardly on the line, the asphalt is hardly under the earlier one's: by as much as between the two stations.
  const leaving = roadRows({ ...back, joined: Float32Array.from([0, 0, 0, 0, 0, 0.3, 0.15, 0]) } as Road, 5, 7);
  expect(leaving[1].at).toBeCloseTo(5 + 0.5 / 1.1, 4);
  expect(leaving[1].y).toBeCloseTo(50 - RAMP_UNDER * 4 * (0.3 - (0.15 * 0.5) / 1.1), 5);
  expect(leaving[3].y).toBeCloseTo(50 - RAMP_UNDER * 4 * (0.15 - (0.15 * 0.4) / 1.1), 5);
  expect(turned.map((r) => Number(r.at.toFixed(3)))).toEqual([5, 5.455, 6, 6.364, 7]);
  for (const [row, station] of [[turned[1], 3], [turned[3], 2]] as const) {
    expect([row.x, row.z, row.y]).toEqual([line.x[station], line.z[station], 50 - RAMP_UNDER].map((v, i) => expect.closeTo(v, i < 2 ? 4 : 5)));
    const long = Math.hypot(line.nx[station], line.nz[station]);
    expect([row.nx, row.nz]).toEqual([expect.closeTo(-line.nx[station] / long, 4), expect.closeTo(-line.nz[station] / long, 4)]);
  }
});

it("keeps a pass's asphalt under the earlier pass's on a bend, and the verge at the asphalt's edge (#484)", () => {
  for (const radius of [12, 20]) {
    const { road, ground, passed } = leftOnABend(radius);
    let from = road.n - 1;
    while (road.joined[from] < 1) from--;
    let to = from;
    while (road.joined[to + 1] >= 0.25) to++;
    /** How far beyond the first pass's asphalt a place is, metres: below zero, under it. */
    const beyond = (x: number, z: number) => {
      let least = Infinity;
      for (let j = 0; j < passed - 1; j++) {
        const sx = road.x[j + 1] - road.x[j];
        const sz = road.z[j + 1] - road.z[j];
        const u = Math.min(1, Math.max(0, ((x - road.x[j]) * sx + (z - road.z[j]) * sz) / (sx * sx + sz * sz)));
        least = Math.min(least, Math.hypot(road.x[j] + sx * u - x, road.z[j] + sz * u - z));
      }
      return least - HALF_WIDTH;
    };
    /** How far beyond it an edge through `points` is, at every quarter of a piece, until it is well under it. */
    const edge = (points: { x: number; z: number }[]) => {
      const out: number[] = [];
      for (let i = 0; i < points.length - 1; i++) {
        const [a, b] = [points[i], points[i + 1]];
        for (let k = 0; k < 4; k++) out.push(beyond(a.x + ((b.x - a.x) * k) / 4, a.z + ((b.z - a.z) * k) / 4));
      }
      const under = out.findIndex((v) => v < -0.3);
      return out.slice(0, under);
    };
    /** Whether it comes out once and goes back: not out, back and out again. */
    const once = (out: number[]) => {
      const peak = out.indexOf(Math.max(...out));
      return out.every((v, i) => i === 0 || (i <= peak ? v > out[i - 1] - 0.02 : v < out[i - 1] + 0.02));
    };
    // The bend's inner side, the way the pass does not leave.
    const stations = Array.from({ length: to - from + 1 }, (_, k) => from + k);
    const straight = edge(stations.map((s) => ({ x: road.x[s] - road.nx[s] * HALF_WIDTH, z: road.z[s] - road.nz[s] * HALF_WIDTH })));
    const g = roadChunk(road, from, to);
    const rows = g.getAttribute("position").count / 2;
    expect(rows).toBe(roadRows(road, from, to).length);
    expect(rows).toBeGreaterThan(stations.length);
    const drawn = edge(Array.from({ length: rows }, (_, r) => at(g, r * 2)));
    if (radius === 20) {
      // Straight from station to station the edge comes out from under the earlier asphalt by 20 cm, goes back
      // and comes out again: the pieces cut the bend's corners. The asphalt drawn does not come out by 5 cm.
      expect(Math.max(...straight)).toBeGreaterThan(0.2);
      expect(once(straight)).toBe(false);
      expect(Math.max(...drawn)).toBeLessThan(0.05);
    } else {
      // On a tighter bend the pass, ridden in the inner lane, does come out there as it leaves the line: once,
      // and by less than from station to station.
      expect(Math.max(...drawn)).toBeGreaterThan(0.1);
      expect(Math.max(...drawn)).toBeLessThan(Math.max(...straight) - 0.1);
    }
    expect(once(drawn)).toBe(true);
    // It is as wide as any asphalt.
    for (let r = 0; r < rows; r++) expect(Math.hypot(at(g, r * 2 + 1).x - at(g, r * 2).x, at(g, r * 2 + 1).z - at(g, r * 2).z)).toBeCloseTo(2 * HALF_WIDTH, 3);
    // The verge has the same rows, and meets the asphalt at its edge on both sides: no ground shows between.
    const verge = vergeChunk(road, ground, from, to);
    let level = 0;
    expect(verge.getAttribute("position").count).toBe(rows * 16);
    for (let r = 0; r < rows; r++) {
      for (const [ring, edge] of [[6, 0], [9, 1]]) {
        const [v, a] = [at(verge, r * 16 + ring), at(g, r * 2 + edge)];
        expect(Math.hypot(v.x - a.x, v.z - a.z)).toBeLessThan(1e-3);
        // At the asphalt's own height there, to the bit; or sunk under another pass's asphalt.
        if (v.y !== a.y) expect(v.y).toBeLessThan(a.y - 0.4);
        else level++;
      }
    }
    expect(level).toBeGreaterThanOrEqual(rows);
    // The road climbs as it leaves, so a row between two stations is at a height of its own: not its station's.
    const own = roadRows(road, from, to).filter((r) => !Number.isInteger(r.at));
    expect(own.some((r) => Math.abs(r.y - asphaltY(road, Math.floor(r.at))) > 0.005)).toBe(true);
    // The pattern goes on evenly along the rows, and the snow between two stations is between theirs.
    const uv = g.getAttribute("uv");
    const along = g.getAttribute("along");
    for (let r = 1; r < rows; r++) {
      expect(uv.getY(r * 2)).toBeGreaterThan(uv.getY((r - 1) * 2));
      expect(along.getX(r * 2)).toBeGreaterThan(along.getX((r - 1) * 2));
    }
    expect(uv.getY((rows - 1) * 2) - uv.getY(0)).toBeCloseTo(((to - from) * 5) / 13, 3);
    const snowed = Float32Array.from({ length: road.n }, (_, s) => (s - from) / (to - from));
    const snow = roadChunk(road, from, to, snowed).getAttribute("snow");
    for (let r = 1; r < rows; r++) expect(snow.getX(r * 2)).toBeGreaterThan(snow.getX((r - 1) * 2));
  }
});
