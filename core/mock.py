"""假 Tripo 客户端：本地生成 6 部件小机器人，签名与 TripoClient 一致。

用途：不耗积分地回归分割、补全、顶点色、三维分离和导出链路。
通过 .env 设 TRIPO_MOCK=1 启用。
"""
from __future__ import annotations

import base64
import time
import uuid
from pathlib import Path

import numpy as np
import trimesh

from .tripo_client import CancelCheck, ProgressCb

_SLEEP_PER_TICK = 0.15  # 模拟任务耗时，让前端进度条可见


def _translated(mesh: trimesh.Trimesh, offset) -> trimesh.Trimesh:
    mesh.apply_translation(np.asarray(offset, dtype=float))
    return mesh


def build_robot_scene(part_names: list[str] | None = None) -> trimesh.Scene:
    """拼一个 6 部件小机器人，node 名即部件名（模拟拆分+补全后的 GLB）。"""
    parts = {
        "body": trimesh.creation.box(extents=(0.9, 0.5, 1.1)),
        "head": _translated(trimesh.creation.icosphere(subdivisions=3, radius=0.34), (0, 0, 0.95)),
        "left_arm": _translated(
            trimesh.creation.cylinder(radius=0.11, height=0.85, sections=24), (-0.62, 0, 0.22)
        ),
        "right_arm": _translated(
            trimesh.creation.cylinder(radius=0.11, height=0.85, sections=24), (0.62, 0, 0.22)
        ),
        "left_leg": _translated(trimesh.creation.box(extents=(0.24, 0.3, 0.85)), (-0.24, 0, -0.98)),
        "right_leg": _translated(trimesh.creation.box(extents=(0.24, 0.3, 0.85)), (0.24, 0, -0.98)),
    }
    selected = set(part_names) if part_names is not None else None
    scene = trimesh.Scene()
    for name, mesh in parts.items():
        if selected is not None and name not in selected:
            continue
        scene.add_geometry(mesh, node_name=name, geom_name=name)
    return scene


