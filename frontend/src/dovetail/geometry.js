import { Matrix4, Vector3 } from 'three';
import { repairMesh } from './repair.js';

export const DEFAULT_KEY = { scale: 1, height: 0.926, taper: 0.6, gap: 0.03, x: 0, y: 0, flip: false };

// Work in the cut plane's local coordinates; never rescale imported models.
export function planeFrame(normal, origin, tangent) {
  const n = new Vector3(...normal);
  if (!n.toArray().every(Number.isFinite) || n.lengthSq() < 1e-20) throw new Error('切割平面无效。');
  n.normalize();
  const u = tangent ? new Vector3(...tangent) : new Vector3(Math.abs(n.x) < 0.9 ? 1 : 0, Math.abs(n.x) < 0.9 ? 0 : 1, 0);
  u.addScaledVector(n, -u.dot(n));
  if (u.lengthSq() < 1e-20) throw new Error('切割线太短，请重新画线。');
  u.normalize();
  const v = new Vector3().crossVectors(n, u).normalize();
  const matrix = new Matrix4().makeBasis(u, v, n).setPosition(new Vector3(...origin));
  return { n: n.toArray(), u: u.toArray(), v: v.toArray(), matrix: matrix.toArray(), inverse: matrix.clone().invert().toArray() };
}

function distanceToSection(p, polygons) {
  let inside = false, distance2 = Infinity;
  for (const polygon of polygons) {
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
      const a = polygon[j], b = polygon[i];
      if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < (b[0] - a[0]) * (p[1] - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
      distance2 = Math.min(distance2, (p[0] - a[0] - t * dx) ** 2 + (p[1] - a[1] - t * dy) ** 2);
    }
  }
  return Math.sqrt(distance2) * (inside ? 1 : -1);
}

// Search each contour's bounds so small, separated regions are not missed.
export function sectionAnchor(polygons) {
  let best = { point: [0, 0], radius: -Infinity };
  for (const polygon of polygons) {
    const min = [Infinity, Infinity], max = [-Infinity, -Infinity];
    for (const p of polygon) for (let axis = 0; axis < 2; axis++) {
      min[axis] = Math.min(min[axis], p[axis]); max[axis] = Math.max(max[axis], p[axis]);
    }
    let local = { point: min, radius: -Infinity };
    for (let x = 0; x <= 24; x++) for (let y = 0; y <= 24; y++) {
      const point = [min[0] + (max[0] - min[0]) * x / 24, min[1] + (max[1] - min[1]) * y / 24];
      const radius = distanceToSection(point, polygons);
      if (radius > local.radius) local = { point, radius };
    }
    let step = Math.max(max[0] - min[0], max[1] - min[1]) / 24;
    for (let iteration = 0; iteration < 9; iteration++, step /= 2) {
      const center = local.point;
      for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) {
        const point = [center[0] + x * step, center[1] + y * step];
        const radius = distanceToSection(point, polygons);
        if (radius > local.radius) local = { point, radius };
      }
    }
    if (local.radius > best.radius) best = local;
  }
  if (!(best.radius > 0)) throw new Error('没有找到可放置连接榫的切面。');
  return best;
}

export function keySpec(cut, params) {
  const p = { ...DEFAULT_KEY, ...params };
  for (const k of ['scale', 'height', 'taper', 'gap', 'x', 'y']) if (!Number.isFinite(p[k])) throw new Error('连接参数必须是有效数字。');
  if (p.scale <= 0 || p.height <= 0 || p.taper <= 0 || p.taper > 1 || p.gap < 0 || p.gap > 0.5) throw new Error('连接参数超出可用范围。');
  const radius = cut.radius * p.scale;
  const center = new Vector3(...cut.center).addScaledVector(new Vector3(...cut.u), p.x * cut.radius).addScaledVector(new Vector3(...cut.v), p.y * cut.radius);
  const sign = p.flip ? -1 : 1;
  // Keep a right-handed frame when swapping the male and female halves.
  const frame = new Matrix4().makeBasis(new Vector3(...cut.u), new Vector3(...cut.v).multiplyScalar(sign), new Vector3(...cut.n).multiplyScalar(sign)).setPosition(center);
  return { width: radius * 0.63, depth: radius * 0.84, height: radius * p.height, taper: p.taper, gap: p.gap, matrix: frame.toArray(), flip: p.flip };
}

export function keyVertices(spec, enlarge = 1) {
  const { width, depth, height, taper } = spec;
  const matrix = new Matrix4().fromArray(spec.matrix);
  return [-1, 1].flatMap((z, ring) => [[-1, -1], [1, -1], [1, 1], [-1, 1]].flatMap(([x, y]) => new Vector3(x * width / 2 * (ring ? taper : 1) * enlarge, y * depth / 2 * (ring ? taper : 1) * enlarge, z * height / 2 * enlarge).applyMatrix4(matrix).toArray()));
}

