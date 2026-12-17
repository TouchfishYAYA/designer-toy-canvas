"""智能分割产品管线：smartsegment 轮次 → completion revisions。

首轮主流程：OpenAI 从上传原图生成 Mask → Tripo 原图建模 → mesh/segment(ref_image)。
用户上传 Mask 时跳过 OpenAI 生成；工作台重新分割也从原图生成 OpenAI Mask。

保留的智能分割流程（POST /mesh/smartsegment）：
- 高模/低模都先 POST /generation/image-to-model 显式建模，因此两者都能控制面数；
- 高模使用 H 系列 v3.1-20260211，低模使用 P 系列 P1-20260311；
- 将基模 GLB 上传后以 seg_type=model 执行智能分割；
- 重新分割 seg_type=model：对基模 GLB 重分割（新 hint / granularity），基模不重建；
- 补全用轮次 output.seg_task_id 作为 mesh/complete 的 input。

分割阶段从 Mask 提取部件顶点色。补全和重补按部件名继承 Mask 颜色，
缺少可用 Mask 时使用固定种子的随机配色。

纯同步阻塞，调用方（backend 线程 / Blender operator / 脚本）自行决定并发方式。
每个远端任务成功后立即下载临时 URL，并把状态组装进 manifest.json。
"""
from __future__ import annotations

import json
import random
import shutil
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable

from . import config, exporters, mesh_ops
from .errors import PipelineCancelled
from .mask_colors import MASK_LABEL_COLORS, apply_mask_colors, mask_part_labels

# progress(stage, pct 0-100, message)
ProgressFn = Callable[[str, int, str], None]
CancelCheck = Callable[[], bool]

GRANULARITIES = ("coarse", "medium", "fine")
MODEL_QUALITIES = ("high", "low")
HIGH_POLY_MODEL = "v3.1-20260211"
LOW_POLY_MODEL = "P1-20260311"  # P 系列：低面数、干净拓扑
LOW_FACE_LIMIT_MIN = 50
LOW_FACE_LIMIT_MAX = 20_000
HIGH_FACE_LIMIT_MIN = 1_000
HIGH_FACE_LIMIT_MAX = 1_500_000
DEFAULT_LOW_FACE_LIMIT = 10_000
DEFAULT_HIGH_FACE_LIMIT = 100_000

# 对话调 Mask 两段式：
# OpenAI 视觉对话 → 英文部件标签；OpenAI Images Edits + 上传原图 → 纯色 Mask。
MASK_PROMPT_HEAD = (
    "Produce a pure semantic segmentation mask image — do NOT include the "
    "original photo.\n\n"
    "STRICT RULES (highest priority):\n"
    "1. Output a flat solid-color mask ONLY: no photo, texture, gradient, or "
    "semi-transparency.\n"
    "2. Fill each listed category with its own single fully-opaque, "
    "high-saturation solid color; same category always uses the same color.\n"
    "3. Fill everything not listed (background, unlisted objects, empty areas) "
    "with pure white (#FFFFFF).\n"
    "4. Each colored region must precisely follow the object's true visible "
    "contour; never spill past its edges or leave it partly uncovered.\n"
    "5. Adjacent categories must use clearly different colors.\n"
    "6. No outlines, borders, shadows, glows, text or decoration.\n"
    "7. Preserve the original image's aspect ratio, framing, viewpoint and object "
    "positions. Do not crop, rotate, rearrange or invent hidden parts.\n\n"
    "Output a solid-color mask for each category: "
)

# 贴图质量（POST /models/texture 的 texture_quality）：detailed 为高质量档
TEXTURE_QUALITIES = ("standard", "detailed")


@dataclass
class PipelineOptions:
    granularity: str = "medium"      # coarse | medium | fine
    hint: str | None = None          # 提示词，辅助识别需要分割的部件
    model_quality: str = "high"
    face_limit: int | None = None
    completion_mode: str = "quick_cap"
    model_seed: int | None = None
    auto_size: bool = False
    geometry_quality: str = "standard"


@dataclass
class PipelineResult:
    workdir: str
    viewer_glb: str
    parts: list[dict]
    tasks: dict[str, str]
    credits: float
    manifest: str | None = None
    segment_round: str | None = None
    revision: str | None = None


@dataclass
class SegmentRoundResult:
    workdir: str
    round_name: str
    round_dir: str
    seg_type: str            # image/model（旧智能分割）| mask（工作台原图 Mask 分割）
    hint: str | None
    granularity: str | None  # mask 轮次为 None：划分由 ref_image 决定，粒度不参与
    task_id: str             # smartsegment 任务 id
    seg_task_id: str         # 底层网格分割任务 id（mesh/complete 的 input）
    prompt: str | None       # 服务端识别出的语义标签串
    segment_glb: str
    viewer_glb: str          # 部件名规范化，可带 Mask 顶点色
    mask_image: str | None   # 分割 mask 示意图
    parts: list[dict]
    credits: float
    part_labels: dict[str, str] = field(default_factory=dict)


