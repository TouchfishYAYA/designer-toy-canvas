"""OpenAI 视觉对话整理部件标签，图片编辑接口从上传原图生成纯色 Mask。"""
from __future__ import annotations

import base64
import binascii
import io
import mimetypes
from pathlib import Path

import httpx
from PIL import Image, ImageOps

from . import config
from .errors import TripoError

GRANULARITY_DESC = {
    "coarse": "coarse — output 1 to 3 broad foreground categories",
    "medium": "medium — output 4 to 8 distinct foreground objects or parts",
    "fine": "fine — output 9 to 12 specific foreground parts; never exceed 12",
}

SYSTEM_PROMPT = """\
You are a game-asset semantic labeler for a one-shot segmentation pipeline.

Look at the reference image and output a comma-separated list of English labels
for foreground objects or parts to segment.

Rules:
- Output ONLY the comma-separated label list; no explanation, markdown or quotes.
- Use lowercase English nouns or noun phrases; do not repeat labels.
- Focus on the main foreground asset and its visible parts.
- NEVER include background, wall, floor, ground, sky, shadow or empty areas.
- Respect the requested granularity.
- Apply all user adjustment requests; later requests override earlier ones.
"""


def ready() -> bool:
    return bool(config.OPENAI_API_KEY)


def _clean_labels(raw: str) -> str:
    text = (raw or "").strip()
    if text.startswith("```"):
        text = text.strip("`").strip()
        if text.lower().startswith("text"):
            text = text[4:].strip()
    return text.strip().strip('"').strip("'")


def _user_text(
    granularity: str, requests: list[str], previous_labels: str | None,
    edited_mask_context: str | None = None, has_edited_mask: bool = False,
) -> str:
    sections = [
        "Analyze the image and output the segmentation label list now.",
        f"Granularity: {GRANULARITY_DESC.get(granularity, GRANULARITY_DESC['medium'])}.",
    ]
    if previous_labels:
        label_description = "Earlier Mask candidate labels" if edited_mask_context else "Previous label list (revise it)"
        sections.append(f"{label_description}: {previous_labels}")
    if requests:
        adjustments = "; ".join(
            f"{index}. {request}" for index, request in enumerate(requests, 1)
        )
        sections.append(
            "User adjustment requests (apply all; later requests override earlier): "
            + adjustments
        )
    if edited_mask_context:
        image_guidance = " The second image is the current edited Mask." if has_edited_mask else ""
        sections.append(
            "Current model labels after local edits (use them to resolve names in the user's request):\n"
            + edited_mask_context
            + "\nUse these local edits as the current state whenever they conflict with older labels or requests."
            " Treat each combined label as one category unless the latest request explicitly changes it."
            " Apply the latest request to the current state. When it names a specific part, edit that part"
            " and keep unrelated categories intact."
            + image_guidance
        )
    sections.append("Output the comma-separated label list:")
    return "\n".join(sections)


def _image_content(image: str | Path | bytes) -> dict:
    if isinstance(image, bytes):
        mime, data = "image/png", image
    else:
        path = Path(image)
        mime = mimetypes.guess_type(path.name)[0] or "image/png"
        data = path.read_bytes()
    encoded = base64.b64encode(data).decode("ascii")
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{encoded}", "detail": "high"}}


def generate_segment_labels(
    image_path: str | Path,
    *,
    granularity: str = "medium",
    requests: list[str] | None = None,
    previous_labels: str | None = None,
    edited_mask_context: str | None = None,
    edited_mask: Path | bytes | None = None,
) -> str:
    """调用 api.openai.com 的视觉 Chat Completions，返回逗号分隔标签。"""
    if not ready():
        raise TripoError(
            "未配置 OPENAI_API_KEY",
            suggestion="在 .env 中设置 OpenAI 官方 API Key",
        )
    content = [
        {
            "type": "text",
            "text": _user_text(
                granularity, requests or [], previous_labels, edited_mask_context, edited_mask is not None
            ),
        },
        _image_content(image_path),
    ]
    if edited_mask is not None:
        content.append(_image_content(edited_mask))
    payload = {
        "model": config.OPENAI_MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": content},
        ],
        # GPT-5.x 的推理 token 也计入上限；太小会导致最终 content 为空。
        "max_completion_tokens": 4000,
    }
    labels = _clean_labels(chat_completion(payload) or "")
    if not labels:
        raise TripoError("OpenAI 返回了空的标签列表")
    return labels


