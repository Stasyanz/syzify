// A recorded ride has knots (#471): where the rider stopped, rode aside
// and came back, the track loops, doubles back on itself and wanders within
// a few metres. A road laid along it as it is lies over itself in pieces.
// Here a knot is found in the road's stations, before they are smoothed,
// and the road laid straight across it. The ride's own distance is kept:
// the stations of the knot, and of a stretch each side of it, are spread
// evenly along the straightened road, so the rider is shown a little
// slower there.
//
// A road nears itself in other ways, and those are the road's own and are
// left: a hairpin and a mountain's stacked legs, a lap ridden again, a
// block ridden round, the far end of a course ridden out and back. What
// tells a rider's stop from them is that the course goes on through it
// along one line, and that it is small or goes back along its own way.
// A track is recorded a metre or two off, and no rule here is sure: of a
// mountain's roads with legs under 60 m long and 6 m apart about one in
// ten has a knot found in it, 7 or 8 m apart now and then. And a rider's
// circle on the spot wider than 20 m across is left, the road lying on
// itself there.

/** A station of a road nearer than this to the road farther on, metres,
 * is on one piece of asphalt with it: the road is 6 m wide. */
export const KNOT_NEAR = 6;
/** That are at least this many stations apart along the course: nearer
 * ones are a bend's neighbours. */
const KNOT_LEAST = 3;
/** And at most this many (300 m of the course at 5 m a station): a ride
 * aside to a stop and back is no longer. */
export const KNOT_MOST = 60;
/** The course's way into a knot and out of it are read over this many stations (20 m). */
const AIM = 4;
/** The way in and the way out are straight: each as long from end to end
 * as this share of its own steps. Round a hairpin a way is shorter. */
const STRAIGHT = 0.9;
/** And the course goes straight on through the knot: from the way in to
 * the way out it makes at least this share of the two ways' own lengths. A
 * hairpin comes back beside itself, a corner turns: less. */
const THROUGH = 0.8;
/** A knot is small, all of it within this of where it begins, metres: a
 * rider who stood, or turned about on the spot. A lap or a block ridden
 * round is not. */
export const KNOT_SMALL = 20;
/** Or it goes back along its own way: two of its stations near each other
 * whose directions are opposed by more than this (a cosine: 120°). */
const BACK = -0.5;
/** And then no farther than this from where it begins, metres: a ride
 * aside to a kerb, a car, a judge's table. A mountain's long legs
 * go farther. */
export const KNOT_FAR = 60;
/** Where the track leaves the road and where it is back on it, it is
 * turning: a knot's ends are looked for up to this many stations out from
 * the two places found near each other, where the road is straight again. */
const OUT = 3;
/** A knot's lost metres are shared with this many of its own lengths of
 * road each side of it: with two, the rider is shown at four fifths of
 * their speed, over five lengths of the knot. Slower where the course's
 * end or another knot leaves less road to share with. */
const SPREAD = 2;

/** A knot: the stations from `from` to `to`, the road straight into the first and out of the last. */
export type Knot = readonly [from: number, to: number];

