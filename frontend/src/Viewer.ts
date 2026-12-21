import { base } from "./workspace";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";

export interface ViewerPart {
  name: string;
  mesh: THREE.Mesh;
  material: THREE.MeshStandardMaterial | THREE.MeshBasicMaterial;
  color: THREE.Color;
  vertexColorCss: string | null;
  emissive: THREE.Color | null;
  basePosition: THREE.Vector3;
  direction: THREE.Vector3;
}

const EXPLODE_STRENGTH = 0.9;
const HIGHLIGHT_TINT = new THREE.Color(0xffbf6b);
const HIGHLIGHT_EMISSIVE = new THREE.Color(0x8a6a2e);

function easeOutCubic(x: number): number {
  return 1 - Math.pow(1 - x, 3);
}

/** 固定种子伪随机单位向量：部件中心与整体中心重合时的兜底方向。 */
function seededUnit(seed: number): THREE.Vector3 {
  const a = Math.sin(seed * 12.9898) * 43758.5453;
  const b = Math.sin(seed * 78.233) * 12543.21;
  const v = new THREE.Vector3(a - Math.floor(a) - 0.5, b - Math.floor(b) - 0.5, 0.5);
  return v.normalize();
}

/** 32 位 FNV-1a 哈希（与 core/mesh_ops._name_hash 一致）。 */
function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** 按部件名确定的球面均匀单位向量（跨端一致，与 Python 端同公式）。 */
function nameUnit(name: string): THREE.Vector3 {
  const u = (fnv1a(name) % 100000) / 100000;
  const v = (fnv1a(name + "#") % 100000) / 100000;
  const theta = 2 * Math.PI * u;
  const z = 2 * v - 1;
  const r = Math.sqrt(Math.max(0, 1 - z * z));
  return new THREE.Vector3(r * Math.cos(theta), r * Math.sin(theta), z);
}

export class Viewer {
  parts: ViewerPart[] = [];
  onSelect: () => void = () => {};
  onCutPlane: (normal: number[], origin: number[], tangent: number[]) => void = () => {};
  onCutError: (message: string) => void = () => {};
  interactionLocked = false;

  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private controls: OrbitControls;
  private groundGrid: THREE.GridHelper;
  private environment: THREE.Texture | null = null;
  private hdriEnabled = true;
  private hdriIntensity = 1;
  private hdriRotation = 0;
  private group: THREE.Group | null = null;
  private loadVersion = 0;
  private radius = 1;
  private explodeT = 0;
  private wireframeOn = false;
  private selected = new Set<string>();
  private isolated = false;
  private anim: { from: number; to: number; start: number; duration: number } | null = null;
  private raycaster = new THREE.Raycaster();
  private downPos = new THREE.Vector2();
  private marquee: { pointerId: number; start: THREE.Vector2; end: THREE.Vector2; moved: boolean; controlsEnabled: boolean; additive: boolean; baseSelection: Set<string> } | null = null;
  private selectionBox = document.createElement("div");
  private pointerMode: "select" | "orbit" = "select";
  private cutTarget: string | null = null;
  private cutDrag: { id: number; start: THREE.Vector2; controlsEnabled: boolean } | null = null;
  private cutOverlay = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  private cutStroke = document.createElementNS("http://www.w3.org/2000/svg", "line");
  private keyPreview: THREE.LineSegments | null = null;

  get cuttingPart(): string | null { return this.cutTarget; }

  beginCut(name: string): void {
    this.endMarquee();
    this.endCut();
    this.setExplode(0);
    this.cutTarget = name;
    this.container.classList.add("cutting");
  }

  endCut(): void {
    this.endCutStroke();
    this.cutTarget = null;
    this.container.classList.remove("cutting");
  }

