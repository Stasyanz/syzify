import { AdditiveBlending, BufferAttribute, BufferGeometry, Color, LineSegments, NormalBlending, Points, ShaderMaterial, Vector3 } from "three";
import type { Daylight } from "./daylight";
import type { Fall, Style } from "./style";

/** The weather a rider picks (#439). Clear is the style as it is. */
export type Weather = "clear" | "cloudy" | "fog" | "rain" | "snow";

/** The world's air at one moment: its light, the clouds over it, how far
 * one sees, whether the sun is strong enough to cast shadows, and how
 * brightly what falls is seen, 0…1. */
export interface Air {
  day: Daylight;
  clouds: { cover: number; lit: Color; shade: Color };
  fog: { near: number; far: number };
  shadows: boolean;
  fallLight: number;
  /** How wet the road is, 0…1. */
  wet: number;
  /** How much of the rain lands on the road, 0…1: none of a snow, all of a downpour (#518). */
  drops: number;
}

/** Under this much of the sun's light left nothing casts a shadow: a fog, a
 * rain. Pale shadows under a sky all cloud are no weather's; and the
 * shadows' own drawing, every frame, is saved. */
const SHADOWS_FROM = 0.2;
/** Rain and snow have no light of their own: at night they are this much
 * of what they are by day, and what is seen of them is a lamp's doing. */
const FALL_BY_NIGHT = 0.12;
/** Rain that falls this thick or thicker, drops in the air about the eye, lands on the road as thick as rain
 * does (#518); a thinner rain lands that much thinner. */
export const DOWNPOUR = 5000;

const LUMA: [number, number, number] = [0.2126, 0.7152, 0.0722];
/** A colour so far on its way to the grey as bright as itself. */
function greyed(color: Color, share: number): Color {
  const grey = color.r * LUMA[0] + color.g * LUMA[1] + color.b * LUMA[2];
  return new Color(color.r + (grey - color.r) * share, color.g + (grey - color.g) * share, color.b + (grey - color.b) * share);
}

/** The light of a moment, `day`, in a weather: under clouds the colours go
 * grey, the sun's light is taken away and some of it comes back from all
 * the sky, and the fog stands nearer. The clouds are as bright as the sky
 * they hang in: white by day, and at night no lighter than the night; in a
 * fog there is no telling them from it.
 * Clear, or a weather the style has not, is the day as it is. */
export function weathered(style: Style, day: Daylight, weather: Weather | undefined): Air {
  const look = weather && weather !== "clear" ? style.weather?.[weather] : undefined;
  const fallLight = 1 - (1 - FALL_BY_NIGHT) * day.night;
  if (!look) return { day, clouds: { cover: 0, lit: day.sky.horizon.clone(), shade: day.sky.horizon.clone() }, fog: style.fog, shadows: true, fallLight, wet: 0, drops: 0 };
  const veil = look.veil ?? 0;
  const horizon = greyed(day.sky.horizon, look.grey);
  const zenith = greyed(day.sky.zenith, look.grey).lerp(horizon, veil);
  // By day a cloud is lighter than the sky's edge, and darker underneath the more of them there are.
  const lit = horizon.clone().lerp(new Color(1, 1, 1), 0.6 * (1 - day.night) * (1 - look.dark)).lerp(horizon, veil);
  const shade = horizon.clone().multiplyScalar(1 - 0.45 * look.dark).lerp(zenith, 0.25).lerp(horizon, veil);
  return {
    day: {
      sky: { horizon, zenith, glow: greyed(day.sky.glow, look.grey), glowing: day.sky.glowing * (1 - look.clouds) },
      air: { sky: greyed(day.air.sky, look.grey), ground: greyed(day.air.ground, look.grey), strength: day.air.strength * look.air },
      sun: { color: greyed(day.sun.color, look.grey), strength: day.sun.strength * look.sun, from: day.sun.from, shown: day.sun.shown },
      sunAt: day.sunAt,
      exposure: day.exposure,
      night: day.night,
    },
    clouds: { cover: look.clouds, lit, shade },
    fog: look.fog ?? style.fog,
    shadows: look.sun >= SHADOWS_FROM,
    fallLight,
    wet: look.wet ?? 0,
    drops: look.fall?.kind === "rain" ? Math.min(1, look.fall.count / DOWNPOUR) : 0,
  };
}

/** What falls is drawn in a box about the eye this wide and deep, and this
 * high, metres; a drop that leaves it by one side comes in by the other. */
