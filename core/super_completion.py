"""Extract original-image pixels through the selected Mask and generate a part model."""
from __future__ import annotations

from pathlib import Path
import json
import shutil
from uuid import uuid4

import numpy as np
from PIL import Image, ImageOps, ImageDraw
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
    placement = placement or {"offset": [0, 0, 0], "rotation": [0, 0, 0], "scale": 1}
    if result.get("view_source") == "original":
        from .part_alignment import resolve_alignment
        automatic = resolve_alignment(workdir, result, reference, generated, reference_parts)
        base_transform = np.asarray(automatic["matrix"])
        bounds = np.asarray(automatic["reference_bounds"])
        target_extent = automatic["reference_extent"]
    else:
        # Preserve legacy result placement; new original-image results use surface fitting.
        base_transform = np.eye(4)
        base_transform[:3, :3] *= target_extent / extent
        base_transform[:3, 3] = bounds.mean(axis=0) - base_transform[:3, :3] @ mesh.bounds.mean(axis=0)
        automatic = {"method": "legacy_bounds", "matrix": base_transform.tolist(), "exact_transform": False}
    # User adjustments compose AFTER the automatic transform, around the fixed
    # original reference center. Never normalize or re-fit an applied revision.
    pivot = bounds.mean(axis=0)
    adjustment = np.eye(4)
    adjustment[:3, :3] = Rotation.from_euler("xyz", placement["rotation"], degrees=True).as_matrix() * placement["scale"]
    target_center = pivot + np.asarray(placement["offset"]) * target_extent
    adjustment[:3, 3] = target_center - adjustment[:3, :3] @ pivot
    transform = adjustment @ base_transform
    scale = float(np.cbrt(np.linalg.det(transform[:3, :3])))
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
        return {"preview_glb": str(output), "auto_alignment": automatic}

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
                      "matrix": transform.tolist(), "inverse_matrix": np.linalg.inv(transform).tolist(),
                      "automatic": automatic, "reference_bounds": bounds.tolist()},
    }
    entry.setdefault("revisions", []).append(revision)
    if previous and "dovetail_cuts" in previous:
        revision["dovetail_cuts"] = [c for c in previous["dovetail_cuts"] if not {c["a"], c["b"]} & removed]
        revision["dovetail_sources"] = {k: v for k, v in previous.get("dovetail_sources", {}).items() if k not in removed}
    manifest.update(active_round=target["name"], parts=revision["parts"], viewer_glb=str(workdir / "viewer.glb"))
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    shutil.copyfile(output, workdir / "completed.glb")
    shutil.copyfile(output, workdir / "viewer.glb")
    return revision


def extract_part_image(round_data: dict, part_names: list[str], image_path: str | Path | None) -> Image.Image:
    if not image_path or not Path(image_path).is_file():
        raise ValueError("项目缺少上传原图，无法提取部件原图")
    with Image.open(image_path) as source:
        original = ImageOps.exif_transpose(source).convert("RGBA")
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
    mask_size = [rgb.shape[1], rgb.shape[0]]
    if abs((mask_size[0] / mask_size[1]) / (original.width / original.height) - 1) > .02:
        raise ValueError("Mask 与原图宽高比例不一致，不能直接对应像素；请从原图重新生成 Mask")
    keep = np.asarray(Image.fromarray(keep).resize(original.size, Image.Resampling.NEAREST)).copy()
    keep &= np.asarray(original)[:, :, 3] > 0
    if not np.any(keep):
        raise ValueError("所选 Mask 区域在原图中没有可用像素")
    background = Image.new("RGBA", original.size, "white")
    background.alpha_composite(original)
    rgb = np.asarray(background.convert("RGB"))
    pixels = np.full_like(rgb, 255)
    pixels[keep] = rgb[keep]
    rows, cols = np.nonzero(keep)
    crop_box = [int(cols.min()), int(rows.min()), int(cols.max()) + 1, int(rows.max()) + 1]
    cropped = Image.fromarray(pixels).crop(crop_box)
    silhouette = np.full_like(rgb, 255)
    silhouette[keep] = (255, 0, 0)
    silhouette = Image.fromarray(silhouette).crop(crop_box)
    # Center with a white margin without stretching the silhouette.
    side = max(cropped.size)
    padding = max(8, round(side * 0.1))
    canvas = Image.new("RGB", (side + 2 * padding, side + 2 * padding), "white")
    paste = [(canvas.width - cropped.width) // 2, (canvas.height - cropped.height) // 2]
    canvas.paste(cropped, tuple(paste))
    reference = Image.new("RGB", canvas.size, "white")
    reference.paste(silhouette, tuple(paste))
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
        "source_image": str(image_path), "mask_size": mask_size,
    }
    crop = canvas.info["mask_crop"]
    crop["input_to_source"] = np.linalg.inv(np.asarray(crop["source_to_input"])).tolist()
    sx, sy = original.width / mask_size[0], original.height / mask_size[1]
    crop["mask_to_source"] = [[sx, 0, (sx - 1) / 2], [0, sy, (sy - 1) / 2], [0, 0, 1]]
    crop["mask_to_input"] = (np.asarray(crop["source_to_input"]) @ np.asarray(crop["mask_to_source"])).tolist()
    reference = reference.resize(canvas.size, Image.Resampling.NEAREST)
    reference.info["mask_crop"] = canvas.info["mask_crop"]
    canvas.info["selection_mask"] = reference
    return canvas


