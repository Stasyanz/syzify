// A reader of Mapbox Vector Tiles, as much of it as the world's places need
// (#436): the named layers' features, their properties and their shapes.
// The format is a few protobuf messages; no library is brought for it.

/** A feature's value: a tag of the map's data. */
export type TagValue = string | number | boolean;

export interface TileFeature {
  /** 1 a point, 2 a line, 3 a polygon. */
  type: number;
  tags: Record<string, TagValue>;
  /** Its rings (or lines, or points), each a flat list of x, y in the
   * tile's own square: 0 to 1, x east and y south. */
  rings: number[][];
}

/** A cursor over a message's bytes. */
class Reader {
  at = 0;
  constructor(
    readonly bytes: Uint8Array,
    readonly end = bytes.length,
  ) {}

  more(): boolean {
    return this.at < this.end;
  }

  /** A number of up to 64 bits, 7 to a byte; exact to 2^53. */
  varint(): number {
    let value = 0;
    let scale = 1;
    for (;;) {
      if (this.at >= this.end) throw new Error("a tile cut short");
      const byte = this.bytes[this.at++];
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
      scale *= 128;
    }
  }

  /** The message, the text or the packed numbers that come next. */
  part(): Reader {
    const length = this.varint();
    if (this.at + length > this.end) throw new Error("a tile cut short");
    const part = new Reader(this.bytes.subarray(this.at, this.at + length));
    this.at += length;
    return part;
  }

  text(): string {
    return new TextDecoder().decode(this.part().bytes);
  }

  /** Step over a field of this wire type. */
  skip(wire: number): void {
    if (wire === 0) this.varint();
    else if (wire === 1) this.at += 8;
    else if (wire === 2) this.part();
    else if (wire === 5) this.at += 4;
    else throw new Error(`a tile with a field of kind ${wire}`);
  }
}

/** A signed number written as zigzag. */
const zigzag = (n: number) => (n % 2 === 0 ? n / 2 : -(n + 1) / 2);

function value(r: Reader): TagValue {
  let out: TagValue = "";
  while (r.more()) {
    const key = r.varint();
    const field = key >> 3;
    const wire = key & 7;
    if (field === 1) out = r.text();
    else if (field === 2) {
      out = new DataView(r.bytes.buffer, r.bytes.byteOffset + r.at, 4).getFloat32(0, true);
      r.at += 4;
    } else if (field === 3) {
      out = new DataView(r.bytes.buffer, r.bytes.byteOffset + r.at, 8).getFloat64(0, true);
      r.at += 8;
    } else if (field === 4 || field === 5) out = r.varint();
    else if (field === 6) out = zigzag(r.varint());
    else if (field === 7) out = r.varint() !== 0;
    else r.skip(wire);
  }
  return out;
}

/** A feature's shape: pen commands, each a move, lines or a close. */
/** No tile's square is wider than this, in its own units. */
const LARGEST_EXTENT = 65536;

function shape(r: Reader, extent: number): number[][] {
  const rings: number[][] = [];
  let ring: number[] | null = null;
  let x = 0;
  let y = 0;
  while (r.more()) {
    const command = r.varint();
    const what = command & 7;
    const times = command >> 3;
    if (what === 7) continue;
    if (what !== 1 && what !== 2) throw new Error(`a tile with a pen command ${what}`);
    for (let i = 0; i < times; i++) {
      x += zigzag(r.varint());
      y += zigzag(r.varint());
      if (what === 1 || !ring) {
        ring = [];
        rings.push(ring);
      }
      ring.push(x / extent, y / extent);
    }
  }
  return rings;
}

interface RawFeature {
  type: number;
  tags: number[];
  shape: Reader | null;
}

function layer(r: Reader): { name: string; features: TileFeature[] } {
  let name = "";
  let extent = 4096;
  const keys: string[] = [];
  const values: TagValue[] = [];
  const raw: RawFeature[] = [];
  while (r.more()) {
    const key = r.varint();
    const field = key >> 3;
    if (field === 1) name = r.text();
    else if (field === 2) raw.push(feature(r.part()));
    else if (field === 3) keys.push(r.text());
    else if (field === 4) values.push(value(r.part()));
    else if (field === 5) extent = r.varint();
    else r.skip(key & 7);
  }
  // A square of no size, or of one no tile has, is no tile: its shapes
  // would lie nowhere, or anywhere.
  if (extent < 1 || extent > LARGEST_EXTENT) throw new Error(`a tile with a square of ${extent}`);
  // The keys, the values and the extent may come after the features.
  const features = raw.map((f): TileFeature => {
    const tags: Record<string, TagValue> = {};
    for (let i = 0; i + 1 < f.tags.length; i += 2) {
      const k = keys[f.tags[i]];
      const v = values[f.tags[i + 1]];
      if (k !== undefined && v !== undefined) tags[k] = v;
    }
    return { type: f.type, tags, rings: f.shape ? shape(f.shape, extent) : [] };
  });
  return { name, features };
}

function feature(r: Reader): RawFeature {
  const out: RawFeature = { type: 0, tags: [], shape: null };
  while (r.more()) {
    const key = r.varint();
    const field = key >> 3;
    if (field === 2) {
      const packed = r.part();
      while (packed.more()) out.tags.push(packed.varint());
    } else if (field === 3) out.type = r.varint();
    else if (field === 4) out.shape = r.part();
    else r.skip(key & 7);
  }
  return out;
}

/** The features of the layers named in `want`, by layer. A tile that is not
 * one throws. */
export function readTile(bytes: Uint8Array, want: ReadonlySet<string>): Map<string, TileFeature[]> {
  const out = new Map<string, TileFeature[]>();
  const r = new Reader(bytes);
  while (r.more()) {
    const key = r.varint();
    if (key >> 3 !== 3) {
      r.skip(key & 7);
      continue;
    }
    const part = r.part();
    // The name is read first, and the rest only of a layer that is wanted.
    const named = peekName(part);
    if (!want.has(named)) continue;
    const read = layer(part);
    out.set(read.name, [...(out.get(read.name) ?? []), ...read.features]);
  }
  return out;
}

function peekName(layerPart: Reader): string {
  const r = new Reader(layerPart.bytes);
  while (r.more()) {
    const key = r.varint();
    if (key >> 3 === 1) return r.text();
    r.skip(key & 7);
  }
  return "";
}

/** Twice a ring's area in the tile's square: above zero it runs clockwise
 * on the screen, which is how a tile draws a shape's outside; a hole runs
 * the other way. */
export function ringArea(ring: number[]): number {
  let sum = 0;
  for (let i = 0, n = ring.length; i < n; i += 2) {
    const j = (i + 2) % n;
    sum += ring[i] * ring[j + 1] - ring[j] * ring[i + 1];
  }
  return sum;
}
