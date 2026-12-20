// @vitest-environment happy-dom
import { AdditiveBlending, Color, Matrix4, Vector3, type InstancedMesh, type MeshBasicMaterial } from "three";
import { expect, it, vi } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { frameAt, toLat, toLon } from "./geo";
import { LAMP_GAP, LAMP_HIGH, lampsAlong } from "./lamps";
import { HALF_WIDTH, RoadIndex, layRoad, type Road } from "./road";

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
const parts = (lamps: ReturnType<typeof lampsAlong>) => lamps.group.children as InstancedMesh[];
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
  const [posts, heads, pools] = parts(lamps);
  for (const mesh of parts(lamps)) expect(mesh.count).toBe(6);
  // The post 4.4 m from the road's middle; the head from it 1.8 m toward the road; the pool in the middle of the road, just over the asphalt.
  expect(placed(posts, 0).at).toEqual([22.5, 100, -4.4]);
  expect(placed(heads, 0).at).toEqual([22.5, 106.5, -3.5]);
  expect(placed(pools, 0).at).toEqual([22.5, 100.02, 0]);
  expect(placed(posts, 1).at).toEqual([67.5, 100, 4.4]);
  expect(placed(heads, 1).at).toEqual([67.5, 106.5, 3.5]);
  expect(placed(pools, 1).at).toEqual([67.5, 100.02, 0]);
  expect(placed(posts, 5).at).toEqual([247.5, 100, 4.4]);
  // A lamp on the right is turned about, not mirrored: a mirrored one shows its inside.
  for (const mesh of parts(lamps)) for (let i = 0; i < 6; i++) expect(placed(mesh, i).m.determinant()).toBeCloseTo(1, 5);
  // The head's long side lies across the road; the post stands upright on its foot.
  const across = new Vector3(1, 0, 0).transformDirection(placed(heads, 0).m);
  expect([Math.abs(across.z), Math.abs(across.x)].map((n) => Math.round(n * 1000) / 1000)).toEqual([1, 0]);
  posts.geometry.computeBoundingBox();
  // It goes under the road's height: the ground beside a bank is lower.
  expect([posts.geometry.boundingBox!.min.y, posts.geometry.boundingBox!.max.y]).toEqual([-1.5, 6.5]);
  // The pool lies flat on the asphalt and nowhere else: 3 m across the road from its middle, 12 m along it.
  // Scattered light, bright in the middle, nothing at its rim, and falling off as a bell between (#530).
  pools.geometry.computeBoundingBox();
  const box = pools.geometry.boundingBox!;
  expect([box.max.x, box.max.z, box.max.y - box.min.y].map((n) => Math.round(n * 1000) / 1000)).toEqual([3, 12, 0]);
  const shade = pools.geometry.getAttribute("color");
  const spot = pools.geometry.getAttribute("position");
  // Along the road's line (x = 0) and across it (z = 0), each on its own: six rings, 2 m apart along the road
  // and 0.5 m across it, (1 - r^2)^2 of the way out.
  const alongIt = new Map<number, number>();
  const acrossIt = new Map<number, number>();
  for (let i = 0; i < shade.count; i++) {
    expect([shade.getY(i), shade.getZ(i)]).toEqual([shade.getX(i), shade.getX(i)]);
    const lit = Math.round(shade.getX(i) * 1e4) / 1e4;
    if (Math.abs(spot.getX(i)) < 1e-6) alongIt.set(Math.round(Math.abs(spot.getZ(i)) * 100) / 100, lit);
    if (Math.abs(spot.getZ(i)) < 1e-6) acrossIt.set(Math.round(Math.abs(spot.getX(i)) * 100) / 100, lit);
  }
  expect([...alongIt].sort((a, b) => a[0] - b[0])).toEqual([[0, 1], [2, 0.9452], [4, 0.7901], [6, 0.5625], [8, 0.3086], [10, 0.0934], [12, 0]]);
  expect([...acrossIt].sort((a, b) => a[0] - b[0])).toEqual([[0, 1], [0.5, 0.9452], [1, 0.7901], [1.5, 0.5625], [2, 0.3086], [2.5, 0.0934], [3, 0]]);
  expect(spot.count).toBe(17 * 7);
  // As it lies in the world, by either side's lamp: on the asphalt and nowhere else, 3 m to each side of the
  // road's middle (z = 0), and 12 m along the road each way.
  for (const i of [0, 1]) {
    const { m } = placed(pools, i);
    const lain = Array.from({ length: spot.count }, (_, k) => new Vector3().fromBufferAttribute(spot, k).applyMatrix4(m));
    const mid = 22.5 + 45 * i;
    expect(Math.max(...lain.map((p) => Math.abs(p.z)))).toBeCloseTo(3, 6);
    expect([Math.min(...lain.map((p) => p.x - mid)), Math.max(...lain.map((p) => p.x - mid))].map((n) => Math.round(n * 1e4) / 1e4)).toEqual([-12, 12]);
  }
  const light = pools.material as MeshBasicMaterial;
  expect([light.blending, light.transparent, light.depthWrite, light.vertexColors, light.polygonOffset]).toEqual([AdditiveBlending, true, false, true, true]);
  // Drawn over the asphalt it all but lies on: 2 cm up, where a wheel does not sink into it.
  expect([light.polygonOffsetFactor, light.polygonOffsetUnits]).toEqual([-4, -4]);
  lamps.dispose();
});

