// @vitest-environment happy-dom
import { AdditiveBlending, Color, Matrix4, Vector3, type InstancedMesh, type Mesh, type MeshBasicMaterial } from "three";
import { expect, it, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { frameAt, toLat, toLon } from "./geo";
import { LAMP_GAP, LAMP_HIGH, POOL_COUNT, lampsAlong } from "./lamps";
import { HALF_WIDTH, RoadIndex, layRoad, placeAt, type Road } from "./road";

const f = frameAt(45, 7);
/** A road through (x, z, height) points of the frame, metres. */
function roadOf(points: [number, number, number][]) {
  let d = 0;
  const course: CourseSample[] = points.map(([x, z, y], i) => {
    if (i > 0) d += Math.hypot(x - points[i - 1][0], z - points[i - 1][1]);
    return { distance_m: d, lat: toLat(f, z), lon: toLon(f, x), elevation_m: y, grade_pct: 0 };
  });
  return layRoad(course, f);
}
/** The lamps of a road 45 m apart: what these roads are measured for. */
const GAP = 45;
const along = (road: Road, light: string) => lampsAlong(road, new RoadIndex(road), light, GAP);
/** The posts and the heads, a mesh of each for all the lamps; and the pools, one mesh of them all. */
const parts = (lamps: ReturnType<typeof lampsAlong>) => lamps.group.children.slice(0, 2) as InstancedMesh[];
const poolsOf = (lamps: ReturnType<typeof lampsAlong>) => lamps.group.children[2] as Mesh;
/** The spots of a lamp's pool, as they lie in the world: rows across the road, from behind the lamp on. */
function spotsOf(lamps: ReturnType<typeof lampsAlong>, i: number) {
  const at = poolsOf(lamps).geometry.getAttribute("position");
  return Array.from({ length: POOL_COUNT }, (_, k) => new Vector3().fromBufferAttribute(at, i * POOL_COUNT + k));
}
/** The middle of a lamp's pool. */
const poolAt = (lamps: ReturnType<typeof lampsAlong>, i: number) => spotsOf(lamps, i)[(POOL_COUNT - 1) / 2].toArray().map((n) => Math.round(n * 100) / 100 + 0);
const placed = (mesh: InstancedMesh, i: number) => {
  const m = new Matrix4();
  mesh.getMatrixAt(i, m);
  const at = new Vector3().setFromMatrixPosition(m);
  return { m, at: [at.x, at.y, at.z].map((n) => Math.round(n * 100) / 100 + 0) };
};

it("stands lamps along the road, left and right in turn, their heads over it and pools of light on it (#438)", () => {
  // East along z = 0 at 100 m: left of the road is north, −z.
  const lamps = along(roadOf([[0, 0, 100], [300, 0, 100]]), "#ffd9a0");
  expect(LAMP_HIGH).toBe(6.5);
  expect(lamps.count).toBe(6);
  const [posts, heads] = parts(lamps);
  const pools = poolsOf(lamps);
  for (const mesh of parts(lamps)) expect(mesh.count).toBe(6);
  expect(pools.geometry.getAttribute("position").count).toBe(6 * POOL_COUNT);
  // The post 4.4 m from the road's middle; the head from it 1.8 m toward the road; the pool in the middle of the road, just over the asphalt.
  expect(placed(posts, 0).at).toEqual([22.5, 100, -4.4]);
  expect(placed(heads, 0).at).toEqual([22.5, 106.5, -3.5]);
  expect(poolAt(lamps, 0)).toEqual([22.5, 100.02, 0]);
  expect(placed(posts, 1).at).toEqual([67.5, 100, 4.4]);
  expect(placed(heads, 1).at).toEqual([67.5, 106.5, 3.5]);
  expect(poolAt(lamps, 1)).toEqual([67.5, 100.02, 0]);
  expect(placed(posts, 5).at).toEqual([247.5, 100, 4.4]);
  // A lamp on the right is turned about, not mirrored: a mirrored one shows its inside.
  for (const mesh of parts(lamps)) for (let i = 0; i < 6; i++) expect(placed(mesh, i).m.determinant()).toBeCloseTo(1, 5);
  // The head's long side lies across the road; the post stands upright on its foot.
  const across = new Vector3(1, 0, 0).transformDirection(placed(heads, 0).m);
  expect([Math.abs(across.z), Math.abs(across.x)].map((n) => Math.round(n * 1000) / 1000)).toEqual([1, 0]);
  posts.geometry.computeBoundingBox();
  // It goes under the road's height: the ground beside a bank is lower.
  expect([posts.geometry.boundingBox!.min.y, posts.geometry.boundingBox!.max.y]).toEqual([-1.5, 6.5]);
  // The pool lies on the asphalt and nowhere else: 3 m to each side of the road's middle (z = 0), 12.5 m along
  // the road each way, 2 cm over it. Eleven rows of seven spots.
  expect(POOL_COUNT).toBe(11 * 7);
  const shade = pools.geometry.getAttribute("color");
  for (const i of [0, 1]) {
    const mid = 22.5 + 45 * i;
    const lain = spotsOf(lamps, i);
    expect([...new Set(lain.map((p) => Math.round((p.x - mid) * 100) / 100))]).toEqual([-12.5, -10, -7.5, -5, -2.5, 0, 2.5, 5, 7.5, 10, 12.5]);
    expect([...new Set(lain.map((p) => Math.round(p.z * 100) / 100 + 0))].sort((a, b) => a - b)).toEqual([-3, -2, -1, 0, 1, 2, 3]);
    expect([...new Set(lain.map((p) => Math.round(p.y * 100) / 100))]).toEqual([100.02]);
    // Scattered light, bright in the middle, nothing at its rim, and falling off as a bell between (#530):
    // (1 - r^2)^2 of the way out, along the road's line and across it each on its own.
    const litAt = (x: number, z: number) => {
      const k = lain.findIndex((p) => Math.abs(p.x - mid - x) < 1e-3 && Math.abs(p.z - z) < 1e-3);
      const at = i * POOL_COUNT + k;
      expect([shade.getY(at), shade.getZ(at)]).toEqual([shade.getX(at), shade.getX(at)]);
      return Math.round(shade.getX(at) * 1e4) / 1e4;
    };
    expect([0, 2.5, 5, 7.5, 10, 12.5].map((x) => litAt(x, 0))).toEqual([1, 0.9216, 0.7056, 0.4096, 0.1296, 0]);
    expect([0, -2.5, -5, -7.5, -10, -12.5].map((x) => litAt(x, 0))).toEqual([1, 0.9216, 0.7056, 0.4096, 0.1296, 0]);
    expect([0, 1, 2, 3].map((z) => litAt(0, z))).toEqual([1, 0.7901, 0.3086, 0]);
    expect([0, -1, -2, -3].map((z) => litAt(0, z))).toEqual([1, 0.7901, 0.3086, 0]);
    expect([litAt(12.5, 3), litAt(-12.5, -3), litAt(10, 2)]).toEqual([0, 0, 0]);
  }
  // Its faces look up: every triangle of the mesh.
  const index = pools.geometry.getIndex()!;
  const spot = pools.geometry.getAttribute("position");
  expect(index.count).toBe(6 * 10 * 6 * 6);
  for (let f = 0; f < index.count; f += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => new Vector3().fromBufferAttribute(spot, index.getX(f + k)));
    expect(b.sub(a).cross(c.sub(a)).y).toBeGreaterThan(0);
  }
  const light = pools.material as MeshBasicMaterial;
  expect([light.blending, light.transparent, light.depthWrite, light.vertexColors, light.polygonOffset]).toEqual([AdditiveBlending, true, false, true, true]);
  // Drawn over the asphalt it all but lies on: 2 cm up, where a wheel does not sink into it.
  expect([light.polygonOffsetFactor, light.polygonOffsetUnits]).toEqual([-4, -4]);
  lamps.dispose();
});

