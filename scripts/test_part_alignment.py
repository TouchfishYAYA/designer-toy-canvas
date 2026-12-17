"""Regression: independent-model transforms, stray islands and stable reapplication."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import trimesh
from scipy.spatial.transform import Rotation

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core import mesh_ops
from core.part_alignment import estimate_alignment
from core.super_completion import apply_part_model


class AlignmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        shape = trimesh.creation.icosphere(subdivisions=2)
        shape.vertices *= [1, .7, .5]
        # Asymmetric deformation removes 180-degree rotational ambiguity.
        v = shape.vertices
        v[:, 1] += .35 * np.maximum(v[:, 0], 0) ** 2
        v[:, 2] += .2 * np.maximum(v[:, 1], 0) * np.maximum(v[:, 0], 0)
        self.source = shape
        self.matrix = np.eye(4)
        self.matrix[:3, :3] = .42 * Rotation.from_euler("xyz", [8, 102, -7], degrees=True).as_matrix()
        self.matrix[:3, 3] = [1.2, 2.7, -.5]
        self.target = shape.copy()
        self.target.apply_transform(self.matrix)

    def test_recovers_scale_rotation_translation_despite_tiny_island(self):
        island = trimesh.creation.box(extents=[.01, .01, .01])
        island.apply_translation([1, -8, 0])
        dirty = trimesh.util.concatenate([self.target, island])
        original_vertices = dirty.vertices.copy()
        report = estimate_alignment([mesh_ops.Part("generated", self.source)], [mesh_ops.Part("head", dirty)])
        recovered = np.asarray(report["matrix"])
        np.testing.assert_allclose(recovered, self.matrix, atol=.015)
        np.testing.assert_allclose(recovered @ np.asarray(report["inverse_matrix"]), np.eye(4), atol=1e-10)
        self.assertLess(report["relative_rmse"], .03)
        self.assertGreater(report["reference_discarded_area_fraction"], 0)
        np.testing.assert_array_equal(dirty.vertices, original_vertices)
        self.assertFalse(report["exact_transform"])

    def test_preview_apply_and_repeat_use_fixed_reference_and_preserve_others(self):
        scene = trimesh.Scene()
        scene.add_geometry(self.target, node_name="head", geom_name="head")
        body = trimesh.creation.box(extents=[.5, .5, .5])
        body.apply_translation([1.2, 1, -.5])
        scene.add_geometry(body, node_name="body", geom_name="body")
        reference = self.root / "reference.glb"
        scene.export(reference)
        model = self.root / "model.glb"
        self.source.export(model)
        raw = model.read_bytes()
        target = {"name": "round_001", "round_dir": str(self.root / "round_001"),
                  "viewer_glb": str(reference), "parts": [{"name": "head"}, {"name": "body"}], "revisions": []}
        snap = {"rounds": [target], "active_round": "round_001", "active_revision": None}
        result = {"id": "test", "task_id": "task", "round_name": "round_001", "part_names": ["head"],
                  "model_glb": str(model), "view_source": "original", "alignment_reference": {"glb": str(reference)}}
        (self.root / "manifest.json").write_text(json.dumps({"segment_rounds": [target]}))
        preview = apply_part_model(self.root, snap, result, persist=False)
        before = {p.name: p for p in mesh_ops.load_parts(preview["preview_glb"])}
        revision = apply_part_model(self.root, snap, result)
        np.testing.assert_allclose(revision["alignment"]["matrix"], self.matrix, atol=.015)
        after = {p.name: p for p in mesh_ops.load_parts(revision["assembled_glb"])}
        for name in after:
            np.testing.assert_array_equal(before[name].mesh.vertices, after[name].mesh.vertices)
        target["revisions"].append(revision)
        snap["active_revision"] = revision["name"]
        # Cached fit must remain independent of current replacement and placement.
        with patch("core.part_alignment.estimate_alignment", side_effect=AssertionError("Unexpected refit")):
            repeat = apply_part_model(self.root, snap, result, persist=False)
            repeated = {p.name: p for p in mesh_ops.load_parts(repeat["preview_glb"])}
        for name in repeated:
            np.testing.assert_array_equal(repeated[name].mesh.vertices, before[name].mesh.vertices)
        self.assertEqual(model.read_bytes(), raw)
        original = {p.name: p for p in mesh_ops.load_parts(reference)}
        np.testing.assert_array_equal(after["body"].mesh.vertices, original["body"].mesh.vertices)
        adjustment = {"offset": [.1, -.2, .05], "rotation": [0, 15, 0], "scale": .8}
        adjusted = apply_part_model(self.root, snap, result, placement=adjustment)
        base = np.asarray(revision["alignment"]["matrix"])
        pivot = np.asarray(revision["alignment"]["reference_bounds"]).mean(axis=0)
        delta = np.eye(4)
        delta[:3, :3] = Rotation.from_euler("xyz", adjustment["rotation"], degrees=True).as_matrix() * .8
        extent = np.ptp(np.asarray(revision["alignment"]["reference_bounds"]), axis=0).max()
        delta[:3, 3] = pivot + np.asarray(adjustment["offset"]) * extent - delta[:3, :3] @ pivot
        np.testing.assert_allclose(adjusted["alignment"]["matrix"], delta @ base, atol=1e-9)


if __name__ == "__main__":
    unittest.main()
