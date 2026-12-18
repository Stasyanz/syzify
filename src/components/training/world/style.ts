/** A colour as three parts in [0, 1], linear. */
export type Rgb = [number, number, number];

/** The colours of the ground, by what it is. */
export interface GroundPalette {
  grassA: Rgb;
  grassB: Rgb;
  dry: Rgb;
  rock: Rgb;
  snow: Rgb;
  verge: Rgb;
  sand: Rgb;
  forest: Rgb;
  fieldA: Rgb;
  fieldB: Rgb;
  lawn: Rgb;
  yard: Rgb;
  marsh: Rgb;
  water: Rgb;
}

/** How buildings are coloured: one drawn as a plain block has a wall of
 * `walls` and a roof by its height; one drawn as a model is tinted by one
 * of `tints`. */
export interface BuildingLook {
  walls: Rgb[];
  roofLow: Rgb;
  roofHigh: Rgb;
  tints: Rgb[];
}

/** The sky and the light of a time of day other than full day: the sun low
 * (a sunrise, a sunset), or gone (`sun` is the moon's light then). `glow` is
 * the sky's colour around the sun. */
export interface Phase {
  sky: { horizon: string; zenith: string; glow: string };
  light: { sky: string; ground: string; ambient: number; sun: string; sunStrength: number };
  exposure: number;
}

/** The models of a style: a file of them, and which of its models stand for
 * which kind of thing. A name with `_far` after it is the same model for
 * far away. A kind with no models is drawn by rule. */
export interface StyleModels {
  file: string;
  conifer: string[];
  broadleaf: string[];
  houses: string[];
}

/** How the world looks (#437): data and no code. What stands where is not
 * a style's to say (that is `Places`); a style says what it is drawn with.
 * A new style is a new file in `styles/` and, if it has models of its own,
 * one in the assets. The kinds of thing there are (two of tree, a house)
 * are the code's: a new kind is new code. */
export interface Style {
  id: string;
  sky: { horizon: string; zenith: string };
  /** The sky's light and the ground's, and the sun: its colour, its
   * strength, and where it shines from (east, up, south) when the world is
   * not told the time. These are full day's; `times` has the rest. */
  light: { sky: string; ground: string; ambient: number; sun: string; sunStrength: number; sunFrom: Rgb };
  /** The sky and the light with the sun low, and at night (#438). Between
   * them and the day the world is lit by a mix, by the sun's height. */
  times: { low: Phase; night: Phase };
  /** Lamps along the road at night: their light's colour. */
  lamps: { light: string };
  /** The fog, of the horizon's colour, from where to where, metres. */
  fog: { near: number; far: number };
  sea: string;
  /** What is done to the picture once drawn. */
  post: { tone: "neutral" | "aces" | "linear" | "none"; exposure: number };
  road: { asphalt: string; line: string };
  /** Trees are tinted one by one, from the first of these to the second. */
  trees: { tint: [Rgb, Rgb] };
  ground: GroundPalette;
  buildings: BuildingLook;
  /** Left out or null: trees and houses by rule, as the spike drew them. */
  models?: StyleModels | null;
}

const files = import.meta.glob<Style>("./styles/*.json", { eager: true, import: "default" });
const assets = import.meta.glob<string>("../../../assets/world/*.glb", { eager: true, import: "default", query: "?url" });

/** Every style there is, by its name. */
export const STYLES: Record<string, Style> = Object.fromEntries(Object.values(files).map((style) => [style.id, style]));

/** The style the world has unless told another. */
export const NATURAL: Style = STYLES.natural;

/** Where a style's models are served from, or null if it has none. */
export function modelsUrl(style: Style): string | null {
  const file = style.models?.file;
  if (!file) return null;
  const found = Object.entries(assets).find(([path]) => path.endsWith(`/${file}`));
  return found ? found[1] : null;
}

const GROUND = ["grassA", "grassB", "dry", "rock", "snow", "verge", "sand", "forest", "fieldA", "fieldB", "lawn", "yard", "marsh", "water"];
const TONES = ["neutral", "aces", "linear", "none"];
const isNumber = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isRgb = (v: unknown) => Array.isArray(v) && v.length === 3 && v.every(isNumber);
const isRgbs = (v: unknown, atLeast: number) => Array.isArray(v) && v.length >= atLeast && v.every(isRgb);
const isHex = (v: unknown) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
const isNames = (v: unknown) => Array.isArray(v) && v.every((name) => typeof name === "string");

/** What is wrong with a style, by the names of its parts; nothing, if it
 * can be drawn. A style is data that no compiler has read: one from a file
 * may lack what the world needs, and is refused before the world is built. */
export function styleFaults(style: Style): string[] {
  type Part = Record<string, unknown>;
  const s = style as unknown as Record<string, Part | undefined>;
  const faults: string[] = [];
  const need = (ok: boolean, what: string) => {
    if (!ok) faults.push(what);
  };
  for (const key of ["horizon", "zenith"]) need(isHex(s.sky?.[key]), `sky.${key}`);
  for (const key of ["sky", "ground", "sun"]) need(isHex(s.light?.[key]), `light.${key}`);
  for (const key of ["ambient", "sunStrength"]) need(isNumber(s.light?.[key]), `light.${key}`);
  need(isRgb(s.light?.sunFrom) && (s.light!.sunFrom as Rgb).some((part) => part !== 0), "light.sunFrom");
  for (const time of ["low", "night"]) {
    const phase = (s.times?.[time] ?? {}) as Record<string, Part | undefined>;
    for (const key of ["horizon", "zenith", "glow"]) need(isHex(phase.sky?.[key]), `times.${time}.sky.${key}`);
    for (const key of ["sky", "ground", "sun"]) need(isHex(phase.light?.[key]), `times.${time}.light.${key}`);
    for (const key of ["ambient", "sunStrength"]) need(isNumber(phase.light?.[key]), `times.${time}.light.${key}`);
    need(isNumber((phase as Part).exposure), `times.${time}.exposure`);
  }
  need(isHex(s.lamps?.light), "lamps.light");
  need(isNumber(s.fog?.near) && isNumber(s.fog?.far) && (s.fog!.far as number) > (s.fog!.near as number), "fog");
  need(isHex(style.sea), "sea");
  need(TONES.includes(s.post?.tone as string), "post.tone");
  need(isNumber(s.post?.exposure), "post.exposure");
  for (const key of ["asphalt", "line"]) need(isHex(s.road?.[key]), `road.${key}`);
  need(isRgbs(s.trees?.tint, 2), "trees.tint");
  for (const key of GROUND) need(isRgb(s.ground?.[key]), `ground.${key}`);
  need(isRgbs(s.buildings?.walls, 1), "buildings.walls");
  need(isRgbs(s.buildings?.tints, 1), "buildings.tints");
  for (const key of ["roofLow", "roofHigh"]) need(isRgb(s.buildings?.[key]), `buildings.${key}`);
  if (style.models) {
    need(typeof s.models!.file === "string", "models.file");
    for (const key of ["conifer", "broadleaf", "houses"]) need(isNames(s.models![key]), `models.${key}`);
  }
  return faults;
}
