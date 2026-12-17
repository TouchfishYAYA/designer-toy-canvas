import { Vector3 } from 'three';
import type { Arm, ArmPlanes } from '../../lib/imagePose/types';
import { jointPositions, type Rig } from './rig';

// Rig coordinates are normalized by standing bind height. These are signed
// distances in body heights, not screen Z, pixels, or raw imported model units.
export const ARM_PLANE_TOLERANCE = 0.02;
export type ArmPlaneError = { elbow: number; wrist: number; maxAbs: number };

export function torsoNormal(points: Record<string, number[]>) {
  const v = (name: string) => new Vector3().fromArray(points[name]);
  const lateral = v('leftShoulder').sub(v('rightShoulder'));
  const up = v('leftShoulder').add(v('rightShoulder')).sub(v('leftHip')).sub(v('rightHip'));
  const normal = lateral.cross(up);
  if (normal.lengthSq() < 1e-12) throw new Error('躯干关节重合，无法确定手臂平面');
  return normal.normalize();
}

export function armPlaneErrors(points: Record<string, number[]>, planes: ArmPlanes) {
  const result: Partial<Record<Arm, ArmPlaneError>> = {};
  if (!Object.keys(planes).length) return result;
  const normal = torsoNormal(points);
  for (const arm of Object.keys(planes) as Arm[]) {
    const side = arm === 'leftArm' ? 'left' : 'right',
      shoulder = new Vector3().fromArray(points[side + 'Shoulder']);
    const distance = (joint: string) =>
      new Vector3()
        .fromArray(points[side + joint])
        .sub(shoulder)
        .dot(normal);
    const elbow = distance('Elbow'),
      wrist = distance('Wrist');
    result[arm] = { elbow, wrist, maxAbs: Math.max(Math.abs(elbow), Math.abs(wrist)) };
  }
  return result;
}

export function measureArmPlanes(rig: Rig, planes: ArmPlanes = {}) {
  return armPlaneErrors(jointPositions(rig), planes);
}
