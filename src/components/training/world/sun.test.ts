import { expect, it } from "vitest";
import { skyward, sunAt, whenFor } from "./sun";

const DEG = 180 / Math.PI;
const at = (iso: string, lat: number, lon: number) => {
  const sun = sunAt(new Date(iso), lat, lon);
  return { azimuth: sun.azimuth * DEG, elevation: sun.elevation * DEG };
};
/** The minutes of a UTC day, each with the sun over a place. */
const day = (date: string, lat: number, lon: number) =>
  Array.from({ length: 1440 }, (_, m) => {
    const when = new Date(Date.parse(`${date}T00:00:00Z`) + m * 60_000);
    return { when, ...at(when.toISOString(), lat, lon) };
  });

it("puts the sun where the year puts it: the solstices and the equinox, seen from the poles", () => {
  // At a pole the sun's height is its declination: 23.44° at the solstices, 0 at an equinox.
  expect(at("2026-06-21T08:24:00Z", 90, 0).elevation).toBeCloseTo(23.44, 1);
  expect(at("2026-12-21T20:50:00Z", -90, 0).elevation).toBeCloseTo(23.44, 1);
  expect(at("2026-12-21T20:50:00Z", 90, 0).elevation).toBeCloseTo(-23.44, 1);
  expect(Math.abs(at("2026-03-20T14:46:00Z", 90, 0).elevation)).toBeLessThan(0.05);
});

it("puts the sun where the hour puts it: due south at Greenwich's noon, east in the morning, west in the evening", () => {
  const greenwich = day("2026-06-21", 51.4779, 0);
  const noon = greenwich.reduce((best, m) => (m.elevation > best.elevation ? m : best));
  // 90° − the latitude + the declination; and two minutes past twelve, by the equation of time.
  expect(noon.elevation).toBeCloseTo(90 - 51.4779 + 23.44, 1);
  expect(noon.azimuth).toBeGreaterThan(179);
  expect(noon.azimuth).toBeLessThan(181);
  expect(Math.abs(noon.when.getTime() - Date.parse("2026-06-21T12:02:00Z"))).toBeLessThanOrEqual(120_000);
  expect(at("2026-06-21T07:00:00Z", 51.4779, 0).azimuth).toBeGreaterThan(60);
  expect(at("2026-06-21T07:00:00Z", 51.4779, 0).azimuth).toBeLessThan(110);
  expect(at("2026-06-21T18:00:00Z", 51.4779, 0).azimuth).toBeGreaterThan(260);
  expect(at("2026-06-21T18:00:00Z", 51.4779, 0).azimuth).toBeLessThan(300);
  // South of the equator the noon sun stands in the north: azimuth 0, never negative.
  const sydney = day("2026-06-21", -33.87, 151.21);
  const high = sydney.reduce((best, m) => (m.elevation > best.elevation ? m : best));
  expect(high.elevation).toBeCloseTo(90 - 33.87 - 23.44, 1);
  expect(Math.min(high.azimuth, 360 - high.azimuth)).toBeLessThan(1);
  for (const m of sydney) expect(m.azimuth).toBeGreaterThanOrEqual(0);
});

it("puts the sun where the longitude puts it: it rises due east on the equator at an equinox, an hour later 15° to the west", () => {
  const rise = (lon: number) => day("2026-03-20", 0, lon).find((m, i, all) => i > 0 && all[i - 1].elevation < 0 && m.elevation >= 0)!;
  const here = rise(0);
  expect(here.azimuth).toBeCloseTo(90, 0);
  expect(rise(-15).when.getTime() - here.when.getTime()).toBe(3_600_000);
});

it("agrees with an ephemeris to a fiftieth of a degree", () => {
  // PyEphem, the geometric height, no refraction.
  const known: [string, number, number, number, number][] = [
    ["2026-06-21T03:00:00Z", -33.87, 151.2, 343.135, 30.759],
    ["2026-12-21T21:00:00Z", 64, -122.4, 191.952, 1.966],
    ["2045-04-15T15:00:00Z", 0, -74, 69.889, 59.468],
  ];
  for (const [when, lat, lon, azimuth, elevation] of known) {
    const sun = at(when, lat, lon);
    expect(Math.abs(sun.elevation - elevation)).toBeLessThan(0.02);
    expect(Math.abs(sun.azimuth - azimuth) * Math.cos(elevation / DEG)).toBeLessThan(0.02);
  }
});

