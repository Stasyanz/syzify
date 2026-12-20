import { DirectionalLight, HemisphereLight, PointLight, ShaderChunk } from "three";
import { WebGLLights } from "three/src/renderers/webgl/WebGLLights.js";
import { afterEach, expect, it, vi } from "vitest";
import { NOT_DRAWN, SHADOW_KEEPS_MS, SHADOW_STEP, shadowsStale, teachSecondShadow, type ShadowsDrawn } from "./shadows";

const lights = ShaderChunk.lights_fragment_begin;
afterEach(() => {
  ShaderChunk.lights_fragment_begin = lights;
});

it("teaches three.js's lighting to dim the first sun by the second shadow map too, once (#515)", () => {
  expect(lights).not.toContain("the rider's shadow");
  teachSecondShadow();
  const taught = ShaderChunk.lights_fragment_begin;
  // What is added, taken out, leaves three.js's own text.
  const added = taught.slice(taught.indexOf("\n\t\t#if UNROLLED_LOOP_INDEX == 0 && NUM_DIR_LIGHT_SHADOWS > 1"), taught.indexOf("vDirectionalShadowCoord[ 1 ] ) : 1.0;\n\t\t#endif") + "vDirectionalShadowCoord[ 1 ] ) : 1.0;\n\t\t#endif".length);
  expect(taught.replace(added, "")).toBe(lights);
  // The first sun alone, where there is a second shadow, by the second light's map and its own numbers.
  expect(added).toContain("directionalLightShadow = directionalLightShadows[ 1 ];");
  expect(added).toContain("directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ 1 ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ 1 ] ) : 1.0;");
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
  // Taught twice, it is taught once.
  const said = vi.spyOn(console, "warn").mockImplementation(() => {});
  teachSecondShadow();
  expect(ShaderChunk.lights_fragment_begin).toBe(taught);
  expect(said).not.toHaveBeenCalled();
  // A three.js that words the line otherwise is left as it is, and it is said.
  ShaderChunk.lights_fragment_begin = "another wording";
  teachSecondShadow();
  expect(ShaderChunk.lights_fragment_begin).toBe("another wording");
  expect(said).toHaveBeenCalledTimes(1);
  expect(said.mock.calls[0][0]).toContain("the second shadow map is not read");
  said.mockRestore();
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
