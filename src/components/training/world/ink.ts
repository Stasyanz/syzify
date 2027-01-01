import { AlwaysStencilFunc, BackSide, BufferAttribute, BufferGeometry, InstancedMesh, Mesh, MeshBasicMaterial, NotEqualStencilFunc, ReplaceStencilOp, SkinnedMesh, Vector3, type Material, type Object3D } from "three";

/** Corners nearer than this, metres, are one corner of the shape. */
const SAME = 1e-4;

/** A shape's hull, for a line drawn round it (#440): the shape `width`
 * metres fatter, every corner pushed out along the mean of its faces'
 * normals, each by the angle the face has at that corner (so a face cut
 * in two triangles pushes as one). Drawn inside out behind the shape, in
 * one dark colour, what is seen of it past the shape's edge is a line of
 * that width. A thing drawn larger or smaller than its shape (a house
 * stretched to its building, a taller tree) has its line as much wider or
 * thinner.
 *
 * A model's faces share no corners (each has its own, for its own colour
 * and its flat light), so the corners are joined by where they are: pushed
 * each along its own face's normal, the hull would come apart at every
 * edge. A face of no area pushes nothing. */
export function inked(shape: BufferGeometry, width: number): BufferGeometry {
  const from = shape.getAttribute("position");
  const count = from.count;
  const index = shape.index;
  const corners = index ? index.count : count;
  const at = (i: number) => (index ? index.getX(i) : i);
  // Which corner of the shape each of its corners is.
  const known = new Map<string, number>();
  const one = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const key = `${Math.round(from.getX(i) / SAME)}/${Math.round(from.getY(i) / SAME)}/${Math.round(from.getZ(i) / SAME)}`;
    let joined = known.get(key);
    if (joined === undefined) {
      joined = known.size;
      known.set(key, joined);
    }
    one[i] = joined;
  }
  const out = new Float32Array(known.size * 3);
  const a = new Vector3();
  const b = new Vector3();
  const c = new Vector3();
  const normal = new Vector3();
  for (let i = 0; i + 2 < corners; i += 3) {
    const face = [at(i), at(i + 1), at(i + 2)];
    a.fromBufferAttribute(from, face[0]);
    b.fromBufferAttribute(from, face[1]).sub(a);
    c.fromBufferAttribute(from, face[2]).sub(a);
    // The face's normal; a face of no area has none.
    normal.crossVectors(b, c).normalize();
    for (let k = 0; k < 3; k++) {
      a.fromBufferAttribute(from, face[k]);
      b.fromBufferAttribute(from, face[(k + 1) % 3]).sub(a);
      c.fromBufferAttribute(from, face[(k + 2) % 3]).sub(a);
      const angle = b.angleTo(c);
      out[one[face[k]] * 3] += normal.x * angle;
      out[one[face[k]] * 3 + 1] += normal.y * angle;
      out[one[face[k]] * 3 + 2] += normal.z * angle;
    }
  }
  const position = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    a.set(out[one[i] * 3], out[one[i] * 3 + 1], out[one[i] * 3 + 2]);
    // Faces that look opposite ways (a sheet seen from both sides) push nowhere.
    if (a.lengthSq() > 1e-12) a.normalize();
    position.set([from.getX(i) + a.x * width, from.getY(i) + a.y * width, from.getZ(i) + a.z * width], i * 3);
  }
  const hull = new BufferGeometry();
  hull.setAttribute("position", new BufferAttribute(position, 3));
  // A shape on a skeleton: its hull follows the bones as it does.
  for (const name of ["skinIndex", "skinWeight"]) {
    const skin = shape.getAttribute(name);
    if (skin) hull.setAttribute(name, skin.clone());
  }
  hull.setIndex(index);
  return hull;
}

/** What a hull is drawn with: its inside, in the line's colour whatever the light. */
export function inkMaterial(color: string): MeshBasicMaterial {
  return new MeshBasicMaterial({ color, side: BackSide });
}

/** The name of a thing's line: a figure's line is given no line of its own by it. */
export const INK = "ink";

