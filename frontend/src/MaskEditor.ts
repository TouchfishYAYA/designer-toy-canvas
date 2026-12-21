const STANDARD = ["#FF0000", "#00FF00", "#0000FF", "#FF00FF", "#FFFF00", "#00FFFF",
  "#FF9900", "#800080", "#006B00", "#005FAD", "#A52A00", "#FA79AD"];
const FALLBACK_COLORS = new Set(STANDARD.slice(0, 6));

export class MaskEditor {
  readonly root = document.createElement("div");
  private readonly canvas = document.createElement("canvas");
  private readonly shade = document.createElement("canvas");
  private readonly colors = document.createElement("div");
  private readonly selectionBox = document.createElement("div");
  private readonly merge = document.createElement("button");
  readonly chat = document.createElement("button");
  private readonly name = document.createElement("input");
  private readonly status = document.createElement("p");
  private readonly selected = new Set<number>();
  private busy = false;

  constructor() {
    this.root.className = "mask-editor";
    this.root.hidden = true;
    const viewport = document.createElement("div");
    viewport.className = "mask-editor-view";
    this.selectionBox.className = "workflow-marquee";
    this.selectionBox.hidden = true;
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute("aria-label", "Mask 色块：点击单选，按住 Ctrl 或 Command 点击或框选多选，Escape 清空");
    this.shade.className = "mask-editor-shade";
    this.shade.setAttribute("aria-hidden", "true");
    viewport.append(this.canvas, this.shade, this.selectionBox);
    const hint = document.createElement("p");
    hint.className = "mask-editor-hint";
    hint.textContent = "点击单选 · 按住 Ctrl（Windows）/ Command（Mac）点击或框选多选";
    const tools = document.createElement("div");
    tools.className = "mask-editor-tools";
    this.name.placeholder = "合并后的标签（可选）";
    this.name.setAttribute("aria-label", this.name.placeholder);
    this.merge.type = "button";
    this.merge.className = "workflow-button workflow-primary";
    this.merge.textContent = "合并所选颜色";
    this.merge.disabled = true;
    this.chat.type = "button";
    this.chat.className = "workflow-button";
    this.chat.textContent = "对话修改 Mask";
    this.status.setAttribute("role", "status");
    tools.append(this.colors, this.name, this.merge, this.chat, this.status);
    this.root.append(viewport, hint, tools);
  }