it("lays a pool on the road as the road climbs, dips and bends: no part of it is under the asphalt (#530)", () => {
  // East, climbing 10 m in 100: every spot of the pool is 2 cm over the road where it is.
  const lamps = along(roadOf([[0, 0, 100], [300, 0, 130]]), "#ffffff");
  for (const i of [2, 3]) for (const p of spotsOf(lamps, i)) expect(p.y).toBeCloseTo(100 + p.x / 10 + 0.02, 3);
  // Over a crest, up 10 in 100 and down again: a flat pool would be under the road at one end or over it at
  // the other. Each row is on the road, at its own height, and the middle row is the highest.
  const crest = roadOf([[0, 0, 100], [135, 0, 113.5], [300, 0, 97]]);
  const over = lampsAlong(crest, new RoadIndex(crest), "#ffffff");
  const top = spotsOf(over, 1);
  for (const p of top) expect(p.y).toBeCloseTo(placeAt(crest, p.x).y + 0.02, 2);
  expect(top[0].y).toBeLessThan(top[38].y - 0.5);
  expect(top[76].y).toBeLessThan(top[38].y - 0.5);
  // Round a bend, east then south: the rows turn with the road, each across it where it is, 3 m to each side.
  const bend = roadOf([[0, 0, 100], [135, 0, 100], [135, 200, 100]]);
  const round = lampsAlong(bend, new RoadIndex(bend), "#ffffff");
  const turned = spotsOf(round, 1);
  for (let r = 0; r < 11; r++) {
    const row = turned.slice(r * 7, r * 7 + 7);
    const on = placeAt(bend, 135 + (r - 5) * 2.5);
    expect([row[3].x, row[3].z]).toEqual([on.x, on.z].map((n) => expect.closeTo(n, 3)));
    expect(row[0].distanceTo(row[6])).toBeCloseTo(6, 3);
    expect((row[6].x - row[0].x) * on.fx + (row[6].z - row[0].z) * on.fz).toBeCloseTo(0, 3);
  }
  over.dispose();
  round.dispose();
  // The posts stand upright all the same.
  const upright = new Vector3(0, 1, 0).transformDirection(placed(parts(lamps)[0], 2).m);
  expect(upright.toArray()).toEqual([0, 1, 0]);
  lamps.dispose();
});

