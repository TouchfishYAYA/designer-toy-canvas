"""Deterministic similarity fitting to the original selected 3D surfaces.

Image-to-model normalizes an independently generated object. A 2D crop inverse
cannot recover its depth or pose; fit those to the saved scene reference instead.
"""
from __future__ import annotations

from pathlib import Path
import hashlib
import json

import numpy as np
import trimesh
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

from . import mesh_ops


VERSION = 1


def _reference_surface(parts):
    """Ignore tiny disconnected islands only for fitting, without editing meshes."""
    surfaces = []
    discarded = 0.0
    total = 0.0
    for part in parts:
        mesh = part.mesh.copy()
        mesh.merge_vertices()
        components = trimesh.graph.connected_components(
            mesh.face_adjacency, nodes=np.arange(len(mesh.faces)), min_len=1, engine="scipy",
        )
        areas = np.array([mesh.area_faces[component].sum() for component in components])
        if not len(areas) or not np.isfinite(areas).all() or areas.max() <= 0:
            raise ValueError("部件表面无效，无法估计对齐")
        # Per-part threshold preserves small intentionally selected parts.
        indices = np.concatenate([c for c, a in zip(components, areas) if a >= areas.max() * .01])
        total += mesh.area
        discarded += mesh.area - mesh.area_faces[indices].sum()
        surface = trimesh.Trimesh(mesh.vertices, mesh.faces[indices], process=False)
        surface.remove_unreferenced_vertices()
        surfaces.append(surface)
    if not surfaces:
        raise ValueError("没有可用于对齐的部件表面")
    return trimesh.util.concatenate(surfaces), float(discarded / max(total, 1e-12))


def _sample(mesh, count=3000):
    rng = np.random.default_rng(42)
    indices = rng.choice(len(mesh.faces), size=count, p=mesh.area_faces / mesh.area)
    uv = rng.random((count, 2))
    flipped = uv.sum(axis=1) > 1
    uv[flipped] = 1 - uv[flipped]
    triangles = mesh.triangles[indices]
    return (triangles[:, 0] + uv[:, :1] * (triangles[:, 1] - triangles[:, 0])
            + uv[:, 1:] * (triangles[:, 2] - triangles[:, 0]))


def _similarity(source, target):
    a, b = source.mean(axis=0), target.mean(axis=0)
    x, y = source - a, target - b
    u, singular, vt = np.linalg.svd(x.T @ y)
    signs = np.ones(3)
    signs[-1] = np.linalg.det(vt.T @ u.T)
    rotation = vt.T @ np.diag(signs) @ u.T
    scale = float((singular * signs).sum() / max(np.square(x).sum(), 1e-12))
    return scale, rotation, b - scale * rotation @ a


def estimate_alignment(generated_parts, reference_parts) -> dict:
    source, source_discarded = _reference_surface(generated_parts)
    target, target_discarded = _reference_surface(reference_parts)
    extent = float(np.max(target.extents))
    source_extent = float(np.max(source.extents))
    if min(extent, source_extent) <= 1e-9:
        raise ValueError("模型尺寸无效，无法估计对齐")
    x, y = _sample(source), _sample(target)
    tree = cKDTree(y)
    initial_scale = extent / source_extent
    candidates = []
    # Tripo is Y-up; search all upright yaw quadrants, refine pitch/roll as well.
    for yaw in (0, 90, 180, 270):
        rotation = Rotation.from_euler("y", yaw, degrees=True).as_matrix()
        scale = initial_scale
        translation = target.bounds.mean(axis=0) - scale * rotation @ source.bounds.mean(axis=0)
        for _ in range(60):
            placed = x @ (scale * rotation).T + translation
            distances, indices = tree.query(placed)
            reverse_distances, reverse_indices = cKDTree(placed).query(y)
            keep = distances <= np.quantile(distances, .85)
            reverse_keep = reverse_distances <= np.quantile(reverse_distances, .85)
            next_scale, next_rotation, next_translation = _similarity(
                np.concatenate([x[keep], x[reverse_indices[reverse_keep]]]),
                np.concatenate([y[indices[keep]], y[reverse_keep]]),
            )
            if not .25 * initial_scale <= next_scale <= 4 * initial_scale:
                break
            scale, rotation, translation = next_scale, next_rotation, next_translation
        placed = x @ (scale * rotation).T + translation
        distances = tree.query(placed)[0]
        reverse_distances = cKDTree(placed).query(y)[0]
        score = float((np.mean(np.sort(distances)[:2700] ** 2)
                       + np.mean(np.sort(reverse_distances)[:2700] ** 2)) / 2)
        matrix = np.eye(4)
        matrix[:3, :3] = scale * rotation
        matrix[:3, 3] = translation
        candidates.append((score, matrix, yaw))
    best = min(candidates, key=lambda item: item[0])
    # Near-symmetric shapes cannot establish yaw reliably; retain the input pose
    # when its fit is effectively tied with another orientation.
    if candidates[0][0] <= best[0] * 1.05 + extent ** 2 * 1e-6:
        best = candidates[0]
    score, matrix, yaw = best
    scale = float(np.cbrt(np.linalg.det(matrix[:3, :3])))
    relative_rmse = float(np.sqrt(score) / extent)
    return {
        "method": "trimmed_surface_similarity", "version": VERSION,
        "exact_transform": False,
        "note": "独立图生模型的缩放、旋转和平移由原场景部件表面估计；不是 API 返回的精确逆变换。",
        "matrix": matrix.tolist(), "inverse_matrix": np.linalg.inv(matrix).tolist(),
        "scale": scale, "rotation_xyz_degrees": Rotation.from_matrix(matrix[:3, :3] / scale).as_euler("xyz", degrees=True).tolist(),
        "translation": matrix[:3, 3].tolist(), "initial_yaw_degrees": yaw,
        "reference_bounds": target.bounds.tolist(),
        "reference_center": target.bounds.mean(axis=0).tolist(), "reference_extent": extent,
        "trimmed_rmse": float(np.sqrt(score)), "relative_rmse": relative_rmse,
        "reference_discarded_area_fraction": target_discarded,
        "generated_discarded_area_fraction": source_discarded,
        "warning": "新旧部件形状差异较大，请检查预览并微调" if relative_rmse > .06 else None,
    }


def resolve_alignment(workdir: Path, result: dict, reference: dict, generated_parts, reference_parts) -> dict:
    """Cache against immutable source geometry, never a transformed replacement."""
    paths = [Path(result["model_glb"]), Path(reference["glb"])]
    identity = {"version": VERSION, "files": [(str(p.resolve()), p.stat().st_size, p.stat().st_mtime_ns) for p in paths],
                "parts": sorted(result["part_names"]), "origins": reference.get("replacement_sources", {})}
    signature = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
    path = workdir / "super_completions" / result["id"] / "alignment.json"
    if path.is_file():
        try:
            saved = json.loads(path.read_text(encoding="utf-8"))
            if saved.get("signature") == signature:
                return saved
        except (ValueError, OSError):
            pass
    report = estimate_alignment(generated_parts, reference_parts)
    report["signature"] = signature
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".json.tmp")
    temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    temporary.replace(path)
    return report