export const KEY_TRIANGLES = [0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4, 3, 4, 7];

export class Workspace {
  constructor(module) {
    this.module = module;
    this.state = { parts: [], cuts: [], source: [], name: '未命名' };
    this.history = [];
    this.owned = new Set();
    this.nextID = 1;
  }

  scope(fn) {
    const garbage = [];
    const track = obj => { garbage.push(obj); return obj; };
    try { return fn(track); }
    finally { for (const obj of garbage) if (!this.owned.has(obj)) obj.delete(); }
  }

  check(solid) {
    if (solid.status() !== 'NoError' || solid.isEmpty() || !(solid.volume() > 0)) throw new Error('模型必须是封闭、法线朝外的实体网格。请先修复孔洞或反向面。');
    return solid;
  }

  commit(next) {
    if (this.state.parts.length) this.history.push(this.state);
    if (this.history.length > 20) this.history.shift();
    for (const part of [...next.parts, ...next.source]) this.owned.add(part.solid);
    this.state = next;
    this.collect();
  }

  collect() {
    const used = new Set([this.state, ...this.history].flatMap(s => [...s.parts, ...s.source].map(p => p.solid)));
    for (const solid of this.owned) if (!used.has(solid)) { solid.delete(); this.owned.delete(solid); }
  }

  load(meshes, name, savedCuts = []) {
    return this.scope(track => {
      const parts = meshes.map((data, i) => {
        const meshFor = input => {
          const mesh = new this.module.Mesh({ numProp: 3, vertProperties: new Float32Array(input.positions), triVerts: new Uint32Array(input.indices) });
          mesh.merge();
          return mesh;
        };
        const importSolid = mesh => this.check(track(new this.module.Manifold(mesh)));
        const inputMesh = meshFor(data);
        let solid;
        let repair = null;
        try { solid = importSolid(inputMesh); }
        catch {
          // Reuse Manifold's scale-aware seam welding before identifying open loops.
          const parent = Uint32Array.from({ length: inputMesh.numVert }, (_, index) => index);
          const root = index => { while (parent[index] !== index) { parent[index] = parent[parent[index]]; index = parent[index]; } return index; };
          for (let j = 0; j < inputMesh.mergeFromVert.length; j++) parent[root(inputMesh.mergeFromVert[j])] = root(inputMesh.mergeToVert[j]);
          const repaired = repairMesh({ ...data, indices: Uint32Array.from(inputMesh.triVerts, root) });
          try { solid = importSolid(meshFor(repaired)); }
          catch { throw new Error('自动封口后仍不能构成有效实体，请先使用「补全此部件」后再切割；原模型未修改。'); }
          repair = { holes: repaired.holes, removed: repaired.removed };
        }
        const partName = data.name || `${name}_${i + 1}`;
        return { id: this.nextID++, name: partName, source: partName, solid, repair, move: [0, 0, 0] };
      });
      if (!parts.length) throw new Error('文件中没有找到三角网格。');
      const ids = new Map(parts.map(p => [p.name, p.id]));
      const cuts = savedCuts.filter(c => ids.has(c.a) && ids.has(c.b)).map(c => ({ ...c, a: ids.get(c.a), b: ids.get(c.b) }));
      for (const cut of cuts) {
        parts.find(p => p.id === cut.a).move = cut.n.map(n => -n);
        parts.find(p => p.id === cut.b).move = [...cut.n];
      }
      this.commit({ parts, cuts, source: parts, sourceCuts: cuts, name });
      return this.snapshot(parts.map(p => p.id));
    });
  }

  demo() {
    return this.scope(track => {
      const { CrossSection, Manifold } = this.module;
      const outline = track(new CrossSection([[-33, -28], [33, -28], [40, -21], [40, 21], [33, 28], [-33, 28], [-40, 21], [-40, -21]]));
      let solid = track(outline.extrude(40, 0, 0, [1, 1], true));
      for (const x of [-25, 25]) for (const y of [-15, 15]) {
        const cylinder = track(Manifold.cylinder(50, 5, 5, 40, true));
        const hole = track(cylinder.translate([x, y, 0]));
        solid = track(solid.subtract(hole));
      }
      this.check(solid);
      const parts = [{ id: this.nextID++, name: 'Demo · 连接测试块', solid, move: [0, 0, 0] }];
      this.commit({ parts, cuts: [], source: parts, name: 'Dovetail-demo' });
      return this.snapshot(parts.map(p => p.id));
    });
  }

