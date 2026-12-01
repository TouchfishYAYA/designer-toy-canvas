"""网格操作：GLB 部件解析、随机区分色、部件替换与三维分离偏移。"""
from __future__ import annotations

import colorsys
from dataclasses import dataclass

import numpy as np
import trimesh

GOLDEN_RATIO_CONJUGATE = 0.6180339887498949


@dataclass
class Part:
    name: str
    mesh: trimesh.Trimesh
    color: tuple[int, int, int] | None = None  # RGB 0-255

    def info(self) -> dict:
        return {
            "name": self.name,
            "color": list(self.color) if self.color else None,
            "vertices": int(len(self.mesh.vertices)),
            "faces": int(len(self.mesh.faces)),
        }


def load_parts(glb_path) -> list[Part]:
    """解析 GLB 为部件列表：node 名为部件名，节点变换烘进顶点（世界坐标）。"""
    loaded = trimesh.load(str(glb_path), force="scene", process=False)

    parts: list[Part] = []
    if isinstance(loaded, trimesh.Trimesh):
        return [Part("model", loaded)]

    seen: dict[str, int] = {}
    for node_name in loaded.graph.nodes_geometry:
        transform, geom_name = loaded.graph[node_name]
        geom = loaded.geometry[geom_name]
        if not isinstance(geom, trimesh.Trimesh) or len(geom.faces) == 0:
            continue
        mesh = geom.copy()
        mesh.apply_transform(transform)
        name = str(node_name or geom_name or f"part_{len(parts)}")
        # 重名去重：head, head_2, head_3 ...
        if name in seen:
            seen[name] += 1
            name = f"{name}_{seen[name]}"
        else:
            seen[name] = 1
        parts.append(Part(name, mesh))

    if not parts:
        raise ValueError(f"GLB 中没有可用网格: {glb_path}")
    return parts


def random_palette(n: int, seed: int | None = None) -> list[tuple[int, int, int]]:
    """随机调色板：随机起始色相 + 黄金角递进（保证互不撞色），
    饱和度/明度带少量抖动。seed 相同则结果可复现。"""
    rng = np.random.default_rng(seed)
    h = float(rng.random())
    colors = []
    for _ in range(n):
        h = (h + GOLDEN_RATIO_CONJUGATE) % 1.0
        s = 0.5 + 0.3 * float(rng.random())
        v = 0.82 + 0.15 * float(rng.random())
        r, g, b = colorsys.hsv_to_rgb(h, s, v)
        colors.append((int(r * 255), int(g * 255), int(b * 255)))
    return colors


def apply_vertex_colors(
    parts: list[Part], colors: list[tuple[int, int, int]]
) -> None:
    """每个部件全部顶点写同一颜色（GLB COLOR_0，RGBA）。"""
    for part, rgb in zip(parts, colors):
        apply_vertex_color(part, rgb)


def apply_vertex_color(
    part: Part, rgb: tuple[int, int, int], *, srgb: bool = False, preserve_texture: bool = False
) -> None:
    part.color = rgb
    channels = np.array(rgb)
    if srgb:
        # Mask pixels are sRGB. glTF COLOR_0 multiplies the base color in linear space.
        values = channels / 255
        channels = np.rint(255 * np.where(values <= 0.04045, values / 12.92, ((values + 0.055) / 1.055) ** 2.4))
    rgba = np.tile(np.array([*channels, 255], dtype=np.uint8), (len(part.mesh.vertices), 1))
    if preserve_texture and part.mesh.visual.kind == "texture":
        part.mesh.visual.vertex_attributes["color"] = rgba
    else:
        part.mesh.visual = trimesh.visual.ColorVisuals(part.mesh, vertex_colors=rgba)



def replace_parts(
    base_parts: list[Part],
    revised_parts: list[Part],
    part_names: list[str],
) -> list[Part]:
    """用重补全输出替换基线中的指定部件，并保留原部件顺序。"""
    requested = list(dict.fromkeys(part_names))
    base_by_name = {part.name: part for part in base_parts}
    missing_base = [name for name in requested if name not in base_by_name]
    if missing_base:
        raise ValueError(f"基线模型中找不到部件: {', '.join(missing_base)}")

    revised_by_name = {part.name: part for part in revised_parts}
    missing_revised = [name for name in requested if name not in revised_by_name]
    # 有些服务端输出会丢 node 名；数量完全一致时仍可按请求顺序恢复语义名。
    if missing_revised and len(revised_parts) == len(requested):
        revised_by_name = {}
        for name, part in zip(requested, revised_parts):
            part.name = name
            revised_by_name[name] = part
        missing_revised = []
    if missing_revised:
        raise ValueError(f"重补全输出中找不到部件: {', '.join(missing_revised)}")

    replacements = {name: revised_by_name[name] for name in requested}
    return [replacements.get(part.name, part) for part in base_parts]


