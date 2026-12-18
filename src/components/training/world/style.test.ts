import { Color } from "three";
import { expect, it } from "vitest";
import { NATURAL, STYLES, modelsUrl, styleFaults, type Style } from "./style";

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
    // Its models aside, which a style may do without.
    const said = (s: Style) => shape({ ...s, models: null }).sort();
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
    ["models.file", 7],
    ["models.conifer", "pine"],
    ["models.broadleaf", [1]],
    ["models.houses", undefined],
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
  expect(styleFaults(with_("buildings", undefined))).toEqual(["buildings.walls", "buildings.tints", "buildings.roofLow", "buildings.roofHigh"]);
  // What a style may do: no models, a kind with no model, colours in capitals, more than one fault.
  expect(styleFaults(with_("models", undefined))).toEqual([]);
  expect(styleFaults(with_("models", null))).toEqual([]);
  expect(styleFaults({ ...NATURAL, models: { file: "a.glb", conifer: [], broadleaf: [], houses: [] } })).toEqual([]);
  expect(styleFaults(with_("sea", "#3F7FA8"))).toEqual([]);
  expect(styleFaults({ ...with_("sea", 1), post: { tone: "aces", exposure: Number.NaN } })).toEqual(["sea", "post.exposure"]);
  for (const tone of ["neutral", "aces", "linear", "none"]) expect(styleFaults(with_("post.tone", tone))).toEqual([]);
});
