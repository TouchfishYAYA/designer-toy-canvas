import * as T from "three";
import { dress } from "./handle-shapes";
import type { Detection } from "./detection-preview";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import {
  loadPoseModel,
  exportPosedGLB,
  disposeScene,
  type PoseModel,
} from "./src/three/imagePose/model";
import { applyPose, capturePose, world } from "./src/three/imagePose/rig";
import { guard, reach, mirror } from "./pose-tools";
import {
  cameraFor,
  frameAll,
  captureView,
  cameraFromView,
  project,
} from "./src/three/imagePose/projection";
import { fitPose } from "./src/three/imagePose/solver";
import {
  JOINTS,
  JOINT_LABELS,
  type Observation,
  type Pose,
} from "./src/lib/imagePose/types";
const labels: Record<string, string> = {
  pelvis: "骨盆（整体移动）",
  spine: "脊柱",
  neck: "颈部",
  head: "头部",
  ...JOINT_LABELS,
};
const chains: Record<string, string[]> = {};
for (const s of ["left", "right"]) {
  for (const [end, ...anc] of [
    ["Wrist", "Elbow", "Shoulder"],
    ["Elbow", "Shoulder"],
    ["Ankle", "Knee", "Hip"],
    ["Knee", "Hip"],
  ])
    chains[s + end] = anc.map((k) => s + k);
}
const q = () => new T.Quaternion();
export function observation(report: Detection, hash: string): Observation {
  const landmarks = {} as Observation["landmarks"],
    side = Math.max(report.width, report.height);
  for (const joint of JOINTS) {
    const [, s, b] = joint.match(/^(left|right)(.+)$/)!;
    const name =
      (s === "left" ? "Left" : "Right") +
      (
        {
          Shoulder: "Arm",
          Elbow: "ForeArm",
          Wrist: "Hand",
          Hip: "UpLeg",
          Knee: "Leg",
          Ankle: "Foot",
        } as Record<string, string>
      )[b];
    const [x, y] = report.points[name];
    landmarks[joint] = {
      x: (x * report.width + (side - report.width) / 2) / side,
      y: (y * report.height + (side - report.height) / 2) / side,
      confidence:
        report.joint_confidence?.[name] ?? (x === 0 && y === 0 ? 0 : 1),
    };
  }
  return {
    version: 1,
    source: "yolo",
    imageHash: hash,
    landmarks,
    yawDeg: 0,
    contactMode: "unknown",
    warnings: [],
  };
}
export class Editor {
  scene = new T.Scene();
  camera = cameraFor({ span: 3, centerX: 0, centerY: 1, yaw: 0 });
  renderer: T.WebGLRenderer;
  orbit: OrbitControls;
  giz: TransformControls;
  proxy = new T.Object3D();
  markers = new T.Group();
  model?: PoseModel;
  selected = "";
  baseline?: Pose;
  notices: string[] = [];
  pins = new Map<string, T.Vector3>();
  get pinned() {
    return this.pins.has(this.selected);
  }
  get canPin() {
    return /^(pelvis|(left|right)(Wrist|Ankle))$/.test(this.selected);
  }
  state() {
    if (!this.model) return;
    return {
      pose: capturePose(this.model.rig),
      view: captureView(this.camera, this.orbit.target),
    };
  }
  restore(state: NonNullable<ReturnType<Editor["state"]>>, pose = true) {
    if (!this.model) return;
    if (pose) {
      applyPose(this.model.rig, state.pose);
      this.pins.clear();
    }
    this.camera.copy(cameraFromView(state.view));
    this.orbit.target.fromArray(state.view.target);
    this.orbit.update();
    this.sync();
    this.changed();
  }
  orient(side: string) {
    const dir: Record<string, number[]> = {
      front: [0, 0, 1],
      back: [0, 0, -1],
      left: [-1, 0, 0],
      right: [1, 0, 0],
      top: [0, 1, 0.0001],
    };
    this.camera.position
      .fromArray(dir[side])
      .multiplyScalar(5)
      .add(this.orbit.target);
    this.orbit.update();
    this.sync();
    this.changed();
  }
  pin() {
    if (!this.model || !this.canPin) return;
    if (this.pinned) this.pins.delete(this.selected);
    else this.pins.set(this.selected, world(this.model.rig.map[this.selected]));
    this.select(this.selected);
    this.changed();
  }
  modify(op: string) {
    if (!this.model) return;
    const r = this.model.rig,
      prev = capturePose(r);
    if (op === "mirror") mirror(r);
    else if (op === "baseline" && this.baseline) applyPose(r, this.baseline);
    else if (op === "reset" && this.selected) {
      const b = r.map[this.selected],
        rest = r.rest[r.bones.indexOf(b)];
      b.quaternion.fromArray(rest.quaternion);
      b.position.fromArray(rest.position);
    } else return;
    this.pins.clear();
    this.remember(prev);
    r.root.updateMatrixWorld(true);
    this.select("");
    this.changed();
  }
  get canMove() {
    return (
      !this.pinned && (this.selected === "pelvis" || !!chains[this.selected])
    );
  }
  before?: Pose;
  history: Pose[] = [];
  future: Pose[] = [];
  serial = 0;
  constructor(
    public canvas: HTMLCanvasElement,
    public picker: HTMLSelectElement,
    public changed: () => void,
    public selectionChanged: () => void,
  ) {
    this.renderer = new T.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
    });
    this.scene.background = new T.Color(0x1d2823);
    this.scene.add(
      new T.HemisphereLight(0xffffff, 0xa6acbf, 2.3),
      this.proxy,
      this.markers,
    );
    const lamp = new T.DirectionalLight(0xffffff, 2);
    lamp.position.set(2, 4, 5);
    this.scene.add(lamp);
    this.orbit = new OrbitControls(this.camera, canvas);
    this.orbit.addEventListener("change", () => this.sync());
    this.orbit.addEventListener("end", () => this.changed());
    this.giz = new TransformControls(this.camera, canvas);
    this.giz.setSize(0.92);
    dress(this.giz, 4);
    this.scene.add(this.giz.getHelper());
    const axisHint = document.getElementById("axis-hint")!;
    const showAxis = () => {
      const axis = this.giz.axis;
      axisHint.hidden = !axis || !this.selected;
      axisHint.textContent =
        axis === "XYZ"
          ? "自由移动 · 当前视图"
          : (this.giz.mode === "rotate" ? "旋转 · " : "移动 · ") + (axis ?? "");
      this.canvas.style.cursor = this.giz.dragging
        ? "grabbing"
        : axis
          ? "grab"
          : "";
    };
    this.giz.addEventListener("axis-changed", showAxis);
    this.giz.addEventListener("dragging-changed", showAxis);
    this.giz.addEventListener("dragging-changed", (e) => {
      this.orbit.enabled = !e.value;
    });
    this.giz.addEventListener("mouseDown", () => {
      if (this.model) this.before = capturePose(this.model.rig);
    });
    this.giz.addEventListener("objectChange", () => this.edit());
    this.giz.addEventListener("mouseUp", () => {
      if (this.before) {
        if (
          this.model &&
          JSON.stringify(this.before) !==
            JSON.stringify(capturePose(this.model.rig))
        )
          this.remember(this.before);
        this.before = undefined;
        this.changed();
        this.sync();
      }
    });
    picker.add(new Option("选择关节…", ""));
    const geo = new T.SphereGeometry(1, 12, 8);
    for (const [name, text] of Object.entries(labels)) {
      const m = new T.Mesh(
        geo,
        new T.MeshBasicMaterial({
          color: 0x5fedd1,
          depthTest: false,
        }),
      );
      m.name = name;
      m.renderOrder = 5;
      this.markers.add(m);
      this.picker.add(new Option(text, name));
    }
    picker.onchange = () => this.select(picker.value);
    // Commit picks on release. Orbit drags, pinches and gizmo gestures never
    // fall through to a background click, even when released over empty space.
    let tap: { id: number; x: number; y: number } | undefined;
    canvas.addEventListener("pointerdown", (e) => {
      tap =
        this.model && e.isPrimary && e.button === 0 && !this.giz.dragging
          ? { id: e.pointerId, x: e.clientX, y: e.clientY }
          : undefined;
    });
    canvas.addEventListener("pointermove", (e) => {
      if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 5)
        tap = undefined;
    });
    canvas.addEventListener("pointercancel", () => {
      tap = undefined;
    });
    canvas.addEventListener("pointerup", (e) => {
      const click = tap;
      tap = undefined;
      if (
        !click ||
        click.id !== e.pointerId ||
        !this.model ||
        Math.hypot(e.clientX - click.x, e.clientY - click.y) > 5
      )
        return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left,
        y = e.clientY - rect.top;
      if (!this.selected) {
        // Use the closest visible dot in CSS pixels so small joints are still easy to tap.
        let best = e.pointerType === "touch" ? 17 : 11,
          name = "";
        for (const m of this.markers.children) {
          if (!m.visible) continue;
          const pt = m.position.clone().project(this.camera);
          if (pt.z < -1 || pt.z > 1) continue;
          const d = Math.hypot(
            ((1 + pt.x) * rect.width) / 2 - x,
            ((1 - pt.y) * rect.height) / 2 - y,
          );
          if (d < best) {
            best = d;
            name = m.name;
          }
        }
        if (name) this.select(name);
      } else {
        const ray = new T.Raycaster();
        ray.setFromCamera(
          new T.Vector2((2 * x) / rect.width - 1, 1 - (2 * y) / rect.height),
          this.camera,
        );
        if (
          !ray
            .intersectObject(this.model.rig.root, true)
            .some((h) => h.object instanceof T.Mesh)
        )
          this.select("");
      }
    });
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
    this.renderer.setAnimationLoop(() =>
      this.renderer.render(this.scene, this.camera),
    );
  }
  resize() {
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    this.renderer.setSize(
      this.canvas.clientWidth || 300,
      this.canvas.clientHeight || 450,
      false,
    );
  }
  async load(blob: Blob) {
    const serial = ++this.serial,
      model = await loadPoseModel(blob);
    if (serial !== this.serial) {
      disposeScene(model.rig.root);
      return;
    }
    if (this.model) {
      this.scene.remove(this.model.rig.root);
      disposeScene(this.model.rig.root);
    }
    this.model = model;
    this.pins.clear();
    this.baseline = undefined;
    this.notices = [];
    for (const o of Array.from(this.picker.options))
      o.disabled = !!o.value && !model.rig.map[o.value];
    this.scene.add(model.rig.root);
    this.history = [];
    this.future = [];
    this.frame();
    this.select("");
    this.changed();
  }
  frame() {
    if (!this.model) return;
    const spec = frameAll(this.model.rig.root),
      c = cameraFor(spec);
    this.camera.copy(c);
    this.orbit.target.set(spec.centerX, spec.centerY, 0);
    this.orbit.update();
    this.sync();
    this.changed();
  }
  select(name: string) {
    this.selected = name;
    this.picker.value = name;
    if (!name) {
      this.giz.detach();
      this.sync();
      this.selectionChanged();
      return;
    }
    if (this.pinned) this.giz.detach();
    else this.giz.attach(this.proxy);
    const movable = !!chains[name] || name === "pelvis";
    document.getElementById("move")!.title = movable
      ? "拖动三维轴"
      : "这个关节使用旋转，整体平移请选择骨盆";
    if (!movable) this.mode("rotate");
    this.sync();
    this.selectionChanged();
  }
  mode(m: "rotate" | "translate") {
    if (
      m === "translate" &&
      !chains[this.selected] &&
      this.selected !== "pelvis"
    )
      throw Error(
        "该关节可旋转。要移动角色请选择骨盆，要弯曲肢体请选择手腕或脚踝。",
      );
    this.giz.setMode(m);
    this.giz.setSpace(m === "rotate" ? "local" : "world");
    this.sync();
  }
  sync() {
    if (!this.model) return;
    const map = this.model.rig.map;
    for (const m of this.markers.children) {
      const b = map[m.name];
      m.visible = !!b && (!this.selected || m.name === this.selected);
      if (!b) continue;
      m.position.copy(world(b));
      m.scale.setScalar(
        ((this.camera.top - this.camera.bottom) * 0.009) / this.camera.zoom,
      );
      (m as T.Mesh<any, T.MeshBasicMaterial>).material.color.setHex(
        this.pins.has(m.name)
          ? 0xb9a1ff
          : m.name === this.selected
            ? 0xffc674
            : 0x5fedd1,
      );
    }
    if (!this.before) {
      const b = map[this.selected];
      if (!b) return;
      this.proxy.position.copy(world(b));
      b.getWorldQuaternion(this.proxy.quaternion);
    }
  }
  edit() {
    if (!this.model || !this.before) return;
    const rig = this.model.rig,
      map = rig.map,
      b = map[this.selected];
    const end = this.proxy.position.clone(),
      rotation = this.proxy.quaternion.clone();
    applyPose(rig, this.before);
    if (this.giz.mode === "rotate") {
      b.quaternion.copy(
        b.parent!.getWorldQuaternion(q()).invert().multiply(rotation),
      );
    } else if (this.selected === "pelvis") {
      b.position.copy(b.parent!.worldToLocal(end));
    } else {
      reach(rig, this.selected, chains[this.selected] || [], end);
    }
    guard(rig, this.selected);
    for (const [name, point] of this.pins) {
      if (name !== "pelvis") reach(rig, name, chains[name], point);
    }
    rig.root.updateMatrixWorld(true);
    this.sync();
  }
  remember(p: Pose) {
    this.history.push(p);
    if (this.history.length > 40) this.history.shift();
    this.future = [];
  }
  undo(redo = false) {
    if (!this.model) return;
    const [a, b] = redo
        ? [this.future, this.history]
        : [this.history, this.future],
      p = a.pop();
    if (!p) return;
    this.pins.clear();
    this.select("");
    b.push(capturePose(this.model.rig));
    applyPose(this.model.rig, p);
    this.sync();
    this.changed();
  }
  fit(r: Detection, hash: string, cartoon: boolean) {
    if (!this.model) throw Error("请先选择角色");
    const rig = this.model.rig,
      prev = capturePose(rig);
    try {
      const result = fitPose(rig, observation(r, hash), {
        profile: cartoon ? "cartoon" : "human",
      });
      applyPose(rig, result.pose);
      this.baseline = result.pose;
      this.pins.clear();
      this.select("");
      const review = JOINTS.filter((key) => {
        const target = result.observation.landmarks[key],
          bone = rig.map[key];
        if (!bone || !target || target.confidence < 0.3) return true;
        const p = project(world(bone).toArray(), result.camera);
        return Math.hypot(p.x - target.x, p.y - target.y) > 0.05;
      });
      this.notices = [
        ...(review.length
          ? [
              "建议检查" +
                review.map((k) => labels[k]).join("、") +
                "（遮挡或投影偏差较大）",
            ]
          : []),
        ...result.warnings,
      ];
      this.remember(prev);
      this.frame();
    } catch (e) {
      applyPose(rig, prev);
      this.sync();
      throw e;
    }
  }
  async snapshot() {
    if (!this.model) throw Error("请先选择角色");
    const helper = this.giz.getHelper(),
      wasVisible = helper.visible,
      bg = this.scene.background;
    try {
      helper.visible = false;
      this.markers.visible = false;
      this.scene.background = new T.Color(0);
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(1024, 1536, false);
      this.renderer.render(this.scene, this.camera);
      return await new Promise<Blob>((ok, no) =>
        this.canvas.toBlob(
          (b) => (b ? ok(b) : no(Error("未能保存画面"))),
          "image/png",
        ),
      );
    } finally {
      this.scene.background = bg;
      helper.visible = wasVisible;
      this.markers.visible = true;
      this.resize();
      this.renderer.render(this.scene, this.camera);
    }
  }
  export() {
    if (!this.model) throw Error("请先选择角色");
    return exportPosedGLB(this.model);
  }
}
