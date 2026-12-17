"""Hosted projects and keys must never cross a platform account boundary."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from backend.smart_app import jobstore, main
from core import config


class PlatformTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        for module, name, value in [
            (config, "PLATFORM_GATE", True), (config, "TRIPO_MOCK", False),
            (jobstore, "SMART_JOBS_DIR", Path(temporary.name)), (main, "PROJECTS", jobstore.ProjectStore()),
        ]:
            change = patch.object(module, name, value)
            change.start()
            self.addCleanup(change.stop)

    def test_account_switch_and_disjoint_projects(self):
        def profile(url, headers):
            self.assertEqual(url, "https://wxdemo.tripolabs.com/v1/me")
            who = {"Bearer a.b.c": 34, "Bearer d.e.f": 68}.get(headers["Authorization"])
            return httpx.Response(200 if who else 401, json={"id": who}, request=httpx.Request("GET", url))
        first = {"X-Toy-Session": "a.b.c"}
        second = {"X-Toy-Session": "d.e.f"}
        with patch.object(httpx.AsyncClient, "get", side_effect=profile):
            get = self.client.get
            self.assertEqual(get("/api/settings").status_code, 401)
            self.assertEqual(get("/api/projects", headers={"X-Toy-Session": "bad.bad.bad"}).status_code, 401)
            a = get("/api/settings", headers=first).json()["workspace"]
            b = get("/api/settings", headers=second).json()["workspace"]
            self.assertNotEqual(a, b)
            with config.use_tripo(config.TripoSession(workspace=a)):
                project = main.PROJECTS.create("first")
                project.update(status="success")
            self.assertEqual(get("/api/projects", headers=first).json()[0]["id"], project.id)
            self.assertEqual(get("/api/projects", headers=second).json(), [])
            path = "/api/projects/" + project.id
            self.assertEqual(get(path, headers=first).status_code, 200)
            self.assertEqual(get(path, headers=second).status_code, 404)
            self.assertEqual(self.client.post(path + "/cancel", headers=second).status_code, 404)
            self.assertEqual(self.client.post(path + "/fork", headers=second).status_code, 404)
            self.assertEqual(get(path + "/model", headers=second).status_code, 404)
            stale = {**second, "X-Workbench-Scope": a, "Authorization": "Bearer demo", "X-Tripo-Region": "cn"}
            self.assertEqual(self.client.post("/api/settings/verify", headers=stale).status_code, 409)

    def test_platform_down_never_falls_back_to_shared_storage(self):
        with patch.object(httpx.AsyncClient, "get", side_effect=httpx.ConnectError("offline")):
            resp = self.client.get("/api/projects", headers={"X-Toy-Session": "a.b.c"})
            self.assertEqual(resp.status_code, 503)
            self.assertNotIn("a.b.c", resp.text)
        with self.assertRaises(RuntimeError):
            main.recent_projects()
