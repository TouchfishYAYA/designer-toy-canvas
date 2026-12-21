"""Persist local Dovetail edits as an assembled revision, preserving other parts."""
from __future__ import annotations

import json
import shutil
from pathlib import Path

import numpy as np
import trimesh

from . import exporters, mesh_ops


def save_revision(workdir: Path, snapshot: dict, selected: list[str], meshes: list[dict], cuts: list[dict]) -> dict:
    target = next(r for r in snapshot["rounds"] if r["name"] == snapshot["active_round"])
    previous = next((r for r in target.get("revisions", []) if r["name"] == snapshot.get("active_revision")), target)
    source = Path(previous.get("textured_glb") or previous.get("assembled_glb") or target["viewer_glb"])
    parts = mesh_ops.load_parts(source)
    groups = target.get("part_merges", [])
    infos = {p["name"]: p for p in previous["parts"]}
    group_colors = {g["name"]: tuple(g["color"]) for g in groups if g.get("color")}
    parts = mesh_ops.merge_parts(parts, groups, group_colors) if groups else parts
    known = {p.name for p in parts}
    wanted = set(selected)
    if not wanted or len(wanted) != len(selected) or not wanted <= known:
        raise ValueError("所选部件已变化，请重新打开切割面板")
    remaining = [p for p in parts if p.name not in wanted]
    for part in remaining:
        color = infos.get(part.name, {}).get("color") or group_colors.get(part.name)
        part.color = tuple(color) if color else None
    used = {p.name for p in remaining}
    replacements = []
    sources = {}
    for item in meshes:
        name, origin = item["name"], item["source"]
        if not name or len(name) > 240 or name in used or origin not in wanted:
            raise ValueError("切割结果的部件名称或来源无效")
        used.add(name)
        vertices = np.asarray(item["positions"], dtype=np.float64)
        faces = np.asarray(item["indices"], dtype=np.int64)
        if (vertices.size < 12 or vertices.size % 3 or faces.size < 12 or faces.size % 3
                or not np.isfinite(vertices).all() or faces.min() < 0 or faces.max() >= vertices.size // 3):
            raise ValueError("切割结果包含无效顶点或三角面")
        mesh = trimesh.Trimesh(vertices=vertices.reshape(-1, 3), faces=faces.reshape(-1, 3), process=False)
        if not mesh.is_volume:
            raise ValueError("切割结果不是封闭、朝外的实体，未保存")
        part = mesh_ops.Part(name, mesh)
        color = infos.get(origin, {}).get("color") or group_colors.get(origin)
        if color:
            mesh_ops.apply_vertex_color(part, tuple(color), srgb=previous.get("palette_seed") is None)
        else:
            mesh_ops.apply_vertex_color(part, mesh_ops.random_palette(1, len(replacements) + 1)[0])
        replacements.append(part)
        sources[name] = origin
    if not replacements or set(sources.values()) != wanted:
        raise ValueError("切割结果未完整覆盖所选部件")
    edited_names = {p.name for p in replacements}
    for cut in cuts:
        if cut["a"] == cut["b"] or not {cut["a"], cut["b"]} <= edited_names:
            raise ValueError("切面配对信息无效")
        frame = np.array([cut[axis] for axis in ("n", "u", "v")])
        if not np.allclose(frame @ frame.T, np.eye(3), atol=1e-4):
            raise ValueError("切面坐标系无效")
    # Keep unrelated pairs, invalidate any pair touched by the edit.
    paired = [c for c in previous.get("dovetail_cuts", []) if not {c["a"], c["b"]} & wanted and {c["a"], c["b"]} <= used]
    paired.extend(cuts)
    ancestry = {**previous.get("dovetail_sources", {})}
    for name in wanted:
        ancestry.pop(name, None)
    for name, origin in sources.items():
        ancestry[name] = previous.get("dovetail_sources", {}).get(origin, origin)
    assembled = remaining + replacements
    manifest_path = workdir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    entry = next(r for r in manifest["segment_rounds"] if r["name"] == target["name"])
    revision_name = f"revision_{max(len(entry.get('revisions', [])), len(target.get('revisions', []))) + 1:03d}"
    directory = Path(target["round_dir"]) / "revisions" / revision_name
    directory.mkdir(parents=True, exist_ok=False)
    output = directory / "assembled.glb"
    exporters.export_glb_combined(assembled, output)
    revision = {
        "name": revision_name, "task_id": "", "part_names": selected,
        "completion_mode": "dovetail", "palette_seed": previous.get("palette_seed"),
        "completed_glb": str(output), "assembled_glb": str(output), "rendered_image": None,
        "parts": [p.info() for p in assembled], "credits": 0, "local_assembly": True,
        "dovetail_cuts": paired, "dovetail_sources": ancestry,
        "replacement_sources": {k: v for k, v in previous.get("replacement_sources", {}).items() if k not in wanted},
    }
    entry.setdefault("revisions", []).append(revision)
    manifest.update(parts=revision["parts"], viewer_glb=str(workdir / "viewer.glb"))
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    shutil.copyfile(output, workdir / "completed.glb")
    shutil.copyfile(output, workdir / "viewer.glb")
    return revision
