export const JOINTS = [
  'leftShoulder',
  'leftElbow',
  'leftWrist',
  'leftHip',
  'leftKnee',
  'leftAnkle',
  'rightShoulder',
  'rightElbow',
  'rightWrist',
  'rightHip',
  'rightKnee',
  'rightAnkle',
] as const;
export type JointName = (typeof JOINTS)[number];
export type Profile = 'human' | 'cartoon';
export type ContactMode = 'none' | 'feet' | 'seated' | 'unknown';
export type Chain = 'leftArm' | 'rightArm' | 'leftLeg' | 'rightLeg' | 'body';
export type Arm = Extract<Chain, 'leftArm' | 'rightArm'>;
export type ArmPlanes = Partial<Record<Arm, 'torso'>>;
export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];
export type Landmark = { x: number; y: number; z?: number; confidence: number };
export interface Observation {
  version: 1;
  imageHash: string;
  yawDeg: number;
  contactMode: ContactMode;
  landmarks: Record<JointName, Landmark>;
  source: 'vision-api' | 'agent' | 'manual' | 'yolo';
  /** Opaque fingerprint of the setup that produced this, never its name. */
  configKey?: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  warnings: string[];
}
export interface CameraSpec {
  span: number;
  centerX: number;
  centerY: number;
  yaw: number;
}
export interface BonePose {
  name: string;
  position: Vec3;
  quaternion: Quat;
  scale: Vec3;
}
export interface Pose {
  rigHash: string;
  bones: BonePose[];
}
export interface RigData {
  hash: string;
  nodes: (BonePose & { parent: number })[];
  map: Record<string, number>;
  normalization: number[];
}
export interface PoseResult {
  version: 1;
  solverVersion: 'image-pose/1';
  profile: Profile;
  observation: Observation;
  pose: Pose;
  camera: CameraSpec;
  parameters: Record<string, number>;
  armPlanes?: ArmPlanes;
  metrics: { rmsePx: number; maxErrorPx: number; elapsedMs: number; directionErrorDeg: number };
  warnings: string[];
}
export interface RenderView {
  position: Vec3;
  target: Vec3;
  up: Vec3;
  span: number;
  zoom: number;
}
export interface Snapshot {
  id: string;
  revision: number;
  modelHash: string;
  result: PoseResult;
  camera: CameraSpec;
  view?: RenderView;
  png: Blob;
  hash: string;
  createdAt: string;
}
export interface ImageJob {
  requestId: string;
  snapshotId: string;
  snapshotHash: string;
  status: 'submitting' | 'unknown' | 'pending' | 'running' | 'success' | 'failed';
  taskId?: string;
  error?: string;
  image?: Blob;
  accepted?: boolean;
}
export interface PoseSession {
  id: 'current';
  name: string;
  modelBlob: Blob;
  profile: Profile;
  mapping?: Record<string, string>;
  reference?: Blob;
  observation?: Observation;
  result?: PoseResult;
  referenceOriginal?: Blob;
  referenceCrop?: { left: number; top: number; right: number; bottom: number };
  revision: number;
  snapshots: Snapshot[];
  jobs: ImageJob[];
  history?: PoseResult[];
  future?: PoseResult[];
}
export const JOINT_LABELS: Record<JointName, string> = {
  leftShoulder: '左肩',
  leftElbow: '左肘',
  leftWrist: '左腕',
  leftHip: '左髋',
  leftKnee: '左膝',
  leftAnkle: '左踝',
  rightShoulder: '右肩',
  rightElbow: '右肘',
  rightWrist: '右腕',
  rightHip: '右髋',
  rightKnee: '右膝',
  rightAnkle: '右踝',
};
