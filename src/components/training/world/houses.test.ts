import { BoxGeometry, Color, Matrix4, MeshLambertMaterial, Vector3 } from "three";
import { expect, it } from "vitest";
import { boxAround, fitHouse, houses, type Fit } from "./houses";
import type { HouseModel } from "./models";
import type { Building } from "./places";
import type { Rgb } from "./style";

/** A rectangle `length` by `width` about (`x`, `z`), its long side turned
 * `angle` from east toward south, as an outline. */
function rect(x: number, z: number, length: number, width: number, angle = 0): Float32Array {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const out: number[] = [];
  for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
    const along = (a * length) / 2;
    const across = (b * width) / 2;
    out.push(x + along * c - across * s, z + along * s + across * c);
  }
  return new Float32Array(out);
}
const building = (ring: Float32Array, height = 6): Building => ({ ring, height }) as Building;
const model = (length: number, width: number, height: number, plinth = 1.5): HouseModel => {
  const shape = new BoxGeometry(length, height, width).translate(0, height / 2, 0);
  return { near: shape, far: shape, length, width, height, plinth };
};

it("finds the box around an outline: its middle, its sides, the way its long side runs (#437)", () => {
  const straight = boxAround(rect(100, 50, 12, 8));
  expect([straight.x, straight.z, straight.length, straight.width].map((n) => Math.round(n * 100) / 100)).toEqual([100, 50, 12, 8]);
  expect(Math.abs(straight.dx)).toBeCloseTo(1, 5);
  expect(straight.dz).toBeCloseTo(0, 5);
  // Long from north to south: the same box, its long side the other way.
  const upright = boxAround(rect(100, 50, 8, 12));
  expect([upright.length, upright.width].map((n) => Math.round(n * 100) / 100)).toEqual([12, 8]);
  expect(upright.dx).toBeCloseTo(0, 5);
  expect(Math.abs(upright.dz)).toBeCloseTo(1, 5);
  // Turned 30°: the box turns with it and is no larger. One around the
  // compass's own directions would be 14.4 m by 12.9 m.
  const turned = boxAround(rect(-40, 7, 12, 8, Math.PI / 6));
  expect(turned.x).toBeCloseTo(-40, 3);
  expect(turned.z).toBeCloseTo(7, 3);
  expect(turned.length).toBeCloseTo(12, 3);
  expect(turned.width).toBeCloseTo(8, 3);
  expect(Math.abs(turned.dx * Math.cos(Math.PI / 6) + turned.dz * Math.sin(Math.PI / 6))).toBeCloseTo(1, 5);
  // An L: the box around the whole of it; a corner told twice is no side.
  const ell = boxAround(new Float32Array([0, 0, 0, 0, 20, 0, 20, 6, 6, 6, 6, 14, 0, 14]));
  expect([ell.x, ell.z, ell.length, ell.width].map((n) => Math.round(n * 100) / 100)).toEqual([10, 7, 20, 14]);
});