it("lays a pool on a climbing road as the road climbs", () => {
  // East, climbing 10 m in 100: the pool's face leans back, west, and is square to the road.
  const lamps = along(roadOf([[0, 0, 100], [300, 0, 130]]), "#ffffff");
  const pools = parts(lamps)[2];
  for (const i of [2, 3]) {
    const face = new Vector3(0, 1, 0).transformDirection(placed(pools, i).m);
    expect(face.y).toBeGreaterThan(0.99);
    expect(face.x).toBeCloseTo(-Math.sin(Math.atan(0.1)), 2);
    expect(Math.abs(face.z)).toBeLessThan(1e-6);
  }
  // The posts stand upright all the same.
  const upright = new Vector3(0, 1, 0).transformDirection(placed(parts(lamps)[0], 2).m);
  expect(upright.toArray()).toEqual([0, 1, 0]);
  lamps.dispose();
});

it("lights the lamps by how much of the night there is, and draws none by day", () => {
  const lamps = along(roadOf([[0, 0, 100], [300, 0, 100]]), "#ffd9a0");
  const [, heads, pools] = parts(lamps);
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
  lamps.dispose();
  expect(gone).toHaveBeenCalledTimes(9);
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
  const at = Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[2], i).at);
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
  const pools = Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[2], i).at);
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
  const high = Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[2], i).at).filter(([x, y]) => y > 109 && x > 50 && x < 550);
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
    const high = Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[2], i).at).filter(([x, y]) => y > 100 + higher / 2 && x > 50 && x < 550);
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
    const at = Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[2], i).at).filter(([x]) => x > 60 && x < 540);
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
  const lit = (lamps: ReturnType<typeof lampsAlong>) => Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[2], i).at.map(Math.round));
  expect(lit(backed)).toEqual([[45, 100, 0], [135, 100, 0], [225, 100, 0], [296, 100, 15], [259, 100, 69]]);
});

it("counts as the same road one that runs along it, whichever way the two lie on the map (#533)", () => {
  const lit = (lamps: ReturnType<typeof lampsAlong>) => Array.from({ length: lamps.count }, (_, i) => placed(parts(lamps)[2], i).at.map(Math.round));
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
  const lit = Array.from({ length: crossed.count }, (_, i) => placed(parts(crossed)[2], i).at.map(Math.round));
  expect(lit).toEqual([[45, 100, 0], [135, 100, 0], [225, 100, 0], [292, 100, 13], [248, 100, 91], [203, 100, 108], [158, 100, 30], [113, 100, -48]]);
});