  async load(file: File, labels: Record<string, string> = {}, save: (file: File, labels: Record<string, string>) => void, current: () => boolean): Promise<void> {
    const bitmap = await createImageBitmap(file);
    if (!current()) { bitmap.close(); return; }
    this.canvas.width = bitmap.width;
    this.canvas.height = bitmap.height;
    this.shade.width = bitmap.width;
    this.shade.height = bitmap.height;
    const ctx = this.canvas.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const { width, height } = this.canvas;
    const image = ctx.getImageData(0, 0, width, height);
    const map = new Map(Object.entries(labels).map(([label, color]) => [color.toUpperCase(), label]));
    const palette = [...new Set([...map.keys(), ...STANDARD])].map((color) => ({
      color, rgb: color.slice(1).match(/../g)!.map((component) => parseInt(component, 16)),
    }));
    const counts = new Uint32Array(palette.length);
    const classes = new Int16Array(width * height).fill(-1);
    for (let i = 0; i < classes.length; i++) {
      const offset = i * 4;
      const red = image.data[offset], green = image.data[offset + 1], blue = image.data[offset + 2], alpha = image.data[offset + 3];
      if (alpha < 128 || Math.max(red, green, blue) - Math.min(red, green, blue) < 70) continue;
      let closest = -1, best = 56 ** 2;
      for (let j = 0; j < palette.length; j++) {
        const [r, g, b] = palette[j].rgb;
        const distance = (red - r) ** 2 + (green - g) ** 2 + (blue - b) ** 2;
        if (distance < best) { best = distance; closest = j; }
      }
      if (closest >= 0) { classes[i] = closest; counts[closest]++; }
    }
    const fallbackMinimum = Math.max(12, counts.reduce((sum, count) => sum + count, 0) * 0.002);
    const active = palette.map((_, index) => index).filter((index) => {
      const color = palette[index].color;
      return map.size ? map.has(color) && counts[index] >= 4 : FALLBACK_COLORS.has(color) && counts[index] >= fallbackMinimum;
    });
    const selectable = new Set(active);
    const display = (index: number) => map.get(palette[index].color) ?? `颜色 ${palette[index].color}`;
    this.root.hidden = false;
    this.selected.clear();
    this.name.value = "";
    this.colors.replaceChildren();
    const shadeContext = this.shade.getContext("2d")!;
    const shadePixels = shadeContext.createImageData(width, height);
    const drawSelection = () => {
      if (!this.selected.size) {
        shadeContext.clearRect(0, 0, width, height);
        return;
      }
      const pixels = shadePixels.data;
      for (let i = 0; i < classes.length; i++) {
        pixels[i * 4 + 3] = this.selected.has(classes[i]) ? 0 : 170;
      }
      shadeContext.putImageData(shadePixels, 0, 0);
    };
    const sync = () => {
      this.merge.disabled = this.busy || this.selected.size < 2;
      this.status.textContent = this.selected.size ? `已选 ${this.selected.size} 类：${[...this.selected].map(display).join("、")}` :
        "拖动可框选。合并会作用于整张图中的所选颜色。";
      for (const chip of this.colors.querySelectorAll("button")) chip.setAttribute("aria-pressed", String(this.selected.has(Number(chip.dataset.index))));
      drawSelection();
    };
    const choose = (index: number, additive: boolean) => {
      if (additive) {
        if (!this.selected.delete(index)) this.selected.add(index);
      } else {
        this.selected.clear();
        if (selectable.has(index)) this.selected.add(index);
      }
      sync();
    };
    for (const index of active) {
      const chip = document.createElement("button");
      chip.className = "workflow-button";
      chip.type = "button";
      chip.dataset.index = String(index);
      const swatch = document.createElement("span");
      swatch.style.backgroundColor = palette[index].color;
      chip.append(swatch, display(index));
      chip.onclick = (event) => choose(index, event.ctrlKey || event.metaKey);
      this.colors.append(chip);
    }
    const point = (event: PointerEvent) => {
      const r = this.canvas.getBoundingClientRect();
      return [Math.max(0, Math.min(r.width - 0.01, event.clientX - r.left)),
        Math.max(0, Math.min(r.height - 0.01, event.clientY - r.top))];
    };
    this.canvas.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0 || this.busy) return;
      event.preventDefault();
      this.canvas.focus();
      const start = point(event);
      const additive = event.ctrlKey || event.metaKey;
      this.canvas.setPointerCapture(event.pointerId);
      this.canvas.onpointermove = (move) => {
        const end = point(move);
        this.selectionBox.hidden = false;
        Object.assign(this.selectionBox.style, { left: `${Math.min(start[0], end[0])}px`,
          top: `${Math.min(start[1], end[1])}px`, width: `${Math.abs(end[0] - start[0])}px`, height: `${Math.abs(end[1] - start[1])}px` });
      };
      this.canvas.onpointerup = (up) => {
        const end = point(up);
        const scale = this.canvas.getBoundingClientRect();
        const a = [Math.floor(start[0] * width / scale.width), Math.floor(start[1] * height / scale.height)];
        const b = [Math.floor(end[0] * width / scale.width), Math.floor(end[1] * height / scale.height)];
        if (Math.hypot(start[0] - end[0], start[1] - end[1]) < 5) {
          const index = classes[b[1] * width + b[0]];
          if (selectable.has(index)) choose(index, additive);
          else if (!additive) { this.selected.clear(); sync(); }
          return;
        }
        if (!additive) this.selected.clear();
        const votes = new Uint32Array(palette.length);
        for (let y = Math.min(a[1], b[1]); y <= Math.max(a[1], b[1]); y++) {
          for (let x = Math.min(a[0], b[0]); x <= Math.max(a[0], b[0]); x++) {
            const index = classes[y * width + x];
            if (index >= 0) votes[index]++;
          }
        }
        for (const index of active) if (votes[index] >= 4) this.selected.add(index);
        sync();
      };
      this.canvas.onlostpointercapture = () => {
        this.selectionBox.hidden = true;
        this.canvas.onpointermove = this.canvas.onpointerup = null;
      };
    };
    this.canvas.onkeydown = (event) => {
      if (event.key === "Escape") {
        this.selected.clear();
        sync();
      }
    };
    this.merge.onclick = () => {
      if (this.busy || this.selected.size < 2 || !current()) return;
      const [first] = this.selected;
      const merged = this.name.value.trim() || display(first);
      if (merged.length > 120 || active.some((index) => !this.selected.has(index) && display(index) === merged)) {
        this.status.textContent = "请输入不超过 120 字、且未被其他颜色使用的标签。";
        return;
      }
      const [r, g, b] = palette[first].rgb;
      const changed = new ImageData(new Uint8ClampedArray(image.data), width, height);
      const replacement = [r, g, b, 255];
      for (let i = 0; i < classes.length; i++) if (this.selected.has(classes[i])) changed.data.set(replacement, i * 4);
      const selectedColors = new Set([...this.selected].map((index) => palette[index].color));
      const existing = map.size ? [...map.entries()] : active.map((index) => [palette[index].color, display(index)]);
      const updated = Object.fromEntries(existing.filter(([color]) => !selectedColors.has(color)).map(([color, label]) => [label, color]));
      updated[merged] = palette[first].color;
      this.busy = true;
      this.merge.disabled = true;
      ctx.putImageData(changed, 0, 0);
      this.canvas.toBlob((blob) => {
        this.busy = false;
        if (!current()) return;
        if (!blob) {
          ctx.putImageData(image, 0, 0);
          sync();
          this.status.textContent = "保存 Mask 失败，请重试。";
          return;
        }
        save(new File([blob], "edited-mask.png", { type: "image/png" }), updated);
      }, "image/png");
    };
    sync();
  }
}