it("turns a place in the sky into the world's east, up and south", () => {
  const rounded = (azimuth: number, elevation: number) => skyward({ azimuth: azimuth / DEG, elevation: elevation / DEG }).map((n) => Math.round(n * 1000) / 1000 + 0);
  expect(rounded(0, 0)).toEqual([0, 0, -1]);
  expect(rounded(90, 0)).toEqual([1, 0, 0]);
  expect(rounded(180, 0)).toEqual([0, 0, 1]);
  expect(rounded(270, 0)).toEqual([-1, 0, 0]);
  expect(rounded(123, 90)).toEqual([0, 1, 0]);
  expect(rounded(90, 30)).toEqual([0.866, 0.5, 0]);
  expect(rounded(0, -30)).toEqual([0, -0.5, -0.866]);
});

it("finds a picked time of day in the course's own day", () => {
  const now = new Date("2026-06-21T03:00:00Z");
  expect(whenFor("now", now, 45, 7)).toBe(now);
  const of = (daytime: "morning" | "noon" | "sunset" | "night", lat = 45, lon = 7, from = now) => {
    const when = whenFor(daytime, from, lat, lon);
    return { when, iso: when.toISOString(), ...at(when.toISOString(), lat, lon) };
  };
  // Noon by the sun at 7° east: 28 minutes before Greenwich's.
  const noon = of("noon");
  expect(noon.elevation).toBeCloseTo(90 - 45 + 23.44, 1);
  expect(Math.abs(noon.when.getTime() - Date.parse("2026-06-21T11:34:00Z"))).toBeLessThanOrEqual(120_000);
  const morning = of("morning");
  expect(morning.elevation).toBeCloseTo(16, 0);
  expect(morning.when.getTime()).toBeLessThan(noon.when.getTime());
  expect(morning.azimuth).toBeLessThan(180);
  const sunset = of("sunset");
  expect(sunset.elevation).toBeCloseTo(2.5, 0);
  expect(sunset.when.getTime()).toBeGreaterThan(noon.when.getTime());
  expect(sunset.azimuth).toBeGreaterThan(180);
  const night = of("night");
  expect(night.elevation).toBeCloseTo(-(90 - 45 - 23.44), 1);
  // All of one day by the sun there: from 23:32 of the 20th, Greenwich's time.
  for (const t of [morning, noon, sunset, night]) {
    expect(t.when.getTime()).toBeGreaterThanOrEqual(Date.parse("2026-06-20T23:32:00Z"));
    expect(t.when.getTime()).toBeLessThan(Date.parse("2026-06-21T23:32:00Z"));
  }
  // The day is the place's, not Greenwich's: at 05:00 there it is still the evening of the 20th in the far west.
  expect(of("noon", 45, -120, new Date("2026-06-21T05:00:00Z")).iso.slice(0, 13)).toBe("2026-06-20T20");
  expect(of("noon", 45, 120, new Date("2026-06-21T20:00:00Z")).iso.slice(0, 13)).toBe("2026-06-22T04");
});

it("finds the nearest there is where the sun does not rise or does not set", () => {
  const of = (daytime: "morning" | "noon" | "sunset" | "night", date: string) => {
    const when = whenFor(daytime, new Date(date), 80, 0);
    return { when: when.getTime(), elevation: at(when.toISOString(), 80, 0).elevation };
  };
  // A polar day: the sun between 13.4° and 33.4°. A sunset is the lowest of the afternoon.
  const june = "2026-06-21T10:00:00Z";
  expect(of("morning", june).elevation).toBeCloseTo(16, 0);
  expect(of("morning", june).when).toBeLessThan(of("noon", june).when);
  expect(of("sunset", june).elevation).toBeLessThan(14);
  expect(of("sunset", june).elevation).toBeGreaterThan(13);
  expect(of("sunset", june).when).toBeGreaterThan(of("noon", june).when);
  expect(of("night", june).elevation).toBeCloseTo(13.44, 0);
  // A polar night: the sun never over −13.4°. A morning and a sunset are its highest, at noon.
  const december = "2026-12-21T10:00:00Z";
  expect(of("noon", december).elevation).toBeCloseTo(-13.44, 0);
  expect(of("morning", december).when).toBe(of("noon", december).when);
  expect(of("sunset", december).when).toBe(of("noon", december).when);
  expect(of("night", december).elevation).toBeCloseTo(-33.44, 0);
});
