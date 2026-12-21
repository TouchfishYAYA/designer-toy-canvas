import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'manifold-3d';
import { BoxGeometry, BufferGeometry, BufferAttribute, CylinderGeometry, Mesh } from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { Workspace, sectionAnchor } from '../src/dovetail/geometry.js';

const module = await Module(); module.setup();

test('saved cut pairs reopen by mesh name and still accept a key', t => {
  const original = box(t);
  const cut = original.cut(original.state.parts[0].id, [1, 0, 0], [0, 0, 0], [0, 1, 0]);
  const names = new Map(cut.parts.map(p => [p.id, p.name]));
  const saved = cut.cuts.map(c => ({ ...c, a: names.get(c.a), b: names.get(c.b) }));
  const reopened = new Workspace(module); t.after(() => reopened.dispose());
  const loaded = reopened.load(cut.parts, 'Reopened', saved);
  assert.equal(loaded.cuts.length, 1);
  assert.equal(loaded.undo, 0);
  const keyed = reopened.makeKey(loaded.selected, {});
  keyed.parts.forEach(assertClosed);
  assert.equal(keyed.cuts[0].keyed, true);
  assert.deepEqual(keyed.parts.map(p => p.source), cut.parts.map(p => p.name));
});
const close = (a, b, tolerance = 1e-5) => assert.ok(Math.abs(a - b) < tolerance * Math.max(1, Math.abs(b)), `${a} != ${b}`);
function boxData() {
  const geometry = new BoxGeometry(80, 60, 40);
  const data = { positions: geometry.attributes.position.array, indices: geometry.index.array, name: 'Box' };
  geometry.dispose(); return data;
}
function box(t) {
  const workspace = new Workspace(module); t.after(() => workspace.dispose());
  workspace.load([boxData()], 'Test'); return workspace;
}
function solid(data) {
  const mesh = new module.Mesh({ numProp: 3, vertProperties: data.positions, triVerts: data.indices });
  mesh.merge(); return new module.Manifold(mesh);
}
function assertClosed(data) {
  const mesh = solid(data);
  try { assert.equal(mesh.status(), 'NoError'); assert.ok(mesh.volume() > 0); assert.equal(mesh.isEmpty(), false); }
  finally { mesh.delete(); }
}

test('oblique cut produces closed halves and conserves volume', t => {
  const w = box(t), initial = w.snapshot([]);
  const result = w.cut(initial.parts[0].id, [1, 0.4, 0.2], [2, 0, 0], [0, 1, 0]);
  assert.equal(result.parts.length, 2);
  result.parts.forEach(assertClosed);
  close(result.parts.reduce((n, p) => n + p.volume, 0), initial.parts[0].volume);
});

test('cut outside mesh leaves both geometry and history unchanged', t => {
  const w = box(t), before = w.snapshot([]);
  assert.throws(() => w.cut(before.parts[0].id, [1, 0, 0], [200, 0, 0], [0, 1, 0]), /没有穿过/);
  assert.deepEqual(w.snapshot([]), before);
});

for (const flip of [false, true]) test(`joint has no overlapping solids and supports swapping sides: ${flip}`, t => {
  const w = box(t);
  const cut = w.cut(w.state.parts[0].id, [1, 0, 0], [0, 0, 0], [0, 1, 0]);
  const joined = w.makeKey(cut.selected, { flip });
  joined.parts.forEach(assertClosed);
  const [a, b] = joined.parts.map(solid), intersection = a.intersect(b);
  try { close(intersection.volume(), 0); }
  finally { a.delete(); b.delete(); intersection.delete(); }
  const male = flip ? 1 : 0, female = flip ? 0 : 1;
  assert.ok(joined.parts[male].volume > cut.parts[male].volume);
  assert.ok(joined.parts[female].volume < cut.parts[female].volume);
  assert.throws(() => w.makeKey(cut.selected, {}), /已经生成/);
});

test('zero clearance preserves total volume', t => {
  const w = box(t);
  const cut = w.cut(w.state.parts[0].id, [1, 0, 0], [0, 0, 0], [0, 1, 0]);
  const joined = w.makeKey(cut.selected, { gap: 0 });
  close(joined.parts.reduce((n, p) => n + p.volume, 0), 80 * 60 * 40);
});

test('oversized or misplaced joints fail without changing the model', t => {
  const w = box(t);
  const cut = w.cut(w.state.parts[0].id, [1, 0, 0], [0, 0, 0], [0, 1, 0]);
  const before = w.snapshot([]);
  assert.throws(() => w.makeKey(cut.selected, { scale: 20 }), /超出/);
  assert.throws(() => w.makeKey(cut.selected, { x: 20 }), /超出/);
  assert.deepEqual(w.snapshot([]), before);
});

test('undo and reset restore exact solids and pairing metadata', t => {
  const w = box(t);
  const cut = w.cut(w.state.parts[0].id, [1, 0, 0], [0, 0, 0], [0, 1, 0]);
  w.makeKey(cut.selected, {});
  const undone = w.undo();
  assert.deepEqual(undone.parts, cut.parts); assert.deepEqual(undone.cuts, cut.cuts);
  assert.equal(w.reset().parts.length, 1);
  assert.equal(w.undo().parts.length, 2);
});

test('repeated cuts preserve other parts and replace obsolete pairings', t => {
  const w = box(t);
  const first = w.cut(w.state.parts[0].id, [1, 0, 0], [0, 0, 0], [0, 1, 0]);
  const second = w.cut(first.parts[0].id, [0, 1, 0], [0, 0, 0], [1, 0, 0]);
  assert.equal(second.parts.length, 3); assert.equal(second.cuts.length, 1);
  second.parts.forEach(assertClosed);
  assert.throws(() => w.makeKey(first.selected, {}), /同一次/);
});

