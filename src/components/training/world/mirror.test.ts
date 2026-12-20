import { CustomBlending, EqualStencilFunc, Group, IncrementStencilOp, KeepStencilOp, Matrix4, Mesh, MeshLambertMaterial, OneMinusSrcAlphaFactor, ShaderChunk, SrcAlphaFactor, Vector3, Vector4 } from "three";
import { expect, it } from "vitest";
import type { CourseSample } from "../../../lib/types";
import { frameAt, toLat, toLon } from "./geo";
import { drops, pools } from "./meshes";
import { asphaltAt, layMirror, mirrorMaterial, mirrorShare, mirrorTold, mirrored, roadUp, turnedOver } from "./mirror";
import { riderModel } from "./rider";
import { layRoad, placeAt, settle } from "./road";

const f = frameAt(45, 7);
function course(points: [number, number, number][]): CourseSample[] {
  let d = 0;
  return points.map(([x, z, y], i) => {
    if (i > 0) d += Math.hypot(x - points[i - 1][0], z - points[i - 1][1]);
    return { distance_m: d, lat: toLat(f, z), lon: toLon(f, x), elevation_m: y, grade_pct: 0 };
  });
}
/** A road at its course's own heights. */
function roadOf(points: [number, number, number][]) {
  const road = layRoad(course(points), f);
  settle(road, () => NaN);
  return road;
}

it("turns the world over about a plane: what lies on it stays, what stands over it goes as far under (#468)", () => {
  const flat = turnedOver(new Vector3(5, 100, -7), new Vector3(0, 1, 0));
  expect(new Vector3(5, 100, -7).applyMatrix4(flat).toArray()).toEqual([5, 100, -7]);
  expect(new Vector3(40, 100, 3).applyMatrix4(flat).toArray()).toEqual([40, 100, 3]);
  expect(new Vector3(6, 101.7, -7).applyMatrix4(flat).distanceTo(new Vector3(6, 98.3, -7))).toBeLessThan(1e-9);
  // A plane that climbs: a point over it goes under it along its normal, not straight down.
  const up = new Vector3(-0.1, 1, 0).normalize();
  const point = new Vector3(10, 50, 0);
  const tilted = turnedOver(point, up);
  const over = point.clone().addScaledVector(up, 2).add(new Vector3(1, 0.1, 4));
  const under = over.clone().applyMatrix4(tilted);
  expect(under.clone().sub(point).dot(up)).toBeCloseTo(-over.clone().sub(point).dot(up), 9);
  expect(under.distanceTo(point.clone().addScaledVector(up, -2).add(new Vector3(1, 0.1, 4)))).toBeLessThan(1e-9);
  // Turned over twice, the world is as it was; and it is written into the matrix given.
  const into = new Matrix4();
  expect(turnedOver(point, up, into)).toBe(into);
  expect(over.clone().applyMatrix4(into).applyMatrix4(into).distanceTo(over)).toBeLessThan(1e-9);
  // A mirror: left and right change places.
  expect(into.determinant()).toBeCloseTo(-1, 9);
});