/** The knots of a road's stations, in their order, none within another. */
export function knotsOf(x: ArrayLike<number>, z: ArrayLike<number>): Knot[] {
  const n = x.length;
  const out: Knot[] = [];
  const far = (a: number, b: number) => Math.hypot(x[b] - x[a], z[b] - z[a]);
  /** From station `a` to the road between station `b` and the next: two ways that pass each other have
   * their stations where they fall, up to half a step apart along. */
  const off = (a: number, b: number) => {
    const sx = x[b + 1] - x[b];
    const sz = z[b + 1] - z[b];
    const square = sx * sx + sz * sz;
    const t = square > 0 ? Math.min(1, Math.max(0, ((x[a] - x[b]) * sx + (z[a] - z[b]) * sz) / square)) : 0;
    return Math.hypot(x[b] + sx * t - x[a], z[b] + sz * t - z[a]);
  };
  /** All of it within `reach` of where it begins. */
  const within = (from: number, to: number, reach: number) => {
    for (let k = from + 1; k < to; k++) if (far(from, k) > reach) return false;
    return true;
  };
  /** A way from station to station as straight as a road is. */
  const straight = (a: number, b: number) => {
    let steps = 0;
    for (let k = a; k < b; k++) steps += far(k, k + 1);
    return far(a, b) >= STRAIGHT * steps;
  };
  /** Two of its stations near each other and going opposite ways. */
  const back = (from: number, to: number) => {
    for (let p = from; p < to; p++) {
      const px = x[p + 1] - x[p];
      const pz = z[p + 1] - z[p];
      for (let q = p + KNOT_LEAST; q < to; q++) {
        if (far(p, q) >= KNOT_NEAR) continue;
        const qx = x[q + 1] - x[q];
        const qz = z[q + 1] - z[q];
        if (px * qx + pz * qz < BACK * Math.hypot(px, pz) * Math.hypot(qx, qz)) return true;
      }
    }
    return false;
  };
  /** The course goes straight on through it. */
  /** The course goes on through it along one line: the way out the way in's own, not one beside it. */
  const through = (from: number, to: number) => {
    if (!straight(from - AIM, from) || !straight(to, to + AIM)) return false;
    if (far(from - AIM, to + AIM) < THROUGH * (far(from - AIM, from) + far(to, to + AIM))) return false;
    // The way in, a unit; the way out along it and aside of it.
    const length = far(from - AIM, from);
    // The receiver stood still: no way in to read.
    if (length === 0) return false;
    const ix = (x[from] - x[from - AIM]) / length;
    const iz = (z[from] - z[from - AIM]) / length;
    const along = (k: number) => (x[k] - x[from]) * ix + (z[k] - z[from]) * iz;
    const aside = (k: number) => Math.abs((x[k] - x[from]) * iz - (z[k] - z[from]) * ix);
    // Going the same way, on the same line (a leg of a mountain's road two legs up goes the same way, beside), and not behind.
    return along(to + AIM) - along(to) >= THROUGH * far(to, to + AIM) && aside(to) < KNOT_NEAR && aside(to + AIM) < KNOT_NEAR && along(to) > -KNOT_NEAR;
  };
  const knot = (from: number, to: number) => {
    // Where the course begins or ends in it there is no way in, or out, to read: only a small one is taken.
    if (from < AIM || to > n - 1 - AIM) return within(from, to, KNOT_SMALL);
    return through(from, to) && (within(from, to, KNOT_SMALL) || (within(from, to, KNOT_FAR) && back(from, to)));
  };
  /** The knot about two places near each other: the nearest ends out from them that make one. */
  const about = (i: number, j: number): Knot | null => {
    for (let out = 0; out <= 2 * OUT; out++) {
      for (let a = Math.max(0, out - OUT); a <= Math.min(OUT, out); a++) {
        const from = i - a;
        const to = j + out - a;
        if (from >= 0 && to <= n - 1 && knot(from, to)) return [from, to];
      }
    }
    return null;
  };
  // From every station, the farthest stretch on that is near it and in a knot with it: the whole of a knot, not its first loop.
  const found: Knot[] = [];
  for (let i = 0; i < n - KNOT_LEAST; i++) {
    for (let j = Math.min(n - 1, i + KNOT_MOST); j > i + KNOT_LEAST; j--) {
      const knot = off(i, j - 1) < KNOT_NEAR ? about(i, j) : null;
      if (knot) {
        found.push(knot);
        break;
      }
    }
  }
  // The longest first, and none over another: a knot's small tangles are within it.
  found.sort((a, b) => b[1] - b[0] - (a[1] - a[0]) || a[0] - b[0]);
  const taken = new Uint8Array(n);
  for (const [from, to] of found) {
    let free = true;
    for (let k = from; k <= to; k++) if (taken[k]) free = false;
    if (!free) continue;
    taken.fill(1, from, to + 1);
    out.push([from, to]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** Lay the road's stations straight across its knots, in place. Returns the knots found. */
export function untie(x: Float32Array, z: Float32Array): Knot[] {
  const n = x.length;
  const knots = knotsOf(x, z);
  let done = 0;
  for (let k = 0; k < knots.length; k++) {
    const [from, to] = knots[k];
    const wide = SPREAD * (to - from);
    // Not into the knot before, which is laid already, nor into the next, which is not yet.
    const first = Math.max(done, from - wide);
    const last = Math.min(k + 1 < knots.length ? knots[k + 1][0] : n - 1, to + wide);
    // The way as it will be: up to the knot, and on from its far end. The knot's two ends are a few steps
    // apart and may not be on one line with the road (the track is leaving it there, or not yet back): the way
    // goes from the station before the one to the station after the other.
    const way: number[] = [];
    for (let i = first; i <= Math.max(first, from - 1); i++) way.push(i);
    for (let i = Math.min(last, to + 1); i <= last; i++) way.push(i);
    const px = way.map((i) => x[i]);
    const pz = way.map((i) => z[i]);
    const along = [0];
    for (let i = 1; i < way.length; i++) along.push(along[i - 1] + Math.hypot(px[i] - px[i - 1], pz[i] - pz[i - 1]));
    const length = along[along.length - 1];
    let at = 0;
    for (let i = first; i <= last; i++) {
      const s = (length * (i - first)) / (last - first);
      while (at < along.length - 2 && along[at + 1] < s) at++;
      const span = along[at + 1] - along[at];
      const t = span > 0 ? (s - along[at]) / span : 0;
      x[i] = px[at] + (px[at + 1] - px[at]) * t;
      z[i] = pz[at] + (pz[at + 1] - pz[at]) * t;
    }
    done = last;
  }
  return knots;
}
