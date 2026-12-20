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

/** How buildings are coloured: one drawn by rule, as a block, has a wall of
 * `walls`, a roof by its height and `windows` (#483): `glass` by day, and
 * at night `share` of them alight, each in one of `lit`. One drawn as a
 * model is tinted by one of `tints`. */
export interface BuildingLook {
  walls: Rgb[];
  roofLow: Rgb;
  roofHigh: Rgb;
  windows: { glass: Rgb; lit: Rgb[]; share: number };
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

/** Where snow lies: from this height up, metres, on ground less steep than
 * `steep` (rise over run); it thins out over the next 350 m and 0.5. And,
 * if `shore` is given, none lower than that over the sea, metres, coming in
 * over as much again: by the sea there is none as a rule. */
export interface Snow {
  from: number;
  steep: number;
  shore?: number;
}

/** What a season changes of a style (#438). Every part may be left out:
 * that part is then as in summer. */
export interface SeasonLook {
  /** The colours of the ground that are other than summer's. */
  ground?: Partial<GroundPalette>;
  /** Where snow lies; left out, on the heights only. */
  snow?: Snow;
  /** The colours of the broadleaves' leaves: a tree is of one of them. */
  leaves?: Rgb[];
  /** The broadleaves stand bare: their wood, and no leaves. */
  bare?: boolean;
  /** The colour of the snow on the conifers' needles. */
  frost?: Rgb;
}

/** What falls in a weather: how many drops or flakes about the eye, their colour and how much of it is seen. */
export interface Fall {
  kind: "rain" | "snow";
  count: number;
  color: string;
  opacity: number;
}

/** How a weather changes the world (#439): the day's light and sky are the
 * style's own, and a weather is laid over them. `clouds`: how much of the
 * sky they cover, 0…1. `grey`: how far the colours of the sky and of the
 * light go to grey, 0…1. `dark`: how dark the clouds are underneath, 0…1.
 * `sun` and `air`: what the sun's light and the sky's are multiplied by.
 * `veil`: how far all the sky, its clouds too, goes to the colour of its
 * edge, 0…1 (none if left out): a fog hides the sky. `fog`: the fog in
 * it, if not the style's. `fall`: what falls. */
export interface WeatherLook {
  clouds: number;
  grey: number;
  dark: number;
  sun: number;
  air: number;
  veil?: number;
  /** How wet the road is in it, 0…1 (#439): none unless said. */
  wet?: number;
  fog?: { near: number; far: number };
  fall?: Fall;
}

/** A part of the earth where the houses are others (#437): the boxes it
 * lies in (south, north, west, east, degrees), how high a course must lie
 * there, metres on average, if that matters, and the houses' models. */
export interface Region {
  name: string;
  within: [south: number, north: number, west: number, east: number][];
  above?: number;
  houses: string[];
}

/** A part of the earth where other trees grow (#516): the boxes it lies in
 * (south, north, west, east, degrees) and the kinds that grow there, each
 * with its models. Palms are the first: they stand no higher than `below`,
 * metres over the sea; which of the trees there are palms is the world's
 * own rule (a seafront, a town; not a wood). */
export interface Grove {
  name: string;
  within: [south: number, north: number, west: number, east: number][];
  below: number;
  palm: string[];
}

/** The models of a style: a file of them, and which of its models stand for
 * which kind of thing. A name with `_far` after it is the same model for
 * far away. A kind with no models is drawn by rule. `houses` are those of
 * anywhere that no region is. `town` are a town's blocks, of anywhere: the
 * houses of buildings no lower than `from`, metres. */
export interface StyleModels {
  file: string;
  conifer: string[];
  broadleaf: string[];
  houses: string[];
  regions?: Region[];
  groves?: Grove[];
  town?: { from: number; houses: string[] };
}

const boxed = (within: Grove["within"], lat: number, lon: number) => within.some(([south, north, west, east]) => lat >= south && lat <= north && lon >= west && lon <= east);

/** The trees of other kinds that grow about a course at `lat`, `lon`: those
 * of the first grove that holds it, if any does. */
export function groveAt(models: StyleModels, lat: number, lon: number): Grove | undefined {
  return models.groves?.find((g) => boxed(g.within, lat, lon));
}

/** The houses of a course at `lat`, `lon` that lies `high` metres up on
 * average: those of the first region that holds it, else the style's own. */
export function housesAt(models: StyleModels, lat: number, lon: number, high: number): string[] {
  const region = models.regions?.find((r) => high >= (r.above ?? -Infinity) && boxed(r.within, lat, lon));
  return region ? region.houses : models.houses;
}

/** How the world looks (#437): data and no code. What stands where is not
 * a style's to say (that is `Places`); a style says what it is drawn with.
 * A new style is a new file in `styles/` and, if it has models of its own,
 * one in the assets. The kinds of thing there are (two of tree, a house)
 * are the code's: a new kind is new code. */
export interface Style {
  id: string;
  /** The time of day the world has unless the rider picked one (#440): a
   * city of neon is a night's. Left out: the clock's. */
  daytime?: "morning" | "noon" | "sunset" | "night";
  /** How bright what glows of its models is, in their own colour's worth
   * (#440). Left out: nothing glows. */
  glow?: number;
  /** A line round its models and the rider (#440): its colour, and how
   * wide it is, metres, no more than half a one. Left out: none. */
  ink?: { color: string; width: number };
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
  /** `glow`: the lines are alight, that many times their colour (#440).
   * `grain`: how much of asphalt's own look the road has, 0…1: its grit, its
   * wear, its cracks and the sun's glint in it; the whole of it unless said. */
  road: { asphalt: string; line: string; glow?: number; grain?: number };
  /** Trees are tinted one by one, from the first of these to the second. */
  trees: { tint: [Rgb, Rgb] };
  ground: GroundPalette;
  buildings: BuildingLook;
  /** The seasons other than summer (#438); one left out is drawn as summer. */
  seasons?: { spring?: SeasonLook; autumn?: SeasonLook; winter?: SeasonLook };
  /** The weathers other than clear (#439); one left out is drawn as clear. */
  weather?: { cloudy?: WeatherLook; fog?: WeatherLook; rain?: WeatherLook; snow?: WeatherLook };
  /** Left out or null: trees and houses by rule, as the spike drew them. */
  models?: StyleModels | null;
}

const files = import.meta.glob<Style>("./styles/*.json", { eager: true, import: "default" });
const assets = import.meta.glob<string>("../../../assets/world/*.glb", { eager: true, import: "default", query: "?url" });

/** Every style there is, by its name. */
export const STYLES: Record<string, Style> = Object.fromEntries(Object.values(files).map((style) => [style.id, style]));

/** The style the world has unless told another. */
export const NATURAL: Style = STYLES.natural;

/** The style of a name, or the natural one if there is none of it. */
export function styleOf(name: string | undefined): Style {
  return name !== undefined && Object.prototype.hasOwnProperty.call(STYLES, name) ? STYLES[name] : NATURAL;
}

/** Where a style's models are served from, or null if it has none. */
export function modelsUrl(style: Style): string | null {
  const file = style.models?.file;
  return file ? served(file) : null;
}

/** Where a file of the app's models is served from, or null if there is none of that name. */
function served(file: string): string | null {
  const found = Object.entries(assets).find(([path]) => path.endsWith(`/${file}`));
  return found ? found[1] : null;
}

/** Where the rider's model is served from (#470), or null if the app has none. */
export function riderUrl(): string | null {
  return served("rider.glb");
}

const GROUND = ["grassA", "grassB", "dry", "rock", "snow", "verge", "sand", "forest", "fieldA", "fieldB", "lawn", "yard", "marsh", "water"];
const SEASONS = ["spring", "autumn", "winter"];
const WEATHERS = ["cloudy", "fog", "rain", "snow"];
const FALLS = ["rain", "snow"];
/** No more drops than this: each is drawn every frame. */
const MOST_FALL = 20_000;
/** No wider a line than this, metres: wider, it is a blot (0.06 written as 6). */
const MOST_INK = 0.5;
const TONES = ["neutral", "aces", "linear", "none"];
const TIMES = ["morning", "noon", "sunset", "night"];
const isNumber = (v: unknown) => typeof v === "number" && Number.isFinite(v);
const isShare = (v: unknown) => isNumber(v) && (v as number) >= 0 && (v as number) <= 1;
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
  const some = (v: unknown) => v === undefined || (isNumber(v) && (v as number) >= 0);
  need(style.daytime === undefined || TIMES.includes(style.daytime as string), "daytime");
  need(some(style.glow), "glow");
  need(some(s.road?.glow), "road.glow");
  need(s.road?.grain === undefined || isShare(s.road.grain), "road.grain");
  need(style.ink === undefined || (!!style.ink && isHex(s.ink!.color) && isNumber(s.ink!.width) && (s.ink!.width as number) > 0 && (s.ink!.width as number) <= MOST_INK), "ink");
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
  const windows = (s.buildings?.windows ?? {}) as Record<string, unknown>;
  need(isRgb(windows.glass), "buildings.windows.glass");
  need(isRgbs(windows.lit, 1), "buildings.windows.lit");
  need(isNumber(windows.share) && (windows.share as number) >= 0 && (windows.share as number) <= 1, "buildings.windows.share");
  for (const [name, look] of Object.entries((style.seasons ?? {}) as Record<string, Part | null>)) {
    const at = `seasons.${name}`;
    // A season of no name the world knows would never be drawn; one that is nothing cannot be read.
    if (!SEASONS.includes(name) || !look || typeof look !== "object") {
      faults.push(at);
      continue;
    }
    for (const [key, value] of Object.entries((look.ground ?? {}) as Part)) need(GROUND.includes(key) && isRgb(value), `${at}.ground.${key}`);
    const snow = look.snow as Part | undefined;
    need(snow === undefined || (isNumber(snow.from) && isNumber(snow.steep) && (snow.shore === undefined || (isNumber(snow.shore) && (snow.shore as number) > 0))), `${at}.snow`);
    need(look.leaves === undefined || isRgbs(look.leaves, 1), `${at}.leaves`);
    need(look.bare === undefined || typeof look.bare === "boolean", `${at}.bare`);
    need(look.frost === undefined || isRgb(look.frost), `${at}.frost`);
  }
  const weathers = style.weather as unknown;
  need(weathers === undefined || (!!weathers && typeof weathers === "object" && !Array.isArray(weathers)), "weather");
  for (const [name, look] of Object.entries((weathers && typeof weathers === "object" && !Array.isArray(weathers) ? weathers : {}) as Record<string, Part | null>)) {
    const at = `weather.${name}`;
    if (!WEATHERS.includes(name) || !look || typeof look !== "object") {
      faults.push(at);
      continue;
    }
    for (const key of ["clouds", "grey", "dark"]) need(isShare(look[key]), `${at}.${key}`);
    for (const key of ["sun", "air"]) need(isNumber(look[key]) && (look[key] as number) >= 0, `${at}.${key}`);
    need(look.veil === undefined || isShare(look.veil), `${at}.veil`);
    need(look.wet === undefined || isShare(look.wet), `${at}.wet`);
    const fog = look.fog as Part | undefined;
    need(fog === undefined || (!!fog && isNumber(fog.near) && isNumber(fog.far) && (fog.far as number) > (fog.near as number)), `${at}.fog`);
    const fall = look.fall as Part | undefined;
    need(fall === undefined || (!!fall && FALLS.includes(fall.kind as string) && Number.isInteger(fall.count) && (fall.count as number) > 0 && (fall.count as number) <= MOST_FALL && isHex(fall.color) && isShare(fall.opacity)), `${at}.fall`);
  }
  if (style.models) {
    need(typeof s.models!.file === "string", "models.file");
    for (const key of ["conifer", "broadleaf", "houses"]) need(isNames(s.models![key]), `models.${key}`);
    const town = s.models!.town as Part | null | undefined;
    need(town === undefined || (!!town && isNumber(town.from) && isNames(town.houses) && (town.houses as string[]).length > 0), "models.town");
    const regions = s.models!.regions;
    need(regions === undefined || Array.isArray(regions), "models.regions");
    const inBoxes = (boxes: unknown) => Array.isArray(boxes) && boxes.length > 0 && boxes.every((b) => Array.isArray(b) && b.length === 4 && b.every(isNumber) && b[0] < b[1] && b[2] < b[3]);
    (Array.isArray(regions) ? regions : []).forEach((region: Part | null, i) => {
      need(!!region && typeof region.name === "string" && inBoxes(region.within) && (region.above === undefined || isNumber(region.above)) && isNames(region.houses) && (region.houses as string[]).length > 0, `models.regions.${i}`);
    });
    const groves = s.models!.groves;
    need(groves === undefined || Array.isArray(groves), "models.groves");
    (Array.isArray(groves) ? groves : []).forEach((grove: Part | null, i) => {
      need(!!grove && typeof grove.name === "string" && inBoxes(grove.within) && isNumber(grove.below) && isNames(grove.palm) && (grove.palm as string[]).length > 0, `models.groves.${i}`);
    });
  }
  return faults;
}
