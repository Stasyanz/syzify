// A writer of binary glTF for the tests of the world's models (#437): a
// file of meshes with what `models.ts` reads, and no more.

export interface MeshSpec {
  name: string;
  /** Corners: x, y and z in turn, three corners a triangle. */
  position: number[];
  /** A normal a corner; left out, the file has none. */
  normal?: number[];
  /** A colour a corner, of four parts; left out, the file has none. */
  color?: number[];
  /** A colour a corner, of three parts, in place of `color`. */
  color3?: number[];
  /** Where the mesh's node stands. */
  at?: [number, number, number];
}

/** The bytes of a binary glTF holding `meshes`, a node each. */
export function glb(meshes: MeshSpec[]): ArrayBuffer {
  const floats: number[] = [];
  const views: object[] = [];
  const accessors: object[] = [];
  const put = (values: number[], type: "VEC3" | "VEC4", bounds: boolean) => {
    const size = type === "VEC3" ? 3 : 4;
    views.push({ buffer: 0, byteOffset: floats.length * 4, byteLength: values.length * 4 });
    const accessor: Record<string, unknown> = { bufferView: views.length - 1, componentType: 5126, count: values.length / size, type };
    if (bounds) {
      const of = (pick: (...n: number[]) => number) => [0, 1, 2].map((k) => pick(...values.filter((_, i) => i % 3 === k)));
      accessor.min = of(Math.min);
      accessor.max = of(Math.max);
    }
    accessors.push(accessor);
    floats.push(...values);
    return accessors.length - 1;
  };
  const json = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: meshes.map((_, i) => i) }],
    nodes: meshes.map((mesh, i) => ({ name: mesh.name, mesh: i, ...(mesh.at ? { translation: mesh.at } : {}) })),
    meshes: meshes.map((mesh) => {
      const attributes: Record<string, number> = { POSITION: put(mesh.position, "VEC3", true) };
      if (mesh.normal) attributes.NORMAL = put(mesh.normal, "VEC3", false);
      if (mesh.color) attributes.COLOR_0 = put(mesh.color, "VEC4", false);
      if (mesh.color3) attributes.COLOR_0 = put(mesh.color3, "VEC3", false);
      return { name: mesh.name, primitives: [{ attributes }] };
    }),
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: floats.length * 4 }],
  };
  let text = JSON.stringify(json);
  while (text.length % 4 !== 0) text += " ";
  const words = new TextEncoder().encode(text);
  const body = new Uint8Array(new Float32Array(floats).buffer);
  const out = new DataView(new ArrayBuffer(12 + 8 + words.length + 8 + body.length));
  // "glTF", version 2, the length of it all; then the JSON and the numbers.
  out.setUint32(0, 0x46546c67, true);
  out.setUint32(4, 2, true);
  out.setUint32(8, out.byteLength, true);
  out.setUint32(12, words.length, true);
  out.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(out.buffer, 20, words.length).set(words);
  out.setUint32(20 + words.length, body.length, true);
  out.setUint32(24 + words.length, 0x004e4942, true);
  new Uint8Array(out.buffer, 28 + words.length, body.length).set(body);
  return out.buffer;
}

/** The bytes of the built file of models of that name, as committed. */
export async function builtModels(file: string): Promise<ArrayBuffer> {
  const { readFileSync } = await import("node:fs");
  const bytes = readFileSync(`src/assets/world/${file}`);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}
