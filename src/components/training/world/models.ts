import { BufferAttribute, BufferGeometry, Mesh, type Object3D } from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { StyleModels } from "./style";

/** A model in two details: for near the camera and for far from it. Both
 * stand on the ground at their origin, a unit a metre. */
export interface Model {
  near: BufferGeometry;
  far: BufferGeometry;
}

/** A house: its long side along x, `length` by `width` on the ground, its
 * ridge `height` over it, its plinth reaching `plinth` under it. */
export interface HouseModel extends Model {
  length: number;
  width: number;
  height: number;
  plinth: number;
  /** A town's block: for no building lower than this, metres. */
  from?: number;
}

/** A style's models, read. */
export interface Models {
  conifer: Model[];
  broadleaf: Model[];
  /** The palms of the grove the course lies in (#516); none where it lies in none. */
  palm: Model[];
  houses: HouseModel[];
  dispose(): void;
}

/** A corner whose colour's fourth part is under this is a leaf's or a needle's:
 * the asset build marks them so, and a season repaints them (#438). */
const LEAF_UNDER = 0.75;
/** And one under this glows (#440): as bright in the dark as in the light. It is tinted as a leaf is. */
const GLOW_UNDER = 0.4;

/** After a model's name: the same thing for far away. */
const FAR = "_far";

/** A mesh's shape as the world draws it: where it stands in its file, with
 * a normal, a colour of three parts and whether it is a leaf, and whether
 * it glows, at every corner, and nothing else. */
function shapeOf(mesh: Mesh): BufferGeometry {
  mesh.updateWorldMatrix(true, false);
  const g = mesh.geometry.clone().applyMatrix4(mesh.matrixWorld);
  const count = g.getAttribute("position").count;
  const from = g.getAttribute("color");
  const color = new Float32Array(count * 3).fill(1);
  const leaf = new Float32Array(count);
  const glow = new Float32Array(count);
  if (from) {
    for (let i = 0; i < count; i++) {
      color.set([from.getX(i), from.getY(i), from.getZ(i)], i * 3);
      if (from.itemSize > 3 && from.getW(i) < LEAF_UNDER) leaf[i] = 1;
      if (from.itemSize > 3 && from.getW(i) < GLOW_UNDER) glow[i] = 1;
    }
  }
  const out = new BufferGeometry();
  out.setAttribute("position", g.getAttribute("position"));
  if (!g.getAttribute("normal")) g.computeVertexNormals();
  out.setAttribute("normal", g.getAttribute("normal"));
  out.setAttribute("color", new BufferAttribute(color, 3));
  out.setAttribute("leaf", new BufferAttribute(leaf, 1));
  out.setAttribute("glow", new BufferAttribute(glow, 1));
  out.setIndex(g.index);
  return out;
}

/** Read a style's models from the bytes of its file (binary glTF). Throws
 * if the file is none, or lacks a model the style names. `palm` are the
 * palms of the course's grove, if it lies in one. */
export async function readModels(bytes: ArrayBuffer, names: StyleModels, palm: string[] = []): Promise<Models> {
  const gltf = await new GLTFLoader().parseAsync(bytes, "");
  const shapes = new Map<string, BufferGeometry>();
  gltf.scene.traverse((node: Object3D) => {
    // The loader gives two nodes of one name names of their own.
    if (node instanceof Mesh) shapes.set(node.name, shapeOf(node));
  });
  const free = () => {
    for (const shape of shapes.values()) shape.dispose();
  };
  const model = (name: string): Model => {
    const near = shapes.get(name);
    if (!near) {
      free();
      throw new Error(`no model "${name}" in ${names.file}`);
    }
    return { near, far: shapes.get(name + FAR) ?? near };
  };
  const house = (name: string): HouseModel => {
    const m = model(name);
    m.far.computeBoundingBox();
    // The far one is the plinth, the walls and the roof alone, with no
    // eaves: its size is the house's.
    const box = m.far.boundingBox!;
    return { ...m, length: box.max.x - box.min.x, width: box.max.z - box.min.z, height: box.max.y, plinth: Math.max(0, -box.min.y) };
  };
  return {
    conifer: names.conifer.map(model),
    broadleaf: names.broadleaf.map(model),
    palm: palm.map(model),
    houses: [...names.houses.map(house), ...(names.town?.houses ?? []).map((name) => ({ ...house(name), from: names.town!.from }))],
    dispose: free,
  };
}
