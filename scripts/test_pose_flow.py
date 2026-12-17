"""Offline API contract for the pose view pair and textured multiview GLB."""
import io
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from backend.smart_app import jobstore, main, workflow_agent
from core import config, mock, pose_views, pipeline_smart


def png(color):
    stream = io.BytesIO()
    Image.new("RGB", (64, 96), color).save(stream, "PNG")
    return ("photo.png", stream.getvalue(), "image/png")


class PoseFlowTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.client = TestClient(main.app)
        self.tripo = mock.MockTripoClient()
        for module, attr, value in [
            (main, "PROJECTS", jobstore.ProjectStore()), (main, "SMART_JOBS_DIR", self.root),
            (jobstore, "SMART_JOBS_DIR", self.root), (config, "TRIPO_MOCK", True),
            (mock, "_SLEEP_PER_TICK", 0), (pose_views, "make_client", lambda: self.tripo),
            (pipeline_smart, "make_client", lambda: self.tripo),
        ]:
            p = patch.object(module, attr, value)
            p.start()
            self.addCleanup(p.stop)

    def submit(self, url, files, data=None):
        response = self.client.post(url, files=files, data=data)
        self.assertEqual(response.status_code, 202, response.text)
        project = response.json()["project_id"]
        for _ in range(200):
            state = self.client.get("/api/projects/" + project).json()
            if state["status"] != "running":
                self.assertEqual(state["status"], "success", state)
                return project
            time.sleep(.02)
        self.fail("background job did not finish")

    def test_two_views_to_glb(self):
        outfit, pose = png("pink"), png("black")
        calls = []
        self.tripo.upload_file = lambda path: Path(path).stem
        image_call, model_call = self.tripo.image_to_image, self.tripo.multiview_to_model
        def image(tokens, prompt, **kw):
            calls.append((tokens, prompt, kw))
            return image_call(tokens, prompt, **kw)
        def model(tokens, **kw):
            calls.append((tokens, kw))
            return model_call(tokens, **kw)
        self.tripo.image_to_image = image
        self.tripo.multiview_to_model = model
        def view(side, guide):
            job = self.submit("/api/pose/views/" + side, {"appearance": outfit, "guide": guide})
            self.assertEqual((self.root / job / "input.png").read_bytes(), outfit[1])
            self.assertEqual((self.root / job / "guide.png").read_bytes(), guide[1])
            res = self.client.get("/api/projects/" + job + "/view")
            self.assertEqual(res.status_code, 200)
            return (side + ".png", res.content, "image/png")
        front = view("front", pose)
        back = view("back", front)
        self.assertNotEqual(front[1], back[1])
        self.assertEqual(calls[0][0], ["input", "guide"])
        self.assertNotIn("{{", calls[0][1])
        self.assertIn("正后方", calls[1][1])
        self.assertEqual(calls[1][2]["model"], "chat_image_2.5_sunburst")
        files = {"front": front, "back": back}
        url = "/api/pose/multiview"
        self.assertEqual(self.client.post(url, files=files).status_code, 409)
        self.assertEqual(self.client.post(url, files={**files, "back": front}, data={"confirmed": True}).status_code, 422)
        job = self.submit(url, files, {"confirmed": True, "face_limit": 12000})
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[2][0], [{"front": "input"}, {"back": "back"}])
        self.assertEqual(calls[2][1]["face_limit"], 12000)
        self.assertTrue(calls[2][1]["texture"] and calls[2][1]["pbr"])
        self.assertEqual(self.client.get(f"/api/projects/{job}/model").content[:4], b"glTF")
        self.assertEqual({s["output"] for s in main.recent_projects()}, {"front", "back", "base"})

    def test_prompt_and_slots(self):
        brief = {k: "动作" for k in pose_views.LIMITS}
        with patch.object(pose_views.llm, "chat_completion", return_value=json.dumps(brief)):
            prompt = pose_views.front_prompt(b"left", b"right", True)
        self.assertNotIn("{{", prompt)
        self.assertLessEqual(len(prompt), 1800)
        edge = workflow_agent.Connect(action="connect", source="A", target="B", slot="pose")
        self.assertEqual(edge.slot, "pose")

    def test_rejects_invalid_inputs(self):
        url = "/api/pose/views/front"
        self.assertEqual(self.client.post(url, files={"appearance": png("blue")}).status_code, 422)
        self.assertEqual(self.client.post(url, files={"appearance": png("blue"), "guide": ("guide.png", b"bad")}).status_code, 422)
        self.assertEqual(main.recent_projects(), [])
