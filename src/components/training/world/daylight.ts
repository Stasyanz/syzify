import { Color } from "three";
import type { Phase, Rgb, Style } from "./style";
import { skyward, type SunPlace } from "./sun";

/** How the world is lit at one moment (#438). */
export interface Daylight {
  sky: { horizon: Color; zenith: Color; glow: Color; /** How much of the glow there is, 0…1. */ glowing: number };
  /** The light of the sky and of the ground. */
  air: { sky: Color; ground: Color; strength: number };
  /** The light that casts shadows, the sun's or the moon's: where it shines
   * from (east, up, south), a unit vector. */
  sun: { color: Color; strength: number; from: Rgb; /** How much of this light there is of what its hour gives, 0…1: none as the sun hands over to the moon. */ shown: number };
  /** Where the sun itself stands in the sky, for its glow: under the horizon too. */
  sunAt: Rgb;
  exposure: number;
  /** How much of the night there is, 0…1: the lamps are lit by it. */
  night: number;
}

const RAD = Math.PI / 180;
/** Full day from this height of the sun up, and none of it from that down. */
const DAY_FULL = 22 * RAD;
const DAY_NONE = 3 * RAD;
/** Full night from this height down (the end of civil twilight and a little), none from that up. */
const NIGHT_FULL = -9 * RAD;
const NIGHT_NONE = -1.5 * RAD;
/** The sun's light is not cast from lower than this: shadows would have no end. */
const LOWEST = 4 * RAD;
/** Under this height the light that casts shadows is the moon's, and around
 * it, within `HANDOVER`, the light dims to nothing: one light is two lamps. */
const MOON_UNDER = -4 * RAD;
const HANDOVER = 2.5 * RAD;
/** The moon stands this high, across the sky from where the sun went down. */
const MOON_HIGH = 48 * RAD;

const smooth = (from: number, to: number, v: number) => {
  const t = Math.min(1, Math.max(0, (v - from) / (to - from)));
  return t * t * (3 - 2 * t);
};

/** The style's light with the sun at `sun`: the day's, the low sun's and the
 * night's, mixed by its height. */
export function daylight(style: Style, sun: SunPlace): Daylight {
  const day = smooth(DAY_NONE, DAY_FULL, sun.elevation);
  const night = 1 - smooth(NIGHT_FULL, NIGHT_NONE, sun.elevation);
  const low = 1 - day - night;
  const { low: lowSun, night: dark } = style.times;
  const full: Phase = { sky: { ...style.sky, glow: style.sky.horizon }, light: style.light, exposure: style.post.exposure };
  const parts: [Phase, number][] = [[full, day], [lowSun, low], [dark, night]];
  const color = (pick: (phase: Phase) => string) => {
    const out = new Color(0, 0, 0);
    const one = new Color();
    for (const [phase, share] of parts) out.add(one.set(pick(phase)).multiplyScalar(share));
    return out;
  };
  const number = (pick: (phase: Phase) => number) => parts.reduce((sum, [phase, share]) => sum + pick(phase) * share, 0);
  const moon = sun.elevation < MOON_UNDER;
  const from = moon ? skyward({ azimuth: sun.azimuth + Math.PI, elevation: MOON_HIGH }) : skyward({ azimuth: sun.azimuth, elevation: Math.max(sun.elevation, LOWEST) });
  const handover = Math.min(1, Math.abs(sun.elevation - MOON_UNDER) / HANDOVER);
  return {
    sky: { horizon: color((p) => p.sky.horizon), zenith: color((p) => p.sky.zenith), glow: color((p) => p.sky.glow), glowing: low },
    air: { sky: color((p) => p.light.sky), ground: color((p) => p.light.ground), strength: number((p) => p.light.ambient) },
    sun: { color: color((p) => p.light.sun), strength: number((p) => p.light.sunStrength) * handover, from, shown: handover },
    sunAt: skyward(sun),
    exposure: number((p) => p.exposure),
    night,
  };
}

/** A colour as the picture's tone leaves it, at an exposure: what three.js
 * does to every lit thing and to the sky, done here to the one colour it
 * does not do it to. The fog is mixed in after the tone, so a fog of the
 * horizon's own colour is not the colour the sky is drawn in: by day the
 * two are a shade apart, at night the sky is far the darker, and the land
 * far away stands pale against it (#440). The fog given this is the sky's. */
export function toned(color: Color, tone: Style["post"]["tone"], exposure: number): Color {
  const [r, g, b] = [color.r, color.g, color.b];
  if (tone === "none") return new Color(r, g, b);
  const clamped = (v: number) => Math.min(1, Math.max(0, v));
  if (tone === "linear") return new Color(clamped(r * exposure), clamped(g * exposure), clamped(b * exposure));
  if (tone === "aces") {
    // three.js's ACESFilmicToneMapping: into the film's own colours, its curve, and back.
    const k = exposure / 0.6;
    const into = [
      0.59719 * r + 0.35458 * g + 0.04823 * b,
      0.076 * r + 0.90834 * g + 0.01566 * b,
      0.0284 * r + 0.13383 * g + 0.83777 * b,
    ].map((v) => v * k);
    const [x, y, z] = into.map((v) => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081));
    return new Color(clamped(1.60475 * x - 0.53108 * y - 0.07367 * z), clamped(-0.10208 * x + 1.10813 * y - 0.00605 * z), clamped(-0.00327 * x - 0.07276 * y + 1.07602 * z));
  }
  // three.js's NeutralToneMapping (Khronos PBR Neutral): the least of the three parts is taken from all, then the brightest is bent under 1.
  const lit = [r * exposure, g * exposure, b * exposure];
  const least = Math.min(...lit);
  const offset = least < 0.08 ? least - 6.25 * least * least : 0.04;
  const out = lit.map((v) => v - offset);
  const peak = Math.max(...out);
  const start = 0.8 - 0.04;
  if (peak < start) return new Color(out[0], out[1], out[2]);
  const d = 1 - start;
  const bent = 1 - (d * d) / (peak + d - start);
  const grey = 1 - 1 / (0.15 * (peak - bent) + 1);
  const [x, y, z] = out.map((v) => (v * bent) / peak).map((v) => v + (bent - v) * grey);
  return new Color(x, y, z);
}

