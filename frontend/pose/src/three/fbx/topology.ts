import * as T from 'three';
import { unzlibSync } from 'fflate';

export const FBX_CORNER = '_fbxcorner';
export type FbxTopology = { version: 1; counts: number[]; vertices: number[] };
type Geometry = { id: number; points: number[]; indices: number[] };

/** Read only original polygon connectivity. Three remains responsible for all
 * transforms, materials, skin and animation parsing. Never infer quads by
 * joining nearby triangles: their authored diagonal may be intentional. */
function sourceGeometry(data: ArrayBuffer) {
  const geometries = new Map<number, Geometry>(),
    connections = new Map<number, number[]>();
  const bytes = new Uint8Array(data),
    text = new TextDecoder();
  if (text.decode(bytes.subarray(0, 18)) === 'Kaydara FBX Binary') {
    const view = new DataView(data),
      version = view.getUint32(23, true);
    let offset = 27;
    const uint = () => {
      const n = version >= 7500 ? Number(view.getBigUint64(offset, true)) : view.getUint32(offset, true);
      offset += version >= 7500 ? 8 : 4;
      if (!Number.isSafeInteger(n)) throw new Error('FBX 数值超出范围');
      return n;
    };
    const prop = (): string | number | number[] => {
      const type = String.fromCharCode(bytes[offset++]);
      const scalar = (size: number, read: () => number) => {
        const value = read();
        offset += size;
        return value;
      };
      if (type === 'Y') return scalar(2, () => view.getInt16(offset, true));
      if (type === 'C') return scalar(1, () => bytes[offset]);
      if (type === 'I') return scalar(4, () => view.getInt32(offset, true));
      if (type === 'L') return scalar(8, () => Number(view.getBigInt64(offset, true)));
      if (type === 'F') return scalar(4, () => view.getFloat32(offset, true));
      if (type === 'D') return scalar(8, () => view.getFloat64(offset, true));
      if (type === 'S' || type === 'R') {
        const size = view.getUint32(offset, true);
        offset += 4;
        const start = offset;
        offset += size;
        return type === 'S' ? text.decode(bytes.subarray(start, offset)) : '';
      }
      if ('fdilbc'.includes(type)) {
        const count = view.getUint32(offset, true),
          encoding = view.getUint32(offset + 4, true),
          size = view.getUint32(offset + 8, true);
        offset += 12;
        const width = { f: 4, d: 8, i: 4, l: 8, b: 1, c: 1 }[type]!;
        if (count * width > 150 * 1024 * 1024 || offset + size > bytes.length)
          throw new Error('FBX 数组过大或损坏');
        const raw =
          encoding === 1
            ? unzlibSync(bytes.subarray(offset, offset + size), { out: new Uint8Array(count * width) })
            : bytes.subarray(offset, offset + size);
        offset += size;
        if (raw.length !== count * width) throw new Error('FBX 数组长度错误');
        const v = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
        return Array.from({ length: count }, (_, i) =>
          type === 'd'
            ? v.getFloat64(i * width, true)
            : type === 'f'
              ? v.getFloat32(i * width, true)
              : type === 'l'
                ? Number(v.getBigInt64(i * width, true))
                : width === 4
                  ? v.getInt32(i * width, true)
                  : raw[i],
        );
      }
      throw new Error(`FBX 属性类型不支持：${type}`);
    };
    const node = (parent = '', geometry?: Geometry): boolean => {
      const end = uint(),
        count = uint();
      uint();
      const len = bytes[offset++];
      if (!end) return false;
      if (end > bytes.length || end <= offset || count > 1_000_000) throw new Error('FBX 节点损坏');
      const name = text.decode(bytes.subarray(offset, offset + len));
      offset += len;
      const wanted =
        (!parent && ['Objects', 'Connections'].includes(name)) ||
        (parent === 'Objects' && name === 'Geometry') ||
        (parent === 'Geometry' && ['Vertices', 'PolygonVertexIndex'].includes(name)) ||
        (parent === 'Connections' && name === 'C');
      if (!wanted) {
        offset = end;
        return true;
      }
      const values = Array.from({ length: count }, prop);
      if (name === 'Geometry') {
        if (values[2] !== 'Mesh') {
          offset = end;
          return true;
        }
        geometry = { id: Number(values[0]), points: [], indices: [] };
        geometries.set(geometry.id, geometry);
      }
      if (name === 'Vertices' && geometry) geometry.points = values[0] as number[];
      if (name === 'PolygonVertexIndex' && geometry) geometry.indices = values[0] as number[];
      if (name === 'C' && values[0] === 'OO')
        connections.set(Number(values[1]), [
          ...(connections.get(Number(values[1])) ?? []),
          Number(values[2]),
        ]);
      const nullSize = version >= 7500 ? 25 : 13;
      while (offset < end - nullSize) if (!node(name, geometry)) break;
      offset = end;
      return true;
    };
    while (offset + 13 < bytes.length) if (!node()) break;
  } else {
    const ascii = text.decode(bytes);
    const pattern = /Geometry:\s*(\d+),\s*"[^"\n]*",\s*"Mesh"\s*\{/g;
    for (const match of ascii.matchAll(pattern)) {
      let end = match.index! + match[0].length,
        depth = 1,
        quoted = false;
      for (; end < ascii.length && depth; end++) {
        if (ascii[end] === '"' && ascii[end - 1] !== '\\') quoted = !quoted;
        if (!quoted) {
          if (ascii[end] === '{') depth++;
          if (ascii[end] === '}') depth--;
        }
      }
      const block = ascii.slice(match.index!, end);
      const array = (name: string) => {
        const m = block.match(new RegExp(`${name}:\\s*\\*\\d+\\s*\\{\\s*a:([^}]+)`));
        return m ? m[1].split(',').map(Number) : [];
      };
      const id = Number(match[1]);
      geometries.set(id, { id, points: array('Vertices'), indices: array('PolygonVertexIndex') });
    }
    for (const m of ascii.matchAll(/C:\s*"OO",\s*(\d+),\s*(\d+)/g))
      connections.set(Number(m[1]), [...(connections.get(Number(m[1])) ?? []), Number(m[2])]);
  }
  return { geometries, connections };
}