it("lays every pool whole where the road turns back on its own line, and where lamps are left out (#530)", () => {
  // Out 310 m and back along the same line: between the two stations at the turn the road has no way, forward
  // or back. The pool by the turn is whole all the same: every spot is a place, and the rows are 6 m wide.
  const turn = roadOf([[0, 0, 100], [310, 0, 100], [0, 0, 100]]);
  const turned = lampsAlong(turn, new RoadIndex(turn), "#ffffff");
  const all = poolsOf(turned).geometry.getAttribute("position");
  expect(Array.from(all.array as Float32Array).every(Number.isFinite)).toBe(true);
  expect(Number.isFinite(poolsOf(turned).geometry.boundingSphere!.radius)).toBe(true);
  for (let i = 0; i < turned.count; i++) {
    const lain = spotsOf(turned, i);
    for (let r = 0; r < 11; r++) expect(lain[r * 7].distanceTo(lain[r * 7 + 6])).toBeCloseTo(6, 3);
  }
  turned.dispose();
  // Out, part of the way back beside itself, and off to the side: lamps of the way back are left out, and the
  // ones after them stand. Every face is of one pool's own spots, and of spots that are there.
  const road = roadOf([[0, 0, 100], [400, 0, 100], [400, 3, 100], [150, 3, 100], [150, 400, 100]]);
  const lamps = lampsAlong(road, new RoadIndex(road), "#ffffff");
  expect(lamps.count).toBeLessThan(Math.floor(((road.n - 1) * 5) / LAMP_GAP));
  const spot = poolsOf(lamps).geometry.getAttribute("position");
  const index = poolsOf(lamps).geometry.getIndex()!;
  expect(spot.count).toBe(lamps.count * POOL_COUNT);
  expect(index.count).toBe(lamps.count * 360);
  for (let f = 0; f < index.count; f += 3) {
    const of = [0, 1, 2].map((k) => Math.floor(index.getX(f + k) / POOL_COUNT));
    expect(of).toEqual([Math.floor(f / 360), Math.floor(f / 360), Math.floor(f / 360)]);
  }
  lamps.dispose();
});

