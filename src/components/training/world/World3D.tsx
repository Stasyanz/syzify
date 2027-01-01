import { useEffect, useMemo, useRef, useState } from "react";
import {
  ACESFilmicToneMapping,
  LinearToneMapping,
  NeutralToneMapping,
  NoToneMapping,
  PCFShadowMap,
  Color,
  DirectionalLight,
  Fog,
  Group,
  HemisphereLight,
  Mesh,
  MeshLambertMaterial,
  PerspectiveCamera,
  PlaneGeometry,
  type ShaderMaterial,
  Scene,
  type Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { errorText } from "../../../lib/errors";
import { protocolBase } from "../../../lib/protocolUrl";
import type { CourseSample } from "../../../lib/types";
import { followRider, riderDistance, riderSpeed, type Followed } from "../courseCamera";
import { buildWorld, type BuildStats, type World } from "./buildWorld";
import { daylight, toned, type Daylight } from "./daylight";
import { fetchTerrarium, type TileFetch } from "./dem";
import { RAIN_ROUND, SEA_SHEET, skyDome } from "./meshes";
import { readModels } from "./models";
import type { PlacesFetch } from "./places";
import { LOOK_OVER, NEAR_PLANE, cameraAt, cameraKeys, keptNear, lensFor } from "./camera";
import { FIGURE_LINE, inkFigure } from "./ink";
import { layMirror, mirrored, mirrorTold } from "./mirror";
import { RISE_RATE, bankFor, crankRate, eased, leanQuick, riderModel, roadBend, roadPitch, sprints, sprung, stands } from "./rider";
import { letGoOf, modelledRider, readRider } from "./riderParts";
import { placeAt } from "./road";
import { mildAt, seasonAt, type SeasonPick } from "./seasons";
import { sunAt, whenFor, type Daytime } from "./sun";
import { sunOver } from "./horizon";
import { shadowAim } from "./shadow";
import { NOT_DRAWN, shadowsStale, teachSecondShadow, type ShadowsDrawn } from "./shadows";
import { groveAt, housesAt, modelsUrl, riderUrl, styleOf, type Style } from "./style";
import { falling, flakeScale, weathered, type Falling, type Weather } from "./weather";

/** The modelled rider's parts that are the bike's (#470), by their names. */
const BIKE = /^(bike|cranks|wheel-|pedal-)/;

/** How far ahead the road's direction is taken for the camera. */
const AIM_AHEAD = 30;
/** How fast the camera turns with the road, a second. */
const TURN_RATE = 2.2;
/** The rider keeps this far right of the road's middle. */
const LANE = 1.5;
/** Shadows fall within this far of the rider, metres, on a map this wide, pixels. */
const SHADOW_REACH = 480;
const SHADOW_MAP = 4096;
/** The rider's own shadow map (#515): this far each way of a point this high over the road, metres, on a map
 * this wide, pixels: a point of it is 5 mm, and a wheel's spokes are told apart. */
const RIDER_REACH = 2.4;
const RIDER_MIDDLE = 0.9;
const RIDER_MAP = 1024;
/** Its lamp stands this far up the light from the rider, and its box ends this far from the lamp, metres: under
 * the lowest sun that casts, the rider's shadow is as long as the rest of the box. */
const RIDER_AWAY = 60;
const RIDER_DEEP = 140;
/** As the sun's own slack and lift, for a map of millimetres: what takes the rider's shadow is the road and
 * the ground by their wheels. The rider takes no shadow, their own or the world's. */
const RIDER_SLACK = 0.02;
const RIDER_LIFT = 0.01;
/** The rider is drawn on a layer of their own: the camera sees it, the world's shadow map does not, and the
 * rider's shadow map sees nothing else. `WORLD_ONLY` is a layer nothing is on: a shadow map with it asked for
 * goes by its own layers and not by the camera's. */
const RIDER_LAYER = 1;
const WORLD_ONLY = 3;
const SHADOW_TEXEL = (2 * SHADOW_REACH) / SHADOW_MAP;
/** What takes a shadow asks for it this far off its own face, metres: more
 * than a texel of the map, which is about as wide as the map is read to soften an edge.
 * Less, and the edge of what takes a shadow, the ground by a wall or a trunk,
 * is speckled where the map is too coarse to tell which side it is on; more,
 * and a crown's shadow on the ground ends that much short (it was 0.6 m, #460). */
const SHADOW_LIFT = 0.32;
/** How much nearer the sun a thing must be to shade another, metres along the
 * light: under a trunk's width, or the ground just behind a trunk is lit and
 * the shadow begins a step away from it (#460). The shadow map counts it in
 * parts of the box's depth. */
const SHADOW_SLACK = 0.06;
/** The shadow box begins this far from the sun's lamp and ends this far, metres. */
const SHADOW_NEAR = 1;
const SHADOW_DEEP = 1200;
/** The sun's lamp stands this far from the rider, metres, where the style says the sun is. */
const SUN_AWAY = 600;
/** The rider's eye over the road, metres: the sun is hidden from there (#526). */
const EYE_HIGH = 1.5;
/** The sun's light follows what the terrain leaves of it: all but a third of the way in this long, seconds. */
const SUN_EASE = 0.6;
/** And is that at once when this near it. */
const SUN_NEAR = 0.002;
/** The light is set anew this often, ms: in a minute the sun moves a quarter of a degree, in this a twelfth. */
const RELIGHT_MS = 20_000;
/** The clouds drift this fast over the sky's plane, a second (east, south): a cloud crosses the sky in some minutes. */
const CLOUD_DRIFT: [number, number] = [0.006, 0.0025];
/** The clouds hang this high over the eye, metres: a kilometre ridden moves them that much of the sky's plane. */
const CLOUD_HIGH = 1500;
/** The rider's climb reaches the road's at this rate, 1/s. */
const TILT_RATE = 4;
/** What a style's `post.tone` names. */
const TONES = { neutral: NeutralToneMapping, aces: ACESFilmicToneMapping, linear: LinearToneMapping, none: NoToneMapping };

/** A style's file of models, from the app's own bundle. */
const appModels = async (url: string): Promise<ArrayBuffer> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status}`);
  return response.arrayBuffer();
};

/** A terrain tile from the app's own cache, as the 3D view takes them. */
const appTile: TileFetch = (zoom, x, y) => fetchTerrarium(`${protocolBase("tile")}dem/${zoom}/${x}/${y}.png`);

/** The tiles of places from the app, for one world: they come only if the
 * user allowed OpenStreetMap to be asked (the backend holds the switch).
 * Refused once, it is not asked again: the switch is off, and a course's
 * hundred tiles need not each be told so. */
function appPlaces(): PlacesFetch {
  let off = false;
  return async (zoom, x, y) => {
    if (off) return null;
    const response = await fetch(`${protocolBase("tile")}places/${zoom}/${x}/${y}`);
    if (response.status === 403) off = true;
    return response.ok ? new Uint8Array(await response.arrayBuffer()) : null;
  };
}

/** What a flight along the whole course measured. */
export interface FlightReport {
  build: BuildStats;
  frames: number;
  seconds: number;
  fps: number;
  /** The frame rate of the slowest hundredth of the frames. */
  low1: number;
  worstMs: number;
  /** The script's own share of a frame, ms: the mean. */
  scriptMs: number;
  /** The most the renderer drew in one frame. */
  calls: number;
  triangles: number;
}

export interface World3DProps {
  points: CourseSample[];
  window: { start: number; finish: number };
  rider: {
    distance_m: number;
    speed_kmh: number;
    /** Null or left out where no sensor tells it. */
    cadence_rpm?: number | null;
    /** The power as a share of the FTP; null or left out where either is not known. */
    effort?: number | null;
  };
  /** The whole screen, edge to edge; else a card on a page. */
  fill?: boolean;
  /** It cannot be drawn here (no WebGL), and why. */
  onFail: (why: string) => void;
  /** The terrain's tiles from elsewhere than the app's cache (the spike's page). */
  fetchTile?: TileFetch;
  /** The tiles of places likewise (left out: the app's); null for the terrain alone. */
  fetchPlaces?: PlacesFetch | null;
  /** How the world looks (#437): the natural style unless told another. */
  style?: Style;
  /** Or the name of a style (#440), for one who has none of the styles themselves: the natural one if there is none of it. */
  look?: string;
  /** The bytes of a style's file of models (left out: the app's own bundle);
   * null for trees and buildings by rule. */
  fetchModels?: ((url: string) => Promise<ArrayBuffer>) | null;
  /** The time of day (#438): the real one over the course, or a picked one of
   * its day. Left out: the style's own light, the same always. */
  daytime?: Daytime;
  /** The season (#438): the real one of the date at the course, or a picked
   * one. Left out: summer, the style as it is. A new one is a new world. */
  season?: SeasonPick;
  /** The weather (#439): clouds, fog, rain or snow over the day's light.
   * Left out: clear. It changes the air and not the world. */
  weather?: Weather;
  /** What time it is (left out: the clock's). */
  clock?: () => Date;
  /** Fly the course at this speed, m/s, in place of the ride, and measure. */
  fly?: number;
  onFlown?: (report: FlightReport) => void;
}

/** The course as a generated world (#434, a spike): the terrain, the road
 * cut into it and trees by rule, the camera behind the rider. */
export default function World3D({ points, window, rider, fill = false, onFail, fetchTile = appTile, fetchPlaces, style: given, look, fetchModels = appModels, daytime: told, season, weather, clock, fly, onFlown }: World3DProps) {
  // Whose data the world shows: the map's is credited once it is drawn from.
  const [fromMap, setFromMap] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const note = useRef<HTMLPreElement>(null);
  const style = given ?? styleOf(look);
  // A style may have a time of its own: the world's, until the rider picks another.
  const daytime = told === undefined || told === "now" ? (style.daytime ?? told) : told;
  const fail = useRef(onFail);
  fail.current = onFail;
  const flown = useRef(onFlown);
  flown.current = onFlown;
  // The season the world is built in. The real one is that of the day it was picked, at the course's
  // middle: it does not turn during a ride, and picking the season it already is builds nothing anew.
  const dressed = useMemo(() => {
    const lat = points[Math.floor(points.length / 2)]?.lat;
    if (season !== "now" || lat === undefined) return { worn: season === "now" ? undefined : season, mild: false };
    const real = seasonAt(clock?.() ?? new Date(), lat);
    return { worn: real, mild: real === "winter" && mildAt(lat) };
    // The clock is asked once: a new one given at a render is not a new day.
  }, [season, points]);
  const { worn, mild } = dressed;
  // The time of day and the weather change the light and not the world: read every frame.
  const time = useRef({ daytime, weather, clock });
  time.current = { daytime, weather, clock };
  const report = useRef({ distance: rider.distance_m, speed: rider.speed_kmh, cadence: rider.cadence_rpm, effort: rider.effort, at: performance.now() });
  useEffect(() => {
    // The cadence and the power come four times a second, the place once: a new one of those
    // alone is no new report of the place, and does not start its clock again.
    const same = report.current.distance === rider.distance_m && report.current.speed === rider.speed_kmh;
    report.current = { distance: rider.distance_m, speed: rider.speed_kmh, cadence: rider.cadence_rpm, effort: rider.effort, at: same ? report.current.at : performance.now() };
  }, [rider.distance_m, rider.speed_kmh, rider.cadence_rpm, rider.effort]);

  // The camera's keys (#482) are the view's and not a world's: a world built anew for another style finds the
  // camera where it was. And its wheel (#551), a mouse's or two fingers' on a touchpad: full screen it moves the
  // camera; on the page it scrolls the page, as over the maps, unless Ctrl or Cmd is held. Not React's onWheel:
  // that one is passive and could not stop the scroll.
  const keys = useRef<ReturnType<typeof cameraKeys> | null>(null);
  const filling = useRef(fill);
  filling.current = fill;
  useEffect(() => {
    const mine = cameraKeys();
    keys.current = mine;
    const onWheel = (e: WheelEvent) => {
      if (!filling.current && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      mine.wheel(e.deltaY);
    };
    // Its picture's box, mounted with it.
    const el = box.current as HTMLDivElement;
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      mine.off();
    };
  }, []);

  useEffect(() => {
    const el = box.current;
    if (!el || points.length < 2) return;
    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ antialias: true, powerPreference: "high-performance", stencil: true });
    } catch (e) {
      fail.current(errorText(e));
      return;
    }
    renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio, 2));
    // The ground's material cuts itself at the water.
    renderer.localClippingEnabled = true;
    renderer.toneMapping = TONES[style.post.tone];
    renderer.toneMappingExposure = style.post.exposure;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = PCFShadowMap;
    el.appendChild(renderer.domElement);

    const scene = new Scene();
    const horizon = new Color(style.sky.horizon);
    scene.background = horizon;
    const fog = new Fog(toned(horizon, style.post.tone, style.post.exposure), style.fog.near, style.fog.far);
    scene.fog = fog;
    const skyLight = new HemisphereLight(style.light.sky, style.light.ground, style.light.ambient);
    scene.add(skyLight);
    const sun = new DirectionalLight(style.light.sun, style.light.sunStrength);
    const sunFrom = new Vector3(...style.light.sunFrom).normalize();
    sun.shadow.mapSize.set(SHADOW_MAP, SHADOW_MAP);
    Object.assign(sun.shadow.camera, { left: -SHADOW_REACH, right: SHADOW_REACH, top: SHADOW_REACH, bottom: -SHADOW_REACH, near: SHADOW_NEAR, far: SHADOW_DEEP });
    sun.shadow.bias = -SHADOW_SLACK / (SHADOW_DEEP - SHADOW_NEAR);
    sun.shadow.normalBias = SHADOW_LIFT;
    // The world stands still: its shadows are drawn when the rider has gone a step from where they were drawn
    // for, not every frame (#514).
    sun.shadow.autoUpdate = false;
    sun.shadow.camera.layers.enable(WORLD_ONLY);
    scene.add(sun, sun.target);
    // The rider's shadow is a map of its own, fine and drawn every frame (#515): a light where the sun is, that
    // gives none.
    teachSecondShadow();
    const shade = new DirectionalLight(0xffffff, 0);
    /** Both cast or neither: three.js counts the lights that cast first, in the scene's order, and the sun is
     * to stay the first of them: the first map is read as the world's, the second as the rider's. */
    const casting = (on: boolean) => {
      sun.castShadow = on;
      shade.castShadow = on;
    };
    casting(true);
    shade.shadow.mapSize.set(RIDER_MAP, RIDER_MAP);
    Object.assign(shade.shadow.camera, { left: -RIDER_REACH, right: RIDER_REACH, top: RIDER_REACH, bottom: -RIDER_REACH, near: 1, far: RIDER_DEEP });
    shade.shadow.camera.layers.set(RIDER_LAYER);
    shade.shadow.bias = -RIDER_SLACK / (RIDER_DEEP - 1);
    shade.shadow.normalBias = RIDER_LIFT;
    scene.add(shade, shade.target);
    let drawnFor: ShadowsDrawn = NOT_DRAWN;
    // With the lens of the place the rider left the camera in: the sky drawn before the world is built is seen
    // through it too.
    let placeLens = cameraAt(keptNear()).fov;
    const camera = new PerspectiveCamera(placeLens, 1, NEAR_PLANE, 90_000);
    camera.layers.enable(RIDER_LAYER);
    const sky = skyDome(horizon, new Color(style.sky.zenith));
    sky.scale.setScalar(80_000);
    scene.add(sky);
    // The sun over the middle of the course: across one course it stands the same to the eye.
    const place = points[Math.floor(points.length / 2)];
    let night = 0;
    // The sun's strength by the hour, and how much of the sun stands over the terrain where the rider is (#526):
    // not known before the first frame.
    let sunStrength = style.light.sunStrength;
    let sunShown = 1;
    let sunSeen: number | null = null;
    let lit: { daytime: Daytime | undefined; weather: Weather | undefined; at: number } | null = null;
    let falls: (Falling & { of: Weather | undefined }) | null = null;
    const blown = [0, 0];
    /** How wet the road is, by the weather. */
    let damp = 0;
    // The rain that lands on the road (#518): how much of it, and its clock, which goes with the rain's fall.
    let drops = 0;
    let rainClock = 0;
    /** The style's own light, the same always: what the world is lit by when it is not told the time. */
    const still = (): Daylight => ({
      sky: { horizon: new Color(style.sky.horizon), zenith: new Color(style.sky.zenith), glow: new Color(0, 0, 0), glowing: 0 },
      air: { sky: new Color(style.light.sky), ground: new Color(style.light.ground), strength: style.light.ambient },
      sun: { color: new Color(style.light.sun), strength: style.light.sunStrength, from: new Vector3(...style.light.sunFrom).normalize().toArray(), shown: 1 },
      sunAt: [0, 1, 0],
      exposure: style.post.exposure,
      night: 0,
    });
    const relight = (picked: Daytime | undefined, now: number) => {
      const sort = time.current.weather;
      lit = { daytime: picked, weather: sort, at: now };
      const when = whenFor(picked ?? "now", time.current.clock?.() ?? new Date(), place.lat, place.lon);
      const air = weathered(style, picked ? daylight(style, sunAt(when, place.lat, place.lon)) : still(), sort);
      const day = air.day;
      fog.near = air.fog.near;
      fog.far = air.fog.far;
      // The horizon's colour is the background's and the sky's. The fog's is that colour as the
      // sky is seen in it, through the picture's tone: the fog itself is mixed in after the tone.
      horizon.copy(day.sky.horizon);
      scene.fog!.color.copy(toned(horizon, style.post.tone, day.exposure));
      const uniforms = (sky.material as ShaderMaterial).uniforms;
      uniforms.zenith.value.copy(day.sky.zenith);
      uniforms.glow.value.copy(day.sky.glow);
      uniforms.glowing.value = day.sky.glowing;
      uniforms.sunAt.value.set(...day.sunAt);
      uniforms.clouds.value = air.clouds.cover;
      uniforms.cloudLit.value.copy(air.clouds.lit);
      uniforms.cloudShade.value.copy(air.clouds.shade);
      skyLight.color.copy(day.air.sky);
      skyLight.groundColor.copy(day.air.ground);
      skyLight.intensity = day.air.strength;
      sun.color.copy(day.sun.color);
      sunStrength = day.sun.strength;
      sunShown = day.sun.shown;
      sun.intensity = sunStrength * (sunSeen ?? 1);
      sunFrom.set(...day.sun.from);
      renderer.toneMappingExposure = day.exposure;
      night = day.night;
      // What falls is another weather's: the old rain goes, the new comes.
      if (falls?.of !== sort) {
        if (falls) {
          scene.remove(falls.mesh);
          falls.dispose();
        }
        const fall = sort && sort !== "clear" ? style.weather?.[sort]?.fall : undefined;
        falls = fall ? { ...falling(fall), of: sort } : null;
        if (falls) {
          // Not seen until there is a world to fall in: while it is built nothing moves it.
          falls.mesh.visible = false;
          scene.add(falls.mesh);
        }
      }
      falls?.light(air.fallLight);
      damp = air.wet;
      drops = air.drops;
      casting(air.shadows);
    };
    const sea = new Mesh(new PlaneGeometry(600_000, 600_000), new MeshLambertMaterial({ color: style.sea, depthTest: false, depthWrite: false }));
    // After the sky, before all else: the world is drawn over the water.
    sea.renderOrder = -0.5;
    sea.rotation.x = -Math.PI / 2;
    scene.add(sea);
    // A figure of a few shapes, until the modelled rider is read (#470), and where it is not.
    let model = riderModel();
    // A line round the rider, in a style that has one (#440).
    const ink = style.ink;
    // Round the rider and not round the bike: its parts are thin and many (a chain, spokes), and a line makes a
    // blot of them; a wheel's would go under the road and be cut off by it.
    const lined = (figure: Group) => (ink ? inkFigure(figure, ink.width * FIGURE_LINE, ink.color, (part) => BIKE.test(part.name)) : () => {});
    let unlined = lined(model.group);
    const bike = new Group();
    bike.name = "rider";
    bike.add(model.group);
    // The heading, then the road's climb, then the lean into a turn.
    bike.rotation.order = "YXZ";
    scene.add(bike);
    // The rider once more, as a wet road mirrors them (#468): the same figure, turned over about the road.
    const told = mirrorTold();
    let twin = mirrored(riderModel(), told);
    const glass = new Group();
    glass.name = "mirror";
    glass.matrixAutoUpdate = false;
    glass.visible = false;
    glass.add(twin.group);
    scene.add(glass);

    const resize = () => {
      renderer.setSize(el.clientWidth, el.clientHeight);
      camera.aspect = el.clientWidth / Math.max(1, el.clientHeight);
      // The place's lens, or a narrower one in a window too wide for it.
      camera.fov = lensFor(placeLens, camera.aspect);
      camera.updateProjectionMatrix();
    };
    resize();
    const watch = new ResizeObserver(resize);
    watch.observe(el);

    let closed = false;
    let world: World | null = null;
    let built = false;
    // The style's models, read while the terrain comes. A file that does not
    // come, or is none, leaves the trees and the buildings drawn by rule.
    const url = modelsUrl(style);
    // The houses are the region's the course lies in: by its middle, and how high it lies on average.
    const middle = points[Math.floor(points.length / 2)];
    const high = points.reduce((sum, p) => sum + p.elevation_m, 0) / points.length;
    const names = style.models && { ...style.models, houses: housesAt(style.models, middle.lat, middle.lon, high) };
    // And the trees of the grove it lies in (#516): palms, on a warm coast.
    const grove = style.models ? groveAt(style.models, middle.lat, middle.lon) : undefined;
    const unread = (e: unknown) => {
      // Said where the one who made the style looks; the rider's world is drawn without.
      if (import.meta.env.DEV) console.warn(`The models of the style "${style.id}" are not read: ${errorText(e)}`);
      return null;
    };
    const models = fetchModels && url && names ? fetchModels(url).then((bytes) => readModels(bytes, names, grove?.palm)).catch(unread) : null;
    const riderFile = riderUrl();
    if (fetchModels && riderFile) {
      fetchModels(riderFile)
        .then(readRider)
        .then((shapes) => {
          if (!closed) {
            const read = modelledRider(shapes);
            bike.remove(model.group);
            unlined();
            model.dispose();
            model = read;
            unlined = lined(model.group);
            bike.add(model.group);
            glass.remove(twin.group);
            twin.dispose();
            twin = mirrored(modelledRider(shapes), told);
            glass.add(twin.group);
          }
          // The model drew its own shapes in its colours: the file's are done with.
          letGoOf(shapes);
        })
        .catch((e: unknown) => {
          if (import.meta.env.DEV) console.warn(`The rider's model is not read: ${errorText(e)}`);
        });
    }
    // Where the rider is on the course: the world is built from there (#508). The first piece is chosen before
    // the first frame, so the place is the ride's own already: a world built anew (another style, another
    // season) starts where the rider is, not at the course's start.
    let riderAt = riderDistance(report.current.distance, report.current.speed, report.current.at, performance.now(), window.finish);
    buildWorld(
      points,
      fetchTile,
      renderer.capabilities.getMaxAnisotropy(),
      () => closed,
      (w) => {
        world = w;
        scene.add(w.group);
        // For the spike's page: the world, to look into from the console.
        if (import.meta.env.DEV) (globalThis as { __world?: World }).__world = w;
        setFromMap(w.places.source === "osm");
      },
      fetchPlaces === undefined ? appPlaces() : fetchPlaces,
      { style, models, season: worn, mild, palms: grove && { below: grove.below } },
      () => riderAt,
    )
      .then((w) => {
        built = w !== null;
      })
      .catch((e: unknown) => {
        if (!closed) fail.current(errorText(e));
      });

    // The camera's own direction, turned toward the road's every frame.
    let fx = 0;
    let fz = -1;
    let aimed = false;
    let camY: number | null = null;
    let shown: Followed | null = null;
    let crank = 0;
    // Out of the saddle (#562), and how far on the way there; and the same of a sprint.
    let stood = false;
    let up = 0;
    let sprinted = false;
    let low = 0;
    let tilt: { pitch: number; bank: { at: number; rate: number } } | null = null;
    let last = performance.now();
    let flight = 0;
    const times: number[] = [];
    let script = 0;
    let most = { calls: 0, triangles: 0 };
    let said = 0;
    let recent = 0;
    let recentFrames = 0;
    let frameId = 0;
    const tick = (now: number) => {
      frameId = requestAnimationFrame(tick);
      const dt = Math.min(Math.max(now - last, 0) / 1000, 0.25);
      const dtMs = now - last;
      last = now;
      const picked = time.current.daytime;
      const sort = time.current.weather;
      // Told neither the time nor a weather, the world keeps the style's own light, set once.
      const due = lit ? lit.daytime !== picked || lit.weather !== sort || (picked !== undefined && now - lit.at > RELIGHT_MS) : picked !== undefined || sort !== undefined;
      if (due) relight(picked, now);
      if (!world) {
        renderer.render(scene, camera);
        return;
      }
      const began = performance.now();
      const flying = fly !== undefined && built;
      if (flying) flight += fly * dt;
      if (!flying) {
        const { distance, speed, at } = report.current;
        shown = followRider(shown, riderDistance(distance, speed, at, now, window.finish), riderSpeed(speed, at, now), dt);
        // Steered by its speed, the rider runs a little past the report: not past the finish.
        if (shown.at >= window.finish) shown = { at: window.finish, speed: 0 };
      }
      const d = flying ? Math.min(window.start + flight, window.finish) : shown!.at;
      const { road, ground } = world;
      // The road mirrors the sky at its edge: the colour the fog has.
      rainClock = (rainClock + dt) % RAIN_ROUND;
      world.wet(damp, horizon, drops, rainClock);
      riderAt = d;
      const here = placeAt(road, d);
      // A hill between the rider and the sun takes the sun's light, and the shadows with it; the sky's stays
      // (#526). One answer for the whole picture, eased: a ridge's edge is not a switch.
      // The land as it is drawn, moved to meet the road: the terrain's own tiles may stand over a road they
      // do not know of, and would hide the sun from a rider in the open.
      const over = sunOver((x, z) => ground.land(x, z), [here.x, here.y + EYE_HIGH, here.z], [sunFrom.x, sunFrom.y, sunFrom.z]);
      sunSeen = sunSeen === null || Math.abs(over - sunSeen) < SUN_NEAR ? over : eased(sunSeen, over, 1 / SUN_EASE, dt);
      sun.intensity = sunStrength * sunSeen;
      // The rider's shadow goes with the light it is the shadow of: behind a hill, and as the sun hands over to
      // the moon, when the sky's light would else keep a shadow of a sun that gives none.
      shade.shadow.intensity = sunSeen * sunShown;
      const ahead = placeAt(road, d + AIM_AHEAD);
      let ax = ahead.x - here.x;
      let az = ahead.z - here.z;
      const len = Math.hypot(ax, az);
      if (len < 1) {
        ax = here.fx;
        az = here.fz;
      } else {
        ax /= len;
        az /= len;
      }
      // A course that stands in one place gives no direction: keep the camera's.
      if (ax === 0 && az === 0) {
        ax = fx;
        az = fz;
      }
      const share = aimed ? 1 - Math.exp(-TURN_RATE * dt) : 1;
      aimed = true;
      fx += (ax - fx) * share;
      fz += (az - fz) * share;
      // Never zero: the first frame takes the road's direction whole, and a
      // later one turns less than halfway to it (a frame counts 0.25 s at most).
      const flen = Math.hypot(fx, fz);
      fx /= flen;
      fz /= flen;

      // Right of forward (fx, fz) is (−fz, fx).
      here.x -= here.fz * LANE;
      here.z += here.fx * LANE;
      bike.position.set(here.x, here.y, here.z);
      bike.rotation.y = Math.atan2(-here.fx, -here.fz);
      // The road's stations are 5 m apart: its climb and its bend are read
      // over a stretch, or the rider would nod at every station. The climb is
      // eased; the lean is a spring, the quicker the faster the rider goes.
      const speedKmh = flying ? fly * 3.6 : report.current.speed;
      const want = { pitch: roadPitch(road, d), bank: bankFor(speedKmh / 3.6, roadBend(road, d)) };
      tilt = tilt
        ? { pitch: eased(tilt.pitch, want.pitch, TILT_RATE, dt), bank: sprung(tilt.bank, want.bank, leanQuick(speedKmh), dt) }
        : { pitch: want.pitch, bank: { at: want.bank, rate: 0 } };
      bike.rotation.x = tilt.pitch;
      bike.rotation.z = tilt.bank.at;
      crank += crankRate(flying ? undefined : report.current.cadence, speedKmh) * dt;
      stood = stands(stood, Math.tan(tilt.pitch), flying ? undefined : report.current.cadence, speedKmh);
      up = eased(up, stood ? 1 : 0, RISE_RATE, dt);
      sprinted = !flying && sprints(sprinted, report.current.effort, report.current.cadence, speedKmh);
      low = eased(low, sprinted ? 1 : 0, RISE_RATE, dt);
      model.pose(crank, d - window.start, up, low);
      twin.pose(crank, d - window.start, up, low);
      // What of the road is under snow has no pools, and mirrors nothing.
      layMirror(glass, told, bike, road, d, here, damp, world.snow(d), drops, rainClock);

      // Behind the rider and over the road, as near as the rider has it (#482).
      const eye = cameraAt(keys.current!.move(dt));
      const cx = here.x - fx * eye.back;
      const cz = here.z - fz * eye.back;
      const wantY = Math.max(here.y + eye.above, ground.height(cx, cz) + eye.clear);
      camY = camY === null ? wantY : camY + (wantY - camY) * Math.min(1, dt * 6);
      camera.position.set(cx, camY, cz);
      camera.lookAt(here.x + fx * eye.ahead, here.y + LOOK_OVER, here.z + fz * eye.ahead);
      // Nearer, the camera sees wider, as wide as the window's shape lets it. The projection is worked out anew
      // only as the lens changes with the place; for a window that changed it has been already.
      placeLens = eye.fov;
      const lens = lensFor(placeLens, camera.aspect);
      if (camera.fov !== lens) {
        camera.fov = lens;
        camera.updateProjectionMatrix();
      }
      sky.position.copy(camera.position);
      // The clouds hang over the land and not over the rider: they are left behind as the rider goes, and drift.
      blown[0] += CLOUD_DRIFT[0] * dt;
      blown[1] += CLOUD_DRIFT[1] * dt;
      ((sky.material as ShaderMaterial).uniforms.drift.value as Vector2).set(blown[0] + camera.position.x / CLOUD_HIGH, blown[1] + camera.position.z / CLOUD_HIGH);
      if (falls) {
        falls.mesh.visible = true;
        falls.fall(camera.position, dt);
        (falls.mesh.material as ShaderMaterial).uniforms.scale.value = flakeScale(renderer.domElement.height, camera.fov);
      }
      sea.position.x = camera.position.x;
      sea.position.y = ground.sea + SEA_SHEET;
      sea.position.z = camera.position.z;
      // The world's shadows are drawn where the rider is now and kept while they are near it (#514): the box is
      // aimed by whole texels of its map, so what is drawn anew lies where it lay.
      const asked: ShadowsDrawn = { x: here.x, z: here.z, sun: [sunFrom.x, sunFrom.y, sunFrom.z], casts: sun.castShadow, whole: built, at: performance.now() };
      if (shadowsStale(drawnFor, asked)) {
        drawnFor = asked;
        const [aimX, aimY, aimZ] = shadowAim([here.x, here.y, here.z], [sunFrom.x, sunFrom.y, sunFrom.z], SHADOW_TEXEL);
        sun.target.position.set(aimX, aimY, aimZ);
        sun.position.set(aimX + sunFrom.x * SUN_AWAY, aimY + sunFrom.y * SUN_AWAY, aimZ + sunFrom.z * SUN_AWAY);
        sun.shadow.needsUpdate = true;
      }
      // Whatever the rider is made of now (a model changed, a line drawn round it) is on the rider's layer.
      bike.traverse((o) => o.layers.set(RIDER_LAYER));
      shade.target.position.set(here.x, here.y + RIDER_MIDDLE, here.z);
      shade.position.set(here.x + sunFrom.x * RIDER_AWAY, here.y + RIDER_MIDDLE + sunFrom.y * RIDER_AWAY, here.z + sunFrom.z * RIDER_AWAY);
      world.look(cx, cz);
      world.lamps.lit(night);
      world.night(night);
      renderer.render(scene, camera);
      // The spike's page takes a picture of a frame: the canvas keeps one
      // only until the browser shows it.
      const hooks = globalThis as { __worldSnap?: (canvas: HTMLCanvasElement) => void };
      if (import.meta.env.DEV && hooks.__worldSnap) {
        const snap = hooks.__worldSnap;
        hooks.__worldSnap = undefined;
        snap(renderer.domElement);
      }

      const spent = performance.now() - began;
      const info = renderer.info.render;
      recent += dtMs;
      recentFrames++;
      if (flying && d < window.finish) {
        times.push(dtMs);
        script += spent;
        most = { calls: Math.max(most.calls, info.calls), triangles: Math.max(most.triangles, info.triangles) };
      }
      if (now - said > 500 && note.current) {
        const s = world.stats;
        note.current.textContent =
          `${((recentFrames * 1000) / recent).toFixed(0)} fps · ${info.calls} calls · ${(info.triangles / 1000).toFixed(0)}k tris · script ${spent.toFixed(1)} ms\n` +
          `${s.roadKm.toFixed(1)} km · ${s.chunks} chunks · ${s.squares} squares · ${(s.triangles / 1e6).toFixed(2)}M tris · ${s.trees} trees · ${s.tiles} tiles\n` +
          `tiles ${s.tilesMs.toFixed(0)} ms · ready ${s.readyMs.toFixed(0)} ms · meshes ${built ? `${s.meshMs.toFixed(0)} ms` : "building…"}` +
          (flying ? `\nflight ${((d - window.start) / 1000).toFixed(1)} km` : "");
        said = now;
        recent = 0;
        recentFrames = 0;
      }
      if (flying && d >= window.finish && times.length > 0) {
        const sorted = [...times].sort((a, b) => a - b);
        const seconds = times.reduce((a, b) => a + b, 0) / 1000;
        const flightReport: FlightReport = {
          build: world.stats,
          frames: times.length,
          seconds,
          fps: times.length / seconds,
          low1: 1000 / sorted[Math.floor(sorted.length * 0.99)],
          worstMs: sorted[sorted.length - 1],
          scriptMs: script / times.length,
          ...most,
        };
        times.length = 0;
        console.info("[world] flight", flightReport);
        flown.current?.(flightReport);
      }
    };
    frameId = requestAnimationFrame(tick);

    return () => {
      closed = true;
      cancelAnimationFrame(frameId);
      watch.disconnect();
      world?.dispose();
      unlined();
      model.dispose();
      twin.dispose();
      falls?.dispose();
      // The console's hook does not keep a closed world's terrain and meshes.
      const hooks = globalThis as { __world?: World | null };
      if (hooks.__world === world) delete hooks.__world;
      sun.shadow.dispose();
      shade.shadow.dispose();
      renderer.dispose();
      // Disposing leaves the WebGL context alive, and a browser keeps only
      // some sixteen: every opening of this view would take one more.
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
    // A new course, style or flight rebuilds the world; the rider moves within it.
  }, [points, window.start, window.finish, fetchTile, fetchPlaces, style, fetchModels, worn, mild, fly]);

  return (
    <div className={`relative overflow-hidden isolate ${fill ? "" : "rounded-lg border border-border"}`} style={{ height: fill ? "100%" : 360 }} data-testid="world-3d">
      <div ref={box} style={{ position: "absolute", inset: 0 }} />
      <p className="absolute bottom-1 right-1 m-0 rounded bg-black/45 px-1.5 py-0.5 text-[10px] leading-snug text-white [&_a]:text-white [&_a]:underline" translate="no" data-testid="world-credit">
        {fromMap && (
          <>
            © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · <a href="https://openfreemap.org">OpenFreeMap</a> © <a href="https://www.openmaptiles.org">OpenMapTiles</a> ·{" "}
          </>
        )}
        <a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md">Mapzen</a>
      </p>
      {/* What the world costs, for the one who builds it. */}
      <pre ref={note} hidden={!import.meta.env.DEV} className="absolute bottom-2 left-2 m-0 rounded bg-black/55 px-2 py-1 text-[11px] leading-snug text-white" style={{ fontFamily: "ui-monospace, Menlo, monospace" }} />
    </div>
  );
}
