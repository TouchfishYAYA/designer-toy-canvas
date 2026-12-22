"""Tripo 视觉对话：把多轮拆分要求整理为英文部件标签。

这只是对话调 Mask 的第一段；第二段由 Tripo banana_pro image-to-image
根据参考图和标签生成纯色色块分割图。
"""
from __future__ import annotations

import base64
import json
import mimetypes
from io import BytesIO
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
    return bool(config.tripo_session().key)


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
    sections = ["Analyze the image and output the segmentation label list now."]
    if not edited_mask_context:
        sections.append(f"Granularity: {GRANULARITY_DESC.get(granularity, GRANULARITY_DESC['medium'])}.")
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


# Tripo limits the full JSON body (including base64) to 4 MiB.
# Mask editing and pose analysis both send up to two images in one request.
MAX_CHAT_BODY = 4 * 1024 * 1024
MAX_IMAGE_BYTES = 1_400_000


def _chat_copy(data: bytes) -> bytes:
    with Image.open(BytesIO(data)) as source:
        if source.width * source.height > 36_000_000:
            raise TripoError("视觉分析图片超过 3600 万像素")
        source.draft("RGB", (2048, 2048))
        image = ImageOps.exif_transpose(source)
        image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
        rgba = image.convert("RGBA")
        white = Image.new("RGB", rgba.size, "white")
        white.paste(rgba, mask=rgba.getchannel("A"))
    for size, quality in ((2048, 90), (1600, 85), (1280, 80), (896, 75)):
        white.thumbnail((size, size), Image.Resampling.LANCZOS)
        output = BytesIO()
        white.save(output, "JPEG", quality=quality)
        if output.tell() <= MAX_IMAGE_BYTES:
            return output.getvalue()
    raise TripoError("无法压缩视觉分析图片，请换一张较小的图片")


def _image_content(image: str | Path | bytes) -> dict:
    if isinstance(image, bytes):
        mime, data = "image/png", image
    else:
        path = Path(image)
        mime = mimetypes.guess_type(path.name)[0] or "image/png"
        data = path.read_bytes()
    if len(data) > MAX_IMAGE_BYTES:
        mime, data = "image/jpeg", _chat_copy(data)
    encoded = base64.b64encode(data).decode("ascii")
    return {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{encoded}", "detail": "high"}}


def _combined_mask_reference(reference: str | Path, edited_mask: Path | bytes) -> bytes:
    """Pack the reference and edited Mask into one image for Tripo chat."""
    def panel(source: str | Path | bytes) -> Image.Image:
        data = BytesIO(source) if isinstance(source, bytes) else Path(source)
        with Image.open(data) as original:
            if original.width * original.height > 36_000_000:
                raise TripoError("视觉分析图片超过 3600 万像素")
            original.draft("RGB", (768, 768))
            image = ImageOps.exif_transpose(original)
            image.thumbnail((768, 768), Image.Resampling.LANCZOS)
            rgba = image.convert("RGBA")
            white = Image.new("RGB", rgba.size, "white")
            white.paste(rgba, mask=rgba.getchannel("A"))
            return white

    combined = Image.new("RGB", (1536, 768), "white")
    for index, source in enumerate((reference, edited_mask)):
        picture = panel(source)
        combined.paste(picture, (index * 768 + (768 - picture.width) // 2,
                                 (768 - picture.height) // 2))
    output = BytesIO()
    combined.save(output, "PNG")
    return output.getvalue()


def generate_segment_labels(
    image_path: str | Path,
    *,
    granularity: str = "medium",
    requests: list[str] | None = None,
    previous_labels: str | None = None,
    edited_mask_context: str | None = None,
    edited_mask: Path | bytes | None = None,
) -> str:
    """通过当前站点的 Tripo 视觉对话接口生成标签。"""
    single_tripo_image = edited_mask is not None and bool(config.tripo_session().key)
    user_text = _user_text(
        granularity, requests or [], previous_labels, edited_mask_context,
        edited_mask is not None and not single_tripo_image,
    )
    if single_tripo_image:
        user_text += "\nThe single image shows the original reference on the left and the current edited Mask on the right."
    content = [
        {
            "type": "text",
            "text": user_text,
        },
        _image_content(_combined_mask_reference(image_path, edited_mask) if single_tripo_image else image_path),
    ]
    if edited_mask is not None and not single_tripo_image:
        content.append(_image_content(edited_mask))
    payload = {
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": content},
        ],
        "max_completion_tokens": 4000,
    }
    labels = _clean_labels(chat_completion(payload) or "")
    if not labels:
        raise TripoError("Tripo 返回了空的标签列表")
    return labels


def chat_completion(payload: dict) -> str:
    """Use the request's Tripo account for chat."""
    session = config.tripo_session()
    if not session.key or config.TRIPO_MOCK:
        raise TripoError("请在「连接设置」中验证 Tripo API Key，并关闭演示模式")
    body = json.dumps({**payload, "model": config.TRIPO_CHAT_MODEL},
                      ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(body) > MAX_CHAT_BODY:
        raise TripoError("Tripo 对话请求超过 4 MiB，请缩小图片或精简描述")
    try:
        response = httpx.post(
            f"{session.base_url}/openai/chat/completions",
            headers={"Authorization": f"Bearer {session.key}", "Content-Type": "application/json"},
            content=body,
            timeout=httpx.Timeout(75.0, connect=15.0),
            proxy=config.resolve_proxy(),
            follow_redirects=False,
        )
    except httpx.HTTPError:
        raise TripoError("Tripo 对话连接失败，请检查服务端网络和代理") from None
    # Never persist the provider's raw error body in chat history or task files.
    if response.status_code != 200:
        explanation = {
            400: "请检查输入内容和模型是否支持图片或 JSON",
            401: "请在连接设置重新验证所选站点的密钥",
            402: "请检查账户积分",
            403: "请检查账号的对话接口权限",
            404: "请检查站点是否支持配置的对话模型",
            429: "请求过于频繁，请稍后重试",
            502: "Tripo 对话服务暂时不可用；当前 Mask 未改变，可稍后点重试",
            503: "Tripo 对话服务暂时不可用；当前 Mask 未改变，可稍后点重试",
            504: "对话超时，请精简指令后重试",
        }.get(response.status_code, "请稍后重试")
        raise TripoError(f"Tripo 对话 HTTP {response.status_code}，{explanation}")
    try:
        raw = response.json()["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError, ValueError):
        raise TripoError("Tripo 对话响应格式异常") from None
    if not isinstance(raw, str) or not raw.strip():
        raise TripoError("Tripo 未返回对话文本，请精简指令后重试")
    return session.redact(raw)
