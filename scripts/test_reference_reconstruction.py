import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import numpy as np
import trimesh
from PIL import Image

from core import mesh_ops, exporters
from core.reference_reconstruction import describe, validate_plan, reconstruct, boundaries, fit_head_cavity
from core.surface_repair import run_repair


def open_box():
    mesh = trimesh.creation.box()
    mesh.update_faces(mesh.face_normals[:, 2] < .9)
    return mesh


def plan(depth=.5):
    return {'name': 'part', 'strategy': 'boundary_patch', 'confidence': .95,
            'allow_components': False, 'reason': '补全参考显示圆顶',
            'openings': [{'id': 0, 'depth_ratio': depth}]}


class ReferenceRepairTests(unittest.TestCase):
    def test_reference_parameter_changes_actual_shape_preserves_source(self):
        source = open_box()
        flat, _ = reconstruct(source, plan(0))
        dome, report = reconstruct(source, plan(.7))
        self.assertGreater(dome.volume, flat.volume+.1)
        self.assertTrue(dome.is_volume)
        self.assertTrue(report['source_triangles_preserved'])
        self.assertLess(report['surface_max_ratio'], 1e-10)
        original = {tuple(sorted(map(tuple, t))) for t in source.triangles}
        candidate = {tuple(sorted(map(tuple, t))) for t in dome.triangles}
        self.assertTrue(original.issubset(candidate))

    def test_rotated_translated_model_uses_measured_frame(self):
        source = open_box()
        baseline, _ = reconstruct(source, plan())
        transform = trimesh.transformations.rotation_matrix(.72, [.2, .6, .5])
        transform[:3, 3] = [3, -5, 8]
        source.apply_transform(transform)
        candidate, report = reconstruct(source, plan())
        self.assertAlmostEqual(candidate.volume, baseline.volume, places=6)
        self.assertLess(report['surface_max_ratio'], 1e-10)

    def test_plan_validation_rejects_unbounded_or_missing_operations(self):
        descriptors = describe([mesh_ops.Part('part', open_box())], {})
        for invalid in [plan(2), plan(float('nan')), {**plan(), 'openings': []},
                        {**plan(), 'strategy': 'eval'}, {**plan(), 'discard_components': [0]},
                        {**plan(), 'strategy': 'convex_accessory'}]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                validate_plan({'parts': [invalid]}, descriptors)

    def test_independent_hands_remain_independent(self):
        a = open_box(); b = open_box(); b.apply_translation([3, 0, 0])
        source = trimesh.util.concatenate([a, b])
        config = {**plan(), 'allow_components': True,
                  'openings': [{'id': 0, 'depth_ratio': .2}, {'id': 1, 'depth_ratio': .2}]}
        candidate, report = reconstruct(source, config)
        self.assertEqual(report['status'], 'checked')
        self.assertEqual(len(candidate.split()), 2)

    def test_point_touching_sheets_are_split_without_surface_deletion(self):
        a = open_box(); b = open_box(); b.apply_translation([1, 1, 0])
        source = trimesh.util.concatenate([a, b]); source.merge_vertices()
        candidate, loops = boundaries(source)
        self.assertEqual(len(candidate.faces), len(source.faces))
        self.assertEqual(len(loops), 2)

    def test_image_and_plan_precede_geometry_and_resume_reuses_both(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); source = root/'source.glb'
            exporters.export_glb_combined([mesh_ops.Part('part', open_box())], source)
            buffer = io.BytesIO(); Image.new('RGB', (32, 32)).save(buffer, format='PNG')
            reference = Mock(return_value=(buffer.getvalue(), {}))
            def planning(input_path, reference_path, descriptors):
                self.assertTrue(reference_path.is_file())
                self.assertFalse((root/'result'/'part_000'/'candidate.ply').exists())
                return {'parts': [plan()]}
            planner = Mock(side_effect=planning)
            report = run_repair(source, root/'result', reference=reference, planner=planner)
            self.assertTrue(report['reference_driven'])
            self.assertTrue(report['parts'][0]['source_triangles_preserved'])
            self.assertEqual(report['status'], 'checked')
            with patch('core.reference_reconstruction.reconstruct', side_effect=AssertionError('repeated')):
                run_repair(source, root/'result', reference=reference, planner=planner)
            self.assertEqual(reference.call_count, 1)
            self.assertEqual(planner.call_count, 1)

    def test_reference_failure_does_not_silently_fall_back_to_meshfix(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder); source = root/'source.glb'
            exporters.export_glb_combined([mesh_ops.Part('part', open_box())], source)
            with self.assertRaisesRegex(RuntimeError, 'image failure'):
                run_repair(source, root/'result', reference=Mock(side_effect=RuntimeError('image failure')))
            self.assertFalse((root/'result'/'candidate.glb').exists())

    def test_head_carves_inner_hair_without_moving_outer_shell(self):
        hair = trimesh.creation.icosphere(subdivisions=2, radius=1)
        head = trimesh.creation.icosphere(subdivisions=2, radius=.5)
        parts = [mesh_ops.Part('hair', hair.copy()), mesh_ops.Part('head', head)]
        rows = [{'name': 'hair', 'issues': [], 'status': 'checked'}]
        fit_head_cavity(parts, {'hair': hair}, rows, {'hair': 'hair', 'head': 'face'})
        self.assertAlmostEqual(parts[0].mesh.volume, hair.volume-head.volume, places=5)
        self.assertLess(rows[0]['surface_max_ratio'], 1e-6)
        self.assertTrue(parts[0].mesh.is_watertight)
        self.assertEqual(rows[0]['status'], 'checked')


if __name__ == '__main__': unittest.main()
