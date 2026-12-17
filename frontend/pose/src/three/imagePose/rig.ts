import * as T from 'three';
import { restoreSceneBindPose } from '../bindPose';
import { JOINTS, type Pose, type RigData, type BonePose } from '../../lib/imagePose/types';

const aliases: Record<string, string[]> = {
  pelvis: ['Hips', 'DEF-hips'],
  spine: ['Spine', 'DEF-spine001'],
  neck: ['Neck', 'DEF-neck'],
  head: ['Head', 'DEF-head'],
};
for (const [side, title, short] of [
  ['left', 'Left', 'L'],
  ['right', 'Right', 'R'],
]) {
  for (const [semantic, mixamo, ual] of [
    ['Shoulder', 'Arm', 'upper_arm'],
    ['Elbow', 'ForeArm', 'forearm'],
    ['Wrist', 'Hand', 'hand'],
    ['Hip', 'UpLeg', 'thigh'],
    ['Knee', 'Leg', 'shin'],
    ['Ankle', 'Foot', 'foot'],
    ['Toe', 'ToeBase', 'toe'],
  ])
    aliases[side + semantic] = [title + mixamo, 'DEF-' + ual + short];
}
// GLTFLoader keeps the source name here; its animation binding name has
// already lost Maya's ':' namespace separators. Keep runtime names unchanged.
function boneRoleName(bone: T.Object3D): string {
  const source = typeof bone.userData.name === 'string' ? bone.userData.name : bone.name;
  const leaf = source.slice(source.lastIndexOf(':') + 1);
  return T.PropertyBinding.sanitizeNodeName(leaf).replace(/^mixamorig/i, '').toLowerCase();
}
export const REQUIRED_SEMANTICS = ['pelvis', 'spine', ...JOINTS];
export interface Rig {
  root: T.Group;
  scene: T.Object3D;
  bones: T.Object3D[];
  map: Record<string, T.Object3D>;
  rest: BonePose[];
  restWorld: Record<string, T.Quaternion>;
  data: RigData;
}
export function world(o: T.Object3D) {
  return o.getWorldPosition(new T.Vector3());
}
function trs(o: T.Object3D): BonePose {
  return {
    name: o.name,
    position: o.position.toArray(),
    quaternion: o.quaternion.toArray(),
    scale: o.scale.toArray(),
  };
}

