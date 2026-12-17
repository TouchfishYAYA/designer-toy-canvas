import * as T from 'three';
import { attachFbxTopology, restoreFbxTopology } from './fbx/topology';
import { extensionlessEmbeddedTextures } from './fbx/embeddedTextures';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { detectModelFormat, type WorkingModelFormat } from '../lib/modelFormat';
import { inspectSelfContainedGLB } from '../lib/templateWorkflow';
import { availableCartoonWorkbenchAnimations } from './templateRig/cartoonMotionPolicy';

export interface LoadedModel {
  scene: T.Group;
  animations: T.AnimationClip[];
  format: WorkingModelFormat;
}

export type ModelResources = { textures?: ReadonlyMap<string, Blob> };
const modelFilePattern = /\.(glb|gltf|fbx)$/i;
const textureFilePattern = /\.(png|jpe?g|webp|bmp|tga)$/i;
function textureFilename(value: string) {
  const filename = value.replaceAll('\\', '/').split('/').at(-1)!;
  try {
    return decodeURIComponent(filename).toLowerCase();
  } catch {
    return filename.toLowerCase();
  }
}

/** Companion files are explicit user selections. FBX references never grant
 * access to arbitrary disk paths or network URLs. */
export async function parseModelFiles(files: readonly File[]) {
  const models = files.filter(file => modelFilePattern.test(file.name));
  if (models.length !== 1) throw new Error('请选择一份 GLB / FBX 模型，可同时选择配套贴图。');
  if (files.reduce((size, file) => size + file.size, 0) > 150 * 1024 * 1024)
    throw new Error('模型与贴图合计不能超过 150 MB');
  const textures = new Map<string, Blob>();
  for (const file of files) {
    if (file === models[0]) continue;
    if (!textureFilePattern.test(file.name)) throw new Error(`不支持的配套文件：${file.name}`);
    const name = textureFilename(file.name);
    if (textures.has(name)) throw new Error(`贴图文件名重复：${file.name}`);
    textures.set(name, file);
  }
  return {
    name: models[0].name,
    model: await parseModel(await models[0].arrayBuffer(), { textures }),
  };
}

/** The stored FBX remains byte-for-byte original. Three's working geometry is
 * triangulated; GLB exports must never be described as quad-preserving FBX. */
export async function parseModel(data: ArrayBuffer, resources: ModelResources = {}): Promise<LoadedModel> {
  if (!data.byteLength || data.byteLength > 150 * 1024 * 1024) throw new Error('模型不能为空或超过 150 MB');
  const format = detectModelFormat(data);
  // Keep existing self-contained .gltf uploads working alongside GLB/FBX.
  if (format === 'gltf') {
    const json = new TextDecoder().decode(data),
      document = JSON.parse(json);
    const resources = [...(document.buffers ?? []), ...(document.images ?? [])];
    if (resources.some(r => r.uri !== undefined && (typeof r.uri !== 'string' || !r.uri.startsWith('data:'))))
      throw new Error('GLTF 外部资源未内嵌，请导出 GLB 后重试');
    const gltf = await new GLTFLoader().parseAsync(json, '');
    restoreFbxTopology(gltf.scene);
    return {
      scene: gltf.scene,
      animations: availableCartoonWorkbenchAnimations(gltf.scene, gltf.animations),
      format,
    };
  }
  if (format === 'glb') {
    inspectSelfContainedGLB(data);
    const gltf = await new GLTFLoader().parseAsync(data, '');
    restoreFbxTopology(gltf.scene);
    return {
      scene: gltf.scene,
      animations: availableCartoonWorkbenchAnimations(gltf.scene, gltf.animations),
      format,
    };
  }
  if (format !== 'fbx') throw new Error('当前工作台支持 GLB 或 FBX；ZIP 资源包请先解包，FBX 贴图需内嵌。');
  const manager = new T.LoadingManager();
  const failed: string[] = [],
    blobs = new Set<string>();
  const textures = new Map(
    [...(resources.textures ?? [])].map(([name, file]) => [textureFilename(name), file]),
  );
  for (const [name, image] of extensionlessEmbeddedTextures(data)) {
    const normalized = textureFilename(name);
    if (!textures.has(normalized)) textures.set(normalized, image);
  }
  const textureUrls = new Map<string, string>();
  // Prevent missing companion textures being silently fetched from /api/assets
  // or arbitrary URLs referenced by an uploaded model.
  manager.setURLModifier(url => {
    if (url.startsWith('blob:')) {
      blobs.add(url);
      return url;
    }
    if (/^data:image\/(png|jpeg|webp|bmp|tga);base64,/i.test(url)) return url;
    const name = textureFilename(url);
    const file = textures.get(name);
    if (!file) throw new Error(`FBX 缺少外部贴图「${name}」。请提供对应贴图，或导出内嵌贴图的 FBX。`);
    let local = textureUrls.get(name);
    if (!local) {
      local = URL.createObjectURL(file);
      textureUrls.set(name, local);
      blobs.add(local);
    }
    return local;
  });
  manager.addHandler(/\.tga$/i, new TGALoader(manager));
  const loaded = new Promise<void>(resolve => {
    manager.onLoad = resolve;
  });
  manager.onError = () => {
    failed.push('贴图读取失败');
  };
  manager.itemStart('model-parse');
  try {
    // FBXLoader corrects Z-up to Y-up. Its unitScaleFactor is centimeters/unit.
    const scene = new FBXLoader(manager).parse(data, '');
    attachFbxTopology(scene, data);
    manager.itemEnd('model-parse');
    await loaded;
    if (failed.length) throw new Error('FBX 贴图读取失败，请检查图片格式；未使用缺贴图的工作副本。');
    const unit = scene.userData.unitScaleFactor;
    if (typeof unit === 'number' && Number.isFinite(unit) && unit > 0) scene.scale.multiplyScalar(unit / 100);
    scene.traverse(o => {
      if (!(o as T.Mesh).isMesh) return;
      const mesh = o as T.Mesh;
      if (!mesh.geometry.index) {
        const old = mesh.geometry;
        mesh.geometry = mergeVertices(old);
        old.dispose();
      }
    });
    scene.userData.importedModel = {
      sourceFormat: 'fbx',
      workingTopology: 'triangles',
      originalPreserved: true,
    };
    scene.updateMatrixWorld(true);
    return { scene, animations: availableCartoonWorkbenchAnimations(scene, scene.animations), format };
  } finally {
    // Texture image elements now own the decoded pixels used by rendering/export.
    for (const url of blobs) URL.revokeObjectURL(url);
  }
}

export async function loadModel(url: string, resources: ModelResources = {}): Promise<LoadedModel> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`模型读取失败（${response.status}），请刷新资产列表后重试。`);
  const size = Number(response.headers.get('content-length'));
  if (size > 150 * 1024 * 1024) throw new Error('模型超过 150 MB');
  return parseModel(await response.arrayBuffer(), resources);
}
