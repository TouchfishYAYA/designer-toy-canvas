"""Conservative local repair candidates; never overwrite confirmed geometry."""
from __future__ import annotations

import itertools
import json
from pathlib import Path

import manifold3d as mf
import numpy as np
import trimesh
from pymeshfix import _meshfix

from . import mesh_ops, exporters
from .errors import PipelineCancelled


def save_json(path, value):
    Path(path).write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def stats(mesh):
    counts = np.bincount(mesh.edges_unique_inverse)
    return {"faces": len(mesh.faces), "vertices": len(mesh.vertices),
            "boundary_edges": int((counts == 1).sum()), "nonmanifold_edges": int((counts > 2).sum()),
            "watertight": bool(mesh.is_watertight), "components": len(mesh.split(only_watertight=False))}


def solid(mesh):
    result = mf.Manifold(mf.Mesh(np.asarray(mesh.vertices, dtype=np.float32),
                                 np.asarray(mesh.faces, dtype=np.uint32)))
    if result.status() != mf.Error.NoError or result.is_empty():
        raise ValueError("修复候选无法构成有效实体")
    return result


def repair_part(source):
    mesh = source.copy()
    mesh.merge_vertices()
    before = stats(mesh)
    extent = max(float(np.linalg.norm(mesh.extents)), 1e-9)
    counts = np.bincount(mesh.edges_unique_inverse)
    boundary = mesh.edges_unique[counts == 1]
    opening = float(np.linalg.norm(np.ptp(mesh.vertices[np.unique(boundary)], axis=0))) / extent if len(boundary) else 0.
    repaired = []
    for component in mesh.split(only_watertight=False):
        if len(component.faces) < 4:
            raise ValueError("存在少于四面的独立碎片，请先调整分件；未自动删除碎片")
        if component.is_volume:
            candidate = component.copy()
        else:
            vertices, faces = _meshfix.clean_from_arrays(
                np.ascontiguousarray(component.vertices, dtype=np.float64),
                np.ascontiguousarray(component.faces, dtype=np.int32), verbose=False,
                joincomp=False, remove_smallest_components=False)
            candidate = trimesh.Trimesh(vertices, faces, process=False)
            candidate.fix_normals(multibody=True)
        if not len(candidate.faces) or not candidate.is_volume:
            raise ValueError("补洞后仍未形成封闭且朝外的实体")
        solid(candidate)
        repaired.append(candidate)
    candidate = trimesh.util.concatenate(repaired)
    issues = []
    if len(repaired) != 1:
        issues.append("部件包含多个不相接的实体，需要确认分组或连接方式")
    if opening > .18:
        issues.append("存在结构性缺失：封口不能代替缺失形状重建，需要人工修形")
    # Deterministic original-surface samples; report relative to this part's size.
    indices = np.linspace(0, len(mesh.faces)-1, min(2000, len(mesh.faces)), dtype=int)
    samples = mesh.triangles_center[indices]
    distances = trimesh.proximity.closest_point(candidate, samples)[1]
    deviation = float(np.quantile(distances, .95)) / extent
    if deviation > .01:
        issues.append("原表面偏移超过部件尺寸的 1%，需检查外形")
    return candidate, {"before": before, "after": stats(candidate), "opening_extent_ratio": opening,
                       "surface_p95_ratio": deviation, "issues": issues,
                       "status": "needs_attention" if issues else "checked"}


