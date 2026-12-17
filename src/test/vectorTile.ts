// A writer of Mapbox Vector Tiles for the tests of the world's places
// (#436): what `mvt.ts` reads, written the other way.

export type TagValue = string | number | boolean | { float: number } | { sint: number } | { uint: number };

export interface FeatureSpec {
  /** 1 a point, 2 a line, 3 a polygon. */
  type: number;
  tags?: Record<string, TagValue>;
  /** Rings of the tile's square: x and y in turn, 0 to 1. A polygon's ring
   * is closed for it. */
  rings: number[][];
}

export interface LayerSpec {
  name: string;
  /** Left out, the tile says none and 4096 is meant. */
  extent?: number;
  features: FeatureSpec[];
  /** Write the keys and the values before the features, not after. */
  tablesFirst?: boolean;
}

export function varint(n: number): number[] {
  const out: number[] = [];
  let left = n;
  while (left >= 128) {
    out.push((left % 128) | 0x80);
    left = Math.floor(left / 128);
  }
  out.push(left);
  return out;
}

const zigzag = (n: number) => (n < 0 ? -n * 2 - 1 : n * 2);
/** A field of bytes: a message, a text, packed numbers. */
export const bytesField = (field: number, body: number[]) => [...varint(field * 8 + 2), ...varint(body.length), ...body];
export const numberField = (field: number, n: number) => [...varint(field * 8), ...varint(n)];
const text = (s: string) => [...new TextEncoder().encode(s)];

function valueBytes(v: TagValue): number[] {
  if (typeof v === "string") return bytesField(1, text(v));
  if (typeof v === "boolean") return numberField(7, v ? 1 : 0);
  if (typeof v === "object" && "float" in v) return [...varint(2 * 8 + 5), ...new Uint8Array(new Float32Array([v.float]).buffer)];
  if (typeof v === "object" && "sint" in v) return numberField(6, zigzag(v.sint));
  if (typeof v === "object" && "uint" in v) return numberField(5, v.uint);
  if (Number.isInteger(v) && v >= 0) return numberField(4, v);
  return [...varint(3 * 8 + 1), ...new Uint8Array(new Float64Array([v]).buffer)];
}

function shapeBytes(feature: FeatureSpec, extent: number): number[] {
  const out: number[] = [];
  let x = 0;
  let y = 0;
  for (const ring of feature.rings) {
    const points = ring.length / 2;
    for (let i = 0; i < points; i++) {
      const px = Math.round(ring[i * 2] * extent);
      const py = Math.round(ring[i * 2 + 1] * extent);
      // A move to the first point, then one command of lines to the rest.
      if (i === 0) out.push(...varint(1 * 8 + 1));
      if (i === 1) out.push(...varint((points - 1) * 8 + 2));
      out.push(...varint(zigzag(px - x)), ...varint(zigzag(py - y)));
      x = px;
      y = py;
    }
    if (feature.type === 3) out.push(...varint(1 * 8 + 7));
  }
  return out;
}

function layerBytes(layer: LayerSpec): number[] {
  const keys: string[] = [];
  const values: TagValue[] = [];
  const seen = new Map<string, number>();
  const features = layer.features.map((feature) => {
    const tags: number[] = [];
    for (const [k, v] of Object.entries(feature.tags ?? {})) {
      if (!keys.includes(k)) keys.push(k);
      const id = JSON.stringify(v);
      if (!seen.has(id)) {
        seen.set(id, values.length);
        values.push(v);
      }
      tags.push(...varint(keys.indexOf(k)), ...varint(seen.get(id)!));
    }
    return bytesField(2, [...bytesField(2, tags), ...numberField(3, feature.type), ...bytesField(4, shapeBytes(feature, layer.extent ?? 4096))]);
  });
  const tables = [...keys.flatMap((k) => bytesField(3, text(k))), ...values.flatMap((v) => bytesField(4, valueBytes(v)))];
  return [
    ...numberField(15, 2),
    ...bytesField(1, text(layer.name)),
    ...(layer.tablesFirst ? tables : []),
    ...features.flat(),
    ...(layer.tablesFirst ? [] : tables),
    ...(layer.extent === undefined ? [] : numberField(5, layer.extent)),
  ];
}

/** A vector tile of these layers. */
export function vectorTile(layers: LayerSpec[]): Uint8Array {
  return new Uint8Array(layers.flatMap((layer) => bytesField(3, layerBytes(layer))));
}

/** A square ring, clockwise on the screen as a tile draws an outside. */
export const square = (x0: number, y0: number, x1: number, y1: number) => [x0, y0, x1, y0, x1, y1, x0, y1];
/** The same, the other way: a hole. */
export const hole = (x0: number, y0: number, x1: number, y1: number) => [x0, y0, x0, y1, x1, y1, x1, y0];
