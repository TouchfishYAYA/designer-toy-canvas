"""Offline regressions for task recovery and per-project cancellation."""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend.smart_app import jobstore, main
from core.errors import PipelineCancelled


class WorkflowTasks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = jobstore.ProjectStore()
        for module, attr, value in [
            (main, "PROJECTS", self.store),
            (main, "SMART_JOBS_DIR", self.root),
            (jobstore, "SMART_JOBS_DIR", self.root),
        ]:
            change = patch.object(module, attr, value)
            change.start()
            self.addCleanup(change.stop)

    def test_cancellation_does_not_overwrite_or_interrupt_sibling(self):
        first, second = self.store.create(), self.store.create()
        self.assertEqual(main.cancel_project(first.id)["status"], "stopping")
        self.assertTrue(first.cancel_requested())
        self.assertFalse(second.cancel_requested())
        with self.assertRaises(PipelineCancelled):
            main._progress(first)("generate", 50, "late")
        with self.assertRaises(main.HTTPException):
            main._reserve_task(first, "segment", "blocked")
        self.assertFalse(first.finish_task(lambda data: self.fail("late result was saved")))
        self.assertEqual(main.cancel_project(first.id)["status"], "cancelled")
        self.assertEqual(first.snapshot()["message"], "已停止")
        main._progress(second)("generate", 50, "working")
        self.assertEqual(second.snapshot()["progress"], 50)
        main._reserve_task(first, "segment", "retry")
        self.assertFalse(first.cancel_requested())

    def test_cancel_before_submission_prevents_followups(self):
        project = self.store.create()
        def generate(*args, cancel_check, **kwargs):
            main.cancel_project(project.id)
            self.assertTrue(cancel_check())
            raise PipelineCancelled("cancelled")
        with patch.object(main, "run_generate_base", side_effect=generate):
            main._run_base(project, self.root / "input.png", main.PipelineOptions())
        self.assertEqual(project.snapshot()["status"], "cancelled")
        self.assertIsNone(project.snapshot()["error"])
        self.assertIsNone(project.snapshot()["generation"])

    def test_history_handles_legacy_tasks_and_omits_credentials(self):
        project = self.store.create()
        project.update(stage="generate", progress=37)
        (project.workdir / "input.png").write_bytes(b"reference")
        (project.workdir / "input_mask.png").write_bytes(b"mask")
        summary = main.recent_projects()[0]
        self.assertEqual((summary["output"], summary["status"]), ("base", "running"))
        self.assertEqual(Path(main.project_input_image(project.id).path).read_bytes(), b"reference")
        self.assertEqual(Path(main.project_input_image(project.id, True).path).read_bytes(), b"mask")
        project.update(status="success", stage="generated", generation={"file_token": "secret"})
        self.assertEqual(main.cancel_project(project.id)["status"], "success")
        restored = jobstore.ProjectStore().get(project.id)
        self.assertEqual(restored.snapshot()["status"], "success")
        self.assertNotIn("secret", str(main.recent_projects()))
        self.assertEqual(main.recent_projects()[0]["output"], "base")

    def test_stopping_on_restart_is_terminal(self):
        project = self.store.create()
        main.cancel_project(project.id)
        recovered = jobstore.ProjectStore().get(project.id)
        self.assertEqual(recovered.snapshot()["status"], "cancelled")
        self.assertFalse(recovered.cancel_requested())


if __name__ == "__main__":
    unittest.main()
