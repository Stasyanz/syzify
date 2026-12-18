import type { Rgb } from "./style";

/** Where the sun stands, radians: `azimuth` from north, clockwise (east is
 * π/2); `elevation` over the horizon, negative under it. */
export interface SunPlace {
  azimuth: number;
  elevation: number;
}

const RAD = Math.PI / 180;
const DAY_MS = 86_400_000;
/** Noon of 1 January 2000, UTC: the epoch the sun's elements are counted from. */
const J2000_MS = Date.UTC(2000, 0, 1, 12);

/** The sun over (`lat`, `lon`), degrees, at `date`. The Astronomical
 * Almanac's low-precision formulae: good to a hundredth of a degree between
 * 1950 and 2050, and no package is needed for that (#438). The air's bending
 * of the light near the horizon is not counted: half a degree there. */
export function sunAt(date: Date, lat: number, lon: number): SunPlace {
  const n = (date.getTime() - J2000_MS) / DAY_MS;
  // The sun's mean longitude and mean anomaly, then its place on the ecliptic.
  const g = (357.528 + 0.9856003 * n) * RAD;
  const ecliptic = (280.46 + 0.9856474 * n + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const tilt = (23.439 - 0.0000004 * n) * RAD;
  const ascension = Math.atan2(Math.cos(tilt) * Math.sin(ecliptic), Math.cos(ecliptic));
  const declination = Math.asin(Math.sin(tilt) * Math.sin(ecliptic));
  // The sidereal time at Greenwich, hours, then the sun's hour angle here.
  const sidereal = (18.697374558 + 24.06570982441908 * n) * 15 * RAD;
  const hour = sidereal + lon * RAD - ascension;
  const phi = lat * RAD;
  return {
    elevation: Math.asin(Math.sin(phi) * Math.sin(declination) + Math.cos(phi) * Math.cos(declination) * Math.cos(hour)),
    azimuth: (Math.atan2(-Math.sin(hour), Math.tan(declination) * Math.cos(phi) - Math.sin(phi) * Math.cos(hour)) + 2 * Math.PI) % (2 * Math.PI),
  };
}

/** The direction to a place in the sky, in the world's frame: east, up,
 * south. North is −z there. */
export function skyward({ azimuth, elevation }: SunPlace): Rgb {
  return [Math.sin(azimuth) * Math.cos(elevation), Math.sin(elevation), -Math.cos(azimuth) * Math.cos(elevation)];
}

/** The time of day a rider may pick: the real one, or one of four of the
 * course's own day. */
export type Daytime = "now" | "morning" | "noon" | "sunset" | "night";

/** A picked morning has the sun this high, radians, and rising; a sunset,
 * this high and setting. */
const MORNING = 16 * RAD;
const SUNSET = 2.5 * RAD;
const MINUTE_MS = 60_000;

/** The moment of `daytime` on the day of `now` over (`lat`, `lon`): the sun's
 * own day there, from one midnight by the sun to the next. Noon is the sun
 * at its highest and night at its lowest; morning and sunset are the minutes
 * before and after noon at which it stands nearest their heights, so that a
 * polar day or night still gives an answer: the nearest there is. */
export function whenFor(daytime: Daytime, now: Date, lat: number, lon: number): Date {
  if (daytime === "now") return now;
  // The day by the sun: midnight there is `lon / 15` hours off Greenwich's.
  const shift = (lon / 15) * 3_600_000;
  const midnight = Math.floor((now.getTime() + shift) / DAY_MS) * DAY_MS - shift;
  const heights: number[] = [];
  let noon = 0;
  let night = 0;
  for (let m = 0; m < 1440; m++) {
    heights.push(sunAt(new Date(midnight + m * MINUTE_MS), lat, lon).elevation);
    if (heights[m] > heights[noon]) noon = m;
    if (heights[m] < heights[night]) night = m;
  }
  let minute = daytime === "noon" ? noon : night;
  if (daytime === "morning" || daytime === "sunset") {
    const want = daytime === "morning" ? MORNING : SUNSET;
    const [from, to] = daytime === "morning" ? [0, noon] : [noon, 1439];
    minute = noon;
    for (let m = from; m <= to; m++) if (Math.abs(heights[m] - want) < Math.abs(heights[minute] - want)) minute = m;
  }
  return new Date(midnight + minute * MINUTE_MS);
}
