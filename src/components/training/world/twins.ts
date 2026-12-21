// A course ridden out and back, or round a lap again, passes one road
// twice, and is recorded a few metres aside the second time (#476). A road
// laid along every pass lies beside itself, one's shoulder over the other's
// asphalt. Here the later pass is put on the line of the earlier one: one
// road for both, and the rider, who keeps to the right, comes back on the
// other lane. The ride's distance is kept: every station is still there,
// on the earlier pass's line.

/** A pass within this of an earlier one, metres, is on the same road: the
 * two sides of a wide road, and a receiver's few metres. A flat road that
 * runs beside itself so near is taken for one too. */
export const REACH = 15;
/** Once along an earlier pass, it stays so out to this: a receiver wanders. */
const HOLD = REACH + 5;
/** Going the same way or the opposite one, within 45° (a cosine). */
export const ALIGNED = 0.7;
/** The same way: only a pass this many stations on (200 m) is another
 * pass, nearer it is the road going on, or the leg after next of a
 * mountain's road with short legs. A lap of a track is longer. Legs of
 * 100 m and longer that climb 2 % and less, 8 m apart and nearer, are
 * taken each for the leg after next, and laid on it. */
const GAP_SAME = 40;
/** The opposite way: from the turn about itself. */
const GAP_BACK = 4;
/** Along a pass its place on the earlier one moves evenly: a leap of more
 * than this many stations is another stretch. */
export const LEAP = 3;
/** A pass this much higher or lower, metres, is another road: a bridge
 * over the first, a floor of a ramp. */
export const HIGH = 4.5;
/** And this much more with every station ridden between the two passes
 * (half a metre a kilometre): a barometer drifts by metres an hour. Back
 * from a turn that is a metre for every kilometre from it; one that drifts
 * faster leaves the way back a road of its own. A turn of a spiral ramp is
 * no hour after the turn under it. */
const DRIFT = 0.0025;
/** Two passes of one road keep their heights' difference. Two legs of a
 * mountain's road do not: one climbs away from the other. Over this many
 * stations (100 m)… */
const OVER = 20;
/** …the difference changes by less than this, metres, or is soon back as
 * it was (a barometer's start): two legs part twice as fast as the road
 * climbs, so legs of 1 % and flatter are taken for one road. */
const RISE = 2;
/** A stretch shorter than this many stations (150 m) is left as recorded. */
export const MIN_RUN = 30;
/** A stretch joins the earlier pass's line over this many stations. */
export const RAMP = 8;
/** A few stations with no earlier pass found in the middle of a stretch
 * are of it: a receiver's leap aside, a stop. */
const HOLE = 12;

/** Where a road runs along an earlier pass of itself. */
export interface Twins {
  /** The station of the earlier pass a station lies on, with the part of the way to the next; NaN where it is on its own. */
  twin: Float32Array;
  /** How much a station is on the earlier pass's line, 0…1: 1 all of it. */
  joined: Float32Array;
  /** 1 going the earlier pass's way, −1 against it, 0 on its own. */
  way: Int8Array;
}

const CELL = 24;
const key = (cx: number, cz: number) => (cx + 32768) * 65536 + (cz + 32768);

/** A value of `v` at station `s` and the part of the way to the next. */
export function valueAt(v: ArrayLike<number>, s: number): number {
  const i = Math.min(v.length - 2, Math.floor(s));
  return v[i] + (v[i + 1] - v[i]) * (s - i);
}

