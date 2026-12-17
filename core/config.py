"""全局配置：从项目根目录 .env 加载，core 内其余模块只读这里。"""
from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path
from threading import RLock

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

TRIPO_API_KEY: str = os.getenv("TRIPO_API_KEY", "").strip()
TRIPO_BASE_URL: str = os.getenv("TRIPO_BASE_URL", "https://openapi.tripo3d.ai/v3").rstrip("/")
TRIPO_MOCK: bool = os.getenv("TRIPO_MOCK", "0").strip() == "1"
TRIPO_REGIONS = {"cn": "https://openapi.tripo3d.com/v3", "intl": "https://openapi.tripo3d.ai/v3"}
_REGION_KEY_NAMES = {"cn": "TRIPO_CN_API_KEY", "intl": "TRIPO_INTL_API_KEY"}
_region_keys = {region: os.getenv(name, "").strip() for region, name in _REGION_KEY_NAMES.items()}
_settings_lock = RLock()
# 显式代理（如 http://127.0.0.1:7890）。优先级：TRIPO_PROXY > 环境变量 > 注册表系统代理 > 直连
TRIPO_PROXY: str = os.getenv("TRIPO_PROXY", "").strip()

# 智能 UV（POST /mesh/uv）在国际测试服跑通；正式环境常 404。
# 有专用 Key 时只把模型上传到测试服重展 UV，生成/分割/贴图仍走正式环境。
TRIPO_STAGING_BASE_URL: str = os.getenv(
    "TRIPO_STAGING_BASE_URL", "https://openapi-staging.tripo3d.ai/v3"
).rstrip("/")
TRIPO_INTL_STAGING_API_KEY: str = os.getenv("TRIPO_INTL_STAGING_API_KEY", "").strip()

# 对话调 Mask：OpenAI 视觉对话整理标签，图片编辑模型直接从上传原图生成 Mask。
# LLM_* 作为旧配置名兼容读取；新配置统一使用 OPENAI_*。
OPENAI_BASE_URL: str = os.getenv(
    "OPENAI_BASE_URL",
    os.getenv("LLM_BASE_URL", "https://api.openai.com/v1"),
).rstrip("/")
OPENAI_API_KEY: str = os.getenv(
    "OPENAI_API_KEY", os.getenv("LLM_API_KEY", "")
).strip()
OPENAI_MODEL: str = os.getenv(
    "OPENAI_MODEL", os.getenv("LLM_MODEL", "gpt-5.5")
).strip()
OPENAI_IMAGE_MODEL: str = os.getenv("OPENAI_IMAGE_MODEL", "gpt-image-2.5-sunburst").strip()

# 工作台森林边框背景：可在 .env 指向本地 PNG/JPG/WebP 文件。
FOREST_BACKGROUND_PATH: str = os.getenv("FOREST_BACKGROUND_PATH", "").strip()

JOBS_DIR: Path = Path(os.getenv("JOBS_DIR", "").strip() or ROOT / "jobs")

BLENDER_PATH: str = os.getenv("BLENDER_PATH", "").strip()

POLL_INITIAL_S: float = float(os.getenv("POLL_INITIAL_S", "2"))
POLL_MAX_S: float = float(os.getenv("POLL_MAX_S", "8"))
POLL_TIMEOUT_S: float = float(os.getenv("POLL_TIMEOUT_S", "1800"))


def resolve_proxy() -> str | None:
    """解析 Tripo 请求应使用的代理，优先级：

    1. TRIPO_PROXY（.env 显式配置）；
    2. HTTP_PROXY/HTTPS_PROXY 环境变量——httpx trust_env 自身会读，这里返回 None；
    3. 操作系统的系统代理（Clash 等代理软件的「系统代理」开关）；
    4. 都没有则直连。
    """
    if TRIPO_PROXY:
        return TRIPO_PROXY
    if os.getenv("HTTPS_PROXY") or os.getenv("HTTP_PROXY"):
        return None
    return system_proxy()


def system_proxy() -> str | None:
    """读操作系统的系统代理设置；未开启或平台不支持返回 None。

    避免浏览器能连（走系统代理）而本后端直连超时的不一致。
    """
    if os.name == "nt":
        return _windows_proxy()
    if sys.platform == "darwin":
        return _macos_proxy()
    return None


