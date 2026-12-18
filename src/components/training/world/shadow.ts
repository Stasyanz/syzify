/** A place, or a way: x east, y up, z south. */
export type Triple = [x: number, y: number, z: number];

const dot = (a: Triple, b: Triple) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Where the sun's shadow box is aimed when the rider is at `here` (#460):
 * the nearest place to them that lies a whole number of the shadow map's
 * texels, `texel` metres each, across the light and up it. The light comes
 * from `from`, a way of length 1.
 *
 * The box goes with the rider. Moved smoothly, its texels fall on the
 * ground a little otherwise every frame, and every shadow's edge crawls;
 * moved by whole texels, they stay where they are on the ground. The two
 * ways across the light are the shadow camera's own: it looks down the
 * light with the world's up for its up. */
export function shadowAim(here: Triple, from: Triple, texel: number): Triple {
  // The camera's right: the world's up across the light; under a light from straight overhead, and from there alone,
  // the camera takes the east for it.
  const flat = Math.hypot(from[0], from[2]);
  const right: Triple = flat === 0 ? [1, 0, 0] : [from[2] / flat, 0, -from[0] / flat];
  const up: Triple = [from[1] * right[2] - from[2] * right[1], from[2] * right[0] - from[0] * right[2], from[0] * right[1] - from[1] * right[0]];
  const across = Math.round(dot(here, right) / texel) * texel;
  const along = Math.round(dot(here, up) / texel) * texel;
  const deep = dot(here, from);
  return [right[0] * across + up[0] * along + from[0] * deep, right[1] * across + up[1] * along + from[1] * deep, right[2] * across + up[2] * along + from[2] * deep];
}
