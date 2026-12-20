import { DirectionalLight, HemisphereLight, PointLight, ShaderChunk } from "three";
import { WebGLLights } from "three/src/renderers/webgl/WebGLLights.js";
import { afterEach, expect, it, vi } from "vitest";
import { NOT_DRAWN, SHADOW_KEEPS_MS, SHADOW_STEP, SKY_SHARE, SKY_SHARE_UNDER, shadowsStale, teachSecondShadow, type ShadowsDrawn } from "./shadows";

const lights = ShaderChunk.lights_fragment_begin;
afterEach(() => {
  ShaderChunk.lights_fragment_begin = lights;
});

it("teaches three.js's lighting to dim the first sun by the second shadow map too, once (#515)", () => {
  expect(lights).not.toContain("the rider's shadow");
  teachSecondShadow();
  const taught = ShaderChunk.lights_fragment_begin;
  // Three things are added; taken out, they leave three.js's own text.
  const known = "float riderLit = 1.0;\nfloat riderSun = 1.0;\n";
  expect(taught.startsWith(known)).toBe(true);
  const added = taught.slice(taught.indexOf("\n\t\t#if UNROLLED_LOOP_INDEX == 0 && NUM_DIR_LIGHT_SHADOWS > 1"), taught.indexOf("\n\t\t#endif\n\t\t#endif") + "\n\t\t#endif".length);
  const sky = taught.slice(taught.indexOf("\n\t\t\t#if UNROLLED_LOOP_INDEX == 0 // the rider's shadow"), taught.indexOf("riderSun ) ) );\n\t\t\t#endif") + "riderSun ) ) );\n\t\t\t#endif".length);
  expect(taught.slice(known.length).replace(added, "").replace(sky, "")).toBe(lights);
  // The first sun alone, where there is a second shadow, by the second light's map and its own numbers.
  expect(added).toContain("directionalLightShadow = directionalLightShadows[ 1 ];");
  expect(added).toContain("riderLit = ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ 1 ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ 1 ] ) : 1.0;");
  expect(added).toContain("directLight.color *= riderLit;");
  // In the suns' loop, after the sun's own shadow is taken, inside the same asking whether there are shadows at
  // all, and before the thing is lit.
  const own = taught.indexOf("vDirectionalShadowCoord[ i ] ) : 1.0;");
  const second = taught.indexOf(added);
  expect(own).toBeGreaterThan(taught.indexOf("for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ )"));
  expect(second).toBe(own + "vDirectionalShadowCoord[ i ] ) : 1.0;".length);
  const after = taught.slice(second + added.length);
  expect(after).toMatch(/^\n\t\t#endif\s+RE_Direct\( directLight/);
  // Nothing in it for the loop's unrolling to trip on: no braces, and the light is named by number.
  expect(added).not.toMatch(/[{}]|\[ i \]/);
  expect(sky).not.toMatch(/[{}]|\[ i \]/);
  // Taught twice, it is taught once.
  const said = vi.spyOn(console, "warn").mockImplementation(() => {});
  teachSecondShadow();
  expect(ShaderChunk.lights_fragment_begin).toBe(taught);
  expect(said).not.toHaveBeenCalled();
  // A three.js that words either line otherwise is left as it is, and it is said.
  ShaderChunk.lights_fragment_begin = "another wording";
  teachSecondShadow();
  expect(ShaderChunk.lights_fragment_begin).toBe("another wording");
  expect(said).toHaveBeenCalledTimes(1);
  expect(said.mock.calls[0][0]).toContain("the second shadow map is not read");
  // One that words the sky's line otherwise keeps the shadow in the sun's light (#515), and that is said too.
  const half = lights.replace("irradiance += getHemisphereLightIrradiance(", "irradiance += theSky(");
  ShaderChunk.lights_fragment_begin = half;
  teachSecondShadow();
  expect(ShaderChunk.lights_fragment_begin).toBe(known + half.replace("vDirectionalShadowCoord[ i ] ) : 1.0;", "vDirectionalShadowCoord[ i ] ) : 1.0;" + added));
  expect(said).toHaveBeenCalledTimes(2);
  expect(said.mock.calls[1][0]).toContain("the sky's light is not dimmed by it");
  said.mockRestore();
});

it("has the rider's shadow take a share of the sky's light too, the greater the lower the sun (#526)", () => {
  teachSecondShadow();
  const taught = ShaderChunk.lights_fragment_begin;
  // How high the sun stands is read where its shadow is: the way to it against the world's up, as the eye has it.
  expect(taught).toContain("riderSun = dot( directionalLight.direction, ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );");
  // The sky's light is dimmed once, right after it is added, in its own loop.
  const line = "irradiance += getHemisphereLightIrradiance( hemisphereLights[ i ], geometryNormal );";
  const dimmed = "\n\t\t\t#if UNROLLED_LOOP_INDEX == 0 // the rider's shadow\n\t\t\tirradiance *= mix( 1.0, riderLit, 0.45 * ( 1.0 - smoothstep( 0.0, 0.34, riderSun ) ) );\n\t\t\t#endif";
  expect(taught.indexOf(line + dimmed)).toBeGreaterThan(taught.indexOf("RE_Direct( directLight"));
  expect([SKY_SHARE, SKY_SHARE_UNDER]).toEqual([0.45, 0.34]);
  // What is known of the rider's shadow is told before any of the lighting, and is "none" where nothing tells
  // it: a thing with no second shadow map is lit as three.js lights it.
  expect(taught.indexOf("float riderLit = 1.0;")).toBe(0);
});

it("has three.js give the sun's shadow map the first place and the rider's the second, whatever lights stand before (#515)", () => {
  const sun = new DirectionalLight(0xffffff, 3);
  const shade = new DirectionalLight(0xffffff, 0);
  for (const light of [sun, shade]) {
    light.castShadow = true;
    light.shadow.map = { texture: light } as never;
  }
  const lights = new WebGLLights({ has: () => false } as never);
  // As the scene holds them: the sky's light and a lamp that casts nothing may come first.
  lights.setup([new HemisphereLight(), new PointLight(), sun, shade]);
  expect(lights.state.directionalShadowMap as unknown[]).toEqual([sun, shade]);
  expect(lights.state.directional.length).toBe(2);
  // The order the scene has them in is the order of the maps: the sun is to be added first.
  lights.setup([shade, sun]);
  expect(lights.state.directionalShadowMap as unknown[]).toEqual([shade, sun]);
});

it("draws the world's shadows anew when the rider has gone a step or the sun has changed, and by the clock only while the world is built (#514)", () => {
  const drawn: ShadowsDrawn = { x: 100, z: -50, sun: [0.3, 0.8, 0.5], casts: true, whole: true, at: 5000 };
  // Never drawn: stale wherever the rider is.
  expect(shadowsStale(NOT_DRAWN, drawn)).toBe(true);
  expect(shadowsStale(NOT_DRAWN, { ...drawn, x: 0, z: 0, casts: false, whole: false, sun: [0, 0, 0], at: 0 })).toBe(true);
  // The same place a moment later: kept.
  expect(shadowsStale(drawn, { ...drawn, at: 5016 })).toBe(false);
  // A step is 40 m as the crow flies: at it kept, past it drawn anew.
  expect(SHADOW_STEP).toBe(40);
  expect(shadowsStale(drawn, { ...drawn, x: 124, z: -82 })).toBe(false);
  expect(shadowsStale(drawn, { ...drawn, x: 124, z: -82.1 })).toBe(true);
  expect(shadowsStale(drawn, { ...drawn, x: 59.9 })).toBe(true);
  expect(shadowsStale(drawn, { ...drawn, z: -9.9 })).toBe(true);
  // The sun moved, by any of its three.
  for (const sun of [[0.31, 0.8, 0.5], [0.3, 0.81, 0.5], [0.3, 0.8, 0.51]] as [number, number, number][]) expect(shadowsStale(drawn, { ...drawn, sun })).toBe(true);
  // It ceased to cast, or began.
  expect(shadowsStale(drawn, { ...drawn, casts: false })).toBe(true);
  expect(shadowsStale({ ...drawn, casts: false }, drawn)).toBe(true);
  // A world that stands keeps them however old: a rider who stands, a ride paused, draws none.
  expect(shadowsStale(drawn, { ...drawn, at: 5000 + 3_600_000 })).toBe(false);
  // A world being built has them drawn anew a second old, for what came into it meanwhile; and once more
  // when all of it stands.
  const building = { ...drawn, whole: false };
  expect(SHADOW_KEEPS_MS).toBe(1000);
  expect(shadowsStale(building, { ...building, at: 6000 })).toBe(false);
  expect(shadowsStale(building, { ...building, at: 6001 })).toBe(true);
  expect(shadowsStale(building, { ...drawn, at: 5016 })).toBe(true);
  expect(shadowsStale(drawn, { ...building, at: 5016 })).toBe(true);
});
