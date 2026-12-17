type ImageFieldOptions = {
  label: string;
  optional: boolean;
  file?: File;
  disabled: boolean;
  onChange(file?: File): void;
};

export function createImageField({ label, optional, file, disabled, onChange }: ImageFieldOptions): HTMLElement {
  const field = document.createElement("div");
  field.className = "workflow-upload";
  field.innerHTML = `
    <div class="workflow-upload-label"><span></span></div>
    <div class="workflow-upload-box">
      <input type="file" accept=".png,.jpg,.jpeg,.webp" hidden>
      <button type="button" class="workflow-upload-pick">
        <span class="workflow-upload-prompt">
          <svg aria-hidden="true" viewBox="0 0 32 32" fill="none" stroke="currentColor"
               stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M18 6H7a4 4 0 0 0-4 4v14a4 4 0 0 0 4 4h17a4 4 0 0 0 4-4V14"/>
            <circle cx="10.5" cy="13" r="2.2"/>
            <path d="m4 25 6-5a2 2 0 0 1 2.7 0l2.4 2 5.2-5.1a2 2 0 0 1 2.8 0L28 22M25 3v8m-4-4h8"/>
          </svg>
          <span><b>点击上传</b> 或拖入图片</span>
          <small>JPG · PNG · WebP</small>
        </span>
        <span class="workflow-upload-replace" aria-hidden="true">更换图片</span>
        <span class="workflow-upload-drop" aria-hidden="true">松开以上传</span>
      </button>
      <button type="button" class="workflow-upload-clear" hidden>
        <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor"
             stroke-width="1.7" stroke-linecap="round"><path d="m4 4 8 8M4 12l8-8"/></svg>
      </button>
    </div>
    <div class="workflow-upload-info" hidden><span></span><small></small></div>
    <div class="workflow-upload-error" role="alert"></div>`;

  const heading = field.querySelector<HTMLElement>(".workflow-upload-label")!;
  heading.querySelector("span")!.textContent = label;
  if (optional) heading.append(Object.assign(document.createElement("small"), { textContent: "可选" }));
  const box = field.querySelector<HTMLElement>(".workflow-upload-box")!;
  const input = box.querySelector("input")!;
  const pick = box.querySelector<HTMLButtonElement>(".workflow-upload-pick")!;
  const clear = box.querySelector<HTMLButtonElement>(".workflow-upload-clear")!;
  const info = field.querySelector<HTMLElement>(".workflow-upload-info")!;
  const error = field.querySelector<HTMLElement>(".workflow-upload-error")!;
  pick.disabled = clear.disabled = input.disabled = disabled;
  clear.title = `移除${label}`;
  clear.setAttribute("aria-label", clear.title);
  input.setAttribute("aria-label", label);

  function display(current?: File, image?: HTMLImageElement): void {
    pick.querySelector("img")?.remove();
    if (image) pick.prepend(image);
    pick.classList.toggle("has-image", Boolean(current));
    pick.setAttribute("aria-label", current ? `更换${label}，当前为 ${current.name}` : `上传${label}`);
    clear.hidden = info.hidden = !current;
    if (!current) return;
    const name = info.querySelector("span")!;
    name.textContent = name.title = current.name;
    info.querySelector("small")!.textContent = current.size >= 1024 ** 2
      ? `${(current.size / 1024 ** 2).toFixed(1)} MB` : `${Math.ceil(current.size / 1024)} KB`;
  }

  // Decode before replacing a valid selection. A slower, earlier drop must not win.
  let version = 0;
  async function preview(next: File, initial = false): Promise<void> {
    const request = ++version;
    error.textContent = "";
    if (!/\.(png|jpe?g|webp)$/i.test(next.name)) {
      error.textContent = "请选择 JPG、PNG 或 WebP 图片";
      return;
    }
    const image = new Image();
    image.alt = `${label}预览`;
    image.draggable = false;
    const url = URL.createObjectURL(next);
    image.src = url;
    try {
      await image.decode();
    } catch {
      if (version === request) error.textContent = "图片无法读取，请换一张";
      return;
    } finally {
      URL.revokeObjectURL(url);
    }
    if (request !== version || !field.isConnected) return;
    display(next, image);
    if (!initial) onChange(next);
  }

  pick.onclick = () => input.click();
  input.onchange = () => {
    const next = input.files?.[0];
    input.value = "";
    if (next) void preview(next);
  };
  clear.onclick = () => {
    version++;
    error.textContent = "";
    display();
    onChange();
    pick.focus({ preventScroll: true });
  };
  box.ondragenter = box.ondragover = event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = disabled ? "none" : "copy";
    if (!disabled) box.classList.add("dragging");
  };
  box.ondragleave = event => {
    if (!(event.relatedTarget instanceof Node && box.contains(event.relatedTarget))) box.classList.remove("dragging");
  };
  box.ondrop = event => {
    event.preventDefault();
    box.classList.remove("dragging");
    if (disabled) return;
    const files = event.dataTransfer?.files;
    if (files?.length === 1) void preview(files[0]);
    else if (files?.length) {
      version++;
      error.textContent = "每次请拖入一张图片";
    }
  };
  display(file);
  if (file) void preview(file, true);
  return field;
}
