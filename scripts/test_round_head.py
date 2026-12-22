import unittest
import tempfile
from pathlib import Path
import numpy as np
import trimesh

from core.round_head import rounded_cranium, repair_pair, pair_names, repair_named_pair
from core.reference_reconstruction import boundaries, patch_openings, triangulate_section
from core.repair_intersections import intersections
from core.surface_repair import solid
from core.surface_repair import run_repair
from core import exporters, mesh_ops


def open_head():
    mesh = trimesh.creation.icosphere(subdivisions=2)
    mesh.update_faces(mesh.triangles_center[:, 2] < .05)
    mesh.remove_unreferenced_vertices()
    _, loops = boundaries(mesh)
    closed, _ = patch_openings(mesh, {'openings': [{'id': i, 'depth_ratio': 0} for i in range(len(loops))]})
    return mesh, closed


class RoundHeadTests(unittest.TestCase):
    def test_round_cap_has_hemisphere_depth_and_keeps_face(self):
        source, _ = open_head()
        result, report = rounded_cranium(source)
        self.assertTrue(result.is_volume)
        self.assertGreater(result.bounds[1, 2], .8)
        self.assertGreater(report['depth_ratio'], .95)
        distances = trimesh.proximity.closest_point(result, source.triangles_center)[1]
        self.assertLess(distances.max(), 1e-6)

    def test_rotated_head_fits_without_character_coordinates(self):
        source, _ = open_head()
        original, _ = rounded_cranium(source)
        transform = trimesh.transformations.rotation_matrix(.8, [1, 2, 3])
        transform[:3, 3] = [3, -2, 1]
        source.apply_transform(transform)
        rotated, _ = rounded_cranium(source)
        self.assertAlmostEqual(original.volume, rotated.volume, places=5)
        self.assertLess(trimesh.proximity.closest_point(rotated, source.triangles_center)[1].max(), 1e-6)

    def test_reentrant_seam_builds_round_cap_without_reordering_boundary(self):
        # A non-star-shaped notch doubles back in polar angle, like an ear seam.
        xy = np.array([[-1,-1],[1,-1],[1,1],[.3,1],[.3,.5],[-.3,.5],[-.3,1],[-1,1]])
        bottom = np.column_stack([xy, np.zeros(len(xy))])
        top = bottom + [0,0,.8]
        faces = triangulate_section(bottom, xy)[:, ::-1].tolist()
        n = len(xy)
        for i in range(n):
            j = (i+1) % n
            faces.extend([[i,j,j+n],[i,j+n,i+n]])
        source = trimesh.Trimesh(np.vstack([bottom,top]),faces,process=False)
        source.fix_normals()
        result, report = rounded_cranium(source)
        self.assertEqual(report['boundary_mapping'], 'arc_length')
        self.assertTrue(result.is_volume)
        self.assertFalse(any(intersections(result).values()))
        self.assertGreater(result.bounds[1,2], 1.6)
        self.assertLess(trimesh.proximity.closest_point(result, source.triangles_center)[1].max(), 1e-6)

    def test_hair_uses_same_completed_head_surface(self):
        source, closed = open_head()
        hair = trimesh.creation.icosphere(subdivisions=2, radius=1.3)
        head, hairs, report, rows = repair_pair(source, [hair], closed, [hair])
        self.assertTrue(head.is_volume)
        self.assertTrue(hairs[0].is_volume)
        self.assertLess(abs((solid(head)^solid(hairs[0])).volume()), 1e-7)
        self.assertAlmostEqual(head.volume+hairs[0].volume, hair.volume, places=5)
        self.assertEqual(rows[0]['cavity']['nominal_clearance'], 0)
        self.assertLess(rows[0]['surface_max_ratio'], 1e-6)

    def test_small_hair_envelope_rejects_pair_without_mutation(self):
        source, closed = open_head()
        hair = trimesh.creation.icosphere(subdivisions=2, radius=.3)
        before = hair.vertices.copy()
        with self.assertRaisesRegex(ValueError, '超出原头发外轮廓'):
            repair_pair(source, [hair], closed, [hair])
        np.testing.assert_array_equal(before, hair.vertices)

    def test_semantic_pair_ignores_hair_accessory_and_ambiguous_heads(self):
        self.assertEqual(pair_names({'a': 'face', 'b': 'hair'}), ('a', ['b']))
        self.assertEqual(pair_names({'a': 'face', 'b': 'hairclip'}), (None, []))
        self.assertEqual(pair_names({'a': 'head', 'b': 'face', 'c': 'hair'}), (None, []))

    def test_failed_hair_keeps_round_head_as_unapproved_preview(self):
        source, closed = open_head()
        invalid_hair = source.copy()
        parts = [mesh_ops.Part('face', closed), mesh_ops.Part('hair', invalid_hair)]
        reports = [{'name': p.name, 'strategy': 'boundary_patch', 'issues': []} for p in parts]
        result = repair_named_pair(parts, {'face': source, 'hair': invalid_hair}, reports,
                                   {'face': 'face', 'hair': 'hair'})
        self.assertFalse(result)
        self.assertGreater(parts[0].mesh.bounds[1, 2], .8)
        self.assertTrue(parts[0].mesh.is_volume)
        self.assertEqual(reports[0]['strategy'], 'rounded_head')
        self.assertFalse(reports[0]['paired_surface'])
        self.assertEqual(reports[0]['status'], 'needs_attention')
        self.assertEqual(reports[1]['status'], 'needs_attention')
        np.testing.assert_array_equal(parts[1].mesh.vertices, invalid_hair.vertices)

    def test_missing_hair_candidate_still_builds_round_head(self):
        source, closed = open_head()
        parts = [mesh_ops.Part('face', closed)]
        reports = [
            {'name': 'face', 'strategy': 'boundary_patch', 'status': 'needs_attention', 'issues': []},
            {'name': 'hair', 'status': 'failed', 'issues': ['头发网格修复失败']},
        ]
        result = repair_named_pair(parts, {'face': source, 'hair': source}, reports,
                                   {'face': 'face', 'hair': 'hair'})
        self.assertFalse(result)
        self.assertTrue(parts[0].mesh.is_volume)
        self.assertGreater(parts[0].mesh.bounds[1, 2], .8)
        self.assertEqual(reports[0]['strategy'], 'rounded_head')
        self.assertEqual(reports[1]['status'], 'failed')
        self.assertIn('头发网格修复失败', reports[1]['issues'])

    def test_local_repair_runs_pair_without_image_api(self):
        source, _ = open_head()
        hair = trimesh.creation.icosphere(subdivisions=2, radius=1.3)
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            exporters.export_glb_combined([mesh_ops.Part('face', source), mesh_ops.Part('hair', hair)], path/'source.glb')
            report = run_repair(path/'source.glb', path/'run', labels={'face': 'face', 'hair': 'hair'})
            self.assertTrue(report['paired_rounded_head'])
            self.assertFalse(report['reference'])
            self.assertEqual(report['collisions'], [])
            rows = {r['name']: r for r in report['parts']}
            self.assertEqual(rows['face']['strategy'], 'rounded_head')
            self.assertEqual(rows['hair']['strategy'], 'matched_hair_cavity')
            self.assertNotIn('opening_extent_ratio', rows['face'])
            # A full hair shell can enclose the head despite zero static overlap.
            self.assertEqual(report['path_status'], 'needs_attention')


if __name__ == '__main__': unittest.main()
