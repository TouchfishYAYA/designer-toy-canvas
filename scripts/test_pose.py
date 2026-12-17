"""Offline API checks. Set POSE_TEST_WEIGHTS=1 for real CPU inference."""
from importlib.util import find_spec
import io
import os
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image
import numpy as np

from backend.smart_app.main import app
from core.pose_detector.algorithm import CARTOON, HUMAN, LIMBS, PoseError, detect


def image():
    out = io.BytesIO()
    Image.new("RGB", (128, 128), "white").save(out, format="PNG")
    return out.getvalue()


def prediction(n, usable):
    class Scores(np.ndarray):
        def argsort(self, descending):
            return np.argsort(-np.asarray(self))
    class Boxes:
        conf = np.array([.97, .8]).view(Scores)
        def __len__(self):
            return len(self.conf)
    xy = np.zeros((2, n, 2))
    if usable:
        xy[1, :, :] = [.4, .6]
    return SimpleNamespace(boxes=Boxes(), keypoints=SimpleNamespace(xyn=xy, conf=np.ones((2, n)) * .9))


class PoseTest(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)

    def post(self, data, **kwargs):
        return self.client.post("/api/pose/detect", files={"image": ("input.png", data, "image/png")}, data=kwargs)

    def test_invalid(self):
        self.assertEqual(self.post(b"bad").status_code, 422)
        self.assertEqual(self.post(image(), confidence=0).status_code, 422)

    def test_inference_failure(self):
        with patch("backend.smart_app.pose._infer", side_effect=PoseError("POSE_WEIGHTS", "missing")):
            self.assertEqual(self.post(image()).status_code, 503)

    def test_fallback_and_subject(self):
        calls = []
        def get(name):
            calls.append(name)
            return SimpleNamespace(predict=lambda *a, **k: [prediction(17 if name == HUMAN else 22, name == CARTOON)])
        with patch("backend.smart_app.pose._infer", lambda image, conf: detect(SimpleNamespace(get=get), image.file, conf)):
            report = self.post(image()).json()
        self.assertEqual(calls, [HUMAN, CARTOON])
        self.assertEqual(report["detector"], "cartoon22")
        self.assertEqual(report["confidence"], .8)
        self.assertEqual(len(report["points"]), 22)
        self.assertTrue(all(report["joint_confidence"][k] == 1 for k in LIMBS))

    @unittest.skipUnless(os.getenv("POSE_TEST_WEIGHTS") == "1", "requires the local YOLO weights")
    def test_cpu(self):
        # Public regression image shipped with the local inference library.
        photo = Path(find_spec("ultralytics").origin).parent / "assets" / "bus.jpg"
        response = self.post(photo.read_bytes())
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["detector"], "human17")
        self.assertEqual(set(response.json()["points"]), set(LIMBS))
        blank = self.post(image())
        self.assertEqual(blank.status_code, 422, blank.text)
        self.assertIn("真人和卡通", blank.json()["detail"])
