"""智能分割服务（FastAPI）：显式建模 → 智能分割 → 补全/贴图 → 导出。

启动: uvicorn backend.smart_app.main:app --port 8000
流程：POST /api/projects（图 + 可选 hint/granularity/quality）
    quality=high/low：分别用 H/P 系列 image-to-model 控制面数，再 seg_type=model 分割
  → 不满意 POST /resegment（seg_type=model 重分割，基模不重建）
  → POST /complete（mesh/complete + 部件顶点色）
  → POST /retry（单件重补，颜色沿用 seed）→ /recolor → /export。
"""
from __future__ import annotations

import json
import queue
import random
import re
import time
from dataclasses import asdict
from io import BytesIO
from pathlib import Path
from typing import Literal
import sys

from fastapi import FastAPI, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from PIL import Image

from core import config, exporters, mesh_ops
from core.pose_views import generate_view
from core.dovetail import save_revision as save_dovetail_revision
from core.errors import ExportError, PipelineCancelled, TripoError
from core.mask_colors import recolor_mask
from core.super_completion import extract_part_mask, generate_part_model, apply_part_model
from core.pipeline_smart import (
    DEFAULT_HIGH_FACE_LIMIT,
    HIGH_FACE_LIMIT_MAX,
    HIGH_FACE_LIMIT_MIN,
    LOW_FACE_LIMIT_MAX,
    LOW_FACE_LIMIT_MIN,
    GRANULARITIES,
    MODEL_QUALITIES,
    TEXTURE_QUALITIES,
    PipelineOptions,
    SegmentRoundResult,
    make_client,
    run_complete_all,
    run_generate_base,
    run_mask_generate,
    run_mask_segment_round,
    run_recomplete_part,
    run_reference_mask_segment_round,
    run_smart_segment_round,
    run_smart_uv,
    run_texture,
)

from . import canvas_agent, pose, workflow_agent
from .tripo_session import TripoSessionMiddleware, job_thread
from .jobstore import PROJECTS, Project, project_root

app = FastAPI(title="smart-segment")
SUPER_COMPLETION_ENABLED = False
app.include_router(pose.router)

app.add_middleware(TripoSessionMiddleware)

ALLOWED_IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".webp"}


class SegmentRequest(BaseModel):
    hint: str | None = None
    granularity: str = "medium"


class RecolorRequest(BaseModel):
    seed: int | None = None


class ExportRequest(BaseModel):
    form: str
    format: str
    part_name: str | None = None


class RetryRequest(BaseModel):
    part_names: list[str]


class MergePartsRequest(BaseModel):
    part_names: list[str]
    round_name: str
    revision_name: str | None = None


