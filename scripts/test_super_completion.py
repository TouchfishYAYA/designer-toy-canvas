"""Offline checks: Mask isolation, merged selections and independent model lifecycle."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend.smart_app import main as api
from backend.smart_app.jobstore import Project
from core.super_completion import extract_part_image, generate_part_model, input_alignment_artifacts


class SuperCompletionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        pixels = np.full((80, 120, 4), 255, dtype=np.uint8)
        pixels[10:30, 10:40, :3] = (255, 0, 0)
        pixels[30:50, 70:90, :3] = (0, 0, 255)
        pixels[10, 10, :3] = (245, 10, 10)  # nearby edge color
        pixels[0:5, 0:5] = (255, 0, 0, 0)  # invisible pixels excluded
        self.mask = self.root / "mask.png"
        Image.fromarray(pixels).save(self.mask)
        self.original = self.root / "input.png"
        original = np.full((80, 120, 3), (40, 100, 160), dtype=np.uint8)
        original[10:30, 10:25] = (220, 180, 90)
        original[30:50, 70:90] = (90, 90, 90)
        Image.fromarray(original).save(self.original)
        self.round = {
            "name": "round_001", "mask_image": str(self.mask), "revisions": [],
            "parts": [{"name": "head", "color": [255, 0, 0]}, {"name": "hair", "color": [0, 0, 255]}],
            "part_merges": [{"name": "merged_1", "part_names": ["head", "hair"], "color": [255, 0, 0]}],
        }

    def test_isolation_and_aspect(self):
        image = extract_part_image(self.round, ["head"], self.original)
        pixels = np.array(image)
        keep = np.any(pixels != 255, axis=2)
        rows, cols = np.nonzero(keep)
        self.assertEqual(int(keep.sum()), 600)
        self.assertEqual((int(cols.max() - cols.min() + 1), int(rows.max() - rows.min() + 1)), (30, 20))
        self.assertEqual(image.width, image.height)
        self.assertFalse(np.any(np.all(pixels == [0, 0, 255], axis=2)))
        np.testing.assert_array_equal(pixels[13:33, 8:38], np.array(Image.open(self.original))[10:30, 10:40])
        combined = np.array(extract_part_image(self.round, ["head", "hair"], self.original))
        self.assertEqual(int(np.any(combined != 255, axis=2).sum()), 1000)

    def test_mask_resolution_maps_to_original_without_losing_texture(self):
        with Image.open(self.mask) as mask:
            mask.resize((240, 160), Image.Resampling.NEAREST).save(self.mask)
        image = extract_part_image(self.round, ["head"], self.original)
        self.assertEqual(image.info["mask_crop"]["crop_box"], [10, 10, 40, 30])
        self.assertEqual(image.info["mask_crop"]["mask_size"], [240, 160])
        np.testing.assert_array_equal(np.array(image)[13:33, 8:38], np.array(Image.open(self.original))[10:30, 10:40])

    def test_missing_original_and_removed_modes_are_rejected(self):
        with self.assertRaisesRegex(ValueError, "缺少上传原图"):
            extract_part_image(self.round, ["head"], None)
        from pydantic import ValidationError
        for mode in ("ai", "model", "direct"):
            with self.assertRaises(ValidationError):
                api.SuperCompleteRequest(part_names=["head"], round_name="round_001", view_source=mode)

    def test_incompatible_mask_aspect_is_rejected(self):
        Image.new("RGB", (80, 80), "red").save(self.mask)
        with self.assertRaisesRegex(ValueError, "宽高比例"):
            extract_part_image(self.round, ["head"], self.original)

    def test_crop_round_trip_restores_original_pixels_and_position(self):
        image = extract_part_image(self.round, ["head"], self.original)
        crop = image.info["mask_crop"]
        np.testing.assert_allclose(np.asarray(crop["input_to_source"]) @ np.asarray(crop["source_to_input"]), np.eye(3))
        submitted = self.root / "submitted.png"
        image.save(submitted)
        artifacts = input_alignment_artifacts(self.root, {"id": "audit", "input_image": str(submitted), "mask_crop": crop})
        with Image.open(artifacts["input_original_canvas"]) as restored, Image.open(self.original) as source:
            expected = np.full((80, 120, 3), 255, dtype=np.uint8)
            expected[10:30, 10:40] = np.asarray(source)[10:30, 10:40]
            np.testing.assert_array_equal(np.asarray(restored), expected)

    def test_missing_color_rejected(self):
        self.round["parts"][0]["color"] = [0, 255, 0]
        with self.assertRaisesRegex(ValueError, "未找到"):
            extract_part_image(self.round, ["head"], self.original)
        self.round["parts"][0]["color"] = None
        with self.assertRaisesRegex(ValueError, "缺少"):
            extract_part_image(self.round, ["head"], self.original)

    def test_direct_generation_and_crop_mapping(self):
        import trimesh
        from unittest.mock import Mock
        image = extract_part_image(self.round, ["head"], self.original)
        crop = image.info["mask_crop"]
        matrix = np.asarray(crop["source_to_input"])
        np.testing.assert_allclose(matrix @ [10, 10, 1], [8, 13, 1])
        self.assertEqual(crop["source_size"], [120, 80])
        client = Mock()
        client.upload_file.return_value = "mask-token"
        client.image_to_model.return_value = "direct-task"
        client.wait.return_value = {"output": {"model_url": "result"}, "credits_consumed": 20}
        client.download.side_effect = lambda url, path: trimesh.creation.box(extents=[3, 2, 1]).export(path)
        result = generate_part_model(self.root, image, {"face_limit": 1000}, lambda *args: None,
                                     client=client)
        client.image_to_multiview.assert_not_called()
        client.multiview_to_model.assert_not_called()
        client.image_to_model.assert_called_once()
        self.assertEqual(result["credits"], 20)
        self.assertEqual(result["view_source"], "original")
        self.assertGreater(result["comparison"]["iou"], .9)
        self.assertFalse(result["comparison"]["camera_known"])
        self.assertEqual(json.loads(Path(result["crop_json"]).read_text())["crop_box"], [10, 10, 40, 30])
        with Image.open(result["input_image"]) as saved:
            np.testing.assert_array_equal(np.array(saved), np.array(image))
        with Image.open(result["comparison_source_image"]) as restored:
            self.assertEqual(restored.size, (120, 80))
            pixels = np.array(restored)
            self.assertTrue(np.all(pixels[20, 20] == [75, 190, 125]))
            self.assertTrue(np.all(pixels[0, 0] == 255))
        # A diagnostic failure preserves the paid generation result.
        with patch("core.mask_projection.compare_mask_projection", side_effect=ValueError("test")):
            failed = generate_part_model(self.root, image, {}, lambda *args: None, client=client)
        self.assertTrue(Path(failed["model_glb"]).is_file())
        self.assertIn("test", failed["comparison_error"])

    def test_placement_preview_apply_and_no_accumulated_transform(self):
        import trimesh
        from fastapi.testclient import TestClient
        from core.mesh_ops import load_parts

        scene = trimesh.Scene()
        for name, center in (("head", (3, 4, 5)), ("hair", (3, 6, 5)), ("body", (3, 1, 5))):
            mesh = trimesh.creation.box()
            mesh.apply_translation(center)
            scene.add_geometry(mesh, node_name=name, geom_name=name)
        source = self.root / "source.glb"
        scene.export(source)
        generated = trimesh.creation.box(extents=(2, 1, .5))
        generated.apply_translation((10, 20, 30))
        model = self.root / "model.glb"
        generated.export(model)
        original_model = model.read_bytes()
        self.round.update(viewer_glb=str(source), round_dir=str(self.root / "round_001"))
        self.round["parts"].append({"name": "body", "color": [50, 50, 50]})
        result = {"id": "result", "round_name": "round_001", "part_names": ["head", "hair"],
                  "model_glb": str(model), "task_id": "generated"}
        project = Project("test", self.root, {
            "id": "test", "status": "success", "active_round": "round_001", "active_revision": None,
            "rounds": [self.round], "super_completions": [result],
        })
        (self.root / "manifest.json").write_text(json.dumps({"segment_rounds": [self.round]}))
        placement = {"offset": [.1, -.2, .05], "rotation": [0, 90, 0], "scale": 1.2}
        client = TestClient(api.app)
        url = "/api/projects/test/super-completions/result"
        with patch.object(api, "_project", return_value=project):
            response = client.get(url + "/scene", params={"placement": json.dumps(placement)})
            self.assertEqual(response.status_code, 200, response.text if response.status_code != 200 else "")
            preview = self.root / "preview.glb"
            preview.write_bytes(response.content)
            preview_parts = {p.name: p for p in load_parts(preview)}
            self.assertEqual(set(preview_parts), {"head", "body"})
            np.testing.assert_allclose(preview_parts["head"].mesh.bounds.mean(axis=0), [3.3, 4.4, 5.15], atol=1e-6)
            np.testing.assert_allclose(preview_parts["head"].mesh.extents, [.9, 1.8, 3.6], atol=1e-6)
            self.assertIsNone(project.snapshot()["active_revision"])
            response = client.post(url + "/apply", json=placement)
            self.assertEqual(response.status_code, 200, response.text)
            applied_parts = {p.name: p for p in load_parts(self.root / "viewer.glb")}
            for name in preview_parts:
                np.testing.assert_array_equal(preview_parts[name].mesh.vertices, applied_parts[name].mesh.vertices)
            original = {p.name: p for p in load_parts(source)}
            np.testing.assert_array_equal(applied_parts["body"].mesh.vertices, original["body"].mesh.vertices)
            first_revision = project.snapshot()["active_revision"]
            client.post(url + "/apply", json=placement).raise_for_status()
            self.assertEqual(project.snapshot()["active_revision"], first_revision)
            # Reloading a preview after applying must not transform the replacement again.
            response = client.get(url + "/placed", params={"placement": json.dumps(placement)})
            preview.write_bytes(response.content)
            solo = load_parts(preview)
            self.assertEqual(len(solo), 1)
            np.testing.assert_array_equal(solo[0].mesh.vertices, applied_parts["head"].mesh.vertices)
            # Adjust an already applied result, then reset to the original alignment.
            client.post(url + "/apply", json={"offset": [-.3, .2, .1], "rotation": [20, 30, 40], "scale": .8}).raise_for_status()
            client.post(url + "/apply", json={}).raise_for_status()
            reset = {p.name: p for p in load_parts(self.root / "viewer.glb")}
            np.testing.assert_allclose(reset["head"].mesh.bounds.mean(axis=0), [3, 5, 5], atol=1e-6)
            np.testing.assert_allclose(reset["head"].mesh.extents, [3, 1.5, .75], atol=1e-6)
            self.assertEqual(model.read_bytes(), original_model)
            for invalid in ({"scale": 0}, {"offset": [0, 1]}, {"rotation": [float("nan"), 0, 0]}):
                self.assertEqual(client.get(url + "/scene", params={"placement": json.dumps(invalid)}).status_code, 422)
            self.assertEqual(client.post(url + "/apply", json={"scale": -1}).status_code, 422)

    def test_submission_lifecycle(self):
        data = {
            "id": "test", "status": "success", "stage": "completed", "credits": 7,
            "active_round": "round_001", "active_revision": "rev1", "rounds": [self.round],
            "generation": {"gen_model": "P1-20260311", "face_limit": 10000, "image_path": str(self.original)},
        }
        # Changed vertex colors must not influence Mask extraction.
        self.round["revisions"] = [{"name": "rev1", "parts": [{"name": "head", "color": [100, 100, 100]}, {"name": "hair", "color": [80, 80, 80]}]}]
        import trimesh
        scene = trimesh.Scene()
        for name, offset in (("head", (0, 2, 0)), ("hair", (0, 3, 0)), ("body", (0, 0, 0))):
            mesh = trimesh.creation.box()
            mesh.apply_translation(offset)
            scene.add_geometry(mesh, node_name=name, geom_name=name)
        source = self.root / "source.glb"
        scene.export(source)
        self.round["round_dir"] = str(self.root / "round_001")
        self.round["viewer_glb"] = str(source)
        self.round["revisions"][0]["assembled_glb"] = str(source)
        self.round["revisions"][0]["parts"].append({"name": "body", "color": [50, 50, 50]})
        project = Project("test", self.root, data)
        original_round = json.dumps(self.round)
        (self.root / "manifest.json").write_text(json.dumps({"credits": 7, "segment_rounds": [self.round]}))

        class Client:
            def upload_file(inner, path):
                self.assertTrue(Path(path).is_file())
                return "image-token"

            def image_to_model(inner, token, **options):
                self.assertEqual(token, "image-token")
                self.assertEqual(options["model"], "P1-20260311")
                self.assertEqual(options["face_limit"], 10000)
                self.assertFalse(options["texture"])
                self.assertFalse(options["pbr"])
                return "new-task"

            def wait(inner, task_id, callback, cancel_check=None):
                callback({"progress": 100})
                return {"output": {"model_url": "fake-model"}, "credits_consumed": 20}

            def download(inner, url, path):
                if url != "fake-model":
                    with Image.open(self.mask) as image:
                        image.save(path)
                    return
                import trimesh
                trimesh.creation.icosphere(subdivisions=1).export(path)

        request = api.SuperCompleteRequest(part_names=["merged_1"], round_name="round_001", revision_name="rev1")
        with patch.object(api, "_check_key"), patch.object(api, "_project", return_value=project), patch.object(api.threading, "Thread") as thread:
            api.super_complete_project("test", request)
            self.assertEqual(project.snapshot()["status"], "running")
            with self.assertRaises(api.HTTPException) as exc:
                api.super_complete_project("test", request)
            self.assertEqual(exc.exception.status_code, 409)
            worker = thread.call_args.kwargs
            with patch("core.super_completion.make_client", return_value=Client()):
                worker["target"](*worker["args"])
            snap = project.snapshot()
            self.assertEqual(snap["status"], "success", snap.get("error"))
            self.assertEqual(snap["credits"], 27)
            self.assertEqual(snap["active_revision"], "rev1")
            self.assertEqual(len(snap["rounds"][0]["revisions"]), 1)
            self.assertEqual(snap["rounds"][0]["revisions"][0], json.loads(original_round)["revisions"][0])
            self.assertFalse((self.root / "viewer.glb").exists())
            result = snap["super_completions"][0]
            self.assertEqual(result["view_source"], "original")
            self.assertEqual(result["source_image"], str(self.original))
            with Image.open(result["input_image"]) as submitted:
                expected = extract_part_image(self.round, ["head", "hair"], self.original)
                np.testing.assert_array_equal(np.array(submitted), np.array(expected))
            self.assertEqual(result["part_names"], ["head", "hair"])
            self.assertTrue(Path(result["model_glb"]).is_file())
            self.assertTrue(Path(result["preview_glb"]).is_file())
            self.assertEqual(api.super_completion_artifact("test", result["id"], "model").media_type, "model/gltf-binary")
            self.assertEqual(api.super_completion_artifact("test", result["id"], "scene").media_type, "model/gltf-binary")
            self.assertEqual(json.loads(project.path.read_text(encoding="utf-8"))["super_completions"][0]["id"], result["id"])
            api.apply_super_result("test", result["id"])
            self.assertEqual(project.snapshot()["active_revision"], "revision_002")
            self.assertEqual(len(project.snapshot()["rounds"][0]["revisions"]), 2)
            from core.mesh_ops import load_parts
            parts = {p.name: p for p in load_parts(self.root / "viewer.glb")}
            self.assertEqual(set(parts), {"head", "body"})
            # Applying must preserve the automatically aligned preview exactly.
            preview_parts = {p.name: p for p in load_parts(result["preview_glb"])}
            np.testing.assert_array_equal(parts["head"].mesh.vertices, preview_parts["head"].mesh.vertices)
            original = {p.name: p for p in load_parts(source)}
            np.testing.assert_array_equal(parts["body"].mesh.vertices, original["body"].mesh.vertices)


if __name__ == "__main__":
    unittest.main()
