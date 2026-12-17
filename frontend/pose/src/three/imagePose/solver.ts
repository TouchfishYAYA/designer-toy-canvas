import * as T from 'three';
import { resetRig, world, jointPositions, capturePose, type Rig } from './rig';
import { validateObservation, validateArmPlanes } from '../../lib/imagePose/schema';
import type {
  Observation,
  Profile,
  PoseResult,
  CameraSpec,
  Chain,
  JointName,
  ArmPlanes,
  Arm,
} from '../../lib/imagePose/types';
import { project } from './projection';
import { armPlaneErrors, measureArmPlanes, torsoNormal, ARM_PLANE_TOLERANCE } from './armPlane';

const RAD = Math.PI / 180;
export const SEGMENTS = [
  ['neck', 'head'],
  ['leftHip', 'leftKnee'],
  ['leftKnee', 'leftAnkle'],
  ['rightHip', 'rightKnee'],
  ['rightKnee', 'rightAnkle'],
  ['leftShoulder', 'leftElbow'],
  ['leftElbow', 'leftWrist'],
  ['rightShoulder', 'rightElbow'],
  ['rightElbow', 'rightWrist'],
  ['leftAnkle', 'leftToe'],
  ['rightAnkle', 'rightToe'],
];

// All exposed angles are degrees about canonical REST axes. Conversion to
// arbitrary imported bone-local frames happens below. These are conservative
// prototype bounds, not a validated biomechanical model.
export function parameterSchema() {
  const d: { name: string; bone?: string; axis?: string; min: number; max: number; initial: number }[] = [];
  const add = (bone: string, axis: string, min: number, max: number, initial = 0) =>
    d.push({ name: `${bone}.${axis}`, bone, axis, min, max, initial });
  add('pelvis', 'x', -80, 80);
  add('pelvis', 'y', -180, 180);
  add('pelvis', 'z', -55, 55);
  add('spine', 'x', -50, 65);
  add('spine', 'y', -65, 65);
  add('spine', 'z', -40, 40);
  add('neck', 'x', -45, 45);
  add('neck', 'z', -45, 45);
  for (const s of ['left', 'right']) {
    add(s + 'Shoulder', 'x', -160, 160);
    add(s + 'Shoulder', 'y', -150, 150);
    add(s + 'Shoulder', 'z', -170, 170, s === 'left' ? -65 : 65);
    add(s + 'Elbow', 'flex', 0, 155, 20);
    add(s + 'Hip', 'x', -140, 55);
    add(s + 'Hip', 'y', -70, 70);
    add(s + 'Hip', 'z', -65, 65);
    add(s + 'Knee', 'flex', 0, 155, 8);
    add(s + 'Ankle', 'x', -75, 75);
    add(s + 'Ankle', 'y', -60, 60);
    add(s + 'Ankle', 'z', -40, 40);
  }
  d.push(
    { name: 'camera.span', min: 0.65, max: 2.3, initial: 1.3 },
    { name: 'camera.centerX', min: -0.8, max: 0.8, initial: 0 },
    { name: 'camera.centerY', min: -0.2, max: 1.3, initial: 0.5 },
  );
  return d;
}

