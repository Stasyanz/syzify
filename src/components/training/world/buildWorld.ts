import { Group, InstancedMesh, Mesh, MeshLambertMaterial, Plane, Vector3, type BufferGeometry, type Color, type Object3D } from "three";
import type { CourseSample } from "../../../lib/types";
import { HeightField, loadTiles, tilesAround, type TileFetch } from "./dem";
import { frameAt, tileX, tileY, toLat, toLon } from "./geo";
import { Ground, snowAlong, type Tree } from "./ground";
import { INK, inkMaterial, inked, inkedInstances } from "./ink";
import { lampsAlong, type Lamps } from "./lamps";
import { ROOT, leavesIn, rootsAround } from "./grid";
import { BUILDING_REACH, PLACES_ZOOM, TerrainPlaces, fetchPlaces, readPlaces, type Building, type Places, type PlacesFetch, type PlacesTile } from "./places";
import { blockMaterial, buildingBlocks, type Panes } from "./buildings";
import { fitHouse, houses, type Fit } from "./houses";
import type { Model, Models } from "./models";
import { bared, frosted, recoloured, type Season } from "./seasons";
import { NATURAL, styleFaults, type Style } from "./style";
import { CORRIDOR, FAR_MARGIN, SEA_SHEET, farHills, gridTile, modelMaterial, plant, roadChunk, roadMaterial, treeMaterial, treeModels, treesBeside, variantOf, vergeChunk, type Wet } from "./meshes";
import { RoadIndex, STEP, layRoad, placeAt, settle, type Road } from "./road";
import { ownRuns, valueAt } from "./twins";

/** The terrain's zoom by the road (about 13 m a pixel at 45°) and far away. */
const NEAR_ZOOM = 13;
const FAR_ZOOM = 10;
/** Stations in one piece of the world: 320 m of road. */
const CHUNK = 64;
/** Places are asked for this far around the road, metres. */
const PLACES_MARGIN = Math.max(BUILDING_REACH, CORRIDOR);
/** Buildings are drawn in pieces this wide, metres. */
const BLOCK = 512;
/** Trees farther than this from the camera are not drawn, metres. */
const TREE_VIEW = 2600;
/** A piece of trees or houses nearer the camera than this is drawn in the
 * models' full detail, metres; farther, in their plain one. */
const DETAIL_TREES = 150;
const DETAIL_HOUSES = 250;

/** What building the world cost. */
export interface BuildStats {
  tiles: number;
  tilesMs: number;
  /** From the build's start to the world being ready to ride: the tiles, then the road, the ground and the places read. */
  readyMs: number;
  /** The far hills, then every chunk's ground, road and trees. */
  meshMs: number;
  triangles: number;
  trees: number;
  chunks: number;
  /** The ground's squares. */
  squares: number;
  /** The buildings drawn, how many of them as models of houses, and the
   * tiles of places that told of them. */
  buildings: number;
  houses: number;
  placeTiles: number;
  roadKm: number;
}

export interface World {
  group: Group;
  road: Road;
  ground: Ground;
  /** What stands where: from the map, or from the terrain alone. */
  places: Places;
  stats: BuildStats;
  /** The lamps along the road, lit at night (#438). */
  lamps: Lamps;
  /** How much of the night there is, 0…1: so much the buildings' windows shine (#483). */
  night(share: number): void;
  /** Show the trees near the camera only, and what is near it in detail. */
  look(x: number, z: number): void;
  /** How wet the road is, 0…1, and the sky it mirrors (#439); how much of the rain lands on it, 0…1, and the
   * rain's clock, seconds (#518). */
  wet(share: number, sky: Color, drops?: number, clock?: number): void;
  /** How much snow lies on the road at a distance of the course, 0…1 (#478). */
  snow(distance: number): number;
  dispose(): void;
}

/** How the world is drawn: its style, and the style's models once read
 * (none, or none that could be read: trees and buildings by rule). */
export interface WorldLook {
  style?: Style;
  /** The season (#438); left out, summer: the style as it is. */
  season?: Season;
  /** The season without its snow, on the ground and on the trees: a winter of the south. */
  mild?: boolean;
  /** Palms grow about the course, no higher than this over the sea, metres (#516). */
  palms?: { below: number };
  models?: Promise<Models | null> | null;
}

/** Things drawn in two details: `near` by the camera, `far` away from it
 * (none: not drawn there at all), and not past `view`. */
interface Piece {
  near: Object3D;
  far: Object3D | null;
  /** The line round the near ones (#440), if the style has one: seen in detail only. */
  line: Object3D | null;
  x: number;
  z: number;
  radius: number;
  detail: number;
  view: number;
}