def scene_bounds(parts: list[Part]) -> tuple[np.ndarray, float]:
    """整体 AABB 中心 C 与半径 R（对角线一半）。"""
    mins = np.min([p.mesh.bounds[0] for p in parts], axis=0)
    maxs = np.max([p.mesh.bounds[1] for p in parts], axis=0)
    center = (mins + maxs) / 2.0
    radius = float(np.linalg.norm(maxs - mins) / 2.0) or 1.0
    return center, radius


def _name_hash(text: str) -> int:
    """32 位 FNV-1a（与前端 Viewer.ts fnv1a 一致）。"""
    h = 0x811C9DC5
    for ch in text:
        h ^= ord(ch)
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def _name_unit(name: str) -> np.ndarray:
    """按部件名确定的球面均匀单位向量（跨端一致，与 Viewer.ts nameUnit 同公式）。"""
    u = (_name_hash(name) % 100000) / 100000
    v = (_name_hash(name + "#") % 100000) / 100000
    theta = 2 * np.pi * u
    z = 2 * v - 1
    r = np.sqrt(max(0.0, 1 - z * z))
    return np.array([r * np.cos(theta), r * np.sin(theta), z])


def explode_offsets(parts: list[Part], t: float, strength: float = 0.9) -> dict[str, list[float]]:
    """部件名 -> 分离位移向量。与前端 Viewer.ts 使用同一公式（docs/04）。

    径向方向（部件中心 - 整体中心）混入按部件名确定的球面分量：
    扁平模型的径向方向近似共面，纯径向位移会退化成平面滑动；
    混入后保证沿 XYZ 全方向分离，且方向跨端、跨次加载稳定。
    """
    center, radius = scene_bounds(parts)
    rng = np.random.default_rng(42)  # 固定种子：退化方向可复现
    offsets: dict[str, list[float]] = {}
    for part in parts:
        pmin, pmax = part.mesh.bounds
        direction = (pmin + pmax) / 2.0 - center
        norm = np.linalg.norm(direction)
        if norm < 1e-6:
            direction = rng.normal(size=3)
            norm = np.linalg.norm(direction)
        direction = direction / norm
        direction = direction + 0.5 * _name_unit(part.name)
        direction = direction / np.linalg.norm(direction)
        offsets[part.name] = (direction * t * radius * strength).tolist()
    return offsets


def merged_mesh(parts: list[Part]) -> trimesh.Trimesh:
    """合并为单网格，顶点色保留。"""
    return trimesh.util.concatenate([p.mesh for p in parts])


def merge_parts(
    parts: list[Part],
    groups: list[dict],
    colors: dict[str, tuple[int, int, int]],
) -> list[Part]:
    """Replace each merge group with one welded mesh and its shared color."""
    group_names = {name: group["name"] for group in groups for name in group["part_names"]}
    merged_names = {group["name"] for group in groups}
    buckets: dict[str, list[Part]] = {}
    for part in parts:
        buckets.setdefault(group_names.get(part.name, part.name), []).append(part)

    result: list[Part] = []
    for name, members in buckets.items():
        if name not in merged_names:
            result.append(members[0])
            continue
        merged = Part(name, merged_mesh(members))
        if len(members) > 1:
            mesh = merged.mesh
            mesh.merge_vertices(merge_norm=True, digits_vertex=6)
            mesh.update_faces(mesh.unique_faces() & mesh.nondegenerate_faces())
            mesh.remove_unreferenced_vertices()
        if name in colors:
            apply_vertex_color(merged, colors[name], srgb=True, preserve_texture=True)
        result.append(merged)
    return result


def combined_scene(parts: list[Part]) -> trimesh.Scene:
    """多 node 场景，node 名 = 部件名。"""
    scene = trimesh.Scene()
    for p in parts:
        scene.add_geometry(p.mesh, node_name=p.name, geom_name=p.name)
    return scene
