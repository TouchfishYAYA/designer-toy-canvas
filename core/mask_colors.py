"""从纯色分割图提取部件顶点色。"""
from __future__ import annotations

from io import BytesIO
from itertools import product
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps
from scipy.ndimage import distance_transform_edt
from scipy.optimize import linear_sum_assignment
from scipy.spatial import cKDTree

from .mesh_ops import Part, apply_vertex_color


# Distinct sRGB colors for the up to 12 labels in a chat-generated Mask.
MASK_LABEL_COLORS = (
    "#FF0000", "#00FF00", "#0000FF", "#FF00FF", "#FFFF00", "#00FFFF",
    "#FF9900", "#800080", "#006B00", "#005FAD", "#A52A00", "#FA79AD",
)


def mask_part_labels(parts: list[Part], label_colors: dict[str, str]) -> dict[str, str]:
    """Link mesh names to the colors requested for this specific Mask candidate."""
    if not label_colors:
        return {}
    labels = list(label_colors)
    palette = np.array([tuple(bytes.fromhex(color[1:])) for color in label_colors.values()])
    result = {}
    for part in parts:
        if part.color is None:
            continue
        distances = np.linalg.norm(palette - part.color, axis=1)
        nearest = np.argsort(distances)
        match = nearest[0]
        if distances[match] > 55:
            continue
        if len(nearest) > 1 and distances[nearest[1]] - distances[match] < 18:
            continue
        result[part.name] = labels[match]
    return result


def recolor_mask(
    path: Path,
    replacements: dict[tuple[int, int, int], tuple[int, int, int]],
    palette: list[tuple[int, int, int]],
) -> bytes:
    """Replace Mask regions using their original colors, including nearby edge pixels."""
    with Image.open(path) as source:
        image = ImageOps.exif_transpose(source).convert("RGBA")
    pixels = np.array(image)
    rgb = pixels[:, :, :3]
    foreground = (pixels[:, :, 3] > 0) & (np.ptp(rgb, axis=2) > 75)
    colors = list(dict.fromkeys([*palette, *replacements]))
    distances, matches = cKDTree(colors).query(rgb[foreground])
    updated = rgb[foreground]
    for index, color in enumerate(colors):
        if color in replacements:
            updated[(matches == index) & (distances <= 55)] = replacements[color]
    rgb[foreground] = updated
    output = BytesIO()
    Image.fromarray(pixels).save(output, format="PNG")
    return output.getvalue()


