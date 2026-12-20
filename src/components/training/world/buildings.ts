import { BufferAttribute, BufferGeometry, MeshLambertMaterial, Vector3, type Plane } from "three";
import { hash2 } from "./geo";
import type { Building } from "./places";
import { NATURAL, type BuildingLook, type Rgb } from "./style";

// The buildings of the map that no house of the style fits, by rule (#436,
// #483): walls on each one's outline, floors of windows along them, a
// coping, a flat top. Where they stand and how high is the map's; what a
// house of the region looks like is a style's (#437).
//
// The windows are not shapes: a wall's corners say where along it and how
// high a place is, in windows and in floors (`pane`), and the blocks'
// material draws a window in every cell of that grid. A town of long
// houses costs the triangles of its walls, however many windows it has.

/** A building's walls go this far into the ground under its lowest corner,
 * metres: on a slope no daylight shows under it. */
const FOOTING = 1.5;

/** A building taller than this has a flat grey roof, not a tiled one, metres;
 * and so has one larger than this, m²: a hall. */
const TALL = 14;
const HALL = 600;

/** A floor is about this high, and a window with the wall beside it about this wide, metres. */
export const FLOOR = 3;
export const BAY = 3.2;
/** No window on a wall shorter than this, metres. */
const BLIND = 2.4;
/** The top of a wall is its coping, this high, metres: a lighter band with no windows in it. */
export const COPING = 0.4;

/** How many floors a building of a height has. */
export const floorsOf = (height: number) => Math.max(1, Math.round(height / FLOOR));

/** Twice the area of an outline (x and z in turn): below zero it runs
 * counter-clockwise seen from above, z being south. */
export function outlineArea(ring: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0, n = ring.length; i < n; i += 2) {
    const j = (i + 2) % n;
    sum += ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
  }
  return sum;
}

/** The triangles that fill an outline that runs counter-clockwise seen from
 * above: corner numbers, three to a triangle, each facing up. Ears are cut
 * one by one; an outline that crosses itself is closed as a fan. */
export function triangulate(ring: ArrayLike<number>): number[] {
  const left: number[] = [];
  for (let i = 0; i < ring.length / 2; i++) left.push(i);
  const out: number[] = [];
  const cross = (a: number, b: number, c: number) => (ring[b * 2] - ring[a * 2]) * (ring[c * 2 + 1] - ring[b * 2 + 1]) - (ring[b * 2 + 1] - ring[a * 2 + 1]) * (ring[c * 2] - ring[b * 2]);
  while (left.length > 3) {
    let cut = -1;
    for (let i = 0; i < left.length && cut < 0; i++) {
      const a = left[(i + left.length - 1) % left.length];
      const b = left[i];
      const c = left[(i + 1) % left.length];
      // A corner that turns the outline's own way, with no other corner in it.
      if (cross(a, b, c) >= 0) continue;
      let clear = true;
      for (const p of left) {
        if (p === a || p === b || p === c) continue;
        if (cross(a, b, p) <= 0 && cross(b, c, p) <= 0 && cross(c, a, p) <= 0) {
          clear = false;
          break;
        }
      }
      if (clear) cut = i;
    }
    if (cut < 0) break;
    out.push(left[(cut + left.length - 1) % left.length], left[cut], left[(cut + 1) % left.length]);
    left.splice(cut, 1);
  }
  for (let i = 1; i + 1 < left.length; i++) out.push(left[0], left[i], left[i + 1]);
  return out;
}

/** The blocks of `buildings` as one shape, each standing on the ground
 * that `height` tells: its top level, over its highest corner. Coloured as
 * the style's `look` says. A corner's `pane` is its place among the
 * windows: how many windows along its wall, how many floors up from the
 * building's floor (below nought in the footing), and the wall's own
 * number for which of its windows are lit, below nought where there are
 * none: a roof, a coping, a wall too short for one. */
