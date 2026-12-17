"""Stateless local inference. Files never enter the remote project pipeline."""
import multiprocessing
from concurrent.futures import ProcessPoolExecutor
from concurrent.futures.process import BrokenProcessPool
from io import BytesIO
from threading import Lock

from fastapi import APIRouter, Form, HTTPException, UploadFile
from PIL import Image

from core.pose_detector.algorithm import Models, PoseError, detect

router = APIRouter(prefix="/api/pose")
_models = Models()
_inference = Lock()
_worker: ProcessPoolExecutor | None = None


def _predict(data: bytes, confidence: float):
    return detect(_models, BytesIO(data), confidence)


def _infer(image: UploadFile, confidence: float):
    # YOLO changes process-wide Pillow and torch settings. Keep them out of the
    # other image workflows, and keep the two weights warm across requests.
    global _worker
    with _inference:
        if _worker is None:
            _worker = ProcessPoolExecutor(max_workers=1, mp_context=multiprocessing.get_context("spawn"))
        try:
            return _worker.submit(_predict, image.file.read(), confidence).result()
        except BrokenProcessPool as exc:
            _worker.shutdown(wait=False)
            _worker = None
            raise HTTPException(503, "本机姿态识别进程已中断，请重试。") from exc


@router.post("/detect")
def detect_pose(image: UploadFile, confidence: float = Form(.25, ge=.01, le=1)):
    if image.size is not None and image.size > 10 * 1024 * 1024:
        raise HTTPException(413, "动作图不能超过 10 MB")
    try:
        return _infer(image, confidence)
    except PoseError as exc:
        status = 503 if exc.code in ("POSE_WEIGHTS", "POSE_RUNTIME") else 422
        raise HTTPException(status, str(exc)) from exc
    except (OSError, Image.DecompressionBombError, SyntaxError) as exc:
        raise HTTPException(422, "无法读取动作图，请检查图片格式和尺寸。") from exc
