"""OpenAI 官方视觉对话：把多轮拆分要求整理为英文部件标签。

这只是对话调 Mask 的第一段；第二段由 Tripo banana_pro image-to-image
根据参考图和标签生成纯色色块分割图。
"""
from __future__ import annotations

import base64
import mimetypes
from pathlib import Path

import httpx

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
    granularity: str, requests: list[str], previous_labels: str | None
) -> str:
    sections = [
        "Analyze the image and output the segmentation label list now.",
        f"Granularity: {GRANULARITY_DESC.get(granularity, GRANULARITY_DESC['medium'])}.",
    ]
    if previous_labels:
        sections.append(
            f"Previous label list (revise it): {previous_labels}"
        )
    if requests:
        adjustments = "; ".join(
            f"{index}. {request}" for index, request in enumerate(requests, 1)
        )
        sections.append(
            "User adjustment requests (apply all; later requests override earlier): "
            + adjustments
        )
    sections.append("Output the comma-separated label list:")
    return "\n".join(sections)


def generate_segment_labels(
    image_path: str | Path,
    *,
    granularity: str = "medium",
    requests: list[str] | None = None,
    previous_labels: str | None = None,
) -> str:
    """调用 api.openai.com 的视觉 Chat Completions，返回逗号分隔标签。"""
    if not ready():
        raise TripoError(
            "未配置 OPENAI_API_KEY",
            suggestion="在 .env 中设置 OpenAI 官方 API Key",
        )
    image_path = Path(image_path)
    mime = mimetypes.guess_type(image_path.name)[0] or "image/png"
    encoded = base64.b64encode(image_path.read_bytes()).decode("ascii")
    payload = {
        "model": config.OPENAI_MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": _user_text(
                            granularity, requests or [], previous_labels
                        ),
                    },
                    {
                        "type": "image_url",
                        "image_url": {
                            "url": f"data:{mime};base64,{encoded}",
                            "detail": "high",
                        },
                    },
                ],
            },
        ],
        # GPT-5.x 的推理 token 也计入上限；太小会导致最终 content 为空。
        "max_completion_tokens": 4000,
    }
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
    labels = _clean_labels(raw or "")
    if not labels:
        raise TripoError("OpenAI 返回了空的标签列表")
    return labels