  showKeyPreview(vertices: number[] | null, triangles: number[] = []): void {
    if (this.keyPreview) {
      this.scene.remove(this.keyPreview);
      this.keyPreview.geometry.dispose();
      (this.keyPreview.material as THREE.Material).dispose();
      this.keyPreview = null;
    }
    if (!vertices) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(vertices, 3));
    geometry.setIndex(triangles);
    this.keyPreview = new THREE.LineSegments(new THREE.EdgesGeometry(geometry),
      new THREE.LineBasicMaterial({ color: 0xffce83, depthTest: false, transparent: true, opacity: .95 }));
    geometry.dispose();
    this.keyPreview.renderOrder = 10;
    this.scene.add(this.keyPreview);
  }

  private endCutStroke(): void {
    const drag = this.cutDrag;
    this.cutDrag = null;
    this.cutOverlay.style.display = "none";
    if (drag) {
      this.controls.enabled = drag.controlsEnabled;
      const canvas = this.renderer.domElement;
      if (canvas.hasPointerCapture(drag.id)) canvas.releasePointerCapture(drag.id);
    }
  }

  private cutPoint(event: PointerEvent): THREE.Vector2 {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(THREE.MathUtils.clamp(event.clientX - rect.left, 0, rect.width),
      THREE.MathUtils.clamp(event.clientY - rect.top, 0, rect.height));
  }

  private finishCut(event: PointerEvent): void {
    const drag = this.cutDrag;
    if (!drag || drag.id !== event.pointerId) return;
    const end = this.cutPoint(event);
    this.endCutStroke();
    if (drag.start.distanceTo(end) < 12) { this.onCutError("请在模型上拖出更长的切割线"); return; }
    const part = this.parts.find(p => p.name === this.cutTarget);
    if (!part) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.camera.updateMatrixWorld(true);
    this.scene.updateMatrixWorld(true);
    const ray = (point: THREE.Vector2) => {
      this.raycaster.setFromCamera(new THREE.Vector2(point.x / rect.width * 2 - 1, 1 - point.y / rect.height * 2), this.camera);
      return this.raycaster.ray.clone();
    };
    const first = ray(drag.start), second = ray(end);
    const normal = new THREE.Vector3().crossVectors(first.direction, second.direction);
    if (normal.lengthSq() < 1e-12) { this.onCutError("切割线无效，请重新画线"); return; }
    normal.normalize();
    const center = new THREE.Box3().setFromObject(part.mesh).getCenter(new THREE.Vector3());
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(this.camera.getWorldDirection(new THREE.Vector3()), center);
    const a = first.intersectPlane(plane, new THREE.Vector3()), b = second.intersectPlane(plane, new THREE.Vector3());
    if (!a || !b) { this.onCutError("无法确定切面，请调整视角"); return; }
    this.endCut();
    this.onCutPlane(normal.toArray(), a.toArray(), b.sub(a).normalize().toArray());
  }

  get isIsolated(): boolean {
    return this.isolated;
  }

  get selection(): ReadonlySet<string> {
    return this.selected;
  }

  /** Read assembly coordinates without baking the display's explode offset. */
  selectedGeometry(): { name: string; positions: Float32Array; indices: Uint32Array }[] {
    this.scene.updateMatrixWorld(true);
    return this.parts.filter(part => this.selected.has(part.name)).map(part => {
      const mesh = part.mesh;
      const local = new THREE.Matrix4().compose(part.basePosition, mesh.quaternion, mesh.scale);
      const transform = new THREE.Matrix4().multiplyMatrices(mesh.parent?.matrixWorld ?? new THREE.Matrix4(), local);
      const attribute = mesh.geometry.getAttribute("position");
      const positions = new Float32Array(attribute.count * 3);
      const point = new THREE.Vector3();
      for (let i = 0; i < attribute.count; i++) {
        point.fromBufferAttribute(attribute, i).applyMatrix4(transform).toArray(positions, i * 3);
      }
      const index = mesh.geometry.getIndex();
      const indices = index ? Uint32Array.from(index.array) : Uint32Array.from({ length: attribute.count }, (_, i) => i);
      if (transform.determinant() < 0) {
        for (let i = 0; i < indices.length; i += 3) [indices[i + 1], indices[i + 2]] = [indices[i + 2], indices[i + 1]];
      }
      return { name: part.name, positions, indices };
    });
  }

  constructor(private container: HTMLElement) {
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 500);
    this.camera.position.set(2.2, 1.6, 2.6);

    // 透明背景：视口氛围渐变由 CSS 提供；地面辅助网格默认不显示
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1;
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.mouseButtons.RIGHT = THREE.MOUSE.ROTATE;
    this.controls.mouseButtons.MIDDLE = THREE.MOUSE.PAN;

    this.scene.add(new THREE.HemisphereLight(0xfff7e8, 0x4a4433, 1.1));
    const key = new THREE.DirectionalLight(0xfff3dc, 1.6);
    key.position.set(3, 5, 4);
    this.scene.add(key);
    this.groundGrid = new THREE.GridHelper(10, 20, 0x3d3b28, 0x2a291b);
    (this.groundGrid.material as THREE.Material).transparent = true;
    (this.groundGrid.material as THREE.Material).opacity = 0.5;
    this.groundGrid.visible = false;
    this.scene.add(this.groundGrid);
    void this.loadHdri(base + "hdr/venice_sunset_1k.hdr").catch((error) => {
      console.warn("HDRI 加载失败，将使用基础灯光", error);
    });

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();

    this.selectionBox.className = "selection-marquee";
    this.selectionBox.hidden = true;
    const preview = container.closest("dialog");
    (preview ? container : document.body).appendChild(this.selectionBox);
    const canvas = this.renderer.domElement;
    this.cutOverlay.classList.add("cut-stroke-overlay");
    this.cutOverlay.style.display = "none";
    this.cutOverlay.append(this.cutStroke);
    container.append(this.cutOverlay);
    // Reserve left drag for selection before OrbitControls handles it.
    canvas.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary || e.button !== 0 || e.pointerType === "touch" || this.pointerMode === "orbit") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (this.interactionLocked) return;
      if (this.cutTarget) {
        const start = this.cutPoint(e);
        this.cutDrag = { id: e.pointerId, start, controlsEnabled: this.controls.enabled };
        this.controls.enabled = false;
        for (const suffix of ["1", "2"]) {
          this.cutStroke.setAttribute(`x${suffix}`, String(start.x));
          this.cutStroke.setAttribute(`y${suffix}`, String(start.y));
        }
        this.cutOverlay.style.display = "block";
        canvas.setPointerCapture(e.pointerId);
        return;
      }
      this.marquee = {
        pointerId: e.pointerId, start: new THREE.Vector2(e.clientX, e.clientY),
        end: new THREE.Vector2(e.clientX, e.clientY), moved: false,
        controlsEnabled: this.controls.enabled, additive: e.shiftKey || e.ctrlKey,
        baseSelection: e.shiftKey || e.ctrlKey ? new Set(this.selected) : new Set(),
      };
      this.controls.enabled = false;
      canvas.setPointerCapture(e.pointerId);
    }, true);
    canvas.addEventListener("pointermove", (e) => {
      if (this.cutDrag?.id === e.pointerId) {
        e.preventDefault(); e.stopImmediatePropagation();
        const point = this.cutPoint(e);
        this.cutStroke.setAttribute("x2", String(point.x)); this.cutStroke.setAttribute("y2", String(point.y));
        return;
      }
      const drag = this.marquee;
      if (!drag || drag.pointerId !== e.pointerId) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const rect = canvas.getBoundingClientRect();
      drag.end.set(THREE.MathUtils.clamp(e.clientX, rect.left, rect.right), THREE.MathUtils.clamp(e.clientY, rect.top, rect.bottom));
      drag.moved ||= drag.start.distanceTo(drag.end) >= 5;
      this.selectionBox.hidden = !drag.moved;
      Object.assign(this.selectionBox.style, {
        left: `${Math.min(drag.start.x, drag.end.x) - (preview ? rect.left : 0)}px`,
        top: `${Math.min(drag.start.y, drag.end.y) - (preview ? rect.top : 0)}px`,
        width: `${Math.abs(drag.start.x - drag.end.x)}px`, height: `${Math.abs(drag.start.y - drag.end.y)}px`,
      });
      if (drag.moved) this.selectRectangle(drag.start, drag.end, drag.baseSelection);
    }, true);
    canvas.addEventListener("pointerup", (e) => {
      if (this.cutDrag?.id === e.pointerId) {
        e.preventDefault(); e.stopImmediatePropagation(); this.finishCut(e); return;
      }
      if (this.interactionLocked) { e.stopImmediatePropagation(); return; }
      const drag = this.marquee;
      if (!drag || drag.pointerId !== e.pointerId) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (drag.moved) {
        // The last pointermove may not have fired at the final coordinates.
        const rect = canvas.getBoundingClientRect();
        drag.end.set(THREE.MathUtils.clamp(e.clientX, rect.left, rect.right), THREE.MathUtils.clamp(e.clientY, rect.top, rect.bottom));
        this.selectRectangle(drag.start, drag.end, drag.baseSelection);
        this.endMarquee();
      } else {
        this.endMarquee();
        this.pick(e, drag.additive);
      }
    }, true);
    canvas.addEventListener("pointercancel", () => this.endMarquee());
    canvas.addEventListener("lostpointercapture", () => this.endMarquee());
    window.addEventListener("blur", () => this.endMarquee());
    for (const event of ["pointercancel", "lostpointercapture"]) canvas.addEventListener(event, () => this.endCutStroke());
    window.addEventListener("blur", () => this.endCutStroke());

    this.renderer.domElement.addEventListener("pointerdown", (e) => {
      this.downPos.set(e.clientX, e.clientY);
    });
    this.renderer.domElement.addEventListener("pointerup", (e) => {
      // 区分点击与拖拽旋转
      if (e.isPrimary && e.button === 0 && this.downPos.distanceTo(new THREE.Vector2(e.clientX, e.clientY)) < 5) {
        this.pick(e);
      }
    });

    this.renderer.setAnimationLoop(() => this.tick());
  }

  /** preserveView=true 时保留相机位置与当前分离程度。 */
  async load(url: string, preserveView = false): Promise<ViewerPart[]> {
    this.endMarquee();
    this.endCut();
    this.showKeyPreview(null);
    const version = ++this.loadVersion;
    const keptExplode = this.explodeT;
    if (this.group) {
      this.scene.remove(this.group);
      this.group = null;
    }
    this.parts = [];
    this.isolated = false;
    this.explodeT = 0;
    this.anim = null;

    const gltf = await new GLTFLoader().loadAsync(url);
    if (version !== this.loadVersion) return this.parts;
    this.group = gltf.scene;
    this.scene.add(this.group);

    const overall = new THREE.Box3().setFromObject(this.group);
    const center = overall.getCenter(new THREE.Vector3());
    this.radius = Math.max(overall.getSize(new THREE.Vector3()).length() / 2, 1e-3);

    let idx = 0;
    this.group.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const geom = obj.geometry as THREE.BufferGeometry;
      // 高模预览 GLB 为性能考虑可能不携带 NORMAL；只在缺失时计算平滑顶点法线。
      // 不合并顶点，避免破坏 UV 接缝、材质边界和本应保留的硬边。
      const missingNormals = !geom.getAttribute("normal");
      if (missingNormals) geom.computeVertexNormals();
      const orig = obj.material;
      // 每个部件独立高亮，即使原 GLB 共用贴图材质。
      const material = (orig instanceof THREE.MeshStandardMaterial || orig instanceof THREE.MeshBasicMaterial) && orig.map
        ? orig.clone()
        : new THREE.MeshStandardMaterial({
          vertexColors: Boolean(geom.getAttribute("color")),
          color: 0xffffff,
          metalness: 0.05,
          roughness: 0.85,
        });
      if (material instanceof THREE.MeshStandardMaterial) material.flatShading = false;
      // Segment GLBs can omit normals and contain inconsistent triangle winding.
      // Render both sides so a valid part does not disappear behind back-face culling.
      if (missingNormals) material.side = THREE.DoubleSide;
      // 面片略微后退，网格线叠加时不与表面 z-fighting。
      material.polygonOffset = true;
      material.polygonOffsetFactor = 1;
      material.polygonOffsetUnits = 1;
      obj.material = material;
      const box = new THREE.Box3().setFromObject(obj);
      const partCenter = box.getCenter(new THREE.Vector3());
      let direction = partCenter.sub(center);
      if (direction.length() < 1e-6) direction = seededUnit(idx + 1);
      direction.normalize();
      // 混入按部件名确定的球面分量：扁平模型的径向方向近似共面，
      // 纯径向位移会像“在一个平面上滑动”；混入后保证 XYZ 全方向分离。
      // 与 core/mesh_ops.explode_offsets 同公式（FNV-1a 种子）。
      const name = obj.userData.name || obj.name || `part_${idx}`;
      const colors = geom.getAttribute("color");
      direction.addScaledVector(nameUnit(name), 0.5).normalize();
      this.parts.push({
        name,
        mesh: obj,
        material,
        color: material.color.clone(),
        vertexColorCss: colors?.count
          ? new THREE.Color(colors.getX(0), colors.getY(0), colors.getZ(0)).getStyle()
          : null,
        emissive: material instanceof THREE.MeshStandardMaterial ? material.emissive.clone() : null,
        basePosition: obj.position.clone(),
        direction,
      });
      idx += 1;
    });

    if (this.wireframeOn) this.setWireframe(true); // 重载模型后保留网格线状态

    if (preserveView) {
      this.setExplode(keptExplode);
      this.setSelection(this.selected);
    } else {
      // 相机适配模型
      this.controls.target.copy(center);
      const dist = this.radius * 2.4;
      this.camera.position.copy(center).add(new THREE.Vector3(dist * 0.8, dist * 0.55, dist * 0.9));
      this.controls.saveState();
      this.onExplodeChanged(0);
    }
    return this.parts;
  }

  /** t ∈ [0,1]；offset = dir * t * R * S（docs/04 公式，导出不受影响） */
  setExplode(t: number): void {
    this.explodeT = t;
    this.anim = null;
    this.applyExplode();
  }

  get explode(): number {
    return this.explodeT;
  }

  animateExplodeTo(t: number, duration = 800): void {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.explodeT = t;
      this.applyExplode();
      this.onExplodeChanged(this.explodeT);
      return;
    }
    this.anim = { from: this.explodeT, to: t, start: performance.now(), duration };
  }

  get wireframe(): boolean {
    return this.wireframeOn;
  }

  get gridVisible(): boolean {
    return this.groundGrid.visible;
  }

  setPointerMode(mode: "select" | "orbit"): void {
    this.endMarquee();
    this.pointerMode = mode;
    this.controls.mouseButtons.LEFT = mode === "orbit" ? THREE.MOUSE.ROTATE : null;
  }

  alignCamera(view: "fit" | "perspective" | "front" | "top"): void {
    if (!this.group || !this.parts.length) return;
    const bounds = new THREE.Box3();
    for (const part of this.parts) if (part.mesh.visible) bounds.expandByObject(part.mesh);
    if (bounds.isEmpty()) return;
    const center = bounds.getCenter(new THREE.Vector3());
    const radius = Math.max(bounds.getSize(new THREE.Vector3()).length() / 2, 1e-3);
    const vectors = {
      fit: this.camera.position.clone().sub(this.controls.target),
      perspective: new THREE.Vector3(0.8, 0.55, 0.9),
      front: new THREE.Vector3(0, 0, 1),
      top: new THREE.Vector3(0, 1, 0.0001),
    };
    const vertical = THREE.MathUtils.degToRad(this.camera.fov / 2);
    const halfAngle = Math.min(vertical, Math.atan(Math.tan(vertical) * this.camera.aspect));
    this.controls.target.copy(center);
    this.camera.position.copy(center).addScaledVector(vectors[view].normalize(), radius / Math.sin(halfAngle) * 1.1);
    this.controls.update();
  }

  /** 地面辅助网格仅在已有模型的预览工具栏中由用户主动开启。 */
  setGridVisible(visible: boolean): void {
    this.groundGrid.visible = visible;
  }

  /** HDRI 只参与模型光照/反射，CSS 森林背景保持不变。 */
  setHdriEnabled(enabled: boolean): void {
    this.hdriEnabled = enabled;
    this.scene.environment = enabled ? this.environment : null;
  }

  setHdriIntensity(value: number): void {
    this.hdriIntensity = Math.max(0, value);
    this.scene.environmentIntensity = this.hdriIntensity;
  }

  /** radians；旋转环境光方向，不旋转 CSS 背景图。 */
  setHdriRotation(value: number): void {
    this.hdriRotation = value;
    this.scene.environmentRotation.y = value;
  }

  setExposure(value: number): void {
    this.renderer.toneMappingExposure = Math.max(0.05, value);
  }

  /** 叠加/移除模型网格线（LineSegments 作为各部件子节点，随分离位移与隔离联动）。 */
  setWireframe(on: boolean): void {
    this.wireframeOn = on;
    for (const part of this.parts) {
      const mesh = part.mesh;
      const existing = mesh.children.find((c) => c.userData.isWire) as
        | THREE.LineSegments
        | undefined;
      if (on && !existing) {
        const wire = new THREE.LineSegments(
          new THREE.WireframeGeometry(mesh.geometry),
          new THREE.LineBasicMaterial({
            color: 0x11141a,
            transparent: true,
            opacity: 0.45,
          }),
        );
        wire.userData.isWire = true;
        wire.raycast = () => {}; // 网格线不参与部件拾取
        mesh.add(wire);
      } else if (!on && existing) {
        mesh.remove(existing);
        existing.geometry.dispose();
        (existing.material as THREE.Material).dispose();
      }
    }
  }

  select(name: string | null, additive = false): void {
    if (!additive) {
      this.setSelection(name === null ? [] : [name]);
    } else if (name !== null) {
      const names = new Set(this.selected);
      if (!names.delete(name)) names.add(name);
      this.setSelection(names);
    }
  }

  setSelection(names: Iterable<string>): void {
    const requested = new Set(names);
    const selected = new Set(this.parts.filter((part) => requested.has(part.name)).map((part) => part.name));
    if (this.isolated && (selected.size !== this.selected.size || [...selected].some((name) => !this.selected.has(name)))) {
      this.toggleIsolation();
    }
    this.selected = selected;
    for (const part of this.parts) {
      const { material } = part;
      const active = selected.has(part.name);
      material.color.copy(part.color);
      if (active) material.color.multiply(HIGHLIGHT_TINT);
      if (material instanceof THREE.MeshStandardMaterial && part.emissive) {
        material.emissive.copy(part.emissive);
        if (active) material.emissive.add(HIGHLIGHT_EMISSIVE);
      }
    }
    this.onSelect();
  }

  toggleIsolation(): void {
    this.setIsolation(!this.isolated);
  }

  setIsolation(isolated: boolean): void {
    this.isolated = isolated && this.selected.size > 0;
    for (const part of this.parts) {
      part.mesh.visible = !this.isolated || this.selected.has(part.name);
    }
  }

  reset(): void {
    this.animateExplodeTo(0, 600);
    this.controls.reset();
    this.select(null);
  }

  private applyExplode(): void {
    const scale = this.explodeT * this.radius * EXPLODE_STRENGTH;
    for (const p of this.parts) {
      p.mesh.position.copy(p.basePosition).addScaledVector(p.direction, scale);
    }
  }

  private endMarquee(): void {
    const drag = this.marquee;
    if (!drag) return;
    this.marquee = null;
    this.selectionBox.hidden = true;
    this.controls.enabled = drag.controlsEnabled;
    const canvas = this.renderer.domElement;
    if (canvas.hasPointerCapture(drag.pointerId)) canvas.releasePointerCapture(drag.pointerId);
  }

  /** Add visible parts only when every triangle is fully inside the selection frustum. */
  private selectRectangle(start: THREE.Vector2, end: THREE.Vector2, baseSelection = this.selected): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const left = (Math.min(start.x, end.x) - rect.left) / rect.width * 2 - 1;
    const right = (Math.max(start.x, end.x) - rect.left) / rect.width * 2 - 1;
    const top = 1 - (Math.min(start.y, end.y) - rect.top) / rect.height * 2;
    const bottom = 1 - (Math.max(start.y, end.y) - rect.top) / rect.height * 2;
    if (right - left < 1e-6 || top - bottom < 1e-6) return;
    this.scene.updateMatrixWorld(true);
    this.camera.updateMatrixWorld(true);
    const crop = new THREE.Matrix4().set(
      2 / (right - left), 0, 0, -(right + left) / (right - left),
      0, 2 / (top - bottom), 0, -(top + bottom) / (top - bottom),
      0, 0, 1, 0,
      0, 0, 0, 1,
    );
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      crop.multiply(this.camera.projectionMatrix).multiply(this.camera.matrixWorldInverse),
    );
    const names = new Set(baseSelection);
    for (const part of this.parts) {
      if (part.mesh.visible && this.allTrianglesInside(part.mesh, frustum)) names.add(part.name);
    }
    this.setSelection(names);
  }

  private allTrianglesInside(mesh: THREE.Mesh, frustum: THREE.Frustum): boolean {
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const positions = geometry.getAttribute("position");
    if (!positions || positions.count === 0) return false;
    const index = geometry.getIndex();
    const point = new THREE.Vector3();
    const inside = (vertexIndex: number): boolean => {
      point.fromBufferAttribute(positions, vertexIndex).applyMatrix4(mesh.matrixWorld);
      return frustum.containsPoint(point);
    };
    if (index) {
      for (let i = 0; i + 2 < index.count; i += 3) {
        if (!inside(index.getX(i)) || !inside(index.getX(i + 1)) || !inside(index.getX(i + 2))) return false;
      }
    } else {
      for (let i = 0; i + 2 < positions.count; i += 3) {
        if (!inside(i) || !inside(i + 1) || !inside(i + 2)) return false;
      }
    }
    return true;
  }

  private pick(e: PointerEvent, additive = e.ctrlKey || e.shiftKey): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const visibleParts = this.parts.filter((part) => part.mesh.visible);
    const [hit] = this.raycaster.intersectObjects(visibleParts.map((part) => part.mesh), false);
    const name = visibleParts.find((part) => part.mesh === hit?.object)?.name ?? null;
    this.select(name, additive);
  }

  private tick(): void {
    if (this.anim && !this.marquee) {
      const { from, to, start, duration } = this.anim;
      const k = Math.min((performance.now() - start) / duration, 1);
      this.explodeT = from + (to - from) * easeOutCubic(k);
      this.applyExplode();
      if (k >= 1) this.anim = null;
      this.onExplodeChanged(this.explodeT);
    }
    if (!this.marquee) this.controls.update();
    this.renderer.render(this.scene, this.camera);
  }

  onExplodeChanged: (t: number) => void = () => {};

  private async loadHdri(url: string): Promise<void> {
    const source = await new RGBELoader().loadAsync(url);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    pmrem.compileEquirectangularShader();
    this.environment = pmrem.fromEquirectangular(source).texture;
    source.dispose();
    pmrem.dispose();
    this.scene.environmentIntensity = this.hdriIntensity;
    this.scene.environmentRotation.y = this.hdriRotation;
    this.scene.environment = this.hdriEnabled ? this.environment : null;
  }

  private resize(): void {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }
}
