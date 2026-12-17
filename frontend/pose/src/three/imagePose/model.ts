import * as T from 'three';
import { persistFbxTopology, restoreFbxTopology } from '../fbx/topology';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { inspectSelfContainedGLB } from '../../lib/templateWorkflow';
import { detectModelFormat } from '../../lib/modelFormat';
import { parseModel } from '../loadModel';
import { hashBytes } from '../../lib/imagePose/schema';
import { inspectRig, applyPose, type Rig } from './rig';

export interface PoseModel {
  rig: Rig;
  bytes: ArrayBuffer;
  nodeIndices: (number | undefined)[];
  blob: Blob;
}
export class RigImportError extends Error {
  boneNames: string[];
  constructor(message: string, boneNames: string[]) {
    super(message);
    this.name = 'RigImportError';
    this.boneNames = boneNames;
  }
}
export async function loadPoseModel(blob: Blob, mapping: Record<string, string> = {}): Promise<PoseModel> {
  let bytes = await blob.arrayBuffer();
  if (detectModelFormat(bytes) !== 'glb') {
    const loaded = await parseModel(bytes);
    try {
      persistFbxTopology(loaded.scene);
      bytes = (await new GLTFExporter().parseAsync(loaded.scene, {
        binary: true,
        animations: loaded.animations,
        maxTextureSize: 4096,
      })) as ArrayBuffer;
    } finally {
      disposeScene(loaded.scene);
    }
    blob = new Blob([bytes], { type: 'model/gltf-binary' });
  }
  const document = inspectSelfContainedGLB(bytes);
  const gltf = await new GLTFLoader().parseAsync(bytes, '');
  restoreFbxTopology(gltf.scene);
  try {
    const defaults: import('../../lib/imagePose/types').BonePose[] = [];
    gltf.scene.traverse(o =>
      defaults.push({
        name: o.name,
        position: o.position.toArray(),
        quaternion: o.quaternion.toArray(),
        scale: o.scale.toArray(),
      }),
    );
    const rig = inspectRig(gltf.scene, await hashBytes(bytes), mapping);
    if (document.extras?.imagePose?.version === 1)
      applyPose(rig, { rigHash: rig.data.hash, bones: defaults });
    return { rig, bytes, blob, nodeIndices: rig.bones.map(b => gltf.parser.associations.get(b)?.nodes) };
  } catch (error) {
    const boneNames: string[] = [];
    gltf.scene.traverse(o => {
      if ((o as T.Bone).isBone) boneNames.push(o.name);
    });
    disposeScene(gltf.scene);
    throw new RigImportError(error instanceof Error ? error.message : '骨架检查失败', boneNames);
  }
}
export function exportPosedGLB(model: PoseModel): Blob {
  const raw = new Uint8Array(model.bytes),
    view = new DataView(model.bytes),
    length = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(raw.subarray(20, 20 + length)));
  model.nodeIndices.forEach((index, i) => {
    if (index === undefined) return;
    const bone = model.rig.bones[i],
      node = json.nodes[index];
    node.translation = bone.position.toArray();
    node.rotation = bone.quaternion.toArray();
    node.scale = bone.scale.toArray();
    delete node.matrix;
  });
  json.extras = {
    ...json.extras,
    imagePose: {
      version: 1,
      sourceHash: model.rig.data.hash,
      note: 'Default node pose. Playing original animation overrides this pose.',
    },
  };
  const encoded = new TextEncoder().encode(JSON.stringify(json)),
    padded = Math.ceil(encoded.length / 4) * 4;
  const bytes = new Uint8Array(20 + padded + raw.length - 20 - length),
    header = new DataView(bytes.buffer);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, bytes.length, true);
  header.setUint32(12, padded, true);
  header.setUint32(16, 0x4e4f534a, true);
  bytes.fill(32, 20, 20 + padded);
  bytes.set(encoded, 20);
  bytes.set(raw.subarray(20 + length), 20 + padded);
  return new Blob([bytes], { type: 'model/gltf-binary' });
}
export function disposeScene(scene: T.Object3D) {
  const textures = new Set<T.Texture>();
  scene.traverse(o => {
    if (!(o as T.Mesh).isMesh) return;
    const mesh = o as T.Mesh;
    mesh.geometry.dispose();
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      for (const value of Object.values(material)) if (value instanceof T.Texture) textures.add(value);
      material.dispose();
    }
  });
  textures.forEach(t => {
    const image = t.source.data as { close?: () => void } | null;
    if (typeof image?.close === 'function') image.close();
    t.dispose();
  });
}