it("reads the normal of the road under the rider: up on the flat, leaning back down the road on a climb (#468)", () => {
  const level = roadOf([[0, 0, 100], [400, 0, 100]]);
  expect(roadUp(level, 200).distanceTo(new Vector3(0, 1, 0))).toBe(0);
  // East at 10 %: the normal leans west by the climb.
  const climb = roadOf([[0, 0, 100], [400, 0, 140]]);
  const up = roadUp(climb, 200);
  expect(up.length()).toBeCloseTo(1, 9);
  expect(up.x / up.y).toBeCloseTo(-0.1, 3);
  expect(Math.abs(up.z)).toBeLessThan(1e-6);
  // And the road lies in the plane it tells: the road behind the rider, where the picture is, and ahead.
  const here = placeAt(climb, 200);
  for (const away of [-3, 1]) {
    const there = placeAt(climb, 200 + away);
    expect(Math.abs(new Vector3(there.x - here.x, there.y - here.y, there.z - here.z).dot(up))).toBeLessThan(1e-3);
  }
  // South-west and down: it leans the way the road falls.
  const down = roadOf([[0, 0, 140], [-300, 300, 100]]);
  const fall = roadUp(down, 200);
  expect(fall.x).toBeLessThan(-0.05);
  expect(fall.z).toBeGreaterThan(0.05);
  expect(fall.x).toBeCloseTo(-fall.z, 4);
  // Written where asked.
  const into = new Vector3();
  expect(roadUp(climb, 200, into)).toBe(into);
  // Where the road bends up, the plane is the road's where the picture lies: 3 m behind the rider to 1 m ahead.
  const bent = roadOf([[0, 0, 100], [200, 0, 100], [400, 0, 130]]);
  for (const d of [190, 200, 210]) {
    const a = placeAt(bent, d - 3);
    const c = placeAt(bent, d + 1);
    expect(Math.abs(new Vector3(c.x - a.x, c.y - a.y, c.z - a.z).dot(roadUp(bent, d)))).toBeLessThan(1e-4);
    // And not the road's farther behind or ahead: there it climbs otherwise.
    const far = placeAt(bent, d + 8);
    expect(Math.abs(new Vector3(far.x - c.x, far.y - c.y, far.z - c.z).dot(roadUp(bent, d)))).toBeGreaterThan(0.01);
  }
  // A course that stands in one place has no way to lean.
  const still: CourseSample[] = [0, 20].map((d) => ({ distance_m: d, lat: 45, lon: 7, elevation_m: 100 + d, grade_pct: 0 }));
  expect(roadUp(layRoad(still, f), 10, new Vector3(3, 3, 3)).toArray()).toEqual([0, 1, 0]);
});

