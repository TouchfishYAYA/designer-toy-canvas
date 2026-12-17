import {
  JOINTS,
  type Observation,
  type Landmark,
  type JointName,
  type PoseResult,
  type ArmPlanes,
} from './types';

export function validateArmPlanes(value: unknown): ArmPlanes {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('手臂平面约束无效');
  const result: ArmPlanes = {};
  for (const [key, mode] of Object.entries(value)) {
    if ((key !== 'leftArm' && key !== 'rightArm') || mode !== 'torso')
      throw new Error('仅支持左臂或右臂的躯干平面约束');
    result[key] = mode;
  }
  return result;
}

export function validateObservation(value: unknown): Observation {
  if (!value || typeof value !== 'object') throw new Error('观察数据格式无效');
  const v = value as Observation;
  if (v.version !== 1 || !Number.isFinite(v.yawDeg) || Math.abs(v.yawDeg) > 180 || !v.landmarks)
    throw new Error('观察版本或朝向无效');
  if (!['none', 'feet', 'seated', 'unknown'].includes(v.contactMode)) throw new Error('接触模式无效');
  const landmarks = {} as Record<JointName, Landmark>;
  for (const name of JOINTS) {
    const p = v.landmarks[name];
    if (
      !p ||
      ![p.x, p.y, p.confidence].every(Number.isFinite) ||
      p.x < 0 ||
      p.x > 1 ||
      p.y < 0 ||
      p.y > 1 ||
      p.confidence < 0 ||
      p.confidence > 1 ||
      (p.z !== undefined && (!Number.isFinite(p.z) || Math.abs(p.z) > 1))
    )
      throw new Error(`关节 ${name} 的坐标无效`);
    landmarks[name] = { x: p.x, y: p.y, confidence: p.confidence, ...(p.z !== undefined ? { z: p.z } : {}) };
  }
  if (JOINTS.filter(j => landmarks[j].confidence > 0.2).length < 6)
    throw new Error('可用关节点不足，请换图或手动修正');
  if (typeof v.imageHash !== 'string' || v.imageHash.length > 128) throw new Error('缺少图片标识');
  const warnings = JOINTS.filter(j => landmarks[j].confidence < 0.5).length
    ? ['部分关节被遮挡或置信度较低，请检查对应肢体。']
    : [];
  if (
    Math.abs(v.yawDeg) < 60 &&
    (landmarks.leftShoulder.x < landmarks.rightShoulder.x || landmarks.leftHip.x < landmarks.rightHip.x)
  )
    warnings.push('左右链与近正面朝向可能冲突，请检查角色自身的左右；不会自动交换。');
  return {
    version: 1,
    imageHash: v.imageHash,
    yawDeg: v.yawDeg,
    contactMode: v.contactMode,
    landmarks,
    source: ['vision-api', 'agent', 'manual', 'yolo'].includes(v.source) ? v.source : 'manual',
    ...(typeof v.configKey === 'string' ? { configKey: v.configKey.slice(0, 100) } : {}),
    ...(v.usage ? { usage: v.usage } : {}),
    warnings,
  };
}

export function parseVisionObservation(raw: unknown, imageHash: string, configKey: string): Observation {
  const value = raw as {
    personCount?: number;
    yawDeg?: number;
    points?: Record<string, number[]>;
    contactMode?: string;
  };
  if (value?.personCount !== 1)
    throw new Error(
      value?.personCount === 0
        ? '没有识别到清晰的双足角色，请裁剪放大或导入关节点修正'
        : '请使用单角色图片；多个角色请先裁剪到一个',
    );
  const landmarks = Object.fromEntries(
    JOINTS.map(name => {
      const p = value.points?.[name];
      if (!Array.isArray(p) || p.length !== 4) throw new Error(`识图缺少关节 ${name}`);
      return [
        name,
        { x: p[0] / 512, y: p[1] / 512, ...(p[2] !== null ? { z: p[2] } : {}), confidence: p[3] },
      ];
    }),
  );
  return validateObservation({
    version: 1,
    imageHash,
    source: 'vision-api',
    configKey,
    landmarks,
    yawDeg: value.yawDeg,
    contactMode: value.contactMode,
  });
}

export async function hashBytes(data: ArrayBuffer): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), b =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export function validatePoseResult(value: unknown): PoseResult {
  const v = value as PoseResult;
  if (
    !v ||
    v.version !== 1 ||
    v.solverVersion !== 'image-pose/1' ||
    !['human', 'cartoon'].includes(v.profile) ||
    !v.pose ||
    !Array.isArray(v.pose.bones)
  )
    throw new Error('姿态文件版本或格式无效');
  const observation = validateObservation(v.observation);
  if (
    !v.camera ||
    !Object.values(v.camera).every(Number.isFinite) ||
    !(v.camera.span > 0 && v.camera.span < 20) ||
    !Number.isFinite(v.camera.centerX) ||
    !Number.isFinite(v.camera.centerY) ||
    !Number.isFinite(v.camera.yaw)
  )
    throw new Error('姿态相机无效');
  if (
    !v.parameters ||
    typeof v.parameters !== 'object' ||
    Object.keys(v.parameters).length > 64 ||
    !Object.values(v.parameters).every(Number.isFinite)
  )
    throw new Error('姿态参数无效');
  if (
    !v.metrics ||
    !['rmsePx', 'maxErrorPx', 'elapsedMs', 'directionErrorDeg'].every(
      k =>
        Number.isFinite(v.metrics[k as keyof typeof v.metrics]) &&
        v.metrics[k as keyof typeof v.metrics] >= 0,
    )
  )
    throw new Error('姿态指标无效');
  return {
    ...v,
    observation,
    armPlanes: validateArmPlanes(v.armPlanes),
    warnings: Array.isArray(v.warnings)
      ? v.warnings
          .filter(x => typeof x === 'string')
          .slice(0, 10)
          .map(x => x.slice(0, 200))
      : [],
  };
}
