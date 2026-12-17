import * as T from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";

// A self-contained, rigidly skinned practice figure built from primitives.
// The rest skeleton uses Mixamo names and anatomical left = viewer's right.
export async function mannequin(): Promise<Blob> {
  const bones: T.Bone[] = [];
  const parts: T.BufferGeometry[] = [];
  const porcelain = 0xe3e8dc, hinge = 0x415253, mint = 0x8ad5af, glass = 0x233238;
  function joint(parent: T.Bone | null, name: string, x: number, y: number, z = 0) {
    const b = new T.Bone();
    b.name = name;
    b.position.set(x, y, z);
    parent?.add(b);
    bones.push(b);
    return b;
  }
  function part(b: T.Bone, geometry: T.BufferGeometry, color: number, x = 0, y = 0, z = 0) {
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    g.deleteAttribute("uv");
    const origin = b.getWorldPosition(new T.Vector3());
    g.translate(origin.x + x, origin.y + y, origin.z + z);
    const n = g.getAttribute("position").count;
    const indices = new Uint16Array(n * 4), weights = new Float32Array(n * 4);
    const colors = new Float32Array(n * 3), rgb = new T.Color(color);
    for (let i = 0; i < n; i++) {
      indices[4 * i] = bones.indexOf(b);
      weights[4 * i] = 1;
      rgb.toArray(colors, 3 * i);
    }
    g.setAttribute("skinIndex", new T.BufferAttribute(indices, 4));
    g.setAttribute("skinWeight", new T.BufferAttribute(weights, 4));
    g.setAttribute("color", new T.BufferAttribute(colors, 3));
    parts.push(g);
  }
  const ball = (r: number) => new T.SphereGeometry(r, 20, 14);
  const box = (x: number, y: number, z: number, r: number) => new RoundedBoxGeometry(x, y, z, 3, r);
  const hips = joint(null, "Hips", 0, .93);
  const spine = joint(hips, "Spine", 0, .13);
  const neck = joint(spine, "Neck", 0, .42);
  const head = joint(neck, "Head", 0, .09);
  part(hips, box(.36, .19, .235, .09), porcelain);
  part(hips, ball(.128), hinge, 0, .11);
  part(spine, new T.CylinderGeometry(.228, .147, .28, 32).scale(1, 1, .67), porcelain, 0, .18);
  part(spine, ball(.22).scale(1, .48, .68), porcelain, 0, .30);
  part(spine, box(.13, .032, .03, .014), mint, 0, .265, .142);
  part(neck, new T.CylinderGeometry(.075, .075, .15, 24), hinge, 0, .021);
  part(head, box(.43, .36, .36, .155), porcelain, 0, .135);
  part(head, box(.354, .194, .14, .069), glass, 0, .129, .115);
  for (const side of ["Left", "Right"]) {
    const s = side === "Left" ? 1 : -1;
    part(head, box(.031, .069, .018, .009), mint, s * .073, .135, .188);
    const arm = joint(spine, side + "Arm", s * .253, .306);
    const elbow = joint(arm, side + "ForeArm", s * .306, 0);
    const wrist = joint(elbow, side + "Hand", s * .271, 0);
    part(arm, ball(.088), mint);
    part(arm, new T.CapsuleGeometry(.076, .119, 7, 20).rotateZ(Math.PI / 2), porcelain, s * .172);
    part(elbow, ball(.065), hinge);
    part(elbow, new T.CapsuleGeometry(.071, .115, 7, 20).rotateZ(Math.PI / 2), porcelain, s * .14);
    part(wrist, ball(.054), hinge);
    part(wrist, ball(.076).scale(1.14, 1, .84), porcelain, s * .081);
    part(wrist, ball(.036), porcelain, s * .052, -.032, .055);
    const hip = joint(hips, side + "UpLeg", s * .105, -.064);
    const knee = joint(hip, side + "Leg", 0, -.396);
    const ankle = joint(knee, side + "Foot", 0, -.37);
    joint(ankle, side + "ToeBase", 0, -.045, .145);
    part(hip, ball(.091), hinge);
    part(hip, new T.CapsuleGeometry(.094, .19, 7, 20), porcelain, 0, -.195);
    part(knee, ball(.078), hinge);
    part(knee, new T.CapsuleGeometry(.085, .172, 7, 20), porcelain, 0, -.19);
    part(ankle, ball(.068), hinge);
    part(ankle, box(.181, .131, .28, .062), porcelain, 0, -.026, .052);
    part(ankle, box(.178, .035, .275, .017), mint, 0, -.082, .052);
  }
  const geometry = mergeGeometries(parts);
  const material = new T.MeshStandardMaterial({ vertexColors: true, roughness: .47 });
  const mesh = new T.SkinnedMesh(geometry, material);
  mesh.name = "StudioMannequin";
  mesh.add(hips);
  mesh.bind(new T.Skeleton(bones));
  try {
    const bytes = await new GLTFExporter().parseAsync(mesh, { binary: true });
    return new Blob([bytes as ArrayBuffer], { type: "model/gltf-binary" });
  } finally {
    parts.forEach(g => g.dispose());
    geometry.dispose();
    material.dispose();
    mesh.skeleton.dispose();
  }
}