it("makes a material draw its shape where the eye sees it on the road, as much as the road is wet there (#468)", () => {
  const told = mirrorTold();
  expect([told.mirrorUp.value.toArray(), told.mirrorShare.value]).toEqual([[0, 1, 0], 0]);
  const material = new MeshLambertMaterial({ color: 0x336699 });
  mirrorMaterial(material, told);
  // Mixed into the road by how much of it is seen, and not in the way of anything: it writes no depth.
  expect([material.blending, material.blendSrc, material.blendDst]).toEqual([CustomBlending, SrcAlphaFactor, OneMinusSrcAlphaFactor]);
  expect([material.depthWrite, material.depthTest]).toEqual([false, true]);
  // Drawn with what hides, the nearest first; and a point of the screen once: where one part of the picture
  // is drawn, no other is drawn over it.
  expect(material.transparent).toBe(false);
  expect([material.stencilWrite, material.stencilFunc, material.stencilRef, material.stencilZPass]).toEqual([true, EqualStencilFunc, 0, IncrementStencilOp]);
  expect([material.stencilFail, material.stencilZFail]).toEqual([KeepStencilOp, KeepStencilOp]);
  expect(material.customProgramCacheKey()).toBe("mirror");
  expect(material.customProgramCacheKey()).not.toBe(new MeshLambertMaterial().customProgramCacheKey());
  // What three.js draws a lit thing with has the lines the mirror writes after and before.
  for (const line of ["#include <defaultnormal_vertex>", "#include <project_vertex>"]) expect(ShaderChunk.meshlambert_vert).toContain(line);
  expect(ShaderChunk.meshlambert_vert.indexOf("#include <defaultnormal_vertex>")).toBeLessThan(ShaderChunk.meshlambert_vert.indexOf("#include <normal_vertex>"));
  expect(ShaderChunk.meshlambert_vert.indexOf("#include <project_vertex>")).toBeLessThan(ShaderChunk.meshlambert_vert.indexOf("#include <fog_vertex>"));
  expect(ShaderChunk.meshlambert_frag).toContain("#include <opaque_fragment>");
  expect(ShaderChunk.project_vertex).toContain("mvPosition");
  expect(ShaderChunk.defaultnormal_vertex).toContain("transformedNormal");

  const shader = {
    uniforms: { diffuse: { value: 1 } } as Record<string, unknown>,
    vertexShader: "void main() {\n#include <defaultnormal_vertex>\n#include <normal_vertex>\n#include <project_vertex>\n#include <fog_vertex>\n}",
    fragmentShader: "void main() {\n#include <opaque_fragment>\n#include <fog_fragment>\n}",
  };
  (material.onBeforeCompile as unknown as (s: typeof shader) => void)(shader);
  // Told through the very things the caller keeps, and it keeps what it had.
  for (const name of ["mirrorPoint", "mirrorUp", "mirrorAlong", "mirrorShare"] as const) expect(shader.uniforms[name]).toBe(told[name]);
  expect(shader.uniforms.diffuse).toEqual({ value: 1 });

  const vertex = shader.vertexShader;
  expect(vertex.startsWith("uniform vec3 mirrorPoint; uniform vec3 mirrorUp; uniform vec4 mirrorAlong; uniform float mirrorTurn;\nvarying float vMirrorHigh; varying vec2 vMirrorRoad; varying float vMirrorDrop;\n")).toBe(true);
  // Along the road within its pattern, a small number: what the rain's drops are counted by (#518).
  expect(vertex).toContain("vMirrorDrop = mirrorTurn + dot(from, mirrorAlong.xy);");
  expect(shader.uniforms.mirrorTurn).toBe(told.mirrorTurn);
  expect(shader.uniforms.mirrorRain).toBe(told.mirrorRain);
  // The normals are turned back before they are handed on: the picture is lit as the rider is.
  const normal = vertex.indexOf("transformedNormal = reflect(transformedNormal, normalize(mat3(viewMatrix) * mirrorUp));");
  expect(normal).toBeGreaterThan(vertex.indexOf("#include <defaultnormal_vertex>"));
  expect(normal).toBeLessThan(vertex.indexOf("#include <normal_vertex>"));
  // The point is put on the road after its own place is worked out, and before the fog reads how far it is.
  const put = vertex.indexOf("vec3 onRoad = mix(cameraPosition, under, eye / (eye - deep + 0.030));");
  expect(put).toBeGreaterThan(vertex.indexOf("#include <project_vertex>"));
  expect(put).toBeLessThan(vertex.indexOf("#include <fog_vertex>"));
  expect(vertex).toContain("float eye = dot(mirrorUp, cameraPosition - mirrorPoint) - 0.030;");
  expect(vertex).toContain("mvPosition = viewMatrix * vec4(onRoad, 1.0);");
  expect(vertex).toContain("gl_Position = eye > 0.01 ? projectionMatrix * mvPosition : vec4(2.0, 2.0, 2.0, 1.0);");
  // The road's own metres there: from its right edge, 3 m from the middle, and along the course.
  expect(vertex).toContain("vMirrorRoad = vec2(mirrorAlong.z - dot(from, vec2(-mirrorAlong.y, mirrorAlong.x)), mirrorAlong.w + dot(from, mirrorAlong.xy));");
  expect(vertex).toContain("vMirrorHigh = -deep;");
  for (const line of ["#include <defaultnormal_vertex>", "#include <project_vertex>"]) expect(vertex.split(line).length).toBe(2);

  const fragment = shader.fragmentShader;
  expect(fragment.startsWith("uniform float mirrorShare; uniform vec2 mirrorRain;\nvarying float vMirrorHigh; varying vec2 vMirrorRoad; varying float vMirrorDrop;\n" + pools("mirror") + drops("mirror"))).toBe(true);
  // The rain's rings stir the picture as they stir the sky in the pool: the road's own rings (#518).
  // Nothing on a dry road; more in a pool than between the pools; fading from the wheels up.
  // To nothing at the shoulders, and in streaks along the road as rain breaks a pool's face.
  const seen =
    "diffuseColor.a *= mirrorShare * mix(0.08, 0.42, mirrorPool(vMirrorRoad)) * mix(1.0, 0.00, smoothstep(0.0, 1.3, vMirrorHigh))" +
    " * (1.0 - 0.6 * min(1.0, abs(mirrorDrops(vec2(vMirrorRoad.x, vMirrorDrop), mirrorRain).x)))" +
    " * mix(0.45, 1.0, mirrorNoise(vMirrorRoad * vec2(11.0, 3.0)))" +
    // On the asphalt, 6 m wide, and not on the verge beside it.
    " * step(0.0, vMirrorRoad.x) * step(vMirrorRoad.x, 6.0);";
  expect(fragment.indexOf(seen)).toBeGreaterThan(fragment.indexOf("void main()"));
  expect(fragment.indexOf(seen)).toBeLessThan(fragment.indexOf("#include <opaque_fragment>"));
  expect(fragment.split("#include <opaque_fragment>").length).toBe(2);
  expect(fragment).toContain("#include <fog_fragment>");
});

