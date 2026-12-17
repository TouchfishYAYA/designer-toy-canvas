"""Extract selected Mask colors and generate a standalone experimental model."""
from __future__ import annotations

from pathlib import Path
import json
import shutil
from uuid import uuid4

import numpy as np
from PIL import Image, ImageOps
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

from .pipeline_smart import HIGH_POLY_MODEL, make_client
from . import mesh_ops, exporters


def apply_part_model(workdir: Path, snapshot: dict, result: dict, *, persist: bool = True,
                     placement: dict | None = None, include_others: bool = True) -> dict:
    """Save a new assembled revision, keeping the original generated file intact."""
    target = next(r for r in snapshot["rounds"] if r["name"] == snapshot["active_round"])
    if result["round_name"] != target["name"]:
        raise ValueError("此结果属于其他分割轮次，无法替换当前场景")
    previous = next((r for r in target.get("revisions", []) if r["name"] == snapshot.get("active_revision")), None)
    source = Path(previous["assembled_glb"] if previous else target["viewer_glb"])
    parts = mesh_ops.load_parts(source)
    origins = dict((previous or {}).get("replacement_sources", {}))
    requested = set(result["part_names"])
    selected = []
    covered = set()
    for part in parts:
        members = set(origins.get(part.name, [part.name]))
        if members & requested:
            if not members <= requested:
                raise ValueError("所选部件已被组合重建，请选中整个组合后再替换")
            selected.append(part)
            covered.update(members)
    if not selected or covered != requested:
        raise ValueError("场景中的目标部件已变化，无法应用此结果")

    generated = mesh_ops.load_parts(result["model_glb"])
    mesh = mesh_ops.merged_mesh(generated)
    # Fit against the generation reference, never an already moved replacement.
    reference = result.get("alignment_reference") or {"glb": target["viewer_glb"]}
    reference_origins = reference.get("replacement_sources", {})
    reference_parts = [p for p in mesh_ops.load_parts(reference["glb"])
                       if set(reference_origins.get(p.name, [p.name])) & requested]
    if not reference_parts:
        raise ValueError("找不到生成时的参考部件，无法对齐")
    bounds = np.array([np.min([p.mesh.bounds[0] for p in reference_parts], axis=0),
                       np.max([p.mesh.bounds[1] for p in reference_parts], axis=0)])
    extent = float(np.max(mesh.extents))
    target_extent = float(np.max(bounds[1] - bounds[0]))
    if not np.isfinite(extent + target_extent) or min(extent, target_extent) <= 1e-9:
        raise ValueError("模型尺寸无效，无法自动对齐")
    center = mesh.bounds.mean(axis=0)
    placement = placement or {"offset": [0, 0, 0], "rotation": [0, 0, 0], "scale": 1}
    scale = target_extent / extent * placement["scale"]
    transform = np.eye(4)
    transform[:3, :3] = Rotation.from_euler("xyz", placement["rotation"], degrees=True).as_matrix() * scale
    target_center = bounds.mean(axis=0) + np.asarray(placement["offset"]) * target_extent
    transform[:3, 3] = target_center - transform[:3, :3] @ center
    mesh.apply_transform(transform)
    name = next((p.name for p in selected if result["part_names"][0] in origins.get(p.name, [p.name])), selected[0].name)
    replacement = mesh_ops.Part(name, mesh)
    infos = {p["name"]: p for p in (previous or target)["parts"]}
    color = infos.get(name, {}).get("color")
    if color:
        mesh_ops.apply_vertex_color(replacement, tuple(color), srgb=(previous or {}).get("palette_seed") is None)
    removed = {p.name for p in selected}
    assembled = []
    for part in parts:
        if part.name == name:
            assembled.append(replacement)
        elif part.name not in removed:
            part.color = tuple(infos[part.name]["color"]) if infos.get(part.name, {}).get("color") else None
            assembled.append(part)
    origins = {key: value for key, value in origins.items() if key not in removed}
    origins[name] = sorted(requested)

    if not persist:
        output = workdir / "super_completions" / result["id"] / "scene-preview.glb"
        output.parent.mkdir(parents=True, exist_ok=True)
        exporters.export_glb_combined(assembled if include_others else [replacement], output)
        return {"preview_glb": str(output)}

    manifest_path = workdir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    entry = next(r for r in manifest["segment_rounds"] if r["name"] == target["name"])
    revision_name = f"revision_{len(entry.get('revisions', [])) + 1:03d}"
    directory = Path(target["round_dir"]) / "revisions" / revision_name
    directory.mkdir(parents=True, exist_ok=True)
    output = directory / "assembled.glb"
    exporters.export_glb_combined(assembled, output)
    revision = {
        "name": revision_name, "task_id": result["task_id"], "part_names": result["part_names"],
        "completion_mode": "super", "palette_seed": (previous or {}).get("palette_seed"),
        "completed_glb": str(output), "assembled_glb": str(output), "rendered_image": None,
        "parts": [p.info() for p in assembled], "credits": 0,
        "local_assembly": True, "replacement_sources": origins, "super_result_id": result["id"],
        "alignment": {"scale": scale, "center": target_center.tolist(), "placement": placement,
                      "matrix": transform.tolist(), "reference_bounds": bounds.tolist()},
    }
    entry.setdefault("revisions", []).append(revision)
    manifest.update(active_round=target["name"], parts=revision["parts"], viewer_glb=str(workdir / "viewer.glb"))
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    shutil.copyfile(output, workdir / "completed.glb")
    shutil.copyfile(output, workdir / "viewer.glb")
    return revision


