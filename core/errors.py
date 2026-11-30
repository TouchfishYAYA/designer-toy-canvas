from __future__ import annotations


class TripoError(RuntimeError):
    """Tripo API 返回错误、任务失败或轮询超时。"""

    def __init__(self, message: str, code: int | None = None, suggestion: str | None = None):
        self.code = code
        self.suggestion = suggestion
        text = message
        if code is not None:
            text = f"[{code}] {text}"
        if suggestion:
            text = f"{text}（建议：{suggestion}）"
        super().__init__(text)


class TripoConnectionError(TripoError):
    """网络层面连不上 Tripo。与「服务端拒绝请求」区分，轮询时可安全重试。"""


class PipelineCancelled(RuntimeError):
    """用户取消任务。"""


class ExportError(RuntimeError):
    """导出失败（如 FBX 无可用转换路径）。"""