class DovetailMesh(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    name: str
    source: str
    positions: list[float] = Field(min_length=12, max_length=6000000)
    indices: list[int] = Field(min_length=12, max_length=12000000)


class DovetailCut(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    a: str
    b: str
    center: tuple[float, float, float]
    radius: float = Field(gt=0)
    n: tuple[float, float, float]
    u: tuple[float, float, float]
    v: tuple[float, float, float]
    keyed: bool = False


class DovetailRequest(MergePartsRequest):
    meshes: list[DovetailMesh] = Field(min_length=1, max_length=256)
    cuts: list[DovetailCut] = Field(default_factory=list, max_length=256)
    part_merges: list[dict] = Field(default_factory=list)


class SuperCompleteRequest(MergePartsRequest):
    view_source: Literal["ai", "model", "direct", "original"] = "ai"
    prompt: str = Field(default="", max_length=1000)


class SuperPlacementRequest(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    offset: tuple[float, float, float] = (0, 0, 0)
    rotation: tuple[float, float, float] = (0, 0, 0)
    scale: float = Field(default=1, gt=0, le=10)


class MaskChatRequest(BaseModel):
    message: str
    retry: bool = False


class TextureRequest(BaseModel):
    pbr: bool = True
    texture_quality: str = "standard"


class SmartUvRequest(BaseModel):
    bake: bool | None = None


# ---------------- 辅助 ----------------


def _project(project_id: str) -> Project:
    project = PROJECTS.get(project_id)
    if project is None:
        raise HTTPException(404, "项目不存在")
    return project


def _check_image(upload: UploadFile) -> str:
    suffix = Path(upload.filename or "image.png").suffix.lower()
    if suffix not in ALLOWED_IMAGE_SUFFIXES:
        raise HTTPException(400, f"不支持的图片格式 {suffix}，请用 PNG/JPG/WebP")
    return suffix


def _check_key() -> None:
    if not config.TRIPO_MOCK and not config.tripo_session().key:
        raise HTTPException(400, "请先在「连接设置」中验证 Tripo API Key")


def _check_granularity(granularity: str) -> None:
    if granularity not in GRANULARITIES:
        raise HTTPException(400, f"无效粒度: {granularity}（可选 {', '.join(GRANULARITIES)}）")


def _check_quality(quality: str) -> None:
    if quality not in MODEL_QUALITIES:
        raise HTTPException(
            400, f"无效模型质量: {quality}（可选 {', '.join(MODEL_QUALITIES)}）"
        )


def _check_face_limit(quality: str, face_limit: int) -> None:
    limits = (
        (LOW_FACE_LIMIT_MIN, LOW_FACE_LIMIT_MAX)
        if quality == "low"
        else (HIGH_FACE_LIMIT_MIN, HIGH_FACE_LIMIT_MAX)
    )
    if not limits[0] <= face_limit <= limits[1]:
        raise HTTPException(
            400, f"无效面数: {face_limit}（{quality} 可选 {limits[0]}–{limits[1]}）"
        )


def _check_texture_quality(texture_quality: str) -> None:
    if texture_quality not in TEXTURE_QUALITIES:
        raise HTTPException(
            400,
            f"无效贴图质量: {texture_quality}（可选 {', '.join(TEXTURE_QUALITIES)}）",
        )


def _round(data: dict, round_name: str) -> dict:
    for item in data.get("rounds", []):
        if item.get("name") == round_name:
            return item
    raise HTTPException(404, "分割轮次不存在")


def _active_round(data: dict) -> dict:
    if not data.get("active_round"):
        raise HTTPException(409, "尚未完成智能分割")
    return _round(data, data["active_round"])


def _active_result(snap: dict) -> dict:
    target = _active_round(snap)
    return next((rev for rev in target.get("revisions", []) if rev["name"] == snap.get("active_revision")), target)


def _segment_result(project: Project, round_name: str) -> SegmentRoundResult:
    item = dict(_round(project.snapshot(), round_name))
    item["round_name"] = item.pop("name")
    keys = SegmentRoundResult.__dataclass_fields__.keys()
    return SegmentRoundResult(**{key: item[key] for key in keys if key in item})


def _progress(project: Project):
    def report(stage, pct, message):
        with project._lock:
            if project.cancel_requested():
                raise PipelineCancelled("已停止")
            project.update(status="running", stage=stage, progress=pct, message=message, error=None)
    return report


def _reserve_task(project: Project, stage: str, message: str) -> None:
    def reserve(data):
        if data["status"] == "running":
            raise HTTPException(409, "有任务正在运行，请稍候")
        data.update(status="running", stage=stage, progress=0, message=message, error=None)

    project.mutate(reserve)


def _fail(project: Project, exc: Exception) -> None:
    project.finish_task(lambda data: data.update(
        status="failed", error=config.tripo_session().redact(f"{type(exc).__name__}: {exc}"), message="失败",
    ))


def _save_round(project: Project, result: SegmentRoundResult, message: str) -> bool:
    """把新分割轮次写入项目快照（rounds 追加 + 激活 + 状态复位）。"""
    item = asdict(result)
    item["name"] = item.pop("round_name")

    def save(data):
        manifest = json.loads(
            (project.workdir / "manifest.json").read_text(encoding="utf-8")
        )
        data["generation"] = manifest.get("generation")
        data["mask_chat"] = manifest.get("mask_chat")
        data["rounds"].append({**item, "revisions": []})
        data["active_round"] = item["name"]
        data["active_revision"] = None
        data.update(
            status="success",
            stage="segmented",
            progress=100,
            message=message,
            error=None,
            credits=float(manifest.get("credits", 0.0)),
        )

    return project.finish_task(save)


def _run_preferred_texture(project: Project) -> None:
    """几何版本变化后，按项目保存的贴图偏好生成与当前网格匹配的贴图。"""
    texture = project.snapshot().get("texture_settings") or {}
    if texture.get("enabled"):
        _run_texture(
            project,
            bool(texture.get("pbr", True)),
            str(texture.get("quality", "detailed")),
        )


def _run_segment(project: Project, image_path: Path | None, options: PipelineOptions) -> None:
    try:
        result = run_smart_segment_round(
            project.workdir, options, _progress(project), cancel_check=project.cancel_requested, image_path=image_path
        )
        if _save_round(project, result, "智能分割完成"):
            _run_preferred_texture(project)
    except Exception as exc:
        _fail(project, exc)


def _run_base(project: Project, image_path: Path, options: PipelineOptions, back_path: Path | None = None) -> None:
    try:
        generation = run_generate_base(
            project.workdir, image_path, options, _progress(project),
            cancel_check=project.cancel_requested, standalone=True, back_path=back_path,
        )
        project.finish_task(lambda data: data.update(
            generation=generation, status="success", stage="generated", progress=100,
            credits=generation["credits"], message="基模已生成", error=None,
        ))
    except Exception as exc:
        _fail(project, exc)


def _run_mask_segment(project: Project, mask_path: Path | None = None) -> None:
    try:
        result = run_mask_segment_round(project.workdir, _progress(project), cancel_check=project.cancel_requested, mask_path=mask_path,
                                        mask_label_colors=project.snapshot().get("input_mask_labels") if mask_path else None)
        if _save_round(project, result, "按 Mask 分割完成"):
            _run_preferred_texture(project)
    except Exception as exc:
        _fail(project, exc)


def _run_reference_mask_segment(
    project: Project,
    image_path: Path,
    mask_path: Path,
    options: PipelineOptions,
) -> None:
    """参考原图建模后，直接用用户上传的分割图执行 v2 网格分割。"""
    try:
        result = run_reference_mask_segment_round(
            project.workdir,
            image_path,
            mask_path,
            options,
            _progress(project), cancel_check=project.cancel_requested,
            mask_label_colors=project.snapshot().get("input_mask_labels"),
        )
        if _save_round(project, result, "按上传的分割图完成网格分割"):
            _run_preferred_texture(project)
    except Exception as exc:
        _fail(project, exc)


def _run_mask_chat(
    project: Project, message: str, prior_stage: str | None, retry: bool = False,
    reference_image: Path | None = None,
) -> None:
    """生成 Mask 候选；结束后恢复原 stage，避免主视图状态回退。

    失败时把错误作为一条消息写进对话流（带原指令供「重试」），而不是只弹一次 toast。
    """
    try:
        snap = project.snapshot()
        round_data = _active_round(snap) if snap.get("active_round") else {}
        mask_context = _edited_mask_context(round_data)
        result = run_mask_generate(
            project.workdir, message, _progress(project), cancel_check=project.cancel_requested, retry=retry,
            edited_mask_context=mask_context,
            edited_mask=_round_mask(round_data) if mask_context else None,
            reference_image=reference_image,
        )

        def save(data):
            data["mask_chat"] = result["chat"]
            data.update(
                status="success",
                stage=prior_stage or "segmented",
                progress=100,
                message="Mask 已生成，请在对话框查看",
                error=None,
                credits=float(data.get("credits", 0)) + result["credits"],
            )

        project.finish_task(save)
    except Exception as exc:
        detail = config.tripo_session().redact(f"{type(exc).__name__}: {exc}")

        def save_fail(data):
            chat = data.get("mask_chat") or {
                "messages": [],
                "candidates": 0,
                "credits": 0.0,
            }
            # 只保留最新一条错误气泡；旧的失败指令已持久化，会随下次生成一并生效。
            chat["messages"] = [
                m for m in chat.get("messages", []) if m.get("role") != "error"
            ]
            chat["messages"].append(
                {"role": "error", "text": detail, "retry": message}
            )
            data["mask_chat"] = chat
            data.update(
                status="failed",
                stage=prior_stage or data.get("stage"),
                message="Mask 生成失败",
                error=detail,
            )

        project.finish_task(save_fail)


def _run_completion(project: Project, round_name: str, part_names: list[str] | None) -> None:
    try:
        segmented = _segment_result(project, round_name)
        # 工作台的「补全模型」及单部件重补统一走 quick_cap。
        options = PipelineOptions(completion_mode="quick_cap")
        if part_names is None:
            result = run_complete_all(segmented, options, _progress(project), cancel_check=project.cancel_requested)
        else:
            result = run_recomplete_part(segmented, part_names, options, _progress(project), cancel_check=project.cancel_requested)
        manifest = json.loads((project.workdir / "manifest.json").read_text(encoding="utf-8"))
        manifest_round = next(
            item for item in manifest["segment_rounds"] if item["name"] == round_name
        )
        revision = dict(manifest_round["revisions"][-1])

        def save(data):
            target = _round(data, round_name)
            target["revisions"].append(revision)
            data.update(
                status="success",
                stage="completed",
                progress=100,
                message="补全完成，已生成部件顶点色",
                error=None,
                active_round=round_name,
                active_revision=revision["name"],
                credits=result.credits,
            )

        if not project.finish_task(save):
            return
        # 补全改变了网格与切口，旧 UV/贴图不能复用，必须对新 revision 重新贴图。
        _run_preferred_texture(project)
    except Exception as exc:
        _fail(project, exc)


def _run_texture(project: Project, pbr: bool, texture_quality: str) -> None:
    try:
        result = run_texture(
            project.workdir,
            _progress(project), cancel_check=project.cancel_requested,
            pbr=pbr,
            texture_quality=texture_quality,
        )

        def save(data):
            target = _round(data, result["round"])
            if result["revision"] is None:
                # 未补全时贴图挂在分割轮次上
                target["textured_glb"] = result["textured_glb"]
            for rev in target.get("revisions", []):
                if rev.get("name") == result["revision"]:
                    rev["textured_glb"] = result["textured_glb"]
            data.update(
                status="success",
                stage="textured",
                progress=100,
                message="贴图已生成",
                error=None,
                credits=float(data.get("credits", 0.0)) + result["credits"],
            )

        project.finish_task(save)
    except Exception as exc:
        _fail(project, exc)


# ---------------- 项目与分割 ----------------

async def _view_input(upload: UploadFile) -> tuple[str, bytes]:
    suffix = _check_image(upload)
    data = await upload.read(20 * 1024 * 1024 + 1)
    if len(data) > 20 * 1024 * 1024:
        raise HTTPException(413, "单张视图不能超过 20 MB")
    try:
        with Image.open(BytesIO(data)) as img:
            if img.format not in ("JPEG", "PNG", "WEBP") or img.width * img.height > 36_000_000:
                raise HTTPException(422, "请使用 3600 万像素以内的 PNG、JPG 或 WebP 图片")
            img.verify()
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as exc:
        raise HTTPException(422, "图片损坏或尺寸不受支持") from exc
    return suffix, data


def _run_view(project: Project, side: str, appearance: Path, guide: Path, analyze: bool):
    try:
        result = generate_view(side, appearance, guide, analyze, _progress(project), project.cancel_requested)
        label = "前视图" if side == "front" else "后视图"
        project.finish_task(lambda data: data.update(
            **result, status="success", stage=side, progress=100, error=None,
            message=label + ("模拟结果" if config.TRIPO_MOCK else "已生成"),
        ))
    except Exception as exc:
        _fail(project, exc)


@app.post("/api/pose/views/{side}", status_code=202)
async def create_view(side: Literal["front", "back"], appearance: UploadFile, guide: UploadFile,
                      analyze: bool = Form(False)):
    _check_key()
    ext, first = await _view_input(appearance)
    guide_ext, second = await _view_input(guide)
    project = PROJECTS.create("角色前视图" if side == "front" else "角色后视图")
    first_path = project.workdir / f"input{ext}"
    second_path = project.workdir / f"guide{guide_ext}"
    first_path.write_bytes(first)
    second_path.write_bytes(second)
    project.update(workflow_output=side, stage=side)
    job_thread(target=_run_view, args=(project, side, first_path, second_path, analyze and side == "front")).start()
    return {"project_id": project.id}


@app.get("/api/projects/{project_id}/view")
def read_view(project_id: str):
    project = _project(project_id)
    path = project.workdir / "view.png"
    if project.snapshot()["status"] != "success" or not path.is_file():
        raise HTTPException(404, "尚无可用视图")
    return FileResponse(path, media_type="image/png")


@app.post("/api/pose/multiview", status_code=202)
async def create_multiview(front: UploadFile, back: UploadFile, confirmed: bool = Form(False),
                           face_limit: int = Form(1500000, ge=1000, le=1500000)):
    if not confirmed:
        raise HTTPException(409, "请先检查并确认前后视图")
    _check_key()
    ext, first = await _view_input(front)
    back_ext, second = await _view_input(back)
    if first == second:
        raise HTTPException(422, "前后视图是同一张图，请检查连线")
    project = PROJECTS.create("Tripo 多视图建模")
    front_path = project.workdir / f"input{ext}"
    back_path = project.workdir / f"back{back_ext}"
    front_path.write_bytes(first)
    back_path.write_bytes(second)
    project.update(workflow_output="base", input_mode="multiview")
    options = PipelineOptions(model_quality="high", face_limit=face_limit)
    job_thread(target=_run_base, args=(project, front_path, options, back_path)).start()
    return {"project_id": project.id}


@app.post("/api/image-mask", status_code=202)
async def create_image_mask(image: UploadFile, message: str = Form(...)):
    _check_key()
    if not message.strip() or len(message) > 1000:
        raise HTTPException(422, "请输入 1–1000 字的部件划分描述")
    suffix = _check_image(image)
    project = PROJECTS.create("图像 Mask")
    project.update(workflow_output="image")
    path = project.workdir / f"input{suffix}"
    path.write_bytes(await image.read())
    job_thread(
        target=_run_mask_chat, args=(project, message.strip(), "image_mask"),
        kwargs={"reference_image": path},
    ).start()
    return {"project_id": project.id}


@app.post("/api/projects", status_code=202)
async def create_project(
    image: UploadFile,
    mask_image: UploadFile | None = None,
    name: str | None = Form(None),
    hint: str | None = Form(None),
    granularity: str = Form("medium"),
    quality: str = Form("high"),
    face_limit: int = Form(DEFAULT_HIGH_FACE_LIMIT),
    generate_texture: bool = Form(False),
    texture_pbr: bool = Form(True),
    texture_quality: str = Form("detailed"),
    generate_only: bool = Form(False),
    mask_labels: str | None = Form(None),
    model_seed: int | None = Form(None, ge=0, le=2147483647),
    auto_size: bool = Form(False),
    geometry_quality: Literal["standard", "detailed"] = Form("standard"),
):
    """创建项目：参考图建模后，走智能分割或上传 Mask 引导的 v2 网格分割。"""
    _check_key()
    _check_granularity(granularity)
    _check_quality(quality)
    _check_face_limit(quality, face_limit)
    _check_texture_quality(texture_quality)
    suffix = _check_image(image)
    mask_suffix = _check_image(mask_image) if mask_image is not None else None
    labels = {}
    if mask_labels is not None:
        try:
            labels = json.loads(mask_labels)
            if not isinstance(labels, dict) or len(labels) > 32 or any(
                not (1 <= len(label) <= 120 and isinstance(color, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", color))
                for label, color in labels.items()
            ):
                raise ValueError
        except ValueError as exc:
            raise HTTPException(422, "Mask 标签或颜色格式无效") from exc
    project = PROJECTS.create(name)
    image_path = project.workdir / f"input{suffix}"
    image_path.write_bytes(await image.read())
    mask_path = None
    if mask_image is not None and mask_suffix is not None:
        mask_path = project.workdir / f"input_mask{mask_suffix}"
        mask_path.write_bytes(await mask_image.read())
    project.update(
        workflow_output="base" if generate_only else "model",
        input_mode="reference_mask" if mask_path else "smart",
        input_mask_path=str(mask_path) if mask_path else None,
        input_mask_labels=labels if mask_path else {},
        texture_settings={
            "enabled": generate_texture,
            "pbr": texture_pbr,
            "quality": texture_quality,
        }
    )
    options = PipelineOptions(
        granularity=granularity,
        hint=(hint or "").strip() or None,
        model_quality=quality,
        face_limit=face_limit,
        model_seed=model_seed,
        auto_size=auto_size,
        geometry_quality=geometry_quality,
    )
    if generate_only:
        job_thread(target=_run_base, args=(project, image_path, options)).start()
        return {"project_id": project.id}
    target = _run_reference_mask_segment if mask_path else _run_segment
    args = (
        (project, image_path, mask_path, options)
        if mask_path
        else (project, image_path, options)
    )
    job_thread(target=target, args=args).start()
    return {"project_id": project.id}


@app.post("/api/projects/{project_id}/resegment", status_code=202)
def resegment_project(project_id: str, req: SegmentRequest):
    """重新智能分割：换提示词/粒度，对同一基模 seg_type=model 重分割。"""
    _check_key()
    _check_granularity(req.granularity)
    project = _project(project_id)
    if project.snapshot().get("generation") is None:
        raise HTTPException(409, "基模尚未生成")
    options = PipelineOptions(
        granularity=req.granularity, hint=(req.hint or "").strip() or None
    )
    _reserve_task(project, "segment", "准备重新分割")
    job_thread(target=_run_segment, args=(project, None, options)).start()
    return {"project_id": project.id, "status": "running"}


@app.post("/api/projects/{project_id}/segment-uploaded-mask", status_code=202)
def segment_uploaded_mask(project_id: str):
    _check_key()
    project = _project(project_id)
    snap = project.snapshot()
    if not snap.get("generation"):
        raise HTTPException(409, "基模尚未生成")
    path = snap.get("input_mask_path")
    if not path or not Path(path).is_file():
        raise HTTPException(409, "请先生成图像 Mask，或在参考图节点上传分割图")
    _reserve_task(project, "segment", "准备按图像 Mask 分割")
    job_thread(target=_run_mask_segment, args=(project, Path(path))).start()
    return {"status": "running"}


@app.post("/api/projects/{project_id}/mask-chat", status_code=202)
def mask_chat(project_id: str, req: MaskChatRequest):
    """Tripo 视觉对话整理标签，再由 Tripo banana_pro 生成 Mask 候选。"""
    _check_key()
    project = _project(project_id)
    snap = project.snapshot()
    if snap.get("generation") is None:
        raise HTTPException(409, "基模尚未生成，请先完成首轮智能分割")
    if snap.get("status") == "running":
        raise HTTPException(409, "有任务正在运行，请稍候")
    message = (req.message or "").strip()
    if not message:
        raise HTTPException(422, "对话内容不能为空")
    pending_chat = snap.get("mask_chat") or {
        "messages": [],
        "candidates": 0,
        "credits": 0.0,
    }
    # 开始新一轮生成时清掉旧错误气泡；重试同一条指令时不重复追加用户消息。
    pending_chat["messages"] = [
        m for m in pending_chat.get("messages", []) if m.get("role") != "error"
    ]
    last_user = next(
        (m for m in reversed(pending_chat["messages"]) if m.get("role") == "user"),
        None,
    )
    if not (req.retry and last_user and last_user.get("text") == message):
        pending_chat["messages"] = [
            *pending_chat["messages"],
            {"role": "user", "text": message},
        ]
    project.update(
        status="running",
        stage="mask",
        progress=0,
        message="对话式分割处理中",
        error=None,
        mask_chat=pending_chat,
    )
    job_thread(
        target=_run_mask_chat,
        args=(project, message, snap.get("stage"), req.retry),
    ).start()
    return {"status": "running"}


@app.get("/api/projects/{project_id}/mask-candidate/{index}")
def mask_candidate(project_id: str, index: int):
    """第 index 版 Mask 候选图。"""
    project = _project(project_id)
    path = project.workdir / "mask_chat" / f"candidate_{index:03d}.png"
    if not path.is_file():
        raise HTTPException(404, "Mask 候选不存在")
    return FileResponse(path, media_type="image/png")


@app.post("/api/projects/{project_id}/segment-with-mask", status_code=202)
def segment_with_mask(project_id: str):
    """用最新 Mask 候选作 ref_image，网格分割当前基模（新轮次）。"""
    _check_key()
    project = _project(project_id)
    snap = project.snapshot()
    if snap.get("generation") is None:
        raise HTTPException(409, "基模尚未生成")
    if not (snap.get("mask_chat") or {}).get("candidates"):
        raise HTTPException(409, "尚未生成 Mask 候选，请先在对话框中描述部件划分")
    if snap.get("status") == "running":
        raise HTTPException(409, "有任务正在运行，请稍候")
    project.update(
        status="running",
        stage="segment",
        progress=0,
        message="准备按 Mask 重新分割",
        error=None,
    )
    job_thread(target=_run_mask_segment, args=(project,)).start()
    return {"status": "running"}


@app.get("/api/projects")
def recent_projects():
    """List local task metadata only, including jobs created before canvas tracking."""
    items = []
    for path in project_root().glob("*/project.json"):
        project_id = path.parent.name
        if not re.fullmatch(r"[0-9a-f]{32}", project_id):
            continue
        try:
            modified = path.stat().st_mtime
            data = json.loads(path.read_text(encoding="utf-8"))
            if data.get("status") == "running":
                data = _project(project_id).snapshot()
        except (OSError, ValueError, HTTPException):
            continue
        stage = data.get("stage")
        if data.get("active_round"):
            output = "model"
        elif data.get("generation"):
            output = "base"
        elif stage == "image_mask" or data.get("workflow_output") == "image":
            output = "image"
        else:
            output = data.get("workflow_output") or ("base" if stage == "generate" else "model")
        message = data.get("message")
        if "[2018]" in (data.get("error") or ""):
            message = "Tripo 处理超时（2018）"
        has_input = data.get("input_mode") != "multiview" and output in {"base", "image"} and any(
            (path.parent / f"input{suffix}").is_file() for suffix in ALLOWED_IMAGE_SUFFIXES
        )
        items.append(dict(id=project_id, updated=modified, output=output, stage=stage,
                          status=data.get("status"), message=message, has_input=has_input,
                          progress=data.get("progress", 0), stopping=bool(data.get("cancel_requested"))))
    return sorted(items, key=lambda item: item["updated"], reverse=True)


@app.post("/api/projects/{project_id}/cancel")
def cancel_project(project_id: str):
    return {"status": _project(project_id).request_cancel()}


@app.get("/api/projects/{project_id}/input-image")
def project_input_image(project_id: str, mask: bool = False):
    project = _project(project_id)
    name = "input_mask" if mask else "input"
    for suffix in ALLOWED_IMAGE_SUFFIXES:
        path = project.workdir / f"{name}{suffix}"
        if path.is_file():
            return FileResponse(path)
    raise HTTPException(404, "项目未保存参考图")


@app.get("/api/projects/{project_id}")
def get_project(project_id: str):
    return _project(project_id).snapshot()


@app.post("/api/projects/{project_id}/fork", status_code=201)
def fork_project(project_id: str):
    source = _project(project_id)
    try:
        return PROJECTS.fork(source).snapshot()
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc


@app.post("/api/projects/{project_id}/canvas-agent", response_model=canvas_agent.CanvasAction)
def instruct_canvas(project_id: str, req: canvas_agent.CanvasInstruction):
    snap = _project(project_id).snapshot()
    if not snap.get("active_round"):
        raise HTTPException(409, "请先创建模型并等待画布加载")
    message = req.message.strip()
    if not message:
        raise HTTPException(422, "请输入画布指令")
    names = {part.name for part in req.parts}
    context = {
        "parts": [part.model_dump() for part in req.parts],
        "selection": [name for name in req.selection if name in names],
        "status": snap["status"],
        "completed": bool(snap.get("active_revision")),
        "mask_candidates": (snap.get("mask_chat") or {}).get("candidates", 0),
    }
    try:
        return canvas_agent.plan(message, context)
    except TripoError as exc:
        raise HTTPException(502, f"画布 Agent 请求失败，{exc}") from exc
    except ValidationError as exc:
        raise HTTPException(502, "画布 Agent 返回了无效操作，请换种说法重试") from exc


@app.post("/api/workflow-agent", response_model=workflow_agent.WorkflowPlan)
def instruct_workflow(req: workflow_agent.WorkflowRequest):
    if not req.message.strip():
        raise HTTPException(422, "请输入工作流指令")
    try:
        return workflow_agent.plan(req)
    except TripoError as exc:
        raise HTTPException(502, f"工作流 Agent 请求失败，{exc}") from exc
    except ValidationError as exc:
        raise HTTPException(502, "工作流 Agent 返回了无效方案，请重试") from exc


@app.get("/api/projects/{project_id}/events")
def project_events(project_id: str):
    project = _project(project_id)

    def stream():
        subscriber = project.subscribe()
        try:
            yield f"data: {json.dumps(project.snapshot(), ensure_ascii=False)}\n\n"
            while True:
                try:
                    yield f"data: {json.dumps(subscriber.get(timeout=15), ensure_ascii=False)}\n\n"
                except queue.Empty:
                    yield ": ping\n\n"
        finally:
            project.unsubscribe(subscriber)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _current_geometry(project: Project, snap: dict) -> Path:
    """当前视图对应的几何：优先取补全预览，否则取当前分割轮次预览。"""
    if snap.get("active_revision"):
        path = project.workdir / "viewer.glb"
        if path.is_file():
            return path
    if snap.get("active_round"):
        round_data = _round(snap, snap["active_round"])
        path = Path(round_data.get("viewer_glb") or round_data["segment_glb"])
        if path.is_file():
            return path
    raise HTTPException(409, "模型尚未就绪")


def _merge_color(parts: dict, names: list[str]) -> tuple[int, int, int] | None:
    colors = [tuple(parts[name]["color"]) for name in names if name in parts and parts[name].get("color")]
    return colors[0] if colors else None


def _merged_group_colors(round_data: dict) -> dict[str, tuple[int, int, int]]:
    parts = {part["name"]: part for part in round_data["parts"]}
    colors = {}
    for group in round_data.get("part_merges", []):
        names = group["part_names"]
        color = tuple(group["color"]) if group.get("color") else _merge_color(parts, names)
        if color is not None:
            colors[group["name"]] = color
    return colors


def _part_labels(round_data: dict) -> dict[str, str]:
    aliases = round_data.get("part_labels") or {}
    prompt_labels = {
        "_".join(label.split()): label
        for item in (round_data.get("prompt") or "").split(",")
        if (label := item.strip())
    }
    labels = {}
    for part in round_data["parts"]:
        name = part["name"]
        index = name.removeprefix("tripo_part_")
        fallback = f"部件 {int(index) + 1}" if index != name and index.isdecimal() else name
        labels[name] = aliases.get(name) or prompt_labels.get(name) or fallback
    return labels


def _edited_mask_context(round_data: dict) -> str | None:
    groups = round_data.get("part_merges", [])
    if not groups:
        return None
    labels = _part_labels(round_data)
    group_colors = _merged_group_colors(round_data)
    grouped = {name for group in groups for name in group["part_names"]}

    def mask_color(color):
        return f" (Mask color #{bytes(color).hex().upper()})" if color else ""

    lines = [
        f'- {labels[part["name"]]}{mask_color(part.get("color"))}'
        for part in round_data["parts"] if part["name"] not in grouped
    ]
    for group in groups:
        members = tuple(dict.fromkeys(labels.get(name, name) for name in group["part_names"]))
        label = group.get("label") or " and ".join(members)
        lines.append(
            f"- {label}{mask_color(group_colors.get(group['name']))}, combined from {', '.join(members)}"
        )
    return "\n".join(dict.fromkeys(lines))


@app.get("/api/projects/{project_id}/model")
def project_model(project_id: str):
    project = _project(project_id)
    snap = project.snapshot()
    if not snap.get("active_round") and snap.get("generation"):
        path = project.workdir / "generated.glb"
        if path.is_file():
            return FileResponse(path, media_type="model/gltf-binary")
    path = _current_geometry(project, snap)
    round_data = _active_round(snap)
    groups = round_data.get("part_merges", [])
    if groups:
        parts = mesh_ops.load_parts(path)
        parts = mesh_ops.merge_parts(parts, groups, _merged_group_colors(round_data))
        glb = mesh_ops.combined_scene(parts).export(file_type="glb", include_normals=False)
        return Response(glb, media_type="model/gltf-binary")
    return FileResponse(path, media_type="model/gltf-binary")


@app.post("/api/projects/{project_id}/dovetail")
def save_dovetail(project_id: str, req: DovetailRequest):
    project = _project(project_id)
    with project._lock:
        snap = project.snapshot()
        target = _active_round(snap)
        if (snap["status"] == "running" or req.round_name != snap["active_round"]
                or req.revision_name != snap.get("active_revision")
                or req.part_merges != target.get("part_merges", [])):
            raise HTTPException(409, "模型版本已变化或有任务正在运行，请重新打开切割面板")
        try:
            revision = save_dovetail_revision(project.workdir, snap, req.part_names,
                                             [m.model_dump() for m in req.meshes],
                                             [c.model_dump() for c in req.cuts])
        except (ValueError, OSError) as exc:
            raise HTTPException(422, str(exc)) from exc

        def save(data):
            _active_round(data).setdefault("revisions", []).append(revision)
            data.update(active_revision=revision["name"], status="success", stage="completed",
                        progress=100, message="切割与燕尾榫已保存", error=None)

        return project.mutate(save)


@app.post("/api/projects/{project_id}/merge-parts")
def merge_project_parts(project_id: str, req: MergePartsRequest):
    project = _project(project_id)
    selected = set(req.part_names)
    if len(selected) < 2:
        raise HTTPException(422, "请至少选中两个部件")
    merged_name = ""

    def save(data):
        nonlocal merged_name
        target = _active_round(data)
        if (
            data["status"] == "running"
            or req.round_name != target["name"]
            or req.revision_name != data.get("active_revision")
        ):
            raise HTTPException(409, "模型正在更新，请重新选择部件")
        groups = target.get("part_merges", [])
        active_parts = {part["name"]: part for part in _active_result(data).get("parts", [])}
        known = set(active_parts)
        by_group = {group["name"]: group for group in groups}
        grouped = {name for group in groups for name in group["part_names"]}
        visible = (known - grouped) | {
            group["name"] for group in groups if known.intersection(group["part_names"])
        }
        if not selected.issubset(visible):
            raise HTTPException(409, "选中的部件已变化，请重新选择")
        next_id = target.get("next_merge_id", 1)
        while f"merged_{next_id}" in known | grouped | by_group.keys():
            next_id += 1
        merged_name = f"merged_{next_id}"
        members = list(dict.fromkeys(
            member
            for name in dict.fromkeys(req.part_names)
            for member in (by_group[name]["part_names"] if name in by_group else [name])
        ))
        parts = {part["name"]: part for part in target["parts"]}
        labels_by_part = _part_labels({**target, "parts": list((active_parts | parts).values())})
        labels = [labels_by_part.get(name, name) for name in members]
        member_names = set(members)
        shared_mask_colors = {
            tuple(part["color"]) for name, part in parts.items()
            if name not in member_names and part.get("color")
        }.intersection(
            tuple(parts[name]["color"]) for name in members
            if name in parts and parts[name].get("color")
        )
        if len(shared_mask_colors) > 1:
            raise HTTPException(422, "多个 Mask 色块仍对应未选中的网格，请一并选中这些网格后再合并")
        color = (
            next(iter(shared_mask_colors), None)
            or _merge_color(parts, members)
            or _merge_color(active_parts, members)
            or (255, 0, 0)
        )
        target["part_merges"] = [
            *(group for group in groups if group["name"] not in selected),
            {"name": merged_name, "part_names": members, "label": " and ".join(dict.fromkeys(labels)), "color": color},
        ]
        target["next_merge_id"] = next_id + 1

    return {"project": project.mutate(save), "part_name": merged_name}


def _round_mask(round_data: dict) -> Path | bytes | None:
    path = Path(round_data.get("mask_image") or "")
    if not path.is_file():
        return None
    colors = _merged_group_colors(round_data)
    palette = {part["name"]: tuple(part["color"]) for part in round_data["parts"] if part.get("color")}
    replacements = {
        palette[name]: colors[group["name"]]
        for group in round_data.get("part_merges", [])
        if group["name"] in colors
        for name in group["part_names"]
        if name in palette and palette[name] != colors[group["name"]]
    }
    if replacements:
        return recolor_mask(path, replacements, list(palette.values()))
    return path


@app.get("/api/projects/{project_id}/mask")
def project_mask(project_id: str):
    """当前分割轮次的 mask 示意图。"""
    mask = _round_mask(_active_round(_project(project_id).snapshot()))
    if mask is None:
        raise HTTPException(404, "mask 不可用")
    if isinstance(mask, bytes):
        return Response(mask, media_type="image/png")
    return FileResponse(mask)


# ---------------- 补全与重补 ----------------


@app.post("/api/projects/{project_id}/complete", status_code=202)
def complete_project(project_id: str):
    _check_key()
    project = _project(project_id)
    snap = project.snapshot()
    round_name = _active_round(snap)["name"]
    _reserve_task(project, "complete", "准备补全模型")
    job_thread(
        target=_run_completion, args=(project, round_name, None)
    ).start()
    return {"status": "running"}


@app.post("/api/projects/{project_id}/retry", status_code=202)
def retry_parts(project_id: str, req: RetryRequest):
    _check_key()
    project = _project(project_id)
    snap = project.snapshot()
    target = _active_round(snap)
    groups = {group["name"]: group["part_names"] for group in target.get("part_merges", [])}
    names = list(dict.fromkeys(
        name for selection in req.part_names for name in groups.get(selection, [selection])
    ))
    if not names:
        raise HTTPException(422, "part_names 至少需要一个部件名")
    known = {part["name"] for part in target.get("parts", [])}
    if unknown := set(names) - known:
        raise HTTPException(422, f"未知部件: {', '.join(sorted(unknown))}")
    _reserve_task(project, "complete", "准备补全部件")
    job_thread(
        target=_run_completion, args=(project, target["name"], names)
    ).start()
    return {"status": "running", "part_names": names}


# ---------------- 超级补全（独立建模） ----------------


def _run_super_completion(project: Project, snap: dict, names: list[str], image, view_source: str,
                          remaining=(), *, original_image: Path | None = None, prompt: str = "") -> None:
    jobs = [(names, image), *remaining]
    finished = []
    try:
        target = _active_round(snap)
        reference = _active_result(snap)
        labels = _part_labels(target)
        manifest_path = project.workdir / "manifest.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        report = _progress(project)
        for index, (members, mask) in enumerate(jobs):
            label = " + ".join(dict.fromkeys(labels.get(name, name) for name in members))

            def progress(stage, pct, message):
                report(stage, int((index * 100 + min(pct, 99)) / len(jobs)), f"{index + 1}/{len(jobs)} · {label} · {message}")

            progress("super_complete", 0, "准备生成")
            source_options = {}
            if original_image is not None:
                def review(result_id):
                    _wait_for_super_reference(project, result_id, label, index, len(jobs))
                source_options = {"original_image": original_image, "prompt": f"当前部件标签：{label}。{prompt}",
                                  "review_reference": review}
            result = generate_part_model(project.workdir, mask, snap.get("generation") or {}, progress,
                                         view_source=view_source, snapshot=snap, part_names=members,
                                         cancel_check=project.cancel_requested, **source_options)
            result.update(round_name=target["name"], part_names=members, label=label,
                          alignment_reference={"glb": reference.get("assembled_glb") or target["viewer_glb"],
                                               "replacement_sources": reference.get("replacement_sources", {})})
            result.update(apply_part_model(project.workdir, snap, result, persist=False))
            with project._lock:
                if project.cancel_requested():
                    raise PipelineCancelled("已停止")
                manifest.setdefault("super_completions", []).append(result)
                manifest["credits"] = float(manifest.get("credits", 0)) + result["credits"]
                manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
                finished.append(result["id"])

                def save(data):
                    data.setdefault("super_completions", []).append(result)
                    data.update(super_batch_results=list(finished),
                                credits=float(data.get("credits", 0)) + result["credits"])

                project.mutate(save)
        project.finish_task(lambda data: data.update(
            status="success", stage="completed", progress=100,
            message=f"超级补全已生成，共 {len(finished)} 个结果", error=None,
        ))
    except Exception as exc:
        if not finished:
            _fail(project, exc)
        else:
            project.finish_task(lambda data: data.update(
                status="success", stage="completed",
                message=f"已生成 {len(finished)}/{len(jobs)} 个结果，后续任务中断",
                error=config.tripo_session().redact(f"{type(exc).__name__}: {exc}"),
            ))


def _wait_for_super_reference(project: Project, result_id: str, label: str, index: int, count: int) -> None:
    with project._lock:
        if project.cancel_requested():
            raise PipelineCancelled("已停止")
        project.update(stage="super_reference", progress=int((index * 100 + 44) / count),
                       message=f"{index + 1}/{count} · {label} · 等待确认四视图",
                       super_reference={"id": result_id, "label": label, "approved": False})
    deadline = time.monotonic() + 30 * 60
    try:
        while time.monotonic() < deadline:
            with project._lock:
                if project.cancel_requested():
                    raise PipelineCancelled("已停止")
                if project.data["super_reference"]["approved"]:
                    return
            time.sleep(0.35)
        raise TimeoutError("等待确认参考图超时")
    finally:
        project.update(super_reference=None)


@app.post("/api/projects/{project_id}/super-complete", status_code=202)
def super_complete_project(project_id: str, req: SuperCompleteRequest):
    if not SUPER_COMPLETION_ENABLED:
        raise HTTPException(409, "超级补全暂时停用")
    _check_key()
    view_source = req.view_source
    project = _project(project_id)
    original_image = None
    prompt = req.prompt.strip()
    if view_source == "original":
        if not prompt:
            raise HTTPException(422, "请填写部件补全提示词")
        original_image = next((project.workdir / f"input{suffix}" for suffix in ALLOWED_IMAGE_SUFFIXES
                               if (project.workdir / f"input{suffix}").is_file()), None)
        if original_image is None:
            raise HTTPException(422, "当前项目未保存原始上传图，请选择其他建模来源")
    # Reserve the project before dispatch, so double clicks cannot submit twice.
    with project._lock:
        snap = project.snapshot()
        target = _active_round(snap)
        if (snap["status"] == "running" or req.round_name != target["name"]
                or req.revision_name != snap.get("active_revision")):
            raise HTTPException(409, "模型正在更新，请重新选择部件")
        groups = {g["name"]: g["part_names"] for g in target.get("part_merges", [])}
        grouped = {name for members in groups.values() for name in members}
        known = {part["name"] for part in _active_result(snap).get("parts", [])}
        visible = (known - grouped) | {name for name, members in groups.items() if known.intersection(members)}
        selections = list(dict.fromkeys(req.part_names))
        if not selections or not set(selections).issubset(visible):
            raise HTTPException(422, "请选择当前模型中的部件或合并组")
        origins = _active_result(snap).get("replacement_sources", {})
        jobs = []
        covered = set()
        try:
            for selection in selections:
                names = list(dict.fromkeys(member for name in groups.get(selection, [selection])
                                          for member in origins.get(name, [name])))
                if covered.intersection(names):
                    raise ValueError("所选标签包含重复的原始部件，请调整选择")
                covered.update(names)
                image = extract_part_mask(target, names) if view_source in {"ai", "direct", "original"} else None
                jobs.append((names, image))
        except (ValueError, OSError) as exc:
            raise HTTPException(422, str(exc)) from exc
        project.update(status="running", stage="super_complete", progress=0,
                       message="准备多视图 Mask 并生成独立模型", error=None, super_batch_results=[])
    names, image = jobs[0]
    args = (project, snap, names, image, view_source)
    if len(jobs) > 1:
        args += (jobs[1:],)
    kwargs = {"original_image": original_image, "prompt": prompt} if original_image is not None else {}
    job_thread(target=_run_super_completion, args=args, kwargs=kwargs).start()
    return {"status": "running"}


@app.get("/api/projects/{project_id}/super-reference/{reference_id}")
def super_reference_image(project_id: str, reference_id: str):
    project = _project(project_id)
    review = project.snapshot().get("super_reference")
    if not re.fullmatch(r"[0-9a-f]{32}", reference_id) or not review or review["id"] != reference_id:
        raise HTTPException(404, "当前没有这张待确认的参考图")
    return FileResponse(project.workdir / "super_completions" / reference_id / "input.png", media_type="image/png")


@app.post("/api/projects/{project_id}/super-reference/{reference_id}/approve")
def approve_super_reference(project_id: str, reference_id: str):
    project = _project(project_id)
    with project._lock:
        snap = project.snapshot()
        review = snap.get("super_reference")
        if (snap["status"] != "running" or snap.get("cancel_requested")
                or not review or review["id"] != reference_id):
            raise HTTPException(409, "此参考图已结束确认")
        project.update(super_reference={**review, "approved": True}, message="参考图已确认，准备生成多视图")
    return {"ok": True}


def _apply_super_result(project: Project, result: dict, placement: dict | None = None) -> dict:
    with project._lock:
        placement = placement or SuperPlacementRequest().model_dump(mode="json")
        snap = project.snapshot()
        current = _active_result(snap)
        if (current.get("super_result_id") == result["id"]
                and current.get("alignment", {}).get("placement") == placement):
            return snap
        revision = apply_part_model(project.workdir, snap, result, placement=placement)

        def save(data):
            _active_round(data).setdefault("revisions", []).append(revision)
            data.update(active_revision=revision["name"], status="success", stage="completed",
                        progress=100, message="超级补全已替换到场景", error=None)

        return project.mutate(save)


@app.post("/api/projects/{project_id}/super-completions/{result_id}/apply")
def apply_super_result(project_id: str, result_id: str, req: SuperPlacementRequest | None = None):
    if not SUPER_COMPLETION_ENABLED:
        raise HTTPException(409, "超级补全暂时停用")
    project = _project(project_id)
    with project._lock:
        snap = project.snapshot()
        if snap["status"] == "running":
            raise HTTPException(409, "有任务正在运行，请稍候")
        result = next((r for r in snap.get("super_completions", []) if r["id"] == result_id), None)
        if result is None:
            raise HTTPException(404, "超级补全结果不存在")
        try:
            return _apply_super_result(project, result, (req or SuperPlacementRequest()).model_dump(mode="json"))
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc


@app.get("/api/projects/{project_id}/super-completions/{result_id}/{artifact}")
def super_completion_artifact(project_id: str, result_id: str, artifact: str, placement: str | None = None):
    project = _project(project_id)
    snap = project.snapshot()
    results = snap.get("super_completions", [])
    result = next((item for item in results if item["id"] == result_id), None)
    if artifact in {"scene", "placed"} and result:
        try:
            values = (SuperPlacementRequest.model_validate_json(placement) if placement else SuperPlacementRequest()).model_dump(mode="json")
            with project._lock:
                preview = apply_part_model(project.workdir, project.snapshot(), result, persist=False,
                                           placement=values, include_others=artifact == "scene")
                content = Path(preview["preview_glb"]).read_bytes()
            return Response(content, media_type="model/gltf-binary", headers={"Cache-Control": "no-store"})
        except (ValueError, ValidationError) as exc:
            raise HTTPException(422, str(exc)) from exc
    key = {"image": "input_image", "model": "model_glb", "scene": "preview_glb",
           "comparison": "comparison_image", "comparison-source": "comparison_source_image",
           "comparison-report": "comparison_json", "crop": "crop_json"}.get(artifact)
    path = (result or {}).get(key) if key else (result or {}).get("view_images", {}).get(artifact)
    if not path or not Path(path).is_file():
        raise HTTPException(404, "超级补全产物不存在")
    suffix, media = ("glb", "model/gltf-binary") if artifact in {"model", "scene"} else ("json", "application/json") if artifact in {"crop", "comparison-report"} else ("png", "image/png")
    return FileResponse(path, media_type=media, filename=f"super_{result_id[:8]}_{artifact}.{suffix}")


# ---------------- 智能 UV ----------------


def _run_smart_uv(project: Project, bake: bool | None) -> None:
    try:
        result = run_smart_uv(project.workdir, _progress(project), cancel_check=project.cancel_requested, bake=bake)

        def save(data):
            target = _round(data, result["round"])
            if result["revision"] is None:
                target["smart_uv_glb"] = result["smart_uv_glb"]
                target["uv_render"] = result["uv_render"]
            for rev in target.get("revisions", []):
                if rev.get("name") == result["revision"]:
                    rev["smart_uv_glb"] = result["smart_uv_glb"]
                    rev["uv_render"] = result["uv_render"]
            data.update(
                status="success",
                stage="smart_uv",
                progress=100,
                message="智能 UV 完成",
                error=None,
                credits=float(data.get("credits", 0.0)) + result["credits"],
            )

        project.finish_task(save)
    except Exception as exc:
        _fail(project, exc)


@app.post("/api/projects/{project_id}/smart-uv", status_code=202)
def smart_uv_project(project_id: str, req: SmartUvRequest):
    """对照 uv_test：POST /mesh/uv 重展当前网格 UV。"""
    _check_key()
    project = _project(project_id)
    snap = project.snapshot()
    if not snap.get("active_round"):
        raise HTTPException(409, "请先完成智能分割再做智能 UV")
    if snap.get("status") == "running":
        raise HTTPException(409, "有任务正在运行，请稍候")
    project.update(
        status="running",
        stage="uv",
        progress=0,
        message="准备智能 UV",
        error=None,
    )
    job_thread(
        target=_run_smart_uv, args=(project, req.bake)
    ).start()
    return {"status": "running"}


@app.get("/api/projects/{project_id}/uv-preview")
def uv_preview(project_id: str):
    """智能 UV 布局预览图（webp）。"""
    snap = _project(project_id).snapshot()
    path = Path(_active_result(snap).get("uv_render") or "")
    if not path.is_file():
        raise HTTPException(404, "尚未生成 UV 布局预览")
    return FileResponse(path, media_type="image/webp", filename=f"{project_id[:8]}_uv.webp")


# ---------------- 生成贴图 ----------------


def _textured_glb(snap: dict) -> Path:
    """当前贴图产物：优先激活修订，未补全时取分割轮次自身的贴图。"""
    return Path(_active_result(snap).get("textured_glb") or "")


@app.post("/api/projects/{project_id}/texture", status_code=202)
def texture_project(project_id: str, req: TextureRequest):
    """生成贴图（models/texture，原始输入图作参考）。

    已补全时贴到最新修订，仅分割完成时直接贴到分割结果，因此首轮分割后即可使用。
    """
    _check_key()
    _check_texture_quality(req.texture_quality)
    project = _project(project_id)
    snap = project.snapshot()
    if not snap.get("active_round"):
        raise HTTPException(409, "请先完成智能分割再生成贴图")
    if snap.get("status") == "running":
        raise HTTPException(409, "有任务正在运行，请稍候")
    project.update(
        texture_settings={
            "enabled": True,
            "pbr": req.pbr,
            "quality": req.texture_quality,
        },
        status="running",
        stage="texture",
        progress=0,
        message="准备生成贴图",
        error=None,
    )
    job_thread(
        target=_run_texture,
        args=(project, req.pbr, req.texture_quality),
    ).start()
    return {"status": "running"}


@app.get("/api/projects/{project_id}/textured-model")
def textured_model(project_id: str):
    """当前贴图模型 GLB（生成贴图后可用）。"""
    snap = _project(project_id).snapshot()
    path = _textured_glb(snap)
    if not path.is_file():
        raise HTTPException(404, "贴图模型尚未生成")
    round_data = _active_round(snap)
    groups = round_data.get("part_merges", [])
    if groups:
        parts = mesh_ops.load_parts(path)
        parts = mesh_ops.merge_parts(parts, groups, _merged_group_colors(round_data))
        glb = mesh_ops.combined_scene(parts).export(file_type="glb")
        return Response(glb, media_type="model/gltf-binary", headers={
            "Content-Disposition": f'attachment; filename="{project_id[:8]}_textured.glb"',
        })
    return FileResponse(
        path, media_type="model/gltf-binary", filename=f"{project_id[:8]}_textured.glb"
    )


# ---------------- 随机换色 ----------------


@app.post("/api/projects/{project_id}/recolor")
def recolor_project(project_id: str, req: RecolorRequest):
    """按部件重新随机赋顶点色：重写 viewer.glb，视口与后续导出保持一致。"""
    project = _project(project_id)
    snap = project.snapshot()
    if not snap.get("active_revision"):
        raise HTTPException(409, "尚无补全结果")
    source = project.workdir / "completed.glb"
    if not source.exists():
        raise HTTPException(409, "尚无补全结果")
    seed = req.seed if req.seed is not None else random.randrange(2**31)
    parts = mesh_ops.load_parts(source)
    mesh_ops.apply_vertex_colors(parts, mesh_ops.random_palette(len(parts), seed))
    exporters.export_glb_combined(parts, project.workdir / "viewer.glb")
    infos = [part.info() for part in parts]

    def save(data):
        target = _round(data, data["active_round"])
        for rev in target.get("revisions", []):
            if rev["name"] == data["active_revision"]:
                rev["palette_seed"] = seed
                rev["parts"] = infos

    project.mutate(save)

    # 同步 manifest：后续重补从 manifest 读上一修订的 palette_seed，
    # 不同步会导致重补后颜色跳回换色前
    manifest_path = project.workdir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for manifest_round in manifest["segment_rounds"]:
        if manifest_round["name"] != snap["active_round"]:
            continue
        for manifest_rev in manifest_round.get("revisions", []):
            if manifest_rev["name"] == snap["active_revision"]:
                manifest_rev["palette_seed"] = seed
                manifest_rev["parts"] = infos
    manifest["parts"] = infos
    manifest_path.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return {"parts": infos, "seed": seed}


# ---------------- 导出 ----------------


@app.post("/api/projects/{project_id}/export")
def export_project(project_id: str, req: ExportRequest):
    """导出当前视图几何及其顶点色。分割完成即可导出。"""
    project = _project(project_id)
    snap = project.snapshot()
    source = _current_geometry(project, snap)
    parts = mesh_ops.load_parts(source)  # 已含顶点色（若有），导出为合拢几何
    round_data = _active_round(snap)
    groups = round_data.get("part_merges", [])
    if groups:
        parts = mesh_ops.merge_parts(parts, groups, _merged_group_colors(round_data))
    ext = "zip" if req.form == "parts" else req.format
    name = f"{project.id[:8]}_{req.form}"
    if req.part_name:
        name += f"_{req.part_name}"
    destination = project.workdir / "exports" / f"{name}.{ext}"
    destination.parent.mkdir(exist_ok=True)

    tripo_client = None
    if req.format == "fbx" and not config.TRIPO_MOCK and config.tripo_session().key:
        tripo_client = make_client()

    try:
        path, warning = exporters.export_model(
            parts,
            req.form,
            req.format,
            destination,
            part_name=req.part_name,
            tripo_client=tripo_client,
        )
    except ExportError as exc:
        raise HTTPException(422, str(exc))
    except TripoError as exc:
        raise HTTPException(502, config.tripo_session().redact(f"Tripo 转换失败: {exc}"))
    headers = {}
    if warning:
        # ASCII-only header：中文警告放 URL 编码，前端 decodeURIComponent 展示
        from urllib.parse import quote

        headers["X-Export-Warning"] = quote(warning)
    media = "application/zip" if ext == "zip" else "application/octet-stream"
    return FileResponse(path, media_type=media, filename=path.name, headers=headers)


# ---------------- 健康与设置 ----------------


@app.get("/api/health")
def health():
    return {
        "ok": True,
        "service": "smart",
        "mock": config.TRIPO_MOCK,
        "blender": exporters.find_blender(),
    }


@app.get("/api/settings")
def get_settings():
    return {"mock": config.TRIPO_MOCK, "chat_model": config.TRIPO_CHAT_MODEL,
            "workspace": config.tripo_session().workspace}


@app.post("/api/settings/verify")
def verify_api_key():
    """验证本次请求的密钥。仅返回余额，不保存密钥或改变其他用户的设置。"""
    from core.tripo_client import TripoClient
    from core.errors import TripoConnectionError

    if config.TRIPO_MOCK:
        raise HTTPException(409, "演示模式不验证真实密钥")
    _check_key()
    try:
        client = TripoClient(timeout=20.0)
        try:
            data = client.balance()
            return {"balance": float(data.get("balance") or 0)}
        finally:
            client.close()
    except TripoConnectionError:
        raise HTTPException(502, "无法连接所选 Tripo 站点，请检查服务器网络") from None
    except TripoError:
        raise HTTPException(400, "验证失败，请确认密钥有效且与所选 Tripo 站点一致") from None
    except Exception:
        raise HTTPException(502, "暂时无法验证 Tripo 密钥，请稍后重试") from None


@app.get("/api/design/forest-background")
def forest_background():
    """返回本机配置的森林背景图，不允许前端读取任意本地路径。"""
    path = Path(config.FOREST_BACKGROUND_PATH)
    if not path.is_file():
        raise HTTPException(404, "未配置工作台背景图")
    return FileResponse(path)


from .repair import register as register_repair

register_repair(app, sys.modules[__name__])


# 生产模式：npm run build 后由后端直接伺服前端
_dist = Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
if _dist.exists():
    app.mount("/", StaticFiles(directory=_dist, html=True), name="frontend")