export function inspectRig(scene: T.Object3D, hash: string, overrides: Record<string, string> = {}): Rig {
  let skins = 0,
    boneCount = 0,
    vertices = 0;
  scene.traverse(o => {
    if ((o as T.Bone).isBone) boneCount++;
    if ((o as T.Mesh).isMesh) vertices += (o as T.Mesh).geometry.attributes.position?.count ?? 0;
    if ((o as T.SkinnedMesh).isSkinnedMesh) {
      const mesh = o as T.SkinnedMesh;
      skins++;
      if (
        !mesh.geometry.attributes.skinWeight ||
        !mesh.geometry.attributes.skinIndex ||
        mesh.skeleton.bones.length !== mesh.skeleton.boneInverses.length
      )
        throw new Error('模型蒙皮数据不完整');
      const weights = mesh.geometry.attributes.skinWeight,
        indices = mesh.geometry.attributes.skinIndex;
      if (
        weights.itemSize !== 4 ||
        indices.itemSize !== 4 ||
        weights.count !== mesh.geometry.attributes.position.count ||
        indices.count !== weights.count
      )
        throw new Error('模型蒙皮属性数量与顶点不一致');
      for (let i = 0; i < weights.count; i++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) {
          const w = weights.getComponent(i, k),
            j = indices.getComponent(i, k);
          if (
            !Number.isFinite(w) ||
            w < 0 ||
            !Number.isInteger(j) ||
            j < 0 ||
            j >= mesh.skeleton.bones.length
          )
            throw new Error('模型包含无效蒙皮权重或骨骼索引');
          sum += w;
        }
        if (Math.abs(sum - 1) > 0.01) throw new Error('模型蒙皮权重未归一化');
      }
    }
    const s = o.scale;
    if (
      Math.min(s.x, s.y, s.z) <= 0 ||
      Math.max(s.x, s.y, s.z) - Math.min(s.x, s.y, s.z) > 1e-5 * Math.max(s.x, s.y, s.z)
    )
      throw new Error('暂不支持负缩放或非均匀缩放骨架，请先规范化模型');
  });
  if (!skins || !boneCount) throw new Error('未找到带骨骼蒙皮的网格。请从建模软件一并导出角色网格、骨架和蒙皮权重。');
  if (boneCount > 256 || vertices > 300_000)
    throw new Error('模型超出当前摆姿预算（256 根骨骼 / 30 万顶点）');
  restoreSceneBindPose(scene);
  const nodes: T.Object3D[] = [];
  scene.traverse(o => nodes.push(o));
  const map: Record<string, T.Object3D> = {};
  for (const [key, names] of Object.entries(aliases)) {
    const matches = nodes.filter(
      o =>
        (o as T.Bone).isBone &&
        (overrides[key]
          ? o.name === overrides[key]
          : names.some(n => n.toLowerCase() === boneRoleName(o))),
    );
    if (matches.length === 1) map[key] = matches[0];
    else if (REQUIRED_SEMANTICS.includes(key))
      throw new Error(`需要指定骨骼映射：${key}（匹配到 ${matches.length} 根）`);
  }
  if (new Set(Object.values(map)).size !== Object.keys(map).length)
    throw new Error('不同关节不能映射到同一根骨骼');
  for (const key of REQUIRED_SEMANTICS.filter(k => k !== 'pelvis')) {
    let ancestor: T.Object3D | null = map[key];
    while (ancestor && ancestor !== map.pelvis) ancestor = ancestor.parent;
    if (!ancestor) throw new Error('主要关节必须属于同一个骨盆层级');
  }
  for (const side of ['left', 'right'])
    for (const [a, b] of [
      ['Shoulder', 'Elbow'],
      ['Elbow', 'Wrist'],
      ['Hip', 'Knee'],
      ['Knee', 'Ankle'],
    ]) {
      if (map[side + b].parent !== map[side + a])
        throw new Error('当前支持直接连接的双段肢体；带 twist 或控制器的骨架需要专用适配');
    }
  const box = new T.Box3().setFromObject(scene, true),
    height = box.max.y - box.min.y;
  if (!Number.isFinite(height) || height <= 1e-8) throw new Error('模型身高无效');
  const left = world(map.leftShoulder).sub(world(map.rightShoulder)).setY(0);
  if (left.length() < 1e-6 * height) throw new Error('无法判断肩膀左右方向');
  left.normalize();
  const front = left.clone().cross(new T.Vector3(0, 1, 0));
  if (map.leftToe && front.dot(world(map.leftToe).sub(world(map.leftAnkle))) < -1e-6)
    throw new Error('左右关节与脚尖方向冲突，请检查映射');
  const root = new T.Group();
  root.name = 'ImagePoseFrame';
  root.quaternion
    .setFromRotationMatrix(new T.Matrix4().makeBasis(left, new T.Vector3(0, 1, 0), front))
    .invert();
  root.scale.setScalar(1 / height);
  root.position.copy(
    box
      .getCenter(new T.Vector3())
      .setY(box.min.y)
      .applyQuaternion(root.quaternion)
      .multiplyScalar(-1 / height),
  );
  root.add(scene);
  root.updateMatrixWorld(true);
  const data: RigData = {
    hash,
    normalization: root.matrix.toArray(),
    nodes: nodes.map(o => ({ ...trs(o), parent: nodes.indexOf(o.parent!) })),
    map: Object.fromEntries(Object.entries(map).map(([k, v]) => [k, nodes.indexOf(v)])),
  };
  return makeRig(root, scene, nodes, map, data);
}
function makeRig(
  root: T.Group,
  scene: T.Object3D,
  nodes: T.Object3D[],
  map: Record<string, T.Object3D>,
  data: RigData,
): Rig {
  return {
    root,
    scene,
    bones: nodes,
    map,
    data,
    rest: data.nodes.map(({ name, position, quaternion, scale }) => ({
      name,
      position: [...position],
      quaternion: [...quaternion],
      scale: [...scale],
    })),
    restWorld: Object.fromEntries(
      Object.entries(map).map(([k, b]) => [k, b.getWorldQuaternion(new T.Quaternion())]),
    ),
  };
}
export function rigFromData(data: RigData): Rig {
  const nodes = data.nodes.map(p => {
    const o = new T.Object3D();
    o.name = p.name;
    o.position.fromArray(p.position);
    o.quaternion.fromArray(p.quaternion);
    o.scale.fromArray(p.scale);
    return o;
  });
  const root = new T.Group();
  new T.Matrix4().fromArray(data.normalization).decompose(root.position, root.quaternion, root.scale);
  data.nodes.forEach((p, i) => (p.parent >= 0 ? nodes[p.parent] : root).add(nodes[i]));
  root.updateMatrixWorld(true);
  return makeRig(
    root,
    nodes[0],
    nodes,
    Object.fromEntries(Object.entries(data.map).map(([k, i]) => [k, nodes[i]])),
    data,
  );
}
export function resetRig(rig: Rig) {
  rig.bones.forEach((b, i) => {
    const r = rig.rest[i];
    b.position.fromArray(r.position);
    b.quaternion.fromArray(r.quaternion);
    b.scale.fromArray(r.scale);
  });
  rig.root.updateMatrixWorld(true);
}
export function jointPositions(rig: Rig): Record<string, number[]> {
  rig.root.updateMatrixWorld(true);
  return Object.fromEntries(Object.entries(rig.map).map(([k, b]) => [k, world(b).toArray()]));
}
export function capturePose(rig: Rig): Pose {
  return { rigHash: rig.data.hash, bones: rig.bones.map(trs) };
}
export function applyPose(rig: Rig, pose: Pose) {
  if (
    !pose ||
    pose.rigHash !== rig.data.hash ||
    !Array.isArray(pose.bones) ||
    pose.bones.length !== rig.bones.length
  )
    throw new Error('姿态不属于当前模型');
  pose.bones.forEach((p, i) => {
    if (
      p.name !== rig.bones[i].name ||
      ![p.position, p.quaternion, p.scale].every(
        (a, k) => Array.isArray(a) && a.length === [3, 4, 3][k] && a.every(Number.isFinite),
      ) ||
      Math.abs(Math.hypot(...p.quaternion) - 1) > 1e-5
    )
      throw new Error('姿态参数无效');
    if (p.scale.some((s, k) => Math.abs(s - rig.rest[i].scale[k]) > 1e-6))
      throw new Error('姿态不能缩放骨骼');
    if (
      rig.bones[i] !== rig.map.pelvis &&
      p.position.some((v, k) => Math.abs(v - rig.rest[i].position[k]) > 1e-6)
    )
      throw new Error('姿态不能改变骨长');
  });
  pose.bones.forEach((p, i) => {
    const b = rig.bones[i];
    b.position.fromArray(p.position);
    b.quaternion.fromArray(p.quaternion);
    b.scale.fromArray(p.scale);
  });
  rig.root.updateMatrixWorld(true);
}
