"""Generate one view at a time with the Pose Studio single-appearance templates."""
import json
from pathlib import Path

from PIL import Image

from . import config, llm
from .pipeline_smart import make_client

PROMPTS = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
LIMITS = {"appearance": 240, "torso": 60, "screenLeftArm": 100, "screenRightArm": 100, "legs": 120}


def front_prompt(appearance: Path, pose: Path, analyze: bool) -> str:
    template = PROMPTS["front"]
    if not analyze:
        # Without the optional vision call Tripo still gets both original inputs.
        return "\n".join(line for line in template.splitlines()
                         if "{{" not in line and not line.startswith("本次参考姿势"))
    raw = llm.chat_completion({
        "messages": [{"role": "user", "content": [
            {"type": "text", "text": PROMPTS["brief"]},
            llm._image_content(appearance), llm._image_content(pose),
        ]}],
        "response_format": {"type": "json_object"}, "max_completion_tokens": 4000,
    })
    fields = json.loads(raw or "{}")
    for key, limit in LIMITS.items():
        value = fields.get(key) if isinstance(fields, dict) else None
        if not isinstance(value, str) or not value.strip():
            raise ValueError("外观和动作分析不完整，请重试或关闭增强分析")
        template = template.replace("{{" + key + "}}", " ".join(value.split())[:limit])
    return template


def generate_view(side, appearance, guide, analyze, progress, cancel_check):
    client = make_client()
    label = "前视图" if side == "front" else "后视图"
    progress(side, 2, "分析外观和动作" if analyze else "准备" + label)
    prompt = front_prompt(appearance, guide, analyze and not config.TRIPO_MOCK) if side == "front" else PROMPTS["back"]
    progress(side, 8, "上传外观和" + ("姿态图" if side == "front" else "前视图"))
    inputs = [client.upload_file(path) for path in (appearance, guide)]
    progress(side, 15, "提交" + label)
    task_id = client.image_to_image(
        inputs, prompt, model="chat_image_2.5_sunburst", size="1536x2304",
        quality="high", output_format="png", background="transparent",
    )
    task = client.wait(task_id, lambda tick: progress(
        side, 15 + int(float(tick.get("progress") or 0) * .78), "生成" + label,
    ), cancel_check)
    url = client.image_output_url(task)
    if not url:
        raise ValueError("Tripo 未返回" + label)
    progress(side, 95, "保存" + label)
    dest = appearance.parent / "view.png"
    client.download(url, dest)
    with Image.open(dest) as image:
        rgba = image.convert("RGBA")
    white = Image.new("RGB", rgba.size, "white")
    white.paste(rgba, mask=rgba.getchannel("A"))
    white.save(dest)
    return {"view_task": task_id, "credits": float(task.get("credits_consumed") or 0)}