class MockTripoClient:
    def __init__(self, *args, **kwargs):
        self._tasks: dict[str, dict] = {}
        self._artifacts: dict[str, list[str] | None] = {}

    def _new_task(
        self, task_type: str, credits: float, part_names: list[str] | None = None
    ) -> str:
        task_id = f"task_mock_{uuid.uuid4().hex[:10]}"
        model_url = f"mock://{task_id}/model.glb"
        image_url = f"mock://{task_id}/rendered.png"
        self._artifacts[model_url] = part_names
        self._artifacts[image_url] = None
        self._tasks[task_id] = {
            "task_id": task_id,
            "type": task_type,
            "status": "success",
            "progress": 100,
            "output": {
                "model_url": model_url,
                "rendered_image_url": image_url,
            },
            "credits_consumed": credits,
        }
        return task_id

    # ---- 管线所需的 Tripo 测试替身接口 ----

    def upload_file(self, path) -> str:
        return f"file_mock_{uuid.uuid4().hex[:10]}"

    def image_to_model(self, image, **kwargs) -> str:
        return self._new_task("image_to_model", 20.0)

    def image_to_multiview(self, image) -> str:
        task_id = self._new_task("image_to_multiview", 3.0)
        task = self._tasks[task_id]
        task["output"] = {"generate_multiview_image": {
            view + "_view_url": f"mock://{task_id}/{view}.png"
            for view in ("front", "left", "back", "right")
        }}
        for url in task["output"]["generate_multiview_image"].values():
            self._artifacts[url] = None
        return task_id

    def multiview_to_model(self, inputs, **kwargs) -> str:
        return self._new_task("multiview_to_model", 20.0)

    def image_to_image(self, image, prompt, **kwargs) -> str:
        """模拟图生图：输出一张 mask 候选 PNG。"""
        task_id = f"task_mock_{uuid.uuid4().hex[:10]}"
        filename = "mask_candidate"
        if kwargs.get("model") == "chat_image_2.5_sunburst":
            filename = "mock-back" if "正后方视图" in prompt else "mock-front"
        image_url = f"mock://{task_id}/{filename}.png"
        self._artifacts[image_url] = None
        self._tasks[task_id] = {
            "task_id": task_id,
            "type": "image_to_image",
            "status": "success",
            "progress": 100,
            "input": {"prompt": prompt},
            "output": {"image_url": image_url},
            "credits_consumed": 2.0,
        }
        return task_id

    @staticmethod
    def image_output_url(task: dict) -> str | None:
        output = task.get("output") or {}
        return output.get("image_url") or output.get("rendered_image_url")

    def mesh_segment(self, source, **kwargs) -> str:
        return self._new_task("mesh_segmentation", 40.0)

    def smart_segment(
        self,
        seg_type: str,
        source: str,
        granularity: str = "medium",
        hint: str | None = None,
        transform: list[float] | None = None,
    ) -> str:
        """模拟 /mesh/smartsegment：输出含 prompt / mask_url / seg_model_url / 子任务 id。"""
        # 内部子任务：底层网格分割任务（供补全 input 用）与建模任务（供基模下载用）
        seg_task_id = self._new_task("mesh_segmentation", 0.0)
        model_task_id = self._new_task("image_to_model", 0.0)

        task_id = f"task_mock_{uuid.uuid4().hex[:10]}"
        seg_model_url = f"mock://{task_id}/seg_model.glb"
        mask_url = f"mock://{task_id}/mask.png"
        self._artifacts[seg_model_url] = None  # 全部 6 个部件
        self._artifacts[mask_url] = None
        self._tasks[task_id] = {
            "task_id": task_id,
            "type": f"smartsegment_{seg_type}",
            "status": "success",
            "progress": 100,
            "input": {"granularity": granularity, **({"hint": hint} if hint else {})},
            "output": {
                "prompt": "head, body, left_arm, right_arm, left_leg, right_leg",
                "mask_url": mask_url,
                "seg_model_url": seg_model_url,
                "seg_task_id": seg_task_id,
                "model_task_id": model_task_id,
            },
            "credits_consumed": 85.0 if seg_type == "image" else 40.0,
        }
        return task_id

    def mesh_complete(self, segment_task_id, **kwargs) -> str:
        return self._new_task("mesh_completion", 30.0, kwargs.get("part_names"))

    def mesh_uv(self, source, model="default", bake=False, **kwargs) -> str:
        """模拟 POST /mesh/uv：返回重展后的 GLB 与 UV 布局预览图。"""
        task_id = self._new_task("mesh_uv", 15.0)
        uv_url = f"mock://{task_id}/uv_render.webp"
        self._artifacts[uv_url] = None
        self._tasks[task_id]["output"]["uv_render_url"] = uv_url
        return task_id

    def texture_model(self, source, texture_prompt=None, **kwargs) -> str:
        return self._new_task("texture_model", 20.0)

    def convert(self, source, format: str, **extra) -> str:
        return self._new_task("convert_model", 5.0)

    def get_task(self, task_id: str) -> dict:
        return self._tasks[task_id]

    def wait(
        self,
        task_id: str,
        on_progress: ProgressCb | None = None,
        cancel_check: CancelCheck | None = None,
    ) -> dict:
        from .errors import PipelineCancelled

        task = dict(self._tasks[task_id])
        for pct in (15, 45, 75, 100):
            if cancel_check and cancel_check():
                raise PipelineCancelled(f"任务 {task_id} 已取消")
            time.sleep(_SLEEP_PER_TICK)
            tick = dict(task)
            tick["progress"] = pct
            tick["status"] = "success" if pct == 100 else "running"
            if on_progress:
                on_progress(tick)
        return task

    def download(self, url: str, dest) -> Path:
        dest = Path(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        if dest.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}:
            from PIL import Image
            if "/mock-" in url:
                from PIL import ImageDraw
                image = Image.new("RGB", (512, 768), "#eef3ed")
                label = "BACK" if "/mock-back" in url else "FRONT"
                ImageDraw.Draw(image).text((256, 384), "MOCK / " + label, fill="#1b2320", anchor="mm", font_size=34)
                image.save(dest)
            elif "mask_candidate.png" in url:
                image = Image.new("RGB", (64, 64), "white")
                image.paste((255, 0, 0), (12, 8, 32, 56))
                image.paste((0, 255, 0), (32, 8, 52, 56))
                image.save(dest)
            elif url.endswith("/mask.png"):
                # 智能分割占位图应只有背景，避免把所有部件都匹配成同一种前景色。
                Image.new("RGB", (8, 8), "white").save(dest)
            else:
                Image.new("RGB", (8, 8), (255, 0, 0)).save(dest)
        else:
            scene = build_robot_scene(self._artifacts.get(url))
            scene.export(dest)  # 后缀 .glb 决定格式
        return dest