def _resolve_options(options: PipelineOptions | None) -> PipelineOptions:
    """补齐建模默认值并统一校验，供智能分割和 Mask 首轮共用。"""
    opts = options or PipelineOptions()
    if opts.granularity not in GRANULARITIES:
        raise ValueError(f"无效粒度: {opts.granularity}（可选 {', '.join(GRANULARITIES)}）")
    if opts.model_quality not in MODEL_QUALITIES:
        raise ValueError(f"无效模型质量: {opts.model_quality}（可选 {', '.join(MODEL_QUALITIES)}）")
    if opts.face_limit is None:
        opts.face_limit = (
            DEFAULT_LOW_FACE_LIMIT
            if opts.model_quality == "low"
            else DEFAULT_HIGH_FACE_LIMIT
        )
    limits = (
        (LOW_FACE_LIMIT_MIN, LOW_FACE_LIMIT_MAX)
        if opts.model_quality == "low"
        else (HIGH_FACE_LIMIT_MIN, HIGH_FACE_LIMIT_MAX)
    )
    if not limits[0] <= int(opts.face_limit) <= limits[1]:
        raise ValueError(
            f"无效面数: {opts.face_limit}（{opts.model_quality} 可选 {limits[0]}–{limits[1]}）"
        )
    return opts


def make_client():
    if config.TRIPO_MOCK:
        from .mock import MockTripoClient

        return MockTripoClient()
    from .tripo_client import TripoClient

    return TripoClient()


def make_uv_client():
    """智能 UV 客户端：有测试服 Key 时走 openapi-staging（uv_test 已跑通的路径）。"""
    if config.TRIPO_MOCK:
        from .mock import MockTripoClient

        return MockTripoClient()
    from .tripo_client import TripoClient

    if config.TRIPO_INTL_STAGING_API_KEY:
        return TripoClient(
            api_key=config.TRIPO_INTL_STAGING_API_KEY,
            base_url=config.TRIPO_STAGING_BASE_URL,
        )
    return TripoClient()


def _current_texture_target(manifest: dict[str, Any]) -> tuple[dict, dict | None, Path]:
    """当前贴图/UV 目标：有补全修订则用最新修订，否则用分割轮次。"""
    round_name = manifest.get("active_round")
    if not round_name:
        raise ValueError("尚未完成智能分割")
    entry = _round_entry(manifest, round_name)
    revisions = entry.get("revisions") or []
    target = revisions[-1] if revisions else entry
    target_dir = (
        Path(target["completed_glb"]).parent if revisions else Path(entry["round_dir"])
    )
    return entry, (target if revisions else None), target_dir


def _stage_progress(progress: ProgressFn, stage: str, lo: int, hi: int, message: str):
    """把单个 Tripo 任务的 0-100 progress 映射到总进度 [lo, hi]。"""

    def on_task(task: dict) -> None:
        pct = lo + int((hi - lo) * (task.get("progress") or 0) / 100)
        progress(stage, pct, message)

    return on_task


def _read_manifest(workdir: Path) -> dict[str, Any]:
    path = workdir / "manifest.json"
    if not path.exists():
        return {
            "version": 4,
            "workdir": str(workdir),
            "generation": None,
            "segment_rounds": [],
            "active_round": None,
            "viewer_glb": None,
            "parts": [],
            "tasks": {},
            "credits": 0.0,
        }
    return json.loads(path.read_text(encoding="utf-8"))


def _write_manifest(workdir: Path, manifest: dict[str, Any]) -> Path:
    path = workdir / "manifest.json"
    path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def _next_round_name(manifest: dict[str, Any]) -> str:
    used = {item.get("name") for item in manifest.get("segment_rounds", [])}
    index = 1
    while f"round_{index:03d}" in used:
        index += 1
    return f"round_{index:03d}"


def _round_entry(manifest: dict[str, Any], round_name: str) -> dict[str, Any]:
    for item in manifest.get("segment_rounds", []):
        if item.get("name") == round_name:
            return item
    raise ValueError(f"manifest 中找不到分割轮次: {round_name}")


