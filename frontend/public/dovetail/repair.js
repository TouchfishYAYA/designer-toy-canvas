import { Box3, ShapeUtils, Vector2, Vector3 } from './vendor/three/build/three.module.js';

// Fill only small, consistently oriented boundary loops. The solid kernel
// still validates the result before any repaired geometry becomes editable.
export function closeSmallHoles({ positions, indices }) {
  const vertices = new Map();
  const points = [];
  const remap = new Uint32Array(positions.length / 3);
  const bounds = new Box3();
  for (let i = 0; i < remap.length; i++) {
    const offset = i * 3;
    const point = new Vector3().fromArray(positions, offset);
    const key = `${point.x},${point.y},${point.z}`;
    if (!vertices.has(key)) {
      vertices.set(key, points.length);
      points.push(point);
      bounds.expandByPoint(point);
    }
    remap[i] = vertices.get(key);
  }

  const faces = [];
  const edges = new Map();
  for (let i = 0; i < indices.length; i += 3) {
    const a = remap[indices[i]], b = remap[indices[i + 1]], c = remap[indices[i + 2]];
    if (a === b || b === c || c === a) continue;
    faces.push(a, b, c);
    for (const [from, to] of [[a, b], [b, c], [c, a]]) {
      const key = Math.min(from, to) * points.length + Math.max(from, to);
      if (!edges.has(key)) edges.set(key, { from, to, closed: false });
      else {
        const edge = edges.get(key);
        if (edge.closed || edge.from !== to) return;
        edge.closed = true;
      }
    }
  }

  const next = new Map();
  const incoming = new Set();
  for (const { from, to, closed } of edges.values()) {
    if (closed) continue;
    if (next.has(to) || incoming.has(from)) return;
    next.set(to, from);
    incoming.add(from);
  }
  if (!next.size) return;
  const maxSpan = bounds.getSize(new Vector3()).length() * 0.05;
  while (next.size) {
    const start = next.keys().next().value;
    const loop = [];
    let vertex = start;
    do {
      if (!next.has(vertex) || loop.length >= 64) return;
      loop.push(vertex);
      const following = next.get(vertex);
      next.delete(vertex);
      vertex = following;
    } while (vertex !== start);
    const contour = loop.map(index => points[index]);
    if (new Box3().setFromPoints(contour).getSize(new Vector3()).length() > maxSpan) return;
    if (loop.length === 3) {
      faces.push(...loop);
      continue;
    }
    const origin = contour[0];
    const normal = new Vector3();
    for (let i = 1; i + 1 < contour.length; i++) {
      normal.add(contour[i].clone().sub(origin).cross(contour[i + 1].clone().sub(origin)));
    }
    const axis = ['x', 'y', 'z'].sort((a, b) => Math.abs(normal[b]) - Math.abs(normal[a]));
    const flat = contour.map(point => new Vector2(point[axis[1]], point[axis[2]]));
    const cap = ShapeUtils.triangulateShape(flat, []);
    if (cap.length !== loop.length - 2) return;
    const clockwise = ShapeUtils.isClockWise(flat);
    for (const [a, b, c] of cap) faces.push(loop[a], loop[clockwise ? c : b], loop[clockwise ? b : c]);
  }

  return { positions: new Float32Array(points.flatMap(point => point.toArray())), indices: new Uint32Array(faces) };
}