def reference_prompt(descriptors):
    """Keep the image generation prompt within Tripo's 1800-character limit.

    Full mesh measurements are sent to the geometry planner separately.
    """
    prompt = ("Use case: precise-object-edit. This is a 3D toy completion reference sheet. "
        "The first panel is the ORIGINAL WHOLE P2 MODEL: preserve it exactly as the identity and pose reference. "
        "Other panels show the actual separated parts in three orthographic views each. "
        "Keep every panel, label, camera, scale, position, existing surface, face, hairstyle and hand pose unchanged. "
        "Complete only missing back/internal regions so each part forms a coherent solid. "
        "Use original teal for existing surfaces, GOLD for newly completed regions. "
        "Head: round missing cranium; hair: internal surface; sleeves/hands: close cut ends following sections; "
        "phone: retain original size and pose; clothes/cushion: fill hidden openings without new decoration. "
        "Never insert the whole body into an isolated part panel or join left and right hands. "
        "This image will guide local geometry reconstruction, not be regenerated through Tripo. "
        "Part roles: ")
    for descriptor in descriptors:
        role = f"{descriptor['name']}: {descriptor['label'][:80]}; "
        if len((prompt + role).encode('utf-8')) > 1600:
            break
        prompt += role
    return prompt.rstrip(' ;')