/** A piece of the world yet to be built: the middle of the square it is in, half the square's side, and the
 * building of it (false: there was nothing to build). `done`: built already, with a piece that stands on it. */
interface Job {
  x: number;
  z: number;
  half: number;
  done?: boolean;
  run: () => boolean;
}

/** The ground is built under a piece this far round it, metres: the verge's reach. */
const UNDER = 20;

/** The world is built first about the place this far ahead of the rider, metres: the camera looks ahead. */
const LOOK_AHEAD = 150;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** The world along `points` (#434): the terrain's tiles, the road, the
 * ground cut and filled under it, trees by rule. It grows chunk by chunk
 * a frame's worth at a time, into `world.group`;
 * `ready` is called once the road and the terrain stand, before the meshes.
 * `gone` stops it (the view closed). `fetchPlaces` brings what stands
 * where from the map (#436); without it, or where it brings nothing, the
 * terrain alone tells. `look` says what it is drawn with (#437). `rider`
 * tells where on the course the rider is now, metres: the world is built
 * from there outward, so the road under the wheels is there first however
 * long the course and wherever on it the ride starts (#508). */
export async function buildWorld(
  points: CourseSample[],
  fetchTile: TileFetch,
  anisotropy: number,
  gone: () => boolean,
  ready: (world: World) => void,
  fetchPlacesTile: PlacesFetch | null = null,
  look: WorldLook = {},
  rider: () => number = () => points[0].distance_m,
): Promise<World | null> {
  const style = look.style ?? NATURAL;
  // Models that cannot be read are done without.
  const modelsRead = Promise.resolve(look.models ?? null).catch(() => null);
  const faults = styleFaults(style);
  if (faults.length > 0) {
    void modelsRead.then((models) => models?.dispose());
    throw new Error(`The style "${style.id}" lacks ${faults.join(", ")}`);
  }
  let lat = 0;
  let lon = 0;
  for (const p of points) {
    lat += p.lat / points.length;
    lon += p.lon / points.length;
  }
  const f = frameAt(lat, lon);
  const road = layRoad(points, f);

  const t0 = performance.now();
  const near = new HeightField(NEAR_ZOOM, f);
  const far = new HeightField(FAR_ZOOM, f);
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < road.n; i++) {
    x0 = Math.min(x0, road.x[i]);
    x1 = Math.max(x1, road.x[i]);
    z0 = Math.min(z0, road.z[i]);
    z1 = Math.max(z1, road.z[i]);
  }
  const farTiles = new Set<string>();
  const tx1 = Math.floor(tileX(toLon(f, x1 + FAR_MARGIN), FAR_ZOOM));
  const ty1 = Math.floor(tileY(toLat(f, z1 + FAR_MARGIN), FAR_ZOOM));
  for (let x = Math.floor(tileX(toLon(f, x0 - FAR_MARGIN), FAR_ZOOM)); x <= tx1; x++) {
    for (let y = Math.floor(tileY(toLat(f, z0 - FAR_MARGIN), FAR_ZOOM)); y <= ty1; y++) farTiles.add(`${x}/${y}`);
  }
  const nearTiles = tilesAround(f, NEAR_ZOOM, road.x, road.z, CORRIDOR + 200, 10);
  // The places a little past the buildings' reach: a wood's edge is seen from afar.
  const placeTiles = fetchPlacesTile ? fetchPlaces(tilesAround(f, PLACES_ZOOM, road.x, road.z, PLACES_MARGIN, 10), fetchPlacesTile, 6, gone) : Promise.resolve<PlacesTile[]>([]);
  const [nearCame, farCame, placesCame, models] = await Promise.all([loadTiles(near, nearTiles, fetchTile, 8, gone), loadTiles(far, farTiles, fetchTile, 8, gone), placeTiles, modelsRead]);
  if (gone()) {
    models?.dispose();
    return null;
  }
  const tilesMs = performance.now() - t0;

  settle(road, (x, z) => {
    const fine = near.at(x, z);
    return Number.isNaN(fine) ? far.at(x, z) : fine;
  });
  const index = new RoadIndex(road);
  const ground = new Ground(near, far, road, index);
  // Where the map did not tell (a tile that did not come, the far hills),
  // the terrain does.
  const terrain = new TerrainPlaces(ground);
  let read = performance.now();
  const breathe = async () => {
    if (performance.now() - read < 10) return;
    await frame();
    read = performance.now();
  };
  const places: Places = (await readPlaces(f, index, placesCame, terrain, breathe)) ?? terrain;
  // The view may have closed in a frame given while they were read.
  if (gone()) {
    models?.dispose();
    return null;
  }
  ground.places = places;
  ground.palms = look.palms ?? null;
  // What the season changes of the style; summer, or a season the style has not, nothing.
  const season = look.season && look.season !== "summer" ? (style.seasons?.[look.season] ?? null) : null;
  ground.palette = season?.ground ? { ...style.ground, ...season.ground } : style.ground;
  const snowy = season?.snow !== undefined && !look.mild;
  if (snowy) ground.snow = season.snow!;
  // In a season of snow the verge is its snow, grey with the road's dirt, if the season says so.
  const dirty = snowy ? season.ground?.verge : undefined;

  const group = new Group();
  // The ground ends at the water: what is under its sheet is not drawn.
  const groundMat = new MeshLambertMaterial({ vertexColors: true, clippingPlanes: [new Plane(new Vector3(0, 1, 0), -(ground.sea + SEA_SHEET))] });
  // What lies on the asphalt is the same as on the verge beside it. Elsewhere the verge is gravel, and the snow
  // of the heights is the ground's own.
  const roadMat = roadMaterial(anisotropy, style.road, dirty ?? ground.palette.snow);
  // Snow lies on the road where it lies on the ground about it (#478).
  const snowed = snowAlong(road, ground);
  // The models' material: colours in the corners, every face lit flat; a tree's tint is its leaves' alone.
  const treeMat = treeMaterial(style.glow);
  const houseMat = modelMaterial(style.glow);
  // The buildings drawn by rule: walls with windows in them (#483), cut at the water as the ground is.
  const blockMat = blockMaterial(style.buildings, style.glow ?? 1, groundMat.clippingPlanes!);
  // A kind of tree the style has no model of: the spike's own, in one detail.
  const geometries: BufferGeometry[] = [];
  let ruled: ReturnType<typeof treeModels> | null = null;
  const byRule = (kind: "conifer" | "broadleaf"): Model[] => {
    if (!ruled) {
      ruled = treeModels();
      geometries.push(ruled.conifer, ruled.broadleaf);
    }
    return [{ near: ruled[kind], far: ruled[kind] }];
  };
  /** A model as the season has it: a new shape, or the model's own where the season changes nothing of it. */
  const worn = (model: Model, change: ((shape: BufferGeometry) => BufferGeometry) | null): Model => {
    if (!change) return model;
    const near = change(model.near);
    const far = model.far === model.near ? near : change(model.far);
    geometries.push(...new Set([near, far]));
    return { near, far };
  };
  const frost = look.mild ? undefined : season?.frost;
  const bare = season?.bare;
  // Bare trees have no leaves to colour.
  const leaves = !bare && season?.leaves ? season.leaves : null;
  const conifers: Model[] = (models && models.conifer.length > 0 ? models.conifer : byRule("conifer")).map((m) => worn(m, frost ? (shape) => frosted(shape, frost) : null));
  const broadleaves: Model[] = (models && models.broadleaf.length > 0 ? models.broadleaf : byRule("broadleaf")).map((m) =>
    // Bare, a tree is its wood near and far: the far model has a crown and no boughs (#461).
    bare ? worn({ near: m.near, far: m.near }, bared) : worn(m, leaves ? recoloured : null),
  );
  // A palm is as it is the year round (#516): its leaves do not turn nor fall, and no frost lies on it, for it
  // stands low by a warm sea, where the season's snow does not lie.
  const palms: Model[] = models?.palm ?? [];
  // Where the style has no palm to draw, a palm is a broadleaf as the rest.
  const drawnAs = (tree: Tree) => (tree.conifer ? conifers : tree.palm && palms.length > 0 ? palms : broadleaves);
  const instanced: InstancedMesh[] = [];
  const pieces: Piece[] = [];
  // A line round the models near the camera, in a style that has one (#440): a hull a model, made once.
  const inkMat = style.ink ? inkMaterial(style.ink.color) : null;
  const hulls = new Map<BufferGeometry, BufferGeometry>();
  const hullOf = (shape: BufferGeometry) => {
    let hull = hulls.get(shape);
    if (!hull) {
      hull = inked(shape, style.ink!.width);
      hulls.set(shape, hull);
      geometries.push(hull);
    }
    return hull;
  };
  const triangles = (g: BufferGeometry) => (g.index ? g.index.count : g.getAttribute("position").count) / 3;
  /** Instances in the scene, in two details where the model has two. */
  const stand = (model: Model, make: (shape: BufferGeometry) => InstancedMesh, detail: number, view: number, shaded = false) => {
    const near = make(model.near);
    const far = model.far === model.near ? null : make(model.far);
    for (const mesh of far ? [near, far] : [near]) {
      mesh.matrixAutoUpdate = false;
      mesh.castShadow = true;
      mesh.receiveShadow = shaded;
      instanced.push(mesh);
      group.add(mesh);
    }
    if (far) far.visible = false;
    const line = inkMat ? inkedInstances(near, hullOf(model.near), inkMat) : null;
    if (line) instanced.push(line);
    const sphere = near.boundingSphere!;
    pieces.push({ near, far, line, x: sphere.center.x, z: sphere.center.z, radius: sphere.radius, detail, view });
    stats.triangles += (triangles(model.near) + (line ? triangles(line.geometry) : 0)) * near.count;
  };
  const stats: BuildStats = { tiles: nearCame + farCame, tilesMs, readyMs: 0, meshMs: 0, triangles: 0, trees: 0, chunks: 0, squares: 0, buildings: 0, houses: 0, placeTiles: placesCame.length, roadKm: (road.n * 5) / 1000 };
  const add = (g: BufferGeometry, material: MeshLambertMaterial) => {
    geometries.push(g);
    stats.triangles += g.index!.count / 3;
    const mesh = new Mesh(g, material);
    mesh.matrixAutoUpdate = false;
    mesh.receiveShadow = true;
    group.add(mesh);
    return mesh;
  };
  const lamps = lampsAlong(road, index, style.lamps.light);
  const world: World = {
    group,
    road,
    ground,
    places,
    stats,
    lamps,
    night(share) {
      (blockMat.userData.panes as Panes).night.value = share;
    },
    wet(share, sky, drops = 0, clock = 0) {
      const told = roadMat.userData.wet as Wet;
      told.wet.value = share;
      told.wetSky.value.copy(sky);
      told.rain.value.set(drops, clock);
    },
    snow(distance) {
      return valueAt(snowed, Math.min(road.n - 1, Math.max(0, (distance - road.start) / STEP)));
    },
    look(x, z) {
      for (const piece of pieces) {
        const away = Math.hypot(piece.x - x, piece.z - z) - piece.radius;
        const inDetail = away < piece.detail || piece.far === null;
        piece.near.visible = inDetail && away < piece.view;
        if (piece.far) piece.far.visible = !inDetail && away < piece.view;
        // A model of one detail is drawn far away too (a bare tree, a tree by rule): its line is not.
        if (piece.line) piece.line.visible = away < piece.detail;
      }
    },
    dispose() {
      for (const g of geometries) g.dispose();
      for (const mesh of instanced) mesh.dispose();
      models?.dispose();
      lamps.dispose();
      roadMat.map?.dispose();
      roadMat.emissiveMap?.dispose();
      for (const m of [groundMat, roadMat, treeMat, houseMat, blockMat]) m.dispose();
      inkMat?.dispose();
    },
  };
  stats.readyMs = performance.now() - t0;
  ready(world);
  group.add(lamps.group);

  let spent = 0;
  let mark = performance.now();
  const pause = async () => {
    const now = performance.now();
    if (now - mark < 10) return;
    spent += now - mark;
    await frame();
    mark = performance.now();
  };
  add(farHills(road, ground), groundMat);
  // What is left to build, each piece with the place it is at: the nearest to the rider is built first (#508).
  const jobs: Job[] = [];
  // The ground's squares by where they are: a stretch of the road and a block of buildings bring the ground
  // under them, which may be a square farther off than they are.
  const grounds = new Map<string, Job>();
  const build = (job: Job): boolean => {
    if (job.done) return false;
    job.done = true;
    return job.run();
  };
  /** Builds the ground under a point and `UNDER` round it, if it is not built. */
  const groundUnder = (x: number, z: number) => {
    for (const dx of [-UNDER, UNDER]) {
      for (const dz of [-UNDER, UNDER]) {
        // There is a square: the squares reach `CORRIDOR` from the road, and nothing built is that far from it.
        build(grounds.get(`${Math.floor((x + dx) / ROOT)}/${Math.floor((z + dz) / ROOT)}`)!);
      }
    }
  };
  for (const root of rootsAround(road, CORRIDOR)) {
    const job: Job = {
      x: root.x + ROOT / 2,
      z: root.z + ROOT / 2,
      half: ROOT / 2,
      run: () => {
        const leaves = leavesIn(root.x, root.z, index, CORRIDOR);
        if (leaves.length === 0) return false;
        add(gridTile(leaves, ground, index), groundMat);
        stats.squares += leaves.length;
        return true;
      },
    };
    jobs.push(job);
    grounds.set(`${root.x / ROOT}/${root.z / ROOT}`, job);
  }
  // The buildings, in pieces: one out of the camera's sight is not drawn.
  const blocks = new Map<string, Building[]>();
  for (const building of places.buildings) {
    const key = `${Math.floor(building.ring[0] / BLOCK)}/${Math.floor(building.ring[1] / BLOCK)}`;
    blocks.set(key, [...(blocks.get(key) ?? []), building]);
  }
  const heightAt = (x: number, z: number) => ground.height(x, z);
  for (const block of blocks.values()) {
    jobs.push({
      x: (Math.floor(block[0].ring[0] / BLOCK) + 0.5) * BLOCK,
      z: (Math.floor(block[0].ring[1] / BLOCK) + 0.5) * BLOCK,
      half: BLOCK / 2,
      run: () => {
        for (const building of block) groundUnder(building.ring[0], building.ring[1]);
        // A building that one of the style's houses fits is drawn as it; the
        // rest (a hall, a row, a tower) as plain blocks.
        const fits: Fit[][] = (models?.houses ?? []).map(() => []);
        const plain: Building[] = [];
        for (const building of block) {
          const fit = models ? fitHouse(building, models.houses) : null;
          if (fit) fits[fit.model].push(fit);
          else plain.push(building);
        }
        fits.forEach((of, i) => {
          if (of.length === 0) return;
          const model = models!.houses[i];
          stand(model, (shape) => houses(shape, model, houseMat, of, heightAt, style.buildings.tints), DETAIL_HOUSES, Infinity, true);
          stats.houses += of.length;
        });
        if (plain.length > 0) {
          const shape = buildingBlocks(plain, heightAt, style.buildings);
          const mesh = add(shape, blockMat);
          mesh.castShadow = true;
          // The style's line round them near the camera (#440), as round its houses.
          if (inkMat) {
            const hull = inked(shape, style.ink!.width);
            const line = new Mesh(hull, inkMat);
            line.name = INK;
            line.matrixAutoUpdate = false;
            mesh.add(line);
            geometries.push(hull);
            stats.triangles += triangles(hull);
            shape.computeBoundingSphere();
            const { center, radius } = shape.boundingSphere!;
            pieces.push({ near: mesh, far: null, line, x: center.x, z: center.z, radius, detail: DETAIL_HOUSES, view: Infinity });
          }
        }
        stats.buildings += block.length;
        return true;
      },
    });
  }
  const seen = new Set<number>();
  for (let s0 = 0; s0 < road.n - 1; s0 += CHUNK) {
    const s1 = Math.min(road.n - 1, s0 + CHUNK);
    const middle = (s0 + s1) >> 1;
    jobs.push({
      x: road.x[middle],
      z: road.z[middle],
      half: 0,
      run: () => {
        for (let s = s0; s <= s1; s++) groundUnder(road.x[s], road.z[s]);
        // Not where the course is on an earlier pass's line: that pass's road is there (#476).
        for (const [from, to] of ownRuns(road.joined, s0, s1)) {
          add(vergeChunk(road, ground, from, to), groundMat);
          add(roadChunk(road, from, to, snowed), roadMat);
        }
        const trees = treesBeside(road, ground, s0, s1, seen);
        for (const kinds of [conifers, broadleaves, palms]) {
          kinds.forEach((model, variant) => {
            const kind = trees.filter((t) => drawnAs(t) === kinds && variantOf(t, kinds.length) === variant);
            if (kind.length > 0) stand(model, (shape) => plant(shape, treeMat, kind, style.trees.tint, kinds === broadleaves ? leaves : null), DETAIL_TREES, TREE_VIEW);
          });
        }
        stats.trees += trees.length;
        stats.chunks++;
        return true;
      },
    });
  }
  while (jobs.length > 0) {
    // Where the rider looks: a little ahead of where they are now, not where they were when the build began.
    // (Told nothing sensible, from the course's start.)
    const at = rider();
    const eye = placeAt(road, (Number.isFinite(at) ? at : road.start) + LOOK_AHEAD);
    let pick = 0;
    let least = Infinity;
    for (let i = 0; i < jobs.length; i++) {
      // To the square's edge: the ground's square the rider is in is at no distance, wherever in it they are.
      const { x, z, half } = jobs[i];
      const away = Math.hypot(Math.max(0, Math.abs(x - eye.x) - half), Math.max(0, Math.abs(z - eye.z) - half));
      if (away < least) {
        least = away;
        pick = i;
      }
    }
    const job = jobs[pick];
    jobs[pick] = jobs[jobs.length - 1];
    jobs.pop();
    if (!build(job)) continue;
    await pause();
    if (gone()) {
      world.dispose();
      return null;
    }
  }
  stats.meshMs = spent + (performance.now() - mark);
  return world;
}
