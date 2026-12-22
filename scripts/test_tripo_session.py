"""No live account, paid calls or writes to the user's config or jobs."""
import io
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient
from PIL import Image

from backend.smart_app import jobstore, main
from core import config, llm, pipeline_smart, pose_views
from core.errors import TripoError
from core.tripo_client import TripoClient


def headers(site):
    return {"Authorization": "Bearer test-only-" + site, "X-Tripo-Region": site}


def completion(text):
    return httpx.Response(200, json={"choices": [{"message": {"content": text}}]})


class TripoSessionTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        for module, name, value in (
            (config, "TRIPO_MOCK", False), (config, "ENV_FILE", self.root / ".env"),
            (config, "resolve_proxy", lambda: None), (jobstore, "SMART_JOBS_DIR", self.root),
            (main, "PROJECTS", jobstore.ProjectStore()),
        ):
            replacement = patch.object(module, name, value)
            replacement.start()
            self.addCleanup(replacement.stop)

    def test_validation_does_not_change_server_or_anonymous_requests(self):
        def balance(client):
            self.assertEqual(client.api_key, "test-only-cn")
            self.assertEqual(client.base_url, config.TRIPO_REGIONS["cn"])
            return {"balance": 8.5}
        with patch.object(TripoClient, "balance", balance):
            result = self.client.post("/api/settings/verify", headers=headers("cn"))
        self.assertEqual(result.json(), {"balance": 8.5})
        self.assertEqual(result.headers["cache-control"], "no-store")
        self.assertNotIn("test-only", self.client.get("/api/settings").text)
        for route in ("api-key", "proxy"):
            self.assertIn(self.client.post("/api/settings/" + route, json={"api_key": "old"}).status_code, (404, 405))
        self.assertFalse(config.ENV_FILE.exists())
        self.assertFalse(config.tripo_session().key)
        with patch.dict(os.environ, {"TRIPO_API_KEY": "old"}):
            self.assertEqual(self.client.post("/api/settings/verify").status_code, 400)
            with self.assertRaises(TripoError):
                TripoClient()
        invalid = self.client.post("/api/settings/verify", headers=headers("custom"))
        self.assertEqual(invalid.status_code, 400)
        self.assertNotIn("test-only", invalid.text)

    def test_two_detached_jobs_keep_own_region_and_do_not_write_keys(self):
        ready = threading.Barrier(3, timeout=8)
        finished = threading.Barrier(3, timeout=8)
        observed = {}
        def worker(project, message, *args, **kwargs):
            try:
                ready.wait()  # Both requests have already returned.
                client = TripoClient()
                observed[message] = (client.api_key, client.base_url, config.tripo_session().key)
                client.close()
                main._fail(project, ValueError("provider echoed " + client.api_key))
            finally:
                finished.wait()
        with patch.object(main, "_run_mask_chat", worker):
            for site in ("cn", "intl"):
                res = self.client.post("/api/image-mask", headers=headers(site),
                                       data={"message": site}, files={"image": ("test.png", b"test")})
                self.assertEqual(res.status_code, 202)
            ready.wait()
            finished.wait()
        for site, base in config.TRIPO_REGIONS.items():
            key = "test-only-" + site
            self.assertEqual(observed[site], (key, base, key))
        self.assertEqual(len(list(self.root.rglob("project.json"))), 2)
        for path in self.root.rglob("project.json"):
            self.assertNotIn("test-only-", path.read_text())

    def test_agents_and_multimodal_tools_use_selected_tripo_site(self):
        plan = {"message": "设置视角", "nodes": [], "edges": [], "catalog": {}}
        project = main.PROJECTS.create("demo")
        project.update(active_round="demo")
        with patch.object(llm.httpx, "post", side_effect=[
            completion('{"message":"完成","operations":[]}'), completion('{"action":"reset"}'),
            completion("head, body"), completion(json.dumps({k: "example" for k in pose_views.LIMITS})),
        ]) as post:
            self.assertEqual(self.client.post("/api/workflow-agent", json=plan, headers=headers("cn")).status_code, 200)
            action = self.client.post(f"/api/projects/{project.id}/canvas-agent", headers=headers("intl"),
                                      json={"message": "恢复默认视角", "parts": [], "selection": []})
            self.assertEqual(action.json(), {"action": "reset"})
            with config.use_tripo(config.TripoSession("cn", "test-only-cn")):
                # A large copy must be reduced for chat without changing the source.
                photo = self.root / "large.png"
                Image.new("RGB", (1200, 1200), "red").save(photo, compress_level=0)
                self.assertGreater(photo.stat().st_size, llm.MAX_CHAT_BODY)
                self.assertEqual(llm.generate_segment_labels(photo, edited_mask=photo), "head, body")
                pose_views.front_prompt(photo, photo, True)
                self.assertGreater(photo.stat().st_size, llm.MAX_CHAT_BODY)
        self.assertEqual(post.call_count, 4)
        chat_model = self.client.get("/api/settings").json()["chat_model"]
        self.assertEqual(chat_model, config.TRIPO_CHAT_MODEL)
        for i, req in enumerate(post.call_args_list):
            site = "intl" if i == 1 else "cn"
            self.assertEqual(req.args[0], config.TRIPO_REGIONS[site] + "/openai/chat/completions")
            self.assertEqual(req.kwargs["headers"]["Authorization"], headers(site)["Authorization"])
            self.assertFalse(req.kwargs["follow_redirects"])
            content = req.kwargs["content"]
            self.assertNotIn(b"test-only-", content)
            self.assertLessEqual(len(content), llm.MAX_CHAT_BODY)
            body = json.loads(content)
            self.assertEqual(body["model"], chat_model)
            if i >= 2:
                self.assertEqual(sum(p["type"] == "image_url" for p in body["messages"][-1]["content"]), 1 if i == 2 else 2)
            if i == 2:
                from base64 import b64decode
                encoded = body["messages"][-1]["content"][1]["image_url"]["url"].split(",", 1)[1]
                with Image.open(io.BytesIO(b64decode(encoded))) as paired:
                    self.assertEqual(paired.size, (1536, 768))

    def test_no_server_key_fallback_for_chat_or_modeling(self):
        with patch.dict(os.environ, {"TRIPO_API_KEY": "server"}), \
                patch.object(llm.httpx, "post") as post:
            with self.assertRaises(TripoError):
                llm.chat_completion({"messages": []})
            reply = self.client.post("/api/image-mask", data={"message": "分割"},
                                     files={"image": ("test.png", b"test")})
            self.assertEqual(reply.status_code, 400)
            self.assertEqual(main.recent_projects(), [])
            post.assert_not_called()

    def test_retired_openai_endpoint_and_headers_do_not_select_another_provider(self):
        self.assertIn(self.client.post("/api/settings/openai/verify").status_code, (404, 405))
        payload = {"message": "整理画布", "nodes": [], "edges": [], "catalog": {}}
        legacy = {"X-OpenAI-Key": "legacy-key", "X-OpenAI-Model": "gpt-4.1-mini",
                  "X-OpenAI-Base-URL": "https://relay.example/v1"}
        with patch.object(llm.httpx, "post", return_value=completion('{"message":"完成","operations":[]}')) as post:
            reply = self.client.post("/api/workflow-agent", json=payload, headers={**headers("cn"), **legacy})
        self.assertEqual(reply.status_code, 200)
        self.assertEqual(post.call_args.args[0], config.TRIPO_REGIONS["cn"] + "/openai/chat/completions")
        self.assertEqual(post.call_args.kwargs["headers"]["Authorization"], headers("cn")["Authorization"])

    def test_image_mask_node_can_continue_chat_with_edited_mask_context(self):
        project = main.PROJECTS.create("image-mask-node")
        project.update(workflow_output="image", status="success", stage="image_mask")
        image = Image.new("RGB", (2, 2), "white")
        raw = io.BytesIO()
        image.save(raw, format="PNG")
        (project.workdir / "input.png").write_bytes(raw.getvalue())
        observed = []
        done = threading.Event()

        def worker(*args, **kwargs):
            observed.append((args[0].id, args[1], kwargs["reference_image"], kwargs["edited_mask"],
                             kwargs["edited_mask_context"], kwargs["mask_chat_context_id"]))
            done.set()

        mask = Image.new("RGB", (2, 2), "red")
        mask_data = io.BytesIO()
        mask.save(mask_data, format="PNG")
        context_id = "12345678-1234-1234-1234-123456789abc"
        with patch.object(main, "_run_mask_chat", worker):
            response = self.client.post("/api/projects/" + project.id + "/mask-chat-image",
                headers=headers("cn"), data={"message": "把帽子分开", "labels": json.dumps({"hair": "#FF0000"}),
                                            "context_id": context_id},
                files={"image": ("edited-mask.png", mask_data.getvalue(), "image/png")})
        self.assertEqual(response.status_code, 202, response.text)
        self.assertTrue(done.wait(2))
        self.assertEqual(observed[0][0:2], (project.id, "把帽子分开"))
        self.assertEqual(observed[0][2], project.workdir / "input.png")
        self.assertEqual(observed[0][3], mask_data.getvalue())
        self.assertEqual(observed[0][4], "Current Mask labels and colors: hair: #FF0000")
        self.assertEqual(observed[0][5], context_id)
        self.assertEqual(project.snapshot()["mask_chat"]["messages"][-1]["context_id"], context_id)

    def test_merged_mask_replaces_old_chat_split_for_next_candidate(self):
        workdir = self.root / "merged-mask"
        workdir.mkdir()
        original = workdir / "input.png"
        original.write_bytes(b"original-image")
        edited = b"merged-mask-image"
        (workdir / "manifest.json").write_text(json.dumps({
            "generation": {"image_path": str(original)},
            "segment_rounds": [],
            "active_round": None,
            "mask_chat": {"messages": [
                {"role": "user", "text": "separate eyes from face"},
                {"role": "assistant", "text": "old", "labels": "face, eyes, hair"},
            ], "labels": "face, eyes, hair", "candidates": 1, "credits": 0},
        }))

        class Client:
            def __init__(self):
                self.uploads = []
                self.image_input = None
                self.prompt = ""

            def upload_file(self, path):
                self.uploads.append((Path(path), Path(path).read_bytes()))
                return f"token-{len(self.uploads)}"

            def image_to_image(self, image, prompt, **kwargs):
                self.image_input, self.prompt = image, prompt
                return "task"

            def wait(self, *args):
                return {"credits_consumed": 0}

            def image_output_url(self, task):
                return "candidate-url"

            def download(self, url, path):
                Path(path).write_bytes(b"candidate")

        client = Client()
        with patch.object(llm, "generate_segment_labels", return_value="face, hair") as labeler:
            result = pipeline_smart.run_mask_generate(
                workdir, "make the hair larger", client=client,
                reference_image=original, edited_mask=edited,
                edited_mask_labels={"face": "#FF0000", "hair": "#00FF00"},
                edited_mask_context="Current Mask labels and colors: face: #FF0000, hair: #00FF00",
                mask_chat_context_id="12345678-1234-1234-1234-123456789abc",
            )
        self.assertEqual(labeler.call_args.kwargs["requests"], ["make the hair larger"])
        self.assertIsNone(labeler.call_args.kwargs["previous_labels"])
        self.assertEqual(labeler.call_args.kwargs["edited_mask"], edited)
        self.assertEqual(client.image_input, ["token-1", "token-2"])
        self.assertEqual([data for _, data in client.uploads], [b"original-image", edited])
        self.assertNotIn("eyes", client.prompt)
        self.assertIn("face: #FF0000", client.prompt)
        self.assertEqual(result["chat"]["messages"][0]["text"], "separate eyes from face")
        self.assertEqual(result["chat"]["messages"][-1]["label_colors"],
                         {"face": "#FF0000", "hair": "#00FF00"})
        self.assertEqual(result["chat"]["messages"][-1]["context_id"],
                         "12345678-1234-1234-1234-123456789abc")

    def test_errors_are_sanitized_and_local_commands_work_without_key(self):
        with patch.object(llm.httpx, "post", return_value=httpx.Response(401, text="test-only-cn")) as post:
            payload = {"message": "生成 Mask 再分割", "nodes": [], "edges": [], "catalog": {}}
            self.assertTrue(self.client.post("/api/workflow-agent", json=payload).json()["operations"])
            post.assert_not_called()
            reply = self.client.post("/api/workflow-agent", json=payload, headers=headers("cn"))
            self.assertEqual(reply.status_code, 502)
            self.assertNotIn("test-only", reply.text)
            self.assertIn("401", reply.text)