def extract_part_mask(round_data: dict, part_names: list[str]) -> Image.Image:
    # Always use the segmentation palette, never recolored completion vertices.
    parts = {part["name"]: part for part in round_data.get("parts", [])}
    selected = list(dict.fromkeys(part_names))
    if not selected or any(name not in parts for name in selected):
        raise ValueError("请选择有效的分割部件")
    if any(not parts[name].get("color") for name in selected):
        raise ValueError("所选部件缺少对应的 Mask 颜色，无法提取")
    colors = list(dict.fromkeys(tuple(part["color"]) for part in parts.values() if part.get("color")))
    wanted = {tuple(parts[name]["color"]) for name in selected}
    path = Path(round_data.get("mask_image") or "")
    if not path.is_file():
        raise ValueError("当前分割轮次没有可用的 Mask")
    with Image.open(path) as source:
        rgba = np.array(ImageOps.exif_transpose(source).convert("RGBA"))
    rgb = rgba[:, :, :3]
    foreground = (rgba[:, :, 3] > 0) & (np.ptp(rgb, axis=2) > 75)
    distances, indices = cKDTree(colors).query(rgb[foreground])
    selected_indices = [i for i, color in enumerate(colors) if color in wanted]
    keep = np.zeros(foreground.shape, dtype=bool)
    keep[foreground] = (distances <= 55) & np.isin(indices, selected_indices)
    for index in selected_indices:
        if not np.any((distances <= 55) & (indices == index)):
            raise ValueError("Mask 中未找到所选部件的颜色区域")
    pixels = np.full_like(rgb, 255)
    pixels[keep] = rgb[keep]
    rows, cols = np.nonzero(keep)
    crop_box = [int(cols.min()), int(rows.min()), int(cols.max()) + 1, int(rows.max()) + 1]
    cropped = Image.fromarray(pixels).crop(crop_box)
    # Center with a white margin without stretching the silhouette.
    side = max(cropped.size)
    padding = max(8, round(side * 0.1))
    canvas = Image.new("RGB", (side + 2 * padding, side + 2 * padding), "white")
    paste = [(canvas.width - cropped.width) // 2, (canvas.height - cropped.height) // 2]
    canvas.paste(cropped, tuple(paste))
    original_size = canvas.width
    canvas.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    resize = canvas.width / original_size
    # Pixel-center mapping: input_xy = source_xy * resize + translation.
    canvas.info["mask_crop"] = {
        "source_size": [rgb.shape[1], rgb.shape[0]], "crop_box": crop_box,
        "paste_offset": paste, "canvas_size_before_resize": [original_size, original_size],
        "input_size": list(canvas.size), "resize_scale": resize,
        "source_to_input": [[resize, 0, (paste[0] - crop_box[0] + .5) * resize - .5],
                            [0, resize, (paste[1] - crop_box[1] + .5) * resize - .5], [0, 0, 1]],
        "part_names": selected, "source_mask": str(path),
    }
    return canvas


VIEW_NAMES = ("front", "left", "back", "right")


def render_part_views(snapshot: dict, part_names: list[str], size: int = 512) -> dict[str, Image.Image]:
    """Orthographic Mask renders in GLB's Y-up coordinates, without scene explosion."""
    target = next(r for r in snapshot["rounds"] if r["name"] == snapshot["active_round"])
    revision = next((r for r in target.get("revisions", []) if r["name"] == snapshot.get("active_revision")), None)
    source = (revision or {}).get("assembled_glb") or target["viewer_glb"]
    origins = (revision or {}).get("replacement_sources", {})
    requested = set(part_names)
    parts = [p for p in mesh_ops.load_parts(source) if set(origins.get(p.name, [p.name])) & requested]
    if not parts:
        raise ValueError("当前场景中没有可渲染的所选部件")
    palette = {p["name"]: p.get("color") for p in target["parts"]}
    vertices = np.concatenate([p.mesh.vertices for p in parts])
    center = (vertices.min(axis=0) + vertices.max(axis=0)) / 2
    extent = float(np.ptp(vertices, axis=0).max())
    if not np.isfinite(extent) or extent <= 1e-9:
        raise ValueError("部件尺寸无效，无法生成多视图")
    scale = (size - 1) * 0.8 / extent
    # Camera positions: +Z, -X, -Z, +X. Screen right follows camera orientation.
    axes = {"front": ((1, 0, 0), (0, 0, 1)), "left": ((0, 0, 1), (-1, 0, 0)),
            "back": ((-1, 0, 0), (0, 0, -1)), "right": ((0, 0, -1), (1, 0, 0))}
    views = {}
    for view, (horizontal, depth_axis) in axes.items():
        pixels = np.full((size, size, 3), 255, dtype=np.uint8)
        depth = np.full((size, size), -np.inf)
        for part in parts:
            color = palette.get(part.name) or next((palette.get(n) for n in origins.get(part.name, []) if palette.get(n)), None) or (255, 0, 0)
            v = part.mesh.vertices - center
            projected = np.column_stack((v @ horizontal * scale + (size - 1) / 2,
                                         -v[:, 1] * scale + (size - 1) / 2, v @ depth_axis))
            for triangle in projected[part.mesh.faces]:
                a, b, c = triangle
                denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
                if abs(denominator) < 1e-10:
                    continue
                lo = np.maximum(np.floor(triangle[:, :2].min(axis=0)).astype(int), 0)
                hi = np.minimum(np.ceil(triangle[:, :2].max(axis=0)).astype(int), size - 1)
                x, y = np.meshgrid(np.arange(lo[0], hi[0] + 1), np.arange(lo[1], hi[1] + 1))
                u = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / denominator
                w = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / denominator
                t = 1 - u - w
                z = u * a[2] + w * b[2] + t * c[2]
                visible = (u >= -1e-7) & (w >= -1e-7) & (t >= -1e-7) & (z > depth[y, x])
                pixels[y[visible], x[visible]] = color
                depth[y[visible], x[visible]] = z[visible]
        views[view] = Image.fromarray(pixels)
    return views


def normalize_view_mask(image: Image.Image, reference: Image.Image) -> Image.Image:
    """Snap generated colors to the selected Mask palette plus white background."""
    palette = np.unique(np.asarray(reference.convert("RGB")).reshape(-1, 3), axis=0)
    palette = palette[np.ptp(palette, axis=1) > 75]
    if not len(palette):
        raise ValueError("所选 Mask 中没有有效颜色")
    palette = np.vstack((palette, [255, 255, 255]))
    rgba = image.convert("RGBA")
    background = Image.new("RGBA", rgba.size, "white")
    background.alpha_composite(rgba)
    rgb = background.convert("RGB")
    rgb.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
    values = np.asarray(rgb)
    _, indices = cKDTree(palette).query(values.reshape(-1, 3))
    pixels = palette[indices].reshape(values.shape).astype(np.uint8)
    if not np.any(pixels != 255):
        raise ValueError("AI 生成的视图为空，请重试")
    return Image.fromarray(pixels)


def generate_part_model(workdir: Path, image: Image.Image | None, generation: dict, progress, *,
                        view_source: str = "ai", snapshot: dict | None = None,
                        part_names: list[str] | None = None, client=None, cancel_check=None,
                        original_image: Path | None = None, prompt: str = "", review_reference=None) -> dict:
    result_id = uuid4().hex
    directory = workdir / "super_completions" / result_id
    directory.mkdir(parents=True)
    image_path = directory / "input.png"
    client = client or make_client()
    credits = 0.0
    view_task_id = None
    crop = image.info.get("mask_crop") if image is not None else None
    crop_path = directory / "crop.json"
    if crop:
        crop_path.write_text(json.dumps(crop, ensure_ascii=False, indent=2), encoding="utf-8")
    if view_source == "direct":
        if image is None:
            raise ValueError("直接 Mask 建模需要所选部件的 Mask")
        image.save(image_path)
        progress("super_complete", 8, "直接使用所选部件 Mask 建模")
        input_token = client.upload_file(image_path)
        progress("super_complete", 8, "正在提交独立模型任务")
        options = {"face_limit": generation["face_limit"]} if generation.get("face_limit") else {}
        task_id = client.image_to_model(
            input_token, model=generation.get("gen_model") or HIGH_POLY_MODEL,
            texture=False, pbr=False, **options,
        )
        task = client.wait(task_id, lambda task: progress(
            "super_complete", 8 + int(float(task.get("progress") or 0) * 0.87), "按原始 Mask 直接生成模型",
        ), cancel_check)
        credits += float(task.get("credits_consumed") or 0)
        url = (task.get("output") or {}).get("model_url")
        if not url:
            raise ValueError("直接 Mask 建模成功但没有返回模型 URL")
        progress("super_complete", 95, "下载独立模型")
        model_path = directory / "model.glb"
        client.download(url, model_path)
        result = {
            "id": result_id, "task_id": task_id, "input_image": str(image_path),
            "model_glb": str(model_path), "credits": credits,
            "view_source": view_source, "view_images": {}, "view_task_id": None,
            "mask_crop": crop, "crop_json": str(crop_path) if crop else None,
        }
        # A diagnostic failure must not discard a successfully paid-for model.
        progress("super_complete", 97, "估计投影视角并对比 Mask 轮廓")
        try:
            from .mask_projection import compare_mask_projection
            result.update(compare_mask_projection(model_path, image, directory))
        except Exception as exc:
            result["comparison_error"] = f"模型已生成，轮廓对比失败：{exc}"
        return result
    if view_source in {"ai", "original"}:
        if image is None:
            raise ValueError("AI 多视图需要所选部件的 Mask")
        reference_path = directory / "reference.png"
        image.save(reference_path)
        if view_source == "original":
            if original_image is None or review_reference is None:
                raise ValueError("原图补全需要原始参考图和确认步骤")
            progress("super_complete", 5, "正在上传原图与部件 Mask")
            references = [client.upload_file(original_image), client.upload_file(reference_path)]
            progress("super_complete", 10, "按提示词补全部件参考图")
            instruction = (
                "image[1] 是原始彩色参考图，image[2] 是仅显示目标区域的分割 Mask，"
                "请用 Mask 确认目标位置，保留原始参考图的颜色与造型。"
                "只输出这个独立部件，居中、白底、轮廓完整，无其他物件和文字。"
                f"具体要求：{prompt}"
            )
            reference_task = client.image_to_image(references, instruction, size="2K")
            edited = client.wait(reference_task, lambda task: progress(
                "super_complete", 10 + int(float(task.get("progress") or 0) * 0.15), "按原图与提示词补全部件参考图",
            ), cancel_check)
            url = client.image_output_url(edited)
            if not url:
                raise ValueError("图像补全没有返回参考图")
            credits += float(edited.get("credits_consumed") or 0)
            reference_path = directory / "reference-edited.png"
            client.download(url, reference_path)
            with Image.open(reference_path) as reference:
                reference.verify()
        progress("super_complete", 25 if view_source == "original" else 5, "正在生成正面、左侧、背面和右侧视图")
        reference_token = client.upload_file(reference_path)
        view_start = 25 if view_source == "original" else 5
        progress("super_complete", view_start, "正在提交多视图任务")
        view_task_id = client.image_to_multiview(reference_token)
        view_task = client.wait(view_task_id, lambda task: progress(
            "super_complete", view_start + int(float(task.get("progress") or 0) * (40 - view_start) / 100),
            "AI 正在生成正面、左侧、背面和右侧视图",
        ), cancel_check)
        credits += float(view_task.get("credits_consumed") or 0)
        urls = (view_task.get("output") or {}).get("generate_multiview_image") or {}
        if not all(urls.get(f"{view}_view_url") for view in VIEW_NAMES):
            raise ValueError("AI 多视图结果不完整，需要正面、左侧、背面和右侧四张图")
        views = {}
        for view in VIEW_NAMES:
            raw = directory / f"{view}_raw.png"
            client.download(urls[f"{view}_view_url"], raw)
            with Image.open(raw) as generated:
                views[view] = generated.convert("RGB") if view_source == "original" else normalize_view_mask(generated, image)
    elif view_source == "model":
        progress("super_complete", 5, "正在从当前模型渲染四个角度的 Mask")
        views = render_part_views(snapshot, part_names)
    else:
        raise ValueError("无效的多视图来源")
    paths = {}
    inputs = []
    preview = Image.new("RGB", (1024, 1024), "white")
    for i, view in enumerate(VIEW_NAMES):
        progress("super_complete", 40 + i, "正在上传多视图")
        path = directory / f"{view}.png"
        views[view].save(path)
        paths[view] = str(path)
        inputs.append({view: client.upload_file(path)})
        tile = ImageOps.contain(views[view], (512, 512))
        preview.paste(tile, ((i % 2) * 512 + (512 - tile.width) // 2, (i // 2) * 512 + (512 - tile.height) // 2))
    preview.save(image_path)
    if view_source == "original":
        review_reference(result_id)
    progress("super_complete", 45, "使用四张多视图生成模型")
    options = {"face_limit": generation["face_limit"]} if generation.get("face_limit") else {}
    task_id = client.multiview_to_model(
        inputs, model=generation.get("gen_model") or HIGH_POLY_MODEL,
        texture=False, pbr=False, **options,
    )
    task = client.wait(task_id, lambda task: progress(
        "super_complete", 45 + int(float(task.get("progress") or 0) * 0.5), "按多视图 Mask 生成独立模型",
    ), cancel_check)
    url = (task.get("output") or {}).get("model_url")
    if not url:
        raise ValueError("超级补全任务成功但没有返回模型 URL")
    progress("super_complete", 95, "下载独立模型")
    model_path = directory / "model.glb"
    client.download(url, model_path)
    return {
        "id": result_id, "task_id": task_id, "input_image": str(image_path),
        "model_glb": str(model_path), "credits": credits + float(task.get("credits_consumed") or 0),
        "view_source": view_source, "view_images": paths, "view_task_id": view_task_id,
        "mask_crop": crop, "crop_json": str(crop_path) if crop else None,
    }