const BOX: [number, number, number] = [56, 36, 56];
/** How drops and flakes fall, m/s (east, up, south): rain a little aslant, snow slowly. */
const SPEED: Record<Fall["kind"], [number, number, number]> = { rain: [1.6, -11, 0.7], snow: [0.5, -1.3, 0.2] };
/** A raindrop is drawn as long as it falls in this time, seconds. */
const STREAK = 0.035;
/** A snowflake is this wide, metres. */
const FLAKE = 0.07;

const mod = (v: number, by: number) => ((v % by) + by) % by;

/** Rain or snow about the eye. */
export interface Falling {
  mesh: LineSegments | Points;
  /** Let it fall for `dt` seconds, about an eye at `eye`. */
  fall(eye: Vector3, dt: number): void;
  /** How brightly it is seen, 0…1: by day wholly, at night hardly. */
  light(share: number): void;
  dispose(): void;
}

/** A number from a seed, 0…1, and the seed's next: the same rain every time. */
function lottery(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const WRAP =
  "uniform vec3 shift; uniform vec3 box; uniform vec3 streak; attribute float end; varying float near;\n" +
  "vec3 placed() { vec3 p = mod(position + shift, box) - 0.5 * box + end * streak; near = 1.0 - smoothstep(0.32, 0.5, length(p.xz) / box.x); return p; }\n";

/** What falls in a weather: `fall.count` drops as short lines, or flakes as
 * points. They stand in the world and not before the eye: the box they are
 * drawn in goes with the eye, and where in it each is, is counted from where
 * the eye is, so that a rider goes through them. */
export function falling(fall: Fall, seed = 439): Falling {
  const rain = fall.kind === "rain";
  const next = lottery(seed);
  const each = rain ? 2 : 1;
  const position = new Float32Array(fall.count * each * 3);
  const end = new Float32Array(fall.count * each);
  for (let i = 0; i < fall.count; i++) {
    const at = [next() * BOX[0], next() * BOX[1], next() * BOX[2]];
    for (let k = 0; k < each; k++) {
      position.set(at, (i * each + k) * 3);
      end[i * each + k] = k;
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(position, 3));
  geometry.setAttribute("end", new BufferAttribute(end, 1));
  const speed = SPEED[fall.kind];
  const uniforms = {
    shift: { value: new Vector3() },
    box: { value: new Vector3(...BOX) },
    // A drop's other end is where it was a moment ago.
    streak: { value: rain ? new Vector3(-speed[0] * STREAK, -speed[1] * STREAK, -speed[2] * STREAK) : new Vector3() },
    color: { value: new Color(fall.color) },
    opacity: { value: fall.opacity },
    light: { value: 1 },
    // A flake's width in pixels at a metre's distance: the view's height tells it.
    scale: { value: 1 },
  };
  const material = new ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    fog: false,
    blending: rain ? AdditiveBlending : NormalBlending,
    vertexShader:
      WRAP +
      "uniform float scale;\nvoid main() { vec4 seen = modelViewMatrix * vec4(placed(), 1.0); gl_Position = projectionMatrix * seen; gl_PointSize = clamp(scale / -seen.z, 1.5, 9.0); }",
    fragmentShader:
      "uniform vec3 color; uniform float opacity; uniform float light; varying float near;\nvoid main() {\n" +
      (rain ? "" : "  if (length(gl_PointCoord - 0.5) > 0.5) discard;\n") +
      "  gl_FragColor = vec4(color * light, opacity * near);\n#include <tonemapping_fragment>\n#include <colorspace_fragment>\n}",
  });
  const mesh = rain ? new LineSegments(geometry, material) : new Points(geometry, material);
  // Its bounds are those of the box at the world's origin; it is wherever the eye is.
  mesh.frustumCulled = false;
  mesh.renderOrder = 2;
  const fallen = [0, 0, 0];
  return {
    mesh,
    fall(eye, dt) {
      for (let k = 0; k < 3; k++) fallen[k] = mod(fallen[k] + speed[k] * dt, BOX[k]);
      mesh.position.copy(eye);
      // Counted here and not in the shader: a course is kilometres long, and a shader's numbers are too short for it.
      uniforms.shift.value.set(mod(fallen[0] - eye.x, BOX[0]), mod(fallen[1] - eye.y, BOX[1]), mod(fallen[2] - eye.z, BOX[2]));
    },
    light(share) {
      uniforms.light.value = share;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

/** A flake's size for a view `height` pixels high whose camera sees `fov` degrees up and down. */
export const flakeScale = (height: number, fov: number) => (FLAKE * height) / (2 * Math.tan((fov * Math.PI) / 360));
