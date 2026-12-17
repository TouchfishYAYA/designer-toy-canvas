"""原图 → OpenAI Mask 的离线回归；不调用付费 API。"""
from __future__ import annotations

import base64
import io
import json
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import Mock, patch
from types import SimpleNamespace

import httpx
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from core import config, llm, pipeline_smart as pipeline
from core.errors import PipelineCancelled, TripoError


def png(color: str, size=(32, 24)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, color).save(out, format="PNG")
    return out.getvalue()


class OpenAIMaskTests(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.original = self.root / "input.png"
        self.original.write_bytes(png("red"))
        self.rendered = self.root / "generated.png"
        self.rendered.write_bytes(png("blue"))
        self.manifest = self.root / "manifest.json"
        self.manifest.write_text(json.dumps({
            "generation": {"image_path": str(self.original), "rendered_image": str(self.rendered)},
            "credits": 25,
        }))
        for name, value in {
            "TRIPO_MOCK": False, "TRIPO_API_KEY": "", "OPENAI_API_KEY": "test-key",
            "OPENAI_BASE_URL": "https://api.openai.com/v1",
            "OPENAI_IMAGE_MODEL": "test-image-model",
        }.items():
            self.stack.enter_context(patch.object(config, name, value))
        self.stack.enter_context(patch.object(config, "resolve_proxy", return_value=None))
        self.tripo = self.stack.enter_context(patch.object(
            pipeline, "make_client", side_effect=AssertionError("Mask must not create a Tripo client")
        ))

    def response(self, encoded=None):
        return httpx.Response(200, json={
            "data": [{"b64_json": encoded if encoded is not None else base64.b64encode(png("lime")).decode()}],
            "usage": {"total_tokens": 123},
        })

    def test_original_reaches_both_openai_stages_and_saves_candidate(self):
        with patch.object(llm, "generate_segment_labels", return_value="head, body") as labels, \
             patch.object(httpx, "post", return_value=self.response()) as post:
            result = pipeline.run_mask_generate(self.root, "split head and body")
        self.assertEqual(labels.call_args.args[0], self.original)
        self.assertEqual(post.call_args.args[0], "https://api.openai.com/v1/images/edits")
        params = post.call_args.kwargs
        self.assertEqual(params["data"]["model"], "test-image-model")
        self.assertEqual(params["data"]["output_format"], "png")
        with Image.open(io.BytesIO(params["files"]["image"][1])) as source:
            self.assertEqual(source.getpixel((0, 0)), (255, 0, 0))
        with Image.open(result["candidate_path"]) as candidate:
            self.assertEqual(candidate.getpixel((0, 0)), (0, 255, 0))
        entry = result["chat"]["messages"][-1]
        self.assertEqual(entry["source_image"], str(self.original))
        self.assertEqual(entry["image_provider"], "openai")
        self.assertEqual(entry["image_usage"], {"total_tokens": 123})
        self.assertEqual(result["credits"], 0)
        self.assertEqual(json.loads(self.manifest.read_text())["credits"], 25)
        self.tripo.assert_not_called()

    def test_missing_original_does_not_fall_back_to_render(self):
        self.original.unlink()
        with patch.object(httpx, "post") as post, self.assertRaisesRegex(ValueError, "缺少上传原图"):
            pipeline.run_mask_generate(self.root, "split parts")
        post.assert_not_called()

    def test_failure_retry_preserves_history_without_duplicate_message(self):
        with patch.object(llm, "generate_segment_labels", return_value="head, body"), \
             patch.object(httpx, "post", return_value=httpx.Response(429, text="rate limited")):
            with self.assertRaisesRegex(TripoError, "HTTP 429"):
                pipeline.run_mask_generate(self.root, "split parts")
        failed = json.loads(self.manifest.read_text())["mask_chat"]
        self.assertEqual(failed["candidates"], 0)
        self.assertFalse((self.root / "mask_chat/candidate_001.png").exists())
        with patch.object(llm, "generate_segment_labels", return_value="head, body"), \
             patch.object(httpx, "post", return_value=self.response()):
            result = pipeline.run_mask_generate(self.root, "split parts", retry=True)
        self.assertEqual(result["chat"]["candidates"], 1)
        self.assertEqual(sum(m["role"] == "user" for m in result["chat"]["messages"]), 1)

    def test_invalid_images_are_rejected(self):
        responses = [
            self.response("not base64"),
            self.response(base64.b64encode(b"not an image").decode()),
            httpx.Response(200, json={"data": []}),
            httpx.Response(200, text="invalid json"),
        ]
        for response in responses:
            with self.subTest(response=response), patch.object(httpx, "post", return_value=response):
                with self.assertRaisesRegex(TripoError, "未返回有效"):
                    llm.generate_mask(self.original, "mask")

    def test_multiturn_and_local_edits_remain_in_context(self):
        with patch.object(llm, "generate_segment_labels", return_value="head, body") as labels, \
             patch.object(httpx, "post", return_value=self.response()) as post:
            pipeline.run_mask_generate(self.root, "split head and body")
            result = pipeline.run_mask_generate(
                self.root, "keep head red", edited_mask_context="head, combined body",
                edited_mask=png("green"),
            )
        self.assertEqual(labels.call_args.kwargs["requests"], ["split head and body", "keep head red"])
        self.assertEqual(labels.call_args.kwargs["edited_mask"], png("green"))
        prompt = post.call_args.kwargs["data"]["prompt"]
        for text in ["split head and body", "keep head red", "combined body"]:
            self.assertIn(text, prompt)
        self.assertEqual(result["chat"]["candidates"], 2)

    def test_cancel_after_generation_does_not_publish_candidate(self):
        with patch.object(llm, "generate_segment_labels", return_value="head"), \
             patch.object(httpx, "post", return_value=self.response()):
            from unittest.mock import Mock
            cancel = Mock(side_effect=[False, False, True])
            with self.assertRaises(PipelineCancelled):
                pipeline.run_mask_generate(self.root, "head", cancel_check=cancel)
        self.assertEqual(json.loads(self.manifest.read_text())["mask_chat"]["candidates"], 0)
        self.assertFalse((self.root / "mask_chat/candidate_001.png").exists())

    def test_mask_endpoint_does_not_require_tripo_key(self):
        from backend.smart_app import main
        with patch.object(main, "_project") as project, patch.object(main.threading, "Thread"):
            project.return_value.snapshot.return_value = {
                "generation": {"image_path": str(self.original)}, "status": "success",
            }
            response = main.mask_chat("test", main.MaskChatRequest(message="head"))
        self.assertEqual(response, {"status": "running"})

    def test_create_pipeline_sends_openai_mask_to_tripo_for_both_qualities(self):
        from core.mock import MockTripoClient
        for quality, model, faces in [("high", pipeline.HIGH_POLY_MODEL, 100000),
                                      ("low", pipeline.LOW_POLY_MODEL, 10000)]:
            with self.subTest(quality=quality):
                client = MockTripoClient()
                uploads = []
                events = []
                image_data = png("lime")

                def generate(image, prompt):
                    self.assertEqual(image, self.original)
                    self.assertEqual(uploads, [], "OpenAI Mask must finish before Tripo starts")
                    return image_data, {"total_tokens": 123}

                def upload(path):
                    uploads.append(Path(path))
                    return f"upload_{len(uploads)}"

                with patch.object(llm, "generate_segment_labels", return_value="head, body") as labels, \
                     patch.object(llm, "generate_mask", side_effect=generate), \
                     patch("core.mock._SLEEP_PER_TICK", 0), \
                     patch.object(client, "upload_file", side_effect=upload), \
                     patch.object(client, "image_to_model", wraps=client.image_to_model) as model_call, \
                     patch.object(client, "mesh_segment", wraps=client.mesh_segment) as segment, \
                     patch.object(client, "smart_segment", side_effect=AssertionError("No smartsegment")):
                    workdir = self.root / quality
                    result = pipeline.run_openai_mask_segment_round(
                        workdir, self.original,
                        pipeline.PipelineOptions(model_quality=quality, face_limit=faces,
                                                 granularity="fine", hint="separate head"),
                        lambda stage, pct, text: events.append(pct), client=client,
                    )
                manifest = json.loads((workdir / "manifest.json").read_text())
                self.assertEqual(labels.call_args.kwargs["granularity"], "fine")
                self.assertIn("separate head", labels.call_args.kwargs["requests"])
                self.assertEqual(uploads[0], self.original)
                self.assertEqual(uploads[1].read_bytes(), image_data)
                self.assertEqual(model_call.call_args.args, ("upload_1",))
                self.assertEqual(model_call.call_args.kwargs["model"], model)
                self.assertEqual(model_call.call_args.kwargs["face_limit"], faces)
                self.assertEqual(segment.call_args.args, (manifest["generation"]["task_id"],))
                self.assertEqual(segment.call_args.kwargs["ref_image"], "upload_2")
                self.assertEqual(segment.call_args.kwargs["model"], "v2.0-20260430")
                self.assertEqual(result.seg_type, "mask")
                self.assertEqual(result.prompt, "head, body")
                self.assertEqual(Path(result.mask_image).read_bytes(), image_data)
                self.assertEqual(manifest["mask_chat"]["messages"][-1]["image_provider"], "openai")
                self.assertEqual(manifest["credits"], 60)
                self.assertEqual(events, sorted(events))
                self.assertEqual(events[-1], 100)

    def test_resegment_uses_fresh_original_mask_and_preserves_base(self):
        from core.mock import MockTripoClient
        client = MockTripoClient()
        manifest = json.loads(self.manifest.read_text())
        manifest.update(segment_rounds=[{"name": "round_001"}], active_round="round_001", tasks={})
        manifest["generation"]["task_id"] = "existing-base-task"
        self.manifest.write_text(json.dumps(manifest))
        original_generation = manifest["generation"].copy()
        events = []
        with patch.object(llm, "generate_segment_labels", return_value="head, body") as labels, \
             patch.object(llm, "generate_mask", return_value=(png("lime"), {})) as mask, \
             patch("core.mock._SLEEP_PER_TICK", 0), \
             patch.object(client, "upload_file", return_value="fresh-mask-token") as upload, \
             patch.object(client, "mesh_segment", wraps=client.mesh_segment) as segment, \
             patch.object(client, "smart_segment", side_effect=AssertionError("No Tripo smartsegment")), \
             patch.object(client, "image_to_model", side_effect=AssertionError("Do not rebuild base")), \
             patch.object(client, "image_to_image", side_effect=AssertionError("No Tripo mask")):
            result = pipeline.run_openai_mask_resegment_round(
                self.root, pipeline.PipelineOptions(granularity="fine", hint="separate face and hair"),
                lambda stage, pct, text: events.append(pct), client=client,
            )
        self.assertEqual(mask.call_args.args[0], self.original)
        self.assertEqual(labels.call_args.args[0], self.original)
        self.assertEqual(labels.call_args.kwargs["granularity"], "fine")
        self.assertIn("separate face and hair", labels.call_args.kwargs["requests"])
        self.assertEqual(upload.call_count, 1)
        self.assertEqual(Path(upload.call_args.args[0]).read_bytes(), png("lime"))
        segment.assert_called_once_with("existing-base-task", model="v2.0-20260430", ref_image="fresh-mask-token")
        saved = json.loads(self.manifest.read_text())
        self.assertEqual(saved["generation"], original_generation)
        self.assertEqual(saved["segment_rounds"][0], manifest["segment_rounds"][0])
        self.assertEqual(result.round_name, "round_002")
        self.assertEqual(result.seg_type, "mask")
        self.assertEqual(Path(result.mask_image).read_bytes(), png("lime"))
        self.assertEqual(events, sorted(events))
        self.assertEqual(events[-1], 100)

    def test_resegment_failures_never_fall_back_to_tripo_mask(self):
        client = Mock()
        with patch.object(llm, "generate_segment_labels", return_value="head"), \
             patch.object(llm, "generate_mask", side_effect=TripoError("OpenAI unavailable")):
            with self.assertRaisesRegex(TripoError, "OpenAI unavailable"):
                pipeline.run_openai_mask_resegment_round(self.root, client=client)
        self.original.unlink()
        with self.assertRaisesRegex(ValueError, "缺少上传原图"):
            pipeline.run_openai_mask_resegment_round(self.root, client=client)
        self.assertEqual(client.mock_calls, [])

    def test_resegment_http_dispatch_and_preflight(self):
        from fastapi.testclient import TestClient
        from backend.smart_app import main, jobstore
        project = jobstore.Project("test", self.root, {
            "generation": {"image_path": str(self.original)}, "status": "success",
        })
        thread = Mock()
        with patch.object(main, "_project", return_value=project), \
             patch.object(main, "threading", SimpleNamespace(Thread=thread)), \
             patch.object(config, "TRIPO_API_KEY", "test-tripo"):
            api = TestClient(main.app)
            url = "/api/projects/test/resegment"
            with patch.object(config, "OPENAI_API_KEY", ""):
                self.assertEqual(api.post(url, json={}).status_code, 409)
                thread.assert_not_called()
            response = api.post(url, json={"hint": "separate hair", "granularity": "fine"})
            self.assertEqual(response.status_code, 202, response.text)
            self.assertIs(thread.call_args.kwargs["target"], main._run_openai_mask_resegment)
            self.assertEqual(thread.call_args.kwargs["args"][1].granularity, "fine")
            self.assertEqual(project.snapshot()["stage"], "mask")
            self.assertEqual(project.snapshot()["status"], "running")
            thread.reset_mock()
            self.assertEqual(api.post(url, json={}).status_code, 409)
            thread.assert_not_called()
            project.update(status="success")
            self.original.unlink()
            self.assertEqual(api.post(url, json={}).status_code, 409)
            thread.assert_not_called()

    def test_initial_mask_failure_does_not_start_tripo(self):
        client = Mock()
        with patch.object(llm, "generate_segment_labels", return_value="head"), \
             patch.object(llm, "generate_mask", side_effect=TripoError("OpenAI unavailable")):
            with self.assertRaisesRegex(TripoError, "OpenAI unavailable"):
                pipeline.run_openai_mask_segment_round(self.root / "failed", self.original, client=client)
        self.assertEqual(client.mock_calls, [])

    def test_create_http_routes_default_and_uploaded_mask_and_requires_openai(self):
        from fastapi.testclient import TestClient
        from backend.smart_app import main, jobstore
        thread = Mock()
        with patch.object(jobstore, "SMART_JOBS_DIR", self.root / "projects"), \
             patch.object(main, "PROJECTS", jobstore.ProjectStore()), \
             patch.object(main, "threading", SimpleNamespace(Thread=thread)), \
             patch.object(config, "TRIPO_API_KEY", "test-tripo"):
            api = TestClient(main.app)
            for guided in [False, True]:
                files = {"image": ("input.png", self.original.read_bytes(), "image/png")}
                if guided:
                    files["mask_image"] = ("mask.png", png("lime"), "image/png")
                response = api.post("/api/projects", files=files, data={"hint": "separate head"})
                self.assertEqual(response.status_code, 202, response.text)
                target = main._run_reference_mask_segment if guided else main._run_openai_mask_segment
                self.assertIs(thread.call_args.kwargs["target"], target)
                project = main.PROJECTS.get(response.json()["project_id"])
                self.assertEqual(project.snapshot()["input_mode"], "reference_mask" if guided else "openai_mask")
            with patch.object(config, "OPENAI_API_KEY", ""):
                thread.reset_mock()
                response = api.post("/api/projects", files={"image": ("in.png", png("red"), "image/png")})
                self.assertEqual(response.status_code, 409)
                thread.assert_not_called()
                response = api.post("/api/projects", files=files)
                self.assertEqual(response.status_code, 202, response.text)


if __name__ == "__main__":
    unittest.main()