it("lays a pool's rows on the road's stations whatever the gap between lamps (#530)", () => {
  // Lamps 33 m apart: the first at 16.5 m, which is no half-station. Its pool's middle is at 17.5 m, and its
  // rows are on 5, 7.5, 10 … 30 m: on the stations and half-way between them, where the asphalt's own lines are.
  const road = roadOf([[0, 0, 100], [300, 0, 100]]);
  const lamps = lampsAlong(road, new RoadIndex(road), "#ffffff", 33);
  expect(placed(parts(lamps)[0], 0).at[0]).toBe(16.5);
  expect([...new Set(spotsOf(lamps, 0).map((p) => Math.round(p.x * 100) / 100))]).toEqual([5, 7.5, 10, 12.5, 15, 17.5, 20, 22.5, 25, 27.5, 30]);
  lamps.dispose();
});

it("lights the lamps by how much of the night there is, and draws none by day", () => {
  const lamps = along(roadOf([[0, 0, 100], [300, 0, 100]]), "#ffd9a0");
  const [, heads] = parts(lamps);
  const pools = poolsOf(lamps);
  const glow = () => (heads.material as MeshBasicMaterial).color;
  const pool = () => (pools.material as MeshBasicMaterial).opacity;
  expect(lamps.group.visible).toBe(false);
  lamps.lit(1);
  expect(lamps.group.visible).toBe(true);
  expect(glow().getHexString()).toBe("ffd9a0");
  expect(pool()).toBe(0.25);
  expect((pools.material as MeshBasicMaterial).color.getHexString()).toBe("ffd9a0");
  lamps.lit(0.5);
  expect(lamps.group.visible).toBe(true);
  expect(glow().r).toBeCloseTo(new Color("#ffd9a0").r / 2, 6);
  expect(pool()).toBe(0.125);
  lamps.lit(0.02);
  expect(lamps.group.visible).toBe(false);
  lamps.lit(0);
  expect(lamps.group.visible).toBe(false);
  expect(glow().getHexString()).toBe("000000");
});

it("stands none on a road too short for one, and frees what it made", () => {
  const none = along(roadOf([[0, 0, 100], [40, 0, 100]]), "#ffd9a0");
  expect(none.count).toBe(0);
  none.lit(1);
  expect(none.group.visible).toBe(false);
  none.dispose();

  const lamps = along(roadOf([[0, 0, 100], [300, 0, 100]]), "#ffd9a0");
  const gone = vi.fn();
  for (const mesh of parts(lamps)) {
    mesh.addEventListener("dispose", gone);
    mesh.geometry.addEventListener("dispose", gone);
    (mesh.material as MeshBasicMaterial).addEventListener("dispose", gone);
  }
  // The pools are one mesh of the scene, with nothing of its own to free but its shape and its light.
  poolsOf(lamps).geometry.addEventListener("dispose", gone);
  (poolsOf(lamps).material as MeshBasicMaterial).addEventListener("dispose", gone);
  lamps.dispose();
  expect(gone).toHaveBeenCalledTimes(8);
});