function controller(rig: Rig, schema: ReturnType<typeof parameterSchema>) {
  const specs = Object.entries(rig.map)
    .filter(([name]) => schema.some(d => d.bone === name))
    .map(([name, bone]) => {
      const rest = rig.rest[rig.bones.indexOf(bone)];
      return {
        name,
        bone,
        rest,
        world: rig.restWorld[name],
        inverse: rig.restWorld[name].clone().invert(),
        channels: schema.flatMap((d, i) => (d.bone === name ? [{ ...d, i }] : [])),
      };
    });
  const euler = new T.Euler(),
    q = new T.Quaternion(),
    correction = new T.Quaternion(),
    axis = new T.Vector3();
  return (values: number[]) => {
    for (const s of specs) {
      if (s.channels[0].axis === 'flex') {
        // Arm bends toward body-forward from the T pose; knees bend backwards.
        axis.set(
          s.name.endsWith('Knee') ? 1 : 0,
          s.name === 'leftElbow' ? -1 : s.name === 'rightElbow' ? 1 : 0,
          0,
        );
        q.setFromAxisAngle(axis, values[s.channels[0].i] * RAD);
      } else {
        euler.set(0, 0, 0, 'XYZ');
        for (const d of s.channels) euler[d.axis as 'x' | 'y' | 'z'] = values[d.i] * RAD;
        q.setFromEuler(euler);
      }
      correction.copy(s.inverse).multiply(q).multiply(s.world);
      s.bone.quaternion
        .copy(new T.Quaternion().fromArray(s.rest.quaternion))
        .multiply(correction)
        .normalize();
    }
    rig.root.updateMatrixWorld(true);
  };
}
function linearSolve(a: number[][], b: number[]) {
  const n = b.length,
    m = a.map((row, i) => [...row, b[i]]);
  for (let k = 0; k < n; k++) {
    let pivot = k;
    for (let j = k + 1; j < n; j++) if (Math.abs(m[j][k]) > Math.abs(m[pivot][k])) pivot = j;
    [m[k], m[pivot]] = [m[pivot], m[k]];
    if (Math.abs(m[k][k]) < 1e-14) return null;
    const v = m[k][k];
    for (let j = k; j <= n; j++) m[k][j] /= v;
    for (let i = k + 1; i < n; i++) {
      const f = m[i][k];
      for (let j = k; j <= n; j++) m[i][j] -= f * m[k][j];
    }
  }
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    x[i] = m[i][n];
    for (let j = i + 1; j < n; j++) x[i] -= m[i][j] * x[j];
  }
  return x;
}
const sq = (r: number[]) => r.reduce((s, v) => s + v * v, 0);
export type FitOptions = {
  profile?: Profile;
  initial?: PoseResult;
  editableChains?: Chain[];
  iterations?: number;
  armPlanes?: ArmPlanes;
};
export function fitPose(
  rig: Rig,
  observation: Observation,
  {
    profile = 'human',
    initial: prior,
    editableChains,
    iterations = 65,
    armPlanes: requestedPlanes,
  }: FitOptions = {},
): PoseResult {
  observation = validateObservation(observation);
  // Omitted constraints survive local edits; an explicit {} releases them.
  const armPlanes = validateArmPlanes(requestedPlanes === undefined ? prior?.armPlanes : requestedPlanes);
  if (!['human', 'cartoon'].includes(profile)) throw new Error('角色比例配置无效');
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 100) throw new Error('迭代预算无效');
  if (prior && prior.pose.rigHash !== rig.data.hash) throw new Error('局部修改的姿态属于另一个模型');
  const ref = profile === 'cartoon' ? retargetObservation(rig, observation) : observation;
  const mode = 'depth',
    posePrior = profile === 'cartoon' ? 0.6 : 2,
    depthWeight = profile === 'cartoon' ? 0.3 : 0.12;
  const initialParameters = prior?.parameters,
    multiStart = !prior;
  const locked = editableChains ? lockedForChains(editableChains) : [];
  const started = performance.now(),
    schema = parameterSchema();
  const apply = controller(rig, schema),
    cameraOf = (v: number[]): CameraSpec => ({
      span: v[v.length - 3],
      centerX: v[v.length - 2],
      centerY: v[v.length - 1],
      yaw: 0,
    });
  const yawIndex = schema.findIndex(d => d.name === 'pelvis.y');
  const index = new Map(schema.map((d, i) => [d.name, i]));
  if (!Array.isArray(locked)) throw new Error('locked must be an array');
  for (const name of locked) if (!index.has(name)) throw new Error(`Unknown locked parameter ${name}`);
  if (initialParameters)
    for (const [k, v] of Object.entries(initialParameters))
      if (
        !index.has(k) ||
        !Number.isFinite(v) ||
        v < schema[index.get(k)!].min ||
        v > schema[index.get(k)!].max
      )
        throw new Error(`Invalid parameter ${k}`);
  resetRig(rig);
  if (prior) rig.map.pelvis.position.fromArray(prior.pose.bones[rig.bones.indexOf(rig.map.pelvis)].position);
  const active = schema.map((_, i) => i).filter(i => !locked.includes(schema[i].name));
  const landmarks = Object.entries(ref.landmarks).filter(([, p]) => p.confidence > 0);
  let evaluations = 0;
  const residual = (v: number[]) => {
    apply(v);
    evaluations++;
    const points = jointPositions(rig),
      camera = cameraOf(v),
      r = [];
    const pelvisZ = (points.leftHip[2] + points.rightHip[2]) / 2;
    for (const [name, t] of landmarks) {
      const p = project(points[name], camera),
        w = Math.sqrt(t.confidence);
      r.push((p.x - t.x) * w, (p.y - t.y) * w);
      const planeOverridesDepth =
        /Elbow|Wrist/.test(name) && armPlanes[(name.startsWith('left') ? 'leftArm' : 'rightArm') as Arm];
      if (!planeOverridesDepth && mode === 'depth' && t.z !== undefined && Number.isFinite(t.z))
        r.push((points[name][2] - pelvisZ - t.z) * w * depthWeight);
    }
    // Constrain both segments, relative to the current torso orientation. Only
    // these elbow/wrist depth estimates yield to the explicit plane constraint.
    for (const error of Object.values(armPlaneErrors(points, armPlanes)))
      r.push(error.elbow * 8, error.wrist * 8);
    // Weak regularization resolves unobserved rotations. Data residuals stay in
    // normalized image units. Never call this objective a perceptual score.
    for (let i = 0; i < schema.length - 3; i++) {
      const d = schema[i];
      const neutralWeight =
        (d.bone === 'pelvis' && d.axis !== 'y') || d.bone === 'spine'
          ? 0.025
          : d.bone!.endsWith('Shoulder') && d.axis !== 'z'
            ? 0.009
            : d.bone!.endsWith('Hip') && d.axis !== 'x'
              ? 0.012
              : 0.003;
      r.push(v[i] * RAD * (0.003 + posePrior * (neutralWeight - 0.003)));
    }
    if (mode === 'depth') r.push((v[yawIndex] - ref.yawDeg) * RAD * 0.06);
    return r;
  };
  function optimize(start: number[]) {
    let v = start.slice(),
      r = residual(v),
      cost = sq(r),
      lambda = 0.003,
      accepted = 0,
      used = 0;
    for (let iter = 0; iter < iterations; iter++) {
      used++;
      const j = active.map(k => {
        const step = k < schema.length - 3 ? 0.15 : 0.0005,
          vv = v.slice();
        vv[k] += step;
        const rr = residual(vv);
        return rr.map((x, i) => (x - r[i]) / step);
      });
      const a = j.map(row => j.map(col => row.reduce((s, x, i) => s + x * col[i], 0)));
      const b = j.map(row => -row.reduce((s, x, i) => s + x * r[i], 0));
      for (let i = 0; i < a.length; i++) a[i][i] += lambda * Math.max(a[i][i], 1e-7);
      const delta = linearSolve(a, b);
      if (!delta) break;
      const candidate = v.slice();
      active.forEach((k, i) => {
        const limit = k < schema.length - 3 ? 22 : 0.12;
        candidate[k] = T.MathUtils.clamp(
          v[k] + T.MathUtils.clamp(delta[i], -limit, limit),
          schema[k].min,
          schema[k].max,
        );
      });
      const next = residual(candidate),
        nextCost = sq(next);
      if (nextCost < cost) {
        const improve = cost - nextCost;
        v = candidate;
        r = next;
        cost = nextCost;
        lambda = Math.max(lambda / 2, 1e-6);
        accepted++;
        if (improve < 1e-10) break;
      } else {
        lambda = Math.min(lambda * 5, 1e7);
        if (lambda >= 1e7) break;
      }
    }
    return { values: v, cost, accepted, iterations: used };
  }
  const initial = schema.map(d => initialParameters?.[d.name] ?? d.initial);
  initial[yawIndex] = initialParameters?.['pelvis.y'] ?? (mode === 'depth' ? ref.yawDeg : 0);
  const starts = [initial];
  if (multiStart && !initialParameters)
    for (const yaw of [-55, 55]) {
      const v = initial.slice();
      v[yawIndex] = T.MathUtils.clamp(initial[yawIndex] + yaw, -180, 180);
      starts.push(v);
    }
  // A single seed often leaves the elbow on the wrong depth branch. Enumerate
  // the two shoulder-roll branches, never perturbing locked parameters.
  for (const arm of Object.keys(armPlanes) as Arm[]) {
    const key = (arm === 'leftArm' ? 'left' : 'right') + 'Shoulder.x';
    if (locked.includes(key)) continue;
    for (const seed of [...starts])
      for (const angle of [-100, 100]) {
        const v = seed.slice();
        v[index.get(key)!] = angle;
        starts.push(v);
      }
  }
  const candidates = starts.map(optimize).sort((a, b) => a.cost - b.cost),
    best = candidates[0];
  apply(best.values);
  const camera = cameraOf(best.values);
  // Contact is opt-in. No grounding for sitting, airborne or uncertain poses.
  if (!prior && observation.contactMode === 'feet') {
    const points = jointPositions(rig),
      delta = 0.035 - Math.min(points.leftAnkle[1], points.rightAnkle[1]);
    const hips = rig.map.pelvis;
    hips.position.copy(hips.parent!.worldToLocal(world(hips).add(new T.Vector3(0, delta, 0))));
    rig.root.updateMatrixWorld(true);
    camera.centerY += delta;
    best.values[best.values.length - 1] = camera.centerY;
  }
  const metrics = evaluatePose(rig, observation, camera);
  const warnings = [...observation.warnings];
  if (observation.contactMode === 'feet') warnings.push('当前脚底对齐为关节代理，不包含碰撞与平衡计算。');
  if (observation.contactMode === 'seated') warnings.push('已保留坐姿；未提供椅面，未计算座椅接触。');
  if (metrics.rmsePx > 25)
    warnings.push(
      profile === 'cartoon'
        ? '角色比例不同，优先保持肢体方向；请检查动作。'
        : '部分关节未能贴合参考，请拖动关节点或调整朝向。',
    );
  if (
    schema.some(
      (d, i) =>
        i < schema.length - 3 &&
        (Math.abs(best.values[i] - d.min) < 0.1 || Math.abs(best.values[i] - d.max) < 0.1),
    )
  )
    warnings.push('部分关节达到角度限制，请检查姿态。');
  for (const [arm, error] of Object.entries(measureArmPlanes(rig, armPlanes)))
    if (error.maxAbs > ARM_PLANE_TOLERANCE)
      warnings.push(`${arm === 'leftArm' ? '左' : '右'}臂未能贴合躯干平面，请检查侧面或解除约束。`);
  if (Object.keys(armPlanes).length && Math.abs(torsoNormal(jointPositions(rig)).z) < 0.35)
    warnings.push('躯干接近侧面，图片难以确定平面内的肘部方向，请旋转检查。');
  return {
    version: 1,
    solverVersion: 'image-pose/1',
    profile,
    observation,
    pose: capturePose(rig),
    camera,
    parameters: Object.fromEntries(schema.map((d, i) => [d.name, best.values[i]])),
    armPlanes,
    metrics: { ...metrics, elapsedMs: performance.now() - started },
    warnings,
  };
}
export function evaluatePose(rig: Rig, ref: Observation, camera: CameraSpec) {
  const points = jointPositions(rig),
    errors = Object.entries(ref.landmarks)
      .filter(([, p]) => p.confidence > 0.2)
      .map(([joint, t]) => {
        const p = project(points[joint], camera);
        return { joint, errorPx: Math.hypot(p.x - t.x, p.y - t.y) * 512, confidence: t.confidence };
      });
  const weight = errors.reduce((s, e) => s + e.confidence, 0);
  const angles = SEGMENTS.filter(([a, b]) => ref.landmarks[a as JointName] && ref.landmarks[b as JointName])
    .map(([a, b]) => {
      const t = ref.landmarks[a as JointName],
        u = ref.landmarks[b as JointName],
        p = project(points[a], camera),
        q = project(points[b], camera);
      const v = new T.Vector2(u.x - t.x, u.y - t.y),
        w = new T.Vector2(q.x - p.x, q.y - p.y);
      return v.length() > 0.015 && w.length() > 0.001
        ? Math.acos(T.MathUtils.clamp(v.normalize().dot(w.normalize()), -1, 1)) / RAD
        : null;
    })
    .filter((a): a is number => a !== null);
  return {
    rmsePx: Math.sqrt(errors.reduce((s, e) => s + e.confidence * e.errorPx ** 2, 0) / weight),
    maxErrorPx: Math.max(...errors.map(e => e.errorPx)),
    directionErrorDeg: angles.length ? angles.reduce((a, b) => a + b, 0) / angles.length : 0,
  };
}