def run_repair(source, directory, progress=lambda *args: None, cancelled=lambda: False, reference=None,
               *, planner=None, labels=None, baseline=None):
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    parts = mesh_ops.load_parts(source)
    reports, candidates, solids = [], [], {}

    def check():
        if cancelled():
            raise PipelineCancelled("保形修复已停止")

    plans = None
    if reference:
        from .reference_reconstruction import describe, validate_plan, VERSION
        from .repair_render import completion_sheet
        check()
        progress('repair', 2, '分析部件缺口，生成固定视角补全输入')
        descriptors = describe(parts, labels or {})
        save_json(directory/'measurements.json', descriptors)
        baseline_mesh = trimesh.util.concatenate([p.mesh for p in mesh_ops.load_parts(baseline)]) if baseline else trimesh.util.concatenate([p.mesh for p in parts])
        sheet_path = directory/'reference_input.png'
        if not sheet_path.exists():
            sheet, cameras = completion_sheet(parts, descriptors, baseline_mesh)
            sheet.save(sheet_path)
            save_json(directory/'reference_cameras.json', cameras)
        prompt = reference_prompt(descriptors)
        (directory/'reference_prompt.txt').write_text(prompt, encoding='utf-8')
        if not (directory/'reference.png').exists():
            progress('repair', 6, '第 3 步：生成保留原造型的多视图补全参考')
            data, usage = reference(sheet_path, prompt)
            (directory/'reference.png').write_bytes(data)
            save_json(directory/'reference_usage.json', usage)
        check()
        plan_path = directory/'geometry_plan.json'
        if not plan_path.exists():
            if planner is None:
                raise ValueError('缺少参考图几何方案解释器，未执行无参考补洞')
            progress('repair', 18, '第 4 步：结合补全图和原缺口，确定曲面参数')
            raw = planner(sheet_path, directory/'reference.png', descriptors)
            validate_plan(raw, descriptors)
            save_json(plan_path, {**raw, 'version': VERSION})
        raw = json.loads(plan_path.read_text(encoding='utf-8'))
        if raw.get('version') != VERSION:
            raise ValueError('修形算法版本已变化，请创建新修复以避免混用检查点')
        plans = validate_plan(raw, descriptors)

    for index, part in enumerate(parts):
        check()
        progress("repair", 25 + int(35*index/len(parts)), f"重建部件 {index+1}/{len(parts)} 的缺失曲面")
        folder = directory/f"part_{index:03d}"
        folder.mkdir(exist_ok=True)
        report_path, mesh_path = folder/"report.json", folder/"candidate.ply"
        try:
            if report_path.exists() and mesh_path.exists():
                row = json.loads(report_path.read_text(encoding="utf-8"))
                candidate = trimesh.load(mesh_path, process=False)
            else:
                if plans is not None:
                    from .reference_reconstruction import reconstruct
                    candidate, row = reconstruct(part.mesh, plans[part.name])
                else:
                    candidate, row = repair_part(part.mesh)
                candidate.export(mesh_path)
                save_json(report_path, row)
            item = mesh_ops.Part(part.name, candidate)
            # Keep the original display color in GLB's linear vertex-color space.
            color = tuple(int(c) for c in part.mesh.visual.to_color().vertex_colors[0][:3]) if part.mesh.visual.kind == "texture" else tuple(int(c) for c in part.mesh.visual.vertex_colors[0][:3])
            mesh_ops.apply_vertex_color(item, color)
            solids[part.name] = solid(candidate)
            candidates.append(item)
            row = {**row, "name": part.name}
        except Exception as exc:
            row = {"name": part.name, "status": "failed", "issues": [str(exc)],
                   "plan": plans.get(part.name) if plans else None}
        reports.append(row)
        save_json(directory/"parts.json", reports)

    check()
    paired_head = False
    if candidates:
        from .round_head import repair_named_pair
        progress('repair', 60, '拟合圆润后脑，并生成与完整头部匹配的头发内腔')
        paired_head = repair_named_pair(candidates, {p.name: p.mesh for p in parts}, reports, labels or {})
        for item in candidates:
            original = next(p for p in parts if p.name == item.name)
            color = tuple(int(c) for c in original.mesh.visual.to_color().vertex_colors[0][:3]) if original.mesh.visual.kind == 'texture' else tuple(int(c) for c in original.mesh.visual.vertex_colors[0][:3])
            mesh_ops.apply_vertex_color(item, color)
            solids[item.name] = solid(item.mesh)
        save_json(directory/'parts.json', reports)
    if candidates:
        exporters.export_glb_combined(candidates, directory/"candidate.glb")
    extent = max(float(np.linalg.norm(trimesh.util.concatenate([p.mesh for p in parts]).extents)), 1e-9)
    tolerance = extent**3 * 1e-9
    collisions = []
    pairs = list(itertools.combinations(solids, 2))
    for index, (a, b) in enumerate(pairs):
        check()
        progress("repair", 60 + int(10*index/max(len(pairs), 1)), "检查原位装配干涉")
        overlap = abs((solids[a] ^ solids[b]).volume())
        if overlap > tolerance:
            collisions.append({"a": a, "b": b, "volume": overlap})
    remaining = dict(solids)
    paths = []
    if not collisions and len(solids) == len(parts):
        while len(remaining) > 1:
            found = False
            for name, item in list(remaining.items()):
                check()
                progress("repair", 72 + int(14*len(paths)/len(parts)), "采样检查零件抽离路径")
                others = [s for n, s in remaining.items() if n != name]
                for direction in itertools.product((-1, 0, 1), repeat=3):
                    check()
                    if not any(direction):
                        continue
                    vector = np.array(direction, dtype=float)
                    vector /= np.linalg.norm(vector)
                    offsets = np.linspace(0, extent*2, 33)
                    if all(all(abs((item.translate(vector*t) ^ other).volume()) <= tolerance for other in others) for t in offsets):
                        paths.append({"name": name, "direction": vector.tolist(), "distance": extent*2})
                        del remaining[name]
                        found = True
                        break
                if found:
                    break
            if not found:
                break

    check()
    path_ok = len(solids) == len(parts) and not collisions and len(remaining) <= 1
    result = {"status": "checked" if all(r["status"] == "checked" for r in reports) and path_ok else "needs_attention",
              "parts": reports, "collisions": collisions, "paths": paths,
              "unchecked_parts": [r["name"] for r in reports if r["status"] == "failed"],
              "path_status": "sampled_pass" if path_ok else "needs_attention",
              "candidate": bool(candidates), "reference": (directory/"reference.png").exists(),
              "reference_driven": plans is not None, "candidate_parts": [p.info() for p in candidates],
              "paired_rounded_head": paired_head,
              "limits": ("补全图经视觉模型解释为受约束的缺口曲面参数，并用于局部重建；不等于从图片精确恢复三维。" if plans else "本次使用本地几何修复，未调用 AI 图片。") +
              ("头部按原脸部和缺口拟合圆润后脑，头发内腔使用同一完整头部布尔生成；名义间隙为零，尚未验证实际插装路径。" if paired_head else "") +
              "26 方向、33 步离散抽离采样。未验证连续路径、自交穷尽检测、壁厚、打印尺寸或配合公差。候选使用部件纯色，不转移 UV。"}
    save_json(directory/"report.json", result)
    return result