it("makes a model of the rider the road's picture of them: every material once, and no shadow (#468)", () => {
  const told = mirrorTold();
  const model = riderModel();
  const meshes: Mesh[] = [];
  model.group.traverse((part) => {
    if (part instanceof Mesh) meshes.push(part);
  });
  const materials = new Set(meshes.map((m) => m.material as MeshLambertMaterial));
  // The figure draws many shapes with a few materials.
  expect(meshes.length).toBeGreaterThan(materials.size);
  expect(meshes.every((m) => m.castShadow)).toBe(true);
  const hooks = new Map([...materials].map((m) => [m, m.onBeforeCompile]));
  expect(mirrored(model, told)).toBe(model);
  let parts = 0;
  model.group.traverse((part) => {
    parts++;
    expect(part.castShadow).toBe(false);
  });
  expect(parts).toBeGreaterThan(meshes.length);
  // After the road it lies on, and before what falls about the eye.
  expect(meshes.every((m) => m.renderOrder === 1)).toBe(true);
  expect(model.group.renderOrder).toBe(0);
  for (const material of materials) {
    expect([material.stencilWrite, material.depthWrite, material.customProgramCacheKey()]).toEqual([true, false, "mirror"]);
    expect(material.onBeforeCompile).not.toBe(hooks.get(material));
  }
  // Each material is made a mirror once: two shapes of one material share one shader.
  const shared = meshes.filter((m) => m.material === meshes[0].material);
  expect(shared.length).toBeGreaterThan(1);
  model.dispose();
});

