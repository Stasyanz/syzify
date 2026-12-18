import { DirectionalLight, Vector3 } from "three";
import { expect, it } from "vitest";
import { shadowAim, type Triple } from "./shadow";

const TEXEL = 320 / 2048;
const unit = (v: Triple): Triple => {
  const long = Math.hypot(...v);
  return [v[0] / long, v[1] / long, v[2] / long];
};
const dot = (a: Triple, b: Triple) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const minus = (a: Triple, b: Triple): Triple => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
/** The shadow camera's own ways across a light from `from`: its right, and its up. */
function ways(from: Triple): [Triple, Triple] {
  const right = unit([from[2], 0, -from[0]]);
  return [right, [from[1] * right[2] - from[2] * right[1], from[2] * right[0] - from[0] * right[2], from[0] * right[1] - from[1] * right[0]]];
}

it("aims the sun's shadow box by whole texels of its map, so the shadows stay where they are (#460)", () => {
  for (const from of [unit([0.4, 0.3, -0.6]), unit([-0.9, 0.1, 0.2]), unit([0, 0.5, 1]), unit([1, 2, 0])]) {
    const [right, up] = ways(from);
    // The ways are the camera's: across the light, across each other, level and upward.
    expect([dot(right, from), dot(up, from), dot(right, up), right[1]].map((n) => Math.round(n * 1e9) + 0)).toEqual([0, 0, 0, 0]);
    expect(up[1]).toBeGreaterThan(0);
    const start: Triple = [1234.567, 321.9, -9876.54];
    const first = shadowAim(start, from, TEXEL);
    let moved = 0;
    for (let step = 0; step < 400; step++) {
      // A rider at 36 km/h, a frame at a time, on a climb and a bend.
      const here: Triple = [start[0] + step * 0.16, start[1] + step * 0.011, start[2] - step * 0.07 + Math.sin(step / 30)];
      const aim = shadowAim(here, from, TEXEL);
      // No farther from the rider than half a texel either way, and no nearer or farther along the light.
      const off = minus(aim, here);
      expect(Math.abs(dot(off, right))).toBeLessThanOrEqual(TEXEL / 2 + 1e-9);
      expect(Math.abs(dot(off, up))).toBeLessThanOrEqual(TEXEL / 2 + 1e-9);
      expect(dot(off, from)).toBeCloseTo(0, 9);
      // From where it was first, a whole number of texels either way.
      const gone = minus(aim, first);
      for (const way of [right, up]) {
        const texels = dot(gone, way) / TEXEL;
        expect(Math.abs(texels - Math.round(texels))).toBeLessThan(1e-6);
      }
      if (Math.abs(dot(gone, right)) > 1 || Math.abs(dot(gone, up)) > 1) moved++;
    }
    // And it does go with the rider.
    expect(moved).toBeGreaterThan(300);
  }
});

it("aims the shadow box under a light from straight overhead too, and by the texel it is given", () => {
  const aim = shadowAim([10.03, 5, -7.04], [0, 1, 0], 0.1);
  expect(aim.map((n) => Math.round(n * 1e6) / 1e6)).toEqual([10, 5, -7]);
  // Nearly overhead is not overhead: the camera's right is still across the light.
  const tilted = unit([1e-3, 1, 0]);
  const near = shadowAim([10.03, 5, -7.04], tilted, 0.1);
  expect(near[2]).toBeCloseTo(-7, 6);
  expect(Math.abs(near[0] - 10.03)).toBeLessThanOrEqual(0.05 + 1e-6);
  // A rider who stands still has the box stand still, and a coarser map moves it in longer steps.
  expect(shadowAim([3, 0, 4], [0, 1, 0], 0.1)).toEqual(shadowAim([3, 0, 4], [0, 1, 0], 0.1));
  expect(shadowAim([10.3, 0, 0], [0, 1, 0], 1)[0]).toBeCloseTo(10, 9);
  expect(shadowAim([10.3, 0, 0], [0, 1, 0], 0.5)[0]).toBeCloseTo(10.5, 9);
});

/** Where a place of the world falls on the shadow map of a real light aimed at `aim`, in texels. */
function onMap(aim: Triple, from: Triple, place: Triple): [number, number] {
  const light = new DirectionalLight();
  light.shadow.mapSize.set(2048, 2048);
  Object.assign(light.shadow.camera, { left: -160, right: 160, top: 160, bottom: -160, near: 1, far: 1200 });
  light.target.position.set(...aim);
  light.position.set(aim[0] + from[0] * 600, aim[1] + from[1] * 600, aim[2] + from[2] * 600);
  light.updateMatrixWorld();
  light.target.updateMatrixWorld();
  light.shadow.camera.updateProjectionMatrix();
  light.shadow.updateMatrices(light);
  const at = new Vector3(...place).applyMatrix4(light.shadow.matrix);
  return [at.x * 2048, at.y * 2048];
}
const part = (n: number) => n - Math.floor(n);
/** How far apart two parts of a texel are, the way round counted. */
const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 1 - Math.abs(a - b));

it("keeps a place of the world on the same part of a texel of the real light's shadow map as the rider goes", () => {
  const tree: Triple = [1240.3, 322.7, -9880.1];
  // The last two: a hair off overhead, where the light's own frame is still the slanted one, and overhead.
  for (const from of [unit([0.4, 0.3, -0.6]), unit([-0.9, 0.1, 0.2]), unit([0, 0.5, 1]), unit([1e-7, 1, 3e-8]), unit([0, 1, 0])]) {
    const places = Array.from({ length: 60 }, (_, step): Triple => [1234.567 + step * 0.16, 321.9 + step * 0.011, -9876.54 - step * 0.07]);
    const first = onMap(shadowAim(places[0], from, TEXEL), from, tree);
    let aimed = 0;
    let loose = 0;
    for (const here of places) {
      const now = onMap(shadowAim(here, from, TEXEL), from, tree);
      aimed = Math.max(aimed, apart(part(now[0]), part(first[0])), apart(part(now[1]), part(first[1])));
      // Aimed at the rider themselves, the map's texels slide under the tree.
      const slid = onMap(here, from, tree);
      loose = Math.max(loose, apart(part(slid[0]), part(first[0])), apart(part(slid[1]), part(first[1])));
    }
    // Straight overhead the light's own frame leans a hair (three tilts it to have a way across): a thousandth of a texel or so.
    expect(aimed, String(from)).toBeLessThan(from[1] === 1 ? 5e-3 : 1e-4);
    expect(loose).toBeGreaterThan(0.3);
  }
});