/** How near the posts come to the road's middle, any pass of it, metres. */
function nearestPost(road: Road, lamps: ReturnType<typeof lampsAlong>) {
  let least = Infinity;
  for (let i = 0; i < lamps.count; i++) {
    const [x, , z] = placed(parts(lamps)[0], i).at;
    for (let s = 0; s < road.n; s++) least = Math.min(least, Math.hypot(road.x[s] - x, road.z[s] - z));
  }
  return least;
}

it("lights a road ridden there and back once, and stands no post on the way back's asphalt", () => {
  // 600 m east and back, the way back 3 m to the south: a GPS track of one road.
  const road = roadOf([[0, 0, 100], [600, 0, 100], [600, 3, 100], [0, 3, 100]]);
  const lamps = along(road, "#ffd9a0");
  // 1.2 km of track is 26 lamps' worth; the road is 600 m.
  expect(lamps.count).toBeGreaterThanOrEqual(6);
  expect(lamps.count).toBeLessThanOrEqual(14);
  for (const mesh of parts(lamps)) expect(mesh.count).toBe(lamps.count);
  expect(nearestPost(road, lamps)).toBeGreaterThan(HALF_WIDTH);
  lamps.dispose();
});

it("lights a lap ridden five times once", () => {
  // A lap of 1 km, each one 1 m off the last.
  const lap = (k: number): [number, number, number][] => [[k, k, 100], [300 + k, k, 100], [300 + k, 200 + k, 100], [k, 200 + k, 100]];
  const road = roadOf([0, 1, 2, 3, 4].flatMap(lap));
  expect(Math.floor(((road.n - 1) * 5) / GAP)).toBeGreaterThan(100);
  const lamps = along(road, "#ffd9a0");
  expect(lamps.count).toBeGreaterThanOrEqual(15);
  expect(lamps.count).toBeLessThanOrEqual(34);
  expect(nearestPost(road, lamps)).toBeGreaterThan(HALF_WIDTH);
  // No two light the same place.
  const at = Array.from({ length: lamps.count }, (_, i) => poolAt(lamps, i));
  for (let a = 0; a < at.length; a++) for (let b = a + 1; b < at.length; b++) expect(Math.hypot(at[a][0] - at[b][0], at[a][2] - at[b][2])).toBeGreaterThan(18);
  lamps.dispose();
});

it("stands no lamp where the road passes on both sides of it, and lights that stretch from the outer passes", () => {
  // East along z = 0, back 3 m to the south, east again 3 m to the north: the first pass is the middle one.
  const road = roadOf([[0, 0, 100], [400, 0, 100], [400, 3, 100], [0, 3, 100], [0, -3, 100], [400, -3, 100]]);
  const lamps = along(road, "#ffd9a0");
  expect(nearestPost(road, lamps)).toBeGreaterThan(HALF_WIDTH);
  // Every post is outside the three: south of the southern pass or north of the northern one.
  const posts = Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[0], i).at);
  // The three passes are one road (#476), and the posts stand by it.
  for (const [x, , z] of posts) if (x > 20 && x < 380) expect(Math.abs(z)).toBeGreaterThan(HALF_WIDTH + 1);
  // And the road is lit all the same: a lamp to every 45 m of it, or nearly.
  expect(lamps.count).toBeGreaterThanOrEqual(7);
  expect(lamps.count).toBeLessThanOrEqual(11);
  lamps.dispose();
});

it("lights every leg of a hairpin road: the next leg, 10 m to the side, is another road", () => {
  // Four legs of 300 m, 10 m apart, each climbing 15 m: it is the climb that tells them from one road ridden there and back (#476).
  const legs = [0, 1, 2, 3].flatMap((k): [number, number, number][] => {
    const from = k % 2 === 0 ? 0 : 300;
    return [[from, 10 * k, 100 + 15 * k], [300 - from, 10 * k, 115 + 15 * k]];
  });
  const road = roadOf(legs);
  const lamps = along(road, "#ffd9a0");
  const pools = Array.from({ length: lamps.count }, (_, i) => poolAt(lamps, i));
  for (const k of [0, 1, 2, 3]) {
    const on = pools.filter(([x, , z]) => Math.abs(z - 10 * k) < 2 && x > 10 && x < 290);
    expect([k, on.length >= 5 && on.length <= 7]).toEqual([k, true]);
  }
  expect(lamps.count).toBeLessThanOrEqual(28);
  expect(nearestPost(road, lamps)).toBeGreaterThan(HALF_WIDTH);
  lamps.dispose();
});