it("lays the picture under the rider every frame while the road is wet, and hides it on a dry road (#468)", () => {
  const road = roadOf([[0, 0, 100], [400, 0, 140]]);
  const told = mirrorTold();
  const glass = new Group();
  glass.matrixAutoUpdate = false;
  const bike = new Group();
  bike.rotation.order = "YXZ";
  const at = 200;
  const lane = 1.5;
  const place = placeAt(road, at);
  place.z += lane;
  bike.position.set(place.x, place.y, place.z);
  bike.rotation.set(Math.atan(0.1), -Math.PI / 2, 0.2);

  // Dry: not drawn, and nothing worked out.
  glass.matrixWorldNeedsUpdate = false;
  layMirror(glass, told, bike, road, at, place, 0);
  expect(glass.visible).toBe(false);
  expect(told.mirrorShare.value).toBe(0);
  expect(told.mirrorPoint.value.toArray()).toEqual([0, 0, 0]);
  expect(glass.matrix.equals(new Matrix4())).toBe(true);
  expect(glass.matrixWorldNeedsUpdate).toBe(false);

  // Damp, as under snow: water does not stand on the road, and it mirrors no rider.
  expect([mirrorShare(0), mirrorShare(0.35), mirrorShare(0.5)]).toEqual([0, 0, 0]);
  expect(mirrorShare(0.75)).toBeCloseTo(0.5, 9);
  expect(mirrorShare(1)).toBe(1);
  // Snow along the road (#478) takes its share of the water that stands, as it does of the road's pools: a wet
  // road half under snow mirrors half; a damp one nothing, whatever snow lies.
  expect([mirrorShare(1, 0), mirrorShare(1, 0.5), mirrorShare(1, 1), mirrorShare(0.75, 0.5), mirrorShare(0.5, 0)]).toEqual([1, 0.5, 0, 0.25, 0]);
  expect(mirrorShare(1, 0.375)).toBeCloseTo(0.84375, 9);
  layMirror(glass, told, bike, road, at, place, 1, 1);
  expect([glass.visible, glass.matrixWorldNeedsUpdate]).toEqual([false, false]);
  layMirror(glass, told, bike, road, at, place, 0.5);
  expect([glass.visible, glass.matrixWorldNeedsUpdate]).toEqual([false, false]);

  // No rain until told of one.
  expect(told.mirrorRain.value.toArray()).toEqual([0, 0]);
  layMirror(glass, told, bike, road, at, place, 0.8);
  expect(told.mirrorRain.value.toArray()).toEqual([0, 0]);
  // The rain that lands and its clock are the road's (#518).
  layMirror(glass, told, bike, road, at, place, 0.8, 0, 0.5, 12.25);
  expect(told.mirrorRain.value.toArray()).toEqual([0.5, 12.25]);
  layMirror(glass, told, bike, road, at, place, 0.8);
  expect(glass.visible).toBe(true);
  expect(glass.matrixWorldNeedsUpdate).toBe(true);
  // The shader is told the road under the rider, its normal, the asphalt's metres there, and how wet.
  expect(told.mirrorShare.value).toBeCloseTo(0.6, 9);
  expect(told.mirrorPoint.value.toArray()).toEqual([place.x, place.y, place.z]);
  expect(told.mirrorUp.value.distanceTo(roadUp(road, at))).toBe(0);
  expect(told.mirrorAlong.value.equals(asphaltAt(road, at, place.x, place.z))).toBe(true);
  // The same place within the road's pattern of 13 m, for the rain's drops (#518).
  expect(told.mirrorTurn.value).toBeCloseTo(told.mirrorAlong.value.w % 13, 9);
  expect(told.mirrorTurn.value).toBeLessThan(13);
  told.mirrorAlong.value.toArray().forEach((v, i) => expect(v).toBeCloseTo([1, 0, 1.5, at][i], 4));

  // The wheels' place on the road is the picture's too; the rider's head is as far under the road as it is over it.
  const up = told.mirrorUp.value;
  const point = told.mirrorPoint.value;
  bike.updateMatrix();
  const wheels = new Vector3(0, 0, 0);
  expect(wheels.clone().applyMatrix4(glass.matrix).distanceTo(wheels.clone().applyMatrix4(bike.matrix))).toBeLessThan(1e-6);
  const head = new Vector3(0, 1.7, -0.4);
  const real = head.clone().applyMatrix4(bike.matrix);
  const picture = head.clone().applyMatrix4(glass.matrix);
  expect(real.clone().sub(point).dot(up)).toBeGreaterThan(1.5);
  expect(picture.clone().sub(point).dot(up)).toBeCloseTo(-real.clone().sub(point).dot(up), 6);
  // Along the road and across it they are at one place: the picture hangs under the rider, not under the horizontal.
  const along = (v: Vector3) => v.clone().sub(point).addScaledVector(up, -v.clone().sub(point).dot(up));
  expect(along(picture).distanceTo(along(real))).toBeLessThan(1e-6);
  expect(Math.abs(picture.x - real.x)).toBeGreaterThan(0.2);

  // The rider has moved and leans the other way: the picture is laid anew, from the rider as they are now.
  bike.position.x += 5;
  bike.rotation.z = -0.3;
  const moved = { ...place, x: place.x + 5 };
  layMirror(glass, told, bike, road, at + 5, moved, 1);
  // The place within the road's pattern is this frame's, not the last one's (#518).
  expect(told.mirrorTurn.value).toBeCloseTo(told.mirrorAlong.value.w % 13, 9);
  expect(told.mirrorShare.value).toBe(1);
  expect(wheels.clone().applyMatrix4(glass.matrix).x).toBeCloseTo(place.x + 5, 6);
  // Dry again: hidden, what it was told last is left.
  layMirror(glass, told, bike, road, at + 5, moved, 0);
  expect(glass.visible).toBe(false);
  expect(told.mirrorShare.value).toBe(1);
});