  cut(id, normal, origin, tangent) {
    return this.scope(track => {
      const part = this.state.parts.find(p => p.id === id);
      if (!part) throw new Error('请先选中一个零件。');
      const frame = planeFrame(normal, origin, tangent);
      const offset = new Vector3(...origin).dot(new Vector3(...frame.n));
      const [positive, negative] = part.solid.splitByPlane(frame.n, offset).map(track);
      const volume = part.solid.volume();
      if (positive.volume() < volume * 1e-7 || negative.volume() < volume * 1e-7) throw new Error('切割线没有穿过模型，请在模型中间重新画线。');
      this.check(positive); this.check(negative);
      const local = track(part.solid.transform(frame.inverse));
      const section = track(local.slice(0));
      const anchor = sectionAnchor(section.toPolygons());
      const center = new Vector3(...anchor.point, 0).applyMatrix4(new Matrix4().fromArray(frame.matrix)).toArray();
      const a = { id: this.nextID++, name: `${part.name}__cut_${this.nextID}_A`, source: part.source || part.name, solid: negative, move: part.move.map((v, i) => v - frame.n[i]) };
      const b = { id: this.nextID++, name: `${part.name}__cut_${this.nextID}_B`, source: part.source || part.name, solid: positive, move: part.move.map((v, i) => v + frame.n[i]) };
      const cut = { a: a.id, b: b.id, center, radius: anchor.radius, n: frame.n, u: frame.u, v: frame.v, keyed: false };
      this.commit({ ...this.state, parts: this.state.parts.flatMap(p => p === part ? [a, b] : [p]), cuts: [...this.state.cuts.filter(c => c.a !== id && c.b !== id), cut] });
      return this.snapshot([a.id, b.id]);
    });
  }

  makeKey(ids, params) {
    return this.scope(track => {
      const cut = this.state.cuts.find(c => ids.length === 2 && ids.includes(c.a) && ids.includes(c.b));
      if (!cut) throw new Error('请选择同一次切割产生的 A、B 两块。');
      if (cut.keyed) throw new Error('这组分件已经生成连接结构。请撤销后调整参数。');
      const spec = keySpec(cut, params);
      const makeSolid = scale => track(new this.module.Manifold(new this.module.Mesh({ numProp: 3, vertProperties: new Float32Array(keyVertices(spec, scale)), triVerts: new Uint32Array(KEY_TRIANGLES) })));
      const peg = makeSolid(1), socket = makeSolid(1 + spec.gap);
      const male = this.state.parts.find(p => p.id === (spec.flip ? cut.b : cut.a));
      const female = this.state.parts.find(p => p.id === (spec.flip ? cut.a : cut.b));
      const combined = track(male.solid.add(female.solid));
      const outside = track(socket.subtract(combined));
      if (outside.volume() > socket.volume() * 0.001) throw new Error('榫槽超出模型或穿入空洞。请缩小尺寸、高度或调整位置。');
      const overlapMale = track(peg.intersect(male.solid));
      const overlapFemale = track(peg.intersect(female.solid));
      if (overlapMale.volume() < peg.volume() * 0.01 || overlapFemale.volume() < peg.volume() * 0.01) throw new Error('连接榫必须同时穿过两侧实体，请调整位置。');
      const newMale = track(male.solid.add(peg));
      const newFemale = track(female.solid.subtract(socket));
      this.check(newMale); this.check(newFemale);
      const oldComponents = male.solid.decompose().map(track).length + female.solid.decompose().map(track).length;
      const newComponents = newMale.decompose().map(track).length + newFemale.decompose().map(track).length;
      if (newComponents > oldComponents) throw new Error('这个尺寸会切断零件，请缩小连接榫。');
      this.commit({ ...this.state, parts: this.state.parts.map(p => p === male ? { ...p, solid: newMale } : p === female ? { ...p, solid: newFemale } : p), cuts: this.state.cuts.map(c => c === cut ? { ...c, keyed: true } : c) });
      return this.snapshot(ids);
    });
  }

  undo() {
    if (!this.history.length) throw new Error('没有可撤销的操作。');
    this.state = this.history.pop(); this.collect();
    return this.snapshot(this.state.parts.map(p => p.id));
  }

  reset() {
    this.commit({ ...this.state, parts: this.state.source, cuts: this.state.sourceCuts || [] });
    return this.snapshot(this.state.parts.map(p => p.id));
  }

  snapshot(selected) {
    return { name: this.state.name, selected, undo: this.history.length, cuts: this.state.cuts, parts: this.state.parts.map(({ solid, ...p }) => {
      const mesh = solid.getMesh();
      const positions = new Float32Array(mesh.numVert * 3);
      for (let i = 0; i < mesh.numVert; i++) for (let j = 0; j < 3; j++) positions[i * 3 + j] = mesh.vertProperties[i * mesh.numProp + j];
      return { ...p, positions, indices: new Uint32Array(mesh.triVerts), volume: solid.volume(), bounds: solid.boundingBox() };
    }) };
  }

  dispose() { for (const solid of this.owned) solid.delete(); this.owned.clear(); }
}