// Same Newell projection / earcut convention as Three's FBXLoader. Mapping is
// checked against the emitted corner count before any data is attached.
function triangulate(points: T.Vector3[]) {
  if (points.length === 3) return [[0, 1, 2]];
  const normal = new T.Vector3();
  points.forEach((p, i) => {
    const q = points[(i + 1) % points.length];
    normal.x += (p.y - q.y) * (p.z + q.z);
    normal.y += (p.z - q.z) * (p.x + q.x);
    normal.z += (p.x - q.x) * (p.y + q.y);
  });
  normal.normalize();
  const tangent = (Math.abs(normal.z) > 0.5 ? new T.Vector3(0, 1, 0) : new T.Vector3(0, 0, 1))
    .cross(normal)
    .normalize();
  const bitangent = normal.clone().cross(tangent).normalize();
  return T.ShapeUtils.triangulateShape(
    points.map(p => new T.Vector2(p.dot(tangent), p.dot(bitangent))),
    [],
  );
}

export function attachFbxTopology(scene: T.Object3D, data: ArrayBuffer) {
  const { geometries, connections } = sourceGeometry(data);
  const byModel = new Map<number, Geometry>();
  for (const g of geometries.values())
    for (const modelId of connections.get(g.id) ?? []) byModel.set(modelId, g);
  scene.traverse(object => {
    const mesh = object as T.Mesh & { ID?: number };
    if (!mesh.isMesh) return;
    const source = byModel.get(mesh.ID!);
    if (!source) throw new Error('FBX 网格缺少原始面信息，无法保证拓扑保留');
    const topology: FbxTopology = { version: 1, counts: [], vertices: [] },
      corners: number[] = [];
    let face: number[] = [],
      start = 0;
    for (const raw of source.indices) {
      const index = raw < 0 ? -raw - 1 : raw;
      if (!Number.isInteger(index) || index < 0 || index * 3 + 2 >= source.points.length)
        throw new Error('FBX 面索引无效');
      face.push(index);
      if (raw >= 0) continue;
      if (face.length < 3) throw new Error('FBX 包含不足三个顶点的面');
      const triangles = triangulate(face.map(i => new T.Vector3().fromArray(source.points, i * 3)));
      const visited = new Set<number>();
      for (const triangle of triangles)
        for (const corner of triangle) {
          corners.push(start + corner);
          visited.add(corner);
        }
      if (visited.size !== face.length) throw new Error('FBX 包含退化多边面，请先清理模型');
      topology.counts.push(face.length);
      topology.vertices.push(...face);
      start += face.length;
      face = [];
    }
    if (face.length || corners.length !== mesh.geometry.attributes.position.count)
      throw new Error('FBX 原始面与显示网格不匹配');
    mesh.geometry.setAttribute(FBX_CORNER, new T.Float32BufferAttribute(corners, 1));
    mesh.geometry.userData.fbxTopology = topology;
  });
}