it("draws as a house a building that is a box of a house's size, and leaves the rest as blocks", () => {
  const models = [model(9, 7, 6), model(16, 8, 6), model(12, 9, 12)];
  // The model least stretched, the worst of its three sides counted.
  expect(fitHouse(building(rect(0, 0, 10, 7)), models)!.model).toBe(0);
  expect(fitHouse(building(rect(0, 0, 15, 8)), models)!.model).toBe(1);
  expect(fitHouse(building(rect(0, 0, 12, 9), 11), models)!.model).toBe(2);
  // By its height too: a house's footprint, twice a house's height.
  expect(fitHouse(building(rect(0, 0, 10, 7), 11), models)!.model).toBe(2);
  // 12.5 m is nearer 9 m than 16 m by ratio (1.39 against 1.28): the long one… and at 12 m, the short.
  expect(fitHouse(building(rect(0, 0, 12.5, 7.5)), models)!.model).toBe(1);
  expect(fitHouse(building(rect(0, 0, 11.5, 7.5)), models)!.model).toBe(0);
  const fit = fitHouse(building(rect(30, -20, 10, 7), 5), models)!;
  expect([fit.x, fit.z, fit.length, fit.width, fit.height].map((n) => Math.round(n * 100) / 100)).toEqual([30, -20, 10, 7, 5]);

  // Stretched no further than 1.7 times, any side, either way.
  const one = [model(10, 6, 6)];
  expect(fitHouse(building(rect(0, 0, 16.9, 6)), one)).not.toBeNull();
  expect(fitHouse(building(rect(0, 0, 17.1, 6)), one)).toBeNull();
  expect(fitHouse(building(rect(0, 0, 10, 5.9), 6), [model(10, 10, 6)])).not.toBeNull();
  expect(fitHouse(building(rect(0, 0, 10, 5.8), 6), [model(10, 10, 6)])).toBeNull();
  expect(fitHouse(building(rect(0, 0, 10, 6), 10.1), one)).not.toBeNull();
  expect(fitHouse(building(rect(0, 0, 10, 6), 10.3), one)).toBeNull();
  expect(fitHouse(building(rect(0, 0, 10, 6), 3.5), one)).toBeNull();
  // The heights a map gives: a floor 4 m, none told 5 m, two 8 m, three 11 m. A house is squeezed and stretched over them as ever…
  for (const high of [4, 5, 8]) expect([high, fitHouse(building(rect(0, 0, 10, 6), high), [model(10, 6, 6.4)])?.model]).toEqual([high, 0]);
  // …and a town's block (#437) is for no building lower than the style says: of its footprint and two floors high, the
  // building is a house stretched, or a plain block; three floors high, the block.
  const town = [model(11, 9, 7), { ...model(14, 11, 9.6), from: 9 }];
  expect(fitHouse(building(rect(0, 0, 14, 11), 11), town)!.model).toBe(1);
  expect(fitHouse(building(rect(0, 0, 14, 11), 9), town)!.model).toBe(1);
  expect(fitHouse(building(rect(0, 0, 14, 11), 8.9), town)!.model).toBe(0);
  expect(fitHouse(building(rect(0, 0, 14, 11), 8), town)!.model).toBe(0);
  expect(fitHouse(building(rect(0, 0, 20, 17), 8), town)).toBeNull();
  expect(fitHouse(building(rect(0, 0, 20, 17), 11), town)!.model).toBe(1);
  // The height counts among the three sides when the least stretched is chosen.
  expect(fitHouse(building(rect(0, 0, 10, 6), 6.9), [model(10, 6, 6), model(10, 6, 7)])!.model).toBe(1);
  // A hall, an alley, and a style with no houses.
  const any = [model(30, 4, 6), model(31, 4, 6), model(6, 3.9, 6)];
  expect(fitHouse(building(rect(0, 0, 30, 4)), any)!.model).toBe(0);
  expect(fitHouse(building(rect(0, 0, 30.5, 4)), any)).toBeNull();
  expect(fitHouse(building(rect(0, 0, 6, 3.9)), any)).toBeNull();
  expect(fitHouse(building(rect(0, 0, 10, 7)), [])).toBeNull();
  // An outline that does not fill its box: an L of 232 m² in a box of 280 m² (0.83) is a house still…
  expect(fitHouse(building(new Float32Array([0, 0, 20, 0, 20, 8, 12, 8, 12, 14, 0, 14])), [model(20, 14, 6)])).not.toBeNull();
  // …one of 226 m² (0.81) is not, whichever way the map drew it.
  const ell = [0, 0, 20, 0, 20, 8, 11, 8, 11, 14, 0, 14];
  expect(fitHouse(building(new Float32Array(ell)), [model(20, 14, 6)])).toBeNull();
  const back: number[] = [];
  for (let i = ell.length - 2; i >= 0; i -= 2) back.push(ell[i], ell[i + 1]);
  expect(fitHouse(building(new Float32Array(back)), [model(20, 14, 6)])).toBeNull();
});

it("turns a house to lie along its building, one end or the other to the front by the place", () => {
  const models = [model(10, 7, 6)];
  const turns = new Set<number>();
  for (let x = 0; x < 400; x += 40) {
    for (const angle of [0, Math.PI / 6, Math.PI / 2, 2.2]) {
      const fit = fitHouse(building(rect(x, 15, 10, 7, angle)), models)!;
      // The model's long side, x, turned about the vertical: (cos, 0, −sin).
      const along = Math.cos(fit.turn) * Math.cos(angle) - Math.sin(fit.turn) * Math.sin(angle);
      expect(Math.abs(along)).toBeCloseTo(1, 4);
      if (angle === 0) turns.add(Math.round(along));
    }
    // The same place, the same end.
    expect(fitHouse(building(rect(x, 15, 10, 7)), models)!.turn).toBe(fitHouse(building(rect(x, 15, 10, 7)), models)!.turn);
  }
  expect([...turns].sort()).toEqual([-1, 1]);
});