it("reads the pools of the asphalt that is seen: the road's own, or the earlier pass's the road lies on (#468)", () => {
  // East along z = 0. The asphalt's metres run with the road, from its right edge: the south one.
  const road = roadOf([[0, 0, 100], [400, 0, 100]]);
  const near = (got: Vector4, want: number[], digits = 4) => got.toArray().forEach((v, i) => expect([i, Math.abs(v - want[i]) < 10 ** -digits]).toEqual([i, true]));
  near(asphaltAt(road, 200, 200, 1.5), [1, 0, 1.5, 200]);
  near(asphaltAt(road, 200, 200, -2), [1, 0, 5, 200]);
  // A place off the rider's own: 2 m on and 1 m nearer the edge.
  near(asphaltAt(road, 200, 202, 2.5), [1, 0, 0.5, 202]);
  const into = new Vector4();
  expect(asphaltAt(road, 200, 200, 1.5, into)).toBe(into);
  // Before the road and past its end, the road's first and last metres.
  near(asphaltAt(road, -50, 0, 1.5), [1, 0, 1.5, 0]);
  expect(asphaltAt(road, 9000, 400, 1.5).w).toBeCloseTo((road.n - 1) * 5, 3);
  // North-east, and then a turn: across the asphalt and along it are told by the road's way there, whatever it is.
  const turn = roadOf([[0, 0, 100], [200, -200, 100], [200, -500, 100]]);
  const slant = placeAt(turn, 150);
  expect([slant.fx, slant.fz].map((v) => Math.round(v * 1000) / 1000)).toEqual([0.707, -0.707]);
  // Right of north-east is south-east.
  near(asphaltAt(turn, 150, slant.x + 1.5 * 0.7071, slant.z + 1.5 * 0.7071), [0.7071, -0.7071, 1.5, 150], 3);
  near(asphaltAt(turn, 150, slant.x - 2 * 0.7071 + 0.7071, slant.z - 2 * 0.7071 - 0.7071), [0.7071, -0.7071, 5, 151], 3);
  const north = placeAt(turn, 500);
  near(asphaltAt(turn, 500, north.x + 1.5, north.z), [0, -1, 1.5, 500], 3);
  // A stretch of a longer course: its asphalt's metres begin where it does, and the place is read at its own station.
  const part = layRoad(course([[0, 0, 100], [200, -200, 100], [200, -500, 100]]).map((p) => ({ ...p, distance_m: p.distance_m + 1000 })), f);
  expect(part.start).toBe(1000);
  near(asphaltAt(part, 1150, slant.x + 1.5 * 0.7071, slant.z + 1.5 * 0.7071), [0.7071, -0.7071, 1.5, 150], 3);

  // Out east and back west on the same road: the way back lies on the way out's line, and has no asphalt there.
  const back = roadOf([[0, 0, 100], [600, 0, 100], [604, 2, 100], [600, 4, 100], [0, 4, 100]]);
  const out = placeAt(back, 300);
  near(asphaltAt(back, 300, out.x, out.z + 1.5), [1, 0, 1.5, 300], 2);
  let home = 0;
  for (let i = back.n - 1; i > 0 && home === 0; i--) if (back.joined[i] === 1 && Math.abs(back.x[i] - 300) < 3) home = i * 5 + 1;
  expect(home).toBeGreaterThan(800);
  const here = placeAt(back, home);
  expect([here.fx, Math.abs(here.z)].map((v) => Math.round(v * 10) / 10)).toEqual([-1, 0]);
  // The rider keeps right going west: north of the line. The asphalt is the way out's, and runs east: the
  // rider is in its left lane, at the metres of the way out there.
  near(asphaltAt(back, home, here.x, here.z - 1.5), [1, 0, 4.5, here.x], 1);
  // One place on the asphalt has one pool, whichever way it is passed.
  const there = asphaltAt(back, 300, 300, 1);
  const again = asphaltAt(back, home, 300, 1);
  expect(Math.abs(there.z - again.z)).toBeLessThan(0.1);
  expect(Math.abs(there.w - again.w)).toBeLessThan(0.1);

  // Where the way back is only coming to the line, its own asphalt is still what is seen.
  let coming = 0;
  for (let i = 1; i < back.n - 1 && coming === 0; i++) if (back.joined[i] > 0 && back.joined[i] < 0.25) coming = i;
  expect(coming).toBeGreaterThan(120);
  const ramp = placeAt(back, coming * 5 + 1);
  const own = asphaltAt(back, coming * 5 + 1, ramp.x, ramp.z);
  expect(own.x).toBeLessThan(-0.9);
  expect(own.z).toBeCloseTo(3, 3);
  expect(own.w).toBeCloseTo(coming * 5 + 1, 3);
  // A station on is far enough on the line: the earlier pass's.
  let under = 0;
  for (let i = coming; i < back.n - 1 && under === 0; i++) if (back.joined[i] >= 0.25 && back.joined[i + 1] >= 0.25) under = i;
  const sunk = placeAt(back, under * 5 + 1);
  expect(asphaltAt(back, under * 5 + 1, sunk.x, sunk.z).x).toBeGreaterThan(0.9);

  // The way back recorded on its own right side, north of the way out: coming to the line the rider is on
  // the road's own asphalt until they are on the way out's. Never off both: the picture is not lost.
  const right = roadOf([[0, 0, 100], [600, 0, 100], [606, -4, 100], [600, -9, 100], [0, -9, 100]]);
  let ramped = 0;
  let kept = 0;
  for (let i = 125; i < right.n - 1; i++) {
    const at = placeAt(right, i * 5 + 1);
    const got = asphaltAt(right, i * 5 + 1, at.x - at.fz * 1.5, at.z + at.fx * 1.5);
    expect([i, got.z >= 0 && got.z <= 6]).toEqual([i, true]);
    if (right.joined[i] >= 0.25 && right.joined[i] < 1) {
      ramped++;
      // Its own while the way out's is not reached: in its own right lane, its metres running west.
      if (got.x < 0) {
        kept++;
        expect(got.z).toBeCloseTo(1.5, 3);
        expect(got.w).toBeCloseTo(i * 5 + 1, 3);
      }
    }
  }
  expect(ramped).toBeGreaterThan(2);
  expect(kept).toBeGreaterThan(0);
  expect(kept).toBeLessThan(ramped);
  // And recorded on its left side, 9 m south of the way out, or 12 m: the rider comes to the way out's asphalt
  // from beyond its other edge.
  for (const aside of [9, 12]) {
    const left = roadOf([[0, 0, 100], [600, 0, 100], [606, aside / 2, 100], [600, aside, 100], [0, aside, 100]]);
    let own = 0;
    for (let i = 125; i < left.n - 1; i++) {
      const at = placeAt(left, i * 5 + 1);
      const got = asphaltAt(left, i * 5 + 1, at.x - at.fz * 1.5, at.z + at.fx * 1.5);
      expect([aside, i, got.z >= 0 && got.z <= 6]).toEqual([aside, i, true]);
      if (left.joined[i] >= 0.25 && got.x < 0) own++;
    }
    expect(own).toBeGreaterThan(0);
  }

  // A third pass, east again: the asphalt of the first, whichever pass it was found along.
  const thrice = roadOf([[0, 0, 100], [600, 0, 100], [604, 2, 100], [600, 4, 100], [0, 4, 100], [-4, 6, 100], [0, 8, 100], [600, 8, 100]]);
  let third = 0;
  for (let i = thrice.n - 1; i > 0 && third === 0; i--) if (thrice.joined[i] === 1 && Math.abs(thrice.x[i] - 300) < 3) third = i * 5 + 1;
  expect(third).toBeGreaterThan(1500);
  const last = placeAt(thrice, third);
  near(asphaltAt(thrice, third, last.x, last.z + 1.5), [1, 0, 1.5, last.x], 1);

  // A fourth pass, west again, found along a pass that itself lies on the first: pass by pass to the first's asphalt.
  const four = roadOf([[0, 0, 100], [600, 0, 100], [604, 2, 100], [600, 4, 100], [0, 4, 100], [-4, 6, 100], [0, 8, 100], [600, 8, 100], [604, 10, 100], [600, 12, 100], [0, 12, 100]]);
  let fourth = 0;
  for (let i = four.n - 1; i > 0 && fourth === 0; i--) if (four.joined[i] === 1 && Math.abs(four.x[i] - 300) < 3) fourth = i;
  expect(fourth).toBeGreaterThan(420);
  expect(four.joined[Math.floor(four.twin[fourth])]).toBe(1);
  const west = placeAt(four, fourth * 5 + 1);
  expect(Math.round(west.fx)).toBe(-1);
  near(asphaltAt(four, fourth * 5 + 1, west.x, west.z - 1.5), [1, 0, 4.5, west.x], 1);
});