export function persistFbxTopology(root: T.Object3D) {
  root.traverse(o => {
    const mesh = o as T.Mesh;
    if (!mesh.isMesh) return;
    const topology = mesh.geometry.userData.fbxTopology;
    if (!topology) return;
    if (!mesh.geometry.hasAttribute(FBX_CORNER)) throw new Error('原始面索引已丢失，无法保留 FBX 拓扑');
    mesh.userData.fbxTopology = topology;
  });
}
export function restoreFbxTopology(root: T.Object3D) {
  root.traverse(o => {
    const mesh = o as T.Mesh;
    if (!mesh.isMesh) return;
    const topology = mesh.userData.fbxTopology ?? mesh.parent?.userData.fbxTopology;
    if (topology && mesh.geometry.hasAttribute(FBX_CORNER)) {
      // A glTF primitive may share the full vertex accessor but reference only
      // one material's index range. Compact that range before renumbering.
      const old = mesh.geometry;
      if (old.index && new Set(old.index.array).size < old.attributes.position.count) {
        mesh.geometry = old.toNonIndexed();
        mesh.geometry.userData = structuredClone(old.userData);
        old.dispose();
      }
      const attr = mesh.geometry.getAttribute(FBX_CORNER).clone();
      mesh.geometry.setAttribute(FBX_CORNER, attr);
      const present = new Set(Array.from({ length: attr.count }, (_, i) => attr.getX(i)));
      if (present.size === topology.vertices.length) {
        mesh.geometry.userData.fbxTopology = topology;
      } else {
        // GLTFLoader splits material primitives into child meshes. Retain only
        // complete faces in each child, and renumber its corner IDs together.
        const subset: FbxTopology = { version: 1, counts: [], vertices: [] };
        const remap = new Map<number, number>();
        let cursor = 0;
        for (const count of topology.counts) {
          const corners = Array.from({ length: count }, (_, i) => cursor + i);
          if (corners.some(c => present.has(c))) {
            if (!corners.every(c => present.has(c))) throw new Error('原始多边面被拆分，无法完整恢复');
            subset.counts.push(count);
            for (const c of corners) {
              remap.set(c, subset.vertices.length);
              subset.vertices.push(topology.vertices[c]);
            }
          }
          cursor += count;
        }
        for (let i = 0; i < attr.count; i++) {
          const value = remap.get(attr.getX(i));
          if (value === undefined) throw new Error('多边面索引不完整');
          attr.setX(i, value);
        }
        mesh.geometry.userData.fbxTopology = subset;
        mesh.userData.fbxTopology = subset;
      }
    }
  });
}
