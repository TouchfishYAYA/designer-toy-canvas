import type * as T from 'three';

/** Retire unsupported default motions from previously exported workbench
 * models too. Imported human/custom rigs and archived raw takes are untouched.
 * This only filters the working clip list; stored source bytes stay intact. */
export function availableCartoonWorkbenchAnimations(scene: T.Object3D, clips: T.AnimationClip[]) {
  let fromCartoonWorkbench = false;
  scene.traverse(o => {
    if (o.userData.workbenchProfile === 'cartoon') fromCartoonWorkbench = true;
  });
  return fromCartoonWorkbench ? clips.filter(c => !['探头', '抱头'].includes(c.name)) : clips;
}
