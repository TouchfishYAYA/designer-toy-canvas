"""Tripo v3 OpenAPI 同步客户端：上传、创建任务、轮询、下载。

项目使用的端点与参数见 docs/02-api-pipeline-and-plan.md。
"""
from __future__ import annotations

import mimetypes
import time
from pathlib import Path
from typing import Callable

import httpx

from . import config
from .errors import TripoConnectionError, TripoError

TERMINAL_STATUSES = {"success", "failed", "cancelled"}

ProgressCb = Callable[[dict], None]
CancelCheck = Callable[[], bool]

PROXY_SUGGESTION = (
    "已自动尝试 openapi.tripo3d.ai / openapi.tripo3d.com 双域名仍失败。"
    "请检查网络；可在左上角徽标里填写本机代理 "
    "（如 http://127.0.0.1:7890），或开启 Clash「系统代理」后重试。"
)

KEY_DOMAIN_SUGGESTION = (
    "当前网络到主域名不通，备用域名又不接受此密钥（.ai / .com 密钥不通用）。"
    "请开代理后访问主域名，或换对应站点的 API Key。"
)

# 国际站 .ai 与国内站 .com 互为备用域名；自定义 TRIPO_BASE_URL 则不回退
_ALT_HOSTS = {
    "openapi.tripo3d.ai": "openapi.tripo3d.com",
    "openapi.tripo3d.com": "openapi.tripo3d.ai",
}


def _swap_host(base_url: str) -> str | None:
    parsed = httpx.URL(base_url)
    alt = _ALT_HOSTS.get(parsed.host)
    return str(parsed.copy_with(host=alt)) if alt else None


def _connect_error(exc: httpx.TransportError) -> TripoConnectionError:
    return TripoConnectionError(
        f"无法连接 Tripo（{type(exc).__name__}）", suggestion=PROXY_SUGGESTION
    )


def _rejects_key(resp: httpx.Response) -> bool:
    """备用域名是否因密钥不属于该站点而拒绝（.ai 与 .com 的 Key 不通用）。"""
    if resp.status_code in (401, 403):
        return True
    try:
        return resp.json().get("code") == 2  # Invalid API key
    except ValueError:
        return False