def _color_regions(path: str | Path) -> tuple[np.ndarray, np.ndarray] | None:
    with Image.open(path) as image:
        rgba = ImageOps.exif_transpose(image).convert("RGBA")
        rgba.thumbnail((640, 640), Image.Resampling.NEAREST)
        background = Image.new("RGBA", rgba.size, "white")
        pixels = np.asarray(Image.alpha_composite(background, rgba).convert("RGB"))

    # Mask 生成器使用高饱和度色块和白底。合并压缩造成的色差，再排除边缘混色。
    foreground = np.ptp(pixels, axis=2) > 75
    samples = pixels[foreground].astype(np.int32)
    if len(samples) < 32:
        return None
    bins = ((samples + 16) // 32) @ np.array([81, 9, 1])
    counts = np.bincount(bins)
    colors: list[np.ndarray] = []
    for bucket in counts.argsort()[::-1]:
        if counts[bucket] < max(12, counts.max() * 0.005):
            break
        color = np.median(samples[bins == bucket], axis=0)
        if all(np.linalg.norm(color - existing) > 56 for existing in colors):
            colors.append(color)
    if not colors:
        return None

    palette = np.rint(colors).astype(np.uint8)
    distances, indices = cKDTree(palette).query(samples)
    regions = np.full(foreground.shape, -1, dtype=np.int32)
    regions[foreground] = np.where(distances <= 36, indices, -1)
    return palette, regions


def _projection_votes(
    parts: list[Part], regions: np.ndarray, color_count: int, *, reference_mask: bool = False
) -> np.ndarray:
    rows, columns = np.nonzero(regions >= 0)
    left, right = columns.min(), columns.max()
    top, bottom = rows.min(), rows.max()
    vertices = np.concatenate([part.mesh.vertices for part in parts])
    samples = []
    for part in parts:
        indices = np.linspace(0, len(part.mesh.faces) - 1, min(len(part.mesh.faces), 8000), dtype=int)
        triangles = part.mesh.vertices[part.mesh.faces[indices]]
        normals = np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0])
        samples.append((triangles.mean(axis=1), normals))

    best_votes = np.zeros((len(parts), color_count))
    best_score = 0.0
    proximity = None
    if reference_mask:
        # A thin region can fall between projected face centers. Give nearby
        # samples partial credit, scaled to the size of the Mask foreground.
        radius = max(1.0, 0.065 * (bottom - top))
        proximity = np.empty((*regions.shape, color_count), dtype=np.float32)
        for color in range(color_count):
            distances = distance_transform_edt(regions != color)
            proximity[:, :, color] = 0.75 * np.exp(-0.5 * (distances / radius) ** 2)
            proximity[:, :, color] += 0.25 * (regions == color)

    azimuths = (0, -15, 15, -30, 30, -60, 60, -90, 90, -120, 120, -150, 150, 180, 165, -165)
    elevations = (0, 15, 30, 45, -15) if reference_mask else (0,)
    for azimuth, elevation in product(azimuths, elevations):
        angle, tilt = np.deg2rad([azimuth, elevation])
        horizontal = np.array([np.sin(angle), 0, -np.cos(angle)])
        camera = np.array([np.cos(angle) * np.cos(tilt), np.sin(tilt), np.sin(angle) * np.cos(tilt)])
        axes = np.column_stack((horizontal, np.cross(camera, horizontal)))
        projected = vertices @ axes
        minimum = projected.min(axis=0)
        extent = np.maximum(projected.max(axis=0) - minimum, 1e-9)
        votes = np.zeros_like(best_votes)
        for row, (centers, normals) in enumerate(samples):
            xy = (centers @ axes - minimum) / extent
            u, v = np.rint(xy * [right - left, top - bottom] + [left, bottom]).astype(int).T
            facing = normals @ camera
            weights = np.maximum(facing, 0) if reference_mask else np.abs(facing)
            total = weights.sum()
            if not total:
                continue
            if proximity is not None:
                votes[row] = weights @ proximity[v, u] / total
            else:
                labels = regions[v, u]
                votes[row] = np.bincount(labels + 1, weights=weights, minlength=color_count + 1)[1:] / total
        meshes, colors = linear_sum_assignment(votes, maximize=True)
        score = votes[meshes, colors].sum()
        if score > best_score:
            best_votes, best_score = votes, score
    return best_votes


def apply_mask_colors(parts: list[Part], path: str | Path, *, reference_mask: bool = False) -> bool:
    """Match mesh parts to Mask regions and bake a solid color on each matched mesh."""
    if not parts:
        return False
    try:
        mask = _color_regions(path)
    except (OSError, ValueError, Image.DecompressionBombError):
        return False
    if mask is None:
        return False
    palette, regions = mask
    votes = _projection_votes(parts, regions, len(palette), reference_mask=reference_mask)
    rows, colors = linear_sum_assignment(votes, maximize=True)
    matches = dict(zip(rows, colors))
    colored = False
    for row, part in enumerate(parts):
        # Multiple disconnected meshes can share a Mask region. Use the best
        # independent match if there is no evidence for a distinct color.
        color = matches.get(row, int(votes[row].argmax()))
        if votes[row, color] < (0.25 if reference_mask else 0.08):
            color = int(votes[row].argmax())
            if votes[row, color] < 0.22:
                continue
        apply_vertex_color(part, tuple(int(channel) for channel in palette[color]), srgb=True)
        colored = True
    return colored