test('an open segmented surface is capped at original scale and can be cut and keyed', t => {
  const w = box(t), open = boxData(); open.indices = open.indices.slice(6);
  const originalPositions = open.positions.slice(), originalIndices = open.indices.slice();
  const loaded = w.load([open], 'Open box');
  assert.equal(loaded.parts[0].repair.holes, 1);
  assert.equal(loaded.parts[0].bounds.max[0] - loaded.parts[0].bounds.min[0], 80);
  close(loaded.parts[0].volume, 80 * 60 * 40);
  assertClosed(loaded.parts[0]);
  const cut = w.cut(loaded.selected[0], [1, 0, 0], [0, 0, 0]);
  w.makeKey(cut.selected, {}).parts.forEach(assertClosed);
  assert.deepEqual(open.positions, originalPositions); assert.deepEqual(open.indices, originalIndices);
});

test('inconsistent and inward winding is corrected without moving surface vertices', t => {
  for (const all of [false, true]) {
    const w = new Workspace(module); t.after(() => w.dispose());
    const data = boxData();
    for (let i = 0; i < (all ? data.indices.length : 3); i += 3) [data.indices[i], data.indices[i + 1]] = [data.indices[i + 1], data.indices[i]];
    const loaded = w.load([data], 'Flipped');
    close(loaded.parts[0].volume, 80 * 60 * 40); assertClosed(loaded.parts[0]);
  }
});

test('multiple curved boundary loops are capped without flattening the source surface', t => {
  const w = new Workspace(module); t.after(() => w.dispose());
  const geometry = new CylinderGeometry(10, 10, 40, 24, 1, true);
  t.after(() => geometry.dispose());
  const positions = geometry.attributes.position.array;
  for (let i = 0; i < positions.length; i += 3) if (positions[i + 1] > 0) positions[i + 1] += 0.06 * (positions[i] ** 2 - positions[i + 2] ** 2);
  const data = { name: 'Curved shell', positions, indices: geometry.index.array };
  const original = positions.slice();
  const loaded = w.load([data], 'Curved shell');
  assert.equal(loaded.parts[0].repair.holes, 2); assertClosed(loaded.parts[0]);
  assert.deepEqual(data.positions, original);
  const cut = w.cut(loaded.selected[0], [0, 1, 0], [0, 0, 0]);
  w.makeKey(cut.selected, {}).parts.forEach(assertClosed);
});

test('duplicate and degenerate faces are cleaned on the working copy', t => {
  const w = box(t), data = boxData();
  data.indices = Uint32Array.from([...data.indices, ...data.indices.slice(0, 3), 0, 0, 1]);
  const loaded = w.load([data], 'Duplicates');
  close(loaded.parts[0].volume, 80 * 60 * 40);
  assert.equal(loaded.parts[0].repair.removed, 2); assertClosed(loaded.parts[0]);
});

test('ambiguous nonmanifold edges fail without changing loaded geometry or history', t => {
  const w = box(t), before = w.snapshot([]), data = boxData();
  const extra = data.positions.length / 3;
  data.positions = Float32Array.from([...data.positions, 100, 100, 100]);
  data.indices = Uint32Array.from([...data.indices, data.indices[0], data.indices[1], extra]);
  assert.throws(() => w.load([data], 'Ambiguous'), /多余的面/);
  assert.deepEqual(w.snapshot([]), before);
});

test('a surface with no thickness is not silently converted into a solid', t => {
  const w = box(t), before = w.snapshot([]), data = boxData();
  for (let i = 2; i < data.positions.length; i += 3) data.positions[i] = 0;
  assert.throws(() => w.load([data], 'Flat'), /无法自动封闭|有效实体/);
  assert.deepEqual(w.snapshot([]), before);
});

test('section positioning avoids the hole in a hollow cross section', () => {
  const anchor = sectionAnchor([
    [[-10, -10], [10, -10], [10, 10], [-10, 10]],
    [[-6, -6], [-6, 6], [6, 6], [6, -6]],
  ]);
  assert.ok(Math.abs(anchor.point[0]) > 6 || Math.abs(anchor.point[1]) > 6);
  assert.ok(anchor.radius > 2 && anchor.radius < 3);
});

test('binary STL export and reimport preserve each closed joint part', t => {
  const w = box(t);
  const cut = w.cut(w.state.parts[0].id, [1, 0, 0], [0, 0, 0], [0, 1, 0]);
  const joined = w.makeKey(cut.selected, {});
  for (const part of joined.parts) {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(part.positions, 3));
    geometry.setIndex(new BufferAttribute(part.indices, 1));
    const mesh = new Mesh(geometry), data = new STLExporter().parse(mesh, { binary: true });
    const imported = new STLLoader().parse(data.buffer);
    const roundtrip = solid({ positions: imported.attributes.position.array, indices: Uint32Array.from({ length: imported.attributes.position.count }, (_, i) => i) });
    try { assert.equal(roundtrip.status(), 'NoError'); close(roundtrip.volume(), part.volume); }
    finally { roundtrip.delete(); imported.dispose(); geometry.dispose(); mesh.material.dispose(); }
  }
});

test('demo supports its default key settings', t => {
  const w = new Workspace(module); t.after(() => w.dispose());
  const demo = w.demo();
  const holeArea = 40 / 2 * 5 ** 2 * Math.sin(2 * Math.PI / 40);
  close(demo.parts[0].volume, (80 * 56 - 4 * 7 * 7 / 2 - 4 * holeArea) * 40);
  const cut = w.cut(demo.parts[0].id, [1, 0, 0], [0, 0, 0], [0, 1, 0]);
  w.makeKey(cut.selected, {}).parts.forEach(assertClosed);
});
