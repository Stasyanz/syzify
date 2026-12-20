import { ShaderChunk } from "three";

/** What marks the sun's lighting as taught already. */
const TAUGHT = "// the rider's shadow";
/** The end of the line three.js dims a directional light by its own shadow with. */
const OWN = "vDirectionalShadowCoord[ i ] ) : 1.0;";
/** How much of the sun the rider leaves at a place, and how high the sun stands (the sine of it): known to all
 * of the lighting, the sun's part and the sky's. */
const KNOWN = "float riderLit = 1.0;\nfloat riderSun = 1.0;\n";
/** The sun dimmed once more, by the second shadow map: the rider's (#515).
 * The first directional light alone, and only where there is a second
 * shadow: a scene with one is lit as three.js lights it. */
const SECOND =
  "\n\t\t#if UNROLLED_LOOP_INDEX == 0 && NUM_DIR_LIGHT_SHADOWS > 1 " +
  TAUGHT +
  "\n\t\tdirectionalLightShadow = directionalLightShadows[ 1 ];" +
  "\n\t\triderLit = ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ 1 ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ 1 ] ) : 1.0;" +
  "\n\t\tdirectLight.color *= riderLit;" +
  "\n\t\triderSun = dot( directionalLight.direction, ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );" +
  "\n\t\t#endif";
/** The line three.js adds the sky's light with. */
const SKY = "irradiance += getHemisphereLightIrradiance( hemisphereLights[ i ], geometryNormal );";
/** With the sun low the rider's shadow takes this share of the sky's light too, and none with the sun this high
 * (the sine of its height) or higher (#526). */
export const SKY_SHARE = 0.45;
export const SKY_SHARE_UNDER = 0.34;
/** The sky's light dimmed by the rider's shadow, the more the lower the sun (#526): the glow about a low sun is
 * a light of its own, and the rider stands in its way. A flat road takes next to nothing from a sun on the
 * horizon, so a shadow that takes the sun's light alone is not seen on it. */
const SKY_DIMMED =
  "\n\t\t\t#if UNROLLED_LOOP_INDEX == 0 " +
  TAUGHT +
  "\n\t\t\tirradiance *= mix( 1.0, riderLit, " +
  SKY_SHARE.toFixed(2) +
  " * ( 1.0 - smoothstep( 0.0, " +
  SKY_SHARE_UNDER.toFixed(2) +
  ", riderSun ) ) );" +
  "\n\t\t\t#endif";

/**
 * One sun, two shadow maps (#514, #515). three.js gives a light one map, and
 * one map cannot be both wide enough for a hillside and fine enough for a
 * bicycle's spokes. So a second light stands where the sun does, gives no
 * light of its own and has the fine map; and every lit thing is taught to dim
 * the sun by that map as well as by the sun's own.
 *
 * Taught to three.js's own text of the lighting, once, for whatever is
 * compiled after: all of the world is.
 */
export function teachSecondShadow(): void {
  const chunk = ShaderChunk.lights_fragment_begin;
  if (chunk.includes(TAUGHT)) return;
  // Another three.js may word the line otherwise: the rider then has no shadow, and it is said where it is seen.
  if (!chunk.includes(OWN)) {
    console.warn("The rider's shadow: three.js's lighting is not as it was, the second shadow map is not read");
    return;
  }
  // The sky's line worded otherwise costs the shadow in the sky's light alone, not the shadow.
  if (!chunk.includes(SKY)) console.warn("The rider's shadow: three.js's lighting is not as it was, the sky's light is not dimmed by it");
  ShaderChunk.lights_fragment_begin = KNOWN + chunk.replace(OWN, OWN + SECOND).replace(SKY, SKY + SKY_DIMMED);
}

/** What the world's shadows were last drawn for: where the rider was, where
 * the sun, whether it cast any, whether all of the world stood, and when, ms. */
export interface ShadowsDrawn {
  x: number;
  z: number;
  sun: readonly [number, number, number];
  casts: boolean;
  whole: boolean;
  at: number;
}

/** Shadows never drawn: whatever is asked of them, they are stale. */
export const NOT_DRAWN: ShadowsDrawn = { x: Infinity, z: Infinity, sun: [0, 0, 0], casts: false, whole: false, at: -Infinity };

/** The world's shadows are drawn anew when the rider is this far from where they were drawn for, metres. */
export const SHADOW_STEP = 40;
/** While the world is being built they are drawn anew this often, ms: its trees and houses come piece by piece. */
export const SHADOW_KEEPS_MS = 1000;

/**
 * Whether the world's shadows are to be drawn anew (#514). The world stands
 * still, so its shadow map is not drawn every frame: only when the rider has
 * gone a step from where it was drawn for, or the sun has moved or begun or
 * ceased to cast. A rider who stands, or a ride paused, draws none.
 *
 * A world still being built is another matter: what casts comes piece by
 * piece, so its shadows are drawn anew as they grow old, and once more when
 * all of it stands.
 */
export function shadowsStale(drawn: ShadowsDrawn, now: ShadowsDrawn): boolean {
  if (Math.hypot(now.x - drawn.x, now.z - drawn.z) > SHADOW_STEP) return true;
  if (now.sun.some((v, i) => v !== drawn.sun[i])) return true;
  if (now.casts !== drawn.casts || now.whole !== drawn.whole) return true;
  return !now.whole && now.at - drawn.at > SHADOW_KEEPS_MS;
}