def input_alignment_artifacts(workdir: Path, result: dict) -> dict:
    """Show actual saved API pixels on the original canvas, including old results."""
    crop = result.get("mask_crop") or {}
    if not crop.get("source_to_input") or not crop.get("source_image"):
        raise ValueError("此历史结果没有原图裁剪坐标记录")
    directory = workdir / "super_completions" / result["id"]
    directory.mkdir(parents=True, exist_ok=True)
    with Image.open(crop["source_image"]) as source:
        rgba = ImageOps.exif_transpose(source).convert("RGBA")
        background = Image.new("RGBA", rgba.size, "white")
        background.alpha_composite(rgba)
        original = background.convert("RGB")
    with Image.open(result["input_image"]) as source:
        submitted = source.convert("RGB")
    matrix = np.asarray(crop["source_to_input"], dtype=float)
    # Pillow's affine operates on pixel-edge coordinates, while the saved matrix
    # uses pixel-center coordinates. Convert explicitly before resampling.
    affine = matrix.copy()
    affine[:2, 2] += .5 - matrix[:2, :2] @ np.array([.5, .5])
    restored = submitted.transform(original.size, Image.Transform.AFFINE,
                                   tuple(affine[:2].reshape(-1)), Image.Resampling.NEAREST, fillcolor="white")
    with Image.open(crop["source_mask"]) as mask:
        mask = ImageOps.exif_transpose(mask).convert("RGB").resize(original.size, Image.Resampling.NEAREST)
    mask_pixels = np.asarray(mask)
    colored = np.ptp(mask_pixels, axis=2) > 75
    overlay = np.asarray(original).copy()
    overlay[colored] = np.rint(.65 * overlay[colored] + .35 * mask_pixels[colored]).astype(np.uint8)
    overlay = Image.fromarray(overlay)
    ImageDraw.Draw(overlay).rectangle(crop["crop_box"], outline=(255, 120, 0), width=2)
    # The first three panels have identical size and coordinate origin.
    width, height = original.size
    panel = Image.new("RGB", (width * 4, height + 32), "white")
    draw = ImageDraw.Draw(panel)
    for i, (label, im) in enumerate((("Original", original), ("Mask overlay + crop box", overlay),
                                    ("API input restored to original", restored), ("Actual cropped API input", submitted))):
        draw.text((i * width + 6, 8), label, fill="black")
        im = im.copy()
        im.thumbnail((width, height))
        panel.paste(im, (i * width, 32))
    audit = directory / "input-alignment.png"
    restored_path = directory / "input-original-canvas.png"
    report_path = directory / "input-transform.json"
    panel.save(audit)
    restored.save(restored_path)
    report = {**crop, "input_to_source": np.linalg.inv(matrix).tolist(),
              "note": "二维矩阵只还原裁剪、居中和缩放；三维模型需另行估计相对原场景的相似变换。"}
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"input_alignment_image": str(audit), "input_original_canvas": str(restored_path),
            "input_transform_json": str(report_path)}


def generate_part_model(workdir: Path, image: Image.Image, generation: dict, progress, *, client=None) -> dict:
    """Use only the original-image cutout as Tripo image-to-model input."""
    crop = image.info.get("mask_crop")
    if not crop or not crop.get("source_image"):
        raise ValueError("超级补全需要按 Mask 提取的部件原图")
    result_id = uuid4().hex
    directory = workdir / "super_completions" / result_id
    directory.mkdir(parents=True)
    image_path = directory / "input.png"
    image.save(image_path)
    crop_path = directory / "crop.json"
    crop_path.write_text(json.dumps(crop, ensure_ascii=False, indent=2), encoding="utf-8")
    client = client or make_client()
    progress("super_complete", 8, "上传按 Mask 提取的部件原图")
    input_token = client.upload_file(image_path)
    options = {"face_limit": generation["face_limit"]} if generation.get("face_limit") else {}
    task_id = client.image_to_model(
        input_token, model=generation.get("gen_model") or HIGH_POLY_MODEL,
        texture=False, pbr=False, **options,
    )
    task = client.wait(task_id, lambda task: progress(
        "super_complete", 8 + int(float(task.get("progress") or 0) * 0.87), "Tripo 正在根据部件原图生成模型",
    ))
    url = (task.get("output") or {}).get("model_url")
    if not url:
        raise ValueError("部件原图建模成功但没有返回模型 URL")
    progress("super_complete", 95, "下载独立模型")
    model_path = directory / "model.glb"
    client.download(url, model_path)
    result = {
        "id": result_id, "task_id": task_id, "input_image": str(image_path),
        "model_glb": str(model_path), "credits": float(task.get("credits_consumed") or 0),
        "view_source": "original", "source_image": crop["source_image"],
        "mask_crop": crop, "crop_json": str(crop_path),
    }
    try:
        result.update(input_alignment_artifacts(workdir, result))
    except (ValueError, OSError) as exc:
        result["input_alignment_error"] = str(exc)
    # Compare against the selection silhouette, never colors/textures of the original.
    reference = image.info.get("selection_mask")
    if reference is not None:
        progress("super_complete", 97, "对比所选部件的 Mask 轮廓")
        try:
            from .mask_projection import compare_mask_projection
            result.update(compare_mask_projection(model_path, reference, directory))
        except Exception as exc:
            result["comparison_error"] = f"模型已生成，轮廓对比失败：{exc}"
    return result
