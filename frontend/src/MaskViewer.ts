import type { PartInfo } from "./api";

type Region = { color: number[]; names: string[]; left: number; top: number; right: number; bottom: number };
type Point = { x: number; y: number };

/** The displayed Mask and its pixel hit map share the same unmodified image coordinates. */
export class MaskViewer {
  private canvas = document.createElement("canvas");
  private context = this.canvas.getContext("2d")!;
  private pixels: ImageData | null = null;
  private hitMap = new Int32Array();
  private regions: Region[] = [];
  private selected = new Set<string>();
  private key = "";
  private drag: { id: number; start: Point; end: Point; moved: boolean; additive: boolean; base: Set<string> } | null = null;
  private box = document.createElement("div");
  onSelect: (names: Set<string>) => void = () => {};

  constructor(private host: HTMLElement, private status: HTMLElement) {
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("aria-label", "部件图谱：点击选中，拖动完整框选，Shift 或 Ctrl 追加选择，Escape 清空");
    this.box.className = "selection-marquee";
    this.box.hidden = true;
    host.append(this.canvas, this.box);
    new ResizeObserver(() => this.fit()).observe(host);
    this.canvas.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary || event.button !== 0 || !this.pixels) return;
      event.preventDefault();
      this.canvas.focus();
      const point = this.point(event);
      this.drag = { id: event.pointerId, start: point, end: point, moved: false,
        additive: event.shiftKey || event.ctrlKey, base: event.shiftKey || event.ctrlKey ? new Set(this.selected) : new Set() };
      this.canvas.setPointerCapture(event.pointerId);
    });
    this.canvas.addEventListener("pointermove", (event) => this.move(event));
    this.canvas.addEventListener("pointerup", (event) => {
      if (this.drag?.id !== event.pointerId) return;
      this.move(event);
      const drag = this.drag!;
      if (!drag.moved) {
        const point = this.point(event);
        const index = this.hitMap[Math.floor(point.y) * this.canvas.width + Math.floor(point.x)];
        const names = this.regions[index]?.names ?? [];
        const selection = new Set(drag.base);
        const remove = drag.additive && names.every((name) => selection.has(name));
        for (const name of names) { if (remove) selection.delete(name); else selection.add(name); }
        this.onSelect(selection);
        this.status.textContent = names.length ? `已选 ${selection.size} 个网格` : "此处为背景或没有对应网格的区域";
      }
      this.endDrag();
    });
    for (const name of ["pointercancel", "lostpointercapture"]) this.canvas.addEventListener(name, () => this.endDrag());
    window.addEventListener("blur", () => this.endDrag());
    this.canvas.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { this.endDrag(); this.onSelect(new Set()); }
    });
  }

  async load(url: string | null, key: string, parts: PartInfo[]): Promise<void> {
    if (key === this.key) return;
    this.key = key;
    this.endDrag();
    this.pixels = null;
    this.regions = [];
    this.canvas.hidden = true;
    this.status.textContent = url ? "正在加载 Mask…" : "分割完成后显示可选择的 Mask";
    if (!url) return;
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (this.key !== key) return;
      this.canvas.width = image.naturalWidth;
      this.canvas.height = image.naturalHeight;
      this.context.drawImage(image, 0, 0);
      this.pixels = this.context.getImageData(0, 0, image.naturalWidth, image.naturalHeight);
      // Use segmentation colors, never a completion's random display colors.
      for (const part of parts) {
        if (!part.color) continue;
        let region = this.regions.find((item) => item.color.every((c, i) => c === part.color![i]));
        if (!region) {
          region = { color: part.color, names: [], left: Infinity, top: Infinity, right: -1, bottom: -1 };
          this.regions.push(region);
        }
        region.names.push(part.name);
      }
      const { data, width, height } = this.pixels;
      this.hitMap = new Int32Array(width * height).fill(-1);
      const cache = new Map<number, number>();
      for (let i = 0; i < this.hitMap.length; i++) {
        const [r, g, b, a] = data.subarray(i * 4, i * 4 + 4);
        if (!a || Math.max(r, g, b) - Math.min(r, g, b) <= 75) continue;
        const colorKey = r * 65536 + g * 256 + b;
        let match = cache.get(colorKey);
        if (match === undefined) {
          let best = 55 ** 2;
          match = -1;
          this.regions.forEach((region, index) => {
            const distance = (r - region.color[0]) ** 2 + (g - region.color[1]) ** 2 + (b - region.color[2]) ** 2;
            if (distance < best) { best = distance; match = index; }
          });
          cache.set(colorKey, match);
        }
        if (match < 0) continue;
        this.hitMap[i] = match;
        const region = this.regions[match];
        const x = i % width, y = Math.floor(i / width);
        region.left = Math.min(region.left, x); region.right = Math.max(region.right, x + 1);
        region.top = Math.min(region.top, y); region.bottom = Math.max(region.bottom, y + 1);
      }
      this.canvas.hidden = false;
      this.status.textContent = "与 3D 同步选择 · 同色网格一起选中";
      this.fit();
      this.draw();
    } catch {
      if (this.key === key) this.status.textContent = "Mask 加载失败，请刷新重试";
    }
  }

  setSelection(names: ReadonlySet<string>): void {
    this.selected = new Set(names);
    if (this.pixels) this.status.textContent = this.selected.size
      ? `已选 ${this.selected.size} 个网格 · 同色区域同步高亮`
      : "与 3D 同步选择 · 同色网格一起选中";
    this.draw();
  }

  private fit(): void {
    if (!this.pixels) return;
    const scale = Math.min(this.host.clientWidth / this.canvas.width, this.host.clientHeight / this.canvas.height);
    this.canvas.style.width = `${this.canvas.width * scale}px`;
    this.canvas.style.height = `${this.canvas.height * scale}px`;
    this.endDrag();
  }

  private point(event: PointerEvent): Point {
    const rect = this.canvas.getBoundingClientRect();
    return { x: Math.max(0, Math.min(this.canvas.width - .001, (event.clientX - rect.left) / rect.width * this.canvas.width)),
      y: Math.max(0, Math.min(this.canvas.height - .001, (event.clientY - rect.top) / rect.height * this.canvas.height)) };
  }

  private move(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    drag.end = this.point(event);
    const rect = this.canvas.getBoundingClientRect();
    const sx = rect.width / this.canvas.width, sy = rect.height / this.canvas.height;
    drag.moved ||= Math.hypot((drag.end.x - drag.start.x) * sx, (drag.end.y - drag.start.y) * sy) >= 5;
    if (!drag.moved) return;
    const left = Math.min(drag.start.x, drag.end.x), top = Math.min(drag.start.y, drag.end.y);
    const right = Math.max(drag.start.x, drag.end.x), bottom = Math.max(drag.start.y, drag.end.y);
    this.box.hidden = false;
    Object.assign(this.box.style, { left: `${rect.left + left * sx}px`, top: `${rect.top + top * sy}px`,
      width: `${(right - left) * sx}px`, height: `${(bottom - top) * sy}px` });
    const names = new Set(drag.base);
    for (const region of this.regions) {
      if (region.right >= 0 && region.left >= Math.floor(left) && region.top >= Math.floor(top)
        && region.right <= Math.ceil(right) && region.bottom <= Math.ceil(bottom)) {
        region.names.forEach((name) => names.add(name));
      }
    }
    this.onSelect(names);
    this.status.textContent = `已选 ${names.size} 个网格`;
  }

  private endDrag(): void {
    const drag = this.drag;
    this.drag = null;
    this.box.hidden = true;
    if (drag && this.canvas.hasPointerCapture(drag.id)) this.canvas.releasePointerCapture(drag.id);
  }

  private draw(): void {
    if (!this.pixels) return;
    const selectedRegions = new Set(this.regions.flatMap((region, index) => region.names.some((name) => this.selected.has(name)) ? [index] : []));
    const output = new ImageData(new Uint8ClampedArray(this.pixels.data), this.pixels.width, this.pixels.height);
    if (selectedRegions.size) {
      const width = output.width;
      for (let i = 0; i < this.hitMap.length; i++) {
        const region = this.hitMap[i];
        if (!selectedRegions.has(region)) {
          for (let c = 0; c < 3; c++) output.data[i * 4 + c] *= .35;
        } else if (i % width === 0 || i % width === width - 1 || i < width || i >= this.hitMap.length - width
          || [i - 1, i + 1, i - width, i + width].some((neighbor) => this.hitMap[neighbor] !== region)) {
          output.data.set([255, 255, 255, 255], i * 4);
        }
      }
    }
    this.context.putImageData(output, 0, 0);
  }
}