/** Find where the road at `x`, `z` runs along an earlier pass of itself, and put it on that pass's line, in place. */
export function rejoin(x: Float32Array, z: Float32Array, elevation: ArrayLike<number>): Twins {
  const n = x.length;
  const twin = new Float32Array(n).fill(NaN);
  const joined = new Float32Array(n);
  const way = new Int8Array(n);
  const cells = new Map<number, number[]>();
  for (let j = 0; j < n - 1; j++) {
    const k = key(Math.floor(x[j] / CELL), Math.floor(z[j] / CELL));
    const list = cells.get(k);
    if (list) list.push(j);
    else cells.set(k, [j]);
  }
  // Every station's place on an earlier pass: the one the station before it was along, if that goes on;
  // else the nearest.
  for (let i = 1; i < n; i++) {
    const a = i - 1;
    const b = Math.min(n - 1, i + 1);
    const tx = x[b] - x[a];
    const tz = z[b] - z[a];
    const long = Math.hypot(tx, tz);
    if (long === 0) continue;
    const cx = Math.floor(x[i] / CELL);
    const cz = Math.floor(z[i] / CELL);
    let near = REACH;
    let nearAt = NaN;
    let nearWay = 0;
    let held = HOLD;
    let heldAt = NaN;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const list = cells.get(key(cx + dx, cz + dz));
        if (!list) continue;
        for (const j of list) {
          if (j + 1 > i - GAP_BACK) break;
          const sx = x[j + 1] - x[j];
          const sz = z[j + 1] - z[j];
          const square = sx * sx + sz * sz;
          if (square === 0) continue;
          const along = (tx * sx + tz * sz) / (long * Math.sqrt(square));
          if (Math.abs(along) < ALIGNED) continue;
          const sign = along > 0 ? 1 : -1;
          if (sign > 0 && j + 1 > i - GAP_SAME) continue;
          const t = Math.min(1, Math.max(0, ((x[i] - x[j]) * sx + (z[i] - z[j]) * sz) / square));
          const dist = Math.hypot(x[j] + sx * t - x[i], z[j] + sz * t - z[i]);
          if (Math.abs(elevation[i] - (elevation[j] + (elevation[j + 1] - elevation[j]) * t)) >= HIGH + DRIFT * (i - j)) continue;
          if (sign === way[i - 1] && Math.abs(j + t - twin[i - 1] - sign) <= LEAP) {
            if (dist < held) {
              held = dist;
              heldAt = j + t;
            }
          } else if (dist < near) {
            near = dist;
            nearAt = j + t;
            nearWay = sign;
          }
        }
      }
    }
    if (!Number.isNaN(heldAt)) {
      twin[i] = heldAt;
      way[i] = way[i - 1];
    } else if (nearWay !== 0) {
      twin[i] = nearAt;
      way[i] = nearWay;
    }
  }
  // A few stations with none, between two that are along one pass, are along it too.
  for (let i = 2; i < n; i++) {
    if (way[i] !== 0 || way[i - 1] === 0) continue;
    let b = i;
    while (b < n && way[b] === 0) b++;
    const from = i - 1;
    if (b < n && b - i <= HOLE && way[b] === way[from] && Math.abs(twin[b] - twin[from] - way[from] * (b - from)) <= LEAP + (b - i) / 2) {
      for (let k = i; k < b; k++) {
        twin[k] = twin[from] + ((twin[b] - twin[from]) * (k - from)) / (b - from);
        way[k] = way[from];
      }
    }
    i = b;
  }
  // The stretches: one way, the place on the earlier pass moving evenly, the heights' difference kept.
  const kept = new Uint8Array(n);
  for (let a = 1; a < n; ) {
    if (way[a] === 0) {
      a++;
      continue;
    }
    let b = a;
    while (b + 1 < n && way[b + 1] === way[a] && Math.abs(twin[b + 1] - twin[b]) <= LEAP) b++;
    const apart = (i: number) => elevation[i] - valueAt(elevation, twin[i]);
    const changed = (i: number, from: number) => Math.abs(apart(i) - apart(from)) >= RISE;
    // The two part here: the difference is another than it was `OVER` stations back, and stays another
    // as far on, seen from there and from as far back again. A start of the barometer is over by then.
    const parts = (i: number) => {
      if (i - OVER < a || !changed(i, i - OVER)) return false;
      const on = Math.min(b, i + OVER);
      return changed(on, i - OVER) && (i - 2 * OVER < a || changed(on, i - 2 * OVER));
    };
    for (let p = a; p <= b; p++) {
      if (parts(p)) continue;
      let q = p;
      while (q + 1 <= b && !parts(q + 1)) q++;
      if (q - p + 1 >= MIN_RUN) {
        kept.fill(1, p, q + 1);
        // Never back along the earlier pass, and evenly: a receiver's wander is not the rider's.
        for (let i = p + 1; i <= q; i++) twin[i] = way[a] > 0 ? Math.max(twin[i], twin[i - 1]) : Math.min(twin[i], twin[i - 1]);
        for (let pass = 0; pass < 3; pass++) {
          let before = twin[p];
          for (let i = p + 1; i < q; i++) {
            const here = twin[i];
            twin[i] = (before + 2 * here + twin[i + 1]) / 4;
            before = here;
          }
        }
      }
      p = q;
    }
    a = b + 1;
  }
  // In the course's order. An earlier pass that is itself along one before it lies on that one's line, and
  // a station along it will lie there too: a third lap on the first's line. But only a line within reach of
  // the station and near its height: a mountain's leg taken for the leg after next would be laid, leg by
  // leg, on the lowest of them all. Such a station is on its own.
  const line = twin.slice();
  const stretch = kept.slice();
  for (let i = 1; i < n; i++) {
    if (!kept[i]) continue;
    const j = Math.min(n - 2, Math.floor(twin[i]));
    if (!kept[j] && !kept[j + 1]) continue;
    // Between two stations of that pass; or by one, where the pass comes to its line or leaves it: a step
    // on along that one's line.
    const part = twin[i] - j;
    const both = kept[j] && kept[j + 1] && way[j] === way[j + 1] && Math.abs(line[j + 1] - line[j]) <= LEAP;
    const by = kept[j] ? j : j + 1;
    const first = both ? line[j] + (line[j + 1] - line[j]) * part : line[by] + way[by] * (part - (by - j));
    line[i] = Math.min(n - 1, Math.max(0, first));
    const off = Math.hypot(valueAt(x, line[i]) - x[i], valueAt(z, line[i]) - z[i]);
    if (off >= HOLD + 2 || Math.abs(elevation[i] - valueAt(elevation, line[i])) >= HIGH + DRIFT * (i - line[i]) + 0.5) kept[i] = 0;
  }
  // A few stations of a stretch let go of there, with the stretch going on both sides of them, are of it
  // all the same: a receiver's leap aside, as where no earlier pass was found. No more of them than the
  // stretch takes to come to the line (#484).
  for (let i = 1; i < n; i++) {
    if (kept[i] || !stretch[i] || !kept[i - 1]) continue;
    let b = i;
    while (b < n && !kept[b] && stretch[b]) b++;
    if (b < n && kept[b] && b - i <= RAMP) kept.fill(1, i, b);
    i = b;
  }
  // More of them may leave a few of the stretch between them: too few to come to the line and leave it,
  // they would step aside toward it and back. Left as recorded, as any short stretch is.
  for (let a = 0; a < n; ) {
    let b = a;
    while (b < n && kept[b]) b++;
    if (b - a < MIN_RUN) kept.fill(0, a, b);
    a = b + 1;
  }
  // A stretch comes to the line from where the course is on its own, and leaves it so: not where one stretch
  // follows another (a lap after a lap), nor at the course's end.
  let far = 0;
  for (let i = 0; i < n; i++) {
    far = kept[i] ? far + 1 : 0;
    joined[i] = Math.min(1, far / RAMP);
  }
  far = Infinity;
  for (let i = n - 1; i >= 0; i--) {
    far = kept[i] ? far + 1 : 0;
    joined[i] = Math.min(joined[i], far / RAMP);
  }
  // In the course's order: the earlier pass lies where it is drawn by then, on its own line, coming to
  // another's, or on it. A station goes there: it never leaps to a line the pass it is along has not reached.
  for (let i = 1; i < n; i++) {
    if (!kept[i]) {
      twin[i] = NaN;
      way[i] = 0;
      continue;
    }
    x[i] += (valueAt(x, twin[i]) - x[i]) * joined[i];
    z[i] += (valueAt(z, twin[i]) - z[i]) * joined[i];
  }
  return { twin, joined, way };
}

/** The stretches of stations `s0`…`s1` that have a road of their own to draw: not those all on an earlier pass's line. */
export function ownRuns(joined: ArrayLike<number>, s0: number, s1: number): [number, number][] {
  const out: [number, number][] = [];
  let from = -1;
  for (let s = s0; s < s1; s++) {
    const own = !(joined[s] === 1 && joined[s + 1] === 1);
    if (own && from < 0) from = s;
    if (!own && from >= 0) {
      out.push([from, s]);
      from = -1;
    }
  }
  if (from >= 0) out.push([from, s1]);
  return out;
}
