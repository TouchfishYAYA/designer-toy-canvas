import { ShapeUtils, Vector2, Vector3 } from 'three';

const edgeKey = (a, b) => a < b ? `${a},${b}` : `${b},${a}`;
const failure = detail => new Error(`无法自动封闭此部件：${detail}。请先使用「补全此部件」后再切割；原模型未修改。`);

function capBoundary(loop, points, edges) {
  const origin = points[loop[0]], areaNormal = new Vector3();
  for (let i = 0; i < loop.length; i++) areaNormal.add(new Vector3().crossVectors(points[loop[i]].clone().sub(origin), points[loop[(i + 1) % loop.length]].clone().sub(origin)));
  if (areaNormal.lengthSq() < 1e-30) throw failure('开口无法确定封口方向');
  // A curved opening can cross itself in its mean-normal projection. Look for a
  // simple projection before triangulating; never accept Earcut's partial output.
  const normals = [areaNormal.clone().normalize()];
  for (let i = 0; i < 64; i++) {
    const z = 1 - 2 * (i + 0.5) / 64, r = Math.sqrt(1 - z * z), angle = i * Math.PI * (3 - Math.sqrt(5));
    normals.push(new Vector3(r * Math.cos(angle), r * Math.sin(angle), z));
  }
  const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  for (const normal of normals) {
    if (normal.dot(areaNormal) < 0) normal.negate();
    const u = new Vector3(Math.abs(normal.x) < 0.9 ? 1 : 0, Math.abs(normal.x) < 0.9 ? 0 : 1, 0);
    u.addScaledVector(normal, -u.dot(normal)).normalize();
    const v = new Vector3().crossVectors(normal, u);
    const contour = loop.map(index => {
      const p = points[index].clone().sub(origin); return new Vector2(p.dot(u), p.dot(v));
    });
    let crossing = false;
    for (let i = 0; i < contour.length && !crossing; i++) for (let j = i + 2; j < contour.length; j++) {
      if (i === 0 && j === contour.length - 1) continue;
      const a = contour[i], b = contour[(i + 1) % contour.length], c = contour[j], d = contour[(j + 1) % contour.length];
      if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) { crossing = true; break; }
    }
    if (crossing) continue;
    const triangles = ShapeUtils.triangulateShape(contour, []).map(face => face.map(i => loop[i]));
    if (triangles.length !== loop.length - 2) continue;
    // An interior cap diagonal must not reuse an existing surface edge.
    if (triangles.some(face => face.some((a, i) => (edges.get(edgeKey(a, face[(i + 1) % 3]))?.length ?? 0) > 1))) continue;
    return triangles;
  }
  throw failure('开口轮廓过于复杂，无法可靠封口');
}

/** Repair the working copy only: weld exact seams, orient faces and cap simple boundaries.
 * No convex hull, voxel remesh or rescaling: existing surface vertices stay in place.
 */
export function repairMesh(data) {
  const positions = new Float32Array(data.positions);
  if (positions.length % 3 || data.indices.length % 3 || !positions.every(Number.isFinite)) throw failure('顶点或三角面无效');
  const points = [], remap = [], unique = new Map();
  for (let i = 0; i < positions.length; i += 3) {
    const p = Array.from(positions.subarray(i, i + 3)), key = p.join(',');
    if (!unique.has(key)) { unique.set(key, points.length); points.push(new Vector3(...p)); }
    remap.push(unique.get(key));
  }
  const faces = [], seen = new Set();
  let removed = 0;
  for (let i = 0; i < data.indices.length; i += 3) {
    const original = Array.from(data.indices.slice(i, i + 3));
    if (original.some(v => !Number.isInteger(v) || v < 0 || v >= remap.length)) throw failure('三角面索引无效');
    const face = original.map(v => remap[v]), key = [...face].sort((a, b) => a - b).join(',');
    const [a, b, c] = face.map(v => points[v]);
    if (new Set(face).size < 3 || new Vector3().subVectors(b, a).cross(new Vector3().subVectors(c, a)).lengthSq() === 0 || seen.has(key)) { removed++; continue; }
    seen.add(key); faces.push(face);
  }
  if (faces.length < 4) throw failure('没有足够的曲面构成实体');
  const edgesFor = () => {
    const edges = new Map();
    faces.forEach((face, f) => face.forEach((a, i) => {
      const b = face[(i + 1) % 3], key = edgeKey(a, b);
      if (!edges.has(key)) edges.set(key, []);
      edges.get(key).push({ a, b, f });
    }));
    return edges;
  };
  let edges = edgesFor();
  const nonmanifold = [...edges.values()].filter(e => e.length > 2).length;
  if (nonmanifold) throw failure(`有 ${nonmanifold} 条边连接了多余的面`);
  const adjacency = faces.map(() => []);
  for (const edge of edges.values()) if (edge.length === 2) {
    const [a, b] = edge, flip = a.a === b.a;
    adjacency[a.f].push([b.f, flip]); adjacency[b.f].push([a.f, flip]);
  }
  const flips = new Map(), components = [], componentOf = [];
  for (let seed = 0; seed < faces.length; seed++) {
    if (flips.has(seed)) continue;
    const queue = [seed], component = components.length;
    flips.set(seed, false);
    for (let i = 0; i < queue.length; i++) {
      const face = queue[i]; componentOf[face] = component;
      for (const [next, toggle] of adjacency[face]) {
        const flip = flips.get(face) !== toggle;
        if (flips.has(next)) { if (flips.get(next) !== flip) throw failure('面方向无法一致化'); }
        else { flips.set(next, flip); queue.push(next); }
      }
    }
    components.push(queue);
  }
  for (const [i, flip] of flips) if (flip) faces[i].reverse();
  edges = edgesFor();
  const outgoing = new Map(), incoming = new Set();
  for (const edge of edges.values()) if (edge.length === 1) {
    const { a, b, f } = edge[0];
    // Reverse the surface boundary to make the cap's shared edges consistent.
    if (outgoing.has(b) || incoming.has(a)) throw failure('开放边界有分叉');
    outgoing.set(b, { next: a, component: componentOf[f] }); incoming.add(a);
  }
  let holes = 0;
  while (outgoing.size) {
    const start = outgoing.keys().next().value, loop = [];
    let current = start, component = outgoing.get(start).component;
    do {
      const edge = outgoing.get(current);
      if (!edge || edge.component !== component) throw failure('开放边界无法组成闭环');
      loop.push(current); outgoing.delete(current); current = edge.next;
    } while (current !== start);
    if (loop.length < 3) throw failure('开放边界过短');
    const triangles = capBoundary(loop, points, edges);
    for (const face of triangles) {
      components[component].push(faces.length); faces.push(face);
    }
    holes++;
  }
  // Validate both edge count and winding after triangulation, including all cap diagonals.
  for (const edge of edgesFor().values()) {
    if (edge.length !== 2 || edge[0].a !== edge[1].b || edge[0].b !== edge[1].a) throw failure('封口后的边界校验失败');
  }
  for (const component of components) {
    const origin = points[faces[component[0]][0]];
    let volume6 = 0;
    for (const index of component) {
      const [a, b, c] = faces[index].map(i => points[i].clone().sub(origin));
      volume6 += a.dot(b.cross(c));
    }
    if (Math.abs(volume6) < 1e-24) throw failure('曲面没有实体厚度');
    if (volume6 < 0) for (const index of component) faces[index].reverse();
  }
  return { positions: new Float32Array(points.flatMap(p => p.toArray())), indices: new Uint32Array(faces.flat()), holes, removed };
}
