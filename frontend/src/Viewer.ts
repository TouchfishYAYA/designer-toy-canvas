import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { RGBELoader } from "three/addons/loaders/RGBELoader.js";

export interface ViewerPart {
  name: string;
  mesh: THREE.Mesh;
  basePosition: THREE.Vector3;
  direction: THREE.Vector3;
}

const EXPLODE_STRENGTH = 0.9;
// 暖金自发光高亮：分割阶段部件是中性白，纯灰 emissive 会被色值截断看不见
const HIGHLIGHT = new THREE.Color(0x8a6a2e);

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
  onSelect: (name: string | null) => void = () => {};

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
  private radius = 1;
  private explodeT = 0;
  private wireframeOn = false;
  private isolated: string | null = null;
  private anim: { from: number; to: number; start: number; duration: number } | null = null;
  private raycaster = new THREE.Raycaster();
  private downPos = new THREE.Vector2();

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

    this.scene.add(new THREE.HemisphereLight(0xfff7e8, 0x4a4433, 1.1));
    const key = new THREE.DirectionalLight(0xfff3dc, 1.6);
    key.position.set(3, 5, 4);
    this.scene.add(key);
    this.groundGrid = new THREE.GridHelper(10, 20, 0x3d3b28, 0x2a291b);
    (this.groundGrid.material as THREE.Material).transparent = true;
    (this.groundGrid.material as THREE.Material).opacity = 0.5;
    this.groundGrid.visible = false;
    this.scene.add(this.groundGrid);
    void this.loadHdri("/hdr/venice_sunset_1k.hdr").catch((error) => {
      console.warn("HDRI 加载失败，将使用基础灯光", error);
    });

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();

    this.renderer.domElement.addEventListener("pointerdown", (e) => {
      this.downPos.set(e.clientX, e.clientY);
    });
    this.renderer.domElement.addEventListener("pointerup", (e) => {
      // 区分点击与拖拽旋转
      if (this.downPos.distanceTo(new THREE.Vector2(e.clientX, e.clientY)) < 5) {
        this.pick(e);
      }
    });

    this.renderer.setAnimationLoop(() => this.tick());
  }

  /** preserveView=true 时保留相机位置与当前分离程度（用于随机换色后重载）。 */
  async load(url: string, preserveView = false, autoExplode = true): Promise<ViewerPart[]> {
    const keptExplode = this.explodeT;
    if (this.group) {
      this.scene.remove(this.group);
      this.group = null;
    }
    this.parts = [];
    this.isolated = null;
    this.explodeT = 0;

    const gltf = await new GLTFLoader().loadAsync(url);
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
      if (!geom.getAttribute("normal")) geom.computeVertexNormals();
      const orig = obj.material as THREE.MeshStandardMaterial;
      if (orig && !Array.isArray(obj.material) && orig.map) {
        // 带贴图的模型（models/texture 产物）保留原材质，仅配好线框叠加偏移
        orig.flatShading = false;
        orig.polygonOffset = true;
        orig.polygonOffsetFactor = 1;
        orig.polygonOffsetUnits = 1;
        orig.needsUpdate = true;
      } else {
        obj.material = new THREE.MeshStandardMaterial({
          vertexColors: Boolean(geom.getAttribute("color")),
          color: 0xffffff,
          metalness: 0.05,
          roughness: 0.85,
          flatShading: false,
          // 面片略微后退，网格线叠加时不与表面 z-fighting
          polygonOffset: true,
          polygonOffsetFactor: 1,
          polygonOffsetUnits: 1,
        });
      }
      const box = new THREE.Box3().setFromObject(obj);
      const partCenter = box.getCenter(new THREE.Vector3());
      let direction = partCenter.sub(center);
      if (direction.length() < 1e-6) direction = seededUnit(idx + 1);
      direction.normalize();
      // 混入按部件名确定的球面分量：扁平模型的径向方向近似共面，
      // 纯径向位移会像“在一个平面上滑动”；混入后保证 XYZ 全方向分离。
      // 与 core/mesh_ops.explode_offsets 同公式（FNV-1a 种子）。
      direction.addScaledVector(nameUnit(obj.name || `part_${idx}`), 0.5).normalize();
      this.parts.push({
        name: obj.name || `part_${idx}`,
        mesh: obj,
        basePosition: obj.position.clone(),
        direction,
      });
      idx += 1;
    });

    if (this.wireframeOn) this.setWireframe(true); // 重载模型后保留网格线状态

    if (preserveView) {
      this.setExplode(keptExplode);
    } else {
      // 相机适配模型
      this.controls.target.copy(center);
      const dist = this.radius * 2.4;
      this.camera.position.copy(center).add(new THREE.Vector3(dist * 0.8, dist * 0.55, dist * 0.9));
      this.controls.saveState();
      if (autoExplode && this.parts.length > 1) {
        this.animateExplodeTo(0.45, 1200); // 分割/补全结果首次演示分离
      }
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

  select(name: string | null): void {
    for (const p of this.parts) {
      const mat = p.mesh.material as THREE.MeshStandardMaterial;
      mat.emissive = p.name === name ? HIGHLIGHT.clone() : new THREE.Color(0x000000);
    }
    this.onSelect(name);
  }

  /** 只显示所选语义部件；再次调用同名或传 null 恢复全部。 */
  isolate(name: string | null): boolean {
    this.isolated = name && this.isolated !== name ? name : null;
    for (const part of this.parts) {
      part.mesh.visible = this.isolated === null || part.name === this.isolated;
    }
    return this.isolated !== null;
  }

  reset(): void {
    this.animateExplodeTo(0, 600);
    this.controls.reset();
    this.isolate(null);
    this.select(null);
  }

  private applyExplode(): void {
    const scale = this.explodeT * this.radius * EXPLODE_STRENGTH;
    for (const p of this.parts) {
      p.mesh.position.copy(p.basePosition).addScaledVector(p.direction, scale);
    }
  }

  private pick(e: PointerEvent): void {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(
      this.parts.map((p) => p.mesh),
      false,
    );
    this.select(hits.length ? (hits[0].object as THREE.Mesh).name : null);
  }

  private tick(): void {
    if (this.anim) {
      const { from, to, start, duration } = this.anim;
      const k = Math.min((performance.now() - start) / duration, 1);
      this.explodeT = from + (to - from) * easeOutCubic(k);
      this.applyExplode();
      if (k >= 1) this.anim = null;
      this.onExplodeChanged(this.explodeT);
    }
    this.controls.update();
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
