import * as T from 'three';
import type { CameraSpec, RenderView } from '../../lib/imagePose/types';
export function captureView(camera: T.OrthographicCamera, target: T.Vector3): RenderView {
  return {
    position: camera.position.toArray(),
    target: target.toArray(),
    up: camera.up.toArray(),
    span: camera.top - camera.bottom,
    zoom: camera.zoom,
  };
}
export function viewKey(view: RenderView) {
  return [...view.position, ...view.target, ...view.up, view.span, view.zoom]
    .map(n => n.toFixed(6))
    .join(',');
}
export function cameraFromView(view: RenderView) {
  const camera = cameraFor({ span: view.span, centerX: 0, centerY: 0, yaw: 0 });
  camera.position.fromArray(view.position);
  camera.up.fromArray(view.up);
  camera.zoom = view.zoom;
  camera.lookAt(new T.Vector3().fromArray(view.target));
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return camera;
}
export function project(p: number[], c: CameraSpec) {
  const x = p[0] - c.centerX,
    z = p[2];
  return {
    x: 0.5 + (x * Math.cos(c.yaw) - z * Math.sin(c.yaw)) / c.span,
    y: 0.5 - (p[1] - c.centerY) / c.span,
  };
}
export function cameraFor(c: CameraSpec, aspect = 2 / 3) {
  const camera = new T.OrthographicCamera(
    (-c.span * aspect) / 2,
    (c.span * aspect) / 2,
    c.span / 2,
    -c.span / 2,
    0.01,
    100,
  );
  const target = new T.Vector3(c.centerX, c.centerY, 0);
  camera.position.copy(target).add(new T.Vector3(Math.sin(c.yaw) * 5, 0, Math.cos(c.yaw) * 5));
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  return camera;
}
/** Evaluate the deformed mesh, including large heads, ears and accessories. */
export function frameAll(root: T.Object3D, yaw = 0, aspect = 2 / 3): CameraSpec {
  root.updateMatrixWorld(true);
  const box = new T.Box3(),
    p = new T.Vector3();
  root.traverse(o => {
    if (!(o as T.Mesh).isMesh || !o.visible) return;
    const mesh = o as T.Mesh;
    if ((mesh as T.SkinnedMesh).isSkinnedMesh) (mesh as T.SkinnedMesh).skeleton.update();
    for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
      mesh.getVertexPosition(i, p).applyMatrix4(mesh.matrixWorld);
      const x = p.x * Math.cos(yaw) - p.z * Math.sin(yaw);
      box.expandByPoint(new T.Vector3(x, p.y, 0));
    }
  });
  if (box.isEmpty()) throw new Error('模型没有可渲染的表面');
  const size = box.getSize(new T.Vector3()),
    center = box.getCenter(new T.Vector3());
  // centerX is a world X coordinate; inspection views use their own orbit target.
  return {
    span: Math.max(size.y, size.x / aspect, 0.1) * 1.15,
    centerX: yaw === 0 ? center.x : 0,
    centerY: center.y,
    yaw,
  };
}
