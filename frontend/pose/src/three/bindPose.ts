import * as T from 'three';

/** This scene comes from GLTFLoader (including FBX converted to GLB).
 * The inverse bind already encodes the joint bind frame. For a root joint
 * under a non-bone armature, convert that frame to parent-local exactly once. */
export function restoreSceneBindPose(root: T.Object3D) {
  root.updateMatrixWorld(true);
  const skeletons = new Map<T.Skeleton, T.SkinnedMesh>();
  let fromFbx = false;
  root.traverse(o => {
    if (o.userData.importedModel?.sourceFormat === 'fbx') fromFbx = true;
    const mesh = o as T.SkinnedMesh;
    if (mesh.isSkinnedMesh) skeletons.set(mesh.skeleton, mesh);
  });
  const rootRest = new Map<T.Bone, T.Matrix4>();
  skeletons.forEach((mesh, s) => {
    s.bones.forEach((b, i) => {
      if ((b.parent as T.Bone)?.isBone) return;
      const rest = s.boneInverses[i].clone().invert();
      // GLTFExporter folds the FBX mesh's bindMatrix into each inverse bind.
      // Undo that mesh frame once, including Blender's Z-up conversion.
      if (fromFbx) rest.premultiply(mesh.matrixWorld);
      rootRest.set(b, rest);
    });
  });
  for (const s of skeletons.keys()) s.pose();
  rootRest.forEach((world, bone) => {
    const local = bone.parent ? bone.parent.matrixWorld.clone().invert().multiply(world) : world;
    local.decompose(bone.position, bone.quaternion, bone.scale);
  });
  root.updateMatrixWorld(true);
  for (const s of skeletons.keys()) s.update();
}