export function buildingBlocks(buildings: Building[], height: (x: number, z: number) => number, look: BuildingLook = NATURAL.buildings): BufferGeometry {
  const position: number[] = [];
  const color: number[] = [];
  const pane: number[] = [];
  const index: number[] = [];
  for (const building of buildings) {
    // Counter-clockwise seen from above, whichever way the map drew it.
    const ring = outlineArea(building.ring) < 0 ? building.ring : turned(building.ring);
    const corners = ring.length / 2;
    let low = Infinity;
    let high = -Infinity;
    for (let i = 0; i < corners; i++) {
      const y = height(ring[i * 2], ring[i * 2 + 1]);
      low = Math.min(low, y);
      high = Math.max(high, y);
    }
    const foot = low - FOOTING;
    const top = high + building.height;
    const pick = hash2(Math.round(ring[0]), Math.round(ring[1]));
    const wall = look.walls[Math.floor(pick * look.walls.length)];
    const roof = building.height > TALL || -outlineArea(ring) / 2 > HALL ? look.roofHigh : look.roofLow;
    const floors = building.floors ?? floorsOf(building.height);
    // The coping is the top of the wall; under it the floors share what is left.
    const eaves = top - Math.min(COPING, building.height / 4);
    const floor = (eaves - high) / floors;
    // Every wall has corners of its own, so that it is lit as a flat face.
    for (let i = 0; i < corners; i++) {
      const j = (i + 1) % corners;
      const long = Math.hypot(ring[j * 2] - ring[i * 2], ring[j * 2 + 1] - ring[i * 2 + 1]);
      const bays = long < BLIND ? 0 : Math.round(long / BAY);
      const lit = bays > 0 ? hash2(Math.round(ring[i * 2] * 2) + i, Math.round(ring[i * 2 + 1] * 2)) * 16 : -1;
      const at = position.length / 3;
      position.push(ring[i * 2], foot, ring[i * 2 + 1], ring[i * 2], eaves, ring[i * 2 + 1], ring[j * 2], eaves, ring[j * 2 + 1], ring[j * 2], foot, ring[j * 2 + 1]);
      // Darker toward the ground, as a wall under its eaves is.
      color.push(...shade(wall, 0.82), ...wall, ...wall, ...shade(wall, 0.82));
      pane.push(0, (foot - high) / floor, lit, 0, floors, lit, bays, floors, lit, bays, (foot - high) / floor, lit);
      // Seen from outside the next corner is to the right: bottom, bottom, top.
      index.push(at, at + 3, at + 2, at, at + 2, at + 1);
      // The coping over it.
      position.push(ring[i * 2], eaves, ring[i * 2 + 1], ring[i * 2], top, ring[i * 2 + 1], ring[j * 2], top, ring[j * 2 + 1], ring[j * 2], eaves, ring[j * 2 + 1]);
      for (let k = 0; k < 4; k++) {
        color.push(...shade(wall, 1.1));
        pane.push(0, -1, -1);
      }
      index.push(at + 4, at + 7, at + 6, at + 4, at + 6, at + 5);
    }
    const at = position.length / 3;
    for (let i = 0; i < corners; i++) {
      position.push(ring[i * 2], top, ring[i * 2 + 1]);
      color.push(...roof);
      pane.push(0, -1, -1);
    }
    for (const corner of triangulate(ring)) index.push(at + corner);
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(position), 3));
  g.setAttribute("color", new BufferAttribute(new Float32Array(color), 3));
  g.setAttribute("pane", new BufferAttribute(new Float32Array(pane), 3));
  g.setIndex(index);
  g.computeVertexNormals();
  return g;
}

const shade = (c: Rgb, by: number): Rgb => [c[0] * by, c[1] * by, c[2] * by];

/** A window fills this much of its cell, across and up: from, to. */
const ACROSS = [0.22, 0.78];
const UP = [0.3, 0.8];
/** How many colours of light a style's windows may have. */
export const LIGHTS = 4;