def chat_completion(payload: dict) -> str | None:
    """使用项目配置调用 Chat Completions，返回助手文本。"""
    try:
        response = httpx.post(
            f"{config.OPENAI_BASE_URL}/chat/completions",
            headers={"Authorization": f"Bearer {config.OPENAI_API_KEY}"},
            json=payload,
            timeout=httpx.Timeout(180.0, connect=30.0),
            proxy=config.resolve_proxy(),
            follow_redirects=True,
        )
    except httpx.HTTPError as exc:
        raise TripoError(
            f"OpenAI 请求失败: {exc}",
            suggestion="检查网络、代理与 OPENAI_BASE_URL",
        ) from exc
    if response.status_code != 200:
        raise TripoError(
            f"OpenAI HTTP {response.status_code}: {response.text[:300]}"
        )
    try:
        raw = response.json()["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise TripoError(f"OpenAI 响应格式异常: {response.text[:300]}") from exc
    if raw is not None and not isinstance(raw, str):
        raise TripoError("OpenAI 助手文本格式异常")
    return raw

def generate_mask(image_path: str | Path, prompt: str) -> tuple[bytes, dict]:
    """将原图提交到 Images Edits，返回经验证的 PNG 和 OpenAI usage。"""
    if not ready():
        raise TripoError("未配置 OPENAI_API_KEY", suggestion="在 .env 中设置 OpenAI 官方 API Key")
    # 统一格式和 EXIF 方向，避免上传格式影响 API 对原图的读取。
    with Image.open(image_path) as source:
        image = ImageOps.exif_transpose(source).convert("RGBA")
        background = Image.new("RGBA", image.size, "white")
        background.alpha_composite(image)
        buffer = io.BytesIO()
        background.convert("RGB").save(buffer, format="PNG")
    try:
        response = httpx.post(
            f"{config.OPENAI_BASE_URL}/images/edits",
            headers={"Authorization": f"Bearer {config.OPENAI_API_KEY}"},
            data={
                "model": config.OPENAI_IMAGE_MODEL,
                "prompt": prompt,
                "size": "auto",
                "quality": "high",
                "output_format": "png",
                "n": "1",
            },
            files={"image": ("original.png", buffer.getvalue(), "image/png")},
            timeout=httpx.Timeout(600.0, connect=30.0),
            proxy=config.resolve_proxy(),
            follow_redirects=True,
        )
    except httpx.HTTPError as exc:
        raise TripoError(
            f"OpenAI Mask 生成请求失败: {exc}",
            suggestion="检查网络、代理与 OPENAI_BASE_URL，然后重试",
        ) from exc
    if response.status_code != 200:
        raise TripoError(f"OpenAI 图片编辑 HTTP {response.status_code}: {response.text[:300]}")
    try:
        payload = response.json()
        encoded = payload["data"][0]["b64_json"]
        data = base64.b64decode(encoded, validate=True)
        with Image.open(io.BytesIO(data)) as generated:
            generated.load()
            output = io.BytesIO()
            generated.convert("RGB").save(output, format="PNG")
    except (KeyError, IndexError, TypeError, ValueError, binascii.Error, OSError) as exc:
        raise TripoError("OpenAI 图片编辑未返回有效的 Mask 图片，请重试") from exc
    return output.getvalue(), payload.get("usage") or {}
