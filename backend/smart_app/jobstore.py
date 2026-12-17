"""智能分割服务的进程内项目状态：dict 存储 + queue.Queue 广播（SSE 用）。

项目数据持久化到 jobs/smart/<id>/project.json。
"""
from __future__ import annotations

import json
import re
import queue
import shutil
import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from core import config

SMART_JOBS_DIR = config.JOBS_DIR / "smart"


def project_root() -> Path:
    scope = config.tripo_session().workspace
    if config.PLATFORM_GATE and not scope:
        raise RuntimeError("平台工作区未经验证")
    return SMART_JOBS_DIR / scope if scope else SMART_JOBS_DIR


@dataclass
class Project:
    """持久化项目状态及进程内 SSE 广播。"""

    id: str
    workdir: Path
    data: dict
    _subscribers: list[queue.Queue] = field(default_factory=list)
    _lock: threading.RLock = field(default_factory=threading.RLock)

    @property
    def path(self) -> Path:
        return self.workdir / "project.json"

    def snapshot(self) -> dict:
        with self._lock:
            return json.loads(json.dumps(self.data, ensure_ascii=False))

    def save(self) -> None:
        tmp = self.path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self.data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.path)

    def update(self, **fields) -> None:
        with self._lock:
            self.data.update(fields)
            self.save()
            snap = self.snapshot()
            for subscriber in list(self._subscribers):
                subscriber.put(snap)

    def mutate(self, fn) -> dict:
        with self._lock:
            fn(self.data)
            self.save()
            snap = self.snapshot()
            for subscriber in list(self._subscribers):
                subscriber.put(snap)
            return snap

    def cancel_requested(self) -> bool:
        with self._lock:
            return bool(self.data.get("cancel_requested"))

    def request_cancel(self) -> str:
        with self._lock:
            if self.data["status"] != "running":
                return self.data["status"]
            # Keep the project reserved until the worker exits its current I/O call.
            self.update(cancel_requested=True, message="正在停止本地任务")
            return "stopping"

    def finish_task(self, save_result) -> bool:
        """Serialize cancellation with the worker's last write, including late failures."""
        with self._lock:
            if self.cancel_requested():
                self.update(status="cancelled", cancel_requested=False, message="已停止", error=None)
                return False
            self.mutate(save_result)
            return True

    def reconcile_interrupted(self) -> None:
        """从磁盘恢复的项目若仍标记 running，其执行线程已随上一个进程退出而消失。

        没有线程会再更新它，保持 running 会让前端无限转圈；落到 failed 让用户能重发。
        """
        if self.data.get("status") != "running":
            return
        if self.cancel_requested():
            self.update(status="cancelled", cancel_requested=False, message="已停止", error=None)
            return
        self.update(
            status="failed",
            message="任务已中断",
            error="服务重启中断了本次任务，请重新发起该操作（已完成的轮次与补全结果仍保留）",
            super_reference=None,
        )

    def subscribe(self) -> queue.Queue:
        subscriber: queue.Queue = queue.Queue()
        with self._lock:
            self._subscribers.append(subscriber)
        return subscriber

    def unsubscribe(self, subscriber: queue.Queue) -> None:
        with self._lock:
            if subscriber in self._subscribers:
                self._subscribers.remove(subscriber)


class ProjectStore:
    def __init__(self):
        self._projects: dict[Path, Project] = {}
        self._lock = threading.Lock()

    def create(self, name: str | None = None) -> Project:
        project_id = uuid.uuid4().hex
        workdir = project_root() / project_id
        workdir.mkdir(parents=True, exist_ok=False)
        project = Project(
            project_id,
            workdir,
            {
                "id": project_id,
                "name": name or project_id[:8],
                "status": "running",
                "stage": "upload",
                "progress": 0,
                "message": "",
                "error": None,
                "generation": None,
                "rounds": [],
                "active_round": None,
                "active_revision": None,
                "credits": 0.0,
            },
        )
        project.save()
        with self._lock:
            self._projects[workdir] = project
        return project

    def get(self, project_id: str) -> Project | None:
        if not re.fullmatch(r"[a-f0-9]{32}", project_id):
            return None
        workdir = project_root() / project_id
        with self._lock:
            project = self._projects.get(workdir)
        if project is not None:
            return project
        path = workdir / "project.json"
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        project = Project(project_id, workdir, data)
        with self._lock:
            existing = self._projects.setdefault(workdir, project)
        if existing is project:
            existing.reconcile_interrupted()
        return existing

    def fork(self, source: Project) -> Project:
        """Copy a settled project so downstream workflow branches can edit independently."""
        project_id = uuid.uuid4().hex
        workdir = project_root() / project_id

        roots = [str(source.workdir)]

        def relocate(value):
            if isinstance(value, dict):
                return {key: relocate(item) for key, item in value.items()}
            if isinstance(value, list):
                return [relocate(item) for item in value]
            if isinstance(value, str):
                for root in roots:
                    if value == root:
                        return str(workdir)
                    if value.startswith((root + "/", root + "\\")):
                        return str(workdir.joinpath(*value[len(root) + 1:].replace("\\", "/").split("/")))
            return value

        with source._lock:
            data = source.snapshot()
            if data["status"] == "running" or not (data.get("active_round") or data.get("generation")):
                raise ValueError("请等待上游模型完成")
            saved_root = (data.get("generation") or {}).get("workdir")
            if isinstance(saved_root, str) and saved_root.replace("\\", "/").rstrip("/").endswith("/" + source.id):
                roots.append(saved_root.rstrip("/\\"))
            try:
                shutil.copytree(source.workdir, workdir, ignore=shutil.ignore_patterns("exports", "project.json.tmp"))
                for name in ("manifest.json", "parts.json"):
                    path = workdir / name
                    if path.exists():
                        content = relocate(json.loads(path.read_text(encoding="utf-8")))
                        path.write_text(json.dumps(content, ensure_ascii=False, indent=2), encoding="utf-8")
                data = relocate(data)
                data.update(id=project_id, status="success", error=None)
                data.pop("workflow_output", None)
                data["texture_settings"] = {**data.get("texture_settings", {}), "enabled": False}
                project = Project(project_id, workdir, data)
                project.save()
            except (OSError, ValueError):
                shutil.rmtree(workdir, ignore_errors=True)
                raise
        with self._lock:
            self._projects[workdir] = project
        return project


PROJECTS = ProjectStore()