/** What the blocks' material is told as the day goes. */
export interface Panes {
  /** How much of the night there is, 0…1: so much the lit windows shine. */
  night: { value: number };
}

/** The blocks' material: the walls' colours from their corners, and a
 * window in every cell of the walls' `pane` (#483): glass by day, and at
 * night the style's share of them alight, each in one of its lights,
 * `glow` times over. Far away, where a window is smaller than a dot of
 * the screen, a wall is the mean of its windows and what is between, and
 * its light the mean of the lights. */
export function blockMaterial(look: BuildingLook = NATURAL.buildings, glow = 1, clippingPlanes: Plane[] = []): MeshLambertMaterial {
  const material = new MeshLambertMaterial({ vertexColors: true, clippingPlanes });
  const lights = Array.from({ length: LIGHTS }, (_, i) => new Vector3(...look.windows.lit[i % look.windows.lit.length]).multiplyScalar(glow));
  // Far away a wall's lit windows are one light: the mean of the style's.
  const mean = lights.reduce((sum, light) => sum.addScaledVector(light, 1 / LIGHTS), new Vector3());
  const told = { night: { value: 0 }, paneGlass: { value: new Vector3(...look.windows.glass) }, paneLights: { value: lights }, paneMean: { value: mean }, paneShare: { value: look.windows.share } };
  material.userData.panes = told satisfies Panes;
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, { paneNight: told.night, paneGlass: told.paneGlass, paneLights: told.paneLights, paneMean: told.paneMean, paneShare: told.paneShare });
    shader.vertexShader = `attribute vec3 pane; varying vec3 vPane;\n${shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\nvPane = pane;")}`;
    shader.fragmentShader = `uniform float paneNight; uniform vec3 paneGlass; uniform vec3 paneLights[${LIGHTS}]; uniform vec3 paneMean; uniform float paneShare; varying vec3 vPane;
float paneHash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
${shader.fragmentShader.replace(
  "#include <color_fragment>",
  `#include <color_fragment>
{
  vec2 cell = fract(vPane.xy);
  vec2 dot_ = max(fwidth(vPane.xy), vec2(1e-4));
  vec2 lo = vec2(${ACROSS[0]}, ${UP[0]});
  vec2 hi = vec2(${ACROSS[1]}, ${UP[1]});
  vec2 within = smoothstep(lo - dot_, lo + dot_, cell) * (1.0 - smoothstep(hi - dot_, hi + dot_, cell));
  float walled = step(0.0, vPane.z) * step(0.0, vPane.y);
  float small = smoothstep(0.3, 0.8, max(dot_.x, dot_.y));
  float mean = ${((ACROSS[1] - ACROSS[0]) * (UP[1] - UP[0])).toFixed(4)};
  float open = walled * mix(within.x * within.y, mean, small);
  vec2 which = floor(vPane.xy) + vPane.z;
  float alight = paneNight * mix(step(paneHash(which), paneShare), paneShare, small);
  vec3 light = mix(paneLights[int(mod(floor(paneHash(which + 7.0) * ${LIGHTS}.0), ${LIGHTS}.0))], paneMean, small);
  diffuseColor.rgb = mix(diffuseColor.rgb, paneGlass, open * (1.0 - alight));
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.0), open * alight);
  totalEmissiveRadiance += light * open * alight;
}`,
)}`;
  };
  // A program of its own: not the one a plain material of the same kind has.
  material.customProgramCacheKey = () => "block";
  return material;
}

/** The same outline, run the other way. */
function turned(ring: ArrayLike<number>): Float32Array {
  const out = new Float32Array(ring.length);
  for (let i = 0, n = ring.length / 2; i < n; i++) {
    out[i * 2] = ring[(n - 1 - i) * 2];
    out[i * 2 + 1] = ring[(n - 1 - i) * 2 + 1];
  }
  return out;
}