def _macos_proxy() -> str | None:
    """读 macOS 网络设置里的 HTTP(S) 代理。"""
    try:
        out = subprocess.run(
            ["scutil", "--proxy"], capture_output=True, text=True, timeout=5
        ).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    # 输出为每行一个 "键 : 值"，如 HTTPSEnable : 1 / HTTPSProxy : 127.0.0.1
    fields = {
        k.strip(): v.strip()
        for k, _, v in (line.partition(":") for line in out.splitlines())
        if k.strip() and v.strip()
    }
    for scheme in ("HTTPS", "HTTP"):
        if fields.get(f"{scheme}Enable") != "1":
            continue
        host, port = fields.get(f"{scheme}Proxy"), fields.get(f"{scheme}Port")
        if host and port:
            return f"http://{host}:{port}"
    return None


def _windows_proxy() -> str | None:
    """读 Windows 注册表 WinINET 系统代理。"""
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
        ) as key:
            if winreg.QueryValueEx(key, "ProxyEnable")[0] != 1:
                return None
            server = str(winreg.QueryValueEx(key, "ProxyServer")[0]).strip()
    except OSError:
        return None
    if not server:
        return None
    # 形式可能是 "host:port" 或 "http=host:port;https=host:port;..."
    if "=" in server:
        entries = dict(p.split("=", 1) for p in server.split(";") if "=" in p)
        server = entries.get("https") or entries.get("http") or ""
    return f"http://{server}" if server else None


def _persist_env(updates: dict[str, str]) -> None:
    """就地更新 .env 中的键值；不存在的键追加到末尾，保留注释与顺序。"""
    env_path = ROOT / ".env"
    lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
    remaining = dict(updates)
    for i, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or stripped.startswith("#") or "=" not in stripped:
            continue
        key = stripped.split("=", 1)[0].strip()
        if key in remaining:
            lines[i] = f"{key}={remaining.pop(key)}"
    lines.extend(f"{k}={v}" for k, v in remaining.items())
    temp_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=ROOT, delete=False) as temp:
            temp_path = Path(temp.name)
            temp.write("\n".join(lines) + "\n")
        temp_path.replace(env_path)
    finally:
        if temp_path:
            temp_path.unlink(missing_ok=True)


def tripo_region() -> str:
    return next((region for region, url in TRIPO_REGIONS.items() if TRIPO_BASE_URL == url), "custom")


def tripo_credentials() -> tuple[str, str]:
    with _settings_lock:
        return TRIPO_BASE_URL, TRIPO_API_KEY


def tripo_region_key(region: str) -> str:
    with _settings_lock:
        return TRIPO_API_KEY if region == tripo_region() else _region_keys.get(region, "")


def set_api_key(api_key: str, region: str | None = None) -> None:
    """运行时更新 Tripo 密钥并持久化到 .env，后续新任务立即生效。空串清除密钥。"""
    global TRIPO_API_KEY, TRIPO_BASE_URL, TRIPO_MOCK
    with _settings_lock:
        current = tripo_region()
        target = region or current
        key = api_key.strip()
        updates = {"TRIPO_API_KEY": key, "TRIPO_MOCK": "0"}
        saved_keys = _region_keys.copy()
        if current in _REGION_KEY_NAMES:
            saved_keys[current] = TRIPO_API_KEY
            updates[_REGION_KEY_NAMES[current]] = TRIPO_API_KEY
        if target in _REGION_KEY_NAMES:
            saved_keys[target] = key
            updates[_REGION_KEY_NAMES[target]] = key
        target_url = TRIPO_REGIONS[target] if region else TRIPO_BASE_URL
        if region:
            updates["TRIPO_BASE_URL"] = target_url
        _persist_env(updates)
        _region_keys.update(saved_keys)
        TRIPO_API_KEY, TRIPO_BASE_URL, TRIPO_MOCK = key, target_url, False


def set_proxy(proxy: str) -> None:
    """运行时更新 TRIPO_PROXY 并持久化到 .env，后续新任务立即生效。空串清除。"""
    global TRIPO_PROXY
    with _settings_lock:
        _persist_env({"TRIPO_PROXY": proxy.strip()})
        TRIPO_PROXY = proxy.strip()


def set_openai_settings(api_key: str, base_url: str, model: str, image_model: str) -> None:
    """Persist OpenAI settings and apply them to new requests immediately."""
    global OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL, OPENAI_IMAGE_MODEL
    with _settings_lock:
        updates = {
            "OPENAI_API_KEY": api_key,
            "OPENAI_BASE_URL": base_url,
            "OPENAI_MODEL": model,
            "OPENAI_IMAGE_MODEL": image_model,
        }
        _persist_env(updates)
        OPENAI_API_KEY, OPENAI_BASE_URL = api_key, base_url
        OPENAI_MODEL, OPENAI_IMAGE_MODEL = model, image_model
