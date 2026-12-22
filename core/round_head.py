"""Reconstruct a rounded cranium and its matching hair cavity as one operation."""
from __future__ import annotations

import re

import numpy as np
import trimesh
from scipy.optimize import least_squares

from .reference_reconstruction import boundaries, face_components, frame, patch_openings
from .repair_intersections import intersections

METHOD_VERSION = 3


def cap_boundary_target(local, radius):
    """Preserve seam order even when ear contours double back in projection."""
    xy_norm = np.linalg.norm(local[:, :2], axis=1)
    if np.min(xy_norm) < radius*.1:
        raise ValueError('头部缺口轮廓不适合圆顶拟合')
    angle = np.unwrap(np.arctan2(local[:, 1], local[:, 0]))
    if np.all(np.diff(angle) >= -1e-5) and angle[-1]-angle[0] <= 2*np.pi:
        return local[:, :2]/xy_norm[:, None]*radius, 'radial'
    # Sorting by angle would change the original mesh connectivity. Parameterize
    # the existing ordered seam by 3D arc length instead, then align its circle.
    lengths = np.linalg.norm(np.roll(local, -1, axis=0)-local, axis=1)
    if np.min(lengths) <= radius*1e-8:
        raise ValueError('头部缺口含退化边，无法安全生成圆顶')
    theta = np.r_[0, np.cumsum(lengths[:-1])]/lengths.sum()*2*np.pi
    phase = np.angle(np.sum(np.exp(1j*(angle-theta))))
    return np.column_stack([np.cos(theta+phase), np.sin(theta+phase)])*radius, 'arc_length'


def clean_cap_intersections(mesh):
    """Repair the new cap's local crossings, retaining every connected body."""
    from pymeshfix import _meshfix
    pieces, diagnostics = [], []
    for ids in face_components(mesh):
        piece = mesh.submesh([ids], append=True, repair=False)
        crossing = intersections(piece)
        if any(crossing.values()):
            v, f = _meshfix.clean_from_arrays(np.ascontiguousarray(piece.vertices, np.float64),
                np.ascontiguousarray(piece.faces, np.int32), joincomp=False,
                remove_smallest_components=False, verbose=False)
            piece = trimesh.Trimesh(v, f, process=False)
            piece.fix_normals(multibody=True)
            if not piece.is_volume or len(face_components(piece)) != 1 or any(intersections(piece).values()):
                raise ValueError('耳部接缝自交清理未通过，无法保留完整圆头')
            diagnostics.append({k: len(v) for k, v in crossing.items()})
        pieces.append(piece)
    return trimesh.util.concatenate(pieces), diagnostics


def pair_names(labels):
    def words(value): return set(re.findall(r'[a-z]+', value.lower()))
    heads = [name for name, label in labels.items() if words(label) & {'head', 'face'} or label in ('头部', '头', '面部', '脸')]
    hair = [name for name, label in labels.items() if 'hair' in words(label) or label in ('头发', '前发', '后发', '发型')]
    return (heads[0], hair) if len(heads) == 1 and hair else (None, [])


def as_mesh(item):
    data = item.to_mesh()
    return trimesh.Trimesh(data.vert_properties[:, :3], data.tri_verts, process=False)


def united_solid(mesh):
    """Union overlapping components; concatenation is not a valid solid union."""
    from .surface_repair import solid
    result = None
    for ids in face_components(mesh):
        piece = mesh.submesh([ids], append=True, repair=False)
        if not piece.is_volume or any(intersections(piece).values()):
            raise ValueError('头发或头部的基础曲面存在开口/自交，不能可靠生成配合内腔')
        value = solid(piece)
        result = value if result is None else result + value
    if result is None or result.is_empty(): raise ValueError('头部配合网格为空')
    return result


