import * as T from "three";
import type { Rig } from "./src/three/imagePose/rig";
import { world } from "./src/three/imagePose/rig";

const q = () => new T.Quaternion();
function rest(r: Rig, k: string) {
  return r.rest[r.bones.indexOf(r.map[k])];
}
function rotation(r: Rig, k: string) {
  const basis = r.restWorld[k];
  return basis
    .clone()
    .multiply(q().fromArray(rest(r, k).quaternion).invert())
    .multiply(r.map[k].quaternion)
    .multiply(basis.clone().invert());
}
export function mirror(r: Rig) {
  const deltas = Object.fromEntries(
    Object.keys(r.map).map((k) => [k, rotation(r, k)]),
  );
  for (const [k, b] of Object.entries(r.map)) {
    const opposite = k.replace(/^(left|right)/, (s) =>
      s === "left" ? "right" : "left",
    );
    const d = deltas[opposite];
    if (!d) continue;
    const basis = r.restWorld[k];
    b.quaternion
      .fromArray(rest(r, k).quaternion)
      .multiply(basis.clone().invert())
      .multiply(new T.Quaternion(d.x, -d.y, -d.z, d.w))
      .multiply(basis)
      .normalize();
  }
  const p = r.map.pelvis,
    origin = p.parent!.localToWorld(
      new T.Vector3().fromArray(rest(r, "pelvis").position),
    );
  const pos = world(p);
  pos.x = 2 * origin.x - pos.x;
  p.position.copy(p.parent!.worldToLocal(pos));
}
// Limit total deviation from the bind pose, without assuming local axes on imported rigs.
export function guard(r: Rig, key: string) {
  if (!/(Elbow|Knee)$/.test(key)) return;
  const b = r.map[key],
    base = q().fromArray(rest(r, key).quaternion);
  const limit = T.MathUtils.degToRad(155);
  if (base.angleTo(b.quaternion) > limit)
    b.quaternion.copy(base.rotateTowards(b.quaternion, limit));
}
export function reach(r: Rig, key: string, chain: string[], end: T.Vector3) {
  const b = r.map[key];
  for (let i = 0; i < 18; i++) {
    if (world(b).distanceToSquared(end) < 1e-8) break;
    for (const joint of chain) {
      const j = r.map[joint];
      if (!j) continue;
      const origin = world(j),
        a = world(b).sub(origin),
        d = end.clone().sub(origin);
      if (a.lengthSq() < 1e-12 || d.lengthSq() < 1e-12) continue;
      const delta = q().setFromUnitVectors(a.normalize(), d.normalize());
      const rot = delta.multiply(j.getWorldQuaternion(q()));
      j.quaternion.copy(
        j.parent!.getWorldQuaternion(q()).invert().multiply(rot),
      );
      guard(r, joint);
      j.updateWorldMatrix(true, true);
    }
  }
}