it("counts as the same road one beside it at the same height only", () => {
  // The way back 3 m to the side, but 10 m higher: a bridge over the road, lit by its own lamps.
  const over = roadOf([[0, 0, 100], [600, 0, 100], [600, 3, 110], [0, 3, 110]]);
  const lamps = along(over, "#ffd9a0");
  const high = Array.from({ length: lamps.count }, (_, i) => poolAt(lamps, i)).filter(([x, y]) => y > 109 && x > 50 && x < 550);
  expect(high.length).toBeGreaterThanOrEqual(9);
  lamps.dispose();
});

it("keeps a post off another pass's shoulder, and no farther from it than that", () => {
  /** Where the post of the lamp 112.5 m along stands, with the way back `beside` metres north of the road. */
  const postWith = (beside: number) => {
    // The other pass 6 m higher: another road, not this one ridden back (#476).
    const road = roadOf([[0, 0, 100], [300, 0, 100], [300, -beside, 106], [0, -beside, 106]]);
    const lamps = along(road, "#ffd9a0");
    const post = Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[0], i).at).find(([x, , z]) => Math.abs(x - 112.5) < 0.01 && Math.abs(z) < 5)!;
    lamps.dispose();
    return post[2];
  };
  // Its own side is north, 4.4 m out. A pass 3.5 m beyond it is too near; one 4.1 m beyond is not.
  expect(postWith(7.9)).toBe(4.4);
  expect(postWith(8.5)).toBe(-4.4);
});

it("tells the same road from one over it by a floor's height: 2 m up is the same, 5 m up is another", () => {
  const lit = (higher: number) => {
    const lamps = along(roadOf([[0, 0, 100], [600, 0, 100], [600, 3, 100 + higher], [0, 3, 100 + higher]]), "#ffd9a0");
    const high = Array.from({ length: lamps.count }, (_, i) => poolAt(lamps, i)).filter(([x, y]) => y > 100 + higher / 2 && x > 50 && x < 550);
    lamps.dispose();
    return high.length;
  };
  expect(lit(2)).toBe(0);
  expect(lit(5)).toBeGreaterThanOrEqual(9);
});

it("lights a road ridden there and back once wherever the way back's lamps would fall between the first", () => {
  // The turn at every 1.5 m of a lamp's gap: at one of them a lamp of the way back falls midway between two.
  for (let long = 590; long < 613; long += 1.5) {
    const lamps = along(roadOf([[0, 0, 100], [long, 0, 100], [long, 3, 100], [0, 3, 100]]), "#ffd9a0");
    const at = Array.from({ length: lamps.count }, (_, i) => poolAt(lamps, i)).filter(([x]) => x > 60 && x < 540);
    let least = Infinity;
    for (let a = 0; a < at.length; a++) for (let b = a + 1; b < at.length; b++) least = Math.min(least, Math.hypot(at[a][0] - at[b][0], at[a][2] - at[b][2]));
    expect([long, least > 30]).toEqual([long, true]);
    lamps.dispose();
  }
});