def rounded_cranium(source):
    """Extend the largest open seam with a spherical cap.

The cap's sphere center is fitted to area-weighted original face samples.
It transitions from the measured nonplanar seam to circular cross sections,
instead of displacing a triangulated disk by a small, arbitrary height.
Reentrant ear seams use an ordered arc-length mapping and local intersection
cleanup; shape_report measures any resulting changes to the original surface.
"""
    mesh, loops = boundaries(source)
    if not loops: raise ValueError('原始头部没有开放后脑边界，未替换已有表面')
    main = max(range(len(loops)), key=lambda i: frame(mesh.vertices[loops[i]])[3])
    points = mesh.vertices[loops[main]]
    center, basis, local, radius = frame(points)
    extent = max(float(np.linalg.norm(mesh.extents)), 1e-9)
    if radius/extent < .15: raise ValueError('头部仅有小缺口，无需重建后脑')
    # Fit only the connected face shell, excluding a separate neck or scraps.
    vertex = loops[main][0]
    face_ids = next(ids for ids in face_components(mesh) if vertex in mesh.faces[ids])
    samples = (mesh.triangles_center[face_ids]-center)/radius
    weights = np.sqrt(mesh.area_faces[face_ids]/max(float(mesh.area_faces[face_ids].mean()), 1e-12))
    normal = basis[:, 2]
    fit = least_squares(lambda p: (np.linalg.norm(samples-p[:3], axis=1)-p[3])*weights,
        np.r_[normal*.2, 1.05], bounds=(np.r_[[-2.]*3, .5], np.r_[[2.]*3, 2.]),
        loss='soft_l1', f_scale=.03, max_nfev=150)
    offset = float(np.clip(np.dot(fit.x[:3], normal), 0, .4))*radius
    sphere_radius = float(np.hypot(radius, offset))
    theta0 = float(np.arcsin(-offset/sphere_radius))
    # Close small neck/ear openings independently, retaining the large seam.
    base, _ = patch_openings(source, {'openings': [
        {'id': i, 'depth_ratio': .02} for i in range(len(loops)) if i != main]})
    mesh, rest = boundaries(base)
    ids = max(rest, key=lambda ids: frame(mesh.vertices[ids])[3])
    center, basis, local, radius = frame(mesh.vertices[ids])
    target, boundary_mapping = cap_boundary_target(local, radius)
    vertices, faces = mesh.vertices.tolist(), mesh.faces.tolist()
    previous = np.array(ids)
    for i in range(1, 32):
        t = i/32
        theta = theta0+(np.pi/2-theta0)*t
        factor = np.cos(theta)/np.cos(theta0)
        blend = 1-(1-t)**4
        ring = local.copy()
        ring[:, :2] = ((1-blend)*local[:, :2]+blend*target)*factor
        ring[:, 2] = local[:, 2]*(1-t)**4+offset+sphere_radius*np.sin(theta)
        current = np.arange(len(vertices), len(vertices)+len(ids))
        vertices.extend((ring@basis.T+center).tolist())
        for j in range(len(ids)):
            k = (j+1) % len(ids)
            faces.extend([[previous[j], previous[k], current[k]], [previous[j], current[k], current[j]]])
        previous = current
    pole = len(vertices)
    vertices.append((center+basis[:, 2]*(offset+sphere_radius)).tolist())
    faces.extend([[previous[j], previous[(j+1) % len(ids)], pole] for j in range(len(ids))])
    result = trimesh.Trimesh(vertices, faces, process=False)
    result.fix_normals(multibody=True)
    cleanup = []
    if boundary_mapping == 'arc_length':
        result, cleanup = clean_cap_intersections(result)
    # The source neck can intersect the face shell. Union removes internal faces
    # while retaining the external anatomy; never delete a whole component.
    value = united_solid(result)
    result = as_mesh(value)
    return result, {'method': 'measured_spherical_cap', 'version': METHOD_VERSION,
        'boundary_mapping': boundary_mapping, 'seam_cleanup': cleanup,
        'center': center.tolist(), 'outward': basis[:, 2].tolist(), 'opening_radius': radius,
        'sphere_radius': sphere_radius, 'center_offset': offset, 'cap_depth': offset+sphere_radius,
        'depth_ratio': (offset+sphere_radius)/radius,
        'fit_residual_ratio': float(np.median(np.abs(fit.fun))), 'api_calls': 0}


def shape_report(original, candidate, strategy, shape):
    from .surface_repair import stats
    distances = trimesh.proximity.closest_point(candidate, original.triangles_center)[1]/max(float(np.linalg.norm(original.extents)), 1e-9)
    crossing = {k: len(v) for k, v in intersections(candidate).items()}
    issues = []
    if distances.max() > .01: issues.append('原表面最大采样偏移超过部件尺寸的 1%，需检查局部接合区')
    if any(crossing.values()): issues.append('圆润配合曲面仍存在相交，需继续修形')
    if len(face_components(candidate)) > 1: issues.append('部件仍含多个独立实体，需确认分组')
    return {'strategy': strategy, 'before': stats(original), 'after': stats(candidate),
        'surface_p95_ratio': float(np.quantile(distances, .95)), 'surface_max_ratio': float(distances.max()),
        'self_intersections': crossing, 'status': 'needs_attention' if issues else 'checked',
        'issues': issues, 'source_triangles_preserved': False,
        'added_faces': max(0, len(candidate.faces)-len(original.faces)),
        'shape': dict(shape), 'paired_surface': False}