def _write_compat_result(
    workdir: Path,
    viewer_glb: Path,
    parts,
    manifest: dict[str, Any],
    round_name: str,
    revision_name: str,
) -> PipelineResult:
    result = PipelineResult(
        workdir=str(workdir),
        viewer_glb=str(viewer_glb),
        parts=[part.info() for part in parts],
        tasks=dict(manifest.get("tasks", {})),
        credits=float(manifest.get("credits", 0.0)),
        manifest=str(workdir / "manifest.json"),
        segment_round=round_name,
        revision=revision_name,
    )
    (workdir / "parts.json").write_text(
        json.dumps(asdict(result), ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return result


def _store_generation(
    client,
    manifest: dict[str, Any],
    workdir: Path,
    task: dict,
    image_path,
    file_token,
    *,
    gen_model: str,
    model_quality: str,
    credits: float,
    face_limit: int | None = None,
) -> dict:
    """下载基模 GLB / 渲染图并写入 manifest.generation（model_url 约 5 分钟过期）。"""
    output = task.get("output") or {}
    model_url = output.get("model_url")
    if not model_url:
        raise ValueError("建模任务成功但响应缺少 output.model_url")
    generated_glb = workdir / "generated.glb"
    client.download(model_url, generated_glb)
    rendered = None
    if output.get("rendered_image_url"):
        rendered = str(workdir / "generated.png")
        client.download(output["rendered_image_url"], rendered)
    generation = {
        "workdir": str(workdir),
        "image_path": str(image_path),
        "file_token": file_token,
        "task_id": task["task_id"],
        "gen_model": gen_model,
        "model_quality": model_quality,
        "face_limit": face_limit,
        "generated_glb": str(generated_glb),
        "rendered_image": rendered,
        "base_file_token": None,  # seg_type=model 首次上传后缓存
        "credits": credits,
    }
    manifest["generation"] = generation
    manifest["tasks"]["generate"] = task["task_id"]
    return generation


def run_generate_base(
    workdir: str | Path,
    image_path: str | Path,
    options: PipelineOptions | None = None,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
    standalone: bool = False,
) -> dict:
    """生成并保存可供多个分割轮次复用的基模。"""
    opts = _resolve_options(options)
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    manifest = _read_manifest(workdir)
    if manifest.get("generation") is not None:
        raise ValueError("项目已经生成基模")
    client = client or make_client()
    progress("upload", 2, "上传图片")
    image_token = client.upload_file(image_path)
    gen_model = LOW_POLY_MODEL if opts.model_quality == "low" else HIGH_POLY_MODEL
    quality_name = "低模" if opts.model_quality == "low" else "高模"
    label = f"生成{quality_name}基础模型"
    progress("generate", 5, label)
    controls = {}
    if opts.model_seed is not None:
        controls["model_seed"] = opts.model_seed
    if opts.auto_size:
        controls["auto_size"] = True
    if opts.model_quality == "high" and opts.geometry_quality != "standard":
        controls["geometry_quality"] = opts.geometry_quality
    task_id = client.image_to_model(
        image_token, model=gen_model, texture=False, pbr=False, face_limit=int(opts.face_limit), **controls,
    )
    # In a combined job the remaining progress belongs to segmentation.
    download_at = 95 if standalone else 38
    task = client.wait(task_id, _stage_progress(progress, "generate", 5, download_at, label), cancel_check)
    progress("generate", download_at, f"下载{quality_name}基模")
    generation = _store_generation(
        client, manifest, workdir, task, image_path, image_token,
        gen_model=gen_model, model_quality=opts.model_quality, face_limit=int(opts.face_limit),
        credits=float(task.get("credits_consumed") or 0),
    )
    generation.update(controls)
    manifest["credits"] = float(manifest.get("credits", 0.0)) + generation["credits"]
    _write_manifest(workdir, manifest)
    return generation


def run_smart_segment_round(
    workdir: str | Path,
    options: PipelineOptions | None = None,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    image_path: str | Path | None = None,
    round_name: str | None = None,
    client=None,
) -> SegmentRoundResult:
    """执行一个智能分割轮次。

    manifest 无 generation（首轮）时必须传 image_path：
    - model_quality=high：H 系列显式建模，再 seg_type=model 分割；
    - model_quality=low：P 系列显式建模，再 seg_type=model 分割。
    已有 generation 时走 seg_type=model，对缓存基模 GLB 用新 hint/granularity 重分割。
    分割阶段不写顶点色，viewer.glb 仅做部件名规范化。
    """
    opts = _resolve_options(options)
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    manifest = _read_manifest(workdir)
    round_name = round_name or _next_round_name(manifest)
    if any(item.get("name") == round_name for item in manifest["segment_rounds"]):
        raise ValueError(f"分割轮次已存在: {round_name}")
    round_dir = workdir / "segment_rounds" / round_name
    # 失败重试会撞上残留空目录；manifest 已保证轮次不重名，可安全复用
    round_dir.mkdir(parents=True, exist_ok=True)
    client = client or make_client()

    generation = manifest.get("generation")
    seg_lo = 5
    if generation is None:
        if image_path is None:
            raise ValueError("首轮智能分割必须提供 image_path")
        run_generate_base(workdir, image_path, opts, progress, cancel_check, client=client)
        manifest = _read_manifest(workdir)
        generation = manifest["generation"]
        quality_name = "低模" if opts.model_quality == "low" else "高模"
        progress("upload", 42, "上传基模")
        source = client.upload_file(generation["generated_glb"])
        generation["base_file_token"] = source
        seg_type = "model"
        label = f"智能分割（{quality_name}）"
        seg_lo = 45
    else:
        seg_type = "model"
        source = generation.get("base_file_token")
        if not source:
            progress("upload", 2, "上传基模")
            source = client.upload_file(generation["generated_glb"])
            generation["base_file_token"] = source
        label = "重新智能分割"

    progress("segment", seg_lo, label)
    task_id = client.smart_segment(
        seg_type, source, granularity=opts.granularity, hint=opts.hint
    )
    task = client.wait(
        task_id, _stage_progress(progress, "segment", seg_lo, 92, label), cancel_check
    )
    output = task.get("output") or {}
    seg_model_url = output.get("seg_model_url")
    if not seg_model_url:
        raise ValueError("智能分割成功但响应缺少 output.seg_model_url")

    segment_glb = round_dir / "segment.glb"
    client.download(seg_model_url, segment_glb)
    mask_image = None
    if output.get("mask_url"):
        mask_image = str(round_dir / "mask.png")
        client.download(output["mask_url"], mask_image)

    parts = mesh_ops.load_parts(segment_glb)
    if mask_image:
        apply_mask_colors(parts, mask_image)
    viewer_glb = round_dir / "viewer.glb"
    progress("segment", 97, "优化高模预览")
    exporters.export_glb_combined(parts, viewer_glb, include_normals=False)

    credits = float(task.get("credits_consumed") or 0)
    result = SegmentRoundResult(
        workdir=str(workdir),
        round_name=round_name,
        round_dir=str(round_dir),
        seg_type=seg_type,
        hint=opts.hint,
        granularity=opts.granularity,
        task_id=task_id,
        seg_task_id=output.get("seg_task_id") or task_id,
        prompt=output.get("prompt"),
        segment_glb=str(segment_glb),
        viewer_glb=str(viewer_glb),
        mask_image=mask_image,
        parts=[part.info() for part in parts],
        credits=credits,
    )
    entry = asdict(result)
    entry["name"] = entry.pop("round_name")
    entry["revisions"] = []
    manifest["segment_rounds"].append(entry)
    manifest["active_round"] = round_name
    manifest["tasks"][f"segment:{round_name}"] = task_id
    manifest["credits"] = float(manifest.get("credits", 0.0)) + credits
    _write_manifest(workdir, manifest)
    progress("segment", 100, "分割完成")
    return result


def run_mask_generate(
    workdir: str | Path,
    message: str,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
    retry: bool = False,
    edited_mask_context: str | None = None,
    edited_mask: Path | bytes | None = None,
    reference_image: Path | None = None,
    image_path: str | Path | None = None,
    granularity: str | None = None,
) -> dict:
    """OpenAI 理解多轮拆分要求，再直接从上传原图生成 Mask。

    每轮都把上传原图交给 OpenAI 视觉模型整理标签，再把同一张原图、
    标签和严格纯色规则交给 Images Edits。候选、标签与对话历史存 manifest。
    retry=True 表示重发上一条失败指令，不重复写入用户消息。
    """
    message = (message or "").strip()
    if not message:
        raise ValueError("对话内容不能为空")
    workdir = Path(workdir)
    manifest = _read_manifest(workdir)
    generation = manifest.get("generation")
    chat = manifest.setdefault(
        "mask_chat", {"messages": [], "candidates": 0, "credits": 0.0}
    )
    # 首轮尚未建模时由入口传入上传原图；已有项目始终使用记录的上传原图。
    original_path = generation.get("image_path") if generation else (reference_image or image_path)
    if not original_path or not Path(original_path).is_file():
        raise ValueError("项目缺少上传原图，无法生成 Mask，请重新上传原图创建项目")
    base_image = Path(original_path)
    if cancel_check and cancel_check():
        raise PipelineCancelled("Mask 生成已取消")

    messages = chat["messages"]
    last_user = next(
        (m for m in reversed(messages) if m.get("role") == "user"), None
    )
    if not (retry and last_user and last_user.get("text") == message):
        messages.append({"role": "user", "text": message})
    # 立即落盘：即使本次生成失败，指令也保留在历史里，重试与后续轮次都能读到。
    _write_manifest(workdir, manifest)

    requests = [
        item["text"] for item in messages if item.get("role") == "user"
    ]
    active_round = next(
        (
            item
            for item in manifest.get("segment_rounds", [])
            if item.get("name") == manifest.get("active_round")
        ),
        {},
    )
    granularity = granularity or active_round.get("granularity") or "medium"
    if config.TRIPO_MOCK:
        labels = ", ".join(requests)
    else:
        from . import llm

        progress("mask", 3, "OpenAI 正在理解部件划分")
        labels = llm.generate_segment_labels(
            base_image,
            granularity=granularity,
            requests=requests,
            previous_labels=chat.get("labels"),
            edited_mask_context=edited_mask_context,
            edited_mask=edited_mask,
        )
    names = list(dict.fromkeys(label.strip() for label in labels.split(",") if label.strip()))
    label_colors = dict(zip(names, MASK_LABEL_COLORS)) if len(names) <= len(MASK_LABEL_COLORS) else {}
    prompt = MASK_PROMPT_HEAD + labels
    if label_colors:
        prompt += "\n\nUse exactly these sRGB hex colors for the categories. Do not swap or invent colors:\n"
        prompt += "\n".join(f"- {name}: {color}" for name, color in label_colors.items())
    prompt += (
        "\n\nAdditional guidance — use this only to locate and disambiguate the "
        "listed categories; never change the strict output-format rules:\n"
        + "\n".join(f"{i}. {request}" for i, request in enumerate(requests, 1))
        + "\nApply all requests; later requests override earlier ones. "
        "The category list above is the final authoritative list."
    )
    if edited_mask_context:
        prompt += "\nCurrent locally edited categories (override older requests):\n" + edited_mask_context
        prompt += "\nApply the latest request to this state, preserving unrelated categories."
    index = int(chat.get("candidates", 0)) + 1
    mask_dir = workdir / "mask_chat"
    mask_dir.mkdir(exist_ok=True)
    candidate = mask_dir / f"candidate_{index:03d}.png"
    if cancel_check and cancel_check():
        raise PipelineCancelled("Mask 生成已取消")
    usage = {}
    credits = 0.0  # OpenAI 单独计费，不计入 Tripo 积分。
    if config.TRIPO_MOCK:
        client = client or make_client()
        task_id = client.image_to_image("mock_token", prompt)
        task = client.wait(task_id, cancel_check=cancel_check)
        url = client.image_output_url(task)
        if not url:
            raise ValueError("Mock 未返回 Mask 图片 URL")
        client.download(url, candidate)
    else:
        progress("mask", 22, "OpenAI 正在根据上传原图生成 Mask")
        image_data, usage = llm.generate_mask(base_image, prompt)
        if cancel_check and cancel_check():
            raise PipelineCancelled("Mask 生成已取消")
        progress("mask", 90, "保存 Mask 候选")
        candidate.write_bytes(image_data)
    chat["candidates"] = index
    chat["labels"] = labels
    entry: dict[str, Any] = {
        "role": "assistant",
        "text": (
            f"OpenAI 识别部件：{labels}。已生成第 {index} 版 Mask；"
            + ("将自动使用此 Mask 交给 Tripo 分割模型。" if generation is None else
               "满意就点「用此 Mask 重新分割」，不满意请继续描述调整。")
        ),
        "candidate": index,
        "labels": labels,
        "label_colors": label_colors,
        "image_provider": "mock" if config.TRIPO_MOCK else "openai",
        "image_model": None if config.TRIPO_MOCK else config.OPENAI_IMAGE_MODEL,
        "source_image": str(base_image),
        "image_usage": usage,
    }
    candidate_path = str(candidate)
    chat["messages"].append(entry)
    chat["credits"] = float(chat.get("credits", 0.0)) + credits
    _write_manifest(workdir, manifest)
    progress("mask", 100, "Mask 已生成")
    return {"chat": chat, "candidate_path": candidate_path, "credits": credits}


def run_openai_mask_segment_round(
    workdir: str | Path,
    image_path: str | Path,
    options: PipelineOptions | None = None,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
    mask_label_colors: dict[str, str] | None = None,
) -> SegmentRoundResult:
    """开始创造：原图 → OpenAI Mask → 原图建模 → Tripo ref_image 分割。"""
    opts = _resolve_options(options)
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    if _read_manifest(workdir).get("generation") is not None:
        raise ValueError("项目已经生成基模，请使用对话调 Mask 或重新分割")
    run_mask_generate(
        workdir,
        opts.hint or "按所选粒度将原图主体划分为可独立拆分的部件",
        lambda stage, pct, text: progress(stage, int(pct * 0.35), text),
        cancel_check,
        client=client,
        image_path=image_path,
        granularity=opts.granularity,
    )
    if cancel_check and cancel_check():
        raise PipelineCancelled("开始创造已取消")
    return run_reference_mask_segment_round(
        workdir, image_path, None, opts,
        lambda stage, pct, text: progress(stage, 35 + int(pct * 0.65), text),
        cancel_check, client=client,
    )


def run_openai_mask_resegment_round(
    workdir: str | Path,
    options: PipelineOptions | None = None,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
) -> SegmentRoundResult:
    """重新分割：原图生成新的 OpenAI Mask，再按 Mask 分割已有基模。"""
    opts = _resolve_options(options)
    workdir = Path(workdir)
    if _read_manifest(workdir).get("generation") is None:
        raise ValueError("基模尚未生成，无法重新分割")
    run_mask_generate(
        workdir,
        opts.hint or "按本次所选粒度重新划分原图主体的可独立拆分部件",
        lambda stage, pct, text: progress(stage, int(pct * .5), text),
        cancel_check,
        client=client,
        granularity=opts.granularity,
    )
    if cancel_check and cancel_check():
        raise PipelineCancelled("重新分割已取消")
    return run_mask_segment_round(
        workdir,
        lambda stage, pct, text: progress(stage, 50 + int(pct * .5), text),
        cancel_check,
        client=client,
    )


def run_reference_mask_segment_round(
    workdir: str | Path,
    image_path: str | Path,
    mask_path: str | Path | None,
    options: PipelineOptions | None = None,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
    mask_label_colors: dict[str, str] | None = None,
) -> SegmentRoundResult:
    """参考原图生成基模，再用上传或 OpenAI 生成的 Mask 执行 v2 网格分割。

    这是无需先跑 smartsegment 的首轮入口：
    image-to-model(reference image) → mesh/segment(input=生成任务, ref_image=mask)。
    mask_path=None 时采用最新候选，并保留其部件标签和颜色映射。
    """
    workdir = Path(workdir)
    manifest = _read_manifest(workdir)
    if manifest.get("generation") is not None:
        raise ValueError("项目已经生成基模，不能重复执行 Mask 首轮建模")

    image_path = Path(image_path)
    if mask_path is None:
        count = int((manifest.get("mask_chat") or {}).get("candidates", 0))
        if not count:
            raise ValueError("尚未生成 Mask 候选")
        resolved_mask = workdir / "mask_chat" / f"candidate_{count:03d}.png"
    else:
        resolved_mask = Path(mask_path)
    if not image_path.exists():
        raise ValueError(f"参考图不存在: {image_path}")
    if not resolved_mask.is_file():
        raise ValueError(f"分割图不存在: {resolved_mask}")

    client = client or make_client()
    run_generate_base(workdir, image_path, options, progress, cancel_check, client=client)

    return run_mask_segment_round(
        workdir,
        progress,
        cancel_check,
        mask_path=mask_path,
        mask_label_colors=mask_label_colors,
        client=client,
        upload_progress=42,
        segment_start=45,
    )


def run_mask_segment_round(
    workdir: str | Path,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    mask_path: str | Path | None = None,
    mask_label_colors: dict[str, str] | None = None,
    round_name: str | None = None,
    client=None,
    upload_progress: int = 6,
    segment_start: int = 10,
) -> SegmentRoundResult:
    """用对话生成的 Mask 作 ref_image，调 POST /mesh/segment 对基模重新分拆。

    划分完全由 Mask 决定，因此不接受粒度/提示词等分割参数。mask_path 缺省取
    mask_chat 最新候选。产出的轮次与 smartsegment 轮次同构，后续补全/重补/导出
    复用同一条链路（mesh/complete 的 input 直接用本任务 id）。
    """
    workdir = Path(workdir)
    manifest = _read_manifest(workdir)
    generation = manifest.get("generation")
    if generation is None:
        raise ValueError("基模尚未生成，无法按 Mask 重新分割")
    chat = manifest.get("mask_chat") or {}
    candidate_labels = None
    label_colors = mask_label_colors or {}
    if mask_path is None:
        count = int(chat.get("candidates", 0))
        if not count:
            raise ValueError("尚未生成 Mask 候选，请先在对话框中描述部件划分")
        mask_path = workdir / "mask_chat" / f"candidate_{count:03d}.png"
        candidate = next((m for m in reversed(chat.get("messages", [])) if m.get("candidate") == count), {})
        candidate_labels = candidate.get("labels")
        if not candidate_labels:
            text = candidate.get("text", "")
            prefix = "OpenAI 识别部件："
            candidate_labels = text.removeprefix(prefix).split("。已生成第", 1)[0] if text.startswith(prefix) else chat.get("labels")
        label_colors = candidate.get("label_colors", {})
    mask_path = Path(mask_path)
    if not mask_path.exists():
        raise ValueError(f"Mask 文件不存在: {mask_path}")

    round_name = round_name or _next_round_name(manifest)
    if any(item.get("name") == round_name for item in manifest["segment_rounds"]):
        raise ValueError(f"分割轮次已存在: {round_name}")
    round_dir = workdir / "segment_rounds" / round_name
    # 失败重试会撞上残留空目录；manifest 已保证轮次不重名，可安全复用
    round_dir.mkdir(parents=True, exist_ok=True)
    client = client or make_client()

    # ref_image 引导依赖 Tripo 侧的模型朝向/视角上下文：input 必须用生成任务的
    # task_id（低模=image-to-model，高模=smartsegment 的 model_task_id）。
    # 重新上传的裸 GLB 会丢失该上下文，导致分割结果与 Mask 对不上。
    source = generation.get("task_id")
    if not source:
        source = generation.get("base_file_token")
        if not source:
            progress("upload", max(2, upload_progress - 4), "上传基模")
            source = client.upload_file(generation["generated_glb"])
            generation["base_file_token"] = source
    progress("upload", upload_progress, "上传分割图")
    mask_token = client.upload_file(mask_path)

    label = "按 Mask 网格分割"
    progress("segment", segment_start, label)
    task_id = client.mesh_segment(source, model="v2.0-20260430", ref_image=mask_token)
    task = client.wait(
        task_id,
        _stage_progress(progress, "segment", segment_start, 92, label),
        cancel_check,
    )
    output = task.get("output") or {}
    model_url = output.get("model_url")
    if not model_url:
        raise ValueError("网格分割成功但响应缺少 output.model_url")
    segment_glb = round_dir / "segment.glb"
    client.download(model_url, segment_glb)
    mask_image = str(round_dir / "mask.png")
    shutil.copyfile(mask_path, mask_image)

    parts = mesh_ops.load_parts(segment_glb)
    apply_mask_colors(parts, mask_image, reference_mask=True)
    viewer_glb = round_dir / "viewer.glb"
    progress("segment", 97, "优化分割预览")
    exporters.export_glb_combined(parts, viewer_glb, include_normals=False)

    last_user = next(
        (m["text"] for m in reversed(chat.get("messages", [])) if m.get("role") == "user"),
        None,
    )
    credits = float(task.get("credits_consumed") or 0)
    result = SegmentRoundResult(
        workdir=str(workdir),
        round_name=round_name,
        round_dir=str(round_dir),
        seg_type="mask",
        hint=last_user,
        granularity=None,
        task_id=task_id,
        seg_task_id=task_id,  # mesh/complete 的 input 直接用 mesh/segment 任务 id
        # 对话候选优先用 OpenAI 标签；直接上传的 Mask 接收网格分割返回标签（若有）。
        prompt=candidate_labels or output.get("prompt"),
        segment_glb=str(segment_glb),
        viewer_glb=str(viewer_glb),
        mask_image=mask_image,
        parts=[part.info() for part in parts],
        credits=credits,
        part_labels=mask_part_labels(parts, label_colors),
    )
    entry = asdict(result)
    entry["name"] = entry.pop("round_name")
    entry["revisions"] = []
    manifest["segment_rounds"].append(entry)
    manifest["active_round"] = round_name
    manifest["tasks"][f"segment:{round_name}"] = task_id
    manifest["credits"] = float(manifest.get("credits", 0.0)) + credits
    _write_manifest(workdir, manifest)
    progress("segment", 100, "分割完成")
    return result


def _run_completion(
    segment_round: SegmentRoundResult,
    part_names: list[str] | None,
    options: PipelineOptions | None,
    progress: ProgressFn,
    cancel_check: CancelCheck | None,
    client,
) -> PipelineResult:
    opts = options or PipelineOptions()
    workdir = Path(segment_round.workdir)
    manifest = _read_manifest(workdir)
    round_entry = _round_entry(manifest, segment_round.round_name)
    revisions = round_entry.setdefault("revisions", [])
    revision_name = f"revision_{len(revisions) + 1:03d}"
    revision_dir = Path(segment_round.round_dir) / "revisions" / revision_name
    # 失败重试会撞上残留空目录；revision 序号由 manifest 中已登记数决定，可安全复用
    revision_dir.mkdir(parents=True, exist_ok=True)
    client = client or make_client()

    label = "智能补全" if part_names is None else f"重补 {', '.join(part_names)}"
    progress("complete", 0, label)
    cmp_id = client.mesh_complete(
        segment_round.seg_task_id,
        part_names=part_names,
        completion_mode=opts.completion_mode,
    )
    cmp = client.wait(
        cmp_id, _stage_progress(progress, "complete", 0, 80, label), cancel_check
    )
    output = cmp.get("output") or {}
    model_url = output.get("model_url")
    if not model_url:
        raise ValueError("补全任务成功但响应缺少 output.model_url")
    completed_glb = revision_dir / "completed.glb"
    client.download(model_url, completed_glb)
    rendered = None
    if output.get("rendered_image_url"):
        rendered = str(revision_dir / "rendered.png")
        client.download(output["rendered_image_url"], rendered)
    completed_parts = mesh_ops.load_parts(completed_glb)

    if part_names is None:
        assembled_parts = completed_parts
    else:
        if not part_names:
            raise ValueError("part_names 不能为空")
        previous_revision = revisions[-1] if revisions else None
        # API 允许直接对 mesh/segment 任务指定部件。没有整体补全修订时，
        # 以分割结果作为底稿；已有修订时继续沿用上一版，保留其他部件的补全结果。
        previous = Path(previous_revision["assembled_glb"]) if previous_revision else None
        if previous is None or not previous.exists():
            previous = Path(segment_round.segment_glb)
        if not previous.exists():
            raise ValueError(f"找不到部件组装基线: {previous}")
        base_parts = mesh_ops.load_parts(previous)
        assembled_parts = mesh_ops.replace_parts(base_parts, completed_parts, part_names)

    previous_seed = revisions[-1].get("palette_seed") if revisions else None
    mask_colors = {part["name"]: tuple(part["color"]) for part in segment_round.parts if part.get("color")}
    use_mask = previous_seed is None and any(part.name in mask_colors for part in assembled_parts)
    if use_mask:
        palette_seed = None
        progress("colorize", 90, "继承分割图顶点色")
        for part in assembled_parts:
            if part.name in mask_colors:
                mesh_ops.apply_vertex_color(part, mask_colors[part.name], srgb=True)
    else:
        palette_seed = previous_seed if previous_seed is not None else random.randrange(2**31)
        progress("colorize", 90, "按部件写入随机顶点色")
        mesh_ops.apply_vertex_colors(
            assembled_parts, mesh_ops.random_palette(len(assembled_parts), palette_seed)
        )
    assembled_glb = revision_dir / "assembled.glb"
    exporters.export_glb_combined(assembled_parts, assembled_glb)
    shutil.copyfile(assembled_glb, workdir / "completed.glb")
    viewer_glb = workdir / "viewer.glb"
    exporters.export_glb_combined(assembled_parts, viewer_glb)
    revision = {
        "name": revision_name,
        "task_id": cmp_id,
        "part_names": part_names,
        "completion_mode": opts.completion_mode,
        "palette_seed": palette_seed,
        "completed_glb": str(completed_glb),
        "assembled_glb": str(assembled_glb),
        "rendered_image": rendered,
        "parts": [part.info() for part in assembled_parts],
        "credits": float(cmp.get("credits_consumed") or 0),
    }
    if part_names is not None and previous_revision and previous_revision.get("local_assembly"):
        revision["local_assembly"] = True
        if "dovetail_cuts" in previous_revision:
            revision["dovetail_cuts"] = [c for c in previous_revision["dovetail_cuts"] if not {c["a"], c["b"]}.intersection(part_names)]
            revision["dovetail_sources"] = {k: v for k, v in previous_revision.get("dovetail_sources", {}).items() if k not in part_names}
        revision["replacement_sources"] = {
            name: members for name, members in previous_revision.get("replacement_sources", {}).items()
            if name not in part_names
        }
    revisions.append(revision)
    manifest["active_round"] = segment_round.round_name
    manifest["viewer_glb"] = str(viewer_glb)
    manifest["parts"] = revision["parts"]
    manifest["tasks"][f"complete:{segment_round.round_name}:{revision_name}"] = cmp_id
    manifest["credits"] = float(manifest.get("credits", 0.0)) + revision["credits"]
    _write_manifest(workdir, manifest)
    result = _write_compat_result(
        workdir, viewer_glb, assembled_parts, manifest, segment_round.round_name, revision_name
    )
    progress("done", 100, "完成")
    return result


def run_complete_all(
    segment_round: SegmentRoundResult,
    options: PipelineOptions | None = None,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
) -> PipelineResult:
    """补全指定分割轮次的全部部件，随后写入部件顶点色。"""
    return _run_completion(
        segment_round, None, options, progress, cancel_check, client
    )


def run_recomplete_part(
    segment_round: SegmentRoundResult,
    part_names: list[str],
    options: PipelineOptions | None = None,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
) -> PipelineResult:
    """按部件名重补，并与上一版未选中的部件组装修订版（颜色沿用上一版 seed）。"""
    names = list(dict.fromkeys(part_names))
    if not names:
        raise ValueError("part_names 至少需要一个部件名")
    return _run_completion(
        segment_round, names, options, progress, cancel_check, client
    )


def run_smart_uv(
    workdir: str | Path,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
    bake: bool | None = None,
) -> dict:
    """对照 E:\\uv_test 已跑通的链路：上传当前网格 → POST /mesh/uv → 下载重展结果。

    有 TRIPO_INTL_STAGING_API_KEY 时走国际测试服（正式环境该接口常 404）。
    默认 bake=False（分割后还没有可贴的原贴图）；目标上已有 textured.glb 时改为烘焙。
    """
    workdir = Path(workdir)
    manifest = _read_manifest(workdir)
    entry, revision, target_dir = _current_texture_target(manifest)
    target = revision or entry
    source_glb = Path(
        target.get("assembled_glb")
        or target.get("completed_glb")
        or entry["segment_glb"]
    )
    if not source_glb.is_file():
        raise ValueError(f"找不到用于智能 UV 的模型: {source_glb}")
    if bake is None:
        bake = bool(target.get("textured_glb") and Path(target["textured_glb"]).is_file())

    client = client or make_uv_client()
    progress("uv", 4, "上传模型做智能 UV")
    token = client.upload_file(source_glb)
    progress("uv", 12, "智能重展 UV")
    task_id = client.mesh_uv(token, bake=bake)
    task = client.wait(
        task_id, _stage_progress(progress, "uv", 12, 88, "智能重展 UV"), cancel_check
    )
    output = task.get("output") or {}
    model_url = output.get("model_url") or output.get("pbr_model") or output.get("model")
    if isinstance(model_url, dict):
        model_url = model_url.get("url")
    if not model_url:
        raise ValueError("智能 UV 成功但响应缺少模型 URL")

    dest = target_dir / "smart_uv.glb"
    progress("uv", 90, "下载智能 UV 模型")
    client.download(model_url, dest)
    uv_render = None
    preview = output.get("uv_render_url")
    if isinstance(preview, dict):
        preview = preview.get("url")
    if preview:
        uv_render = target_dir / "uv_render.webp"
        client.download(preview, uv_render)

    credits = float(task.get("credits_consumed") or 0)
    target["smart_uv_glb"] = str(dest)
    target["smart_uv_task_id"] = task_id
    target["smart_uv_bake"] = bake
    target["uv_render"] = str(uv_render) if uv_render else None
    target["credits"] = float(target.get("credits", 0.0)) + credits
    round_name = entry["name"]
    revision_name = revision["name"] if revision else None
    manifest["tasks"][f"smart_uv:{round_name}:{revision_name or 'segment'}"] = task_id
    manifest["credits"] = float(manifest.get("credits", 0.0)) + credits
    _write_manifest(workdir, manifest)
    progress("uv", 100, "智能 UV 完成")
    return {
        "round": round_name,
        "revision": revision_name,
        "smart_uv_glb": str(dest),
        "uv_render": str(uv_render) if uv_render else None,
        "credits": credits,
    }


def run_texture(
    workdir: str | Path,
    progress: ProgressFn = lambda *a: None,
    cancel_check: CancelCheck | None = None,
    *,
    client=None,
    pbr: bool = True,
    texture_quality: str = "standard",
) -> dict:
    """为当前轮次生成贴图（POST /models/texture）。

    已补全时对最新补全修订贴图（保留补全后的部件结构）；只完成分割时直接对
    分割结果贴图，因此首轮分割后即可上贴图，无需先补全。按官方建议重新上传
    原始输入图作参考（texture_prompt.image）。产物 textured.glb / textured.png
    存在对应目录，高模与低模路径同构可用。
    """
    if texture_quality not in TEXTURE_QUALITIES:
        raise ValueError(
            f"无效贴图质量: {texture_quality}（可选 {', '.join(TEXTURE_QUALITIES)}）"
        )
    workdir = Path(workdir)
    manifest = _read_manifest(workdir)
    entry, revision, target_dir = _current_texture_target(manifest)
    target = revision or entry
    revision_name = revision["name"] if revision else None
    round_name = entry["name"]
    client = client or make_client()

    generation = manifest.get("generation") or {}
    texture_prompt = None
    image_path = generation.get("image_path")
    if image_path and Path(image_path).exists():
        progress("texture", 3, "上传参考图")
        texture_prompt = {"image": client.upload_file(image_path)}

    smart_uv_glb = target.get("smart_uv_glb")
    if smart_uv_glb and Path(smart_uv_glb).is_file():
        # 已重展 UV 时贴到新布局，避免 /models/texture 再走旧 UV。
        progress("texture", 5, "上传智能 UV 模型")
        source = client.upload_file(smart_uv_glb)
    elif revision and target.get("local_assembly"):
        progress("texture", 5, "上传重新组装的模型")
        source = client.upload_file(target["assembled_glb"])
    elif revision:
        # 补全任务 id 可直接作贴图输入，部件结构保留
        source = target["task_id"]
    else:
        # 分割任务不能直接作输入（服务端报 src_model_path not found），
        # 未补全时上传分割 GLB 走 file_token
        progress("texture", 5, "上传分割模型")
        source = client.upload_file(entry["segment_glb"])

    label = "生成贴图"
    progress("texture", 8, "正在提交贴图任务")
    task_id = client.texture_model(
        source,
        texture_prompt=texture_prompt,
        pbr=pbr,
        texture_quality=texture_quality,
    )
    progress("texture", 9, "Tripo 已接收，正在等待贴图")
    task = client.wait(task_id, _stage_progress(progress, "texture", 9, 90, label), cancel_check)
    output = task.get("output") or {}
    model_url = output.get("model_url")
    if not model_url:
        raise ValueError("贴图任务成功但响应缺少 output.model_url")

    textured_glb = target_dir / "textured.glb"
    progress("texture", 92, "下载贴图模型")
    client.download(model_url, textured_glb)
    if output.get("rendered_image_url"):
        client.download(output["rendered_image_url"], target_dir / "textured.png")

    credits = float(task.get("credits_consumed") or 0)
    target["textured_glb"] = str(textured_glb)
    target["texture_task_id"] = task_id
    target["credits"] = float(target.get("credits", 0.0)) + credits
    manifest["tasks"][f"texture:{round_name}:{revision_name or 'segment'}"] = task_id
    manifest["credits"] = float(manifest.get("credits", 0.0)) + credits
    _write_manifest(workdir, manifest)
    progress("texture", 100, "贴图完成")
    return {
        "round": round_name,
        "revision": revision_name,
        "textured_glb": str(textured_glb),
        "credits": credits,
    }