it("stands houses on their buildings: stretched to them, turned, on the ground, tinted", () => {
  const hut = model(10, 4, 6);
  const tints: Rgb[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const angle = Math.PI / 6;
  const fits: Fit[] = [
    { model: 0, x: 100, z: 50, turn: -angle, length: 20, width: 6, height: 9 },
    { model: 0, x: -300, z: 80, turn: 0, length: 10, width: 4, height: 6 },
    { model: 0, x: 700, z: 0, turn: Math.PI / 2, length: 10, width: 4, height: 6 },
  ];
  // A slope that rises to the east, 5 cm a metre, and one too steep for a plinth.
  const height = (x: number, z: number) => (x > 500 ? 1000 + z : 200 + x * 0.05);
  const material = new MeshLambertMaterial();
  const mesh = houses(hut.near, hut, material, fits, height, tints);
  expect(mesh.count).toBe(3);
  expect(mesh.geometry).toBe(hut.near);
  expect(mesh.material).toBe(material);

  const m = new Matrix4();
  const at = (i: number, x: number, y: number, z: number) => {
    mesh.getMatrixAt(i, m);
    return new Vector3(x, y, z).applyMatrix4(m);
  };
  // The first: the model's corner (5, 6, 2) is the building's, 10 m along
  // its long side (30° south of east) and 3 m across, 9 m up.
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const corner = at(0, 5, 6, 2);
  expect(corner.x).toBeCloseTo(100 + 10 * c - 3 * s, 4);
  expect(corner.z).toBeCloseTo(50 + 10 * s + 3 * c, 4);
  // Its corners stand at 200 + x / 20: from 204.49 to 205.51. The floor is
  // at the highest: the plinth (1.5 m, and 1.5 times that here) reaches the lowest.
  const floor = at(0, 0, 0, 0);
  expect(floor.x).toBeCloseTo(100, 4);
  expect(floor.z).toBeCloseTo(50, 4);
  const highest = 200 + (100 + 10 * c + 3 * s) / 20;
  expect(highest).toBeCloseTo(205.51, 2);
  expect(floor.y).toBeCloseTo(highest, 2);
  expect(corner.y - floor.y).toBeCloseTo(9, 4);
  // The second, unturned and of the model's own size: where it is.
  expect(at(1, 5, 6, 2).toArray().map((n) => Math.round(n * 100) / 100)).toEqual([-295, 191.25, 82]);
  // The third lies north to south on a slope of 1 in 1: its corners stand
  // from 995 to 1005, and its floor no higher than the plinth reaches down:
  // 1.5 m of it, less the 0.2 m that it is sunk.
  expect(at(2, 0, 0, 0).y).toBeCloseTo(995 + 1.3, 3);
  expect(at(2, 5, 0, 0).z).toBeCloseTo(-5, 4);
  expect(at(2, 5, 0, 0).x).toBeCloseTo(700, 4);

  // Each of one of the style's tints, the same house the same always.
  const tint = new Color();
  const seen = fits.map((_, i) => {
    mesh.getColorAt(i, tint);
    return tint.toArray().join();
  });
  expect(seen.every((t) => ["1,0,0", "0,1,0", "0,0,1"].includes(t))).toBe(true);
  const again = houses(hut.near, hut, material, fits, height, tints);
  again.getColorAt(0, tint);
  expect(tint.toArray().join()).toBe(seen[0]);
  const many = Array.from({ length: 60 }, (_, i): Fit => ({ ...fits[1], x: i * 37, z: i * 11 }));
  const crowd = houses(hut.near, hut, material, many, height, tints);
  const kinds = new Set(many.map((_, i) => (crowd.getColorAt(i, tint), tint.toArray().join())));
  expect(kinds.size).toBe(3);
  // The camera's reach is told by where the houses are.
  expect(mesh.boundingSphere!.radius).toBeGreaterThan(400);
});

it("finds the box of an outline with a corner told twice in the middle of it", () => {
  // A rectangle turned 30°, its second corner twice: the side of no length is no side.
  const ring = [...rect(-40, 7, 12, 8, Math.PI / 6)];
  const twice = new Float32Array([...ring.slice(0, 4), ring[2], ring[3], ...ring.slice(4)]);
  const box = boxAround(twice);
  expect([box.x, box.z, box.length, box.width].map((n) => Math.round(n * 1000) / 1000)).toEqual([-40, 7, 12, 8]);
  expect(Math.abs(box.dx * Math.cos(Math.PI / 6) + box.dz * Math.sin(Math.PI / 6))).toBeCloseTo(1, 5);
  expect(fitHouse(building(twice), [model(12, 8, 6)])).not.toBeNull();
  // 20 m by 10 m with a corner cut off, the cut's first corner twice, and after it only the slanting side:
  // a side of no length must not throw away the box found before it.
  const cut = boxAround(new Float32Array([0, 8, 0, 0, 20, 0, 20, 10, 2, 10, 2, 10]));
  expect([cut.length, cut.width].map((n) => Math.round(n * 1000) / 1000)).toEqual([20, 10]);
  expect(Math.abs(cut.dx)).toBeCloseTo(1, 6);
});

it("stands a turned house on the ground under its own corners, on a slope that falls both ways", () => {
  const hut = model(10, 4, 6, 5);
  const angle = Math.PI / 6;
  // The building lies 30° south of east; the ground rises to the east and, four times as fast, to the south.
  const height = (x: number, z: number) => x * 0.05 + z * 0.2;
  const fit: Fit = { model: 0, x: 0, z: 0, turn: -angle, length: 10, width: 4, height: 6 };
  const mesh = houses(hut.near, hut, new MeshLambertMaterial(), [fit], height, [[1, 1, 1]]);
  const m = new Matrix4();
  mesh.getMatrixAt(0, m);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  // Its corners: 5 m along (c, s) and 2 m across (−s, c). The highest is the one south-east.
  const corners = [[-5, -2], [5, -2], [5, 2], [-5, 2]].map(([a, b]) => height(a * c - b * s, a * s + b * c));
  expect(Math.max(...corners)).toBeCloseTo(height(5 * c - 2 * s, 5 * s + 2 * c), 9);
  expect(Math.max(...corners)).toBeCloseTo(1.013, 3);
  expect(new Vector3().setFromMatrixPosition(m).y).toBeCloseTo(1.013, 3);
  // The mirrored box's corners would stand at 0.681 at most.
  // And the model's own corners are those: (5, 0, 2) is the one south-east.
  const corner = new Vector3(5, 0, 2).applyMatrix4(m);
  expect(corner.x).toBeCloseTo(5 * c - 2 * s, 4);
  expect(corner.z).toBeCloseTo(5 * s + 2 * c, 4);
});

it("keeps a house's plinth in the ground when the house is made lower than its model", () => {
  // A model 10 m to its ridge, its plinth 1.5 m deep, on a building of 6 m: all of it 0.6 times as tall.
  const tall = model(10, 4, 10, 1.5);
  const slope = (x: number) => x * 0.12;
  const at = (fit: Fit, height: (x: number, z: number) => number, of = tall) => {
    const mesh = houses(of.near, of, new MeshLambertMaterial(), [fit], height, [[1, 1, 1]]);
    const m = new Matrix4();
    mesh.getMatrixAt(0, m);
    return new Vector3().setFromMatrixPosition(m).y;
  };
  const fit: Fit = { model: 0, x: 0, z: 0, turn: 0, length: 10, width: 4, height: 6 };
  // Its corners stand from −0.6 to 0.6. The plinth is 0.9 m now: the floor at −0.6 + 0.9 − 0.2, not at 0.6.
  const floor = at(fit, slope);
  expect(floor).toBeCloseTo(0.1, 6);
  expect(floor - 1.5 * 0.6).toBeLessThan(-0.6 - 0.19);
  // On gentler ground the floor is at the highest corner, as ever.
  expect(at(fit, (x) => x * 0.05)).toBeCloseTo(0.25, 6);
  // Made taller, the plinth is deeper: 1.5 × 1.5 m.
  expect(at({ ...fit, height: 15 }, (x) => x * 0.3)).toBeCloseTo(-1.5 + 2.25 - 0.2, 6);
  // A model with no plinth, or one shallower than it must be sunk, stands at its lowest corner.
  expect(at(fit, slope, model(10, 4, 10, 0))).toBeCloseTo(-0.6, 6);
  expect(at(fit, slope, model(10, 4, 10, 0.2))).toBeCloseTo(-0.6, 6);
});
