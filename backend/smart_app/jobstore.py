"""智能分割服务的进程内项目状态：dict 存储 + queue.Queue 广播（SSE 用）。

项目数据持久化到 jobs/smart/<id>/project.json。
"""
from __future__ import annotations

import json
import queue
import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path

from core import config

SMART_JOBS_DIR = config.JOBS_DIR / "smart"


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

    def reconcile_interrupted(self) -> None:
        """从磁盘恢复的项目若仍标记 running，其执行线程已随上一个进程退出而消失。

        没有线程会再更新它，保持 running 会让前端无限转圈；落到 failed 让用户能重发。
        """
        if self.data.get("status") != "running":
            return
        self.update(
            status="failed",
            message="任务已中断",
            error="服务重启中断了本次任务，请重新发起该操作（已完成的轮次与补全结果仍保留）",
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
        self._projects: dict[str, Project] = {}
        self._lock = threading.Lock()

    def create(self, name: str | None = None) -> Project:
        project_id = uuid.uuid4().hex
        workdir = SMART_JOBS_DIR / project_id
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
            self._projects[project_id] = project
        return project

    def get(self, project_id: str) -> Project | None:
        with self._lock:
            project = self._projects.get(project_id)
        if project is not None:
            return project
        workdir = SMART_JOBS_DIR / project_id
        path = workdir / "project.json"
        if not path.exists():
            return None
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        project = Project(project_id, workdir, data)
        with self._lock:
            existing = self._projects.setdefault(project_id, project)
        if existing is project:
            existing.reconcile_interrupted()
        return existing


PROJECTS = ProjectStore()
