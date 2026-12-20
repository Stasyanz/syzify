import { Color } from "three";
import { expect, it } from "vitest";
import { NATURAL, STYLES, modelsUrl, riderUrl, styleFaults, styleOf, type Style, groveAt, housesAt } from "./style";
import { en } from "../../../locales/en";
import { it as italian } from "../../../locales/it";
import { ru } from "../../../locales/ru";

/** The names of all that a style says, down to its leaves. */
function shape(value: unknown, at = ""): string[] {
  if (Array.isArray(value) || value === null || typeof value !== "object") return [at];
  return Object.entries(value).flatMap(([key, inner]) => shape(inner, `${at}/${key}`));
}

it("has the natural style, by its name, as the one the world starts with (#437)", () => {
  expect(NATURAL.id).toBe("natural");
  expect(STYLES.natural).toBe(NATURAL);
  expect(NATURAL.models!.houses.length).toBeGreaterThan(0);
});

it("has every style whole: all that the natural one says, colours that are colours", () => {
  for (const [id, style] of Object.entries(STYLES)) {
    expect(style.id).toBe(id);
    expect(styleFaults(style)).toEqual([]);
    // Its models and its seasons aside, which a style may do without, and what only some styles say:
    // a time of day of their own, what glows, and a line round what stands.
    const said = (s: Style) => shape({ ...s, models: null, seasons: null, daytime: null, glow: null, ink: null, road: { asphalt: s.road.asphalt, line: s.road.line } }).sort();
    expect(said(style)).toEqual(said(NATURAL));
    for (const hex of [style.sky.horizon, style.sky.zenith, style.light.sky, style.light.ground, style.light.sun, style.sea]) {
      expect(hex).toMatch(/^#[0-9a-f]{6}$/);
      expect(`#${new Color(hex).getHexString()}`).toBe(hex);
    }
    const rgbs: number[][] = [...Object.values(style.ground), ...style.buildings.walls, ...style.buildings.tints, style.buildings.roofLow, style.buildings.roofHigh];
    for (const rgb of rgbs) {
      expect(rgb.length).toBe(3);
      expect(rgb.every((part) => part >= 0 && part <= 1)).toBe(true);
    }
    expect(style.buildings.walls.length).toBeGreaterThan(0);
    expect(style.buildings.tints.length).toBeGreaterThan(0);
    expect(style.fog.far).toBeGreaterThan(style.fog.near);
    expect(["neutral", "aces", "linear", "none"]).toContain(style.post.tone);
    // A style that names models names a file that is there.
    if (style.models) expect(modelsUrl(style)).toMatch(new RegExp(`${style.models.file.replace(".", "\\.")}$`));
  }
});

it("tells where a style's models are served from, and of none for a style without them", () => {
  expect(modelsUrl(NATURAL)).toMatch(/natural\.glb$/);
  expect(modelsUrl({ ...NATURAL, models: null })).toBeNull();
  expect(modelsUrl({ ...NATURAL, models: undefined })).toBeNull();
  // A file of another name that only ends alike is not it, nor is one not built.
  expect(modelsUrl({ ...NATURAL, models: { ...NATURAL.models!, file: "unnatural.glb" } })).toBeNull();
  expect(modelsUrl({ ...NATURAL, models: { ...NATURAL.models!, file: "al.glb" } })).toBeNull();
});

/** The natural style with the part at `path` made `value`. */
function with_(path: string, value: unknown): Style {
  const style = JSON.parse(JSON.stringify(NATURAL)) as Record<string, unknown>;
  const keys = path.split(".");
  let at = style;
  for (const key of keys.slice(0, -1)) at = at[key] as Record<string, unknown>;
  if (value === undefined) delete at[keys[keys.length - 1]];
  else at[keys[keys.length - 1]] = value;
  return style as unknown as Style;
}

it("says what a style lacks, by the names of its parts, before a world is built with it", () => {
  expect(styleFaults(NATURAL)).toEqual([]);
  const wrong: [string, unknown][] = [
    ["sky.horizon", "blue"],
    ["sky.zenith", undefined],
    ["light.sky", 5],
    ["light.ground", "#12"],
    ["light.sun", null],
    ["light.ambient", "1"],
    ["light.sunStrength", Number.NaN],
    ["light.sunFrom", [0, 0, 0]],
    ["light.sunFrom", [1, 2]],
    ["light.sunFrom", undefined],
    ["sea", "sea"],
    ["sea", "#3f7fa8ff"],
    ["post.tone", "film"],
    ["post.tone", undefined],
    ["post.exposure", Number.POSITIVE_INFINITY],
    ["road.asphalt", 0],
    ["road.line", "white"],
    ["trees.tint", [[1, 1, 1]]],
    ["trees.tint", [[1, 1, 1], [1, 1]]],
    ["trees.tint", "green"],
    ["buildings.walls", []],
    ["buildings.walls", [[1, "a", 1]]],
    ["buildings.walls", { 0: [1, 1, 1] }],
    ["buildings.tints", []],
    ["buildings.roofLow", [1, 1, 1, 1]],
    ["buildings.roofHigh", undefined],
    ["buildings.windows.glass", [1, 1]],
    ["buildings.windows.lit", []],
    ["buildings.windows.share", 1.5],
    ["buildings.windows.share", -0.1],
    ["buildings.windows.share", "half"],
    ["times.low.sky.horizon", "orange"],
    ["times.low.sky.zenith", undefined],
    ["times.low.sky.glow", 5],
    ["times.low.light.sky", "#12"],
    ["times.low.light.ground", undefined],
    ["times.low.light.sun", null],
    ["times.low.light.ambient", "1"],
    ["times.low.light.sunStrength", Number.NaN],
    ["times.low.exposure", undefined],
    ["times.night.sky.glow", "#gggggg"],
    ["times.night.light.sunStrength", "dim"],
    ["times.night.exposure", "1"],
    ["lamps.light", "warm"],
    ["seasons.winter.ground.snow", [1, 1]],
    ["seasons.winter.ground.ice", [1, 1, 1]],
    ["seasons.winter.snow", { from: 0 }],
    ["seasons.winter.snow", { from: "0", steep: 1 }],
    ["seasons.winter.snow", 3],
    ["seasons.winter.snow", { from: 0, steep: 1, shore: "30" }],
    ["seasons.winter.snow", { from: 0, steep: 1, shore: 0 }],
    ["seasons.winter.bare", "brown"],
    ["seasons.winter.bare", [0.3, 0.25, 0.21]],
    ["seasons.winter.frost", [1, 1, 1, 1]],
    ["seasons.autumn.leaves", []],
    ["seasons.autumn.leaves", [[1, 1]]],
    ["seasons.spring.leaves", "pink"],
    ["models.file", 7],
    ["models.conifer", "pine"],
    ["models.broadleaf", [1]],
    ["models.houses", undefined],
    ["models.town", null],
    ["models.town", { houses: ["a"] }],
    ["models.town", { from: "9", houses: ["a"] }],
    ["models.town", { from: 9, houses: [] }],
    ["models.town", { from: 9, houses: "a" }],
    ["models.groves", "coast"],
    ["models.groves.0", null],
    ["models.groves.0", { within: [[0, 1, 0, 1]], below: 1, palm: ["a"] }],
    ["models.groves.0", { name: "a", within: [], below: 1, palm: ["a"] }],
    ["models.groves.0", { name: "a", within: [[1, 1, 0, 1]], below: 1, palm: ["a"] }],
    ["models.groves.0", { name: "a", within: [[0, 1, 0, 1]], palm: ["a"] }],
    ["models.groves.0", { name: "a", within: [[0, 1, 0, 1]], below: "1", palm: ["a"] }],
    ["models.groves.0", { name: "a", within: [[0, 1, 0, 1]], below: 1 }],
    ["models.groves.0", { name: "a", within: [[0, 1, 0, 1]], below: 1, palm: [] }],
    ["models.groves.0", { name: "a", within: [[0, 1, 0, 1]], below: 1, palm: [1] }],
    ["models.regions", "alpine"],
    ["models.regions.0", null],
    ["models.regions.0", { within: [[0, 1, 0, 1]], houses: ["a"] }],
    ["models.regions.1", { name: "a", within: [], houses: ["a"] }],
    ["models.regions.1", { name: "a", houses: ["a"] }],
    ["models.regions.1", { name: "a", within: [[0, 1, 0]], houses: ["a"] }],
    ["models.regions.1", { name: "a", within: [[0, 1, 0, 1, 5]], houses: ["a"] }],
    ["models.regions.1", { name: "a", within: [[0, 1, 0, "1"]], houses: ["a"] }],
    ["models.regions.1", { name: "a", within: [[1, 1, 0, 1]], houses: ["a"] }],
    ["models.regions.1", { name: "a", within: [[0, 1, 1, 1]], houses: ["a"] }],
    ["models.regions.1", { name: "a", within: [0, 1, 0, 1], houses: ["a"] }],
    ["models.regions.2", { name: "a", within: [[0, 1, 0, 1]], houses: [] }],
    ["models.regions.2", { name: "a", within: [[0, 1, 0, 1]], houses: "a" }],
    ["models.regions.2", { name: "a", within: [[0, 1, 0, 1]], above: "600", houses: ["a"] }],
    ...Object.keys(NATURAL.ground).map((key): [string, unknown] => [`ground.${key}`, [1, 2]]),
  ];
  for (const [path, value] of wrong) expect([path, styleFaults(with_(path, value))]).toEqual([path, [path]]);
  // The fog must end farther than it begins.
  expect(styleFaults(with_("fog.near", 30_000))).toEqual(["fog"]);
  expect(styleFaults(with_("fog.near", 29_999))).toEqual([]);
  expect(styleFaults(with_("fog.far", undefined))).toEqual(["fog"]);
  expect(styleFaults(with_("fog.near", "0"))).toEqual(["fog"]);
  // A part left out whole: each of its own is named, and nothing is thrown.
  expect(styleFaults(with_("sky", undefined))).toEqual(["sky.horizon", "sky.zenith"]);
  expect(styleFaults(with_("light", undefined))).toEqual(["light.sky", "light.ground", "light.sun", "light.ambient", "light.sunStrength", "light.sunFrom"]);
  expect(styleFaults(with_("fog", undefined))).toEqual(["fog"]);
  const phase = (time: string) => ["sky.horizon", "sky.zenith", "sky.glow", "light.sky", "light.ground", "light.sun", "light.ambient", "light.sunStrength", "exposure"].map((part) => `times.${time}.${part}`);
  expect(styleFaults(with_("times.night", undefined))).toEqual(phase("night"));
  expect(styleFaults(with_("times.low.sky", undefined))).toEqual(phase("low").slice(0, 3));
  expect(styleFaults(with_("times", undefined))).toEqual([...phase("low"), ...phase("night")]);
  expect(styleFaults(with_("lamps", undefined))).toEqual(["lamps.light"]);
  expect(styleFaults(with_("post", undefined))).toEqual(["post.tone", "post.exposure"]);
  expect(styleFaults(with_("road", undefined))).toEqual(["road.asphalt", "road.line"]);
  expect(styleFaults(with_("trees", undefined))).toEqual(["trees.tint"]);
  expect(styleFaults(with_("ground", undefined))).toEqual(Object.keys(NATURAL.ground).map((key) => `ground.${key}`));
  expect(styleFaults(with_("buildings", undefined))).toEqual(["buildings.walls", "buildings.tints", "buildings.roofLow", "buildings.roofHigh", "buildings.windows.glass", "buildings.windows.lit", "buildings.windows.share"]);
  // A style may have no seasons, or some, or a season that changes nothing; and more than one fault in one.
  expect(styleFaults(with_("seasons", undefined))).toEqual([]);
  expect(styleFaults(with_("seasons", {}))).toEqual([]);
  expect(styleFaults(with_("seasons", { winter: {} }))).toEqual([]);
  expect(styleFaults(with_("seasons.autumn", { ground: { grassA: [1, 1, 1], rock: 1 }, bare: 0 }))).toEqual(["seasons.autumn.ground.rock", "seasons.autumn.bare"]);
  // A season of a name the world does not know, or one that is nothing, is a fault and not a crash.
  expect(styleFaults(with_("seasons", { fall: {}, summer: {}, winter: null, spring: 3, autumn: { bare: 1 } }))).toEqual(["seasons.fall", "seasons.summer", "seasons.winter", "seasons.spring", "seasons.autumn.bare"]);
  // The natural style has the three, each of its own kind.
  expect(Object.keys(NATURAL.seasons!).sort()).toEqual(["autumn", "spring", "winter"]);
  expect(NATURAL.seasons!.winter!.snow!.from).toBeLessThan(-1000);
  expect(NATURAL.seasons!.winter!.snow!.shore).toBe(30);
  expect(styleFaults(with_("seasons.winter.snow", { from: 0, steep: 1 }))).toEqual([]);
  expect(NATURAL.seasons!.winter!.leaves).toBeUndefined();
  expect(NATURAL.seasons!.autumn!.bare).toBeUndefined();
  // What a style may do: no models, a kind with no model, colours in capitals, more than one fault.
  expect(styleFaults(with_("models", undefined))).toEqual([]);
  expect(styleFaults(with_("models", null))).toEqual([]);
  expect(styleFaults(with_("models.regions", undefined))).toEqual([]);
  expect(styleFaults(with_("models.town", undefined))).toEqual([]);
  expect(styleFaults(with_("models.regions", []))).toEqual([]);
  expect(styleFaults(with_("models.regions.0", { name: "a", within: [[-1, 1, -1, 1]], above: -10, houses: ["a"] }))).toEqual([]);
  expect(styleFaults({ ...NATURAL, models: { file: "a.glb", conifer: [], broadleaf: [], houses: [] } })).toEqual([]);
  expect(styleFaults(with_("sea", "#3F7FA8"))).toEqual([]);
  expect(styleFaults({ ...with_("sea", 1), post: { tone: "aces", exposure: Number.NaN } })).toEqual(["sea", "post.exposure"]);
  for (const tone of ["neutral", "aces", "linear", "none"]) expect(styleFaults(with_("post.tone", tone))).toEqual([]);
});

it("gives a course the houses of the region it lies in, or the style's own (#437)", () => {
  const models = NATURAL.models!;
  const of = (lat: number, lon: number, high = 100) => housesAt(models, lat, lon, high)[0];
  // The Alps are a region from 600 m up: lower down, in the same box, they are not.
  expect(of(46.5, 11.8, 1500)).toBe("alpine_chalet");
  expect(of(46.5, 11.8, 600)).toBe("alpine_chalet");
  expect(of(46.5, 11.8, 599)).toBe("house_cottage");
  // The western Alps and the Pyrenees, boxes of their own; under the first of them a high course is the Mediterranean's.
  expect(of(45.1, 6.1, 1800)).toBe("alpine_chalet");
  expect(of(42.7, 0.5, 1400)).toBe("alpine_chalet");
  expect(of(44.2, 7.2, 300)).toBe("med_casa");
  expect(of(43.5, 11.3)).toBe("med_casa");
  expect(of(39.6, 2.9)).toBe("med_casa");
  expect(of(37.9, 23.7)).toBe("med_casa");
  expect(of(31.6, -8)).toBe("med_casa");
  // A region that asks no height holds a course under the sea's level too.
  expect(of(31.5, 35.5, -400)).toBe("med_casa");
  expect(of(59.9, 10.8)).toBe("nordic_red");
  expect(of(64.1, -21.9)).toBe("nordic_red");
  // Nowhere of these: the plain north of the Alps, the islands, the other side of the earth, the south.
  for (const [lat, lon] of [[52.4, 4.9], [51.5, -0.1], [48.1, 11.6], [40.7, -74], [-33.9, 18.4], [35.7, 139.7]]) expect([lat, lon, of(lat, lon, 2000)]).toEqual([lat, lon, "house_cottage"]);
  // A box holds its edges, each of the four.
  const one = { ...models, regions: [{ name: "box", within: [[10, 20, 30, 40]] as [number, number, number, number][], houses: ["in"] }] };
  const held = (lat: number, lon: number) => housesAt(one, lat, lon, 0)[0] === "in";
  expect([held(10, 30), held(20, 40), held(15, 35)]).toEqual([true, true, true]);
  expect([held(9.99, 35), held(20.01, 35), held(15, 29.99), held(15, 40.01)]).toEqual([false, false, false, false]);
  // The first region that holds a course is its; a style with no regions has its own houses everywhere.
  const two = { ...models, regions: [...one.regions, { name: "wider", within: [[0, 50, 0, 50]] as [number, number, number, number][], houses: ["wide"] }] };
  expect(housesAt(two, 15, 35, 0)).toEqual(["in"]);
  expect(housesAt(two, 5, 35, 0)).toEqual(["wide"]);
  expect(housesAt({ ...models, regions: undefined }, 46.5, 11.8, 1500)).toBe(models.houses);
});

it("says what is wrong with a style's weather (#439)", () => {
  const rain = NATURAL.weather!.rain!;
  for (const [path, value] of [
    ["weather.rain.clouds", 1.2],
    ["weather.rain.clouds", undefined],
    ["weather.rain.grey", -0.1],
    ["weather.rain.dark", "very"],
    ["weather.rain.sun", -1],
    ["weather.rain.air", undefined],
    ["weather.fog.veil", 2],
    ["weather.fog.veil", "thick"],
    ["weather.rain.wet", 1.1],
    ["weather.rain.wet", -0.1],
    ["weather.snow.wet", "very"],
    ["weather.fog.fog", { near: 100, far: 100 }],
    ["weather.fog.fog", { near: 100 }],
    ["weather.fog.fog", null],
    ["weather.rain.fall", { ...rain.fall, kind: "hail" }],
    ["weather.rain.fall", { ...rain.fall, count: 0 }],
    ["weather.rain.fall", { ...rain.fall, count: 12.5 }],
    ["weather.rain.fall", { ...rain.fall, count: 20_001 }],
    ["weather.rain.fall", { ...rain.fall, color: "grey" }],
    ["weather.rain.fall", { ...rain.fall, opacity: 1.5 }],
    ["weather.rain.fall", null],
  ] as [string, unknown][]) {
    expect(styleFaults(with_(path, value)), `${path} = ${JSON.stringify(value)}`).toEqual([path]);
  }
  // The most drops there may be, a sun no weaker for a weather, a veil of nothing and one of all the sky: no faults.
  expect(styleFaults(with_("weather.rain.fall", { ...rain.fall, count: 20_000 }))).toEqual([]);
  expect(styleFaults(with_("weather.cloudy", { clouds: 0, grey: 1, dark: 0, sun: 3, air: 0, veil: 0 }))).toEqual([]);
  expect(styleFaults(with_("weather.cloudy.veil", 1))).toEqual([]);
  for (const wet of [0, 1, undefined]) expect(styleFaults(with_("weather.rain.wet", wet))).toEqual([]);
  // A style with no weather is clear always; one with a weather of no name the world knows, or that is nothing, is refused.
  expect(styleFaults(with_("weather", undefined))).toEqual([]);
  expect(styleFaults(with_("weather", {}))).toEqual([]);
  for (const none of [5, [], null, "wet"]) expect(styleFaults(with_("weather", none))).toEqual(["weather"]);
  expect(styleFaults(with_("weather", { clear: rain, hail: rain, rain: null, snow: 4, fog: { ...rain, sun: "none" } }))).toEqual(["weather.clear", "weather.hail", "weather.rain", "weather.snow", "weather.fog.sun"]);
  expect(styleFaults(NATURAL)).toEqual([]);
});

it("has a cyberpunk style (#440): a night's by itself, its models' neon and its road's lines alight", () => {
  const cyber = STYLES.cyberpunk;
  expect(Object.keys(STYLES).sort()).toEqual(["cartoon", "cyberpunk", "natural"]);
  expect([cyber.daytime, cyber.glow, cyber.road.glow]).toEqual(["night", 1.8, 1.6]);
  // The natural one has none of these: the clock's time, nothing glows.
  expect([NATURAL.daytime, NATURAL.glow, NATURAL.road.glow]).toEqual([undefined, undefined, undefined]);
  // Its own models, of the kinds there are, and a town's blocks from three floors up as the natural one has them.
  expect(cyber.models!.file).toBe("cyberpunk.glb");
  expect([cyber.models!.conifer.length, cyber.models!.broadleaf.length, cyber.models!.houses.length]).toEqual([3, 3, 5]);
  expect(cyber.models!.town).toEqual({ from: NATURAL.models!.town!.from, houses: ["neon_block_three", "neon_block_four", "neon_block_five"] });
  // The same weathers, the road as wet in them.
  expect(Object.keys(cyber.weather!)).toEqual(Object.keys(NATURAL.weather!));
  expect([cyber.weather!.rain!.wet, cyber.weather!.snow!.wet]).toEqual([1, 0.35]);
  // No seasons of its own: a city of light is the same all the year.
  expect(cyber.seasons).toBeUndefined();
});

it("has a cartoon style (#440): a line round what stands, bright colours, the day's own time", () => {
  const toon = STYLES.cartoon;
  // The line: dark, and a few centimetres wide. The other styles have none.
  expect(toon.ink).toEqual({ color: "#1d1830", width: 0.06 });
  expect([NATURAL.ink, STYLES.cyberpunk.ink]).toEqual([undefined, undefined]);
  // The clock's time, and nothing glows.
  expect([toon.daytime, toon.glow, toon.road.glow]).toEqual([undefined, undefined, undefined]);
  // Its own models, of the kinds there are, and a town's blocks from three floors up as the natural one has them.
  expect(toon.models!.file).toBe("cartoon.glb");
  expect([toon.models!.conifer.length, toon.models!.broadleaf.length, toon.models!.houses.length]).toEqual([3, 3, 5]);
  expect(toon.models!.town).toEqual({ from: NATURAL.models!.town!.from, houses: ["toon_block_three", "toon_block_four", "toon_block_five"] });
  // Houses of anywhere: no regions.
  expect(toon.models!.regions).toBeUndefined();
  // The same weathers and seasons as the natural one, snow where it has it.
  expect(Object.keys(toon.weather!)).toEqual(Object.keys(NATURAL.weather!));
  expect(Object.keys(toon.seasons!)).toEqual(Object.keys(NATURAL.seasons!));
  expect(toon.seasons!.winter!.snow).toEqual(NATURAL.seasons!.winter!.snow);
  expect(toon.seasons!.winter!.bare).toBe(true);
  // Bright: its grass and its sky have more colour in them than the natural one's.
  const colour = ([r, g, b]: number[]) => Math.max(r, g, b) - Math.min(r, g, b);
  for (const key of ["grassA", "grassB", "forest", "lawn", "water"] as const) expect(colour(toon.ground[key]), key).toBeGreaterThan(colour(NATURAL.ground[key]));
  const sky = (hex: string) => colour(new Color(hex).toArray());
  expect(sky(toon.sky.zenith)).toBeGreaterThan(sky(NATURAL.sky.zenith));
  // Its name, in every language.
  for (const words of [en, italian, ru]) expect(words["training.world.style.cartoon"]).toBeTruthy();
});

it("says what is wrong with a style's line (#440)", () => {
  for (const value of [null, "black", {}, { color: "#000000" }, { width: 0.05 }, { color: "black", width: 0.05 }, { color: "#000000", width: 0 }, { color: "#000000", width: -0.1 }, { color: "#000000", width: "thin" }, { color: "#000000", width: "0.05" }, { color: "#000000", width: true }, { color: "#000000", width: 0.51 }, { color: "#000000", width: 6 }]) {
    expect(styleFaults(with_("ink", value)), JSON.stringify(value)).toEqual(["ink"]);
  }
  expect(styleFaults(with_("ink", { color: "#000000", width: 0.05 }))).toEqual([]);
  expect(styleFaults(with_("ink", { color: "#000000", width: 0.5 }))).toEqual([]);
  expect(styleFaults(with_("ink", undefined))).toEqual([]);
});

it("finds a style by its name, and the natural one for a name that is none (#440)", () => {
  expect(styleOf("cyberpunk")).toBe(STYLES.cyberpunk);
  expect(styleOf("natural")).toBe(NATURAL);
  for (const name of [undefined, "", "steampunk", "toString", "constructor", "__proto__"]) expect(styleOf(name)).toBe(NATURAL);
});

it("says what is wrong with a style's time of day and with what glows (#440)", () => {
  for (const [path, value] of [
    ["daytime", "now"],
    ["daytime", "dusk"],
    ["daytime", 3],
    ["glow", -0.1],
    ["glow", "bright"],
    ["glow", Number.NaN],
    ["road.glow", -1],
    ["road.glow", "on"],
    ["road.grain", -0.1],
    ["road.grain", 1.5],
    ["road.grain", "rough"],
  ] as [string, unknown][]) {
    expect(styleFaults(with_(path, value)), `${path} = ${JSON.stringify(value)}`).toEqual([path]);
  }
  for (const time of ["morning", "noon", "sunset", "night"]) expect(styleFaults(with_("daytime", time))).toEqual([]);
  for (const [path, value] of [["glow", 0], ["glow", 5], ["road.glow", 0], ["road.glow", 2.5], ["road.grain", 0], ["road.grain", 0.5], ["road.grain", 1]] as [string, number][]) expect(styleFaults(with_(path, value))).toEqual([]);
});

it("has a name in every language for every style there is, and for no other: the ones the rider picks from (#440)", () => {
  // RideMap goes through the styles by these names (its list is held to the dictionary's keys by the compiler),
  // and a name that is no style's is drawn as the natural one without a word: so the two lists are one.
  for (const words of [en, ru, italian] as Record<string, unknown>[]) {
    const named = Object.keys(words).filter((key) => key.startsWith("training.world.style.")).map((key) => key.slice("training.world.style.".length));
    expect(named.sort()).toEqual(Object.keys(STYLES).sort());
  }
});

it("says where the rider's model is served from: the app's own file (#470)", () => {
  expect(riderUrl()).toMatch(/rider.*\.glb/);
  expect(riderUrl()).not.toBe(modelsUrl(NATURAL));
});

it("has roads whose paint is told from their asphalt by its light: the shader's grit is the asphalt's (#512)", async () => {
  const { Color } = await import("three");
  const lit = (hex: string) => Math.max(...new Color(hex).toArray());
  const styles = import.meta.glob<{ default: { road: { asphalt: string; line: string } } }>("./styles/*.json", { eager: true });
  expect(Object.keys(styles).length).toBeGreaterThanOrEqual(3);
  for (const [name, { default: style }] of Object.entries(styles)) {
    expect(lit(style.road.asphalt), name).toBeLessThan(0.3);
    expect(lit(style.road.line), name).toBeGreaterThan(0.55);
  }
});

it("gives a course the trees of the grove it lies in: palms on a warm coast, none elsewhere (#516)", () => {
  const palms = (lat: number, lon: number, of = NATURAL.models!) => groveAt(of, lat, lon)?.palm ?? null;
  const own = ["palm_a", "palm_b", "palm_c"];
  // The Mediterranean's shores, north and south, and the lands between the 35th parallels all round the earth.
  for (const [lat, lon] of [[36.7, -4.4], [43.7, 7.3], [39.6, 2.9], [37.9, 23.7], [36.9, 30.7], [43.5, 16.4], [41.0, 29.0], [28.1, -15.4], [25.8, -80.2], [-33.9, 18.4], [1.3, 103.8]]) expect([lat, lon, palms(lat, lon)]).toEqual([lat, lon, own]);
  // North of them none: nor west and east of the Mediterranean's box at its latitudes.
  // Nor on the plains behind the Adriatic and the Black Sea, low as they lie.
  for (const [lat, lon] of [[45, 7], [52.4, 4.9], [59.9, 10.8], [40.7, -74], [37.8, -122.4], [40, 45], [-41.3, 174.8], [44.4, 26.1], [43.2, 27.9], [41.7, 26.6], [44.0, 15.0]]) expect([lat, lon, palms(lat, lon)]).toEqual([lat, lon, null]);
  // They grow low: the world is told how low.
  expect(groveAt(NATURAL.models!, 36.7, -4.4)!.below).toBe(200);
  // The cartoon style has palms of its own in the same places; a style with no groves has none anywhere.
  expect(palms(36.7, -4.4, STYLES.cartoon.models!)).toEqual(["toon_palm_a", "toon_palm_b", "toon_palm_c"]);
  expect(palms(59.9, 10.8, STYLES.cartoon.models!)).toBeNull();
  expect(STYLES.cyberpunk.models!.groves).toBeUndefined();
  expect(palms(36.7, -4.4, STYLES.cyberpunk.models!)).toBeNull();
  // The cartoon style's grove lies where the natural one's does.
  expect(STYLES.cartoon.models!.groves![0].within).toEqual(NATURAL.models!.groves![0].within);
  // The first grove that holds a course is its.
  const two = { ...NATURAL.models!, groves: [{ name: "a", within: [[0, 10, 0, 10]] as [number, number, number, number][], below: 5, palm: ["a"] }, { name: "b", within: [[0, 20, 0, 20]] as [number, number, number, number][], below: 9, palm: ["b"] }] };
  expect([palms(5, 5, two), palms(15, 15, two), palms(25, 25, two)]).toEqual([["a"], ["b"], null]);
});