/** A line round every one of a kind of thing that stands in the world:
 * their hull, where they stand. It is `things`' own child, seen when they
 * are. The hull is the caller's to free. */
export function inkedInstances(things: InstancedMesh, hull: BufferGeometry, material: Material): InstancedMesh {
  const line = new InstancedMesh(hull, material, things.count);
  line.name = INK;
  line.instanceMatrix = things.instanceMatrix;
  line.boundingSphere = things.boundingSphere;
  line.matrixAutoUpdate = false;
  things.add(line);
  return line;
}

/** A figure's line is this much of the style's: its parts are thin (an
 * arm, a shin), and a line as wide as a tree's would hide them. */
export const FIGURE_LINE = 1 / 3;

/** The stencil's bit a figure marks where it is drawn. Not one the road's
 * picture of the rider counts in (#468): that counts up from nothing, and
 * is drawn nowhere a figure is. */
export const FIGURE_BIT = 0x80;
/** A figure's lines are drawn after the figure is, all of it. */
const AFTER_FIGURE = 2;

/** A hull on the bones of the part it is the line of (#562): it bends as the part does. */
function boned(part: SkinnedMesh, hull: BufferGeometry, material: Material): SkinnedMesh {
  const line = new SkinnedMesh(hull, material);
  line.bind(part.skeleton, part.bindMatrix);
  line.frustumCulled = part.frustumCulled;
  return line;
}

/** A line round a figure made of meshes (the rider), in `color`: a hull to
 * each of its meshes, moving as it moves. The line is round the figure as
 * a whole and not round each part: a part's hull reaches into the parts
 * beside it (a stay's into the wheel it holds, and the wheel looks cut in
 * two), so the figure marks in the stencil where it is drawn, and its
 * lines are drawn only where it is not. It needs a renderer with a
 * stencil. A part that is `plain` has no line of its own, and is still of
 * the figure the others' lines go round: a wheel, whose hull would reach
 * under the road it stands on and be cut off by it, and whose tyre is as
 * dark as a line. The figure must be one that is not seen through: such a
 * one is drawn after the lines, and marks nothing in time. One line a
 * figure: taking a second off leaves the first without its mark. Returns
 * what takes the lines off, frees them and leaves the figure's materials
 * as they were.
 *
 * A mesh drawn far smaller than its shape (the stand-in rider's tubes, a
 * unit wide drawn two centimetres thick) has all but no line; the
 * modelled rider's parts are drawn in their own size. */
export function inkFigure(figure: Object3D, width: number, color: string, plain: (part: Mesh) => boolean = () => false): () => void {
  const material = inkMaterial(color);
  material.stencilWrite = true;
  material.stencilWriteMask = 0;
  material.stencilFunc = NotEqualStencilFunc;
  material.stencilRef = FIGURE_BIT;
  material.stencilFuncMask = FIGURE_BIT;
  const hulls = new Map<BufferGeometry, BufferGeometry>();
  const lines: Mesh[] = [];
  const parts: Mesh[] = [];
  figure.traverse((part) => {
    if (part instanceof Mesh && part.name !== INK) parts.push(part);
  });
  const marked = new Set<Material>();
  for (const part of parts) {
    const own = part.material as Material;
    if (!marked.has(own)) {
      marked.add(own);
      own.stencilWrite = true;
      own.stencilWriteMask = FIGURE_BIT;
      own.stencilFunc = AlwaysStencilFunc;
      own.stencilRef = FIGURE_BIT;
      own.stencilZPass = ReplaceStencilOp;
    }
    if (plain(part)) continue;
    const shape = part.geometry as BufferGeometry;
    const hull = hulls.get(shape) ?? inked(shape, width);
    hulls.set(shape, hull);
    const line = part instanceof SkinnedMesh ? boned(part, hull, material) : new Mesh(hull, material);
    line.name = INK;
    line.renderOrder = AFTER_FIGURE;
    part.add(line);
    lines.push(line);
  }
  return () => {
    for (const line of lines) line.removeFromParent();
    for (const hull of hulls.values()) hull.dispose();
    for (const own of marked) own.stencilWrite = false;
    material.dispose();
  };
}
