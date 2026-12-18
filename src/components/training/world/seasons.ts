import { BufferAttribute, BufferGeometry } from "three";
import type { Rgb } from "./style";

/** A season of the year (#438). Summer is how a style is drawn with nothing
 * said; the others are the style's `seasons`. */
export type Season = "spring" | "summer" | "autumn" | "winter";
/** The season a rider may pick: the real one of the date, or one of the four. */
export type SeasonPick = "now" | Season;

/** Between the tropics the year has no winter. */
const TROPIC = 23.44;
/** Nearer the equator than this a winter brings no snow down from the
 * heights, and the conifers carry none: the winter of Mallorca, not of
 * the Alps. */
const SNOW_FROM = 42;
const BY_MONTH: Season[] = ["winter", "winter", "spring", "spring", "spring", "summer", "summer", "summer", "autumn", "autumn", "autumn", "winter"];

/** The season on `date` at latitude `lat`: by the month (Greenwich's: a
 * season does not turn on an hour), the other way round south of the
 * equator, and summer always between the tropics. */
export function seasonAt(date: Date, lat: number): Season {
  if (Math.abs(lat) < TROPIC) return "summer";
  return BY_MONTH[(date.getUTCMonth() + (lat < 0 ? 6 : 0)) % 12];
}

/** Whether the winter at latitude `lat` is one without snow. The real
 * season's only: a winter the rider picked is a winter with snow. */
export function mildAt(lat: number): boolean {
  return Math.abs(lat) < SNOW_FROM;
}

/** A corner of a model is a leaf's (or a needle's) where its `leaf` is over this. */
const LEAF = 0.5;
/** How much snow a needle's face carries, by how far its normal is turned
 * up: none from `FROST_NONE` down, `FROST_MOST` of its colour from
 * `FROST_FULL` up. A conifer's faces are steep, the upper ones steeper. */
const FROST_NONE = -0.1;
const FROST_FULL = 0.4;
const FROST_MOST = 0.8;

const brightness = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** A model's parts as plain arrays, a corner a face's own: what a season
 * changes and puts back. */
function taken(model: BufferGeometry) {
  const flat = model.index ? model.toNonIndexed() : model.clone();
  const read = (name: string) => flat.getAttribute(name).array as Float32Array;
  const count = flat.getAttribute("position").count;
  // A model that says nothing of leaves has none.
  const leaf = flat.getAttribute("leaf") ? read("leaf") : new Float32Array(count);
  // Nor of what glows (#440). What glows is marked a leaf, for the tint's sake, and is none to a season:
  // it does not fall, turn or take snow.
  const glow = flat.getAttribute("glow") ? read("glow") : new Float32Array(count);
  const leafy = (i: number) => leaf[i] > LEAF && glow[i] === 0;
  const parts = { count, position: read("position"), normal: read("normal"), color: read("color"), leaf, glow, leafy };
  flat.dispose();
  return parts;
}

function made(parts: { position: Float32Array; normal: Float32Array; color: Float32Array; leaf: Float32Array; glow: Float32Array }): BufferGeometry {
  const out = new BufferGeometry();
  out.setAttribute("position", new BufferAttribute(parts.position, 3));
  out.setAttribute("normal", new BufferAttribute(parts.normal, 3));
  out.setAttribute("color", new BufferAttribute(parts.color, 3));
  out.setAttribute("leaf", new BufferAttribute(parts.leaf, 1));
  out.setAttribute("glow", new BufferAttribute(parts.glow, 1));
  return out;
}

/** A tree whose leaves take the colour its tint gives it: the leaves are
 * left their light and shade and lose their own colour. Planted with a
 * season's colours for leaves, every tree is of one of them (the tint is
 * the leaves' alone: the trees' material sees to that). */
export function recoloured(model: BufferGeometry): BufferGeometry {
  const { count, position, normal, color, leaf, glow, leafy } = taken(model);
  let sum = 0;
  let n = 0;
  for (let i = 0; i < count; i++) {
    if (!leafy(i)) continue;
    sum += brightness(color[i * 3], color[i * 3 + 1], color[i * 3 + 2]);
    n++;
  }
  const out = color.slice();
  for (let i = 0; i < count; i++) {
    const at = i * 3;
    // A model with no leaves has none to divide by.
    if (leafy(i)) out.fill((brightness(color[at], color[at + 1], color[at + 2]) * n) / sum, at, at + 3);
  }
  return made({ position, normal, color: out, leaf, glow });
}

/** A tree with no leaves: its wood stands, trunk and boughs. It is what the
 * tree is from afar too. A far model is a trunk and a crown and no boughs,
 * and a crown, whatever its colour, is a tree in leaf: one that lost its
 * leaves as the rider came near (#461). The wood alone is hardly more to
 * draw than a far model is. */
export function bared(model: BufferGeometry): BufferGeometry {
  const { count, position, normal, color, leaf, glow, leafy } = taken(model);
  const kept: number[] = [];
  for (let i = 0; i < count; i += 3) if (!leafy(i)) kept.push(i, i + 1, i + 2);
  const pick = (from: Float32Array, size: number) => {
    const out = new Float32Array(kept.length * size);
    kept.forEach((i, k) => out.set(from.subarray(i * size, i * size + size), k * size));
    return out;
  };
  return made({ position: pick(position, 3), normal: pick(normal, 3), color: pick(color, 3), leaf: pick(leaf, 1), glow: pick(glow, 1) });
}

/** A tree with snow on its needles: the more of it on a face, the more the face is turned up. */
export function frosted(model: BufferGeometry, snow: Rgb): BufferGeometry {
  const { count, position, normal, color, leaf, glow, leafy } = taken(model);
  const out = color.slice();
  for (let i = 0; i < count; i++) {
    if (!leafy(i)) continue;
    const share = Math.min(1, Math.max(0, (normal[i * 3 + 1] - FROST_NONE) / (FROST_FULL - FROST_NONE))) * FROST_MOST;
    for (let k = 0; k < 3; k++) out[i * 3 + k] += (snow[k] - out[i * 3 + k]) * share;
  }
  return made({ position, normal, color: out, leaf, glow });
}