export function lockedForChains(chains: Chain[]) {
  const allowed: Record<Chain, string[]> = {
    leftArm: ['leftShoulder', 'leftElbow'],
    rightArm: ['rightShoulder', 'rightElbow'],
    leftLeg: ['leftHip', 'leftKnee', 'leftAnkle'],
    rightLeg: ['rightHip', 'rightKnee', 'rightAnkle'],
    body: ['pelvis', 'spine', 'neck'],
  };
  if (!chains.length || chains.some(c => !allowed[c])) throw new Error('请选择有效的可编辑肢体');
  const editable = new Set(chains.flatMap(c => allowed[c]));
  return parameterSchema()
    .filter(d => !d.bone || !editable.has(d.bone))
    .map(d => d.name);
}
/** Reconstruct limb directions then use the TARGET's bind lengths. This avoids
 * forcing a short cartoon limb to reach an adult's absolute image position. */
export function retargetObservation(rig: Rig, input: Observation): Observation {
  const reference = structuredClone(input),
    rest = rigFromRest(rig),
    targets: Record<string, T.Vector3> = {};
  const source = (name: JointName) => {
    const p = input.landmarks[name];
    return new T.Vector3((p.x - 0.5) * 1.3, (0.5 - p.y) * 1.3, p.z ?? 0);
  };
  const hip = source('leftHip').add(source('rightHip')).multiplyScalar(0.5);
  const shoulder = source('leftShoulder').add(source('rightShoulder')).multiplyScalar(0.5);
  const up = shoulder.sub(hip).normalize();
  const yaw = new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), input.yawDeg * RAD);
  const tilt = new T.Quaternion().setFromUnitVectors(
    new T.Vector3(0, 1, 0),
    up.lengthSq() > 0.5 ? up : new T.Vector3(0, 1, 0),
  );
  const rotation = tilt.multiply(yaw),
    center = rest.leftHip.clone().add(rest.rightHip).multiplyScalar(0.5);
  for (const side of ['left', 'right'])
    for (const anchor of ['Shoulder', 'Hip']) {
      const key = side + anchor;
      targets[key] = rest[key].clone().sub(center).applyQuaternion(rotation).add(center);
    }
  for (const side of ['left', 'right'])
    for (const [a, b] of [
      ['Shoulder', 'Elbow'],
      ['Elbow', 'Wrist'],
      ['Hip', 'Knee'],
      ['Knee', 'Ankle'],
    ]) {
      const from = (side + a) as JointName,
        to = (side + b) as JointName;
      const direction = source(to).sub(source(from));
      if (direction.lengthSq() < 1e-7) direction.copy(rest[to]).sub(rest[from]);
      targets[to] = targets[from]
        .clone()
        .add(direction.normalize().multiplyScalar(rest[to].distanceTo(rest[from])));
    }
  for (const name of Object.keys(input.landmarks) as JointName[]) {
    const p = targets[name],
      xy = project(p.toArray(), { span: 1.3, centerX: 0, centerY: 0.5, yaw: 0 });
    reference.landmarks[name] = { ...input.landmarks[name], x: xy.x, y: xy.y, z: p.z - center.z };
  }
  return reference;
}
function rigFromRest(rig: Rig) {
  const saved = capturePose(rig);
  resetRig(rig);
  const points = jointPositions(rig);
  rig.bones.forEach((b, i) => {
    b.position.fromArray(saved.bones[i].position);
    b.quaternion.fromArray(saved.bones[i].quaternion);
  });
  rig.root.updateMatrixWorld(true);
  return Object.fromEntries(Object.entries(points).map(([k, v]) => [k, new T.Vector3().fromArray(v)]));
}

/** Exact numeric angle edits are useful when a single view has ambiguous depth. */
export function applyParameters(rig: Rig, parameters: Record<string, number>) {
  const schema = parameterSchema(),
    indices = new Map(schema.map((d, i) => [d.name, i]));
  for (const [name, value] of Object.entries(parameters)) {
    const i = indices.get(name);
    if (i === undefined || !Number.isFinite(value) || value < schema[i].min || value > schema[i].max)
      throw new Error(`Invalid parameter ${name}`);
  }
  resetRig(rig);
  controller(rig, schema)(schema.map(d => parameters[d.name] ?? d.initial));
  return capturePose(rig);
}
