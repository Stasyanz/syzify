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
  sun: { color: Color; strength: number; from: Rgb };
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
    sun: { color: color((p) => p.light.sun), strength: number((p) => p.light.sunStrength) * handover, from },
    sunAt: skyward(sun),
    exposure: number((p) => p.exposure),
    night,
  };
}
