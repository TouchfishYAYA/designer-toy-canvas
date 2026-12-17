"""Local, resident human and cartoon pose detectors. No external inference."""
import hashlib
import json
import math
import os
from pathlib import Path

from PIL import Image, ImageOps
from PIL.Image import open as open_image


ROOT = Path(__file__).resolve().parent
SPEC = json.loads((ROOT / "model.json").read_text())
HUMAN = "yolo26s-pose.pt"
CARTOON = "best22.pt"
# COCO indices 5 through 16, expressed in the rig solver's anatomical names.
LIMBS = tuple(side + part for part in ("Arm", "ForeArm", "Hand", "UpLeg", "Leg", "Foot")
              for side in ("Left", "Right"))


class PoseError(ValueError):
    def __init__(self, code, message):
        super().__init__(code, message)
        self.code = code

    def __str__(self):
        return self.args[1]


class Models:
    def __init__(self):
        self.loaded = {}

    def get(self, name):
        if name not in self.loaded:
            self.loaded[name] = load_model(name)
        return self.loaded[name]


def load_model(name):
    human = name == HUMAN
    digest = SPEC["human"]["sha256"] if human else SPEC["sha256"]
    path = Path(os.environ.get("POSE_WEIGHTS_DIR") or ROOT.parents[1] / ".pose-weights") / name
    if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise PoseError("POSE_WEIGHTS", "姿态权重缺失或校验失败。")
    os.environ["YOLO_VERBOSE"] = "false"
    os.environ["YOLO_OFFLINE"] = "true"
    os.environ["YOLO_AUTOINSTALL"] = "false"
    os.environ.setdefault("YOLO_CONFIG_DIR", str(Path(os.environ.get("TMPDIR", "/tmp")) / "workbench-pose-yolo"))
    try:
        from ultralytics import YOLO
        import torch
    except ImportError as e:
        raise PoseError("POSE_RUNTIME", "请在算法环境安装项目 YOLO 依赖。") from e
    torch.set_num_threads(2)
    model = YOLO(str(path), task="pose")
    if list(model.model.kpt_shape) != ([17, 3] if human else [22, 2]):
        raise PoseError("POSE_WEIGHTS", "姿态权重的关节定义不匹配。")
    return model


def read_result(result, human):
    if result.boxes is None or not len(result.boxes) or result.keypoints is None:
        return None
    # The solver requires six reliable limb points. Do not choose an unusable
    # high-confidence box over another subject with usable keypoints.
    for i in result.boxes.conf.argsort(descending=True).tolist():
        coords = result.keypoints.xyn[i].tolist()
        if len(coords) != (17 if human else 22):
            raise PoseError("POSE_POINTS", "姿态检测返回的关节数量不正确。")
        names = LIMBS if human else SPEC["jointOrder"]
        if human:
            coords = coords[5:]
            scores = result.keypoints.conf[i].tolist()[5:]
        else:
            scores = [1.0] * len(names)  # This checkpoint does not predict visibility.
        points, weights = {}, {}
        for name, xy, score in zip(names, coords, scores, strict=True):
            if len(xy) != 2 or not all(math.isfinite(v) and 0 <= v <= 1 for v in (*xy, score)):
                raise PoseError("POSE_POINTS", "姿态检测返回了无效的关节坐标。")
            points[name] = xy
            weights[name] = score if any(xy) else 0.0
        if sum(weights[n] > .2 for n in LIMBS) >= 6:
            return {"count": len(result.boxes), "confidence": float(result.boxes.conf[i]),
                    "detector": "human17" if human else "cartoon22",
                    "layout": "coco17-rig-limbs" if human else "rig22-xy",
                    "points": points, "joint_confidence": weights}
    return None


def detect(models, path, confidence):
    # Use the original Pillow decoder, not the global HEIF fallback installed by YOLO.
    with open_image(path) as src:
        if src.format not in ("JPEG", "PNG", "WEBP"):
            raise PoseError("POSE_FORMAT", "请选择 PNG、JPEG 或 WebP 图片。")
        if src.width * src.height > 32_000_000:
            raise PoseError("POSE_SIZE", "图片请缩小到 3200 万像素以内。")
        image = ImageOps.exif_transpose(src).convert("RGB")
    for name in (HUMAN, CARTOON):
        result = models.get(name).predict(image, imgsz=640, conf=confidence, device="cpu", verbose=False)[0]
        report = read_result(result, name == HUMAN)
        if report:
            return {**report, "width": image.width, "height": image.height}
    raise PoseError("NO_DETECTION", "真人和卡通姿态模型均未找到至少六个可用肢体关节。请确认人物清晰，或裁剪到目标角色后重试。")