class TripoClient:
    def __init__(
        self,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 120.0,
    ):
        self.api_key = api_key or config.TRIPO_API_KEY
        self.base_url = (base_url or config.TRIPO_BASE_URL).rstrip("/")
        if not self.api_key:
            raise TripoError(
                "缺少 TRIPO_API_KEY",
                suggestion="点击页面左上角徽标设置 API Key",
            )
        # 连接超时单独收短：主域名不通时尽快切备用域名，避免卡在 120s 的 ConnectTimeout。
        # 代理优先级：TRIPO_PROXY > 环境变量（trust_env 由 httpx 读）> 注册表系统代理 > 直连
        self._http = httpx.Client(
            timeout=httpx.Timeout(timeout, connect=8.0),
            trust_env=True,
            proxy=config.resolve_proxy(),
        )
        self._fallback_base = _swap_host(self.base_url)

    # ---------- 低层 ----------

    def _headers(self) -> dict:
        return {"Authorization": f"Bearer {self.api_key}"}

    def _request(self, method: str, path: str, **kwargs) -> httpx.Response:
        """向 API 域名发请求；连接失败时自动切到备用域名（.ai ↔ .com）重试一次。

        仅当备用域名同时可达且认可本密钥，才在本会话内粘性切换。两站密钥不通用，
        若备用域名以「密钥无效」拒绝，真正的故障是网络，按连接错误上报——否则会
        粘在错误的域名上，把后续每一次调用都变成误导性的 Invalid API key。
        """
        try:
            return self._http.request(
                method, f"{self.base_url}{path}", headers=self._headers(), **kwargs
            )
        except httpx.TransportError as exc:
            if not self._fallback_base:
                raise _connect_error(exc) from exc
            try:
                resp = self._http.request(
                    method, f"{self._fallback_base}{path}", headers=self._headers(), **kwargs
                )
            except httpx.TransportError as exc2:
                raise _connect_error(exc2) from exc2
            if _rejects_key(resp):
                raise TripoConnectionError(
                    "主域名不可达，备用域名拒绝此密钥",
                    suggestion=KEY_DOMAIN_SUGGESTION,
                ) from exc
            # 备用域名可用：本会话粘性切换，后续请求不再先撞死主域名。
            self.base_url, self._fallback_base = self._fallback_base, self.base_url
            return resp

    def _unwrap(self, resp: httpx.Response) -> dict:
        try:
            payload = resp.json()
        except ValueError:
            raise TripoError(
                f"Tripo 返回非 JSON（HTTP {resp.status_code}）",
                suggestion=resp.text[:200],
            )
        if payload.get("code", -1) != 0:
            raise TripoError(
                payload.get("message", "未知错误"),
                code=payload.get("code"),
                suggestion=payload.get("suggestion"),
            )
        return payload.get("data", {})

    def _post_json(self, path: str, body: dict) -> dict:
        # None 值参数不发送，避免覆盖服务端默认值
        body = {k: v for k, v in body.items() if v is not None}
        return self._unwrap(self._request("POST", path, json=body))

    def balance(self) -> dict:
        """查询账户余额；顺带验证密钥与当前可达域名。"""
        return self._unwrap(self._request("GET", "/account/balance"))

    # ---------- 文件 ----------

    def upload_file(self, path: str | Path) -> str:
        """上传图片或模型（≤60MB 走 multipart），返回 file_token。"""
        path = Path(path)
        mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        # 读入内存以便域名回退时重发（multipart 文件流不可重复消费）
        content = path.read_bytes()
        resp = self._request("POST", "/files", files={"file": (path.name, content, mime)})
        data = self._unwrap(resp)
        token = data.get("file_token") or data.get("token")
        if not token:
            raise TripoError("上传成功但响应缺少 file_token", suggestion=str(data)[:200])
        return token

    # ---------- 任务创建 ----------

    def image_to_model(
        self,
        image: str,
        model: str = "v3.1-20260211",
        texture: bool = False,
        pbr: bool = False,
        **extra,
    ) -> str:
        data = self._post_json(
            "/generation/image-to-model",
            {"input": image, "model": model, "texture": texture, "pbr": pbr, **extra},
        )
        return data["task_id"]

    def image_to_multiview(self, image: str) -> str:
        return self._post_json("/generation/image-to-multiview", {"input": image})["task_id"]

    def multiview_to_model(self, inputs: list[dict], model: str = "v3.1-20260211", **extra) -> str:
        return self._post_json(
            "/generation/multiview-to-model", {"inputs": inputs, "model": model, **extra}
        )["task_id"]

    def image_to_image(
        self,
        image: str,
        prompt: str,
        model: str = "banana_pro",
        size: str = "2048x2048",
        output_format: str = "png",
        **extra,
    ) -> str:
        """图生图：参考图 + 提示词生成 Mask，正式流程固定使用 banana_pro。"""
        data = self._post_json(
            "/generation/image-to-image",
            {
                "input": image,
                "prompt": prompt,
                "model": model,
                "size": size,
                "output_format": output_format,
                **extra,
            },
        )
        return data["task_id"]

    @staticmethod
    def image_output_url(task: dict) -> str | None:
        """兼容 Tripo 图像生成任务的不同输出字段。"""
        output = task.get("output") or {}
        for key in (
            "image_url",
            "generated_image",
            "generated_image_url",
            "rendered_image_url",
        ):
            value = output.get(key)
            if isinstance(value, str) and value:
                return value
        return None

    def mesh_segment(
        self,
        source: str,
        model: str = "v2.0-20260430",
        granularity: str | None = "balanced",
        split_by_connectivity: bool | None = True,
        ref_image: str | None = None,
    ) -> str:
        body: dict = {"input": source, "model": model}
        # granularity / split_by_connectivity / ref_image 均为 v2 独有参数，v1 不发送
        if model.startswith("v2"):
            if ref_image:
                body["ref_image"] = ref_image
                # 实测服务端不会忽略 split_by_connectivity，缺省填 true，
                # 会把 mask 色块再按连通性拆碎；显式关掉让部件与色块一一对应
                body["split_by_connectivity"] = False
            else:
                body["segmentation_granularity"] = granularity
                body["split_by_connectivity"] = split_by_connectivity
        return self._post_json("/mesh/segment", body)["task_id"]

    IDENTITY_TRANSFORM = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

    def smart_segment(
        self,
        seg_type: str,
        source: str,
        granularity: str = "medium",
        hint: str | None = None,
        transform: list[float] | None = None,
    ) -> str:
        """端到端智能分割（POST /mesh/smartsegment）。

        seg_type=image：图片 pipeline（含自动建模）；
        seg_type=model：模型 pipeline（input 必须为 GLB，必须传 transform，列主序 4x4）。
        输出 output 含 prompt / mask_url / seg_model_url / seg_task_id / model_task_id。
        """
        body: dict = {"seg_type": seg_type, "input": source, "granularity": granularity}
        if hint:
            body["hint"] = hint
        if seg_type == "model":
            body["transform"] = transform or list(self.IDENTITY_TRANSFORM)
        return self._post_json("/mesh/smartsegment", body)["task_id"]

    def mesh_complete(
        self,
        segment_task_id: str,
        part_names: list[str] | None = None,
        completion_mode: str = "quick_cap",
    ) -> str:
        data = self._post_json(
            "/mesh/complete",
            {
                "input": segment_task_id,
                "part_names": part_names,
                "completion_mode": completion_mode,
            },
        )
        return data["task_id"]

    def mesh_uv(
        self,
        source: str,
        model: str = "default",
        bake: bool = False,
        **extra,
    ) -> str:
        """智能重展 UV（POST /mesh/uv）。

        source 接受 task_id / file_token / 公开模型 URL。
        bake=True 时把原贴图烘焙到新布局；分割后尚未贴图时保持 False。
        测试服网关偶发超时 / 5xx：提交失败时退避重试两次。
        """
        body = {"input": source, "model": model, "bake": bool(bake), **extra}
        last: Exception | None = None
        for attempt in range(1, 4):
            try:
                return self._post_json("/mesh/uv", body)["task_id"]
            except (TripoConnectionError, TripoError) as exc:
                last = exc
                text = str(exc)
                retryable = isinstance(exc, TripoConnectionError) or any(
                    token in text for token in ("502", "503", "504", "超时", "Timeout")
                )
                if not retryable or attempt == 3:
                    raise
                time.sleep(15 * attempt)
        raise last  # pragma: no cover

    def texture_model(
        self,
        source: str,
        texture_prompt: dict | None = None,
        model: str = "v3.0-20250812",
        pbr: bool = True,
        texture_quality: str = "standard",
        **extra,
    ) -> str:
        """为现有模型生成贴图（POST /models/texture）。

        source 接受 task_id / file_token / URL；基于 task_id 发起时官方建议
        重新传参考图（texture_prompt={"image": file_token}）。
        """
        body: dict = {
            "input": source,
            "model": model,
            "pbr": pbr,
            "texture_quality": texture_quality,
            **extra,
        }
        if texture_prompt:
            body["texture_prompt"] = texture_prompt
        return self._post_json("/models/texture", body)["task_id"]

    def convert(self, source: str, format: str, **extra) -> str:
        data = self._post_json("/models/convert", {"input": source, "format": format, **extra})
        return data["task_id"]

    # ---------- 轮询与下载 ----------

    def get_task(self, task_id: str) -> dict:
        return self._unwrap(self._request("GET", f"/tasks/{task_id}"))

    def wait(
        self,
        task_id: str,
        on_progress: ProgressCb | None = None,
        cancel_check: CancelCheck | None = None,
    ) -> dict:
        """轮询到终态。指数退避 POLL_INITIAL_S -> POLL_MAX_S，总超时 POLL_TIMEOUT_S。

        任务此时已在服务端运行，单次轮询断网不终止流程：退避后继续重试到总超时。
        """
        from .errors import PipelineCancelled

        deadline = time.monotonic() + config.POLL_TIMEOUT_S
        interval = config.POLL_INITIAL_S
        while True:
            if cancel_check and cancel_check():
                raise PipelineCancelled(f"任务 {task_id} 已取消")
            try:
                task = self.get_task(task_id)
            except TripoConnectionError:
                if time.monotonic() > deadline:
                    raise
                time.sleep(interval)
                interval = min(interval * 1.5, config.POLL_MAX_S)
                continue
            if on_progress:
                on_progress(task)
            status = task.get("status")
            if status == "success":
                return task
            if status in TERMINAL_STATUSES:
                raise TripoError(
                    task.get("error_message") or f"任务 {task_id} 状态 {status}",
                    code=task.get("error_code"),
                )
            if time.monotonic() > deadline:
                raise TripoError(
                    f"任务 {task_id} 轮询超时（{config.POLL_TIMEOUT_S:.0f}s）",
                    suggestion="调大 .env 中的 POLL_TIMEOUT_S 或稍后重试",
                )
            time.sleep(interval)
            interval = min(interval * 1.5, config.POLL_MAX_S)

    def download(self, url: str, dest: str | Path) -> Path:
        """model_url 约 5 分钟过期，任务成功后应立即调用。"""
        dest = Path(dest)
        dest.parent.mkdir(parents=True, exist_ok=True)
        try:
            with self._http.stream("GET", url) as resp:
                resp.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in resp.iter_bytes(chunk_size=1 << 16):
                        f.write(chunk)
        except httpx.TransportError as exc:
            raise _connect_error(exc) from exc
        return dest