def repair_pair(head_source, hair_sources, head_before, hair_before, *, rounded=None):
    """Build both sides in memory and validate before replacing either candidate."""
    from .surface_repair import solid
    new_head, shape = rounded if rounded is not None else rounded_cranium(head_source)
    head_solid = solid(new_head)
    hair_solids = [united_solid(m) for m in hair_before]
    envelope = united_solid(head_before)
    for item in hair_solids: envelope = envelope + item
    outside = abs((head_solid-envelope).volume())
    if outside > abs(head_solid.volume())*.005:
        raise ValueError('圆润后脑会超出原头发外轮廓，需要调整头型参数；已保留原候选')
    new_hair = []
    cavity = []
    for hair in hair_solids:
        cut = hair-head_solid
        if cut.is_empty() or cut.volume() < hair.volume()*.15:
            raise ValueError('圆润后脑会切除过多头发，已保留原候选')
        mesh = as_mesh(cut)
        if not mesh.is_volume or any(intersections(mesh).values()):
            raise ValueError('头发内腔检查未通过，已保留原候选')
        new_hair.append(mesh)
        cavity.append({'removed_volume_ratio': float(1-cut.volume()/hair.volume()),
                       'intersection_volume': float(abs((cut^head_solid).volume())),
                       'nominal_clearance': 0, 'paired_rounded_head': True})
    head_report = shape_report(head_source, new_head, 'rounded_head', shape)
    head_report['shape']['outside_hair_volume'] = outside
    hair_reports = [shape_report(a, b, 'matched_hair_cavity', shape) for a, b in zip(hair_sources, new_hair)]
    for row in [head_report, *hair_reports]: row['paired_surface'] = True
    for row, item in zip(hair_reports, cavity): row['cavity'] = item
    return new_head, new_hair, head_report, hair_reports


def repair_named_pair(parts, originals, reports, labels):
    head_name, hair_names = pair_names(labels)
    available = {p.name: p for p in parts}
    rows = {r['name']: r for r in reports}
    if not head_name or head_name not in available:
        return False
    rounded = None
    try:
        rounded = rounded_cranium(originals[head_name])
        if any(name not in available for name in hair_names):
            raise ValueError('部分头发未生成修复候选，无法建立配合内腔')
        head, hairs, head_row, hair_rows = repair_pair(originals[head_name], [originals[n] for n in hair_names],
            available[head_name].mesh, [available[n].mesh for n in hair_names], rounded=rounded)
    except ValueError as exc:
        # A failed hair cavity must not disguise successful cranium reconstruction
        # as the old shallow patch. Keep it as an explicitly unapproved preview;
        # downstream collision checks still run on this actual candidate.
        if rounded is not None:
            head, shape = rounded
            row = shape_report(originals[head_name], head, 'rounded_head', shape)
            row['previous_strategy'] = rows[head_name].get('strategy', 'hole_fill')
            rows[head_name].clear()
            rows[head_name].update(name=head_name, reference_driven=False, **row)
            rows[head_name]['issues'].append('圆润后脑已生成；头发配合未通过，需检查外形与装配')
            available[head_name].mesh = head
        for name in [head_name, *hair_names]:
            rows[name]['issues'].append('圆润头部配合未完成：'+str(exc))
            if rows[name].get('status') != 'failed':
                rows[name]['status'] = 'needs_attention'
        return False
    for name, mesh, row in zip([head_name, *hair_names], [head, *hairs], [head_row, *hair_rows]):
        row['previous_strategy'] = rows[name].get('strategy', 'hole_fill')
        # A previous image plan described a shallow cap; do not present its depth
        # or reason as the parameters of this measured spherical reconstruction.
        rows[name].clear()
        rows[name].update(name=name, reference_driven=False, **row)
        available[name].mesh = mesh
    return True
