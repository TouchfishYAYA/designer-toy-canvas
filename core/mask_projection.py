"""Estimate an orthographic silhouette match; this is NOT recovered scene alignment."""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy.spatial.transform import Rotation

from . import mesh_ops


def _render(vertices, faces, parameters, target_bounds, size):
    # XYZ Euler degrees, relative scale, and pixel translations.
    rotated = vertices @ Rotation.from_euler("xyz", parameters[:3], degrees=True).as_matrix().T
    points = rotated[:, :2] * [1, -1]
    lower, upper = points.min(axis=0), points.max(axis=0)
    span = upper - lower
    if np.min(span) < 1e-10:
        return np.zeros((size, size), dtype=bool), None
    lo, hi = target_bounds
    scale = min((hi - lo + 1) / span) * parameters[3]
    center = (lo + hi) / 2 + parameters[4:6]
    xy = (points - (lower + upper) / 2) * scale + center
    canvas = Image.new("1", (size, size))
    draw = ImageDraw.Draw(canvas)
    for triangle in xy[faces]:
        draw.polygon([tuple(p) for p in triangle], fill=1)
    mapping = {"scale": float(scale), "translation": (center - (lower + upper) / 2 * scale).tolist()}
    return np.asarray(canvas, dtype=bool), mapping


def _iou(a, b):
    return float(np.count_nonzero(a & b) / max(1, np.count_nonzero(a | b)))


def compare_mask_projection(model_path: Path, reference: Image.Image, directory: Path, size: int = 192) -> dict:
    """Search upright yaw/pitch, then refine pose and 2D fit. No API calls or mesh edits."""
    mesh = mesh_ops.merged_mesh(mesh_ops.load_parts(model_path))
    vertices = np.asarray(mesh.vertices)
    vertices = vertices - mesh.bounds.mean(axis=0)
    extent = float(mesh.extents.max())
    if not np.isfinite(vertices).all() or extent < 1e-9:
        raise ValueError("模型几何无效，无法比较轮廓")
    vertices = vertices / extent
    rgb = np.asarray(reference.convert("RGB").resize((size, size), Image.Resampling.NEAREST))
    target = np.ptp(rgb, axis=2) > 75
    y, x = np.nonzero(target)
    if not len(x):
        raise ValueError("输入 Mask 为空")
    bounds = (np.array([x.min(), y.min()]), np.array([x.max(), y.max()]))
    best = None
    best_score = -1
    evaluations = 0

    def evaluate(parameters):
        nonlocal evaluations
        silhouette, _ = _render(vertices, mesh.faces, parameters, bounds, size)
        evaluations += 1
        return _iou(target, silhouette)

    # Search all yaw quadrants; never assume the GLB's +Z side is the input view.
    for pitch in (-40, -20, 0, 20, 40):
        for yaw in range(0, 360, 30):
            candidate = np.array([pitch, yaw, 0, 1., 0, 0], dtype=float)
            score = evaluate(candidate)
            if score > best_score:
                best, best_score = candidate, score
    initial_score = best_score
    # A bounded coordinate search: uniform scale only, no silhouette warping.
    for angle_step, scale_step, pixel_step in ((10, .05, 3), (3, .02, 1), (1, .01, .5)):
        for _ in range(2):
            improved = False
            for axis, step in enumerate((angle_step, angle_step, angle_step, scale_step, pixel_step, pixel_step)):
                start = best.copy()
                for direction in (-1, 1):
                    candidate = start.copy()
                    candidate[axis] += direction * step
                    score = evaluate(candidate)
                    if score > best_score:
                        best, best_score = candidate, score
                        improved = True
            if not improved:
                break
    silhouette, mapping = _render(vertices, mesh.faces, best, bounds, size)
    overlay = np.full((size, size, 3), 255, dtype=np.uint8)
    overlay[target & ~silhouette] = (255, 92, 92)
    overlay[silhouette & ~target] = (60, 150, 255)
    overlay[target & silhouette] = (75, 190, 125)
    overlay_path = directory / "comparison.png"
    Image.fromarray(overlay).resize((768, 768), Image.Resampling.NEAREST).save(overlay_path)
    silhouette_path = directory / "projected-silhouette.png"
    Image.fromarray(np.uint8(silhouette) * 255).save(silhouette_path)

    crop = reference.info.get("mask_crop")
    source_overlay_path = None
    if crop:
        # Restore the overlay to the original Mask canvas using saved crop geometry.
        full_input = Image.fromarray(overlay).resize(tuple(crop["input_size"]), Image.Resampling.NEAREST)
        matrix = np.asarray(crop["source_to_input"], dtype=float)
        restored = full_input.transform(tuple(crop["source_size"]), Image.Transform.AFFINE,
                                       tuple(matrix[:2].reshape(-1)), Image.Resampling.NEAREST,
                                       fillcolor="white")
        source_overlay_path = directory / "comparison-original-canvas.png"
        restored.save(source_overlay_path)
    report = {
        "method": "estimated_orthographic_silhouette", "camera_known": False,
        "note": "估计正交视角；非原始相机，重合度只描述二维轮廓，不证明三维形状或场景位置正确。",
        "iou": best_score, "coarse_iou": initial_score, "resolution": size,
        "rotation_xyz_degrees": best[:3].tolist(), "relative_scale": float(best[3]),
        "offset_pixels": best[4:6].tolist(), "projection": mapping,
        "mesh_center": mesh.bounds.mean(axis=0).tolist(), "mesh_extent": extent,
        "evaluations": evaluations,
        "legend": {"red": "仅原始 Mask", "blue": "仅模型投影", "green": "重合区域"},
    }
    report_path = directory / "comparison.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    return {"comparison": report, "comparison_image": str(overlay_path),
            "comparison_json": str(report_path),
            "comparison_source_image": str(source_overlay_path) if source_overlay_path else None}