it("stands the lamps 90 m apart unless told otherwise: the road between them is dark (#530)", () => {
  expect(LAMP_GAP).toBe(90);
  // East along z = 0 at 100 m, 300 m of it: three lamps, at 45, 135 and 225 m, left and right in turn.
  const road = roadOf([[0, 0, 100], [300, 0, 100]]);
  const lamps = lampsAlong(road, new RoadIndex(road), "#ffd9a0");
  expect(lamps.count).toBe(3);
  const posts = parts(lamps)[0];
  expect([0, 1, 2].map((i) => placed(posts, i).at)).toEqual([[45, 100, -4.4], [135, 100, 4.4], [225, 100, -4.4]]);
  // A road that comes back along itself at 30 degrees, crossing 5 m past the first pass's lamp at x = 135: the
  // same road to the eye, too far apart by its lamps to be joined. Its lamps 48 m before the crossing and 42 m
  // after would be 52 m and 38 m from that one: by a lamp that lights the place already, which is one within 0.6
  // of the gap (54 m), so neither is stood. (Within 27 m, as when lamps were 45 m apart, both would be.)
  const back = roadOf([[0, 0, 100], [300, 0, 100], [278.6, 80, 100], [10.1, -75, 100]]);
  const backed = lampsAlong(back, new RoadIndex(back), "#ffd9a0");
  const lit = (lamps: ReturnType<typeof lampsAlong>) => Array.from({ length: lamps.count }, (_, i) => poolAt(lamps, i).map(Math.round));
  expect(lit(backed)).toEqual([[45, 100, 0], [135, 100, 0], [225, 100, 0], [296, 100, 15], [259, 100, 69]]);
});

it("counts as the same road one that runs along it, whichever way the two lie on the map (#533)", () => {
  const lit = (lamps: ReturnType<typeof lampsAlong>) => Array.from({ length: lamps.count }, (_, i) => poolAt(lamps, i).map(Math.round));
  const lampsOf = (points: [number, number, number][]) => {
    const road = roadOf(points);
    return lit(lampsAlong(road, new RoadIndex(road), "#ffd9a0"));
  };
  // The road that comes back along itself at 30 degrees, turned to run north, and on the diagonal: as when it
  // runs east, the two lamps by the first pass's are not stood. Five lamps, not seven.
  expect(lampsOf([[0, 0, 100], [0, 300, 100], [-80, 278.6, 100], [75, 10.1, 100]])).toEqual([[0, 100, 45], [0, 100, 135], [0, 100, 225], [-15, 100, 296], [-69, 100, 259]]);
  expect(lampsOf([[0, 0, 100], [212.1, 212.1, 100], [140.4, 253.6, 100], [60.2, -45.9, 100]])).toEqual([[32, 100, 32], [95, 100, 95], [159, 100, 159], [199, 100, 220], [135, 100, 232]]);
  // The way back by a street 25 m to the side is another road: too far to the side for the first one's lamps
  // to light it, however near along it they are. All its lamps stand.
  expect(lampsOf([[0, 0, 100], [600, 0, 100], [600, 25, 100], [0, 25, 100]])).toEqual([[45, 100, 0], [135, 100, 0], [225, 100, 0], [315, 100, 0], [405, 100, 0], [495, 100, 0], [585, 100, 0], [550, 100, 25], [460, 100, 25], [370, 100, 25], [280, 100, 25], [190, 100, 25], [100, 100, 25]]);
});

it("keeps the lamps of a road that crosses itself: the other pass's lamp by the crossing is another road's (#533)", () => {
  // The road comes back and crosses itself at 60 degrees, 5 m past the first pass's lamp at x = 135. Its lamps
  // 35 m before the crossing and 55 m after it are 38 m and 53 m from that lamp, which is all but on their line:
  // near enough to be lit by it, were it this road's. It is not: both stand.
  const cross = roadOf([[0, 0, 100], [300, 0, 100], [220, 138.6, 100], [65, -129.9, 100]]);
  const crossed = lampsAlong(cross, new RoadIndex(cross), "#ffd9a0");
  const lit = Array.from({ length: crossed.count }, (_, i) => poolAt(crossed, i).map(Math.round));
  expect(lit).toEqual([[45, 100, 0], [135, 100, 0], [225, 100, 0], [292, 100, 13], [248, 100, 91], [203, 100, 108], [158, 100, 30], [113, 100, -48]]);
});
